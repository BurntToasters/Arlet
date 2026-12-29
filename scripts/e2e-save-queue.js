// Saving a long queue as a playlist: one create with the first batch, then the
// remaining tracks in sequential add requests. A failed add keeps the playlist
// with what already arrived, reports the counts, and stops. The same scenario
// checks that a short save still goes out as one create with its tracks inline.
// Failure modes for an account change during a batched save or add: a later
// batch is posted with the new account's token, a rejected batch or finished
// save still refreshes the playlist on the new account, or the user is not told
// how many songs were saved before the account changed.

// The update prompt, fed by faked updater commands. Failure modes: it focuses
// Restart, so a Space or Enter meant elsewhere installs; Tab or Escape also
// act on a dialog underneath; long notes cannot be scrolled by keyboard; an
// install waiting on a save looks idle or can be dismissed; a refused install
// shows nothing. A save that ends after its dialog closed must still be told.

import {
  openQueueDrawer,
  fixtureCall,
  leaveNoParkedQueue,
  sleep,
  waitFor,
} from "./e2e-helpers.js";
import {
  reloadWithFixtureOptions,
  storedPinIds,
} from "./e2e-account-session.js";

const CHUNK_SIZE = 100;
const LONG_QUEUE = 600;
const BIG_PLAYLIST = 1200;
const SHORT_QUEUE = 5;
const CREATE_PATH = "/v1/me/library/playlists";
const ACCOUNT_CHANGED_PHRASE = "Apple Music account changed";
const LAST_ROW_NUMBER = `(() => {
  const scroller = document.querySelector(".content-scroll");
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
  const numbers = [...document.querySelectorAll(".library-row-number")];
  return numbers.at(-1)?.textContent?.trim() ?? null;
})()`;

const q = (value) => JSON.stringify(value);
const snapshot = (page) => fixtureCall(page, "snapshot");
const expectedIds = (count) =>
  Array.from({ length: count }, (_, index) => `bulk-${index}`);

function typeInto(page, selector, value) {
  return page.evaluate(`
    const field = document.querySelector(${q(selector)});
    if (!field) return false;
    field.focus();
    const setter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(field),
      "value",
    ).set;
    setter.call(field, ${q(value)});
    field.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  `);
}

async function dismissToasts(page) {
  await page.evaluate(`
    for (const button of document.querySelectorAll('.action-toast button')) {
      button.click();
    }
    return true;`);
}

async function openQueue(page) {
  await openQueueDrawer(page);
  return waitFor(
    page,
    `document.querySelector(".queue-drawer[data-state='open'] .queue-toolbar")`,
    8000,
  );
}

async function clickMenuItem(page, target, itemId) {
  await fixtureCall(page, "selectContext", [target]);
  const ready = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="${itemId}"]:not(:disabled)')`,
  );
  if (!ready) return false;
  await page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="${itemId}"]')?.click(); return true;`,
  );
  return true;
}

/** Opens the save dialog, names it, and submits without waiting for it to close. */
async function beginSave(page, name, count) {
  const marked = (await snapshot(page)).requests.length;
  await page.evaluate(`
    [...document.querySelectorAll(".queue-toolbar button")]
      .find((node) => node.textContent.trim() === "Save as playlist")?.click();
    return true;`);
  const offered = await waitFor(
    page,
    `document.querySelector(".playlist-dialog")?.textContent.includes(${q(`${count} selected songs`)})`,
    10_000,
  );
  const typed = await typeInto(
    page,
    ".playlist-dialog-form input[type='text']",
    name,
  );
  const submitted = await page.evaluate(`
    const form = document.querySelector(".playlist-dialog-form");
    if (!form) return false;
    form.requestSubmit();
    return true;`);
  return { mark: marked, offered, typed, submitted };
}

/** Opens the save dialog, names it, and submits; returns the request mark. */
async function submitSave(page, name, count) {
  const save = await beginSave(page, name, count);
  const closed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
    15_000,
  );
  return { ...save, closed };
}

function postRequests(snapshotValue, pathname, mark) {
  return snapshotValue.requests
    .slice(mark)
    .filter(
      (request) =>
        request.method === "POST" && request.path.split("?", 1)[0] === pathname,
    );
}

function addRequests(snapshotValue, mark) {
  return snapshotValue.requests
    .slice(mark)
    .filter(
      (request) =>
        request.method === "POST" &&
        /^\/v1\/me\/library\/playlists\/[^/]+\/tracks$/u.test(
          request.path.split("?", 1)[0],
        ),
    );
}

const isPlaylistWrite = (request) => {
  const pathname = request.path.split("?", 1)[0];
  return (
    request.method === "POST" &&
    (pathname === CREATE_PATH ||
      /^\/v1\/me\/library\/playlists\/[^/]+\/tracks$/u.test(pathname))
  );
};

const isPlaylistRead = (request) =>
  request.method === "GET" &&
  /^\/v1\/me\/library\/playlists(?:\/[^/]+(?:\/tracks)?)?$/u.test(
    request.path.split("?", 1)[0],
  );

const playlistWritesAfter = (snapshotValue, changedAt) =>
  snapshotValue.requests.filter(
    (request) => request.startedAt >= changedAt && isPlaylistWrite(request),
  );

/**
 * Sign in again asks the new account, by ID, whether it owns the playlists
 * pinned before it. That is not the save's work; the playlist list, or a
 * lookup naming any other playlist, still counts as a read.
 */
const isPinOwnershipLookup = (request, pinned) => {
  const ids = request.query?.ids;
  return (
    request.path.split("?", 1)[0] === "/v1/me/library/playlists" &&
    typeof ids === "string" &&
    ids.split(",").every((id) => pinned.includes(id))
  );
};

