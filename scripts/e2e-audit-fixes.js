#!/usr/bin/env node
// Audit-fix behaviour against the MusicKit fixture (docs/TESTING.md "Audit
// fixes"): the unattended playback cap and its activity re-arm, a native
// pause event, cancelling a stuck sign-in (and that an abandoned attempt does
// not block expiry), the notice stack, the clipboard fallback, and a parked
// station that cannot be scrubbed, a manual Sign in again that is cancelled or
// rejected, a token MusicKit drops silently, and a parked queue that resumes
// in saved order with shuffle on, and a parked queue that keeps every song
// before its Play for Previous, Repeat All and Playing Next. Timers are
// remapped only while a check needs them and restored after; the suite ends
// signed in and healthy.
// Offline auto-reload, the ratings caps and the updater are code-reviewed
// (TESTING.md).

import {
  borrowClipboard,
  readCopiedText,
  REPORT_PREFIX,
  restoreClipboard,
} from "./e2e-clipboard.js";
import {
  answerQueueQuestion,
  openQueueDrawer,
  fixtureCall,
  sleep,
  waitFor as pollFor,
  leaveNoParkedQueue,
} from "./e2e-helpers.js";
import {
  confirmSignOut,
  FIXTURE_PIN_ID,
  pinFixturePlaylist,
  storedPinIds,
} from "./e2e-account-session.js";
import fs from "node:fs";
import path from "node:path";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const NOW_PLAYING = ".player-bar .player-track-copy strong";
const POSITION = ".player-progress span";
const PLAY_BUTTON = ".play-button";
const STATUS = ".titlebar-status";
const NOTICE = ".session-expired-notice";
const SCRUBBER = 'input[aria-label="Playback position"]';
const SONGS = ["song-a", "song-c"];
const SAVED_SECONDS = 42;
// Must match IDLE_PLAYBACK_LIMIT_MS in src/app/idle-guard.ts.
const IDLE_LIMIT_MS = 14_400_000;
// Must match the 1-min stream handoff delay in src/app/stream-release.ts.
const RELEASE_DELAY_MS = 60_000;
// The idle cap stand-in. The check's timing relies on the two values below.
const IDLE_TEST_MS = 6000;
const RELEASE_FAST_MS = 400;
const IDLE_NOTICE = "Paused after 4 hours without activity.";

const q = (value) => JSON.stringify(value);
const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 50);
const snapshot = (page) => fixtureCall(page, "snapshot");
const sleepUntil = (at) => sleep(Math.max(0, at - Date.now()));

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

/** Transitions recorded since a mark. */
async function since(page, at) {
  const trace = await snapshot(page);
  return { transitions: trace.transitions.slice(at.transitions) };
}

const typesOf = (transitions, type) =>
  transitions.filter((item) => item.type === type);

const waitForTransition = (page, at, type, timeoutMs = 8000) =>
  waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.slice(${at.transitions}).some((item) => item.type === ${q(type)})`,
    timeoutMs,
  );

/**
 * Remaps the two delays this suite shortens. Each override reads the map at
 * call time, so a check can change it; restoreTimers puts the native one back.
 */
function installTimers(page, { idleMs, releaseMs }) {
  return page.evaluate(`
    window.__ARLET_E2E_NATIVE_SET_TIMEOUT__ ??= window.setTimeout;
    const native = window.__ARLET_E2E_NATIVE_SET_TIMEOUT__;
    window.__ARLET_AUDIT_TIMER_MAP__ = {
      ${IDLE_LIMIT_MS}: ${idleMs ?? IDLE_LIMIT_MS},
      ${RELEASE_DELAY_MS}: ${releaseMs ?? RELEASE_DELAY_MS},
    };
    window.setTimeout = (callback, delay, ...rest) =>
      native(callback, window.__ARLET_AUDIT_TIMER_MAP__[delay] ?? delay, ...rest);
    return true;`);
}

function restoreTimers(page) {
  return page.evaluate(`
    if (window.__ARLET_E2E_NATIVE_SET_TIMEOUT__) {
      window.setTimeout = window.__ARLET_E2E_NATIVE_SET_TIMEOUT__;
    }
    delete window.__ARLET_AUDIT_TIMER_MAP__;
    return true;`);
}

const clickPlayButton = (page) =>
  page.evaluate(
    `document.querySelector(${q(PLAY_BUTTON)})?.click(); return true;`,
  );

const buttonIs = (page, label, timeoutMs = 8000) =>
  waitFor(
    page,
    `document.querySelector(${q(PLAY_BUTTON)})?.getAttribute("aria-label") === ${q(label)}`,
    timeoutMs,
  );

const noticeShown = (page, timeoutMs = 10_000) =>
  waitFor(page, `Boolean(document.querySelector(${q(NOTICE)}))`, timeoutMs);
const noticeGone = (page, timeoutMs = 15_000) =>
  waitFor(page, `!document.querySelector(${q(NOTICE)})`, timeoutMs);

const statusText = (page) =>
  page.evaluate(
    `return document.querySelector(${q(STATUS)})?.textContent.trim() ?? null;`,
  );

/** Queues the two fixture songs and plays them. */
async function playSongs(page) {
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    await music.setQueue({ songs: ${q(SONGS)} });
    await music.play();
    return true;`);
  return buttonIs(page, "Pause");
}

/** Pauses through the player bar, with the stream handoff delay shortened. */
async function pauseWithFastRelease(page) {
  await installTimers(page, { releaseMs: RELEASE_FAST_MS });
  await clickPlayButton(page);
  const paused = await buttonIs(page, "Play");
  // The timer is armed on the state change; it keeps its shortened delay.
  await sleep(150);
  await restoreTimers(page);
  return paused;
}

