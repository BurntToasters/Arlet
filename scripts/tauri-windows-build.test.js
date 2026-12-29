// Windows-only integration proof for the Tauri NSIS compiler selection.
//
// Failure cases covered before the fix: a PATH-discovered compiler inside
// NSIS\Bin is not promoted, and an explicit NSIS_PATH that points at Bin is
// left there, so Tauri treats Bin as the resource root and misses
// Plugins\x86-unicode. A valid custom NSIS_PATH, the first PATH compiler, and
// a machine without a compiler must stay unchanged.

// Environment failures: a release secret signing does not need reaches the build's
// dependency code; the updater key, or the Azure values while code signing is on, do
// not reach it and the build cannot sign; Azure values reach an unsigned build.

// Split build: compiling, where every build script and npm tool runs, gets any
// release secret; bundling compiles again, or lacks what it signs with; the NSIS
// correction is lost on the bundling call; the compiler keeps the build machine's
// home, Cargo and checkout paths; flags already set in CARGO_ENCODED_RUSTFLAGS or
// RUSTFLAGS are dropped.

// Local launcher (tauri:dev, tauri:build with .env loaded): a release secret reaches
// the dev run or the compile step; the debug app loses its MusicKit token; a local
// build can no longer sign (no updater key, or no Azure values while signing is on);
// extra arguments are lost; an unknown command starts Tauri.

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
import { launchPlan } from "./tauri-launch.js";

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
  for (const name of ["release-policy.cjs", "safe-child-env.cjs"]) {
    cpSync(path.join(scriptsDir, name), path.join(fixture, "scripts", name));
  }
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
    `import { appendFileSync } from "node:fs";
appendFileSync(
  process.env.ARLET_NSIS_SPY,
  JSON.stringify({
    nsisPath: process.env.NSIS_PATH ?? null,
    pathValue: process.env.PATH ?? process.env.Path ?? null,
    args: process.argv.slice(2),
    secrets: Object.keys(process.env)
      .filter((name) => process.env[name] === "secret")
      .sort(),
    rustflags: process.env.CARGO_ENCODED_RUSTFLAGS ?? null,
  }) + "\\n",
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

const spiedCalls = (fixture) =>
  readFileSync(fixture.spyFile, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

/** The two Tauri calls of one driver run. */
function runDriver(fixture, env) {
  const result = spawnSync(
    process.execPath,
    [fixture.driver, "--target", TARGET, "--bundles", "nsis"],
    { env, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const [compile, bundle, ...others] = spiedCalls(fixture);
  assert.deepEqual(others, []);
  assert.deepEqual(compile.args, expectedCompileArgs);
  assert.deepEqual(bundle.args, expectedBundleArgs);
  return { compile, bundle };
}

const expectedCompileArgs = [
  "tauri",
  "build",
  "--no-bundle",
  "--target",
  TARGET,
  "--",
  "--locked",
];
const expectedBundleArgs = [
  "tauri",
  "bundle",
  "--target",
  TARGET,
  "--bundles",
  "nsis",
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

  const { bundle } = runDriver(fixture, fixture.env);
  assert.equal(bundle.nsisPath, path.dirname(bin));
  assert.equal(bundle.pathValue, fixture.env.Path);
});

windowsOnly("corrects an explicit NSIS_PATH that points at Bin", (t) => {
  const fixture = createFixture(t);
  const root = makeNsisRoot(fixture.tempRoot, "NSIS custom");
  const bin = makeBin(root);
  fixture.env.nsis_path = `"${bin}\\"`;

  const { bundle } = runDriver(fixture, fixture.env);
  assert.equal(bundle.nsisPath, root);
});

windowsOnly("preserves a valid custom NSIS_PATH over PATH", (t) => {
  const fixture = createFixture(t);
  const custom = makeNsisRoot(fixture.tempRoot, "custom nsis");
  const brokenRoot = makeNsisRoot(fixture.tempRoot, "NSIS");
  const brokenBin = makeBin(brokenRoot);
  fixture.env.PATH = `${fixture.stubDir};${brokenBin}`;
  fixture.env.NSIS_PATH = custom;

  const { bundle } = runDriver(fixture, fixture.env);
  assert.equal(bundle.nsisPath, custom);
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

    const { bundle } = runDriver(fixture, fixture.env);
    assert.equal(bundle.nsisPath, null);
  },
);

windowsOnly("leaves Tauri's fallback alone when no compiler exists", (t) => {
  const fixture = createFixture(t);
  const { bundle } = runDriver(fixture, fixture.env);
  assert.equal(bundle.nsisPath, null);
});

windowsOnly("remaps local paths and keeps the flags already set", (t) => {
  const fixture = createFixture(t);
  const flagsFor = (extra) => {
    rmSync(fixture.spyFile, { force: true });
    const { compile } = runDriver(fixture, { ...fixture.env, ...extra });
    return compile.rustflags.split("\x1f");
  };
  const paths = {
    USERPROFILE: path.join(fixture.tempRoot, "home"),
    CARGO_HOME: path.join(fixture.tempRoot, "home", "cargo-home"),
  };
  const checkout = path.dirname(path.dirname(fixture.driver));
  // rustc applies the last matching flag, so the home catch-all comes first.
  const remaps = [
    `--remap-path-prefix=${paths.USERPROFILE}=home`,
    `--remap-path-prefix=${paths.CARGO_HOME}=cargo`,
    `--remap-path-prefix=${checkout}=arlet`,
  ];
  assert.deepEqual(flagsFor(paths), remaps);
  assert.deepEqual(flagsFor({ ...paths, RUSTFLAGS: " -C  debuginfo=0 " }), [
    "-C",
    "debuginfo=0",
    ...remaps,
  ]);
  assert.deepEqual(
    flagsFor({
      ...paths,
      CARGO_ENCODED_RUSTFLAGS: '--cfg\x1fname="a b"',
      RUSTFLAGS: "ignored",
    }),
    ["--cfg", 'name="a b"', ...remaps],
  );
});

const SIGNING_SECRETS = [
  "TAURI_SIGNING_PRIVATE_KEY",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
];
const AZURE_SIGNING = [
  "AZURE_ARTIFACT_SIGNING_ACCOUNT",
  "AZURE_ARTIFACT_SIGNING_ENDPOINT",
  "AZURE_ARTIFACT_SIGNING_PROFILE",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_TENANT_ID",
];
const OTHER_SECRETS = [
  "GPG_PASSPHRASE",
  "MUSICKIT_DEVELOPER_TOKEN",
  "MUSICKIT_P8_PATH",
  "ARLET_TOKEN_SPACES_KEY",
  "ARLET_TOKEN_SPACES_SECRET",
  "GH_TOKEN",
  "GITHUB_TOKEN",
];
const secretEnv = () =>
  Object.fromEntries(
    [...SIGNING_SECRETS, ...AZURE_SIGNING, ...OTHER_SECRETS].map((name) => [
      name,
      "secret",
    ]),
  );

windowsOnly(
  "an unsigned build compiles without secrets and bundles with the updater key",
  (t) => {
    const fixture = createFixture(t);
    const { compile, bundle } = runDriver(fixture, {
      ...fixture.env,
      ...secretEnv(),
    });
    assert.deepEqual(compile.secrets, []);
    assert.deepEqual(bundle.secrets, SIGNING_SECRETS);
  },
);

windowsOnly("a signed build also gets the Azure signing values", (t) => {
  const fixture = createFixture(t);
  const env = { ...fixture.env, ...secretEnv(), SKIP_WIN_CODESIGN: "0" };
  // The stub produces no bundle, so the driver stops after the Tauri child.
  const result = spawnSync(
    process.execPath,
    [fixture.driver, "--target", TARGET, "--bundles", "nsis"],
    { env, encoding: "utf8", timeout: 30_000 },
  );
  assert.match(result.stderr, /Expected bundle output missing/);
  const [compile, bundle] = spiedCalls(fixture);
  assert.deepEqual(compile.secrets, []);
  assert.deepEqual(
    bundle.secrets,
    [...AZURE_SIGNING, ...SIGNING_SECRETS].sort(),
  );
});

const secretNames = (env) =>
  Object.keys(env)
    .filter((name) => env[name] === "secret")
    .sort();

test("tauri:dev gets only the MusicKit token", () => {
  const [dev, ...others] = launchPlan("dev", ["--verbose"], {
    ...secretEnv(),
    PATH: "bin",
  });
  assert.deepEqual(others, []);
  assert.deepEqual(dev.args, ["dev", "--verbose"]);
  assert.equal(dev.env.PATH, "bin");
  assert.deepEqual(secretNames(dev.env), ["MUSICKIT_DEVELOPER_TOKEN"]);
});

test("tauri:build compiles without secrets and then signs", () => {
  const [compile, bundle] = launchPlan("build", ["--verbose"], secretEnv());
  assert.deepEqual(compile.args, [
    "build",
    "--no-bundle",
    "--",
    "--locked",
    "--verbose",
  ]);
  assert.deepEqual(secretNames(compile.env), []);
  assert.deepEqual(bundle.args, ["bundle"]);
  assert.deepEqual(
    secretNames(bundle.env),
    [...AZURE_SIGNING, ...SIGNING_SECRETS].sort(),
  );
  const unsigned = launchPlan("build", [], {
    ...secretEnv(),
    SKIP_WIN_CODESIGN: "1",
  });
  assert.deepEqual(secretNames(unsigned[1].env), SIGNING_SECRETS);
  assert.throws(() => launchPlan("bundle", [], {}), /Usage/);
});
