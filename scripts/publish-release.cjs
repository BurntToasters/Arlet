// Publish the fully verified exact-version draft. The draft verifier runs
// before the final API patch so a partial/mis-tagged release cannot become a
// channel feed. Stable releases remain the GitHub /releases/latest target;
// beta releases keep prerelease=true and sync their beta manifests only after
// GitHub returns the published prerelease. If that final sync fails, rerun this
// script or release:sync-beta-manifests. A stable publish must be newer than the
// current latest stable, and fails (after publishing) if a newer beta still
// needs syncing.

const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const {
  assertGitHubCliAuthenticated,
  githubApi,
  githubApiToFile,
  uploadReleaseAsset,
} = require("./github-cli.cjs");
const {
  assertExistingTagTargetsCommit,
  selectDraftRelease,
} = require("./release-draft-metadata.cjs");
const { expectedReleaseSigner } = require("./release-signer.cjs");
const {
  RELEASE_REPOSITORY,
  assertStableReleaseOverridesAllowed,
  newestPublishedBetaAbove,
} = require("./release-policy.cjs");

// Only a direct run loads .env; importing this module must not.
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
const packageJson = require("../package.json");
const VERSION = String(packageJson.version || "").trim();
const FORCE_UPLOAD = /^(1|true|yes|on)$/i.test(
  String(process.env.FORCE_UPLOAD || "").trim(),
);
const GITHUB = {
  api: githubApi,
  apiToFile: githubApiToFile,
  upload: uploadReleaseAsset,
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

function assertPublicationCheckout(
  assertTreeClean,
  currentCommit,
  expectedCommit,
) {
  assertTreeClean(REPO_ROOT);
  const finalCommit = currentCommit();
  if (finalCommit !== expectedCommit) {
    throw new Error(
      `Release checkout changed from ${expectedCommit} to ${finalCommit}; refusing to publish.`,
    );
  }
}

function assertReleaseTargetsCommit(release, commit, tag = `v${VERSION}`) {
  if (release?.target_commitish === commit) return;
  if (FORCE_UPLOAD) {
    console.warn(
      `[release:publish] WARNING: ${tag} targets ${release?.target_commitish || "an unknown commit"}, not HEAD ${commit}; FORCE_UPLOAD=1 bypassing commit fence.`,
    );
    return;
  }
  throw new Error(
    `Release ${tag} targets ${release?.target_commitish || "an unknown commit"}, not HEAD ${commit}. Refusing to publish stale artifacts.`,
  );
}

// GitHub ignores target_commitish once the tag exists, so the tag itself must
// resolve to HEAD. FORCE_UPLOAD does not bypass this: it only covers drafts.
function assertTagTargetsCommit(github, tag, commit) {
  assertExistingTagTargetsCommit((endpoint) => github.api("GET", endpoint), {
    owner: REPO_OWNER,
    repo: REPO_NAME,
    tag,
    commit,
  });
}

/** The published release or the draft for `tag`. */
function findRelease(github, tag) {
  try {
    return github.api(
      "GET",
      `/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`,
    );
  } catch (error) {
    if (error?.statusCode !== 404) throw error;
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
    const draft = selectDraftRelease(releases, tag);
    if (draft) return draft;
    throw error;
  }
}

function runVerifyDraft({ allowUnsignedBeta }) {
  const result = spawnSync(
    process.execPath,
    [
      path.join(__dirname, "verify-release-draft.js"),
      "--verify-artifacts",
      ...(allowUnsignedBeta ? ["--allow-unsigned-beta"] : []),
    ],
    { stdio: "inherit", cwd: REPO_ROOT },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      "release:verify:draft failed; fix the draft instead of publishing it.",
    );
  }
}

/** Identity of the draft's assets; any upload or replacement changes it. */
function assetSnapshot(release) {
  return JSON.stringify(
    (release?.assets ?? [])
      .map((asset) => [asset.id, asset.name, asset.size, asset.updated_at])
      .sort((left, right) => String(left[1]).localeCompare(String(right[1]))),
  );
}

/**
 * After a stable publish the beta feed points at the stable version. Returns
 * the newest published beta above it (which must be synced again), or null.
 * Throws if the release list cannot be read.
 */
