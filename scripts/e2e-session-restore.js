#!/usr/bin/env node
// Session restore against the MusicKit fixture. Seeds playback-session.json
// in the app data folder, reloads, and checks that a corrupt file starts with
// an empty queue, a valid one restores paused without provider calls, Play
// resumes at the saved index and position, Next and seeking work before Play,
// and sign-out deletes the file.
// Runs last: it signs out at the end.

import fs from "node:fs";
import path from "node:path";
import { openQueueDrawer, sleep, waitFor as pollFor } from "./e2e-helpers.js";

const SESSION_FILE = "playback-session.json";
const BACKUP_FILE = "playback-session.json.bak";
const NOW_PLAYING = ".player-bar .player-track-copy strong";
const EXPLICIT_CONTENT_SELECT = 'select[aria-label="Explicit content"]';
const SAVED_IDS = ["song-a", "song-c", "song-e"];
const SAVED_INDEX = 1;
const SAVED_POSITION = 42.5;
// Shift+Right before Play moves the saved position by the seek step.
const SEEK_STEP = 10;
const NEXT_INDEX = SAVED_INDEX + 1;
const SAVED_ITEMS = [
  {
    id: "song-a",
    title: "Track A",
    artistName: "Fixture Artist",
    albumTitle: "Fixture Album",
    resourceType: "library-songs",
    durationMs: 180_000,
  },
  {
    id: "song-c",
    title: "Track C",
    artistName: "Fixture Artist",
    albumTitle: "Fixture Album",
    resourceType: "library-songs",
    durationMs: 180_000,
    // Restored songs are queued as details with no lookup, so the rating
    // must survive the file (checked when the queue is saved again).
    explicit: true,
  },
  {
    id: "song-e",
    title: "Track E",
    artistName: "Fixture Artist",
    albumTitle: "Fixture Album",
    resourceType: "library-songs",
    durationMs: 180_000,
  },
];

const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 100);

async function waitForFile(file, present, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file) === present) return true;
    await sleep(100);
  }
  return fs.existsSync(file) === present;
}

async function reloadApp(page) {
  await page.send("Page.reload", { ignoreCache: true });
  const ready = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__ &&
      document.querySelector('.app-shell .player-bar') &&
      window.MusicKit?.getInstance?.()?.isAuthorized === true &&
      typeof window.MusicKit?.getInstance?.()?.api?.music === "function" &&
      document.querySelector('.titlebar-status')?.textContent.includes('Connected')`,
    30_000,
  );
  await sleep(1000);
  return ready;
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function clickByText(page, selector, text) {
  return page.evaluate(`
    const match = [...document.querySelectorAll(${JSON.stringify(selector)})]
      .find((node) => node.textContent.trim() === ${JSON.stringify(text)});
    match?.click();
    return Boolean(match);`);
}

function pressKey(page, key, modifiers) {
  return page.evaluate(`
    document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key: ${JSON.stringify(key)},
      bubbles: true,
      cancelable: true,
      ...${JSON.stringify(modifiers)},
    }));
    return true;`);
}

function seedSession(sessionFile, items = SAVED_ITEMS) {
  fs.writeFileSync(
    sessionFile,
    JSON.stringify({
      schemaVersion: 1,
      items,
      index: SAVED_INDEX,
      positionSeconds: SAVED_POSITION,
      savedAt: Date.now() - 60_000,
    }),
  );
}

function setResumeToggle(page, checked) {
  return page.evaluate(`
    const label = [...document.querySelectorAll("label")]
      .find((node) => node.textContent.includes("Resume where I left off"));
    const input = label?.querySelector('input[type="checkbox"]');
    if (!input) return false;
    if (input.checked !== ${checked}) input.click();
    return true;`);
}

async function savedSettings(page) {
  const raw = await page.evaluate(
    'return await window.__TAURI_INTERNALS__.invoke("load_settings");',
  );
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}

async function establishSessionSettings(page, check) {
  await page.evaluate('location.hash = "#/settings"; return true;');
  const ready = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(EXPLICIT_CONTENT_SELECT)}) &&
      document.querySelector("#playback-heading")`,
  );
  const selected = ready
    ? await page.evaluate(`
        const select = document.querySelector(${JSON.stringify(EXPLICIT_CONTENT_SELECT)});
        if (!select) return false;
        select.value = "auto";
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return select.value === "auto";`)
    : false;
  const resumeEnabled = ready && (await setResumeToggle(page, true));
  const deadline = Date.now() + 5000;
  let settings;
  while (Date.now() < deadline) {
    settings = await savedSettings(page);
    if (
      settings?.explicitContent === "auto" &&
      settings?.restoreSession === true
    ) {
      break;
    }
    await sleep(100);
  }
  const autoplayApplied =
    typeof settings?.autoplay === "boolean" &&
    (await waitFor(
      page,
      `window.MusicKit?.getInstance?.()?.autoplayEnabled === ${settings.autoplay}`,
      5000,
    ));
  check(
    "session restore starts in Auto with Resume enabled",
    ready &&
      selected &&
      resumeEnabled &&
      settings?.explicitContent === "auto" &&
      settings?.restoreSession === true &&
      autoplayApplied,
    {
      ready,
      selected,
      resumeEnabled,
      explicitContent: settings?.explicitContent,
      restoreSession: settings?.restoreSession,
      autoplay: settings?.autoplay,
      autoplayApplied,
    },
  );
}

