#!/usr/bin/env node

import {
  answerQueueQuestion,
  openQueueDrawer,
  sleep,
  waitFor as pollFor,
} from "./e2e-helpers.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const PLAYLIST_ID = "playlist-1";
const ALBUM_ID = "album-1";
const SECOND_PLAYLIST_PAGE =
  "/v1/me/library/playlists/playlist-1/tracks?offset=4";

/**
 * Waits until the playlist's second page was requested and the play it
 * belongs to finished (no control is busy), instead of a fixed delay that
 * passes vacuously when the request is slow.
 */
async function waitForPlaylistLoadSettled(page, requestsBefore) {
  return waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests
        .slice(${requestsBefore})
        .some((request) => String(request.path).includes(${JSON.stringify(SECOND_PLAYLIST_PAGE)})) &&
      !document.querySelector('[aria-busy="true"]')`,
  );
}

const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 100);

/** Play from the playlist's right-click menu, which fetches its pages. */
async function playFromPlaylistMenu(page) {
  await page.evaluate(`
    await window.__ARLET_E2E_MUSIC__.selectContext({ id: "${PLAYLIST_ID}", kind: "playlist", source: "library" });
    return true;
  `);
  await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`,
  );
  await page.evaluate(`
    document.querySelector('.context-menu [data-menu-item="play-now"]')?.click();
    return true;
  `);
}

function ids(snapshot) {
  return snapshot.queue?.items?.map((item) => item.id) ?? [];
}

function currentIndex(snapshot) {
  return snapshot.queue?.index ?? -1;
}

const PLAYER_TITLE =
  'document.querySelector(".player-bar .player-track-copy strong")?.textContent';
/** Track A and Track C sit before the clicked row (playlist row 4) in playlist order. */
const BEFORE_CLICKED_ROW_IDS = new Set(["song-a", "song-c"]);

const sameIds = (actual, expected) =>
  JSON.stringify(actual ?? []) === JSON.stringify(expected);
/** The same songs in any order: MusicKit's shuffled queue holds the same IDs. */
const sameSet = (actual, expected) =>
  sameIds([...(actual ?? [])].sort(), [...expected].sort());

const snapshotOf = (page) =>
  page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();");

/** setQueue transitions in a snapshot, from a transition index on. */
const setQueuesIn = (snapshot, from = 0) =>
  snapshot.transitions.slice(from).filter((item) => item.type === "setQueue");

const lastPlay = (snapshot) =>
  snapshot.transitions.filter((item) => item.type === "play").at(-1);

/** Presses a transport button and waits for MusicKit's queue index to move. */
async function stepQueue(page, label) {
  const from = (await snapshotOf(page)).queue.index;
  await page.evaluate(
    `document.querySelector('button[aria-label="${label}"]')?.click(); return true;`,
  );
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.index !== ${from}`,
  );
  return snapshotOf(page);
}

const TOASTS = `[...document.querySelectorAll(".action-toast-message")].map((node) => node.textContent ?? "")`;

const dismissToasts = (page) =>
  page.evaluate(`
    for (const button of document.querySelectorAll('.action-toast button[aria-label="Dismiss"]')) {
      button.click();
    }
    return true;
  `);

const secondPageAsked = (snapshot, since) =>
  snapshot.requests
    .slice(since)
    .some((request) => String(request.path).includes(SECOND_PLAYLIST_PAGE));

const QUEUED = `${FIXTURE}.snapshot().queue.items.length`;
const REST_NOTE = `(document.querySelector(".queue-rest-note")?.textContent ?? "")`;
const PLAY_LATER_CALLS = `window.__ARLET_PLAY_LATER_CALLS__`;

/** Plays the big playlist from its first row, with the drawer open. */
async function playBigPlaylist(page) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await page.evaluate(
    `location.hash = "#/playlist/playlist-big"; return true;`,
  );
  await waitFor(
    page,
    `document.querySelector(".library-track-row")?.textContent.includes("Big Track 0")`,
    15_000,
  );
  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[0]?.click();
    return true;
  `);
  await openQueueDrawer(page);
  return waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "play")`,
    15_000,
  );
}

const bigId = (number) => `big-${String(number).padStart(4, "0")}`;

/** playlist-big in order, as MusicKit holds it: big-0001 cannot stream. */
const inBigOrder = (queued) =>
  sameIds(
    queued,
    Array.from({ length: queued.length + 1 }, (_, number) =>
      bigId(number),
    ).filter((id) => id !== bigId(1)),
  );

/** Jumps near the end of the loaded songs, for a refill each time, to `id`. */
async function playUpTo(page, id) {
  for (let round = 0; round < 12; round += 1) {
    const { at, length } = await page.evaluate(`
      const instance = window.MusicKit.getInstance();
      const ids = instance.queueItems.map((item) => item.id);
      const at = ids.indexOf("${id}");
      await instance.changeToMediaAtIndex(at < 0 ? Math.max(0, ids.length - 20) : at);
      return { at, length: ids.length };
    `);
    if (at >= 0) {
      return waitFor(page, `${FIXTURE}.snapshot().queue.activeId === "${id}"`);
    }
    if (!(await waitFor(page, `${QUEUED} > ${length}`, 5_000))) return false;
  }
  return false;
}

/** Picks an item from a song's or collection's right-click menu. */
async function pickFromMenu(page, target, item) {
  await page.evaluate(`
    await ${FIXTURE}.selectContext(${JSON.stringify(target)});
    return true;
  `);
  const button = `document.querySelector('.context-menu [data-menu-item="${item}"]:not(:disabled)')`;
  const ready = await waitFor(page, button);
  await page.evaluate(`${button}?.click(); return true;`);
  return ready;
}

const BIG_PLAYLIST_TARGET = {
  id: "playlist-big",
  kind: "playlist",
  source: "library",
};

/**
 * Failure mode: clicking a queue row makes the queue refill while the selection
 * is still in flight, and the older queue is then written over the refill, which
 * cuts the rest of the playlist.
 */
async function checkRowClickDuringRefill(page, check) {
  await page.evaluate(`${FIXTURE}.reset(); return true;`);
  const started = await playBigPlaylist(page);
  // MusicKit drops big-0001, which cannot stream, so each count is one short.
  const filled = await waitFor(
    page,
    `${QUEUED} === 115 && ${REST_NOTE}.includes("1,084 more songs")`,
    20_000,
  );
  // Row 80 leaves 35 songs after it, under the refill threshold.
  const clicked = await waitFor(
    page,
    `(() => {
      const row = document.querySelector('.queue-drawer .queue-row-shell[data-context-queue-index="80"] .queue-row');
      if (row) {
        row.click();
        return true;
      }
      const scroller = document.querySelector(".queue-drawer .queue-scroll");
      const height = document.querySelector(".queue-drawer .queue-list > li:not([aria-hidden])")?.getBoundingClientRect().height;
      const list = document.querySelector(".queue-drawer .queue-list");
      // History sits above the list in the same scroller.
      if (scroller && list && height) {
        scroller.scrollTop +=
          list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + 76 * height;
      }
      return false;
    })()`,
  );
  const refilled = await waitFor(
    page,
    `${FIXTURE}.snapshot().queue.index === 80 && ${QUEUED} === 215`,
  );
  await stepQueue(page, "Next song");
  await sleep(500);
  const after = await snapshotOf(page);
  const note = await page.evaluate(`return ${REST_NOTE};`);
  check(
    "a queue row click keeps the songs a refill added during the selection",
    started &&
      filled &&
      clicked &&
      refilled &&
      ids(after).length === 215 &&
      ids(after).at(-1) === "big-0215" &&
      note.includes("984 more songs"),
    { filled, clicked, refilled, queued: ids(after).length, note },
  );
}

/**
 * Failure modes: a refill that fails once throws its 100 songs away; one that
 * keeps failing is retried without end.
 */
async function checkRefillRetry(page, check) {
  // One failed refill is two calls: by song details, then by ID.
  for (const [rejected, label] of [
    [2, "a failed refill keeps its songs and adds them on the retry"],
    [8, "a refill that keeps failing gives up on its songs after four tries"],
  ]) {
    await page.evaluate(`
      ${FIXTURE}.reset();
      ${FIXTURE}.configure({ rejectPlayLater: ${rejected} });
      return true;
    `);
    const started = await playBigPlaylist(page);
    const gaveUp = rejected === 8;
    const settled = await waitFor(
      page,
      gaveUp
        ? `${QUEUED} === 15 && ${REST_NOTE}.includes("1,084 more songs")`
        : `${QUEUED} === 115`,
      30_000,
    );
    if (gaveUp) await stepQueue(page, "Next song");
    const next = await waitFor(page, `${QUEUED} === 115`);
    const after = await snapshotOf(page);
    // After giving up, the next refill starts 100 songs further on.
    const firstAdded = gaveUp ? "big-0116" : "big-0016";
    check(label, started && settled && next && ids(after)[15] === firstAdded, {
      settled,
      next,
      queued: ids(after).length,
      added: ids(after)[15],
    });
    await page.evaluate(
      `${FIXTURE}.configure({ rejectPlayLater: 0 }); return true;`,
    );
  }
}

/**
 * Failure mode: a refill that never settles blocks the refills of every later
 * Play, which then stops after its first songs.
 */
async function checkStuckRefill(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    const instance = window.MusicKit.getInstance();
    const original = instance.playLater;
    window.__ARLET_PLAY_LATER_ORIGINAL__ = original;
    ${PLAY_LATER_CALLS} = 0;
    instance.playLater = function (options) {
      ${PLAY_LATER_CALLS} += 1;
      if (${PLAY_LATER_CALLS} === 1) return new Promise(() => {});
      return original.call(this, options);
    };
    return true;
  `);
  const first = await playBigPlaylist(page);
  const stuck = await waitFor(page, `${PLAY_LATER_CALLS} === 1`);
  const mark = (await snapshotOf(page)).transitions.length;
  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[5]?.click();
    return true;
  `);
  const second = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.slice(${mark}).some((item) => item.type === "setQueue") && ${QUEUED} === 116`,
    15_000,
  );
  await page.evaluate(`
    window.MusicKit.getInstance().playLater = window.__ARLET_PLAY_LATER_ORIGINAL__;
    delete window.__ARLET_PLAY_LATER_ORIGINAL__;
    delete ${PLAY_LATER_CALLS};
    return true;
  `);
  const after = await snapshotOf(page);
  check(
    "a refill that never settles does not block the next Play's refills",
    first && stuck && second && ids(after)[0] === "big-0005",
    { stuck, second, queued: ids(after).length, first: ids(after)[0] },
  );
}

