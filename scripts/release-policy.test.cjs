"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  assertStableReleaseOverridesAllowed,
  isStableReleaseVersion,
  newestPublishedBetaAbove,
} = require("./release-policy.cjs");

// Ways newestPublishedBetaAbove could fail, part 1 (selection):
// 1. Returns a beta equal to or below the stable version.
// 2. Returns a draft release, or a release with prerelease=false.
// 3. Returns a stable tag (v0.3.0) as if it were a beta.
// 4. Accepts a malformed tag (beta.01, missing v, vv, short core, bare beta).
// 5. Compares lexicographically (beta.10 loses to beta.9; 0.10.0 loses to 0.9.0).
// 6. Depends on list order instead of picking the highest version.
// 7. Treats a beta equal to the stable core as above it (1.0.0-beta.4 vs 1.0.0).
// 8. Returns the tag with its leading v instead of the bare version.

// Ways newestPublishedBetaAbove could fail, part 2 (robustness):
// 9. Crashes on null or undefined entries instead of skipping them.
// 10. Silently returns null for a non-array response (should fail closed).
// 11. Accepts a malformed or beta stableVersion and compares anyway.
// 12. Sorts or otherwise mutates the caller's releases array.

function releaseFixture(tagName, fields = {}) {
  return { tag_name: tagName, draft: false, prerelease: true, ...fields };
}

test("newest published beta above stable is chosen numerically", () => {
  const releases = [
    releaseFixture("v0.2.0-beta.9"),
    releaseFixture("v0.10.0-beta.1"),
    releaseFixture("v0.2.0-beta.10"),
    releaseFixture("v0.9.0-beta.5"),
  ];
  assert.equal(newestPublishedBetaAbove("0.1.0", releases), "0.10.0-beta.1");
  assert.equal(
    newestPublishedBetaAbove("0.2.0", [
      releaseFixture("v0.2.0-beta.9"),
      releaseFixture("v0.2.0-beta.10"),
    ]),
    null,
  );
  assert.equal(
    newestPublishedBetaAbove("0.1.0", [
      releaseFixture("v0.2.0-beta.10"),
      releaseFixture("v0.2.0-beta.9"),
    ]),
    "0.2.0-beta.10",
  );
});

test("newest published beta above stable returns null when none qualifies", () => {
  assert.equal(
    newestPublishedBetaAbove("1.0.0", [
      releaseFixture("v1.0.0-beta.4"),
      releaseFixture("v0.9.0-beta.5"),
    ]),
    null,
  );
  assert.equal(newestPublishedBetaAbove("1.0.0", []), null);
  assert.equal(
    newestPublishedBetaAbove("1.0.1", [releaseFixture("v1.0.1-beta.1")]),
    null,
  );
});

test("newest published beta above stable skips drafts and non-prereleases", () => {
  assert.equal(
    newestPublishedBetaAbove("0.1.0", [
      releaseFixture("v0.3.0-beta.2", { draft: true }),
      releaseFixture("v0.2.0-beta.1"),
    ]),
    "0.2.0-beta.1",
  );
  assert.equal(
    newestPublishedBetaAbove("0.1.0", [
      releaseFixture("v0.3.0-beta.1", { prerelease: false }),
      releaseFixture("v0.3.0", { prerelease: false }),
    ]),
    null,
  );
});

test("newest published beta above stable ignores stable tags and malformed tags", () => {
  const malformed = [
    "v0.3.0",
    "v0.3.0-beta.01",
    "0.3.0-beta.1",
    "vv0.3.0-beta.1",
    "v0.3-beta.1",
    "v0.3.0-beta",
    " v0.3.0-beta.1",
    "v0.3.0-beta.1-rc",
    "vbeta",
  ];
  assert.equal(
    newestPublishedBetaAbove(
      "0.1.0",
      malformed.map((tag) => releaseFixture(tag)),
    ),
    null,
  );
});

test("newest published beta above stable tolerates null entries", () => {
  assert.equal(
    newestPublishedBetaAbove("0.1.0", [
      null,
      undefined,
      releaseFixture("v0.2.0-beta.1"),
    ]),
    "0.2.0-beta.1",
  );
});

test("newest published beta above stable fails closed on non-array input", () => {
  assert.throws(() => newestPublishedBetaAbove("0.1.0", null), TypeError);
  assert.throws(
    () => newestPublishedBetaAbove("0.1.0", { message: "rate limited" }),
    TypeError,
  );
});

test("newest published beta above stable requires a canonical stable version", () => {
  for (const stable of ["0.1.0-beta.1", "v0.1.0", "", "0.1", undefined]) {
    assert.throws(
      () => newestPublishedBetaAbove(stable, [releaseFixture("v0.2.0-beta.1")]),
      /stable/,
    );
  }
});

test("newest published beta above stable leaves the caller's array untouched", () => {
  const releases = [
    releaseFixture("v0.2.0-beta.1"),
    releaseFixture("v0.3.0-beta.1"),
  ];
  const snapshot = JSON.stringify(releases);
  assert.equal(newestPublishedBetaAbove("0.1.0", releases), "0.3.0-beta.1");
  assert.equal(JSON.stringify(releases), snapshot);
});

test("stable release policy rejects signing/upload/mirror overrides", () => {
  assert.equal(isStableReleaseVersion("0.1.0"), true);
  assert.equal(isStableReleaseVersion("0.1.0-beta.1"), false);
  for (const env of [
    { SKIP_WIN_CODESIGN: "1" },
    { FORCE_UPLOAD: "true" },
    { SKIP_RELEASE_MIRROR: "on" },
    { ALLOW_ASSET_REPLACE: "yes" },
    { SKIP_E2E: "1" },
    { ENFORCE_LINUX_X64_PACKAGE_SET: "0" },
  ]) {
    assert.throws(
      () => assertStableReleaseOverridesAllowed(env, "0.1.0"),
      /Stable release 0\.1\.0 refuses/,
    );
  }
});

test("beta releases retain explicitly supported recovery paths", () => {
  assert.doesNotThrow(() =>
    assertStableReleaseOverridesAllowed(
      { FORCE_UPLOAD: "1", SKIP_WIN_CODESIGN: "1" },
      "0.1.0-beta.1",
    ),
  );
});

test("stable release policy rejects non-canonical GitHub destinations", () => {
  assert.throws(
    () =>
      assertStableReleaseOverridesAllowed(
        { GH_REPO_OWNER: "untrusted-owner" },
        "0.1.0",
      ),
    /GH_REPO_OWNER/,
  );
  assert.doesNotThrow(() =>
    assertStableReleaseOverridesAllowed(
      { GH_REPO_OWNER: "BurntToasters", GH_REPO_NAME: "Arlet" },
      "0.1.0",
    ),
  );
  assert.throws(
    () =>
      assertStableReleaseOverridesAllowed(
        {
          RELEASE_DOWNLOAD_BASE_URL:
            "https://github.com/untrusted/Arlet/releases/download/v0.1.0",
        },
        "0.1.0",
      ),
    /RELEASE_DOWNLOAD_BASE_URL/,
  );
  assert.throws(
    () =>
      assertStableReleaseOverridesAllowed(
        { UPDATER_LIVE_BASE_URL: "https://feeds.example.invalid/latest" },
        "0.1.0",
      ),
    /UPDATER_LIVE_BASE_URL/,
  );
});
