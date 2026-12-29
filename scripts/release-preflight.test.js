import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertNoTrackedSecrets,
  checkGpgSigning,
  checkLiveMusicKitToken,
  missingReleaseSettings,
  MUSICKIT_TOKEN_LIVE_MIN_DAYS,
  MUSICKIT_TOKEN_PUBLIC_URL,
} from "./release-preflight.js";
import { safeChildEnv } from "./safe-child-env.cjs";

const DAY = 86_400;
const NOW = 1_800_000_000;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function b64json(value) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function fakeToken({ days = 180, exp, origin, alg = "ES256" } = {}) {
  const claims = { iss: "ABCDE12345", iat: NOW, exp: exp ?? NOW + days * DAY };
  if (origin !== undefined) claims.origin = origin;
  return `${b64json({ alg, kid: "KEYID12345" })}.${b64json(claims)}.c2lnbmF0dXJl`;
}

const FAKE_SIGNATURE = Buffer.from(
  "untrusted comment: signature from minisign secret key\nRUQfixture\ntrusted comment: timestamp:1\tfile:token\nAAAA\n",
).toString("base64");

function hostedBytes(overrides = {}) {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      token: fakeToken({ days: 120 }),
      signature: FAKE_SIGNATURE,
      ...overrides,
    }),
  );
}

// Serves the hosted file and a fake Apple catalog answer; records URLs.
function liveFetch({
  bytes,
  apple = 200,
  unreachable = false,
  status = 200,
} = {}) {
  const requests = [];
  const fetchFn = async (url) => {
    requests.push(url);
    if (url.startsWith("https://api.music.apple.com/")) {
      return new Response("{}", { status: apple });
    }
    if (url !== MUSICKIT_TOKEN_PUBLIC_URL) throw new Error(`unexpected ${url}`);
    if (unreachable) throw new TypeError("fetch failed");
    if (bytes === null) return new Response("", { status: 404 });
    return new Response(bytes, { status });
  };
  return { fetchFn, requests };
}

// Failure modes for the release live check, written before the implementation.
// - Live file missing, unreachable, oversized, malformed, version 2, or with extra keys: fail.
// - Origin-scoped, non-ES256, or Apple-rejected token: fail, and the token never appears in errors.

// - Exactly 44 days left fails and exactly 45 passes (the weekly canary threshold).
// - The live file's signature is verified over prefix plus token; a failing verifier fails the check.

test("live check passes at exactly 45 days and fails at 44", async () => {
  const pass = liveFetch({
    bytes: hostedBytes({ token: fakeToken({ days: 45 }) }),
  });
  const live = await checkLiveMusicKitToken({
    fetchFn: pass.fetchFn,
    nowSeconds: NOW,
  });
  assert.equal(live.daysLeft, 45);
  assert.equal(MUSICKIT_TOKEN_LIVE_MIN_DAYS, 45);
  assert.deepEqual(pass.requests, [
    MUSICKIT_TOKEN_PUBLIC_URL,
    "https://api.music.apple.com/v1/catalog/us/search?term=hello&types=songs&limit=1",
  ]);

  const fail = liveFetch({
    bytes: hostedBytes({ token: fakeToken({ days: 44 }) }),
  });
  await assert.rejects(
    checkLiveMusicKitToken({ fetchFn: fail.fetchFn, nowSeconds: NOW }),
    /expires in 44 day/,
  );
});

test("live check refuses every malformed or unusable hosted file", async () => {
  const cases = {
    missing: { bytes: null },
    unreachable: { unreachable: true },
    oversized: {
      bytes: hostedBytes({ signature: "x".repeat(1100) }),
      pattern: /1 KB/,
    },
    "not JSON": { bytes: Buffer.from("{nope") },
    "wrong version": { bytes: hostedBytes({ version: 2 }), pattern: /version/ },
    "extra key": {
      bytes: Buffer.from(
        JSON.stringify({
          version: 1,
          token: fakeToken({ days: 120 }),
          signature: FAKE_SIGNATURE,
          extra: true,
        }),
      ),
      pattern: /keys/,
    },
    "origin claim": {
      bytes: hostedBytes({
        token: fakeToken({ origin: ["http://tauri.localhost"] }),
      }),
      pattern: /origin/,
    },
    "not ES256": {
      bytes: hostedBytes({ token: fakeToken({ alg: "HS256" }) }),
      pattern: /ES256/,
    },
    "Apple rejects it": {
      bytes: hostedBytes(),
      apple: 401,
      pattern: /HTTP 401/,
    },
  };
  for (const [label, { pattern = /./, ...options }] of Object.entries(cases)) {
    const token = fakeToken({ days: 120 });
    const { fetchFn } = liveFetch(options);
    await assert.rejects(
      checkLiveMusicKitToken({ fetchFn, nowSeconds: NOW }),
      (error) => {
        assert.match(error.message, pattern, label);
        assert.equal(error.message.includes(token), false, label);
        return true;
      },
      label,
    );
  }
});

