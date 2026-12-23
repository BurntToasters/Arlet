#!/usr/bin/env node
// Stream handoff and expired sign-in against the MusicKit fixture
// (docs/TESTING.md "Stream handoff and sign-in expiry"): the handoff stops
// MusicKit and Play resumes in place; a rejected token shows the banner with
// one probe and keeps data until reauthorization; a license error with a
// healthy token does not; every successful Sign in again clears old pins and
// the saved queue. The 60 s delay is shortened by remapping setTimeout
// (removed before Play). The 30 s probe cooldown uses the app's own Date.now,
// so the page reloads first and the one second-probe check waits. Leaves the
// app signed in and healthy. Failure modes for overlapping failed sign-ins:
// cancelling one popup drops the fence while another is pending; rejecting
// the last popup leaves data fenced so the next startup deletes the library
// cache, pins and queue; an early rejection unblocks before the other ends.

import {
  fixtureCall,
  leaveNoParkedQueue,
  sleep,
  waitFor as pollFor,
} from "./e2e-helpers.js";
import fs from "node:fs";
import path from "node:path";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const NOW_PLAYING = ".player-bar .player-track-copy strong";
const POSITION = ".player-progress span";
const PLAY_BUTTON = ".play-button";
const NOTICE = ".session-expired-notice";
const STATUS = ".titlebar-status";
const PINS = '.sidebar-group[aria-label="Pinned playlists"] .sidebar-link';
const RECENT_KEY = "arlet.search.recent";
const ACCOUNT_DATA_FENCE_KEY = "arlet.account-data-invalidated";
const ACCOUNT_DATA_CATEGORIES = ["library", "pins", "queue"];
const ACCOUNT_CLEAR_FAULT_FILE = "e2e-account-clear-fault.json";
const ACCOUNT_CLEAR_TRACE_FILE = "e2e-account-clear-trace.jsonl";
const SONG_STATION_URL =
  "https://music.apple.com/us/station/navigation-song-station/ra.song-one";
const SONGS = ["song-a", "song-c"];
const SAVED_SECONDS = 42;
// The handoff delay in the app is 60 s; these stand in for it.
const FAST_RELEASE_MS = 400;
const SHORT_PAUSE_RELEASE_MS = 2500;
const PROBE_COOLDOWN_MS = 30_000;
const PROBE_PATH = "/v1/me/storefront";

const q = (value) => JSON.stringify(value);
const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 50);
const snapshot = (page) => fixtureCall(page, "snapshot");
const accountDataFence = (page) =>
  page.evaluate(`
    try {
      const value = JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}));
      return Array.isArray(value?.blocked) ? value.blocked : null;
    } catch {
      return null;
    }
  `);

/** Runs one group; a throw becomes one failed check instead of a lost run. */
async function group(check, name, body) {
  try {
    await body();
  } catch (error) {
    check(`${name} completes`, false, String(error?.message ?? error));
  }
}

async function mark(page) {
  const trace = await snapshot(page);
  return {
    transitions: trace.transitions.length,
    requests: trace.requests.length,
  };
}

/** Transitions and requests recorded since a mark. */
async function since(page, at) {
  const trace = await snapshot(page);
  return {
    trace,
    transitions: trace.transitions.slice(at.transitions),
    requests: trace.requests.slice(at.requests),
  };
}

const pathOf = (request) => String(request.path).split("?", 1)[0];
const meRequests = (requests) =>
  requests.filter((request) => pathOf(request).startsWith("/v1/me"));
const probesOf = (requests) =>
  requests.filter((request) => pathOf(request) === PROBE_PATH);
const typesOf = (transitions, type) =>
  transitions.filter((item) => item.type === type);

/** Waits for a transition of this type recorded after the mark. */
function waitForTransition(page, at, type, timeoutMs = 8000) {
  return waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.slice(${at.transitions}).some((item) => item.type === ${q(type)})`,
    timeoutMs,
  );
}

function installFastRelease(page, ms) {
  return page.evaluate(`
    window.__ARLET_E2E_NATIVE_SET_TIMEOUT__ ??= window.setTimeout;
    window.__ARLET_E2E_RELEASE_MS__ = ${ms};
    const native = window.__ARLET_E2E_NATIVE_SET_TIMEOUT__;
    window.setTimeout = (callback, delay, ...rest) =>
      native(callback, delay === 60000 ? window.__ARLET_E2E_RELEASE_MS__ : delay, ...rest);
    return true;`);
}

function restoreTimeouts(page) {
  return page.evaluate(`
    if (window.__ARLET_E2E_NATIVE_SET_TIMEOUT__) {
      window.setTimeout = window.__ARLET_E2E_NATIVE_SET_TIMEOUT__;
    }
    return true;`);
}

const uiOf = (page) =>
  page.evaluate(`
    return {
      title: document.querySelector(${q(NOW_PLAYING)})?.textContent ?? null,
      position: document.querySelector(${q(POSITION)})?.textContent ?? null,
      button: document.querySelector(${q(PLAY_BUTTON)})?.getAttribute("aria-label") ?? null,
      notice: Boolean(document.querySelector(${q(NOTICE)})),
      status: document.querySelector(${q(STATUS)})?.textContent.trim() ?? null,
    };`);

const buttonIs = (page, label, timeoutMs) =>
  waitFor(
    page,
    `document.querySelector(${q(PLAY_BUTTON)})?.getAttribute("aria-label") === ${q(label)}`,
    timeoutMs,
  );

const clickPlayButton = (page) =>
  page.evaluate(
    `document.querySelector(${q(PLAY_BUTTON)})?.click(); return true;`,
  );

/** Clicks a button inside the expired-sign-in banner. */
const clickNotice = (page, text) =>
  page.evaluate(`
    const button = [...document.querySelectorAll(${q(`${NOTICE} button`)})]
      .find((node) => node.textContent.trim() === ${q(text)});
    button?.click();
    return Boolean(button);`);

const noticeShown = (page, timeoutMs = 10_000) =>
  waitFor(page, `Boolean(document.querySelector(${q(NOTICE)}))`, timeoutMs);
const noticeGone = (page, timeoutMs = 15_000) =>
  waitFor(page, `!document.querySelector(${q(NOTICE)})`, timeoutMs);

const pinsOf = (page) =>
  page.evaluate(
    `return [...document.querySelectorAll(${q(PINS)})].map((node) => node.textContent.trim());`,
  );

const recentsOf = (page) =>
  page.evaluate(`return localStorage.getItem(${q(RECENT_KEY)});`);

function readAccountClearTrace(dataDir) {
  const tracePath = path.join(dataDir, ACCOUNT_CLEAR_TRACE_FILE);
  if (!fs.existsSync(tracePath)) return { records: [], error: "trace missing" };
  try {
    const text = fs.readFileSync(tracePath, "utf8");
    const records = text
      .split(/\r?\n/u)
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line));
    return { records };
  } catch (error) {
    return { records: [], error: String(error?.message ?? error) };
  }
}

/** Polls the trace until a record after `after` has this command and outcome. */
async function waitForTraceRecord(dataDir, command, outcome, after = 0) {
  const deadline = Date.now() + 15_000;
  let trace = readAccountClearTrace(dataDir);
  while (Date.now() < deadline) {
    trace = readAccountClearTrace(dataDir);
    if (
      trace.records
        .slice(after)
        .some(
          (record) => record.command === command && record.outcome === outcome,
        )
    ) {
      break;
    }
    await sleep(50);
  }
  return trace;
}

async function waitForAccountDataClearSettlement(
  page,
  dataDir,
  category,
  command,
) {
  const retryCount = command === "library_cache_clear" ? 2 : 1;
  const deadline = Date.now() + 15_000;
  let last = { settled: false, trace: readAccountClearTrace(dataDir) };
  while (Date.now() < deadline) {
    const trace = readAccountClearTrace(dataDir);
    const state = await page.evaluate(`
      const blocked = (() => {
        try {
          const value = JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}));
          return Array.isArray(value?.blocked) ? value.blocked : null;
        } catch {
          return null;
        }
      })();
      const toastShown = [...document.querySelectorAll(".action-toast-message")]
        .some((node) => node.textContent.includes("Account data clear failed"));
      return { blocked, toastShown };
    `);
    const records = trace.records;
    const count = (name, outcome) =>
      records.filter(
        (record) => record.command === name && record.outcome === outcome,
      ).length;
    const traceSettled =
      count(command, "injected_failure") >= retryCount &&
      ACCOUNT_DATA_CATEGORIES.filter((item) => item !== category).every(
        (item) => {
          const otherCommand =
            item === "library"
              ? "library_cache_clear"
              : item === "pins"
                ? "delete_pins"
                : "delete_playback_session";
          return count(otherCommand, "success") >= 1;
        },
      );
    const fenceSettled =
      Array.isArray(state.blocked) &&
      state.blocked.length === 1 &&
      state.blocked.includes(category);
    last = {
      settled: traceSettled && fenceSettled && state.toastShown,
      trace,
      blocked: state.blocked,
      toastShown: state.toastShown,
      expectedFaults: retryCount,
      observedFaults: count(command, "injected_failure"),
      successfulCommands: Object.fromEntries(
        ["library_cache_clear", "delete_pins", "delete_playback_session"].map(
          (name) => [name, count(name, "success")],
        ),
      ),
    };
    if (last.settled) return last;
    await sleep(50);
  }
  return last;
}

export async function clickSignOut(page) {
  const hasNotice = await page.evaluate(
    `return Boolean(document.querySelector(${q(NOTICE)}));`,
  );
  if (hasNotice) return clickNotice(page, "Sign out");
  const ready = await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign out")`,
  );
  if (!ready) return false;
  return page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Sign out");
    button?.click();
    return Boolean(button);`);
}

const openHash = async (page, hash, ready, timeoutMs = 10_000) => {
  await page.evaluate(`location.hash = ${q(hash)}; return true;`);
  return ready ? waitFor(page, ready, timeoutMs) : true;
};

/** Reloads with the fixture configured before the app starts, then waits for the shell. */
export async function reloadWithFixtureOptions(page, options) {
  const previousTimeOrigin = await page.evaluate(
    "return performance.timeOrigin;",
  );
  const injection = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const options = ${q(options)};
      window.__ARLET_E2E_MUSIC_OPTIONS__ = options;
      if (window.__ARLET_E2E_MUSIC__) {
        window.__ARLET_E2E_MUSIC__.configure(options);
        delete window.__ARLET_E2E_MUSIC_OPTIONS__;
      }
    })();`,
  });
  try {
    await page.send("Page.reload", { ignoreCache: true });
    const configured =
      options.startUnauthorized === true
        ? `${FIXTURE}.snapshot().configure !== null && ${FIXTURE}.snapshot().authorized === false`
        : `${FIXTURE}.snapshot().configure !== null`;
    return await waitFor(
      page,
      `performance.timeOrigin !== ${q(previousTimeOrigin)} && ${FIXTURE} && document.querySelector('.app-shell .player-bar') && ${configured}`,
      30_000,
    );
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: injection.identifier,
    });
  }
}

