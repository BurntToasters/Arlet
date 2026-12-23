#!/usr/bin/env node
// Arlet release signer and updater-feed publisher. The release shape follows
// Zinnia's Windows channel workflow, with Arlet's NSIS-only artifact set.
//
// Normal mode stages/signs the two Windows installers, their Tauri updater
// sidecars, the stable+beta manifests, and checksums, then uploads them to
// the exact-version draft. Signing never updates the live beta feed: beta
// clients poll /releases/latest, and release:publish syncs the four beta
// manifests there only after GitHub confirms the published prerelease.
// `--sync-beta-manifests` remains the recovery path for a published beta, and
// repairs a feed that an interrupted swap left incomplete or mixed.

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  REQUIRED_BETA_MANIFEST_NAMES,
  REQUIRED_MANIFEST_NAMES,
} from "./generate-updater-manifests.js";
import {
  assertUpdaterTargetArtifact,
  hasMinisignEnvelope,
  validateUpdaterManifest,
} from "./validate-updater-manifest.js";
import { assertStableReleaseOverridesAllowed } from "./release-policy.cjs";
import { verifyUpdaterSignatures } from "./updater-signature-verifier.js";

const require = createRequire(import.meta.url);
const {
  assertGitHubCliAuthenticated,
  githubApi,
  githubApiToFile,
  uploadReleaseAsset,
} = require("./github-cli.cjs");
const { selectDraftRelease } = require("./release-draft-metadata.cjs");
const {
  builtInstallerName,
  publishedInstallerArch,
  publishedNameForBuilt,
} = require("./release-assets.cjs");
const { releaseSigningKey } = require("./release-signer.cjs");

// The GitHub operations this script performs. The publish flow and tests pass
// their own.
const GITHUB = {
  api: githubApi,
  apiToFile: githubApiToFile,
  upload: uploadReleaseAsset,
  assertAuthenticated: assertGitHubCliAuthenticated,
};

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const releaseDir = path.join(root, "release");
const packageJson = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
const VERSION = String(packageJson.version || "").trim();
const TAG_NAME = `v${VERSION}`;
const REPO_OWNER = process.env.GH_REPO_OWNER || "BurntToasters";
const REPO_NAME = process.env.GH_REPO_NAME || "Arlet";
const NUMERIC = "(?:0|[1-9]\\d*)";
const BETA_VERSION = new RegExp(
  `^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}-beta\\.${NUMERIC}$`,
);
const STABLE_VERSION = new RegExp(`^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}$`);
const IS_PRERELEASE = BETA_VERSION.test(VERSION);
const HASH_BUFFER_BYTES = 1024 * 1024;
if (!IS_PRERELEASE && !STABLE_VERSION.test(VERSION)) {
  throw new Error(
    `Unsupported release version '${VERSION}'; Arlet releases use beta or stable only.`,
  );
}

const GPG_PASSPHRASE = process.env.GPG_PASSPHRASE;
const FORCE_UPLOAD = /^(1|true|yes|on)$/i.test(
  String(process.env.FORCE_UPLOAD || "").trim(),
);
const BETA_SYNC_LOCK_NAME = "arlet-beta-manifest-sync-lock";
const BETA_SYNC_LOCK_RETRIES = Math.max(
  1,
  Number.parseInt(process.env.BETA_SYNC_LOCK_RETRIES || "30", 10) || 30,
);
const BETA_SYNC_LOCK_DELAY_MS = Math.max(
  50,
  Number.parseInt(process.env.BETA_SYNC_LOCK_DELAY_MS || "2000", 10) || 2000,
);

function isExplicitTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || "").trim());
}

function currentReleaseCommit() {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    throw new Error("Could not resolve an exact release commit from git HEAD.");
  }
  return commit;
}

export function assertReleaseTargetsCommit(
  release,
  commit,
  { force = FORCE_UPLOAD, log = console, tag = TAG_NAME } = {},
) {
  if (release?.target_commitish === commit) return release;
  if (force) {
    log.warn(
      `WARNING: release ${tag} targets ${release?.target_commitish || "an unknown commit"}, not checked-out commit ${commit}; FORCE_UPLOAD is bypassing the commit fence.`,
    );
    return release;
  }
  throw new Error(
    `Release ${tag} targets ${release?.target_commitish || "an unknown commit"}, not checked-out commit ${commit}. Refusing to upload stale artifacts. Set FORCE_UPLOAD=1 only after inspecting the release.`,
  );
}

function releaseApiPath(suffix) {
  return `/repos/${REPO_OWNER}/${REPO_NAME}${suffix}`;
}