async function openHash(page, hash, ready, timeoutMs = 10_000) {
  await page.evaluate(`location.hash = ${q(hash)}; return true;`);
  return ready ? waitFor(page, ready, timeoutMs) : true;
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

/** Emits a system-media event the way the Rust side does. */
const emitNative = (page, event, payload) =>
  page.evaluate(
    `return window.__ARLET_E2E_TAURI_EVENTS__.emit(${q(event)}, ${q(payload)}) > 0;`,
  );

/**
 * 4 h of playback with no activity pauses with a notice. Then a keydown during
 * playback re-arms the timer: no pause before the re-armed delay, and one
 * pause after it. Timing: the keydown lands 2 s after Play, so the first timer
 * would fire at 6 s and the re-armed one at 8 s. The check reads at 7 s, one
 * second clear of each.
 * Then a song change does not restart the count: 3 s after a Play with no
 * input, the fixture reports loading and then playing. The pause must land by
 * 7.5 s after Play (the timer armed at Play fires at 6 s); a timer re-armed by
 * the playing state would fire near 9 s.
 */
async function idleCap(page, check, artifactDir) {
  // A queue left playing by an earlier scenario has its idle timer armed at the
  // real 4-hour limit. Pause it first, so the next Play arms the shortened one.
  const playingBefore = await page.evaluate(
    `return document.querySelector(${q(PLAY_BUTTON)})?.getAttribute("aria-label") === "Pause";`,
  );
  if (playingBefore) {
    await pauseWithFastRelease(page);
    await buttonIs(page, "Play", 5000);
  }
  await installTimers(page, { idleMs: IDLE_TEST_MS });
  const started = await playSongs(page);
  // A playback that began before the shortened timer was mapped can keep its
  // real-limit timer, because the guard only re-arms on a status change. An
  // activity event re-arms it at the mapped delay, as a user input does.
  await page.evaluate(
    `window.dispatchEvent(new Event("pointerdown")); return true;`,
  );
  const at = await mark(page);
  const paused = await buttonIs(page, "Play", IDLE_TEST_MS + 6000);
  const notice = await waitFor(
    page,
    `document.body.innerText.includes(${q(IDLE_NOTICE)})`,
    5000,
  );
  // Let a second pause, if any, land before counting.
  await sleep(1000);
  const pauses = typesOf((await since(page, at)).transitions, "pause");
  await saveScreenshot(page, artifactDir, "screenshot-audit-fixes-idle.png");
  check(
    "idle cap: playback with no activity pauses once, with the 4-hour notice",
    started && paused && notice && pauses.length === 1,
    { started, paused, notice, pauses: pauses.length },
  );

  // Activity re-arms the timer. The idle pause above left no timer behind.
  const resumeAt = Date.now();
  await clickPlayButton(page);
  const resumed = await buttonIs(page, "Pause", 5000);
  const beforeActivity = await mark(page);
  await sleepUntil(resumeAt + 2000);
  await page.evaluate(
    `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true })); return true;`,
  );
  await sleepUntil(resumeAt + 7000);
  const stillPlaying = await page.evaluate(
    `return document.querySelector(${q(PLAY_BUTTON)})?.getAttribute("aria-label") === "Pause";`,
  );
  const noPauseYet = typesOf(
    (await since(page, beforeActivity)).transitions,
    "pause",
  );
  check(
    "a keydown re-arms the idle timer: no pause in the window after activity",
    resumed && stillPlaying && noPauseYet.length === 0,
    { resumed, stillPlaying, pausesAfterActivity: noPauseYet.length },
  );
  const pausedAfterIdle = await buttonIs(page, "Play", 12_000);
  check("the re-armed idle timer pauses once activity stops", pausedAfterIdle, {
    pausedAfterIdle,
  });

  // A song change between two playing states. Play starts the timer; the
  // loading and playing reports 3 s in must leave it running, so the pause
  // lands at 6 s, not 9 s.
  const songChangeAt = await mark(page);
  const songStart = Date.now();
  await clickPlayButton(page);
  const songPlaying = await buttonIs(page, "Pause", 5000);
  await sleepUntil(songStart + 3000);
  await fixtureCall(page, "emitPlaybackState", [1]);
  await fixtureCall(page, "emitPlaybackState", [2]);
  const songPaused = await buttonIs(page, "Play", 12_000);
  const pausedAfterMs = Date.now() - songStart;
  const songNotice = await waitFor(
    page,
    `document.body.innerText.includes(${q(IDLE_NOTICE)})`,
    5000,
  );
  // Let a second pause, if any, land before counting.
  await sleep(1000);
  const songPauses = typesOf(
    (await since(page, songChangeAt)).transitions,
    "pause",
  );
  check(
    "idle cap: a song change does not restart the 4-hour count",
    songPlaying &&
      songPaused &&
      songNotice &&
      songPauses.length === 1 &&
      pausedAfterMs <= IDLE_TEST_MS + 1500,
    {
      songPlaying,
      songPaused,
      songNotice,
      pauses: songPauses.length,
      pausedAfterMs,
    },
  );

  // The timer expires while MusicKit reports loading between songs: the
  // expiry is remembered and fires as soon as playing resumes, once, with the
  // pause and notice following promptly rather than arming four fresh hours.
  // Failure modes: the expiry is forgotten (no prompt pause or notice), it
  // fires twice, or the notice or pause arrives late.
  const loadingMark = await mark(page);
  await page.evaluate(`
    window.__ARLET_IDLE_NOTICES__ = [];
    window.__ARLET_IDLE_ON_NOTICE__ = (event) =>
      window.__ARLET_IDLE_NOTICES__.push(event.detail);
    window.addEventListener("arlet:action-notice", window.__ARLET_IDLE_ON_NOTICE__);
    return true;
  `);
  const loadingPlayAt = Date.now();
  const loadingStarted = await clickPlayButton(page);
  const loadingPlaying = await buttonIs(page, "Pause", 5000);
  await sleepUntil(loadingPlayAt + 2000);
  await fixtureCall(page, "emitPlaybackState", [1]);
  await sleepUntil(loadingPlayAt + IDLE_TEST_MS + 500);
  const loadingStillHeld = await page.evaluate(`
    return {
      pauses: window.__ARLET_E2E_MUSIC__.snapshot().transitions
        .slice(${loadingMark.transitions})
        .filter((item) => item.type === "pause").length,
      notices: window.__ARLET_IDLE_NOTICES__.length,
    };
  `);
  const loadingPlayingAgainAt = Date.now();
  await fixtureCall(page, "emitPlaybackState", [2]);
  const loadingPauseLanded = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions
      .slice(${loadingMark.transitions})
      .some((item) => item.type === "pause")`,
    2000,
  );
  const loadingPauseDelay = Date.now() - loadingPlayingAgainAt;
  await sleep(1000);
  const loadingResult = await page.evaluate(`
    const notices = [...window.__ARLET_IDLE_NOTICES__];
    window.removeEventListener("arlet:action-notice", window.__ARLET_IDLE_ON_NOTICE__);
    delete window.__ARLET_IDLE_ON_NOTICE__;
    delete window.__ARLET_IDLE_NOTICES__;
    return {
      pauses: window.__ARLET_E2E_MUSIC__.snapshot().transitions
        .slice(${loadingMark.transitions})
        .filter((item) => item.type === "pause").length,
      notices,
      button: document.querySelector(".play-button")?.getAttribute("aria-label") ?? null,
    };
  `);
  check(
    "idle cap: an expiry during loading pauses promptly once when playing resumes",
    loadingStarted &&
      loadingPlaying &&
      loadingStillHeld.pauses === 0 &&
      loadingStillHeld.notices === 0 &&
      loadingPlayingAgainAt > loadingPlayAt + IDLE_TEST_MS &&
      loadingPauseLanded &&
      loadingPauseDelay <= 1500 &&
      loadingResult.pauses === 1 &&
      loadingResult.button === "Play" &&
      loadingResult.notices.length === 1 &&
      loadingResult.notices[0] === IDLE_NOTICE,
    {
      loadingStarted,
      loadingPlaying,
      loadingStillHeld,
      loadingPauseLanded,
      loadingPauseDelay,
      loadingResult,
    },
  );

  // Restored before Play, so the next timer uses the real limit.
  await restoreTimers(page);
  await clickPlayButton(page);
  check(
    "Play resumes after the idle pause",
    await buttonIs(page, "Pause", 5000),
    {},
  );
}

/** A native pause event (suspend, output change) pauses playing audio. */
async function nativePause(page, check) {
  const playing = await buttonIs(page, "Pause", 5000);
  const at = await mark(page);
  const emitted = await emitNative(page, "windows-media-control", "pause");
  const paused = await buttonIs(page, "Play", 5000);
  const pauses = typesOf((await since(page, at)).transitions, "pause");
  check(
    "a windows-media-control pause event pauses playback",
    playing && emitted && paused && pauses.length >= 1,
    { playing, emitted, paused, pauses: pauses.length },
  );
  await clickPlayButton(page);
  await buttonIs(page, "Pause", 5000);
}

/**
 * A "connection back" event with MusicKit already initialized must not
 * reload the app (the reload exists only after a failed init).
 */
async function onlineWithoutOutage(page, check) {
  await page.evaluate(`
    window.__ARLET_AUDIT_MARK__ = Date.now();
    window.dispatchEvent(new Event("online"));
    return true;`);
  await sleep(1500);
  const survived = await page.evaluate(
    `return typeof window.__ARLET_AUDIT_MARK__ === "number";`,
  );
  check(
    "a connection return with MusicKit healthy does not reload the app",
    survived,
    {
      survived,
    },
  );
}

/**
 * The diagnostics copy must say "Copied" within 6 s with the report on the
 * clipboard. The log names the path. Failure modes: an image or a file list is
 * written over; the owner's text is not put back and nobody notices; a copy that
 * never writes passes because the app only reported a busy clipboard.
 */
async function clipboardCopy(page, check, logDir) {
  const shown = await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll("button")].some((node) => node.textContent.includes("Copy diagnostics report"))`,
    15_000,
  );
  const clipboard = await borrowClipboard(page);
  if (!clipboard.writable) {
    check("the copy check is skipped to keep what the owner copied", true, {
      shown,
      skipped: clipboard.reason,
      kind: clipboard.kind,
    });
    return;
  }
  let outcome = { copied: false, busy: false };
  let elapsed;
  let report;
  try {
    const clickedAt = Date.now();
    await page.evaluate(`
      [...document.querySelectorAll("button")]
        .find((node) => node.textContent.includes("Copy diagnostics report"))
        ?.click();
      return true;`);
    while (Date.now() - clickedAt < 6000) {
      outcome = await page.evaluate(`
        return {
          copied: [...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Copied"),
          busy: [...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("clipboard is busy")),
        };`);
      if (outcome.copied || outcome.busy) break;
      await sleep(100);
    }
    elapsed = Date.now() - clickedAt;
    report = await readCopiedText(page, REPORT_PREFIX);
  } finally {
    const restored = restoreClipboard(clipboard.previous, report);
    check(
      "the clipboard is restored or left safe after Copy diagnostics",
      ["restored", "cleared", "changed"].includes(restored),
      { restored, hadPreviousText: clipboard.previous !== null },
    );
  }
  // Observed, not asserted: the log names the path that ran, when readable.
  const logFile = path.join(logDir, "arlet.log");
  let paths = [];
  for (let attempt = 0; attempt < 10 && paths.length === 0; attempt += 1) {
    await sleep(300);
    try {
      paths = fs
        .readFileSync(logFile, "utf8")
        .split(/\r?\n/)
        .filter((line) => /[Cc]lipboard/.test(line))
        .slice(-3);
    } catch {
      paths = [];
    }
  }
  const reportCopied = report !== undefined;
  check(
    "copy answers within 6 s with Copied and the report on the clipboard",
    shown && outcome.copied && reportCopied && elapsed <= 6000,
    { shown, ...outcome, reportCopied, elapsedMs: elapsed, logged: paths },
  );
}

/** An expired sign-in: the notice, the cancel controls, and the handoff. */
async function cancelSignIn(page, check, artifactDir) {
  await fixtureCall(page, "configure", [{ hangAuthorize: true }]);
  await fixtureCall(page, "emitAuthorizationStatus", [false]);
  const shown = await noticeShown(page);
  const cancelButton = `Boolean(document.querySelector('${NOTICE} button[data-action="cancel-sign-in"]'))`;

  // Attempt 1: the window never reports back, so the call stays held.
  await page.evaluate(
    `document.querySelector('${NOTICE} .primary-button')?.click(); return true;`,
  );
  const pending = await waitFor(
    page,
    `document.querySelector('${NOTICE} .primary-button')?.textContent.trim() === "Signing in…" && ${cancelButton}`,
    10_000,
  );
  const held = (await snapshot(page)).authorizeHeld;
  await saveScreenshot(
    page,
    artifactDir,
    "screenshot-audit-fixes-sign-in-pending.png",
  );

  // Every "Signing in…" state carries a Cancel. Titlebar and Settings too.
  await page.evaluate(
    `document.querySelector(${q(STATUS)})?.click(); return true;`,
  );
  const titlebarCancel = await waitFor(
    page,
    `Boolean(document.querySelector('.connection-popover button[role="menuitem"][data-action="cancel-sign-in"]'))`,
    5000,
  );
  await page.evaluate(`
    if (document.querySelector(".connection-popover")) {
      document.querySelector(${q(STATUS)})?.click();
    }
    return true;`);
  await openHash(page, "#/settings");
  const settingsCancel = await waitFor(
    page,
    `Boolean(document.querySelector('.account-card button[data-action="cancel-sign-in"]'))`,
    8000,
  );
  await openHash(page, "#/home");
  check(
    "a sign-in in progress shows Cancel in the notice, titlebar and Settings",
    shown && pending && held === 1 && titlebarCancel && settingsCancel,
    { shown, pending, held, titlebarCancel, settingsCancel },
  );

  await page.evaluate(
    `document.querySelector('${NOTICE} button[data-action="cancel-sign-in"]')?.click(); return true;`,
  );
  const cleared = await waitFor(
    page,
    `document.querySelector('${NOTICE} .primary-button')?.textContent.trim() === "Sign in again" && !document.querySelector('${NOTICE} .primary-button').disabled && !${cancelButton}`,
    5000,
  );
  check(
    "Cancel clears the pending state; the sign-in buttons work again",
    cleared &&
      (await noticeShown(page, 1000)) &&
      (await snapshot(page)).authorizeHeld === 1,
    { cleared, held: (await snapshot(page)).authorizeHeld },
  );

  // Attempt 1 is still open, so Sign in takes it up instead of asking Apple
  // again: MusicKit would end only one of two attempts.
  const askedBefore = (await snapshot(page)).transitions.length;
  await page.evaluate(
    `document.querySelector('${NOTICE} .primary-button')?.click(); return true;`,
  );
  const takenUp = await waitFor(
    page,
    `document.querySelector('${NOTICE} .primary-button')?.textContent.trim() === "Signing in…" && ${cancelButton}`,
    5000,
  );
  await sleep(500);
  const afterSecond = await snapshot(page);
  const askedAgain = afterSecond.transitions
    .slice(askedBefore)
    .filter((item) => ["authorize", "unauthorize"].includes(item.type))
    .map((item) => item.type);
  await page.evaluate(
    `document.querySelector('${NOTICE} button[data-action="cancel-sign-in"]')?.click(); return true;`,
  );
  const clearedAgain = await waitFor(page, `!${cancelButton}`, 5000);
  check(
    "Sign in during a cancelled attempt that is still open takes it up",
    takenUp &&
      afterSecond.authorizeHeld === 1 &&
      askedAgain.length === 0 &&
      clearedAgain,
    { takenUp, held: afterSecond.authorizeHeld, askedAgain, clearedAgain },
  );

  // The abandoned call finishes later: the user did sign in, so the session
  // becomes healthy and the notice clears.
  await fixtureCall(page, "configure", [{ hangAuthorize: false }]);
  const released = await fixtureCall(page, "releaseAuthorize");
  const healed = await waitFor(
    page,
    `!document.querySelector(${q(NOTICE)}) && document.querySelector(${q(STATUS)})?.textContent.includes("Connected") && !document.querySelector('.account-card button[data-action="cancel-sign-in"]') && window.__ARLET_E2E_MUSIC__.snapshot().authorized === true`,
    15_000,
  );
  const healthy = (await statusText(page))?.includes("Connected") === true;
  check(
    "an abandoned sign-in that completes later still signs in",
    released === 1 &&
      healed &&
      healthy &&
      (await snapshot(page)).authorized === true,
    { released, healed, healthy },
  );

  // A later expiry is still detected: the abandoned attempt blocks nothing.
  await fixtureCall(page, "emitAuthorizationStatus", [false]);
  const expiredAgain = await noticeShown(page);
  const stack = await page.evaluate(`
    const stack = document.querySelector(".notice-stack");
    const notice = document.querySelector(${q(NOTICE)});
    const rect = notice?.getBoundingClientRect();
    return {
      inStack: Boolean(stack && notice && stack.contains(notice)),
      column: stack ? getComputedStyle(stack).flexDirection === "column" : false,
      onScreen: Boolean(rect && rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight),
      stackHeight: stack?.getBoundingClientRect().height ?? null,
    };`);
  check("a session expiry after the cancels is still detected", expiredAgain, {
    expiredAgain,
  });
  // Token-expiry notice is not forced (see TESTING.md): only the container.
  check(
    "the notice stack holds the expired-sign-in notice in a column on screen",
    stack.inStack && stack.column && stack.onScreen,
    stack,
  );
  await saveScreenshot(page, artifactDir, "screenshot-audit-fixes-expired.png");

  // Sign in again to finish. The stack takes no space once the notice clears.
  await page.evaluate(
    `document.querySelector('${NOTICE} .primary-button')?.click(); return true;`,
  );
  const restored = await noticeGone(page, 15_000);
  const emptyStack = await page.evaluate(
    `return document.querySelector(".notice-stack")?.getBoundingClientRect().height ?? 0;`,
  );
  check(
    "after the sign-in completes the notice stack takes no space",
    restored && emptyStack === 0,
    { restored, emptyStack },
  );
}

