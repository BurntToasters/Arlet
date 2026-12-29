#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import {
  answerQueueQuestion,
  fixtureCall,
  leaveNoParkedQueue,
  openQueueDrawer,
  QUEUE_QUESTION,
  sleep,
  waitFor as pollFor,
} from "./e2e-helpers.js";
import { confirmSignOut } from "./e2e-account-session.js";

const PLAYLIST_ID = "playlist-1";
const PLAYER_TITLE = `document.querySelector(".player-bar .player-track-copy strong")?.textContent`;
const PLAY_LABEL = `document.querySelector(".play-button")?.getAttribute("aria-label")`;
const DRAWER_ROWS = `document.querySelectorAll(".queue-drawer .queue-list > li:not([aria-hidden])")`;
const SHUFFLE_BUTTON = `document.querySelector('button[aria-label="Toggle shuffle"]')`;
const MUSIC_TRANSITION_TYPES = ["setQueue", "selectIndex", "play", "pause"];

const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 100);

async function snapshotOf(page) {
  return page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();");
}

function ids(snapshot) {
  return snapshot.queue?.items?.map((item) => item.id) ?? [];
}

function sameIds(actual, expected) {
  return JSON.stringify(actual ?? []) === JSON.stringify(expected);
}

/** Clicks one control inside a drawer row; true when it exists and is enabled. */
function clickRowControl(index, selector) {
  return `(() => {
    const row = document.querySelectorAll(".queue-drawer .queue-list > li")[${index}];
    const control = row?.querySelector(${JSON.stringify(selector)});
    if (!control || control.disabled) return false;
    control.click();
    return true;
  })()`;
}

/** True once the provider has resumed playback after an edit began at `mark`. */
function rebuildSettled(mark) {
  return `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${mark}).some((item) => item.type === "play")`;
}

/** Opens the drawer and waits until it shows `rowCount` rows. */
async function showDrawerRows(page, rowCount) {
  const open = await openQueueDrawer(page);
  return (
    open &&
    (await waitFor(
      page,
      `document.querySelectorAll(".queue-drawer .queue-list > li").length === ${rowCount}`,
    ))
  );
}

/** Drawer song IDs in drawer order (MusicKit's order), history rows included. */
const DRAWER_IDS = `[...document.querySelectorAll(".queue-drawer .queue-list > li .queue-row-shell")].map((node) => node.getAttribute("data-context-id"))`;

async function drawerIds(page) {
  return page.evaluate(`return ${DRAWER_IDS};`);
}

/**
 * Clicks one control in the drawer row of a song ID. Rows are found by ID,
 * because MusicKit's shuffled order sets their positions.
 */
function clickRowControlById(songId, selector) {
  return `(() => {
    const shell = [...document.querySelectorAll(".queue-drawer .queue-list > li .queue-row-shell")]
      .find((node) => node.getAttribute("data-context-id") === ${JSON.stringify(songId)});
    const control = shell?.querySelector(${JSON.stringify(selector)});
    if (!control || control.disabled) return false;
    control.click();
    return true;
  })()`;
}

/** The list with one song moved one place up (a native move is an adjacent swap). */
function moveUp(list, id) {
  const next = [...list];
  const at = next.indexOf(id);
  [next[at - 1], next[at]] = [next[at], next[at - 1]];
  return next;
}