/**
 * Failure modes: with the last loaded song playing, Clear has no loaded rows to
 * remove while the rest waits for a failed refill's retry; it must still drop
 * the rest and its unplayed songs so nothing arrives, even after Shuffle on.
 */
async function checkClearDropsRetryingRest(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${FIXTURE}.configure({ rejectPlayLater: 2 });
    return true;
  `);
  const started = await playBigPlaylist(page);
  const rejected = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.filter((item) => item.type === "playLaterRejected").length >= 2`,
    15_000,
  );
  const before = await snapshotOf(page);
  const beforeRest = await page.evaluate(`return ${REST_NOTE};`);
  const mark = before.transitions.length;
  const clearAttempt = await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    await instance.changeToMediaAtIndex(instance.queueItems.length - 1);
    const button = document.querySelector('button[aria-label="Clear Playing Next"]');
    if (!button) return { cleared: false, activeId: null };
    // Clear is disabled while only waiting rest songs remain; invoke its handler for this path.
    button.disabled = false;
    button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    return {
      cleared: true,
      activeId: instance.queueItems[instance.currentPlaybackQueueItemIndex]?.id ?? null,
    };
  `);
  const restGone = await waitFor(
    page,
    `document.querySelector(".queue-rest-note") === null`,
    1200,
  );
  await sleep(2300);
  const after = await snapshotOf(page);
  const afterIds = ids(after);
  const expectedIds = [
    "big-0000",
    ...Array.from({ length: 14 }, (_, index) => bigId(index + 2)),
  ];
  const late = after.transitions
    .slice(mark)
    .filter((item) => item.type === "playLater");
  const quiet =
    after.queue.activeId === "big-0015" &&
    sameSet(afterIds, expectedIds) &&
    late.length === 0;
  const shuffleClicked = await page.evaluate(`
    const button = document.querySelector('button[aria-label="Toggle shuffle"]');
    if (!button || button.disabled) return false;
    button.click();
    return true;
  `);
  const shufflePressed = await waitFor(
    page,
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "true" && ${FIXTURE}.snapshot().modes.shuffle === true`,
    5000,
  );
  await sleep(400);
  const shuffled = await snapshotOf(page);
  const shuffledIds = ids(shuffled);
  const lateAfterShuffle = shuffled.transitions
    .slice(mark)
    .filter((item) => item.type === "playLater");
  const restStillGone = await page.evaluate(
    `return document.querySelector(".queue-rest-note") === null;`,
  );
  check(
    "Clear at the last loaded song drops a failed refill's rest and Shuffle on adds none of it",
    started &&
      rejected &&
      before.queue.items.length === 15 &&
      before.queue.activeId === "big-0000" &&
      beforeRest.includes("1,184 more songs") &&
      clearAttempt.cleared &&
      clearAttempt.activeId === "big-0015" &&
      restGone &&
      quiet &&
      shuffleClicked &&
      shufflePressed &&
      restStillGone &&
      sameSet(shuffledIds, expectedIds) &&
      lateAfterShuffle.length === 0,
    {
      started,
      rejected,
      beforeIds: ids(before),
      beforeRest,
      clearAttempt,
      restGone,
      quiet,
      late: late.map((item) => item.ids),
      shuffledIds,
      expectedIds,
      lateAfterShuffle: lateAfterShuffle.map((item) => item.ids),
    },
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Toggle shuffle"][aria-pressed="true"]')?.click();
    return true;
  `);
  await waitFor(page, `${FIXTURE}.snapshot().modes.shuffle === false`, 5000);
  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    ${FIXTURE}.reset();
    return true;
  `);
}

/**
 * Failure mode: a refill chunk that contains a repeated song sends the whole
 * slice, MusicKit keeps one copy of the repeat, and the rest sends the rows
 * after it again. Every playlist row must end up queued exactly once.
 */
async function checkRefillRepeatedChunk(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${FIXTURE}.configure({ bigPlaylistDuplicate: { from: 20, to: 30 } });
    location.hash = "#/home";
    return true;
  `);
  await page.evaluate(
    `location.hash = "#/playlist/playlist-big"; return true;`,
  );
  const listed = await waitFor(
    page,
    `document.querySelector(".library-track-row")?.textContent.includes("Big Track 0")`,
    15_000,
  );
  await page.evaluate(
    `document.querySelectorAll(".library-track-row")[0]?.click(); return true;`,
  );
  const started = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "play")`,
    15_000,
  );
  await openQueueDrawer(page);
  const restCount = `(() => {
    const note = document.querySelector(".queue-rest-note")?.textContent ?? "";
    const match = /([0-9,]+) more songs?/.exec(note);
    return match ? Number(match[1].replace(/,/g, "")) : 0;
  })()`;
  const initialRest = await waitFor(page, `${restCount} > 0`, 15_000);
  await sleep(300);
  let queuedState = await page.evaluate(
    `return { length: window.MusicKit.getInstance().queueItems.length, rest: ${restCount} };`,
  );
  let rounds = 0;
  while (rounds < 30 && (queuedState.rest > 0 || queuedState.length < 1199)) {
    await page.evaluate(`
      const instance = window.MusicKit.getInstance();
      const length = instance.queueItems.length;
      if (length > 0) await instance.changeToMediaAtIndex(Math.max(0, length - 10));
      return true;
    `);
    await waitFor(
      page,
      `(() => {
        const length = window.MusicKit.getInstance().queueItems.length;
        return length > ${queuedState.length} || ${restCount} < ${queuedState.rest};
      })()`,
      5000,
    );
    await sleep(100);
    queuedState = await page.evaluate(
      `return { length: window.MusicKit.getInstance().queueItems.length, rest: ${restCount} };`,
    );
    rounds += 1;
  }
  const queued = ids(await snapshotOf(page));
  const expected = Array.from({ length: 1200 }, (_, index) =>
    index === 30 ? "big-0020" : bigId(index),
  ).filter((id) => id !== "big-0001");
  const counts = {};
  for (const id of queued) counts[id] = (counts[id] ?? 0) + 1;
  const wrongCounts = Object.entries(counts)
    .filter(([id, count]) => count !== (id === "big-0020" ? 2 : 1))
    .map(([id, count]) => ({ id, count }));
  check(
    "a repeated song inside one refill chunk queues every row once with no doubles",
    listed &&
      started &&
      initialRest &&
      sameIds(queued, expected) &&
      wrongCounts.length === 0,
    {
      rounds,
      length: queued.length,
      expectedLength: expected.length,
      rest: queuedState.rest,
      duplicated: wrongCounts,
      aroundRepeat: queued.slice(14, 36),
    },
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    ${FIXTURE}.reset();
    return true;
  `);
}

/**
 * Failure mode: with Shuffle turned on while pages are loading, later pages join
 * the end of the rest in order, so their songs cannot come up early.
 */
async function checkShuffleBeforeLaterPages(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${FIXTURE}.configure({ delayPaths: ["playlist-big/tracks?offset="], delayMs: 2000 });
    return true;
  `);
  try {
    // The menu reads the playlist page by page; a visited detail page would
    // hand Play every song at once.
    await page.evaluate(`
      location.hash = "#/home";
      await ${FIXTURE}.selectContext({ id: "playlist-big", kind: "playlist", source: "library" });
      return true;
    `);
    await waitFor(
      page,
      `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`,
    );
    await page.evaluate(
      `document.querySelector('.context-menu [data-menu-item="play-now"]')?.click(); return true;`,
    );
    await openQueueDrawer(page);
    const started = await waitFor(
      page,
      `${QUEUED} === 115 && ${FIXTURE}.snapshot().transitions.some((item) => item.type === "play")`,
      15_000,
    );
    await page.evaluate(
      `document.querySelector('button[aria-label="Toggle shuffle"]')?.click(); return true;`,
    );
    // Shuffle queues the whole first page; 900 songs arrive later.
    const pagesIn = await waitFor(
      page,
      `${QUEUED} === 299 && ${REST_NOTE}.includes("900 more songs")`,
      20_000,
    );
    const mark = (await snapshotOf(page)).transitions.length;
    // Leaves 19 songs after the chosen one, under the refill threshold.
    await page.evaluate(`
      const instance = window.MusicKit.getInstance();
      await instance.changeToMediaAtIndex(instance.queueItems.length - 20);
      return true;
    `);
    const refilled = await waitFor(page, `${QUEUED} === 399`);
    const added = (await snapshotOf(page)).transitions
      .slice(mark)
      .filter((item) => item.type === "playLater")
      .flatMap((item) => item.ids);
    // Pages three and four: two thirds of the 900 waiting songs.
    const fromLaterPages = added.filter((id) => id >= "big-0600").length;
    check(
      "Shuffle mixes songs from pages that arrive later into the songs still waiting",
      started && pagesIn && refilled && fromLaterPages > 20,
      { started, pagesIn, refilled, added: added.length, fromLaterPages },
    );
  } finally {
    await page.evaluate(`
      document.querySelector('button[aria-label="Toggle shuffle"][aria-pressed="true"]')?.click();
      ${FIXTURE}.configure({ delayPaths: [], delayMs: 800 });
      return true;
    `);
  }
}