const playlistReadsAfter = (snapshotValue, { changedAt, pinned }) =>
  snapshotValue.requests.filter(
    (request) =>
      request.startedAt >= changedAt &&
      isPlaylistRead(request) &&
      !isPinOwnershipLookup(request, pinned),
  );

const requestSummary = (request) => ({
  method: request.method,
  path: request.path,
  startedAt: request.startedAt,
  completedAt: request.completedAt ?? null,
  failedPlaylistAdd: request.failedPlaylistAdd === true,
});

/**
 * Starts a fresh "Sign in again" from Settings while a playlist request is
 * held and reports when the new account is connected. The time is taken before
 * the click, so any later playlist request is after the account change.
 */
async function changeAccountWhileHeld(page) {
  const settings = await page.evaluate(`
    location.hash = "#/settings";
    return true;`);
  const ready = await waitFor(
    page,
    `[...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    15_000,
  );
  await fixtureCall(page, "configure", [{ otherAccount: true }]);
  const pinned = (await storedPinIds(page)) ?? [];
  const changedAt = await page.evaluate("return Date.now();");
  const clicked = await page.evaluate(`
    const button = [...document.querySelectorAll(".account-card button")]
      .find((node) => node.textContent.trim() === "Sign in again" && !node.disabled);
    button?.click();
    return Boolean(button);`);
  const completed = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().authorized === true && document.querySelector(".titlebar-status")?.textContent.includes("Connected") && !document.querySelector('.account-card button[data-action="cancel-sign-in"]') && [...document.querySelectorAll(".account-card button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
    20_000,
  );
  return { settings, ready, changedAt, pinned, clicked, completed };
}

async function openSavedPlaylist(page, name, count) {
  await page.evaluate(`location.hash = "#/library/playlists"; return true;`);
  await sleep(150);
  await page.evaluate(
    `location.hash = "#/playlist/saved-playlist-1"; return true;`,
  );
  const titled = await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent === ${q(name)}`,
    15_000,
  );
  const counted = await waitFor(
    page,
    `document.querySelector(".library-detail-meta")?.textContent.includes(${q(`${count} songs`)})`,
    20_000,
  );
  const lastRow = await waitFor(
    page,
    `${LAST_ROW_NUMBER} === ${q(String(count))}`,
    20_000,
  );
  return { titled, counted, lastRow };
}

async function longSave(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "seedQueue", [LONG_QUEUE]);
  const drawer = await openQueue(page);
  const save = await submitSave(page, "Long Queue Save", LONG_QUEUE);
  const toast = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes(${q(`Saved ${LONG_QUEUE} songs to`)}) )`,
    10_000,
  );
  const result = await snapshot(page);
  const creates = postRequests(result, CREATE_PATH, save.mark);
  const adds = addRequests(result, save.mark);
  const createIds = (creates[0]?.body?.relationships?.tracks?.data ?? []).map(
    (ref) => ref.id,
  );
  const addSizes = adds.map((request) => request.body?.data?.length ?? 0);
  const addIds = adds.flatMap((request) =>
    (request.body?.data ?? []).map((ref) => ref.id),
  );
  const sequential = adds.every((request, index) =>
    index === 0
      ? creates[0] !== undefined && request.startedAt >= creates[0].completedAt
      : request.startedAt >= adds[index - 1].completedAt,
  );
  const created = result.playlistMutations.created[0];
  const expected = expectedIds(LONG_QUEUE);
  const savedAll =
    JSON.stringify(created?.trackIds ?? []) === JSON.stringify(expected);
  const detail = await openSavedPlaylist(page, "Long Queue Save", LONG_QUEUE);
  check(
    "a 600-song save makes one create and sequential add batches",
    drawer &&
      save.offered &&
      save.typed &&
      save.closed &&
      toast &&
      creates.length === 1 &&
      createIds.length === CHUNK_SIZE &&
      adds.length === LONG_QUEUE / CHUNK_SIZE - 1 &&
      addSizes.every((size) => size > 0 && size <= CHUNK_SIZE) &&
      JSON.stringify([...createIds, ...addIds]) === JSON.stringify(expected) &&
      sequential &&
      savedAll,
    {
      drawer,
      offered: save.offered,
      typed: save.typed,
      closed: save.closed,
      toast,
      creates: creates.length,
      createTracks: createIds.length,
      addSizes,
      sequential,
      savedAll,
      createdCount: created?.trackIds?.length ?? 0,
    },
  );
  check(
    "the created playlist page lists every saved song",
    detail.titled && detail.counted && detail.lastRow,
    detail,
  );
}

async function shortSave(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "seedQueue", [SHORT_QUEUE]);
  const drawer = await openQueue(page);
  const save = await submitSave(page, "Short Queue Save", SHORT_QUEUE);
  const result = await snapshot(page);
  const creates = postRequests(result, CREATE_PATH, save.mark);
  const adds = addRequests(result, save.mark);
  const ids = (creates[0]?.body?.relationships?.tracks?.data ?? []).map(
    (ref) => ref.id,
  );
  check(
    "a short save stays one create with its tracks inline",
    drawer &&
      save.offered &&
      save.typed &&
      save.closed &&
      creates.length === 1 &&
      adds.length === 0 &&
      JSON.stringify(ids) === JSON.stringify(expectedIds(SHORT_QUEUE)),
    {
      drawer,
      offered: save.offered,
      typed: save.typed,
      closed: save.closed,
      creates: creates.length,
      adds: adds.length,
      ids,
    },
  );
}

async function partialSave(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "configure", [{ failNextPlaylistAdd: { nth: 3 } }]);
  await fixtureCall(page, "seedQueue", [LONG_QUEUE]);
  const drawer = await openQueue(page);
  const save = await submitSave(page, "Partial Queue Save", LONG_QUEUE);
  const savedCount = CHUNK_SIZE * 3;
  const failedCount = LONG_QUEUE - savedCount;
  const toast = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes(${q(`Saved ${savedCount} of ${LONG_QUEUE} songs`)}) && node.textContent.includes(${q(`${failedCount} could not be added`)}) )`,
    10_000,
  );
  // Give any accidental retry time to show up before the counts are frozen.
  await sleep(600);
  const result = await snapshot(page);
  const creates = postRequests(result, CREATE_PATH, save.mark);
  const adds = addRequests(result, save.mark);
  const failedAdds = adds.filter((request) => request.failedPlaylistAdd);
  const created = result.playlistMutations.created[0];
  const detail = await openSavedPlaylist(
    page,
    "Partial Queue Save",
    savedCount,
  );
  check(
    "a failed add keeps the saved tracks, stops, and reports the counts",
    drawer &&
      save.offered &&
      save.typed &&
      save.closed &&
      toast &&
      creates.length === 1 &&
      adds.length === 3 &&
      failedAdds.length === 1 &&
      adds[2]?.failedPlaylistAdd === true &&
      created?.trackIds?.length === savedCount &&
      JSON.stringify(created.trackIds) ===
        JSON.stringify(expectedIds(savedCount)) &&
      detail.titled &&
      detail.counted,
    {
      drawer,
      offered: save.offered,
      typed: save.typed,
      closed: save.closed,
      toast,
      creates: creates.length,
      adds: adds.length,
      failedAdds: failedAdds.length,
      saved: created?.trackIds?.length ?? 0,
      detail,
    },
  );
}

