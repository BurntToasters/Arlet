import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_MAX_AGE_MS,
  skippedCheckNames,
  validateReleaseE2eReport,
  verifyReleaseE2eReport,
} from "./release-e2e-report.js";
import { SCENARIO_NAMES } from "./e2e-scenario-names.js";

// Failure modes to cover before implementing the release-report verifier:
// - missing, malformed, focused, failed, or stale reports must not authorize publication;
// - a report from another commit, a dirty worktree, SSH, or a non-Windows host must fail;
// - a missing/failed check, missing scenario coverage, or selection error must fail;
// - selectedScenarios must equal every registered name with no missing, unknown, or duplicate;
// - every registered scenario needs completedScenarios and its passing isolation check;
// - a scenario's own check that reuses the isolation name must not stand in for the runner's;
// - old reports without completion evidence and partial reports must fail closed;
// - E2E binary and build hashes, source commit, build feature, and build cleanliness must agree;
// - timestamps must prove a completed run built before the run and within the proof lifetime;
// - after an SSH-deferred quality proof, only a later complete passing desktop report may pass;
// - when multiple full reports exist for the release commit, the newest one governs.
// Skipped checks:
// - a skipped check that had to run must not authorize publication;
// - a skip without the runner's mark (only a reason in its detail) must still count;
// - a skip that only spared the owner's clipboard is accepted and named;
// - a boolean "skipped" in a detail (a skipped song) is not a skipped check.

const now = Date.parse("2026-11-27T12:00:00.000Z");
const commit = "a".repeat(40);
const digest = "b".repeat(64);

function isolationCheck(name) {
  return {
    name: `${name} leaves the app ready for the next scenario`,
    passed: true,
    runnerIsolation: true,
  };
}

function e2eReport(overrides = {}) {
  return {
    passed: true,
    startedAt: new Date(now - 120_000).toISOString(),
    finishedAt: new Date(now - 30_000).toISOString(),
    commit,
    dirtyWorktree: false,
    host: "Windows_NT 10.0.26100 x64",
    platform: "win32",
    sshSession: false,
    binary: {
      path: "src-tauri\\target\\e2e\\release\\arlet.exe",
      sha256: digest,
    },
    e2eBuild: {
      feature: "e2e",
      builtAt: new Date(now - 180_000).toISOString(),
      sha256: digest,
      commit,
      dirtyWorktree: false,
    },
    selectedScenarios: [...SCENARIO_NAMES],
    scenarioCount: SCENARIO_NAMES.length,
    completedScenarios: [...SCENARIO_NAMES],
    fullSuite: true,
    releaseProofEligible: true,
    scenarioSelectionError: null,
    checks: [
      { name: "scenario selection is valid", passed: true },
      ...SCENARIO_NAMES.map(isolationCheck),
    ],
    ...overrides,
  };
}

function artifactRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-release-e2e-"));
  return root;
}

function writeReport(root, directory, report) {
  const reportDirectory = path.join(root, "e2e-artifacts", directory);
  fs.mkdirSync(reportDirectory, { recursive: true });
  fs.writeFileSync(
    path.join(reportDirectory, "report.json"),
    `${JSON.stringify(report)}\n`,
  );
}

test("release E2E report accepts a clean full Windows run on its matching build", () => {
  const validated = validateReleaseE2eReport(e2eReport(), commit, { now });
  assert.equal(validated.commit, commit);
  assert.equal(validated.releaseProofEligible, true);
  assert.equal(DEFAULT_MAX_AGE_MS, 24 * 60 * 60 * 1000);
});

