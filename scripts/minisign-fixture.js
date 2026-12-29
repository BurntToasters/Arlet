// Test fixture only: minisign keys and signatures made in this process, so the
// signature checks run for real without the release key.

import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function throwawayKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    keyId: randomBytes(8),
    raw: Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url"),
    privateKey,
  };
}

/** The `plugins.updater.pubkey` form of a key. */
export function publicKeyText(key, { marker = "Ed", raw = key.raw } = {}) {
  const packet = Buffer.concat([Buffer.from(marker), key.keyId, raw]);
  return Buffer.from(
    `untrusted comment: minisign public key: TEST\n${packet.toString("base64")}\n`,
  ).toString("base64");
}

export function signatureLines(
  key,
  payload,
  { marker = "ED", keyId = key.keyId, comment = "timestamp:1\tfile:x" } = {},
) {
  // "Ed" is the legacy form: the content itself is signed, not its digest.
  const message =
    marker === "Ed"
      ? Buffer.from(payload)
      : createHash("blake2b512").update(payload).digest();
  const signature = sign(null, message, key.privateKey);
  const global = sign(
    null,
    Buffer.concat([signature, Buffer.from(comment)]),
    key.privateKey,
  );
  return [
    "untrusted comment: signature",
    Buffer.concat([Buffer.from(marker), keyId, signature]).toString("base64"),
    `trusted comment: ${comment}`,
    global.toString("base64"),
  ];
}

export const encodeEnvelope = (lines) =>
  Buffer.from(`${lines.join("\n")}\n`).toString("base64");

export const signMinisign = (key, payload) =>
  encodeEnvelope(signatureLines(key, payload));

/** A temporary repository root that pins `pubkey`. The caller removes it. */
export function pinnedRoot(pubkey) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-pinned-"));
  fs.mkdirSync(path.join(directory, "src-tauri"));
  fs.writeFileSync(
    path.join(directory, "src-tauri", "tauri.conf.json"),
    JSON.stringify({ plugins: { updater: { pubkey } } }),
  );
  return directory;
}