function getReleaseByTag(github, tag) {
  try {
    return github.api(
      "GET",
      releaseApiPath(`/releases/tags/${encodeURIComponent(tag)}`),
    );
  } catch (error) {
    if (error?.statusCode !== 404) throw error;
    const releases = [];
    for (let page = 1; page <= 20; page += 1) {
      const batch = github.api(
        "GET",
        releaseApiPath(`/releases?per_page=100&page=${page}`),
      );
      if (!Array.isArray(batch) || batch.length === 0) break;
      releases.push(...batch);
      if (batch.length < 100) break;
    }
    const draft = selectDraftRelease(releases, tag);
    if (draft) return draft;
    throw error;
  }
}

function listReleaseAssets(releaseId, github = GITHUB) {
  const results = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = github.api(
      "GET",
      releaseApiPath(`/releases/${releaseId}/assets?per_page=100&page=${page}`),
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    results.push(...batch);
    if (batch.length < 100) break;
  }
  return results;
}

function deleteReleaseAsset(assetId, github = GITHUB) {
  return github.api("DELETE", releaseApiPath(`/releases/assets/${assetId}`));
}

function renameReleaseAsset(assetId, name, github = GITHUB) {
  return github.api("PATCH", releaseApiPath(`/releases/assets/${assetId}`), {
    name,
  });
}

/** The asset operations the lock and the feed swap take, bound to one client. */
function releaseAssetHooks(github) {
  return {
    listAssets: (releaseId) => listReleaseAssets(releaseId, github),
    upload: (release, filePath) => uploadAsset(release, filePath, github),
    rename: (assetId, name) => renameReleaseAsset(assetId, name, github),
    remove: (assetId) => deleteReleaseAsset(assetId, github),
  };
}

export function isGitHubConflict(error) {
  return error?.statusCode === 409 || error?.statusCode === 422;
}

/** Updater targets for a published installer name (release-assets.cjs). */
function resolveUpdaterTargets(name) {
  if (!publishedInstallerArch(name)) return [];
  return [{ os: "windows", installer: "nsis" }];
}

function releaseArtifactSearchDirs() {
  const targetRoot = path.join(root, "src-tauri", "target");
  const directories = [path.join(targetRoot, "release", "bundle")];
  try {
    for (const entry of fs.readdirSync(targetRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        directories.push(
          path.join(targetRoot, entry.name, "release", "bundle"),
        );
      }
    }
  } catch {
    // The walker below reports the useful no-artifacts error when target is
    // absent or no release bundle has been built yet.
  }
  return directories;
}

function findArtifacts() {
  const results = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (entry.isFile() && /\.(exe|msi|sig|nsis\.zip)$/i.test(entry.name)) {
        results.push(full);
      }
    }
  };
  for (const directory of releaseArtifactSearchDirs()) walk(directory);
  return [...new Set(results)].sort();
}

/** Tauri's build output name; the build set must be exactly this version. */
function expectedInstallerName(arch) {
  return builtInstallerName(VERSION, arch);
}