/** Reloads with /v1/me rejected so only account-local cached data could render. */
const reloadWithOfflineAccountData = (page) =>
  reloadWithFixtureOptions(page, { rejectMeStatus: 403 });

/** Queues and plays the two fixture songs, and reports 0:42 elapsed. */
async function startPlayback(page) {
  // The fixture's configuration and logs are read across this call.
  await leaveNoParkedQueue(page, { reset: false });
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    await music.setQueue({ songs: ${q(SONGS)} });
    await music.play();
    return true;`);
  const playing =
    (await buttonIs(page, "Pause")) &&
    (await waitFor(
      page,
      `document.querySelector(${q(NOW_PLAYING)})?.textContent === "Track A"`,
    ));
  await fixtureCall(page, "emitPlaybackTime", [SAVED_SECONDS]);
  const shown = await waitFor(
    page,
    `document.querySelector(${q(POSITION)})?.textContent === "0:42"`,
  );
  return playing && shown;
}

/**
 * Pauses through the player bar with the short handoff delay installed. The
 * native setTimeout is back before this returns, so Play never runs shortened.
 */
async function pauseWithFastRelease(page, releaseMs) {
  await installFastRelease(page, releaseMs);
  await clickPlayButton(page);
  const paused = await buttonIs(page, "Play");
  // The timer is armed on the state change; it keeps its shortened delay.
  await sleep(150);
  await restoreTimeouts(page);
  return paused;
}

async function openMenuAndClick(page, id, itemId) {
  await fixtureCall(page, "selectContext", [id]);
  const ready = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="${itemId}"]:not(:disabled)')`,
  );
  if (!ready) return false;
  await page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="${itemId}"]').click(); return true;`,
  );
  return true;
}

async function typeInto(page, selector, text) {
  await page.evaluate(
    `const input = document.querySelector(${q(selector)}); if (!input) return false; input.focus(); input.select(); return true;`,
  );
  await page.send("Input.insertText", { text });
}

async function pressEnter(page) {
  const common = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    text: "\r",
    ...common,
  });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
}

/** Runs one search so a recent search is saved for the signed-in account. */
async function saveRecentSearch(page) {
  await openHash(
    page,
    "#/search",
    `Boolean(document.querySelector('.search-form input[role="combobox"]'))`,
  );
  await typeInto(page, '.search-form input[role="combobox"]', "discovery");
  await pressEnter(page);
  await waitFor(
    page,
    `Boolean(document.querySelector(".search-top-section .search-tile-featured"))`,
    15_000,
  );
}

export async function pinFixturePlaylist(page) {
  await openHash(
    page,
    "#/playlist/playlist-1",
    `document.querySelector(".library-detail-hero h1")?.textContent?.startsWith("Fixture Playlist")`,
    15_000,
  );
  const pinnedAlready = (await pinsOf(page)).some((text) =>
    text.startsWith("Fixture Playlist"),
  );
  const clicked =
    pinnedAlready ||
    (await openMenuAndClick(
      page,
      { id: "playlist-1", kind: "playlist", source: "library" },
      "pin-playlist",
    ));
  const shown = await waitFor(
    page,
    `[...document.querySelectorAll(${q(PINS)})].some((node) => node.textContent.startsWith("Fixture Playlist"))`,
  );
  return clicked && shown;
}

export const pinKept = async (page) =>
  (await pinsOf(page)).some((text) => text.startsWith("Fixture Playlist"));

export const FIXTURE_PIN_ID = "playlist-1";
const SIGN_IN_BUTTON_READY = `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in" && !node.disabled)`;
const LIBRARY_LOOKUP_DONE = (at) =>
  `${FIXTURE}.snapshot().requests.slice(${at.requests}).some((item) => item.path === "/v1/me/library/playlists" && item.query?.ids !== undefined && item.completedAt)`;

/** The pin IDs in the saved pins file, read through the native command; null if unreadable. */
export async function storedPinIds(page) {
  try {
    const raw = await page.evaluate(
      `return await window.__TAURI_INTERNALS__.invoke("load_pins");`,
    );
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return (Array.isArray(parsed?.pins) ? parsed.pins : []).map(
      (pin) => pin.id,
    );
  } catch {
    return null;
  }
}

/** The persisted queue, or null when no queue is saved. */
async function savedPlaybackSession(page) {
  return page.evaluate(`
    const raw = await window.__TAURI_INTERNALS__.invoke("load_playback_session");
    if (raw === null || raw === undefined) return null;
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return parsed && Array.isArray(parsed.items) ? parsed : null;
  `);
}