/**
 * Failure modes: a Play that MusicKit rejects leaves the app showing the new
 * list, or drops the songs of the old one that were still to be added.
 */
async function checkFailedPlayKeepsQueue(page, check) {
  await page.evaluate(`${FIXTURE}.reset(); return true;`);
  const started = await playBigPlaylist(page);
  const filled = await waitFor(
    page,
    `${QUEUED} === 115 && ${REST_NOTE}.includes("1,084 more songs")`,
    20_000,
  );
  const shown = `({ title: ${PLAYER_TITLE}, note: ${REST_NOTE} })`;
  const before = await page.evaluate(`return ${shown};`);
  const beforeQueue = ids(await snapshotOf(page));
  await dismissToasts(page);
  try {
    await page.evaluate(`
      ${FIXTURE}.configure({ rejectSetQueue: true });
      document.querySelectorAll(".library-track-row")[5]?.click();
      return true;
    `);
    const failed = await waitFor(
      page,
      `${TOASTS}.some((text) => text.includes("Fixture queue setup failed"))`,
    );
    await sleep(500);
    const after = await page.evaluate(`return ${shown};`);
    const afterQueue = ids(await snapshotOf(page));
    check(
      "a rejected Play keeps the song, queue and songs still to be added",
      started &&
        filled &&
        failed &&
        after.title === before.title &&
        after.note === before.note &&
        sameIds(afterQueue, beforeQueue),
      { started, filled, failed, before, after, queued: afterQueue.length },
    );
    await page.evaluate(
      `${FIXTURE}.configure({ rejectSetQueue: false }); return true;`,
    );
    const reached = await playUpTo(page, bigId(350));
    const queued = ids(await snapshotOf(page));
    check(
      "after a rejected Play the old playlist plays on past its loaded songs",
      failed && reached && inBigOrder(queued),
      { failed, reached, queued: queued.length },
    );
  } finally {
    await page.evaluate(
      `${FIXTURE}.configure({ rejectSetQueue: false }); return true;`,
    );
    await dismissToasts(page);
  }
}

/**
 * Failure mode: a later page that arrives while a Play that then fails is being
 * set up is dropped, with every page after it.
 */
async function checkPagesDuringFailedPlay(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${FIXTURE}.configure({ delayPaths: ["playlist-big/tracks?offset="], delayMs: 3000 });
    location.hash = "#/home";
    return true;
  `);
  await dismissToasts(page);
  try {
    const mark = (await snapshotOf(page)).requests.length;
    await pickFromMenu(page, BIG_PLAYLIST_TARGET, "play-now");
    await openQueueDrawer(page);
    const filled = await waitFor(
      page,
      `${QUEUED} === 115 && ${REST_NOTE}.includes("184 more songs")`,
      15_000,
    );
    await page.evaluate(
      `${FIXTURE}.configure({ holdSetQueue: true, rejectSetQueue: true }); return true;`,
    );
    await pickFromMenu(page, "song-e", "play-now");
    const arrived = await waitFor(
      page,
      `${FIXTURE}.snapshot().queueEdit.setQueueHeld === 1 &&
        ${FIXTURE}.snapshot().requests.slice(${mark}).some((request) =>
          String(request.path).includes("playlist-big/tracks?offset=300") && request.completedAt)`,
    );
    await sleep(500);
    await page.evaluate(`
      ${FIXTURE}.configure({ holdSetQueue: false });
      ${FIXTURE}.releaseSetQueue();
      return true;
    `);
    const failed = await waitFor(
      page,
      `${TOASTS}.some((text) => text.includes("Fixture queue setup failed"))`,
    );
    await page.evaluate(
      `${FIXTURE}.configure({ rejectSetQueue: false }); return true;`,
    );
    const counted = await waitFor(
      page,
      `${REST_NOTE}.includes("1,084 more songs")`,
      20_000,
    );
    const reached = await playUpTo(page, bigId(350));
    const queued = ids(await snapshotOf(page));
    check(
      "pages that arrive during a rejected Play stay with the old playlist, in order",
      filled && arrived && failed && counted && reached && inBigOrder(queued),
      { filled, arrived, failed, counted, reached, queued: queued.length },
    );
  } finally {
    await page.evaluate(`
      ${FIXTURE}.configure({ delayPaths: [], delayMs: 800, holdSetQueue: false, rejectSetQueue: false });
      ${FIXTURE}.releaseSetQueue();
      return true;
    `);
    await dismissToasts(page);
  }
}

/**
 * Failure mode: a station MusicKit rejects leaves the old playlist's count on
 * screen with none of its songs behind it.
 */
async function checkFailedStationKeepsQueue(page, check) {
  await page.evaluate(`${FIXTURE}.reset(); return true;`);
  const started = await playBigPlaylist(page);
  const filled = await waitFor(
    page,
    `${QUEUED} === 115 && ${REST_NOTE}.includes("1,084 more songs")`,
    20_000,
  );
  await dismissToasts(page);
  try {
    await page.evaluate(
      `${FIXTURE}.configure({ rejectSetQueue: true }); return true;`,
    );
    await pickFromMenu(page, "nav-multi", "start-station");
    const failed = await waitFor(
      page,
      `${TOASTS}.some((text) => text.includes("Fixture queue setup failed"))`,
    );
    await sleep(500);
    const note = await page.evaluate(`return ${REST_NOTE};`);
    await page.evaluate(
      `${FIXTURE}.configure({ rejectSetQueue: false }); return true;`,
    );
    const reached = await playUpTo(page, bigId(350));
    const queued = ids(await snapshotOf(page));
    check(
      "a rejected station keeps the songs still to be added",
      started &&
        filled &&
        failed &&
        note.includes("1,084 more songs") &&
        reached &&
        inBigOrder(queued),
      { started, filled, failed, note, reached, queued: queued.length },
    );
  } finally {
    await page.evaluate(
      `${FIXTURE}.configure({ rejectSetQueue: false }); return true;`,
    );
    await dismissToasts(page);
  }
}

/**
 * Failure mode: MusicKit takes a new queue but cannot start it, and only its
 * first songs stay: the rest and the later pages are never added.
 */
async function checkRefusedStartKeepsPlaylist(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${FIXTURE}.configure({ rejectPlay: true });
    location.hash = "#/home";
    return true;
  `);
  await dismissToasts(page);
  try {
    await pickFromMenu(page, BIG_PLAYLIST_TARGET, "play-now");
    await openQueueDrawer(page);
    const failed = await waitFor(
      page,
      `${TOASTS}.some((text) => text.includes("Fixture play rejected"))`,
      15_000,
    );
    const kept = await waitFor(
      page,
      `${QUEUED} === 115 && ${REST_NOTE}.includes("1,084 more songs")`,
      20_000,
    );
    await page.evaluate(`
      ${FIXTURE}.configure({ rejectPlay: false });
      document.querySelector('.play-button[aria-label="Play"]')?.click();
      return true;
    `);
    const played = await waitFor(
      page,
      `${FIXTURE}.snapshot().transitions.some((item) => item.type === "play")`,
    );
    const reached = await playUpTo(page, bigId(350));
    const queued = ids(await snapshotOf(page));
    check(
      "a playlist MusicKit could not start keeps all its songs for the next Play",
      failed && kept && played && reached && inBigOrder(queued),
      { failed, kept, played, reached, queued: queued.length },
    );
  } finally {
    await page.evaluate(
      `${FIXTURE}.configure({ rejectPlay: false }); return true;`,
    );
    await dismissToasts(page);
  }
}

const PLAYER_BUTTON = (label) =>
  `document.querySelector('.player-bar button[aria-label="${label}"]')`;

const toastWith = (page, text) =>
  waitFor(
    page,
    `${TOASTS}.some((node) => node.includes(${JSON.stringify(text)}))`,
  );

/**
 * Failure modes: MusicKit resolves a resume or a Next that failed, so nothing
 * is said; or a failure without text shows MusicKit's reason code.
 */
async function checkHiddenStartFailures(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    location.hash = "#/album/album-1";
    return true;
  `);
  await dismissToasts(page);
  await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album" && document.querySelector(".library-track-row")`,
  );
  try {
    await page.evaluate(`
      document.querySelector(".library-track-row")?.click();
      return true;
    `);
    await waitFor(page, `${PLAYER_BUTTON("Pause")}`);
    await sleep(400);
    await page.evaluate(`${PLAYER_BUTTON("Pause")}?.click(); return true;`);
    await waitFor(page, `${PLAYER_BUTTON("Play")}`);
    await sleep(400);
    await page.evaluate(`
      ${FIXTURE}.configure({ rejectPlay: "DEVICE_LIMIT" });
      ${PLAYER_BUTTON("Play")}?.click();
      return true;
    `);
    const said = await toastWith(page, "another device");
    await page.evaluate(
      `${FIXTURE}.configure({ rejectPlay: false }); return true;`,
    );
    await sleep(400);
    await page.evaluate(`${PLAYER_BUTTON("Play")}?.click(); return true;`);
    const resumed = await waitFor(page, `${PLAYER_BUTTON("Pause")}`);
    check(
      "a resume MusicKit hides the failure of says why, and Play works again",
      said && resumed,
      { said, resumed, toasts: await page.evaluate(`return ${TOASTS};`) },
    );

    await dismissToasts(page);
    await sleep(400);
    await page.evaluate(`
      ${FIXTURE}.configure({ rejectSkip: "NETWORK_ERROR" });
      ${PLAYER_BUTTON("Next song")}?.click();
      return true;
    `);
    const skipSaid = await toastWith(page, "Fixture skip rejected");
    check("a Next that MusicKit cannot start says why", skipSaid, {
      toasts: await page.evaluate(`return ${TOASTS};`),
    });

    await dismissToasts(page);
    await sleep(400);
    await page.evaluate(`
      ${FIXTURE}.configure({
        rejectSkip: false,
        rejectPlay: "SERVER_ERROR",
        rejectWithoutText: true,
      });
      document.querySelectorAll(".library-track-row")[1]?.click();
      return true;
    `);
    const sentence = await toastWith(page, "couldn't start playback");
    const shown = await page.evaluate(`return [
      ...${TOASTS},
      document.querySelector(".player-error")?.getAttribute("title") ?? "",
      document.querySelector(".player-error")?.textContent ?? "",
    ];`);
    check(
      "a failed Play shows a sentence, never MusicKit's reason code",
      sentence && !shown.some((text) => /[A-Z]+_[A-Z]+/.test(text)),
      { shown },
    );
  } finally {
    await page.evaluate(`
      ${FIXTURE}.configure({
        rejectPlay: false,
        rejectSkip: false,
        rejectWithoutText: false,
      });
      return true;
    `);
    await dismissToasts(page);
  }
}

