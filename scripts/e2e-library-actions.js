#!/usr/bin/env node

import {
  sleep,
  waitFor as pollFor,
  leaveNoParkedQueue,
} from "./e2e-helpers.js";

// A queued song reads type "song", so only its i. ID says it is in the library.
const LIBRARY_SONG = "i.now-playing";
const LIBRARY_SONG_CATALOG_ID = "1700000010";
const CATALOG_SONG = "catalog-song";
const LIBRARY_SONG_PATH = `/v1/me/ratings/library-songs/${LIBRARY_SONG}`;
const CATALOG_SONG_PATH = `/v1/me/ratings/songs/${CATALOG_SONG}`;
const FAVORITES_PATH = "/v1/me/favorites";
const CANNOT_REMOVE =
  "Arlet couldn't remove this favorite. Remove it in Apple Music.";

// The now-playing star is the only Favorite/Undo favorite button in the player bar.
const FAVORITE_BUTTON = `[...document.querySelectorAll('.player-bar button')].find((button) => ['Favorite', 'Undo favorite'].includes(button.getAttribute('aria-label')))`;

const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 100);

async function snapshot(page) {
  return page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();");
}

function mutationsAt(requests, path) {
  return requests.filter(
    (request) => request.method !== "GET" && request.path === path,
  );
}

/** Favorite and rating writes, in the order sent. */
function writesIn(requests) {
  return requests.filter(
    (request) =>
      request.method !== "GET" &&
      (request.path === FAVORITES_PATH ||
        request.path.startsWith("/v1/me/ratings/")),
  );
}

/** `POST ids[songs]=1` for favorites; method and path for ratings. */
function describeWrite(request) {
  if (request.path !== FAVORITES_PATH) {
    return `${request.method} ${request.path}`;
  }
  const ids = Object.entries(request.query ?? {})
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  return `${request.method} ${ids}`;
}

function favoriteIs(label, pressed) {
  // The label changes, so the state is the is-active class, not aria-pressed.
  return `(${FAVORITE_BUTTON})?.getAttribute('aria-label') === '${label}' && (${FAVORITE_BUTTON})?.classList.contains('is-active') === ${pressed} && !(${FAVORITE_BUTTON})?.hasAttribute('aria-pressed')`;
}

function toastIncludes(text) {
  return `[...document.querySelectorAll('.action-toast-message')].some((node) => node.textContent.includes(${JSON.stringify(text)}))`;
}

async function openMenu(page, id) {
  await page.evaluate(
    `window.__ARLET_E2E_MUSIC__.selectContext(${JSON.stringify(id)}); return true;`,
  );
  return waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="favorite"]')`,
  );
}

function menuLabel(page, item) {
  return page.evaluate(
    `return document.querySelector('.context-menu [data-menu-item="${item}"] span')?.textContent ?? null;`,
  );
}

function menuHas(page, item) {
  return page.evaluate(
    `return Boolean(document.querySelector('.context-menu [data-menu-item="${item}"]'));`,
  );
}

function clickMenu(page, item) {
  return page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="${item}"]')?.click(); return true;`,
  );
}

const QUEUE_ITEMS = ["play-now", "play-next", "play-later", "add-to-playlist"];