/** Settings' Sign in button: a fresh sign-in, not Sign in again. True once Connected. */
export async function signInFromSettings(page) {
  await openHash(page, "#/settings", SIGN_IN_BUTTON_READY, 15_000);
  const clicked = await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Sign in" && !node.disabled);
    button?.click();
    return Boolean(button);`);
  const connected = await waitFor(
    page,
    `document.querySelector(${q(STATUS)})?.textContent.includes("Connected")`,
    15_000,
  );
  return clicked && connected;
}

/**
 * A fresh Sign in after MusicKit lost its token and Arlet restarted. The same
 * Apple ID keeps the pins; another Apple ID shows none of them, and a Sign out
 * leaves none to bring back.
 */
async function freshSignIn(page, check) {
  const pinned = await pinFixturePlaylist(page);
  const seeded = (await storedPinIds(page))?.includes(FIXTURE_PIN_ID) === true;
  check(
    "a fresh sign-in starts from a pinned playlist saved on disk",
    pinned && seeded,
    { pinned, seeded },
  );

  const restarted = await reloadWithFixtureOptions(page, {
    startUnauthorized: true,
  });
  await fixtureCall(page, "configure", [{ startUnauthorized: false }]);
  const lostToken = await snapshot(page);
  const savedAfterRestart = await storedPinIds(page);
  check(
    "a restart without the token starts signed out with the pins still saved",
    restarted &&
      lostToken.authorized === false &&
      Array.isArray(savedAfterRestart) &&
      savedAfterRestart.includes(FIXTURE_PIN_ID),
    { restarted, authorized: lostToken.authorized, saved: savedAfterRestart },
  );

  const sameAt = await mark(page);
  const sameSignedIn = await signInFromSettings(page);
  const sameLooked = await waitFor(page, LIBRARY_LOOKUP_DONE(sameAt), 10_000);
  const sameShown = await waitFor(
    page,
    `[...document.querySelectorAll(${q(PINS)})].some((node) => node.textContent.startsWith("Fixture Playlist"))`,
    10_000,
  );
  const sameSaved = await storedPinIds(page);
  const sameTrace = await since(page, sameAt);
  check(
    "a fresh Sign in to the same Apple ID keeps the pins on screen and on disk",
    sameSignedIn &&
      sameLooked &&
      sameShown &&
      Array.isArray(sameSaved) &&
      sameSaved.includes(FIXTURE_PIN_ID) &&
      sameTrace.transitions.some(
        (item) => item.type === "authorize" && item.popup === true,
      ),
    {
      sameSignedIn,
      sameLooked,
      sameShown,
      saved: sameSaved,
      types: sameTrace.transitions.map((item) => item.type),
    },
  );

  const otherRestarted = await reloadWithFixtureOptions(page, {
    startUnauthorized: true,
    otherAccount: true,
  });
  await fixtureCall(page, "configure", [{ startUnauthorized: false }]);
  const otherAt = await mark(page);
  const otherSignedIn = await signInFromSettings(page);
  const otherLooked = await waitFor(page, LIBRARY_LOOKUP_DONE(otherAt), 10_000);
  await sleep(800);
  const otherShown = await pinKept(page);
  const otherSaved = await storedPinIds(page);
  await fixtureCall(page, "configure", [{ otherAccount: false }]);
  check(
    "a fresh Sign in to another Apple ID shows and keeps none of the old pins",
    otherRestarted &&
      otherSignedIn &&
      otherLooked &&
      !otherShown &&
      Array.isArray(otherSaved) &&
      !otherSaved.includes(FIXTURE_PIN_ID),
    {
      otherRestarted,
      otherSignedIn,
      otherLooked,
      shown: otherShown,
      saved: otherSaved,
    },
  );

  const repinned = await pinFixturePlaylist(page);
  const signedOutClicked = await clickSignOut(page);
  const signedOut = await waitFor(page, SIGN_IN_BUTTON_READY, 15_000);
  const signedInAgain = await signInFromSettings(page);
  await sleep(1000);
  const afterSignOut = await pinKept(page);
  const savedAfterSignOut = await storedPinIds(page);
  check(
    "explicit Sign out and then Sign in ends with no old pins",
    repinned &&
      signedOutClicked &&
      signedOut &&
      signedInAgain &&
      !afterSignOut &&
      Array.isArray(savedAfterSignOut) &&
      !savedAfterSignOut.includes(FIXTURE_PIN_ID),
    {
      repinned,
      signedOut,
      signedInAgain,
      shown: afterSignOut,
      saved: savedAfterSignOut,
    },
  );
  // A restart without a token clears recent searches, and revocation expects one.
  await saveRecentSearch(page);
}

/**
 * A search saved while signed in is listed again after the app restarts. The
 * reload keeps the account signed in, so only the saved terms carry over.
 */
async function recentSearchesAfterRestart(page, check) {
  await saveRecentSearch(page);
  const restarted = await reloadWithFixtureOptions(page, {});
  await openHash(
    page,
    "#/search",
    `Boolean(document.querySelector('.search-form input[role="combobox"]'))`,
  );
  const boxEmpty = await page.evaluate(
    `return document.querySelector('.search-form input[role="combobox"]')?.value === "";`,
  );
  const shown = await waitFor(
    page,
    `[...document.querySelectorAll("#search-suggestions-list [role='option']")].some((node) => node.textContent.includes("discovery"))`,
    10_000,
  );
  const rows = await page.evaluate(
    `return [...document.querySelectorAll("#search-suggestions-list [role='option']")].map((node) => node.textContent.trim());`,
  );
  check(
    "recent searches are shown again after a restart",
    restarted && boxEmpty && shown,
    { restarted, boxEmpty, shown, rows },
  );
}

/** The cached playlist list still renders after the library is blocked. */
async function cachedLibraryShown(page) {
  await openHash(page, "#/library/playlists");
  return waitFor(
    page,
    `document.body.innerText.includes("Fixture Playlist")`,
    8000,
  );
}

/** Recreates persisted library, pin, and queue data before another clear case. */
async function seedAccountData(page) {
  const library = await cachedLibraryShown(page);
  const pinned = await pinFixturePlaylist(page);
  const playing = await startPlayback(page);
  await sleep(2500);
  return { library, pinned, playing };
}

async function saveScreenshot(page, artifactDir, name) {
  try {
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
      path.join(artifactDir, name),
      Buffer.from(shot.data, "base64"),
    );
  } catch {
    // The harness still writes its own screenshot at the end of the suite.
  }
}

/** Starts from a clean page: a fresh probe cooldown, signed in, a pin saved. */
async function prepare(page, check) {
  await fixtureCall(page, "reset");
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  const ready = await waitFor(
    page,
    `${FIXTURE} && document.querySelector('.app-shell .player-bar')`,
    30_000,
  );
  const connected = await waitFor(
    page,
    `document.querySelector(${q(STATUS)})?.textContent.includes("Connected")`,
    20_000,
  );
  const trace = await snapshot(page);
  check(
    "account session: MusicKit is configured with its error dialog suppressed",
    ready &&
      connected &&
      trace.configure?.suppressErrorDialog === true &&
      !JSON.stringify(trace.configure).includes("fixture-music-user-token"),
    { ready, connected, configure: trace.configure },
  );
  const pinned = await pinFixturePlaylist(page);
  check("account session: a playlist is pinned for the checks", pinned, {
    pinned,
  });
}

/** Pause past the delay, then Play, a short pause, and playing audio. */
async function handoff(page, check) {
  const started = await startPlayback(page);
  const at = await mark(page);
  const paused = await pauseWithFastRelease(page, FAST_RELEASE_MS);
  const stopped = await waitForTransition(page, at, "stop");
  // The fixture's stop echoes must not overwrite the parked queue.
  await sleep(400);
  const after = await since(page, at);
  const ui = await uiOf(page);
  check(
    "a pause past the delay stops MusicKit and leaves the UI on Track A at 0:42 paused",
    started &&
      paused &&
      stopped &&
      typesOf(after.transitions, "stop").length === 1 &&
      ui.title === "Track A" &&
      ui.position === "0:42" &&
      ui.button === "Play",
    { started, paused, stopped, ui, transitions: after.transitions },
  );

  const resumeAt = await mark(page);
  await clickPlayButton(page);
  const resumed = await waitForTransition(page, resumeAt, "play");
  const playing = await buttonIs(page, "Pause");
  const resume = await since(page, resumeAt);
  const types = resume.transitions.map((item) => item.type);
  const queueIndex = types.indexOf("setQueue");
  const seekIndex = types.indexOf("seekToTime");
  const playIndex = types.indexOf("play");
  const queued = resume.transitions[queueIndex];
  const seek = resume.transitions[seekIndex];
  check(
    "Play after the handoff queues the same songs at the same index, plays, and seeks to 0:42",
    resumed &&
      playing &&
      JSON.stringify(queued?.ids) === JSON.stringify(SONGS) &&
      queued?.index === 0 &&
      Math.abs((seek?.seconds ?? -1) - SAVED_SECONDS) < 1 &&
      queueIndex >= 0 &&
      queueIndex < playIndex &&
      queueIndex < seekIndex,
    { resumed, playing, types, queued, seek },
  );

  // A pause shorter than the delay is never handed back, and the timer left
  // from it must not fire once the audio is playing again.
  const shortAt = await mark(page);
  const shortPaused = await pauseWithFastRelease(page, SHORT_PAUSE_RELEASE_MS);
  await sleep(800);
  const resumeShortAt = await mark(page);
  await clickPlayButton(page);
  const shortResumed = await buttonIs(page, "Pause");
  const shortResume = await since(page, resumeShortAt);
  check(
    "a pause shorter than the delay resumes with plain play and no queue call",
    shortPaused &&
      shortResumed &&
      typesOf(shortResume.transitions, "setQueue").length === 0 &&
      typesOf(shortResume.transitions, "seekToTime").length === 0 &&
      typesOf(shortResume.transitions, "play").length >= 1,
    { shortPaused, shortResumed, types: shortResume.transitions },
  );
  await sleep(SHORT_PAUSE_RELEASE_MS + 600);
  const playingFor = await since(page, shortAt);
  const uiPlaying = await uiOf(page);
  check(
    "playing audio never gets a stop, even after the earlier pause timer would have fired",
    typesOf(playingFor.transitions, "stop").length === 0 &&
      uiPlaying.button === "Pause",
    { transitions: playingFor.transitions.map((item) => item.type), uiPlaying },
  );
}

/** A 403 on /v1/me: banner, one probe, parked queue, data kept, no more calls. */
async function expiry(page, check, artifactDir) {
  await saveRecentSearch(page);
  await openHash(page, "#/library/playlists");
  await startPlayback(page);
  const at = await mark(page);
  await fixtureCall(page, "configure", [{ rejectMeStatus: 403 }]);
  // Refresh the open view through the connection menu: it asks /v1/me.
  await page.evaluate(
    `document.querySelector(${q(STATUS)})?.click(); return true;`,
  );
  await waitFor(page, `Boolean(document.querySelector(".connection-popover"))`);
  await page.evaluate(`
    [...document.querySelectorAll(".connection-popover [role=menuitem]")]
      .find((node) => node.textContent.trim() === "Refresh this page")?.click();
    return true;`);
  const shown = await noticeShown(page);
  const stopped = await waitForTransition(page, at, "stop");
  await sleep(500);
  const after = await since(page, at);
  const ui = await uiOf(page);
  const alert = await page.evaluate(
    `return document.querySelector(${q(NOTICE)})?.getAttribute("role") ?? null;`,
  );
  check(
    "a 403 on /v1/me shows the sign-in banner and Sign in needed in the titlebar",
    shown && alert === "alert" && ui.status?.includes("Sign in needed"),
    { shown, alert, status: ui.status },
  );
  check(
    "expiry sends exactly one /v1/me/storefront probe",
    probesOf(after.requests).length === 1,
    { probes: probesOf(after.requests).length },
  );
  check(
    "expiry stops MusicKit and parks the queue paused at 0:42",
    stopped &&
      ui.title === "Track A" &&
      ui.position === "0:42" &&
      ui.button === "Play",
    { stopped, ui },
  );
  await saveScreenshot(
    page,
    artifactDir,
    "screenshot-account-session-expired.png",
  );

  const libraryShown = await cachedLibraryShown(page);
  const pins = await pinKept(page);
  const recents = await recentsOf(page);
  check(
    "expiry keeps the cached library, pins and recent searches",
    libraryShown && pins && String(recents).includes("discovery"),
    { libraryShown, pins, recents },
  );

  const quietAt = await mark(page);
  for (const hash of ["#/library/albums", "#/home", "#/library/playlists"]) {
    await openHash(page, hash);
    await sleep(500);
  }
  await sleep(1000);
  const quiet = await since(page, quietAt);
  check(
    "no /v1/me request goes out while the sign-in is expired",
    meRequests(quiet.requests).length === 0,
    { paths: meRequests(quiet.requests).map(pathOf) },
  );
  return at;
}

/** Sign in again: each successful popup isolates prior account data. */
async function signInAgain(page, check) {
  await fixtureCall(page, "configure", [{ otherAccount: true }]);
  const at = await mark(page);
  const clicked = await clickNotice(page, "Sign in again");
  const cleared = await noticeGone(page);
  const connected = await waitFor(
    page,
    `${q(STATUS)} && document.querySelector(${q(STATUS)}).textContent.includes("Connected") && !document.querySelector(${q(NOTICE)}) && !document.querySelector('.account-card button[data-action="cancel-sign-in"]')`,
    15_000,
  );
  const after = await since(page, at);
  const unauthorizeIndex = after.transitions.findIndex(
    (item) => item.type === "unauthorize",
  );
  const authorizeIndex = after.transitions.findIndex(
    (item) => item.type === "authorize" && item.popup === true,
  );
  check(
    "Sign in again unauthorizes first, then opens the sign-in window (popup)",
    clicked &&
      unauthorizeIndex >= 0 &&
      authorizeIndex > unauthorizeIndex &&
      !after.transitions.some(
        (item) => item.type === "authorize" && item.popup === false,
      ),
    { clicked, types: after.transitions },
  );
  const ui = await uiOf(page);
  check(
    "after Sign in again the banner clears and the title says Connected",
    cleared && connected && !ui.notice && ui.status?.includes("Connected"),
    { cleared, connected, ui },
  );
  const pins = await storedPinIds(page);
  const session = await savedPlaybackSession(page);
  check(
    "expired-session Sign in again clears the old account pins and parked queue",
    Array.isArray(pins) &&
      pins.length === 0 &&
      session === null &&
      ui.title === "Nothing playing",
    { ui, pins, session },
  );
  await fixtureCall(page, "configure", [{ otherAccount: false }]);
  const refetched = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${at.requests}).some((item) => String(item.path).startsWith("/v1/me/library"))`,
    10_000,
  );
  check("Sign in again refetches the library", refetched, {});

  const playAfterReauth = await startPlayback(page);
  await sleep(2500);
  const pinned = await pinFixturePlaylist(page);
  const pinsBeforeHealthyReauth = await storedPinIds(page);
  const sessionBeforeHealthyReauth = await savedPlaybackSession(page);
  check(
    "healthy-session reauthorization starts with old account data persisted",
    playAfterReauth &&
      pinned &&
      pinsBeforeHealthyReauth?.includes(FIXTURE_PIN_ID) === true &&
      Array.isArray(sessionBeforeHealthyReauth?.items) &&
      sessionBeforeHealthyReauth.items.length > 0,
    {
      playAfterReauth,
      pinned,
      pinsBeforeHealthyReauth,
      sessionBeforeHealthyReauth,
    },
  );

  await fixtureCall(page, "configure", [{ otherAccount: true }]);
  await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    15_000,
  );
  const healthyReauthAt = await mark(page);
  const healthyReauthClicked = await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Sign in again" && !node.disabled);
    button?.click();
    return Boolean(button);`);
  const popup = await waitForTransition(page, healthyReauthAt, "authorize");
  const reauthReady = await waitFor(
    page,
    `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled) && !document.querySelector('.account-card button[data-action="cancel-sign-in"]') && document.querySelector(${q(STATUS)})?.textContent.includes("Connected")`,
    15_000,
  );
  const afterHealthyReauth = await uiOf(page);
  const healthyPins = await storedPinIds(page);
  const healthySession = await savedPlaybackSession(page);
  const healthyTrace = await since(page, healthyReauthAt);
  check(
    "healthy-session Sign in again clears pins and the saved queue for another account",
    healthyReauthClicked &&
      popup &&
      reauthReady &&
      healthyTrace.transitions.some(
        (item) => item.type === "authorize" && item.popup === true,
      ) &&
      Array.isArray(healthyPins) &&
      healthyPins.length === 0 &&
      healthySession === null &&
      afterHealthyReauth.title === "Nothing playing",
    {
      healthyReauthClicked,
      popup,
      reauthReady,
      ui: afterHealthyReauth,
      pins: healthyPins,
      session: healthySession,
      types: healthyTrace.transitions.map((item) => item.type),
    },
  );
  await fixtureCall(page, "configure", [{ otherAccount: false }]);
}

/** A parked station resumes as a station, not as loose songs. */
async function station(page, check) {
  await openHash(page, "#/home");
  const startAt = await mark(page);
  const clicked = await openMenuAndClick(page, "nav-multi", "start-station");
  const queued = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.slice(${startAt.transitions}).some((item) => item.type === "setQueue" && item.options?.url)`,
  );
  // The fixture queues no songs for a station URL; a playing song stands in
  // for the one a real station would be on.
  await fixtureCall(page, "setCurrentTrack", ["song-e"]);
  const onSong = await waitFor(
    page,
    `document.querySelector(${q(NOW_PLAYING)})?.textContent === "Track E"`,
  );
  await fixtureCall(page, "emitPlaybackTime", [SAVED_SECONDS]);
  await waitFor(
    page,
    `document.querySelector(${q(POSITION)})?.textContent === "0:42"`,
  );
  const pauseAt = await mark(page);
  const paused = await pauseWithFastRelease(page, FAST_RELEASE_MS);
  const stopped = await waitForTransition(page, pauseAt, "stop");
  await sleep(300);
  const resumeAt = await mark(page);
  await clickPlayButton(page);
  const resumed = await waitForTransition(page, resumeAt, "play");
  const resume = await since(page, resumeAt);
  const queuedAgain = resume.transitions.find(
    (item) => item.type === "setQueue",
  );
  check(
    "a parked station resumes with a station-shaped setQueue",
    clicked &&
      queued &&
      onSong &&
      paused &&
      stopped &&
      resumed &&
      queuedAgain?.options?.url === SONG_STATION_URL &&
      !queuedAgain.shape.includes("items") &&
      !queuedAgain.shape.includes("songs"),
    { clicked, queued, onSong, paused, stopped, resumed, queuedAgain },
  );
}