/** Exercises queue edits through the real drawer against the MusicKit fixture. */
export async function runQueueEdit({ page, check, dataDir }) {
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/playlist/${PLAYLIST_ID}";
    return true;
  `);
  // Phases 1 and 2 exercise the rebuild tier; phase 3 turns native back on.
  await fixtureCall(page, "configure", [{ nativeQueueEdit: false }]);
  // The hero confirms these rows are the playlist's, not the previous page's.
  const rowsReady = await waitFor(
    page,
    `document.querySelector(".library-detail-hero") && document.querySelectorAll(".library-track-row").length >= 4 && document.querySelector(".library-track-row")?.textContent.includes("Track A")`,
  );
  check("queue-edit playlist renders its first page", rowsReady);
  if (!rowsReady) return;

  // Starting at the first song leaves the rest upcoming. The repeated song is
  // split into its own batch, so all six rows queue.
  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[0]?.click();
    return true;
  `);
  const started = await waitFor(page, `${PLAYER_TITLE} === "Track A"`);
  await openQueueDrawer(page);
  const drawerReady = await waitFor(page, `${DRAWER_ROWS}.length === 6`);
  check(
    "queue-edit drawer shows the full playlist queue",
    started && drawerReady,
  );
  if (!started || !drawerReady) return;

  // Phase 1, rebuild tier: removing the second duplicate must not remove the first.
  // Play later adds another copy at the end.
  const addedCopy =
    (await addByMenu(page, "song-duplicate", "play-later")) &&
    (await showDrawerRows(page, 7));
  const twoCopies = sameIds(ids(await snapshotOf(page)), [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
    "song-duplicate",
  ]);
  await page.evaluate(
    `window.__ARLET_E2E_MUSIC__.emitPlaybackTime(42); return true;`,
  );
  const mark1 = (await snapshotOf(page)).transitions.length;
  const removed1 = await page.evaluate(
    `return ${clickRowControl(6, '[data-queue-action="remove"]')};`,
  );
  const settled1 = await waitFor(page, rebuildSettled(mark1));
  const afterRemove = await snapshotOf(page);
  const rebuild = afterRemove.transitions.slice(mark1);
  const expectedAfterRemove = [
    "song-a",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ];
  check(
    "removing an upcoming duplicate removes only the selected occurrence",
    addedCopy &&
      twoCopies &&
      removed1 &&
      settled1 &&
      sameIds(ids(afterRemove), expectedAfterRemove) &&
      afterRemove.queue.index === 0,
    { ids: ids(afterRemove), index: afterRemove.queue.index },
  );
  const setQueue = rebuild.find((item) => item.type === "setQueue");
  const selectIndex = rebuild.findIndex((item) => item.type === "selectIndex");
  const seek = rebuild.find((item) => item.type === "seekToTime");
  check(
    "rebuild tier sets the queue, reselects the current song, and seeks to the saved position",
    Boolean(setQueue) &&
      sameIds(setQueue.ids, expectedAfterRemove) &&
      rebuild.indexOf(setQueue) < selectIndex &&
      rebuild[selectIndex]?.index === 0 &&
      seek?.seconds === 42 &&
      rebuild.indexOf(seek) > selectIndex &&
      rebuild.at(-1)?.type === "play" &&
      !rebuild.some((item) => item.type === "pause") &&
      (await page.evaluate(`return ${PLAYER_TITLE};`)) === "Track A",
    { rebuild },
  );

  // Phase 2, shuffle on: the missing duplicate joins the shuffled queue, then a
  // rebuild writes the order the drawer shows with MusicKit's shuffle held off.
  // The UI still reports Shuffle on, so the keep-order lease holds the order.
  await page.evaluate(`${SHUFFLE_BUTTON}?.click(); return true;`);
  const shuffleOn = await waitFor(
    page,
    `${SHUFFLE_BUTTON}?.getAttribute("aria-pressed") === "true"`,
  );
  await showDrawerRows(page, 6);
  const beforeShuffleRemove = await snapshotOf(page);
  const shuffledDrawer = await drawerIds(page);
  const mark2 = beforeShuffleRemove.transitions.length;
  const removed2 = await page.evaluate(
    `return ${clickRowControlById("song-e", '[data-queue-action="remove"]')};`,
  );
  const settled2 = await waitFor(page, rebuildSettled(mark2));
  const afterShuffleRemove = await snapshotOf(page);
  const afterShuffleDrawer = await drawerIds(page);
  const setQueueShuffle = afterShuffleRemove.transitions
    .slice(mark2)
    .find((item) => item.type === "setQueue");
  const shuffleUiPressed = await page.evaluate(
    `return ${SHUFFLE_BUTTON}?.getAttribute("aria-pressed") ?? null;`,
  );
  const removedOrder = ids(beforeShuffleRemove).filter((id) => id !== "song-e");
  // A rebuild sends each repeated ID to MusicKit once, keeping the last copy.
  const keptOrder = removedOrder.filter(
    (id, index) => removedOrder.lastIndexOf(id) === index,
  );
  check(
    "editing with shuffle on keeps the explicit order and restores shuffle",
    shuffleOn &&
      removed2 &&
      settled2 &&
      sameIds(shuffledDrawer, ids(beforeShuffleRemove)) &&
      sameIds(setQueueShuffle?.ids, keptOrder) &&
      setQueueShuffle?.shuffle === false &&
      sameIds(ids(afterShuffleRemove), keptOrder) &&
      sameIds(afterShuffleDrawer, ids(afterShuffleRemove)) &&
      afterShuffleRemove.modes.shuffle === false &&
      shuffleUiPressed === "true",
    {
      keptOrder,
      drawerBeforeEdit: shuffledDrawer,
      setQueue: setQueueShuffle,
      ids: ids(afterShuffleRemove),
      drawerAfterEdit: afterShuffleDrawer,
      modes: afterShuffleRemove.modes,
      shuffleUiPressed,
    },
  );

  // Phase 3, native tier: turning shuffle off restores the collection order
  // after the earlier edits. Once that finishes, a native move keeps the
  // current index.
  const shuffleOffMark = (await snapshotOf(page)).transitions.length;
  await page.evaluate(`${SHUFFLE_BUTTON}?.click(); return true;`);
  const shuffleOff = await waitFor(
    page,
    `${SHUFFLE_BUTTON}?.getAttribute("aria-pressed") === "false"`,
  );
  const restoredOrder = await waitFor(
    page,
    `JSON.stringify(${DRAWER_IDS}) === ${JSON.stringify(JSON.stringify(["song-a", "song-duplicate", "song-c", "song-f"]))}`,
    5000,
  );
  const shuffleOffSettled = await waitFor(page, rebuildSettled(shuffleOffMark));
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ nativeQueueEdit: true });
    return true;
  `);
  await showDrawerRows(page, 4);
  const beforeMove = await snapshotOf(page);
  const mark3 = beforeMove.transitions.length;
  const movedId = ids(beforeMove).at(-1);
  const expectedMoved = moveUp(ids(beforeMove), movedId);
  const moved = await page.evaluate(
    `return ${clickRowControlById(movedId, '[data-queue-action="up"]')};`,
  );
  const movedVisible = await waitFor(
    page,
    `JSON.stringify(${DRAWER_IDS}) === ${JSON.stringify(JSON.stringify(expectedMoved))}`,
  );
  const afterMove = await snapshotOf(page);
  const sinceMove = afterMove.transitions.slice(mark3);
  check(
    "reorder through native queue methods keeps the current index with no new play transition",
    shuffleOff &&
      restoredOrder &&
      shuffleOffSettled &&
      moved &&
      movedVisible &&
      sameIds(ids(afterMove), expectedMoved) &&
      sameIds(await drawerIds(page), expectedMoved) &&
      afterMove.queue.index === 0 &&
      !sinceMove.some((item) => MUSIC_TRANSITION_TYPES.includes(item.type)) &&
      sinceMove.some((item) => item.type === "nativeSplice") &&
      (await page.evaluate(`return ${PLAYER_TITLE};`)) === "Track A",
    { movedId, expectedMoved, sinceMove },
  );

  // Phase 4: a provider change during a slow native edit is not overwritten.
  // A middle upcoming song (neither the current song nor the last) is removed
  // while the current track finishes.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ queueEditDelayMs: 400 });
    return true;
  `);
  await showDrawerRows(page, 4);
  const beforeAbort = await snapshotOf(page);
  const mark4 = beforeAbort.transitions.length;
  const abortedIndex = Math.floor(ids(beforeAbort).length / 2);
  const abortedId = ids(beforeAbort)[abortedIndex];
  const abortedMiddle =
    abortedIndex > 0 && abortedIndex < ids(beforeAbort).length - 1;
  const expectedAfterAbort = ids(beforeAbort).filter((id) => id !== abortedId);
  const abortStarted = await page.evaluate(`
    const started = ${clickRowControlById(abortedId, '[data-queue-action="remove"]')};
    window.__ARLET_E2E_MUSIC__.finishCurrentTrack();
    return started;
  `);
  const abortToast = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent?.includes("changed"))`,
  );
  const afterAbort = await snapshotOf(page);
  const activeRow = await page.evaluate(`
    const rows = [...document.querySelectorAll(".queue-drawer .queue-list > li")];
    return rows.findIndex((row) => row.querySelector('[aria-current="true"]'));
  `);
  check(
    "a provider track change during a native edit resyncs instead of overwriting",
    abortStarted &&
      abortToast &&
      abortedMiddle &&
      sameIds(ids(afterAbort), expectedAfterAbort) &&
      afterAbort.queue.index === 1 &&
      afterAbort.queue.activeId === expectedAfterAbort[1] &&
      activeRow === 1 &&
      !afterAbort.transitions
        .slice(mark4)
        .some((item) => item.type === "setQueue"),
    {
      abortedId,
      abortedIndex,
      abortedMiddle,
      expectedAfterAbort,
      ids: ids(afterAbort),
      index: afterAbort.queue.index,
      activeRow,
    },
  );
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({
      nativeQueueEdit: false,
      queueEditDelayMs: 0,
    });
    return true;
  `);

  // Phase 5, rebuild tier: history and the current song are locked, and Clear
  // keeps the current song playing. Native edits are off, so Clear rebuilds the
  // queue as history plus the current song.
  await openQueueDrawer(page);
  await waitFor(
    page,
    `${DRAWER_ROWS}.length === ${ids(await snapshotOf(page)).length}`,
  );
  const locks = await page.evaluate(`
    const rows = document.querySelectorAll(".queue-drawer .queue-list > li");
    const controlsIn = (row) => row?.querySelectorAll("[data-queue-action]").length ?? -1;
    return {
      history: controlsIn(rows[0]),
      current: controlsIn(rows[1]),
      upcoming: controlsIn(rows[2]),
    };
  `);
  const beforeClear = await snapshotOf(page);
  const currentAtClear = beforeClear.queue.index;
  const keptAfterClear = ids(beforeClear).slice(0, currentAtClear + 1);
  const mark5 = beforeClear.transitions.length;
  const cleared = await page.evaluate(`
    const button = document.querySelector('button[aria-label="Clear Playing Next"]');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  `);
  const clearSettled = await waitFor(
    page,
    `${rebuildSettled(mark5)} && ${DRAWER_ROWS}.length === ${keptAfterClear.length}`,
  );
  const afterClear = await snapshotOf(page);
  const sinceClear = afterClear.transitions.slice(mark5);
  const clearRebuild = sinceClear.find((item) => item.type === "setQueue");
  check(
    "history and the current song have no edit controls",
    locks.history === 0 && locks.current === 0 && locks.upcoming === 3,
    locks,
  );
  check(
    "Clear removes upcoming songs and keeps the current song playing",
    cleared &&
      clearSettled &&
      sameIds(clearRebuild?.ids, keptAfterClear) &&
      sameIds(ids(afterClear), keptAfterClear) &&
      afterClear.queue.index === currentAtClear &&
      (await page.evaluate(`return ${PLAYER_TITLE};`)) ===
        beforeClear.queue.items[currentAtClear]?.title &&
      !sinceClear.some((item) => item.type === "pause") &&
      sinceClear.at(-1)?.type === "play",
    { keptAfterClear, sinceClear },
  );

  // Phase 6: a pause during setQueue keeps the edit but does not resume audio.
  await page.evaluate(`window.__ARLET_E2E_MUSIC__.seedQueue(6); return true;`);
  const sixRowsReady = await waitFor(
    page,
    `${DRAWER_ROWS}.length === 6 && ${PLAY_LABEL} === "Pause"`,
  );
  const mark6 = (await snapshotOf(page)).transitions.length;
  await fixtureCall(page, "configure", [{ holdSetQueue: true }]);
  // Row index is the queue index, so row 1 is bulk-1 (the expected removal).
  const removeDuringPause = await page.evaluate(
    `return ${clickRowControl(1, '[data-queue-action="remove"]')};`,
  );
  const pauseQueueHeld = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queueEdit.setQueueHeld === 1`,
  );
  const pauseClicked = await page.evaluate(`
    const button = document.querySelector(".play-button");
    if (button?.getAttribute("aria-label") !== "Pause") return false;
    button.click();
    return true;
  `);
  const pausedDuringRebuild = await waitFor(page, `${PLAY_LABEL} === "Play"`);
  let releasedForPause = 0;
  try {
    releasedForPause = await fixtureCall(page, "releaseSetQueue");
  } finally {
    releasedForPause = Math.max(
      releasedForPause,
      await fixtureCall(page, "releaseSetQueue"),
    );
    await fixtureCall(page, "configure", [{ holdSetQueue: false }]);
  }
  const pauseEditSettled = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length === 5 && window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${mark6}).some((item) => item.type === "seekToTime") && ${PLAY_LABEL} === "Play"`,
  );
  // A paused rebuild records no play transition, so let its seek finish.
  await sleep(400);
  const afterPauseEdit = await snapshotOf(page);
  const pauseEditTransitions = afterPauseEdit.transitions.slice(mark6);
  const pauseTransitionIndex = pauseEditTransitions.findIndex(
    (item) => item.type === "pause",
  );
  check(
    "a newer Pause keeps a successful queue rebuild paused",
    sixRowsReady &&
      removeDuringPause &&
      pauseQueueHeld &&
      pauseClicked &&
      pausedDuringRebuild &&
      releasedForPause === 1 &&
      pauseEditSettled &&
      sameIds(ids(afterPauseEdit), [
        "bulk-0",
        "bulk-2",
        "bulk-3",
        "bulk-4",
        "bulk-5",
      ]) &&
      !pauseEditTransitions
        .slice(pauseTransitionIndex + 1)
        .some((item) => item.type === "play"),
    {
      sixRowsReady,
      removeDuringPause,
      pauseQueueHeld,
      pauseClicked,
      pausedDuringRebuild,
      releasedForPause,
      pauseEditSettled,
      transitions: pauseEditTransitions,
      ids: ids(afterPauseEdit),
    },
  );

  // Phase 7: a Play pressed during a paused rebuild stays the last word.
  const mark7 = (await snapshotOf(page)).transitions.length;
  await fixtureCall(page, "configure", [{ holdSetQueue: true }]);
  const removeDuringPlay = await page.evaluate(
    `return ${clickRowControl(2, '[data-queue-action="remove"]')};`,
  );
  const playQueueHeld = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queueEdit.setQueueHeld === 1`,
  );
  const playClicked = await page.evaluate(`
    const button = document.querySelector(".play-button");
    if (button?.getAttribute("aria-label") !== "Play") return false;
    button.click();
    return true;
  `);
  const playingDuringRebuild = await waitFor(page, `${PLAY_LABEL} === "Pause"`);
  let releasedForPlay = 0;
  try {
    releasedForPlay = await fixtureCall(page, "releaseSetQueue");
  } finally {
    releasedForPlay = Math.max(
      releasedForPlay,
      await fixtureCall(page, "releaseSetQueue"),
    );
    await fixtureCall(page, "configure", [{ holdSetQueue: false }]);
  }
  const playEditSettled = await waitFor(
    page,
    `(() => {
      const snapshot = window.__ARLET_E2E_MUSIC__.snapshot();
      if (snapshot.queue.items.length !== 4 || ${PLAY_LABEL} !== "Pause") return false;
      const transitions = snapshot.transitions.slice(${mark7});
      const seek = transitions.map((item) => item.type).lastIndexOf("seekToTime");
      return seek >= 0 && transitions.slice(seek + 1).some((item) => item.type === "play");
    })()`,
  );
  const afterPlayEdit = await snapshotOf(page);
  const playEditTransitions = afterPlayEdit.transitions.slice(mark7);
  const playTransitionIndex = playEditTransitions.findIndex(
    (item) => item.type === "play",
  );
  check(
    "a newer Play keeps a successful queue rebuild playing",
    removeDuringPlay &&
      playQueueHeld &&
      playClicked &&
      playingDuringRebuild &&
      releasedForPlay === 1 &&
      playEditSettled &&
      sameIds(ids(afterPlayEdit), ["bulk-0", "bulk-2", "bulk-4", "bulk-5"]) &&
      !playEditTransitions
        .slice(playTransitionIndex + 1)
        .some((item) => item.type === "pause"),
    {
      removeDuringPlay,
      playQueueHeld,
      playClicked,
      playingDuringRebuild,
      releasedForPlay,
      playEditSettled,
      transitions: playEditTransitions,
      ids: ids(afterPlayEdit),
    },
  );

  // Phase 8: a 600-song queue renders only the visible window.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.seedQueue(600);
    return true;
  `);
  const windowed = await waitFor(
    page,
    `document.querySelectorAll(".queue-drawer .queue-list > li[aria-hidden]").length === 2`,
  );
  const renderedRows = await page.evaluate(`return ${DRAWER_ROWS}.length;`);
  check(
    "a 600-song queue renders fewer than 100 drawer rows",
    windowed && renderedRows > 0 && renderedRows < 100,
    { renderedRows },
  );

  // Phase 9: with Queue.splice hidden, every edit rebuilds the queue. A slow
  // setQueue keeps the first rebuild in flight while the next row is clicked;
  // the edits must queue behind each other and plan from the settled state.
  await fixtureCall(page, "configure", [
    {
      nativeQueueEdit: true,
      hideQueueSplice: true,
      setQueueDelayMs: 250,
    },
  ]);
  const seedSixIds = [
    "bulk-0",
    "bulk-1",
    "bulk-2",
    "bulk-3",
    "bulk-4",
    "bulk-5",
  ];
  await page.evaluate(`
    for (const button of document.querySelectorAll('.action-toast button[aria-label="Dismiss"]')) {
      button.click();
    }
    window.__ARLET_E2E_MUSIC__.seedQueue(6);
    return true;
  `);
  const serialMoveReady = await waitFor(
    page,
    `JSON.stringify(window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(seedSixIds))} && ${DRAWER_ROWS}.length === 6 && ${PLAY_LABEL} === "Pause"`,
  );
  const beforeDoubleMove = await snapshotOf(page);
  const mark9 = beforeDoubleMove.transitions.length;
  const moveStart = beforeDoubleMove.queueEdit.setQueueStarts;
  const firstMove = await page.evaluate(
    `return ${clickRowControl(3, '[data-queue-action="up"]')};`,
  );
  const firstMoveStarted = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queueEdit.setQueueStarts === ${moveStart + 1}`,
  );
  const secondMove = await page.evaluate(`
    const seeded = JSON.stringify(window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(seedSixIds))};
    const clicked = ${clickRowControl(3, '[data-queue-action="up"]')};
    return seeded && clicked;
  `);
  const doubleMove = firstMove && firstMoveStarted && secondMove;
  const afterFirstMove = [
    "bulk-0",
    "bulk-1",
    "bulk-3",
    "bulk-2",
    "bulk-4",
    "bulk-5",
  ];
  const afterDoubleMove = [
    "bulk-0",
    "bulk-3",
    "bulk-1",
    "bulk-2",
    "bulk-4",
    "bulk-5",
  ];
  const doubleMoveSettled = await waitFor(
    page,
    `(() => {
      const snapshot = window.__ARLET_E2E_MUSIC__.snapshot();
      const transitions = snapshot.transitions.slice(${mark9});
      return transitions.filter((item) => item.type === "setQueue").length === 2 &&
        transitions.filter((item) => item.type === "play").length === 2 &&
        JSON.stringify(snapshot.queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(afterDoubleMove))};
    })()`,
  );
  const afterDoubleMoveSnapshot = await snapshotOf(page);
  const doubleMoveTransitions =
    afterDoubleMoveSnapshot.transitions.slice(mark9);
  const doubleMoveSetQueues = doubleMoveTransitions.filter(
    (item) => item.type === "setQueue",
  );
  const doubleMoveToasts = await page.evaluate(`
    return [...document.querySelectorAll(".action-toast-message")].map((node) => node.textContent ?? "");
  `);
  check(
    "two rebuild-tier moves queue behind each other and apply in order",
    serialMoveReady &&
      doubleMove &&
      doubleMoveSettled &&
      sameIds(ids(afterDoubleMoveSnapshot), afterDoubleMove) &&
      afterDoubleMoveSnapshot.queue.index === 0 &&
      afterDoubleMoveSnapshot.queueEdit.native &&
      afterDoubleMoveSnapshot.queueEdit.spliceHidden &&
      sameIds(doubleMoveSetQueues[0]?.ids, afterFirstMove) &&
      sameIds(doubleMoveSetQueues[1]?.ids, afterDoubleMove) &&
      !doubleMoveToasts.some(
        (text) => text.includes("changed") || text.includes("reloaded"),
      ),
    {
      ready: serialMoveReady,
      firstMove,
      firstMoveStarted,
      secondDuringFirstRebuild: secondMove,
      settled: doubleMoveSettled,
      ids: ids(afterDoubleMoveSnapshot),
      setQueues: doubleMoveSetQueues.map((item) => item.ids),
      toasts: doubleMoveToasts,
    },
  );

  // Phase 10: a move followed by a remove composes the same way.
  await page.evaluate(`
    for (const button of document.querySelectorAll('.action-toast button[aria-label="Dismiss"]')) {
      button.click();
    }
    window.__ARLET_E2E_MUSIC__.seedQueue(6);
    return true;
  `);
  const serialRemoveReady = await waitFor(
    page,
    `JSON.stringify(window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(seedSixIds))} && ${DRAWER_ROWS}.length === 6 && ${PLAY_LABEL} === "Pause"`,
  );
  const beforeMoveThenRemove = await snapshotOf(page);
  const mark10 = beforeMoveThenRemove.transitions.length;
  const removeMoveStart = beforeMoveThenRemove.queueEdit.setQueueStarts;
  const firstRemoveMove = await page.evaluate(
    `return ${clickRowControl(3, '[data-queue-action="up"]')};`,
  );
  const firstRemoveMoveStarted = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queueEdit.setQueueStarts === ${removeMoveStart + 1}`,
  );
  const removeClick = await page.evaluate(`
    const seeded = JSON.stringify(window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(seedSixIds))};
    const clicked = ${clickRowControl(2, '[data-queue-action="remove"]')};
    return seeded && clicked;
  `);
  const moveThenRemove =
    firstRemoveMove && firstRemoveMoveStarted && removeClick;
  const afterMoveThenRemove = [
    "bulk-0",
    "bulk-1",
    "bulk-3",
    "bulk-4",
    "bulk-5",
  ];
  const moveThenRemoveSettled = await waitFor(
    page,
    `(() => {
      const snapshot = window.__ARLET_E2E_MUSIC__.snapshot();
      const transitions = snapshot.transitions.slice(${mark10});
      return transitions.filter((item) => item.type === "setQueue").length === 2 &&
        transitions.filter((item) => item.type === "play").length === 2 &&
        JSON.stringify(snapshot.queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(afterMoveThenRemove))};
    })()`,
  );
  const afterMoveThenRemoveSnapshot = await snapshotOf(page);
  const moveThenRemoveTransitions =
    afterMoveThenRemoveSnapshot.transitions.slice(mark10);
  const moveThenRemoveSetQueues = moveThenRemoveTransitions.filter(
    (item) => item.type === "setQueue",
  );
  const moveThenRemoveToasts = await page.evaluate(`
    return [...document.querySelectorAll(".action-toast-message")].map((node) => node.textContent ?? "");
  `);
  check(
    "a rebuild-tier move and remove queue behind each other and apply in order",
    serialRemoveReady &&
      moveThenRemove &&
      moveThenRemoveSettled &&
      sameIds(ids(afterMoveThenRemoveSnapshot), afterMoveThenRemove) &&
      afterMoveThenRemoveSnapshot.queue.index === 0 &&
      sameIds(moveThenRemoveSetQueues[0]?.ids, afterFirstMove) &&
      sameIds(moveThenRemoveSetQueues[1]?.ids, afterMoveThenRemove) &&
      !moveThenRemoveToasts.some(
        (text) => text.includes("changed") || text.includes("reloaded"),
      ),
    {
      ready: serialRemoveReady,
      firstRemoveMove,
      firstRemoveMoveStarted,
      removeDuringFirstRebuild: removeClick,
      settled: moveThenRemoveSettled,
      ids: ids(afterMoveThenRemoveSnapshot),
      setQueues: moveThenRemoveSetQueues.map((item) => item.ids),
      toasts: moveThenRemoveToasts,
    },
  );
  await fixtureCall(page, "configure", [
    {
      nativeQueueEdit: true,
      hideQueueSplice: false,
      setQueueDelayMs: 0,
    },
  ]);

  await checkAutoplayEdits(page, check);
  await checkClearAfterHandoff(page, check);
  await checkClearOnRestoredQueue(page, check, dataDir);
  await checkPlayLaterOnLongPlaylist(page, check);
  await checkRemoveFocus(page, check);
  await checkQueuedSongsQuestion(page, check);
  await checkKeepLargeCollection(page, check);
  await checkRefusedCommandKeepsAnswer(page, check);
  await checkHistory(page, check);
  await checkRowMenus(page, check);
  await checkRowTools(page, check);
  await checkNativeRemove(page, check);
  await checkLongPlaylistEditsKeepRest(page, check);
  await checkAddedSongRemovedForgotten(page, check);
  await checkQueueQuestionEntryPoints(page, check);
  await checkKeepWithShuffleOn(page, check);
  // Reloads the page, which also empties History for the later scenarios.
  await checkUnplayableRows(page, check, dataDir);
}