function assertSignedInstallerSet(artifacts) {
  const names = new Set(artifacts.map((filePath) => path.basename(filePath)));
  const escapedVersion = VERSION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const allowed = new RegExp(
    `^Arlet_${escapedVersion}_(?:x64|arm64)-setup\\.exe(?:\\.sig)?$`,
    "i",
  );
  const unexpected = [...names].filter((name) => !allowed.test(name));
  if (unexpected.length > 0) {
    throw new Error(
      `Release artifact set contains unsupported file(s): ${unexpected.sort().join(", ")}. Only the two signed NSIS installers and their .sig sidecars may be uploaded.`,
    );
  }
  const missing = [];
  for (const arch of ["x64", "arm64"]) {
    const installer = expectedInstallerName(arch);
    if (!names.has(installer)) missing.push(installer);
    if (!names.has(`${installer}.sig`)) missing.push(`${installer}.sig`);
  }
  if (missing.length > 0) {
    throw new Error(
      `Release artifact set is incomplete; missing ${missing.join(", ")}. Build and sign both Windows arches first.`,
    );
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
  const descriptor = fs.openSync(filePath, "r");
  try {
    let bytesRead;
    do {
      bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead > 0) hash.update(buffer.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(descriptor);
  }
  return hash.digest("hex");
}

/**
 * The passphrase goes to gpg on stdin (`--passphrase-fd 0`); on the command
 * line it would be readable through the process list. Without one, gpg-agent
 * handles the key.
 */
/**
 * @param {string} filePath
 * @param {string} keyId
 * @param {string} [passphrase]
 * @returns {{ args: string[], options: import("node:child_process").SpawnSyncOptions }}
 */
export function gpgSignInvocation(filePath, keyId, passphrase) {
  const args = [
    "--batch",
    "--yes",
    "--armor",
    "--detach-sign",
    "--local-user",
    keyId,
    "--output",
    `${filePath}.asc`,
    filePath,
  ];
  if (!passphrase) {
    return { args, options: { cwd: root, stdio: "inherit" } };
  }
  return {
    args: ["--pinentry-mode", "loopback", "--passphrase-fd", "0", ...args],
    options: {
      cwd: root,
      stdio: ["pipe", "inherit", "inherit"],
      input: `${passphrase}
`,
    },
  };
}

function gpgSign(filePath) {
  const { args, options } = gpgSignInvocation(
    filePath,
    releaseSigningKey(),
    GPG_PASSPHRASE,
  );
  console.log(`[gpg-sign] Signing ${path.relative(root, filePath)}`);
  const result = spawnSync("gpg", args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`gpg exited with ${result.status} for ${filePath}`);
  }
}

function stageReleaseFiles(artifacts) {
  fs.mkdirSync(releaseDir, { recursive: true });
  const staged = [];
  for (const artifact of artifacts) {
    // Like Zinnia's cleanArtifactName: upload under the fixed published name
    // (Arlet-Windows-<arch>.exe[.sig]); the build set was already checked.
    const publishedName = publishedNameForBuilt(path.basename(artifact));
    if (!publishedName) {
      throw new Error(
        `Cannot map build output to a published installer name: ${path.basename(artifact)}`,
      );
    }
    const destination = path.join(releaseDir, publishedName);
    fs.copyFileSync(artifact, destination);
    staged.push(destination);
  }
  for (const name of REQUIRED_MANIFEST_NAMES) {
    const manifest = path.join(releaseDir, name);
    if (!fs.existsSync(manifest)) {
      throw new Error(
        `Missing generated updater manifest ${name}; run npm run release:updater-manifests after both architecture builds.`,
      );
    }
    staged.push(manifest);
  }
  return [...new Set(staged)].sort();
}

function verifyStagedUpdaterSignatures(files) {
  const byName = new Map();
  const signatureByBaseName = new Map();
  for (const filePath of files) {
    const name = path.basename(filePath);
    // The staging directory also contains manifests and checksum files. The
    // cryptographic verifier receives only updater installers; its fail-closed
    // resolver intentionally rejects unrelated files.
    if (resolveUpdaterTargets(name).length > 0) byName.set(name, filePath);
    if (name.endsWith(".sig")) {
      signatureByBaseName.set(name.slice(0, -4), filePath);
    }
  }
  return verifyUpdaterSignatures({
    root,
    releaseDir,
    byName,
    signatureByBaseName,
    resolveUpdaterTargets,
  });
}

function makeChecksums(files) {
  const sumsPath = path.join(releaseDir, "SHA256SUMS");
  const lines = files
    .map((filePath) => `${sha256File(filePath)}  ${path.basename(filePath)}`)
    .sort();
  fs.writeFileSync(sumsPath, `${lines.join("\n")}\n`, "utf8");
  return sumsPath;
}

export function normalizeUpdaterSignature(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  if (trimmed.includes("untrusted comment:")) {
    return Buffer.from(trimmed, "utf8").toString("base64");
  }
  return trimmed;
}

function validateBetaManifestFiles(filePaths, { version = VERSION } = {}) {
  const names = filePaths.map((filePath) => path.basename(filePath));
  const expected = [...REQUIRED_BETA_MANIFEST_NAMES].sort();
  const actual = [...new Set(names)].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(
      `Beta updater manifest set is incomplete; expected ${expected.join(", ")}, found ${actual.join(", ")}.`,
    );
  }
  for (const filePath of filePaths) {
    const name = path.basename(filePath);
    const manifest = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const errors = validateUpdaterManifest(manifest, name);
    if (errors.length > 0) {
      throw new Error(`${name} is invalid:\n${errors.join("\n")}`);
    }
    if (manifest.version !== version) {
      throw new Error(
        `${name} reports version ${manifest.version}, expected ${version}.`,
      );
    }
    for (const [target, entry] of Object.entries(manifest.platforms || {})) {
      const parsedUrl = new URL(entry.url);
      const expectedPrefix = `/${REPO_OWNER}/${REPO_NAME}/releases/download/v${version}/`;
      if (
        parsedUrl.protocol !== "https:" ||
        parsedUrl.hostname.toLowerCase() !== "github.com" ||
        parsedUrl.port !== "" ||
        !parsedUrl.pathname
          .toLowerCase()
          .startsWith(expectedPrefix.toLowerCase())
      ) {
        throw new Error(`${name} points outside release v${version}.`);
      }
      const artifactName = decodeURIComponent(
        parsedUrl.pathname.split("/").at(-1) || "",
      );
      assertUpdaterTargetArtifact(target, manifest.version, artifactName, name);
      if (!hasMinisignEnvelope(String(entry.signature || "").trim())) {
        throw new Error(
          `${name} has an invalid updater signature for ${target}.`,
        );
      }
    }
  }
}

const RELEASE_VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;

export function parseReleaseVersion(version) {
  const match = String(version || "").match(RELEASE_VERSION_PATTERN);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    beta: match[4] === undefined ? null : Number(match[4]),
  };
}

