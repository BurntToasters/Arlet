import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  copyReleaseEntryToMirror,
  finalizeReleaseAssets,
  getAfterPackLocation,
  getReleaseEntries,
  isBetaReleaseVersion,
  resolveMirrorPaths,
  shouldSkipBetaMirror,
} from "./post-release-assets.js";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function scratch() {
  // Fake repo root in temp so the outside-the-repository guard is testable.
  const repo = mkdtempSync(path.join(tmpdir(), "arlet-repo-"));
  const releaseDir = path.join(repo, "release");
  mkdirSync(releaseDir, { recursive: true });
  const archive = mkdtempSync(path.join(tmpdir(), "arlet-archive-"));
  return { repo, releaseDir, archive };
}

test("beta detection and mirror skip policy", () => {
  assert.equal(isBetaReleaseVersion("0.1.0-beta.1"), true);
  assert.equal(isBetaReleaseVersion("0.1.0"), false);
  assert.equal(shouldSkipBetaMirror({}, "0.1.0-beta.1"), true);
  assert.equal(
    shouldSkipBetaMirror({ OVERRIDE_BETA_MIRROR_SKIP: "1" }, "0.1.0-beta.1"),
    false,
  );
  assert.equal(shouldSkipBetaMirror({}, "0.1.0"), false);
  assert.equal(getAfterPackLocation({ AFTER_PACK_LOC: "  x " }), "x");
  assert.equal(getAfterPackLocation({}), "");
});

