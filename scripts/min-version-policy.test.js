import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildMinimumVersionPayload,
  checkLiveMinimumVersionPolicy,
  fetchLiveMinimumVersionPolicy,
  main,
  MINIMUM_VERSION_PUBLIC_URL,
  signMinimumVersionPolicy,
  validateMinimumVersionPolicy,
  verifyMinimumVersionPolicy,
} from "./min-version-policy.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const signatureEnvelope = Buffer.from(
  [
    "untrusted comment: signature",
    Buffer.from([0x45, 0x64, ...Array(72).fill(0)]).toString("base64"),
    "trusted comment: timestamp:0",
    Buffer.alloc(64).toString("base64"),
  ].join("\n"),
).toString("base64");

function tempDirectory() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "arlet-min-version-test-"));
}

function validPolicy(overrides = {}) {
  return {
    issuedAt: 1_800_000_000,
    stable: "0.0.0",
    beta: "0.5.0-beta.2",
    signature: signatureEnvelope,
    ...overrides,
  };
}

// Failure modes the future-issuedAt guard must catch, written before its tests:
// - a milliseconds timestamp (e.g. 1764547200000) is accepted by validate or sign;
// - a timestamp just over 24 hours ahead of the clock is accepted;
// - a timestamp exactly 24 hours ahead, or any timestamp in the past, is wrongly rejected;
// - the check uses a fixed clock instead of the injectable `now`;
// - sign writes or signs a policy with a far-future issuedAt before refusing;
// - validate accepts a far-future policy file.
const NOW = 1_800_000_000;
const ONE_DAY = 86_400;

test("minimum-version payload uses the fixed signed bytes without a final newline", () => {
  assert.equal(
    buildMinimumVersionPayload({
      issuedAt: 1_800_000_000,
      stable: "1.2.3",
      beta: "1.3.0-beta.4",
    }).toString("utf8"),
    "arlet-minimum-version-v1\n1800000000\n1.2.3\n1.3.0-beta.4",
  );
});

test("minimum-version floors require canonical stable and beta release versions", () => {
  for (const stable of ["01.2.3", "1.2", "1.2.3-beta.1", "1.2.3+build.1"]) {
    assert.throws(
      () =>
        buildMinimumVersionPayload({
          issuedAt: 1,
          stable,
          beta: "1.2.3-beta.1",
        }),
      /stable.*canonical stable semver/i,
    );
  }
  for (const beta of [
    "1.2.3-beta.01",
    "1.2.3-rc.1",
    "v1.2.3",
    "1.2.3+build.1",
  ]) {
    assert.throws(
      () => buildMinimumVersionPayload({ issuedAt: 1, stable: "0.0.0", beta }),
      /beta.*canonical semver/i,
    );
  }
});

test("minimum-version core numbers fit Rust semver's u64 components", () => {
  const max = "18446744073709551615";
  const overflow = "18446744073709551616";
  assert.doesNotThrow(() =>
    buildMinimumVersionPayload({
      issuedAt: 1,
      stable: `${max}.${max}.${max}`,
      beta: `${max}.${max}.${max}-beta.1`,
    }),
  );

  for (const version of [
    `${overflow}.0.0`,
    `0.${overflow}.0`,
    `0.0.${overflow}`,
  ]) {
    assert.throws(
      () =>
        buildMinimumVersionPayload({
          issuedAt: 1,
          stable: version,
          beta: "0.0.0",
        }),
      /u64/i,
    );
    assert.throws(
      () =>
        buildMinimumVersionPayload({
          issuedAt: 1,
          stable: "0.0.0",
          beta: `${version}-beta.1`,
        }),
      /u64/i,
    );
  }
});

test("minimum-version timestamp must be a nonnegative safe integer", () => {
  for (const issuedAt of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1800000000"]) {
    assert.throws(
      () =>
        buildMinimumVersionPayload({
          issuedAt,
          stable: "0.0.0",
          beta: "0.0.0",
        }),
      /issuedAt.*Unix seconds integer/i,
    );
  }
});

test("policy validator rejects malformed envelope fields and signatures", () => {
  for (const policy of [
    validPolicy({ issuedAt: 1.1 }),
    validPolicy({ stable: "1.2.3-beta.1" }),
    validPolicy({ signature: "%%%" }),
    validPolicy({ signature: Buffer.from("not minisign").toString("base64") }),
    { ...validPolicy(), unexpected: true },
    { ...validPolicy(), beta: undefined },
  ]) {
    assert.throws(() => validateMinimumVersionPolicy(policy, { now: NOW }));
  }
  assert.deepEqual(
    validateMinimumVersionPolicy(validPolicy(), { now: NOW }),
    validPolicy(),
  );
});