export function compareReleaseVersions(left, right) {
  const leftParsed = parseReleaseVersion(left);
  const rightParsed = parseReleaseVersion(right);
  if (!leftParsed || !rightParsed) {
    throw new Error(
      `Cannot compare malformed release versions ${left} and ${right}.`,
    );
  }
  for (const component of ["major", "minor", "patch"]) {
    if (leftParsed[component] !== rightParsed[component]) {
      return leftParsed[component] < rightParsed[component] ? -1 : 1;
    }
  }
  if (leftParsed.beta === null || rightParsed.beta === null) {
    if (leftParsed.beta === rightParsed.beta) return 0;
    return leftParsed.beta === null ? 1 : -1;
  }
  if (leftParsed.beta === rightParsed.beta) return 0;
  return leftParsed.beta < rightParsed.beta ? -1 : 1;
}

const PREVIOUS_ASSET_NAME = /^(?:default\.)?arlet-previous-[^-]+-(.+)$/i;

/** The live feed name an asset holds or held, or null for unrelated assets. */
function betaFeedName(assetName) {
  const name = String(assetName || "");
  const feedName = PREVIOUS_ASSET_NAME.exec(name)?.[1] ?? name;
  return REQUIRED_BETA_MANIFEST_NAMES.includes(feedName) ? feedName : null;
}