/** A parked station: the scrubber is disabled and seek does not move it. */
async function parkedStation(page, check) {
  await openHash(page, "#/home");
  const startAt = await mark(page);
  const clicked = await openMenuAndClick(page, "nav-multi", "start-station");
  const queued = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.slice(${startAt.transitions}).some((item) => item.type === "setQueue" && item.options?.url)`,
  );
  // The fixture queues no songs for a station URL; a playing song stands in.
  await fixtureCall(page, "setCurrentTrack", ["song-e"]);
  await waitFor(
    page,
    `document.querySelector(${q(NOW_PLAYING)})?.textContent === "Track E"`,
  );
  await fixtureCall(page, "emitPlaybackTime", [SAVED_SECONDS]);
  await waitFor(
    page,
    `document.querySelector(${q(POSITION)})?.textContent === "0:42"`,
  );
  const pauseAt = await mark(page);
  const paused = await pauseWithFastRelease(page);
  const stopped = await waitForTransition(page, pauseAt, "stop");
  await sleep(300);

  const before = await page.evaluate(`return {
    position: document.querySelector(${q(POSITION)})?.textContent ?? null,
    disabled: document.querySelector(${q(SCRUBBER)})?.disabled ?? null,
  };`);
  const seekAt = await mark(page);
  // Disabled controls swallow user clicks, so the change event is dispatched
  // directly: the handler must still drop the seek.
  await page.evaluate(`
    const input = document.querySelector(${q(SCRUBBER)});
    if (input) {
      input.value = "5";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return true;`);
  await sleep(600);
  const after = await page.evaluate(`return {
    position: document.querySelector(${q(POSITION)})?.textContent ?? null,
  };`);
  const seeks = typesOf((await since(page, seekAt)).transitions, "seekToTime");
  check(
    "a parked station cannot be scrubbed and a seek does not move the position",
    clicked &&
      queued &&
      paused &&
      stopped &&
      before.position === "0:42" &&
      before.disabled === true &&
      after.position === "0:42" &&
      seeks.length === 0,
    {
      clicked,
      queued,
      paused,
      stopped,
      before,
      after,
      seeks: seeks.length,
    },
  );

  // Play resumes the station. The parked seek was dropped, so it is not replayed.
  const resumeAt = await mark(page);
  await clickPlayButton(page);
  const resumed = await waitForTransition(page, resumeAt, "play");
  const playing = await buttonIs(page, "Pause", 5000);
  const resumeSeeks = typesOf(
    (await since(page, resumeAt)).transitions,
    "seekToTime",
  );
  check(
    "Play after a parked station resumes without a seek",
    resumed && playing && resumeSeeks.length === 0,
    { resumed, playing, resumeSeeks: resumeSeeks.length },
  );
}

/**
 * Signs in through Settings when the app is not connected (a previous suite
 * can leave it signed out). Returns whether the titlebar reads Connected.
 */
async function ensureSignedIn(page) {
  const connected = () =>
    page.evaluate(
      `return document.querySelector(${q(STATUS)})?.textContent.includes("Connected") === true;`,
    );
  if (await connected()) return true;
  await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in" || node.textContent.trim() === "Sign out")`,
    15_000,
  );
  await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Sign in");
    button?.click();
    return true;`);
  await waitFor(
    page,
    `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign out")`,
    15_000,
  );
  await openHash(page, "#/home");
  return waitFor(
    page,
    `document.querySelector(${q(STATUS)})?.textContent.includes("Connected") === true`,
    15_000,
  );
}

const CANCEL_LINE = "Apple Music sign-in expired: sign-in cancelled";
const REAUTH_LINE =
  "Apple Music sign-in expired: re-auth did not finish with a user token";
const TOKEN_LINE =
  "Apple Music sign-in expired: MusicKit no longer holds a user token";
const PARKED_ALBUM = "album-1";
const PARKED_QUEUE = ["album-a", "album-b", "album-c", "album-d"];
const PARKED_START = 1;

/** The provider queue's song IDs, playing index and active song, as MusicKit holds them. */
const providerQueue = (page) =>
  page.evaluate(`
    const queue = window.__ARLET_E2E_MUSIC__.snapshot().queue;
    return { ids: queue.items.map((item) => item.id), index: queue.index, activeId: queue.activeId };`);
/** The same songs in any order. */
const sameSetIds = (actual, expected) =>
  JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort());

/** Lines of arlet.log containing text in this E2E run's explicit log directory. */
function logCount(logDir, text) {
  const logFile = path.join(logDir, "arlet.log");
  try {
    return fs.readFileSync(logFile, "utf8").split(text).length - 1;
  } catch {
    return 0;
  }
}

/** Waits until arlet.log holds more copies of text than before. */
async function logGrew(logDir, text, before) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (logCount(logDir, text) > before) return true;
    await sleep(250);
  }
  return false;
}

const clickSettingsSignIn = (page) =>
  page.evaluate(`
    [...document.querySelectorAll(".account-card button")]
      .find((node) => node.textContent.trim() === "Sign in again")?.click();
    return true;`);

const clickSettingsCancel = (page) =>
  page.evaluate(
    `document.querySelector('.account-card button[data-action="cancel-sign-in"]')?.click(); return true;`,
  );

const clickNoticeSignIn = (page) =>
  page.evaluate(
    `document.querySelector('${NOTICE} .primary-button')?.click(); return true;`,
  );

const noticeNow = (page) =>
  page.evaluate(`return Boolean(document.querySelector(${q(NOTICE)}));`);

/** Sends one Play-bar transport button (Previous song or Next song). */
const clickTransport = (page, label) =>
  page.evaluate(
    `document.querySelector('button[aria-label="${label}"]')?.click(); return true;`,
  );

/** setQueue calls recorded since a mark, with their song IDs and start index. */
async function queuedSince(page, at) {
  const trace = await snapshot(page);
  return trace.transitions
    .slice(at.transitions)
    .filter((item) => item.type === "setQueue")
    .map((item) => ({
      ids: item.ids,
      index: item.index,
      shuffle: item.shuffle,
    }));
}

/**
 * A manual "Sign in again" on a healthy session (Settings). A cancel expires
 * it unless MusicKit still holds a token; a failed attempt expires it and the
 * notice signs in again. An abandoned attempt that completes clears it.
 */
