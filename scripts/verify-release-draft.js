#!/usr/bin/env node
// Read-only whole-draft release gate. It verifies the exact release identity,
// the stable+beta Windows manifest matrix, every referenced installer and
// Tauri updater sidecar, and the checksum/signature sidecars before publish.
//
// Usage: npm run release:verify:draft
// `--verify-artifacts` additionally downloads referenced installers, checks
// SHA256SUMS, every .asc signature, Authenticode, and verifies Tauri signatures
// cryptographically. `--allow-unsigned-beta` accepts a beta whose installers
// carry no Authenticode signature. No GitHub state is mutated.

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  REQUIRED_BETA_MANIFEST_NAMES,
  REQUIRED_MANIFEST_NAMES,
  REQUIRED_STABLE_MANIFEST_NAMES,
} from "./generate-updater-manifests.js";
import {
  assertUpdaterTargetArtifact,
  hasMinisignEnvelope,
  validateUpdaterManifest,
} from "./validate-updater-manifest.js";
import { resolveUpdaterTargets } from "./gpg-sign.js";
import { verifyUpdaterSignatures } from "./updater-signature-verifier.js";
import { assertStableReleaseOverridesAllowed } from "./release-policy.cjs";

const require = createRequire(import.meta.url);
const {
  assertGitHubCliAuthenticated,
  githubApi,
  githubApiToFile,
} = require("./github-cli.cjs");
const {
  readChangelogReleaseBody,
  readChangelogSection,
} = require("./changelog.cjs");
const {
  assertExistingTagTargetsCommit,
  selectDraftRelease,
} = require("./release-draft-metadata.cjs");
const { publishedInstallerArch } = require("./release-assets.cjs");
const { expectedReleaseSigner } = require("./release-signer.cjs");

// Re-exported so existing imports keep working; the logic lives in the helper.
export { expectedReleaseSigner };

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const packageJson = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
const VERSION = String(packageJson.version || "").trim();
const TAG_NAME = `v${VERSION}`;
const REPO_OWNER = process.env.GH_REPO_OWNER || "BurntToasters";
const REPO_NAME = process.env.GH_REPO_NAME || "Arlet";
const REPO = `${REPO_OWNER}/${REPO_NAME}`;
const HASH_BUFFER_BYTES = 1024 * 1024;

function isPrereleaseVersion(version) {
  return /^\d+\.\d+\.\d+-beta\.\d+$/.test(String(version || ""));
}

function isExplicitTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || "").trim());
}

export function requiredDraftStableManifestNames() {
  return [...REQUIRED_STABLE_MANIFEST_NAMES];
}

export function requiredDraftBetaManifestNames() {
  return [...REQUIRED_BETA_MANIFEST_NAMES];
}

export function requiredDraftManifestNames() {
  return [...REQUIRED_MANIFEST_NAMES].sort();
}

/**
 * Published installers in the draft (Arlet-Windows-<arch>.exe). The names are
 * fixed; the draft tag and the manifest URLs bind them to the version.
 */
export function requiredDraftInstallerNames(assetNames = []) {
  return [
    ...new Set(
      assetNames.filter((name) => Boolean(publishedInstallerArch(name))),
    ),
  ].sort();
}

export function requiredDraftSidecarNames(installers) {
  return installers.flatMap((name) => [`${name}.sig`, `${name}.asc`]);
}

export function requiredDraftChecksumNames(installers, manifests) {
  return [...installers.flatMap((name) => [name, `${name}.sig`]), ...manifests];
}

/** Files the release signs one by one, each with a detached `.asc`. */
function draftSignedAssetNames({ installers, manifests }) {
  return [
    ...installers,
    ...installers.map((name) => `${name}.sig`),
    ...manifests,
  ];
}

export function draftVerificationDownloadNames(shape) {
  const signed = draftSignedAssetNames(shape);
  return [
    ...new Set([
      ...signed,
      ...signed.map((name) => `${name}.asc`),
      "SHA256SUMS",
      "SHA256SUMS.asc",
    ]),
  ];
}

export function isSafeArtifactName(name) {
  return Boolean(
    name &&
    name === path.posix.basename(name) &&
    name === path.win32.basename(name) &&
    !path.posix.isAbsolute(name) &&
    !path.win32.isAbsolute(name) &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes(":") &&
    name !== "." &&
    name !== "..",
  );
}

