import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  REQUIRED_BETA_MANIFEST_NAMES,
  REQUIRED_MANIFEST_NAMES,
  REQUIRED_STABLE_MANIFEST_NAMES,
  buildManifests,
  normalizeUpdaterSignature as normalizeGeneratedUpdaterSignature,
} from "./generate-updater-manifests.js";
import {
  assertDraftReleaseShape,
  assertManifestAssetReferences,
  draftVerificationDownloadNames,
  requiredDraftManifestNames,
  verifyChecksums,
  verifyDetachedGpgSignature,
  verifyDraftAssetSignatures,
  verifyInstallerAuthenticode,
} from "./verify-release-draft.js";
import {
  assertReleaseTargetsCommit,
  assertBetaFeedNotDowngraded,
  gpgSignInvocation,
  isTransactionalStagingAssetName,
  normalizeUpdaterSignature,
  parseReleaseVersion,
  readBetaManifestVersion,
  replaceReleaseAssetsTransactionally,
  syncBetaManifestsAfterPublish,
  uploadSignedDraft,
  withBetaManifestSyncLock,
} from "./gpg-sign.js";
import { assertStableReleaseOverridesAllowed } from "./release-policy.cjs";
import { validateUpdaterManifest } from "./validate-updater-manifest.js";
import {
  assertManifestReleaseUrls,
  checkLiveFeed,
  collectManifestArtifactRefs,
  requiredLiveTargets,
  verifyLiveArtifacts,
} from "./verify-release-published.js";
import publisher from "./publish-release.cjs";
import draftStep from "./ensure-draft-release.cjs";
import { main as runRelease } from "./run-release.js";
import { releaseSigningKey } from "./release-signer.cjs";

function fixtureSignature(version = "0.1.0") {
  const packet = Buffer.concat([Buffer.from([0x45, 0x64]), Buffer.alloc(72)]);
  const global = Buffer.alloc(64);
  const inner = [
    "untrusted comment: signature",
    packet.toString("base64"),
    version === null
      ? "trusted comment: timestamp:0"
      : `trusted comment: timestamp:0\tfile:setup.exe\tversion:${version}`,
    global.toString("base64"),
  ].join("\n");
  return Buffer.from(inner, "utf8").toString("base64");
}

function installerFixtures(version = "0.1.0") {
  return ["x64", "arm64"].map((arch) => ({
    exe: `Arlet_${version}_${arch}-setup.exe`,
    sig: `${arch}.sig`,
  }));
}

test("live feed expectations contain two stable and four beta endpoints", () => {
  assert.deepEqual(requiredLiveTargets("0.1.0"), [
    "windows-x86_64",
    "windows-aarch64",
    "windows-beta-x86_64",
    "windows-beta-x86_64-nsis",
    "windows-beta-aarch64",
    "windows-beta-aarch64-nsis",
  ]);
  assert.deepEqual(requiredLiveTargets("0.1.0-beta.1"), [
    "windows-beta-x86_64",
    "windows-beta-x86_64-nsis",
    "windows-beta-aarch64",
    "windows-beta-aarch64-nsis",
  ]);
});

test("release channels generate the complete stable/beta Windows matrix", () => {
  const signature = fixtureSignature();
  const manifests = buildManifests(installerFixtures(), {
    version: "0.1.0",
    tag: "v0.1.0",
    notes: "notes",
    pubDate: "2026-09-13T00:00:00.000Z",
    readSig: () => signature,
  });
  assert.deepEqual(
    Object.keys(manifests).sort(),
    [...REQUIRED_MANIFEST_NAMES].sort(),
  );
  for (const name of REQUIRED_MANIFEST_NAMES) {
    const manifest = manifests[name];
    assert.equal(validateUpdaterManifest(manifest, name).length, 0);
    assert.equal(manifest.pub_date, "2026-09-13T00:00:00.000Z");
    assert.equal(Object.hasOwn(manifest, "pubdate"), false);
  }
  for (const name of REQUIRED_STABLE_MANIFEST_NAMES) {
    const keys = Object.keys(manifests[name].platforms).sort();
    const arch = name.includes("aarch64") ? "aarch64" : "x86_64";
    assert.deepEqual(keys, [`windows-${arch}`, `windows-${arch}-nsis`].sort());
  }
  for (const name of REQUIRED_BETA_MANIFEST_NAMES) {
    const keys = Object.keys(manifests[name].platforms).sort();
    const arch = name.includes("aarch64") ? "aarch64" : "x86_64";
    const expectedKeys = name.endsWith("-nsis.json")
      ? [`windows-beta-${arch}-nsis`]
      : [`windows-beta-${arch}`, `windows-beta-${arch}-nsis`].sort();
    assert.deepEqual(keys, expectedKeys);
  }
  assert.doesNotThrow(() =>
    assertManifestReleaseUrls(
      manifests["latest-windows-beta-x86_64.json"],
      "latest-windows-beta-x86_64.json",
      "0.1.0",
    ),
  );
  assert.throws(
    () =>
      assertManifestReleaseUrls(
        manifests["latest-windows-beta-x86_64.json"],
        "latest-windows-beta-x86_64.json",
        "0.2.0",
      ),
    /must reference release v0\.2\.0/,
  );
});

test("manifest generation normalizes raw minisign sidecars", () => {
  const signature = fixtureSignature();
  const rawEnvelope = Buffer.from(signature, "base64").toString("utf8");
  const manifests = buildManifests(installerFixtures(), {
    version: "0.1.0",
    tag: "v0.1.0",
    notes: "notes",
    readSig: () => rawEnvelope,
    pubDate: "2026-09-13T00:00:00.000Z",
  });
  assert.equal(
    manifests["latest-windows-x86_64.json"].platforms["windows-x86_64"]
      .signature,
    signature,
  );
  assert.equal(normalizeGeneratedUpdaterSignature(rawEnvelope), signature);
});

test("manifest validation rejects obsolete pubdate and malformed feed targets", () => {
  const signature = fixtureSignature();
  const base = {
    version: "0.1.0",
    notes: "notes",
    pub_date: "2026-09-13T00:00:00.000Z",
    platforms: {
      "windows-x86_64": {
        url: "https://github.com/BurntToasters/Arlet/releases/download/v0.1.0/Arlet-Windows-x64.exe",
        signature,
      },
      "windows-x86_64-nsis": {
        url: "https://github.com/BurntToasters/Arlet/releases/download/v0.1.0/Arlet-Windows-x64.exe",
        signature,
      },
    },
  };
  assert.deepEqual(
    validateUpdaterManifest(base, "latest-windows-x86_64.json"),
    [],
  );
  assert.ok(
    validateUpdaterManifest(
      { ...base, pubdate: base.pub_date },
      "latest-windows-x86_64.json",
    ).some((error) => error.includes("obsolete")),
  );
  assert.ok(
    validateUpdaterManifest(
      {
        ...base,
        platforms: {
          ...base.platforms,
          linux: base.platforms["windows-x86_64"],
        },
      },
      "latest-windows-x86_64.json",
    ).some((error) => error.includes("unexpected")),
  );
});

