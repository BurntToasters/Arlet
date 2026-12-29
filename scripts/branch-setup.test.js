import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// Failure modes: b/r or vi stop on tracked, staged, or untracked changes on
// the VM instead of discarding them, or discard ignored files such as .env,
// node_modules, or build output; an untracked file that the target branch
// tracks blocks the switch; changes are discarded before a missing target is
// detected; current or
// target branch commits ahead of origin incorrectly block VM synchronization;
// missing branches, malformed remotes/refs, or a stale
// remote ref are treated as safe; a failed npm setup happens after an unsafe
// switch; npm is invoked through a shell; leaving a branch whose upstream was
// deleted (beta after stable promotion) blocks switching to a valid target,
// or lets vi reset to a missing ref. All destructive proof uses temp repos.

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function removeTestDirectory(directory) {
  const relative = path.relative(os.tmpdir(), path.resolve(directory));
  assert(
    relative &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative),
    "test cleanup target must stay inside the OS temp directory",
  );
  fs.rmSync(directory, { recursive: true, force: true });
}

function fixture(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-branch-guard-"));
  t.after(() => removeTestDirectory(temp));
  const repo = path.join(temp, "repo");
  const remote = path.join(temp, "origin.git");
  fs.mkdirSync(repo);
  fs.mkdirSync(path.join(repo, "scripts"));
  fs.writeFileSync(path.join(repo, "package.json"), '{"type":"module"}\n');
  for (const file of [
    "branch-setup.js",
    "vi.js",
    "npm-cli.cjs",
    "script-utils.js",
    "direct-execution.mjs",
  ]) {
    fs.copyFileSync(
      path.join(scriptsDir, file),
      path.join(repo, "scripts", file),
    );
  }

  git(temp, ["init", "--bare", "--initial-branch=main", remote]);
  git(repo, ["init", "--initial-branch=main"]);
  git(repo, ["config", "user.name", "Arlet Script Test"]);
  git(repo, ["config", "user.email", "script-test@example.invalid"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repo, ".gitignore"), ".env\nnode_modules/\n");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "base\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  git(repo, ["remote", "add", "origin", remote]);
  git(repo, ["push", "-u", "origin", "main"]);
  git(repo, ["switch", "-c", "beta"]);
  git(repo, ["push", "-u", "origin", "beta"]);
  git(repo, ["switch", "main"]);

  const fakeNpm = path.join(temp, "npm-cli.mjs");
  fs.writeFileSync(
    fakeNpm,
    "import fs from 'node:fs'; fs.writeFileSync(process.env.ARLET_NPM_STUB_MARKER, process.argv.slice(2).join(' '));\n",
  );
  const marker = path.join(temp, "npm-args.txt");
  const env = {
    ...process.env,
    npm_execpath: fakeNpm,
    ARLET_NPM_STUB_MARKER: marker,
  };

  return { temp, repo, remote, fakeNpm, marker, env };
}

function runScript(f, script, args = []) {
  return spawnSync(
    process.execPath,
    [path.join(f.repo, "scripts", script), ...args],
    { cwd: f.repo, env: f.env, encoding: "utf8", shell: false },
  );
}

function output(result) {
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function advanceRemoteBeta(f) {
  git(f.repo, ["switch", "beta"]);
  fs.writeFileSync(path.join(f.repo, "beta.txt"), "remote beta\n");
  git(f.repo, ["add", "beta.txt"]);
  git(f.repo, ["commit", "-m", "advance beta"]);
  git(f.repo, ["push", "origin", "beta"]);
  const remoteTip = git(f.repo, ["rev-parse", "HEAD"]);
  git(f.repo, ["switch", "main"]);
  git(f.repo, ["branch", "-f", "beta", "main"]);
  return remoteTip;
}

test("branch setup uses the requested origin branch and no shell for npm", (t) => {
  const f = fixture(t);
  const expectedTip = advanceRemoteBeta(f);
  const result = runScript(f, "branch-setup.js", ["origin", "beta"]);

  assert.equal(result.status, 0, output(result));
  assert.equal(git(f.repo, ["branch", "--show-current"]), "beta");
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), expectedTip);
  assert.equal(fs.readFileSync(f.marker, "utf8"), "run vi");
  const source = fs.readFileSync(
    path.join(scriptsDir, "branch-setup.js"),
    "utf8",
  );
  assert.match(source, /shell:\s*false/);
});