async function closeMenu(page) {
  await page.evaluate(
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;`,
  );
  return waitFor(page, `!document.querySelector(".context-menu")`);
}

/**
 * Failure modes: a song with no catalog ID offers Start station, which cannot
 * work; a row marked unavailable offers to play or add it.
 */
async function checkOfferedActions(page, check) {
  await openMenu(page, "i.library-only");
  const libraryOnlyStation = await menuHas(page, "start-station");
  await closeMenu(page);
  await openMenu(page, CATALOG_SONG);
  const catalogStation = await menuHas(page, "start-station");
  await closeMenu(page);
  check(
    "Start station is offered only for a song the catalog has",
    catalogStation && !libraryOnlyStation,
    { catalogStation, libraryOnlyStation },
  );

  await page.evaluate(`
    const row = document.createElement("div");
    row.id = "e2e-unplayable-row";
    Object.assign(row.dataset, { contextKind: "track", contextId: "song-a", contextTitle: "Track A", contextPlayable: "false" });
    document.body.append(row);
    window.dispatchEvent(new CustomEvent("arlet:open-context-menu", { detail: { target: row, x: 8, y: 8 } }));
    return true;`);
  let offered = [];
  try {
    await waitFor(
      page,
      `document.querySelector('.context-menu [data-menu-item="favorite"]')`,
    );
    offered = await page.evaluate(
      `return [...document.querySelectorAll(".context-menu [data-menu-item]")].map((node) => node.dataset.menuItem);`,
    );
  } finally {
    await closeMenu(page);
    await page.evaluate(
      `document.getElementById("e2e-unplayable-row")?.remove(); return true;`,
    );
  }
  check(
    "a song marked unavailable offers no playing, queueing or playlist action",
    offered.includes("favorite") &&
      !offered.some((item) => QUEUE_ITEMS.includes(item)),
    { offered },
  );
}

/**
 * Apple answers a playlist search with more matches than its default page of
 * five. Failure mode: the picker drops some or they cannot be scrolled to.
 */
async function checkPlaylistSearch(page, check) {
  const count = 12;
  await page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const native = api.music;
    window.__ARLET_E2E_SEARCH__ = { api, native };
    const data = Array.from({ length: ${count} }, (_, index) => ({
      id: "p.many-" + index,
      type: "library-playlists",
      attributes: { name: "Manymatch " + (index + 1), canEdit: true },
    }));
    api.music = async (path, query, options) =>
      String(path).startsWith("/v1/me/library/search") && query?.term === "manymatch"
        ? { data: { results: { "library-playlists": { data } } } }
        : native(path, query, options);
    window.dispatchEvent(new CustomEvent("arlet:playlist-dialog", { detail: { mode: "picker", tracks: [{ id: "song-a", title: "Track A", artistName: "Fixture Artist" }] } }));
    return true;`);
  let shown = false;
  let lastReachable = false;
  try {
    await waitFor(
      page,
      `document.querySelector(".playlist-dialog-search input")`,
    );
    await page.evaluate(`
      const input = document.querySelector(".playlist-dialog-search input");
      input.value = "manymatch";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;`);
    shown = await waitFor(
      page,
      `document.querySelectorAll(".playlist-dialog-option").length === ${count}`,
    );
    lastReachable = await page.evaluate(`
      const last = [...document.querySelectorAll(".playlist-dialog-option")].at(-1);
      if (!last) return false;
      last.scrollIntoView({ block: "nearest" });
      const rect = last.getBoundingClientRect();
      return last.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));`);
  } finally {
    await page.evaluate(`
      const patched = window.__ARLET_E2E_SEARCH__;
      if (patched) patched.api.music = patched.native;
      delete window.__ARLET_E2E_SEARCH__;
      document.querySelector('[aria-label="Close playlist dialog"]')?.click();
      return true;`);
  }
  check("Add to playlist search lists every match", shown && lastReachable, {
    shown,
    lastReachable,
  });
}

const dismissToasts = (page) =>
  page.evaluate(`
    for (const button of document.querySelectorAll(".action-toast button")) button.click();
    return true;`);

const toastCount = (page) =>
  page.evaluate(
    `return document.querySelectorAll(".action-toast-message").length;`,
  );

/** A fresh app: no remembered ratings or writes. */
async function reloadApp(page) {
  await page.evaluate("location.hash = '#/home'; return true;");
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  return waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__ && document.querySelector('.app-shell .player-bar') && document.querySelector('.titlebar-status')?.textContent.includes('Connected')`,
    30_000,
  );
}

/** Picks a menu item and returns the writes it sent, once they are answered. */
async function chooseAndWait(page, id, item, count) {
  const mark = (await snapshot(page)).requests.length;
  await openMenu(page, id);
  await clickMenu(page, item);
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${mark}).filter((r) => r.method !== "GET" && (r.path === "${FAVORITES_PATH}" || r.path.startsWith("/v1/me/ratings/")) && (r.completedAt || r.error)).length >= ${count}`,
  );
  await sleep(300);
  return writesIn((await snapshot(page)).requests.slice(mark)).map(
    describeWrite,
  );
}

