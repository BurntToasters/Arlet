import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  buildMinimumVersionFile,
  compareReleaseVersions,
  main,
  parseArguments,
  publishMinimumVersion,
} from "./publish-min-version.js";
import {
  CDN_POLL_ATTEMPTS,
  CDN_POLL_INTERVAL_MS,
} from "./publish-musickit-token.js";

// Failure modes this file guards, written before scripts/publish-min-version.js.
// Live read (min-version.json on the CDN):
// - Only 404 with --first-publish means first publish and proceeds. 404 without the flag,
//   or 403 (an edge refusal would skip the downgrade checks) with or without it, refuses.
// - Unreachable, 500, a body that is not JSON, has extra keys, or has a non-canonical
//   floor, or a signature that does not verify refuses before any upload.
// - issuedAt equal to or older than the live policy refuses; a newer one proceeds.
// - A stable or beta floor below the live policy refuses unless --allow-lower
//   (0.0.0 counts as lower).

// Feed (the updater manifests on releases/latest):
// - A non-zero stable floor above either stable manifest refuses; a non-zero beta floor
//   above any beta manifest refuses; an unreachable or missing feed manifest refuses.
// - 0.0.0 floors skip the feed entirely (no request to the feed at all).
// - A beta floor above the stable feed version warns and still publishes.

// Signing and CDN:
// - A signer failure or a candidate that does not verify uploads nothing.
// - A CDN origin that is not this Space refuses before the upload.
// - --dry-run signs and checks, prints only non-secret fields, and never uploads or flushes.
// - A failed upload or a read-back mismatch never flushes the CDN.
// - Exactly one flush of musickit/min-version.json (never the token path), then the
//   public URL is polled until it serves the new bytes, with a bounded number of checks.

// Secrets and arguments:
// - Secrets never reach logs or errors; the signer gets only the signing key, and
//   cargo and doctl get no release secret at all.
// - Missing --stable or --beta, a non-integer --issued-at, and unknown flags are refused.

// Helpers:
// - Release versions order prereleases below their stable release and betas numerically.
// - The uploaded file keeps the fixed key order, ends with a newline, and stays small.
// - package.json wires min-version:publish with .env and no wildcard flush.

const NOW_MS = Date.UTC(2026, 10, 12, 12, 0, 0);
const NOW = NOW_MS / 1000;
const testRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const BUCKET = "arlet-musickit";
const REGION = "nyc3";
const HOST = `${BUCKET}.${REGION}.digitaloceanspaces.com`;
const ORIGIN_URL = `https://${HOST}/musickit/min-version.json`;
const PUBLIC_URL =
  "https://music-api.arlet.rosiecdn.win/musickit/min-version.json";
const FEED = "https://github.com/BurntToasters/Arlet/releases/latest/download";
const CDN_ID = "7d1b6f0e-2a3c-4b5d-8e9f-0a1b2c3d4e5f";
const FLUSH_PATH = "musickit/min-version.json";
const SPACES_KEY = "DOSPACESFIXTUREKEY01";
const SPACES_SECRET = "spacesSecretFixture/0002+x";
const SIGNING_KEY = "c2lnbmluZ0tleUZpeHR1cmUwMDM=";
const SIGNING_PASSWORD = "signingPasswordFixture4";
const SECRET_VALUES = [
  SPACES_KEY,
  SPACES_SECRET,
  SIGNING_KEY,
  SIGNING_PASSWORD,
];
const FAKE_SIGNATURE = Buffer.from(
  "untrusted comment: signature from minisign secret key\nRUQfixture\ntrusted comment: timestamp:1\tfile:policy\nAAAA\n",
).toString("base64");
const ENV = {
  ARLET_TOKEN_SPACES_KEY: SPACES_KEY,
  ARLET_TOKEN_SPACES_SECRET: SPACES_SECRET,
  ARLET_TOKEN_SPACES_BUCKET: BUCKET,
  ARLET_TOKEN_SPACES_REGION: REGION,
  ARLET_TOKEN_CDN_ID: CDN_ID,
  TAURI_SIGNING_PRIVATE_KEY: SIGNING_KEY,
  TAURI_SIGNING_PRIVATE_KEY_PASSWORD: SIGNING_PASSWORD,
};
const DEFAULT_FEED = {
  "latest-windows-x86_64.json": "1.0.0",
  "latest-windows-aarch64.json": "1.0.0",
  "latest-windows-beta-x86_64.json": "0.9.1-beta.2",
  "latest-windows-beta-x86_64-nsis.json": "0.9.1-beta.2",
  "latest-windows-beta-aarch64.json": "0.9.1-beta.2",
  "latest-windows-beta-aarch64-nsis.json": "0.9.1-beta.2",
};