/** MEDIA_LICENSE with a healthy token: friendly error, one probe, no banner. */
async function licenseError(page, check, lastProbeAt) {
  const wait = lastProbeAt + PROBE_COOLDOWN_MS + 1500 - (await pageNow(page));
  if (wait > 0) await sleep(wait);
  const at = await mark(page);
  await fixtureCall(page, "failCurrentItem", ["MEDIA_LICENSE"]);
  const errorShown = await waitFor(
    page,
    `Boolean(document.querySelector(".player-error"))`,
  );
  const probed = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${at.requests}).some((item) => String(item.path).split("?", 1)[0] === ${q(PROBE_PATH)})`,
  );
  await sleep(1000);
  const after = await since(page, at);
  const message = await page.evaluate(
    `return document.querySelector(".player-error")?.getAttribute("title") ?? "";`,
  );
  const visible = await page.evaluate(
    `return document.querySelector(".player-error")?.textContent ?? "";`,
  );
  const ui = await uiOf(page);
  check(
    "MEDIA_LICENSE with a healthy token shows a friendly error and no banner",
    errorShown &&
      !ui.notice &&
      /couldn.t start playback/i.test(message) &&
      !/MEDIA_LICENSE|-1003/.test(`${message} ${visible}`),
    { errorShown, notice: ui.notice, message, visible },
  );
  check(
    "MEDIA_LICENSE with a healthy token sends exactly one probe",
    probed && probesOf(after.requests).length === 1,
    { probed, probes: probesOf(after.requests).length },
  );
  // A fresh playing item clears the error and its pending release timer.
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  await buttonIs(page, "Pause", 5000);
}

const pageNow = (page) => page.evaluate("return Date.now();");

/** Starts "Sign in again" from Settings; the authorize popup is expected to hold. */
async function startHeldSignInAgain(page) {
  const ready = await waitFor(
    page,
    `[...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    15_000,
  );
  const clicked = await page.evaluate(`
    const button = [...document.querySelectorAll(".account-card button")]
      .find((node) => node.textContent.trim() === "Sign in again" && !node.disabled);
    button?.click();
    return Boolean(button);`);
  return { ready, clicked };
}

