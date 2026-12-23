#!/usr/bin/env node
// Read-only live updater-feed gate. Stable releases require stable and beta
// manifests at GitHub's /releases/latest alias. Beta releases require the
// beta family only because stable manifests intentionally remain on the last
// stable release. Every live manifest must reference a downloadable artifact
// and matching Tauri updater signature sidecars. Full mode also downloads the
// release checksums, requires complete coverage, verifies SHA256SUMS.asc, and
// cryptographically checks every referenced updater artifact.
// `--live-feed` is the scheduled health check: it needs no keys, ignores this
// checkout's version, and reports every problem it finds.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  REQUIRED_BETA_MANIFEST_NAMES,
  REQUIRED_MANIFEST_NAMES,
  REQUIRED_STABLE_MANIFEST_NAMES,
} from "./generate-updater-manifests.js";
import {
  isSafeArtifactName,
  verifyChecksums,
  verifyDetachedGpgSignature,
} from "./verify-release-draft.js";
import {
  compareReleaseVersions,
  parseReleaseVersion,
  resolveUpdaterTargets,
} from "./gpg-sign.js";
import {
  MINIMUM_VERSION_PUBLIC_URL,
  validateMinimumVersionPolicy,
} from "./min-version-policy.js";
import { verifyUpdaterSignatures } from "./updater-signature-verifier.js";
import { assertStableReleaseOverridesAllowed } from "./release-policy.cjs";
import {
  assertUpdaterTargetArtifact,
  hasMinisignEnvelope,
  validateUpdaterManifest,
} from "./validate-updater-manifest.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const packageJson = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);
const CURRENT_VERSION = String(packageJson.version || "").trim();
const REQUESTED_EXPECTED_VERSION = String(
  process.env.EXPECTED_UPDATER_VERSION || CURRENT_VERSION,
).trim();
const EXPECTED_VERSION =
  REQUESTED_EXPECTED_VERSION === "current"
    ? CURRENT_VERSION
    : REQUESTED_EXPECTED_VERSION;
const REPO_OWNER = process.env.GH_REPO_OWNER || "BurntToasters";
const REPO_NAME = process.env.GH_REPO_NAME || "Arlet";
const BASE = (
  process.env.UPDATER_LIVE_BASE_URL ||
  `https://github.com/${REPO_OWNER}/${REPO_NAME}/releases/latest/download`
).replace(/\/+$/, "");
const IS_BETA = /-beta\.\d+$/.test(EXPECTED_VERSION);
const STABLE_TARGETS = ["windows-x86_64", "windows-aarch64"];
const BETA_TARGETS = [
  "windows-beta-x86_64",
  "windows-beta-x86_64-nsis",
  "windows-beta-aarch64",
  "windows-beta-aarch64-nsis",
];

export function expandEndpoint(
  template,
  version = CURRENT_VERSION,
  target = "windows",
  arch = "x86_64",
) {
  return String(template)
    .replaceAll("{{target}}", target)
    .replaceAll("{{arch}}", arch)
    .replaceAll("{{current_version}}", version);
}

export function requiredLiveTargets(version = EXPECTED_VERSION) {
  return /-beta\.\d+$/.test(String(version))
    ? [...BETA_TARGETS]
    : [...STABLE_TARGETS, ...BETA_TARGETS];
}

function normalizeUpdaterSignature(value) {
  const text = String(value || "").trim();
  return text.includes("untrusted comment:")
    ? Buffer.from(text, "utf8").toString("base64")
    : text;
}

async function getText(url, accept = "application/json", fetchFn = fetch) {
  const response = await fetchFn(url, {
    headers: { Accept: accept, "User-Agent": "Arlet-release-verifier" },
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`${url}: HTTP ${response.status}`);
  }
  return response.text();
}

