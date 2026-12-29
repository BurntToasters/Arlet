// Create or refresh the one exact-version GitHub draft used by Arlet's
// platform jobs. The prerelease flag is derived from package.json and is
// reasserted whenever an existing draft is reused, because a wrong flag makes
// GitHub's /releases/latest point at the wrong channel.

const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { assertGitHubCliAuthenticated, githubApi } = require("./github-cli.cjs");
const { readChangelogReleaseBody } = require("./changelog.cjs");
const {
  RELEASE_REPOSITORY,
  assertStableReleaseOverridesAllowed,
  isExplicitTruthy,
} = require("./release-policy.cjs");
const { expectedReleaseSigner } = require("./release-signer.cjs");

// Only a direct run loads .env; the preflight imports this module.
if (require.main === module) {
  try {
    require("dotenv").config();
  } catch {
    // dotenv-cli normally loads .env before this script runs.
  }
}

const REPO_ROOT = path.resolve(__dirname, "..");
const { owner: REPO_OWNER, name: REPO_NAME } = RELEASE_REPOSITORY;
const REPO = `${REPO_OWNER}/${REPO_NAME}`;
const CHANGELOG_PATH = path.join(REPO_ROOT, "CHANGELOG.md");
const packageJson = require("../package.json");
const VERSION = String(packageJson.version || "").trim();
const TAG_NAME = `v${VERSION}`;
const NUMERIC = "(?:0|[1-9]\\d*)";
const BETA_VERSION = new RegExp(
  `^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}-beta\\.${NUMERIC}$`,
);
const STABLE_VERSION = new RegExp(`^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}$`);
const IS_PRERELEASE = BETA_VERSION.test(VERSION);
if (!IS_PRERELEASE && !STABLE_VERSION.test(VERSION)) {
  throw new Error(
    `Unsupported release version '${VERSION}'; Arlet releases use beta or stable only.`,
  );
}
const GITHUB = {
  api: githubApi,
  assertAuthenticated: assertGitHubCliAuthenticated,
};

function currentReleaseCommit() {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!/^[0-9a-f]{40}$/i.test(commit)) {
    throw new Error("Could not resolve an exact release commit from git HEAD.");
  }
  return commit;
}

function isExpectedRelease(release) {
  return Boolean(
    release?.tag_name === TAG_NAME ||
    (release?.draft &&
      release.name === VERSION &&
      /^untagged-[0-9a-f]{20}$/i.test(String(release.tag_name || ""))),
  );
}

function assertReleaseTargetsCommit(release, commit) {
  if (release?.target_commitish === commit) return release;
  if (isExplicitTruthy(process.env.FORCE_UPLOAD)) {
    console.warn(
      `[release:draft] WARNING: ${TAG_NAME} targets ${release?.target_commitish || "an unknown commit"}, not HEAD ${commit}; FORCE_UPLOAD=1 bypassing commit fence.`,
    );
    return release;
  }
  throw new Error(
    `Draft ${TAG_NAME} targets ${release?.target_commitish || "an unknown commit"}, not HEAD ${commit}. Delete the stale draft, or set FORCE_UPLOAD=1 only after inspection (its uploaded files are then deleted).`,
  );
}