/** Cancels the pending re-auth from the account card, leaving its popup held. */
async function cancelHeldSignInAgain(page) {
  const clicked = await page.evaluate(`
    const button = document.querySelector('.account-card button[data-action="cancel-sign-in"]');
    button?.click();
    return Boolean(button);`);
  const cleared = await waitFor(
    page,
    `!document.querySelector('.account-card button[data-action="cancel-sign-in"]')`,
    8000,
  );
  return { clicked, cleared };
}

/**
 * Overlapping failed "Sign in again" popups keep the account data fenced until
 * every attempt fails, then restore the pre-transition fence so the next
 * startup keeps the user's library cache, pins and saved queue.
 */
async function overlappingSignIns(page, check) {
  const seed = await seedAccountData(page);
  const seedPins = await storedPinIds(page);
  const seedSession = await savedPlaybackSession(page);
  check(
    "overlapping sign-in checks start with persisted library, pins and queue",
    seed.library &&
      seed.pinned &&
      seed.playing &&
      Array.isArray(seedPins) &&
      seedPins.includes(FIXTURE_PIN_ID) &&
      Array.isArray(seedSession?.items) &&
      seedSession.items.length > 0,
    { ...seed, pins: seedPins, session: seedSession },
  );

  await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    15_000,
  );
  await fixtureCall(page, "configure", [{ hangAuthorize: true }]);
  const first = await startHeldSignInAgain(page);
  const firstHeld = await waitFor(
    page,
    `${FIXTURE}.snapshot().authorizeHeld === 1`,
    8000,
  );
  const firstCancelled = await cancelHeldSignInAgain(page);
  const noticeAfterCancel = await noticeShown(page);
  const fenceAfterCancel = await accountDataFence(page);
  check(
    "cancelling one overlapping Sign in again keeps the data fenced while its popup is held",
    first.ready &&
      first.clicked &&
      firstHeld &&
      firstCancelled.clicked &&
      firstCancelled.cleared &&
      noticeAfterCancel &&
      Array.isArray(fenceAfterCancel) &&
      ACCOUNT_DATA_CATEGORIES.every((category) =>
        fenceAfterCancel.includes(category),
      ),
    {
      first,
      firstHeld,
      firstCancelled,
      noticeAfterCancel,
      fence: fenceAfterCancel,
    },
  );

  const second = await clickNotice(page, "Sign in again");
  const secondHeld = await waitFor(
    page,
    `${FIXTURE}.snapshot().authorizeHeld === 2`,
    8000,
  );
  const pendingSecond = await waitFor(
    page,
    `Boolean(document.querySelector('.account-card button[data-action="cancel-sign-in"]'))`,
    8000,
  );
  await fixtureCall(page, "configure", [
    { hangAuthorize: false, rejectAuthorize: true },
  ]);
  const releasedBoth = await fixtureCall(page, "releaseAuthorize");
  const settledBoth = await waitFor(
    page,
    `${FIXTURE}.snapshot().authorizeHeld === 0 && !document.querySelector('.account-card button[data-action="cancel-sign-in"]')`,
    15_000,
  );
  const fenceRestored = await waitFor(
    page,
    `(() => {
      try {
        const value = JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}));
        return Array.isArray(value?.blocked) && value.blocked.length === 0;
      } catch {
        return false;
      }
    })()`,
    5000,
  );
  const fenceAfterBoth = await accountDataFence(page);
  const traceAfterBoth = await snapshot(page);
  const rejectedAfterBoth = traceAfterBoth.transitions.filter(
    (item) => item.type === "authorize" && item.rejected === true,
  ).length;
  const pinsAfterBoth = await pinsOf(page);
  check(
    "rejecting both overlapping Sign in again popups restores the fence without clearing data",
    second &&
      secondHeld &&
      pendingSecond &&
      releasedBoth === 2 &&
      settledBoth &&
      fenceRestored &&
      Array.isArray(fenceAfterBoth) &&
      fenceAfterBoth.length === 0 &&
      rejectedAfterBoth === 2 &&
      (await pinKept(page)),
    {
      second,
      secondHeld,
      pendingSecond,
      releasedBoth,
      settledBoth,
      fenceRestored,
      fence: fenceAfterBoth,
      rejected: rejectedAfterBoth,
      pins: pinsAfterBoth,
    },
  );

  const restarted = await reloadWithOfflineAccountData(page);
  const libraryShown = await cachedLibraryShown(page);
  const pinShown = await waitFor(
    page,
    `[...document.querySelectorAll(${q(PINS)})].some((node) => node.textContent.startsWith("Fixture Playlist"))`,
    10_000,
  );
  const pinsAfterReload = await storedPinIds(page);
  const sessionAfterReload = await savedPlaybackSession(page);
  const fenceAfterReload = await accountDataFence(page);
  check(
    "after a reload following overlapping failed sign-ins, library, pins and queue are still saved",
    restarted &&
      libraryShown &&
      pinShown &&
      Array.isArray(pinsAfterReload) &&
      pinsAfterReload.includes(FIXTURE_PIN_ID) &&
      Array.isArray(sessionAfterReload?.items) &&
      sessionAfterReload.items.length > 0 &&
      Array.isArray(fenceAfterReload) &&
      fenceAfterReload.length === 0,
    {
      restarted,
      libraryShown,
      pinShown,
      pins: pinsAfterReload,
      session: sessionAfterReload,
      fence: fenceAfterReload,
    },
  );

  const healthy = await reloadWithFixtureOptions(page, {});
  const connected = await waitFor(
    page,
    `document.querySelector(${q(STATUS)})?.textContent.includes("Connected") && ${FIXTURE}.snapshot().authorized === true`,
    20_000,
  );
  const reseeded = await seedAccountData(page);
  check(
    "persisted data is ready again before the early-rejection overlap check",
    healthy &&
      connected &&
      reseeded.library &&
      reseeded.pinned &&
      reseeded.playing,
    { healthy, connected, reseeded },
  );

  await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    15_000,
  );
  await fixtureCall(page, "configure", [{ hangAuthorize: true }]);
  const firstAgain = await startHeldSignInAgain(page);
  const firstAgainHeld = await waitFor(
    page,
    `${FIXTURE}.snapshot().authorizeHeld === 1`,
    8000,
  );
  const firstAgainCancelled = await cancelHeldSignInAgain(page);
  const noticeAgain = await noticeShown(page);
  const secondAgain = await clickNotice(page, "Sign in again");
  const secondAgainHeld = await waitFor(
    page,
    `${FIXTURE}.snapshot().authorizeHeld === 2`,
    8000,
  );
  await fixtureCall(page, "configure", [
    { hangAuthorize: false, rejectAuthorize: true },
  ]);
  const releasedFirst = await fixtureCall(page, "releaseAuthorize", [1]);
  const firstRejected = await waitFor(
    page,
    `(() => {
      const trace = ${FIXTURE}.snapshot();
      return trace.authorizeHeld === 1 &&
        trace.transitions.filter((item) => item.type === "authorize" && item.rejected === true).length === 1;
    })()`,
    8000,
  );
  await sleep(150);
  const fenceWhileSecondPending = await accountDataFence(page);
  const secondPending = await waitFor(
    page,
    `Boolean(document.querySelector('.account-card button[data-action="cancel-sign-in"]')) && ${FIXTURE}.snapshot().authorizeHeld === 1`,
    5000,
  );
  check(
    "when the first overlapping popup rejects while the second is pending, the data stays fenced",
    firstAgain.ready &&
      firstAgain.clicked &&
      firstAgainHeld &&
      firstAgainCancelled.clicked &&
      firstAgainCancelled.cleared &&
      noticeAgain &&
      secondAgain &&
      secondAgainHeld &&
      releasedFirst === 1 &&
      firstRejected &&
      secondPending &&
      Array.isArray(fenceWhileSecondPending) &&
      ACCOUNT_DATA_CATEGORIES.every((category) =>
        fenceWhileSecondPending.includes(category),
      ),
    {
      firstAgain,
      firstAgainHeld,
      firstAgainCancelled,
      noticeAgain,
      secondAgain,
      secondAgainHeld,
      releasedFirst,
      firstRejected,
      secondPending,
      fence: fenceWhileSecondPending,
    },
  );

  const releasedSecond = await fixtureCall(page, "releaseAuthorize", [1]);
  const secondSettled = await waitFor(
    page,
    `(() => {
      const trace = ${FIXTURE}.snapshot();
      return trace.authorizeHeld === 0 &&
        !document.querySelector('.account-card button[data-action="cancel-sign-in"]') &&
        trace.transitions.filter((item) => item.type === "authorize" && item.rejected === true).length === 2;
    })()`,
    15_000,
  );
  const fenceAfterSecond = await waitFor(
    page,
    `(() => {
      try {
        const value = JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}));
        return Array.isArray(value?.blocked) && value.blocked.length === 0;
      } catch {
        return false;
      }
    })()`,
    5000,
  );
  const fenceAfterEarlyRejection = await accountDataFence(page);
  const pinsAfterEarlyRejection = await storedPinIds(page);
  const sessionAfterEarlyRejection = await savedPlaybackSession(page);
  check(
    "when the second overlapping popup rejects, the fence is restored and the data stays",
    releasedSecond === 1 &&
      secondSettled &&
      fenceAfterSecond &&
      Array.isArray(fenceAfterEarlyRejection) &&
      fenceAfterEarlyRejection.length === 0 &&
      Array.isArray(pinsAfterEarlyRejection) &&
      pinsAfterEarlyRejection.includes(FIXTURE_PIN_ID) &&
      Array.isArray(sessionAfterEarlyRejection?.items) &&
      sessionAfterEarlyRejection.items.length > 0,
    {
      releasedSecond,
      secondSettled,
      fenceAfterSecond,
      fence: fenceAfterEarlyRejection,
      pins: pinsAfterEarlyRejection,
      session: sessionAfterEarlyRejection,
    },
  );

  await fixtureCall(page, "configure", [
    { hangAuthorize: false, rejectAuthorize: false },
  ]);
  const recovered = await reloadWithFixtureOptions(page, {});
  const healthyAgain = await waitFor(
    page,
    `document.querySelector(${q(STATUS)})?.textContent.includes("Connected") && ${FIXTURE}.snapshot().authorized === true`,
    20_000,
  );
  check(
    "overlapping failed sign-ins leave the app signed in and healthy",
    recovered && healthyAgain,
    { recovered, healthyAgain },
  );
}