async function accountChangeDuringSave(page, check) {
  const count = 250;
  const saved = CHUNK_SIZE * 2;
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "configure", [{ holdPlaylistAdd: true }]);
  await fixtureCall(page, "seedQueue", [count]);
  const drawer = await openQueue(page);
  const save = await beginSave(page, "Account Change Save", count);
  const held = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().playlistAddHeld === 1`,
    10_000,
  );
  const heldRequest = addRequests(await snapshot(page), save.mark)[0];
  const changed = await changeAccountWhileHeld(page);
  await fixtureCall(page, "configure", [{ holdPlaylistAdd: false }]);
  const released = await fixtureCall(page, "releasePlaylistAdd");
  const closed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
    10_000,
  );
  const toast = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes(${q(ACCOUNT_CHANGED_PHRASE)}) && node.textContent.includes(${q(`Saved ${saved} of ${count} songs`)}) )`,
    10_000,
  );
  await sleep(300);
  const result = await snapshot(page);
  const creates = postRequests(result, CREATE_PATH, save.mark);
  const adds = addRequests(result, save.mark);
  const writesAfter = playlistWritesAfter(result, changed.changedAt);
  const readsAfter = playlistReadsAfter(result, changed);
  const created = result.playlistMutations.created[0];
  check(
    "an account change during a save sends no more batches and no refresh",
    drawer &&
      save.offered &&
      save.typed &&
      save.submitted &&
      held &&
      heldRequest !== undefined &&
      heldRequest.startedAt < changed.changedAt &&
      changed.settings &&
      changed.ready &&
      changed.clicked &&
      changed.completed &&
      released === 1 &&
      closed &&
      toast &&
      creates.length === 1 &&
      adds.length === 1 &&
      adds[0]?.startedAt < changed.changedAt &&
      writesAfter.length === 0 &&
      readsAfter.length === 0 &&
      created?.trackIds?.length === saved,
    {
      drawer,
      offered: save.offered,
      typed: save.typed,
      submitted: save.submitted,
      held,
      heldRequest: heldRequest ? requestSummary(heldRequest) : null,
      changed,
      released,
      closed,
      toast,
      creates: creates.length,
      adds: adds.length,
      writesAfter: writesAfter.map(requestSummary),
      readsAfter: readsAfter.map(requestSummary),
      saved: created?.trackIds?.length ?? 0,
    },
  );
  await fixtureCall(page, "configure", [{ otherAccount: false }]);
}