const liveBody = (overrides = {}) =>
  `${JSON.stringify(
    {
      issuedAt: NOW - 3600,
      stable: "0.8.0",
      beta: "0.8.1-beta.1",
      signature: FAKE_SIGNATURE,
      ...overrides,
    },
    null,
    2,
  )}\n`;

function makeWorld(initial = {}) {
  const world = {
    events: [],
    logs: [],
    sleeps: [],
    live: { status: 404 },
    feed: { ...DEFAULT_FEED },
    feedFailures: new Set(),
    origin: null,
    putStatus: 200,
    readback: null,
    cdnStalePolls: 0,
    flushed: false,
    cargoFail: () => false,
    signerStatus: 0,
    doctlGetOrigin: HOST,
    doctlFlushStatus: 0,
    ...initial,
  };
  world.fetchFn = async (url, init = {}) => {
    const method = String(init.method ?? "GET").toUpperCase();
    world.events.push({
      type: "http",
      method,
      url,
      body: init.body ? Buffer.from(init.body) : null,
    });
    if (url.startsWith(`${FEED}/`)) {
      const name = url.slice(FEED.length + 1);
      if (world.feedFailures.has(name)) throw new TypeError("fetch failed");
      if (!(name in world.feed)) return new Response("", { status: 404 });
      return new Response(JSON.stringify({ version: world.feed[name] }), {
        status: 200,
      });
    }
    if (url === PUBLIC_URL) {
      if (!world.flushed) {
        if (world.live.throws) throw new TypeError("fetch failed");
        return new Response(world.live.body ?? "", {
          status: world.live.status,
        });
      }
      if (world.cdnStalePolls > 0) {
        world.cdnStalePolls -= 1;
        return new Response(world.live.body ?? "", { status: 200 });
      }
      return new Response(world.origin ?? "", { status: 200 });
    }
    if (url === ORIGIN_URL && method === "PUT") {
      const ok = world.putStatus >= 200 && world.putStatus < 300;
      if (ok) world.origin = Buffer.from(init.body);
      return new Response(
        ok ? "" : "<Error><Code>AccessDenied</Code></Error>",
        {
          status: world.putStatus,
        },
      );
    }
    if (url === ORIGIN_URL) {
      return new Response(world.readback ?? world.origin ?? "", {
        status: 200,
      });
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  };
  world.runner = (cmd, args, opts = {}) => {
    world.events.push({ type: "run", cmd, args: [...args], env: opts.env });
    if (cmd === "doctl") {
      if (args[2] === "get") {
        return {
          status: 0,
          stdout: JSON.stringify([
            { id: CDN_ID, origin: world.doctlGetOrigin },
          ]),
          stderr: "",
        };
      }
      if (args[2] === "flush") {
        const status = world.doctlFlushStatus;
        if (status === 0) world.flushed = true;
        return { status, stdout: "", stderr: "" };
      }
    }
    if (cmd === "cargo") {
      const payload = readFileSync(args[args.length - 2], "utf8");
      return {
        status: world.cargoFail(payload) ? 1 : 0,
        stdout: "",
        stderr: "",
      };
    }
    if (cmd === process.execPath && args.includes("signer")) {
      const file = args[args.length - 1];
      if (world.signerStatus === 0) {
        writeFileSync(`${file}.sig`, `${FAKE_SIGNATURE}\n`);
      }
      return {
        status: world.signerStatus,
        stdout: "",
        stderr: `leaked ${SIGNING_KEY}`,
      };
    }
    throw new Error(`unexpected command: ${cmd}`);
  };
  world.sleep = async (ms) => {
    world.sleeps.push(ms);
  };
  world.log = (line) => {
    world.logs.push(line);
  };
  return world;
}

function fixture({ world: worldInit = {}, env = {}, options = {} } = {}) {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "arlet-min-publish-temp-"));
  const world = makeWorld(worldInit);
  const publishOptions = {
    root: testRoot,
    tempRoot,
    env: { ...ENV, ...env },
    fetchFn: world.fetchFn,
    runner: world.runner,
    sleep: world.sleep,
    log: world.log,
    nowMs: NOW_MS,
    stable: "0.9.0",
    beta: "0.9.1-beta.2",
    // The default world has nothing published yet.
    firstPublish: true,
    ...options,
  };
  return {
    world,
    publishOptions,
    tempRoot,
    cleanup() {
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

async function withFixture(options, run) {
  const fx = fixture(options);
  try {
    return await run(fx);
  } finally {
    fx.cleanup();
  }
}

const eventsOf = (world, type) =>
  world.events.filter((event) => event.type === type);
const httpOf = (world, method, url) =>
  eventsOf(world, "http").filter(
    (event) =>
      event.method === method && (url === undefined || event.url === url),
  );
const flushesOf = (world) =>
  eventsOf(world, "run").filter(
    (event) => event.cmd === "doctl" && event.args[2] === "flush",
  );
const runsOf = (world, cmd) =>
  eventsOf(world, "run").filter((event) => event.cmd === cmd);

function assertNoUploadOrFlush(world) {
  assert.equal(httpOf(world, "PUT").length, 0, "no upload");
  assert.equal(flushesOf(world).length, 0, "no CDN flush");
}

test("first publish needs a 404 and --first-publish", async () => {
  await withFixture({}, async (fx) => {
    const result = await publishMinimumVersion(fx.publishOptions);
    assert.equal(result.published, true);
    assert.equal(httpOf(fx.world, "PUT").length, 1);
    assert.equal(flushesOf(fx.world).length, 1);
    assert.deepEqual(readdirSync(fx.tempRoot), []);
  });
  const refusals = [
    [{ status: 404 }, false, /--first-publish/],
    [{ status: 403 }, false, /answered HTTP 403/],
    [{ status: 403 }, true, /answered HTTP 403/],
  ];
  for (const [live, firstPublish, pattern] of refusals) {
    await withFixture({ world: { live } }, async (fx) => {
      await assert.rejects(
        publishMinimumVersion({ ...fx.publishOptions, firstPublish }),
        pattern,
      );
      assertNoUploadOrFlush(fx.world);
      assert.deepEqual(readdirSync(fx.tempRoot), []);
    });
  }
});

test("an unreachable live policy, a server error, or a body that is not a policy refuses before upload", async () => {
  const cases = [
    [{ live: { throws: true } }, /unreachable/],
    [{ live: { status: 500, body: "oops" } }, /answered HTTP 500/],
    [{ live: { status: 200, body: "not json" } }, /not valid JSON/],
    [
      {
        live: {
          status: 200,
          body: JSON.stringify({ ...JSON.parse(liveBody()), extra: 1 }),
        },
      },
      /exactly issuedAt, stable, beta, and signature/,
    ],
    [
      { live: { status: 200, body: liveBody({ stable: "1.0" }) } },
      /canonical stable semver/,
    ],
  ];
  for (const [world, pattern] of cases) {
    await withFixture({ world }, async (fx) => {
      await assert.rejects(publishMinimumVersion(fx.publishOptions), pattern);
      assertNoUploadOrFlush(fx.world);
      assert.deepEqual(readdirSync(fx.tempRoot), []);
    });
  }
});

test("a live policy whose signature does not verify refuses before upload", async () => {
  await withFixture(
    {
      world: {
        live: { status: 200, body: liveBody() },
        cargoFail: (payload) => payload.includes("\n0.8.0\n"),
      },
    },
    async (fx) => {
      await assert.rejects(
        publishMinimumVersion(fx.publishOptions),
        /does not verify against plugins\.updater\.pubkey/,
      );
      assertNoUploadOrFlush(fx.world);
    },
  );
});

test("issuedAt equal to or older than the live policy refuses; a newer one publishes", async () => {
  const live = { live: { status: 200, body: liveBody() } };
  for (const issuedAt of [NOW - 3600, NOW - 7200]) {
    await withFixture({ world: live }, async (fx) => {
      await assert.rejects(
        publishMinimumVersion({ ...fx.publishOptions, issuedAt }),
        /is not newer than the live policy/,
      );
      assertNoUploadOrFlush(fx.world);
    });
  }
  await withFixture({ world: live }, async (fx) => {
    const result = await publishMinimumVersion({
      ...fx.publishOptions,
      issuedAt: NOW - 1800,
    });
    assert.equal(result.published, true);
  });
});

test("a stable or beta floor below the live policy refuses unless --allow-lower", async () => {
  const live = { live: { status: 200, body: liveBody() } };
  await withFixture({ world: live }, async (fx) => {
    await assert.rejects(
      publishMinimumVersion({ ...fx.publishOptions, stable: "0.0.0" }),
      /Stable floor 0\.0\.0 is below the live 0\.8\.0/,
    );
    assertNoUploadOrFlush(fx.world);
  });
  await withFixture({ world: live }, async (fx) => {
    await assert.rejects(
      publishMinimumVersion({ ...fx.publishOptions, beta: "0.8.0-beta.9" }),
      /Beta floor 0\.8\.0-beta\.9 is below the live 0\.8\.1-beta\.1/,
    );
    assertNoUploadOrFlush(fx.world);
  });
  await withFixture({ world: live }, async (fx) => {
    const result = await publishMinimumVersion({
      ...fx.publishOptions,
      stable: "0.0.0",
      allowLower: true,
    });
    assert.equal(result.published, true);
  });
});

test("a non-zero stable floor above either stable manifest refuses", async () => {
  for (const name of [
    "latest-windows-x86_64.json",
    "latest-windows-aarch64.json",
  ]) {
    await withFixture(
      { world: { feed: { ...DEFAULT_FEED, [name]: "0.8.0" } } },
      async (fx) => {
        await assert.rejects(
          publishMinimumVersion(fx.publishOptions),
          new RegExp(`${name.replaceAll(".", "\\.")} serves 0\\.8\\.0`),
        );
        assertNoUploadOrFlush(fx.world);
      },
    );
  }
});

test("a non-zero beta floor above any beta manifest refuses", async () => {
  await withFixture(
    {
      world: {
        feed: {
          ...DEFAULT_FEED,
          "latest-windows-beta-aarch64-nsis.json": "0.9.0-beta.9",
        },
      },
    },
    async (fx) => {
      await assert.rejects(
        publishMinimumVersion(fx.publishOptions),
        /latest-windows-beta-aarch64-nsis\.json serves 0\.9\.0-beta\.9/,
      );
      assertNoUploadOrFlush(fx.world);
    },
  );
});

test("an unreachable or missing feed manifest refuses when a floor is non-zero", async () => {
  await withFixture(
    { world: { feedFailures: new Set(["latest-windows-x86_64.json"]) } },
    async (fx) => {
      await assert.rejects(
        publishMinimumVersion(fx.publishOptions),
        /Could not read latest-windows-x86_64\.json/,
      );
      assertNoUploadOrFlush(fx.world);
    },
  );
  await withFixture(
    {
      world: {
        feed: Object.fromEntries(
          Object.entries(DEFAULT_FEED).filter(
            ([name]) => name !== "latest-windows-beta-x86_64.json",
          ),
        ),
      },
    },
    async (fx) => {
      await assert.rejects(
        publishMinimumVersion(fx.publishOptions),
        /latest-windows-beta-x86_64\.json answered HTTP 404/,
      );
      assertNoUploadOrFlush(fx.world);
    },
  );
});

test("0.0.0 floors skip the feed entirely and publish with the feed unreachable", async () => {
  await withFixture(
    {
      world: { feedFailures: new Set(Object.keys(DEFAULT_FEED)) },
      options: { stable: "0.0.0", beta: "0.0.0" },
    },
    async (fx) => {
      const result = await publishMinimumVersion(fx.publishOptions);
      assert.equal(result.published, true);
      assert.equal(
        fx.world.events.filter(
          (event) => event.type === "http" && event.url.startsWith(FEED),
        ).length,
        0,
        "no feed request",
      );
    },
  );
});

test("a beta floor above the stable feed version warns and still publishes", async () => {
  const feed = Object.fromEntries(
    Object.keys(DEFAULT_FEED).map((name) => [
      name,
      name.includes("-beta-") ? "1.1.0-beta.1" : "1.0.0",
    ]),
  );
  await withFixture(
    { world: { feed }, options: { beta: "1.1.0-beta.1" } },
    async (fx) => {
      const result = await publishMinimumVersion(fx.publishOptions);
      assert.equal(result.published, true);
      assert.equal(result.warnings.length, 1);
      assert.match(result.warnings[0], /above the stable feed version 1\.0\.0/);
      assert.match(
        fx.world.logs.join("\n"),
        /warning: .*above the stable feed version/,
      );
    },
  );
});

test("a failing signer or a candidate that does not verify uploads nothing", async () => {
  await withFixture({ world: { signerStatus: 1 } }, async (fx) => {
    await assert.rejects(
      publishMinimumVersion(fx.publishOptions),
      /policy signer exited with 1/,
    );
    assertNoUploadOrFlush(fx.world);
    assert.deepEqual(readdirSync(fx.tempRoot), []);
  });
  await withFixture(
    { world: { cargoFail: (payload) => payload.includes("\n0.9.0\n") } },
    async (fx) => {
      await assert.rejects(
        publishMinimumVersion(fx.publishOptions),
        /does not verify against plugins\.updater\.pubkey/,
      );
      assertNoUploadOrFlush(fx.world);
    },
  );
});

test("a CDN endpoint whose origin is another Space refuses before upload", async () => {
  await withFixture(
    { world: { doctlGetOrigin: "other.nyc3.digitaloceanspaces.com" } },
    async (fx) => {
      await assert.rejects(
        publishMinimumVersion(fx.publishOptions),
        /refusing to publish/,
      );
      assertNoUploadOrFlush(fx.world);
    },
  );
});

test("dry run signs and checks, prints only non-secret fields, and never uploads or flushes", async () => {
  await withFixture({}, async (fx) => {
    const result = await publishMinimumVersion({
      ...fx.publishOptions,
      dryRun: true,
    });
    assert.equal(result.dryRun, true);
    assert.equal(result.published, false);
    assertNoUploadOrFlush(fx.world);
    assert.equal(
      httpOf(fx.world, "GET", PUBLIC_URL).length,
      1,
      "only the live read, no CDN poll",
    );
    const printed = fx.world.logs.join("\n");
    assert.match(printed, new RegExp(String(NOW)));
    assert.match(printed, /0\.9\.0/);
    assert.match(printed, /0\.9\.1-beta\.2/);
    assert.equal(printed.includes(FAKE_SIGNATURE), false);
  });
});

test("a failed upload or a read-back mismatch never flushes the CDN", async () => {
  await withFixture({ world: { putStatus: 403 } }, async (fx) => {
    await assert.rejects(
      publishMinimumVersion(fx.publishOptions),
      /Spaces upload failed \(HTTP 403, AccessDenied\)/,
    );
    assert.equal(flushesOf(fx.world).length, 0);
  });
  await withFixture(
    { world: { readback: Buffer.from("{}\n") } },
    async (fx) => {
      await assert.rejects(
        publishMinimumVersion(fx.publishOptions),
        /read-back does not match/,
      );
      assert.equal(flushesOf(fx.world).length, 0);
    },
  );
});

test("uploads, reads back, and flushes exactly the min-version object, then polls its URL", async () => {
  await withFixture({}, async (fx) => {
    const result = await publishMinimumVersion(fx.publishOptions);
    const [put] = httpOf(fx.world, "PUT");
    assert.equal(put.url, ORIGIN_URL);
    assert.equal(put.url.includes("arlet-token"), false);
    const body = JSON.parse(put.body.toString("utf8"));
    assert.deepEqual(Object.keys(body), [
      "issuedAt",
      "stable",
      "beta",
      "signature",
    ]);
    assert.equal(body.stable, "0.9.0");
    assert.equal(body.beta, "0.9.1-beta.2");
    const flushes = flushesOf(fx.world);
    assert.equal(flushes.length, 1);
    assert.deepEqual(flushes[0].args, [
      "compute",
      "cdn",
      "flush",
      CDN_ID,
      "--files",
      FLUSH_PATH,
    ]);
    const firstPut = fx.world.events.findIndex(
      (event) => event.type === "http" && event.method === "PUT",
    );
    const flush = fx.world.events.findIndex(
      (event) => event.type === "run" && event.args[2] === "flush",
    );
    const lastPoll = fx.world.events.findLastIndex(
      (event) => event.type === "http" && event.url === PUBLIC_URL,
    );
    assert.ok(firstPut < flush && flush < lastPoll, "upload, flush, then poll");
    assert.equal(result.polls, 1);
    assert.equal(result.published, true);
    assert.deepEqual(readdirSync(fx.tempRoot), []);
  });
});

test("polls the public min-version URL until served, then gives up after bounded checks", async () => {
  await withFixture({ world: { cdnStalePolls: 2 } }, async (fx) => {
    const result = await publishMinimumVersion(fx.publishOptions);
    assert.equal(result.polls, 3);
    assert.deepEqual(fx.world.sleeps, [
      CDN_POLL_INTERVAL_MS,
      CDN_POLL_INTERVAL_MS,
    ]);
  });
  await withFixture({ world: { cdnStalePolls: 999 } }, async (fx) => {
    await assert.rejects(
      publishMinimumVersion(fx.publishOptions),
      /CDN still does not serve the new min-version\.json/,
    );
    // One GET is the live read before the flush; the rest are polls.
    const polls = httpOf(fx.world, "GET", PUBLIC_URL).length - 1;
    assert.equal(polls, CDN_POLL_ATTEMPTS);
    assert.equal(fx.world.sleeps.length, CDN_POLL_ATTEMPTS - 1);
  });
});

test("a flush failure fails the publish and polls nothing", async () => {
  await withFixture({ world: { doctlFlushStatus: 1 } }, async (fx) => {
    await assert.rejects(
      publishMinimumVersion(fx.publishOptions),
      /CDN flush failed/,
    );
    assert.equal(httpOf(fx.world, "GET", PUBLIC_URL).length, 1);
  });
});

test("secrets never reach logs or errors, and each child gets only the env it needs", async () => {
  await withFixture({ world: { signerStatus: 1 } }, async (fx) => {
    const errors = [];
    const code = await main(["--stable", "0.9.0", "--beta", "0.9.1-beta.2"], {
      env: fx.publishOptions.env,
      fetchFn: fx.publishOptions.fetchFn,
      runner: fx.publishOptions.runner,
      sleep: fx.publishOptions.sleep,
      root: testRoot,
      tempRoot: fx.tempRoot,
      nowMs: NOW_MS,
      log: (line) => fx.world.logs.push(line),
      logError: (line) => errors.push(line),
    });
    assert.equal(code, 1);
    const everything = [...fx.world.logs, ...errors].join("\n");
    for (const secret of SECRET_VALUES) {
      assert.equal(everything.includes(secret), false, "no secret printed");
    }
  });
  const unrelated = { GPG_PASSPHRASE: "secret", AZURE_CLIENT_SECRET: "secret" };
  await withFixture({ env: unrelated }, async (fx) => {
    await publishMinimumVersion(fx.publishOptions);
    const [signer] = runsOf(fx.world, process.execPath);
    assert.equal(signer.env.TAURI_SIGNING_PRIVATE_KEY, SIGNING_KEY);
    assert.equal(signer.env.ARLET_TOKEN_SPACES_SECRET, undefined);
    assert.equal(signer.env.GPG_PASSPHRASE, undefined);
    const children = [
      ...runsOf(fx.world, "cargo"),
      ...runsOf(fx.world, "doctl"),
    ];
    assert.ok(children.length >= 3);
    for (const child of children) {
      assert.equal(child.env.TAURI_SIGNING_PRIVATE_KEY, undefined);
      assert.equal(child.env.ARLET_TOKEN_SPACES_SECRET, undefined);
      assert.equal(child.env.GPG_PASSPHRASE, undefined);
      assert.equal(child.env.AZURE_CLIENT_SECRET, undefined);
    }
    assert.equal(fx.world.logs.join("\n").includes(SPACES_SECRET), false);
  });
});

test("arguments require --stable and --beta, validate --issued-at, and refuse unknown flags", () => {
  const base = ["--stable", "0.9.0", "--beta", "0.9.1-beta.2"];
  assert.deepEqual(parseArguments(base, { nowSeconds: NOW }), {
    issuedAt: NOW,
    stable: "0.9.0",
    beta: "0.9.1-beta.2",
    allowLower: false,
    dryRun: false,
    firstPublish: false,
  });
  assert.deepEqual(
    parseArguments(
      [
        ...base,
        "--allow-lower",
        "--dry-run",
        "--first-publish",
        "--issued-at",
        "1800000100",
      ],
      { nowSeconds: NOW },
    ),
    {
      issuedAt: 1_800_000_100,
      stable: "0.9.0",
      beta: "0.9.1-beta.2",
      allowLower: true,
      dryRun: true,
      firstPublish: true,
    },
  );
  assert.throws(
    () => parseArguments(["--beta", "0.9.1-beta.2"], { nowSeconds: NOW }),
    /requires --stable/,
  );
  assert.throws(
    () => parseArguments(["--stable", "0.9.0"], { nowSeconds: NOW }),
    /requires --beta/,
  );
  assert.throws(
    () => parseArguments([...base, "--issued-at", "1.5"], { nowSeconds: NOW }),
    /--issued-at must be Unix seconds/,
  );
  assert.throws(
    () => parseArguments([...base, "--yes"], { nowSeconds: NOW }),
    /Unknown publish argument: --yes/,
  );
  assert.throws(
    () =>
      parseArguments(["--stable", "--beta", "0.9.1-beta.2"], {
        nowSeconds: NOW,
      }),
    /--stable requires a value/,
  );
});

test("release versions order prereleases below their stable release and betas numerically", () => {
  assert.equal(compareReleaseVersions("0.5.0", "0.5.0-beta.9"), 1);
  assert.equal(compareReleaseVersions("0.5.0-beta.10", "0.5.0-beta.9"), 1);
  assert.equal(compareReleaseVersions("0.5.0-beta.2", "0.5.0-beta.2"), 0);
  assert.equal(compareReleaseVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareReleaseVersions("0.0.0", "0.0.1"), -1);
  assert.equal(compareReleaseVersions("1.0.0-beta.1", "1.0.0"), -1);
});

test("the uploaded policy keeps the fixed key order, ends with a newline, and stays small", () => {
  const body = buildMinimumVersionFile({
    beta: "0.9.1-beta.2",
    stable: "0.9.0",
    issuedAt: NOW,
    signature: FAKE_SIGNATURE,
  });
  const text = body.toString("utf8");
  assert.equal(text.endsWith("\n"), true);
  assert.deepEqual(Object.keys(JSON.parse(text)), [
    "issuedAt",
    "stable",
    "beta",
    "signature",
  ]);
  assert.ok(body.length < 1024);
});

test("package.json wires min-version:publish with the .env secrets", () => {
  const scripts = JSON.parse(
    readFileSync(path.join(testRoot, "package.json"), "utf8"),
  ).scripts;
  assert.equal(
    scripts["min-version:publish"],
    "dotenv -e .env -- node scripts/publish-min-version.js",
  );
});