function findNewerBetaNeedingSync(github, version) {
  const releases = github.api("GET", `/repos/${REPO}/releases?per_page=100`);
  return newestPublishedBetaAbove(version, releases);
}

const messageOf = (error) =>
  error instanceof Error ? error.message : String(error);

/**
 * GitHub makes a newly published stable release /releases/latest, so an older
 * or equal one would move every user's update feed backwards.
 */
async function assertAboveLatestStable(github, version) {
  const { compareReleaseVersions } = await import("./gpg-sign.js");
  let latest;
  try {
    latest = github.api("GET", `/repos/${REPO}/releases/latest`);
  } catch (error) {
    // No stable release has been published yet.
    if (error?.statusCode === 404) return;
    throw new Error(
      `Could not read the latest stable release; not publishing v${version}. ${messageOf(error)}`,
      { cause: error },
    );
  }
  const current = /^v(\d+\.\d+\.\d+)$/.exec(String(latest?.tag_name))?.[1];
  if (!current || compareReleaseVersions(version, current) <= 0) {
    throw new Error(
      `The current latest stable is ${latest?.tag_name || "unknown"}; refusing to publish v${version}, which is not provably newer.`,
    );
  }
}

async function syncPublishedBeta({ github, version, commit, sync }) {
  try {
    const { syncBetaManifestsAfterPublish } = await import("./gpg-sign.js");
    await syncBetaManifestsAfterPublish({ ...sync, github, version, commit });
  } catch (error) {
    throw new Error(
      `Published v${version}, but beta manifest synchronization failed. Retry with npm run release:sync-beta-manifests. ${messageOf(error)}`,
      { cause: error },
    );
  }
  console.log(
    "[release:publish] Beta manifests synchronized after the published prerelease was confirmed.",
  );
}

/** `newerBeta` is what was found before publishing, if anything. */
function assertNoBetaNeedsSync(github, version, newerBeta = null) {
  let found;
  try {
    found = findNewerBetaNeedingSync(github, version);
  } catch (error) {
    throw new Error(
      `Published v${version}, but could not check for a newer beta. ${
        newerBeta
          ? `Beta v${newerBeta} was newer before publishing: check it out and run npm run release:sync-beta-manifests.`
          : "Run npm run release:publish again to repeat the check."
      } ${messageOf(error)}`,
      { cause: error },
    );
  }
  if (found) {
    // The stable release stays published; only this run fails.
    throw new Error(
      `Published v${version}, but beta v${found} is newer and the beta feed now points at ${version}. Check out v${found} and run npm run release:sync-beta-manifests.`,
    );
  }
}

const PUBLISHER_SETTINGS = [
  "AZURE_ARTIFACT_SIGNING_PUBLISHER",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN",
];

/** What draft verification needs on this machine, checked before it starts. */
function assertVerificationSettings(env, { unsigned }) {
  expectedReleaseSigner(env);
  if (unsigned) return;
  const missing = PUBLISHER_SETTINGS.filter(
    (name) => !String(env[name] ?? "").trim(),
  );
  if (missing.length > 0) {
    throw new Error(
      `Set ${missing.join(" and ")} in .env: the installers are checked against them.`,
    );
  }
}