/**
 * The app stops while a sign-in window is still open (quit, reload, crash).
 * Failure modes: the next start deletes the library cache, pins and queue
 * although no account changed; they are kept but pins, read as empty while
 * fenced, stay hidden; a window that did finish (MusicKit holds a token at the
 * next start) keeps the previous account's data.
 */
async function signInLeftOpen(page, check) {
  const openWindow = async () => {
    await openHash(page, "#/settings");
    await fixtureCall(page, "configure", [{ hangAuthorize: true }]);
    const started = await startHeldSignInAgain(page);
    const held = await waitFor(
      page,
      `${FIXTURE}.snapshot().authorizeHeld === 1`,
      8000,
    );
    return started.clicked && held;
  };
  const cacheMeta = () =>
    page.evaluate(
      `return await window.__TAURI_INTERNALS__.invoke("library_cache_get_meta", { scope: "current-account" });`,
    );
  const fenceEmpty = `(() => {
    try {
      return JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}))?.blocked?.length === 0;
    } catch {
      return false;
    }
  })()`;

  const seed = await seedAccountData(page);
  const metaBefore = await cacheMeta();
  const open = await openWindow();
  const cancelled = await cancelHeldSignInAgain(page);
  // MusicKit holds no token while its window is open, so none at the next start.
  const restarted = await reloadWithFixtureOptions(page, {
    startUnauthorized: true,
  });
  const settled = await waitFor(page, fenceEmpty, 15_000);
  const pinShown = await waitFor(
    page,
    `[...document.querySelectorAll(${q(PINS)})].some((node) => node.textContent.startsWith("Fixture Playlist"))`,
    10_000,
  );
  const pins = await storedPinIds(page);
  const session = await savedPlaybackSession(page);
  const metaAfter = await cacheMeta();
  const fence = await accountDataFence(page);
  check(
    "a restart with a sign-in window open and no account change keeps the library cache, pins and queue",
    seed.library &&
      seed.pinned &&
      seed.playing &&
      Boolean(metaBefore) &&
      open &&
      cancelled.clicked &&
      restarted &&
      settled &&
      pinShown &&
      pins?.includes(FIXTURE_PIN_ID) === true &&
      session?.items?.length > 0 &&
      Boolean(metaAfter),
    {
      seed,
      metaBefore: Boolean(metaBefore),
      open,
      cancelled,
      restarted,
      settled,
      pinShown,
      pins,
      queued: session?.items?.length ?? null,
      metaAfter: Boolean(metaAfter),
      fence,
    },
  );

  const healthy = await reloadWithFixtureOptions(page, {});
  const reseeded = await seedAccountData(page);
  const openAgain = await openWindow();
  // A token at the next start means a window finished: the account may differ.
  const changed = await reloadWithFixtureOptions(page, {});
  const cleared = await waitFor(
    page,
    `${fenceEmpty} && document.querySelector(${q(STATUS)})?.textContent.includes("Connected")`,
    20_000,
  );
  const oldPins = await storedPinIds(page);
  const oldSession = await savedPlaybackSession(page);
  check(
    "a restart after a sign-in window finished clears the previous pins and queue",
    healthy &&
      reseeded.pinned &&
      reseeded.playing &&
      openAgain &&
      changed &&
      cleared &&
      oldPins?.length === 0 &&
      oldSession === null,
    {
      healthy,
      reseeded,
      openAgain,
      changed,
      cleared,
      pins: oldPins,
      queued: oldSession?.items?.length ?? null,
    },
  );
}