/** Plays one song, then adds all of playlist-big from its menu. */
async function addBigPlaylist(page, item) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    location.hash = "#/home";
    return true;
  `);
  await dismissToasts(page);
  await pickFromMenu(page, "song-e", "play-now");
  const playing = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((entry) => entry.type === "play") && ${QUEUED} === 1`,
  );
  await openQueueDrawer(page);
  await pickFromMenu(page, BIG_PLAYLIST_TARGET, item);
  // The first 500 songs of the list, less the one that cannot stream.
  const added = await waitFor(page, `${QUEUED} === 500`, 30_000);
  return playing && added;
}

/**
 * Failure modes: adding more songs than one insert takes loses the others
 * without a word.
 */
async function checkLargeCollectionInsert(page, check) {
  const later = await addBigPlaylist(page, "play-later-collection");
  const counted = await waitFor(
    page,
    `${REST_NOTE}.includes("700 more songs")`,
  );
  const reached = await playUpTo(page, bigId(750));
  const queued = ids(await snapshotOf(page));
  check(
    "Play later adds every song of a very large playlist, in order",
    later &&
      counted &&
      reached &&
      queued[0] === "song-e" &&
      inBigOrder(queued.slice(1)),
    { later, counted, reached, queued: queued.length },
  );

  const next = await addBigPlaylist(page, "play-next-collection");
  const noticed = await waitFor(
    page,
    `${TOASTS}.includes("Added the first 500 of 1,200 songs.")`,
  );
  const note = await page.evaluate(`return ${REST_NOTE};`);
  check(
    "Play next says how much of a very large playlist it added",
    next && noticed && note === "",
    { next, noticed, note, toasts: await page.evaluate(`return ${TOASTS};`) },
  );
  await dismissToasts(page);
}

/**
 * Failure mode: MusicKit drops the last song of the first batch without saying
 * so, the rest is anchored on it, and no refill is ever added.
 */
async function checkDroppedAnchor(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${FIXTURE}.configure({ unplayableIds: ["big-0015"] });
    return true;
  `);
  try {
    const started = await playBigPlaylist(page);
    const filled = await waitFor(page, `${QUEUED} === 114`, 20_000);
    const note = await page.evaluate(`return ${REST_NOTE};`);
    check(
      "the playlist still refills when MusicKit drops the first batch's last song",
      started && filled && note.includes("1,084 more songs"),
      { started, filled, note },
    );
  } finally {
    await page.evaluate(
      `${FIXTURE}.configure({ unplayableIds: [] }); return true;`,
    );
  }
}

/** Opens Settings > Explicit content and selects Auto or Clean. */
async function chooseExplicit(page, value) {
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  const selector = `.settings-layout select[aria-label="Explicit content"]`;
  const ready = await waitFor(
    page,
    `Boolean(document.querySelector('.settings-layout select[aria-label="Explicit content"]'))`,
    10_000,
  );
  if (!ready) return false;
  await page.evaluate(`
    const select = document.querySelector(${JSON.stringify(selector)});
    if (!select) return false;
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;`);
  return waitFor(
    page,
    `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(value)}`,
  );
}

/** Starts an album Play and answers Clear to drop any waiting hand-added songs. */
async function clearAddedWithAlbum(page) {
  await page.evaluate(`location.hash = "#/album/album-1"; return true;`);
  const ready = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 4`,
    10_000,
  );
  if (!ready) return false;
  await page.evaluate(
    `document.querySelectorAll(".library-track-row")[0]?.click(); return true;`,
  );
  const answered = await answerQueueQuestion(page, "Clear");
  const playing = await waitFor(page, `${PLAYER_TITLE} === "Album Track A"`);
  return answered && playing;
}

/** A failed later page is retried until it loads, or reported once. */
async function checkLaterPageRetry(page, check) {
  await page.evaluate(
    `location.hash = "#/playlist/playlist-big"; return true;`,
  );
  await waitFor(
    page,
    `document.querySelector(".library-track-row")?.textContent.includes("Big Track 0")`,
    15_000,
  );
  for (const [times, label, expectLoaded] of [
    [
      2,
      "a later playlist page that fails twice is retried until the rest loads",
      true,
    ],
    [20, "a later playlist page that keeps failing shows one notice", false],
  ]) {
    await page.evaluate(`
      ${FIXTURE}.reset();
      location.hash = "#/home";
      return true;`);
    await page.evaluate(`
      ${FIXTURE}.configure({
        failPaths: [{ path: "playlist-big/tracks?offset=300", status: 500, times: ${times} }],
      });
      return true;`);
    await dismissToasts(page);
    await page.evaluate(
      `location.hash = "#/playlist/playlist-big"; return true;`,
    );
    await waitFor(
      page,
      `document.querySelector(".library-track-row")?.textContent.includes("Big Track 0")`,
      15_000,
    );
    await page.evaluate(
      `document.querySelectorAll(".library-track-row")[0]?.click(); return true;`,
    );
    await openQueueDrawer(page);
    const loaded = expectLoaded
      ? await waitFor(
          page,
          `${QUEUED} === 115 && ${REST_NOTE}.includes("1,084 more songs")`,
          30_000,
        )
      : await waitFor(
          page,
          `${TOASTS}.some((text) => text.includes("The rest of the playlist couldn't be loaded."))`,
          35_000,
        );
    await sleep(300);
    const toasts = await page.evaluate(`return ${TOASTS};`);
    const rest = await page.evaluate(`return ${REST_NOTE};`);
    const notices = toasts.filter((text) =>
      text.includes("couldn't be loaded"),
    );
    check(
      label,
      expectLoaded
        ? loaded && notices.length === 0
        : loaded && notices.length === 1 && rest.includes("184 more songs"),
      { loaded, rest, notices },
    );
    await page.evaluate(`
      ${FIXTURE}.configure({ failPaths: [] });
      document.querySelector('button[aria-label="Close Playing Next"]')?.click();
      return true;`);
  }
  await page.evaluate(
    `${FIXTURE}.reset(); location.hash = "#/home"; return true;`,
  );
}

/** A stuck refill does not block Shuffle on a new Play, or Next with Clean on. */
async function checkStuckRefillControls(page, check) {
  const installHang = `
    const instance = window.MusicKit.getInstance();
    const original = instance.playLater;
    window.__ARLET_PLAY_LATER_ORIGINAL__ = original;
    ${PLAY_LATER_CALLS} = 0;
    instance.playLater = function (options) {
      ${PLAY_LATER_CALLS} += 1;
      if (${PLAY_LATER_CALLS} === 1) return new Promise(() => {});
      return original.call(this, options);
    };`;
  const restoreHang = `
    if (window.__ARLET_PLAY_LATER_ORIGINAL__) {
      window.MusicKit.getInstance().playLater = window.__ARLET_PLAY_LATER_ORIGINAL__;
      delete window.__ARLET_PLAY_LATER_ORIGINAL__;
    }
    delete ${PLAY_LATER_CALLS};`;
  // Shuffle pressed while the first refill hangs, then a new Play and Shuffle again.
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${installHang}
    return true;`);
  try {
    const first = await playBigPlaylist(page);
    const stuck = await waitFor(page, `${PLAY_LATER_CALLS} === 1`);
    await page.evaluate(
      `document.querySelector('button[aria-label="Toggle shuffle"]')?.click(); return true;`,
    );
    await sleep(300);
    const mark = (await snapshotOf(page)).transitions.length;
    await page.evaluate(
      `document.querySelectorAll(".library-track-row")[5]?.click(); return true;`,
    );
    const second = await waitFor(
      page,
      `${FIXTURE}.snapshot().transitions.slice(${mark}).some((item) => item.type === "setQueue") && ${FIXTURE}.snapshot().queue.activeId === "big-0005"`,
      15_000,
    );
    const shuffleMark = (await snapshotOf(page)).transitions.length;
    await page.evaluate(
      `document.querySelector('button[aria-label="Toggle shuffle"]')?.click(); return true;`,
    );
    const toggled = await waitFor(
      page,
      `${FIXTURE}.snapshot().transitions.slice(${shuffleMark}).some((item) => item.type === "shuffleMode")`,
      15_000,
    );
    const after = await snapshotOf(page);
    check(
      "a stuck refill does not block Shuffle after a new Play",
      first &&
        stuck &&
        second &&
        toggled &&
        after.queue.activeId === "big-0005",
      { stuck, second, toggled, active: after.queue.activeId },
    );
  } finally {
    await page.evaluate(`
      ${restoreHang}
      const button = document.querySelector('button[aria-label="Toggle shuffle"]');
      if (button?.getAttribute("aria-pressed") === "true") button.click();
      return true;`);
    await sleep(300);
  }

  // Clean on, then Next while the first refill hangs.
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${installHang}
    return true;`);
  try {
    await page.evaluate(`
      ${FIXTURE}.configure({
        cleanSongIds: ["song-a", "song-duplicate", "song-c", "song-e", "song-f"],
      });
      location.hash = "#/playlist/playlist-1";
      return true;`);
    await waitFor(
      page,
      `document.querySelectorAll(".library-track-row").length >= 4`,
    );
    await dismissToasts(page);
    await page.evaluate(
      `document.querySelectorAll(".library-track-row")[0]?.click(); return true;`,
    );
    const stuck = await waitFor(page, `${PLAY_LATER_CALLS} === 1`, 15_000);
    const clean = await chooseExplicit(page, "clean");
    await sleep(500);
    const before = await snapshotOf(page);
    const at = before.transitions.length;
    await page.evaluate(
      `document.querySelector('button[aria-label="Next song"]')?.click(); return true;`,
    );
    const moved = await waitFor(
      page,
      `${FIXTURE}.snapshot().transitions.slice(${at}).some((item) => item.type === "next" || item.type === "selectIndex" || item.type === "selectStop") && ${FIXTURE}.snapshot().queue.activeId !== ${JSON.stringify(before.queue.activeId)}`,
      20_000,
    );
    const after = await snapshotOf(page);
    check(
      "a stuck refill does not block Next with Clean on",
      stuck && clean && moved && after.queue.activeId !== before.queue.activeId,
      {
        stuck,
        clean,
        moved,
        before: before.queue.activeId,
        after: after.queue.activeId,
      },
    );
  } finally {
    await page.evaluate(`${restoreHang} return true;`);
    await chooseExplicit(page, "auto");
    await page.evaluate(
      `${FIXTURE}.reset(); location.hash = "#/home"; return true;`,
    );
  }
}

