import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  openQueueDrawer,
  fixtureCall,
  sleep,
  waitFor as pollFor,
} from "./e2e-helpers.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const CURRENT_TITLE =
  'document.querySelector(".player-bar .player-track-copy strong")?.textContent';
const PLAYLIST_TRACK_A_READY =
  'document.querySelector(".library-detail-hero h1")?.textContent?.startsWith("Fixture Playlist") && document.querySelector(".library-track-row")?.textContent.includes("Track A")';
const ALBUM_TRACK_A_READY =
  'document.querySelector(".library-detail-hero h1")?.textContent?.startsWith("Fixture Album") && document.querySelector(".library-track-row")?.textContent.includes("Album Track A")';
const ALBUM_TRACK_C_READY =
  'document.querySelector(".library-detail-hero h1")?.textContent?.startsWith("Fixture Album") && [...document.querySelectorAll(".library-track-row")].some((row) => row.textContent.includes("Album Track C"))';
const QUEUE_IDS_FROM_OPTIONS = `const idsFromOptions = (options) => {
  const ids = [];
  if (Array.isArray(options?.items)) {
    ids.push(...options.items.map((item) => String(item?.id)));
  }
  for (const key of ["songs", "musicVideos"]) {
    if (Array.isArray(options?.[key])) ids.push(...options[key].map(String));
  }
  return ids;
};`;
const q = (value) => JSON.stringify(value);
const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 50);

async function required(page, expression, label, timeoutMs = 10_000) {
  if (!(await waitFor(page, expression, timeoutMs))) throw new Error(label);
}

async function state(page) {
  return page.evaluate(`
    const fixture = ${FIXTURE}.snapshot();
    return {
      authorized: fixture.authorized,
      status: document.querySelector(".titlebar-status")?.textContent.trim() ?? "",
      expiredNotice: Boolean(document.querySelector(".session-expired-notice")),
      title: ${CURRENT_TITLE} ?? null,
      queueIds: fixture.queue.items.map((item) => item.id),
      queueIndex: fixture.queue.index,
      activeId: fixture.queue.activeId,
      queueEdit: fixture.queueEdit,
      transitions: fixture.transitions,
    };
  `);
}

async function fresh(page) {
  await fixtureCall(page, "reset");
  await page.send("Page.reload", { ignoreCache: true });
  await required(
    page,
    `${FIXTURE} && document.querySelector(".app-shell .player-bar")`,
    "Fixture reload failed",
    30_000,
  );
  await required(
    page,
    'document.querySelector(".titlebar-status")?.textContent.includes("Connected")',
    "Fixture did not start connected",
    15_000,
  );
  return state(page);
}

async function route(page, hash, ready) {
  await page.evaluate(`location.hash = ${q(hash)}; return true;`);
  await required(page, ready, `Route not ready: ${hash}`, 15_000);
}

async function startRow(page, index, title) {
  const clicked = await page.evaluate(`return (() => {
    const row = document.querySelectorAll(".library-track-row")[${index}];
    if (!row) return false;
    row.click();
    return true;
  })()`);
  await required(
    page,
    `${CURRENT_TITLE} === ${q(title)}`,
    `Track did not start: ${title}`,
    15_000,
  );
  return { clicked, state: await state(page) };
}

function preconditions(check, name, conditions, passed, detail) {
  const met = Object.values(conditions).filter(Boolean).length;
  check(name, met === Object.keys(conditions).length && passed, {
    preconditions: conditions,
    preconditionsMet: met,
    expectedPreconditions: Object.keys(conditions).length,
    ...detail,
  });
}

async function rejectHeld(page, key, id) {
  await page.evaluate(`(() => {
    const error = new Error("One or more items could not be resolved: " + ${q(id)});
    error.errorCode = "NOT_FOUND";
    error.data = [{ id: ${q(id)} }];
    const audit = window[${q(key)}];
    audit.released = true;
    audit.reject(error);
    return true;
  })()`);
  await sleep(700);
}

async function saveScreenshot(page, artifactDir, name) {
  const result = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(
    path.join(artifactDir, name),
    Buffer.from(result.data, "base64"),
  );
}

async function stalePlayNext(page, check) {
  await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  const initial = await startRow(page, 0, "Track A");
  await page.evaluate(`(() => {
    const instance = window.MusicKit.getInstance();
    ${QUEUE_IDS_FROM_OPTIONS}
    const original = instance.playNext.bind(instance);
    const audit = window.__DEEP_PLAY_NEXT__ = { held: false, released: false, retries: [] };
    instance.playNext = async (options) => {
      if (!audit.held) {
        audit.held = true;
        await new Promise((_resolve, reject) => { audit.reject = reject; });
      }
      if (audit.released) audit.retries.push(idsFromOptions(options));
      return original(options);
    };
    return true;
  })()`);
  await fixtureCall(page, "selectContext", [
    { id: "album-1", kind: "album", source: "library" },
  ]);
  await required(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-next-collection"]:not(:disabled)')`,
    "Album Play next menu missing",
  );
  const actionAccepted = await page.evaluate(`return (() => {
    const item = document.querySelector('.context-menu [data-menu-item="play-next-collection"]');
    if (!item || item.disabled) return false;
    item.click();
    return true;
  })()`);
  await required(
    page,
    "window.__DEEP_PLAY_NEXT__?.held === true",
    "Old Play next call was not held",
  );
  const held = await page.evaluate(
    "return window.__DEEP_PLAY_NEXT__?.held === true;",
  );

  await route(page, "#/album/album-1", ALBUM_TRACK_C_READY);
  const newerPlay = await startRow(page, 2, "Album Track C");
  const beforeFailure = await state(page);
  await rejectHeld(page, "__DEEP_PLAY_NEXT__", "album-a");
  const afterFailure = await state(page);
  const retries = await page.evaluate(
    "return window.__DEEP_PLAY_NEXT__?.retries ?? [];",
  );
  const lateTransitions = afterFailure.transitions.slice(
    beforeFailure.transitions.length,
  );
  const pre = {
    playlistStarted: initial.clicked && initial.state.activeId === "song-a",
    userSelectedPlayNext: actionAccepted,
    oldCallHeld: held,
    newerPlayOwnsQueue:
      newerPlay.clicked && beforeFailure.activeId === "album-c",
  };
  preconditions(
    check,
    "an unresolved Play next from an older selection cannot insert after a newer Play",
    pre,
    retries.length === 0 &&
      JSON.stringify(afterFailure.queueIds) ===
        JSON.stringify(beforeFailure.queueIds) &&
      afterFailure.activeId === beforeFailure.activeId &&
      afterFailure.title === "Album Track C" &&
      !lateTransitions.some((item) => item.type === "playNext"),
    { beforeFailure, afterFailure, retries, lateTransitions },
  );
  return { preconditions: pre, beforeFailure, afterFailure, retries };
}