async function reauthFailures(page, check, logDir) {
  await ensureSignedIn(page);
  await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again")`,
    15_000,
  );

  // A cancel while MusicKit is unauthorized expires the session.
  const cancelBefore = logCount(logDir, CANCEL_LINE);
  await fixtureCall(page, "configure", [{ hangAuthorize: true }]);
  await clickSettingsSignIn(page);
  const pending = await waitFor(
    page,
    `Boolean(document.querySelector('.account-card button[data-action="cancel-sign-in"]'))`,
    8000,
  );
  const held = (await snapshot(page)).authorizeHeld;
  await clickSettingsCancel(page);
  const expired = await noticeShown(page, 8000);
  const logged = await logGrew(logDir, CANCEL_LINE, cancelBefore);
  const unauthorized = (await snapshot(page)).authorized === false;
  check(
    "a cancelled Sign in again on a healthy session shows the expired notice",
    pending && held === 1 && expired && logged && unauthorized,
    { pending, held, expired, logged, unauthorized },
  );
  await fixtureCall(page, "configure", [{ hangAuthorize: false }]);
  const released = await fixtureCall(page, "releaseAuthorize");
  const healed = await noticeGone(page, 15_000);
  check(
    "the abandoned attempt that completes later clears the expired notice",
    released === 1 && healed,
    { released, healed },
  );

  // A cancel while MusicKit still holds a token (regained during the wait) does not expire.
  await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    15_000,
  );
  await fixtureCall(page, "configure", [{ hangAuthorize: true }]);
  await clickSettingsSignIn(page);
  const pendingAgain = await waitFor(
    page,
    `Boolean(document.querySelector('.account-card button[data-action="cancel-sign-in"]'))`,
    8000,
  );
  await fixtureCall(page, "emitAuthorizationStatus", [true]);
  await clickSettingsCancel(page);
  await sleep(1500);
  const expiredWhileAuthorized = await noticeNow(page);
  const stillAuthorized = (await snapshot(page)).authorized === true;
  const connected = (await statusText(page))?.includes("Connected") === true;
  check(
    "a cancel while MusicKit still holds a token does not expire the session",
    pendingAgain && !expiredWhileAuthorized && stillAuthorized && connected,
    { pendingAgain, expiredWhileAuthorized, stillAuthorized, connected },
  );
  const lateSuccessBefore = logCount(logDir, "Authorization successful.");
  await fixtureCall(page, "configure", [{ hangAuthorize: false }]);
  const lateRelease = await fixtureCall(page, "releaseAuthorize");
  const lateSuccess = await logGrew(
    logDir,
    "Authorization successful.",
    lateSuccessBefore,
  );
  const lateSettled = await waitFor(
    page,
    `document.querySelector(${q(STATUS)})?.textContent.includes("Connected") && !document.querySelector('.account-card button[data-action="cancel-sign-in"]') && [...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    15_000,
  );
  check(
    "a cancelled attempt that succeeds while MusicKit holds a token settles before another sign-in",
    lateRelease === 1 && lateSuccess && lateSettled,
    { lateRelease, lateSuccess, lateSettled },
  );
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().authorizeHeld === 0`,
  );

  // A rejected or closed sign-in expires the session; the notice signs in again.
  const rejectBefore = logCount(logDir, REAUTH_LINE);
  await fixtureCall(page, "configure", [{ rejectAuthorize: true }]);
  await clickSettingsSignIn(page);
  const rejected = await noticeShown(page, 10_000);
  const rejectLogged = await logGrew(logDir, REAUTH_LINE, rejectBefore);
  check(
    "a rejected Sign in again shows the expired notice and logs the reason",
    rejected && rejectLogged,
    { rejected, rejectLogged },
  );
  await fixtureCall(page, "configure", [{ rejectAuthorize: false }]);
  await clickNoticeSignIn(page);
  const restored = await noticeGone(page, 15_000);
  check(
    "Sign in again from the notice restores the session after a failed attempt",
    restored && (await snapshot(page)).authorized === true,
    { restored },
  );
}

/**
 * MusicKit drops its token without an event. The next suspect error must
 * expire the session from MusicKit's state, with no /v1/me/storefront probe.
 */
async function lostToken(page, check, logDir) {
  await openHash(page, "#/home");
  // The sign-in that ended the previous check may still run its follow-up
  // probe; let it finish so it is not counted against this check.
  await sleep(1000);
  await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.every((request) => String(request.path).split("?", 1)[0] !== "/v1/me/storefront" || request.completedAt || request.error)`,
    10_000,
  );
  const at = await mark(page);
  const logBefore = logCount(logDir, TOKEN_LINE);
  await fixtureCall(page, "configure", [{ rejectMeStatus: 403 }]);
  await page.evaluate(
    `window.MusicKit.getInstance().isAuthorized = false; return true;`,
  );
  await page.evaluate(
    `document.querySelector(${q(STATUS)})?.click(); return true;`,
  );
  await waitFor(page, `Boolean(document.querySelector(".connection-popover"))`);
  await page.evaluate(`
    [...document.querySelectorAll(".connection-popover [role=menuitem]")]
      .find((node) => node.textContent.trim() === "Refresh this page")?.click();
    return true;`);
  const expired = await noticeShown(page, 10_000);
  const logged = await logGrew(logDir, TOKEN_LINE, logBefore);
  const probes = (await snapshot(page)).requests
    .slice(at.requests)
    .filter(
      (request) =>
        String(request.path).split("?", 1)[0] === "/v1/me/storefront",
    ).length;
  check(
    "a lost MusicKit token expires the session without a /v1/me/storefront probe",
    expired && logged && probes === 0,
    { expired, logged, probes },
  );
  await fixtureCall(page, "configure", [{ rejectMeStatus: 0 }]);
  await clickNoticeSignIn(page);
  await noticeGone(page, 15_000);
}

// Must match readableRefusal and SESSION_EXPIRED_MESSAGE in src/musickit/catalog.ts.
const READABLE_REFUSAL =
  "Apple Music didn't accept your sign-in. Sign in again from Settings.";
const EXPIRED_TEXT =
  "Your Apple Music sign-in expired. Sign in again to load your library.";

/** Clicks a Settings button by its exact text. */
async function clickSettingsButton(page, text) {
  return page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === ${q(text)});
    if (!button) return { found: false, disabled: null, clicked: false };
    const disabled = button.disabled || button.getAttribute("aria-disabled") === "true";
    if (disabled) return { found: true, disabled: true, clicked: false };
    button.click();
    return { found: true, disabled: false, clicked: true };`);
}

/** True when some element's own text is exactly the bare status code. */
function bareStatusShown(page, status) {
  return page.evaluate(`
    return [...document.querySelectorAll("body *")].some((node) =>
      node.children.length === 0 && node.textContent.trim() === ${q(String(status))});`);
}

/**
 * Signing out and back in without a restart: MusicKit replaces its API object
 * (the fixture does too), so library requests must use the new one. Before the
 * fix they kept the old object and its dead token, and every /v1/me request
 * failed with a bare "403" while the titlebar said Connected. Then a refused
 * library request must show readable text, never the bare status.
 * Failure modes also include clicking a visible-but-disabled Sign in button
 * while sign-out's async persisted-data clears are still finishing.
 */
