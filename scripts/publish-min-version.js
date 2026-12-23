#!/usr/bin/env node
// Publishes the signed minimum-version policy that release builds enforce.
// Signs with the Tauri updater key (the same env as min-version:sign), verifies
// the signature against plugins.updater.pubkey, refuses unsafe floors against
// the live file and the updater feed, uploads to the Spaces origin with a
// SigV4 PUT, reads it back, flushes one CDN path, and polls the public URL.
// Never prints a token, key, password, or secret.
//
//   npm run min-version:publish -- --stable X --beta Y --dry-run   sign and check, upload nothing
//   npm run min-version:publish -- --stable X --beta Y             publish
//   add --first-publish only when no policy was ever published (the live file answers 404)
//   npm run min-version:check                                      read-only live check (no secrets)

import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { repoRoot } from "./phase0-preflight.js";
import {
  signMinimumVersionPolicy,
  validateMinimumVersionPolicy,
  verifyMinimumVersionPolicy,
  fetchLiveMinimumVersionPolicy,
  MINIMUM_VERSION_PUBLIC_URL,
} from "./min-version-policy.js";
import {
  CDN_POLL_ATTEMPTS,
  CDN_POLL_INTERVAL_MS,
  checkCdnEndpoint,
  flushCdnPath,
  getSpacesObject,
  putSpacesObject,
  readPublishConfig,
  scrubSecrets,
  waitForPublicBytes,
} from "./publish-musickit-token.js";
import { safeChildEnv } from "./safe-child-env.cjs";

export { MINIMUM_VERSION_PUBLIC_URL };
export const MINIMUM_VERSION_OBJECT_KEY = "musickit/min-version.json";
export const FEED_BASE =
  "https://github.com/BurntToasters/Arlet/releases/latest/download";
const STABLE_FEED_NAMES = [
  "latest-windows-x86_64.json",
  "latest-windows-aarch64.json",
];
const BETA_FEED_NAMES = [
  "latest-windows-beta-x86_64.json",
  "latest-windows-beta-x86_64-nsis.json",
  "latest-windows-beta-aarch64.json",
  "latest-windows-beta-aarch64-nsis.json",
];
const ZERO = "0.0.0";
const FEED_TIMEOUT_MS = 20_000;
const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/u;

const messageOf = (error) =>
  error instanceof Error ? error.message : String(error);
const defaultSleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function parseVersion(text) {
  const match = VERSION.exec(String(text ?? ""));
  if (!match) return null;
  return {
    core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])],
    beta: match[4] === undefined ? null : BigInt(match[4]),
  };
}

/** Orders two canonical versions as -1, 0, or 1: a stable release sits above its betas. */
export function compareReleaseVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) throw new Error("Release versions must be canonical semver.");
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) {
      return a.core[index] < b.core[index] ? -1 : 1;
    }
  }
  if (a.beta === b.beta) return 0;
  if (a.beta === null) return 1;
  if (b.beta === null) return -1;
  return a.beta < b.beta ? -1 : 1;
}

/** Publish arguments. Unknown flags are refused; --issued-at defaults to now. */
export function parseArguments(
  argv,
  { nowSeconds = Math.floor(Date.now() / 1000) } = {},
) {
  const values = {};
  const options = {
    issuedAt: nowSeconds,
    allowLower: false,
    dryRun: false,
    firstPublish: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--allow-lower") {
      options.allowLower = true;
      continue;
    }
    if (argument === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (argument === "--first-publish") {
      options.firstPublish = true;
      continue;
    }
    if (!["--stable", "--beta", "--issued-at"].includes(argument)) {
      throw new Error(`Unknown publish argument: ${argument}`);
    }
    const value = argv[++index];
    if (!value || value.startsWith("--")) {
      throw new Error(`${argument} requires a value.`);
    }
    if (argument === "--issued-at") {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) {
        throw new Error("--issued-at must be Unix seconds as an integer.");
      }
      options.issuedAt = Number(value);
    } else {
      values[argument.slice(2)] = value;
    }
  }
  if (!values.stable) throw new Error("publish requires --stable.");
  if (!values.beta) throw new Error("publish requires --beta.");
  return { ...options, stable: values.stable, beta: values.beta };
}

