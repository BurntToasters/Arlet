#!/usr/bin/env node
// Arlet full quality gate. Architecture inspired by Zinnia; implementation is
// original and scoped to Arlet Phase 0/Milestone 1 (offline built smoke only;
// no browser-driver suite, no flatpak, no archive fixtures, no vendor updater
// tree).
//
// Runs: version drift check, typecheck, lint, format:check, the release
// tooling script tests, cargo fmt --check, cargo clippy -D warnings, cargo
// test, and the deterministic built frontend smoke gate. App behaviour is
// tested end to end only (AGENTS.md); there is no frontend unit suite. With
// --require-clean-proof on a Windows desktop it also runs native app E2E
// (test:e2e:app) against a release build. Over SSH (the release VM) native
// E2E cannot run, so the proof records it as deferred instead of verified;
// run test:e2e:app at a desktop before publishing. Only a gate whose other
// stages all pass records proof.
//
// Flags: --require-clean-proof --skip-e2e

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import {
  clearQualityGateProof,
  missingQualityGateStages,
  recordSuccessfulQualityGate,
} from "./release-session.js";
import { isDirectExecution } from "./script-utils.js";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDir, "..");
const packageJson = JSON.parse(
  readFileSync(resolve(root, "package.json"), "utf8"),
);
const appVersion = packageJson.version ?? "unknown";
const scriptVersion = "0.1.0";

const colors = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  blue: "\x1b[34m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
};
const defaultTimeoutMs = 300_000;
const rustTimeoutMs = process.platform === "win32" ? 1_200_000 : 600_000;
// Includes the release build the native E2E makes first.
const E2E_APP_TIMEOUT_MS = 2_400_000;

function createInitialResults() {
  return {
    version: { status: "pending" },
    deps: { status: "pending" },
    typecheck: { status: "pending" },
    lint: { status: "pending" },
    format: { status: "pending" },
    scripts: { status: "pending" },
    rustfmt: { status: "pending" },
    clippy: { status: "pending" },
    rust: { status: "pending" },
    e2e: { status: "pending" },
    e2eApp: { status: "pending" },
  };
}

function getNpmCommand(platform = process.platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}

function stripAnsi(value) {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

function printTail(output, label) {
  const clean = stripAnsi(output).trim();
  if (!clean) return;
  const tail = clean.split("\n").slice(-60).join("\n");
  console.log(`${colors.red}${label}:${colors.reset}`);
  console.log(`${colors.red}${tail}${colors.reset}`);
}

/** Runs a command to its end and keeps its output; never rejects. */
function capture(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: "pipe" });
    const output = { stdout: "", stderr: "" };
    for (const stream of ["stdout", "stderr"]) {
      child[stream].setEncoding("utf8");
      child[stream].on("data", (chunk) => {
        output[stream] += chunk;
      });
    }
    child.stdin.end();
    let error;
    child.on("error", (cause) => {
      error = cause;
    });
    child.on("close", (status, signal) => {
      resolve({ ...output, status, signal, error });
    });
  });
}

async function runCommand(name, command, args, parser, results, options = {}) {
  console.log(`${colors.blue}${colors.bold}Running ${name}...${colors.reset}`);
  const useShell = process.platform === "win32" && /\.cmd$/i.test(command);
  const run = await capture(command, args, {
    cwd: root,
    shell: useShell,
    windowsHide: true,
    timeout: options.timeout ?? defaultTimeoutMs,
    env: options.env ? { ...process.env, ...options.env } : process.env,
  });
  const output = `${run.stdout}${run.stderr}`;
  if (parser) parser(output, results);
  if (!run.error && run.status === 0) {
    results[name].status = "passed";
    console.log(`${colors.green}✓ ${name} passed${colors.reset}\n`);
    return true;
  }
  results[name].status = "failed";
  const reason = run.error
    ? run.error.message
    : run.status === null
      ? `signal ${run.signal || "unknown"}`
      : `exit code ${run.status}`;
  console.log(`${colors.red}✗ ${name} failed (${reason})${colors.reset}`);
  printTail(run.stdout, "stdout tail");
  printTail(run.stderr, "stderr tail");
  console.log("");
  return false;
}

function printSummary(results) {
  console.log(
    `${colors.bold}${colors.blue}ARLET TEST SUITE — ${appVersion} (script ${scriptVersion})${colors.reset}`,
  );
  let failed = 0;
  for (const [name, result] of Object.entries(results)) {
    const ok = result.status === "passed" || result.status === "skipped";
    if (!ok) failed += 1;
    const mark =
      result.status === "skipped" ? "SKIP" : ok ? "✓ PASS" : "✗ FAIL";
    console.log(`${colors.bold}${name}:${colors.reset} ${mark}`);
  }
  if (failed === 0) {
    console.log(
      `${colors.green}${colors.bold}✓ All checks passed.${colors.reset}`,
    );
    return 0;
  }
  console.log(
    `${colors.red}${colors.bold}✗ ${failed} check(s) failed.${colors.reset}`,
  );
  return 1;
}

/**
 * Windows OpenSSH runs commands elevated in a non-interactive session, where
 * WebView2 cannot create its window (0x80070578, "Invalid window handle").
 */
