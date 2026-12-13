// Windows-only integration proof for the Tauri NSIS compiler selection.
//
// Failure cases covered before the fix: a PATH-discovered compiler inside
// NSIS\Bin is not promoted, and an explicit NSIS_PATH that points at Bin is
// left there, so Tauri treats Bin as the resource root and misses
// Plugins\x86-unicode. A valid custom NSIS_PATH, the first PATH compiler, and
// a machine without a compiler must stay unchanged.
//
// The driver is copied into a disposable fixture; a stub npx.cmd records the
// Tauri child environment and arguments, so no real build, signing, or .env
// access happens.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const windowsOnly = process.platform === "win32" ? test : test.skip;
const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const TARGET = "x86_64-pc-windows-msvc";

function makeNsisRoot(parent, name) {
  const root = path.join(parent, name);
  mkdirSync(path.join(root, "Plugins", "x86-unicode"), { recursive: true });
  writeFileSync(path.join(root, "makensis.exe"), "stub");
  return root;
}

function makeBin(root, name = "Bin") {
  const bin = path.join(root, name);
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "makensis.exe"), "stub");
  return bin;
}

function quoteCmd(value) {
  return `"${value.replaceAll("%", "%%")}"`;
}

function createFixture(t, { pathKey = "PATH" } = {}) {
  const tempRoot = mkdtempSync(path.join(os.tmpdir(), "arlet-nsis-"));
  t.after(() => rmSync(tempRoot, { recursive: true, force: true }));

  const fixture = path.join(tempRoot, "fixture");
  mkdirSync(path.join(fixture, "scripts"), { recursive: true });
  cpSync(
    path.join(scriptsDir, "tauri-windows-build.js"),
    path.join(fixture, "scripts", "tauri-windows-build.js"),
  );
  cpSync(
    path.join(scriptsDir, "release-policy.cjs"),
    path.join(fixture, "scripts", "release-policy.cjs"),
  );
  writeFileSync(
    path.join(fixture, "package.json"),
    JSON.stringify({ version: "0.0.0-beta.1", type: "module" }),
  );

  const stubDir = path.join(tempRoot, "stub");
  mkdirSync(stubDir);
  const spyFile = path.join(tempRoot, "spy.json");
  const spyScript = path.join(stubDir, "spy.mjs");
  writeFileSync(
    spyScript,
    `import { writeFileSync } from "node:fs";
writeFileSync(
  process.env.ARLET_NSIS_SPY,
  JSON.stringify({
    nsisPath: process.env.NSIS_PATH ?? null,
    pathValue: process.env.PATH ?? process.env.Path ?? null,
    args: process.argv.slice(2),
  }),
);
`,
  );
  writeFileSync(
    path.join(stubDir, "npx.cmd"),
    `@echo off\r\n${quoteCmd(process.execPath)} ${quoteCmd(spyScript)} %*\r\nexit /b 0\r\n`,
  );

  const systemRoot = process.env.SystemRoot;
  const env = {
    SystemRoot: systemRoot,
    windir: systemRoot,
    ComSpec: process.env.ComSpec,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    SKIP_WIN_CODESIGN: "1",
    ARLET_NSIS_SPY: spyFile,
    [pathKey]: stubDir,
  };

  return {
    tempRoot,
    stubDir,
    spyFile,
    env,
    driver: path.join(fixture, "scripts", "tauri-windows-build.js"),
  };
}

function runDriver(fixture, env) {
  const result = spawnSync(
    process.execPath,
    [fixture.driver, "--target", TARGET, "--bundles", "nsis"],
    { env, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(readFileSync(fixture.spyFile, "utf8"));
}

const expectedTauriArgs = [
  "tauri",
  "build",
  "--target",
  TARGET,
  "--bundles",
  "nsis",
  "--",
  "--locked",
];

windowsOnly("moves a PATH-discovered Bin compiler to its NSIS parent", (t) => {
  const fixture = createFixture(t, { pathKey: "Path" });
  const root = makeNsisRoot(
    path.join(fixture.tempRoot, "Program Files (x86)"),
    "NSIS",
  );
  const bin = makeBin(root, "bin");

  // Quoted PATH entry, trailing separator, and lowercase bin exercise the
  // Windows-specific parsing that Tauri itself does not do for NSIS_PATH.
  fixture.env.Path = `${fixture.stubDir};"${bin}\\"`;

  const observed = runDriver(fixture, fixture.env);
  assert.equal(observed.nsisPath, path.dirname(bin));
  assert.equal(observed.pathValue, fixture.env.Path);
  assert.deepEqual(observed.args, expectedTauriArgs);
});

windowsOnly("corrects an explicit NSIS_PATH that points at Bin", (t) => {
  const fixture = createFixture(t);
  const root = makeNsisRoot(fixture.tempRoot, "NSIS custom");
  const bin = makeBin(root);
  fixture.env.nsis_path = `"${bin}\\"`;

  const observed = runDriver(fixture, fixture.env);
  assert.equal(observed.nsisPath, root);
});

windowsOnly("preserves a valid custom NSIS_PATH over PATH", (t) => {
  const fixture = createFixture(t);
  const custom = makeNsisRoot(fixture.tempRoot, "custom nsis");
  const brokenRoot = makeNsisRoot(fixture.tempRoot, "NSIS");
  const brokenBin = makeBin(brokenRoot);
  fixture.env.PATH = `${fixture.stubDir};${brokenBin}`;
  fixture.env.NSIS_PATH = custom;

  const observed = runDriver(fixture, fixture.env);
  assert.equal(observed.nsisPath, custom);
});

windowsOnly(
  "keeps the first PATH compiler even when a later Bin is broken",
  (t) => {
    const fixture = createFixture(t);
    const firstRoot = makeNsisRoot(fixture.tempRoot, "NSIS");
    const firstBin = makeBin(firstRoot);
    mkdirSync(path.join(firstBin, "Plugins", "x86-unicode"), {
      recursive: true,
    });
    const brokenRoot = makeNsisRoot(fixture.tempRoot, "broken");
    const brokenBin = makeBin(brokenRoot);
    fixture.env.PATH = `${fixture.stubDir};${firstBin};${brokenBin}`;

    const observed = runDriver(fixture, fixture.env);
    assert.equal(observed.nsisPath, null);
  },
);

windowsOnly("leaves Tauri's fallback alone when no compiler exists", (t) => {
  const fixture = createFixture(t);
  const observed = runDriver(fixture, fixture.env);
  assert.equal(observed.nsisPath, null);
});