/**
 * Shuffle, Autoplay and Explicit content changes before the first Play.
 * Failure modes: the provider's empty queue replaces the restored one and the
 * drawer empties; Play then says playing with no song.
 */
async function modeChangesBeforePlay(page, check, sessionFile) {
  const shuffle =
    "document.querySelector('button[aria-label=\"Toggle shuffle\"]')";
  const rows = () =>
    page.evaluate(
      'return document.querySelectorAll(".queue-list > li").length;',
    );
  await page.evaluate("window.__ARLET_E2E_MUSIC__.reset(); return true;");
  await sleep(2500);
  // Rated clean, so Clean itself has no song to leave out.
  seedSession(
    sessionFile,
    SAVED_ITEMS.map((item) => ({ ...item, explicit: false })),
  );
  await reloadApp(page);
  const restored = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent === "Track C"`,
    15_000,
  );

  // Turning Shuffle off publishes the provider's queue, empty here.
  const toggles = [];
  for (const pressed of ["true", "false"]) {
    await page.evaluate(`${shuffle}?.click(); return true;`);
    toggles.push(
      await waitFor(
        page,
        `${shuffle}?.getAttribute("aria-pressed") === "${pressed}"`,
      ),
    );
  }
  await page.evaluate('location.hash = "#/settings"; return true;');
  await waitFor(page, 'document.querySelector("#playback-heading")');
  const autoplay = `[...document.querySelectorAll("label")].find((node) => node.textContent.trim() === "Autoplay")?.querySelector('input[type="checkbox"]')`;
  for (let click = 0; click < 2; click += 1) {
    toggles.push(
      await page.evaluate(
        `const input = ${autoplay}; input?.click(); return Boolean(input);`,
      ),
    );
    await sleep(500);
  }
  for (const value of ["clean", "auto"]) {
    await page.evaluate(`
      const select = document.querySelector(${JSON.stringify(EXPLICIT_CONTENT_SELECT)});
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return true;`);
    await sleep(800);
    toggles.push((await savedSettings(page))?.explicitContent === value);
  }

  await openQueueDrawer(page);
  const queued = await rows();
  const title = await page.evaluate(
    `return document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent ?? null;`,
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Toggle Playing Next"]')?.click();
    document.querySelector(".play-button")?.click();
    return true;`);
  const played = await waitFor(
    page,
    'window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((item) => item.type === "play")',
    15_000,
  );
  const setQueue = await page.evaluate(
    'return window.__ARLET_E2E_MUSIC__.snapshot().transitions.find((item) => item.type === "setQueue") ?? null;',
  );
  check(
    "a restored queue survives Shuffle, Autoplay and Clean changes before the first Play",
    restored &&
      toggles.every(Boolean) &&
      queued === SAVED_IDS.length &&
      title === "Track C" &&
      played &&
      setQueue?.ids?.[0] === SAVED_IDS[SAVED_INDEX],
    { restored, toggles, queued, title, played, setQueue },
  );
}

