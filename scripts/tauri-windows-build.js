#!/usr/bin/env node
// Arlet Windows Tauri build driver. Architecture inspired by Zinnia;
// implementation is original and scoped to Arlet (NSIS only, no 7-Zip or
// shell-extension steps).
//
// Usage:
//   node scripts/tauri-windows-build.js --target <triple> --bundles nsis

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertStableReleaseOverridesAllowed } from "./release-policy.cjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const args = process.argv.slice(2);

assertStableReleaseOverridesAllowed();

const skipSigning = process.env.SKIP_WIN_CODESIGN?.trim() === "1";
const requiredEnv = [
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_ARTIFACT_SIGNING_ENDPOINT",
  "AZURE_ARTIFACT_SIGNING_ACCOUNT",
  "AZURE_ARTIFACT_SIGNING_PROFILE",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN",
];

if (process.platform !== "win32") {
  throw new Error("Signed Windows builds must run on Windows.");
}

const missing = skipSigning
  ? []
  : requiredEnv.filter((name) => !process.env[name]?.trim());
if (missing.length > 0) {
  throw new Error(
    `Missing Artifact Signing environment variables: ${missing.join(", ")}. ` +
      "Set SKIP_WIN_CODESIGN=1 only for local unsigned builds.",
  );
}
if (skipSigning) {
  console.warn(
    "[tauri-windows-build] SKIP_WIN_CODESIGN=1; producing unsigned Windows artifacts.",
  );
}

function valueAfter(flag) {
  const index = args.indexOf(flag);
  if (index >= 0) return args[index + 1] ?? "";
  const prefixed = args.find((a) => a.startsWith(`${flag}=`));
  return prefixed ? prefixed.slice(flag.length + 1) : "";
}

const target = valueAfter("--target");
if (
  target !== "x86_64-pc-windows-msvc" &&
  target !== "aarch64-pc-windows-msvc"
) {
  throw new Error(
    `Unsupported --target "${target}" (expected x86_64-pc-windows-msvc or aarch64-pc-windows-msvc).`,
  );
}
if (
  target === "aarch64-pc-windows-msvc" &&
  spawnSync("clang", ["--version"], { stdio: "ignore" }).status !== 0
) {
  throw new Error(
    "clang is not on PATH; the ARM64 build needs it. Run `npm run wc` and build from inside that shell.",
  );
}
const bundles = valueAfter("--bundles") || "nsis";
if (!/^[a-z0-9,-]+$/i.test(bundles)) {
  throw new Error(`Invalid --bundles value "${bundles}".`);
}

// .env secrets the build never uses. Every build.rs and proc-macro in the
// dependency tree can read the environment, so these stay out of it.
const SECRETS_NOT_FOR_BUILD = [
  "GPG_PASSPHRASE",
  "GPG_KEY_ID",
  "GPG_RELEASE_FINGERPRINT",
  "MUSICKIT_TEAM_ID",
  "MUSICKIT_KEY_ID",
  "MUSICKIT_P8_PATH",
  "MUSICKIT_DEVELOPER_TOKEN",
  "ARLET_TOKEN_SPACES_KEY",
  "ARLET_TOKEN_SPACES_SECRET",
  "GH_TOKEN",
  "GITHUB_TOKEN",
];

function buildEnv() {
  const env = { ...process.env };
  for (const name of SECRETS_NOT_FOR_BUILD) delete env[name];
  return env;
}

// Tauri uses the directory holding makensis.exe as the NSIS resource root.
// Some installers keep only the compiler under Bin and put the launcher plus
// Plugins\x86-unicode one level up, so promote that parent for the Tauri child.
function isNsisRoot(dir) {
  return (
    statSync(path.join(dir, "makensis.exe"), {
      throwIfNoEntry: false,
    })?.isFile() &&
    statSync(path.join(dir, "Plugins", "x86-unicode"), {
      throwIfNoEntry: false,
    })?.isDirectory()
  );
}

