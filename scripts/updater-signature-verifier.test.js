import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  verifyUpdaterSignaturePayload,
  verifyUpdaterSignatures,
} from "./updater-signature-verifier.js";
import {
  encodeEnvelope,
  pinnedRoot,
  publicKeyText,
  signatureLines,
  throwawayKey,
} from "./minisign-fixture.js";
import { safeChildEnv } from "./safe-child-env.cjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// verifyUpdaterSignaturePayload replaced a cargo run, so these are the ways it could
// accept something it must refuse, written before the code:
// - wrong key id: a good signature whose packet names another key;
// - another key's signature under the pinned key id;
// - wrong algorithm marker in the signature or in the pinned public key;
// - changed payload, trusted comment, global signature or file signature;
// - truncated input: the outer base64, either binary line, or a missing line;
// - non-base64 input, outer or inner, including base64 with stray characters;
// - a legacy non-prehashed ("Ed") signature, although it is mathematically valid;
// - extra lines after the envelope, or a blank line inside it;
// - a pinned public key of the wrong length;
// and one way it could refuse what it must accept: a signature from the Tauri signer.

const encode = encodeEnvelope;

/** A repository root that pins `pubkey`, removed after the test. */
function pinnedFor(t, pubkey) {
  const directory = pinnedRoot(pubkey);
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function flipByte(base64, index) {
  const bytes = Buffer.from(base64, "base64");
  bytes[index] ^= 1;
  return bytes.toString("base64");
}

const PAYLOAD = Buffer.from("arlet-minimum-version-v1\n1\n1.0.0\n1.0.0");

test("a throwaway key's signature verifies", (t) => {
  const key = throwawayKey();
  const pinned = pinnedFor(t, publicKeyText(key));
  for (const signature of [
    encode(signatureLines(key, PAYLOAD)),
    Buffer.from(signatureLines(key, PAYLOAD).join("\r\n")).toString("base64"),
  ]) {
    assert.equal(
      verifyUpdaterSignaturePayload({
        root: pinned,
        payload: PAYLOAD,
        signature,
      }),
      true,
    );
  }
});

test("every altered or malformed signature is refused", (t) => {
  const key = throwawayKey();
  const other = throwawayKey();
  const pinned = pinnedFor(t, publicKeyText(key));
  const good = signatureLines(key, PAYLOAD);
  const withLine = (index, value) =>
    encode(good.map((line, at) => (at === index ? value : line)));
  const whole = encode(good);
  const cases = {
    "wrong key id": encode(
      signatureLines(key, PAYLOAD, { keyId: other.keyId }),
    ),
    "another key under the pinned id": encode(
      signatureLines(other, PAYLOAD, { keyId: key.keyId }),
    ),
    "unknown algorithm marker": encode(
      signatureLines(key, PAYLOAD, { marker: "XX" }),
    ),
    "legacy signature": encode(signatureLines(key, PAYLOAD, { marker: "Ed" })),
    "changed trusted comment": withLine(2, "trusted comment: timestamp:2"),
    "trusted comment without its prefix": withLine(2, "timestamp:1\tfile:x"),
    "changed global signature": withLine(3, flipByte(good[3], 0)),
    "changed file signature": withLine(1, flipByte(good[1], 20)),
    "truncated outer base64": whole.slice(0, whole.length - 8),
    "truncated signature line": withLine(1, good[1].slice(0, -4)),
    "truncated global line": withLine(3, good[3].slice(0, -4)),
    "missing global line": encode(good.slice(0, 3)),
    "outer text that is not base64": "%%%not-base64%%%",
    "outer base64 with stray characters": `${whole.slice(0, 8)}!${whole.slice(8)}`,
    "inner signature that is not base64": withLine(1, `!${good[1]}`),
    "inner global with stray characters": withLine(3, `${good[3]} x`),
    "extra line": encode([...good, "trusted comment: more"]),
    "extra blank lines": encode([...good, "", ""]),
    "blank line inside": encode([good[0], "", ...good.slice(1)]),
    empty: "",
  };
  for (const [label, signature] of Object.entries(cases)) {
    assert.throws(
      () =>
        verifyUpdaterSignaturePayload({
          root: pinned,
          payload: PAYLOAD,
          signature,
        }),
      /does not verify|minisign envelope/,
      label,
    );
  }
  assert.throws(
    () =>
      verifyUpdaterSignaturePayload({
        root: pinned,
        payload: Buffer.concat([PAYLOAD, Buffer.from(" ")]),
        signature: whole,
      }),
    /does not verify/,
    "changed payload",
  );
});

test("a pinned public key with a wrong marker or length is refused", (t) => {
  const key = throwawayKey();
  const signature = encode(signatureLines(key, PAYLOAD));
  for (const pubkey of [
    publicKeyText(key, { marker: "XX" }),
    publicKeyText(key, { raw: key.raw.subarray(1) }),
  ]) {
    assert.throws(
      () =>
        verifyUpdaterSignaturePayload({
          root: pinnedFor(t, pubkey),
          payload: PAYLOAD,
          signature,
        }),
      /does not verify/,
    );
  }
});

// Guards the format itself: the fixtures above are our own reading of minisign.
test("a signature from the Tauri signer verifies", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-signer-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const signer = (...args) => {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "node_modules", "@tauri-apps", "cli", "tauri.js"),
        "signer",
        ...args,
      ],
      { env: safeChildEnv(), encoding: "utf8", input: "\n" },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  const keyFile = path.join(directory, "key");
  const payloadFile = path.join(directory, "payload.txt");
  fs.writeFileSync(payloadFile, PAYLOAD);
  signer("generate", "--ci", "--write-keys", keyFile);
  signer("sign", "--private-key-path", keyFile, "--password", "", payloadFile);
  const pinned = pinnedFor(t, fs.readFileSync(`${keyFile}.pub`, "utf8").trim());
  const signature = fs.readFileSync(`${payloadFile}.sig`, "utf8").trim();
  assert.equal(
    verifyUpdaterSignaturePayload({
      root: pinned,
      payload: PAYLOAD,
      signature,
    }),
    true,
  );
});

