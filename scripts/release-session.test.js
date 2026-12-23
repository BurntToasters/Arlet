import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import {
  REQUIRED_QUALITY_GATE_STAGES,
  createReleaseSession,
  currentReleaseIdentity,
  validateQualityGate,
} from "./release-session.js";

// Failure modes covered before production edits:
// - identity and timestamp alone must not validate an old/incomplete proof;
// - all mandatory stages must be explicitly represented in a valid proof;
// - release-session creation must validate coverage before accepting a proof;
// - only the native app E2E may be deferred (SSH release VM); a deferred stage
//   cannot also be verified, and deferral cannot cover any other stage.
// - reading the Tauri CLI version (third-party code) hands it a release secret.

const now = 1_800_000_000_000;
const expectedIdentity = {
  version: "0.4.0-beta.2",
  commit: "abc123",
  platform: "win32",
  arch: "x64",
  node: "v24.0.0",
  rustc: "rustc test",
  tauriCli: "unknown",
  packageLockSha256: "package-lock-hash",
  cargoLockSha256: "cargo-lock-hash",
};

function proof(overrides = {}) {
  return {
    ...expectedIdentity,
    completedAt: now - 1,
    verifiedStages: [...REQUIRED_QUALITY_GATE_STAGES],
    ...overrides,
  };
}

function scratchReleaseRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-quality-proof-"));
  fs.mkdirSync(path.join(root, "src-tauri"), { recursive: true });
  fs.mkdirSync(path.join(root, "coverage"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ version: "0.4.0-beta.2" }),
  );
  fs.writeFileSync(path.join(root, "package-lock.json"), "fixture lock\n");
  fs.writeFileSync(
    path.join(root, "src-tauri", "Cargo.lock"),
    "fixture cargo lock\n",
  );
  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Release Proof Test"], {
    cwd: root,
  });
  execFileSync("git", ["config", "user.email", "proof-test@example.invalid"], {
    cwd: root,
  });
  execFileSync(
    "git",
    ["add", "package.json", "package-lock.json", "src-tauri/Cargo.lock"],
    { cwd: root },
  );
  execFileSync("git", ["commit", "-q", "-m", "fixture"], { cwd: root });
  return root;
}

test("quality proof rejects missing or incomplete verified stage coverage", () => {
  assert.throws(
    () =>
      validateQualityGate(
        proof({ verifiedStages: undefined }),
        expectedIdentity,
        { now },
      ),
    /required verified stage coverage/,
  );
  assert.throws(
    () =>
      validateQualityGate(
        proof({ verifiedStages: REQUIRED_QUALITY_GATE_STAGES.slice(1) }),
        expectedIdentity,
        { now },
      ),
    /version/,
  );
});

test("quality proof accepts explicit complete verified stage coverage", () => {
  const validated = validateQualityGate(proof(), expectedIdentity, { now });
  assert.deepEqual(validated.verifiedStages, [...REQUIRED_QUALITY_GATE_STAGES]);
});

test("quality proof accepts the native app E2E deferred instead of verified", () => {
  const validated = validateQualityGate(
    proof({
      verifiedStages: REQUIRED_QUALITY_GATE_STAGES.filter(
        (stage) => stage !== "e2eApp",
      ),
      deferredStages: ["e2eApp"],
    }),
    expectedIdentity,
    { now },
  );
  assert.deepEqual(validated.deferredStages, ["e2eApp"]);
});

test("quality proof rejects deferral of any other stage or malformed deferral", () => {
  const withoutStage = (name) =>
    REQUIRED_QUALITY_GATE_STAGES.filter((stage) => stage !== name);
  assert.throws(
    () =>
      validateQualityGate(
        proof({ verifiedStages: withoutStage("e2e"), deferredStages: ["e2e"] }),
        expectedIdentity,
        { now },
      ),
    /deferred/,
  );
  assert.throws(
    () =>
      validateQualityGate(
        proof({ deferredStages: ["e2eApp"] }),
        expectedIdentity,
        { now },
      ),
    /deferred/,
  );
  assert.throws(
    () =>
      validateQualityGate(
        proof({
          verifiedStages: withoutStage("e2eApp"),
          deferredStages: "e2eApp",
        }),
        expectedIdentity,
        { now },
      ),
    /deferred/,
  );
  assert.throws(
    () =>
      validateQualityGate(
        proof({ verifiedStages: withoutStage("e2eApp"), deferredStages: [] }),
        expectedIdentity,
        { now },
      ),
    /e2eApp/,
  );
});

test("release session cannot be created from an identity-only proof", () => {
  const root = scratchReleaseRoot();
  try {
    const identity = currentReleaseIdentity(root);
    fs.writeFileSync(
      path.join(root, "coverage", ".release-quality.json"),
      `${JSON.stringify({ ...identity, completedAt: Date.now() })}\n`,
    );
    assert.throws(
      () => createReleaseSession(root),
      /required verified stage coverage/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the Tauri CLI version probe never sees release secrets", (t) => {
  const root = scratchReleaseRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(root, "node_modules", "@tauri-apps", "cli");
  fs.mkdirSync(cli, { recursive: true });
  fs.writeFileSync(
    path.join(cli, "tauri.js"),
    'process.stdout.write(process.env.GPG_PASSPHRASE ?? "clean");\n',
  );
  const previous = process.env.GPG_PASSPHRASE;
  process.env.GPG_PASSPHRASE = "fixture-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.GPG_PASSPHRASE;
    else process.env.GPG_PASSPHRASE = previous;
  });
  assert.equal(currentReleaseIdentity(root).tauriCli, "clean");
});