function normalizeUpdaterSignature(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  return trimmed.includes("untrusted comment:")
    ? Buffer.from(trimmed, "utf8").toString("base64")
    : trimmed;
}

/**
 * The version in a signature's trusted comment (tab separated `key:value`
 * fields, as the updater plugin reads it), or null.
 */
function signedUpdaterVersion(signature) {
  const comment = Buffer.from(signature, "base64")
    .toString("utf8")
    .trim()
    .split(/\r?\n/)[2]
    ?.replace(/^trusted comment: /, "");
  const field = comment
    ?.split("\t")
    .find((entry) => entry.startsWith("version:"));
  return field ? field.slice("version:".length) : null;
}

export function assertManifestAssetReferences(
  manifest,
  manifestName,
  assetNames,
  {
    repoOwner = REPO_OWNER,
    repoName = REPO_NAME,
    tag = TAG_NAME,
    signatures = new Map(),
  } = {},
) {
  const present = new Set(assetNames);
  const platforms = manifest?.platforms;
  if (
    !platforms ||
    typeof platforms !== "object" ||
    Array.isArray(platforms) ||
    Object.keys(platforms).length === 0
  ) {
    throw new Error(`${manifestName} has no platform entries.`);
  }
  for (const [target, entry] of Object.entries(platforms)) {
    if (!entry || typeof entry.url !== "string") {
      throw new Error(
        `${manifestName} platform ${target} has no download URL.`,
      );
    }
    if (!hasMinisignEnvelope(String(entry.signature || "").trim())) {
      throw new Error(
        `${manifestName} platform ${target} has an invalid updater signature.`,
      );
    }
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      throw new Error(`${manifestName} platform ${target} has an invalid URL.`);
    }
    const expectedPrefix = `/${repoOwner}/${repoName}/releases/download/${tag}/`;
    if (
      url.protocol !== "https:" ||
      url.hostname.toLowerCase() !== "github.com" ||
      url.port !== "" ||
      url.username ||
      url.password ||
      url.hash ||
      !url.pathname.toLowerCase().startsWith(expectedPrefix.toLowerCase())
    ) {
      throw new Error(
        `${manifestName} platform ${target} points outside ${tag}.`,
      );
    }
    const artifactName = decodeURIComponent(
      url.pathname.split("/").at(-1) || "",
    );
    if (!isSafeArtifactName(artifactName)) {
      throw new Error(
        `${manifestName} platform ${target} has an unsafe artifact name.`,
      );
    }
    assertUpdaterTargetArtifact(
      target,
      manifest.version,
      artifactName,
      manifestName,
    );
    if (!present.has(artifactName)) {
      throw new Error(
        `${manifestName} references missing artifact ${artifactName}.`,
      );
    }
    const sidecarName = `${artifactName}.sig`;
    if (!present.has(sidecarName)) {
      throw new Error(
        `${manifestName} references missing updater sidecar ${sidecarName}.`,
      );
    }
    if (signatures.has(artifactName)) {
      const expected = normalizeUpdaterSignature(signatures.get(artifactName));
      if (expected !== String(entry.signature).trim()) {
        throw new Error(
          `${manifestName} signature does not match ${sidecarName}.`,
        );
      }
    }
    // Without a signed version, an old installer could be offered under a new
    // version number.
    const signedVersion = signedUpdaterVersion(String(entry.signature).trim());
    if (signedVersion === null) {
      throw new Error(
        `${manifestName} platform ${target} updater signature carries no version; sign with tauri build, or tauri signer sign --app-version.`,
      );
    }
    if (signedVersion.replace(/^v/, "") !== manifest.version) {
      throw new Error(
        `${manifestName} platform ${target} was signed for version ${signedVersion}, not ${manifest.version}.`,
      );
    }
  }
  return true;
}