async function downloadToFile(
  url,
  destination,
  accept = "application/octet-stream",
  fetchFn = fetch,
) {
  const response = await fetchFn(url, {
    headers: { Accept: accept, "User-Agent": "Arlet-release-verifier" },
    redirect: "follow",
  });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  let descriptor;
  let created = false;
  try {
    if (!response.body) throw new Error(`${url}: response has no body`);
    descriptor = fs.openSync(destination, "wx");
    created = true;
    await pipeline(
      // fetch's DOM ReadableStream type differs from node:stream/web's.
      Readable.fromWeb(
        /** @type {import("node:stream/web").ReadableStream} */ (
          /** @type {unknown} */ (response.body)
        ),
      ),
      fs.createWriteStream(null, { fd: descriptor, autoClose: true }),
    );
    descriptor = undefined;
    if (fs.statSync(destination).size === 0) {
      throw new Error(`${url}: downloaded file is empty`);
    }
    return destination;
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Preserve the original download error.
      }
    }
    if (created) fs.rmSync(destination, { force: true });
    throw error;
  }
}

export function collectManifestArtifactRefs(manifestBodies) {
  const artifacts = new Map();
  for (const body of manifestBodies) {
    const manifest = typeof body === "string" ? JSON.parse(body) : body;
    const expectedPrefix = `/${REPO_OWNER}/${REPO_NAME}/releases/download/v${manifest?.version}/`;
    const releaseKeys = new Set();
    for (const [target, entry] of Object.entries(manifest.platforms || {})) {
      if (
        !entry ||
        typeof entry.url !== "string" ||
        typeof entry.signature !== "string"
      ) {
        throw new Error(`Invalid updater platform entry for ${target}.`);
      }
      const parsed = new URL(entry.url);
      if (
        parsed.protocol !== "https:" ||
        parsed.hostname.toLowerCase() !== "github.com" ||
        parsed.port !== "" ||
        parsed.username ||
        parsed.password ||
        parsed.hash ||
        !parsed.pathname.toLowerCase().startsWith(expectedPrefix.toLowerCase())
      ) {
        throw new Error(
          `Updater artifact URL for ${target} is outside GitHub releases.`,
        );
      }
      releaseKeys.add(releaseDownloadPrefix(parsed));
      const name = decodeURIComponent(parsed.pathname.split("/").at(-1) || "");
      if (!isSafeArtifactName(name)) {
        throw new Error(`Unsafe updater artifact filename for ${target}.`);
      }
      assertUpdaterTargetArtifact(
        target,
        manifest.version,
        name,
        "live manifest",
      );
      if (!hasMinisignEnvelope(entry.signature.trim())) {
        throw new Error(`Invalid updater signature for ${target}.`);
      }
      const previous = artifacts.get(name);
      if (previous && previous.signature !== entry.signature.trim()) {
        throw new Error(`Conflicting updater signatures for ${name}.`);
      }
      artifacts.set(name, {
        url: entry.url,
        signature: entry.signature.trim(),
      });
    }
    if (releaseKeys.size > 1) {
      throw new Error(
        "A live updater manifest references artifacts from multiple releases.",
      );
    }
  }
  return artifacts;
}

export function assertManifestReleaseUrls(
  manifest,
  manifestName,
  version = manifest?.version,
) {
  const expectedPrefix = `/${REPO_OWNER}/${REPO_NAME}/releases/download/v${version}/`;
  for (const [target, entry] of Object.entries(manifest?.platforms || {})) {
    let parsed;
    try {
      parsed = new URL(entry?.url);
    } catch {
      throw new Error(`${manifestName} has an invalid URL for ${target}.`);
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== "github.com" ||
      parsed.port !== "" ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      !parsed.pathname.toLowerCase().startsWith(expectedPrefix.toLowerCase())
    ) {
      throw new Error(
        `${manifestName} URL for ${target} must reference release v${version}.`,
      );
    }
  }
}