function makeVmMess(f) {
  fs.writeFileSync(path.join(f.repo, "tracked.txt"), "local edits\n");
  fs.writeFileSync(path.join(f.repo, "staged.txt"), "staged\n");
  git(f.repo, ["add", "staged.txt"]);
  fs.writeFileSync(path.join(f.repo, "untracked.txt"), "scratch\n");
  fs.writeFileSync(path.join(f.repo, ".env"), "SECRET=keep\n");
  fs.mkdirSync(path.join(f.repo, "node_modules"));
  fs.writeFileSync(path.join(f.repo, "node_modules", "dep.js"), "keep\n");
}

function assertVmMessGone(f) {
  assert.equal(git(f.repo, ["status", "--porcelain=v1", "-uall"]), "");
  assert.equal(
    fs.readFileSync(path.join(f.repo, "tracked.txt"), "utf8"),
    "base\n",
  );
  assert.equal(fs.existsSync(path.join(f.repo, "staged.txt")), false);
  assert.equal(fs.existsSync(path.join(f.repo, "untracked.txt")), false);
  assert.equal(
    fs.readFileSync(path.join(f.repo, ".env"), "utf8"),
    "SECRET=keep\n",
  );
  assert.equal(
    fs.readFileSync(path.join(f.repo, "node_modules", "dep.js"), "utf8"),
    "keep\n",
  );
}

test("branch setup discards tracked, staged, and untracked changes but keeps ignored files", (t) => {
  for (const target of ["beta", "main"]) {
    const f = fixture(t);
    makeVmMess(f);
    const result = runScript(f, "branch-setup.js", ["origin", target]);

    assert.equal(result.status, 0, `${target}: ${output(result)}`);
    assert.equal(git(f.repo, ["branch", "--show-current"]), target);
    assert.equal(
      git(f.repo, ["rev-parse", "HEAD"]),
      git(f.repo, ["rev-parse", `origin/${target}`]),
    );
    assertVmMessGone(f);
    assert.equal(fs.readFileSync(f.marker, "utf8"), "run vi");
  }
});

test("branch setup replaces an untracked file that the target branch tracks", (t) => {
  const f = fixture(t);
  const expectedTip = advanceRemoteBeta(f);
  fs.writeFileSync(path.join(f.repo, "beta.txt"), "local scratch\n");

  const result = runScript(f, "branch-setup.js", ["origin", "beta"]);

  assert.equal(result.status, 0, output(result));
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), expectedTip);
  assert.equal(
    fs.readFileSync(path.join(f.repo, "beta.txt"), "utf8"),
    "remote beta\n",
  );
});

test("branch setup keeps changes when the target is missing", (t) => {
  const f = fixture(t);
  git(f.temp, ["--git-dir", f.remote, "update-ref", "-d", "refs/heads/beta"]);
  fs.writeFileSync(path.join(f.repo, "tracked.txt"), "local edits\n");

  const result = runScript(f, "branch-setup.js", ["origin", "beta"]);

  assert.notEqual(result.status, 0, output(result));
  assert.equal(
    fs.readFileSync(path.join(f.repo, "tracked.txt"), "utf8"),
    "local edits\n",
  );
});

test("branch setup leaves unpublished current commits without blocking setup", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.repo, "current-only.txt"), "keep\n");
  git(f.repo, ["add", "current-only.txt"]);
  git(f.repo, ["commit", "-m", "unpublished current commit"]);
  const head = git(f.repo, ["rev-parse", "HEAD"]);

  const result = runScript(f, "branch-setup.js", ["origin", "beta"]);

  assert.equal(result.status, 0, output(result));
  assert.equal(git(f.repo, ["branch", "--show-current"]), "beta");
  assert.equal(git(f.repo, ["rev-parse", "main"]), head);
  assert.equal(git(f.repo, ["show", "main:current-only.txt"]), "keep");
});

