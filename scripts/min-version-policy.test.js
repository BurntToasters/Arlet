import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildMinimumVersionPayload,
  signMinimumVersionPolicy,
  validateMinimumVersionPolicy,
  verifyMinimumVersionPolicy,
} from "./min-version-policy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const signatureEnvelope = Buffer.from(
  [
    "untrusted comment: signature",
    Buffer.from([0x45, 0x64, ...Array(72).fill(0)]).toString("base64"),
    "trusted comment: timestamp:0",
    Buffer.alloc(64).toString("base64"),
  ].join("\n"),
).toString("base64");

function tempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "arlet-min-version-test-"));
}

function validPolicy(overrides = {}) {
  return {
    issuedAt: 1_800_000_000,
    stable: "0.0.0",
    beta: "0.5.0-beta.2",
    signature: signatureEnvelope,
    ...overrides,
  };
}

test("minimum-version payload uses the fixed signed bytes without a final newline", () => {
  assert.equal(
    buildMinimumVersionPayload({
      issuedAt: 1_800_000_000,
      stable: "1.2.3",
      beta: "1.3.0-beta.4",
    }).toString("utf8"),
    "arlet-minimum-version-v1\n1800000000\n1.2.3\n1.3.0-beta.4",
  );
});

test("minimum-version floors require canonical stable and beta release versions", () => {
  for (const stable of ["01.2.3", "1.2", "1.2.3-beta.1", "1.2.3+build.1"]) {
    assert.throws(
      () =>
        buildMinimumVersionPayload({
          issuedAt: 1,
          stable,
          beta: "1.2.3-beta.1",
        }),
      /stable.*canonical stable semver/i,
    );
  }
  for (const beta of [
    "1.2.3-beta.01",
    "1.2.3-rc.1",
    "v1.2.3",
    "1.2.3+build.1",
  ]) {
    assert.throws(
      () => buildMinimumVersionPayload({ issuedAt: 1, stable: "0.0.0", beta }),
      /beta.*canonical semver/i,
    );
  }
});

test("minimum-version core numbers fit Rust semver's u64 components", () => {
  const max = "18446744073709551615";
  const overflow = "18446744073709551616";
  assert.doesNotThrow(() =>
    buildMinimumVersionPayload({
      issuedAt: 1,
      stable: `${max}.${max}.${max}`,
      beta: `${max}.${max}.${max}-beta.1`,
    }),
  );

  for (const version of [
    `${overflow}.0.0`,
    `0.${overflow}.0`,
    `0.0.${overflow}`,
  ]) {
    assert.throws(
      () =>
        buildMinimumVersionPayload({
          issuedAt: 1,
          stable: version,
          beta: "0.0.0",
        }),
      /u64/i,
    );
    assert.throws(
      () =>
        buildMinimumVersionPayload({
          issuedAt: 1,
          stable: "0.0.0",
          beta: `${version}-beta.1`,
        }),
      /u64/i,
    );
  }
});

test("minimum-version timestamp must be a nonnegative safe integer", () => {
  for (const issuedAt of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1800000000"]) {
    assert.throws(
      () =>
        buildMinimumVersionPayload({
          issuedAt,
          stable: "0.0.0",
          beta: "0.0.0",
        }),
      /issuedAt.*Unix seconds integer/i,
    );
  }
});

test("policy validator rejects malformed envelope fields and signatures", () => {
  for (const policy of [
    validPolicy({ issuedAt: 1.1 }),
    validPolicy({ stable: "1.2.3-beta.1" }),
    validPolicy({ signature: "%%%" }),
    validPolicy({ signature: Buffer.from("not minisign").toString("base64") }),
    { ...validPolicy(), unexpected: true },
    { ...validPolicy(), beta: undefined },
  ]) {
    assert.throws(() => validateMinimumVersionPolicy(policy));
  }
  assert.deepEqual(validateMinimumVersionPolicy(validPolicy()), validPolicy());
});

test("signer passes the exact policy payload to Tauri and captures its signature", () => {
  const directory = tempDirectory();
  const calls = [];
  try {
    const policy = signMinimumVersionPolicy({
      issuedAt: 1_800_000_000,
      stable: "1.2.3",
      beta: "1.3.0-beta.4",
      env: {
        TAURI_SIGNING_PRIVATE_KEY: "synthetic test key",
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "synthetic test password",
      },
      root,
      tempRoot: directory,
      runner(command, args, options) {
        calls.push({ command, args, options });
        assert.equal(
          fs.readFileSync(args.at(-1), "utf8"),
          "arlet-minimum-version-v1\n1800000000\n1.2.3\n1.3.0-beta.4",
        );
        fs.writeFileSync(`${args.at(-1)}.sig`, signatureEnvelope);
        return { status: 0 };
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[1], "signer");
    assert.equal(calls[0].args[2], "sign");
    assert.equal(policy.signature, signatureEnvelope);
    assert.deepEqual(Object.keys(policy), [
      "issuedAt",
      "stable",
      "beta",
      "signature",
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("signer fails closed when the updater private key is missing", () => {
  assert.throws(
    () =>
      signMinimumVersionPolicy({
        issuedAt: 1,
        stable: "0.0.0",
        beta: "0.0.0",
        env: {},
        root,
        runner() {
          assert.fail("signer must not run without a configured key");
        },
      }),
    /TAURI_SIGNING_PRIVATE_KEY/,
  );
});

test("verifier sends the exact signed payload and minisign envelope to Cargo", () => {
  const directory = tempDirectory();
  try {
    const policy = validPolicy();
    let verifiedBytes;
    const result = verifyMinimumVersionPolicy({
      root,
      policy,
      tempRoot: directory,
      runner(command, args) {
        assert.equal(command, "cargo");
        verifiedBytes = fs.readFileSync(args.at(-2));
        assert.equal(
          fs.readFileSync(args.at(-1), "utf8"),
          "untrusted comment: signature\n" +
            Buffer.from([0x45, 0x64, ...Array(72).fill(0)]).toString("base64") +
            "\ntrusted comment: timestamp:0\n" +
            Buffer.alloc(64).toString("base64"),
        );
        return { status: 0 };
      },
    });

    assert.equal(result, true);
    assert.equal(
      verifiedBytes.toString("utf8"),
      "arlet-minimum-version-v1\n1800000000\n0.0.0\n0.5.0-beta.2",
    );
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("verifier rejects a cryptographic failure and removes its temporary files", () => {
  const directory = tempDirectory();
  try {
    assert.throws(
      () =>
        verifyMinimumVersionPolicy({
          root,
          policy: validPolicy(),
          tempRoot: directory,
          runner: () => ({ status: 1 }),
        }),
      /signature does not verify/i,
    );
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
