// Cloud resilience (docs/TESTING.md "Cloud resilience"): an expired developer
// token does not expire the sign-in; a refused one is replaced or named, not
// blamed on the sign-in; a newer one is taken up before the old one runs out;
// Reconnect stays reachable and says when it waits for a download; a failed token command at startup recovers
// without a click once the command works; a required update leaves the mini
// player and its dialog fits the window. Everything is driven from the E2E side:
// the token command is answered by an init script that reads sessionStorage on
// each call, and the five-minute minimum-version poll is shortened by an init
// script that only remaps that one delay. Every injection is removed and the
// app is reloaded signed in before the scenario returns.

import {
  blockFixtureUrls,
  fixtureCall,
  leaveNoParkedQueue,
  sleep,
  waitFor as pollFor,
} from "./e2e-helpers.js";
import {
  FIXTURE_PIN_ID,
  pinFixturePlaylist,
  pinKept,
  storedPinIds,
} from "./e2e-account-session.js";
import { syntheticMusicKitToken } from "./e2e-hosted-token.js";
import fs from "node:fs";
import path from "node:path";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const STATUS = ".titlebar-status";
const BANNER = ".offline-banner";
const TOKEN_NOTICE = ".token-expiry-notice";
const SESSION_NOTICE = ".session-expired-notice";
const GATE_ID = "update-required-title";
const TOKEN_ANSWER_KEY = "arlet-e2e-cloud-token";
// Survives reloads; the recovery back-off starts from it (controller-musickit.ts).
const RECOVERY_ATTEMPT_KEY = "arlet-musickit-recovery-attempt";
// MIN_VERSION_RECHECK_INTERVAL_MS in src/platform/min-version.ts.
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const SHORT_POLL_MS = 3000;
// Token lifetime from the moment the reload starts; the reload takes a few seconds.
const TOKEN_LIFETIME_S = 25;
// The first recovery tick is 30 s after the failed start; this leaves room for it.
const RECOVERY_TIMEOUT_MS = 75_000;
// The limit on asking for a new token after a 401 (session-health.ts).
const TOKEN_REFRESH_KEY = "arlet-developer-token-refresh";
const DAY_S = 86_400;
// The waits between looks for a newer token (controller-musickit.ts).
const RENEWAL_SCRIPT = `(() => {
  const nativeSetTimeout = window.setTimeout.bind(window);
  window.setTimeout = (callback, delay, ...rest) =>
    nativeSetTimeout(callback, delay === 90000 || delay === 86400000 ? 1500 : delay, ...rest);
})();`;
const UPDATE_ACTIONS = ["Check for updates", "Download manually", "Quit Arlet"];
// The app reads the stable floor on a release build and the beta floor on a beta
// build, so every policy sets both: REQUIRED raises both above the build,
// RELAXED leaves both off (0.0.0 is off).
const REQUIRED_FLOORS = { stable: "99.0.0", beta: "99.0.0-beta.1" };
const RELAXED_FLOORS = { stable: "0.0.0", beta: "0.0.0-beta.1" };
const ALBUM_ID = "album-1";

const q = (value) => JSON.stringify(value);
const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 50);
const signedInUi = `document.querySelector(${q(STATUS)})?.textContent.includes("Connected") === true`;
const shellReady = `Boolean(window.__ARLET_E2E_MUSIC__) && Boolean(document.querySelector(".app-shell .player-bar"))`;

// Answers get_developer_token from the sessionStorage entry, read on every call:
// {mode: "token", token} answers success with that token, {mode: "error", code,
// message} answers the native error shape, and no entry passes through to the
// real command. Tauri's IPC reads "Tauri-Response: ok" as success (ipc-protocol.js).
const TOKEN_SCRIPT = `(() => {
  const key = ${q(TOKEN_ANSWER_KEY)};
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    try {
      const url = new URL(String(input?.url ?? input));
      if (
        url.hostname === "ipc.localhost" &&
        decodeURIComponent(url.pathname.slice(1)) === "get_developer_token"
      ) {
        const answer = JSON.parse(sessionStorage.getItem(key) ?? "null");
        if (answer?.mode === "token") {
          return Promise.resolve(
            new Response(JSON.stringify(answer.token), {
              headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
            }),
          );
        }
        if (answer?.mode === "error") {
          return Promise.resolve(
            new Response(JSON.stringify({ code: answer.code, message: answer.message }), {
              headers: { "Content-Type": "application/json", "Tauri-Response": "error" },
            }),
          );
        }
      }
    } catch {}
    return nativeFetch(input, init);
  };
  // The fixture's instance carries a fixed developer token. Live MusicKit keeps
  // the token it was configured with, so the answered token is copied onto the
  // instance that configure() returns: the app reads its expiry from there.
  const music = window.MusicKit;
  if (music && typeof music.configure === "function") {
    const nativeConfigure = music.configure.bind(music);
    music.configure = (options) => {
      const instance = nativeConfigure(options);
      try {
        const answer = JSON.parse(sessionStorage.getItem(key) ?? "null");
        if (answer?.mode === "token" && instance) {
          instance.developerToken = answer.token;
        }
      } catch {}
      return instance;
    };
  }
})();`;

// Remaps only the five-minute poll; every other interval keeps its delay.
const INTERVAL_SCRIPT = `(() => {
  const nativeSetInterval = window.setInterval.bind(window);
  window.setInterval = (callback, delay, ...rest) =>
    nativeSetInterval(callback, delay === ${FIVE_MINUTES_MS} ? ${SHORT_POLL_MS} : delay, ...rest);
})();`;