test("live check verifies the signature over prefix plus token", async () => {
  const token = fakeToken({ days: 120 });
  const { fetchFn } = liveFetch({ bytes: hostedBytes({ token }) });
  const seen = [];
  const live = await checkLiveMusicKitToken({
    fetchFn,
    nowSeconds: NOW,
    verifySignature: (args) => seen.push(args),
  });
  assert.equal(live.daysLeft, 120);
  assert.equal(seen.length, 1);
  assert.equal(
    seen[0].payload.toString("utf8"),
    `arlet-musickit-developer-token-v1\n${token}`,
  );
  assert.equal(seen[0].signature, FAKE_SIGNATURE);
});

test("a failing signature verifier fails the live check", async () => {
  const { fetchFn } = liveFetch({ bytes: hostedBytes() });
  await assert.rejects(
    checkLiveMusicKitToken({
      fetchFn,
      nowSeconds: NOW,
      verifySignature: () => {
        throw new Error("Updater signature verification failed.");
      },
    }),
    /signature verification failed/,
  );
});

test("the canary runs the hosted check weekly without a release-age gate", () => {
  const workflow = read(".github/workflows/musickit-canary.yml");
  assert.match(workflow, /hosted-token:/);
  assert.match(workflow, /run: npm run token:check/);
  assert.match(workflow, /token:publish/);
  assert.doesNotMatch(workflow, /MAX_RELEASE_AGE_DAYS/);
  assert.doesNotMatch(workflow, /releases\/latest/);
});

test("ci has no embedded-token skip switch", () => {
  assert.doesNotMatch(
    read(".github/workflows/ci.yml"),
    /ARLET_SKIP_MUSICKIT_TOKEN/,
  );
});

// Ways a child environment could leak or break:
// - a release secret survives, including under another letter case (Windows ignores case);
// - a setting the child needs (PATH, Spaces bucket, plain flags) is dropped;
// - the caller's environment is mutated, so later signing steps lose their key.
const RELEASE_SECRETS = [
  "TAURI_SIGNING_PRIVATE_KEY",
  "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
  "TAURI_SIGNING_PRIVATE_KEY_PATH",
  "GPG_PASSPHRASE",
  "ARLET_TOKEN_SPACES_KEY",
  "ARLET_TOKEN_SPACES_SECRET",
  "AZURE_CLIENT_SECRET",
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
  "APPLE_PASSWORD",
  "MUSICKIT_P8_PATH",
  "MUSICKIT_KEY_ID",
  "MUSICKIT_DEVELOPER_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "gpg_passphrase",
  "Azure_Client_Secret",
];

test("child environment drops every release secret and keeps the rest", () => {
  const env = {
    PATH: "bin",
    ARLET_TOKEN_SPACES_BUCKET: "bucket",
    SKIP_WIN_CODESIGN: "1",
    ...Object.fromEntries(RELEASE_SECRETS.map((name) => [name, "secret"])),
  };
  const before = { ...env };
  assert.deepEqual(safeChildEnv(env), {
    PATH: "bin",
    ARLET_TOKEN_SPACES_BUCKET: "bucket",
    SKIP_WIN_CODESIGN: "1",
  });
  assert.deepEqual(env, before);
});