function isSshSession(env = process.env) {
  return Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
}

async function main({
  requireCleanProof = false,
  skipE2e = false,
  sshSession = isSshSession(),
  platform = process.platform,
  clearProof = clearQualityGateProof,
  recordProof = recordSuccessfulQualityGate,
  runner = runCommand,
} = {}) {
  clearProof(root);
  if (requireCleanProof && skipE2e) {
    console.error(
      "Cannot record release quality-gate proof while E2E is skipped; run test:all without --skip-e2e.",
    );
    return 1;
  }
  if (requireCleanProof && platform !== "win32") {
    console.error(
      "Cannot record release quality-gate proof: the native app E2E requires Windows. Run test:all --require-clean-proof on a Windows desktop.",
    );
    return 1;
  }
  const results = createInitialResults();
  const npm = getNpmCommand();

  await runner(
    "version",
    npm,
    ["run", "sync-version", "--", "--check"],
    null,
    results,
  );
  // The second check runs only after a pass, so it cannot hide a failure.
  for (const script of [
    "scripts/check-webview2-com.cjs",
    "scripts/check-tauri-alignment.mjs",
  ]) {
    if (!(await runner("deps", process.execPath, [script], null, results))) {
      break;
    }
  }
  // These do not depend on each other; the cargo stages share a build lock.
  await Promise.all(
    [
      ["typecheck", "typecheck"],
      ["lint", "lint"],
      ["format", "format:check"],
      ["scripts", "test:scripts"],
    ].map(([stage, script]) =>
      runner(stage, npm, ["run", script], null, results),
    ),
  );
  await runner(
    "rustfmt",
    "cargo",
    [
      "fmt",
      "--manifest-path",
      "src-tauri/Cargo.toml",
      "--all",
      "--",
      "--check",
    ],
    null,
    results,
    { timeout: rustTimeoutMs },
  );
  await runner(
    "clippy",
    "cargo",
    [
      "clippy",
      "--locked",
      "--manifest-path",
      "src-tauri/Cargo.toml",
      "--all-targets",
      "--",
      "-D",
      "warnings",
    ],
    null,
    results,
    { timeout: rustTimeoutMs },
  );
  await runner(
    "rust",
    "cargo",
    [
      "test",
      "--locked",
      "--manifest-path",
      "src-tauri/Cargo.toml",
      "--all-targets",
    ],
    null,
    results,
    { timeout: rustTimeoutMs },
  );
  if (skipE2e) {
    results.e2e.status = "skipped";
    console.log(`${colors.blue}Skipping E2E (--skip-e2e).${colors.reset}\n`);
  } else {
    await runner("e2e", npm, ["run", "test:e2e"], null, results);
  }
  // The native suite drives a release build of the real app and needs a
  // Windows desktop; it gates every release proof but not everyday runs.
  const deferredStages = requireCleanProof && sshSession ? ["e2eApp"] : [];
  if (deferredStages.length > 0) {
    results.e2eApp.status = "skipped";
    console.log(
      `${colors.yellow}Deferring native app E2E: SSH sessions have no desktop for WebView2.${colors.reset}
`,
    );
  } else if (requireCleanProof && platform === "win32") {
    await runner("e2eApp", npm, ["run", "test:e2e:app"], null, results, {
      timeout: E2E_APP_TIMEOUT_MS,
    });
  } else {
    results.e2eApp.status = "skipped";
  }

  const exitCode = printSummary(results);
  if (exitCode === 0) {
    const missingStages = missingQualityGateStages(results, deferredStages);
    if (missingStages.length > 0) {
      if (requireCleanProof) {
        console.error(
          `${colors.red}Release quality-gate proof NOT recorded: required stages did not pass (${missingStages.join(", ")}). Run test:all --require-clean-proof on a Windows desktop.${colors.reset}`,
        );
        return 1;
      }
      return exitCode;
    }
    const gate = recordProof(root, results, { deferredStages });
    if (gate.recorded) {
      console.log("Release quality-gate proof recorded for this clean commit.");
      if (deferredStages.length > 0) {
        console.log(
          `${colors.yellow}${colors.bold}Native app E2E deferred: run npm run test:e2e:app at a Windows desktop on this commit before release:publish.${colors.reset}`,
        );
      }
    } else {
      const reason = gate.missingStages?.length
        ? `required stages did not pass (${gate.missingStages.join(", ")}). Run test:all --require-clean-proof on a Windows desktop.`
        : "working tree is dirty. Commit generated files and re-run test:all before any release step.";
      console.error(
        `${colors.red}Quality-gate proof NOT recorded: ${reason}${colors.reset}`,
      );
      if (gate.dirtyFiles) console.log(gate.dirtyFiles);
      if (requireCleanProof) return 1;
    }
  }
  return exitCode;
}
if (isDirectExecution(import.meta.url)) {
  process.exit(
    await main({
      requireCleanProof: process.argv.includes("--require-clean-proof"),
      skipE2e: process.argv.includes("--skip-e2e"),
    }),
  );
}

export {
  createInitialResults,
  getNpmCommand,
  isSshSession,
  main,
  printSummary,
  runCommand,
};