async function signOutThenIn(page, check) {
  await openHash(
    page,
    "#/settings",
    `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign out")`,
    15_000,
  );
  const generationBefore = (await snapshot(page)).apiGeneration;
  const signOutClick = await clickSettingsButton(page, "Sign out");
  if (signOutClick.clicked) await confirmSignOut(page);
  const signInVisible = await waitFor(
    page,
    `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in")`,
    15_000,
  );
  const signInInitialState = await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Sign in");
    return {
      found: Boolean(button),
      disabled: button ? button.disabled : null,
      ariaDisabled: button?.getAttribute("aria-disabled") ?? null,
      status: document.querySelector(${q(STATUS)})?.textContent.trim() ?? null,
    };`);
  const signInReady =
    signInVisible &&
    (await waitFor(
      page,
      `[...document.querySelectorAll("button")].some((node) =>
      node.textContent.trim() === "Sign in" &&
      !node.disabled && node.getAttribute("aria-disabled") !== "true")`,
      15_000,
    ));
  const signInButtonState = await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent.trim() === "Sign in");
    return {
      found: Boolean(button),
      disabled: button ? button.disabled : null,
      ariaDisabled: button?.getAttribute("aria-disabled") ?? null,
      status: document.querySelector(${q(STATUS)})?.textContent.trim() ?? null,
    };`);
  check(
    "sign-out cleanup enables Settings Sign in before the test clicks it",
    signOutClick.clicked &&
      signInVisible &&
      signInReady &&
      signInButtonState.found &&
      !signInButtonState.disabled &&
      signInButtonState.ariaDisabled !== "true",
    {
      signOutClick,
      signInVisible,
      signInInitialState,
      signInReady,
      signInButtonState,
    },
  );
  const signInClick = signInReady
    ? await clickSettingsButton(page, "Sign in")
    : {
        found: signInButtonState.found,
        disabled: signInButtonState.disabled,
        clicked: false,
      };
  const signedOut = signOutClick.clicked && signInVisible;
  const signedIn =
    signInClick.clicked &&
    (await waitFor(
      page,
      `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign out")`,
      15_000,
    ));
  await openHash(page, "#/home");
  const at = await mark(page);
  await page.evaluate(
    `document.querySelector(${q(STATUS)})?.click(); return true;`,
  );
  await waitFor(page, `Boolean(document.querySelector(".connection-popover"))`);
  await page.evaluate(`
    [...document.querySelectorAll(".connection-popover [role=menuitem]")]
      .find((node) => node.textContent.trim() === "Refresh this page")?.click();
    return true;`);
  const loaded = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${at.requests}).some((request) => String(request.path).startsWith("/v1/me") && request.completedAt)`,
    15_000,
  );
  await sleep(500);
  const trace = await snapshot(page);
  const meRequests = trace.requests
    .slice(at.requests)
    .filter((request) => String(request.path).startsWith("/v1/me"));
  const stale = meRequests.filter((request) => request.staleApi).length;
  const failed = meRequests.filter((request) => request.error).length;
  const bare = await bareStatusShown(page, 403);
  const banner = await page.evaluate(
    `return Boolean(document.querySelector(${q(NOTICE)}));`,
  );
  check(
    "after Sign out and Sign in without a restart, library requests use the new sign-in",
    signedOut &&
      signInReady &&
      signInClick.clicked &&
      signedIn &&
      loaded &&
      trace.apiGeneration > generationBefore &&
      stale === 0 &&
      failed === 0 &&
      !bare &&
      !banner,
    {
      signedOut,
      signOutClick,
      signInVisible,
      signInInitialState,
      signInReady,
      signInButtonState,
      signInClick,
      signedIn,
      loaded,
      generationBefore,
      generationAfter: trace.apiGeneration,
      meRequests: meRequests.length,
      stale,
      failed,
      bare,
      banner,
    },
  );

  // A refused library request shows readable text, not the bare "403".
  await fixtureCall(page, "configure", [{ rejectMeStatus: 403 }]);
  await page.evaluate(
    `document.querySelector(${q(STATUS)})?.click(); return true;`,
  );
  await waitFor(page, `Boolean(document.querySelector(".connection-popover"))`);
  await page.evaluate(`
    [...document.querySelectorAll(".connection-popover [role=menuitem]")]
      .find((node) => node.textContent.trim() === "Refresh this page")?.click();
    return true;`);
  // The banner depends on the probe cooldown; the readable card text does not.
  const readable = await waitFor(
    page,
    `document.body.innerText.includes(${q(READABLE_REFUSAL)}) || document.body.innerText.includes(${q(EXPIRED_TEXT)})`,
    10_000,
  );
  const bareAfter = await bareStatusShown(page, 403);
  check(
    "a refused library request shows readable text, never a bare 403",
    readable && !bareAfter,
    { readable, bareAfter },
  );
  await fixtureCall(page, "configure", [{ rejectMeStatus: 0 }]);
  if (await noticeShown(page, 1000)) {
    await clickNoticeSignIn(page);
    await noticeGone(page, 15_000);
  }
}

/**
 * A parked queue keeps its saved order when resumed: Next, Previous and Play
 * each queue only the songs from the target index on, with shuffle on. The
 * queue starts from the app's own row Play on the album, with shuffle on, so
 * the app (not the test) builds the queue and parks it.
 */
async function parkedQueueOrder(page, check) {
  await openHash(
    page,
    `#/album/${PARKED_ALBUM}`,
    `document.querySelectorAll(".library-track-row").length >= 4 && document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
    15_000,
  );
  const shuffled = await page.evaluate(`
    const button = document.querySelector('button[aria-label="Toggle shuffle"]');
    if (button && button.getAttribute("aria-pressed") !== "true") button.click();
    return true;`);
  const shuffleOn = await waitFor(
    page,
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "true"`,
  );
  const at = await mark(page);
  // The app's Play from the second row: a fresh queue, so nothing parked remains.
  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[${PARKED_START}]?.click();
    return true;`);
  const playing = await buttonIs(page, "Pause", 8000);
  const first = (await queuedSince(page, at))[0];
  check(
    "the parked queue starts shuffled from Album Track B, with the whole album",
    shuffled &&
      shuffleOn &&
      playing &&
      first?.shuffle === true &&
      sameIds(first.ids, PARKED_QUEUE) &&
      first.index === PARKED_START,
    { shuffled, shuffleOn, playing, first },
  );

  // Park on Album Track B (the Play's start). MusicKit played the queue in its
  // shuffled order, so that order is the saved order every resume must keep.
  let pauseAt = await mark(page);
  await fixtureCall(page, "emitPlaybackTime", [SAVED_SECONDS]);
  await waitFor(
    page,
    `document.querySelector(${q(POSITION)})?.textContent === "0:42"`,
  );
  await pauseWithFastRelease(page);
  await waitForTransition(page, pauseAt, "stop");
  await sleep(300);
  const saved = await providerQueue(page);
  const startIndex = saved.ids.indexOf("album-b");

  // Next queues the songs after the start song, in the saved order.
  const nextAt = await mark(page);
  await clickTransport(page, "Next song");
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${nextAt.transitions}).some((item) => item.type === "setQueue")`,
  );
  const nextQueue = await queuedSince(page, nextAt);
  await buttonIs(page, "Pause", 5000);
  check(
    "Next on a parked queue queues only the songs after the current one, in order",
    sameSetIds(saved.ids, PARKED_QUEUE) &&
      saved.activeId === "album-b" &&
      nextQueue.length === 1 &&
      sameIds(nextQueue[0].ids, saved.ids.slice(startIndex + 1)) &&
      nextQueue[0].index === 0,
    { saved, nextQueue },
  );

  // Park on the song Next reached, then press Next again. Previous below then
  // steps back from a song that has an earlier one (the start song), which must
  // not be queued again.
  pauseAt = await mark(page);
  await pauseWithFastRelease(page);
  await waitForTransition(page, pauseAt, "stop");
  await sleep(300);
  const stepAt = await mark(page);
  await clickTransport(page, "Next song");
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${stepAt.transitions}).some((item) => item.type === "setQueue")`,
  );
  await buttonIs(page, "Pause", 5000);
  pauseAt = await mark(page);
  await pauseWithFastRelease(page);
  await waitForTransition(page, pauseAt, "stop");
  await sleep(300);
  const parkedSecond = await providerQueue(page);

  // Previous steps back to the song before the parked one, and queues from it.
  const previousAt = await mark(page);
  await clickTransport(page, "Previous song");
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${previousAt.transitions}).some((item) => item.type === "setQueue")`,
  );
  const previousQueue = await queuedSince(page, previousAt);
  await buttonIs(page, "Pause", 5000);
  check(
    "Previous on a parked queue queues from the song it steps back to, never earlier songs",
    parkedSecond.activeId === saved.ids[startIndex + 2] &&
      previousQueue.length === 1 &&
      sameIds(previousQueue[0].ids, saved.ids.slice(startIndex + 1)) &&
      previousQueue[0].index === 0,
    { saved, parkedSecond, previousQueue },
  );

  // Step back to the start song, so the next Play resumes Album Track B.
  pauseAt = await mark(page);
  await pauseWithFastRelease(page);
  await waitForTransition(page, pauseAt, "stop");
  await sleep(300);
  const backToStartAt = await mark(page);
  await clickTransport(page, "Previous song");
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${backToStartAt.transitions}).some((item) => item.type === "setQueue")`,
  );
  await buttonIs(page, "Pause", 5000);

  // Park on Album Track B with a saved position; Play resumes there in saved order.
  await fixtureCall(page, "emitPlaybackTime", [SAVED_SECONDS]);
  await waitFor(
    page,
    `document.querySelector(${q(POSITION)})?.textContent === "0:42"`,
  );
  pauseAt = await mark(page);
  await pauseWithFastRelease(page);
  await waitForTransition(page, pauseAt, "stop");
  await sleep(300);
  const parkedAtStart = await providerQueue(page);
  const playAt = await mark(page);
  await clickPlayButton(page);
  await waitForTransition(page, playAt, "play");
  await buttonIs(page, "Pause", 5000);
  const resumeTrace = await since(page, playAt);
  const resumeQueues = resumeTrace.transitions.filter(
    (item) => item.type === "setQueue",
  );
  const seeks = resumeTrace.transitions.filter(
    (item) => item.type === "seekToTime",
  );
  check(
    "Play after a handoff queues Album Track B onward in saved order, then seeks to the saved position",
    parkedAtStart.activeId === "album-b" &&
      resumeQueues.length === 1 &&
      sameIds(resumeQueues[0].ids, saved.ids.slice(startIndex)) &&
      resumeQueues[0].index === 0 &&
      seeks.some((item) => item.seconds === SAVED_SECONDS),
    {
      saved: saved.ids,
      queues: resumeQueues.map((item) => item.ids),
      seeks: seeks.map((item) => item.seconds),
    },
  );

  // Past the first seconds Previous restarts the song. Parked on Track B at
  // 0:42, it queues from Track B in saved order (nothing before it) and starts
  // it from 0:00.
  await waitFor(
    page,
    `document.querySelector(${q(POSITION)})?.textContent === "0:42"`,
  );
  pauseAt = await mark(page);
  await pauseWithFastRelease(page);
  await waitForTransition(page, pauseAt, "stop");
  await sleep(300);
  const parkedRestartAt = await mark(page);
  await clickTransport(page, "Previous song");
  await waitForTransition(page, parkedRestartAt, "setQueue");
  await buttonIs(page, "Pause", 5000);
  await sleep(300);
  const parkedRestartQueues = await queuedSince(page, parkedRestartAt);
  const parkedRestartSeeks = typesOf(
    (await since(page, parkedRestartAt)).transitions,
    "seekToTime",
  );
  check(
    "Previous past the first seconds of a parked song restarts it",
    parkedRestartQueues.length === 1 &&
      sameIds(parkedRestartQueues[0].ids, saved.ids.slice(startIndex)) &&
      parkedRestartQueues[0].index === 0 &&
      !parkedRestartSeeks.some((item) => item.seconds > 0),
    {
      queues: parkedRestartQueues.map((item) => item.ids),
      seeks: parkedRestartSeeks.map((item) => item.seconds),
    },
  );

  // Playing, the same press seeks to 0:00 and leaves the queue alone.
  await fixtureCall(page, "emitPlaybackTime", [SAVED_SECONDS]);
  await waitFor(
    page,
    `document.querySelector(${q(POSITION)})?.textContent === "0:42"`,
  );
  const liveRestartAt = await mark(page);
  await clickTransport(page, "Previous song");
  const restartShown = await waitFor(
    page,
    `document.querySelector(${q(POSITION)})?.textContent === "0:00"`,
    5000,
  );
  await sleep(300);
  const liveRestart = (await since(page, liveRestartAt)).transitions;
  const restartTitle = await page.evaluate(
    `return document.querySelector(${q(NOW_PLAYING)})?.textContent ?? null;`,
  );
  check(
    "Previous past the first seconds of a playing song restarts it in place",
    restartShown &&
      restartTitle === "Album Track B" &&
      typesOf(liveRestart, "seekToTime").some((item) => item.seconds === 0) &&
      !liveRestart.some((item) =>
        ["setQueue", "selectIndex", "previous"].includes(item.type),
      ),
    { restartTitle, transitions: liveRestart },
  );
}

const sameIds = (actual, expected) =>
  JSON.stringify(actual ?? []) === JSON.stringify(expected);

// The fixture's 30-song catalog playlist, paged 25 at a time.
const LONG_PLAYLIST_HASH = "#/playlist/pl.catalog-fixture?source=catalog";
const LONG_PLAYLIST_IDS = Array.from(
  { length: 30 },
  (_, index) => `pl-catalog-${String(index + 1).padStart(2, "0")}`,
);
const SHUFFLE_BUTTON = 'button[aria-label="Toggle shuffle"]';
const REPEAT_BUTTON = 'button[aria-label^="Repeat "]';

/** Turns shuffle on or off through the player bar. */
async function setShuffle(page, on) {
  await page.evaluate(`
    const button = document.querySelector(${q(SHUFFLE_BUTTON)});
    if (button && (button.getAttribute("aria-pressed") === "true") !== ${on}) button.click();
    return true;`);
  return waitFor(
    page,
    `document.querySelector(${q(SHUFFLE_BUTTON)})?.getAttribute("aria-pressed") === ${q(String(on))}`,
  );
}

/** Cycles the repeat button (off, all, one) until it shows `mode`. */
async function setRepeat(page, mode) {
  const label = `Repeat ${mode}`;
  for (let press = 0; press < 3; press += 1) {
    const shown = await page.evaluate(
      `return document.querySelector(${q(REPEAT_BUTTON)})?.getAttribute("aria-label") ?? null;`,
    );
    if (shown === label) return true;
    if (shown === null) return false;
    await page.evaluate(
      `document.querySelector(${q(REPEAT_BUTTON)})?.click(); return true;`,
    );
    await waitFor(
      page,
      `document.querySelector(${q(REPEAT_BUTTON)})?.getAttribute("aria-label") !== ${q(shown)}`,
      3000,
    );
  }
  return (
    (await page.evaluate(
      `return document.querySelector(${q(REPEAT_BUTTON)})?.getAttribute("aria-label") ?? null;`,
    )) === label
  );
}

/** Parks the playing queue through a pause with the handoff delay shortened. */
async function park(page) {
  const at = await mark(page);
  await pauseWithFastRelease(page);
  const stopped = await waitForTransition(page, at, "stop");
  await sleep(300);
  return stopped;
}

/** The fixture's provider queue as song IDs. */
const providerIds = async (page) =>
  (await snapshot(page)).queue.items.map((item) => item.id);

const waitForProviderIds = (page, ids, timeoutMs = 5000) =>
  waitFor(
    page,
    `JSON.stringify(${FIXTURE}.snapshot().queue.items.map((item) => item.id)) === ${q(JSON.stringify(ids))}`,
    timeoutMs,
  );

const nowPlayingIs = (page, title, timeoutMs = 8000) =>
  waitFor(
    page,
    `document.querySelector(${q(NOW_PLAYING)})?.textContent === ${q(title)}`,
    timeoutMs,
  );

/** Plays the album from its last song through the app's row click. */
async function playLastAlbumSong(page) {
  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[3]?.click();
    return true;`);
  return (
    (await buttonIs(page, "Pause", 8000)) &&
    (await nowPlayingIs(page, "Album Track D"))
  );
}