async function staleQueueSelection(page, check) {
  await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  const initial = await startRow(page, 0, "Track A");
  await page.evaluate(`(() => {
    const instance = window.MusicKit.getInstance();
    instance.changeToMediaAtIndex = undefined;
    if (typeof instance.changeToMediaAtIndex === "function") throw new Error("changeToMediaAtIndex could not be removed from the MusicKit instance");
    ${QUEUE_IDS_FROM_OPTIONS}
    const original = instance.setQueue.bind(instance);
    const audit = window.__DEEP_QUEUE_SELECTION__ = { held: false, released: false, retries: [] };
    instance.setQueue = async (options) => {
      if (!audit.held) {
        audit.held = true;
        await new Promise((_resolve, reject) => { audit.reject = reject; });
      }
      if (audit.released) audit.retries.push(idsFromOptions(options));
      return original(options);
    };
    return true;
  })()`);
  await openQueueDrawer(page);
  const indexedSelectionMethodsRemoved = await page.evaluate(`return (() => {
    const instance = window.MusicKit.getInstance();
    return typeof instance.changeToMediaAtIndex !== "function";
  })()`);
  await required(
    page,
    'document.querySelectorAll(".queue-drawer .queue-row").length >= 3',
    "Queue drawer did not show the playlist queue",
  );
  const selectionAccepted = await page.evaluate(`return (() => {
    const row = document.querySelectorAll(".queue-drawer .queue-row")[1];
    if (!row) return false;
    row.click();
    return true;
  })()`);
  await required(
    page,
    "window.__DEEP_QUEUE_SELECTION__?.held === true",
    "Queue selection fallback was not held",
  );
  const held = await page.evaluate(
    "return window.__DEEP_QUEUE_SELECTION__?.held === true;",
  );

  await route(page, "#/album/album-1", ALBUM_TRACK_C_READY);
  const newerPlay = await startRow(page, 2, "Album Track C");
  const beforeFailure = await state(page);
  await rejectHeld(page, "__DEEP_QUEUE_SELECTION__", "song-duplicate");
  const afterFailure = await state(page);
  const retries = await page.evaluate(
    "return window.__DEEP_QUEUE_SELECTION__?.retries ?? [];",
  );
  const lateTransitions = afterFailure.transitions.slice(
    beforeFailure.transitions.length,
  );
  const pre = {
    playlistStarted: initial.clicked && initial.state.activeId === "song-a",
    indexedSelectionMethodsRemoved,
    userSelectedQueueRow: selectionAccepted,
    oldFallbackHeld: held,
    newerPlayOwnsQueue:
      newerPlay.clicked && beforeFailure.activeId === "album-c",
  };
  preconditions(
    check,
    "an unresolved queue-selection fallback cannot replace a newer Play",
    pre,
    retries.length === 0 &&
      JSON.stringify(afterFailure.queueIds) ===
        JSON.stringify(beforeFailure.queueIds) &&
      afterFailure.activeId === beforeFailure.activeId &&
      afterFailure.title === "Album Track C" &&
      !lateTransitions.some((item) =>
        ["setQueue", "selectIndex", "seekToTime", "play"].includes(item.type),
      ),
    { beforeFailure, afterFailure, retries, lateTransitions },
  );
  return { preconditions: pre, beforeFailure, afterFailure, retries };
}