// Ways the tracked-secret scan could fail:
// - a private key already committed passes because nothing is staged;
// - a committed .env file (root or nested, any suffix) passes, or .env.example is refused;
// - the matched key or the file's values reach the error message;
// - git cannot run (not a repository) and the scan passes anyway.
const PEM_HEADER = ["-----BEGIN", "EC PRIVATE KEY-----"].join(" ");

function trackedRepo(t, files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-scan-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd: directory, stdio: "ignore" });
  git("init", "-q");
  for (const [name, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), contents);
    git("add", "-f", name);
  }
  return directory;
}

test("tracked-secret scan accepts a clean tree with .env.example", (t) => {
  const directory = trackedRepo(t, {
    ".env.example": "GPG_PASSPHRASE=\n",
    "notes.txt": "Never commit a private key.\n",
  });
  assert.doesNotThrow(() => assertNoTrackedSecrets(directory));
});

test("tracked-secret scan names committed keys and .env files, not values", (t) => {
  const directory = trackedRepo(t, {
    "docs/sample.txt": `${PEM_HEADER}\nSECRETBODY\n`,
    ".env": "GPG_PASSPHRASE=SECRETVALUE\n",
    "tools/.env.production": "TOKEN=SECRETVALUE\n",
  });
  assert.throws(
    () => assertNoTrackedSecrets(directory),
    (error) => {
      for (const name of ["docs/sample.txt", ".env", "tools/.env.production"]) {
        assert.ok(error.message.includes(name), name);
      }
      assert.doesNotMatch(error.message, /SECRET(?:BODY|VALUE)|BEGIN/);
      return true;
    },
  );
});

test("tracked-secret scan fails closed outside a repository", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "arlet-norepo-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.throws(() => assertNoTrackedSecrets(directory), /git/);
});

// Ways the settings check could fail, letting a build start that cannot finish:
// - only the first missing name is reported;
// - a blank value counts as set, or a fingerprint alone is rejected;
// - AZURE_* are demanded when signing is skipped, or skipped by any value other than 1;
// - a stable without AFTER_PACK_LOC passes, or a beta is made to set it;
// - a failing `gh auth status` passes, or hides the other missing names.
const AZURE_NAMES = [
  "AZURE_CLIENT_ID",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_SECRET",
  "AZURE_ARTIFACT_SIGNING_ENDPOINT",
  "AZURE_ARTIFACT_SIGNING_ACCOUNT",
  "AZURE_ARTIFACT_SIGNING_PROFILE",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER",
  "AZURE_ARTIFACT_SIGNING_PUBLISHER_DN",
];
const COMPLETE_SETTINGS = {
  GPG_KEY_ID: "0123456789ABCDEF",
  TAURI_SIGNING_PRIVATE_KEY: "key",
  AFTER_PACK_LOC: path.join(os.tmpdir(), "arlet-archive"),
  ...Object.fromEntries(AZURE_NAMES.map((name) => [name, "value"])),
};
const signedIn = () => {};
const missingFor = (env, version = "1.0.0", assertGitHubAuth = signedIn) =>
  missingReleaseSettings({ env, version, assertGitHubAuth }).join("\n");

test("release settings are all reported at once", () => {
  const report = missingFor({ GPG_KEY_ID: "  " }, "1.0.0", () => {
    throw new Error("not logged in");
  });
  for (const name of [
    "GPG_KEY_ID",
    "GPG_RELEASE_FINGERPRINT",
    "TAURI_SIGNING_PRIVATE_KEY",
    "AFTER_PACK_LOC",
    "gh auth status",
    ...AZURE_NAMES,
  ]) {
    assert.ok(report.includes(name), name);
  }
  assert.equal(missingFor(COMPLETE_SETTINGS), "");
});

test("release settings follow the fingerprint, signing and channel rules", () => {
  const { GPG_KEY_ID, ...withoutKeyId } = COMPLETE_SETTINGS;
  assert.equal(
    missingFor({ ...withoutKeyId, GPG_RELEASE_FINGERPRINT: GPG_KEY_ID }),
    "",
  );
  const unsigned = {
    GPG_KEY_ID,
    TAURI_SIGNING_PRIVATE_KEY: "key",
    SKIP_WIN_CODESIGN: "1",
  };
  assert.equal(missingFor(unsigned, "1.0.0-beta.1"), "");
  assert.match(
    missingFor({ ...unsigned, SKIP_WIN_CODESIGN: "true" }, "1.0.0-beta.1"),
    /AZURE_CLIENT_ID/,
  );
  assert.match(missingFor(unsigned, "1.0.0"), /AFTER_PACK_LOC/);
});