async function accountChangeDuringAdd(page, check) {
  const count = BIG_PLAYLIST;
  const saved = CHUNK_SIZE;
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "configure", [{ holdPlaylistAdd: true }]);
  await page.evaluate(
    `location.hash = "#/playlist/playlist-big"; return true;`,
  );
  const loaded = await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent?.startsWith("Big Playlist") && ${LAST_ROW_NUMBER} === ${q(String(count))}`,
    20_000,
  );
  const selected = await page.evaluate(`
    const button = document.querySelector(".library-track-list .song-row-shell > button");
    if (!button) return false;
    button.focus();
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "a", ctrlKey: true, bubbles: true, cancelable: true }));
    return true;`);
  const allSelected = await waitFor(
    page,
    `document.querySelector(".selection-count")?.textContent === ${q(`${count} selected`)}`,
    5000,
  );
  const marked = (await snapshot(page)).requests.length;
  await page.evaluate(
    `document.querySelector('[data-selection-action="add-to-playlist"]')?.click(); return true;`,
  );
  const picker = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-option")].some((node) => node.textContent.includes("Fixture Playlist"))`,
    20_000,
  );
  await page.evaluate(`
    [...document.querySelectorAll(".playlist-dialog-option")]
      .find((node) => node.textContent.includes("Fixture Playlist"))?.click();
    return true;`);
  const held = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().playlistAddHeld === 1`,
    10_000,
  );
  const heldRequest = addRequests(await snapshot(page), marked)[0];
  const changed = await changeAccountWhileHeld(page);
  await fixtureCall(page, "configure", [{ holdPlaylistAdd: false }]);
  const released = await fixtureCall(page, "releasePlaylistAdd");
  const closed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
    10_000,
  );
  const toast = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes(${q(ACCOUNT_CHANGED_PHRASE)}) && node.textContent.includes(${q(`Saved ${saved} of ${count} songs`)}) )`,
    10_000,
  );
  await sleep(300);
  const result = await snapshot(page);
  const adds = addRequests(result, marked);
  const writesAfter = playlistWritesAfter(result, changed.changedAt);
  const readsAfter = playlistReadsAfter(result, changed);
  check(
    "an account change during an add stops the next batch and playlist refresh",
    loaded &&
      selected &&
      allSelected &&
      picker &&
      held &&
      heldRequest !== undefined &&
      heldRequest.path.split("?", 1)[0] ===
        "/v1/me/library/playlists/playlist-1/tracks" &&
      heldRequest.startedAt < changed.changedAt &&
      changed.settings &&
      changed.ready &&
      changed.clicked &&
      changed.completed &&
      released === 1 &&
      closed &&
      toast &&
      adds.length === 1 &&
      adds[0]?.startedAt < changed.changedAt &&
      writesAfter.length === 0 &&
      readsAfter.length === 0,
    {
      loaded,
      selected,
      allSelected,
      total: count,
      saved,
      picker,
      held,
      heldRequest: heldRequest ? requestSummary(heldRequest) : null,
      changed,
      released,
      closed,
      toast,
      adds: adds.length,
      writesAfter: writesAfter.map(requestSummary),
      readsAfter: readsAfter.map(requestSummary),
    },
  );
  await fixtureCall(page, "configure", [{ otherAccount: false }]);
}

async function accountChangeRejectsBatch(page, check) {
  const count = 250;
  const saved = CHUNK_SIZE;
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "configure", [
    { holdPlaylistAdd: true, failNextPlaylistAdd: { nth: 1 } },
  ]);
  await fixtureCall(page, "seedQueue", [count]);
  const drawer = await openQueue(page);
  const save = await beginSave(page, "Rejected Batch Save", count);
  const held = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().playlistAddHeld === 1`,
    10_000,
  );
  const heldRequest = addRequests(await snapshot(page), save.mark)[0];
  const changed = await changeAccountWhileHeld(page);
  await fixtureCall(page, "configure", [{ holdPlaylistAdd: false }]);
  const released = await fixtureCall(page, "releasePlaylistAdd");
  const closed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
    10_000,
  );
  const toast = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes(${q(ACCOUNT_CHANGED_PHRASE)}) && node.textContent.includes(${q(`Saved ${saved} of ${count} songs`)}) )`,
    10_000,
  );
  await sleep(300);
  const result = await snapshot(page);
  const creates = postRequests(result, CREATE_PATH, save.mark);
  const adds = addRequests(result, save.mark);
  const writesAfter = playlistWritesAfter(result, changed.changedAt);
  const readsAfter = playlistReadsAfter(result, changed);
  const created = result.playlistMutations.created[0];
  check(
    "a batch rejected after the account change does not refresh on the new account",
    drawer &&
      save.offered &&
      save.typed &&
      save.submitted &&
      held &&
      heldRequest !== undefined &&
      heldRequest.startedAt < changed.changedAt &&
      changed.settings &&
      changed.ready &&
      changed.clicked &&
      changed.completed &&
      released === 1 &&
      closed &&
      toast &&
      creates.length === 1 &&
      adds.length === 1 &&
      adds[0]?.failedPlaylistAdd === true &&
      adds[0]?.startedAt < changed.changedAt &&
      writesAfter.length === 0 &&
      readsAfter.length === 0 &&
      created?.trackIds?.length === saved,
    {
      drawer,
      offered: save.offered,
      typed: save.typed,
      submitted: save.submitted,
      held,
      heldRequest: heldRequest ? requestSummary(heldRequest) : null,
      changed,
      released,
      closed,
      toast,
      creates: creates.length,
      adds: adds.length,
      failedAdd: adds[0]?.failedPlaylistAdd === true,
      writesAfter: writesAfter.map(requestSummary),
      readsAfter: readsAfter.map(requestSummary),
      saved: created?.trackIds?.length ?? 0,
    },
  );
  await fixtureCall(page, "configure", [{ otherAccount: false }]);
}

/**
 * Apple answers two add batches with 429. Failure modes: the save stops
 * part-way; a retried batch is added twice or out of order.
 */