async function parkedResume(page, check) {
  await fresh(page);
  await route(page, "#/album/album-1", ALBUM_TRACK_A_READY);
  const initial = await startRow(page, 0, "Album Track A");
  await fixtureCall(page, "emitPlaybackTime", [42]);
  const positionSaved = await waitFor(
    page,
    'document.querySelector(\'input[aria-label="Playback position"]\')?.getAttribute("aria-valuetext") === "0:42 of 3:00"',
  );
  const pauseAccepted = await page.evaluate(`return (() => {
    const nativeTimeout = window.setTimeout;
    window.__DEEP_TIMEOUT__ = nativeTimeout;
    window.setTimeout = (callback, delay, ...args) =>
      nativeTimeout(callback, delay === 60000 ? 100 : delay, ...args);
    const instance = window.MusicKit.getInstance();
    const originalStop = instance.stop.bind(instance);
    const audit = window.__DEEP_PARKED_STOP__ = { held: false, released: false };
    instance.stop = (...args) => {
      originalStop(...args);
      audit.held = true;
      return new Promise((resolve) => {
        audit.release = () => { audit.released = true; resolve(); };
      });
    };
    const pause = document.querySelector('.player-bar button[aria-label="Pause"]');
    if (!pause || pause.disabled) return false;
    pause.click();
    return true;
  })()`);
  await required(
    page,
    "window.__DEEP_PARKED_STOP__?.held === true",
    "Handoff stop was not held",
  );
  const stopHeld = await page.evaluate(
    "return window.__DEEP_PARKED_STOP__?.held === true;",
  );
  const resumeClicked = await page.evaluate(`return (() => {
    window.setTimeout = window.__DEEP_TIMEOUT__;
    const play = document.querySelector('.player-bar button[aria-label="Play"]');
    if (!play || play.disabled) return false;
    play.click();
    return true;
  })()`);
  await sleep(150);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  const newerPlay = await startRow(page, 0, "Track A");
  const beforeRelease = await state(page);
  const lateStart = beforeRelease.transitions.length;
  await page.evaluate("window.__DEEP_PARKED_STOP__.release(); return true;");
  await sleep(700);
  const afterRelease = await state(page);
  const lateTransitions = afterRelease.transitions.slice(lateStart);
  const staleActions = lateTransitions.filter((item) =>
    ["setQueue", "selectIndex", "seekToTime", "play", "pause"].includes(
      item.type,
    ),
  );
  const pre = {
    olderTrackStarted: initial.clicked && initial.state.activeId === "album-a",
    oldPositionWas42Seconds: positionSaved,
    pauseStartedHandoff: pauseAccepted,
    handoffStopHeld: stopHeld,
    parkedResumeRequested: resumeClicked,
    newerPlayOwnsQueue:
      newerPlay.clicked && beforeRelease.activeId === "song-a",
  };
  preconditions(
    check,
    "a parked resume waiting for stop cannot replace a newer Play or seek to its saved position",
    pre,
    JSON.stringify(afterRelease.queueIds) ===
      JSON.stringify(beforeRelease.queueIds) &&
      afterRelease.activeId === beforeRelease.activeId &&
      afterRelease.title === "Track A" &&
      !staleActions.some(
        (item) =>
          ["setQueue", "selectIndex", "play", "pause"].includes(item.type) ||
          (item.type === "seekToTime" && Number(item.seconds) === 42),
      ),
    { beforeRelease, afterRelease, staleActions, lateTransitions },
  );
  return { preconditions: pre, beforeRelease, afterRelease, staleActions };
}

async function staleQueueEdit(page, check) {
  await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  const initial = await startRow(page, 0, "Track A");
  await fixtureCall(page, "configure", [{ nativeQueueEdit: false }]);
  await openQueueDrawer(page);
  // The repeated song is split into its own batch, so all six rows queue.
  await required(
    page,
    'document.querySelectorAll(".queue-drawer .queue-list > li").length === 6',
    "Six-song queue did not render",
  );
  const beforeEdit = await state(page);
  const removeAccepted = await page.evaluate(`return (() => {
    const instance = window.MusicKit.getInstance();
    ${QUEUE_IDS_FROM_OPTIONS}
    const original = instance.setQueue.bind(instance);
    const audit = window.__DEEP_QUEUE_EDIT__ = {
      held: false,
      released: false,
      heldIds: [],
      afterReject: [],
    };
    instance.setQueue = async (options) => {
      const ids = idsFromOptions(options);
      if (!audit.held) {
        audit.held = true;
        audit.heldIds = ids;
        await new Promise((_resolve, reject) => { audit.reject = reject; });
      }
      if (audit.released) audit.afterReject.push(ids);
      return original(options);
    };
    const row = document.querySelectorAll(".queue-drawer .queue-list > li")[3];
    const remove = row?.querySelector('[data-queue-action="remove"]');
    if (!remove || remove.disabled) return false;
    remove.click();
    return true;
  })()`);
  await required(
    page,
    "window.__DEEP_QUEUE_EDIT__?.held === true",
    "Upcoming-row queue rebuild was not held",
  );
  const heldEdit = await page.evaluate(`return {
    held: window.__DEEP_QUEUE_EDIT__?.held === true,
    ids: window.__DEEP_QUEUE_EDIT__?.heldIds ?? [],
  };`);
  await route(page, "#/album/album-1", ALBUM_TRACK_C_READY);
  const newerPlay = await startRow(page, 2, "Album Track C");
  const beforeFailure = await state(page);
  const lateStart = beforeFailure.transitions.length;
  await rejectHeld(page, "__DEEP_QUEUE_EDIT__", "song-duplicate");
  const afterFailure = await state(page);
  const afterRejectCalls = await page.evaluate(
    "return window.__DEEP_QUEUE_EDIT__?.afterReject ?? [];",
  );
  const lateTransitions = afterFailure.transitions.slice(lateStart);
  const staleActions = lateTransitions.filter((item) =>
    ["setQueue", "selectIndex", "seekToTime", "play", "pause"].includes(
      item.type,
    ),
  );
  const pre = {
    playlistStarted:
      initial.clicked &&
      JSON.stringify(beforeEdit.queueIds) ===
        JSON.stringify([
          "song-a",
          "song-duplicate",
          "song-c",
          "song-duplicate",
          "song-e",
          "song-f",
        ]) &&
      beforeEdit.activeId === "song-a",
    rebuildTierEnabled: beforeEdit.queueEdit?.native === false,
    removeUpcomingRowStarted:
      removeAccepted &&
      heldEdit.held &&
      JSON.stringify(heldEdit.ids) ===
        JSON.stringify([
          "song-a",
          "song-duplicate",
          "song-c",
          "song-e",
          "song-f",
        ]),
    newerPlayOwnsQueue:
      newerPlay.clicked && beforeFailure.activeId === "album-c",
  };
  preconditions(
    check,
    "an older queue-edit rebuild rejected with NOT_FOUND cannot reselect, seek, or play over a newer queue",
    pre,
    afterRejectCalls.length === 0 &&
      staleActions.length === 0 &&
      JSON.stringify(afterFailure.queueIds) ===
        JSON.stringify(beforeFailure.queueIds) &&
      afterFailure.activeId === beforeFailure.activeId &&
      afterFailure.title === "Album Track C",
    {
      beforeEdit,
      heldEdit,
      beforeFailure,
      afterFailure,
      afterRejectCalls,
      staleActions,
      lateTransitions,
    },
  );
  return {
    preconditions: pre,
    beforeEdit,
    heldEdit,
    beforeFailure,
    afterFailure,
    staleActions,
    afterRejectCalls,
  };
}