// The three dialog actions and the window, read from the page. An action
// "inside" the window has a box that lies within innerWidth and innerHeight.
const UPDATE_RECTS = `(() => {
  const plain = (rect) => ({
    left: Math.round(rect.left),
    top: Math.round(rect.top),
    right: Math.round(rect.right),
    bottom: Math.round(rect.bottom),
  });
  const inside = (rect) =>
    rect.width > 0 &&
    rect.height > 0 &&
    rect.left >= 0 &&
    rect.top >= 0 &&
    rect.right <= window.innerWidth &&
    rect.bottom <= window.innerHeight;
  const buttons = [...document.querySelectorAll(".update-modal button")];
  const actions = ${q(UPDATE_ACTIONS)}.map((label) => {
    const node = buttons.find((item) => item.textContent.trim() === label);
    if (!node) return { label, found: false, inside: false };
    const rect = node.getBoundingClientRect();
    return { label, found: true, inside: inside(rect), rect: plain(rect) };
  });
  const modal = document.querySelector(".update-modal");
  const modalRect = modal ? modal.getBoundingClientRect() : null;
  return {
    viewport: { width: window.innerWidth, height: window.innerHeight },
    modal: modalRect ? { inside: inside(modalRect), rect: plain(modalRect) } : null,
    actions,
    allInside: actions.every((item) => item.inside),
  };
})()`;

// What the page holds right now: which document, which MusicKit, and whether
// the fixture was configured. Each read is isolated so one failure is recorded
// instead of hiding the rest. The CDN entries show whether Apple's real
// musickit.js loaded in this document (the fixture never does).
const RECOVERY_DIAGNOSTICS = `(() => {
  const attempt = (read) => {
    try {
      return read();
    } catch (error) {
      return "threw: " + String(error?.message ?? error);
    }
  };
  return {
    href: attempt(() => location.href),
    readyState: attempt(() => document.readyState),
    timeOrigin: attempt(() => performance.timeOrigin),
    fixtureDefined: attempt(() => typeof window.__ARLET_E2E_MUSIC__),
    musicKitDefined: attempt(() => typeof window.MusicKit),
    musicKitConfigure: attempt(() =>
      String(window.MusicKit?.configure).slice(0, 48),
    ),
    fixtureConfigure: attempt(() =>
      window.__ARLET_E2E_MUSIC__.snapshot().configure,
    ),
    fixtureAuthorized: attempt(() =>
      window.__ARLET_E2E_MUSIC__.snapshot().authorized,
    ),
    cdnResources: attempt(() =>
      performance
        .getEntriesByType("resource")
        .map((entry) => entry.name)
        .filter((name) => name.includes("js-cdn.music.apple.com")),
    ),
    banner: attempt(() => Boolean(document.querySelector(".offline-banner"))),
    status: attempt(
      () => document.querySelector(".titlebar-status")?.textContent.trim() ?? null,
    ),
  };
})()`;

/** Runs one check group; a throw becomes one failed check instead of a lost run. */
async function group(check, name, body) {
  try {
    return await body();
  } catch (error) {
    check(`${name} completes`, false, String(error?.message ?? error));
    return undefined;
  }
}

const setTokenAnswer = (page, answer) =>
  page.evaluate(
    answer === null
      ? `sessionStorage.removeItem(${q(TOKEN_ANSWER_KEY)}); return true;`
      : `sessionStorage.setItem(${q(TOKEN_ANSWER_KEY)}, ${q(JSON.stringify(answer))}); return true;`,
  );

const clearRecoveryAttempt = (page) =>
  page.evaluate(
    `sessionStorage.removeItem(${q(RECOVERY_ATTEMPT_KEY)}); return true;`,
  );

/** Reloads and waits for the shell and the MusicKit fixture. */
async function reloadShell(page) {
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  return waitFor(page, shellReady, 30_000);
}

/**
 * Polls across a reload the app starts itself. An evaluate that lands while
 * the document is being replaced throws, and the poll simply tries again.
 */
async function waitAcrossReload(page, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  let evaluations = 0;
  while (Date.now() < deadline) {
    await sleep(500);
    evaluations += 1;
    try {
      if (await page.evaluate(`return Boolean(${expression});`)) {
        return { ok: true, lastError, evaluations };
      }
    } catch (error) {
      // The old document is going away; poll the new one. The last error is
      // kept so a page that never answers is distinguishable from a false wait.
      lastError = String(error?.message ?? error);
    }
  }
  return { ok: false, lastError, evaluations };
}

async function saveScreenshot(page, artifactDir, name) {
  try {
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
      path.join(artifactDir, name),
      Buffer.from(shot.data, "base64"),
    );
    return true;
  } catch {
    return false;
  }
}

/** The open page's empty-state text, once its title matches. */
async function errorText(page, title) {
  const shown = await waitFor(
    page,
    `document.querySelector(".empty-state :is(h1, h2)")?.textContent === ${q(title)}`,
    15_000,
  );
  return shown
    ? page.evaluate(
        `return document.querySelector(".empty-state p")?.textContent ?? null;`,
      )
    : null;
}

/** Requests after `since` whose path contains `part`. */
const requestsFor = async (page, since, part) =>
  (await fixtureCall(page, "snapshot")).requests
    .slice(since)
    .filter((request) => request.path.includes(part));

const go = (page, hash) =>
  page.evaluate(`location.hash = ${q(hash)}; return true;`);

/**
 * Refused and failed Apple Music requests. Failure modes: a 404 or 500 page
 * shows the bare number; a read answered 503 once fails the page instead of
 * being read again, or is read more than twice; a refused grouped view fails
 * the whole curator page; a change answered 503 is sent a second time, so
 * Apple can apply it twice.
 */