test("release E2E report rejects incomplete, failed, focused, dirty, or wrong-host evidence", () => {
  const cases = [
    ["wrong commit", { commit: "c".repeat(40) }, /commit/],
    ["failed run", { passed: false }, /pass/],
    ["focused run", { fullSuite: false }, /full/],
    ["ineligible report", { releaseProofEligible: false }, /eligible/],
    ["dirty worktree", { dirtyWorktree: true }, /clean/],
    ["SSH run", { sshSession: true }, /desktop/],
    ["non-Windows run", { platform: "linux" }, /Windows/],
    ["selection error", { scenarioSelectionError: "unknown" }, /scenario/],
    [
      "missing scenarios",
      { selectedScenarios: [], scenarioCount: 0 },
      /scenario/,
    ],
    ["scenario count mismatch", { scenarioCount: 3 }, /scenario/],
    ["missing checks", { checks: [] }, /check/],
    [
      "failed check",
      { checks: [{ name: "one check", passed: false }] },
      /check/,
    ],
  ];
  for (const [label, overrides, pattern] of cases) {
    assert.throws(
      () => validateReleaseE2eReport(e2eReport(overrides), commit, { now }),
      pattern,
      label,
    );
  }
});

test("release E2E report rejects incomplete, unknown, duplicate, or uncompleted scenario coverage", () => {
  const first = SCENARIO_NAMES[0];
  const last = SCENARIO_NAMES.at(-1);
  const cases = [
    [
      "missing scenario",
      {
        selectedScenarios: SCENARIO_NAMES.slice(0, -1),
        scenarioCount: SCENARIO_NAMES.length - 1,
      },
      new RegExp(`missing.*${last}`, "i"),
    ],
    [
      "unknown scenario",
      {
        selectedScenarios: [...SCENARIO_NAMES.slice(0, -1), "not-a-scenario"],
      },
      /unknown.*not-a-scenario/i,
    ],
    [
      "duplicate scenario",
      {
        selectedScenarios: [...SCENARIO_NAMES, first],
        scenarioCount: SCENARIO_NAMES.length + 1,
      },
      /duplicate/i,
    ],
    [
      "selected but not completed",
      { completedScenarios: SCENARIO_NAMES.slice(0, -1) },
      new RegExp(`completedScenarios.*missing.*${last}`, "i"),
    ],
    [
      "completed without isolation check",
      {
        checks: e2eReport().checks.filter(
          (check) => check.name !== isolationCheck(first).name,
        ),
      },
      new RegExp(`isolation check.*${first}`, "i"),
    ],
  ];
  for (const [label, overrides, pattern] of cases) {
    assert.throws(
      () => validateReleaseE2eReport(e2eReport(overrides), commit, { now }),
      pattern,
      label,
    );
  }
});

test("release E2E report rejects old reports without completion evidence", () => {
  const oldReport = e2eReport();
  delete oldReport.completedScenarios;
  assert.throws(
    () => validateReleaseE2eReport(oldReport, commit, { now }),
    /completedScenarios|completion evidence/i,
  );
  for (const completedScenarios of [null, "discovery", [1]]) {
    assert.throws(
      () =>
        validateReleaseE2eReport(e2eReport({ completedScenarios }), commit, {
          now,
        }),
      /completed/i,
    );
  }
});

test("release E2E report requires the runner's own isolation check", () => {
  const first = SCENARIO_NAMES[0];
  const checks = e2eReport().checks.map((check) =>
    check.name === isolationCheck(first).name
      ? { name: check.name, passed: true }
      : check,
  );
  assert.throws(
    () => validateReleaseE2eReport(e2eReport({ checks }), commit, { now }),
    new RegExp(`isolation check.*${first}`),
  );
});

test("release E2E report names every missing scenario readably", () => {
  const selected = [SCENARIO_NAMES[0]];
  assert.throws(
    () =>
      validateReleaseE2eReport(
        e2eReport({
          selectedScenarios: selected,
          scenarioCount: selected.length,
        }),
        commit,
        { now },
      ),
    (error) => {
      assert.match(error.message, /missing/i);
      assert.equal(error.message.includes("\n"), false);
      for (const name of SCENARIO_NAMES.slice(1)) {
        assert.ok(error.message.includes(name), name);
      }
      return true;
    },
  );
});