function readPins(pinsPath) {
  if (!fs.existsSync(pinsPath))
    return { exists: false, raw: null, value: null };
  const raw = fs.readFileSync(pinsPath, "utf8");
  return { exists: true, raw, value: JSON.parse(raw) };
}

function hasPin(snapshot, id) {
  return Boolean(snapshot.value?.pins?.some((pin) => pin.id === id));
}

function pinSaveFailureCount(logPath) {
  if (!fs.existsSync(logPath)) return 0;
  return (
    fs.readFileSync(logPath, "utf8").match(/Pinned playlists save failed:/gu)
      ?.length ?? 0
  );
}

async function waitForPins(pinsPath, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let snapshot;
  while (Date.now() < deadline) {
    snapshot = readPins(pinsPath);
    if (predicate(snapshot)) return snapshot;
    await sleep(50);
  }
  return snapshot ?? readPins(pinsPath);
}

function removeOwnedEmptyDirectory(directory, owned) {
  if (!owned || !fs.existsSync(directory)) return;
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error("Owned pin fault path is no longer an empty directory");
  }
  if (fs.readdirSync(directory).length > 0) {
    throw new Error("Owned pin fault directory contains unexpected entries");
  }
  fs.rmdirSync(directory);
}

async function pinPersistence(page, check, dataDir, logDir, artifactDir) {
  await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  const buttonSelector =
    '[...document.querySelectorAll(".library-detail-hero button")].find((button) => ["Pin", "Unpin"].includes(button.textContent.trim()))';
  await required(page, buttonSelector, "Playlist pin control missing");
  let button = await page.evaluate(
    `return ${buttonSelector}?.textContent.trim() ?? null;`,
  );
  if (button === "Unpin") {
    await page.evaluate(`${buttonSelector}?.click(); return true;`);
    await required(
      page,
      `${buttonSelector}?.textContent.trim() === "Pin"`,
      "Existing test pin did not clear",
    );
  }
  button = await page.evaluate(
    `return ${buttonSelector}?.textContent.trim() ?? null;`,
  );
  const pinsPath = path.join(dataDir, "pins.json");
  const logPath = path.join(logDir, "arlet.log");
  const before = await waitForPins(
    pinsPath,
    (snapshot) => !hasPin(snapshot, "playlist-1"),
  );
  const cleanBefore = !hasPin(before, "playlist-1");
  const faultPath = path.join(dataDir, "pins.json.tmp");
  if (fs.existsSync(faultPath)) {
    throw new Error(
      "Pin temporary path is already occupied; fault not installed",
    );
  }
  fs.mkdirSync(faultPath);
  const faultOwned = true;
  let failedSave;
  try {
    const failureCountBefore = pinSaveFailureCount(logPath);
    await page.evaluate(`${buttonSelector}?.click(); return true;`);
    const deadline = Date.now() + 5000;
    let failureCountAfter = pinSaveFailureCount(logPath);
    while (failureCountAfter <= failureCountBefore && Date.now() < deadline) {
      await sleep(50);
      failureCountAfter = pinSaveFailureCount(logPath);
    }
    const visibleError = await waitFor(
      page,
      'Boolean(document.querySelector(".action-toast:not(.action-toast-success) .action-toast-message"))',
      5000,
    );
    const ui = await page.evaluate(`return (() => ({
      button: ${buttonSelector}?.textContent.trim() ?? null,
      errors: [...document.querySelectorAll(".action-toast:not(.action-toast-success) .action-toast-message")]
        .map((node) => node.textContent?.trim() ?? ""),
    }))()`);
    const after = readPins(pinsPath);
    failedSave = {
      before,
      after,
      ui,
      failureCountBefore,
      failureCountAfter,
      nativeFailureObserved: failureCountAfter > failureCountBefore,
      visibleError,
    };
    const pre = {
      pinControlWasReady: button === "Pin",
      persistedPinWasAbsent: cleanBefore,
      nativeFaultWasInstalled: fs.existsSync(faultPath),
      saveFailureWasLogged: failureCountAfter > failureCountBefore,
    };
    preconditions(
      check,
      "a failed native pin save shows an error and leaves persisted pins unchanged",
      pre,
      visibleError &&
        ui.errors.some((message) =>
          message.toLowerCase().includes("could not be saved"),
        ) &&
        before.raw === after.raw &&
        !hasPin(after, "playlist-1"),
      failedSave,
    );
    await saveScreenshot(
      page,
      artifactDir,
      "screenshot-deep-regressions-pins-error.png",
    );
  } finally {
    removeOwnedEmptyDirectory(faultPath, faultOwned);
  }

  const afterFailedReload = await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  const unpinnedAfterReload =
    (await page.evaluate(
      `return ${buttonSelector}?.textContent.trim() ?? null;`,
    )) === "Pin";
  await page.evaluate(`${buttonSelector}?.click(); return true;`);
  const recoveryDeadline = Date.now() + 5000;
  const recovered = await waitForPins(
    pinsPath,
    (snapshot) => hasPin(snapshot, "playlist-1"),
    recoveryDeadline - Date.now(),
  );
  const afterRecoveryReload = await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  const pinnedAfterReload =
    (await page.evaluate(
      `return ${buttonSelector}?.textContent.trim() ?? null;`,
    )) === "Unpin";
  const recoveryPre = {
    failedSaveLeftDiskUnchanged:
      failedSave?.before.raw === failedSave?.after.raw,
    faultPathRemoved: !fs.existsSync(faultPath),
    failedPinAbsentAfterReload: unpinnedAfterReload,
    laterPinWritePersisted: hasPin(recovered, "playlist-1"),
  };
  preconditions(
    check,
    "pin persistence recovers after removing the owned fault path and survives reload",
    recoveryPre,
    pinnedAfterReload,
    {
      failedSave,
      afterFailedReload,
      recovered,
      afterRecoveryReload,
      pinnedAfterReload,
    },
  );
  return {
    failedSave,
    afterFailedReload,
    unpinnedAfterReload,
    recovered,
    afterRecoveryReload,
    pinnedAfterReload,
  };
}