function correctedNsisPath() {
  const explicit = process.env.NSIS_PATH?.trim();
  const candidates = explicit
    ? [explicit]
    : (process.env.PATH ?? "").split(";");
  for (const candidate of candidates) {
    const compilerDir = path.resolve(
      root,
      candidate.trim().replace(/^"(.*)"$/, "$1"),
    );
    if (
      !statSync(path.join(compilerDir, "makensis.exe"), {
        throwIfNoEntry: false,
      })?.isFile()
    ) {
      continue;
    }
    if (path.basename(compilerDir).toLowerCase() !== "bin") return null;
    if (
      statSync(path.join(compilerDir, "Plugins", "x86-unicode"), {
        throwIfNoEntry: false,
      })?.isDirectory()
    ) {
      return null;
    }
    const parent = path.dirname(compilerDir);
    return isNsisRoot(parent) ? parent : null;
  }
  return null;
}

function run(cmd, cmdArgs, options = {}) {
  console.log(`> ${cmd} ${cmdArgs.join(" ")}`);
  const result = spawnSync(cmd, cmdArgs, {
    cwd: root,
    stdio: "inherit",
    env: buildEnv(),
    // Node refuses to spawn .cmd shims without a shell (CVE-2024-27980).
    shell: process.platform === "win32" && /\.cmd$/i.test(cmd),
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${cmd} exited with ${result.status}`);
  }
}

function powershell(script, scriptArgs = []) {
  run("powershell", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    path.join("scripts", script),
    ...scriptArgs,
  ]);
}

// Build via the Tauri CLI so tauri.conf.json remains the bundle authority.
const tauri = process.platform === "win32" ? "npx.cmd" : "npx";
const tauriEnv = buildEnv();
const nsisPath = correctedNsisPath();
if (nsisPath) {
  const key =
    Object.keys(tauriEnv).find((name) => name.toLowerCase() === "nsis_path") ??
    "NSIS_PATH";
  tauriEnv[key] = nsisPath;
  console.log(`[tauri-windows-build] Using NSIS root: ${nsisPath}`);
}
run(
  tauri,
  [
    "tauri",
    "build",
    "--target",
    target,
    "--bundles",
    bundles,
    "--",
    "--locked",
  ],
  { env: tauriEnv },
);

// Sign the produced installer + binaries, then verify.
if (!skipSigning) {
  const bundleDir = path.join(
    "src-tauri",
    "target",
    target,
    "release",
    "bundle",
  );
  if (!existsSync(path.join(root, bundleDir))) {
    throw new Error(`Expected bundle output missing: ${bundleDir}`);
  }
  // Like Zinnia: Tauri's signCommand signs the copy packed into the installer,
  // not target/<triple>/release/*.exe, so finalize those runtime executables.
  const releaseDir = path.join(root, "src-tauri", "target", target, "release");
  const runtimeExecutables = readdirSync(releaseDir, { withFileTypes: true })
    .filter(
      (entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".exe"),
    )
    .map((entry) => path.join(releaseDir, entry.name));
  if (!runtimeExecutables.length) {
    throw new Error(`No Windows runtime executables found under ${releaseDir}`);
  }
  for (const executable of runtimeExecutables) {
    console.log(
      `[tauri-windows-build] Finalizing Authenticode signature: ${executable}`,
    );
    powershell("windows-artifact-sign.ps1", [
      "-FilePath",
      executable,
      "-SkipIfSigned",
    ]);
  }
  // Safety net only: signCommand already signs during bundling, so files
  // carrying a valid signature are skipped rather than dual-signed.
  const signTargets = [path.join(bundleDir, "nsis")];
  for (const dir of signTargets) {
    const full = path.join(root, dir);
    if (!existsSync(full)) continue;
    for (const entry of readdirSync(full)) {
      const file = path.join(full, entry);
      if (!statSync(file).isFile()) continue;
      if (!/\.(exe|msi)$/i.test(entry)) continue;
      powershell("windows-artifact-sign.ps1", [
        "-FilePath",
        file,
        "-SkipIfSigned",
      ]);
    }
  }
  powershell("verify-windows-authenticode.ps1", [
    "-TargetReleaseDir",
    path.join("src-tauri", "target", target, "release"),
  ]);
}

// Report the bundle outputs for the release log.
try {
  const out = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  console.log(
    `[tauri-windows-build] target=${target} bundles=${bundles} commit=${out}`,
  );
} catch {
  console.log(`[tauri-windows-build] target=${target} bundles=${bundles}`);
}