test("branch setup discards unpublished target commits on the VM", (t) => {
  const f = fixture(t);
  git(f.repo, ["switch", "beta"]);
  fs.writeFileSync(path.join(f.repo, "target-only.txt"), "keep\n");
  git(f.repo, ["add", "target-only.txt"]);
  git(f.repo, ["commit", "-m", "unpublished target commit"]);
  const expected = git(f.repo, ["rev-parse", "origin/beta"]);
  git(f.repo, ["switch", "main"]);

  const result = runScript(f, "branch-setup.js", ["origin", "beta"]);

  assert.equal(result.status, 0, output(result));
  assert.equal(git(f.repo, ["branch", "--show-current"]), "beta");
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), expected);
  assert.equal(fs.existsSync(path.join(f.repo, "target-only.txt")), false);
  assert.equal(git(f.repo, ["rev-parse", "@{upstream}"]), expected);

  // Repeat while already on beta: its local commits must be discarded too.
  git(f.repo, ["commit", "--allow-empty", "-m", "local beta"]);
  const repeated = runScript(f, "branch-setup.js", ["origin", "beta"]);
  assert.equal(repeated.status, 0, output(repeated));
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), expected);
});

test("branch setup refuses a missing target even when its remote-tracking ref is stale", (t) => {
  const f = fixture(t);
  git(f.temp, ["--git-dir", f.remote, "update-ref", "-d", "refs/heads/beta"]);
  assert.notEqual(
    git(f.repo, ["show-ref", "--verify", "refs/remotes/origin/beta"]),
    "",
  );
  const head = git(f.repo, ["rev-parse", "HEAD"]);

  const result = runScript(f, "branch-setup.js", ["origin", "beta"]);

  assert.notEqual(result.status, 0, output(result));
  assert.match(output(result), /origin\/beta.*does not exist/);
  assert.equal(git(f.repo, ["branch", "--show-current"]), "main");
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), head);
});

test("vi discards local changes and unpublished VM commits", (t) => {
  const dirty = fixture(t);
  makeVmMess(dirty);
  const dirtyResult = runScript(dirty, "vi.js");
  assert.equal(dirtyResult.status, 0, output(dirtyResult));
  assertVmMessGone(dirty);
  assert.equal(fs.readFileSync(dirty.marker, "utf8"), "ci --ignore-scripts");

  const ahead = fixture(t);
  fs.writeFileSync(path.join(ahead.repo, "local-commit.txt"), "keep\n");
  git(ahead.repo, ["add", "local-commit.txt"]);
  git(ahead.repo, ["commit", "-m", "keep local commit"]);
  const aheadHead = git(ahead.repo, ["rev-parse", "HEAD"]);
  const aheadResult = runScript(ahead, "vi.js");
  assert.equal(aheadResult.status, 0, output(aheadResult));
  assert.notEqual(git(ahead.repo, ["rev-parse", "HEAD"]), aheadHead);
  assert.equal(
    git(ahead.repo, ["rev-parse", "HEAD"]),
    git(ahead.repo, ["rev-parse", "origin/main"]),
  );
  assert.equal(fs.existsSync(path.join(ahead.repo, "local-commit.txt")), false);
});