const pinsDocument = (...ids) =>
  JSON.stringify({
    schemaVersion: 1,
    pins: ids.map((id) => ({ id, source: "library" })),
  });

const invokeResult = (page, command, args = {}) =>
  page.evaluate(`
    try {
      return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(${q(command)}, ${q(args)}) };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) };
    }
  `);

/**
 * Holds `file` open in another process, sharing only `share` (a .NET
 * FileShare name), for `holdMs`. Resolves once it is open.
 */
function holdFile(file, share, holdMs) {
  const script = `$f = [System.IO.File]::Open($env:ARLET_E2E_LOCK, 'Open', 'Read', $env:ARLET_E2E_SHARE); [Console]::Out.WriteLine('locked'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${holdMs}; $f.Close()`;
  const child = spawn(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      env: { ...process.env, ARLET_E2E_LOCK: file, ARLET_E2E_SHARE: share },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    },
  );
  const released = new Promise((resolve) => child.once("exit", resolve));
  return new Promise((resolve, reject) => {
    child.stdout.once("data", () => resolve({ released }));
    child.once("error", reject);
    child.once("exit", (code) =>
      reject(new Error(`the file lock helper exited early (${code})`)),
    );
  });
}

/**
 * Failure modes: a briefly locked pins file loads the older backup or fails a
 * save; a file that stays locked loads the older backup; a damaged file with no
 * backup blocks pinning for good.
 */
async function pinStorage(page, check, dataDir) {
  await fresh(page);
  const pinsPath = path.join(dataDir, "pins.json");
  const backupPath = `${pinsPath}.bak`;
  const damagedPath = `${pinsPath}.damaged`;
  const originals = [pinsPath, backupPath].map((file) => [
    file,
    fs.existsSync(file) ? fs.readFileSync(file) : null,
  ]);
  const current = pinsDocument("locked-kept", "locked-newest");
  const older = pinsDocument("locked-kept");
  const seed = () => {
    fs.writeFileSync(pinsPath, current);
    fs.writeFileSync(backupPath, older);
  };
  const observed = {};
  try {
    seed();
    let lock = await holdFile(pinsPath, "None", 150);
    const brief = await invokeResult(page, "load_pins");
    await lock.released;
    observed.briefRead = {
      ok: brief.ok,
      current: brief.value === current,
      error: brief.error,
    };
    check(
      "a pins file locked for a moment is read, not replaced by its backup",
      brief.ok && brief.value === current,
      observed.briefRead,
    );

    seed();
    lock = await holdFile(pinsPath, "None", 3000);
    const lasting = await invokeResult(page, "load_pins");
    await lock.released;
    observed.lastingRead = {
      ok: lasting.ok,
      olderBackup: lasting.value === older,
      error: lasting.error,
    };
    check(
      "a pins file that stays locked is an error, not the older backup",
      !lasting.ok,
      observed.lastingRead,
    );

    seed();
    const next = pinsDocument("locked-kept", "locked-newest", "locked-added");
    lock = await holdFile(pinsPath, "Read", 150);
    const saved = await invokeResult(page, "save_pins", { json: next });
    await lock.released;
    observed.briefSave = {
      ok: saved.ok,
      written: fs.readFileSync(pinsPath, "utf8") === next,
      error: saved.error,
    };
    check(
      "a pin save waits out a short lock on the pins file",
      saved.ok && observed.briefSave.written,
      observed.briefSave,
    );

    fs.writeFileSync(pinsPath, "{damaged");
    fs.rmSync(backupPath, { force: true });
    fs.rmSync(damagedPath, { force: true });
    await fresh(page);
    await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
    const pinButton =
      '[...document.querySelectorAll(".library-detail-hero button")].find((button) => button.textContent.trim() === "Pin")';
    await required(page, pinButton, "Playlist pin control missing");
    await page.evaluate(`${pinButton}?.click(); return true;`);
    const deadline = Date.now() + 5000;
    const pinned = () =>
      fs.existsSync(pinsPath) &&
      fs.readFileSync(pinsPath, "utf8").includes('"playlist-1"');
    while (!pinned() && Date.now() < deadline) await sleep(50);
    observed.damaged = {
      pinned: pinned(),
      damagedCopyKept: fs.existsSync(damagedPath),
    };
    check(
      "a damaged pins file without a backup does not block pinning",
      observed.damaged.pinned && observed.damaged.damagedCopyKept,
      observed.damaged,
    );
  } finally {
    for (const [file, bytes] of originals) {
      if (bytes === null) fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, bytes);
    }
    fs.rmSync(damagedPath, { force: true });
  }
  return observed;
}

/** Failure mode: the page can put text of any size on the clipboard. */
async function clipboardLimit(page, check) {
  const written = await page.evaluate(`
    try {
      await window.__TAURI_INTERNALS__.invoke("plugin:clipboard-manager|write_text", {
        text: "x".repeat(256 * 1024 + 1),
      });
      return { refused: false };
    } catch (error) {
      return { refused: true, error: String(error?.message ?? error) };
    }
  `);
  check(
    "the clipboard write from the page refuses text over the copy limit",
    written.refused && /too much text/u.test(written.error),
    written,
  );
  return written;
}

const CACHE_SCOPE_DEEP = "arlet-e2e-deep-cache";
// WAL_SIZE_LIMIT in library_cache.rs.
const WAL_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * Failure modes: writing a small section walks every cached item of the
 * account; the write-ahead log keeps the size of the largest write.
 */