/** A plain Remove through MusicKit's own queue mutation keeps the current song. */
async function checkNativeRemove(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const started = await playFirstRow(page);
  const opened = await showDrawerRows(page, 6);
  const before = await snapshotOf(page);
  const beforeIds = ids(before);
  const mark = before.transitions.length;
  const removedId = beforeIds[3];
  const clicked = await page.evaluate(
    `return ${clickRowControl(3, '[data-queue-action="remove"]')};`,
  );
  const settled = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length === 5 && ${PLAYER_TITLE} === "Track A" && ${PLAY_LABEL} === "Pause"`,
  );
  const after = await snapshotOf(page);
  const since = after.transitions.slice(mark);
  const expected = beforeIds.filter((_, index) => index !== 3);
  check(
    "removing an upcoming song through native queue methods keeps the current index with no new play transition",
    started &&
      opened &&
      clicked &&
      settled &&
      sameIds(ids(after), expected) &&
      after.queue.index === 0 &&
      !since.some((item) => MUSIC_TRANSITION_TYPES.includes(item.type)) &&
      since.some((item) => item.type === "nativeRemove") &&
      !editFailed(await toastsOf(page)),
    { removedId, expected, ids: ids(after), since },
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  await fixtureCall(page, "reset");
}

/**
 * Editing the last loaded row of a long playlist keeps the waiting songs and
 * the next refill still arrives.
 */
async function checkLongPlaylistEditsKeepRest(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await fixtureCall(page, "selectContext", [
    { id: "playlist-big", kind: "playlist", source: "library" },
  ]);
  const playNow = `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`;
  await waitFor(page, playNow);
  await page.evaluate(`${playNow}?.click(); return true;`);
  await openQueueDrawer(page);
  const firstRefill = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length === 115`,
    20_000,
  );
  const restLoaded = await waitFor(
    page,
    `${REST_NOTE}.includes("1,084 more songs")`,
    20_000,
  );
  await page.evaluate(`
    const scroller = document.querySelector(".queue-drawer .queue-scroll");
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
    return true;`);
  const lastVisible = await waitFor(
    page,
    `Boolean(document.querySelector('.queue-drawer .queue-row-shell[data-context-id="big-0115"]'))`,
  );
  const movedUp = await page.evaluate(
    `return ${clickRowControlById("big-0115", '[data-queue-action="up"]')};`,
  );
  const moveSettled = await waitFor(
    page,
    `(() => {
      const ids = window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id);
      return ids.length === 115 && ids[113] === "big-0115" && ids[114] === "big-0114";
    })()`,
  );
  const restAfterMove = await page.evaluate(`return ${REST_NOTE};`);
  const removed = await page.evaluate(
    `return ${clickRowControlById("big-0115", '[data-queue-action="remove"]')};`,
  );
  const removeSettled = await waitFor(
    page,
    `(() => {
      const ids = window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id);
      return ids.length === 114 && !ids.includes("big-0115");
    })()`,
  );
  await sleep(300);
  const restAfterRemove = await page.evaluate(`return ${REST_NOTE};`);
  const noToast = !editFailed(await toastsOf(page));
  await page.evaluate(
    `window.MusicKit.getInstance().changeToMediaAtIndex(104); return true;`,
  );
  const refilled = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length === 214`,
    15_000,
  );
  const restAfterRefill = await page.evaluate(`return ${REST_NOTE};`);
  check(
    "editing the last loaded row of a long playlist keeps the rest and the next refill arrives",
    firstRefill &&
      restLoaded &&
      lastVisible &&
      movedUp &&
      moveSettled &&
      restAfterMove.includes("1,084 more songs") &&
      removed &&
      removeSettled &&
      restAfterRemove === restAfterMove &&
      noToast &&
      refilled &&
      restAfterRefill.includes("984 more songs"),
    {
      firstRefill,
      restLoaded,
      lastVisible,
      movedUp,
      moveSettled,
      restAfterMove,
      removed,
      removeSettled,
      restAfterRemove,
      noToast,
      refilled,
      restAfterRefill,
    },
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  await fixtureCall(page, "reset");
}

/** Removing an added copy of a song already in the queue forgets only that copy. */
async function checkAddedSongRemovedForgotten(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const nextStarted = await playFirstRow(page);
  await waitForIds(page, [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ]);
  await fixtureCall(page, "selectContext", ["song-f"]);
  const playNext = `document.querySelector('.context-menu [data-menu-item="play-next"]:not(:disabled)')`;
  await waitFor(page, playNext);
  await page.evaluate(`${playNext}?.click(); return true;`);
  const nextAdded = await waitForIds(page, [
    "song-a",
    "song-f",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ]);
  await openQueueDrawer(page);
  await showDrawerRows(page, 7);
  const nextRemovedClick = await page.evaluate(
    `return ${clickRowControl(1, '[data-queue-action="remove"]')};`,
  );
  const nextRemoved = await waitForIds(page, [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ]);
  await openAlbum(page);
  await clickAlbumRow(page, 0);
  await sleep(300);
  const nextAsked = (await questionShown(page)) !== null;
  if (nextAsked) await answerQueueQuestion(page, "Cancel");
  const nextSilent = !nextAsked && (await playing(page, "Album Track A"));

  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const laterStarted = await playFirstRow(page);
  await waitForIds(page, [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ]);
  await fixtureCall(page, "selectContext", ["song-duplicate"]);
  const playLater = `document.querySelector('.context-menu [data-menu-item="play-later"]:not(:disabled)')`;
  await waitFor(page, playLater);
  await page.evaluate(`${playLater}?.click(); return true;`);
  const laterAdded = await waitForIds(page, [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
    "song-duplicate",
  ]);
  await openQueueDrawer(page);
  await showDrawerRows(page, 7);
  const ownRemoved = await page.evaluate(
    `return ${clickRowControl(1, '[data-queue-action="remove"]')};`,
  );
  const keptAdded = await waitForIds(page, [
    "song-a",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
    "song-duplicate",
  ]);
  await openAlbum(page);
  await clickAlbumRow(page, 0);
  const laterAsked = await awaitQuestion(page);
  const laterCancelled =
    laterAsked !== null && (await answerQueueQuestion(page, "Cancel"));
  await openQueueDrawer(page);
  await showDrawerRows(page, 6);
  const addedRemoved = await page.evaluate(
    `return ${clickRowControl(5, '[data-queue-action="remove"]')};`,
  );
  const afterAddedRemoved = await waitForIds(page, [
    "song-a",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ]);
  await clickAlbumRow(page, 0);
  await sleep(300);
  const laterSilentAsked = (await questionShown(page)) !== null;
  if (laterSilentAsked) await answerQueueQuestion(page, "Cancel");
  const laterSilent =
    !laterSilentAsked && (await playing(page, "Album Track A"));
  check(
    "removing a copy of a song added with Play next or Play later forgets only the added copy",
    nextStarted &&
      nextAdded &&
      nextRemovedClick &&
      nextRemoved &&
      nextSilent &&
      laterStarted &&
      laterAdded &&
      ownRemoved &&
      keptAdded &&
      laterAsked?.text === keepQuestion(1) &&
      laterCancelled &&
      addedRemoved &&
      afterAddedRemoved &&
      laterSilent,
    {
      nextAdded,
      nextRemovedClick,
      nextRemoved,
      nextAsked,
      nextSilent,
      laterAdded,
      ownRemoved,
      keptAdded,
      laterAsked,
      laterCancelled,
      addedRemoved,
      afterAddedRemoved,
      laterSilentAsked,
      laterSilent,
    },
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  await fixtureCall(page, "reset");
}

/** Every command that replaces the queue asks about added songs first. */
async function checkQueueQuestionEntryPoints(page, check) {
  const results = [];
  const cases = [
    {
      name: "album Play",
      trigger: async () => {
        await openAlbum(page);
        const clicked = await page.evaluate(`
          const button = [...document.querySelectorAll(".library-detail-actions button")]
            .find((node) => node.textContent.trim() === "Play");
          button?.click();
          return Boolean(button);`);
        return clicked;
      },
    },
    {
      name: "Shuffle",
      trigger: async () => {
        await openAlbum(page);
        const clicked = await page.evaluate(`
          const button = [...document.querySelectorAll(".library-detail-actions button")]
            .find((node) => node.textContent.trim() === "Shuffle");
          button?.click();
          return Boolean(button);`);
        return clicked;
      },
    },
    {
      name: "menu Play",
      trigger: async () => {
        await page.evaluate(`location.hash = "#/home"; return true;`);
        await fixtureCall(page, "selectContext", [
          { id: "album-1", kind: "album", source: "library" },
        ]);
        const item = `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`;
        await waitFor(page, item);
        const clicked = await page.evaluate(`${item}?.click(); return true;`);
        return clicked;
      },
    },
    {
      name: "a Search result",
      trigger: async () => {
        await page.evaluate(
          `location.hash = "#/search?q=discovery"; return true;`,
        );
        const row = `document.querySelector('.search-results-panel .search-row[data-row-play]:not(:disabled)')`;
        await waitFor(page, row, 15_000);
        const clicked = await page.evaluate(`${row}?.click(); return true;`);
        return clicked;
      },
    },
    {
      name: "playLibrarySongs",
      trigger: async () => {
        await fixtureCall(page, "configure", [{ libraryView: true }]);
        await page.evaluate(`
          localStorage.removeItem("arlet.library.view.v1");
          location.hash = "#/library/songs";
          return true;`);
        const row = `document.querySelector('.library-track-list .song-row-shell [data-row-play]:not(:disabled)')`;
        await waitFor(page, row, 15_000);
        const clicked = await page.evaluate(`${row}?.click(); return true;`);
        return clicked;
      },
    },
  ];
  for (const entry of cases) {
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    const started = await playFirstRow(page);
    await waitForIds(page, [
      "song-a",
      "song-duplicate",
      "song-c",
      "song-duplicate",
      "song-e",
      "song-f",
    ]);
    const added = await addByMenu(page, "extra-1", "play-next");
    const before = await providerIds(page);
    const mark = await transitionMark(page);
    const triggered = await entry.trigger();
    const shown = await waitFor(page, QUEUE_QUESTION, 3000);
    const question = shown ? await questionShown(page) : null;
    const sentWhileOpen = await playerCallsSince(page, mark);
    if (shown) await answerQueueQuestion(page, "Cancel");
    await sleep(200);
    const unchanged = sameIds(await providerIds(page), before);
    results.push({
      name: entry.name,
      started,
      added,
      triggered,
      shown,
      question,
      sentWhileOpen,
      unchanged,
    });
    // Clear the waiting song for the next entry point.
    await openAlbum(page);
    await clickAlbumRow(page, 0);
    if (await waitFor(page, QUEUE_QUESTION, 1500)) {
      await answerQueueQuestion(page, "Clear");
    }
    await sleep(400);
  }
  check(
    "every command that replaces the queue asks about added songs before sending anything",
    results.length === 5 &&
      results.every(
        (entry) =>
          entry.started &&
          entry.added &&
          entry.triggered &&
          entry.shown &&
          entry.question?.title === "Keep your queued songs?" &&
          entry.question?.text === keepQuestion(1) &&
          entry.sentWhileOpen.length === 0 &&
          entry.unchanged,
      ),
    results,
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  await fixtureCall(page, "reset");
}

/** Keep with Shuffle on keeps the kept song and the new shuffled choice. */
async function checkKeepWithShuffleOn(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const started = await playFirstRow(page);
  await waitForIds(page, [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ]);
  const added = await addByMenu(page, "extra-1", "play-next");
  await openAlbum(page);
  const shuffleButton = `[...document.querySelectorAll(".library-detail-actions button")]
    .find((node) => node.textContent.trim() === "Shuffle")`;
  const clicked = await page.evaluate(`
    const button = ${shuffleButton};
    button?.click();
    return Boolean(button);`);
  const asked = await awaitQuestion(page);
  const answered = await answerQueueQuestion(page, "Keep");
  const playingAlbum = await waitFor(
    page,
    `${PLAY_LABEL} === "Pause" && String(${PLAYER_TITLE}).startsWith("Album Track ")`,
    10_000,
  );
  const keptNext = await waitFor(
    page,
    `(() => {
      const s = window.__ARLET_E2E_MUSIC__.snapshot();
      return s.queue.items[s.queue.index + 1]?.id === "extra-1";
    })()`,
    10_000,
  );
  const after = await snapshotOf(page);
  const pressed = await page.evaluate(
    `return document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed");`,
  );
  check(
    "Keep keeps the added song next and the new choice shuffled with Shuffle on",
    started &&
      added &&
      clicked &&
      asked?.text === keepQuestion(1) &&
      answered &&
      playingAlbum &&
      keptNext &&
      after.modes.shuffle === true &&
      pressed === "true",
    {
      asked,
      answered,
      playingAlbum,
      keptNext,
      ids: ids(after),
      modes: after.modes,
      pressed,
    },
  );
  await page.evaluate(`
    const button = document.querySelector('button[aria-label="Toggle shuffle"]');
    if (button?.getAttribute("aria-pressed") === "true") button.click();
    return true;`);
  await sleep(300);
  await openAlbum(page);
  await clickAlbumRow(page, 0);
  if (await waitFor(page, QUEUE_QUESTION, 1500)) {
    await answerQueueQuestion(page, "Clear");
  }
  await sleep(300);
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  await fixtureCall(page, "reset");
}