const PLAYING_NEXT_OPEN = 'aside.queue-drawer[data-state="open"]';

async function closePlayingNext(page) {
  await page.evaluate(`
    document.querySelector('aside.queue-drawer button[aria-label="Close Playing Next"]')?.click();
    return true;`);
  return waitFor(
    page,
    `!document.querySelector(${q(PLAYING_NEXT_OPEN)})`,
    4000,
  );
}

/** The active drawer row, measured against the drawer's scroll container. */
const ACTIVE_ROW_PLACEMENT = `(() => {
  const scroller = document.querySelector('aside.queue-drawer .queue-scroll');
  const row = scroller?.querySelector('.queue-row-shell.is-active');
  if (!scroller || !row) return null;
  const box = scroller.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  return {
    top: rect.top - box.top,
    bottom: rect.bottom - box.top,
    height: box.height,
    scrollTop: scroller.scrollTop,
    title: row.querySelector(".queue-copy strong")?.textContent ?? null,
  };
})()`;

/** True when the active row is inside the list and in its top half. */
const ACTIVE_ROW_NEAR_TOP = `(() => {
  const placement = ${ACTIVE_ROW_PLACEMENT};
  return Boolean(
    placement &&
      placement.top >= 0 &&
      placement.bottom <= placement.height &&
      placement.top < placement.height / 2,
  );
})()`;

/**
 * Repeat All loops through the whole album, as in Apple Music. A Play from
 * the last song gets the next pass from the album's first song; turning
 * Repeat All off removes it but keeps a song added after it. The Windows
 * media flyout keeps Next on the last song, and a parked queue wraps too.
 */