async function refusedRequests(page, check) {
  await fixtureCall(page, "reset");
  // A fresh document, so no catalog page is still held from an earlier visit.
  const ready =
    (await reloadShell(page)) && (await waitFor(page, signedInUi, 20_000));

  await fixtureCall(page, "configure", [
    {
      failPaths: [
        { path: "/record-labels/rl-missing", status: 404, times: 1 },
        { path: "/activities/act-broken", status: 500, times: 2 },
      ],
    },
  ]);
  await go(page, "#/label/rl-missing");
  const missing = await errorText(page, "Record label could not be loaded");
  await go(page, "#/activity/act-broken");
  const broken = await errorText(page, "Activity could not be loaded");
  check(
    "a 404 and a 500 page show a sentence, never a bare number",
    ready &&
      missing ===
        "Apple Music couldn't find this. It may have been removed or is unavailable." &&
      broken === "Apple Music is having a problem right now. Try again later.",
    { ready, missing, broken },
  );

  await fixtureCall(page, "reset");
  await go(page, "#/home");
  const since = (await fixtureCall(page, "snapshot")).requests.length;
  await fixtureCall(page, "configure", [
    {
      failPaths: [
        { path: "/record-labels/rl-fixture-2", status: 503, times: 1 },
      ],
    },
  ]);
  await go(page, "#/label/rl-fixture-2");
  const loaded = await waitFor(
    page,
    `document.querySelector(".record-label-page h1")?.textContent.trim() === "Second Label"`,
    15_000,
  );
  const reads = await requestsFor(page, since, "/record-labels/rl-fixture-2");
  check(
    "a read answered 503 once succeeds on its retry",
    loaded && reads.length === 2 && reads[0].status === 503,
    { loaded, statuses: reads.map((request) => request.status ?? 200) },
  );

  // The grouped view is undocumented: refusing it must leave the playlists.
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [
    {
      failPaths: [
        {
          path: "/apple-curators/apple.discovery-fixture",
          status: 400,
          times: 1,
        },
      ],
    },
  ]);
  await go(page, "#/curator/apple.discovery-fixture?kind=apple");
  const flatShown = await waitFor(
    page,
    `document.querySelectorAll('[data-curator-shelf="playlists"] .library-card').length === 2`,
    15_000,
  );
  check(
    "a curator page whose grouped view is refused still lists its playlists",
    flatShown,
    { flatShown },
  );

  await fixtureCall(page, "reset");
  await fixtureCall(page, "selectContext", ["top-3"]);
  const menuShown = await waitFor(
    page,
    `Boolean(document.querySelector('.context-menu [data-menu-item="add-to-library"]'))`,
  );
  const writeMark = (await fixtureCall(page, "snapshot")).requests.length;
  await fixtureCall(page, "configure", [
    {
      failPaths: [
        { path: "/v1/me/library", method: "POST", status: 503, times: 2 },
      ],
    },
  ]);
  await page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="add-to-library"]')?.click(); return true;`,
  );
  const reported = await waitFor(
    page,
    `Boolean(document.querySelector(".action-toast:not(.action-toast-success)"))`,
  );
  // Longer than a read waits before it tries again.
  await sleep(2000);
  const posts = (await requestsFor(page, writeMark, "/v1/me/library")).filter(
    (request) => request.method === "POST" && request.path === "/v1/me/library",
  );
  check(
    "a change answered 503 is sent once and its failure is shown",
    menuShown && reported && posts.length === 1,
    { menuShown, reported, posts: posts.length },
  );
  await fixtureCall(page, "reset");
}

/** The app's arlet.log, or "" when there is none. */
async function readAppLog(page) {
  const dir = await page.evaluate(
    `return await window.__TAURI_INTERNALS__.invoke("get_log_dir");`,
  );
  try {
    return fs.readFileSync(path.join(dir, "arlet.log"), "utf8");
  } catch {
    return "";
  }
}

/**
 * Window focus and blur in a release build. Failure modes: each one adds a log
 * line and pushes useful lines out of the support report; the other lifecycle
 * lines stop being logged with them.
 */
async function quietWindowFocus(page, check) {
  const count = (text, part) => text.split(part).length - 1;
  const before = await readAppLog(page);
  await page.evaluate(`
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    return true;`);
  // The visibility line is written after the two above, so it bounds the wait.
  let after = before;
  const deadline = Date.now() + 8000;
  while (
    count(after, "lifecycle: visibility") <=
      count(before, "lifecycle: visibility") &&
    Date.now() < deadline
  ) {
    await sleep(200);
    after = await readAppLog(page);
  }
  const visibilityLogged =
    count(after, "lifecycle: visibility") >
    count(before, "lifecycle: visibility");
  const focusLines = count(after, "lifecycle: window");
  check(
    "window focus and blur add no log lines",
    visibilityLogged && focusLines === 0,
    { visibilityLogged, focusLines },
  );
}

/** Publishes a signed {stable, beta} floor pair, issuedAt rising on every call. */
function policyMaker(tokenFixture) {
  // Same base as the other policy scenarios; the native cache accepts only a
  // strictly newer issuedAt, so each publish takes the next second.
  let issuedAt = Math.floor(Date.now() / 1000) - 60;
  return (floors) =>
    tokenFixture.signMinimumPolicy({ issuedAt: ++issuedAt, ...floors });
}

/**
 * An expired developer token is not a sign-in expiry.
 * Failure modes: the expired token marks the sign-in expired, so the
 * "Sign in again" notice (or "Sign in needed") appears and pins are cleared;
 * the expiry notice does not show "expired" with Reconnect at its boundary;
 * an expiry-refused /v1/me probe is acted on.
 */