/** The queue position of the row whose Remove button has focus, or "heading". */
const FOCUSED_REMOVE = `(() => {
  const active = document.activeElement;
  if (active?.matches(".queue-drawer h2")) return "heading";
  if (active?.dataset?.queueAction !== "remove") return null;
  return Number(active.closest(".queue-row-shell").getAttribute("data-context-queue-index"));
})()`;

/** Presses Remove with focus on it, as a keyboard or pointer press leaves it. */
const removeAt = (page, index) =>
  page.evaluate(`
    const button = document.querySelector('.queue-drawer .queue-row-shell[data-context-queue-index="${index}"] [data-queue-action="remove"]');
    button?.focus();
    button?.click();
    return Boolean(button);`);

/**
 * Failure modes: Remove drops focus to the page; focus lands on the wrong row;
 * removing the last song leaves focus nowhere.
 */
async function checkRemoveFocus(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const playing = await playFirstRow(page);
  // A seventh row, so six upcoming ones cover each case.
  const added = await addByMenu(page, "extra-1", "play-later");
  const opened = await showDrawerRows(page, 7);
  const steps = [];
  // Rows 1 to 6 are upcoming: a middle one, the last one, then the rest.
  for (const [index, expected, rows] of [
    [2, 2, 6],
    [5, 4, 5],
    [4, 3, 4],
    [3, 2, 3],
    [1, 1, 2],
    [1, "heading", 1],
  ]) {
    const pressed = await removeAt(page, index);
    const focused = await waitFor(
      page,
      `${DRAWER_ROWS}.length === ${rows} && ${FOCUSED_REMOVE} === ${JSON.stringify(expected)}`,
    );
    steps.push({
      index,
      expected,
      pressed,
      focused,
      got: await page.evaluate(`return ${FOCUSED_REMOVE};`),
    });
    if (!focused) break;
  }
  check(
    "Remove moves focus to the next row, else the previous one, else the drawer",
    playing &&
      added &&
      opened &&
      steps.length === 6 &&
      steps.every((step) => step.pressed && step.focused),
    steps,
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  await fixtureCall(page, "reset");
}

const ALBUM_ROWS = `document.querySelectorAll(".library-track-row")`;
/** MusicKit calls that change what is queued or heard. */
const PLAYER_CALLS = new Set([
  "setQueue",
  "setQueueRejected",
  "play",
  "playRejected",
  "pause",
  "stop",
  "selectStop",
  "selectIndex",
  "playNext",
  "playLater",
]);

const providerIds = async (page) => ids(await snapshotOf(page));

const waitForIds = (page, expected) =>
  waitFor(
    page,
    `JSON.stringify(window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(expected))}`,
  );

const playing = (page, title) =>
  waitFor(
    page,
    `${PLAYER_TITLE} === ${JSON.stringify(title)} && ${PLAY_LABEL} === "Pause"`,
  );

async function transitionMark(page) {
  return (await snapshotOf(page)).transitions.length;
}

async function playerCallsSince(page, mark) {
  const { transitions } = await snapshotOf(page);
  return transitions.slice(mark).filter((item) => PLAYER_CALLS.has(item.type));
}

/** Adds one song from its menu and waits until MusicKit holds it. */
async function addByMenu(page, songId, item) {
  await fixtureCall(page, "selectContext", [songId]);
  const button = `document.querySelector('.context-menu [data-menu-item="${item}"]:not(:disabled)')`;
  await waitFor(page, button);
  await page.evaluate(`${button}?.click(); return true;`);
  return waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.some((entry) => entry.id === ${JSON.stringify(songId)})`,
  );
}

async function openAlbum(page) {
  await page.evaluate(`location.hash = "#/album/album-1"; return true;`);
  return waitFor(
    page,
    `${ALBUM_ROWS}.length === 4 && ${ALBUM_ROWS}[0].textContent.includes("Album Track A")`,
  );
}

/** Clicks an album row with focus on it, as a keyboard press leaves it. */
const clickAlbumRow = (page, index) =>
  page.evaluate(`
    const row = ${ALBUM_ROWS}[${index}];
    row?.focus();
    row?.click();
    return Boolean(row);`);

const focusOnAlbumRow = (index) =>
  `document.activeElement === ${ALBUM_ROWS}[${index}]`;

const startStationFromMenu = async (page) => {
  await fixtureCall(page, "selectContext", ["nav-multi"]);
  const button = `document.querySelector('.context-menu [data-menu-item="start-station"]:not(:disabled)')`;
  await waitFor(page, button);
  await page.evaluate(`${button}?.click(); return true;`);
};

/** The open question, or null. */
const questionShown = (page) =>
  page.evaluate(`
    const dialog = ${QUEUE_QUESTION};
    if (!dialog) return null;
    return {
      role: dialog.getAttribute("role"),
      title: dialog.querySelector("h2")?.textContent ?? null,
      text: dialog.querySelector("#queue-choice-text")?.textContent ?? null,
      buttons: [...dialog.querySelectorAll("button")].map((node) => node.textContent.trim()),
      focused: dialog.contains(document.activeElement) ? document.activeElement.textContent.trim() : null,
    };`);

/** The question once it is open and has taken focus. */
async function awaitQuestion(page) {
  await waitFor(
    page,
    `${QUEUE_QUESTION}?.contains(document.activeElement)`,
    3000,
  );
  return questionShown(page);
}

const noQuestion = async (page) => {
  await sleep(300);
  return (await questionShown(page)) === null;
};

const pressEscape = (page) =>
  page.evaluate(`
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    return true;`);

const keepQuestion = (count) =>
  count === 1
    ? "You added 1 song that hasn't played yet. Keep plays it after the first song of your new choice."
    : `You added ${count} songs that haven't played yet. Keep plays them after the first song of your new choice.`;

/**
 * Songs the user added by hand. Failure modes: a Play drops them without
 * asking, or asks only after it changed or requested something; Cancel or
 * Escape still changes the queue or loses focus; Keep puts them in the wrong
 * order or place, or forgets them; Clear keeps them; a station offers to keep
 * songs it cannot hold; the question opens for a Playing Next row, with nothing
 * added, or after the added songs played or were jumped over; a failed Play
 * after Keep loses them; a second Play during a slow Keep asks again or drops
 * them.
 */
async function checkQueuedSongsQuestion(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const started = await playFirstRow(page);
  const added =
    (await addByMenu(page, "extra-1", "play-next")) &&
    (await addByMenu(page, "extra-2", "play-later")) &&
    (await addByMenu(page, "extra-3", "play-next"));
  const queued = await providerIds(page);
  const onAlbum = await openAlbum(page);
  await dismissToasts(page);

  const cancelled = [];
  for (const way of ["Escape", "Cancel"]) {
    const mark = await transitionMark(page);
    await clickAlbumRow(page, 2);
    const shown = await awaitQuestion(page);
    const sentWhileOpen = await playerCallsSince(page, mark);
    if (way === "Escape") await pressEscape(page);
    else await answerQueueQuestion(page, "Cancel");
    const closed = await waitFor(page, `!${QUEUE_QUESTION}`, 3000);
    const focused = await waitFor(page, focusOnAlbumRow(2), 3000);
    await sleep(300);
    cancelled.push({
      way,
      shown,
      sentWhileOpen,
      closed,
      focused,
      sent: await playerCallsSince(page, mark),
      ids: await providerIds(page),
      title: await page.evaluate(`return ${PLAYER_TITLE};`),
      toasts: await toastsOf(page),
    });
  }
  const first = cancelled[0]?.shown;
  check(
    "playing something else with added songs waiting asks first and sends nothing",
    started &&
      added &&
      onAlbum &&
      first?.role === "alertdialog" &&
      first.title === "Keep your queued songs?" &&
      first.text === keepQuestion(3) &&
      JSON.stringify(first.buttons) ===
        JSON.stringify(["Cancel", "Clear", "Keep"]) &&
      first.focused === "Keep" &&
      cancelled.every((entry) => entry.sentWhileOpen.length === 0),
    { queued, cancelled },
  );
  check(
    "Cancel or Escape on the queued songs question changes nothing",
    cancelled.length === 2 &&
      cancelled.every(
        (entry) =>
          entry.closed &&
          entry.focused &&
          entry.sent.length === 0 &&
          sameIds(entry.ids, queued) &&
          entry.title === "Track A" &&
          entry.toasts.length === 0,
      ),
    cancelled,
  );

  // Queue order, not the order they were added in.
  const kept = ["extra-3", "extra-1", "extra-2"];
  await clickAlbumRow(page, 2);
  const answeredKeep = await answerQueueQuestion(page, "Keep");
  const keptOrder = await waitForIds(page, ["album-c", ...kept, "album-d"]);
  const keptPlaying = await playing(page, "Album Track C");
  check(
    "Keep plays the new choice with the added songs right after its first song",
    answeredKeep && keptOrder && keptPlaying,
    { ids: await providerIds(page) },
  );

  await clickAlbumRow(page, 1);
  const stillAsked = await awaitQuestion(page);
  const answeredClear = await answerQueueQuestion(page, "Clear");
  const clearedQueue = await waitForIds(page, [
    "album-b",
    "album-c",
    "album-d",
  ]);
  const clearedPlaying = await playing(page, "Album Track B");
  await clickAlbumRow(page, 0);
  const forgotten = await noQuestion(page);
  const allPlaying = await playing(page, "Album Track A");
  check(
    "kept songs are still asked about, and Clear plays the new choice alone and forgets them",
    stillAsked?.text === keepQuestion(3) &&
      answeredClear &&
      clearedQueue &&
      clearedPlaying &&
      forgotten &&
      allPlaying,
    { stillAsked, forgotten, ids: await providerIds(page) },
  );

  // A Playing Next row jumps over the added song without asking.
  const addedForRow = await addByMenu(page, "extra-1", "play-next");
  const opened = await showDrawerRows(page, 5);
  await page.evaluate(
    `document.querySelectorAll(".queue-drawer .queue-list > li")[2]?.querySelector(".queue-row")?.click(); return true;`,
  );
  const rowSilent = await noQuestion(page);
  const rowPlayed = await playing(page, "Album Track B");
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  await clickAlbumRow(page, 2);
  const jumpedSilent = await noQuestion(page);
  const jumpedPlayed = await playing(page, "Album Track C");
  // An added song that has played is not waiting any more.
  const addedToPlay = await addByMenu(page, "extra-2", "play-next");
  await page.evaluate(
    `document.querySelector('button[aria-label="Next song"]')?.click(); return true;`,
  );
  const addedPlayed = await playing(page, "extra-2");
  await clickAlbumRow(page, 1);
  const playedSilent = await noQuestion(page);
  const afterPlayed = await playing(page, "Album Track B");
  check(
    "no question for a Playing Next row, or once the added songs were played or jumped over",
    addedForRow &&
      opened &&
      rowSilent &&
      rowPlayed &&
      jumpedSilent &&
      jumpedPlayed &&
      addedToPlay &&
      addedPlayed &&
      playedSilent &&
      afterPlayed,
    { rowSilent, jumpedSilent, playedSilent },
  );

  // A station cannot hold songs.
  const addedForStation = await addByMenu(page, "extra-1", "play-next");
  const beforeStation = await providerIds(page);
  const stationMark = await transitionMark(page);
  await startStationFromMenu(page);
  const stationAsked = await awaitQuestion(page);
  await answerQueueQuestion(page, "Cancel");
  await sleep(500);
  const afterCancel = {
    sent: await playerCallsSince(page, stationMark),
    ids: await providerIds(page),
  };
  await startStationFromMenu(page);
  await answerQueueQuestion(page, "Clear");
  const onStation = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.isStation === true && ${PLAY_LABEL} === "Pause"`,
  );
  await openAlbum(page);
  await clickAlbumRow(page, 0);
  const afterStationSilent = await noQuestion(page);
  const leftStation = await playing(page, "Album Track A");
  check(
    "a station asks only to clear the added songs, and Cancel leaves the queue",
    addedForStation &&
      stationAsked?.title === "Clear your queued songs?" &&
      stationAsked.text ===
        "You added 1 song that hasn't played yet. A station can't hold it." &&
      JSON.stringify(stationAsked.buttons) ===
        JSON.stringify(["Cancel", "Clear"]) &&
      stationAsked.focused === "Cancel" &&
      afterCancel.sent.length === 0 &&
      sameIds(afterCancel.ids, beforeStation) &&
      onStation &&
      afterStationSilent &&
      leftStation,
    { stationAsked, afterCancel, onStation, afterStationSilent },
  );

  // A failed Play that brings the old queue back brings the songs back too.
  const addedForFailure = await addByMenu(page, "extra-1", "play-next");
  const beforeFailure = await providerIds(page);
  await fixtureCall(page, "configure", [{ rejectSetQueue: true }]);
  const failureMark = await transitionMark(page);
  await clickAlbumRow(page, 2);
  await answerQueueQuestion(page, "Keep");
  const refused = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${failureMark}).some((item) => item.type === "setQueueRejected")`,
  );
  await sleep(1000);
  await fixtureCall(page, "configure", [{ rejectSetQueue: false }]);
  const restoredIds = await providerIds(page);
  await dismissToasts(page);
  await clickAlbumRow(page, 2);
  const askedAgain = await awaitQuestion(page);
  await answerQueueQuestion(page, "Cancel");
  check(
    "a failed Play after Keep leaves the old queue and its added songs",
    addedForFailure &&
      refused &&
      sameIds(restoredIds, beforeFailure) &&
      askedAgain?.text === keepQuestion(1),
    { beforeFailure, restoredIds, askedAgain },
  );

  // A failed Play whose new list stays gets the kept songs.
  await fixtureCall(page, "configure", [{ rejectPlay: true }]);
  await clickAlbumRow(page, 2);
  await answerQueueQuestion(page, "Keep");
  const stayed = await waitForIds(page, ["album-c", "extra-1", "album-d"]);
  await fixtureCall(page, "configure", [{ rejectPlay: false }]);
  await dismissToasts(page);
  check(
    "a failed Play whose new list stays still gets the kept songs",
    stayed,
    { ids: await providerIds(page) },
  );

  // A second Play while the first one, answered with Keep, is still set up.
  await fixtureCall(page, "configure", [{ setQueueDelayMs: 1500 }]);
  await clickAlbumRow(page, 0);
  const slowAsked = await answerQueueQuestion(page, "Keep");
  await sleep(200);
  await clickAlbumRow(page, 1);
  const secondSilent = await noQuestion(page);
  const carried = await waitForIds(page, [
    "album-b",
    "extra-1",
    "album-c",
    "album-d",
  ]);
  const carriedPlaying = await playing(page, "Album Track B");
  await sleep(2000);
  const settled = await providerIds(page);
  await fixtureCall(page, "configure", [{ setQueueDelayMs: 0 }]);
  check(
    "a second Play during a slow Keep keeps the songs without asking again",
    slowAsked &&
      secondSilent &&
      carried &&
      carriedPlaying &&
      sameIds(settled, ["album-b", "extra-1", "album-c", "album-d"]),
    { secondSilent, ids: settled },
  );

  // Leave nothing waiting.
  await clickAlbumRow(page, 0);
  await answerQueueQuestion(page, "Clear");
  await playing(page, "Album Track A");
  await dismissToasts(page);
}

/**
 * Keep with more songs than one insert takes. Failure modes: only the first
 * part comes back, the parts land in the wrong order or place, a notice says
 * songs were left out, or the songs are no longer remembered.
 */
async function checkKeepLargeCollection(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const started = await playFirstRow(page);
  const initialOpened = await openQueueDrawer(page);
  const initialSettled = await waitFor(
    page,
    `${DRAWER_ROWS}.length === 6 && !document.querySelector(".queue-rest-note")`,
    15_000,
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    return true;
  `);
  await fixtureCall(page, "selectContext", [
    { id: "playlist-big", kind: "playlist", source: "library" },
  ]);
  const later = `document.querySelector('.context-menu [data-menu-item="play-later-collection"]:not(:disabled)')`;
  await waitFor(page, later);
  await page.evaluate(`${later}?.click(); return true;`);
  await openQueueDrawer(page);
  // Five playlist songs and the first 500, less big-0001; the rest waits.
  const added = await pollFor(
    page,
    `${REST_NOTE}.includes("700 more songs")`,
    30_000,
    100,
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  await dismissToasts(page);
  const onAlbum = await openAlbum(page);
  await clickAlbumRow(page, 0);
  const asked = await awaitQuestion(page);
  await answerQueueQuestion(page, "Keep");
  const songs = Array.from(
    { length: 1200 },
    (_, index) => `big-${String(index).padStart(4, "0")}`,
  ).filter((id) => id !== "big-0001");
  const expected = ["album-a", ...songs, "album-b", "album-c", "album-d"];
  const inOrder = await pollFor(
    page,
    `JSON.stringify(window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(expected))}`,
    30_000,
    250,
  );
  await sleep(500);
  const toasts = await toastsOf(page);
  const queued = await providerIds(page);
  await clickAlbumRow(page, 1);
  const again = await awaitQuestion(page);
  await answerQueueQuestion(page, "Clear");
  const cleared = await waitForIds(page, ["album-b", "album-c", "album-d"]);
  check(
    "Keep puts back every song of a very large playlist, in order, with no notice",
    started &&
      initialOpened &&
      initialSettled &&
      added &&
      onAlbum &&
      /1,?199 songs/u.test(asked?.text ?? "") &&
      inOrder &&
      toasts.length === 0 &&
      /1,?199 songs/u.test(again?.text ?? "") &&
      cleared,
    {
      asked,
      again,
      toasts,
      length: queued.length,
      start: queued.slice(0, 4),
      end: queued.slice(-4),
    },
  );
  await dismissToasts(page);
}

const EXPLICIT_SELECT = `document.querySelector('select[aria-label="Explicit content"]')`;
const RATED_ROWS = `document.querySelectorAll('.song-row-shell[data-context-explicit="false"]')`;

async function chooseExplicit(page, value) {
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  await waitFor(page, EXPLICIT_SELECT);
  await page.evaluate(`
    const select = ${EXPLICIT_SELECT};
    if (!select) return false;
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;`);
  await sleep(500);
  return waitFor(
    page,
    `${EXPLICIT_SELECT}?.value === ${JSON.stringify(value)}`,
  );
}

/** Reloads playlist-1 (Ctrl+R) until this many rows carry a clean rating. */
async function reloadRatings(page, rated) {
  await page.evaluate(
    `location.hash = "#/playlist/${PLAYLIST_ID}"; return true;`,
  );
  await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 6`,
  );
  await page.evaluate(`
    window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "r", ctrlKey: true, bubbles: true, cancelable: true,
    }));
    return true;`);
  return waitFor(page, `${RATED_ROWS}.length === ${rated}`);
}