async function repeatAllWrap(page, check) {
  await openHash(
    page,
    `#/album/${PARKED_ALBUM}`,
    `document.querySelectorAll(".library-track-row").length >= 4`,
    15_000,
  );
  const shuffleWasOn = await page.evaluate(
    `return document.querySelector(${q(SHUFFLE_BUTTON)})?.getAttribute("aria-pressed") === "true";`,
  );
  // MusicKit's queue for that Play, then the next pass.
  const withPass = ["album-d", ...PARKED_QUEUE];
  try {
    // Real MusicKit edits its queue in place; so does the fixture here.
    await fixtureCall(page, "configure", [{ nativeQueueEdit: true }]);
    // Shuffle off, so the album plays in order.
    const shuffleOff = await setShuffle(page, false);
    const repeatAll = await setRepeat(page, "all");
    const playAt = await mark(page);
    const onLast = await playLastAlbumSong(page);
    const passAdded = await waitForProviderIds(page, withPass);
    const added = typesOf((await since(page, playAt)).transitions, "playLater");
    check(
      "with Repeat All, the last song of a Play from mid-album gets the next pass from the album's first song",
      shuffleOff &&
        repeatAll &&
        onLast &&
        passAdded &&
        added.length === 1 &&
        sameIds(added[0].ids, PARKED_QUEUE),
      {
        shuffleOff,
        repeatAll,
        onLast,
        added: added.map((item) => item.ids),
        queue: await providerIds(page),
      },
    );

    // A song added after the pass is the user's and stays.
    await page.evaluate(`
      await window.MusicKit.getInstance().playLater({ songs: ["song-a"] });
      return true;`);
    const extraAdded = await waitForProviderIds(page, [...withPass, "song-a"]);
    const repeatOff = await setRepeat(page, "off");
    const passRemoved = await waitForProviderIds(page, ["album-d", "song-a"]);
    check(
      "turning Repeat All off on the last song removes the next pass and keeps a song added after it",
      extraAdded && repeatOff && passRemoved,
      { extraAdded, repeatOff, queue: await providerIds(page) },
    );

    const clickMenu = async (target, item) => {
      await fixtureCall(page, "selectContext", [target]);
      const button = `document.querySelector('.context-menu [data-menu-item="${item}"]:not(:disabled)')`;
      const ready = await waitFor(page, button);
      await page.evaluate(`${button}?.click(); return true;`);
      return ready;
    };
    const removePassRow = async (songId) => {
      await openQueueDrawer(page);
      const clicked = await page.evaluate(`
        const row = document.querySelector('.queue-drawer .queue-row-shell[data-context-id="${songId}"]');
        const button = row?.querySelector('[data-queue-action="remove"]');
        if (!button || button.disabled) return false;
        button.click();
        return true;`);
      await closePlayingNext(page);
      return clicked;
    };
    const clearAddedByAlbum = async () => {
      await openHash(
        page,
        `#/album/${PARKED_ALBUM}`,
        `document.querySelectorAll(".library-track-row").length >= 4`,
        15_000,
      );
      await setRepeat(page, "off");
      await page.evaluate(
        `document.querySelectorAll(".library-track-row")[0]?.click(); return true;`,
      );
      const cleared = await answerQueueQuestion(page, "Clear");
      const playing = await nowPlayingIs(page, "Album Track A");
      return cleared && playing;
    };

    // Repeat All off after the user added songs and removed a pass row keeps
    // the user's songs and removes every pass song.
    const editsRepeatAll = await setRepeat(page, "all");
    const editsOnLast = await playLastAlbumSong(page);
    const editsPassAdded = await waitForProviderIds(page, withPass);
    const addedNext =
      (await clickMenu("extra-1", "play-next")) &&
      (await waitForProviderIds(page, [
        "album-d",
        "extra-1",
        "album-a",
        "album-b",
        "album-c",
        "album-d",
      ]));
    const addedLater =
      (await clickMenu("extra-2", "play-later")) &&
      (await waitForProviderIds(page, [
        "album-d",
        "extra-1",
        "album-a",
        "album-b",
        "album-c",
        "album-d",
        "extra-2",
      ]));
    const removedPassRow = await removePassRow("album-b");
    await waitForProviderIds(page, [
      "album-d",
      "extra-1",
      "album-a",
      "album-c",
      "album-d",
      "extra-2",
    ]);
    const editsOff = await setRepeat(page, "off");
    const keptAdded = await waitForProviderIds(page, [
      "album-d",
      "extra-1",
      "extra-2",
    ]);
    check(
      "turning Repeat All off after pass edits keeps both added songs and removes every pass song",
      editsRepeatAll &&
        editsOnLast &&
        editsPassAdded &&
        addedNext &&
        addedLater &&
        removedPassRow &&
        editsOff &&
        keptAdded,
      {
        addedNext,
        addedLater,
        removedPassRow,
        editsOff,
        queue: await providerIds(page),
      },
    );
    await clearAddedByAlbum();

    // Remove a song from the second pass: the third pass must not bring it back.
    const thirdRepeat = await setRepeat(page, "all");
    const secondLast = await playLastAlbumSong(page);
    const secondPass = await waitForProviderIds(page, withPass);
    const removedSecond = await removePassRow("album-b");
    const secondEdited = await waitForProviderIds(page, [
      "album-d",
      "album-a",
      "album-c",
      "album-d",
    ]);
    await clickTransport(page, "Next song");
    const passSongA = await nowPlayingIs(page, "Album Track A");
    await clickTransport(page, "Next song");
    const passSongC = await nowPlayingIs(page, "Album Track C");
    await clickTransport(page, "Next song");
    const passLast = await nowPlayingIs(page, "Album Track D");
    const thirdPass = await waitForProviderIds(page, [
      "album-d",
      "album-a",
      "album-c",
      "album-d",
      "album-a",
      "album-c",
      "album-d",
    ]);
    const thirdIds = await providerIds(page);
    check(
      "with Repeat All, a song removed from the second pass stays out of the third pass",
      thirdRepeat &&
        secondLast &&
        secondPass &&
        removedSecond &&
        secondEdited &&
        passSongA &&
        passSongC &&
        passLast &&
        thirdPass &&
        !thirdIds.includes("album-b"),
      { thirdRepeat, secondLast, removedSecond, thirdIds },
    );
    await setRepeat(page, "off");

    // A playlist longer than one refill: the whole list is the next pass, and
    // the songs not added yet wait in Playing Next.
    const bigRows = await openHash(
      page,
      "#/playlist/playlist-big",
      `document.querySelector(".library-track-row")?.textContent.includes("Big Track 0")`,
      15_000,
    );
    const bigRepeat = await setRepeat(page, "all");
    // The list is virtualized, so its last row exists only near the bottom.
    const bigClicked = await waitFor(
      page,
      `(() => {
        const number = [...document.querySelectorAll(".library-row-number")]
          .find((node) => node.textContent.trim() === "1200");
        const row = number?.closest("li")?.querySelector("button.library-track-row");
        if (row) {
          row.click();
          return true;
        }
        const scroller = document.querySelector(".content-scroll");
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        return false;
      })()`,
      30_000,
    );
    const bigPlaying = await nowPlayingIs(page, "Big Track 1199");
    await openQueueDrawer(page);
    // One refill of 100, less big-0001, which cannot stream.
    const firstRefill = [
      "big-1199",
      ...Array.from(
        { length: 100 },
        (_, index) => `big-${String(index).padStart(4, "0")}`,
      ).filter((id) => id !== "big-0001"),
    ];
    const bigAdded = await waitForProviderIds(page, firstRefill);
    const bigWaiting = await waitFor(
      page,
      `document.querySelector(".queue-rest-note")?.textContent.includes("1,100 more songs")`,
      5000,
    );
    const bigOff = await setRepeat(page, "off");
    const bigRemoved =
      (await waitForProviderIds(page, ["big-1199"])) &&
      (await waitFor(
        page,
        `!document.querySelector(".queue-rest-note")`,
        5000,
      ));
    check(
      "with Repeat All, the last song of a 1,200-song playlist gets the whole list as its next pass",
      bigRows &&
        bigRepeat &&
        bigClicked &&
        bigPlaying &&
        bigAdded &&
        bigWaiting &&
        bigOff &&
        bigRemoved,
      {
        bigRows,
        bigRepeat,
        bigClicked,
        bigPlaying,
        bigAdded,
        bigWaiting,
        bigOff,
        bigRemoved,
        queued: (await providerIds(page)).length,
      },
    );
    await closePlayingNext(page);
    await openHash(
      page,
      `#/album/${PARKED_ALBUM}`,
      `document.querySelector(".library-track-row")?.textContent.includes("Album Track A") &&
        document.querySelectorAll(".library-track-row").length >= 4`,
      15_000,
    );

    const repeatAgain = await setRepeat(page, "all");
    const replayAt = await mark(page);
    const onLastAgain = await playLastAlbumSong(page);
    const passAgain =
      (await waitForTransition(page, replayAt, "playLater")) &&
      (await waitForProviderIds(page, withPass));
    await clickTransport(page, "Next song");
    const wrapped = await nowPlayingIs(page, "Album Track A", 5000);
    check(
      "with Repeat All, Next on the last song of a Play from mid-album plays the album's first song",
      repeatAgain && onLastAgain && passAgain && wrapped,
      {
        repeatAgain,
        onLastAgain,
        passAgain,
        nowPlaying: await page.evaluate(
          `return document.querySelector(${q(NOW_PLAYING)})?.textContent ?? null;`,
        ),
        queue: await providerIds(page),
      },
    );

    // A queue set outside the app has no songs before it, so MusicKit
    // wraps it alone; the flyout must still offer Next on its last song.
    await page.evaluate(`
      const music = window.MusicKit.getInstance();
      await music.setQueue({ songs: ["song-c"] });
      await music.play();
      return true;`);
    const single = await nowPlayingIs(page, "Track C");
    const flyoutNext = await waitFor(
      page,
      "window.__ARLET_E2E_TAURI_EVENTS__?.mediaSession()?.nextEnabled === true",
      3000,
    );
    const flyout = await page.evaluate(
      "return window.__ARLET_E2E_TAURI_EVENTS__?.mediaSession() ?? null;",
    );
    check(
      "with Repeat All, the media flyout keeps Next enabled on the last song",
      single && flyoutNext,
      {
        single,
        nextEnabled: flyout?.nextEnabled ?? null,
        repeat: flyout?.repeat ?? null,
        queue: await providerIds(page),
      },
    );

    // Parked on the last song with Repeat All off, so no pass was added.
    const offBeforePark = await setRepeat(page, "off");
    const parkedOnLast = await playLastAlbumSong(page);
    const parkedLast = await park(page);
    const repeatParked = await setRepeat(page, "all");
    const nextAt = await mark(page);
    await clickTransport(page, "Next song");
    await waitForTransition(page, nextAt, "setQueue", 5000);
    const nextQueues = await queuedSince(page, nextAt);
    check(
      "with Repeat All, Next on the last song of a parked queue plays the first",
      offBeforePark &&
        parkedOnLast &&
        parkedLast &&
        repeatParked &&
        nextQueues.length === 1 &&
        sameIds(nextQueues[0].ids, PARKED_QUEUE) &&
        nextQueues[0].index === 0,
      {
        offBeforePark,
        parkedOnLast,
        parkedLast,
        repeatParked,
        queues: nextQueues,
      },
    );

    await buttonIs(page, "Pause", 5000);
    const parkedFirst = await park(page);
    const previousAt = await mark(page);
    await clickTransport(page, "Previous song");
    await waitForTransition(page, previousAt, "setQueue", 5000);
    const previousQueues = await queuedSince(page, previousAt);
    check(
      "with Repeat All, Previous on the first song of a parked queue plays the last",
      parkedFirst &&
        previousQueues.length === 1 &&
        sameIds(previousQueues[0].ids, ["album-d"]) &&
        previousQueues[0].index === 0,
      { parkedFirst, queues: previousQueues },
    );
    await buttonIs(page, "Pause", 5000);

    // Song 25 of a 30-song playlist: every song before it counts, including
    // when the queue is parked.
    const offForPrevious = await setRepeat(page, "off");
    const longRows = await openHash(
      page,
      LONG_PLAYLIST_HASH,
      `document.querySelectorAll(".library-track-row").length >= ${LONG_PLAYLIST_IDS.length}`,
      15_000,
    );
    const playSong25 = () =>
      page.evaluate(`
        document.querySelectorAll(".library-track-row")[24]?.click();
        return true;`);
    await playSong25();
    const onSong25 = await nowPlayingIs(page, "Catalog Playlist Track 25");
    let steppedTo = null;
    for (let song = 24; song >= 1; song -= 1) {
      await clickTransport(page, "Previous song");
      const title = `Catalog Playlist Track ${song}`;
      if (!(await nowPlayingIs(page, title, 3000))) break;
      steppedTo = title;
    }
    check(
      "Previous on the first queued song steps back to the playlist's first song, not 20 songs back",
      offForPrevious &&
        longRows &&
        onSong25 &&
        steppedTo === "Catalog Playlist Track 1",
      { offForPrevious, longRows, onSong25, steppedTo },
    );

    const repeatLong = await setRepeat(page, "all");
    const longAt = await mark(page);
    await playSong25();
    let onLastLong = await nowPlayingIs(page, "Catalog Playlist Track 25");
    for (let song = 26; song <= 30 && onLastLong; song += 1) {
      await clickTransport(page, "Next song");
      onLastLong = await nowPlayingIs(page, `Catalog Playlist Track ${song}`);
    }
    await waitForTransition(page, longAt, "playLater");
    const longAdded = typesOf(
      (await since(page, longAt)).transitions,
      "playLater",
    );
    check(
      "with Repeat All, a Play from song 25 of 30 repeats all 30 songs",
      repeatLong &&
        onLastLong &&
        longAdded.length === 1 &&
        sameIds(longAdded[0].ids, LONG_PLAYLIST_IDS),
      {
        repeatLong,
        onLastLong,
        added: longAdded.map((item) => item.ids),
      },
    );

    // Parked on song 25: the first Previous steps back from the parked queue,
    // and each later one from the queue it resumes into. Every press is
    // inside the first 3 seconds of its song (the fixture does not tick).
    const offForParked = await setRepeat(page, "off");
    const parkedSongs = await playSong25();
    const playedSong25 = await nowPlayingIs(page, "Catalog Playlist Track 25");
    const parkedAt25 = await park(page);
    const stepped = [];
    for (let song = 24; song >= 1; song -= 1) {
      await clickTransport(page, "Previous song");
      const title = `Catalog Playlist Track ${song}`;
      if (!(await nowPlayingIs(page, title, 3000))) break;
      stepped.push(title);
    }
    check(
      "a parked queue from song 25 steps Previous back to the playlist's first song, not 20 songs back",
      offForParked &&
        longRows &&
        parkedSongs &&
        playedSong25 &&
        parkedAt25 &&
        stepped.length === 24 &&
        stepped[0] === "Catalog Playlist Track 24" &&
        stepped.at(-1) === "Catalog Playlist Track 1",
      {
        offForParked,
        playedSong25,
        parkedAt25,
        steps: stepped.length,
        first: stepped[0] ?? null,
        last: stepped.at(-1) ?? null,
      },
    );

    // Parked on song 25 again: Playing Next opens with that row near its top,
    // the songs before it above, so the drawer shows the current song.
    await playSong25();
    const song25Again = await nowPlayingIs(page, "Catalog Playlist Track 25");
    const parkedAgain = await park(page);
    const drawerOpen = await openQueueDrawer(page);
    const drawerInView = await waitFor(page, ACTIVE_ROW_NEAR_TOP, 4000);
    const placement = await page.evaluate(`return ${ACTIVE_ROW_PLACEMENT};`);
    await closePlayingNext(page);
    check(
      "Playing Next opens on a parked queue at song 25 with that song's row near the top",
      song25Again &&
        parkedAgain &&
        drawerOpen &&
        drawerInView &&
        placement?.title === "Catalog Playlist Track 25",
      { song25Again, parkedAgain, drawerOpen, drawerInView, placement },
    );

    // Resumed from that parked song 25 with Repeat All on, the pass starts at
    // the playlist's first song and repeats all 30 songs.
    const repeatResumed = await setRepeat(page, "all");
    const resumeAt = await mark(page);
    await clickPlayButton(page);
    const resumed = await waitForTransition(page, resumeAt, "play");
    let onLastResumed = await nowPlayingIs(page, "Catalog Playlist Track 25");
    const onSong25Resumed = onLastResumed;
    for (let song = 26; song <= 30 && onLastResumed; song += 1) {
      await clickTransport(page, "Next song");
      onLastResumed = await nowPlayingIs(
        page,
        `Catalog Playlist Track ${song}`,
      );
    }
    await waitForTransition(page, resumeAt, "playLater");
    const resumedAdded = typesOf(
      (await since(page, resumeAt)).transitions,
      "playLater",
    );
    check(
      "after a parked queue from song 25 resumes, Repeat All repeats all 30 songs",
      repeatResumed &&
        resumed &&
        onSong25Resumed &&
        onLastResumed &&
        resumedAdded.length === 1 &&
        sameIds(resumedAdded[0].ids, LONG_PLAYLIST_IDS),
      {
        repeatResumed,
        resumed,
        onSong25Resumed,
        onLastResumed,
        added: resumedAdded.map((item) => item.ids),
      },
    );
  } finally {
    await setRepeat(page, "off");
    await setShuffle(page, shuffleWasOn);
    await fixtureCall(page, "configure", [{ nativeQueueEdit: true }]);
  }
}

/** Shortens the refill retry pauses so a failed pass settles quickly. */
function installFastRetryTimers(page) {
  return page.evaluate(`
    window.__ARLET_E2E_RETRY_NATIVE_SET_TIMEOUT__ ??= window.setTimeout;
    const native = window.__ARLET_E2E_RETRY_NATIVE_SET_TIMEOUT__;
    window.__ARLET_E2E_RETRY_TIMER_MAP__ = { 2000: 25, 5000: 25, 10000: 25 };
    window.setTimeout = (callback, delay, ...rest) =>
      native(callback, window.__ARLET_E2E_RETRY_TIMER_MAP__[delay] ?? delay, ...rest);
    return true;`);
}

function restoreFastRetryTimers(page) {
  return page.evaluate(`
    if (window.__ARLET_E2E_RETRY_NATIVE_SET_TIMEOUT__) {
      window.setTimeout = window.__ARLET_E2E_RETRY_NATIVE_SET_TIMEOUT__;
      delete window.__ARLET_E2E_RETRY_NATIVE_SET_TIMEOUT__;
    }
    delete window.__ARLET_E2E_RETRY_TIMER_MAP__;
    return true;`);
}