/** Session restore: corrupt, valid, play, toggle, and sign-out cases. */
export async function runSessionRestore({ page, check, dataDir }) {
  const sessionFile = path.join(dataDir, SESSION_FILE);
  const backupFile = path.join(dataDir, BACKUP_FILE);

  await establishSessionSettings(page, check);

  // Earlier scenarios leave a queue behind. reset() empties it, so the
  // pagehide save on reload has nothing to write over the seeded files.
  await page.evaluate("window.__ARLET_E2E_MUSIC__.reset(); return true;");
  await sleep(2500);

  // 1. Corrupt main file and corrupt backup: startup ignores both.
  fs.writeFileSync(sessionFile, '{"schemaVersion":1,"items":[');
  fs.writeFileSync(backupFile, "not json");
  const corruptReloaded = await reloadApp(page);
  await sleep(1000);
  const corrupt = await page.evaluate(`
    location.hash = "#/settings";
    return {
      nowPlaying: document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent ?? null,
    };`);
  const usable = await waitFor(
    page,
    'document.querySelector("h1")?.textContent === "Settings"',
  );
  check(
    "corrupt saved queue starts with an empty queue and a usable app",
    corruptReloaded && corrupt.nowPlaying === "Nothing playing" && usable,
    { ...corrupt, usable },
  );

  // 2. Valid main file, backup removed: queue renders paused, no provider calls.
  fs.rmSync(backupFile, { force: true });
  seedSession(sessionFile);
  await reloadApp(page);
  const restored = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent === "Track C"`,
    15_000,
  );
  await openQueueDrawer(page);
  const queueRows = await waitFor(
    page,
    'document.querySelectorAll(".queue-list > li").length === 3',
  );
  const restoredView = await page.evaluate(`
    const trace = window.__ARLET_E2E_MUSIC__.snapshot();
    return {
      button: document.querySelector(".play-button")?.getAttribute("aria-label") ?? null,
      position: document.querySelector(".player-progress span")?.textContent ?? null,
      activeRow: document.querySelector(".queue-row-shell.is-active")?.textContent ?? null,
      // Applying the saved volume at startup is not a playback call.
      transitions: trace.transitions
        .map((item) => item.type)
        .filter((type) => type !== "volume"),
    };`);
  check(
    "saved queue renders paused at the saved position with no provider calls",
    restored &&
      queueRows &&
      restoredView.button === "Play" &&
      restoredView.position === "0:42" &&
      restoredView.activeRow?.includes("Track C") &&
      restoredView.transitions.length === 0,
    { restored, queueRows, ...restoredView },
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Toggle Playing Next"]')?.click();
    return true;`);

  // 2b. A seek shortcut before Play moves the saved position only.
  await pressKey(page, "ArrowRight", { shiftKey: true });
  const seekShown = await waitFor(
    page,
    'document.querySelector(".player-progress span")?.textContent === "0:52"',
  );
  const seekTransitions = await page.evaluate(`
    return window.__ARLET_E2E_MUSIC__.snapshot().transitions
      .map((item) => item.type)
      .filter((type) => type !== "volume");`);
  check(
    "a seek before Play moves the restored position without provider calls",
    seekShown && seekTransitions.length === 0,
    {
      seekShown,
      position: await page.evaluate(
        'return document.querySelector(".player-progress span")?.textContent ?? null;',
      ),
      transitions: seekTransitions,
    },
  );

  // 3. Play resumes at the saved index and seeks to the saved position.
  await page.evaluate(`
    document.querySelector(".play-button")?.click();
    return true;`);
  const resumed = await waitFor(
    page,
    'window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((item) => item.type === "seekToTime")',
    15_000,
  );
  const transitions = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot().transitions;",
  );
  const indexOf = (type) => transitions.findIndex((item) => item.type === type);
  const setQueue = transitions.find((item) => item.type === "setQueue");
  const played = transitions.find((item) => item.type === "play");
  const seek = transitions.find((item) => item.type === "seekToTime");
  check(
    "Play sets the saved queue starting at the saved song, then seeks to the position chosen before Play",
    resumed &&
      // MusicKit's queue starts at the saved song; earlier songs stay with
      // Arlet for Previous.
      JSON.stringify(setQueue?.ids) ===
        JSON.stringify(SAVED_IDS.slice(SAVED_INDEX)) &&
      setQueue?.options?.startWith === 0 &&
      played?.index === 0 &&
      Math.abs((seek?.seconds ?? -1) - (SAVED_POSITION + SEEK_STEP)) < 0.001 &&
      indexOf("setQueue") < indexOf("play") &&
      indexOf("play") < indexOf("seekToTime"),
    { order: transitions.map((item) => item.type), setQueue, played, seek },
  );

  await modeChangesBeforePlay(page, check, sessionFile);

  // 3b. Next on a freshly restored queue starts the following saved song.
  await page.evaluate("window.__ARLET_E2E_MUSIC__.reset(); return true;");
  await sleep(2500);
  fs.rmSync(backupFile, { force: true });
  seedSession(sessionFile);
  await reloadApp(page);
  const restoredAgain = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent === "Track C"`,
    15_000,
  );
  await pressKey(page, "ArrowRight", { ctrlKey: true });
  const skipped = await waitFor(
    page,
    'window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((item) => item.type === "play")',
    15_000,
  );
  const skipTransitions = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot().transitions;",
  );
  const skipQueue = skipTransitions.find((item) => item.type === "setQueue");
  const skipPlay = skipTransitions.find((item) => item.type === "play");
  const skipTitle = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent === "Track E"`,
  );
  check(
    "Next on a restored queue plays the following saved song",
    restoredAgain &&
      skipped &&
      skipTitle &&
      JSON.stringify(skipQueue?.ids) ===
        JSON.stringify(SAVED_IDS.slice(NEXT_INDEX)) &&
      skipQueue?.options?.startWith === 0 &&
      skipPlay?.index === 0 &&
      !skipTransitions.some((item) => item.type === "seekToTime"),
    {
      restoredAgain,
      skipTitle,
      order: skipTransitions.map((item) => item.type),
      skipQueue,
      skipPlay,
    },
  );

  // 4. Turning Resume off deletes the file; turning it back on saves again.
  await page.evaluate('location.hash = "#/settings"; return true;');
  await waitFor(page, 'document.querySelector("#playback-heading")');
  await setResumeToggle(page, false);
  const deletedByToggle = await waitForFile(sessionFile, false);
  check("turning Resume off deletes the saved queue", deletedByToggle, {
    stillExists: fs.existsSync(sessionFile),
  });
  await setResumeToggle(page, true);
  await page.evaluate(`
    document.querySelector(".play-button")?.click();
    return true;`);
  const savedAgain = await waitForFile(sessionFile, true, 8_000);
  const saved = readJson(sessionFile);
  const playingTitle = await page.evaluate(
    `return document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent ?? null;`,
  );
  check(
    "turning Resume back on saves the whole queue, ratings included, after the next pause",
    savedAgain &&
      // The saved queue is the whole one: the songs before the one Next
      // played (kept by Arlet for Previous) and that song, selected.
      JSON.stringify(saved?.items?.map((item) => item.id)) ===
        JSON.stringify(SAVED_IDS) &&
      saved?.index === NEXT_INDEX &&
      // Restored with its rating, and saved again with it.
      saved?.items?.[1]?.explicit === true,
    {
      savedAgain,
      index: saved?.index,
      ids: saved?.items?.map((item) => item.id),
      playingTitle,
      provider: await page.evaluate(
        "return window.__ARLET_E2E_MUSIC__.snapshot().queue;",
      ),
    },
  );

  // 4b. Turning Resume off while a restored queue is parked deletes the file
  // but leaves the parked queue playable from its saved position.
  // Failure modes: turning Resume off clears pendingRestore so Play starts
  // nothing, or the file survives and would restore on the next launch.
  await page.evaluate("window.__ARLET_E2E_MUSIC__.reset(); return true;");
  await sleep(2500);
  fs.rmSync(backupFile, { force: true });
  seedSession(sessionFile);
  await reloadApp(page);
  const parkedRestored = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent === "Track C" &&
      document.querySelector(".player-progress span")?.textContent === "0:42"`,
    15_000,
  );
  await page.evaluate('location.hash = "#/settings"; return true;');
  await waitFor(page, 'document.querySelector("#playback-heading")');
  await setResumeToggle(page, false);
  const parkedFileGone = await waitForFile(sessionFile, false);
  const parkedStillShown = await page.evaluate(`
    return {
      title: document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent ?? null,
      position: document.querySelector(".player-progress span")?.textContent ?? null,
      button: document.querySelector(".play-button")?.getAttribute("aria-label") ?? null,
    };`);
  const parkedMark = await page.evaluate(`
    return window.__ARLET_E2E_MUSIC__.snapshot().transitions.length;`);
  await page.evaluate(`
    document.querySelector(".play-button")?.click();
    return true;`);
  const parkedResumed = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions
      .slice(${parkedMark})
      .some((item) => item.type === "play")`,
    15_000,
  );
  const parkedTransitions = await page.evaluate(
    `return window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${parkedMark});`,
  );
  const parkedSetQueue = parkedTransitions.find(
    (item) => item.type === "setQueue",
  );
  const parkedSeek = parkedTransitions.find(
    (item) => item.type === "seekToTime",
  );
  await sleep(2500);
  check(
    "turning Resume off while a restored queue is parked keeps it playable from its position",
    parkedRestored &&
      parkedFileGone &&
      !fs.existsSync(sessionFile) &&
      parkedStillShown.title === "Track C" &&
      parkedStillShown.position === "0:42" &&
      parkedStillShown.button === "Play" &&
      parkedResumed &&
      JSON.stringify(parkedSetQueue?.ids) ===
        JSON.stringify(SAVED_IDS.slice(SAVED_INDEX)) &&
      parkedSetQueue?.options?.startWith === 0 &&
      parkedSeek !== undefined &&
      Math.abs((parkedSeek?.seconds ?? -1) - SAVED_POSITION) < 0.001 &&
      !fs.existsSync(sessionFile),
    {
      parkedRestored,
      parkedFileGone,
      parkedStillShown,
      parkedResumed,
      parkedSetQueue,
      parkedSeek,
      order: parkedTransitions.map((item) => item.type),
      fileAfterPlay: fs.existsSync(sessionFile),
    },
  );
  await setResumeToggle(page, true);

  // 5. Sign-out deletes the file, and no save follows it.
  await page.evaluate('location.hash = "#/settings"; return true;');
  await clickByText(page, "button", "Sign out");
  const signedOut = await waitFor(
    page,
    '[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in")',
    15_000,
  );
  const removed = await waitForFile(sessionFile, false);
  await sleep(3000);
  check(
    "sign-out deletes the saved queue and nothing is written afterwards",
    signedOut &&
      removed &&
      !fs.existsSync(sessionFile) &&
      !fs.existsSync(backupFile),
    {
      signedOut,
      removed,
      stillExists: fs.existsSync(sessionFile),
      nowPlayingAfterSignOut: await page.evaluate(
        `return document.querySelector(${JSON.stringify(NOW_PLAYING)})?.textContent ?? null;`,
      ),
    },
  );
}