async function rateLimitedSave(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "configure", [
    {
      failPaths: [
        {
          path: "/tracks",
          method: "POST",
          status: 429,
          retryAfter: 1,
          times: 2,
        },
      ],
    },
  ]);
  await fixtureCall(page, "seedQueue", [LONG_QUEUE]);
  const drawer = await openQueue(page);
  const save = await submitSave(page, "Limited Queue Save", LONG_QUEUE);
  const toast = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes(${q(`Saved ${LONG_QUEUE} songs to`)}))`,
    10_000,
  );
  const result = await snapshot(page);
  const hits = result.failPathHits ?? [];
  const created = result.playlistMutations.created[0];
  check(
    "a save answered 429 waits, sends the same batch again, and completes",
    drawer &&
      save.closed &&
      toast &&
      hits.length === 2 &&
      JSON.stringify(created?.trackIds ?? []) ===
        JSON.stringify(expectedIds(LONG_QUEUE)),
    {
      drawer,
      closed: save.closed,
      toast,
      hits: hits.length,
      saved: created?.trackIds?.length ?? 0,
    },
  );
}

/**
 * A library-only song added with Play later, which MusicKit's queue reports as
 * type "song". Failure mode: the save posts its i. ID as a catalog "songs"
 * ref, which Apple refuses or drops.
 */
async function uploadedSongSave(page, check) {
  const id = "i.library-only";
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "seedQueue", [SHORT_QUEUE]);
  await page.evaluate(`
    const items = window.MusicKit.getInstance().queue.items;
    items.splice = function (start, remove, ...added) {
      for (const item of added) item.type = "song";
      return Array.prototype.splice.call(this, start, remove, ...added);
    };
    window.__ARLET_E2E_QUEUE_ITEMS__ = items;
    return true;`);
  try {
    await fixtureCall(page, "selectContext", [id]);
    const playLater = `document.querySelector('.context-menu [data-menu-item="play-later"]:not(:disabled)')`;
    const offered = await waitFor(page, playLater, 8000);
    await page.evaluate(`${playLater}?.click(); return true;`);
    const queued = await waitFor(
      page,
      `window.MusicKit.getInstance().queue.items.length === ${SHORT_QUEUE + 1}`,
      8000,
    );
    const drawer = await openQueue(page);
    const save = await submitSave(page, "Uploaded Song Save", SHORT_QUEUE + 1);
    const result = await snapshot(page);
    const refs =
      postRequests(result, CREATE_PATH, save.mark)[0]?.body?.relationships
        ?.tracks?.data ?? [];
    const sent = refs.find((ref) => ref.id === id);
    check(
      "a library-only song added with Play later is saved as library-songs",
      offered &&
        queued &&
        drawer &&
        save.closed &&
        refs.length === SHORT_QUEUE + 1 &&
        sent?.type === "library-songs",
      { offered, queued, drawer, closed: save.closed, refs },
    );
  } finally {
    await page.evaluate(`
      delete window.__ARLET_E2E_QUEUE_ITEMS__?.splice;
      delete window.__ARLET_E2E_QUEUE_ITEMS__;
      return true;`);
  }
}

const FAKE_VERSION = "999.0.0";
const MODAL = `document.querySelector(".update-modal")`;
const NAME_FIELD = `document.querySelector(".playlist-dialog-form input[type='text']")`;
const UPDATE_NOTES = [
  "## Fixture notes",
  ...Array.from({ length: 80 }, (_, index) => `- Fixture change ${index + 1}`),
].join("\n");

/** A real key press through DevTools; `text` makes it a typed key. */
async function pressKey(page, key, keyCode, { code = key, text } = {}) {
  const common = { key, code, windowsVirtualKeyCode: keyCode };
  await page.send("Input.dispatchKeyEvent", {
    type: text ? "keyDown" : "rawKeyDown",
    text,
    ...common,
  });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
}

const pressEscape = (page) => pressKey(page, "Escape", 27);

/** Answers the updater's commands in the page: nothing is fetched or installed. */
function fakeUpdater(page) {
  return page.evaluate(`
    const native = window.fetch;
    const state = { native, mode: "ok", checks: 0, downloads: 0, installs: 0 };
    window.__ARLET_E2E_UPDATER__ = state;
    const answer = (body, status) => Promise.resolve(new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json", "Tauri-Response": status },
    }));
    window.fetch = (input, init) => {
      let command = "";
      try {
        const url = new URL(String(input?.url ?? input));
        if (url.hostname === "ipc.localhost") command = decodeURIComponent(url.pathname.slice(1));
      } catch {}
      if (command === "check_update") {
        state.checks += 1;
        if (state.mode === "check-error") {
          return answer("error sending request for url (https://github.com/BurntToasters/Arlet/releases/latest/download/latest-windows-x86_64.json)", "error");
        }
        return answer({ rid: 999000001, currentVersion: "0.0.0", version: ${q(FAKE_VERSION)}, body: ${q(UPDATE_NOTES)}, rawJson: {} }, "ok");
      }
      if (command === "download_update") {
        state.downloads += 1;
        if (state.mode === "download-retry" && state.downloads === 1) {
          return answer("error decoding response body", "error");
        }
        return answer(999000002, "ok");
      }
      if (command === "install_update") {
        state.installs += 1;
        return answer("Fixture install refused", "error");
      }
      return native.call(window, input, init);
    };
    return true;`);
}

const installCount = (page) =>
  page.evaluate("return window.__ARLET_E2E_UPDATER__?.installs ?? null;");

const updaterCounts = (page) =>
  page.evaluate(`
    const state = window.__ARLET_E2E_UPDATER__;
    return {
      mode: state?.mode ?? null,
      checks: state?.checks ?? null,
      downloads: state?.downloads ?? null,
      installs: state?.installs ?? null,
    };`);

const setUpdaterMode = (page, mode, reset = false) =>
  page.evaluate(`
    const state = window.__ARLET_E2E_UPDATER__;
    if (state) {
      state.mode = ${q(mode)};
      ${reset ? "state.checks = 0; state.downloads = 0;" : ""}
    }
    return true;`);

const UPDATE_CHECK_BUTTON = `[...document.querySelectorAll(".update-actions button")].find((node) => node.textContent.trim() === "Check now" && !node.disabled && node.getAttribute("aria-disabled") !== "true")`;

async function clickUpdateCheck(page) {
  if (!(await waitFor(page, UPDATE_CHECK_BUTTON, 15_000))) return false;
  await page.evaluate(`${UPDATE_CHECK_BUTTON}.click(); return true;`);
  return true;
}

async function checkFailureText(page, check) {
  await setUpdaterMode(page, "check-error", true);
  const clicked = await clickUpdateCheck(page);
  const shown = await waitFor(
    page,
    `document.querySelector(".update-status-error")`,
    15_000,
  );
  const text = await page.evaluate(
    `return document.querySelector(".update-status")?.textContent?.trim() ?? "";`,
  );
  check(
    "an update check failure is a short sentence without the feed address",
    clicked &&
      shown &&
      text.includes("Couldn't check for updates.") &&
      !/https?:|github/iu.test(text),
    { clicked, shown, text },
  );
  await setUpdaterMode(page, "ok");
}

async function downloadRetry(page, check) {
  await setUpdaterMode(page, "download-retry", true);
  const clicked = await clickUpdateCheck(page);
  const shown = await waitFor(
    page,
    `${MODAL}?.textContent.includes(${q(FAKE_VERSION)})`,
    20_000,
  );
  const counts = await updaterCounts(page);
  check(
    "a cut-off download is retried on the same check and becomes ready",
    clicked && shown && counts.downloads === 2,
    { clicked, shown, ...counts },
  );
  if (await page.evaluate(`return Boolean(${MODAL});`)) await pressEscape(page);
  await setUpdaterMode(page, "ok");
}

/** Runs Check now in Settings and waits for the prompt for the fake version. */
async function showUpdatePrompt(page) {
  const button = `[...document.querySelectorAll(".update-actions button")].find((node) => node.textContent.trim() === "Check now" && !node.disabled)`;
  if (!(await waitFor(page, button, 45_000))) return false;
  await page.evaluate(`${button}.click(); return true;`);
  return waitFor(
    page,
    `${MODAL}?.textContent.includes(${q(FAKE_VERSION)})`,
    20_000,
  );
}

async function promptOverDialog(page, check) {
  await page.evaluate(`
    window.dispatchEvent(new CustomEvent("arlet:playlist-dialog", { detail: { mode: "create", tracks: [] } }));
    return true;`);
  const formReady = await waitFor(
    page,
    `document.activeElement === ${NAME_FIELD}`,
  );
  await typeInto(page, ".playlist-dialog-form input[type='text']", "Kept name");
  const shown = await showUpdatePrompt(page);
  const focused =
    shown && (await waitFor(page, `document.activeElement === ${MODAL}`));
  let installs = null;
  let openAfterKeys = false;
  let notesFocused = false;
  let notesScrolled = false;
  const leaks = [];
  let escapeClosedPromptOnly = false;
  if (focused) {
    await pressKey(page, " ", 32, { code: "Space", text: " " });
    await pressKey(page, "Enter", 13, { text: "\r" });
    await sleep(300);
    installs = await installCount(page);
    openAfterKeys = await page.evaluate(`return Boolean(${MODAL});`);
    await pressKey(page, "Tab", 9);
    notesFocused = await page.evaluate(
      `return document.activeElement?.classList.contains("update-modal-notes") === true;`,
    );
    await pressKey(page, "PageDown", 34);
    notesScrolled = await waitFor(
      page,
      `document.querySelector(".update-modal-notes")?.scrollTop > 0`,
      5000,
    );
    for (let press = 1; press <= 5; press += 1) {
      await pressKey(page, "Tab", 9);
      const inside = await page.evaluate(
        `return Boolean(${MODAL}?.contains(document.activeElement));`,
      );
      if (!inside) leaks.push(press);
    }
    await pressEscape(page);
    escapeClosedPromptOnly = await waitFor(
      page,
      `!${MODAL} && ${NAME_FIELD}?.value === "Kept name" && document.activeElement === ${NAME_FIELD}`,
      5000,
    );
  }
  check(
    "the update prompt takes no button focus, so Space and Enter never install",
    formReady && shown && focused && installs === 0 && openAfterKeys,
    { formReady, shown, focused, installs, openAfterKeys },
  );
  check(
    "the update prompt over a playlist dialog keeps Tab and Escape to itself and its notes scroll by keyboard",
    notesFocused &&
      notesScrolled &&
      leaks.length === 0 &&
      escapeClosedPromptOnly,
    { notesFocused, notesScrolled, leaks, escapeClosedPromptOnly },
  );
  if (await page.evaluate(`return Boolean(${MODAL});`)) await pressEscape(page);
  await page.evaluate(
    `document.querySelector('[aria-label="Close playlist dialog"]')?.click(); return true;`,
  );
}

/** Starts a batched save with its first add held, then closes the dialog. */
async function saveAndClose(page, name, controls = {}) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  await fixtureCall(page, "configure", [
    { holdPlaylistAdd: true, ...controls },
  ]);
  await fixtureCall(page, "seedQueue", [250]);
  const drawer = await openQueue(page);
  await beginSave(page, name, 250);
  const held = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().playlistAddHeld === 1`,
    10_000,
  );
  await pressEscape(page);
  const closed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
  );
  return { drawer, held, closed };
}