test("manifest target bindings reject cross-architecture and unexpected installers", () => {
  const signature = fixtureSignature();
  const base = {
    version: "0.1.0",
    pub_date: "2026-09-13T00:00:00.000Z",
    notes: "notes",
    platforms: {
      "windows-x86_64": {
        url: "https://github.com/BurntToasters/Arlet/releases/download/v0.1.0/Arlet-Windows-arm64.exe",
        signature,
      },
      "windows-x86_64-nsis": {
        url: "https://github.com/BurntToasters/Arlet/releases/download/v0.1.0/Arlet-Windows-arm64.exe",
        signature,
      },
    },
  };
  assert.ok(
    validateUpdaterManifest(base, "latest-windows-x86_64.json").some((error) =>
      error.includes("must reference Arlet-Windows-x64.exe"),
    ),
  );
  assert.throws(
    () =>
      assertManifestAssetReferences(
        base,
        "latest-windows-x86_64.json",
        ["Arlet-Windows-arm64.exe", "Arlet-Windows-arm64.exe.sig"],
        {
          tag: "v0.1.0",
          signatures: new Map([["Arlet-Windows-arm64.exe", signature]]),
        },
      ),
    /must reference Arlet-Windows-x64.exe/,
  );
  assert.throws(
    () =>
      collectManifestArtifactRefs([
        {
          ...base,
          platforms: Object.fromEntries(
            Object.entries(base.platforms).map(([target, entry]) => [
              target,
              {
                ...entry,
                url: entry.url.replace(
                  "Arlet-Windows-arm64.exe",
                  "Arlet-Windows-x86.exe",
                ),
              },
            ]),
          ),
        },
      ]),
    /must reference Arlet-Windows-x64.exe/,
  );
});

test("draft verification download plan contains each path once for sidecar reuse", () => {
  const installers = ["Arlet-Windows-x64.exe", "Arlet-Windows-arm64.exe"];
  const plan = draftVerificationDownloadNames({
    installers,
    manifests: [...REQUIRED_MANIFEST_NAMES],
  });
  assert.equal(new Set(plan).size, plan.length);
  for (const installer of installers) {
    assert.equal(plan.filter((name) => name === `${installer}.sig`).length, 1);
  }
  assert.ok(plan.includes("SHA256SUMS.asc"));
});

test("beta feed versions are read strictly and never downgraded", () => {
  const name = "latest-windows-beta-x86_64.json";
  const manifest = betaManifests("0.1.0-beta.9")[name];
  assert.equal(
    readBetaManifestVersion(name, JSON.stringify(manifest)),
    "0.1.0-beta.9",
  );
  assert.throws(
    () => readBetaManifestVersion(name, "not json"),
    /not valid JSON/,
  );
  assert.throws(
    () => readBetaManifestVersion(name, { ...manifest, version: "not-semver" }),
    /is invalid/,
  );
  assert.equal(parseReleaseVersion("0.1.0-beta.2").beta, 2);
  assert.doesNotThrow(() =>
    assertBetaFeedNotDowngraded("0.1.0-beta.10", ["0.1.0-beta.9"]),
  );
  assert.doesNotThrow(() =>
    assertBetaFeedNotDowngraded("0.1.0-beta.9", ["0.1.0-beta.9"]),
  );
  assert.throws(
    () =>
      assertBetaFeedNotDowngraded("0.1.0-beta.9", [
        "0.1.0-beta.8",
        "0.1.0-beta.10",
      ]),
    /older than 0\.1\.0-beta\.10/,
  );
  assert.throws(
    () => assertBetaFeedNotDowngraded("0.1.0-beta.9", []),
    /cannot rule out a downgrade/,
  );
});

test("draft gate requires both installers, sidecars, and all feed manifests", () => {
  const installers = ["Arlet-Windows-x64.exe", "Arlet-Windows-arm64.exe"];
  const assets = [
    ...installers,
    ...installers.flatMap((name) => [
      `${name}.sig`,
      `${name}.asc`,
      `${name}.sig.asc`,
    ]),
    "SHA256SUMS",
    "SHA256SUMS.asc",
    ...REQUIRED_MANIFEST_NAMES,
    ...REQUIRED_MANIFEST_NAMES.map((name) => `${name}.asc`),
  ];
  const result = assertDraftReleaseShape({
    release: {
      draft: true,
      prerelease: false,
      tag_name: "v0.1.0",
      target_commitish: "abc",
    },
    assetNames: assets,
    version: "0.1.0",
  });
  assert.deepEqual(result.manifests, requiredDraftManifestNames());
  assert.throws(
    () =>
      assertDraftReleaseShape({
        release: { draft: true, prerelease: false, tag_name: "v0.1.0" },
        assetNames: assets.filter(
          (name) => name !== "latest-windows-beta-x86_64.json",
        ),
        version: "0.1.0",
      }),
    /missing updater manifests/,
  );
  assert.throws(
    () =>
      assertDraftReleaseShape({
        release: { draft: true, prerelease: false, tag_name: "v0.1.0" },
        assetNames: [...assets, "unexpected-release.bin"],
        version: "0.1.0",
      }),
    /unknown release asset/,
  );
});

test("beta synchronization helpers use Arlet staging names and commit fence", () => {
  assert.equal(
    isTransactionalStagingAssetName("arlet-pending-token-feed.json"),
    true,
  );
  assert.equal(
    isTransactionalStagingAssetName("arlet-previous-token-feed.json"),
    true,
  );
  assert.equal(
    isTransactionalStagingAssetName("latest-windows-beta-x86_64.json"),
    false,
  );
  assert.equal(normalizeUpdaterSignature("abc\n"), "abc");
  assert.throws(
    () =>
      assertReleaseTargetsCommit({ target_commitish: "old" }, "new", {
        force: false,
      }),
    /Refusing to upload stale artifacts/,
  );
  assert.doesNotThrow(() =>
    assertReleaseTargetsCommit({ target_commitish: "old" }, "new", {
      force: true,
      log: { warn() {} },
    }),
  );
});

test("draft manifest references require matching artifact and updater sidecar", () => {
  const signature = fixtureSignature();
  const manifest = {
    version: "0.1.0",
    pub_date: "2026-09-13T00:00:00.000Z",
    notes: "notes",
    platforms: {
      "windows-x86_64": {
        url: "https://github.com/BurntToasters/Arlet/releases/download/v0.1.0/Arlet-Windows-x64.exe",
        signature,
      },
      "windows-x86_64-nsis": {
        url: "https://github.com/BurntToasters/Arlet/releases/download/v0.1.0/Arlet-Windows-x64.exe",
        signature,
      },
    },
  };
  assert.doesNotThrow(() =>
    assertManifestAssetReferences(
      manifest,
      "latest-windows-x86_64.json",
      ["Arlet-Windows-x64.exe", "Arlet-Windows-x64.exe.sig"],
      {
        tag: "v0.1.0",
        signatures: new Map([["Arlet-Windows-x64.exe", signature]]),
      },
    ),
  );
  assert.throws(
    () =>
      assertManifestAssetReferences(
        manifest,
        "latest-windows-x86_64.json",
        ["Arlet-Windows-x64.exe"],
        { tag: "v0.1.0" },
      ),
    /missing updater sidecar/,
  );
});