test("mirror destination guards", () => {
  const { repo, releaseDir, archive } = scratch();
  try {
    writeFileSync(path.join(releaseDir, "a.txt"), "a");
    assert.throws(
      () => resolveMirrorPaths(releaseDir, "", repo),
      /AFTER_PACK_LOC is empty/,
    );
    assert.throws(
      () => resolveMirrorPaths(releaseDir, "relative/path", repo),
      /absolute path/,
    );
    assert.throws(
      () => resolveMirrorPaths(releaseDir, releaseDir, repo),
      /cannot be the release directory/,
    );
    assert.throws(
      () => resolveMirrorPaths(releaseDir, path.join(repo, "inside"), repo),
      /outside the repository/,
    );
    // A release dir outside the repo reaches the inside-release guard.
    const outer = mkdtempSync(path.join(tmpdir(), "arlet-release-"));
    try {
      assert.throws(
        () => resolveMirrorPaths(outer, path.join(outer, "nested"), repo),
        /inside the release directory/,
      );
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
    const ok = resolveMirrorPaths(releaseDir, archive, repo);
    assert.equal(ok.resolvedReleaseDir, path.resolve(releaseDir));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(archive, { recursive: true, force: true });
  }
});

test("dotfiles are never mirrored; build markers are cleaned", () => {
  const { repo, releaseDir, archive } = scratch();
  try {
    writeFileSync(path.join(releaseDir, ".build-session.json"), "{}");
    writeFileSync(path.join(releaseDir, "app.exe"), "exe-bytes");
    assert.deepEqual(getReleaseEntries(releaseDir), ["app.exe"]);
    const result = finalizeReleaseAssets({
      releaseDir,
      env: { AFTER_PACK_LOC: archive },
      logger: { log() {}, error() {} },
      version: "0.1.0",
    });
    assert.equal(result.mirrored, true);
    assert.equal(result.copiedEntries, 1);
    assert.equal(
      readFileSync(path.join(archive, "app.exe"), "utf8"),
      "exe-bytes",
    );
    assert.ok(!existsSync(path.join(archive, ".build-session.json")));
    assert.ok(!existsSync(path.join(releaseDir, ".build-session.json")));
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(archive, { recursive: true, force: true });
  }
});

test("existing archive entries are replaced atomically", () => {
  const { repo, releaseDir, archive } = scratch();
  try {
    writeFileSync(path.join(releaseDir, "a.txt"), "new");
    writeFileSync(path.join(archive, "a.txt"), "old");
    copyReleaseEntryToMirror(
      path.join(releaseDir, "a.txt"),
      path.join(archive, "a.txt"),
    );
    assert.equal(readFileSync(path.join(archive, "a.txt"), "utf8"), "new");
    assert.deepEqual(
      readdirSync(archive).filter((n) => n.includes("arlet-mirror")),
      [],
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(archive, { recursive: true, force: true });
  }
});

test("no stray staging files remain beside the destination", () => {
  const { repo, releaseDir, archive } = scratch();
  try {
    writeFileSync(path.join(releaseDir, "b.bin"), "bytes");
    copyReleaseEntryToMirror(
      path.join(releaseDir, "b.bin"),
      path.join(archive, "b.bin"),
    );
    assert.deepEqual(readdirSync(archive), ["b.bin"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(archive, { recursive: true, force: true });
  }
});

test("package wiring keeps mirror before reset", () => {
  const scripts = JSON.parse(
    readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  ).scripts;
  assert.equal(
    scripts["release:mirror"],
    "dotenv -e .env -- node scripts/finalize-release-assets.js",
  );
  assert.match(
    String(scripts["release:finalize"]),
    /release:mirror.*node scripts\/finalize-reset\.js/,
  );
  assert.match(
    String(scripts["release:win:continue"]),
    /release:sign:gpg.*release:finalize/,
  );
});

// Ways the build session marker could break `release:win:resume`:
// - it is removed before the copy, so a failed copy leaves nothing to resume from;
// - it survives a verified mirror, so a finished release can be resumed.
test("the build session marker survives a failed mirror copy", () => {
  const { repo, releaseDir, archive } = scratch();
  try {
    const marker = path.join(releaseDir, ".build-session.json");
    writeFileSync(marker, "{}");
    writeFileSync(path.join(releaseDir, "app.exe"), "exe-bytes");
    // A file where the archive directory should be makes the copy fail.
    const blocked = path.join(archive, "blocked");
    writeFileSync(blocked, "not a directory");
    const mirror = (destination) =>
      finalizeReleaseAssets({
        releaseDir,
        env: { AFTER_PACK_LOC: destination },
        logger: { log() {}, error() {} },
        version: "0.1.0",
      });
    assert.throws(() => mirror(blocked));
    assert.ok(existsSync(marker), "kept after the failed copy");
    mirror(path.join(archive, "ok"));
    assert.ok(!existsSync(marker), "removed after the verified copy");
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(archive, { recursive: true, force: true });
  }
});

// Ways the final reset could fail:
// - it moves to a commit pushed during the build, away from the released one;
// - it leaves release by-products behind;
// - it destroys an uncommitted change or an unpushed commit.
function resetWorld(t) {
  const base = mkdtempSync(path.join(tmpdir(), "arlet-reset-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const configure = (cwd) => {
    git(cwd, "config", "user.name", "Release Reset Test");
    git(cwd, "config", "user.email", "reset-test@example.invalid");
    git(cwd, "config", "commit.gpgsign", "false");
    git(cwd, "config", "core.autocrlf", "false");
  };
  const commit = (cwd, name, contents) => {
    mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    writeFileSync(path.join(cwd, name), contents);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", name);
  };
  const origin = path.join(base, "origin.git");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  const vm = path.join(base, "vm");
  git(base, "clone", "-q", origin, vm);
  configure(vm);
  git(vm, "checkout", "-q", "-B", "main");
  mkdirSync(path.join(vm, "scripts"));
  for (const name of [
    "finalize-reset.js",
    "release-session.js",
    "safe-child-env.cjs",
    "script-utils.js",
    "direct-execution.mjs",
  ]) {
    cpSync(
      path.join(repoRoot, "scripts", name),
      path.join(vm, "scripts", name),
    );
  }
  commit(vm, "package.json", '{"type":"module"}\n');
  commit(vm, "src-tauri/gen/schemas/acl.json", "released\n");
  git(vm, "push", "-q", "-u", "origin", "main");
  const other = path.join(base, "other");
  git(base, "clone", "-q", origin, other);
  configure(other);
  commit(other, "later.txt", "pushed during the build\n");
  git(other, "push", "-q");
  const reset = () =>
    spawnSync(
      process.execPath,
      [path.join(vm, "scripts", "finalize-reset.js")],
      { encoding: "utf8" },
    );
  return { vm, git, commit, reset, released: git(vm, "rev-parse", "HEAD") };
}

test("the final reset stays on the released commit", (t) => {
  const { vm, git, reset, released } = resetWorld(t);
  const byProduct = path.join(vm, "src-tauri", "gen", "schemas", "acl.json");
  const extra = path.join(vm, "src-tauri", "gen", "schemas", "extra.json");
  writeFileSync(byProduct, "regenerated by the build\n");
  writeFileSync(extra, "{}");
  const result = reset();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(vm, "rev-parse", "HEAD"), released);
  assert.equal(readFileSync(byProduct, "utf8"), "released\n");
  assert.ok(!existsSync(extra));
});

test("the final reset refuses to drop local work", (t) => {
  const { vm, git, commit, reset } = resetWorld(t);
  const notes = path.join(vm, "notes.txt");
  writeFileSync(notes, "unsaved");
  assert.equal(reset().status, 1);
  assert.equal(readFileSync(notes, "utf8"), "unsaved");
  commit(vm, "notes.txt", "unpushed");
  const head = git(vm, "rev-parse", "HEAD");
  const result = reset();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /local commit/);
  assert.equal(git(vm, "rev-parse", "HEAD"), head);
});

test("release preparation requires the built frontend smoke gate", () => {
  const scripts = JSON.parse(
    readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  ).scripts;
  assert.match(
    String(scripts["release:prepare"]),
    /test:all -- --require-clean-proof/,
  );
  assert.doesNotMatch(String(scripts["release:prepare"]), /skip-e2e/);
});
