"use strict";

const fs = require("node:fs");
const path = require("node:path");

// Release-only recovery switches. They are useful while repairing a beta
// release, but they must never silently weaken a stable release. Keep this
// list centralized so every release boundary applies the same policy.
const STABLE_FORBIDDEN_ENV = [
  "SKIP_WIN_CODESIGN",
  "FORCE_UPLOAD",
  "SKIP_RELEASE_MIRROR",
  "ALLOW_ASSET_REPLACE",
  "SKIP_E2E",
  "SKIP_WIN_CONTEXT_MENU",
  "SKIP_CARGO_INTEGRATION",
];

// These variables are safety enables: stable runs may leave them unset or
// explicitly enabled, but must not turn them off.
const STABLE_FORBIDDEN_FALSY_ENV = ["ENFORCE_LINUX_X64_PACKAGE_SET"];

const STABLE_CANONICAL_ENV = {
  GH_REPO_OWNER: "BurntToasters",
  GH_REPO_NAME: "Arlet",
};

function isExplicitTruthy(value) {
  return /^(1|true|yes|on)$/i.test(String(value || "").trim());
}

function isExplicitFalsy(value) {
  return /^(0|false|no|off)$/i.test(String(value || "").trim());
}

function isStableReleaseVersion(version) {
  return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(
    String(version || ""),
  );
}

function readPackageVersion(root = path.join(__dirname, "..")) {
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  );
  return String(packageJson.version || "").trim();
}

function assertStableReleaseOverridesAllowed(
  env = process.env,
  version = readPackageVersion(),
) {
  if (!isStableReleaseVersion(version)) return;

  const blocked = STABLE_FORBIDDEN_ENV.filter((name) =>
    isExplicitTruthy(env[name]),
  );
  for (const name of STABLE_FORBIDDEN_FALSY_ENV) {
    if (env[name] !== undefined && isExplicitFalsy(env[name])) {
      blocked.push(name);
    }
  }
  if (blocked.length > 0) {
    throw new Error(
      `Stable release ${version} refuses ${blocked.join(", ")}. Those overrides are beta recovery paths only.`,
    );
  }

  const mismatches = [];
  for (const [name, canonical] of Object.entries(STABLE_CANONICAL_ENV)) {
    const value = String(env[name] || "").trim();
    if (value && value !== canonical) mismatches.push(`${name}="${value}"`);
  }
  const downloadBaseUrl = String(env.RELEASE_DOWNLOAD_BASE_URL || "").trim();
  if (downloadBaseUrl) {
    const canonical = `https://github.com/${STABLE_CANONICAL_ENV.GH_REPO_OWNER}/${STABLE_CANONICAL_ENV.GH_REPO_NAME}/releases/download/v${version}`;
    if (downloadBaseUrl.replace(/\/+$/, "") !== canonical) {
      mismatches.push(`RELEASE_DOWNLOAD_BASE_URL="${downloadBaseUrl}"`);
    }
  }
  const liveBaseUrl = String(env.UPDATER_LIVE_BASE_URL || "").trim();
  if (liveBaseUrl) {
    const canonical = `https://github.com/${STABLE_CANONICAL_ENV.GH_REPO_OWNER}/${STABLE_CANONICAL_ENV.GH_REPO_NAME}/releases/latest/download`;
    if (liveBaseUrl.replace(/\/+$/, "") !== canonical) {
      mismatches.push(`UPDATER_LIVE_BASE_URL="${liveBaseUrl}"`);
    }
  }
  if (mismatches.length > 0) {
    throw new Error(
      `Stable release ${version} refuses non-canonical GitHub targets: ${mismatches.join(", ")}.`,
    );
  }
}

const STABLE_CORE_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const BETA_TAG_PATTERN =
  /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-beta\.((?:0|[1-9]\d*))$/;

function parseCore(version) {
  const match = STABLE_CORE_PATTERN.exec(String(version ?? ""));
  return match ? match.slice(1).map((part) => BigInt(part)) : null;
}

function compareCores(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] < right[index] ? -1 : 1;
    }
  }
  return 0;
}

// Returns the newest published beta (bare version, e.g. "0.2.0-beta.10")
// strictly above stableVersion, or null. A stable version sits above its own
// betas, so an equal core does not qualify. Throws on a non-canonical stable
// version or a non-array releases value so callers fail closed.
function newestPublishedBetaAbove(stableVersion, releases) {
  const stableCore = parseCore(stableVersion);
  if (!stableCore) {
    throw new Error(
      `newestPublishedBetaAbove needs a canonical stable version, got ${String(stableVersion)}.`,
    );
  }
  if (!Array.isArray(releases)) {
    throw new TypeError("newestPublishedBetaAbove expects a releases array.");
  }
  let best = null;
  for (const release of releases) {
    if (!release || release.draft || release.prerelease !== true) continue;
    const match = BETA_TAG_PATTERN.exec(String(release.tag_name ?? ""));
    if (!match) continue;
    const core = parseCore(match[1]);
    if (compareCores(core, stableCore) <= 0) continue;
    const beta = BigInt(match[2]);
    const order = best ? compareCores(core, best.core) : 1;
    if (order > 0 || (order === 0 && beta > best.beta)) {
      best = { core, beta, version: `${match[1]}-beta.${match[2]}` };
    }
  }
  return best ? best.version : null;
}

if (require.main === module) {
  try {
    assertStableReleaseOverridesAllowed();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

module.exports = {
  STABLE_CANONICAL_ENV,
  STABLE_FORBIDDEN_ENV,
  STABLE_FORBIDDEN_FALSY_ENV,
  assertStableReleaseOverridesAllowed,
  isExplicitFalsy,
  isExplicitTruthy,
  isStableReleaseVersion,
  newestPublishedBetaAbove,
  readPackageVersion,
};
