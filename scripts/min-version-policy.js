#!/usr/bin/env node
// Creates and verifies the signed policy consumed by the mandatory-update gate.
// The signed bytes are a fixed newline-delimited record, not serialized JSON.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  decodeUpdaterSignatureEnvelope,
  normalizeUpdaterSignature,
  verifyUpdaterSignaturePayload,
} from "./updater-signature-verifier.js";

const DOMAIN = "arlet-minimum-version-v1";
const SIGNER_TIMEOUT_MS = 120_000;
const MAX_ISSUED_AT_SKEW_SECONDS = 86_400;
const MAX_RUST_SEMVER_COMPONENT = 18_446_744_073_709_551_615n;
const SIGNING_ENV_KEYS = [
  "TAURI_SIGNING_PRIVATE_KEY",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
  "TAURI_SIGNING_PRIVATE_KEY_PATH",
];
const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const messageOf = (error) =>
  error instanceof Error ? error.message : String(error);
const errorCodeOf = (error) => error?.code ?? "error";

function releaseVersion(value, label, { stableOnly = false } = {}) {
  const text = String(value ?? "");
  const number = "(?:0|[1-9][0-9]*)";
  const stable = new RegExp(`^${number}\\.${number}\\.${number}$`, "u");
  const beta = new RegExp(
    `^${number}\\.${number}\\.${number}-beta\\.${number}$`,
    "u",
  );
  if (!stable.test(text) && (stableOnly || !beta.test(text))) {
    throw new Error(
      `${label} must be ${stableOnly ? "canonical stable semver" : "canonical semver (stable or beta.N)"}.`,
    );
  }
  const coreComponents = /^(\d+)\.(\d+)\.(\d+)/u.exec(text)?.slice(1) ?? [];
  if (
    coreComponents.some(
      (component) => BigInt(component) > MAX_RUST_SEMVER_COMPONENT,
    )
  ) {
    throw new Error(`${label} core semver components must fit Rust u64.`);
  }
  return text;
}

function validIssuedAt(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("issuedAt must be a nonnegative Unix seconds integer.");
  }
  return value;
}

const currentUnixSeconds = () => Math.floor(Date.now() / 1000);

// Refuses timestamps in milliseconds or other typos that would make every
// later, correctly issued policy look older than the client's stored one.
function assertNotFarFuture(issuedAt, now) {
  if (issuedAt > now + MAX_ISSUED_AT_SKEW_SECONDS) {
    throw new Error(
      "issuedAt is more than 24 hours in the future; use Unix seconds.",
    );
  }
}

/** Builds the exact bytes covered by the Tauri minisign signature. */
export function buildMinimumVersionPayload({ issuedAt, stable, beta }) {
  const timestamp = validIssuedAt(issuedAt);
  const stableVersion = releaseVersion(stable, "stable", { stableOnly: true });
  const betaVersion = releaseVersion(beta, "beta");
  return Buffer.from(
    `${DOMAIN}\n${timestamp}\n${stableVersion}\n${betaVersion}`,
    "utf8",
  );
}

/** Validates the public envelope shape and returns its canonical field order. */
export function validateMinimumVersionPolicy(
  policy,
  { now = currentUnixSeconds() } = {},
) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) {
    throw new Error("Minimum-version policy must be a JSON object.");
  }
  const keys = Object.keys(policy).sort();
  const expectedKeys = ["beta", "issuedAt", "signature", "stable"];
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw new Error(
      "Minimum-version policy must contain exactly issuedAt, stable, beta, and signature.",
    );
  }
  buildMinimumVersionPayload(policy);
  assertNotFarFuture(policy.issuedAt, now);
  const signature = policy.signature;
  if (
    typeof signature !== "string" ||
    signature.length === 0 ||
    signature.trim() !== signature ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      signature,
    ) ||
    Buffer.from(signature, "base64").toString("base64") !== signature
  ) {
    throw new Error(
      "Minimum-version policy signature must be canonical base64.",
    );
  }
  try {
    decodeUpdaterSignatureEnvelope(signature);
  } catch {
    throw new Error(
      "Minimum-version policy signature must contain a Tauri minisign envelope.",
    );
  }
  // Keep construction explicit so serialization has the documented order.
  return {
    issuedAt: validIssuedAt(policy.issuedAt),
    stable: releaseVersion(policy.stable, "stable", { stableOnly: true }),
    beta: releaseVersion(policy.beta, "beta"),
    signature,
  };
}

function withoutSigningKeys(env) {
  const clean = { ...env };
  for (const key of SIGNING_ENV_KEYS) delete clean[key];
  return clean;
}