export function assertDraftReleaseShape({
  release,
  assetNames,
  version = VERSION,
  headCommit = null,
}) {
  const tag = `v${version}`;
  if (!Array.isArray(assetNames)) {
    throw new Error(`Release ${tag} asset names must be an array.`);
  }
  if (new Set(assetNames).size !== assetNames.length) {
    throw new Error(`Release ${tag} contains duplicate asset names.`);
  }
  if (!release?.draft) {
    throw new Error(`Release ${tag} must still be a draft for verification.`);
  }
  if (
    release.tag_name !== tag &&
    !/^untagged-[0-9a-f]{20}$/i.test(String(release.tag_name || ""))
  ) {
    throw new Error(
      `Release ${tag} has unexpected tag ${release.tag_name || "unknown"}.`,
    );
  }
  if (Boolean(release.prerelease) !== isPrereleaseVersion(version)) {
    throw new Error(
      `Release ${tag} prerelease=${release.prerelease} does not match version ${version}.`,
    );
  }
  if (
    headCommit &&
    release.target_commitish !== headCommit &&
    !isExplicitTruthy(process.env.FORCE_UPLOAD)
  ) {
    throw new Error(
      `Release ${tag} targets ${release.target_commitish || "an unknown commit"}, not HEAD ${headCommit}.`,
    );
  }
  const present = new Set(assetNames);
  const missingManifests = requiredDraftManifestNames().filter(
    (name) => !present.has(name),
  );
  if (missingManifests.length > 0) {
    throw new Error(
      `Draft ${tag} is missing updater manifests: ${missingManifests.join(", ")}.`,
    );
  }
  const installers = requiredDraftInstallerNames(assetNames);
  const arches = new Set(
    installers.map((name) => publishedInstallerArch(name)),
  );
  if (!arches.has("x64") || !arches.has("arm64")) {
    throw new Error(
      `Draft ${tag} must contain both x64 and arm64 NSIS installers.`,
    );
  }
  const missingSidecars = requiredDraftSidecarNames(installers).filter(
    (name) => !present.has(name),
  );
  if (missingSidecars.length > 0) {
    throw new Error(
      `Draft ${tag} is missing installer sidecars: ${missingSidecars.join(", ")}.`,
    );
  }
  const missingUpdaterSidecarSignatures = installers
    .map((name) => `${name}.sig.asc`)
    .filter((name) => !present.has(name));
  if (missingUpdaterSidecarSignatures.length > 0) {
    throw new Error(
      `Draft ${tag} is missing GPG signatures for updater sidecars: ${missingUpdaterSidecarSignatures.join(", ")}.`,
    );
  }
  const missingManifestSignatures = requiredDraftManifestNames()
    .map((name) => `${name}.asc`)
    .filter((name) => !present.has(name));
  if (missingManifestSignatures.length > 0) {
    throw new Error(
      `Draft ${tag} is missing manifest signatures: ${missingManifestSignatures.join(", ")}.`,
    );
  }
  for (const name of ["SHA256SUMS", "SHA256SUMS.asc"]) {
    if (!present.has(name)) {
      throw new Error(`Draft ${tag} is missing required asset ${name}.`);
    }
  }
  const expectedAssetNames = new Set([
    ...installers,
    ...requiredDraftSidecarNames(installers),
    ...installers.map((name) => `${name}.sig.asc`),
    ...requiredDraftManifestNames(),
    ...requiredDraftManifestNames().map((name) => `${name}.asc`),
    "SHA256SUMS",
    "SHA256SUMS.asc",
  ]);
  const unknownAssets = assetNames.filter(
    (name) => !expectedAssetNames.has(name),
  );
  if (unknownAssets.length > 0) {
    throw new Error(
      `Draft ${tag} contains unknown release asset(s): ${unknownAssets.join(", ")}.`,
    );
  }
  return { installers, manifests: requiredDraftManifestNames() };
}

function currentReleaseCommit() {
  const { execFileSync } = require("node:child_process");
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function listReleaseAssets(releaseId) {
  const assets = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = githubApi(
      "GET",
      `/repos/${REPO}/releases/${releaseId}/assets?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    assets.push(...batch);
    if (batch.length < 100) break;
  }
  return assets;
}

function getDraftRelease() {
  try {
    return githubApi(
      "GET",
      `/repos/${REPO}/releases/tags/${encodeURIComponent(TAG_NAME)}`,
    );
  } catch (error) {
    if (error?.statusCode !== 404) throw error;
    const releases = [];
    for (let page = 1; page <= 20; page += 1) {
      const batch = githubApi(
        "GET",
        `/repos/${REPO}/releases?per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch) || batch.length === 0) break;
      releases.push(...batch);
      if (batch.length < 100) break;
    }
    const draft = selectDraftRelease(releases, TAG_NAME);
    if (draft) return draft;
    throw error;
  }
}