function assertLiveManifestVersion(target, manifest) {
  const targetIsBeta = target.includes("-beta-");
  if (!targetIsBeta || IS_BETA) {
    if (manifest.version !== EXPECTED_VERSION) {
      throw new Error(
        `latest-${target}.json reports ${manifest.version}, expected ${EXPECTED_VERSION}.`,
      );
    }
    return;
  }
  // A stable release's beta feed may still point at the stable release or at
  // the newest published beta copied onto /latest. In either case the
  // manifest's own version and release URL are checked below; only the
  // stable-channel feeds must equal this checkout's package version.
  if (!/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(String(manifest.version))) {
    throw new Error(
      `latest-${target}.json has an invalid live release version ${manifest.version}.`,
    );
  }
}

async function verifyLiveArtifacts(
  manifestBodies,
  { fetchFn = fetch, verifySignatures = verifyUpdaterSignatures } = {},
) {
  assertStableReleaseOverridesAllowed(process.env, EXPECTED_VERSION);
  // Every release uses the same installer names, so each is checked on its own.
  for (const artifacts of groupArtifactsByRelease(manifestBodies).values()) {
    const temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "arlet-live-verify-"),
    );
    try {
      const byName = new Map();
      const signatureByBaseName = new Map();
      for (const [name, record] of artifacts) {
        const artifactPath = path.join(temporaryDirectory, name);
        await downloadToFile(record.url, artifactPath, undefined, fetchFn);
        const signaturePath = `${artifactPath}.sig`;
        const signature = await getText(
          releaseAssetUrlFromRecord(record, `${name}.sig`),
          "text/plain",
          fetchFn,
        );
        fs.writeFileSync(signaturePath, signature, { flag: "wx" });
        if (normalizeUpdaterSignature(signature) !== record.signature) {
          throw new Error(
            `Live manifest signature does not match ${name}.sig.`,
          );
        }
        byName.set(name, artifactPath);
        signatureByBaseName.set(name, signaturePath);
        console.log(`[verify-release-published] artifact downloaded: ${name}`);
      }
      verifySignatures({
        root,
        releaseDir: temporaryDirectory,
        byName,
        signatureByBaseName,
        resolveUpdaterTargets,
      });
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
}

/** Release download prefix to the artifacts manifests reference under it. */
function groupArtifactsByRelease(manifestBodies) {
  const groups = new Map();
  for (const body of manifestBodies) {
    const artifacts = collectManifestArtifactRefs([body]);
    if (artifacts.size === 0) {
      throw new Error("No updater artifacts referenced by a live manifest.");
    }
    // One manifest only ever references one release (checked above).
    const releaseKey = releaseDownloadPrefix(
      artifacts.values().next().value.url,
    );
    let group = groups.get(releaseKey);
    if (!group) {
      group = new Map();
      groups.set(releaseKey, group);
    }
    for (const [name, record] of artifacts) {
      const previous = group.get(name);
      if (previous && previous.signature !== record.signature) {
        throw new Error(`Conflicting updater signatures for ${name}.`);
      }
      group.set(name, record);
    }
  }
  if (groups.size === 0) {
    throw new Error("No updater artifacts referenced by manifests.");
  }
  return groups;
}

function releaseAssetUrlFromRecord(record, name) {
  const url = new URL(record.url);
  const segments = url.pathname.split("/");
  segments[segments.length - 1] = encodeURIComponent(name);
  url.pathname = segments.join("/");
  return url.toString();
}

function releaseDownloadPrefix(url) {
  const parsed = url instanceof URL ? url : new URL(url);
  const segments = parsed.pathname.split("/").filter(Boolean);
  return `${parsed.origin}/${segments.slice(0, 5).join("/")}`;
}