async function expiredDeveloperToken(page, check, artifactDir) {
  await fixtureCall(page, "reset");
  const pinned = await pinFixturePlaylist(page);
  const pinsBefore = await pinKept(page);
  const savedBefore = await storedPinIds(page);

  const expSeconds = Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_S;
  const token = syntheticMusicKitToken({
    iat: expSeconds - 3600,
    exp: expSeconds,
  });
  await setTokenAnswer(page, { mode: "token", token });
  const reloaded = await reloadShell(page);
  const expiresInMsAtReload = expSeconds * 1000 - Date.now();
  const warned = await waitFor(
    page,
    `Boolean(document.querySelector(${q(TOKEN_NOTICE)}))`,
    20_000,
  );
  const warning = await page.evaluate(
    `return document.querySelector(${q(TOKEN_NOTICE)})?.textContent ?? null;`,
  );

  await sleep(Math.max(0, expSeconds * 1000 + 1500 - Date.now()));
  const expiredShown = await waitFor(
    page,
    `document.querySelector(${q(TOKEN_NOTICE)})?.textContent.includes("expired") === true`,
    10_000,
  );

  // The same probe path as account-session's expiry: the connection menu's
  // "Refresh this page" asks /v1/me, and Apple refuses it with 401.
  const requestsBefore = (await fixtureCall(page, "snapshot")).requests.length;
  await fixtureCall(page, "configure", [{ rejectMeStatus: 401 }]);
  await page.evaluate(
    `document.querySelector(${q(STATUS)})?.click(); return true;`,
  );
  const menuOpen = await waitFor(
    page,
    `Boolean(document.querySelector(".connection-popover"))`,
    8000,
  );
  await page.evaluate(`
    [...document.querySelectorAll(".connection-popover [role=menuitem]")]
      .find((node) => node.textContent.trim() === "Refresh this page")?.click();
    return true;`);
  await sleep(2500);
  const trace = await fixtureCall(page, "snapshot");
  const meProbes = trace.requests
    .slice(requestsBefore)
    .map((request) => String(request.path).split("?", 1)[0])
    .filter((route) => route.startsWith("/v1/me"));
  await fixtureCall(page, "configure", [{ rejectMeStatus: 0 }]);
  await setTokenAnswer(page, null);

  const ui = await page.evaluate(`return {
    sessionNotice: Boolean(document.querySelector(${q(SESSION_NOTICE)})),
    status: document.querySelector(${q(STATUS)})?.textContent.trim() ?? null,
    tokenNotice: document.querySelector(${q(TOKEN_NOTICE)})?.textContent ?? null,
    reconnect: [...document.querySelectorAll(${q(`${TOKEN_NOTICE} button`)})]
      .some((node) => node.textContent.trim() === "Reconnect"),
  };`);
  const pinsAfter = await pinKept(page);
  const savedAfter = await storedPinIds(page);
  const screenshot = await saveScreenshot(
    page,
    artifactDir,
    "screenshot-cloud-resilience-token-expired.png",
  );
  const pinIdsKept =
    Array.isArray(savedBefore) &&
    savedBefore.includes(FIXTURE_PIN_ID) &&
    Array.isArray(savedAfter) &&
    savedAfter.includes(FIXTURE_PIN_ID);
  check(
    "expired developer token does not expire the sign-in",
    reloaded &&
      pinned &&
      pinsBefore &&
      pinsAfter &&
      pinIdsKept &&
      expiredShown &&
      String(ui.tokenNotice ?? "").includes("expired") &&
      ui.reconnect &&
      !ui.sessionNotice &&
      !String(ui.status ?? "").includes("Sign in needed"),
    {
      reloaded,
      expiresInMsAtReload,
      warned,
      warning,
      pinned,
      pinsBefore,
      pinsAfter,
      savedBefore,
      savedAfter,
      menuOpen,
      meProbes,
      expiredShown,
      ui,
      screenshot,
    },
  );
}

const tokenLasting = (seconds) => {
  const now = Math.floor(Date.now() / 1000);
  return syntheticMusicKitToken({ iat: now - 60, exp: now + seconds });
};

const timeOrigin = (page) => page.evaluate("return performance.timeOrigin;");

/** Waits for a new document that is signed in again. */
const reloadedSignedIn = (page, origin, timeoutMs = 30_000) =>
  waitAcrossReload(
    page,
    `performance.timeOrigin !== ${q(origin)} && ${shellReady} && ${signedInUi}`,
    timeoutMs,
  );

/** Opens the connection menu, or leaves it open. */
async function openConnectionMenu(page) {
  await page.evaluate(`
    if (!document.querySelector(".connection-popover")) {
      document.querySelector(${q(STATUS)})?.click();
    }
    return true;`);
  return waitFor(
    page,
    `Boolean(document.querySelector(".connection-popover"))`,
    8000,
  );
}

async function refreshThisPage(page) {
  await openConnectionMenu(page);
  await page.evaluate(`
    [...document.querySelectorAll(".connection-popover [role=menuitem]")]
      .find((node) => node.textContent.trim() === "Refresh this page")?.click();
    return true;`);
}

/** Starts signed in with `token` answered, and the 401 retry limit cleared. */
async function startWithToken(page, token) {
  await setTokenAnswer(page, token === null ? null : { mode: "token", token });
  await page.evaluate(
    `location.hash = "#/home"; sessionStorage.removeItem(${q(TOKEN_REFRESH_KEY)}); return true;`,
  );
  const reloaded = await reloadShell(page);
  return reloaded && (await waitFor(page, signedInUi, 20_000));
}

const noticesShown = (page) =>
  page.evaluate(`return {
    session: Boolean(document.querySelector(${q(SESSION_NOTICE)})),
    token: document.querySelector(${q(TOKEN_NOTICE)})?.textContent ?? null,
    status: document.querySelector(${q(STATUS)})?.textContent.trim() ?? null,
  };`);

/**
 * Apple refuses Arlet's access token, so MusicKit drops the user token too.
 * Failure modes: a newer token is never asked for and the sign-in is blamed;
 * a sign-in that fails on the old token fetches nothing; with no newer token
 * the user is told their password changed.
 */