/** The uploaded bytes: the four fields in fixed order, newline-terminated. */
export function buildMinimumVersionFile(policy) {
  return Buffer.from(
    `${JSON.stringify(
      {
        issuedAt: policy.issuedAt,
        stable: policy.stable,
        beta: policy.beta,
        signature: policy.signature,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

/** Refuses a candidate that clients would ignore or that lowers a floor without intent. */
export function checkAgainstLive({ candidate, live, allowLower = false }) {
  if (!live) return;
  if (candidate.issuedAt <= live.issuedAt) {
    throw new Error(
      `issuedAt ${candidate.issuedAt} is not newer than the live policy's ${live.issuedAt}; clients ignore a policy that is not newer. Use a later --issued-at.`,
    );
  }
  for (const [label, key] of [
    ["Stable", "stable"],
    ["Beta", "beta"],
  ]) {
    if (compareReleaseVersions(candidate[key], live[key]) < 0 && !allowLower) {
      throw new Error(
        `${label} floor ${candidate[key]} is below the live ${live[key]}. Pass --allow-lower to lower it on purpose.`,
      );
    }
  }
}

async function readFeedVersions(names, fetchFn) {
  const versions = [];
  for (const name of names) {
    const url = `${FEED_BASE}/${name}`;
    let response;
    try {
      response = await fetchFn(url, {
        headers: {
          Accept: "application/json",
          "User-Agent": "Arlet-min-version-publish",
        },
        redirect: "follow",
        cache: "no-store",
        signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
      });
    } catch (error) {
      throw new Error(
        `Could not read ${name} from the release feed (${error?.name ?? "request failed"}). A non-zero floor needs every feed manifest.`,
      );
    }
    if (response.status !== 200) {
      throw new Error(
        `${name} answered HTTP ${response.status} on the release feed. A non-zero floor needs every feed manifest.`,
      );
    }
    let version;
    try {
      version = JSON.parse(await response.text()).version;
    } catch {
      version = undefined;
    }
    if (!parseVersion(version)) {
      throw new Error(`${name} does not carry a canonical version.`);
    }
    versions.push({ name, version });
  }
  return versions;
}

/**
 * A non-zero floor must be installable from the feed it applies to: every
 * stable manifest for the stable floor, every beta manifest for the beta floor.
 * Returns warnings (not refusals) for a beta floor above the stable feed.
 */
export async function checkFloorsAgainstFeed({
  stable,
  beta,
  fetchFn = globalThis.fetch,
}) {
  const warnings = [];
  if (stable === ZERO && beta === ZERO) return warnings;
  const stableFeed = await readFeedVersions(STABLE_FEED_NAMES, fetchFn);
  if (stable !== ZERO) {
    for (const { name, version } of stableFeed) {
      if (compareReleaseVersions(version, stable) < 0) {
        throw new Error(
          `${name} serves ${version}, below the stable floor ${stable}. Stable installations could not install that floor; publish a stable release at or above it first.`,
        );
      }
    }
  }
  if (beta !== ZERO) {
    for (const { name, version } of await readFeedVersions(
      BETA_FEED_NAMES,
      fetchFn,
    )) {
      if (compareReleaseVersions(version, beta) < 0) {
        throw new Error(
          `${name} serves ${version}, below the beta floor ${beta}. Beta installations could not install that floor; publish a beta at or above it first.`,
        );
      }
    }
    const stableVersion = stableFeed
      .map((entry) => entry.version)
      .reduce((low, version) =>
        compareReleaseVersions(version, low) < 0 ? version : low,
      );
    if (compareReleaseVersions(beta, stableVersion) > 0) {
      warnings.push(
        `Beta floor ${beta} is above the stable feed version ${stableVersion}. Beta builds on the Stable channel are held behind the update gate until a stable release reaches it.`,
      );
    }
  }
  return warnings;
}

/**
 * Signs, verifies, checks the live file and the feed, then (unless dry-run)
 * uploads, reads back, flushes, and polls. Never returns or logs a secret.
 */