export async function verifyPublishedChecksums(manifestBodies) {
  assertStableReleaseOverridesAllowed(process.env, EXPECTED_VERSION);
  const groups = groupArtifactsByRelease(manifestBodies);

  for (const [releaseKey, artifacts] of groups) {
    const representative = artifacts.values().next().value;
    const expectedNames = [
      ...artifacts.keys(),
      ...[...artifacts.keys()].map((name) => `${name}.sig`),
      ...REQUIRED_MANIFEST_NAMES,
    ];
    // Beta syncs replace a stable release's beta manifests after publishing,
    // so their signed checksums only held at publish time.
    const releaseTag = releaseKey.split("/").at(-1) ?? "";
    const mutable = releaseTag.includes("-beta.")
      ? []
      : REQUIRED_BETA_MANIFEST_NAMES;
    const temporaryDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), "arlet-checksum-verify-"),
    );
    try {
      const downloaded = new Map();
      for (const [name, record] of artifacts) {
        const artifactPath = path.join(temporaryDirectory, name);
        await downloadToFile(record.url, artifactPath);
        downloaded.set(name, artifactPath);
        const sidecarName = `${name}.sig`;
        const sidecarPath = path.join(temporaryDirectory, sidecarName);
        await downloadToFile(
          releaseAssetUrlFromRecord(record, sidecarName),
          sidecarPath,
          "text/plain",
        );
        downloaded.set(sidecarName, sidecarPath);
      }
      for (const name of REQUIRED_MANIFEST_NAMES) {
        if (mutable.includes(name)) continue;
        const manifestPath = path.join(temporaryDirectory, name);
        await downloadToFile(
          releaseAssetUrlFromRecord(representative, name),
          manifestPath,
          "application/json",
        );
        downloaded.set(name, manifestPath);
      }
      const sumsPath = path.join(temporaryDirectory, "SHA256SUMS");
      const sumsSignaturePath = path.join(temporaryDirectory, "SHA256SUMS.asc");
      await downloadToFile(
        releaseAssetUrlFromRecord(representative, "SHA256SUMS"),
        sumsPath,
        "text/plain",
      );
      await downloadToFile(
        releaseAssetUrlFromRecord(representative, "SHA256SUMS.asc"),
        sumsSignaturePath,
        "text/plain",
      );
      verifyChecksums(
        fs.readFileSync(sumsPath, "utf8"),
        downloaded,
        expectedNames,
        { mutable },
      );
      verifyDetachedGpgSignature(sumsSignaturePath, sumsPath, {
        rootDir: root,
        runner: spawnSync,
      });
      console.log(
        `[verify-release-published] ${releaseKey}: SHA256SUMS and SHA256SUMS.asc verified (${expectedNames.length} entries).`,
      );
    } finally {
      fs.rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
  return true;
}

const FEED_TIMEOUT_MS = 30_000;

