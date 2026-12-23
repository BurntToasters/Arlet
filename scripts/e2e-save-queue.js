// Saving a long queue as a playlist: one create with the first batch, then the
// remaining tracks in sequential add requests. A failed add keeps the playlist
// with what already arrived, reports the counts, and stops. The same scenario
// checks that a short save still goes out as one create with its tracks inline.
// Failure modes for an account change during a batched save or add: a later
// batch is posted with the new account's token, a rejected batch or finished
// save still refreshes the playlist on the new account, or the user is not told
// how many songs were saved before the account changed.

import { fixtureCall, sleep, waitFor } from "./e2e-helpers.js";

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
  const alreadyOpen = await waitFor(
    page,
    `document.querySelector(".queue-drawer[data-state='open']")`,
    2500,
  );
  if (!alreadyOpen) {
    await page.evaluate(
      `document.querySelector('button[aria-label="Toggle Playing Next"]')?.click(); return true;`,
    );
  }
  return waitFor(
    page,
    `document.querySelector(".queue-drawer[data-state='open'] .queue-toolbar")`,
    8000,
  );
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

const playlistReadsAfter = (snapshotValue, changedAt) =>
  snapshotValue.requests.filter(
    (request) => request.startedAt >= changedAt && isPlaylistRead(request),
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
  return { settings, ready, changedAt, clicked, completed };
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
  const readsAfter = playlistReadsAfter(result, changed.changedAt);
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
  const readsAfter = playlistReadsAfter(result, changed.changedAt);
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
  const readsAfter = playlistReadsAfter(result, changed.changedAt);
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

export async function runSaveQueue({ page, check }) {
  try {
    await longSave(page, check);
    await shortSave(page, check);
    await partialSave(page, check);
    await accountChangeDuringSave(page, check);
    await accountChangeDuringAdd(page, check);
    await accountChangeRejectsBatch(page, check);
  } finally {
    await fixtureCall(page, "reset");
    await dismissToasts(page);
  }
}