/** Play later pressed while later pages load waits behind them. */
async function checkPlayLaterWhilePagesLoad(page, check) {
  await page.evaluate(`
    ${FIXTURE}.reset();
    ${FIXTURE}.configure({
      tenThousandPlaylist: true,
      delayPaths: ["playlist-10000/tracks?offset=100&limit"],
      delayMs: 4000,
    });
    location.hash = "#/playlist/playlist-10000";
    return true;`);
  await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 4`,
    15_000,
  );
  await dismissToasts(page);
  await page.evaluate(
    `document.querySelectorAll(".library-track-row")[0]?.click(); return true;`,
  );
  await openQueueDrawer(page);
  const loaded = await waitFor(page, `${QUEUED} === 100`, 15_000);
  const added = await pickFromMenu(page, "song-e", "play-later");
  await sleep(300);
  const earlyIds = ids(await snapshotOf(page));
  const queuedEarly = earlyIds.includes("song-e");
  const pagesIn = await waitFor(
    page,
    `${REST_NOTE}.includes("9,901 more songs")`,
    25_000,
  );
  const mark = (await snapshotOf(page)).transitions.length;
  await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    await instance.changeToMediaAtIndex(instance.queueItems.length - 10);
    return true;`);
  const refilled = await waitFor(page, `${QUEUED} === 200`, 15_000);
  const addedIds = (await snapshotOf(page)).transitions
    .slice(mark)
    .filter((item) => item.type === "playLater")
    .flatMap((item) => item.ids);
  const restAfter = await page.evaluate(`return ${REST_NOTE};`);
  const scheduled = await clearAddedWithAlbum(page);
  await page.evaluate(`
    ${FIXTURE}.configure({
      tenThousandPlaylist: false,
      delayPaths: [],
      delayMs: 800,
    });
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    return true;`);
  check(
    "Play later while later pages are loading waits behind them",
    loaded &&
      added &&
      !queuedEarly &&
      pagesIn &&
      refilled &&
      addedIds.length === 100 &&
      !addedIds.includes("song-e") &&
      addedIds[0] === "tenk-00100" &&
      restAfter.includes("9,801 more songs") &&
      scheduled,
    {
      loaded,
      added,
      queuedEarly,
      pagesIn,
      refilled,
      firstAdded: addedIds[0] ?? null,
      addedCount: addedIds.length,
      restAfter,
      scheduled,
    },
  );
  await page.evaluate(`${FIXTURE}.reset(); return true;`);
}