async function releaseHeldAdd(page) {
  await fixtureCall(page, "configure", [{ holdPlaylistAdd: false }]);
  return fixtureCall(page, "releasePlaylistAdd");
}

const toastWith = (text) =>
  `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes(${q(text)}))`;

async function successAfterClose(page, check) {
  const save = await saveAndClose(page, "Closed Save");
  const released = await releaseHeldAdd(page);
  const toast = await waitFor(
    page,
    toastWith("Saved 250 songs to “Closed Save”."),
    10_000,
  );
  check(
    "a save that finishes after its dialog was closed says so",
    save.drawer && save.held && save.closed && released === 1 && toast,
    { ...save, released, toast },
  );
}

async function installDuringFailingSave(page, check) {
  const save = await saveAndClose(page, "Held Save", {
    failNextPlaylistAdd: { nth: 1 },
  });
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  const shown = await showUpdatePrompt(page);
  const beforeInstall = await updaterCounts(page);
  let busy = false;
  let heldOpen = false;
  if (shown) {
    await page.evaluate(`
      [...document.querySelectorAll(".update-modal button")]
        .find((node) => node.textContent.trim() === "Restart and update")?.click();
      return true;`);
    busy = await waitFor(
      page,
      `${MODAL}?.getAttribute("aria-busy") === "true" && [...${MODAL}.querySelectorAll("button")].every((node) => node.disabled) && ${MODAL}.textContent.includes("Installing")`,
      5000,
    );
    await pressEscape(page);
    await sleep(300);
    heldOpen =
      (await page.evaluate(`return Boolean(${MODAL});`)) &&
      (await installCount(page)) === 0;
  }
  const released = await releaseHeldAdd(page);
  const lateFailure = await waitFor(
    page,
    toastWith("Saved 100 of 250 songs"),
    10_000,
  );
  const refused = await waitFor(
    page,
    `document.querySelector(".update-modal-error")?.textContent.includes("Fixture install refused") && ${MODAL}.getAttribute("aria-busy") === "false"`,
    15_000,
  );
  const recovered = await waitFor(
    page,
    `window.__ARLET_E2E_UPDATER__.checks > ${beforeInstall.checks ?? 0} && window.__ARLET_E2E_UPDATER__.downloads > ${beforeInstall.downloads ?? 0}`,
    10_000,
  );
  const stillShown = await page.evaluate(
    `return Boolean(document.querySelector(".update-modal-error")?.textContent.includes("Fixture install refused") && ${MODAL});`,
  );
  const installs = await installCount(page);
  const counts = await updaterCounts(page);
  check(
    "a playlist save that fails after its dialog was closed is still reported",
    save.drawer && save.held && save.closed && released === 1 && lateFailure,
    { ...save, released, lateFailure },
  );
  check(
    "an install waiting on a save is busy and cannot be dismissed, and a refusal is shown",
    shown &&
      busy &&
      heldOpen &&
      refused &&
      recovered &&
      stillShown &&
      installs === 1,
    { shown, busy, heldOpen, refused, recovered, stillShown, ...counts },
  );
  check(
    "a refused installer restores the app and downloads the update again",
    recovered &&
      stillShown &&
      counts.checks > (beforeInstall.checks ?? 0) &&
      counts.downloads > (beforeInstall.downloads ?? 0),
    { beforeInstall, ...counts },
  );
}

