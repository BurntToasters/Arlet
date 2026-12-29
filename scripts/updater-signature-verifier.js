import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  createHash,
  createPublicKey,
  verify as verifySignature,
} from "node:crypto";
import { safeChildEnv } from "./safe-child-env.cjs";
import { messageOf } from "./script-utils.js";

// Shape checks in validate-updater-manifest.js intentionally stay cheap. This
// release-only gate performs the cryptographic check against the public key
// pinned in src-tauri/tauri.conf.json, so a zero-filled or otherwise forged
// minisign envelope cannot pass by looking structurally valid.
/**
 * The base64 form of a signature. `tauri signer sign` writes it that way, but older
 * release VMs can leave the four-line minisign envelope unencoded.
 */
export function normalizeUpdaterSignature(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";
  return trimmed.includes("untrusted comment:")
    ? Buffer.from(trimmed, "utf8").toString("base64")
    : trimmed;
}

export function readUpdaterSignature(signaturePath) {
  return normalizeUpdaterSignature(fs.readFileSync(signaturePath, "utf8"));
}

function readPinnedPublicKey(root) {
  const configPath = path.join(root, "src-tauri", "tauri.conf.json");
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read src-tauri/tauri.conf.json: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const encoded = config.plugins?.updater?.pubkey;
  if (typeof encoded !== "string" || !encoded.trim()) {
    throw new Error("tauri.conf.json is missing plugins.updater.pubkey.");
  }
  let decoded;
  try {
    decoded = Buffer.from(encoded.trim(), "base64");
    if (
      !decoded.length ||
      decoded.toString("base64") !== encoded.trim() ||
      !decoded.toString("utf8").startsWith("untrusted comment:")
    ) {
      throw new Error("not a canonical base64 minisign key");
    }
  } catch (error) {
    throw new Error(
      `tauri.conf.json has an invalid updater public key: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return decoded;
}

export function verifyUpdaterSignatures({
  root,
  releaseDir,
  byName,
  signatureByBaseName,
  resolveUpdaterTargets,
  runner = spawnSync,
}) {
  if (!(byName instanceof Map) || !(signatureByBaseName instanceof Map)) {
    throw new Error("Updater signature verification requires artifact maps.");
  }
  if (typeof resolveUpdaterTargets !== "function") {
    throw new Error(
      "Updater signature verification requires a target resolver.",
    );
  }

  const pairs = [];
  const eligibleArtifacts = [];
  const missingSignatures = [];
  const unsupportedArtifacts = [];
  for (const [name, artifactPath] of byName) {
    if (name.endsWith(".sig")) {
      continue;
    }
    const targets = resolveUpdaterTargets(name);
    if (targets.length === 0) {
      unsupportedArtifacts.push(name);
      continue;
    }
    eligibleArtifacts.push(name);
    const signaturePath = signatureByBaseName.get(name);
    if (signaturePath) pairs.push([artifactPath, signaturePath]);
    else missingSignatures.push(`${name}.sig`);
  }
  if (missingSignatures.length > 0) {
    throw new Error(
      `Missing updater signature file(s): ${missingSignatures.sort().join(", ")}.`,
    );
  }
  if (unsupportedArtifacts.length > 0) {
    throw new Error(
      `Unsupported updater artifact name(s) cannot be cryptographically verified: ${unsupportedArtifacts.sort().join(", ")}.`,
    );
  }
  if (eligibleArtifacts.length === 0) {
    throw new Error(
      "Updater signature verification found no updater-eligible artifacts.",
    );
  }
  if (pairs.length === 0) {
    throw new Error(
      "Updater signature verification found zero eligible pairs.",
    );
  }

  const publicKey = readPinnedPublicKey(root);
  const temporaryDirectory = fs.mkdtempSync(
    path.join(releaseDir, ".updater-verify-"),
  );
  try {
    const publicKeyPath = path.join(temporaryDirectory, "updater.pub");
    fs.writeFileSync(publicKeyPath, publicKey, { mode: 0o600 });
    const verifierArgs = [
      "run",
      "--locked",
      "--quiet",
      "--manifest-path",
      path.join(root, "src-tauri", "Cargo.toml"),
      "--example",
      "verify_updater_signatures",
      "--",
      publicKeyPath,
    ];
    for (const [index, [artifactPath, signaturePath]] of pairs.entries()) {
      const normalizedPath = path.join(
        temporaryDirectory,
        `signature-${index}.minisig`,
      );
      fs.writeFileSync(
        normalizedPath,
        Buffer.from(readUpdaterSignature(signaturePath), "base64").toString(
          "utf8",
        ),
        { mode: 0o600 },
      );
      verifierArgs.push(artifactPath, normalizedPath);
    }
    // Cargo runs dependency build scripts, which must not see release secrets.
    const result = runner("cargo", verifierArgs, {
      cwd: root,
      env: safeChildEnv(),
      stdio: "inherit",
      timeout: 180_000,
      windowsHide: true,
    });
    if (result?.error) throw result.error;
    if (result?.status !== 0) {
      throw new Error(
        `Updater artifact signature verification failed (cargo exit ${result?.status ?? "unknown"}).`,
      );
    }
    return true;
  } finally {
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}

/**
 * Decodes a base64 signature (the text `tauri signer sign` writes to `.sig`)
 * into its minisign envelope. Throws before any verifier runs on other input.
 */
export function decodeUpdaterSignatureEnvelope(signature) {
  const text = String(signature ?? "").trim();
  const envelope = text ? Buffer.from(text, "base64").toString("utf8") : "";
  if (!envelope.startsWith("untrusted comment:")) {
    throw new Error("Signature is not a base64 minisign envelope.");
  }
  return envelope;
}

/** The bytes of a canonical base64 string, or null. Node's decoder skips what it cannot read. */
function strictBase64(text) {
  const bytes = Buffer.from(text, "base64");
  return text && bytes.toString("base64") === text ? bytes : null;
}

/** Lines as bytes (latin1 keeps every byte), with at most one final newline. */
function minisignLines(bytes) {
  const lines = bytes.toString("latin1").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => line.replace(/\r$/, ""));
}

const UNTRUSTED = "untrusted comment:";
const TRUSTED = "trusted comment: ";

function pinnedEd25519Key(publicKeyBytes) {
  const lines = minisignLines(publicKeyBytes);
  const packet = strictBase64(lines[1] ?? "");
  if (
    lines.length !== 2 ||
    packet?.length !== 42 ||
    packet.toString("latin1", 0, 2) !== "Ed"
  ) {
    throw new Error("the pinned public key is not a minisign Ed25519 key");
  }
  return {
    keyId: packet.subarray(2, 10),
    key: createPublicKey({
      key: {
        kty: "OKP",
        crv: "Ed25519",
        x: packet.subarray(10).toString("base64url"),
      },
      format: "jwk",
    }),
  };
}

/** Throws the reason unless `signature` is a prehashed minisign signature of `payload`. */
function checkMinisign(publicKeyBytes, payload, signature) {
  const envelope = strictBase64(signature);
  if (!envelope) throw new Error("the signature is not canonical base64");
  const lines = minisignLines(envelope);
  if (
    lines.length !== 4 ||
    !lines[0].startsWith(UNTRUSTED) ||
    !lines[2].startsWith(TRUSTED)
  ) {
    throw new Error("the signature is not a four-line minisign envelope");
  }
  const packet = strictBase64(lines[1]);
  const globalSignature = strictBase64(lines[3]);
  if (packet?.length !== 74 || globalSignature?.length !== 64) {
    throw new Error("the signature is truncated or not base64");
  }
  // "ED" signs the BLAKE2b digest. The legacy "Ed" form is not accepted.
  if (packet.toString("latin1", 0, 2) !== "ED") {
    throw new Error("the signature algorithm is not prehashed Ed25519");
  }
  const { keyId, key } = pinnedEd25519Key(publicKeyBytes);
  if (!packet.subarray(2, 10).equals(keyId)) {
    throw new Error("the signature was made with another key");
  }
  const fileSignature = packet.subarray(10);
  const digest = createHash("blake2b512").update(payload).digest();
  if (!verifySignature(null, digest, key, fileSignature)) {
    throw new Error("the signature does not match the content");
  }
  const comment = Buffer.from(lines[2].slice(TRUSTED.length), "latin1");
  const signed = Buffer.concat([fileSignature, comment]);
  if (!verifySignature(null, signed, key, globalSignature)) {
    throw new Error("the trusted comment was changed");
  }
}

/**
 * Cryptographically verifies one payload (bytes) against a base64 minisign
 * signature with the public key pinned in src-tauri/tauri.conf.json. It runs in
 * this process, so checking a small file needs no cargo build.
 */
export function verifyUpdaterSignaturePayload({ root, payload, signature }) {
  if (!Buffer.isBuffer(payload)) {
    throw new Error(
      "Updater signature verification requires a Buffer payload.",
    );
  }
  decodeUpdaterSignatureEnvelope(signature);
  const publicKey = readPinnedPublicKey(root);
  try {
    checkMinisign(publicKey, payload, String(signature).trim());
  } catch (error) {
    throw new Error(
      `The MusicKit token signature does not verify against plugins.updater.pubkey (${messageOf(error)}).`,
    );
  }
  return true;
}