test("transactional GitHub replacement rolls back every swapped asset", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-release-transaction-test-"),
  );
  try {
    const first = path.join(directory, "first.json");
    const second = path.join(directory, "second.json");
    fs.writeFileSync(first, "new first");
    fs.writeFileSync(second, "new second");
    const assets = [
      { id: 1, name: "first.json" },
      { id: 2, name: "second.json" },
    ];
    const calls = [];
    let nextId = 10;
    let failRenameId = null;
    const listAssets = () => assets.map((asset) => ({ ...asset }));
    const upload = async (_release, stagedPath) => {
      const uploaded = { id: nextId++, name: path.basename(stagedPath) };
      assets.push(uploaded);
      if (uploaded.name.endsWith("second.json")) failRenameId = uploaded.id;
      calls.push(["upload", uploaded.name]);
      return uploaded;
    };
    const rename = async (id, name) => {
      calls.push(["rename", id, name]);
      if (id === failRenameId && name === "second.json") {
        throw new Error("simulated rename conflict");
      }
      const asset = assets.find((candidate) => candidate.id === id);
      if (!asset) throw new Error(`missing asset ${id}`);
      asset.name = name;
      return asset;
    };
    const remove = async (id) => {
      calls.push(["delete", id]);
      const index = assets.findIndex((candidate) => candidate.id === id);
      if (index >= 0) assets.splice(index, 1);
    };

    await assert.rejects(
      replaceReleaseAssetsTransactionally({ id: 7 }, [first, second], {
        listAssets,
        upload,
        rename,
        remove,
      }),
      /simulated rename conflict/,
    );
    assert.deepEqual(
      assets.sort((left, right) => left.id - right.id),
      [
        { id: 1, name: "first.json" },
        { id: 2, name: "second.json" },
      ],
    );
    assert.ok(calls.some(([kind]) => kind === "delete"));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("transactional replacement keeps committed live names when cleanup loses the lock", async () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-release-transaction-commit-test-"),
  );
  try {
    const first = path.join(directory, "first.json");
    const second = path.join(directory, "second.json");
    fs.writeFileSync(first, "new first");
    fs.writeFileSync(second, "new second");
    const assets = [
      { id: 1, name: "first.json" },
      { id: 2, name: "second.json" },
    ];
    let nextId = 10;
    let lockLost = false;
    const listAssets = () => assets.map((asset) => ({ ...asset }));
    const upload = async (_release, stagedPath) => {
      const uploaded = { id: nextId++, name: path.basename(stagedPath) };
      assets.push(uploaded);
      return uploaded;
    };
    const rename = async (id, name) => {
      const asset = assets.find((candidate) => candidate.id === id);
      if (!asset) throw new Error(`missing asset ${id}`);
      asset.name = name;
      return asset;
    };
    const remove = async (id) => {
      if (id === 1) {
        lockLost = true;
        throw new Error("lock lost during committed cleanup");
      }
      const index = assets.findIndex((candidate) => candidate.id === id);
      if (index >= 0) assets.splice(index, 1);
    };

    await replaceReleaseAssetsTransactionally({ id: 7 }, [first, second], {
      listAssets,
      upload,
      rename,
      remove,
    });
    assert.equal(lockLost, true);
    assert.deepEqual(
      assets
        .filter(
          (asset) =>
            asset.name === "first.json" || asset.name === "second.json",
        )
        .sort((left, right) => left.id - right.id)
        .map((asset) => asset.name),
      ["first.json", "second.json"],
    );
    assert.ok(
      assets.some(
        (asset) => asset.id === 1 && asset.name.startsWith("arlet-previous-"),
      ),
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("beta manifest lock retries conflicts and releases only its own lock", async () => {
  const lock = { id: 20, name: "arlet-beta-manifest-sync-lock" };
  const assets = [];
  let attempts = 0;
  const upload = async (_release, lockPath) => {
    attempts += 1;
    if (attempts === 1) {
      const error = new Error("HTTP 409");
      error.statusCode = 409;
      throw error;
    }
    assets.push(lock);
    assert.match(path.basename(lockPath), /^arlet-beta-manifest-sync-lock$/);
    return lock;
  };
  await withBetaManifestSyncLock(
    { id: 9 },
    async ({ assertStillHeld }) => {
      await assertStillHeld();
      return "ok";
    },
    {
      listAssets: () => assets,
      upload,
      remove: async (id) => {
        const index = assets.findIndex((asset) => asset.id === id);
        if (index >= 0) assets.splice(index, 1);
      },
      retries: 2,
      delayMs: 0,
    },
  );
  assert.equal(attempts, 2);
  assert.deepEqual(assets, []);
});

test("beta manifest lock refuses to remove a lock stolen during an operation", async () => {
  const own = { id: 30, name: "arlet-beta-manifest-sync-lock" };
  const stolen = { id: 31, name: "arlet-beta-manifest-sync-lock" };
  const assets = [];
  await assert.rejects(
    withBetaManifestSyncLock(
      { id: 9 },
      async () => {
        assets.splice(0, assets.length, stolen);
        throw new Error("operation failed");
      },
      {
        listAssets: () => assets,
        upload: async () => {
          assets.push(own);
          return own;
        },
        remove: async (id) => {
          const index = assets.findIndex((asset) => asset.id === id);
          if (index >= 0) assets.splice(index, 1);
        },
        retries: 1,
        delayMs: 0,
      },
    ),
    /operation failed/,
  );
  assert.deepEqual(assets, [stolen]);
});

test("checksum validation requires exact entries and GPG verifier fails closed", () => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-checksum-test-"),
  );
  try {
    const file = path.join(directory, "artifact.exe");
    fs.writeFileSync(file, "artifact");
    const digest = crypto.createHash("sha256").update("artifact").digest("hex");
    const downloaded = new Map([["artifact.exe", file]]);
    assert.doesNotThrow(() =>
      verifyChecksums(`${digest}  artifact.exe\n`, downloaded, [
        "artifact.exe",
      ]),
    );
    assert.throws(
      () =>
        verifyChecksums(
          `${digest}  artifact.exe\n${digest}  artifact.exe\n`,
          downloaded,
          ["artifact.exe"],
        ),
      /duplicate entry/,
    );
    assert.throws(
      () =>
        verifyChecksums(`${digest}  artifact.exe\n`, downloaded, [
          "artifact.exe",
          "artifact.exe",
        ]),
      /duplicate intended artifacts/,
    );
    assert.throws(
      () =>
        verifyChecksums(`${digest}  unknown.exe\n`, downloaded, [
          "artifact.exe",
        ]),
      /unknown artifact/,
    );
    assert.throws(
      () => verifyChecksums("", downloaded, ["artifact.exe"]),
      /empty/,
    );
    assert.throws(
      () =>
        verifyChecksums(`${digest}  artifact.exe\n\n`, downloaded, [
          "artifact.exe",
        ]),
      /empty entry/,
    );
    assert.throws(
      () =>
        verifyDetachedGpgSignature("missing.asc", file, {
          runner: () => ({ status: 2, stderr: "bad signature" }),
        }),
      /missing\.asc GPG signature verification failed/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("stable release policy remains enforced by direct release helpers", () => {
  assert.throws(
    () => assertStableReleaseOverridesAllowed({ FORCE_UPLOAD: "1" }, "0.1.0"),
    /FORCE_UPLOAD/,
  );
});

// Failure mode: GPG_PASSPHRASE on the gpg command line is readable by any
// local process through the process list.
test("gpg signing passes the passphrase on stdin, never in argv", () => {
  const withPassphrase = gpgSignInvocation(
    "release/Arlet.exe",
    "KEY123",
    "correct horse battery staple",
  );
  assert.equal(
    withPassphrase.args.some((arg) => arg.includes("correct horse")),
    false,
  );
  assert.ok(withPassphrase.args.includes("--passphrase-fd"));
  assert.equal(withPassphrase.options.input, "correct horse battery staple\n");
  assert.equal(withPassphrase.options.stdio[0], "pipe");

  const agentOnly = gpgSignInvocation("release/Arlet.exe", "KEY123", "");
  assert.equal(agentOnly.args.includes("--passphrase-fd"), false);
  assert.equal(agentOnly.options.input, undefined);
});

// Publish, beta feed sync, and verification gates, against an in-memory GitHub.

// Failure modes, publishing and the feed:
// - the beta feed is touched before GitHub reports the beta as published, or
//   signing a draft touches it at all
// - a rerun after a lost publish response or a failed sync says "fix the draft"
//   instead of finishing the sync, or syncs a tag that is not at HEAD
// - a connection lost at any rename of the feed swap leaves a feed that the
//   recovery command cannot repair, or repairs it with an older beta
// - a failing lock cleanup hides the error that mattered, and a stale lock is
//   reported without saying which asset to delete
// - a stable publish goes out while the newer-beta list cannot be read, exits 0
//   when the later check fails, or is older than the current latest stable
// - assets replaced during verification are published anyway

// Failure modes, the verification gates and signing:
// - verifying a stable release fails because a newer beta shares file names
// - the scheduled feed check misses a missing, unparseable, mixed, unreachable
//   or too-old feed, needs a key, or depends on this checkout's version
// - an unsigned or wrongly signed installer passes the draft gate, a skip
//   switch left in .env turns the check off, or a stable accepts unsigned ones
// - an updater signature without a version, or for another version, is shipped
// - a per-file .asc is wrong or from another key and only its presence counts
// - signing needs GPG_KEY_ID although the release fingerprint is set

const COMMIT = "a".repeat(40);
const REPO_API = "/repos/BurntToasters/Arlet";
const LOCK_NAME = "arlet-beta-manifest-sync-lock";
const OLD_BETA = "0.2.0-beta.1";
const NEW_BETA = "0.2.0-beta.2";

function manifestsFor(version) {
  return buildManifests(installerFixtures(version), {
    version,
    tag: `v${version}`,
    notes: "notes",
    pubDate: "2026-09-13T00:00:00.000Z",
    readSig: () => fixtureSignature(version),
  });
}

function betaManifests(version) {
  const all = manifestsFor(version);
  return Object.fromEntries(
    REQUIRED_BETA_MANIFEST_NAMES.map((name) => [name, all[name]]),
  );
}

function httpError(status, message = `HTTP ${status}`) {
  const error = new Error(message);
  error.statusCode = status;
  return error;
}

/** Releases, assets and tags held in memory; every client call is logged. */
function fakeGitHub(releases) {
  let nextAssetId = 100;
  const state = {
    releases,
    tags: {},
    calls: [],
    offline: false,
    renames: 0,
    cutAtRename: 0,
    // (method, path) => a response or a thrown error that replaces the default
    intercept: null,
  };
  const byId = (id) => releases.find((release) => release.id === Number(id));
  const assetOwner = (id) =>
    releases.find((release) => release.assets.some((a) => a.id === Number(id)));
  const copy = (release) => ({
    ...release,
    assets: release.assets.map(({ content: _content, ...asset }) => asset),
  });
  const addAsset = (release, name, content) => {
    if (release.assets.some((asset) => asset.name === name)) {
      throw httpError(422, `HTTP 422 ${name} already exists`);
    }
    const asset = { id: nextAssetId++, name, content: String(content) };
    release.assets.push(asset);
    return { id: asset.id, name };
  };
  const connected = (label) => {
    if (state.offline) throw new Error(`connection lost (${label})`);
  };
  const route = (method, route_, body) => {
    let match;
    if ((match = /^\/releases\/tags\/(.+)$/.exec(route_))) {
      const tag = decodeURIComponent(match[1]);
      const release = releases.find((r) => r.tag_name === tag && !r.draft);
      if (!release) throw httpError(404);
      return copy(release);
    }
    if ((match = /^\/releases\?per_page=100(?:&page=(\d+))?$/.exec(route_))) {
      return Number(match[1] || 1) === 1 ? releases.map(copy) : [];
    }
    if (route_ === "/releases/latest") {
      const stable = releases.filter((r) => !r.draft && !r.prerelease).at(-1);
      if (!stable) throw httpError(404);
      return copy(stable);
    }
    if ((match = /^\/git\/ref\/tags\/(.+)$/.exec(route_))) {
      const sha = state.tags[decodeURIComponent(match[1])];
      if (!sha) throw httpError(404);
      return { object: { type: "commit", sha } };
    }
    if ((match = /^\/releases\/(\d+)\/assets\?.*page=(\d+)$/.exec(route_))) {
      return match[2] === "1" ? copy(byId(match[1])).assets : [];
    }
    if ((match = /^\/releases\/assets\/(\d+)$/.exec(route_))) {
      const release = assetOwner(match[1]);
      if (!release) throw httpError(404);
      const asset = release.assets.find((a) => a.id === Number(match[1]));
      if (method === "DELETE") {
        release.assets.splice(release.assets.indexOf(asset), 1);
        return {};
      }
      if (release.assets.some((a) => a !== asset && a.name === body.name)) {
        throw httpError(422, `HTTP 422 ${body.name} already exists`);
      }
      asset.name = body.name;
      return { id: asset.id, name: asset.name };
    }
    if ((match = /^\/releases\/(\d+)$/.exec(route_)) && method === "PATCH") {
      const release = byId(match[1]);
      Object.assign(release, body, { published_at: "2026-09-13T00:00:00Z" });
      state.tags[release.tag_name] = body.target_commitish;
      return copy(release);
    }
    throw new Error(`unexpected GitHub call ${method} ${route_}`);
  };
  const client = {
    assertAuthenticated() {},
    api(method, endpoint, body) {
      const path_ = endpoint.replace(REPO_API, "");
      const isRename =
        method === "PATCH" && path_.startsWith("/releases/assets/");
      if (isRename && (state.renames += 1) === state.cutAtRename) {
        state.offline = true;
      }
      connected(`${method} ${path_}`);
      state.calls.push(`${method} ${path_}`);
      const replaced = state.intercept?.(method, path_, body);
      return replaced === undefined ? route(method, path_, body) : replaced;
    },
    apiToFile(_method, endpoint, destination) {
      const id = Number(endpoint.split("/").at(-1));
      connected(`download ${id}`);
      const asset = assetOwner(id)?.assets.find((a) => a.id === id);
      if (!asset) throw httpError(404);
      fs.writeFileSync(destination, asset.content, { flag: "wx" });
    },
    upload(uploadUrl, filePath) {
      const release = byId(String(uploadUrl).split(":")[1]);
      const name = path.basename(filePath);
      connected(`upload ${name}`);
      state.calls.push(`upload ${release.id} ${name}`);
      return addAsset(release, name, fs.readFileSync(filePath, "utf8"));
    },
  };
  state.client = client;
  state.add = (releaseId, name, content) =>
    addAsset(byId(releaseId), name, content);
  return state;
}

function releaseFixture(id, version, { draft = false, files = {} } = {}) {
  const release = {
    id,
    tag_name: `v${version}`,
    name: version,
    draft,
    prerelease: version.includes("-beta."),
    published_at: draft ? null : "2026-09-01T00:00:00Z",
    target_commitish: COMMIT,
    upload_url: `upload:${id}`,
    assets: [],
  };
  let assetId = id * 1000;
  for (const [name, content] of Object.entries(files)) {
    release.assets.push({ id: assetId++, name, content });
  }
  return release;
}

function jsonFiles(manifests) {
  return Object.fromEntries(
    Object.entries(manifests).map(([name, body]) => [
      name,
      JSON.stringify(body),
    ]),
  );
}

/** A latest stable release (id 1) plus the beta under test (id 2). */
function betaWorld({ draft = false, version = NEW_BETA } = {}) {
  const files = jsonFiles(manifestsFor(version));
  for (const arch of ["x64", "arm64"]) {
    files[`Arlet-Windows-${arch}.exe`] = "installer";
    files[`Arlet-Windows-${arch}.exe.sig`] = fixtureSignature(version);
  }
  const github = fakeGitHub([
    releaseFixture(1, "0.1.0", {
      files: jsonFiles(betaManifests(OLD_BETA)),
    }),
    releaseFixture(2, version, { draft, files }),
  ]);
  if (!draft) github.tags[`v${version}`] = COMMIT;
  return github;
}

/** Version of each live beta manifest name on the latest stable release. */
function liveBetaVersions(github) {
  const assets = github.releases[0].assets;
  return REQUIRED_BETA_MANIFEST_NAMES.map((name) => {
    const asset = assets.find((candidate) => candidate.name === name);
    return asset ? JSON.parse(asset.content).version : null;
  });
}

const quickLock = { retries: 1, delayMs: 0 };
const PUBLISH_ENV = {
  GPG_RELEASE_FINGERPRINT: "A".repeat(40),
  AZURE_ARTIFACT_SIGNING_PUBLISHER: "Publisher",
  AZURE_ARTIFACT_SIGNING_PUBLISHER_DN: "CN=Publisher",
};

function syncBeta(github, version = NEW_BETA) {
  return syncBetaManifestsAfterPublish({
    github: github.client,
    version,
    commit: COMMIT,
    verifySignatures: () => true,
    lock: quickLock,
  });
}

function publish(github, { version = NEW_BETA, ...overrides } = {}) {
  const events = [];
  const run = publisher.main({
    github: github.client,
    version,
    env: PUBLISH_ENV,
    currentCommit: () => COMMIT,
    assertTreeClean: () => {},
    verifyE2eReport: () => {
      events.push("e2e");
      return { reportPath: "report.json" };
    },
    verifyDraft: (options) => {
      events.push(`draft unsigned=${options.allowUnsignedBeta}`);
      github.calls.push("verify draft");
    },
    sync: { verifySignatures: () => true, lock: quickLock },
    ...overrides,
  });
  return { run, events };
}

const publishCall = "PATCH /releases/2";
const allAt = (version) => REQUIRED_BETA_MANIFEST_NAMES.map(() => version);
const touchesLiveFeed = (call) =>
  call.startsWith("upload 1 ") ||
  call.startsWith("PATCH /releases/assets/") ||
  call.startsWith("DELETE ");

test("publish syncs the beta feed only after GitHub reports it published", async () => {
  const github = betaWorld({ draft: true });
  const { run, events } = publish(github, { allowUnsignedBeta: true });
  await run;
  assert.deepEqual(events, ["e2e", "draft unsigned=true"]);
  const published = github.calls.indexOf(publishCall);
  assert.ok(published > github.calls.indexOf("verify draft"));
  assert.ok(published < github.calls.findIndex(touchesLiveFeed));
  assert.deepEqual(liveBetaVersions(github), allAt(NEW_BETA));
  assert.deepEqual(
    github.releases[0].assets.map((asset) => asset.name).sort(),
    [...REQUIRED_BETA_MANIFEST_NAMES].sort(),
  );
});

test("publish leaves the feed alone unless GitHub confirms the publish", async () => {
  const github = betaWorld({ draft: true });
  github.intercept = (method, route) =>
    method === "PATCH" && route === "/releases/2"
      ? { tag_name: `v${NEW_BETA}`, draft: true, prerelease: true }
      : undefined;
  await assert.rejects(publish(github).run, /invalid published release/);
  assert.equal(github.calls.filter(touchesLiveFeed).length, 0);
});

test("publish refuses assets that changed while they were verified", async () => {
  const github = betaWorld({ draft: true });
  const { run } = publish(github, {
    verifyDraft: () => github.add(2, "late-upload.bin", "x"),
  });
  await assert.rejects(run, /assets changed during verification/);
  assert.ok(!github.calls.includes(publishCall));
});

test("publish rerun on a published beta goes straight to the feed sync", async () => {
  const github = betaWorld();
  const { run, events } = publish(github);
  await run;
  assert.deepEqual(events, []);
  assert.ok(!github.calls.includes(publishCall));
  assert.deepEqual(liveBetaVersions(github), allAt(NEW_BETA));
});

test("publish rerun refuses a published beta whose tag is not at HEAD", async () => {
  const github = betaWorld();
  github.tags[`v${NEW_BETA}`] = "b".repeat(40);
  await assert.rejects(publish(github).run, /not HEAD/);
  assert.equal(github.calls.filter(touchesLiveFeed).length, 0);
});

test("publish says to retry the sync when the sync fails", async () => {
  const github = betaWorld({ draft: true });
  github.intercept = (_method, route) => {
    if (route === "/releases/latest") throw httpError(500);
  };
  await assert.rejects(
    publish(github).run,
    /Published v0\.2\.0-beta\.2.*release:sync-beta-manifests/,
  );
});

test("an interrupted feed swap is repaired by the recovery command", async () => {
  // Four manifests, two renames each.
  for (let cut = 1; cut <= 8; cut += 1) {
    const github = betaWorld();
    github.cutAtRename = cut;
    // The swap's own error survives the failing cleanup calls.
    await assert.rejects(syncBeta(github), /^Error: connection lost \(PATCH/);
    github.offline = false;

    const lock = github.releases[0].assets.find((a) => a.name === LOCK_NAME);
    assert.ok(lock, "the lock cannot be removed while offline");
    await assert.rejects(syncBeta(github), (error) => {
      assert.ok(
        error.message.includes(
          `gh api --method DELETE ${REPO_API.slice(1)}/releases/assets/${lock.id}`,
        ),
        error.message,
      );
      assert.ok(error.message.includes(LOCK_NAME));
      assert.ok(error.message.includes("v0.1.0"));
      return true;
    });
    github.client.api("DELETE", `${REPO_API}/releases/assets/${lock.id}`);

    await syncBeta(github);
    assert.deepEqual(liveBetaVersions(github), allAt(NEW_BETA), `cut ${cut}`);
    assert.deepEqual(
      github.releases[0].assets.map((asset) => asset.name).sort(),
      [...REQUIRED_BETA_MANIFEST_NAMES].sort(),
      `cut ${cut}`,
    );
  }
});

test("repair never downgrades a missing or mixed live feed", async () => {
  const [first, second] = REQUIRED_BETA_MANIFEST_NAMES;
  const newer = betaManifests("0.2.0-beta.3");

  const mixed = betaWorld();
  mixed.releases[0].assets.find((a) => a.name === first).content =
    JSON.stringify(newer[first]);
  await assert.rejects(syncBeta(mixed), /older than 0\.2\.0-beta\.3/);
  assert.equal(
    mixed.calls.filter((c) => c.startsWith("PATCH /releases/assets/")).length,
    0,
  );

  const missing = betaWorld();
  const asset = missing.releases[0].assets.find((a) => a.name === second);
  asset.name = `arlet-previous-0123abcd-${second}`;
  asset.content = JSON.stringify(newer[second]);
  await assert.rejects(syncBeta(missing), /older than 0\.2\.0-beta\.3/);

  const empty = betaWorld();
  empty.releases[0].assets = [];
  await assert.rejects(syncBeta(empty), /cannot rule out a downgrade/);

  const damaged = betaWorld();
  damaged.releases[0].assets.find((a) => a.name === first).content = "{";
  await assert.rejects(syncBeta(damaged), /not valid JSON/);
});

function stableWorld({ version = "0.2.0", latest = "0.1.0", beta } = {}) {
  const releases = [
    releaseFixture(1, latest),
    releaseFixture(2, version, { draft: true }),
  ];
  if (beta) releases.push(releaseFixture(3, beta));
  return fakeGitHub(releases);
}

test("stable publish stops when the newer-beta list cannot be read", async () => {
  const github = stableWorld();
  github.intercept = (_method, route) => {
    if (route === "/releases?per_page=100") throw httpError(502);
  };
  await assert.rejects(
    publish(github, { version: "0.2.0" }).run,
    /newer beta.*not publishing/i,
  );
  assert.ok(!github.calls.includes(publishCall));
});

test("stable publish exits non-zero when the later beta check fails", async () => {
  const github = stableWorld();
  github.intercept = (_method, route) => {
    if (
      route === "/releases?per_page=100" &&
      github.calls.includes(publishCall)
    ) {
      throw httpError(502);
    }
  };
  await assert.rejects(
    publish(github, { version: "0.2.0" }).run,
    /Published v0\.2\.0.*newer beta/,
  );
  assert.equal(github.releases[1].draft, false);
});

test("stable publish names a newer beta, again on a rerun", async () => {
  const github = stableWorld({ beta: "0.3.0-beta.1" });
  await assert.rejects(
    publish(github, { version: "0.2.0" }).run,
    /beta v0\.3\.0-beta\.1 is newer/,
  );
  const again = publish(github, { version: "0.2.0" });
  await assert.rejects(again.run, /beta v0\.3\.0-beta\.1 is newer/);
  assert.deepEqual(again.events, []);
  assert.equal(github.calls.filter((call) => call === publishCall).length, 1);
});

test("publish refuses a stable that is not above the latest stable", async () => {
  for (const latest of ["0.2.1", "0.10.0"]) {
    const github = stableWorld({ latest });
    await assert.rejects(
      publish(github, { version: "0.2.0" }).run,
      /latest stable is v/,
    );
    assert.ok(!github.calls.includes(publishCall));
  }

  const unreadable = stableWorld();
  unreadable.intercept = (_method, route) => {
    if (route === "/releases/latest") throw httpError(500);
  };
  await assert.rejects(
    publish(unreadable, { version: "0.2.0" }).run,
    /latest stable.*not publishing/i,
  );
  assert.ok(!unreadable.calls.includes(publishCall));

  const first = stableWorld();
  first.releases.shift();
  await publish(first, { version: "0.2.0" }).run;
  assert.ok(first.calls.includes(publishCall));
});

test("signing a draft never touches the live feed", async () => {
  const github = betaWorld({ draft: true });
  github.releases[1].assets = [];
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "arlet-draft-upload-test-"),
  );
  try {
    const file = path.join(directory, REQUIRED_BETA_MANIFEST_NAMES[0]);
    fs.writeFileSync(file, "{}");
    await uploadSignedDraft({
      github: github.client,
      version: NEW_BETA,
      commit: COMMIT,
      prepare: () => [file],
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  assert.ok(!github.calls.includes("GET /releases/latest"));
  assert.equal(github.calls.filter(touchesLiveFeed).length, 0);
  assert.equal(github.releases[1].assets.length, 1);
});

// Ways publish could fail on a missing machine setting: it runs the E2E check and the
// downloads first; an accepted unsigned beta still demands the publisher names; a
// stable gets away without them by passing that flag.
test("publish refuses missing signing settings before any verification", async () => {
  for (const name of Object.keys(PUBLISH_ENV)) {
    const github = betaWorld({ draft: true });
    const attempt = publish(github, {
      env: { ...PUBLISH_ENV, [name]: "" },
    });
    await assert.rejects(attempt.run, /GPG_RELEASE_FINGERPRINT|AZURE_ARTIFACT/);
    assert.deepEqual(attempt.events, [], name);
    assert.ok(!github.calls.includes("verify draft"), name);
  }
  const { GPG_RELEASE_FINGERPRINT } = PUBLISH_ENV;
  const unsigned = publish(betaWorld({ draft: true }), {
    env: { GPG_RELEASE_FINGERPRINT },
    allowUnsignedBeta: true,
  });
  await unsigned.run;
  const stable = publish(stableWorld(), {
    version: "0.2.0",
    env: { GPG_RELEASE_FINGERPRINT },
    allowUnsignedBeta: true,
  });
  await assert.rejects(stable.run, /AZURE_ARTIFACT/);
});

// Ways the draft step could ship another commit's files or lose good ones:
// - a reused draft moved to HEAD keeps the old installers;
// - a draft that already targets HEAD loses its files on a resume;
// - the draft is retargeted although deleting an old file failed;
// - without FORCE_UPLOAD a draft at another commit is changed at all;
// - the read-only check writes, or passes a published version, two drafts, a
//   mistagged draft, or a draft at another commit.
const DRAFT_VERSION = draftStep.TAG_NAME.slice(1);
const OTHER_COMMIT = "f".repeat(40);
const DRAFT_FILES = { "Arlet-Windows-x64.exe": "old", SHA256SUMS: "old" };

function draftWorld(t, { force = false, ...fields } = {}) {
  const release = releaseFixture(2, DRAFT_VERSION, {
    draft: true,
    files: DRAFT_FILES,
  });
  Object.assign(release, fields);
  const previous = process.env.FORCE_UPLOAD;
  process.env.FORCE_UPLOAD = force ? "1" : "";
  t.after(() => {
    if (previous === undefined) delete process.env.FORCE_UPLOAD;
    else process.env.FORCE_UPLOAD = previous;
  });
  return fakeGitHub([release]);
}

const ensureDraft = (github) =>
  draftStep.ensureDraftRelease({ github: github.client, commit: COMMIT });
const writes = (github) =>
  github.calls.filter((call) => !call.startsWith("GET "));

test("a draft moved to a new commit loses the old commit's files first", (t) => {
  const github = draftWorld(t, { force: true, target_commitish: OTHER_COMMIT });
  ensureDraft(github);
  assert.deepEqual(writes(github), [
    "DELETE /releases/assets/2000",
    "DELETE /releases/assets/2001",
    "PATCH /releases/2",
  ]);
  assert.deepEqual(github.releases[0].assets, []);
  assert.equal(github.releases[0].target_commitish, COMMIT);
});

test("a failed delete leaves the draft on its old commit", (t) => {
  const github = draftWorld(t, { force: true, target_commitish: OTHER_COMMIT });
  github.intercept = (method) => {
    if (method === "DELETE") throw httpError(502);
  };
  assert.throws(() => ensureDraft(github), /502/);
  assert.equal(github.releases[0].target_commitish, OTHER_COMMIT);
});

test("a draft at HEAD keeps its files", (t) => {
  const github = draftWorld(t, { force: true });
  ensureDraft(github);
  assert.deepEqual(writes(github), ["PATCH /releases/2"]);
  assert.equal(github.releases[0].assets.length, 2);
});

test("a draft at another commit is left alone without FORCE_UPLOAD", (t) => {
  const github = draftWorld(t, { target_commitish: OTHER_COMMIT });
  assert.throws(() => ensureDraft(github), /Delete the stale draft/);
  assert.deepEqual(writes(github), []);
});

test("the early draft check refuses what the draft step would, and only reads", (t) => {
  const check = (github) =>
    draftStep.inspectReleaseState({ github: github.client, commit: COMMIT });
  const cases = [
    [{ target_commitish: OTHER_COMMIT }, /targets f{40}/],
    [{ draft: false }, /already exists as published/],
    [{ tag_name: "v0.0.1" }, /wrong tag/],
  ];
  for (const [fields, pattern] of cases) {
    const github = draftWorld(t, fields);
    assert.throws(() => check(github), pattern);
    assert.deepEqual(writes(github), []);
  }
  const twice = draftWorld(t);
  twice.releases.push({ ...twice.releases[0], id: 3 });
  assert.throws(() => check(twice), /Multiple draft releases/);
  const fine = draftWorld(t);
  assert.equal(check(fine).id, 2);
  assert.deepEqual(writes(fine), []);
});

// Ways a draft upload could still cost both builds: one dropped connection ends the
// run; it retries without end; a half-uploaded asset from the failed try blocks the
// next one.
async function uploadWithFailures(failures, { partial = false } = {}) {
  const github = betaWorld({ draft: true });
  github.releases[1].assets = [];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-retry-"));
  const file = path.join(directory, "SHA256SUMS");
  fs.writeFileSync(file, "sums");
  const upload = github.client.upload;
  let attempts = 0;
  github.client.upload = (url, filePath) => {
    attempts += 1;
    if (attempts <= failures) {
      if (partial && attempts === 1) github.add(2, "SHA256SUMS", "half");
      throw httpError(502);
    }
    return upload(url, filePath);
  };
  try {
    await uploadSignedDraft({
      github: github.client,
      version: NEW_BETA,
      commit: COMMIT,
      prepare: () => [file],
      retryDelayMs: 0,
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  return { attempts, assets: github.releases[1].assets };
}

test("a draft upload is retried a limited number of times", async () => {
  assert.equal((await uploadWithFailures(2)).attempts, 3);
  await assert.rejects(uploadWithFailures(3), /HTTP 502/);
  const { assets } = await uploadWithFailures(1, { partial: true });
  assert.deepEqual(
    assets.map((asset) => asset.content),
    ["sums"],
  );
});

// Ways --skip-check could still fail late: the preflight does not see the override,
// so a stable is refused only after the full quality gate.
test("run-release shows --skip-check to the preflight and the continue step", () => {
  const overrides = {};
  runRelease(["win", "--skip-check"], (script, _args, env = {}) => {
    overrides[script] = env.FORCE_UPLOAD ?? "";
  });
  assert.deepEqual(overrides, {
    "prerelease:prepare": "1",
    "workspace:bootstrap": "",
    "test:all": "",
    "dist:clean-release-artifacts": "",
    "release:win:continue": "1",
  });
});

/** A live CDN and release host: URL suffix to body, anything else is 404. */
function liveHost({ stable = "9.1.0", beta = "9.2.0-beta.1" } = {}) {
  const files = new Map();
  const stableFeed = manifestsFor(stable);
  const betaFeed = manifestsFor(beta);
  for (const name of REQUIRED_STABLE_MANIFEST_NAMES) {
    files.set(name, JSON.stringify(stableFeed[name]));
  }
  for (const name of REQUIRED_BETA_MANIFEST_NAMES) {
    files.set(name, JSON.stringify(betaFeed[name]));
  }
  for (const version of [stable, beta]) {
    for (const arch of ["x64", "arm64"]) {
      const base = `v${version}/Arlet-Windows-${arch}.exe`;
      files.set(base, `installer ${version} ${arch}`);
      files.set(`${base}.sig`, fixtureSignature(version));
    }
  }
  files.set(
    "min-version.json",
    JSON.stringify({
      issuedAt: 1_700_000_000,
      stable: "0.0.0",
      beta: "0.0.0",
      signature: fixtureSignature(),
    }),
  );
  const fetchFn = async (url) => {
    const [parent, name] = String(url).split("/").slice(-2);
    const body = files.get(`${parent}/${name}`) ?? files.get(name);
    return new Response(body ?? "missing", {
      status: body === undefined ? 404 : 200,
    });
  };
  const floor = (stableFloor, betaFloor) =>
    files.set(
      "min-version.json",
      JSON.stringify({
        ...JSON.parse(files.get("min-version.json")),
        stable: stableFloor,
        beta: betaFloor,
      }),
    );
  return { files, fetchFn, floor };
}

async function liveProblems(mutate = () => {}) {
  const host = liveHost();
  mutate(host);
  return (await checkLiveFeed({ fetchFn: host.fetchFn })).problems;
}

test("scheduled live-feed check passes on a healthy feed", async () => {
  assert.deepEqual(await liveProblems(), []);
  assert.deepEqual(
    await liveProblems(({ floor }) => floor("9.1.0", "9.2.0-beta.1")),
    [],
  );
});

test("scheduled live-feed check reports each kind of damage", async () => {
  const [first, second] = REQUIRED_BETA_MANIFEST_NAMES;
  const expectProblem = async (pattern, mutate) => {
    const problems = await liveProblems(mutate);
    assert.ok(
      problems.some((problem) => pattern.test(problem)),
      `${pattern}: ${problems.join(" | ")}`,
    );
    assert.ok(problems.every((problem) => !problem.includes("\n")));
  };
  await expectProblem(/latest-windows-aarch64\.json.*HTTP 404/, ({ files }) =>
    files.delete("latest-windows-aarch64.json"),
  );
  await expectProblem(new RegExp(`${first}.*not valid JSON`), ({ files }) =>
    files.set(first, "<html>"),
  );
  await expectProblem(/beta feed.*disagree/, ({ files }) =>
    files.set(second, JSON.stringify(manifestsFor("9.2.0-beta.2")[second])),
  );
  await expectProblem(/Arlet-Windows-arm64\.exe.*HTTP 404/, ({ files }) =>
    files.delete("v9.1.0/Arlet-Windows-arm64.exe"),
  );
  await expectProblem(
    /latest-windows-x86_64\.json.*below the minimum/,
    ({ floor }) => floor("9.1.1", "0.0.0"),
  );
  await expectProblem(new RegExp(`${first}.*below the minimum`), ({ floor }) =>
    floor("0.0.0", "9.2.0-beta.2"),
  );
  await expectProblem(/min-version\.json.*HTTP 404/, ({ files }) =>
    files.delete("min-version.json"),
  );
  await expectProblem(/stable feed.*beta version/, ({ files }) => {
    for (const name of REQUIRED_STABLE_MANIFEST_NAMES) {
      files.set(name, JSON.stringify(manifestsFor("9.2.0-beta.1")[name]));
    }
  });
});

test("a stable release verifies while a newer beta is on the feed", async () => {
  const host = liveHost({ stable: "0.5.0", beta: "0.5.1-beta.1" });
  const bodies = [
    ...REQUIRED_STABLE_MANIFEST_NAMES,
    ...REQUIRED_BETA_MANIFEST_NAMES,
  ].map((name) => host.files.get(name));
  const verified = [];
  await verifyLiveArtifacts(bodies, {
    fetchFn: host.fetchFn,
    verifySignatures: ({ byName }) => {
      verified.push(
        [...byName.values()].map((file) => fs.readFileSync(file, "utf8")),
      );
    },
  });
  assert.deepEqual(verified, [
    ["installer 0.5.0 x64", "installer 0.5.0 arm64"],
    ["installer 0.5.1-beta.1 x64", "installer 0.5.1-beta.1 arm64"],
  ]);
});

test("draft gate requires a signed version matching the manifest", () => {
  const name = "latest-windows-x86_64.json";
  const check = (signedVersion) => {
    const manifest = manifestsFor("0.1.0")[name];
    for (const entry of Object.values(manifest.platforms)) {
      entry.signature = fixtureSignature(signedVersion);
    }
    return () =>
      assertManifestAssetReferences(
        manifest,
        name,
        ["Arlet-Windows-x64.exe", "Arlet-Windows-x64.exe.sig"],
        { tag: "v0.1.0" },
      );
  };
  assert.doesNotThrow(check("0.1.0"));
  assert.throws(check(null), /carries no version/);
  assert.throws(check("0.0.9"), /signed for version 0\.0\.9/);
});

test("draft gate checks Authenticode and ignores a leftover skip switch", () => {
  const calls = [];
  const runner =
    (status) =>
    (command, args, { env }) => {
      calls.push({ command, args, env });
      return { status };
    };
  const env = { Skip_Win_Codesign: "1", SKIP_WIN_CODESIGN: "1", KEEP: "yes" };
  const check = (version, options = {}) =>
    verifyInstallerAuthenticode("downloads", {
      version,
      env,
      runner: runner(options.status ?? 0),
      allowUnsignedBeta: options.allow,
    });

  check("0.1.0");
  const [call] = calls;
  assert.equal(call.command, "powershell");
  assert.ok(
    call.args.some((arg) => arg.endsWith("verify-windows-authenticode.ps1")),
  );
  assert.equal(
    call.args[call.args.indexOf("-TargetReleaseDir") + 1],
    "downloads",
  );
  assert.ok(!call.args.includes("-AllowUnsigned"));
  assert.deepEqual(call.env, { KEEP: "yes" });

  assert.throws(() => check("0.1.0", { status: 1 }), /Authenticode/);
  assert.throws(
    () => check("0.1.0-beta.1", { status: 1 }),
    /--allow-unsigned-beta/,
  );
  check("0.1.0-beta.1", { allow: true });
  assert.ok(calls.at(-1).args.includes("-AllowUnsigned"));
  const before = calls.length;
  assert.throws(() => check("0.1.0", { allow: true }), /only .* beta/);
  assert.equal(calls.length, before);
});

test("draft gate verifies every per-file signature against the release key", () => {
  const installers = ["Arlet-Windows-x64.exe", "Arlet-Windows-arm64.exe"];
  const shape = { installers, manifests: [...REQUIRED_MANIFEST_NAMES] };
  const signed = [
    ...installers,
    ...installers.map((name) => `${name}.sig`),
    ...REQUIRED_MANIFEST_NAMES,
  ];
  const plan = draftVerificationDownloadNames(shape);
  for (const name of signed) assert.ok(plan.includes(`${name}.asc`), name);

  const key = "A".repeat(40);
  const seen = [];
  const gpg =
    (failing, fingerprint = key) =>
    (_command, args) => {
      const [signature, data] = args.slice(-2).map((p) => path.basename(p));
      seen.push(data);
      assert.equal(signature, `${data}.asc`);
      return signature === failing
        ? { status: 1, stderr: "BAD signature" }
        : { status: 0, stdout: `[GNUPG:] VALIDSIG ${fingerprint} x\n` };
    };
  verifyDraftAssetSignatures("downloads", shape, {
    runner: gpg(null),
    signer: key,
  });
  assert.deepEqual(seen.sort(), [...signed].sort());
  assert.throws(
    () =>
      verifyDraftAssetSignatures("downloads", shape, {
        runner: gpg("Arlet-Windows-arm64.exe.sig.asc"),
        signer: key,
      }),
    /Arlet-Windows-arm64\.exe\.sig\.asc GPG signature verification failed/,
  );
  assert.throws(
    () =>
      verifyDraftAssetSignatures("downloads", shape, {
        runner: gpg(null, "B".repeat(40)),
        signer: key,
      }),
    /not signed by the release key/,
  );
});

test("signing falls back to the release fingerprint without GPG_KEY_ID", () => {
  const fingerprint = "C".repeat(40);
  assert.equal(
    releaseSigningKey({ GPG_RELEASE_FINGERPRINT: fingerprint }),
    fingerprint,
  );
  assert.equal(
    releaseSigningKey({
      GPG_KEY_ID: " release@example.invalid ",
      GPG_RELEASE_FINGERPRINT: fingerprint,
    }),
    "release@example.invalid",
  );
  assert.throws(() => releaseSigningKey({}), /GPG_RELEASE_FINGERPRINT/);
});
