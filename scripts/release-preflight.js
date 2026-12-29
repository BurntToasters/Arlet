#!/usr/bin/env node
// Arlet release preflight. Architecture inspired by Zinnia; implementation is
// original. Verifies branch/version hygiene plus Arlet-specific safety gates:
// no .p8 keys, a live signed MusicKit token, updater pubkey present.

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isIgnorableReleaseDirtyPath,
  porcelainPaths,
} from "./release-session.js";
import {
  assertStableReleaseOverridesAllowed,
  isStableReleaseVersion,
  WINDOWS_SIGNING_ENV,
} from "./release-policy.cjs";
import { assertGitHubCliAuthenticated } from "./github-cli.cjs";
import { safeChildEnv } from "./safe-child-env.cjs";
import { validateChangelogForVersion } from "./changelog.cjs";
import { verifyUpdaterSignaturePayload } from "./updater-signature-verifier.js";
import { expectedReleaseSigner, releaseSigningKey } from "./release-signer.cjs";
import { pathIsSameOrInside } from "./post-release-assets.js";
import { isDirectExecution, messageOf } from "./script-utils.js";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(scriptDir, "..");
const packageJson = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
);

// The hosted token file is published by scripts/publish-musickit-token.js.
export const MUSICKIT_TOKEN_PUBLIC_URL =
  "https://music-api.arlet.rosiecdn.win/musickit/arlet-token.json";
export const MUSICKIT_TOKEN_OBJECT_KEY = "musickit/arlet-token.json";
export const MUSICKIT_TOKEN_SIGNED_PREFIX =
  "arlet-musickit-developer-token-v1\n";
export const MUSICKIT_TOKEN_FILE_VERSION = 1;
export const MUSICKIT_TOKEN_FILE_MAX_BYTES = 1024;
// Live checks need 45 days left (weekly canary); publishing needs 170.
export const MUSICKIT_TOKEN_LIVE_MIN_DAYS = 45;
export const MUSICKIT_TOKEN_PUBLISH_MIN_DAYS = 170;
const APPLE_CATALOG_URL =
  "https://api.music.apple.com/v1/catalog/us/search?term=hello&types=songs&limit=1";
const DAY_SECONDS = 24 * 60 * 60;

function expectedReleaseBranch(version) {
  const numeric = "(?:0|[1-9]\\d*)";
  if (
    new RegExp(`^${numeric}\\.${numeric}\\.${numeric}-beta\\.${numeric}$`).test(
      version,
    )
  ) {
    return "beta";
  }
  if (new RegExp(`^${numeric}\\.${numeric}\\.${numeric}$`).test(version)) {
    return "main";
  }
  throw new Error(
    `Unsupported release version '${version}'; Arlet releases use beta or stable only.`,
  );
}