function listReleases(github = GITHUB) {
  const releases = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = github.api(
      "GET",
      `/repos/${REPO}/releases?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    releases.push(...batch);
    if (batch.length < 100) break;
  }
  return releases;
}

function findMatchingReleases(releases = listReleases()) {
  return releases.filter(isExpectedRelease);
}

function assertNoMisnamedVersionDrafts(releases) {
  const misnamed = releases.filter(
    (release) =>
      release?.draft && release.name === VERSION && !isExpectedRelease(release),
  );
  if (misnamed.length > 0) {
    throw new Error(
      `Found a draft named ${VERSION} with the wrong tag (${misnamed
        .map((release) => release.tag_name || "unknown")
        .join(", ")}); retag or remove it before continuing.`,
    );
  }
}

// Like Zinnia, the draft body is the whole BCLS CHANGELOG.md (downloads,
// carry-forward sections, release info). Updater manifests use only the
// version section.
function releaseNotes({
  changelogPath = CHANGELOG_PATH,
  version = VERSION,
} = {}) {
  return readChangelogReleaseBody(changelogPath, version);
}

function patchDraft(github, release, commit, notes) {
  // Keep GitHub's untagged draft placeholder intact until publish. The publish
  // operation supplies the final tag atomically with draft=false.
  const updated = github.api("PATCH", `/repos/${REPO}/releases/${release.id}`, {
    target_commitish: commit,
    name: VERSION,
    body: notes,
    prerelease: IS_PRERELEASE,
    draft: true,
  });
  if (!updated?.draft) {
    throw new Error(
      `GitHub returned a non-draft release while refreshing ${TAG_NAME}.`,
    );
  }
  return updated;
}

function createDraft(github, commit, notes) {
  return github.api("POST", `/repos/${REPO}/releases`, {
    tag_name: TAG_NAME,
    target_commitish: commit,
    name: VERSION,
    body: notes,
    draft: true,
    prerelease: IS_PRERELEASE,
  });
}

/**
 * Everything that can refuse the draft step before any build, without writing.
 * Returns the draft to reuse, or null. The preflight runs it too.
 *
 * @param {{ github?: typeof GITHUB, commit: string }} options
 */
function inspectReleaseState({ github = GITHUB, commit }) {
  const releases = listReleases(github);
  assertNoMisnamedVersionDrafts(releases);
  const matching = findMatchingReleases(releases);
  const drafts = matching.filter((release) => release.draft);
  if (drafts.length > 1) {
    throw new Error(
      `Multiple draft releases exist for ${TAG_NAME}; resolve duplicates first.`,
    );
  }
  if (matching.some((release) => !release.draft)) {
    throw new Error(
      `Release ${TAG_NAME} already exists as published; raise the version in package.json.`,
    );
  }
  if (drafts.length === 0) return null;
  assertReleaseTargetsCommit(drafts[0], commit);
  return drafts[0];
}

// Files built from another commit would pass every later check under the new one,
// so they go before the draft moves.
function refreshDraft(github, draft, commit, notes) {
  assertReleaseTargetsCommit(draft, commit);
  if (draft.target_commitish !== commit) {
    const assets = github.api(
      "GET",
      `/repos/${REPO}/releases/${draft.id}/assets?per_page=100&page=1`,
    );
    for (const asset of assets) {
      github.api("DELETE", `/repos/${REPO}/releases/assets/${asset.id}`);
      console.warn(`[release:draft] Deleted ${asset.name} of the old commit.`);
    }
  }
  const refreshed = patchDraft(github, draft, commit, notes);
  assertReleaseTargetsCommit(refreshed, commit);
  return refreshed;
}

/** @param {{ github?: typeof GITHUB, commit?: string }} [options] */
function ensureDraftRelease({ github = GITHUB, commit } = {}) {
  const notes = releaseNotes();
  assertStableReleaseOverridesAllowed(process.env, VERSION);
  github.assertAuthenticated();
  const releaseCommit = commit ?? currentReleaseCommit();
  const draft = inspectReleaseState({ github, commit: releaseCommit });
  if (draft) {
    const refreshed = refreshDraft(github, draft, releaseCommit, notes);
    console.log(
      `[release:draft] Reused draft ${TAG_NAME} (${refreshed.html_url || refreshed.id}).`,
    );
    return refreshed;
  }
  try {
    const created = createDraft(github, releaseCommit, notes);
    assertReleaseTargetsCommit(created, releaseCommit);
    if (!created?.draft || Boolean(created.prerelease) !== IS_PRERELEASE) {
      throw new Error(
        `Created draft ${TAG_NAME} has incorrect draft/prerelease flags.`,
      );
    }
    console.log(
      `[release:draft] Created draft ${TAG_NAME} (${created.html_url || created.id}).`,
    );
    return created;
  } catch (error) {
    // A concurrent release VM may win the create race. Re-fetch and apply the
    // same exact-commit checks rather than blindly uploading to the winner.
    if (error?.statusCode !== 409 && error?.statusCode !== 422) throw error;
    const afterRace = findMatchingReleases(listReleases(github)).filter(
      (release) => release.draft,
    );
    if (afterRace.length !== 1) throw error;
    return refreshDraft(github, afterRace[0], releaseCommit, notes);
  }
}

if (require.main === module) {
  try {
    // Fail before the build and upload if the release key is missing.
    expectedReleaseSigner();
    ensureDraftRelease();
  } catch (error) {
    console.error(
      `[release:draft] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}

module.exports = {
  BETA_VERSION,
  IS_PRERELEASE,
  TAG_NAME,
  assertNoMisnamedVersionDrafts,
  assertReleaseTargetsCommit,
  ensureDraftRelease,
  findMatchingReleases,
  inspectReleaseState,
  isExpectedRelease,
  releaseNotes,
};