/** Ends on a fresh page, which also drops the faked updater and its update. */
async function updatePrompt(page, check) {
  await fixtureCall(page, "reset");
  await dismissToasts(page);
  try {
    await page.evaluate(`location.hash = "#/settings"; return true;`);
    await fakeUpdater(page);
    await checkFailureText(page, check);
    await downloadRetry(page, check);
    await promptOverDialog(page, check);
    await successAfterClose(page, check);
    await installDuringFailingSave(page, check);
  } finally {
    await page.evaluate(`
      if (window.__ARLET_E2E_UPDATER__) window.fetch = window.__ARLET_E2E_UPDATER__.native;
      location.hash = "#/home";
      return true;`);
    await fixtureCall(page, "reset");
    await page.send("Page.reload", { ignoreCache: true });
    await sleep(1000);
    const ready = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__ && document.querySelector(".app-shell .player-bar") && document.querySelector(".titlebar-status")?.textContent.includes("Connected")`,
      30_000,
    );
    check("save-queue reloads signed in after the update prompt", ready);
    if (ready) await leaveNoParkedQueue(page);
  }
}

/** Save as playlist on Home loads the folder tree for its Folder select. */
async function folderTreeInDialog(page, check) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await page.evaluate(`
    for (const section of ["playlists", "playlist-folder:root"]) {
      await window.__TAURI_INTERNALS__.invoke("library_cache_clear_section", {
        scope: "current-account",
        section,
      });
    }
    return true;`);
  const reloaded = await reloadWithFixtureOptions(page, { libraryView: true });
  const connected = await waitFor(
    page,
    `document.querySelector(".titlebar-status")?.textContent.includes("Connected")`,
    15_000,
  );
  await fixtureCall(page, "configure", [
    { delayPaths: ["/children"], delayMs: 800 },
  ]);
  await fixtureCall(page, "seedQueue", [SHORT_QUEUE]);
  const drawer = await openQueue(page);
  const mark = (await snapshot(page)).requests.length;
  await page.evaluate(`
    [...document.querySelectorAll(".queue-toolbar button")]
      .find((node) => node.textContent.trim() === "Save as playlist")?.click();
    return true;`);
  const formShown = await waitFor(
    page,
    `document.querySelector(".playlist-dialog-form select")`,
    10_000,
  );
  const loadingOption = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-form select option")].some((node) => node.textContent.includes("Loading folders"))`,
    5_000,
  );
  const folderShown = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-form select option")].some((node) => node.textContent.includes("Road Trip"))`,
    15_000,
  );
  const folderRead = (await snapshot(page)).requests
    .slice(mark)
    .some(
      (request) =>
        request.method === "GET" &&
        request.path.includes("/v1/me/library/playlist-folders"),
    );
  check(
    "Save as playlist on Home loads the folder tree when it is missing",
    reloaded &&
      connected &&
      drawer &&
      formShown &&
      loadingOption &&
      folderShown &&
      folderRead,
    {
      reloaded,
      connected,
      drawer,
      formShown,
      loadingOption,
      folderShown,
      folderRead,
    },
  );
  await page.evaluate(`
    document.querySelector('[aria-label="Close playlist dialog"]')?.click();
    window.__ARLET_E2E_MUSIC__.configure({ delayPaths: [], delayMs: 800 });
    return true;`);
  await waitFor(page, `!document.querySelector(".playlist-dialog-backdrop")`);
  await fixtureCall(page, "reset");
  await dismissToasts(page);
}