test("policy validator rejects issuedAt more than 24 hours ahead of the clock", () => {
  for (const issuedAt of [1_764_547_200_000, NOW + ONE_DAY + 1]) {
    assert.throws(
      () =>
        validateMinimumVersionPolicy(validPolicy({ issuedAt }), { now: NOW }),
      /more than 24 hours in the future; use Unix seconds/,
    );
  }
});

test("policy validator accepts issuedAt up to exactly 24 hours ahead and any past time", () => {
  for (const issuedAt of [
    NOW + ONE_DAY,
    NOW,
    NOW - 1,
    NOW - 10 * 365 * ONE_DAY,
  ]) {
    assert.equal(
      validateMinimumVersionPolicy(validPolicy({ issuedAt }), { now: NOW })
        .issuedAt,
      issuedAt,
    );
  }
});

test("policy future check follows the injected clock instead of a fixed time", () => {
  const policy = validPolicy({ issuedAt: NOW });
  assert.throws(
    () => validateMinimumVersionPolicy(policy, { now: NOW - ONE_DAY - 1 }),
    /more than 24 hours in the future/,
  );
  assert.equal(
    validateMinimumVersionPolicy(policy, { now: NOW - ONE_DAY }).issuedAt,
    NOW,
  );
});

test("signer refuses a far-future issuedAt before running the Tauri signer", () => {
  assert.throws(
    () =>
      signMinimumVersionPolicy({
        issuedAt: 1_764_547_200_000,
        stable: "0.0.0",
        beta: "0.0.0",
        now: NOW,
        env: { TAURI_SIGNING_PRIVATE_KEY: "synthetic test key" },
        root,
        runner() {
          assert.fail("signer must not run for a far-future issuedAt");
        },
      }),
    /more than 24 hours in the future; use Unix seconds/,
  );
});