test("branch setup rejects invalid refs but allows detached HEAD and no upstream", (t) => {
  const f = fixture(t);
  for (const args of [
    ["github", "beta"],
    ["origin", "origin/beta"],
    ["origin", "feature/name"],
    ["origin", "beta", "--discard-local"],
  ]) {
    const head = git(f.repo, ["rev-parse", "HEAD"]);
    const result = runScript(f, "branch-setup.js", args);
    assert.notEqual(result.status, 0, `${args.join(" ")}: ${output(result)}`);
    assert.equal(git(f.repo, ["branch", "--show-current"]), "main");
    assert.equal(git(f.repo, ["rev-parse", "HEAD"]), head);
  }

  git(f.repo, ["checkout", "--detach"]);
  const detachedHead = git(f.repo, ["rev-parse", "HEAD"]);
  const detached = runScript(f, "branch-setup.js", ["origin", "beta"]);
  assert.equal(detached.status, 0, output(detached));
  assert.equal(git(f.repo, ["branch", "--show-current"]), "beta");
  assert.equal(git(f.repo, ["rev-parse", "main"]), detachedHead);

  const noUpstream = fixture(t);
  git(noUpstream.repo, ["switch", "-c", "local-only"]);
  const noUpstreamResult = runScript(noUpstream, "branch-setup.js", [
    "origin",
    "beta",
  ]);
  assert.equal(noUpstreamResult.status, 0, output(noUpstreamResult));
  assert.equal(git(noUpstream.repo, ["branch", "--show-current"]), "beta");
});

function deleteRemoteBetaWhileOnBeta(f, { prune }) {
  git(f.repo, ["switch", "beta"]);
  git(f.temp, ["--git-dir", f.remote, "update-ref", "-d", "refs/heads/beta"]);
  if (prune) git(f.repo, ["fetch", "--prune", "origin"]);
}

test("branch setup leaves a deleted upstream when every commit is on origin", (t) => {
  for (const prune of [false, true]) {
    const f = fixture(t);
    deleteRemoteBetaWhileOnBeta(f, { prune });
    const mainTip = git(f.repo, ["rev-parse", "refs/remotes/origin/main"]);

    const result = runScript(f, "branch-setup.js", ["origin", "main"]);

    assert.equal(result.status, 0, `prune=${prune}: ${output(result)}`);
    assert.equal(git(f.repo, ["branch", "--show-current"]), "main");
    assert.equal(git(f.repo, ["rev-parse", "HEAD"]), mainTip);
    assert.equal(fs.readFileSync(f.marker, "utf8"), "run vi");
  }
});

test("branch setup allows leaving local commits after upstream deletion", (t) => {
  const f = fixture(t);
  git(f.repo, ["switch", "beta"]);
  fs.writeFileSync(path.join(f.repo, "beta-only.txt"), "keep\n");
  git(f.repo, ["add", "beta-only.txt"]);
  git(f.repo, ["commit", "-m", "pushed beta commit"]);
  git(f.repo, ["push", "origin", "beta"]);
  deleteRemoteBetaWhileOnBeta(f, { prune: false });
  const head = git(f.repo, ["rev-parse", "HEAD"]);

  const result = runScript(f, "branch-setup.js", ["origin", "main"]);

  assert.equal(result.status, 0, output(result));
  assert.equal(git(f.repo, ["branch", "--show-current"]), "main");
  assert.equal(git(f.repo, ["rev-parse", "beta"]), head);
});

test("vi refuses to reset a branch whose upstream was deleted", (t) => {
  const f = fixture(t);
  deleteRemoteBetaWhileOnBeta(f, { prune: true });
  const head = git(f.repo, ["rev-parse", "HEAD"]);

  const result = runScript(f, "vi.js");

  assert.notEqual(result.status, 0, output(result));
  assert.match(output(result), /origin\/beta.*does not exist/);
  assert.equal(git(f.repo, ["branch", "--show-current"]), "beta");
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), head);
});

test("branch setup allows leaving a branch with a differently named upstream", (t) => {
  const f = fixture(t);
  git(f.repo, ["switch", "-c", "other", "--track", "origin/main"]);
  const head = git(f.repo, ["rev-parse", "HEAD"]);

  const result = runScript(f, "branch-setup.js", ["origin", "beta"]);

  assert.equal(result.status, 0, output(result));
  assert.equal(git(f.repo, ["branch", "--show-current"]), "beta");
  assert.equal(git(f.repo, ["rev-parse", "other"]), head);
});