// Ways a setting that is present but unusable could still start a build:
// - an email or short id as GPG_KEY_ID passes although the draft step refuses it;
// - a stable accepts a relative archive folder, or one inside the repository;
// - a key or passphrase that cannot sign, or signs as another key, passes;
// - the signing probe leaves its temporary files behind.
test("release settings refuse values that a later step rejects", () => {
  const badKey = {
    ...COMPLETE_SETTINGS,
    GPG_KEY_ID: "release@example.invalid",
  };
  assert.match(missingFor(badKey), /full fingerprint/);
  for (const AFTER_PACK_LOC of ["archive", path.join(root, "archive"), root]) {
    assert.match(
      missingFor({ ...COMPLETE_SETTINGS, AFTER_PACK_LOC }),
      /AFTER_PACK_LOC.*outside the repository/,
      AFTER_PACK_LOC,
    );
  }
  // A beta does not mirror, so its folder is not checked.
  assert.equal(
    missingFor(
      { ...COMPLETE_SETTINGS, AFTER_PACK_LOC: "archive" },
      "1.0.0-beta.1",
    ),
    "",
  );
});

function gpgRunner({ signStatus = 0, fingerprint = "A".repeat(40) } = {}) {
  const calls = [];
  const runner = (command, args) => {
    calls.push({ command, args });
    if (args.includes("--verify")) {
      return {
        status: 0,
        stdout: `[GNUPG:] VALIDSIG ${fingerprint} 2026-01-01 1 0 4 0 22 10 00 ${fingerprint}\n`,
        stderr: "",
      };
    }
    fs.writeFileSync(args[args.indexOf("--output") + 1], "signature");
    return { status: signStatus };
  };
  return { calls, runner };
}

test("the signing probe signs, checks the signer, and cleans up", async () => {
  const env = { GPG_RELEASE_FINGERPRINT: "A".repeat(40) };
  const good = gpgRunner();
  await checkGpgSigning({ env, runner: good.runner });
  assert.equal(good.calls.length, 2);
  const signed = good.calls[0].args.at(-1);
  assert.equal(fs.existsSync(path.dirname(signed)), false);
  for (const [options, pattern] of [
    [{ signStatus: 2 }, /gpg cannot sign/],
    [{ fingerprint: "B".repeat(40) }, /not signed by the release key/],
  ]) {
    const bad = gpgRunner(options);
    await assert.rejects(checkGpgSigning({ env, runner: bad.runner }), pattern);
    assert.equal(fs.existsSync(path.dirname(bad.calls[0].args.at(-1))), false);
  }
});

// The app verifies the hosted token exactly as stored, so padding must not be trimmed away.
test("live check rejects a token with surrounding whitespace", async () => {
  const token = fakeToken({ days: 120 });
  for (const padded of [` ${token}`, `${token}\n`, `\t${token}\r\n`]) {
    const { fetchFn } = liveFetch({ bytes: hostedBytes({ token: padded }) });
    await assert.rejects(
      checkLiveMusicKitToken({ fetchFn, nowSeconds: NOW }),
      (error) => {
        assert.match(error.message, /whitespace/);
        assert.equal(error.message.includes(token), false);
        return true;
      },
    );
  }
});

test(".env.example documents the publish variables and keeps the debug token", () => {
  const envExample = read(".env.example");
  for (const key of [
    "ARLET_TOKEN_SPACES_KEY=",
    "ARLET_TOKEN_SPACES_SECRET=",
    "ARLET_TOKEN_SPACES_BUCKET=",
    "ARLET_TOKEN_SPACES_REGION=",
    "ARLET_TOKEN_CDN_ID=",
    "MUSICKIT_DEVELOPER_TOKEN=",
  ]) {
    assert.match(envExample, new RegExp(`^${key}`, "mu"), key);
  }
  assert.doesNotMatch(envExample, /ARLET_SKIP_MUSICKIT_TOKEN/);
});