/** Signs the exact payload using the repository's configured Tauri updater key. */
export function signMinimumVersionPolicy({
  issuedAt = currentUnixSeconds(),
  stable,
  beta,
  env = process.env,
  runner = spawnSync,
  root = repoRoot,
  tempRoot = os.tmpdir(),
  now = currentUnixSeconds(),
}) {
  const payload = buildMinimumVersionPayload({ issuedAt, stable, beta });
  assertNotFarFuture(issuedAt, now);
  if (!String(env.TAURI_SIGNING_PRIVATE_KEY ?? "").trim()) {
    throw new Error(
      "Set TAURI_SIGNING_PRIVATE_KEY in .env to sign minimum-version policy with the existing updater key.",
    );
  }
  const directory = fs.mkdtempSync(
    path.join(tempRoot, "arlet-min-version-sign-"),
  );
  try {
    const payloadPath = path.join(directory, "minimum-version-policy.txt");
    fs.writeFileSync(payloadPath, payload, { mode: 0o600 });
    const result = runner(
      process.execPath,
      [
        path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"),
        "signer",
        "sign",
        payloadPath,
      ],
      {
        cwd: root,
        env: { ...env },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
        timeout: SIGNER_TIMEOUT_MS,
        windowsHide: true,
      },
    );
    if (result?.error) {
      throw new Error(
        `Could not run the Tauri policy signer (${errorCodeOf(result.error)}).`,
      );
    }
    if (result?.status !== 0) {
      throw new Error(
        `The Tauri policy signer exited with ${result?.status ?? "unknown"}; the policy was not signed.`,
      );
    }
    const signaturePath = `${payloadPath}.sig`;
    if (!fs.existsSync(signaturePath)) {
      throw new Error(
        "The Tauri signer wrote no minimum-version signature file.",
      );
    }
    const signature = normalizeUpdaterSignature(signaturePath);
    const envelope = {
      issuedAt: validIssuedAt(issuedAt),
      stable: releaseVersion(stable, "stable", { stableOnly: true }),
      beta: releaseVersion(beta, "beta"),
      signature,
    };
    validateMinimumVersionPolicy(envelope, { now });
    return envelope;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Verifies the policy's exact payload against plugins.updater.pubkey. */
export function verifyMinimumVersionPolicy({
  root = repoRoot,
  policy,
  runner = spawnSync,
  tempRoot = os.tmpdir(),
  env = process.env,
  now = currentUnixSeconds(),
}) {
  const checked = validateMinimumVersionPolicy(policy, { now });
  try {
    return verifyUpdaterSignaturePayload({
      root,
      payload: buildMinimumVersionPayload(checked),
      signature: checked.signature,
      runner,
      tempRoot,
      env: withoutSigningKeys(env),
    });
  } catch (error) {
    const message = messageOf(error);
    if (/signature does not verify/iu.test(message)) {
      throw new Error(
        "Minimum-version policy signature does not verify against plugins.updater.pubkey.",
      );
    }
    throw error;
  }
}

// The live policy sits beside the hosted MusicKit token on the Spaces CDN.
export const MINIMUM_VERSION_PUBLIC_URL =
  "https://music-api.arlet.rosiecdn.win/musickit/min-version.json";
const LIVE_TIMEOUT_MS = 20_000;

/**
 * Reads the live policy with a GET that bypasses caches. 403 and 404 mean
 * nothing is published yet and return `{ published: false, httpStatus }`.
 * Any other failure throws. A 200 body must be a valid policy whose signature
 * verifies against plugins.updater.pubkey.
 */
export async function fetchLiveMinimumVersionPolicy({
  fetchFn = globalThis.fetch,
  url = MINIMUM_VERSION_PUBLIC_URL,
  root = repoRoot,
  runner = spawnSync,
  tempRoot = os.tmpdir(),
  env = process.env,
  now = currentUnixSeconds(),
} = {}) {
  let response;
  try {
    response = await fetchFn(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(LIVE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `${url} is unreachable (${error?.name ?? "request failed"}).`,
    );
  }
  if (response.status === 403 || response.status === 404) {
    return { published: false, httpStatus: response.status };
  }
  if (response.status !== 200) {
    throw new Error(`${url} answered HTTP ${response.status}.`);
  }
  let parsed;
  try {
    parsed = JSON.parse(
      Buffer.from(await response.arrayBuffer()).toString("utf8"),
    );
  } catch {
    throw new Error(`${url} is not valid JSON.`);
  }
  const policy = validateMinimumVersionPolicy(parsed, { now });
  verifyMinimumVersionPolicy({ root, policy, runner, tempRoot, env, now });
  return { published: true, policy };
}

/**
 * The `min-version:check` gate: the live file must exist (200), be a valid
 * policy, and verify. Needs no secrets. A 403 or 404 means nothing is
 * published yet.
 */
export async function checkLiveMinimumVersionPolicy(options = {}) {
  const url = options.url ?? MINIMUM_VERSION_PUBLIC_URL;
  const live = await fetchLiveMinimumVersionPolicy({ ...options, url });
  if (!live.published) {
    throw new Error(
      `${url} is not published (HTTP ${live.httpStatus}). Publish it with npm run min-version:publish.`,
    );
  }
  const { issuedAt, stable, beta } = live.policy;
  return { issuedAt, stable, beta };
}

/**
 * @param {string[]} args
 * @returns {{issuedAt: number, stable: string, beta: string, output: string}}
 */
function parseSignArguments(args) {
  /** @type {{issuedAt: number, stable?: string, beta?: string, output?: string}} */
  const options = { issuedAt: Math.floor(Date.now() / 1000) };
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (!["--stable", "--beta", "--issued-at", "--output"].includes(argument)) {
      throw new Error(`Unknown sign argument: ${argument}`);
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) {
      throw new Error(`${argument} requires a value.`);
    }
    if (argument === "--issued-at") {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) {
        throw new Error("--issued-at must be Unix seconds as an integer.");
      }
      options.issuedAt = Number(value);
    } else if (argument === "--stable") {
      options.stable = value;
    } else if (argument === "--beta") {
      options.beta = value;
    } else {
      options.output = value;
    }
  }
  if (!options.stable) throw new Error("sign requires --stable.");
  if (!options.beta) throw new Error("sign requires --beta.");
  if (!options.output) throw new Error("sign requires --output.");
  return {
    issuedAt: options.issuedAt,
    stable: options.stable,
    beta: options.beta,
    output: options.output,
  };
}

function writePolicy(output, policy) {
  const fullPath = path.resolve(output);
  const bytes = `${JSON.stringify(
    {
      issuedAt: policy.issuedAt,
      stable: policy.stable,
      beta: policy.beta,
      signature: policy.signature,
    },
    null,
    2,
  )}\n`;
  fs.writeFileSync(fullPath, bytes, { mode: 0o600 });
  return fullPath;
}

/**
 * @param {string[]} argv
 * @param {{
 *   now?: number,
 *   fetchFn?: any,
 *   runner?: any,
 *   tempRoot?: string,
 *   env?: Record<string, string | undefined>,
 *   log?: (line: string) => void,
 * }} [options]
 */
export async function main(
  argv,
  {
    now = currentUnixSeconds(),
    fetchFn,
    runner,
    tempRoot,
    env,
    log = (line) => console.log(line),
  } = {},
) {
  const [command, ...args] = argv;
  if (command === "check-live") {
    if (args.length > 0) {
      throw new Error(
        "Usage: min-version-policy.js check-live (no arguments).",
      );
    }
    const live = await checkLiveMinimumVersionPolicy({
      now,
      fetchFn,
      runner,
      tempRoot,
      env,
    });
    log(
      `min-version:check: ok, the live policy is issuedAt ${live.issuedAt}, stable ${live.stable}, beta ${live.beta}, and its signature verifies.`,
    );
    return 0;
  }
  if (command === "sign") {
    const options = parseSignArguments(args);
    const policy = signMinimumVersionPolicy({
      ...options,
      root: repoRoot,
      now,
    });
    verifyMinimumVersionPolicy({ root: repoRoot, policy, now });
    const outputPath = writePolicy(options.output, policy);
    console.log(`Minimum-version policy signed and verified: ${outputPath}`);
    return 0;
  }
  if (command === "validate") {
    if (args.length !== 1 || args[0].startsWith("-")) {
      throw new Error("Usage: min-version-policy.js validate <policy.json>.");
    }
    const policyPath = path.resolve(args[0]);
    let policy;
    try {
      policy = JSON.parse(fs.readFileSync(policyPath, "utf8"));
    } catch (error) {
      throw new Error(`Could not read policy JSON: ${messageOf(error)}`);
    }
    validateMinimumVersionPolicy(policy, { now });
    verifyMinimumVersionPolicy({ root: repoRoot, policy, now });
    console.log(`Minimum-version policy signature verified: ${policyPath}`);
    return 0;
  }
  throw new Error(
    "Usage: min-version-policy.js sign --stable <semver> --beta <semver> --output <path> [--issued-at <unix-seconds>] | validate <policy.json> | check-live.",
  );
}

if (
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`min-version-policy: ${messageOf(error)}`);
      process.exitCode = 1;
    },
  );
}
