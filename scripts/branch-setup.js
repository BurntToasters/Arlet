#!/usr/bin/env node
// Select a disposable VM release branch before vi synchronizes it. These run
// only on the release VM, so local commits and tracked, staged, and untracked
// changes are discarded without asking. Ignored files (.env, node_modules,
// build output) are kept.

import { execFileSync, spawnSync } from "node:child_process";
import npmCli from "./npm-cli.cjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

function git(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trimEnd();
  } catch (error) {
    const stderr = error?.stderr ? String(error.stderr).trim() : "";
    throw new Error(
      `git ${args.join(" ")} failed${stderr ? `: ${stderr}` : ""}`,
    );
  }
}

/** Discard tracked, staged, and untracked changes; keep ignored files. */
function discardWorktreeChanges(cwd) {
  const dirty = git(cwd, ["status", "--porcelain=v1", "--untracked-files=all"]);
  if (!dirty) return;
  console.log(`Discarding local changes:\n${dirty}`);
  git(cwd, ["reset", "--hard", "--quiet", "HEAD"]);
  git(cwd, ["clean", "-fd", "--quiet"]);
}

function currentBranch(cwd) {
  const branch = git(cwd, ["branch", "--show-current"]);
  if (!branch) {
    throw new Error(
      "Current checkout is detached HEAD; refusing branch setup.",
    );
  }
  return branch;
}

function gitConfig(cwd, key) {
  try {
    return git(cwd, ["config", "--get", key]);
  } catch {
    return "";
  }
}

// Read the configured upstream instead of resolving @{upstream}, which fails
// once a deleted remote branch has been pruned locally.
function currentUpstream(cwd, branch, remote) {
  const upstreamRemote = gitConfig(cwd, `branch.${branch}.remote`);
  const merge = gitConfig(cwd, `branch.${branch}.merge`);
  if (!upstreamRemote || !merge) {
    throw new Error(
      `Current branch ${branch} has no upstream; refusing branch setup.`,
    );
  }
  const upstream = `${upstreamRemote}/${merge.replace(/^refs\/heads\//, "")}`;
  const expected = `${remote}/${branch}`;
  if (upstream !== expected || merge !== `refs/heads/${branch}`) {
    throw new Error(
      `Current branch ${branch} must track ${expected}; current upstream is ${upstream}.`,
    );
  }
  return `refs/remotes/${upstream}`;
}

function requireCommitRef(cwd, ref, label) {
  try {
    git(cwd, ["rev-parse", "--verify", `${ref}^{commit}`]);
  } catch {
    throw new Error(`${label} ${ref} does not exist after fetching origin.`);
  }
}

function validateTarget(remote, branch) {
  if (remote !== "origin" || !["beta", "main"].includes(branch)) {
    throw new Error("Usage: node scripts/branch-setup.js origin <beta|main>.");
  }
  return `refs/remotes/${remote}/${branch}`;
}

/** Check the current branch's fetched upstream before the caller resets to it. */
function assertCurrentBranchSafe(cwd, remote = "origin") {
  const branch = currentBranch(cwd);
  const upstreamRef = currentUpstream(cwd, branch, remote);
  git(cwd, ["fetch", "--prune", remote]);
  requireCommitRef(cwd, upstreamRef, "Current upstream");
  return { branch, remote, remoteRef: upstreamRef };
}

/** Check the fetched target before replacing a disposable VM branch. */
function assertTargetBranchSafe(cwd, remote, branch) {
  const targetRef = validateTarget(remote, branch);
  git(cwd, ["fetch", "--prune", remote]);
  requireCommitRef(cwd, targetRef, "Target branch");
  return { targetRef, branch };
}

function runNpm(cwd, npm, args) {
  const result = spawnSync(npm.command, [...npm.prefixArgs, ...args], {
    cwd,
    stdio: "inherit",
    shell: false,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `npm ${args.join(" ")} failed with status ${result.status}.`,
    );
  }
}

function setupTargetBranch(cwd, remote, branch) {
  const { targetRef } = assertTargetBranchSafe(cwd, remote, branch);
  // Resolve npm before switching so an invalid invocation cannot follow the
  // branch replacement and leave setup half-complete.
  const npm = npmCli.npmInvocation();
  discardWorktreeChanges(cwd);
  git(cwd, ["switch", "--discard-changes", "-C", branch, targetRef]);
  git(cwd, ["branch", "--set-upstream-to", `${remote}/${branch}`, branch]);
  runNpm(cwd, npm, ["run", "vi"]);
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
}

if (isDirectExecution()) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  try {
    if (process.argv.length !== 4) {
      throw new Error(
        "Usage: node scripts/branch-setup.js origin <beta|main>.",
      );
    }
    setupTargetBranch(root, process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(
      `branch-setup: FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

export {
  assertCurrentBranchSafe,
  assertTargetBranchSafe,
  discardWorktreeChanges,
  setupTargetBranch,
};