/** GET for the scheduled check; a failure reads as a short reason. */
async function fetchLive(fetchFn, url, headers = {}) {
  let response;
  try {
    response = await fetchFn(url, {
      headers: { "User-Agent": "Arlet-release-verifier", ...headers },
      redirect: "follow",
      cache: "no-store",
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`unreachable (${error?.name ?? "request failed"})`);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

/**
 * Health of the live stable and beta feeds, independent of this checkout. The
 * minimum-version signature is left to min-version:check, which needs cargo.
 *
 * @param {{ fetchFn?: typeof fetch }} [options]
 * @returns {Promise<{ problems: string[], versions: Map<string, string> }>}
 */
export async function checkLiveFeed({ fetchFn = fetch } = {}) {
  const problems = [];
  const report = (problem) =>
    problems.push(String(problem).replace(/\s*\r?\n\s*/g, " "));
  const reason = (error) =>
    error instanceof Error ? error.message : String(error);
  const versions = new Map();
  const artifactUrls = new Map();

  for (const name of REQUIRED_MANIFEST_NAMES) {
    let text;
    try {
      text = await (await fetchLive(fetchFn, `${BASE}/${name}`)).text();
    } catch (error) {
      report(`${name}: ${reason(error)}`);
      continue;
    }
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      report(`${name}: not valid JSON`);
      continue;
    }
    const errors = validateUpdaterManifest(manifest, name);
    errors.forEach(report);
    if (errors.length > 0) continue;
    try {
      assertManifestReleaseUrls(manifest, name);
    } catch (error) {
      report(reason(error));
      continue;
    }
    if (!parseReleaseVersion(manifest.version)) {
      report(`${name}: malformed version ${manifest.version}`);
      continue;
    }
    versions.set(name, manifest.version);
    for (const entry of Object.values(manifest.platforms)) {
      artifactUrls.set(entry.url, name);
    }
  }

  for (const [channel, names] of Object.entries({
    stable: REQUIRED_STABLE_MANIFEST_NAMES,
    beta: REQUIRED_BETA_MANIFEST_NAMES,
  })) {
    const found = names.filter((name) => versions.has(name));
    if (new Set(found.map((name) => versions.get(name))).size > 1) {
      report(
        `${channel} feed: manifests disagree on the version (${found.map((name) => `${name}=${versions.get(name)}`).join(", ")})`,
      );
    }
  }
  for (const name of REQUIRED_STABLE_MANIFEST_NAMES) {
    if (parseReleaseVersion(versions.get(name))?.beta != null) {
      report(
        `${name}: the stable feed serves beta version ${versions.get(name)}`,
      );
    }
  }

  for (const [url, name] of artifactUrls) {
    try {
      // One byte proves the download answers without fetching the installer.
      const response = await fetchLive(fetchFn, url, { Range: "bytes=0-0" });
      await response.body?.cancel();
    } catch (error) {
      report(`${url}: ${reason(error)} (referenced by ${name})`);
    }
  }

  let floor;
  try {
    const response = await fetchLive(fetchFn, MINIMUM_VERSION_PUBLIC_URL);
    floor = validateMinimumVersionPolicy(await response.json());
  } catch (error) {
    report(`min-version.json: ${reason(error)}`);
  }
  if (floor) {
    for (const [name, version] of versions) {
      const minimum = REQUIRED_BETA_MANIFEST_NAMES.includes(name)
        ? floor.beta
        : floor.stable;
      if (minimum !== "0.0.0" && compareReleaseVersions(version, minimum) < 0) {
        report(
          `${name}: serves ${version}, below the minimum version ${minimum}, so locked installs cannot update`,
        );
      }
    }
  }
  return { problems, versions };
}

async function checkLiveFeedCommand() {
  const { problems, versions } = await checkLiveFeed();
  for (const problem of problems) {
    console.error(`[verify-release-published] live feed: ${problem}`);
  }
  if (problems.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log(
    `[verify-release-published] live feed healthy: stable ${versions.get(REQUIRED_STABLE_MANIFEST_NAMES[0])}, beta ${versions.get(REQUIRED_BETA_MANIFEST_NAMES[0])}.`,
  );
}

async function main() {
  if (process.argv.includes("--live-feed")) return checkLiveFeedCommand();
  assertStableReleaseOverridesAllowed(process.env, EXPECTED_VERSION);
  const targets = requiredLiveTargets(EXPECTED_VERSION);
  const bodies = [];
  for (const target of targets) {
    const url = `${BASE}/latest-${target}.json`;
    console.log(`[verify-release-published] GET ${url}`);
    const body = await getText(url);
    const manifest = JSON.parse(body);
    const errors = validateUpdaterManifest(manifest, `latest-${target}.json`);
    if (errors.length > 0)
      throw new Error(`Live updater manifest invalid:\n${errors.join("\n")}`);
    assertLiveManifestVersion(target, manifest);
    assertManifestReleaseUrls(
      manifest,
      `latest-${target}.json`,
      manifest.version,
    );
    bodies.push(body);
  }
  if (!process.argv.includes("--shape-only")) {
    await verifyLiveArtifacts(bodies);
    await verifyPublishedChecksums(bodies);
  }
  console.log(
    `[verify-release-published] ${IS_BETA ? "beta" : "stable"} live feed verified (${targets.length} manifests).`,
  );
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    console.error(
      `[verify-release-published] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}

export { verifyLiveArtifacts };