export async function publishMinimumVersion(options = {}) {
  const root = options.root ?? repoRoot;
  const env = options.env ?? process.env;
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const runner = options.runner ?? spawnSync;
  const tempRoot = options.tempRoot ?? os.tmpdir();
  const nowMs = options.nowMs ?? Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const sleep = options.sleep ?? defaultSleep;
  const log = options.log ?? ((line) => console.log(line));
  const attempts = options.attempts ?? CDN_POLL_ATTEMPTS;
  const intervalMs = options.intervalMs ?? CDN_POLL_INTERVAL_MS;
  const issuedAt = options.issuedAt ?? nowSeconds;
  const allowLower = options.allowLower === true;
  const dryRun = options.dryRun === true;
  const publicEnv = safeChildEnv(env);
  const config = readPublishConfig(env);

  const signed = signMinimumVersionPolicy({
    issuedAt,
    stable: options.stable,
    beta: options.beta,
    env,
    runner,
    root,
    tempRoot,
    now: nowSeconds,
  });
  validateMinimumVersionPolicy(signed, { now: nowSeconds });
  verifyMinimumVersionPolicy({
    root,
    policy: signed,
    runner,
    tempRoot,
    env: publicEnv,
    now: nowSeconds,
  });
  log(
    "min-version:publish: candidate signed and verified against plugins.updater.pubkey.",
  );

  const live = await fetchLiveMinimumVersionPolicy({
    fetchFn,
    url: MINIMUM_VERSION_PUBLIC_URL,
    root,
    runner,
    tempRoot,
    env: publicEnv,
    now: nowSeconds,
  });
  if (live.published) {
    checkAgainstLive({ candidate: signed, live: live.policy, allowLower });
    log(
      `min-version:publish: live policy is issuedAt ${live.policy.issuedAt}, stable ${live.policy.stable}, beta ${live.policy.beta}.`,
    );
  } else if (options.firstPublish === true) {
    log(
      `min-version:publish: the live file answers HTTP ${live.httpStatus}; publishing for the first time.`,
    );
  } else {
    throw new Error(
      `The live min-version.json answers HTTP ${live.httpStatus}, so the new floors cannot be compared with it. Pass --first-publish only if no policy was ever published.`,
    );
  }

  const warnings = await checkFloorsAgainstFeed({
    stable: signed.stable,
    beta: signed.beta,
    fetchFn,
  });
  for (const warning of warnings) {
    log(`min-version:publish: warning: ${warning}`);
  }
  checkCdnEndpoint({ config, env, runner });

  const body = buildMinimumVersionFile(signed);
  if (dryRun) {
    log(
      `min-version:publish: dry run. Would publish issuedAt ${signed.issuedAt}, stable ${signed.stable}, beta ${signed.beta} (signature ${signed.signature.length} characters). Nothing was uploaded.`,
    );
    return {
      published: false,
      dryRun: true,
      issuedAt: signed.issuedAt,
      stable: signed.stable,
      beta: signed.beta,
      warnings,
      polls: 0,
    };
  }

  await putSpacesObject({
    config,
    body,
    fetchFn,
    nowMs,
    objectKey: MINIMUM_VERSION_OBJECT_KEY,
  });
  const stored = await getSpacesObject({
    config,
    fetchFn,
    objectKey: MINIMUM_VERSION_OBJECT_KEY,
  });
  if (!stored.equals(body)) {
    throw new Error(
      "Spaces read-back does not match the uploaded min-version file; the CDN was not flushed.",
    );
  }
  log("min-version:publish: uploaded and read back from the Spaces origin.");

  flushCdnPath({
    config,
    env,
    runner,
    objectKey: MINIMUM_VERSION_OBJECT_KEY,
  });
  log(`min-version:publish: flushed ${MINIMUM_VERSION_OBJECT_KEY} on the CDN.`);

  let polls;
  try {
    polls = await waitForPublicBytes({
      fetchFn,
      url: MINIMUM_VERSION_PUBLIC_URL,
      expected: body,
      sleep,
      attempts,
      intervalMs,
    });
  } catch {
    throw new Error(
      `The CDN still does not serve the new min-version.json at ${MINIMUM_VERSION_PUBLIC_URL} after ${attempts} checks. Run npm run min-version:check later; the edge TTL may still hold the old file.`,
    );
  }
  log(`min-version:publish: CDN serves the new file after ${polls} check(s).`);
  return {
    published: true,
    dryRun: false,
    issuedAt: signed.issuedAt,
    stable: signed.stable,
    beta: signed.beta,
    warnings,
    polls,
  };
}

export async function main(argv, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line));
  const logError = deps.logError ?? ((line) => console.error(line));
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? Date.now();
  try {
    const options = parseArguments(argv, {
      nowSeconds: Math.floor(nowMs / 1000),
    });
    await publishMinimumVersion({ ...deps, ...options, env, nowMs, log });
    return 0;
  } catch (error) {
    logError(
      `min-version:publish: FAILED: ${scrubSecrets(messageOf(error), env)}`,
    );
    return 1;
  }
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
}

if (isDirectExecution()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