/** The version of one beta feed manifest; throws unless it is fully valid. */
export function readBetaManifestVersion(name, body) {
  let manifest;
  try {
    manifest = typeof body === "string" ? JSON.parse(body) : body;
  } catch (error) {
    throw new Error(
      `${name} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const errors = validateUpdaterManifest(manifest, name);
  if (errors.length > 0) {
    throw new Error(`${name} is invalid:\n${errors.join("\n")}`);
  }
  if (!parseReleaseVersion(manifest.version)) {
    throw new Error(
      `${name} has malformed release version ${manifest.version}.`,
    );
  }
  for (const [target, entry] of Object.entries(manifest.platforms || {})) {
    const parsedUrl = new URL(entry.url);
    const expectedPrefix = `/${REPO_OWNER}/${REPO_NAME}/releases/download/v${manifest.version}/`;
    if (
      parsedUrl.protocol !== "https:" ||
      parsedUrl.hostname.toLowerCase() !== "github.com" ||
      parsedUrl.port !== "" ||
      parsedUrl.username ||
      parsedUrl.password ||
      parsedUrl.hash ||
      !parsedUrl.pathname.toLowerCase().startsWith(expectedPrefix.toLowerCase())
    ) {
      throw new Error(
        `${name} platform ${target} points outside release v${manifest.version}.`,
      );
    }
  }
  return manifest.version;
}

export function assertBetaFeedNotDowngraded(candidateVersion, knownVersions) {
  const candidate = parseReleaseVersion(candidateVersion);
  if (!candidate || candidate.beta === null) {
    throw new Error(
      `Candidate ${candidateVersion} is not a valid beta release version.`,
    );
  }
  if (!Array.isArray(knownVersions) || knownVersions.length === 0) {
    throw new Error(
      "Found no live or previous beta manifest, so this sync cannot rule out a downgrade. Restore the four beta manifests of the release the feed should serve, then retry.",
    );
  }
  const newest = knownVersions.reduce((highest, version) =>
    compareReleaseVersions(version, highest) > 0 ? version : highest,
  );
  if (compareReleaseVersions(candidateVersion, newest) < 0) {
    throw new Error(
      `Candidate beta ${candidateVersion} is older than ${newest}, the newest version on the live feed; refusing to replace the feed.`,
    );
  }
  return true;
}

function uploadAsset(release, filePath, github = GITHUB) {
  return github.upload(release.upload_url, filePath);
}

async function uploadAssetWithReplace(release, filePath, github) {
  try {
    return await uploadAsset(release, filePath, github);
  } catch (error) {
    if (!isGitHubConflict(error) || !release.draft) throw error;
    const name = path.basename(filePath);
    const existing = listReleaseAssets(release.id, github).find(
      (asset) => asset?.name === name && typeof asset.id === "number",
    );
    if (!existing) throw error;
    await deleteReleaseAsset(existing.id, github);
    return uploadAsset(release, filePath, github);
  }
}

async function uploadAll(release, files, github) {
  for (const filePath of files) {
    await uploadAssetWithReplace(release, filePath, github);
    console.log(`[gpg-sign] Uploaded ${path.basename(filePath)}`);
  }
}

/**
 * @param {*} release
 * @param {*} files
 * @param {{
 *   assertStillHeld?: () => unknown,
 *   listAssets?: (...args: any[]) => any,
 *   upload?: (...args: any[]) => any,
 *   rename?: (...args: any[]) => any,
 *   remove?: (...args: any[]) => any,
 * }} [hooks]
 */
export async function replaceReleaseAssetsTransactionally(
  release,
  files,
  {
    assertStillHeld,
    listAssets = listReleaseAssets,
    upload = uploadAsset,
    rename = renameReleaseAsset,
    remove = deleteReleaseAsset,
  } = {},
) {
  assertStableReleaseOverridesAllowed(process.env, VERSION);
  if (files.length === 0) return;
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-release-replace-"),
  );
  const token = crypto.randomBytes(8).toString("hex");
  const staged = [];
  const swapped = [];
  let committed = false;
  try {
    const assets = await listAssets(release.id);
    const assertHeld = async () => {
      if (typeof assertStillHeld === "function") await assertStillHeld();
    };
    for (const filePath of files) {
      const name = path.basename(filePath);
      const existing = assets.find((asset) => asset?.name === name);
      const stagedName = `arlet-pending-${token}-${name}`;
      const stagedPath = path.join(temporaryDirectory, stagedName);
      fs.copyFileSync(filePath, stagedPath);
      const uploaded = await upload(release, stagedPath);
      if (!uploaded || typeof uploaded.id !== "number") {
        throw new Error(`GitHub did not identify staged asset ${stagedName}.`);
      }
      staged.push({
        name,
        existing: existing && typeof existing.id === "number" ? existing : null,
        uploaded,
        backupName: `arlet-previous-${token}-${name}`,
        previousRenamed: false,
      });
    }
    await assertHeld();

    for (const item of staged) {
      await assertHeld();
      if (item.existing) {
        await rename(item.existing.id, item.backupName);
        item.previousRenamed = true;
      }
      try {
        await assertHeld();
        await rename(item.uploaded.id, item.name);
      } catch (error) {
        if (item.existing) {
          try {
            await rename(item.existing.id, item.name);
            item.previousRenamed = false;
          } catch {
            // The cleanup below retries this and reports the failure.
          }
        }
        throw error;
      }
      swapped.push(item);
    }

    // Every live name now points at the staged replacement. This is the
    // transaction commit point: cleanup failures or a lock loss after here
    // must never roll back an already complete feed swap.
    committed = true;
    for (const item of staged) {
      if (!item.existing) continue;
      try {
        await remove(item.existing.id);
      } catch (error) {
        console.warn(
          `Could not remove previous feed asset ${item.backupName}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  } catch (error) {
    if (committed) throw error;
    const rollbackErrors = [];
    for (const item of [...swapped].reverse()) {
      try {
        if (item.existing) {
          await rename(
            item.uploaded.id,
            `arlet-rollback-${token}-${item.name}`,
          );
          await rename(item.existing.id, item.name);
          item.previousRenamed = false;
        }
        await remove(item.uploaded.id);
      } catch (rollbackError) {
        rollbackErrors.push(
          `${item.name}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        );
      }
    }
    const swappedIds = new Set(swapped.map((item) => item.uploaded.id));
    for (const item of staged) {
      if (swappedIds.has(item.uploaded.id)) continue;
      try {
        if (item.existing && item.previousRenamed) {
          await rename(item.existing.id, item.name);
          item.previousRenamed = false;
        }
        await remove(item.uploaded.id);
      } catch (cleanupError) {
        rollbackErrors.push(
          `${item.name} staged cleanup: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    }
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}${
        rollbackErrors.length
          ? `; live-feed rollback failed: ${rollbackErrors.join("; ")}. Run npm run release:sync-beta-manifests to repair the feed`
          : ""
      }`,
    );
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

export function isTransactionalStagingAssetName(name) {
  return /^(?:default\.)?arlet-(?:pending|previous|rollback)-/i.test(
    String(name || ""),
  );
}

async function removeAssetBestEffort(
  asset,
  label,
  remove = deleteReleaseAsset,
) {
  if (!asset || typeof asset.id !== "number") return;
  try {
    await remove(asset.id);
  } catch (error) {
    console.warn(
      `Could not remove ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function syncLockRemovalHint(release, lock) {
  const where = `release ${release?.tag_name || release?.id}`;
  if (typeof lock?.id !== "number") {
    return `asset ${BETA_SYNC_LOCK_NAME} on ${where}`;
  }
  const endpoint = releaseApiPath(`/releases/assets/${lock.id}`).slice(1);
  return `asset ${BETA_SYNC_LOCK_NAME} (id ${lock.id}, created ${lock.created_at || "at an unknown time"}) on ${where} with: gh api --method DELETE ${endpoint}`;
}

async function findSyncLock(release, listAssets = listReleaseAssets) {
  return (await listAssets(release.id)).find(
    (asset) => asset?.name === BETA_SYNC_LOCK_NAME,
  );
}

async function assertOwnsSyncLock(
  release,
  acquired,
  listAssets = listReleaseAssets,
) {
  if (!acquired || typeof acquired.id !== "number") {
    throw new Error("Beta-manifest synchronization lock was not acquired.");
  }
  const current = await findSyncLock(release, listAssets);
  if (!current || current.id !== acquired.id) {
    throw new Error(
      "Lost the beta-manifest synchronization lock before mutating live feeds.",
    );
  }
}

export async function withBetaManifestSyncLock(
  release,
  operation,
  {
    listAssets = listReleaseAssets,
    upload = uploadAsset,
    remove = deleteReleaseAsset,
    retries = BETA_SYNC_LOCK_RETRIES,
    delayMs = BETA_SYNC_LOCK_DELAY_MS,
  } = {},
) {
  assertStableReleaseOverridesAllowed(process.env, VERSION);
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-beta-sync-lock-"),
  );
  const lockPath = path.join(temporaryDirectory, BETA_SYNC_LOCK_NAME);
  fs.writeFileSync(
    lockPath,
    `${JSON.stringify({
      tag: TAG_NAME,
      pid: process.pid,
      token: crypto.randomBytes(16).toString("hex"),
      createdAt: new Date().toISOString(),
    })}\n`,
  );
  let acquired = null;
  try {
    for (let attempt = 1; attempt <= retries; attempt += 1) {
      try {
        acquired = await upload(release, lockPath);
        break;
      } catch (error) {
        if (!isGitHubConflict(error)) throw error;
        if (attempt === retries) {
          let lock;
          try {
            lock = await findSyncLock(release, listAssets);
          } catch {
            // The timeout is the error to report; the name is still known.
          }
          throw new Error(
            `Timed out waiting for another beta-manifest synchronization. Only after confirming no release VM is active, delete ${syncLockRemovalHint(release, lock)}`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    if (!acquired) {
      throw new Error(
        "Could not acquire the beta-manifest synchronization lock.",
      );
    }
    const assertOwns = () => assertOwnsSyncLock(release, acquired, listAssets);
    await assertOwns();
    return await operation({
      assertStillHeld: assertOwns,
    });
  } finally {
    if (acquired && typeof acquired.id === "number") {
      // Deleting by id only ever removes this run's own lock, so there is no
      // lookup whose failure could replace the operation's error.
      try {
        await remove(acquired.id);
      } catch (error) {
        console.warn(
          `Could not remove the beta-manifest synchronization lock: ${error instanceof Error ? error.message : String(error)}. Delete ${syncLockRemovalHint(release, acquired)}`,
        );
      }
    }
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function cleanupTransactionalStagingAssets(release, hooks) {
  let assets;
  try {
    assets = await hooks.listAssets(release.id);
  } catch (error) {
    console.warn(
      `Could not list orphan feed assets after commit: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  for (const asset of assets.filter((item) =>
    isTransactionalStagingAssetName(item?.name),
  )) {
    await removeAssetBestEffort(
      asset,
      `orphan feed asset ${asset.name}`,
      hooks.remove,
    );
  }
}

/**
 * Every version the live beta feed serves, or served before an unfinished swap.
 * A missing or mixed set is repairable; an unreadable manifest is not.
 */
async function readBetaFeedVersions(release, github) {
  const assets = listReleaseAssets(release.id, github).filter((asset) =>
    betaFeedName(asset?.name),
  );
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-live-beta-manifests-"),
  );
  try {
    const versions = [];
    const liveVersions = [];
    for (const asset of assets) {
      const manifestPath = path.join(temporaryDirectory, `${asset.id}.json`);
      downloadAssetToFile(asset, manifestPath, github);
      const feedName = betaFeedName(asset.name);
      let version;
      try {
        version = readBetaManifestVersion(
          feedName,
          fs.readFileSync(manifestPath, "utf8"),
        );
      } catch (error) {
        throw new Error(
          `Beta feed asset ${asset.name} (id ${asset.id}) cannot be read, so a downgrade cannot be ruled out: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      versions.push(version);
      if (asset.name === feedName) liveVersions.push(version);
    }
    if (
      liveVersions.length !== REQUIRED_BETA_MANIFEST_NAMES.length ||
      new Set(liveVersions).size !== 1
    ) {
      console.warn(
        `[gpg-sign] The live beta feed is incomplete or mixed (${liveVersions.length} manifests: ${[...new Set(liveVersions)].join(", ") || "none"}); repairing it.`,
      );
    }
    return versions;
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

async function syncBetaManifestsToLatestStable(
  uploadedFiles,
  currentReleaseId,
  { github, version, lock },
) {
  assertStableReleaseOverridesAllowed(process.env, version);
  const betaManifests = uploadedFiles.filter((filePath) =>
    REQUIRED_BETA_MANIFEST_NAMES.includes(path.basename(filePath)),
  );
  validateBetaManifestFiles(betaManifests, { version });

  let latestStable;
  try {
    latestStable = github.api("GET", releaseApiPath("/releases/latest"));
  } catch (error) {
    throw new Error(
      `Could not load latest stable release for beta manifest sync. Publish a stable release first: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (
    !latestStable?.id ||
    !latestStable?.upload_url ||
    latestStable.draft ||
    latestStable.prerelease
  ) {
    throw new Error(
      "No published stable release is available at /releases/latest; publish a stable release before creating a beta feed.",
    );
  }
  if (latestStable.id === currentReleaseId) {
    throw new Error(
      "The beta release is also /releases/latest; publish a stable release before syncing beta manifests.",
    );
  }

  const hooks = releaseAssetHooks(github);
  await withBetaManifestSyncLock(
    latestStable,
    async ({ assertStillHeld }) => {
      await assertStillHeld();
      const feedVersions = await readBetaFeedVersions(latestStable, github);
      // Re-assert ownership after the downloads. The comparison must happen
      // while this lock is still ours and before any live name is swapped.
      await assertStillHeld();
      assertBetaFeedNotDowngraded(version, feedVersions);
      await replaceReleaseAssetsTransactionally(latestStable, betaManifests, {
        ...hooks,
        assertStillHeld,
      });
      await assertStillHeld();
      await cleanupTransactionalStagingAssets(latestStable, hooks);
    },
    { ...hooks, ...lock },
  );
  for (const filePath of betaManifests) {
    console.log(`[gpg-sign] Synced ${path.basename(filePath)} to /latest`);
  }
}

function downloadAssetToFile(asset, destination, github) {
  github.apiToFile(
    "GET",
    releaseApiPath(`/releases/assets/${asset.id}`),
    destination,
  );
}

async function loadPublishedBetaManifests(
  release,
  { github, version, verifySignatures },
) {
  const tag = `v${version}`;
  const assets = listReleaseAssets(release.id, github);
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const missing = REQUIRED_BETA_MANIFEST_NAMES.filter(
    (name) => !byName.has(name),
  );
  if (missing.length > 0) {
    throw new Error(
      `Published beta release ${tag} is missing updater manifest(s): ${missing.join(", ")}.`,
    );
  }
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-beta-manifests-"),
  );
  const files = [];
  const artifactPaths = new Map();
  const signaturePaths = new Map();
  try {
    for (const name of REQUIRED_BETA_MANIFEST_NAMES) {
      const manifestPath = path.join(temporaryDirectory, name);
      downloadAssetToFile(byName.get(name), manifestPath, github);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const errors = validateUpdaterManifest(manifest, name);
      if (errors.length > 0) {
        throw new Error(`${name} is invalid:\n${errors.join("\n")}`);
      }
      if (manifest.version !== version) {
        throw new Error(`${name} does not report ${version}.`);
      }
      for (const [target, entry] of Object.entries(manifest.platforms || {})) {
        const parsedUrl = new URL(entry.url);
        const expectedPrefix = `/${REPO_OWNER}/${REPO_NAME}/releases/download/${tag}/`;
        if (
          parsedUrl.protocol !== "https:" ||
          parsedUrl.hostname.toLowerCase() !== "github.com" ||
          parsedUrl.port !== "" ||
          !parsedUrl.pathname
            .toLowerCase()
            .startsWith(expectedPrefix.toLowerCase())
        ) {
          throw new Error(`${name} points outside release ${tag}.`);
        }
        const artifactName = decodeURIComponent(
          parsedUrl.pathname.split("/").at(-1) || "",
        );
        assertUpdaterTargetArtifact(
          target,
          manifest.version,
          artifactName,
          name,
        );
        if (!byName.has(artifactName)) {
          throw new Error(
            `${name} references missing published artifact ${artifactName}.`,
          );
        }
        const sidecar = byName.get(`${artifactName}.sig`);
        if (!sidecar) {
          throw new Error(`${name} references missing ${artifactName}.sig.`);
        }
        if (!artifactPaths.has(artifactName)) {
          const artifactPath = path.join(temporaryDirectory, artifactName);
          downloadAssetToFile(byName.get(artifactName), artifactPath, github);
          if (fs.statSync(artifactPath).size === 0) {
            throw new Error(`Published artifact ${artifactName} is empty.`);
          }
          artifactPaths.set(artifactName, artifactPath);
        }
        const sidecarPath = path.join(
          temporaryDirectory,
          `${artifactName}.sig`,
        );
        if (!signaturePaths.has(artifactName)) {
          downloadAssetToFile(sidecar, sidecarPath, github);
          signaturePaths.set(artifactName, sidecarPath);
        }
        if (
          normalizeUpdaterSignature(
            fs.readFileSync(signaturePaths.get(artifactName), "utf8"),
          ) !== String(entry.signature).trim()
        ) {
          throw new Error(
            `${name} signature does not match ${artifactName}.sig.`,
          );
        }
      }
      files.push(manifestPath);
    }
    verifySignatures({
      root,
      releaseDir: temporaryDirectory,
      byName: artifactPaths,
      signatureByBaseName: signaturePaths,
      resolveUpdaterTargets,
    });
    return { files, temporaryDirectory };
  } catch (error) {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Also the recovery command: it can be rerun after an interrupted swap.
 *
 * @param {{
 *   github?: typeof GITHUB,
 *   version?: string,
 *   commit?: string,
 *   verifySignatures?: (options: any) => unknown,
 *   lock?: { retries?: number, delayMs?: number },
 * }} [options]
 */
export async function syncBetaManifestsAfterPublish({
  github = GITHUB,
  version = VERSION,
  commit,
  verifySignatures = verifyUpdaterSignatures,
  lock = {},
} = {}) {
  assertStableReleaseOverridesAllowed(process.env, version);
  if (!BETA_VERSION.test(version)) {
    throw new Error(
      "release:sync-beta-manifests is only valid for beta versions; stable releases already publish both feed families.",
    );
  }
  github.assertAuthenticated();
  const tag = `v${version}`;
  const release = getReleaseByTag(github, tag);
  if (!release?.id || release.draft || !release.published_at) {
    throw new Error(
      `Published release ${tag} was not found. Publish the beta draft, then retry release:sync-beta-manifests.`,
    );
  }
  if (!release.prerelease) {
    throw new Error(
      `Release ${tag} is published as stable; refusing to sync a beta feed from a non-prerelease release.`,
    );
  }
  assertReleaseTargetsCommit(release, commit ?? currentReleaseCommit(), {
    tag,
  });
  const loaded = await loadPublishedBetaManifests(release, {
    github,
    version,
    verifySignatures,
  });
  try {
    await syncBetaManifestsToLatestStable(loaded.files, release.id, {
      github,
      version,
      lock,
    });
  } finally {
    fs.rmSync(loaded.temporaryDirectory, { recursive: true, force: true });
  }
}

/** Stages, verifies, checksums, and GPG-signs this checkout's Windows build. */
function buildSignedReleaseFiles() {
  const artifacts = findArtifacts();
  if (artifacts.length === 0) {
    throw new Error(
      "No signed Windows artifacts found under src-tauri/target.",
    );
  }
  assertSignedInstallerSet(artifacts);
  const staged = stageReleaseFiles(artifacts);
  console.log("[gpg-sign] Verifying Tauri updater signatures...");
  verifyStagedUpdaterSignatures(staged);
  const checksumPath = makeChecksums(staged);
  staged.push(checksumPath);
  for (const filePath of [...staged]) {
    gpgSign(filePath);
    staged.push(`${filePath}.asc`);
  }
  return staged;
}

/**
 * Uploads to the exact-version draft only; the live feed is never touched.
 *
 * @param {{
 *   github?: typeof GITHUB,
 *   version?: string,
 *   commit?: string,
 *   prepare?: () => string[],
 * }} [options]
 */
export async function uploadSignedDraft({
  github = GITHUB,
  version = VERSION,
  commit,
  prepare = buildSignedReleaseFiles,
} = {}) {
  assertStableReleaseOverridesAllowed(process.env, version);
  github.assertAuthenticated();
  const releaseCommit = commit ?? currentReleaseCommit();
  const tag = `v${version}`;
  const prerelease = BETA_VERSION.test(version);
  const release = getReleaseByTag(github, tag);
  if (!release?.draft) {
    throw new Error(`Release ${tag} is not a draft; refusing to upload.`);
  }
  assertReleaseTargetsCommit(release, releaseCommit, { tag });
  if (Boolean(release.prerelease) !== prerelease) {
    throw new Error(
      `Draft ${tag} prerelease=${release.prerelease}, expected ${prerelease}; recreate it with npm run release:draft.`,
    );
  }

  await uploadAll(release, prepare(), github);
  if (prerelease) {
    console.log(
      "[gpg-sign] Beta feed updates when the draft is published (npm run release:publish).",
    );
  }
  console.log(`[gpg-sign] Done: ${tag} uploaded as draft.`);
}

function isDirectExecution() {
  return Boolean(
    process.argv[1] &&
    pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url,
  );
}

if (isDirectExecution()) {
  const run = process.argv.includes("--sync-beta-manifests")
    ? syncBetaManifestsAfterPublish
    : uploadSignedDraft;
  run().catch((error) => {
    console.error(
      `[gpg-sign] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}

export {
  BETA_SYNC_LOCK_NAME,
  IS_PRERELEASE,
  REQUIRED_BETA_MANIFEST_NAMES,
  assertSignedInstallerSet,
  currentReleaseCommit,
  findArtifacts,
  isExplicitTruthy,
  listReleaseAssets,
  resolveUpdaterTargets,
};