/** Exercises the real detail rows and player against the injected MusicKit fixture. */
export async function runPlaylistPlayback({ page, check }) {
  await page.evaluate(`
    const fixture = window.__ARLET_E2E_MUSIC__;
    fixture.reset();
    location.hash = "#/playlist/${PLAYLIST_ID}";
    return true;
  `);

  const playlistRowsReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 4`,
  );
  check("playlist detail renders its first page", playlistRowsReady);
  if (!playlistRowsReady) return;

  await page.evaluate(`
    const shuffle = document.querySelector('button[aria-label="Toggle shuffle"]');
    const repeat = document.querySelector('button[aria-label="Repeat off"]');
    shuffle?.click();
    repeat?.click();
    return true;
  `);
  const modesApplied = await waitFor(
    page,
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "true" && document.querySelector('button[aria-label="Repeat all"]')`,
  );
  const modesReady = await page.evaluate(`
    return {
      shuffle: document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed"),
      repeat: Boolean(document.querySelector('button[aria-label="Repeat all"]')),
    };
  `);
  check(
    "shuffle and repeat are enabled before collection playback",
    modesApplied && modesReady.shuffle === "true" && modesReady.repeat,
    modesReady,
  );

  const clicked = await page.evaluate(`
    const rows = [...document.querySelectorAll(".library-track-row")];
    rows[3]?.click();
    return { count: rows.length, selectedLabel: rows[3]?.getAttribute("aria-label") };
  `);
  const playlistStarted = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Duplicate Occurrence"`,
  );
  // The repeated song's other copy joins from the rest after setQueue.
  const playlistFilled = await waitFor(
    page,
    `${FIXTURE}.snapshot().queue.items.length === 6`,
  );
  const playlistSnapshot = await snapshotOf(page);
  const expectedPlaylistIds = [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ];
  // The batch avoids a repeated ID: MusicKit would keep only one copy of it.
  const shuffleRequestIds = [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-e",
    "song-f",
  ];
  // Once shuffle turns off, MusicKit keeps the last of the repeated copies.
  const keptPlaylistIds = [
    "song-a",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ];
  // Arlet's request: the unique playlist songs in playlist order, started at
  // the clicked song, with shuffle on. MusicKit's order is checked separately:
  // with shuffle on it reshuffles on setQueue.
  const playlistRequest = setQueuesIn(playlistSnapshot)[0];
  const playlistPlay = lastPlay(playlistSnapshot);
  check(
    "middle playlist occurrence keeps the full paginated queue and selects that duplicate",
    playlistStarted &&
      playlistFilled &&
      clicked.count >= 4 &&
      sameIds(playlistRequest?.ids, shuffleRequestIds) &&
      playlistRequest?.ids?.[playlistRequest?.options?.startWith] ===
        "song-duplicate" &&
      playlistRequest?.shuffle === true &&
      sameSet(ids(playlistSnapshot), expectedPlaylistIds) &&
      playlistSnapshot.queue?.activeId === "song-duplicate" &&
      playlistPlay?.id === "song-duplicate" &&
      playlistPlay?.index === currentIndex(playlistSnapshot),
    {
      clicked,
      playlistFilled,
      request: playlistRequest,
      queue: playlistSnapshot.queue,
      transitions: playlistSnapshot.transitions,
      requests: playlistSnapshot.requests,
    },
  );
  // The chosen occurrence's index in MusicKit's shuffled queue.
  const anchorIndex = currentIndex(playlistSnapshot);

  await openQueueDrawer(page);
  const drawerReady = await waitFor(
    page,
    `document.querySelectorAll(".queue-drawer .queue-list li").length === ${expectedPlaylistIds.length}`,
  );
  const drawerSnapshot = await snapshotOf(page);
  const drawer = await page.evaluate(`
    const list = document.querySelector(".queue-drawer .queue-list");
    const rows = [...(list?.querySelectorAll("li") ?? [])];
    const active = list?.querySelector('[aria-current="true"]');
    return {
      count: rows.length,
      activeIndex: active ? rows.indexOf(active.closest("li")) : -1,
      rowIds: rows.map((row) => row.querySelector("[data-context-id]")?.getAttribute("data-context-id") ?? null),
      titles: rows.map((row) => row.querySelector(".queue-copy strong")?.textContent),
    };
  `);
  check(
    "Playing Next shows all playlist occurrences in MusicKit's shuffled order with the selected occurrence active",
    drawerReady &&
      drawer.count === expectedPlaylistIds.length &&
      drawer.activeIndex === currentIndex(drawerSnapshot) &&
      sameIds(drawer.rowIds, ids(drawerSnapshot)) &&
      sameIds(
        drawer.titles,
        drawerSnapshot.queue.items.map((item) => item.title),
      ) &&
      drawer.titles.filter((title) => title === "Duplicate Occurrence")
        .length === 2,
    drawer,
  );

  const beforeQueueSelect = await snapshotOf(page);
  const thirdTitle = beforeQueueSelect.queue.items[2]?.title;
  await page.evaluate(`
    document.querySelector(".queue-drawer .queue-list li:nth-child(3) .queue-row")?.click();
    return true;
  `);
  const queueSelected = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${beforeQueueSelect.transitions.length}).some((item) => item.type === "selectIndex" && item.index === 2)`,
  );
  const afterQueueSelect = await snapshotOf(page);
  const queueSelectTransitions = afterQueueSelect.transitions.slice(
    beforeQueueSelect.transitions.length,
  );
  const queueSelectedTitle = await page.evaluate(
    `return ${PLAYER_TITLE} ?? null;`,
  );
  check(
    "clicking Playing Next row 3 of 6 keeps the queue and selects that index",
    queueSelected &&
      queueSelectedTitle === thirdTitle &&
      sameIds(ids(afterQueueSelect), ids(beforeQueueSelect)) &&
      currentIndex(afterQueueSelect) === 2 &&
      queueSelectTransitions.every((item) => item.type !== "setQueue") &&
      queueSelectTransitions.some(
        (item) => item.type === "selectIndex" && item.index === 2,
      ),
    { queue: afterQueueSelect.queue, transitions: queueSelectTransitions },
  );
  // Restore the clicked occurrence (the song the Play started at), so the
  // shuffle checks below start from it. Drawer rows are in queue order.
  await page.evaluate(`
    document.querySelector(".queue-drawer .queue-list li:nth-child(${anchorIndex + 1}) .queue-row")?.click();
    return true;
  `);
  const restored = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.index === ${anchorIndex} && document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Duplicate Occurrence"`,
  );

  // With shuffle on, Next walks MusicKit's shuffled queue in order. Walk until
  // it reaches a playlist occurrence before the clicked row (Track A or Track
  // C, both queued after the chosen occurrence), then Previous returns to it.
  const repeatAllMode = await page.evaluate(
    "return window.MusicKit.PlayerRepeatMode.all;",
  );
  const walkStart = await snapshotOf(page);
  let walkEnd = walkStart;
  let forward = 0;
  while (
    forward < walkStart.queue.items.length - 1 &&
    !BEFORE_CLICKED_ROW_IDS.has(walkEnd.queue.activeId)
  ) {
    walkEnd = await stepQueue(page, "Next song");
    forward += 1;
  }
  const reachedBeforeRow = BEFORE_CLICKED_ROW_IDS.has(walkEnd.queue.activeId);
  let backEnd = walkEnd;
  for (let step = 0; step < forward; step += 1) {
    backEnd = await stepQueue(page, "Previous song");
  }
  check(
    "shuffle can advance to a playlist occurrence before the clicked row and return",
    restored &&
      reachedBeforeRow &&
      forward > 0 &&
      sameIds(ids(walkEnd), ids(walkStart)) &&
      setQueuesIn(backEnd, walkStart.transitions.length).length === 0 &&
      currentIndex(backEnd) === anchorIndex &&
      backEnd.queue.activeId === "song-duplicate" &&
      sameIds(ids(backEnd), ids(walkStart)) &&
      backEnd.modes.shuffle === true &&
      backEnd.modes.repeat === repeatAllMode,
    {
      anchorIndex,
      forward,
      walkEnd: walkEnd.queue,
      backEnd: backEnd.queue,
      modes: backEnd.modes,
      transitions: backEnd.transitions.slice(walkStart.transitions.length),
    },
  );

  // Shuffle off: MusicKit unshuffles to playlist order and must keep the
  // clicked occurrence playing at its playlist position.
  const offStart = await snapshotOf(page);
  await page.evaluate(`
    document.querySelector('button[aria-label="Toggle shuffle"]')?.click();
    return true;
  `);
  const shuffleDisabled = await waitFor(
    page,
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "false"`,
  );
  const afterOff = await snapshotOf(page);
  const offNext = await stepQueue(page, "Next song");
  const offPrevious = await stepQueue(page, "Previous song");
  check(
    "shuffle off follows playlist order while preserving the clicked occurrence",
    shuffleDisabled &&
      sameIds(ids(afterOff), keptPlaylistIds) &&
      currentIndex(afterOff) === 2 &&
      afterOff.queue.activeId === "song-duplicate" &&
      offNext.queue.activeId === "song-e" &&
      currentIndex(offNext) === 3 &&
      currentIndex(offPrevious) === 2,
    {
      before: offStart.queue,
      afterOff: afterOff.queue,
      next: offNext.queue,
      previous: offPrevious.queue,
      transitions: afterOff.transitions.slice(offStart.transitions.length),
    },
  );

  await page.evaluate(`
    document.querySelectorAll(".song-row-more")[2]?.click();
    return true;
  `);
  const rowMenuReady = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-now"]')`,
  );
  await page.evaluate(`
    document.querySelector('.context-menu [data-menu-item="play-now"]')?.click();
    return true;
  `);
  const rowContextPlayStarted = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track C"`,
  );
  const rowContextPlay = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  check(
    "track-row Play now keeps its playlist and occurrence context",
    rowMenuReady &&
      rowContextPlayStarted &&
      // MusicKit's queue starts at the chosen occurrence (row 3, Track C).
      JSON.stringify(ids(rowContextPlay)) ===
        JSON.stringify(expectedPlaylistIds.slice(2)) &&
      currentIndex(rowContextPlay) === 0,
    { queue: rowContextPlay.queue, transitions: rowContextPlay.transitions },
  );

  await page.evaluate(`
    document.querySelectorAll(".song-row-more")[1]?.click();
    return true;
  `);
  const nextMenuReady = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-next"]')`,
  );
  const nextMark = (await snapshotOf(page)).transitions.length;
  await page.evaluate(`
    document.querySelector('.context-menu [data-menu-item="play-next"]')?.click();
    return true;
  `);
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions
      .slice(${nextMark})
      .some((transition) => transition.type === "playNext")`,
  );
  const afterPlayNext = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const nextInsertion = afterPlayNext.transitions
    .filter((transition) => transition.type === "playNext")
    .at(-1);
  await page.evaluate(`
    document.querySelectorAll(".song-row-more")[1]?.click();
    return true;
  `);
  const laterMenuReady = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-later"]')`,
  );
  const laterMark = (await snapshotOf(page)).transitions.length;
  await page.evaluate(`
    document.querySelector('.context-menu [data-menu-item="play-later"]')?.click();
    return true;
  `);
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions
      .slice(${laterMark})
      .some((transition) => transition.type === "playLater")`,
  );
  const afterPlayLater = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const laterInsertion = afterPlayLater.transitions
    .filter((transition) => transition.type === "playLater")
    .at(-1);
  check(
    "Play next and Play later from a playlist row insert only its selected song",
    nextMenuReady &&
      laterMenuReady &&
      JSON.stringify(nextInsertion?.ids) ===
        JSON.stringify(["song-duplicate"]) &&
      JSON.stringify(laterInsertion?.ids) ===
        JSON.stringify(["song-duplicate"]),
    { nextInsertion, laterInsertion },
  );

  const workingQueue = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  // A fully loaded page plays from its own list; the playlist's menu Play
  // fetches the pages, which is the path these two checks cover.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ repeatPlaylistCursor: true });
    return true;
  `);
  await dismissToasts(page);
  await playFromPlaylistMenu(page);
  // The songs added above are still waiting, so these Plays ask first.
  const clearedForRepeated = await answerQueueQuestion(page);
  await waitForPlaylistLoadSettled(page, workingQueue.requests.length);
  const repeatedToast = await waitFor(
    page,
    `${TOASTS}.some((text) => text.includes("repeated playlist page"))`,
  );
  const afterRepeatedCursor = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  check(
    "repeated playlist cursor stops safely without replacing the current queue",
    clearedForRepeated &&
      secondPageAsked(afterRepeatedCursor, workingQueue.requests.length) &&
      repeatedToast &&
      JSON.stringify(ids(afterRepeatedCursor)) ===
        JSON.stringify(ids(workingQueue)) &&
      currentIndex(afterRepeatedCursor) === currentIndex(workingQueue) &&
      afterRepeatedCursor.transitions.filter((item) => item.type === "setQueue")
        .length ===
        workingQueue.transitions.filter((item) => item.type === "setQueue")
          .length,
    {
      before: workingQueue.queue,
      after: afterRepeatedCursor.queue,
      requests: afterRepeatedCursor.requests.slice(
        workingQueue.requests.length,
      ),
    },
  );

  const requestsBeforeFailure = afterRepeatedCursor.requests.length;
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({
      repeatPlaylistCursor: false,
      rejectPaths: [${JSON.stringify(SECOND_PLAYLIST_PAGE)}],
    });
    return true;
  `);
  await dismissToasts(page);
  await playFromPlaylistMenu(page);
  const clearedForFailure = await answerQueueQuestion(page);
  await waitForPlaylistLoadSettled(page, requestsBeforeFailure);
  const failureToast = await waitFor(page, `${TOASTS}.length > 0`);
  const afterPageFailure = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  check(
    "failed playlist page leaves the working queue intact",
    clearedForFailure &&
      secondPageAsked(afterPageFailure, requestsBeforeFailure) &&
      failureToast &&
      JSON.stringify(ids(afterPageFailure)) ===
        JSON.stringify(ids(workingQueue)) &&
      currentIndex(afterPageFailure) === currentIndex(workingQueue) &&
      afterPageFailure.transitions.filter((item) => item.type === "setQueue")
        .length ===
        workingQueue.transitions.filter((item) => item.type === "setQueue")
          .length,
    {
      before: workingQueue.queue,
      after: afterPageFailure.queue,
      requests: afterPageFailure.requests.slice(workingQueue.requests.length),
    },
  );

  await page.evaluate(`
    const fixture = window.__ARLET_E2E_MUSIC__;
    fixture.configure({ repeatPlaylistCursor: false, rejectPaths: [] });
    location.hash = "#/album/${ALBUM_ID}";
    return true;
  `);
  const albumRowsReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 2 && document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
  );
  check("album detail renders its first page", albumRowsReady);
  if (!albumRowsReady) return;

  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[1]?.click();
    return true;
  `);
  const clearedForAlbum = await answerQueueQuestion(page);
  const albumStarted = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Album Track B"`,
  );
  const albumSnapshot = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  check(
    "album detail row starts its selected track in the full paginated album queue",
    clearedForAlbum &&
      albumStarted &&
      JSON.stringify(ids(albumSnapshot)) ===
        JSON.stringify(["album-b", "album-c", "album-d"]) &&
      currentIndex(albumSnapshot) === 0,
    {
      queue: albumSnapshot.queue,
      transitions: albumSnapshot.transitions,
      requests: albumSnapshot.requests,
    },
  );

  await page.evaluate(`
    document.querySelector('button[aria-label="Repeat all"]')?.click();
    return true;
  `);
  const repeatOneReady = await waitFor(
    page,
    `document.querySelector('button[aria-label="Repeat one"]')`,
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Repeat one"]')?.click();
    return true;
  `);
  const repeatOffReady = await waitFor(
    page,
    `document.querySelector('button[aria-label="Repeat off"]')`,
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Next song"]')?.click();
    document.querySelector('button[aria-label="Next song"]')?.click();
    return true;
  `);
  const albumAtEnd = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Album Track D"`,
  );
  await page.evaluate(`
    await window.__ARLET_E2E_MUSIC__.finishCurrentTrack();
    return true;
  `);
  const repeatOffAtEnd = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  check(
    "repeat off stops at the last album occurrence after natural completion",
    repeatOneReady &&
      repeatOffReady &&
      albumAtEnd &&
      repeatOffAtEnd.transitions.some((item) => item.type === "finishEnd") &&
      currentIndex(repeatOffAtEnd) === 2,
    {
      queue: repeatOffAtEnd.queue,
      transitions: repeatOffAtEnd.transitions.slice(-4),
    },
  );

  await page.evaluate(`
    document.querySelector('button[aria-label="Repeat off"]')?.click();
    return true;
  `);
  const repeatAllReady = await waitFor(
    page,
    `document.querySelector('button[aria-label="Repeat all"]')`,
  );
  await page.evaluate(`
    await window.__ARLET_E2E_MUSIC__.finishCurrentTrack();
    return true;
  `);
  const repeatAllAtStart = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  // The album started at Track B. As in Apple Music, Repeat All goes on to
  // the album's first song, not back to the song the Play started at.
  check(
    "repeat all goes on to the album's first song after natural completion",
    repeatAllReady &&
      repeatAllAtStart.transitions.some((item) => item.type === "finishNext") &&
      repeatAllAtStart.queue?.activeId === "album-a",
    {
      queue: repeatAllAtStart.queue,
      transitions: repeatAllAtStart.transitions.slice(-3),
    },
  );
  const repeatAllIndex = currentIndex(repeatAllAtStart);

  await page.evaluate(`
    document.querySelector('button[aria-label="Repeat all"]')?.click();
    return true;
  `);
  const repeatOneReadyAgain = await waitFor(
    page,
    `document.querySelector('button[aria-label="Repeat one"]')`,
  );
  await page.evaluate(`
    await window.__ARLET_E2E_MUSIC__.finishCurrentTrack();
    return true;
  `);
  const repeatOneSnapshot = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  check(
    "repeat one retains the current occurrence after natural completion",
    repeatOneReadyAgain &&
      repeatOneSnapshot.transitions.some(
        (item) => item.type === "finishRepeatOne",
      ) &&
      currentIndex(repeatOneSnapshot) === repeatAllIndex &&
      repeatOneSnapshot.queue?.activeId === "album-a",
    {
      queue: repeatOneSnapshot.queue,
      transitions: repeatOneSnapshot.transitions.slice(-3),
    },
  );

  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ rejectPlay: true });
    document.querySelectorAll(".library-track-row")[0]?.click();
    return true;
  `);
  const badgeShown = await waitFor(
    page,
    `document.querySelector(".player-error")`,
  );
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ rejectPlay: false });
    document.querySelectorAll(".library-track-row")[1]?.click();
    return true;
  `);
  const badgeCleared = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Album Track B" && !document.querySelector(".player-error")`,
  );
  const badgeSnapshot = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  check(
    "a rejected play shows the error badge and the next good play clears it",
    badgeShown &&
      badgeCleared &&
      badgeSnapshot.transitions.some((item) => item.type === "playRejected") &&
      currentIndex(badgeSnapshot) === 0,
    {
      queue: badgeSnapshot.queue,
      transitions: badgeSnapshot.transitions.slice(-4),
    },
  );

  await page.evaluate(`
    location.hash = "#/library/songs";
    return true;
  `);
  const libraryRowReady = await waitFor(
    page,
    `document.querySelector('.song-row-shell[data-context-id="i.library-only"] > button')`,
  );
  await page.evaluate(`
    document.querySelector('.song-row-shell[data-context-id="i.library-only"] > button')?.click();
    return true;
  `);
  const libraryOnlyStarted = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Library Only Song"`,
  );
  const libraryOnlySnapshot = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const libraryOnlySet = libraryOnlySnapshot.transitions
    .filter((item) => item.type === "setQueue")
    .at(-1);
  check(
    "a library-only song is queued as a library song with its i. ID",
    libraryRowReady &&
      libraryOnlyStarted &&
      (() => {
        const item =
          libraryOnlySet?.options?.items?.[libraryOnlySet?.options?.startWith];
        return (
          item?.id === "i.library-only" &&
          item?.type === "library-songs" &&
          item?.attributes?.playParams?.isLibrary === true
        );
      })(),
    { setQueue: libraryOnlySet, queue: libraryOnlySnapshot.queue },
  );

  // The playlist gains a song at the top after its page was shown. Playback
  // reloads it, so the clicked row must still start the song it showed.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/home";
    return true;
  `);
  await page.evaluate(
    `location.hash = "#/playlist/${PLAYLIST_ID}"; return true;`,
  );
  const shiftedRowsReady = await waitFor(
    page,
    `[...document.querySelectorAll(".library-track-row")].some((row) => row.textContent.includes("Track C"))`,
  );
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ playlistPrepended: true });
    [...document.querySelectorAll(".library-track-row")]
      .find((row) => row.textContent.includes("Track C"))
      ?.click();
    return true;
  `);
  const shiftedStarted = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track C"`,
  );
  const shiftedSnapshot = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  // Reload the page so the cached copy no longer holds the extra song; later
  // scenarios click this playlist's rows by position.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ playlistPrepended: false });
    location.hash = "#/home";
    return true;
  `);
  await page.evaluate(
    `location.hash = "#/playlist/${PLAYLIST_ID}"; return true;`,
  );
  await waitFor(
    page,
    `document.querySelector(".library-track-row")?.textContent.includes("Track A")`,
  );
  check(
    "a playlist that changed after it was shown still plays the clicked song",
    shiftedRowsReady &&
      shiftedStarted &&
      ids(shiftedSnapshot)[currentIndex(shiftedSnapshot)] === "song-c",
    {
      shiftedRowsReady,
      nowPlaying: await page.evaluate(
        'return document.querySelector(".player-bar .player-track-copy strong")?.textContent ?? null;',
      ),
      queue: shiftedSnapshot.queue,
    },
  );

  // Library › Songs: the clicked song plays first and the list follows it.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/library/songs";
    return true;
  `);
  const songsReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-list .library-track-row").length >= 3`,
  );
  const listed = await page.evaluate(`
    return [...document.querySelectorAll(".library-track-list .library-track-row")]
      .map((row) => row.closest("[data-context-id]")?.getAttribute("data-context-id") ?? null);
  `);
  await page.evaluate(`
    document.querySelectorAll(".library-track-list .library-track-row")[1]?.click();
    return true;
  `);
  const songsQueued = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((item) => item.type === "setQueue")`,
  );
  const songsSet = (
    await page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();")
  ).transitions
    .filter((item) => item.type === "setQueue")
    .at(-1);
  check(
    "a song clicked in Library › Songs plays first, with the rest of the list after it",
    songsReady &&
      songsQueued &&
      listed.length >= 3 &&
      JSON.stringify(songsSet?.ids) === JSON.stringify(listed.slice(1)) &&
      songsSet?.options?.startWith === 0,
    { listed, setQueue: songsSet },
  );

  // A mid-playlist click starts MusicKit's queue at the clicked occurrence:
  // no songs before it, one selection there, one lookup's worth of songs.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/playlist/${PLAYLIST_ID}";
    return true;
  `);
  await waitFor(
    page,
    `document.querySelector(".library-detail-hero") && document.querySelector(".library-track-row")?.textContent.includes("Track A") && document.querySelectorAll(".library-track-row").length >= 6`,
  );
  // The song playing before the click is well past the restart point.
  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[0]?.click();
    return true;
  `);
  await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track A"`,
  );
  await page.evaluate(
    "window.__ARLET_E2E_MUSIC__.emitPlaybackTime(150); return true;",
  );
  const directMark = (
    await page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();")
  ).transitions.length;
  const directClickedAt = await page.evaluate(`
    const clickedAt = Date.now();
    document.querySelectorAll(".library-track-row")[3]?.click();
    return clickedAt;
  `);
  const directStarted = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${directMark}).some((item) => item.type === "play")`,
  );
  const direct = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const directSet = direct.transitions
    .slice(directMark)
    .find((item) => item.type === "setQueue");
  // The page already shows every song, so Play fetches no pages first.
  const refetched = direct.requests.filter(
    (request) =>
      request.startedAt >= directClickedAt &&
      String(request.path).includes("/playlists/playlist-1/tracks"),
  ).length;
  check(
    "Play on a playlist page starts from the songs on screen without fetching pages",
    directStarted && refetched === 0,
    { refetched },
  );
  const directSelections = direct.transitions
    .slice(directMark)
    .filter((item) => item.type === "selectIndex")
    .map((item) => item.index);
  check(
    "a mid-playlist click starts MusicKit's queue at that song with one selection",
    directStarted &&
      JSON.stringify(directSet?.ids) ===
        JSON.stringify(["song-duplicate", "song-e", "song-f"]) &&
      directSet?.options?.startWith === 0 &&
      directSet.ids.length <= 16 &&
      // Song details, not IDs: MusicKit skips its per-song lookup.
      directSet.shape?.includes("items") &&
      directSet.options?.items?.[0]?.attributes?.playParams?.id ===
        "song-duplicate" &&
      JSON.stringify(directSelections) === "[0]",
    { transitions: direct.transitions },
  );

  // Previous right away on that song steps back to the one before it in the
  // playlist (the old song's 2:30 must not count), which also proves the
  // second occurrence was the one chosen.
  const previousMark = direct.transitions.length;
  await page.evaluate(`
    document.querySelector('button[aria-label="Previous song"]')?.click();
    return true;
  `);
  const steppedBack = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track C"`,
  );
  const back = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const backSet = back.transitions
    .slice(previousMark)
    .find((item) => item.type === "setQueue");
  check(
    "Previous on the first queued song plays the song before it in the playlist",
    steppedBack &&
      backSet?.ids?.[0] === "song-c" &&
      backSet?.options?.startWith === 0,
    { transitions: back.transitions.slice(previousMark) },
  );

  // After the queue is replaced elsewhere, Previous restarts instead of
  // stepping back into the old playlist.
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    await music.setQueue({ songs: ["album-a"] });
    await music.play();
    return true;
  `);
  await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Album Track A"`,
  );
  const replacedMark = (
    await page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();")
  ).transitions.length;
  await page.evaluate(`
    document.querySelector('button[aria-label="Previous song"]')?.click();
    return true;
  `);
  await new Promise((resolve) => setTimeout(resolve, 800));
  const replaced = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  check(
    "Previous after the queue was replaced elsewhere does not return to the old playlist",
    !replaced.transitions
      .slice(replacedMark)
      .some((item) => item.type === "setQueue") &&
      (await page.evaluate(
        `return document.querySelector(".player-bar .player-track-copy strong")?.textContent;`,
      )) === "Album Track A",
    { transitions: replaced.transitions.slice(replacedMark) },
  );

  // MusicKit takes the song details but cannot start them: Arlet queues the
  // same songs by ID once and plays, with no error shown.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/home";
    return true;
  `);
  await page.evaluate(
    `location.hash = "#/playlist/${PLAYLIST_ID}"; return true;`,
  );
  await waitFor(
    page,
    `document.querySelector(".library-track-row")?.textContent.includes("Track A") && document.querySelectorAll(".library-track-row").length >= 6`,
  );
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ rejectPlayTimes: 1 });
    document.querySelectorAll(".library-track-row")[2]?.click();
    return true;
  `);
  const retried = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((item) => item.type === "play")`,
  );
  const retry = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const retryOrder = retry.transitions
    .filter((item) => ["setQueue", "playRejected", "play"].includes(item.type))
    .map((item) =>
      item.type === "setQueue"
        ? `setQueue:${item.shape?.includes("items") ? "details" : "ids"}`
        : item.type,
    );
  check(
    "a song MusicKit queued from details but could not start plays after one retry by ID",
    retried &&
      JSON.stringify(retryOrder.slice(0, 4)) ===
        JSON.stringify([
          "setQueue:details",
          "playRejected",
          "setQueue:ids",
          "play",
        ]) &&
      !(await page.evaluate(
        `return Boolean(document.querySelector(".player-error"));`,
      )),
    { retryOrder },
  );

  // The same retry when the song cannot be resolved by ID (removed from
  // Apple Music; MusicKit only finds out when it plays a details queue): it
  // is dropped, or retried by its library ID, and the Play still starts.
  const missingId = retry.transitions.find((item) => item.type === "setQueue")
    ?.ids?.[0];
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    window.__ARLET_E2E_MUSIC__.configure({
      detailsSkipLookup: true,
      unresolvedIds: [${JSON.stringify(String(missingId))}],
      rejectPlayTimes: 1,
    });
    document.querySelectorAll(".library-track-row")[2]?.click();
    return true;
  `);
  const unresolvedRetried = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((item) => item.type === "play")`,
  );
  const unresolved = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const unresolvedOrder = unresolved.transitions
    .filter((item) =>
      ["setQueue", "setQueueUnresolved", "playRejected", "play"].includes(
        item.type,
      ),
    )
    .map((item) =>
      item.type === "setQueue"
        ? `setQueue:${item.shape?.includes("items") ? "details" : "ids"}`
        : item.type,
    );
  const finalQueue = unresolved.transitions
    .filter((item) => item.type === "setQueue")
    .at(-1);
  check(
    "a details retry that hits an unresolvable song drops it and still plays",
    Boolean(missingId) &&
      unresolvedRetried &&
      JSON.stringify(unresolvedOrder) ===
        JSON.stringify([
          "setQueue:details",
          "playRejected",
          "setQueueUnresolved",
          "setQueue:ids",
          "play",
        ]) &&
      !finalQueue?.ids?.includes(String(missingId)) &&
      !(await page.evaluate(
        `return Boolean(document.querySelector(".player-error"));`,
      )),
    { missingId, unresolvedOrder, finalIds: finalQueue?.ids },
  );
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/home";
    return true;
  `);

  // Failure modes: playing the later copy of a duplicated song settles on the
  // earlier copy while only the first playlist page is loaded, so the queue
  // starts at the wrong occurrence and its next song is the early copy's.
  await page.evaluate(`
    const fixture = window.__ARLET_E2E_MUSIC__;
    fixture.reset();
    fixture.configure({
      bigPlaylistDuplicate: { from: 3, to: 550 },
      failNextLibraryPage: {
        path: "playlist-big/tracks?offset=600",
        once: true,
      },
    });
    location.hash = "#/playlist/playlist-big";
    return true;
  `);
  const bigPlaylistPartial = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.some((request) =>
        String(request.path).includes("playlists/playlist-big/tracks?offset=600") &&
        request.failedPage === true
      ) && (() => {
        const scroller = document.querySelector(".content-scroll");
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        const numbers = [...document.querySelectorAll(".library-row-number")];
        return numbers.at(-1)?.textContent?.trim() === "600";
      })()`,
    20_000,
  );
  const BIG_ROW_NUMBER = "551";
  const BIG_ROW_TITLE = "Big Track 550";
  const bigPlaylistRowVisible = await waitFor(
    page,
    `(() => {
      const target = ${JSON.stringify(BIG_ROW_NUMBER)};
      const row = [...document.querySelectorAll(".library-row-number")]
        .find((node) => node.textContent.trim() === target);
      if (row) return true;
      const scroller = document.querySelector(".content-scroll");
      const list = document.querySelector(".library-track-list");
      if (!scroller || !list) return false;
      const rowHeight =
        list.querySelector(".library-track-row")?.closest("li")?.getBoundingClientRect().height || 65;
      const listTop =
        list.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTop = listTop + (Number(target) - 1) * rowHeight;
      return false;
    })()`,
    10_000,
  );
  const bigPlaylistMark = await snapshotOf(page);
  const bigPlaylistClick = await page.evaluate(`
    const target = ${JSON.stringify(BIG_ROW_NUMBER)};
    const expectedTitle = ${JSON.stringify(BIG_ROW_TITLE)};
    const numberNode = [...document.querySelectorAll(".library-row-number")]
      .find((node) => node.textContent.trim() === target);
    const row = numberNode?.closest("li");
    const button = row?.querySelector("button.library-track-row");
    const number = numberNode?.textContent.trim() ?? null;
    const title = row?.querySelector(".library-row-copy strong")?.textContent.trim() ?? null;
    const matches = Boolean(button) && number === target && title === expectedTitle;
    if (matches) button.click();
    return { found: Boolean(button), matches, number, title, clicked: matches };
  `);
  const bigPlaylistQueued = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions
      .slice(${bigPlaylistMark.transitions.length})
      .some((item) => item.type === "setQueue" && item.ids?.[0] === "big-0003")`,
    15_000,
  );
  const bigPlaylistAfter = await snapshotOf(page);
  const bigPlaylistSet = bigPlaylistAfter.transitions
    .slice(bigPlaylistMark.transitions.length)
    .find((item) => item.type === "setQueue" && item.ids?.[0] === "big-0003");
  await page.evaluate(
    `window.__ARLET_E2E_MUSIC__.configure({ failNextLibraryPage: null }); return true;`,
  );
  const bigPlaylistNext = await stepQueue(page, "Next song");
  check(
    "a duplicated song on a later playlist page plays that later occurrence",
    bigPlaylistPartial &&
      bigPlaylistRowVisible &&
      bigPlaylistClick.found &&
      bigPlaylistClick.matches &&
      bigPlaylistClick.clicked &&
      bigPlaylistClick.number === BIG_ROW_NUMBER &&
      bigPlaylistClick.title === BIG_ROW_TITLE &&
      bigPlaylistQueued &&
      bigPlaylistSet?.ids?.[1] === "big-0551" &&
      bigPlaylistAfter.queue.index === 0 &&
      bigPlaylistAfter.queue.activeId === "big-0003" &&
      bigPlaylistAfter.queue.items[1]?.id === "big-0551" &&
      bigPlaylistNext.queue.activeId === "big-0551",
    {
      partial: bigPlaylistPartial,
      rowVisible: bigPlaylistRowVisible,
      clickedRowNumber: bigPlaylistClick.number,
      clickedRowTitle: bigPlaylistClick.title,
      clicked: bigPlaylistClick.clicked,
      setQueue: bigPlaylistSet ?? null,
      queue: bigPlaylistAfter.queue,
      next: bigPlaylistNext.queue,
      requests: bigPlaylistAfter.requests.slice(
        bigPlaylistMark.requests.length,
      ),
    },
  );

  await checkRowClickDuringRefill(page, check);
  await checkRefillRetry(page, check);
  await checkClearDropsRetryingRest(page, check);
  await checkStuckRefill(page, check);
  await checkStuckRefillControls(page, check);
  await checkLaterPageRetry(page, check);
  await checkPlayLaterWhilePagesLoad(page, check);
  await checkRefillRepeatedChunk(page, check);
  await checkShuffleBeforeLaterPages(page, check);
  await checkFailedPlayKeepsQueue(page, check);
  await checkPagesDuringFailedPlay(page, check);
  await checkFailedStationKeepsQueue(page, check);
  await checkRefusedStartKeepsPlaylist(page, check);
  await checkLargeCollectionInsert(page, check);
  await checkDroppedAnchor(page, check);
  await checkHiddenStartFailures(page, check);

  // An open drawer would cover controls the next scenario clicks.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    location.hash = "#/home";
    return true;
  `);
}