function downloadAsset(asset, destination) {
  githubApiToFile(
    "GET",
    `/repos/${REPO}/releases/assets/${asset.id}`,
    destination,
  );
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
 * `mutable` names must be listed in SHA256SUMS but are not hash-checked:
 * a stable release's beta manifests are replaced by later beta syncs.
 */
export function verifyChecksums(
  sumText,
  downloaded,
  expectedNames = [],
  { mutable = [] } = {},
) {
  const mutableNames = new Set(mutable);
  if (!(downloaded instanceof Map)) {
    throw new Error("Checksum verification requires a downloaded-file map.");
  }
  const expected = expectedNames.length
    ? [...expectedNames]
    : [...downloaded.keys()];
  if (new Set(expected).size !== expected.length) {
    throw new Error(
      "Checksum verification received duplicate intended artifacts.",
    );
  }
  if (expected.length === 0) {
    throw new Error(
      "SHA256SUMS is empty; no intended artifacts were provided.",
    );
  }
  const lines = String(sumText).split(/\r?\n/);
  // A single final newline is the conventional checksum-file terminator;
  // additional blank records are malformed and must not be discarded.
  if (lines.at(-1) === "") lines.pop();
  if (lines.length === 0) {
    throw new Error("SHA256SUMS is empty.");
  }
  const expectedSet = new Set(expected);
  const seen = new Set();
  for (const line of lines) {
    if (!line.trim()) {
      throw new Error("SHA256SUMS contains an empty entry.");
    }
    const match = line.match(/^([a-f0-9]{64}) {2}(.+)$/i);
    if (!match || !isSafeArtifactName(match[2])) {
      throw new Error(`Invalid SHA256SUMS line: ${line}`);
    }
    const name = match[2];
    if (seen.has(name)) {
      throw new Error(`SHA256SUMS contains duplicate entry for ${name}.`);
    }
    seen.add(name);
    if (!expectedSet.has(name)) {
      throw new Error(`SHA256SUMS contains unknown artifact ${name}.`);
    }
    if (mutableNames.has(name)) continue;
    const file = downloaded.get(name);
    if (!file) {
      throw new Error(`SHA256SUMS entry ${name} was not downloaded.`);
    }
    if (sha256File(file).toLowerCase() !== match[1].toLowerCase()) {
      throw new Error(`SHA256SUMS mismatch for ${name}.`);
    }
  }
  const missing = expected.filter((name) => !seen.has(name));
  if (missing.length > 0) {
    throw new Error(
      `SHA256SUMS is missing artifact entr${missing.length === 1 ? "y" : "ies"}: ${missing.join(", ")}.`,
    );
  }
  return true;
}

/** Fingerprints gpg reports for a good signature (signing and primary key). */
function validSignatureFingerprints(statusOutput) {
  const fingerprints = [];
  for (const line of String(statusOutput ?? "").split(/\r?\n/)) {
    if (!line.startsWith("[GNUPG:] VALIDSIG ")) continue;
    for (const token of line.split(/\s+/)) {
      if (/^[0-9A-F]{40}$/i.test(token)) fingerprints.push(token.toUpperCase());
    }
  }
  return fingerprints;
}

/**
 * @param {string} signaturePath
 * @param {string} dataPath
 * @param {{ rootDir?: string, runner?: typeof spawnSync, signer?: string }} [options]
 */
export function verifyDetachedGpgSignature(
  signaturePath,
  dataPath,
  { rootDir = root, runner = spawnSync, signer } = {},
) {
  const result = runner(
    "gpg",
    [
      "--batch",
      "--no-auto-key-retrieve",
      "--status-fd",
      "1",
      "--verify",
      signaturePath,
      dataPath,
    ],
    {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  if (result?.error) throw result.error;
  const signatureName = path.basename(signaturePath);
  if (result?.status !== 0) {
    const detail = [result?.stderr, result?.stdout]
      .filter(Boolean)
      .map(String)
      .join("\n")
      .trim();
    throw new Error(
      `${signatureName} GPG signature verification failed${detail ? `: ${detail}` : "."}`,
    );
  }
  // A good signature from another key in the local keyring is not enough.
  const expected = signer ?? expectedReleaseSigner();
  const signedBy = validSignatureFingerprints(result?.stdout);
  if (!signedBy.some((fingerprint) => fingerprint.endsWith(expected))) {
    throw new Error(
      `${signatureName} is not signed by the release key ${expected}${signedBy.length ? ` (signed by ${signedBy.join(", ")})` : ""}.`,
    );
  }
  return true;
}

/**
 * @param {string} directory
 * @param {{ installers: string[], manifests: string[] }} shape
 * @param {{ runner?: typeof spawnSync, signer?: string }} [options]
 */
export function verifyDraftAssetSignatures(directory, shape, options = {}) {
  for (const name of draftSignedAssetNames(shape)) {
    verifyDetachedGpgSignature(
      path.join(directory, `${name}.asc`),
      path.join(directory, name),
      options,
    );
  }
}

/**
 * Authenticode check of the installers as downloaded from the draft.
 *
 * @param {string} directory
 * @param {{
 *   version?: string,
 *   allowUnsignedBeta?: boolean,
 *   runner?: (...args: any[]) => any,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 */
export function verifyInstallerAuthenticode(
  directory,
  {
    version = VERSION,
    allowUnsignedBeta = false,
    runner = spawnSync,
    env = process.env,
  } = {},
) {
  assertUnsignedOnlyForBeta(allowUnsignedBeta, version);
  // A build-time skip switch left in .env must not skip the release gate.
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => name.toUpperCase() !== "SKIP_WIN_CODESIGN",
    ),
  );
  const result = runner(
    "powershell",
    [
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(scriptDir, "verify-windows-authenticode.ps1"),
      "-TargetReleaseDir",
      directory,
      ...(allowUnsignedBeta ? ["-AllowUnsigned"] : []),
    ],
    { cwd: root, env: childEnv, stdio: "inherit", windowsHide: true },
  );
  if (result?.error) throw result.error;
  if (result?.status !== 0) {
    throw new Error(
      `Authenticode verification of the downloaded installers failed.${
        isPrereleaseVersion(version) && !allowUnsignedBeta
          ? " An intentionally unsigned beta needs --allow-unsigned-beta."
          : ""
      }`,
    );
  }
}

function assertUnsignedOnlyForBeta(allowUnsignedBeta, version) {
  if (allowUnsignedBeta && !isPrereleaseVersion(version)) {
    throw new Error(
      `--allow-unsigned-beta is only valid for a beta version, not ${version}.`,
    );
  }
}

/** The draft body must be the full BCLS CHANGELOG.md set by release:draft. */
export function assertDraftNotesMatchChangelog(
  release,
  changelogPath = path.join(root, "CHANGELOG.md"),
  version = VERSION,
) {
  const expected = readChangelogReleaseBody(changelogPath, version).trim();
  const actual = String(release?.body ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (actual !== expected) {
    throw new Error(
      `Draft ${TAG_NAME} release notes do not match CHANGELOG.md; re-run npm run release:draft.`,
    );
  }
}

async function verifyDraft({
  verifyArtifacts = false,
  allowUnsignedBeta = false,
} = {}) {
  assertStableReleaseOverridesAllowed(process.env, VERSION);
  assertUnsignedOnlyForBeta(allowUnsignedBeta, VERSION);
  assertGitHubCliAuthenticated();
  const release = getDraftRelease();
  assertDraftNotesMatchChangelog(release);
  const assets = listReleaseAssets(release.id);
  const assetNames = assets.map((asset) => asset.name);
  const headCommit = currentReleaseCommit();
  const shape = assertDraftReleaseShape({
    release,
    assetNames,
    version: VERSION,
    headCommit,
  });
  // A pre-existing tag overrides the draft's target_commitish on publish.
  assertExistingTagTargetsCommit((endpoint) => githubApi("GET", endpoint), {
    owner: REPO_OWNER,
    repo: REPO_NAME,
    tag: TAG_NAME,
    commit: headCommit,
  });
  const byName = new Map(assets.map((asset) => [asset.name, asset]));
  const temporaryDirectory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-draft-"),
  );
  try {
    const signatures = new Map();
    const downloaded = new Map();
    for (const installer of shape.installers) {
      const sidecarPath = path.join(temporaryDirectory, `${installer}.sig`);
      downloadAsset(byName.get(`${installer}.sig`), sidecarPath);
      const signature = fs.readFileSync(sidecarPath, "utf8").trim();
      if (!hasMinisignEnvelope(normalizeUpdaterSignature(signature))) {
        throw new Error(`Invalid updater signature sidecar ${installer}.sig.`);
      }
      signatures.set(installer, signature);
      downloaded.set(`${installer}.sig`, sidecarPath);
    }
    const expectedNotes = readChangelogSection(
      path.join(root, "CHANGELOG.md"),
      VERSION,
    );
    for (const manifestName of shape.manifests) {
      const manifestPath = path.join(temporaryDirectory, manifestName);
      downloadAsset(byName.get(manifestName), manifestPath);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const errors = validateUpdaterManifest(manifest, manifestName);
      if (errors.length > 0) {
        throw new Error(`${manifestName} is invalid:\n${errors.join("\n")}`);
      }
      if (manifest.version !== VERSION) {
        throw new Error(
          `${manifestName} reports ${manifest.version}, expected ${VERSION}.`,
        );
      }
      // CHANGELOG.md edited after the manifests were generated would update
      // the draft body but leave in-app release notes stale.
      if (
        String(manifest.notes).replace(/\r\n?/g, "\n").trim() !== expectedNotes
      ) {
        throw new Error(
          `${manifestName} notes do not match the CHANGELOG.md section for ${TAG_NAME}; re-run npm run release:updater-manifests.`,
        );
      }
      assertManifestAssetReferences(manifest, manifestName, assetNames, {
        tag: TAG_NAME,
        signatures,
      });
    }
    if (verifyArtifacts) {
      const files = draftVerificationDownloadNames(shape);
      for (const name of files) {
        const destination = path.join(temporaryDirectory, name);
        if (name === "SHA256SUMS") {
          downloadAsset(byName.get(name), destination);
        } else if (name.endsWith(".json")) {
          // Already downloaded manifest path; reuse it.
          downloaded.set(name, path.join(temporaryDirectory, name));
          continue;
        } else if (downloaded.has(name)) {
          // Installer updater sidecars were downloaded during the shape pass;
          // githubApiToFile intentionally refuses to overwrite them.
          continue;
        } else {
          downloadAsset(byName.get(name), destination);
        }
        downloaded.set(name, destination);
      }
      verifyChecksums(
        fs.readFileSync(path.join(temporaryDirectory, "SHA256SUMS"), "utf8"),
        downloaded,
        requiredDraftChecksumNames(shape.installers, shape.manifests),
      );
      verifyDetachedGpgSignature(
        path.join(temporaryDirectory, "SHA256SUMS.asc"),
        path.join(temporaryDirectory, "SHA256SUMS"),
      );
      const installerPaths = new Map(
        shape.installers.map((name) => [
          name,
          path.join(temporaryDirectory, name),
        ]),
      );
      const signatureByBaseName = new Map(
        shape.installers.map((name) => [
          name,
          path.join(temporaryDirectory, `${name}.sig`),
        ]),
      );
      verifyDraftAssetSignatures(temporaryDirectory, shape);
      verifyUpdaterSignatures({
        root,
        releaseDir: temporaryDirectory,
        byName: installerPaths,
        signatureByBaseName,
        resolveUpdaterTargets,
      });
      for (const installer of shape.installers) {
        if (fs.statSync(path.join(temporaryDirectory, installer)).size === 0) {
          throw new Error(`Downloaded installer ${installer} is empty.`);
        }
      }
      verifyInstallerAuthenticode(temporaryDirectory, { allowUnsignedBeta });
    }
    console.log(
      `[verify-release-draft] OK: ${TAG_NAME} (${shape.installers.length} installers, ${shape.manifests.length} updater manifests).`,
    );
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

function isDirectExecution() {
  return Boolean(
    process.argv[1] &&
    pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url,
  );
}

if (isDirectExecution()) {
  verifyDraft({
    verifyArtifacts: process.argv.includes("--verify-artifacts"),
    allowUnsignedBeta: process.argv.includes("--allow-unsigned-beta"),
  }).catch((error) => {
    console.error(
      `[verify-release-draft] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