async function libraryCacheGrowth(page, check, profileRoot) {
  const walPath = path.join(profileRoot, "local", "arlet-library.db-wal");
  const scope = q(CACHE_SCOPE_DEEP);
  // The fastest of several runs, so one slow disk flush does not decide.
  const timeSmallSection = () =>
    page.evaluate(`
      const items = Array.from({ length: 12 }, (_, index) => ({
        id: "small-" + index,
        type: "library-songs",
      }));
      const times = [];
      for (let run = 0; run < 9; run += 1) {
        const started = performance.now();
        await window.__TAURI_INTERNALS__.invoke("library_cache_replace_section", {
          scope: ${scope},
          section: "small",
          pages: [{ items, updatedAt: Date.now() }],
        });
        times.push(performance.now() - started);
      }
      return Math.min(...times);
    `);
  try {
    const emptyMs = await timeSmallSection();
    await page.evaluate(`
      const pages = Array.from({ length: 5 }, (_, page) => ({
        cursor: String(page),
        updatedAt: Date.now(),
        items: Array.from({ length: 10_000 }, (_, index) => ({
          id: "big-" + page + "-" + index,
          type: "library-songs",
          name: "x".repeat(150),
        })),
      }));
      await window.__TAURI_INTERNALS__.invoke("library_cache_replace_section", {
        scope: ${scope},
        section: "big",
        pages,
      });
      return true;
    `);
    const walAfterLargeWrite = fs.statSync(walPath).size;
    const grownMs = await timeSmallSection();
    const walBytes = fs.statSync(walPath).size;
    check(
      "a small section write does not slow down as the library cache grows",
      grownMs - emptyMs < 6,
      { emptyMs, grownMs },
    );
    check(
      "the library cache log is cut back after a large write",
      walBytes <= WAL_LIMIT_BYTES,
      { walAfterLargeWrite, walBytes, limit: WAL_LIMIT_BYTES },
    );
    return { emptyMs, grownMs, walAfterLargeWrite, walBytes };
  } finally {
    for (const section of ["big", "small"]) {
      await invokeResult(page, "library_cache_clear_section", {
        scope: CACHE_SCOPE_DEEP,
        section,
      });
    }
  }
}

function writeObservations(artifactDir, results) {
  fs.writeFileSync(
    path.join(artifactDir, "deep-regressions-observations.json"),
    `${JSON.stringify(results, null, 2)}\n`,
  );
}

const clickTrackRow = (page, index) =>
  page.evaluate(
    `document.querySelectorAll(".library-track-row")[${index}]?.click(); return true;`,
  );

const scrubTo = (page, seconds) =>
  page.evaluate(`
    const input = document.querySelector('.player-bar input[aria-label="Playback position"]');
    if (!input || input.disabled) return false;
    input.value = ${q(String(seconds))};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  `);

/**
 * Failure modes: an older setQueue that loads slowly lands after a newer Play
 * and replaces its queue; one that never settles blocks every later Play.
 */
async function setQueueOrder(page, check) {
  const results = {};
  for (const [name, hold, later] of [
    ["slow", { setQueueDelayMs: 2000 }, { setQueueDelayMs: 0 }],
    ["stuck", { holdSetQueue: true }, { holdSetQueue: false }],
  ]) {
    await fresh(page);
    await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
    const before = (await state(page)).queueEdit.setQueueStarts;
    await fixtureCall(page, "configure", [hold]);
    await clickTrackRow(page, 0);
    const sent = await waitFor(
      page,
      `${FIXTURE}.snapshot().queueEdit.setQueueStarts > ${before}`,
    );
    await fixtureCall(page, "configure", [later]);
    await clickTrackRow(page, 2);
    const played = await waitFor(
      page,
      `${CURRENT_TITLE} === "Track C" && ${FIXTURE}.snapshot().queue.activeId === "song-c"`,
      25_000,
    );
    // The slow call has had time to land if it was not put first.
    await sleep(3000);
    const after = await state(page);
    results[name] = { sent, played, after };
  }
  const second = ({ sent, played, after }) =>
    sent && played && after.activeId === "song-c" && after.title === "Track C";
  check(
    "a slow first setQueue cannot replace the queue of the Play after it",
    second(results.slow),
    results.slow,
  );
  check(
    "a setQueue that never settles does not block the next Play",
    second(results.stuck),
    results.stuck,
  );
  return results;
}

/**
 * Failure modes: a queue command used while a Play is still being set up acts
 * on the queue being replaced, and the new queue then lands over it.
 */
async function commandsDuringSlowPlay(page, check) {
  const row = (title, selector) => `
    const item = [...document.querySelectorAll(".queue-drawer .queue-list > li")]
      .find((entry) => entry.querySelector("strong")?.textContent === ${q(title)});
    const button = item?.querySelector(${q(selector)});
    button?.click();
    return Boolean(button);
  `;
  const button = (label) => `
    const target = document.querySelector('button[aria-label=${q(label)}]');
    if (!target || target.disabled) return false;
    target.click();
    return true;
  `;
  const upcoming = (after) => after.queueIds.slice(after.queueIndex + 1);
  const results = {};
  for (const [name, label, command, expected] of [
    [
      "next",
      "Next during a slow Play moves on in the new queue",
      button("Next song"),
      (after) => after.activeId === "song-duplicate" && after.queueIndex === 1,
    ],
    [
      "clear",
      "Clear during a slow Play empties the new queue's upcoming songs",
      button("Clear Playing Next"),
      (after) => after.activeId === "song-a" && upcoming(after).length === 0,
    ],
    [
      "row",
      "a queue row click during a slow Play plays that song of the new queue",
      row("Track C", ".queue-row"),
      (after) => after.activeId === "song-c",
    ],
    [
      "remove",
      "Remove during a slow Play removes the song from the new queue",
      row("Track C", '[data-queue-action="remove"]'),
      (after) =>
        after.activeId === "song-a" &&
        !after.queueIds.includes("song-c") &&
        after.queueIds.includes("song-f"),
    ],
  ]) {
    await fresh(page);
    await route(page, "#/album/album-1", ALBUM_TRACK_A_READY);
    await startRow(page, 0, "Album Track A");
    await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
    await openQueueDrawer(page);
    await fixtureCall(page, "configure", [{ setQueueDelayMs: 1500 }]);
    await clickTrackRow(page, 0);
    await required(
      page,
      `[...document.querySelectorAll(".queue-drawer .queue-copy strong")].some((node) => node.textContent === "Track C")`,
      "The queue drawer did not show the new queue during its setup",
    );
    const accepted = await page.evaluate(command);
    await sleep(4000);
    const after = await state(page);
    results[name] = { accepted, after };
    check(label, accepted && expected(after), results[name]);
  }
  results.heldPlay = await nextWhilePlayIsHeld(page, check);
  results.slowShuffle = await shuffleDuringSlowPlay(page, check);
  results.slowShuffleReplaced = await shuffleDuringReplacedPlay(page, check);
  return results;
}

