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
export function validateMinimumVersionPolicy(policy) {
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
  issuedAt = Math.floor(Date.now() / 1000),
  stable,
  beta,
  env = process.env,
  runner = spawnSync,
  root = repoRoot,
  tempRoot = os.tmpdir(),
}) {
  const payload = buildMinimumVersionPayload({ issuedAt, stable, beta });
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
    validateMinimumVersionPolicy(envelope);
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
}) {
  const checked = validateMinimumVersionPolicy(policy);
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

async function main(argv) {
  const [command, ...args] = argv;
  if (command === "sign") {
    const options = parseSignArguments(args);
    const policy = signMinimumVersionPolicy({ ...options, root: repoRoot });
    verifyMinimumVersionPolicy({ root: repoRoot, policy });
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
    validateMinimumVersionPolicy(policy);
    verifyMinimumVersionPolicy({ root: repoRoot, policy });
    console.log(`Minimum-version policy signature verified: ${policyPath}`);
    return 0;
  }
  throw new Error(
    "Usage: min-version-policy.js sign --stable <semver> --beta <semver> --output <path> [--issued-at <unix-seconds>] | validate <policy.json>.",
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