/** The menu's labels after the lookup that opening it starts has answered. */
async function labelsAfterLookup(page, id) {
  const mark = (await snapshot(page)).requests.length;
  await openMenu(page, id);
  const read = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${mark}).some((r) => r.query?.extend === "inFavorites" && String(r.query.ids).split(",").includes(${JSON.stringify(id)}) && r.completedAt)`,
  );
  await sleep(300);
  const labels = {
    read,
    favorite: await menuLabel(page, "favorite"),
    dislike: await menuLabel(page, "dislike"),
  };
  await closeMenu(page);
  return labels;
}

async function menuLabels(page, id) {
  await openMenu(page, id);
  const labels = {
    favorite: await menuLabel(page, "favorite"),
    dislike: await menuLabel(page, "dislike"),
  };
  await closeMenu(page);
  return labels;
}

/**
 * Failure modes: a favorite goes to the ratings service or under the wrong ID;
 * the two writes of a swap go out of order, or a half-done swap shows the old
 * value; a refused removal loses the star; a lagging read flips a fresh write;
 * a favorite Apple reports only as inFavorites has no star; an answer without
 * the attribute hides a rating.
 */
async function checkFavoritesService(page, check) {
  const same = (actual, expected) =>
    JSON.stringify(actual) === JSON.stringify(expected);
  const ratingPath = (id) => `/v1/me/ratings/library-songs/${id}`;
  await reloadApp(page);
  try {
    await leaveNoParkedQueue(page);

    const linked = await chooseAndWait(page, "get-info-song", "favorite", 1);
    check(
      "Favorite on a library song with a catalog ID sends ids[songs] with that ID",
      same(linked, ["POST ids[songs]=1700000001"]),
      { linked },
    );

    const bare = "i.library-only";
    const added = await chooseAndWait(page, bare, "favorite", 1);
    check(
      "Favorite on a library song without a catalog ID sends ids[library-songs]",
      same(added, [`POST ids[library-songs]=${bare}`]),
      { added },
    );
    const removed = await chooseAndWait(page, bare, "favorite", 1);
    const afterRemove = await labelsAfterLookup(page, bare);
    check(
      "Undo favorite sends DELETE and the star stays off after a new lookup",
      same(removed, [`DELETE ids[library-songs]=${bare}`]) &&
        afterRemove.read &&
        afterRemove.favorite === "Favorite",
      { removed, afterRemove },
    );

    const disliked = await chooseAndWait(page, "song-c", "dislike", 1);
    const swapped = await chooseAndWait(page, "song-c", "favorite", 2);
    check(
      "Favorite on a disliked song clears the dislike, then favorites",
      same(disliked, [`PUT ${ratingPath("song-c")}`]) &&
        same(swapped, [
          `DELETE ${ratingPath("song-c")}`,
          "POST ids[library-songs]=song-c",
        ]),
      { disliked, swapped },
    );
    const back = await chooseAndWait(page, "song-c", "dislike", 2);
    check(
      "Dislike on a favorite removes the favorite, then rates",
      same(back, [
        "DELETE ids[library-songs]=song-c",
        `PUT ${ratingPath("song-c")}`,
      ]),
      { back },
    );

    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.configure({ failPaths: [{ path: "${FAVORITES_PATH}", method: "POST", status: 500 }] });
      return true;`);
    await dismissToasts(page);
    const half = await chooseAndWait(page, "song-c", "favorite", 2);
    const halfToasts = await toastCount(page);
    const halfLabels = await menuLabels(page, "song-c");
    check(
      "a second write that fails leaves neither favorite nor dislike set",
      half.length === 2 &&
        halfToasts === 1 &&
        halfLabels.favorite === "Favorite" &&
        halfLabels.dislike === "Dislike",
      { half, halfToasts, halfLabels },
    );

    await dismissToasts(page);
    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.configure({ rejectPaths: ["${FAVORITES_PATH}"] });
      return true;`);
    const refused = await chooseAndWait(page, "song-f", "favorite", 1);
    const refusedToasts = await toastCount(page);
    const refusedLabels = await menuLabels(page, "song-f");
    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.configure({ rejectPaths: [] });
      return true;`);
    check(
      "a rejected favorite rolls back with one message and is not retried",
      same(refused, ["POST ids[library-songs]=song-f"]) &&
        refusedToasts === 1 &&
        refusedLabels.favorite === "Favorite",
      { refused, refusedToasts, refusedLabels },
    );

    await chooseAndWait(page, "album-a", "favorite", 1);
    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.configure({ failPaths: [{ path: "${FAVORITES_PATH}", method: "DELETE", status: 404 }] });
      return true;`);
    await dismissToasts(page);
    const unremovable = await chooseAndWait(page, "album-a", "favorite", 1);
    const unremovableShown = await waitFor(page, toastIncludes(CANNOT_REMOVE));
    const unremovableLabels = await menuLabels(page, "album-a");
    check(
      "a 404 on the removal shows the message and keeps the star",
      same(unremovable, ["DELETE ids[library-songs]=album-a"]) &&
        unremovableShown &&
        unremovableLabels.favorite === "Undo favorite",
      { unremovable, unremovableShown, unremovableLabels },
    );
    await dismissToasts(page);

    await chooseAndWait(page, "album-b", "favorite", 1);
    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.configure({ favorites: { "library-songs:album-b": false } });
      return true;`);
    const lagging = await labelsAfterLookup(page, "album-b");
    check(
      "a lookup that contradicts a fresh write does not flip the star",
      lagging.read && lagging.favorite === "Undo favorite",
      lagging,
    );

    await page.evaluate(`
      const fixture = window.__ARLET_E2E_MUSIC__;
      fixture.configure({ favorites: { "library-songs:album-c": true } });
      fixture.setCurrentTrack("album-c");
      return true;`);
    const flagOnly = await waitFor(page, favoriteIs("Undo favorite", "true"));
    check(
      "an item that is a favorite only through inFavorites has a star",
      flagOnly,
      {
        flagOnly,
      },
    );

    await page.evaluate(`
      const fixture = window.__ARLET_E2E_MUSIC__;
      fixture.configure({ favorites: {}, omitInFavorites: true, ratings: { "library-songs:i.rating-only": 1 } });
      fixture.setCurrentTrack("i.rating-only");
      return true;`);
    const ratingOnly = await waitFor(page, favoriteIs("Undo favorite", "true"));
    check("without the inFavorites attribute the rating decides", ratingOnly, {
      ratingOnly,
    });
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.reset();
      return true;`);
    await reloadApp(page);
    await leaveNoParkedQueue(page);
  }
}

/** Favorite, Dislike, Add to library, and rollback against the injected MusicKit fixture. */
export async function runLibraryActions({ page, check }) {
  await leaveNoParkedQueue(page);
  await page.evaluate(`
    const fixture = window.__ARLET_E2E_MUSIC__;
    fixture.reset();
    fixture.setCurrentTrack("${LIBRARY_SONG}");
    return true;
  `);
  const ratingLoaded = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((r) => r.method === "GET" && r.path === "/v1/me/ratings/library-songs")`,
  );
  const favoriteReady = await waitFor(page, favoriteIs("Favorite", "false"));
  const flagRead = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((r) => r.path === "/v1/me/library/songs" && r.query?.extend === "inFavorites" && r.query?.ids === "${LIBRARY_SONG}")`,
  );
  const loaded = await snapshot(page);
  const loadRequest = loaded.requests.find(
    (request) => request.path === "/v1/me/ratings/library-songs",
  );
  check(
    "now-playing track loads its rating and inFavorites from the library-songs paths",
    ratingLoaded &&
      flagRead &&
      favoriteReady &&
      loadRequest?.method === "GET" &&
      loadRequest.query?.ids === LIBRARY_SONG,
    { requests: loaded.requests },
  );

  await page.evaluate(`${FAVORITE_BUTTON}?.click(); return true;`);
  const favorited = await waitFor(page, favoriteIs("Undo favorite", "true"));

  const libraryMenuOpen = await openMenu(page, LIBRARY_SONG);
  const libraryMenu = {
    favorite: await menuLabel(page, "favorite"),
    dislike: await menuLabel(page, "dislike"),
    addToLibrary: await menuHas(page, "add-to-library"),
  };
  check(
    "library song menu shows Undo favorite and Dislike but no Add to library",
    libraryMenuOpen &&
      libraryMenu.favorite === "Undo favorite" &&
      libraryMenu.dislike === "Dislike" &&
      libraryMenu.addToLibrary === false,
    libraryMenu,
  );
  await clickMenu(page, "dislike");

  await openMenu(page, LIBRARY_SONG);
  const dislikeLabel = await menuLabel(page, "dislike");
  await clickMenu(page, "dislike");
  const cleared = await waitFor(page, favoriteIs("Favorite", "false"));
  // The star moves at once; the four writes follow one another.
  await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.filter((r) => r.method !== "GET" && (r.path === "${FAVORITES_PATH}" || r.path === "${LIBRARY_SONG_PATH}") && r.completedAt).length >= 4`,
  );

  const afterClear = await snapshot(page);
  const songWrites = writesIn(afterClear.requests).map(describeWrite);
  check(
    "Favorite, Dislike, then clear send a favorite, its removal, a rating and its removal",
    favorited &&
      dislikeLabel === "Remove dislike" &&
      cleared &&
      JSON.stringify(songWrites) ===
        JSON.stringify([
          // The player and the menu row both have the catalog ID.
          `POST ids[songs]=${LIBRARY_SONG_CATALOG_ID}`,
          `DELETE ids[songs]=${LIBRARY_SONG_CATALOG_ID}`,
          `PUT ${LIBRARY_SONG_PATH}`,
          `DELETE ${LIBRARY_SONG_PATH}`,
        ]) &&
      mutationsAt(afterClear.requests, LIBRARY_SONG_PATH)[0]?.body?.attributes
        ?.value === -1,
    { dislikeLabel, songWrites },
  );

  await openMenu(page, CATALOG_SONG);
  const catalogMenuFavorite = await menuLabel(page, "favorite");
  const catalogAddVisible = await menuHas(page, "add-to-library");
  await clickMenu(page, "favorite");
  const catalogFavorited = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((r) => r.method === "POST" && r.path === "${FAVORITES_PATH}" && r.query?.["ids[songs]"] === "${CATALOG_SONG}" && r.completedAt)`,
  );
  const catalogRatingWrites = mutationsAt(
    (await snapshot(page)).requests,
    CATALOG_SONG_PATH,
  );
  check(
    "catalog song Favorite sends ids[songs] to the favorites service and no rating",
    catalogMenuFavorite === "Favorite" &&
      catalogAddVisible &&
      catalogFavorited &&
      catalogRatingWrites.length === 0,
    { menuFavorite: catalogMenuFavorite, addVisible: catalogAddVisible },
  );

  // Recently Added was just read, so only the add can make it stale.
  const recentVisit = (await snapshot(page)).requests.length;
  await page.evaluate(`location.hash = "#/library/recent"; return true;`);
  const recentShown = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${recentVisit}).some((r) => r.path.startsWith("/v1/me/library/recently-added") && r.completedAt)`,
  );
  await sleep(1500);
  await page.evaluate(`location.hash = "#/settings"; return true;`);

  await openMenu(page, CATALOG_SONG);
  await clickMenu(page, "add-to-library");
  const addRequested = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((r) => r.method === "POST" && r.path === "/v1/me/library")`,
  );
  const afterAdd = await snapshot(page);
  const adds = afterAdd.requests.filter(
    (r) => r.method === "POST" && r.path === "/v1/me/library",
  );
  check(
    "Add to library sends exactly one POST with ids[songs]",
    addRequested &&
      adds.length === 1 &&
      adds[0].query?.["ids[songs]"] === CATALOG_SONG,
    { adds: adds.map((r) => ({ query: r.query, method: r.method })) },
  );

  const recentMark = afterAdd.requests.length;
  await page.evaluate(`location.hash = "#/library/recent"; return true;`);
  const reread = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${recentMark}).some((r) => r.path.startsWith("/v1/me/library/recently-added"))`,
    6_000,
  );
  check(
    "Recently Added is read again on its next visit after Add to library",
    recentShown && reread,
    { recentShown, reread },
  );

  // A rejected change must roll back to the server value and report a toast.
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ rejectPaths: ["${FAVORITES_PATH}"] });
    return true;
  `);
  // Count only the mutations this click sends, so each check stands alone.
  const catalogBefore = writesIn((await snapshot(page)).requests).length;
  await openMenu(page, CATALOG_SONG);
  await clickMenu(page, "favorite");
  const catalogToast = await waitFor(
    page,
    toastIncludes(`Fixture request rejected: ${FAVORITES_PATH}`),
  );
  await openMenu(page, CATALOG_SONG);
  const rolledBackLabel = await menuLabel(page, "favorite");
  const afterCatalogReject = await snapshot(page);
  const catalogSent = writesIn(afterCatalogReject.requests).slice(
    catalogBefore,
  );
  check(
    "rejected Undo favorite rolls back, reports a toast, and is not retried",
    catalogToast &&
      rolledBackLabel === "Undo favorite" &&
      catalogSent.length === 1 &&
      catalogSent[0].method === "DELETE",
    {
      rolledBackLabel,
      sent: catalogSent.map((r) => ({ method: r.method, error: r.error })),
    },
  );

  await dismissToasts(page);
  const favoriteBefore = writesIn((await snapshot(page)).requests).length;
  await page.evaluate(`${FAVORITE_BUTTON}?.click(); return true;`);
  const favoriteToast = await waitFor(
    page,
    toastIncludes(`Fixture request rejected: ${FAVORITES_PATH}`),
  );
  const favoriteRolledBack = await waitFor(
    page,
    favoriteIs("Favorite", "false"),
  );
  const afterFavoriteReject = await snapshot(page);
  const favoriteSent = writesIn(afterFavoriteReject.requests).slice(
    favoriteBefore,
  );
  check(
    "rejected Favorite button rolls back the toggle and sends one POST",
    favoriteToast &&
      favoriteRolledBack &&
      favoriteSent.length === 1 &&
      favoriteSent[0].method === "POST",
    { sent: favoriteSent.map((r) => ({ method: r.method, error: r.error })) },
  );

  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ rejectPaths: [] });
    return true;
  `);

  // A library song can be queued by its catalog ID. Lookups must follow the
  // ID, not where the song was picked.
  const MIXED_ID = "1456789835";
  await page.evaluate(`
    const fixture = window.__ARLET_E2E_MUSIC__;
    fixture.reset();
    fixture.setCurrentTrack("${MIXED_ID}");
    return true;
  `);
  const mixedRated = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((r) => r.method === "GET" && r.path.startsWith("/v1/me/ratings/"))`,
  );
  await sleep(600);
  const mixed = await snapshot(page);
  const ratingPaths = mixed.requests
    .filter((r) => r.path.startsWith("/v1/me/ratings/"))
    .map((r) => r.path);
  check(
    "a song with a library type and a catalog ID is looked up as a catalog song",
    mixedRated &&
      ratingPaths.every((path) => path === "/v1/me/ratings/songs") &&
      !mixed.requests.some((r) =>
        r.path.startsWith(`/v1/me/library/songs/${MIXED_ID}`),
      ),
    { requests: mixed.requests.map((r) => r.path) },
  );

  // Apple names neither artist and the lookup fails: show the song's own
  // artist text, never "Artist 1, Artist 2".
  await page.evaluate(`
    const fixture = window.__ARLET_E2E_MUSIC__;
    fixture.reset();
    fixture.configure({ rejectPaths: ["/songs/nav-unnamed"] });
    fixture.setCurrentTrack("nav-unnamed");
    return true;
  `);
  const unnamedShown = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Navigation Unnamed Artists"`,
  );
  await sleep(800);
  const artistText = await page.evaluate(
    `return document.querySelector(".player-bar .player-track-links")?.textContent ?? null;`,
  );
  check(
    "artists Apple did not name show as the song's artist text",
    unnamedShown &&
      artistText === "Fixture Artist" &&
      !/Artist \d/u.test(String(artistText)),
    { artistText },
  );
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.configure({ rejectPaths: [] });
    return true;
  `);

  await checkOfferedActions(page, check);
  await checkPlaylistSearch(page, check);
  await checkFavoritesService(page, check);
}