/**
 * Failure mode: a command that is refused anyway, here a station while Clean
 * is on, drops the Keep answer of a Play that is still loading.
 */
async function checkRefusedCommandKeepsAnswer(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  // Clean plays only songs with a known rating; song-e already has one.
  await fixtureCall(page, "configure", [
    { cleanSongIds: ["song-a", "song-duplicate", "song-c", "song-f"] },
  ]);
  try {
    const rated = await reloadRatings(page, 6);
    const clean = await chooseExplicit(page, "clean");
    const started = await playFirstRow(page);
    // Added from its row, so the song carries its rating.
    await page.evaluate(
      `document.querySelectorAll(".song-row-more")[5]?.click(); return true;`,
    );
    const next = `document.querySelector('.context-menu [data-menu-item="play-next"]:not(:disabled)')`;
    await waitFor(page, next);
    await page.evaluate(`${next}?.click(); return true;`);
    const added = await waitForIds(page, [
      "song-a",
      "song-f",
      "song-duplicate",
      "song-c",
      "song-duplicate",
      "song-e",
      "song-f",
    ]);
    await dismissToasts(page);
    await fixtureCall(page, "configure", [{ setQueueDelayMs: 3000 }]);
    const mark = await transitionMark(page);
    await page.evaluate(
      `document.querySelectorAll(".library-track-row")[2]?.click(); return true;`,
    );
    const answered = await answerQueueQuestion(page, "Keep");
    await startStationFromMenu(page);
    const refused = await waitFor(
      page,
      `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Clean"))`,
    );
    // The refusal must come while the kept song is still to be put back.
    const stillLoading = !(await snapshotOf(page)).transitions
      .slice(mark)
      .some((item) => item.type === "playNext");
    const kept = await waitForIds(page, [
      "song-c",
      "song-f",
      "song-duplicate",
      "song-e",
      "song-f",
    ]);
    check(
      "a refused command leaves the Keep answer of a loading Play alone",
      rated &&
        clean &&
        started &&
        added &&
        answered &&
        refused &&
        stillLoading &&
        kept,
      {
        rated,
        added,
        refused,
        stillLoading,
        ids: await providerIds(page),
        toasts: await toastsOf(page),
      },
    );
  } finally {
    // reset() also drops the ratings and the delay.
    await fixtureCall(page, "reset");
    await chooseExplicit(page, "auto");
    await reloadRatings(page, 1);
    await dismissToasts(page);
  }
}