test("release E2E report rejects a stale, dirty, mismatched, or non-E2E build", () => {
  const cases = [
    ["binary hash", { binary: { path: "arlet.exe", sha256: "c".repeat(64) } }],
    [
      "build hash",
      { e2eBuild: { ...e2eReport().e2eBuild, sha256: "c".repeat(64) } },
    ],
    [
      "build commit",
      { e2eBuild: { ...e2eReport().e2eBuild, commit: "c".repeat(40) } },
    ],
    [
      "dirty build",
      { e2eBuild: { ...e2eReport().e2eBuild, dirtyWorktree: true } },
    ],
    [
      "wrong feature",
      { e2eBuild: { ...e2eReport().e2eBuild, feature: "release" } },
    ],
    [
      "build after run",
      {
        e2eBuild: {
          ...e2eReport().e2eBuild,
          builtAt: new Date(now).toISOString(),
        },
      },
    ],
    [
      "stale report",
      { finishedAt: new Date(now - DEFAULT_MAX_AGE_MS - 1).toISOString() },
    ],
  ];
  for (const [label, overrides] of cases) {
    assert.throws(
      () => validateReleaseE2eReport(e2eReport(overrides), commit, { now }),
      /build|stale|expired|timestamp|binary/i,
      label,
    );
  }
});

test("release E2E verifier uses the newest full report for the release commit", () => {
  const root = artifactRoot();
  try {
    writeReport(
      root,
      "2026-11-27T11-00-00-000Z",
      e2eReport({ finishedAt: new Date(now - 60_000).toISOString() }),
    );
    writeReport(
      root,
      "2026-11-27T11-30-00-000Z",
      e2eReport({
        passed: false,
        releaseProofEligible: false,
        startedAt: new Date(now - 45_000).toISOString(),
        finishedAt: new Date(now - 10_000).toISOString(),
      }),
    );
    writeReport(
      root,
      "2026-11-27T11-45-00-000Z",
      e2eReport({
        fullSuite: false,
        selectedScenarios: ["discovery"],
        scenarioCount: 1,
      }),
    );
    assert.throws(() => verifyReleaseE2eReport(root, { commit, now }), /pass/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("release E2E verifier rejects missing or malformed report artifacts", () => {
  const root = artifactRoot();
  try {
    assert.throws(
      () => verifyReleaseE2eReport(root, { commit, now }),
      /report|E2E/i,
    );
    writeReport(root, "broken", { commit, fullSuite: true });
    assert.throws(
      () => verifyReleaseE2eReport(root, { commit, now }),
      /pass|timestamp|Windows|eligible/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("release E2E report refuses a skipped check that had to run, and names it", () => {
  const skips = [
    { name: "launch checks", passed: true, skipped: true },
    { name: "unmarked skip", passed: true, detail: { skipped: "no desktop" } },
  ];
  for (const skip of skips) {
    const checks = [...e2eReport().checks, skip];
    assert.throws(
      () => validateReleaseE2eReport(e2eReport({ checks }), commit, { now }),
      new RegExp(`skipped.*${skip.name}`, "i"),
      skip.name,
    );
  }
});

test("release E2E report accepts and names a skip that spared the clipboard", () => {
  const name = "the copy-link click is skipped to keep the clipboard";
  const checks = [
    ...e2eReport().checks,
    { name, passed: true, skipped: true, detail: { skipped: "an image" } },
    {
      name: "Ctrl+Right skips the song",
      passed: true,
      detail: { skipped: true },
    },
  ];
  const report = e2eReport({ checks });
  validateReleaseE2eReport(report, commit, { now });
  assert.deepEqual(skippedCheckNames(report), [name]);
});

test("native E2E runner validates the shared scenario list and records completion", () => {
  assert.ok(SCENARIO_NAMES.length > 0);
  assert.ok(
    SCENARIO_NAMES.every((name) => typeof name === "string" && name.trim()),
  );
  assert.equal(new Set(SCENARIO_NAMES).size, SCENARIO_NAMES.length);
  const source = fs.readFileSync(
    new URL("./e2e-app.js", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /import \{ SCENARIO_NAMES \} from "\.\/e2e-scenario-names\.js";/,
  );
  assert.match(source, /SCENARIO_REGISTRY\.map\(\(\[name\]\) => name\)/);
  assert.match(
    source,
    /await scenario\(\{[\s\S]*?\}\);\s*completedScenarios\.push\(name\);/,
  );
  assert.match(source, /completedScenarios,/);
});