test("sign command refuses a far-future issuedAt and writes no policy file", async () => {
  const directory = tempDirectory();
  try {
    const output = path.join(directory, "policy.json");
    await assert.rejects(
      () =>
        main(
          [
            "sign",
            "--stable",
            "0.0.0",
            "--beta",
            "0.0.0",
            "--issued-at",
            "1764547200000",
            "--output",
            output,
          ],
          { now: NOW },
        ),
      /more than 24 hours in the future/,
    );
    assert.equal(fs.existsSync(output), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("validate command rejects a far-future policy file before verifying it", async () => {
  const directory = tempDirectory();
  try {
    const policyPath = path.join(directory, "policy.json");
    fs.writeFileSync(
      policyPath,
      JSON.stringify(validPolicy({ issuedAt: 1_764_547_200_000 })),
    );
    await assert.rejects(
      () => main(["validate", policyPath], { now: NOW }),
      /more than 24 hours in the future/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("signer passes the exact policy payload to Tauri and captures its signature", () => {
  const directory = tempDirectory();
  const calls = [];
  try {
    const policy = signMinimumVersionPolicy({
      issuedAt: 1_800_000_000,
      stable: "1.2.3",
      beta: "1.3.0-beta.4",
      now: NOW,
      env: {
        TAURI_SIGNING_PRIVATE_KEY: "synthetic test key",
        TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "synthetic test password",
      },
      root,
      tempRoot: directory,
      runner(command, args, options) {
        calls.push({ command, args, options });
        assert.equal(
          fs.readFileSync(args.at(-1), "utf8"),
          "arlet-minimum-version-v1\n1800000000\n1.2.3\n1.3.0-beta.4",
        );
        fs.writeFileSync(`${args.at(-1)}.sig`, signatureEnvelope);
        return { status: 0 };
      },
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].args[1], "signer");
    assert.equal(calls[0].args[2], "sign");
    assert.equal(policy.signature, signatureEnvelope);
    assert.deepEqual(Object.keys(policy), [
      "issuedAt",
      "stable",
      "beta",
      "signature",
    ]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("signer fails closed when the updater private key is missing", () => {
  assert.throws(
    () =>
      signMinimumVersionPolicy({
        issuedAt: 1,
        stable: "0.0.0",
        beta: "0.0.0",
        env: {},
        root,
        runner() {
          assert.fail("signer must not run without a configured key");
        },
      }),
    /TAURI_SIGNING_PRIVATE_KEY/,
  );
});

test("verifier sends the exact signed payload and minisign envelope to Cargo", () => {
  const directory = tempDirectory();
  try {
    const policy = validPolicy();
    let verifiedBytes;
    const result = verifyMinimumVersionPolicy({
      root,
      policy,
      now: NOW,
      tempRoot: directory,
      runner(command, args) {
        assert.equal(command, "cargo");
        verifiedBytes = fs.readFileSync(args.at(-2));
        assert.equal(
          fs.readFileSync(args.at(-1), "utf8"),
          "untrusted comment: signature\n" +
            Buffer.from([0x45, 0x64, ...Array(72).fill(0)]).toString("base64") +
            "\ntrusted comment: timestamp:0\n" +
            Buffer.alloc(64).toString("base64"),
        );
        return { status: 0 };
      },
    });

    assert.equal(result, true);
    assert.equal(
      verifiedBytes.toString("utf8"),
      "arlet-minimum-version-v1\n1800000000\n0.0.0\n0.5.0-beta.2",
    );
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("verifier rejects a cryptographic failure and removes its temporary files", () => {
  const directory = tempDirectory();
  try {
    assert.throws(
      () =>
        verifyMinimumVersionPolicy({
          root,
          policy: validPolicy(),
          now: NOW,
          tempRoot: directory,
          runner: () => ({ status: 1 }),
        }),
      /signature does not verify/i,
    );
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// Failure modes for the live read and `min-version:check`, written before
// fetchLiveMinimumVersionPolicy and checkLiveMinimumVersionPolicy:
// - 404 is reported as "not published", never as a valid policy or a generic error;
// - 403 (an edge refusal) is taken for "not published" and lets a publish skip its checks;
// - an unreachable host or a 500 fails the check;
// - a 200 body that is not JSON, has extra keys, or has a non-canonical floor fails;
// - a far-future issuedAt on the live file fails;
// - a 200 body whose signature does not verify fails, and temp files are removed;
// - the check needs no secrets: only cargo runs (no signer, no doctl, no upload), the
//   child env carries no signing key, and every request is a GET with no-store;
// - the CLI `check-live` resolves on a verified policy and rejects on a 403;
// - verification hands cargo any release secret, not only the signing key.

function liveWorld({
  status = 200,
  body,
  throws = false,
  verifyStatus = 0,
} = {}) {
  const calls = { http: [], runs: [] };
  const fetchFn = async (url, init = {}) => {
    calls.http.push({
      url,
      method: String(init.method ?? "GET").toUpperCase(),
      cache: init.cache,
    });
    if (throws) throw new TypeError("fetch failed");
    return new Response(body ?? "", { status });
  };
  const runner = (cmd, args, opts = {}) => {
    calls.runs.push({ cmd, args, env: opts.env });
    if (cmd !== "cargo") throw new Error(`unexpected command ${cmd}`);
    return { status: verifyStatus };
  };
  return { calls, fetchFn, runner };
}

function checkOptions(world, directory, overrides = {}) {
  return {
    root,
    fetchFn: world.fetchFn,
    runner: world.runner,
    tempRoot: directory,
    env: {},
    now: NOW,
    ...overrides,
  };
}

test("live check reports only 404 as not published and 403 as an error", async () => {
  const directory = tempDirectory();
  try {
    const missing = liveWorld({ status: 404 });
    assert.deepEqual(
      await fetchLiveMinimumVersionPolicy(checkOptions(missing, directory)),
      { published: false, httpStatus: 404 },
    );
    await assert.rejects(
      checkLiveMinimumVersionPolicy(checkOptions(missing, directory)),
      /min-version\.json is not published \(HTTP 404\)/,
    );
    await assert.rejects(
      fetchLiveMinimumVersionPolicy(
        checkOptions(liveWorld({ status: 403 }), directory),
      ),
      /min-version\.json answered HTTP 403/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("verification gives cargo no release secret", async () => {
  const directory = tempDirectory();
  const world = liveWorld({ body: JSON.stringify(validPolicy()) });
  try {
    await checkLiveMinimumVersionPolicy(
      checkOptions(world, directory, {
        env: {
          PATH: "bin",
          TAURI_SIGNING_PRIVATE_KEY: "secret",
          GPG_PASSPHRASE: "secret",
          AZURE_CLIENT_SECRET: "secret",
          ARLET_TOKEN_SPACES_SECRET: "secret",
        },
      }),
    );
    assert.deepEqual(world.calls.runs[0].env, { PATH: "bin" });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("live check refuses an unreachable host and a server error", async () => {
  const directory = tempDirectory();
  try {
    await assert.rejects(
      checkLiveMinimumVersionPolicy(
        checkOptions(liveWorld({ throws: true }), directory),
      ),
      /unreachable/,
    );
    await assert.rejects(
      checkLiveMinimumVersionPolicy(
        checkOptions(liveWorld({ status: 500, body: "oops" }), directory),
      ),
      /answered HTTP 500/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("live check refuses 200 bodies that are not a valid policy", async () => {
  const cases = [
    ["not json", "not-json", /not valid JSON/],
    [
      "extra key",
      JSON.stringify({ ...validPolicy(), extra: 1 }),
      /exactly issuedAt, stable, beta, and signature/,
    ],
    [
      "non-canonical stable floor",
      JSON.stringify(validPolicy({ stable: "1.0" })),
      /canonical stable semver/,
    ],
    [
      "far-future issuedAt",
      JSON.stringify(validPolicy({ issuedAt: NOW + 2 * ONE_DAY })),
      /more than 24 hours in the future/,
    ],
  ];
  for (const [label, body, pattern] of cases) {
    const directory = tempDirectory();
    try {
      await assert.rejects(
        checkLiveMinimumVersionPolicy(
          checkOptions(liveWorld({ body }), directory),
        ),
        pattern,
        label,
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("live check refuses a policy whose signature does not verify and removes temp files", async () => {
  const directory = tempDirectory();
  try {
    await assert.rejects(
      checkLiveMinimumVersionPolicy(
        checkOptions(
          liveWorld({ body: JSON.stringify(validPolicy()), verifyStatus: 1 }),
          directory,
        ),
      ),
      /signature does not verify/i,
    );
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("live check returns the verified fields with no secrets, no signer, and no upload", async () => {
  const directory = tempDirectory();
  const world = liveWorld({ body: JSON.stringify(validPolicy()) });
  try {
    const live = await checkLiveMinimumVersionPolicy(
      checkOptions(world, directory, {
        env: { TAURI_SIGNING_PRIVATE_KEY: "synthetic test key" },
      }),
    );
    assert.deepEqual(
      { issuedAt: live.issuedAt, stable: live.stable, beta: live.beta },
      { issuedAt: 1_800_000_000, stable: "0.0.0", beta: "0.5.0-beta.2" },
    );
    assert.deepEqual(
      world.calls.runs.map((run) => run.cmd),
      ["cargo"],
      "only the updater verifier runs",
    );
    assert.deepEqual(world.calls.runs[0].env, {}, "signing key is stripped");
    assert.deepEqual(world.calls.http, [
      { url: MINIMUM_VERSION_PUBLIC_URL, method: "GET", cache: "no-store" },
    ]);
    assert.deepEqual(fs.readdirSync(directory), []);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("the public min-version URL is the Spaces CDN file beside the token", () => {
  assert.equal(
    MINIMUM_VERSION_PUBLIC_URL,
    "https://music-api.arlet.rosiecdn.win/musickit/min-version.json",
  );
});

test("check-live command resolves on a verified policy and rejects on a 403", async () => {
  const directory = tempDirectory();
  try {
    const ok = liveWorld({ body: JSON.stringify(validPolicy()) });
    const logs = [];
    assert.equal(
      await main(["check-live"], {
        now: NOW,
        fetchFn: ok.fetchFn,
        runner: ok.runner,
        tempRoot: directory,
        log: (line) => logs.push(line),
      }),
      0,
    );
    assert.match(logs.join("\n"), /min-version:check: ok/);
    await assert.rejects(
      main(["check-live"], {
        now: NOW,
        fetchFn: liveWorld({ status: 403 }).fetchFn,
        runner: ok.runner,
        tempRoot: directory,
        log: () => {},
      }),
      /min-version\.json answered HTTP 403/,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("package.json wires min-version:check to the live read-only command", () => {
  const scripts = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  ).scripts;
  assert.equal(
    scripts["min-version:check"],
    "node scripts/min-version-policy.js check-live",
  );
});