function git(args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function checkVersionSync() {
  try {
    execFileSync(
      process.execPath,
      [path.join(root, "scripts", "sync-version.js"), "--check"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: safeChildEnv(),
      },
    );
  } catch (error) {
    const stdout = error?.stdout ? String(error.stdout).trim() : "";
    const stderr = error?.stderr ? String(error.stderr).trim() : "";
    const detail = [stderr, stdout].filter(Boolean).join("\n");
    throw new Error(
      `Version files are not synchronized with package.json. Run npm run sync-version.\n${detail}`.trim(),
    );
  }
}

function checkChangelog(version) {
  const errors = validateChangelogForVersion(
    fs.readFileSync(path.join(root, "CHANGELOG.md"), "utf8"),
    version,
  );
  if (errors.length > 0) {
    throw new Error(
      `Release notes are invalid for ${version}:\n${errors.join("\n")}`,
    );
  }
}

function checkUpdaterPubkey() {
  const conf = JSON.parse(
    fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  const pubkey = conf.plugins?.updater?.pubkey;
  if (typeof pubkey !== "string" || !pubkey.trim()) {
    throw new Error(
      "Updater pubkey is missing in src-tauri/tauri.conf.json (plugins.updater.pubkey).",
    );
  }
}

/**
 * Everything the steps after the builds need, so a missing value is found now and not an
 * hour later. Returns one line per problem; never returns a value.
 */
export function missingReleaseSettings({
  env = process.env,
  version,
  assertGitHubAuth = assertGitHubCliAuthenticated,
}) {
  const isSet = (name) => Boolean(String(env[name] ?? "").trim());
  const required = ["TAURI_SIGNING_PRIVATE_KEY"];
  if (String(env.SKIP_WIN_CODESIGN ?? "").trim() !== "1") {
    required.push(...WINDOWS_SIGNING_ENV);
  }
  if (isStableReleaseVersion(version)) required.push("AFTER_PACK_LOC");
  const missing = required.filter((name) => !isSet(name));
  try {
    expectedReleaseSigner(env);
  } catch (error) {
    missing.unshift(
      `GPG_KEY_ID or GPG_RELEASE_FINGERPRINT: ${messageOf(error)}`,
    );
  }
  const archive = String(env.AFTER_PACK_LOC ?? "").trim();
  if (
    isStableReleaseVersion(version) &&
    archive &&
    (!path.isAbsolute(archive) || pathIsSameOrInside(archive, root))
  ) {
    missing.push("AFTER_PACK_LOC as an absolute folder outside the repository");
  }
  try {
    assertGitHubAuth();
  } catch {
    missing.push("a working `gh auth status` (run gh auth login)");
  }
  return missing;
}

function checkReleaseSettings(version) {
  const missing = missingReleaseSettings({ version });
  if (missing.length > 0) {
    throw new Error(
      `Missing release settings:\n  ${missing.join("\n  ")}\nSet them in .env (see .env.example) and run through dotenv, as npm run prerelease:prepare does.`,
    );
  }
}

/** Signs a small file as the release step will, so a bad key fails before the builds. */
export async function checkGpgSigning({
  env = process.env,
  runner = spawnSync,
}) {
  const { gpgSignInvocation } = await import("./gpg-sign.js");
  const { verifyDetachedGpgSignature } =
    await import("./verify-release-draft.js");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-gpg-check-"));
  try {
    const file = path.join(directory, "probe.txt");
    fs.writeFileSync(file, "Arlet release signing check\n");
    const { args, options } = gpgSignInvocation(
      file,
      releaseSigningKey(env),
      env.GPG_PASSPHRASE,
    );
    const signed = runner("gpg", args, options);
    if (signed.error || signed.status !== 0) {
      throw new Error(
        "gpg cannot sign with the release key; check GPG_KEY_ID, GPG_PASSPHRASE and the keyring.",
      );
    }
    verifyDetachedGpgSignature(`${file}.asc`, file, {
      runner,
      signer: expectedReleaseSigner(env),
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Refuses now what the draft or publish step would refuse after the builds. */
async function checkReleaseState(version, commit) {
  const { inspectReleaseState } = (await import("./ensure-draft-release.cjs"))
    .default;
  inspectReleaseState({ commit });
  if (isStableReleaseVersion(version)) {
    const { assertAboveLatestStable } = (await import("./publish-release.cjs"))
      .default;
    const { githubApi } = (await import("./github-cli.cjs")).default;
    await assertAboveLatestStable({ api: githubApi }, version);
  }
}

// File names only, NUL-separated, so no matched key can reach the log. `git grep` exits 1
// for "no match", which is the only non-zero status that is not a failure.
/**
 * @param {string} directory
 * @param {string[]} args
 * @param {number} [noMatchStatus]
 */
function gitFileList(directory, args, noMatchStatus) {
  const result = spawnSync("git", args, {
    cwd: directory,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    env: safeChildEnv(),
  });
  if (noMatchStatus !== undefined && result.status === noMatchStatus) return [];
  if (result.status !== 0) {
    throw new Error(
      `Could not scan tracked files: git ${args[0]} exited with ${result.status}.`,
    );
  }
  return result.stdout.split("\0").filter(Boolean);
}

/**
 * Refuses private keys and `.env*` files in tracked content. The tree is clean at
 * release time, so a staged-diff scan would see nothing already committed.
 */
export function assertNoTrackedSecrets(directory = root) {
  const envFiles = gitFileList(directory, ["ls-files", "-z"]).filter((file) => {
    const name = path.posix.basename(file).toLowerCase();
    return /^\.env(?:\.|$)/.test(name) && name !== ".env.example";
  });
  const keyFiles = gitFileList(
    directory,
    ["grep", "-l", "-z", "-E", "-e", "-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----"],
    1,
  );
  const problems = [
    ...envFiles.map((file) => `tracked environment file: ${file}`),
    ...keyFiles.map((file) => `private key header in: ${file}`),
  ];
  if (problems.length > 0) {
    throw new Error(
      `Tracked files must not hold credentials:\n  ${problems.join("\n  ")}`,
    );
  }
}

function checkCredentialLeaks() {
  // .p8 Media Services keys must never exist in the worktree.
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === ".git" ||
        entry.name === "node_modules" ||
        entry.name === "target"
      ) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".p8")) {
        found.push(path.relative(root, full));
      }
    }
  };
  walk(root);
  if (found.length > 0) {
    throw new Error(
      `Media Services private key file(s) in worktree (never ship .p8): ${found.join(", ")}`,
    );
  }
  // MusicKit tokens live in `.env` like postal-snap secrets. They must not
  // be Vite-prefixed. No token is built into release binaries: release builds
  // download the signed hosted token at launch, and debug reads the env var.
  const viteConfig = fs.readFileSync(path.join(root, "vite.config.ts"), "utf8");
  if (viteConfig.includes("VITE_MUSICKIT_DEVELOPER_TOKEN")) {
    throw new Error(
      "vite.config.ts must not expose VITE_MUSICKIT_DEVELOPER_TOKEN. Use MUSICKIT_DEVELOPER_TOKEN in .env.",
    );
  }
  const envExample = fs.readFileSync(path.join(root, ".env.example"), "utf8");
  if (!envExample.includes("MUSICKIT_DEVELOPER_TOKEN=")) {
    throw new Error(".env.example must document MUSICKIT_DEVELOPER_TOKEN.");
  }
  if (fs.existsSync(path.join(root, ".env.local"))) {
    console.warn(
      "release-preflight: warning: .env.local is ignored. House style is `.env`.",
    );
  }
  assertNoTrackedSecrets();
}

function checkWindowsTargets() {
  const conf = JSON.parse(
    fs.readFileSync(path.join(root, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  const targets = conf.bundle?.targets;
  if (!Array.isArray(targets) || !targets.includes("nsis")) {
    throw new Error('Bundle targets must include "nsis" for Windows releases.');
  }
}

// The ARM64 build compiles `ring` with clang, found only on the VS developer
// shell PATH (`npm run wc`). Fail before tests and the draft, not mid-build.
function checkArm64Clang() {
  if (process.platform !== "win32") return;
  try {
    execFileSync("clang", ["--version"], {
      stdio: "ignore",
      env: safeChildEnv(),
    });
  } catch {
    throw new Error(
      "clang is not on PATH; the ARM64 build needs it. Run `npm run wc` and release from inside that shell (VS needs the C++ Clang tools component).",
    );
  }
}
/**
 * Shape and policy checks for a MusicKit developer JWT. Errors never include
 * the token. Days left are whole days, rounded down.
 */
export function checkMusicKitTokenPolicy(
  token,
  { nowSeconds = Math.floor(Date.now() / 1000), minRemainingDays = 0 } = {},
) {
  const segments = String(token ?? "")
    .trim()
    .split(".");
  const decode = (segment) => {
    try {
      return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    } catch {
      return undefined;
    }
  };
  const header = segments.length === 3 ? decode(segments[0]) : undefined;
  const payload = segments.length === 3 ? decode(segments[1]) : undefined;
  if (header?.alg !== "ES256" || !Number.isSafeInteger(payload?.exp)) {
    throw new Error(
      "MusicKit developer token is not an ES256 JWT with an integer exp claim.",
    );
  }
  // Apple refuses library (/v1/me) requests from an origin-restricted token,
  // even from the release origin. Mirrors the origin rejection in
  // src-tauri/src/hosted_token.rs, which guards the hosted token at launch.
  if (payload.origin !== undefined) {
    throw new Error(
      "MusicKit developer token has an origin claim; Apple then refuses library (/v1/me) requests. Mint it without MUSICKIT_TOKEN_ORIGINS.",
    );
  }
  const remaining = payload.exp - nowSeconds;
  if (remaining <= 0) {
    throw new Error("MusicKit developer token has expired.");
  }
  const daysLeft = Math.floor(remaining / DAY_SECONDS);
  if (daysLeft < minRemainingDays) {
    throw new Error(
      `MusicKit developer token expires in ${daysLeft} day(s); at least ${minRemainingDays} are required.`,
    );
  }
  return { exp: payload.exp, daysLeft };
}

// The Apple catalog answers 200 only for a token Apple signed for this team.
// A JWT that passes the policy checks can still be rejected (wrong key ID, no
// Media Services). Fails closed and never includes the token in an error.
export async function checkMusicKitTokenAcceptedByApple(
  token,
  fetchFn = globalThis.fetch,
) {
  let response;
  try {
    response = await fetchFn(APPLE_CATALOG_URL, {
      headers: { Authorization: `Bearer ${String(token ?? "").trim()}` },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.name : "request failed";
    throw new Error(
      `Could not reach the Apple Music API to verify the MusicKit developer token (${reason}).`,
    );
  }
  if (response.status !== 200) {
    throw new Error(
      `Apple Music API rejected the MusicKit developer token (HTTP ${response.status}). Check the Media Services key ID and .p8 for the team, then run npm run token:publish.`,
    );
  }
}

const HOSTED_FILE_KEYS = ["signature", "token", "version"];

/**
 * Parses the hosted file: exactly version, token, and signature, under 1 KB.
 * Errors describe the defect, never the file's contents.
 */
export function parseHostedTokenFile(bytes) {
  if (bytes.length >= MUSICKIT_TOKEN_FILE_MAX_BYTES) {
    throw new Error(
      `The hosted MusicKit token file must stay under 1 KB (it is ${bytes.length} bytes).`,
    );
  }
  let file;
  try {
    file = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("The hosted MusicKit token file is not valid JSON.");
  }
  if (!file || typeof file !== "object" || Array.isArray(file)) {
    throw new Error("The hosted MusicKit token file must be a JSON object.");
  }
  if (Object.keys(file).sort().join(",") !== HOSTED_FILE_KEYS.join(",")) {
    throw new Error(
      "The hosted MusicKit token file must have exactly the keys version, token, and signature.",
    );
  }
  if (file.version !== MUSICKIT_TOKEN_FILE_VERSION) {
    throw new Error(
      `The hosted MusicKit token file has unsupported version ${String(file.version)}; expected 1.`,
    );
  }
  // The app verifies the token exactly as stored, so trimming here would pass a file it
  // rejects.
  if (typeof file.token === "string" && file.token !== file.token.trim()) {
    throw new Error(
      "The hosted MusicKit token file has whitespace around its token; the app would reject it.",
    );
  }
  if (
    typeof file.token !== "string" ||
    !file.token.trim() ||
    typeof file.signature !== "string" ||
    !file.signature.trim()
  ) {
    throw new Error(
      "The hosted MusicKit token file needs non-empty token and signature strings.",
    );
  }
  return {
    version: file.version,
    token: file.token,
    signature: file.signature.trim(),
  };
}

/** The exact bytes the Tauri signer signs and the updater key verifies. */
export function signedMusicKitTokenPayload(token) {
  return Buffer.from(`${MUSICKIT_TOKEN_SIGNED_PREFIX}${token}`, "utf8");
}

/**
 * Runs every live check on the hosted file and never throws: the result says
 * whether the file is usable (`ok`), its whole days left, and the first
 * `problem`. `minRemainingDays` 0 still rejects an expired token.
 */
export async function inspectHostedMusicKitToken({
  fetchFn = globalThis.fetch,
  url = MUSICKIT_TOKEN_PUBLIC_URL,
  nowSeconds = Math.floor(Date.now() / 1000),
  minRemainingDays = 0,
  verifySignature = null,
} = {}) {
  const fail = (problem) => ({ ok: false, daysLeft: null, exp: null, problem });
  let response;
  try {
    response = await fetchFn(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    return fail(`${url} is unreachable (${error?.name ?? "request failed"})`);
  }
  if (response.status === 404) {
    return fail(`${url} is not published (HTTP 404)`);
  }
  if (response.status !== 200) {
    return fail(`${url} answered HTTP ${response.status}`);
  }
  let file;
  try {
    const bytes = Buffer.from(await response.arrayBuffer());
    file = parseHostedTokenFile(bytes);
  } catch (error) {
    return fail(messageOf(error));
  }
  let policy;
  try {
    policy = checkMusicKitTokenPolicy(file.token, {
      nowSeconds,
      minRemainingDays,
    });
  } catch (error) {
    return fail(messageOf(error));
  }
  try {
    await checkMusicKitTokenAcceptedByApple(file.token, fetchFn);
  } catch (error) {
    return fail(messageOf(error));
  }
  if (verifySignature) {
    try {
      verifySignature({
        payload: signedMusicKitTokenPayload(file.token),
        signature: file.signature,
      });
    } catch (error) {
      return fail(messageOf(error));
    }
  }
  return {
    ok: true,
    daysLeft: policy.daysLeft,
    exp: policy.exp,
    problem: null,
  };
}

/**
 * Release gate and `token:check`: the hosted file must be valid with at least
 * 45 days left. Pass `verifySignature` to also check the cryptographic
 * signature (the release preflight does; the keyless canary does not).
 */
export async function checkLiveMusicKitToken({
  fetchFn = globalThis.fetch,
  nowSeconds = Math.floor(Date.now() / 1000),
  minRemainingDays = MUSICKIT_TOKEN_LIVE_MIN_DAYS,
  url = MUSICKIT_TOKEN_PUBLIC_URL,
  verifySignature = null,
} = {}) {
  const live = await inspectHostedMusicKitToken({
    fetchFn,
    nowSeconds,
    minRemainingDays,
    url,
    verifySignature,
  });
  if (!live.ok) {
    throw new Error(
      `Hosted MusicKit token check failed: ${live.problem}. Renew it with npm run token:publish.`,
    );
  }
  return { daysLeft: live.daysLeft, exp: live.exp };
}

async function runPreflight() {
  const version = String(packageJson.version ?? "");
  checkChangelog(version);
  assertStableReleaseOverridesAllowed(process.env, version);
  checkReleaseSettings(version);
  const expectedBranch = expectedReleaseBranch(version);
  const branch = git(["branch", "--show-current"]);
  if (branch !== expectedBranch) {
    throw new Error(
      `${version} must be released from ${expectedBranch}, not ${branch || "detached HEAD"}.`,
    );
  }
  const dirty = git(["status", "--porcelain=v1", "--untracked-files=all"]);
  if (dirty) {
    const dirtyPaths = porcelainPaths(dirty).filter(
      (filePath) => !isIgnorableReleaseDirtyPath(filePath),
    );
    if (dirtyPaths.length > 0) {
      throw new Error(
        `Working tree is not clean. Commit and push the exact release source first:\n${dirty}`,
      );
    }
  }
  git(["fetch", "--quiet", "origin"]);
  const upstream = git(["rev-parse", "--abbrev-ref", "@{upstream}"]);
  const expectedUpstream = `origin/${expectedBranch}`;
  if (upstream !== expectedUpstream) {
    throw new Error(
      `${expectedBranch} must track ${expectedUpstream}; current upstream is ${upstream}.`,
    );
  }
  const head = git(["rev-parse", "HEAD"]);
  const upstreamHead = git(["rev-parse", "@{upstream}"]);
  if (head !== upstreamHead) {
    throw new Error(
      `HEAD ${head.slice(0, 12)} does not match pushed ${expectedUpstream} ${upstreamHead.slice(0, 12)}.`,
    );
  }
  await checkReleaseState(version, head);
  await checkGpgSigning({});
  checkVersionSync();
  checkUpdaterPubkey();
  checkWindowsTargets();
  checkArm64Clang();
  checkCredentialLeaks();
  await checkLiveMusicKitToken({
    verifySignature: ({ payload, signature }) =>
      verifyUpdaterSignaturePayload({ root, payload, signature }),
  });
  console.log(
    `release-preflight: ok (${version}, ${expectedBranch}@${head.slice(0, 12)})`,
  );
}
if (isDirectExecution(import.meta.url)) {
  runPreflight().catch((error) => {
    console.error(
      `release-preflight: FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}

export { checkChangelog, expectedReleaseBranch };