function fakeZeroSignature() {
  const packet = Buffer.concat([Buffer.from([0x45, 0x64]), Buffer.alloc(72)]);
  const global = Buffer.alloc(64);
  const envelope = [
    "untrusted comment: signature",
    packet.toString("base64"),
    "trusted comment: timestamp:0",
    global.toString("base64"),
  ].join("\n");
  return Buffer.from(envelope, "utf8").toString("base64");
}

test("cryptographic updater verification rejects a zero-filled fake signature", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-updater-signature-test-"),
  );
  try {
    const artifact = path.join(directory, "Arlet_0.1.0_x64-setup.exe");
    const signature = `${artifact}.sig`;
    fs.writeFileSync(artifact, "fake installer");
    fs.writeFileSync(signature, fakeZeroSignature());
    assert.throws(
      () =>
        verifyUpdaterSignatures({
          root,
          releaseDir: directory,
          byName: new Map([[path.basename(artifact), artifact]]),
          signatureByBaseName: new Map([[path.basename(artifact), signature]]),
          resolveUpdaterTargets: (name) =>
            /-setup\.exe$/i.test(name) ? [{ os: "windows" }] : [],
        }),
      /Updater artifact signature verification failed/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("cryptographic updater verification rejects unsupported artifact names", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-updater-name-test-"),
  );
  try {
    const artifact = path.join(directory, "Arlet_0.1.0_x64-setup.exe");
    const unexpected = path.join(directory, "Arlet_0.1.0_x86-setup.exe");
    const signature = `${artifact}.sig`;
    fs.writeFileSync(artifact, "valid-looking installer");
    fs.writeFileSync(unexpected, "unexpected installer");
    fs.writeFileSync(signature, fakeZeroSignature());
    assert.throws(
      () =>
        verifyUpdaterSignatures({
          root,
          releaseDir: directory,
          byName: new Map([
            [path.basename(artifact), artifact],
            [path.basename(unexpected), unexpected],
          ]),
          signatureByBaseName: new Map([[path.basename(artifact), signature]]),
          resolveUpdaterTargets: (name) =>
            /^Arlet_[^/\\]+_(?:x64|arm64)-setup\.exe$/i.test(name)
              ? [{ os: "windows" }]
              : [],
          runner: () => ({ status: 0 }),
        }),
      /Unsupported updater artifact name/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// Failure mode: cargo runs every build script and proc-macro in the dependency
// tree, so release secrets loaded from .env must not be in its environment,
// while ordinary variables that cargo needs must stay.
test("the signature verifier's cargo child never sees release secrets", () => {
  const secrets = [
    "TAURI_SIGNING_PRIVATE_KEY",
    "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
    "GPG_PASSPHRASE",
    "ARLET_TOKEN_SPACES_SECRET",
    "AZURE_CLIENT_SECRET",
  ];
  const names = [...secrets, "ARLET_HARMLESS_SETTING"];
  const before = names.map((name) => [name, process.env[name]]);
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-updater-env-test-"),
  );
  try {
    for (const name of names) process.env[name] = "fake-value";
    const artifact = path.join(directory, "Arlet_0.1.0_x64-setup.exe");
    fs.writeFileSync(artifact, "installer");
    fs.writeFileSync(`${artifact}.sig`, fakeZeroSignature());
    const environments = [];
    const runner = (_command, _args, options) => {
      environments.push(options.env);
      return { status: 0 };
    };
    verifyUpdaterSignatures({
      root,
      releaseDir: directory,
      byName: new Map([[path.basename(artifact), artifact]]),
      signatureByBaseName: new Map([
        [path.basename(artifact), `${artifact}.sig`],
      ]),
      resolveUpdaterTargets: () => [{ os: "windows" }],
      runner,
    });
    assert.equal(environments.length, 1);
    for (const env of environments) {
      for (const name of secrets) assert.equal(env?.[name], undefined, name);
      assert.equal(env.ARLET_HARMLESS_SETTING, "fake-value");
    }
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