/**
 * Sign out while the Apple window is still open, then Sign in. Failure mode:
 * the button does nothing, with no window and no message.
 */
async function signInWithOldWindowOpen(page, check) {
  await openHash(page, "#/settings");
  await fixtureCall(page, "configure", [{ hangAuthorize: true }]);
  const started = await startHeldSignInAgain(page);
  const held = await waitFor(
    page,
    `${FIXTURE}.snapshot().authorizeHeld === 1`,
    8000,
  );
  const signedOut = await clickSignOut(page);
  const ready = await waitFor(page, SIGN_IN_BUTTON_READY, 15_000);
  const clicked = await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Sign in" && !node.disabled);
    button?.click();
    return Boolean(button);`);
  const told = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent === "Close the Apple Music sign-in window first.")`,
    5000,
  );
  check(
    "Sign in while an old Apple window is open after Sign out says to close it",
    started.clicked && held && signedOut && ready && clicked && told,
    { started, held, signedOut, ready, clicked, told },
  );
  await fixtureCall(page, "configure", [
    { hangAuthorize: false, rejectAuthorize: true },
  ]);
  await fixtureCall(page, "releaseAuthorize");
  await waitFor(page, `${FIXTURE}.snapshot().authorizeHeld === 0`, 8000);
  await restoreSignedIn(page, check);
}

/** MusicKit revokes the token: banner, a closed window, then Sign out. */
async function revocation(page, check, artifactDir, dataDir) {
  // Earlier account changes cleared the recent searches this check keeps.
  await saveRecentSearch(page);
  await openHash(page, "#/home");
  const initialSeed = await seedAccountData(page);
  check(
    "persisted library, pins, and queue are seeded before the first clear failure",
    initialSeed.library && initialSeed.pinned && initialSeed.playing,
    initialSeed,
  );
  await fixtureCall(page, "emitAuthorizationStatus", [false]);
  const shown = await noticeShown(page);
  const recents = await recentsOf(page);
  const ui = await uiOf(page);
  check(
    "MusicKit revocation shows the banner and keeps recents and pins",
    shown &&
      ui.status?.includes("Sign in needed") &&
      (await pinKept(page)) &&
      String(recents).includes("discovery"),
    { shown, status: ui.status, recents, pins: await pinsOf(page) },
  );

  // Closing the sign-in window must not leave Arlet half signed in.
  await fixtureCall(page, "configure", [{ rejectAuthorize: true }]);
  const at = await mark(page);
  await clickNotice(page, "Sign in again");
  const rejected = await waitForTransition(page, at, "authorize");
  const settled = await waitFor(
    page,
    `[...document.querySelectorAll(${q(`${NOTICE} button`)})].some((node) => node.textContent.trim() === "Sign in again")`,
  );
  const afterClose = await uiOf(page);
  const trace = await snapshot(page);
  check(
    "a closed sign-in window keeps the expired state, the banner and the data",
    rejected &&
      settled &&
      afterClose.notice &&
      (await pinKept(page)) &&
      String(await recentsOf(page)).includes("discovery") &&
      trace.authorized === false,
    { rejected, settled, afterClose, authorized: trace.authorized },
  );
  // Only after a failed sign-in: that is when MusicKit would put up its own.
  const dialog = await page.evaluate(
    `return Boolean(document.querySelector("#musickit-dialog"));`,
  );
  check(
    "account session: no MusicKit error dialog exists",
    rejected && !dialog,
    { rejected, dialog },
  );
  await fixtureCall(page, "configure", [{ rejectAuthorize: false }]);

  // Failure modes: each rejected clear leaves only its category fenced, and
  // the fence still hides its data after WebView startup reads the same profile.
  const failureCases = [
    { category: "library", command: "library_cache_clear" },
    { category: "pins", command: "delete_pins" },
    { category: "queue", command: "delete_playback_session" },
  ];
  for (let index = 0; index < failureCases.length; index += 1) {
    const failureCase = failureCases[index];
    if (!failureCase) continue;
    if (index > 0) {
      await restoreSignedIn(page, check);
      const clearedFence = await page.evaluate(`
        try {
          const value = JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}));
          return Array.isArray(value?.blocked) ? value.blocked : null;
        } catch {
          return null;
        }`);
      check(
        `successful fresh sign-in clears the prior ${failureCase.category} fence`,
        Array.isArray(clearedFence) && clearedFence.length === 0,
        { fence: clearedFence },
      );
      const seeded = await seedAccountData(page);
      check(
        `persisted account data is ready before the ${failureCase.category} clear failure`,
        seeded.library && seeded.pinned && seeded.playing,
        seeded,
      );
    }

    const faultPath = path.join(dataDir, ACCOUNT_CLEAR_FAULT_FILE);
    const tracePath = path.join(dataDir, ACCOUNT_CLEAR_TRACE_FILE);
    fs.rmSync(tracePath, { force: true });
    fs.writeFileSync(
      faultPath,
      JSON.stringify({ command: failureCase.command }),
    );
    let clicked = false;
    let settlement;
    try {
      clicked = await clickSignOut(page);
      settlement = await waitForAccountDataClearSettlement(
        page,
        dataDir,
        failureCase.category,
        failureCase.command,
      );
      check(
        `${failureCase.category} native rejection is observed after all category clears settle`,
        clicked && settlement.settled,
        { clicked, settlement },
      );
      if (fs.existsSync(tracePath)) {
        fs.copyFileSync(
          tracePath,
          path.join(artifactDir, `account-clear-${failureCase.category}.jsonl`),
        );
      }
      if (!settlement.settled) break;

      const signedOut = await openHash(
        page,
        "#/library/recent",
        `document.body.innerText.includes("Sign in to view your library")`,
        15_000,
      );
      const finalUi = await uiOf(page);
      const finalRecents = await recentsOf(page);
      const fence = await page.evaluate(`
      try {
        const value = JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}));
        return Array.isArray(value?.blocked) ? value.blocked : null;
      } catch {
        return null;
      }`);
      const finalTrace = await snapshot(page);
      check(
        `${failureCase.category} clear failure leaves only that account category fenced`,
        clicked &&
          signedOut &&
          !finalUi.notice &&
          Array.isArray(fence) &&
          ACCOUNT_DATA_CATEGORIES.every((category) =>
            category === failureCase.category
              ? fence.includes(category)
              : !fence.includes(category),
          ) &&
          settlement.trace.records.filter(
            (record) =>
              record.command === failureCase.command &&
              record.outcome === "injected_failure",
          ).length >= settlement.expectedFaults &&
          settlement.successfulCommands[failureCase.command] === 0 &&
          settlement.successfulCommands["library_cache_clear"] >=
            (failureCase.category === "library" ? 0 : 1) &&
          settlement.successfulCommands.delete_pins >=
            (failureCase.category === "pins" ? 0 : 1) &&
          settlement.successfulCommands.delete_playback_session >=
            (failureCase.category === "queue" ? 0 : 1) &&
          (finalRecents === null || JSON.parse(finalRecents).length === 0) &&
          finalUi.title === "Nothing playing" &&
          finalTrace.authorized === false &&
          finalTrace.transitions.some((item) => item.type === "unauthorize"),
        {
          clicked,
          signedOut,
          finalUi,
          finalRecents,
          fence,
          settlement,
        },
      );

      // The fault stays through this reload, so the startup retry is rejected.
      // The trace is cleared first, so its records are the startup ones only.
      fs.rmSync(tracePath, { force: true });
      const restarted = await reloadWithOfflineAccountData(page);
      const rejectedTrace = await waitForTraceRecord(
        dataDir,
        failureCase.command,
        "injected_failure",
      );
      await openHash(page, "#/library/playlists");
      const libraryHidden = !(await waitFor(
        page,
        `document.body.innerText.includes("Fixture Playlist")`,
        1500,
      ));
      const restartedPins = await pinsOf(page);
      const restartedUi = await uiOf(page);
      const restartedFence = await page.evaluate(`
      try {
        const value = JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}));
        return Array.isArray(value?.blocked) ? value.blocked : null;
      } catch {
        return null;
      }`);
      check(
        `startup retry of the ${failureCase.category} clear is rejected while the fault is kept`,
        restarted &&
          rejectedTrace.records.some(
            (record) =>
              record.command === failureCase.command &&
              record.outcome === "injected_failure",
          ) &&
          libraryHidden &&
          restartedPins.length === 0 &&
          restartedUi.title === "Nothing playing" &&
          Array.isArray(restartedFence) &&
          restartedFence.length === 1 &&
          restartedFence[0] === failureCase.category,
        {
          restarted,
          trace: rejectedTrace,
          libraryHidden,
          pins: restartedPins,
          ui: restartedUi,
          fence: restartedFence,
        },
      );

      // Without the fault, the next startup retry clears the category and lifts
      // its fence. The trace length taken here tells the two startups apart.
      const rejectedCount = readAccountClearTrace(dataDir).records.length;
      fs.rmSync(faultPath, { force: true });
      const recovered = await reloadWithOfflineAccountData(page);
      const retryTrace = await waitForTraceRecord(
        dataDir,
        failureCase.command,
        "success",
        rejectedCount,
      );
      await openHash(page, "#/library/playlists");
      const recoveredLibraryHidden = !(await waitFor(
        page,
        `document.body.innerText.includes("Fixture Playlist")`,
        1500,
      ));
      const recoveredPins = await pinsOf(page);
      const recoveredUi = await uiOf(page);
      const recoveredFence = await page.evaluate(`
      try {
        const value = JSON.parse(localStorage.getItem(${q(ACCOUNT_DATA_FENCE_KEY)}));
        return Array.isArray(value?.blocked) ? value.blocked : null;
      } catch {
        return null;
      }`);
      check(
        `startup retry of the ${failureCase.category} clear succeeds and lifts its fence`,
        recovered &&
          retryTrace.records
            .slice(rejectedCount)
            .some(
              (record) =>
                record.command === failureCase.command &&
                record.outcome === "success",
            ) &&
          Array.isArray(recoveredFence) &&
          recoveredFence.length === 0,
        {
          recovered,
          trace: retryTrace,
          fence: recoveredFence,
        },
      );
      check(
        `restart after the ${failureCase.category} retry still hides the previous data`,
        recoveredLibraryHidden &&
          recoveredPins.length === 0 &&
          recoveredUi.title === "Nothing playing",
        {
          libraryHidden: recoveredLibraryHidden,
          pins: recoveredPins,
          ui: recoveredUi,
        },
      );
      if (fs.existsSync(tracePath)) {
        fs.copyFileSync(
          tracePath,
          path.join(
            artifactDir,
            `account-clear-${failureCase.category}-restart.jsonl`,
          ),
        );
      }
    } finally {
      fs.rmSync(faultPath, { force: true });
    }
  }
}