const HISTORY = `document.querySelector(".queue-drawer .queue-history")`;
const HISTORY_TITLES = `[...document.querySelectorAll(".queue-drawer .queue-history-list .queue-copy strong")].map((node) => node.textContent)`;

const waitForHistory = (page, titles) =>
  waitFor(
    page,
    `JSON.stringify(${HISTORY_TITLES}) === ${JSON.stringify(JSON.stringify(titles))}`,
  );

const historyTitles = (page) => page.evaluate(`return ${HISTORY_TITLES};`);

const clickHistoryRow = (page, songId) =>
  page.evaluate(`
    const button = document.querySelector('.queue-drawer .queue-history-shell[data-context-id=${JSON.stringify(songId)}] .queue-history-row');
    button?.click();
    return Boolean(button);`);

/** How far the current queue's list starts below the top of the scroller. */
const LIST_OFFSET = `(() => {
  const scroller = document.querySelector(".queue-drawer .queue-scroll");
  const list = document.querySelector(".queue-drawer .queue-list");
  return scroller && list ? list.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null;
})()`;

const pressNext = (page) =>
  page.evaluate(
    `document.querySelector('button[aria-label="Next song"]')?.click(); return true;`,
  );

const settingsButton = (label) =>
  `[...document.querySelectorAll("button")].find((node) => node.textContent.trim() === "${label}" && !node.disabled && node.getAttribute("aria-disabled") !== "true")`;

/** Signs out, reads Playing Next while signed out, then signs in again. */
async function signOutAndIn(page) {
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  await waitFor(page, settingsButton("Sign out"), 15_000);
  await page.evaluate(`${settingsButton("Sign out")}?.click(); return true;`);
  await confirmSignOut(page);
  const signedOut = await waitFor(page, settingsButton("Sign in"), 15_000);
  await openQueueDrawer(page);
  const empty = await waitFor(
    page,
    `document.querySelector(".queue-drawer .queue-empty") && !${HISTORY}`,
    3000,
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    ${settingsButton("Sign in")}?.click();
    return true;`);
  const signedIn = await waitFor(page, settingsButton("Sign out"), 15_000);
  await page.evaluate(`location.hash = "#/home"; return true;`);
  return { signedOut, empty, signedIn };
}

/**
 * History in Playing Next. Failure modes: it shows songs of the current queue,
 * misses or misorders earlier ones, lists a replayed song twice, grows past 50,
 * or moves on a failed Play; its rows offer moves or a queue position; growing
 * it moves the list being read; a click replaces the queue or asks; a click
 * during a station fails; sign-out leaves it filled.
 */
async function checkHistory(page, check) {
  await fixtureCall(page, "reset");
  await openQueueDrawer(page);
  const aboveEmpty = await waitFor(
    page,
    `${HISTORY} && ${HISTORY}.nextElementSibling?.classList.contains("queue-empty")`,
    3000,
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
  );
  const session = await signOutAndIn(page);
  check(
    "History shows above an empty queue, and sign-out empties it",
    aboveEmpty && session.signedOut && session.empty && session.signedIn,
    { aboveEmpty, session },
  );

  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const started = await playFirstRow(page);
  await openQueueDrawer(page);
  const noneYet = await page.evaluate(`return !${HISTORY};`);
  await pressNext(page);
  await pressNext(page);
  const second = await playing(page, "Track C");
  await openAlbum(page);
  await clickAlbumRow(page, 0);
  await playing(page, "Album Track A");
  const afterReplace = await waitForHistory(page, [
    "Track A",
    "Duplicate Occurrence",
    "Track C",
  ]);
  const layout = await page.evaluate(`
    const section = ${HISTORY};
    const list = document.querySelector(".queue-drawer .queue-list");
    return {
      heading: section?.querySelector("h3")?.textContent ?? null,
      inScroller: Boolean(section?.closest(".queue-scroll")),
      above: Boolean(section && list && section.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING),
      editable: section?.querySelectorAll("[data-queue-action], [data-context-queue-index], [draggable='true']").length ?? null,
      more: section?.querySelectorAll('button[aria-label^="More actions for"]').length ?? null,
      mixed: section?.querySelectorAll(".queue-row, .queue-row-shell, .queue-row-more").length ?? null,
    };`);
  await pressNext(page);
  await playing(page, "Album Track B");
  await playFirstRow(page);
  const replayed = await waitForHistory(page, [
    "Duplicate Occurrence",
    "Track C",
    "Album Track A",
    "Album Track B",
  ]);
  await openAlbum(page);
  await clickAlbumRow(page, 2);
  await playing(page, "Album Track C");
  const order = [
    "Duplicate Occurrence",
    "Track C",
    "Album Track A",
    "Album Track B",
    "Track A",
  ];
  const onceOnly = await waitForHistory(page, order);
  await fixtureCall(page, "configure", [{ rejectSetQueue: true }]);
  const failureMark = await transitionMark(page);
  await clickAlbumRow(page, 0);
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${failureMark}).some((item) => item.type === "setQueueRejected")`,
  );
  await sleep(1000);
  await fixtureCall(page, "configure", [{ rejectSetQueue: false }]);
  await dismissToasts(page);
  const unmoved = await historyTitles(page);
  check(
    "History holds the songs played in earlier queues, oldest first, each once",
    started &&
      noneYet &&
      second &&
      afterReplace &&
      replayed &&
      onceOnly &&
      JSON.stringify(unmoved) === JSON.stringify(order),
    { noneYet, afterReplace, replayed, onceOnly, unmoved },
  );
  check(
    "History sits above the queue with play and More actions only",
    layout.heading === "History" &&
      layout.inScroller &&
      layout.above &&
      layout.editable === 0 &&
      layout.more === 3 &&
      layout.mixed === 0,
    layout,
  );

  // More than 50 songs heard in one queue, then a long queue that replaces it.
  await playFirstRow(page);
  await fixtureCall(page, "seedQueue", [60]);
  await waitFor(page, `${PLAYER_TITLE} === "bulk-0"`);
  await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    for (let index = 1; index < 55; index += 1) {
      await instance.changeToMediaAtIndex(index);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return true;`);
  await playing(page, "bulk-54");
  await openQueueDrawer(page);
  await page.evaluate(`
    const scroller = document.querySelector(".queue-drawer .queue-scroll");
    scroller.scrollTop += ${LIST_OFFSET};
    return true;`);
  const offsetBefore = await page.evaluate(`return ${LIST_OFFSET};`);
  await fixtureCall(page, "selectContext", [
    { id: "playlist-big", kind: "playlist", source: "library" },
  ]);
  const playNow = `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`;
  await waitFor(page, playNow);
  await page.evaluate(`${playNow}?.click(); return true;`);
  const bigPlaying = await waitFor(
    page,
    `${PLAYER_TITLE} === "Big Track 0" && ${PLAY_LABEL} === "Pause"`,
    20_000,
  );
  const fifty = await waitFor(
    page,
    `${HISTORY_TITLES}.length === 50 && ${HISTORY_TITLES}[0] === "bulk-5" && ${HISTORY_TITLES}[49] === "bulk-54"`,
  );
  await sleep(300);
  const offsetAfter = await page.evaluate(`return ${LIST_OFFSET};`);
  check("History keeps the newest 50 songs", bigPlaying && fifty, {
    titles: await historyTitles(page),
  });
  check(
    "a History that grows while Playing Next is open does not move the queue",
    Math.abs(offsetBefore) <= 2 && Math.abs(offsetAfter - offsetBefore) <= 2,
    { offsetBefore, offsetAfter },
  );

  // A History row plays at once and keeps the queue, added songs included.
  // The first refill (less big-0001) must be in before the queue is compared.
  const refilled = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length === 115`,
    20_000,
  );
  const addedExtra = await addByMenu(page, "extra-1", "play-next");
  const before = await snapshotOf(page);
  await clickHistoryRow(page, "bulk-10");
  const asked = !(await noQuestion(page));
  const expected = ids(before);
  expected.splice(before.queue.index + 1, 0, "bulk-10");
  const inserted = await waitForIds(page, expected);
  const selected = await playing(page, "bulk-10");
  const left = await waitFor(
    page,
    `${HISTORY_TITLES}.length === 49 && !${HISTORY_TITLES}.includes("bulk-10")`,
  );
  check(
    "a History row plays that song at once and keeps the queue",
    refilled && addedExtra && !asked && inserted && selected && left,
    { asked, ids: (await providerIds(page)).slice(0, 5) },
  );

  await startStationFromMenu(page);
  await answerQueueQuestion(page, "Clear");
  const onStation = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.isStation === true && ${PLAY_LABEL} === "Pause"`,
  );
  await openQueueDrawer(page);
  await waitFor(
    page,
    `document.querySelector('.queue-drawer .queue-history-shell[data-context-id="bulk-20"]')`,
  );
  await clickHistoryRow(page, "bulk-20");
  const stationAsked = !(await noQuestion(page));
  const alone = await waitForIds(page, ["bulk-20"]);
  const leftStation = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.isStation === false && ${PLAYER_TITLE} === "bulk-20"`,
  );
  check(
    "a History row during a station plays the song alone",
    onStation && !stationAsked && alone && leftStation,
    { onStation, stationAsked, ids: await providerIds(page) },
  );

  await dismissToasts(page);
  await fixtureCall(page, "reset");
  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    location.hash = "#/home";
    return true;
  `);
}

const ROW_MENU = `document.querySelector(".context-menu")`;
const UPCOMING_SHELL = (index) =>
  `document.querySelectorAll(".queue-drawer .queue-list > li")[${index}]?.querySelector(".queue-row-shell")`;

/** Right-clicks a row and returns the ids of the menu's items. */
async function openRowMenu(page, expression) {
  await page.evaluate(`
    const node = ${expression};
    const box = node?.getBoundingClientRect();
    node?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 8, clientY: box.top + 8 }));
    return true;`);
  await waitFor(page, ROW_MENU);
  return page.evaluate(
    `return [...document.querySelectorAll(".context-menu [data-menu-item]")].map((node) => node.dataset.menuItem);`,
  );
}

async function chooseRowItem(page, id) {
  const chosen = await page.evaluate(`
    const item = document.querySelector('.context-menu [data-menu-item="${id}"]:not(:disabled)');
    item?.click();
    return Boolean(item);`);
  if (chosen) await waitFor(page, `!${ROW_MENU}`);
  return chosen;
}

async function closeRowMenu(page) {
  await page.evaluate(`
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    return true;`);
  return waitFor(page, `!${ROW_MENU}`);
}

const queueNow = async (page) => {
  const { queue } = await snapshotOf(page);
  return { ids: queue.items.map((item) => item.id), index: queue.index };
};

const rebuiltSince = async (page, mark) =>
  (await playerCallsSince(page, mark)).some((item) => item.type === "setQueue");

/**
 * "Play now" in a row's menu, and Move to top. Failure modes: Play now replaces
 * the queue with that one song, from a Playing Next, Autoplay, History or
 * Library Songs row; Move to top is missing, offered for the song already next,
 * or moves another song.
 */
async function checkRowMenus(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  const started = await playFirstRow(page);
  const opened = await showDrawerRows(page, 6);

  let mark = await transitionMark(page);
  const before = await queueNow(page);
  await openRowMenu(page, UPCOMING_SHELL(2));
  await chooseRowItem(page, "play-now");
  const jumped = await playing(page, "Track C");
  const after = await queueNow(page);
  check(
    "Play now on a Playing Next row keeps the queue",
    started &&
      opened &&
      jumped &&
      after.index === 2 &&
      sameIds(after.ids, before.ids) &&
      !(await rebuiltSince(page, mark)),
    { before, after },
  );

  // Track C (row 2) now plays, so row 3 is already next and row 5 is not.
  const nextItems = await openRowMenu(page, UPCOMING_SHELL(3));
  await closeRowMenu(page);
  const currentItems = await openRowMenu(page, UPCOMING_SHELL(2));
  await closeRowMenu(page);
  // Through the row's More button, the keyboard's way to the menu.
  await page.evaluate(`
    const more = document.querySelectorAll(".queue-drawer .queue-list > li")[5]?.querySelector(".queue-row-more");
    more?.focus();
    more?.click();
    return true;`);
  await waitFor(page, ROW_MENU);
  const chosen = await chooseRowItem(page, "move-to-top");
  const expected = [...after.ids];
  expected.splice(3, 0, ...expected.splice(5, 1));
  const moved = await waitForIds(page, expected);
  check(
    "Move to top puts a row next, and is not offered for the song already next",
    chosen &&
      moved &&
      !nextItems.includes("move-to-top") &&
      !currentItems.includes("move-to-top"),
    { chosen, expected, queue: await queueNow(page), nextItems, currentItems },
  );
  await dismissToasts(page);

  // Another queue, so the songs heard above are in History.
  await openAlbum(page);
  await clickAlbumRow(page, 0);
  await playing(page, "Album Track A");
  await openQueueDrawer(page);
  const historyRow = `document.querySelector('.queue-drawer .queue-history-shell[data-context-id="song-c"]')`;
  const listed = await waitFor(page, historyRow);
  mark = await transitionMark(page);
  const albumQueue = await queueNow(page);
  await openRowMenu(page, historyRow);
  await chooseRowItem(page, "play-now");
  const heard = await playing(page, "Track C");
  const withHistory = await queueNow(page);
  check(
    "Play now on a History row plays it and keeps the queue",
    listed &&
      heard &&
      sameIds(
        withHistory.ids.filter((id) => id !== "song-c"),
        albumQueue.ids,
      ) &&
      !(await rebuiltSince(page, mark)),
    { albumQueue, withHistory },
  );
  await dismissToasts(page);

  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    location.hash = "#/library/songs";
    return true;`);
  const songRow = `document.querySelectorAll(".song-row-shell")[1]`;
  await fixtureCall(page, "reset");
  const rows = await waitFor(
    page,
    `${songRow}?.querySelector("[data-row-play]")`,
  );
  const title = await page.evaluate(`return ${songRow}?.dataset.contextTitle;`);
  await page.evaluate(
    `${songRow}?.querySelector("[data-row-play]")?.click(); return true;`,
  );
  await answerQueueQuestion(page, "Clear");
  const byClick = await playing(page, title);
  await sleep(500);
  const clicked = await queueNow(page);
  await fixtureCall(page, "reset");
  await openAlbum(page);
  await clickAlbumRow(page, 0);
  await playing(page, "Album Track A");
  await page.evaluate(`location.hash = "#/library/songs"; return true;`);
  await waitFor(
    page,
    `${songRow}?.dataset.contextTitle === ${JSON.stringify(title)}`,
  );
  await openRowMenu(page, songRow);
  await chooseRowItem(page, "play-now");
  await answerQueueQuestion(page, "Clear");
  const byMenu = await playing(page, title);
  await sleep(500);
  const chosenQueue = await queueNow(page);
  check(
    "Play now on a Library Songs row queues what a click on the row queues",
    rows &&
      byClick &&
      byMenu &&
      clicked.ids.length > 1 &&
      chosenQueue.index === clicked.index &&
      sameIds(chosenQueue.ids, clicked.ids),
    { title, clicked, chosenQueue },
  );

  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [{ autoplayStation: "ok" }]);
  const autoplayBefore = await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    const before = instance.autoplayEnabled === true;
    instance.autoplayEnabled = true;
    return before;`);
  await playFirstRow(page);
  await openQueueDrawer(page);
  const autoplayRow = `document.querySelectorAll(".queue-drawer .queue-autoplay-list .queue-row-shell")[1]`;
  const suggested = await waitFor(page, autoplayRow);
  mark = await transitionMark(page);
  const withAutoplay = await queueNow(page);
  const songId = await page.evaluate(
    `return ${autoplayRow}?.dataset.contextId;`,
  );
  const autoplayItems = await openRowMenu(page, autoplayRow);
  await chooseRowItem(page, "play-now");
  const picked = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track")?.dataset.contextId === ${JSON.stringify(songId)}`,
  );
  const inPlace = await queueNow(page);
  check(
    "Play now on an Autoplay row selects it in the queue",
    suggested &&
      picked &&
      !autoplayItems.includes("move-to-top") &&
      sameIds(
        inPlace.ids.slice(0, withAutoplay.ids.length),
        withAutoplay.ids,
      ) &&
      !(await rebuiltSince(page, mark)),
    { songId, withAutoplay, inPlace, autoplayItems },
  );
  await page.evaluate(`
    window.MusicKit.getInstance().autoplayEnabled = ${autoplayBefore};
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    location.hash = "#/home";
    return true;`);
  await fixtureCall(page, "configure", [{ autoplayStation: "refused" }]);
  await fixtureCall(page, "reset");
}