/** Verifies the draft and publishes it; returns only for a confirmed publish. */
async function publishDraft({
  github,
  version,
  commit,
  currentCommit,
  verifyE2eReport,
  assertTreeClean,
  verifyDraft,
  allowUnsignedBeta,
}) {
  const tag = `v${version}`;
  const prerelease = /-beta\.\d+$/.test(version);
  const e2e =
    verifyE2eReport ??
    (await import("./release-e2e-report.js")).verifyReleaseE2eReport;
  const treeClean =
    assertTreeClean ??
    (await import("./release-session.js")).assertReleaseTreeClean;
  const { reportPath } = e2e(REPO_ROOT, {
    commit,
    requireCleanWorktree: true,
  });
  console.log(
    `[release:publish] Verified full desktop E2E report for ${commit.slice(0, 12)}: ${reportPath}`,
  );
  // Taken before verification: the publish below must ship exactly the
  // assets that were verified.
  const verifiedAssets = assetSnapshot(findRelease(github, tag));
  await verifyDraft({ allowUnsignedBeta });
  const draft = findRelease(github, tag);
  if (assetSnapshot(draft) !== verifiedAssets) {
    throw new Error(
      `Draft ${tag} assets changed during verification; re-run npm run release:publish.`,
    );
  }
  if (!draft?.draft) throw new Error(`No draft exists for ${tag}.`);
  if (Boolean(draft.prerelease) !== prerelease) {
    throw new Error(
      `Draft ${tag} prerelease=${draft.prerelease}, expected ${prerelease}; re-run npm run release:draft.`,
    );
  }
  assertReleaseTargetsCommit(draft, commit, tag);
  assertTagTargetsCommit(github, tag, commit);
  let newerBeta = null;
  if (!prerelease) {
    await assertAboveLatestStable(github, version);
    try {
      newerBeta = findNewerBetaNeedingSync(github, version);
    } catch (error) {
      throw new Error(
        `Could not check for a newer beta; not publishing ${tag}. ${messageOf(error)}`,
        { cause: error },
      );
    }
    if (newerBeta) {
      console.warn(
        `[release:publish] Beta v${newerBeta} is newer: its feed will need syncing after this publish.`,
      );
    }
  }
  assertPublicationCheckout(treeClean, currentCommit, commit);
  const published = github.api("PATCH", `/repos/${REPO}/releases/${draft.id}`, {
    tag_name: tag,
    target_commitish: commit,
    draft: false,
    prerelease,
  });
  if (
    published?.tag_name !== tag ||
    published.draft ||
    Boolean(published.prerelease) !== prerelease
  ) {
    throw new Error(`GitHub returned an invalid published release for ${tag}.`);
  }
  console.log(
    `[release:publish] Published ${tag}: ${published.html_url || "ok"}`,
  );
  return { newerBeta };
}

/**
 * @param {{
 *   github?: typeof GITHUB,
 *   version?: string,
 *   env?: Record<string, string | undefined>,
 *   currentCommit?: () => string,
 *   verifyE2eReport?: (...args: any[]) => any,
 *   assertTreeClean?: (root: string) => unknown,
 *   verifyDraft?: (options: { allowUnsignedBeta: boolean }) => unknown,
 *   allowUnsignedBeta?: boolean,
 *   sync?: Record<string, unknown>,
 * }} [options]
 */
async function main({
  github = GITHUB,
  version = VERSION,
  env = process.env,
  currentCommit = currentReleaseCommit,
  verifyE2eReport,
  assertTreeClean,
  verifyDraft = runVerifyDraft,
  allowUnsignedBeta = false,
  sync = {},
} = {}) {
  assertStableReleaseOverridesAllowed(env, version);
  const commit = currentCommit();
  const tag = `v${version}`;
  const prerelease = /-beta\.\d+$/.test(version);
  github.assertAuthenticated();
  const existing = findRelease(github, tag);
  let newerBeta = null;
  if (existing && !existing.draft) {
    // An earlier run published it, so only the step after publishing is left.
    if (Boolean(existing.prerelease) !== prerelease) {
      throw new Error(
        `${tag} is already published with prerelease=${existing.prerelease}, expected ${prerelease}.`,
      );
    }
    assertTagTargetsCommit(github, tag, commit);
    console.log(`[release:publish] ${tag} is already published.`);
  } else {
    assertVerificationSettings(env, {
      unsigned: prerelease && allowUnsignedBeta,
    });
    ({ newerBeta } = await publishDraft({
      github,
      version,
      commit,
      currentCommit,
      verifyE2eReport,
      assertTreeClean,
      verifyDraft,
      allowUnsignedBeta,
    }));
  }
  if (prerelease) {
    await syncPublishedBeta({ github, version, commit, sync });
  } else {
    assertNoBetaNeedsSync(github, version, newerBeta);
  }
  console.log("[release:publish] Run npm run release:verify:published next.");
}

if (require.main === module) {
  main({
    allowUnsignedBeta: process.argv.includes("--allow-unsigned-beta"),
  }).catch((error) => {
    console.error(
      `[release:publish] FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}

module.exports = {
  assertAboveLatestStable,
  assertReleaseTargetsCommit,
  currentReleaseCommit,
  main,
};