/**
 * A Repeat All pass that failed or was emptied by the user must not restart on
 * every later event on the same last song.
 */
async function repeatPassSettles(page, check) {
  const withPass = ["album-d", ...PARKED_QUEUE];
  await installFastRetryTimers(page);
  try {
    await fixtureCall(page, "reset");
    await fixtureCall(page, "configure", [
      { nativeQueueEdit: true, rejectPlayLater: 8 },
    ]);
    const opened = await openHash(
      page,
      `#/album/${PARKED_ALBUM}`,
      `document.querySelectorAll(".library-track-row").length >= 4`,
      15_000,
    );
    await setShuffle(page, false);
    const repeatAll = await setRepeat(page, "all");
    const onLast = await playLastAlbumSong(page);
    const rejected = await waitFor(
      page,
      `${FIXTURE}.snapshot().transitions.filter((item) => item.type === "playLaterRejected").length >= 8`,
      10_000,
    );
    await sleep(300);
    const markFailed = await mark(page);
    const failedQueue = await providerIds(page);
    await fixtureCall(page, "finishCurrentTrack");
    await sleep(800);
    const afterFailedEvent = await providerIds(page);
    const lateFailedPass = typesOf(
      (await since(page, markFailed)).transitions,
      "playLater",
    );
    check(
      "a Repeat All pass that fails every retry starts no second pass on the same song",
      opened &&
        repeatAll &&
        onLast &&
        rejected &&
        sameIds(failedQueue, ["album-d"]) &&
        sameIds(afterFailedEvent, ["album-d"]) &&
        lateFailedPass.length === 0,
      {
        opened,
        repeatAll,
        onLast,
        rejected,
        failedQueue,
        afterFailedEvent,
        lateFailedPass,
      },
    );
  } finally {
    await fixtureCall(page, "configure", [{ rejectPlayLater: 0 }]);
    await restoreFastRetryTimers(page);
    await setRepeat(page, "off");
    await fixtureCall(page, "reset");
  }

  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [{ nativeQueueEdit: true }]);
  const opened = await openHash(
    page,
    `#/album/${PARKED_ALBUM}`,
    `document.querySelectorAll(".library-track-row").length >= 4`,
    15_000,
  );
  await setShuffle(page, false);
  const repeatAll = await setRepeat(page, "all");
  const onLast = await playLastAlbumSong(page);
  const passAdded = await waitForProviderIds(page, withPass);
  const drawer = await openQueueDrawer(page);
  const removals = [];
  for (let count = 0; count < 4; count += 1) {
    const beforeRows = await page.evaluate(
      `return document.querySelectorAll(".queue-drawer .queue-list > li").length;`,
    );
    const clicked = await page.evaluate(`
      const rows = [...document.querySelectorAll(".queue-drawer .queue-list > li")];
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const button = rows[index].querySelector('[data-queue-action="remove"]');
        if (button && !button.disabled) {
          button.click();
          return true;
        }
      }
      return false;`);
    const settled =
      clicked &&
      (await waitFor(
        page,
        `document.querySelectorAll(".queue-drawer .queue-list > li").length === ${beforeRows - 1}`,
        5000,
      ));
    removals.push({ clicked, settled });
    if (!settled) break;
  }
  await sleep(400);
  const markEmptied = await mark(page);
  const emptiedQueue = await providerIds(page);
  await fixtureCall(page, "finishCurrentTrack");
  await sleep(800);
  const afterEmptiedEvent = await providerIds(page);
  const lateEmptiedPass = typesOf(
    (await since(page, markEmptied)).transitions,
    "playLater",
  );
  check(
    "a Repeat All pass emptied by the user starts no second pass on the same song",
    opened &&
      repeatAll &&
      onLast &&
      passAdded &&
      drawer &&
      removals.length === 4 &&
      removals.every((item) => item.clicked && item.settled) &&
      sameIds(emptiedQueue, ["album-d"]) &&
      sameIds(afterEmptiedEvent, ["album-d"]) &&
      lateEmptiedPass.length === 0,
    {
      opened,
      repeatAll,
      onLast,
      passAdded,
      drawer,
      removals,
      emptiedQueue,
      afterEmptiedEvent,
      lateEmptiedPass,
    },
  );
  await closePlayingNext(page);
  await setRepeat(page, "off");
  await fixtureCall(page, "reset");
}

/** Leaves the app signed in and healthy for the next suite. */
async function restoreHealthy(page, check) {
  await fixtureCall(page, "configure", [{ hangAuthorize: false }]);
  await fixtureCall(page, "releaseAuthorize");
  if (
    await page.evaluate(`return Boolean(document.querySelector(${q(NOTICE)}));`)
  ) {
    await page.evaluate(
      `document.querySelector('${NOTICE} .primary-button')?.click(); return true;`,
    );
    await noticeGone(page, 15_000);
  }
  await ensureSignedIn(page);
  const trace = await snapshot(page);
  const connected = (await statusText(page))?.includes("Connected") === true;
  check(
    "audit fixes end signed in and healthy for the next suite",
    trace.authorized === true && connected && trace.authorizeHeld === 0,
    { authorized: trace.authorized, connected, held: trace.authorizeHeld },
  );
}

// Fails `load_pins` on both IPC transports while the page flag is set.
const PIN_FAULT_SCRIPT = `(() => {
  window.__ARLET_E2E_PIN_FAULT__ = true;
  const failed = "E2E pins file is unreadable";
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = String(input?.url ?? input);
    if (
      window.__ARLET_E2E_PIN_FAULT__ === true &&
      url.includes("ipc.localhost") &&
      url.endsWith("/load_pins")
    ) {
      return Promise.resolve(
        new Response(failed, {
          status: 500,
          headers: { "Content-Type": "text/plain", "Tauri-Response": "error" },
        }),
      );
    }
    return nativeFetch(input, init);
  };
  const webview = window.chrome?.webview;
  if (webview && typeof webview.postMessage === "function") {
    const nativePost = webview.postMessage.bind(webview);
    webview.postMessage = (message) => {
      let parsed = message;
      try {
        if (typeof message === "string") parsed = JSON.parse(message);
      } catch {
        return nativePost(message);
      }
      if (
        window.__ARLET_E2E_PIN_FAULT__ === true &&
        parsed?.cmd === "load_pins" &&
        parsed.error !== undefined
      ) {
        setTimeout(
          () => window.__TAURI_INTERNALS__.runCallback(parsed.error, failed),
          0,
        );
        return undefined;
      }
      return nativePost(message);
    };
  }
})();`;

/**
 * The saved pins cannot be read. Failure modes: the app takes them for "no
 * pins" and writes the next pin over the file; once the file reads again, the
 * earlier pins do not come back.
 */
async function unreadablePins(page, check) {
  const second = {
    id: "playlist-big",
    kind: "playlist",
    source: "library",
  };
  const before = await storedPinIds(page);
  const pinned = await pinFixturePlaylist(page);
  const injection = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: PIN_FAULT_SCRIPT,
  });
  try {
    await page.send("Page.reload", { ignoreCache: true });
    const reloaded = await waitFor(
      page,
      `window.__ARLET_E2E_PIN_FAULT__ === true && ${FIXTURE} && document.querySelector(".app-shell .player-bar") && document.querySelector(${q(STATUS)})?.textContent.includes("Connected")`,
      30_000,
    );
    const tried = await openMenuAndClick(page, second, "pin-playlist");
    const told = await waitFor(
      page,
      `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent === "Pinned playlists could not be read, so this change was not saved.")`,
      8000,
    );
    await page.evaluate(`window.__ARLET_E2E_PIN_FAULT__ = false; return true;`);
    const kept = await storedPinIds(page);
    check(
      "a pin made while the pins cannot be read does not overwrite the file",
      pinned &&
        reloaded &&
        tried &&
        told &&
        kept?.includes(FIXTURE_PIN_ID) === true &&
        !kept.includes(second.id),
      { pinned, reloaded, tried, told, kept },
    );
    const again = await openMenuAndClick(page, second, "pin-playlist");
    let merged = null;
    for (let tries = 0; tries < 20; tries += 1) {
      merged = await storedPinIds(page);
      if (merged?.includes(second.id)) break;
      await sleep(250);
    }
    check(
      "once the pins read again, a new pin is added to the saved ones",
      again &&
        merged?.includes(FIXTURE_PIN_ID) === true &&
        merged.includes(second.id),
      { again, merged },
    );
    await openMenuAndClick(page, second, "unpin-playlist");
    if (before?.includes(FIXTURE_PIN_ID) === false) {
      await openMenuAndClick(
        page,
        { ...second, id: FIXTURE_PIN_ID },
        "unpin-playlist",
      );
    }
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: injection.identifier,
    });
    await page.evaluate(`window.__ARLET_E2E_PIN_FAULT__ = false; return true;`);
  }
}

/** Audit-fix checks (see the header and docs/TESTING.md "Audit fixes"). */
export async function runAuditFixes({ page, check, logDir, artifactDir }) {
  try {
    await group(check, "audit fixes setup", async () => {
      await fixtureCall(page, "reset");
      await openHash(page, "#/home");
      const ready = await ensureSignedIn(page);
      check("audit fixes start from a signed-in fixture", ready, { ready });
      await leaveNoParkedQueue(page);
    });
    await group(check, "idle cap", () => idleCap(page, check, artifactDir));
    await group(check, "native pause", () => nativePause(page, check));
    await group(check, "online without outage", () =>
      onlineWithoutOutage(page, check),
    );
    await group(check, "clipboard copy", () =>
      clipboardCopy(page, check, logDir),
    );
    await group(check, "cancel sign-in", () =>
      cancelSignIn(page, check, artifactDir),
    );
    await group(check, "re-auth failures", () =>
      reauthFailures(page, check, logDir),
    );
    await group(check, "lost token", () => lostToken(page, check, logDir));
    await group(check, "sign out then in", () => signOutThenIn(page, check));
    await group(check, "parked queue order", () =>
      parkedQueueOrder(page, check),
    );
    await group(check, "repeat all wrap", () => repeatAllWrap(page, check));
    await group(check, "repeat pass settles", () =>
      repeatPassSettles(page, check),
    );
    await group(check, "parked station", () => parkedStation(page, check));
    await group(check, "unreadable pins", () => unreadablePins(page, check));
  } finally {
    await restoreTimers(page);
    await group(check, "audit fixes cleanup", () =>
      restoreHealthy(page, check),
    );
  }
}