/** Shuffle pressed while a Play is starting waits for it, then restores order. */
async function shuffleDuringSlowPlay(page, check) {
  await fresh(page);
  await route(page, "#/album/album-1", ALBUM_TRACK_A_READY);
  await startRow(page, 0, "Album Track A");
  await route(
    page,
    "#/playlist/playlist-big",
    'document.querySelector(".library-track-row")?.textContent.includes("Big Track 0")',
  );
  await fixtureCall(page, "configure", [{ setQueueDelayMs: 1500 }]);
  await clickTrackRow(page, 0);
  const clicked = await page.evaluate(`
    const button = document.querySelector('button[aria-label="Toggle shuffle"]');
    if (!button || button.disabled) return false;
    button.click();
    return true;`);
  await sleep(4500);
  const afterOn = await state(page);
  const pressedOn = await page.evaluate(
    `return document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed");`,
  );
  const uniqueOn = new Set(afterOn.queueIds).size === afterOn.queueIds.length;
  await page.evaluate(
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.click(); return true;`,
  );
  const restored = await waitFor(
    page,
    `(() => {
      const s = ${FIXTURE}.snapshot();
      return s.modes.shuffle === false &&
        s.queue.items[0]?.id === "big-0000" &&
        s.queue.items[1]?.id === "big-0002" &&
        document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "false";
    })()`,
    15_000,
  );
  const afterOff = await state(page);
  const pressedOff = await page.evaluate(
    `return document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed");`,
  );
  const uniqueOff =
    new Set(afterOff.queueIds).size === afterOff.queueIds.length;
  await fixtureCall(page, "configure", [{ setQueueDelayMs: 0 }]);
  const result = {
    clicked,
    afterOn: {
      active: afterOn.activeId,
      ids: afterOn.queueIds.slice(0, 20),
      count: afterOn.queueIds.length,
    },
    pressedOn,
    uniqueOn,
    restored,
    afterOff: {
      active: afterOff.activeId,
      ids: afterOff.queueIds.slice(0, 5),
      count: afterOff.queueIds.length,
    },
    pressedOff,
    uniqueOff,
  };
  check(
    "Shuffle pressed while a Play is starting waits for it and Shuffle off restores the playlist order",
    clicked &&
      afterOn.activeId === "big-0000" &&
      afterOn.title === "Big Track 0" &&
      pressedOn === "true" &&
      uniqueOn &&
      restored &&
      afterOff.activeId === "big-0000" &&
      pressedOff === "false" &&
      uniqueOff,
    result,
  );
  return result;
}

/** Shuffle pressed during a slow Play still applies after a newer Play takes over. */
async function shuffleDuringReplacedPlay(page, check) {
  await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  await fixtureCall(page, "configure", [
    { setQueueDelayMs: 1500, prepareDelayMs: 3000 },
  ]);
  const beforeStarts = (await state(page)).queueEdit.setQueueStarts;
  await clickTrackRow(page, 0);
  const firstSent = await waitFor(
    page,
    `${FIXTURE}.snapshot().queueEdit.setQueueStarts > ${beforeStarts}`,
    5000,
  );
  const shuffleClicked = await page.evaluate(`
    const button = document.querySelector('button[aria-label="Toggle shuffle"]');
    if (!button || button.disabled) return false;
    button.click();
    return true;`);
  await sleep(100);
  await clickTrackRow(page, 2);
  const switched = await waitFor(
    page,
    `${CURRENT_TITLE} === "Track C"`,
    15_000,
  );
  const applied = await waitFor(
    page,
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "true" && ${FIXTURE}.snapshot().modes.shuffle === true`,
    8000,
  );
  const after = await state(page);
  await fixtureCall(page, "configure", [
    { setQueueDelayMs: 0, prepareDelayMs: 0 },
  ]);
  const result = {
    firstSent,
    shuffleClicked,
    switched,
    applied,
    activeId: after.activeId,
    title: after.title,
    queueIndex: after.queueIndex,
  };
  check(
    "Shuffle pressed while a Play starts survives a newer Play replacing it",
    firstSent &&
      shuffleClicked &&
      switched &&
      applied &&
      after.activeId === "song-c" &&
      after.title === "Track C" &&
      after.queueIds.includes("song-c"),
    result,
  );
  return result;
}

/** MusicKit's play() can wait on the network long after the song is chosen. */
async function nextWhilePlayIsHeld(page, check) {
  await fresh(page);
  await route(page, "#/album/album-1", ALBUM_TRACK_A_READY);
  await startRow(page, 0, "Album Track A");
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  await openQueueDrawer(page);
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    const play = music.play.bind(music);
    music.play = () =>
      new Promise((resolve) => {
        window.__DEEP_RELEASE_PLAY__ = () => {
          music.play = play;
          resolve(play());
        };
      });
    return true;
  `);
  await clickTrackRow(page, 0);
  const held = await waitFor(
    page,
    "typeof window.__DEEP_RELEASE_PLAY__ === 'function'",
  );
  const accepted = await page.evaluate(`
    const target = document.querySelector('button[aria-label="Next song"]');
    if (!target || target.disabled) return false;
    target.click();
    return true;
  `);
  await sleep(1500);
  const after = await state(page);
  await page.evaluate(`
    window.__DEEP_RELEASE_PLAY__?.();
    delete window.__DEEP_RELEASE_PLAY__;
    return true;
  `);
  const result = { held, accepted, after };
  check(
    "Next does not wait for the chosen song's play() to settle",
    held &&
      accepted &&
      after.activeId === "song-duplicate" &&
      after.queueIndex === 1,
    result,
  );
  return result;
}