async function refusedAccessToken(page, check) {
  await fixtureCall(page, "reset");
  const first = await startWithToken(page, null);
  const newer = tokenLasting(60 * DAY_S);
  await setTokenAnswer(page, { mode: "token", token: newer });
  let origin = await timeOrigin(page);
  await fixtureCall(page, "configure", [{ rejectMeStatus: 401 }]);
  await page.evaluate(
    "window.MusicKit.getInstance().isAuthorized = false; return true;",
  );
  await refreshThisPage(page);
  const lost = await reloadedSignedIn(page, origin, 20_000);
  const afterLost = await noticesShown(page);
  check(
    "a sign-in MusicKit dropped for a refused access token gets a new token and reloads",
    first && lost.ok && !afterLost.session,
    { first, reloaded: lost.ok, ...afterLost },
  );

  const again = await startWithToken(page, newer);
  await setTokenAnswer(page, {
    mode: "token",
    token: tokenLasting(61 * DAY_S),
  });
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  await fixtureCall(page, "configure", [{ rejectAuthorize: true }]);
  origin = await timeOrigin(page);
  const ready = await waitFor(
    page,
    `[...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    15_000,
  );
  await page.evaluate(`
    [...document.querySelectorAll(".account-card button")]
      .find((node) => node.textContent.trim() === "Sign in again")?.click();
    return true;`);
  const failedSignIn = await reloadedSignedIn(page, origin, 20_000);
  check(
    "a sign-in that fails fetches a new access token when there is one",
    again && ready && failedSignIn.ok,
    { again, ready, reloaded: failedSignIn.ok },
  );

  const same = tokenLasting(62 * DAY_S);
  const connected = await startWithToken(page, same);
  await fixtureCall(page, "configure", [
    {
      rejectMeStatus: 401,
      failPaths: [{ path: "/v1/catalog/us/genres", status: 401, times: 10 }],
    },
  ]);
  await refreshThisPage(page);
  const named = await waitFor(
    page,
    `document.querySelector(${q(TOKEN_NOTICE)})?.textContent.includes("expired") === true`,
    10_000,
  );
  await sleep(1000);
  const refused = await noticesShown(page);
  check(
    "a refused access token with no newer one shows the access notice, not an expired sign-in",
    connected && named && !refused.session,
    { connected, named, ...refused },
  );
  await fixtureCall(page, "configure", [{ rejectMeStatus: 0, failPaths: [] }]);
  await setTokenAnswer(page, null);
}

/**
 * Arlet stays open into the last days of its token. Failure modes: nothing
 * looks for a newer one and the sign-in is lost at expiry; the reload cuts off
 * music.
 */
async function renewedBeforeExpiry(page, check) {
  await fixtureCall(page, "reset");
  const script = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: RENEWAL_SCRIPT,
  });
  try {
    const connected = await startWithToken(page, tokenLasting(5 * DAY_S));
    await leaveNoParkedQueue(page, { reset: false });
    await setTokenAnswer(page, {
      mode: "token",
      token: tokenLasting(60 * DAY_S),
    });
    const origin = await timeOrigin(page);
    await sleep(6000);
    const heldOff = (await timeOrigin(page)) === origin;
    await page.evaluate(
      `document.querySelector(".play-button")?.click(); return true;`,
    );
    const renewed = await reloadedSignedIn(page, origin, 20_000);
    const after = await noticesShown(page);
    check(
      "a newer access token is taken up before the old one runs out, once nothing plays",
      connected && heldOff && renewed.ok && !after.session && !after.token,
      { connected, heldOff, reloaded: renewed.ok, ...after },
    );
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: script.identifier,
    });
    await setTokenAnswer(page, null);
  }
}

/** Reconnect pressed while an update downloads: it waits, and must say so. */
async function reconnectDuringDownload(page, check) {
  await fixtureCall(page, "reset");
  const connected = await startWithToken(page, tokenLasting(5 * DAY_S));
  const warned = await waitFor(
    page,
    `Boolean(document.querySelector(${q(TOKEN_NOTICE)}))`,
    10_000,
  );
  // The updater's answers, so nothing is fetched: the download never ends.
  await page.evaluate(`
    const native = window.fetch;
    const answer = (body) => Promise.resolve(new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
    }));
    window.fetch = (input, init) => {
      let command = "";
      try {
        const url = new URL(String(input?.url ?? input));
        if (url.hostname === "ipc.localhost") command = decodeURIComponent(url.pathname.slice(1));
      } catch {}
      if (command === "check_update") {
        return answer({ rid: 999000001, currentVersion: "0.0.0", version: "999.0.0", body: "Fixture", rawJson: {} });
      }
      if (command === "download_update") return new Promise(() => {});
      return native.call(window, input, init);
    };
    location.hash = "#/settings";
    return true;`);
  const checkNow = `[...document.querySelectorAll(".update-actions button")].find((node) => node.textContent.trim() === "Check now" && !node.disabled && node.getAttribute("aria-disabled") !== "true")`;
  const ready = await waitFor(page, checkNow, 45_000);
  await page.evaluate(`${checkNow}?.click(); return true;`);
  const downloading = await waitFor(
    page,
    `Boolean(document.querySelector(".update-status-downloading"))`,
    15_000,
  );
  const origin = await timeOrigin(page);
  await page.evaluate(`
    document.querySelector(${q(`${TOKEN_NOTICE} .token-expiry-action`)})?.click();
    return true;`);
  const told = await waitFor(
    page,
    `document.body.textContent.includes("Arlet reconnects when the update has downloaded.")`,
    5000,
  );
  const stayed = (await timeOrigin(page)) === origin;
  check(
    "Reconnect during an update download says it waits for the download",
    connected && warned && ready && downloading && told && stayed,
    { connected, warned, ready, downloading, told, stayed },
  );
  await setTokenAnswer(page, null);
  await reloadShell(page);
}

/**
 * The expired notice is dismissed, which leaves the menu as the way back.
 * Failure modes: no Reconnect anywhere; the title bar still says Connected.
 */
async function reconnectAfterDismiss(page, check) {
  await fixtureCall(page, "reset");
  const expSeconds = Math.floor(Date.now() / 1000) + TOKEN_LIFETIME_S;
  await setTokenAnswer(page, {
    mode: "token",
    token: syntheticMusicKitToken({
      iat: expSeconds - 3600,
      exp: expSeconds,
    }),
  });
  const reloaded = await reloadShell(page);
  await sleep(Math.max(0, expSeconds * 1000 + 1500 - Date.now()));
  const expired = await waitFor(
    page,
    `document.querySelector(${q(TOKEN_NOTICE)})?.textContent.includes("expired") === true`,
    10_000,
  );
  await page.evaluate(
    `document.querySelector(${q(`${TOKEN_NOTICE} button[aria-label="Dismiss"]`)})?.click(); return true;`,
  );
  await openConnectionMenu(page);
  await sleep(300);
  const menu = await page.evaluate(`return {
    items: [...document.querySelectorAll(".connection-popover [role=menuitem]")]
      .map((node) => node.textContent.trim()),
    status: document.querySelector(${q(STATUS)})?.textContent.trim() ?? null,
  };`);
  await setTokenAnswer(page, null);
  const origin = await timeOrigin(page);
  await page.evaluate(`
    [...document.querySelectorAll(".connection-popover [role=menuitem]")]
      .find((node) => node.textContent.trim() === "Reconnect")?.click();
    return true;`);
  const reconnected = await reloadedSignedIn(page, origin, 15_000);
  check(
    "a dismissed expired-access notice leaves Reconnect in the connection menu",
    reloaded &&
      expired &&
      menu.items.includes("Reconnect") &&
      !menu.status?.includes("Connected") &&
      reconnected.ok,
    { reloaded, expired, ...menu, reconnected: reconnected.ok },
  );
}

/**
 * A failed token command at startup recovers without a click.
 * Failure modes: the non-expiry error does not show the offline banner (the
 * failure is taken for a healthy start); no recovery tick runs after the
 * failure, or a stale back-off count delays it past the window; the tick
 * reloads while the command still fails, or the reloaded page comes up with
 * the banner still shown or MusicKit unconfigured; a signed-in session that
 * the reload loses (the fixture starts unauthorized, so the app skips the
 * "Already authorized" restore); Apple's real musickit.js replacing the fixture
 * in the reloaded document (the CDN is unblocked by an earlier scenario), which
 * leaves the fixture unconfigured. Sign-in is asserted after recovery only when
 * it was established before the failure.
 */
async function failedTokenRecovers(page, check, artifactDir) {
  // Start from a known signed-in state: the token answer is cleared, the
  // refusal from the previous check is off, and a normal reload connects.
  await setTokenAnswer(page, null);
  await fixtureCall(page, "configure", [{ rejectMeStatus: 0 }]);
  await clearRecoveryAttempt(page);
  // The offline banner is on Home and the library pages, not on Settings,
  // where an earlier scenario may have left the app.
  await page.evaluate(`location.hash = "#/home"; return true;`);
  const readyBefore = await reloadShell(page);
  const signedInBefore =
    readyBefore && (await waitFor(page, signedInUi, 20_000));
  const beforeSnapshot = await fixtureCall(page, "snapshot");
  const authorizedBefore = beforeSnapshot.authorized;

  await setTokenAnswer(page, {
    mode: "error",
    code: "NETWORK",
    message: "Arlet couldn't reach its token service.",
  });
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  const banner = await waitFor(
    page,
    `Boolean(document.querySelector(${q(BANNER)}))`,
    30_000,
  );
  const failing = await page.evaluate(
    `return ${FIXTURE}.snapshot().configure === null;`,
  );
  const bannerOrigin = await page.evaluate("return performance.timeOrigin;");
  const offlineShot = await saveScreenshot(
    page,
    artifactDir,
    "screenshot-cloud-resilience-offline.png",
  );

  // Nothing is clicked: the flag clears in the page and the recovery tick
  // does the reload by itself.
  const clearedAt = Date.now();
  await setTokenAnswer(page, null);
  // The app's own reload: a new document, MusicKit configured, no banner.
  const reloadWait = await waitAcrossReload(
    page,
    `performance.timeOrigin !== ${q(bannerOrigin)} && !document.querySelector(${q(BANNER)}) && ${FIXTURE}.snapshot().configure !== null`,
    RECOVERY_TIMEOUT_MS,
  );
  const recovered = reloadWait.ok;
  const elapsedMs = Date.now() - clearedAt;
  const diagnostics = await page
    .evaluate(`return ${RECOVERY_DIAGNOSTICS};`)
    .catch((error) => ({ error: String(error?.message ?? error) }));
  // Recorded from the recovered document: its authorization, the transitions
  // it made, and the title, so a sign-in lost on the reload is diagnosable.
  const afterSnapshot = recovered
    ? await fixtureCall(page, "snapshot").catch(() => null)
    : null;
  const signedInAfter = recovered
    ? await waitFor(page, signedInUi, 10_000)
    : false;
  const recoveredShot = recovered
    ? await saveScreenshot(
        page,
        artifactDir,
        "screenshot-cloud-resilience-recovered.png",
      )
    : false;
  // Sign-in is asserted after recovery only when it was established first.
  const signInKept = signedInBefore ? signedInAfter : true;
  check(
    "failed token command recovers without a click",
    banner && failing && recovered && signInKept,
    {
      banner,
      failing,
      recovered,
      elapsedMs,
      timeoutMs: RECOVERY_TIMEOUT_MS,
      readyBefore,
      signedInBefore,
      authorizedBefore,
      signedInAfter,
      authorizedAfter: afterSnapshot?.authorized ?? null,
      startUnauthorizedAfter:
        afterSnapshot?.controls?.startUnauthorized ?? null,
      transitionsAfter: afterSnapshot
        ? afterSnapshot.transitions.map((item) => item.type)
        : null,
      reloadWaitError: reloadWait.lastError,
      reloadWaitEvaluations: reloadWait.evaluations,
      diagnostics,
      offlineShot,
      recoveredShot,
    },
  );
}

/**
 * A list saved in part, opened offline. Failure modes: a Load more button that
 * does nothing; a filter answers "No matches" for songs that were never saved,
 * or offers a retry that cannot run.
 */
async function offlinePartialList(page, check) {
  const songs = Array.from({ length: 100 }, (_, index) => ({
    id: `lv-song-${String(index).padStart(5, "0")}`,
    type: "library-songs",
    title: `Saved song ${index + 1}`,
  }));
  const save = (body) =>
    page.evaluate(`
      await window.__TAURI_INTERNALS__.invoke(${body});
      return true;`);
  const text = (selector) =>
    page.evaluate(
      `return document.querySelector(${q(selector)})?.textContent.trim() ?? null;`,
    );
  await save(`"library_cache_replace_section", {
    scope: "current-account",
    section: "songs",
    pages: [{ items: ${q(songs)}, next: "/v1/me/library/songs?offset=100", updatedAt: Date.now() }],
  }`);
  await clearRecoveryAttempt(page);
  await setTokenAnswer(page, {
    mode: "error",
    code: "NETWORK",
    message: "Arlet couldn't reach its token service.",
  });
  try {
    await page.send("Page.reload", { ignoreCache: true });
    await sleep(1000);
    const banner = await waitFor(
      page,
      `Boolean(document.querySelector(${q(BANNER)}))`,
      30_000,
    );
    await page.evaluate(`location.hash = "#/library/songs"; return true;`);
    const rows = await waitFor(
      page,
      `Boolean(document.querySelector(".library-track-list [data-context-id]"))`,
    );
    const loadMore = await page.evaluate(
      `return Boolean(document.querySelector(".library-load-more"));`,
    );
    await page.evaluate(`
      const field = document.querySelector("input[data-library-filter]");
      if (field) {
        field.value = "zzqx";
        field.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return true;`);
    await waitFor(
      page,
      `Boolean(document.querySelector("[data-library-saved]"))`,
      5_000,
    );
    const note = await text("[data-library-saved]");
    const other = await page.evaluate(`return {
      retry: Boolean(document.querySelector("[data-library-retry]")),
      noMatches: document.body.textContent.includes("No matches"),
    };`);
    check(
      "a list saved in part says offline that only it is searched",
      banner &&
        rows &&
        !loadMore &&
        note === "Only the songs saved on this PC are searched." &&
        !other.retry &&
        !other.noMatches,
      { banner, rows, loadMore, note, ...other },
    );
  } finally {
    await setTokenAnswer(page, null);
    await clearRecoveryAttempt(page);
    await save(`"library_cache_clear_section", {
      scope: "current-account",
      section: "songs",
    }`);
    await reloadShell(page);
  }
}

/**
 * A required update in mini mode leaves the mini player and its dialog fits.
 * Failure modes: the gate is hidden behind the mini player (the requirement
 * reaction does not leave mini mode, or the dialog only renders in the shell);
 * the requirement is never seen because the five-minute poll does not run; the
 * window stays at mini size, so the dialog's actions fall outside the viewport;
 * a newer signed policy does not clear the gate afterwards.
 */
async function requiredUpdateLeavesMini(
  page,
  check,
  artifactDir,
  tokenFixture,
  state,
) {
  await fixtureCall(page, "reset");
  await setTokenAnswer(page, null);
  await clearRecoveryAttempt(page);
  const shortener = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: INTERVAL_SCRIPT,
  });
  state.injected.push(shortener.identifier);
  const reloaded = await reloadShell(page);
  const connected = await waitFor(page, signedInUi, 20_000);

  await page.evaluate(`location.hash = "#/album/${ALBUM_ID}"; return true;`);
  const albumReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 2 && document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
    15_000,
  );
  await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent?.trim() === "Play");
    button?.click();
    return Boolean(button);`);
  const playing = await waitFor(
    page,
    `document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
    10_000,
  );

  await page.evaluate(
    `document.querySelector("[data-mini-player-toggle]")?.click(); return true;`,
  );
  const entered = await waitFor(
    page,
    `Boolean(document.querySelector(".mini-player")) && !document.querySelector(".app-shell")`,
    8000,
  );

  const publishedAt = Date.now();
  state.denyPublished = true;
  tokenFixture.setMinimumPolicy(state.makePolicy(REQUIRED_FLOORS));
  const gateShown = await waitFor(
    page,
    `Boolean(document.getElementById(${q(GATE_ID)})) && Boolean(document.querySelector(".app-shell")) && !document.querySelector(".mini-player")`,
    20_000,
  );
  const shownInMs = Date.now() - publishedAt;
  const fitted = await waitFor(
    page,
    `${UPDATE_RECTS}.allInside === true`,
    5000,
  );
  const rects = await page.evaluate(`return ${UPDATE_RECTS};`);
  const shot = await saveScreenshot(
    page,
    artifactDir,
    "screenshot-cloud-resilience-update-mini.png",
  );
  check(
    "required update leaves the mini player",
    reloaded &&
      connected &&
      albumReady &&
      playing &&
      entered &&
      gateShown &&
      fitted &&
      rects.actions.every((item) => item.found),
    {
      reloaded,
      connected,
      albumReady,
      playing,
      entered,
      gateShown,
      shownInMs,
      rects,
      screenshot: shot,
    },
  );

  // The shortened poll is only for this check: remove it before the gate clears.
  await page.send("Page.removeScriptToEvaluateOnNewDocument", {
    identifier: shortener.identifier,
  });
  state.injected.splice(state.injected.indexOf(shortener.identifier), 1);
  await reloadShell(page);
  const gateBack = await waitFor(
    page,
    `Boolean(document.getElementById(${q(GATE_ID)}))`,
    20_000,
  );

  // A busy Check for updates keeps focus and traps Shift+Tab in the dialog.
  await page.evaluate(`
    const native = window.fetch.bind(window);
    window.__ARLET_CLOUD_CHECK__ = { native, release: null, held: false };
    window.fetch = (input, init) => {
      let command = "";
      try {
        const url = new URL(String(input?.url ?? input));
        if (url.hostname === "ipc.localhost") command = decodeURIComponent(url.pathname.slice(1));
      } catch {}
      if (command === "check_update") {
        window.__ARLET_CLOUD_CHECK__.held = true;
        return new Promise((resolve) => {
          window.__ARLET_CLOUD_CHECK__.release = () =>
            resolve(new Response(JSON.stringify(null), {
              headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
            }));
        });
      }
      return native(input, init);
    };
    return true;`);
  const checkFocused = await page.evaluate(`
    const button = [...document.querySelectorAll(".update-modal button")]
      .find((node) => node.textContent.trim() === "Check for updates");
    button?.focus();
    button?.click();
    return Boolean(button);`);
  const busyFocus = await waitFor(
    page,
    `(() => {
      const button = [...document.querySelectorAll(".update-modal button")]
        .find((node) => node.textContent.trim() === "Check for updates");
      return Boolean(button) && document.activeElement === button && button.getAttribute("aria-disabled") === "true" && window.__ARLET_CLOUD_CHECK__?.held === true;
    })()`,
    5000,
  );
  const busyState = await page.evaluate(`
    const button = [...document.querySelectorAll(".update-modal button")]
      .find((node) => node.textContent.trim() === "Check for updates");
    return {
      ariaDisabled: button?.getAttribute("aria-disabled") ?? null,
      disabled: button?.disabled ?? null,
      focused: document.activeElement === button,
    };`);
  await page.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
    modifiers: 8,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
    modifiers: 8,
  });
  await sleep(150);
  const shiftTabInside = await page.evaluate(`
    return Boolean(document.querySelector(".update-modal")?.contains(document.activeElement));`);
  check(
    "a busy Check for updates keeps focus and Shift+Tab stays in the required-update dialog",
    gateBack &&
      checkFocused &&
      busyFocus &&
      busyState.ariaDisabled === "true" &&
      busyState.disabled === false &&
      busyState.focused &&
      shiftTabInside,
    {
      gateBack,
      checkFocused,
      busyFocus,
      busyState,
      shiftTabInside,
      active: await page.evaluate(
        "return document.activeElement?.textContent?.trim() ?? null;",
      ),
    },
  );
  await page.evaluate(`
    window.__ARLET_CLOUD_CHECK__?.release?.();
    return true;`);
  await waitFor(
    page,
    `![...document.querySelectorAll(".update-modal button")].some((node) => node.textContent.trim() === "Check for updates" && node.getAttribute("aria-disabled") === "true")`,
    8000,
  );
  await page.evaluate(`
    if (window.__ARLET_CLOUD_CHECK__) {
      window.fetch = window.__ARLET_CLOUD_CHECK__.native;
      delete window.__ARLET_CLOUD_CHECK__;
    }
    return true;`);

  // Clears the gate the way mandatory-update does: a newer policy, then the
  // dialog's own Check for updates.
  const requestsBefore = tokenFixture.minimumRequests;
  tokenFixture.setMinimumPolicy(state.makePolicy(RELAXED_FLOORS));
  await sleep(1100);
  const clicked = await page.evaluate(`
    const button = [...document.querySelectorAll(".update-modal button")]
      .find((node) => node.textContent.trim() === "Check for updates");
    button?.click();
    return Boolean(button);`);
  const cleared = await waitFor(
    page,
    `!document.getElementById(${q(GATE_ID)})`,
    15_000,
  );
  check(
    "a newer signed policy clears the required-update gate",
    clicked && cleared && tokenFixture.minimumRequests > requestsBefore,
    {
      clicked,
      cleared,
      policyRequests: tokenFixture.minimumRequests - requestsBefore,
    },
  );
}

/**
 * Ends signed in on the normal shell with no injection left and the policy
 * relaxed or unset. Failure modes: a reload that leaves the token failing or the
 * shortened poll running; a leftover deny that keeps the gate up for the next
 * scenario and for the next launch (the native cache keeps the latest accepted
 * policy); a sign-in lost to the fixture.
 */
async function restoreSignedIn(page, check, restartApp, tokenFixture, state) {
  if (state.denyPublished) {
    // A newer relaxed policy replaces the deny in the native cache. The status
    // call forces the fetch: a 404 keeps the last accepted policy, so the null
    // must come only after it lands.
    tokenFixture.setMinimumPolicy(state.makePolicy(RELAXED_FLOORS));
    await sleep(1100);
    await page.evaluate(
      `return await window.__TAURI_INTERNALS__.invoke("min_version_status");`,
    );
  }
  tokenFixture.setMinimumPolicy(null);
  await fixtureCall(page, "reset");
  let current = page;
  let ready = await reloadShell(current);
  if (!ready && restartApp) {
    const restarted = await restartApp(current);
    current = restarted.page;
    ready = restarted.ready === true;
  }
  const connected = ready && (await waitFor(current, signedInUi, 20_000));
  const trace = await fixtureCall(current, "snapshot");
  const gateGone = !(await current.evaluate(
    `return Boolean(document.getElementById(${q(GATE_ID)}));`,
  ));
  check(
    "cloud resilience ends signed in and healthy for the next scenario",
    ready && connected && gateGone && trace.authorized === true,
    { ready, connected, gateGone, authorized: trace.authorized },
  );
  return current;
}

/** Cloud resilience checks (see the header). */
export async function runCloudResilience({
  page,
  check,
  artifactDir,
  tokenFixture,
  restartApp,
}) {
  const state = {
    injected: [],
    denyPublished: false,
    makePolicy: policyMaker(tokenFixture),
  };
  let current = page;
  try {
    await current.send("Page.enable");
    // injectMusicFixture blocks Apple's script so the fixture is the only
    // MusicKit. If a block were lifted, the static script tag in index.html
    // could load the real MusicKit into a document the app reloads. Blocked
    // here for the whole scenario, as injectMusicFixture sets it, and restored
    // to the fixture block at the end (never cleared).
    await current.send("Network.enable");
    await blockFixtureUrls(current);
    const tokenScript = await current.send(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: TOKEN_SCRIPT },
    );
    state.injected.push(tokenScript.identifier);
    await group(check, "refused requests", () =>
      refusedRequests(current, check),
    );
    await group(check, "quiet window focus", () =>
      quietWindowFocus(current, check),
    );
    await group(
      check,
      "expired developer token does not expire the sign-in",
      () => expiredDeveloperToken(current, check, artifactDir),
    );
    await group(check, "dismissed access notice", () =>
      reconnectAfterDismiss(current, check),
    );
    await group(check, "refused access token", () =>
      refusedAccessToken(current, check),
    );
    await group(check, "access token renewed before expiry", () =>
      renewedBeforeExpiry(current, check),
    );
    await group(check, "reconnect during a download", () =>
      reconnectDuringDownload(current, check),
    );
    await group(check, "failed token command recovers without a click", () =>
      failedTokenRecovers(current, check, artifactDir),
    );
    await group(check, "offline list saved in part", () =>
      offlinePartialList(current, check),
    );
    await group(check, "required update leaves the mini player", () =>
      requiredUpdateLeavesMini(
        current,
        check,
        artifactDir,
        tokenFixture,
        state,
      ),
    );
  } finally {
    for (const identifier of state.injected.splice(0)) {
      await current
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
        .catch(() => undefined);
    }
    await current
      .evaluate(
        `sessionStorage.removeItem(${q(TOKEN_ANSWER_KEY)}); sessionStorage.removeItem(${q(RECOVERY_ATTEMPT_KEY)}); return true;`,
      )
      .catch(() => undefined);
    await group(check, "cloud resilience cleanup", async () => {
      current = await restoreSignedIn(
        current,
        check,
        restartApp,
        tokenFixture,
        state,
      );
    });
    // The run loop re-applies the fixture block before every scenario too.
    await blockFixtureUrls(current).catch(() => undefined);
  }
}