/* Preact keeps a row's listener on its button, and every render of the row
 * makes a new one, so the same function means the row was not rendered. */
const DRAWER_ROW_LISTENER = `(() => {
  const node = document.querySelectorAll(".queue-drawer .queue-list .queue-row")[1];
  for (const value of Object.values(node ?? {})) {
    if (!value || typeof value !== "object") continue;
    const found = Object.entries(value).find(([key, item]) => /click/i.test(key) && typeof item === "function");
    if (found) return found[1];
  }
  return null;
})()`;

const toolsOpacity = (page, index) =>
  page.evaluate(
    `return getComputedStyle(${UPCOMING_SHELL(index)}.querySelector(".queue-row-tools")).opacity;`,
  );

/** Fires one drag event, on a row's shell or its list item. */
const drag = (page, type, expression, outside = false) =>
  page.evaluate(`
    const node = ${expression};
    node?.dispatchEvent(new DragEvent(${JSON.stringify(type)}, {
      bubbles: true,
      cancelable: true,
      dataTransfer: new DataTransfer(),
      relatedTarget: ${outside} ? document.body : null,
    }));
    return true;`);

const DROP_MARKS = `[...document.querySelectorAll(".queue-drawer .queue-list .queue-row-shell")].flatMap((node, index) =>
  node.classList.contains("is-drop-above") ? ["above " + index] : node.classList.contains("is-drop-below") ? ["below " + index] : [])`;

const marksAre = (page, expected) =>
  waitFor(
    page,
    `JSON.stringify(${DROP_MARKS}) === ${JSON.stringify(JSON.stringify(expected))}`,
    3000,
  );

/**
 * A row's title, tools and drag target. Failure modes: the tools squeeze the
 * title; they never appear for the pointer or the keyboard; a drag shows no
 * landing place, the wrong edge, or leaves the line behind; a volume drag
 * renders every row again.
 */
async function checkRowTools(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await playFirstRow(page);
  // The Play clears its pending state once its history and queue updates land.
  const settled = await waitFor(
    page,
    `!document.querySelector('.library-detail-actions button[aria-busy="true"]')`,
  );
  const opened = await showDrawerRows(page, 6);
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: 2,
    y: 2,
  });
  await page.evaluate("document.activeElement?.blur(); return true;");

  const titleWidth = await page.evaluate(
    `return ${UPCOMING_SHELL(2)}.querySelector(".queue-copy").getBoundingClientRect().width;`,
  );
  const idle = await toolsOpacity(page, 2);
  const point = await page.evaluate(`
    const box = ${UPCOMING_SHELL(2)}.getBoundingClientRect();
    return { x: box.left + 40, y: box.top + box.height / 2 };`);
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    ...point,
  });
  const hovered = await toolsOpacity(page, 2);
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x: 2,
    y: 2,
  });
  await page.evaluate(
    `${UPCOMING_SHELL(2)}.querySelector(".queue-row").focus(); return true;`,
  );
  for (const type of ["keyDown", "keyUp"]) {
    await page.send("Input.dispatchKeyEvent", {
      type,
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
    });
  }
  const tabbed = await toolsOpacity(page, 2);
  const onTool = await page.evaluate(
    `return Boolean(document.activeElement?.closest(".queue-row-tools"));`,
  );
  check(
    "a queue row keeps its title wide and shows its tools on hover and focus",
    settled &&
      opened &&
      titleWidth >= 180 &&
      idle === "0" &&
      hovered === "1" &&
      tabbed === "1" &&
      onTool,
    { settled, titleWidth, idle, hovered, tabbed, onTool },
  );
  await page.evaluate("document.activeElement?.blur(); return true;");

  const item = (index) => `${UPCOMING_SHELL(index)}.closest("li")`;
  await drag(page, "dragstart", UPCOMING_SHELL(1));
  await drag(page, "dragover", item(3));
  const below = await marksAre(page, ["below 3"]);
  const line = await page.evaluate(
    `return getComputedStyle(${UPCOMING_SHELL(3)}, "::after").height;`,
  );
  await drag(page, "dragover", item(1));
  const onItself = await marksAre(page, []);
  await drag(page, "dragover", item(3));
  await drag(page, "dragleave", item(3), true);
  const leftRow = await marksAre(page, []);
  await drag(page, "dragend", UPCOMING_SHELL(1));
  await drag(page, "dragstart", UPCOMING_SHELL(4));
  await drag(page, "dragover", item(2));
  const above = await marksAre(page, ["above 2"]);
  await drag(page, "dragend", UPCOMING_SHELL(4));
  const cleared = await marksAre(page, []);
  check(
    "a dragged queue row shows where it will land, and the line goes with it",
    below && line === "2px" && onItself && leftRow && above && cleared,
    { below, line, onItself, leftRow, above, cleared },
  );

  const found = await page.evaluate(
    `window.__ARLET_E2E_ROW__ = ${DRAWER_ROW_LISTENER}; return Boolean(window.__ARLET_E2E_ROW__);`,
  );
  const volume = await page.evaluate(
    `return Number(document.querySelector('.player-bar input[aria-label="Volume"]').value);`,
  );
  const setVolume = (value) =>
    page.evaluate(`
      const input = document.querySelector('.player-bar input[aria-label="Volume"]');
      input.value = String(${value});
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;`);
  for (const value of [0.2, 0.35, 0.5, 0.65]) {
    await setVolume(value);
    await sleep(60);
  }
  // Past the delay before the dragged level is saved.
  await sleep(1500);
  const heldStill = await page.evaluate(
    `return ${DRAWER_ROW_LISTENER} === window.__ARLET_E2E_ROW__;`,
  );
  // The probe does see a render when the rows change.
  await page.evaluate(
    `await window.MusicKit.getInstance().skipToNextItem(); return true;`,
  );
  const rendered = await waitFor(
    page,
    `${DRAWER_ROW_LISTENER} !== window.__ARLET_E2E_ROW__`,
    3000,
  );
  check(
    "a volume drag does not render the Playing Next rows again",
    found && heldStill && rendered,
    { found, heldStill, rendered },
  );
  await setVolume(volume);
  await page.evaluate(`
    delete window.__ARLET_E2E_ROW__;
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    return true;`);
  await fixtureCall(page, "reset");
}