/** Failure mode: a seek made while the queue is rebuilt is undone by it. */
async function seekDuringRebuild(page, check) {
  await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  await startRow(page, 0, "Track A");
  await fixtureCall(page, "emitPlaybackTime", [30]);
  await openQueueDrawer(page);
  const before = await state(page);
  await fixtureCall(page, "configure", [
    { nativeQueueEdit: false, setQueueDelayMs: 1500 },
  ]);
  const removed = await page.evaluate(`
    const item = [...document.querySelectorAll(".queue-drawer .queue-list > li")]
      .find((entry) => entry.querySelector("strong")?.textContent === "Track E");
    const button = item?.querySelector('[data-queue-action="remove"]');
    button?.click();
    return Boolean(button);
  `);
  const rebuilding = await waitFor(
    page,
    `${FIXTURE}.snapshot().queueEdit.setQueueStarts > ${before.queueEdit.setQueueStarts}`,
  );
  const scrubbed = await scrubTo(page, 90);
  await sleep(4000);
  const after = await state(page);
  const seeks = after.transitions
    .slice(before.transitions.length)
    .filter((item) => item.type === "seekToTime")
    .map((item) => item.seconds);
  check(
    "a seek made during a queue rebuild is the position the rebuilt queue takes",
    removed && rebuilding && scrubbed && seeks.at(-1) === 90,
    { removed, rebuilding, scrubbed, seeks },
  );
  return { seeks };
}

/**
 * Failure mode: scrubbing from the end of a song back to its start looks like
 * the song wrapping, so the end-of-track timer pauses there.
 */
async function sleepTimerScrubBack(page, check) {
  await fresh(page);
  await route(page, "#/playlist/playlist-1", PLAYLIST_TRACK_A_READY);
  await startRow(page, 0, "Track A");
  const armed = await page.evaluate(`
    document.querySelector(".sleep-timer-button")?.click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const item = [...document.querySelectorAll('.sleep-timer-menu [role="menuitemradio"]')]
      .find((entry) => entry.textContent.trim() === "End of song");
    item?.click();
    return Boolean(item);
  `);
  await fixtureCall(page, "emitPlaybackTime", [178, 180]);
  await sleep(300);
  const before = await state(page);
  const scrubbed = await scrubTo(page, 0);
  await sleep(1000);
  const after = await state(page);
  const observed = await page.evaluate(`
    return {
      timerOn: Boolean(document.querySelector(".sleep-timer-button.is-active")),
      playButton: document.querySelector(".player-bar .play-button")?.getAttribute("aria-label"),
    };
  `);
  check(
    "scrubbing back from the end of a song does not set off the sleep timer",
    armed &&
      scrubbed &&
      observed.timerOn &&
      observed.playButton === "Pause" &&
      !after.transitions
        .slice(before.transitions.length)
        .some((item) => item.type === "pause"),
    { armed, scrubbed, observed },
  );
  return observed;
}

export async function runDeepRegressions({
  page,
  check,
  artifactDir,
  dataDir,
  logDir,
  profileRoot,
}) {
  fs.mkdirSync(artifactDir, { recursive: true });
  const results = {};
  const cases = [
    ["stale-play-next", (p, c) => stalePlayNext(p, c)],
    ["stale-queue-selection", (p, c) => staleQueueSelection(p, c)],
    ["parked-resume", (p, c) => parkedResume(p, c)],
    ["stale-queue-edit", (p, c) => staleQueueEdit(p, c)],
    ["set-queue-order", (p, c) => setQueueOrder(p, c)],
    ["commands-during-slow-play", (p, c) => commandsDuringSlowPlay(p, c)],
    ["seek-during-rebuild", (p, c) => seekDuringRebuild(p, c)],
    ["sleep-timer-scrub", (p, c) => sleepTimerScrubBack(p, c)],
    ["pin-storage", (p, c) => pinStorage(p, c, dataDir)],
    ["clipboard-limit", (p, c) => clipboardLimit(p, c)],
    ["library-cache-growth", (p, c) => libraryCacheGrowth(p, c, profileRoot)],
    [
      "pin-persistence",
      (p, c) => pinPersistence(p, c, dataDir, logDir, artifactDir),
    ],
  ];
  for (const [name, run] of cases) {
    try {
      results[name] = await run(page, check);
    } catch (error) {
      results[name] = { setupError: String(error?.message ?? error) };
      check(`deep regressions: ${name} completes`, false, results[name]);
    } finally {
      try {
        await saveScreenshot(
          page,
          artifactDir,
          `screenshot-deep-regressions-${name}.png`,
        );
      } catch (error) {
        results[name] ??= {};
        results[name].screenshotError = String(error?.message ?? error);
      }
      writeObservations(artifactDir, results);
      if (name !== "pin-persistence") {
        try {
          await fresh(page);
        } catch (error) {
          results[name].reloadError = String(error?.message ?? error);
          writeObservations(artifactDir, results);
          check(`deep regressions: ${name} reloads a healthy fixture`, false, {
            error: results[name].reloadError,
          });
        }
      }
    }
  }
  const final = await fresh(page);
  check(
    "deep regressions end with a healthy signed-in fixture",
    final.authorized &&
      final.status.includes("Connected") &&
      !final.expiredNotice,
    final,
  );
  results.final = final;
  writeObservations(artifactDir, results);
}
