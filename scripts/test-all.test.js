import assert from "node:assert/strict";
import test from "node:test";
import { main } from "./test-all.js";

// Failure modes covered before production edits:
// - ordinary runs (including --skip-e2e) pass but never create release proof;
// - --require-clean-proof cannot pass with --skip-e2e or unavailable native E2E;
// - non-Windows release runs cannot record incomplete native coverage;
// - SSH release runs (the release VM) skip only the native app E2E and record
//   it as deferred, never as verified; every other stage must still pass;
// - only a desktop run with every mandatory stage passed may record proof;
// - a runner reporting a skipped required stage cannot bypass proof coverage;
// - the independent checks still wait for each other, or a cargo stage starts
//   before they have all ended;
// - a mismatch of the Tauri npm and Rust versions passes the deps stage, or the
//   second deps check overwrites a failure of the first.

function successfulRunner(calls, { skipped = [] } = {}) {
  return (name, _command, _args, _parser, results) => {
    calls.push(name);
    results[name].status = skipped.includes(name) ? "skipped" : "passed";
    return true;
  };
}

async function runQuietly(options) {
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};
  try {
    return await main(options);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function baseOptions(overrides = {}) {
  return {
    platform: "win32",
    sshSession: false,
    clearProof() {},
    recordProof() {
      return { recorded: true, dirtyFiles: null };
    },
    ...overrides,
  };
}

test("ordinary runs can pass without creating release-quality proof", async () => {
  const calls = [];
  let proofAttempts = 0;
  const status = await runQuietly(
    baseOptions({
      runner: successfulRunner(calls),
      recordProof() {
        proofAttempts += 1;
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 0);
  assert.ok(calls.includes("e2e"));
  assert.ok(!calls.includes("e2eApp"));
  assert.equal(proofAttempts, 0);
});

test("ordinary --skip-e2e runs pass without creating release-quality proof", async () => {
  let proofAttempts = 0;
  const status = await runQuietly(
    baseOptions({
      skipE2e: true,
      runner: successfulRunner([]),
      recordProof() {
        proofAttempts += 1;
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 0);
  assert.equal(proofAttempts, 0);
});

test("required proof rejects --skip-e2e", async () => {
  let proofAttempts = 0;
  const status = await runQuietly(
    baseOptions({
      requireCleanProof: true,
      skipE2e: true,
      runner: successfulRunner([]),
      recordProof() {
        proofAttempts += 1;
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 1);
  assert.equal(proofAttempts, 0);
});

test("required proof fails when native E2E is unavailable off Windows", async () => {
  let proofAttempts = 0;
  const calls = [];
  const status = await runQuietly(
    baseOptions({
      requireCleanProof: true,
      platform: "linux",
      runner: successfulRunner(calls),
      recordProof() {
        proofAttempts += 1;
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 1);
  assert.ok(!calls.includes("e2eApp"));
  assert.equal(proofAttempts, 0);
});

test("SSH release runs defer only the native E2E in the recorded proof", async () => {
  const calls = [];
  let recorded;
  const status = await runQuietly(
    baseOptions({
      requireCleanProof: true,
      sshSession: true,
      runner: successfulRunner(calls),
      recordProof(_root, results, options) {
        recorded = { results, options };
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 0);
  assert.ok(calls.includes("e2e"));
  assert.ok(!calls.includes("e2eApp"));
  assert.equal(recorded.results.e2eApp.status, "skipped");
  assert.deepEqual(recorded.options, { deferredStages: ["e2eApp"] });
});

test("SSH release runs still fail when another stage fails or is skipped", async () => {
  let proofAttempts = 0;
  const status = await runQuietly(
    baseOptions({
      requireCleanProof: true,
      sshSession: true,
      runner: successfulRunner([], { skipped: ["e2e"] }),
      recordProof() {
        proofAttempts += 1;
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 1);
  assert.equal(proofAttempts, 0);
});

test("SSH release runs still reject --skip-e2e", async () => {
  let proofAttempts = 0;
  const status = await runQuietly(
    baseOptions({
      requireCleanProof: true,
      sshSession: true,
      skipE2e: true,
      runner: successfulRunner([]),
      recordProof() {
        proofAttempts += 1;
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 1);
  assert.equal(proofAttempts, 0);
});

test("required proof records only after every stage passes on desktop", async () => {
  const calls = [];
  let recordedResults;
  const status = await runQuietly(
    baseOptions({
      requireCleanProof: true,
      runner: successfulRunner(calls),
      recordProof(_root, results, options) {
        recordedResults = results;
        assert.deepEqual(options, { deferredStages: [] });
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 0);
  assert.ok(calls.includes("e2e"));
  assert.ok(calls.includes("e2eApp"));
  assert.ok(
    Object.values(recordedResults).every(
      (result) => result.status === "passed",
    ),
  );
});

test("required proof cannot be recorded when a required stage is skipped", async () => {
  let proofAttempts = 0;
  const status = await runQuietly(
    baseOptions({
      requireCleanProof: true,
      runner: successfulRunner([], { skipped: ["e2eApp"] }),
      recordProof() {
        proofAttempts += 1;
        return { recorded: true, dirtyFiles: null };
      },
    }),
  );
  assert.equal(status, 1);
  assert.equal(proofAttempts, 0);
});

test("typecheck, lint, format and script tests run together, cargo after them", async () => {
  const events = [];
  const status = await runQuietly(
    baseOptions({
      async runner(name, _command, _args, _parser, results) {
        events.push(`start ${name}`);
        await new Promise((resolve) => setImmediate(resolve));
        events.push(`end ${name}`);
        results[name].status = "passed";
        return true;
      },
    }),
  );
  assert.equal(status, 0);
  const from = events.indexOf("start typecheck");
  assert.deepEqual(events.slice(from, from + 4), [
    "start typecheck",
    "start lint",
    "start format",
    "start scripts",
  ]);
  const cargo = events.indexOf("start rustfmt");
  for (const name of ["typecheck", "lint", "format", "scripts"]) {
    assert.ok(events.indexOf(`end ${name}`) < cargo, name);
  }
});

test("the deps stage checks the Tauri versions and keeps a first failure", async () => {
  for (const failing of [
    "scripts/check-webview2-com.cjs",
    "scripts/check-tauri-alignment.mjs",
  ]) {
    const checks = [];
    const status = await runQuietly(
      baseOptions({
        runner(name, _command, args, _parser, results) {
          const passed = args[0] !== failing;
          if (name === "deps") checks.push(args[0]);
          results[name].status = passed ? "passed" : "failed";
          return passed;
        },
      }),
    );
    assert.equal(status, 1, failing);
    assert.equal(checks.at(-1), failing);
  }
});