/** Leaves the app signed in with the fixture authorized and unrejected. */
async function restoreSignedIn(page, check) {
  await fixtureCall(page, "configure", [
    { rejectMeStatus: 0, rejectAuthorize: false },
  ]);
  await openHash(page, "#/settings");
  const wasSignedOut = await page.evaluate(`
    return !document.querySelector(${q(NOTICE)}) &&
      ![...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign out");`);
  let signedOut = wasSignedOut;
  if (!wasSignedOut) {
    const clickedOut = await clickSignOut(page);
    const signInReady = await waitFor(
      page,
      `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in" && !node.disabled)`,
      15_000,
    );
    signedOut = clickedOut && signInReady;
  }
  const signInReady = await waitFor(
    page,
    `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in" && !node.disabled)`,
    15_000,
  );
  const signInAction = signInReady
    ? await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Sign in" && !node.disabled);
    const label = button?.textContent.trim() ?? null;
    const disabled = button?.disabled ?? null;
    const accepted = Boolean(button && !disabled);
    if (accepted) button.click();
    return { accepted, label, disabled };`)
    : { accepted: false, label: null, disabled: null };
  const signedIn =
    (await waitFor(
      page,
      `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign out")`,
      15_000,
    )) && !(await uiOf(page)).notice;
  const trace = await snapshot(page);
  check(
    "account session ends signed in and healthy for the next suite",
    signedOut && signInAction.accepted && signedIn && trace.authorized === true,
    {
      signedOut,
      signInReady,
      signInAction,
      signedIn,
      authorized: trace.authorized,
    },
  );
}

/** Stream handoff and expired sign-in checks (see the header). */
export async function runAccountSession({ page, check, artifactDir, dataDir }) {
  try {
    await group(check, "account session setup", () => prepare(page, check));
    await group(check, "stream handoff", () => handoff(page, check));
    let expiredAt;
    await group(check, "sign-in expiry", async () => {
      expiredAt = await expiry(page, check, artifactDir);
    });
    await group(check, "sign in again", () => signInAgain(page, check));
    await group(check, "recent searches after restart", () =>
      recentSearchesAfterRestart(page, check),
    );
    await group(check, "station handoff", () => station(page, check));
    // The expiry probe is the last one sent so far; the license check needs
    // the cooldown (30 s on the app's own clock) to have passed.
    const probeTimes = expiredAt
      ? (await snapshot(page)).requests
          .filter((request) => pathOf(request) === PROBE_PATH)
          .map((request) => request.startedAt)
      : [];
    const lastProbeAt = probeTimes.length ? Math.max(...probeTimes) : 0;
    await group(check, "license error with a healthy token", () =>
      licenseError(page, check, lastProbeAt),
    );
    await group(check, "fresh sign-in after the token is lost", () =>
      freshSignIn(page, check),
    );
    await group(check, "overlapping failed sign-ins", () =>
      overlappingSignIns(page, check),
    );
    await group(check, "sign-in left open across a restart", () =>
      signInLeftOpen(page, check),
    );
    await group(check, "sign in with an old window open", () =>
      signInWithOldWindowOpen(page, check),
    );
    await group(check, "revocation", () =>
      revocation(page, check, artifactDir, dataDir),
    );
  } finally {
    await restoreTimeouts(page);
    fs.rmSync(path.join(dataDir, ACCOUNT_CLEAR_FAULT_FILE), { force: true });
    await group(check, "account session cleanup", () =>
      restoreSignedIn(page, check),
    );
    await fixtureCall(page, "reset");
  }
}