/** Failure mode: a row for a song that cannot play is not marked as such. */
async function checkUnplayableRows(page, check, dataDir) {
  const file = path.join(dataDir, "playback-session.json");
  try {
    await fixtureCall(page, "reset");
    // A save still waiting on its delay must not overwrite the seeded file.
    await sleep(1500);
    const item = (id, title, extra) => ({
      id,
      title,
      artistName: "Fixture Artist",
      resourceType: "library-songs",
      durationMs: 180_000,
      ...extra,
    });
    fs.writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        items: [
          item("song-a", "Track A"),
          item("song-c", "Track C", { playable: false }),
          item("song-e", "Track E"),
        ],
        index: 0,
        positionSeconds: 0,
        savedAt: Date.now() - 60_000,
      }),
    );
    await page.send("Page.reload", { ignoreCache: true });
    const restored = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__ && window.MusicKit?.getInstance?.()?.isAuthorized === true && ${PLAYER_TITLE} === "Track A"`,
      30_000,
    );
    const opened = restored && (await showDrawerRows(page, 3));
    const drawer = await page.evaluate(
      `return [...document.querySelectorAll(".queue-drawer .queue-row-shell")].map((node) => node.getAttribute("data-context-playable"));`,
    );
    await page.evaluate(`
      document.querySelector('button[aria-label="Close Playing Next"]')?.click();
      document.querySelector(".player-artwork-button")?.click();
      return true;`);
    await waitFor(
      page,
      `document.querySelectorAll(".now-playing-queue button").length === 2`,
    );
    const upNext = await page.evaluate(
      `return [...document.querySelectorAll(".now-playing-queue > li")].map((node) => node.getAttribute("data-context-playable"));`,
    );
    check(
      "queue and Playing Next rows of a song that cannot play are marked",
      opened &&
        JSON.stringify(drawer) === JSON.stringify([null, "false", null]) &&
        JSON.stringify(upNext) === JSON.stringify(["false", null]),
      { restored, drawer, upNext },
    );
  } finally {
    await page.evaluate(`
      document.querySelector('.now-playing button[aria-label="Close Now Playing"]')?.click();
      return true;`);
    await leaveNoParkedQueue(page);
  }
}

const CLEAR_BUTTON = `document.querySelector('button[aria-label="Clear Playing Next"]')`;
const RELEASE_DELAY_MS = 60_000;

const toastsOf = (page) =>
  page.evaluate(
    `return [...document.querySelectorAll(".action-toast-message")].map((node) => node.textContent ?? "");`,
  );

const dismissToasts = (page) =>
  page.evaluate(`
    for (const button of document.querySelectorAll('.action-toast button[aria-label="Dismiss"]')) {
      button.click();
    }
    return true;
  `);

const editFailed = (toasts) =>
  toasts.some((text) => /changed|reloaded|unavailable|queue/iu.test(text));

const clickClear = (page) =>
  page.evaluate(`
    const button = ${CLEAR_BUTTON};
    if (!button || button.disabled) return false;
    button.click();
    return true;
  `);

/** Plays playlist-1 from its first row. */
async function playFirstRow(page) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await page.evaluate(
    `location.hash = "#/playlist/${PLAYLIST_ID}"; return true;`,
  );
  await waitFor(
    page,
    `document.querySelector(".library-detail-hero") && document.querySelectorAll(".library-track-row").length >= 6 && document.querySelector(".library-track-row")?.textContent.includes("Track A")`,
  );
  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[0]?.click();
    return true;
  `);
  return waitFor(
    page,
    `${PLAYER_TITLE} === "Track A" && ${PLAY_LABEL} === "Pause"`,
  );
}

/**
 * Failure modes: Move down on the last user song swaps it into the Autoplay
 * section, or Move up pulls a song out of it; a native Clear keeps the upcoming
 * user songs, drops the Autoplay songs, or reports an edit that worked as failed.
 */
async function checkAutoplayEdits(page, check) {
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [
    { autoplayStation: "ok", nativeQueueEdit: true },
  ]);
  const autoplayBefore = await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    const before = instance.autoplayEnabled === true;
    instance.autoplayEnabled = true;
    return before;
  `);
  const playing = await playFirstRow(page);
  await openQueueDrawer(page);
  const autoplayShown = await waitFor(
    page,
    `document.querySelectorAll(".queue-autoplay-list > li").length > 0 && ${DRAWER_ROWS}.length === 6`,
  );
  const disabledAt = (index, action) =>
    page.evaluate(
      `return document.querySelectorAll(".queue-drawer .queue-list > li")[${index}]?.querySelector('[data-queue-action="${action}"]')?.disabled ?? null;`,
    );
  const lastDown = await disabledAt(5, "down");
  const beforeLastDown = await disabledAt(4, "down");
  check(
    "Move down is disabled on the last user song before the Autoplay songs",
    playing && autoplayShown && lastDown === true && beforeLastDown === false,
    { playing, autoplayShown, lastDown, beforeLastDown },
  );

  // A user song after the Autoplay songs, which only a queue splice can make.
  await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    const moved = instance.queue.splice(1, 1);
    instance.queue.splice(instance.queueItems.length, 0, moved);
    return true;
  `);
  const movedRow = await waitFor(
    page,
    `Number(document.querySelectorAll(".queue-drawer .queue-list > li")[5]?.querySelector(".queue-row-shell")?.getAttribute("data-context-queue-index")) > 5`,
  );
  const afterAutoplayUp = await disabledAt(5, "up");
  check(
    "Move up is disabled on a song that follows an upcoming Autoplay song",
    movedRow && afterAutoplayUp === true,
    { movedRow, afterAutoplayUp },
  );

  await dismissToasts(page);
  await page.evaluate(
    `document.querySelector('button[aria-label="Next song"]')?.click(); return true;`,
  );
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.index === 1`,
  );
  const before = await snapshotOf(page);
  const autoplayIds = new Set(before.queue.autoplay.ids);
  const expected = ids(before).filter(
    (id, index) => index <= before.queue.index || autoplayIds.has(id),
  );
  const mark = before.transitions.length;
  const clicked = await clickClear(page);
  const cleared = await waitFor(
    page,
    `JSON.stringify(window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id)) === ${JSON.stringify(JSON.stringify(expected))}`,
  );
  await sleep(500);
  const after = await snapshotOf(page);
  const toasts = await toastsOf(page);
  check(
    "a native Clear keeps history, the current song and Autoplay songs without an error",
    clicked &&
      cleared &&
      autoplayIds.size > 0 &&
      after.queue.index === before.queue.index &&
      after.queue.autoplay.ids.length === autoplayIds.size &&
      !after.transitions.slice(mark).some((item) => item.type === "setQueue") &&
      !editFailed(toasts),
    { expected, ids: ids(after), toasts },
  );
  await page.evaluate(
    `window.MusicKit.getInstance().autoplayEnabled = ${autoplayBefore}; return true;`,
  );
  await fixtureCall(page, "configure", [
    { autoplayStation: "refused", nativeQueueEdit: true },
  ]);
}

/**
 * Failure mode: Clear on a queue handed off after a pause reports success and
 * removes nothing, so Play brings the upcoming songs back.
 */
async function checkClearAfterHandoff(page, check) {
  await fixtureCall(page, "reset");
  const playing = await playFirstRow(page);
  const mark = (await snapshotOf(page)).transitions.length;
  await page.evaluate(`
    const native = window.setTimeout;
    window.__ARLET_QUEUE_EDIT_SET_TIMEOUT__ = native;
    window.setTimeout = (callback, delay, ...rest) =>
      native(callback, delay === ${RELEASE_DELAY_MS} ? 50 : delay, ...rest);
    document.querySelector(".play-button")?.click();
    return true;
  `);
  const handedOff = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${mark}).some((item) => item.type === "stop")`,
  );
  await page.evaluate(`
    window.setTimeout = window.__ARLET_QUEUE_EDIT_SET_TIMEOUT__;
    delete window.__ARLET_QUEUE_EDIT_SET_TIMEOUT__;
    return true;
  `);
  await dismissToasts(page);
  const opened = await showDrawerRows(page, 6);
  const clicked = await clickClear(page);
  const cleared = await waitFor(page, `${DRAWER_ROWS}.length === 1`);
  const resumeMark = (await snapshotOf(page)).transitions.length;
  await page.evaluate(
    `document.querySelector(".play-button")?.click(); return true;`,
  );
  const resumed = await waitFor(page, rebuildSettled(resumeMark));
  const after = await snapshotOf(page);
  const toasts = await toastsOf(page);
  check(
    "Clear on a handed-off queue removes the upcoming songs for good",
    playing &&
      handedOff &&
      opened &&
      clicked &&
      cleared &&
      resumed &&
      sameIds(ids(after), ["song-a"]) &&
      !editFailed(toasts),
    { handedOff, cleared, ids: ids(after), toasts },
  );
}

/** Failure mode: Clear on a queue restored at start-up leaves it as it was. */
async function checkClearOnRestoredQueue(page, check, dataDir) {
  await fixtureCall(page, "reset");
  // A save still waiting on its delay must not overwrite the seeded file.
  await sleep(1500);
  const item = (id, title) => ({
    id,
    title,
    artistName: "Fixture Artist",
    resourceType: "library-songs",
    durationMs: 180_000,
  });
  fs.writeFileSync(
    path.join(dataDir, "playback-session.json"),
    JSON.stringify({
      schemaVersion: 1,
      items: [
        item("song-a", "Track A"),
        item("song-c", "Track C"),
        item("song-e", "Track E"),
      ],
      index: 1,
      positionSeconds: 0,
      savedAt: Date.now() - 60_000,
    }),
  );
  await page.send("Page.reload", { ignoreCache: true });
  const restored = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__ && window.MusicKit?.getInstance?.()?.isAuthorized === true && ${PLAYER_TITLE} === "Track C"`,
    30_000,
  );
  const opened = restored && (await showDrawerRows(page, 3));
  const clicked = opened && (await clickClear(page));
  const cleared =
    clicked && (await waitFor(page, `${DRAWER_ROWS}.length === 2`));
  await page.evaluate(
    `document.querySelector(".play-button")?.click(); return true;`,
  );
  const resumed = cleared && (await waitFor(page, rebuildSettled(0)));
  const after = await snapshotOf(page);
  check(
    "Clear on a queue restored at start-up drops the upcoming songs",
    restored &&
      opened &&
      cleared &&
      resumed &&
      sameIds(ids(after), ["song-c"]) &&
      !editFailed(await toastsOf(page)),
    { restored, cleared, ids: ids(after) },
  );
}

const REST_NOTE = `(document.querySelector(".queue-rest-note")?.textContent ?? "")`;

/**
 * Failure modes: Play later on a playlist still loading its songs puts the song
 * after the ones already queued, or ahead of pages that arrive afterwards.
 */
async function checkPlayLaterOnLongPlaylist(page, check) {
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [
    { delayPaths: ["playlist-big/tracks?offset="], delayMs: 1500 },
  ]);
  // The menu reads the playlist page by page; a visited detail page would hand
  // Play every song at once.
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await fixtureCall(page, "selectContext", [
    { id: "playlist-big", kind: "playlist", source: "library" },
  ]);
  await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`,
  );
  await page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="play-now"]')?.click(); return true;`,
  );
  await openQueueDrawer(page);
  // 16 less big-0001, which cannot stream, plus the first refill of 100.
  const firstRefill = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length === 115`,
    15_000,
  );
  await fixtureCall(page, "selectContext", ["song-e"]);
  await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-later"]:not(:disabled)')`,
  );
  await page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="play-later"]')?.click(); return true;`,
  );
  await sleep(300);
  const queuedEarly = ids(await snapshotOf(page)).includes("song-e");
  // 1,200 songs less the dropped one and the 115 queued, plus the added one.
  const pagesIn = await waitFor(
    page,
    `${REST_NOTE}.includes("1,085 more songs")`,
    20_000,
  );
  // Selecting near the end of the queue makes it add the next 100 songs.
  for (let round = 0; round < 14; round += 1) {
    const length = await page.evaluate(`
      const instance = window.MusicKit.getInstance();
      const length = instance.queueItems.length;
      await instance.changeToMediaAtIndex(length - 10);
      return length;
    `);
    if (length >= 1200) break;
    await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length > ${length}`,
    );
  }
  const drained = await snapshotOf(page);
  const order = ids(drained);
  check(
    "Play later on a long playlist adds the song after the whole playlist",
    firstRefill &&
      !queuedEarly &&
      pagesIn &&
      order.length === 1200 &&
      order.at(-1) === "song-e" &&
      order.at(-2) === "big-1199",
    {
      firstRefill,
      queuedEarly,
      pagesIn,
      total: order.length,
      end: order.slice(-3),
    },
  );
  await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);
  await fixtureCall(page, "reset");
  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    location.hash = "#/home";
    return true;
  `);
}