/** A created playlist and an added track show at once and are read again later. */
async function delayedAppleIndex(page, check) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  const loaded = await reloadWithFixtureOptions(page, {
    hidePlaylistChanges: true,
  });
  const connected = await waitFor(
    page,
    `document.querySelector(".titlebar-status")?.textContent.includes("Connected")`,
    15_000,
  );
  await page.evaluate(
    `localStorage.removeItem("arlet.library.view.v1"); location.hash = "#/library/playlists"; return true;`,
  );
  const listed = await waitFor(
    page,
    `document.querySelector(".playlist-tree")`,
    15_000,
  );
  await fixtureCall(page, "seedQueue", [SHORT_QUEUE]);
  const drawer = await openQueue(page);
  const savedAt = Date.now();
  const save = await submitSave(page, "Hidden Playlist", SHORT_QUEUE);
  const savedSnapshot = await snapshot(page);
  const created = savedSnapshot.playlistMutations.created[0];
  const createdId = created?.id ?? null;
  const cardSoon =
    createdId !== null &&
    (await waitFor(
      page,
      `document.querySelector('.playlist-tree [data-context-id="${createdId}"]') !== null`,
      1200,
    ));
  const mark = savedSnapshot.requests.length;
  const retrySeen =
    createdId !== null &&
    (await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${mark}).some((request) => request.method === "GET" && request.path.split("?")[0] === "/v1/me/library/playlists" && request.completedAt && request.startedAt >= ${savedAt} + 2500)`,
      7_000,
    ));
  const cardStill =
    createdId !== null &&
    (await page.evaluate(
      `return document.querySelector('.playlist-tree [data-context-id="${createdId}"]') !== null;`,
    ));
  check(
    "a created playlist shows at once and its list is read again after Apple's delay",
    loaded &&
      connected &&
      listed &&
      drawer &&
      save.closed &&
      createdId !== null &&
      cardSoon &&
      retrySeen &&
      cardStill,
    {
      loaded,
      connected,
      listed,
      drawer,
      closed: save.closed,
      createdId,
      cardSoon,
      retrySeen,
      cardStill,
    },
  );

  const loadedTrack = await reloadWithFixtureOptions(page, {});
  const trackConnected = await waitFor(
    page,
    `document.querySelector(".titlebar-status")?.textContent.includes("Connected")`,
    15_000,
  );
  // The reload restored a parked queue; provider events stay ignored until a
  // Play replaces it, so seedQueue alone would not reach the app.
  await leaveNoParkedQueue(page);
  await fixtureCall(page, "seedQueue", [SHORT_QUEUE]);
  const trackDrawer = await openQueue(page);
  const trackSave = await submitSave(page, "Track Target", SHORT_QUEUE);
  const trackCreated = (await snapshot(page)).playlistMutations.created[0];
  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    return true;`);
  await sleep(2100);
  await fixtureCall(page, "configure", [{ hidePlaylistChanges: true }]);
  await clickMenuItem(page, "song-a", "add-to-playlist");
  const picker = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-option")].some((node) => node.textContent.includes("Track Target"))`,
    15_000,
  );
  const addAt = Date.now();
  await page.evaluate(`
    [...document.querySelectorAll(".playlist-dialog-option")]
      .find((node) => node.textContent.includes("Track Target"))?.click();
    return true;`);
  const addedClosed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
    8_000,
  );
  await page.evaluate(
    `location.hash = "#/playlist/${trackCreated?.id ?? "saved-playlist-1"}"; return true;`,
  );
  const detailTitled = await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent === "Track Target"`,
    15_000,
  );
  const addedRow = await waitFor(
    page,
    `${LAST_ROW_NUMBER} === "${String(SHORT_QUEUE + 1).padStart(2, "0")}"`,
    10_000,
  );
  const retryRead = (await snapshot(page)).requests.some(
    (request) =>
      request.method === "GET" &&
      request.path.includes("/tracks") &&
      request.startedAt >= addAt + 2500 &&
      request.completedAt,
  );
  check(
    "a song added to a playlist appears after the list is read again past Apple's delay",
    loadedTrack &&
      trackConnected &&
      trackDrawer &&
      trackSave.closed &&
      trackCreated !== undefined &&
      picker &&
      addedClosed &&
      detailTitled &&
      addedRow &&
      retryRead,
    {
      loadedTrack,
      trackConnected,
      trackDrawer,
      closed: trackSave.closed,
      picker,
      addedClosed,
      detailTitled,
      addedRow,
      retryRead,
    },
  );
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ hidePlaylistChanges: false });
    location.hash = "#/home";
    return true;`);
  await fixtureCall(page, "reset");
  await dismissToasts(page);
}

export async function runSaveQueue({ page, check }) {
  try {
    await leaveNoParkedQueue(page);
    await longSave(page, check);
    await shortSave(page, check);
    await partialSave(page, check);
    await rateLimitedSave(page, check);
    await uploadedSongSave(page, check);
    await accountChangeDuringSave(page, check);
    await accountChangeDuringAdd(page, check);
    await accountChangeRejectsBatch(page, check);
    await updatePrompt(page, check);
    await folderTreeInDialog(page, check);
    await delayedAppleIndex(page, check);
  } finally {
    await fixtureCall(page, "reset");
    await dismissToasts(page);
  }
}
