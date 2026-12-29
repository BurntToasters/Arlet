// Library loader hardening: a failed later detail page must not collapse a
// cached long playlist or overwrite its cache, and a failed favorites lookup
// must leave "Checking favorites…" instead of waiting forever.
// Failure modes: a repeated detail cursor replaces the cached full list and
// calls it fresh; a rejected native section replacement leaves the section
// missing; a 10,000-song playlist drops a song and caches as complete; a
// rate-limited or failing Apple answer ends a load or a Play that one more try
// would have finished, or repeats a change that must be sent once; a list or
// its offline copy shrinks to its first page, is paged again when unchanged, or
// is never refreshed; an empty playlist reads as an error, or an error as empty.

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { reloadWithFixtureOptions } from "./e2e-account-session.js";
import { fixtureCall, sleep, waitFor } from "./e2e-helpers.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const CACHE_SCOPE = "current-account";
const BIG_SECTION = "playlist:playlist-big";
const BIG_ITEM_COUNT = 1201;
const PLAY_LIMIT = 1200;
const REPEATED_SECTION = "playlist:playlist-1";
const REPEATED_ITEM_COUNT = 7;
const REPEATED_ROW = "06";
const TEN_THOUSAND_SECTION = "playlist:playlist-10000";
const TEN_THOUSAND_ITEM_COUNT = 10_001;
const TEN_THOUSAND_ROW = 10_000;
const ROAD_PLAYLISTS = 60;
const FAILED_PAGE_PATH = "playlist-big/tracks?offset=300";
const CLEANUP_SECTIONS = [BIG_SECTION, REPEATED_SECTION, TEN_THOUSAND_SECTION];
const RECENT_ADDED_PATH = "library/recently-added";
const RECENT_SEED = 600;
const BIG_OFFSET_PATH = "playlist-big/tracks?offset";
const BIG_OFFSET_REQUESTS = 3;
const SONG_COUNT = 120;
const SONGS_PATH = "/v1/me/library/songs";
const SONGS_PAGE_TWO = "library/songs?offset=100";
const LARGE_LIBRARY = 50_100;
const REOPEN_LIBRARY = 1_000;
const REOPEN_SAVED = 200;
const WHOLE_LIBRARY = 450;
const ALBUMS_PATH = "library/albums";
const VIEW_KEY = "arlet.library.view.v1";
const EMPTIED_SECTION = "playlist:saved-playlist-1";
const BROKEN_SECTION = "playlist:saved-playlist-2";
const CLEANUP_LISTS = [
  "playlist:catalog:pl.catalog-fixture",
  "album:album-1",
  "album:library-album-discover",
  "artist:library-artist-views",
  "playlists",
  "songs",
  "albums",
  "artists",
  "recent",
  EMPTIED_SECTION,
  BROKEN_SECTION,
];
const RECENT_PATH = "/v1/me/recent/played";
const ARTIST_VIEWS_PATH = "/v1/catalog/us/artists/artist-views";
const POLISH_PLAYLIST = "pl.polish-fixture";
const FAVORITES = {
  "library-albums:lib-library-albums-00003": 1,
  "library-albums:lib-library-albums-00044": 1,
};

const q = (value) => JSON.stringify(value);
const snapshot = (page) => fixtureCall(page, "snapshot");

// Scrolls the song list to the end and returns its last row number.
const lastRowNumber = `(() => {
  const scroller = document.querySelector(".content-scroll");
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
  const numbers = [...document.querySelectorAll(".library-row-number")];
  return numbers.at(-1)?.textContent?.trim() ?? null;
})()`;

const toolbarStatus = `document.querySelector("[data-library-loading-all]")?.textContent?.trim() ?? null`;
const resultCount = `document.querySelector(".library-result-count")?.textContent?.trim() ?? null`;

async function cacheSectionSummary(page, section) {
  return page.evaluate(`
    const cached = await window.__TAURI_INTERNALS__.invoke(
      "library_cache_read_section",
      { scope: ${q(CACHE_SCOPE)}, section: ${q(section)} },
    );
    if (!cached) return null;
    return {
      count: cached.items?.length ?? 0,
      next: cached.next ?? null,
      firstId: cached.items?.[0]?.id ?? null,
      lastId: cached.items?.at(-1)?.id ?? null,
    };`);
}

async function cacheCount(page, section) {
  return (await cacheSectionSummary(page, section))?.count ?? 0;
}

async function waitCacheCount(
  page,
  section,
  count,
  timeoutMs = 10_000,
  pollMs = 50,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await cacheCount(page, section)) === count) return true;
    await sleep(pollMs);
  }
  return false;
}

const staleNote = `[...document.querySelectorAll(".library-stale-note")].some((node) => node.textContent.includes("Refresh failed"))`;

async function open(page, hash) {
  await page.evaluate(`location.hash = ${q(hash)}; return true;`);
}

// Leaves a page and comes back, so its loader runs again.
async function reopen(page, hash) {
  await open(page, "#/settings");
  await sleep(200);
  await open(page, hash);
}

async function reloadApp(page) {
  await open(page, "#/home");
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  await waitFor(
    page,
    "window.__ARLET_E2E_MUSIC__ && document.querySelector('.app-shell .player-bar')",
    30_000,
  );
  // Home reads Recently Played only once the sign-in is ready.
  return waitFor(
    page,
    `${FIXTURE}.snapshot().requests.some((request) => request.path === ${q(RECENT_PATH)} && request.completedAt)`,
    30_000,
  );
}

async function clearSection(page, section) {
  await page.evaluate(`
    await window.__TAURI_INTERNALS__.invoke("library_cache_clear_section", {
      scope: ${q(CACHE_SCOPE)},
      section: ${q(section)},
    });
    return true;`);
}

async function replaceCache(page, section, items, next) {
  await page.evaluate(`
    await window.__TAURI_INTERNALS__.invoke("library_cache_replace_section", {
      scope: ${q(CACHE_SCOPE)},
      section: ${q(section)},
      pages: [{ items: ${q(items)}, next: ${q(next ?? null)}, updatedAt: Date.now() }],
    });
    return true;`);
}

// As after an edit on another device: the saved change marker is out of date.
async function markPlaylistChanged(page, section) {
  await page.evaluate(`
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const scope = ${q(CACHE_SCOPE)};
    const section = ${q(section)};
    const cached = await invoke("library_cache_read_section", { scope, section });
    const [header, ...rest] = cached.items;
    await invoke("library_cache_replace_section", {
      scope,
      section,
      pages: [{
        items: [{ ...header, trackCount: header.trackCount - 1 }, ...rest],
        updatedAt: cached.updatedAt,
      }],
    });
    return true;`);
}

async function requestsSince(page, mark, match) {
  const { requests } = await snapshot(page);
  return requests.slice(mark).filter(match);
}

const requestMark = async (page) => (await snapshot(page)).requests.length;

// Moves the wall clock past the age at which a list is refreshed again.
async function ageClock(page) {
  await page.evaluate(`
    window.__ARLET_E2E_CLOCK__ ??= Date.now;
    const shift = (window.__ARLET_E2E_CLOCK_SHIFT__ ?? 0) + 16 * 60 * 1000;
    window.__ARLET_E2E_CLOCK_SHIFT__ = shift;
    const real = window.__ARLET_E2E_CLOCK__;
    Date.now = () => real() + shift;
    return true;`);
}

async function restoreClock(page) {
  await page.evaluate(`
    if (window.__ARLET_E2E_CLOCK__) Date.now = window.__ARLET_E2E_CLOCK__;
    return true;`);
}

async function toggleFavorites(page) {
  await page.evaluate(
    `document.querySelector("button[data-library-favorites]")?.click(); return true;`,
  );
}

async function dismissToasts(page) {
  await page.evaluate(`
    for (const button of document.querySelectorAll(".action-toast button")) button.click();
    return true;`);
}

async function runDetailPaging(page, check) {
  await page.evaluate(
    `location.hash = "#/playlist/playlist-big"; return true;`,
  );
  const opened = await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent?.startsWith("Big Playlist")`,
    15_000,
  );
  const fullLoaded =
    opened &&
    (await waitFor(page, `${lastRowNumber} === "${PLAY_LIMIT}"`, 20_000));
  const fullCached = await waitCacheCount(
    page,
    BIG_SECTION,
    BIG_ITEM_COUNT,
    15_000,
  );
  check(
    "a long playlist opens with every page and a complete cache entry",
    opened && fullLoaded && fullCached,
    { opened, fullLoaded, fullCached },
  );

  const beforeReplace = await cacheSectionSummary(page, BIG_SECTION);
  const replaceErrors = await page.evaluate(`
    const reject = async (pages) => {
      try {
        await window.__TAURI_INTERNALS__.invoke("library_cache_replace_section", {
          scope: ${q(CACHE_SCOPE)},
          section: ${q(BIG_SECTION)},
          pages,
        });
        return null;
      } catch (error) {
        return String(error?.message ?? error);
      }
    };
    const invalid = await reject([
      {
        items: [{ id: "x".repeat(2049), type: "library-songs" }],
        updatedAt: Date.now(),
      },
    ]);
    const oversized = await reject([
      {
        items: Array.from({ length: 10001 }, (_, index) => ({
          id: "over-" + index,
          type: "library-songs",
        })),
        updatedAt: Date.now(),
      },
    ]);
    // The first page is written before the second is refused.
    const midWrite = await reject([
      {
        items: [{ id: "mid-write", type: "library-songs" }],
        updatedAt: Date.now(),
      },
      {
        cursor: "second",
        items: [{ id: "x".repeat(2049), type: "library-songs" }],
        updatedAt: Date.now(),
      },
    ]);
    return { invalid, oversized, midWrite };`);
  const afterReplace = await cacheSectionSummary(page, BIG_SECTION);
  check(
    "a rejected section replace leaves the previous cache intact",
    replaceErrors.invalid?.includes("Library cache") === true &&
      replaceErrors.oversized?.includes("Library cache") === true &&
      replaceErrors.midWrite?.includes("Library cache") === true &&
      beforeReplace?.count === BIG_ITEM_COUNT &&
      afterReplace?.count === beforeReplace.count &&
      afterReplace?.firstId === beforeReplace.firstId &&
      afterReplace?.lastId === beforeReplace.lastId &&
      afterReplace?.next === beforeReplace.next,
    { beforeReplace, afterReplace, replaceErrors },
  );

  await page.evaluate(`location.hash = "#/library/playlists"; return true;`);
  await sleep(200);
  // An unchanged full list is not paged again, so this one reads as changed.
  await markPlaylistChanged(page, BIG_SECTION);
  const before = (await snapshot(page)).requests.length;
  await fixtureCall(page, "configure", [
    { failNextLibraryPage: { path: FAILED_PAGE_PATH } },
  ]);
  await page.evaluate(
    `location.hash = "#/playlist/playlist-big"; return true;`,
  );
  const failed = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${before}).some((request) => request.failedPage === true)`,
    15_000,
  );
  const noteShown = await waitFor(
    page,
    `[...document.querySelectorAll(".library-stale-note")].some((node) => node.textContent.includes("Refresh failed"))`,
    10_000,
  );
  // The hook is one-shot, so an unexpected second page failure is a bug.
  const failedOnce =
    (await snapshot(page)).requests.filter(
      (request) => request.failedPage === true,
    ).length === 1;

  const stillFull = await waitFor(
    page,
    `${lastRowNumber} === "${PLAY_LIMIT}"`,
    5_000,
  );
  const lastRow = await page.evaluate(`return ${lastRowNumber};`);
  await sleep(300);
  const cacheKept = (await cacheCount(page, BIG_SECTION)) === BIG_ITEM_COUNT;
  check(
    "a failed later page keeps the cached full list and does not rewrite its cache",
    failed && noteShown && failedOnce && stillFull && cacheKept,
    { failed, noteShown, failedOnce, stillFull, lastRow, cacheKept },
  );

  await page.evaluate(`location.hash = "#/library/playlists"; return true;`);
  await sleep(200);
  await page.evaluate(
    `location.hash = "#/playlist/playlist-big"; return true;`,
  );
  const reopenedFull = await waitFor(
    page,
    `${lastRowNumber} === "${PLAY_LIMIT}"`,
    15_000,
  );
  const reopenedCache = await waitCacheCount(
    page,
    BIG_SECTION,
    BIG_ITEM_COUNT,
    10_000,
  );
  check(
    "reopening the playlist after the failed page still shows the full list",
    reopenedFull && reopenedCache,
    { reopenedFull, reopenedCache },
  );

  const refreshMark = (await snapshot(page)).requests.length;
  await fixtureCall(page, "configure", [
    { failNextLibraryPage: { path: FAILED_PAGE_PATH } },
  ]);
  await page.evaluate(
    `document.querySelector('button[aria-label="Refresh this page"]')?.click(); return true;`,
  );
  const refreshFailed = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${refreshMark}).some((request) => request.failedPage === true)`,
    15_000,
  );
  const refreshNote = await waitFor(
    page,
    `[...document.querySelectorAll(".library-stale-note")].some((node) => node.textContent.includes("Refresh failed"))`,
    10_000,
  );
  const refreshFull = await waitFor(
    page,
    `${lastRowNumber} === "${PLAY_LIMIT}"`,
    5_000,
  );
  const lastAfterRefresh = await page.evaluate(`return ${lastRowNumber};`);
  const cacheAfterRefresh = await cacheCount(page, BIG_SECTION);
  check(
    "an explicit refresh that fails on a later page keeps the full list and cache",
    refreshFailed &&
      refreshNote &&
      refreshFull &&
      cacheAfterRefresh === BIG_ITEM_COUNT,
    {
      refreshFailed,
      refreshNote,
      refreshFull,
      lastAfterRefresh,
      cacheAfterRefresh,
    },
  );
}

async function runRepeatedDetailCursor(page, check) {
  await fixtureCall(page, "configure", [{ repeatPlaylistCursor: false }]);
  await page.evaluate(`location.hash = "#/playlist/playlist-1"; return true;`);
  const opened = await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent?.includes("Fixture Playlist")`,
    15_000,
  );
  const fullLoaded =
    opened &&
    (await waitFor(page, `${lastRowNumber} === "${REPEATED_ROW}"`, 15_000));
  const fullCached = await waitCacheCount(
    page,
    REPEATED_SECTION,
    REPEATED_ITEM_COUNT,
    15_000,
  );

  await page.evaluate(`location.hash = "#/library/playlists"; return true;`);
  await sleep(200);
  await markPlaylistChanged(page, REPEATED_SECTION);
  await fixtureCall(page, "configure", [{ repeatPlaylistCursor: true }]);
  const mark = (await snapshot(page)).requests.length;
  await page.evaluate(`location.hash = "#/playlist/playlist-1"; return true;`);
  const repeatedRequest = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${mark}).some((request) => request.path.includes("playlist-1/tracks?offset=4"))`,
    15_000,
  );
  const noteShown = await waitFor(
    page,
    `[...document.querySelectorAll(".library-stale-note")].some((node) => node.textContent.includes("Refresh failed"))`,
    10_000,
  );
  const stillFull = await waitFor(
    page,
    `${lastRowNumber} === "${REPEATED_ROW}"`,
    5_000,
  );
  const lastRow = await page.evaluate(`return ${lastRowNumber};`);
  await sleep(300);
  const cacheKept =
    (await cacheCount(page, REPEATED_SECTION)) === REPEATED_ITEM_COUNT;
  check(
    "a repeated detail cursor keeps the cached full list and its cache entry",
    opened &&
      fullLoaded &&
      fullCached &&
      repeatedRequest &&
      noteShown &&
      stillFull &&
      cacheKept,
    {
      opened,
      fullLoaded,
      fullCached,
      repeatedRequest,
      noteShown,
      stillFull,
      lastRow,
      cacheKept,
    },
  );
  await fixtureCall(page, "configure", [{ repeatPlaylistCursor: false }]);
}

async function runTenThousandPlaylist(page, check) {
  await fixtureCall(page, "configure", [{ tenThousandPlaylist: true }]);
  await page.evaluate(
    `location.hash = "#/playlist/playlist-10000"; return true;`,
  );
  const opened = await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent?.includes("Ten Thousand Playlist")`,
    15_000,
  );
  const fullLoaded =
    opened &&
    (await waitFor(
      page,
      `${lastRowNumber} === "${TEN_THOUSAND_ROW}"`,
      30_000,
      200,
    ));
  const lastRow = await page.evaluate(`return ${lastRowNumber};`);
  const fullCached = await waitCacheCount(
    page,
    TEN_THOUSAND_SECTION,
    TEN_THOUSAND_ITEM_COUNT,
    20_000,
    250,
  );
  const cached = await cacheSectionSummary(page, TEN_THOUSAND_SECTION);
  check(
    "a 10,000-song playlist shows row 10,000 and caches 10,001 items",
    opened &&
      fullLoaded &&
      lastRow === "10000" &&
      fullCached &&
      cached?.count === TEN_THOUSAND_ITEM_COUNT &&
      cached.firstId === "playlist-10000" &&
      cached.lastId === "tenk-09999",
    {
      opened,
      fullLoaded,
      lastRow,
      fullCached,
      cached,
    },
  );
  await checkRowFocus(page, check);
  await fixtureCall(page, "configure", [{ tenThousandPlaylist: false }]);
}

// Failure modes: virtual rows do not say their place in the whole list; the
// focused row unmounts when scrolled out of view, or stays after focus leaves.
async function checkRowFocus(page, check) {
  const rows = ".library-track-list > li:not([aria-hidden])";
  const scrollTo = (end) =>
    page.evaluate(`
      const scroller = document.querySelector(".content-scroll");
      scroller.scrollTop = ${end ? "scroller.scrollHeight" : "0"};
      return true;`);
  const read = () =>
    page.evaluate(`
      const rows = [...document.querySelectorAll(${q(rows)})];
      const held = window.__ARLET_E2E_ROW__;
      return {
        first: Number(rows[0]?.getAttribute("aria-posinset")),
        last: Number(rows.at(-1)?.getAttribute("aria-posinset")),
        setsize: Number(rows[0]?.getAttribute("aria-setsize")),
        mounted: rows.length,
        heldFocused: held ? document.activeElement === held && held.isConnected : null,
      };`);
  // Without this, an unfocused window sends no focus events.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  try {
    await scrollTo(false);
    await waitFor(
      page,
      `document.querySelector(${q(rows)})?.getAttribute("aria-posinset") === "1"`,
      5_000,
    );
    await page.evaluate(`
      window.__ARLET_E2E_ROW__ = document.querySelector(${q(`${rows} .library-track-row`)});
      window.__ARLET_E2E_ROW__.focus();
      return true;`);
    await scrollTo(true);
    await waitFor(page, `${lastRowNumber} === "${TEN_THOUSAND_ROW}"`, 5_000);
    await sleep(200);
    const away = await read();
    await page.evaluate(`window.__ARLET_E2E_ROW__.blur(); return true;`);
    const released = await waitFor(
      page,
      `!window.__ARLET_E2E_ROW__.isConnected`,
      5_000,
    );
    check(
      "a focused row stays mounted out of view, and rows say their place",
      away.heldFocused &&
        away.first === 1 &&
        away.last === TEN_THOUSAND_ROW &&
        away.setsize === TEN_THOUSAND_ROW &&
        away.mounted < 200 &&
        released,
      { ...away, released },
    );
  } finally {
    await scrollTo(false);
    await page.evaluate(`delete window.__ARLET_E2E_ROW__; return true;`);
  }
}

async function runFavoritesFailure(page, check) {
  const ratings = FAVORITES;
  await fixtureCall(page, "configure", [
    { librarySize: ROAD_PLAYLISTS, ratings },
  ]);
  await page.evaluate(`location.hash = "#/library/albums"; return true;`);
  const refreshReady = await waitFor(
    page,
    `(() => {
      const button = document.querySelector('button[aria-label="Refresh library"]');
      return Boolean(button) && !button.disabled &&
        button.getAttribute("aria-disabled") !== "true";
    })()`,
    10_000,
  );
  if (refreshReady) {
    await page.evaluate(
      `document.querySelector('button[aria-label="Refresh library"]')?.click(); return true;`,
    );
  }
  const albumsShown = await waitFor(
    page,
    `document.querySelectorAll(".library-card").length === ${ROAD_PLAYLISTS}`,
    10_000,
  );
  const before = (await snapshot(page)).requests.length;
  await fixtureCall(page, "configure", [
    { rejectPaths: ["/v1/me/ratings/library-albums"] },
  ]);
  await toggleFavorites(page);
  const lookupFailed = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${before}).some((request) => request.path.includes("/v1/me/ratings/library-albums") && request.error)`,
    10_000,
  );
  const unblocked = await waitFor(
    page,
    `!(${toolbarStatus} ?? "").includes("Checking favorites")`,
    10_000,
  );
  const failedView = await page.evaluate(`
    return {
      status: ${toolbarStatus},
      count: ${resultCount},
      emptyTitle: document.querySelector(".empty-state h2")?.textContent ?? null,
      checking: document.body.textContent.includes("Checking favorites"),
    };`);
  check(
    "a failed favorites lookup leaves the spinner and shows a settled state",
    lookupFailed &&
      albumsShown &&
      unblocked &&
      failedView.status === "Could not check favorites" &&
      failedView.count === `0 of ${ROAD_PLAYLISTS}` &&
      failedView.emptyTitle === "No matches" &&
      !failedView.checking,
    { lookupFailed, unblocked, ...failedView },
  );

  await fixtureCall(page, "configure", [{ rejectPaths: [] }]);
  await toggleFavorites(page);
  await waitFor(
    page,
    `document.querySelector("button[data-library-favorites]")?.getAttribute("aria-pressed") === "false"`,
    5_000,
  );
  await toggleFavorites(page);
  const favoritesBack = await waitFor(
    page,
    `${resultCount} === "2 of ${ROAD_PLAYLISTS}"`,
    10_000,
  );
  await sleep(200);
  const favoriteTitles = await page.evaluate(`
    return [...document.querySelectorAll(".library-card-copy strong")]
      .map((node) => node.textContent);`);
  check(
    "favorites work again once the ratings lookup succeeds",
    favoritesBack &&
      favoriteTitles.length === 2 &&
      favoriteTitles.includes("Library Album 4") &&
      favoriteTitles.includes("Library Album 45"),
    { favoritesBack, favoriteTitles },
  );

  await fixtureCall(page, "configure", [
    { ratings: { "library-albums:lib-library-albums-00044": 1 } },
  ]);
  const refreshMark = await requestMark(page);
  await page.evaluate(
    `document.querySelector('button[aria-label="Refresh library"]')?.click(); return true;`,
  );
  const refreshRead = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${refreshMark}).some((request) => request.method === "GET" && request.path.includes("/v1/me/ratings/library-albums") && request.completedAt)`,
    10_000,
  );
  const refreshed = await waitFor(
    page,
    `${resultCount} === "1 of ${ROAD_PLAYLISTS}"`,
    15_000,
  );
  await sleep(200);
  const refreshedTitles = await page.evaluate(`
    return [...document.querySelectorAll(".library-card-copy strong")]
      .map((node) => node.textContent);`);
  check(
    "Refresh reads favorite stars again after a change on another device",
    refreshRead &&
      refreshed &&
      refreshedTitles.length === 1 &&
      refreshedTitles[0] === "Library Album 45",
    { refreshRead, refreshed, refreshedTitles },
  );
}

// Failure modes: a failed inFavorites read stores "not a favorite", hides the
// failure, or drops a rating of 1 that arrived in the same batch.
async function runInFavoritesFailure(page, check) {
  await page.evaluate(`localStorage.removeItem(${q(VIEW_KEY)}); return true;`);
  await reloadApp(page);
  await fixtureCall(page, "configure", [
    {
      librarySize: ROAD_PLAYLISTS,
      failFavoriteReads: true,
      favorites: { "library-albums:lib-library-albums-00003": true },
      ratings: { "library-albums:lib-library-albums-00044": 1 },
    },
  ]);
  await open(page, "#/library/albums");
  const albumsShown = await waitFor(
    page,
    `document.querySelector("button[data-library-favorites]") && document.querySelectorAll(".library-card").length === ${ROAD_PLAYLISTS}`,
    15_000,
  );
  const before = await requestMark(page);
  await toggleFavorites(page);
  const failed = await waitFor(
    page,
    `(${toolbarStatus} ?? "") === "Could not check favorites"`,
    15_000,
  );
  const ratingsRead = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${before}).some((request) => request.method === "GET" && request.path.includes("/v1/me/ratings/library-albums") && request.completedAt)`,
    5_000,
  );
  const favoritesFailed = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${before}).some((request) => request.path.includes("/v1/me/library/albums") && request.query?.extend === "inFavorites" && request.error)`,
    5_000,
  );
  const shown = await waitFor(
    page,
    `${resultCount} === "1 of ${ROAD_PLAYLISTS}"`,
    10_000,
  );
  await sleep(200);
  const failedTitles = await page.evaluate(`
    return [...document.querySelectorAll(".library-card-copy strong")]
      .map((node) => node.textContent);`);
  check(
    "a failed inFavorites read beside a good ratings read says so and keeps only rated stars",
    albumsShown &&
      failed &&
      ratingsRead &&
      favoritesFailed &&
      shown &&
      failedTitles.length === 1 &&
      failedTitles[0] === "Library Album 45",
    { albumsShown, failed, ratingsRead, favoritesFailed, shown, failedTitles },
  );
  await fixtureCall(page, "configure", [{ failFavoriteReads: false }]);
  await toggleFavorites(page);
  await waitFor(
    page,
    `document.querySelector("button[data-library-favorites]")?.getAttribute("aria-pressed") === "false"`,
    5_000,
  );
  await toggleFavorites(page);
  const recovered = await waitFor(
    page,
    `${resultCount} === "2 of ${ROAD_PLAYLISTS}"`,
    10_000,
  );
  await sleep(200);
  const recoveredTitles = await page.evaluate(`
    return [...document.querySelectorAll(".library-card-copy strong")]
      .map((node) => node.textContent);`);
  check(
    "the Favorites filter lists the favorite once the inFavorites read works",
    recovered &&
      recoveredTitles.includes("Library Album 4") &&
      recoveredTitles.includes("Library Album 45"),
    { recovered, recoveredTitles },
  );
  await page.evaluate(`localStorage.removeItem(${q(VIEW_KEY)}); return true;`);
}

// Failure modes: one 429 ends the load with "Refresh failed"; Retry-After is
// ignored and Apple is asked again too soon.
async function runRateLimitedPage(page, check) {
  // Neither the cache nor the running app may still hold the full list.
  await clearSection(page, BIG_SECTION);
  await reloadApp(page);
  const mark = (await snapshot(page)).requests.length;
  // Two seconds, so the header is told apart from the one-second default.
  await fixtureCall(page, "configure", [
    {
      failPaths: [
        { path: FAILED_PAGE_PATH, status: 429, retryAfter: 2, times: 1 },
      ],
    },
  ]);
  await page.evaluate(
    `location.hash = "#/playlist/playlist-big"; return true;`,
  );
  const fullCached = await waitCacheCount(
    page,
    BIG_SECTION,
    BIG_ITEM_COUNT,
    20_000,
  );
  const fullLoaded = await waitFor(
    page,
    `${lastRowNumber} === "${PLAY_LIMIT}"`,
    10_000,
  );
  const trace = await snapshot(page);
  const attempts = trace.requests
    .slice(mark)
    .filter((request) => request.path.includes(FAILED_PAGE_PATH));
  const waitedMs =
    attempts.length === 2
      ? attempts[1].startedAt - attempts[0].startedAt
      : null;
  const failedNote = await page.evaluate(
    `return [...document.querySelectorAll(".library-stale-note")].some((node) => node.textContent.includes("Refresh failed"));`,
  );
  check(
    "a library page answered 429 once loads after the Retry-After wait",
    fullCached &&
      fullLoaded &&
      trace.failPathHits.length === 1 &&
      attempts.length === 2 &&
      waitedMs >= 1900 &&
      !failedNote,
    {
      fullCached,
      fullLoaded,
      hits: trace.failPathHits,
      attempts: attempts.length,
      waitedMs,
      failedNote,
    },
  );
}

// Failure modes: a refused change is sent a second time, so Apple can apply it
// twice; the refusal is reported as success, or not reported at all.
async function runRateLimitedPost(page, check) {
  // A catalog song no other scenario adds; the app remembers what it added.
  await fixtureCall(page, "selectContext", ["top-3"]);
  const menuShown = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="add-to-library"]')`,
    10_000,
  );
  const mark = (await snapshot(page)).requests.length;
  await fixtureCall(page, "configure", [
    {
      failPaths: [
        {
          path: "/v1/me/library",
          method: "POST",
          status: 429,
          retryAfter: 1,
          times: 1,
        },
      ],
    },
  ]);
  await page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="add-to-library"]')?.click(); return true;`,
  );
  const reported = await waitFor(
    page,
    `document.querySelector(".action-toast:not(.action-toast-success)")`,
    10_000,
  );
  // Longer than a read would wait before trying again.
  await sleep(2500);
  const trace = await snapshot(page);
  const posts = trace.requests
    .slice(mark)
    .filter(
      (request) =>
        request.method === "POST" && request.path === "/v1/me/library",
    );
  const claimedSuccess = await page.evaluate(
    `return document.body.textContent.includes("Added to your library.");`,
  );
  check(
    "a change answered 429 is sent once and its failure is shown",
    menuShown &&
      reported &&
      posts.length === 1 &&
      trace.failPathHits.length === 1 &&
      !claimedSuccess,
    {
      menuShown,
      reported,
      posts: posts.length,
      hits: trace.failPathHits,
      claimedSuccess,
    },
  );
}

// Failure modes: one failed song lookup fails the whole Play; with the lookup
// failing twice, the single timed retry is missing and nothing starts.
async function runPlayDuringOutage(page, check, times, name) {
  await page.evaluate(`location.hash = "#/library/playlists"; return true;`);
  await sleep(200);
  await page.evaluate(`location.hash = "#/playlist/playlist-1"; return true;`);
  const rowsReady = await waitFor(
    page,
    // The cache count includes the playlist itself; the last row number does not.
    `document.querySelectorAll(".library-track-row").length === ${Number(REPEATED_ROW)}`,
    15_000,
  );
  await fixtureCall(page, "configure", [
    {
      failPaths: [{ path: "/v1/catalog/us/songs?ids=", status: 503, times }],
    },
  ]);
  await page.evaluate(
    `document.querySelectorAll(".library-track-row")[2]?.click(); return true;`,
  );
  const started = await waitFor(
    page,
    `${FIXTURE}.snapshot().queue.activeId === "song-c" && document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
    15_000,
  );
  const trace = await snapshot(page);
  check(name, rowsReady && started && trace.failPathHits.length === times, {
    rowsReady,
    started,
    hits: trace.failPathHits,
  });
}

// Failure modes: every visit downloads all of an unchanged playlist again;
// leaving the page does not stop the paging, or stopping writes a partial list.
async function runPlaylistRevisit(page, check) {
  // One full read first, so the saved list and its marker are current.
  await reopen(page, "#/playlist/playlist-big");
  await sleep(3000);
  await open(page, "#/library/playlists");
  await sleep(200);
  const mark = await requestMark(page);
  await open(page, "#/playlist/playlist-big");
  const firstRead = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${mark}).some((request) => request.path === "/v1/me/library/playlists/playlist-big/tracks" && request.completedAt)`,
    15_000,
  );
  await sleep(1000);
  const later = await requestsSince(page, mark, (request) =>
    request.path.includes(BIG_OFFSET_PATH),
  );
  const full = await waitFor(
    page,
    `${lastRowNumber} === "${PLAY_LIMIT}"`,
    5_000,
  );
  check(
    "reopening an unchanged long playlist reads its first page only",
    firstRead && full && later.length === 0,
    { firstRead, full, laterPages: later.length },
  );

  await open(page, "#/library/playlists");
  await markPlaylistChanged(page, BIG_SECTION);
  await fixtureCall(page, "configure", [
    { delayPaths: [BIG_OFFSET_PATH], delayMs: 1500 },
  ]);
  const leaveMark = await requestMark(page);
  await open(page, "#/playlist/playlist-big");
  const paging = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${leaveMark}).some((request) => request.path.includes(${q(BIG_OFFSET_PATH)}))`,
    15_000,
  );
  await open(page, "#/library/playlists");
  await sleep(2500);
  const afterLeave = await requestsSince(page, leaveMark, (request) =>
    request.path.includes(BIG_OFFSET_PATH),
  );
  const cacheKept = (await cacheCount(page, BIG_SECTION)) === BIG_ITEM_COUNT;
  await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);
  const backMark = await requestMark(page);
  await open(page, "#/playlist/playlist-big");
  const reread = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${backMark}).filter((request) => request.path.includes(${q(BIG_OFFSET_PATH)}) && request.completedAt).length === ${BIG_OFFSET_REQUESTS}`,
    20_000,
  );
  check(
    "leaving a playlist stops its paging, and reopening it loads every page",
    paging && afterLeave.length === 1 && cacheKept && reread,
    { paging, pagesAfterLeave: afterLeave.length, cacheKept, reread },
  );
}

// Apple's library playlists carry an edit time and no song count, and the
// fixture's list leaves playlist-big out. Stands in for both until a reload.
async function appleBigPlaylist(page, modified) {
  await page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const real = api.music;
    const modified = ${q(modified)};
    const dated = modified ? { lastModifiedDate: modified } : {};
    const plain = (item) => {
      const { trackCount, ...attributes } = item.attributes;
      return { ...item, attributes: { ...attributes, ...dated } };
    };
    api.music = async (path, query, options) => {
      const response = await real.call(api, path, query, options);
      const data = response?.data?.data;
      const base = String(path).split("?")[0];
      const answer = (items) => ({
        ...response,
        data: { ...response.data, data: items },
      });
      if (data && base === "/v1/me/library/playlists/playlist-big") {
        return answer(data.map(plain));
      }
      if (data && base === "/v1/me/library/playlists" && !options) {
        return answer([...data, {
          id: "playlist-big",
          type: "library-playlists",
          attributes: { name: "Big Playlist", ...dated },
        }]);
      }
      return response;
    };
    return true;`);
}

// Failure modes: a visit to Playlists strips what a playlist's own page saved,
// so an unchanged one is paged again; without a change time, one full read
// counts as current for the whole session.
async function runPlaylistSavedRows(page, check) {
  const playlist = "#/playlist/playlist-big";
  const listPath = "/v1/me/library/playlists";
  const firstPagePath = `${listPath}/playlist-big/tracks`;
  const laterPages = (mark) =>
    requestsSince(page, mark, (request) =>
      request.path.includes(BIG_OFFSET_PATH),
    );
  const requested = (mark, path) =>
    waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${mark}).some((request) => request.path === ${q(path)} && request.completedAt)`,
      15_000,
    );
  const readWhole = async (modified) => {
    await clearSection(page, BIG_SECTION);
    await reloadApp(page);
    await appleBigPlaylist(page, modified);
    await open(page, playlist);
    return waitCacheCount(page, BIG_SECTION, BIG_ITEM_COUNT, 30_000);
  };

  await clearSection(page, "playlists");
  const dated = await readWhole("2026-01-01T00:00:00Z");
  await open(page, "#/library/playlists");
  await sleep(1000);
  const listMark = await requestMark(page);
  await page.evaluate(
    `document.querySelector('button[aria-label="Refresh library"]')?.click(); return true;`,
  );
  const listed = await requested(listMark, listPath);
  await sleep(1000);
  const mark = await requestMark(page);
  await open(page, playlist);
  const first = await requested(mark, firstPagePath);
  await sleep(1000);
  const later = await laterPages(mark);
  check(
    "a visit to Playlists keeps the saved change time of a long playlist",
    dated && listed && first && later.length === 0,
    { dated, listed, first, laterPages: later.length },
  );

  const undated = await readWhole(null);
  await open(page, "#/settings");
  try {
    await ageClock(page);
    const ageMark = await requestMark(page);
    await open(page, playlist);
    const reread = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${ageMark}).filter((request) => request.path.includes(${q(BIG_OFFSET_PATH)}) && request.completedAt).length === ${BIG_OFFSET_REQUESTS}`,
      15_000,
    );
    check(
      "without a change time, a long playlist is read in full again after 15 minutes",
      undated && reread,
      { undated, reread, laterPages: (await laterPages(ageMark)).length },
    );
  } finally {
    await restoreClock(page);
  }
}

// Answers Songs as Apple would with a `total`, or without the songs from
// `heldBack` on until something is added. Stays until a reload.
async function appleSongs(page, { total, heldBack }) {
  await page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    window.__ARLET_E2E_SONGS__ ??= api.music;
    const real = window.__ARLET_E2E_SONGS__;
    const total = ${q(total ?? null)};
    const heldBack = ${q(heldBack ?? null)};
    let added = false;
    api.music = async (path, query, options) => {
      const base = String(path).split("?")[0];
      if (options?.fetchOptions?.method === "POST" && base === "/v1/me/library") {
        added = true;
      }
      const response = await real.call(api, path, query, options);
      const data = response?.data?.data;
      if (!data || base !== "/v1/me/library/songs" || query?.ids) return response;
      return {
        ...response,
        data: {
          ...response.data,
          data: heldBack && !added ? data.filter((item) => item.id < heldBack) : data,
          ...(total === null ? {} : { meta: { total } }),
        },
      };
    };
    return true;`);
}

const savedAlbums = (count) =>
  Array.from({ length: count }, (_, index) => ({
    id: `lib-library-albums-${String(index).padStart(5, "0")}`,
    type: "library-albums",
    title: `Saved album ${index + 1}`,
  }));

const albumOffsets = async (page, mark) =>
  (
    await requestsSince(page, mark, (request) =>
      request.path.includes(ALBUMS_PATH),
    )
  )
    .map((request) =>
      new URLSearchParams(request.path.split("?")[1] ?? "").get("offset"),
    )
    .filter(Boolean)
    .map(Number);

// Failure modes: reopening a list shown in part reads the whole library; a
// whole-list read, from a refresh or a sort, goes on after its page is left.
async function runListReopen(page, check) {
  await page.evaluate(`localStorage.removeItem(${q(VIEW_KEY)}); return true;`);
  await replaceCache(
    page,
    "albums",
    savedAlbums(REOPEN_SAVED),
    `/v1/me/library/albums?offset=${REOPEN_SAVED}&limit=100`,
  );
  await reloadApp(page);
  await fixtureCall(page, "configure", [{ librarySize: REOPEN_LIBRARY }]);
  const mark = await requestMark(page);
  await open(page, "#/library/albums");
  await sleep(4000);
  const opened = await albumOffsets(page, mark);
  const saved = await cacheCount(page, "albums");
  const moreMark = await requestMark(page);
  await page.evaluate(
    `const scroller = document.querySelector(".content-scroll"); scroller.scrollTop = scroller.scrollHeight; return true;`,
  );
  const grown = await waitCacheCount(page, "albums", REOPEN_SAVED + 100);
  const more = await albumOffsets(page, moreMark);
  check(
    "reopening a list shown in part reads that much again, and no more",
    opened.join() === "100" &&
      saved === REOPEN_SAVED &&
      grown &&
      more[0] === REOPEN_SAVED,
    { opened, saved, grown, more },
  );

  const slow = { delayPaths: ["offset="], delayMs: 500 };
  const leftDuringRead = async () => {
    await reloadApp(page);
    await fixtureCall(page, "configure", [
      { librarySize: WHOLE_LIBRARY, ...slow },
    ]);
    const leaveMark = await requestMark(page);
    await open(page, "#/library/albums");
    const paging = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${leaveMark}).some((request) => request.path.includes("offset=100"))`,
      15_000,
    );
    await open(page, "#/settings");
    await sleep(3000);
    return {
      paging,
      offsets: await albumOffsets(page, leaveMark),
      cached: await cacheCount(page, "albums"),
    };
  };

  await replaceCache(page, "albums", savedAlbums(WHOLE_LIBRARY));
  const refresh = await leftDuringRead();
  check(
    "leaving a list stops its full refresh and keeps the saved copy",
    refresh.paging &&
      refresh.offsets.join() === "100" &&
      refresh.cached === WHOLE_LIBRARY,
    refresh,
  );

  await clearSection(page, "albums");
  await page.evaluate(
    `localStorage.setItem(${q(VIEW_KEY)}, ${q(JSON.stringify({ albums: { sort: "title-desc", favorites: false, content: "all" } }))}); return true;`,
  );
  try {
    const sorted = await leftDuringRead();
    check(
      "leaving a sorted list stops loading the rest of it",
      sorted.paging && sorted.offsets.join() === "100",
      sorted,
    );
  } finally {
    await page.evaluate(
      `localStorage.removeItem(${q(VIEW_KEY)}); return true;`,
    );
  }
}

// Failure modes: a refresh shows or saves page 1 of a longer list; a failed
// later page loses the list; a failed or old refresh is never tried again; a
// song that sorts past page 1 is missing after Add to library.
async function runSectionRefresh(page, check) {
  const songsReady = () =>
    waitFor(page, `${lastRowNumber} === "${SONG_COUNT}"`, 15_000);
  const configure = (extra = {}) =>
    fixtureCall(page, "configure", [{ libraryView: true, ...extra }]);
  const pageTwo = (mark) =>
    waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${mark}).some((request) => request.path.includes(${q(SONGS_PAGE_TWO)}) && request.completedAt)`,
      15_000,
    );
  const state = async () => {
    // The windowed rows render a frame after the scroll.
    await page.evaluate(`return ${lastRowNumber};`);
    await sleep(200);
    return {
      rows: await page.evaluate(`return ${lastRowNumber};`),
      cached: await cacheCount(page, "songs"),
    };
  };
  const whole = ({ rows, cached }) =>
    rows === String(SONG_COUNT) && cached === SONG_COUNT;

  await clearSection(page, "songs");
  await reloadApp(page);
  await configure();
  await open(page, "#/library/songs");
  // Scrolling to the end loads the second page.
  const loaded =
    (await songsReady()) &&
    (await waitCacheCount(page, "songs", SONG_COUNT, 15_000));

  await reloadApp(page);
  await configure({ delayPaths: [SONGS_PAGE_TWO], delayMs: 2000 });
  await open(page, "#/library/songs");
  const asked = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.some((request) => request.path.includes(${q(SONGS_PAGE_TWO)}))`,
    15_000,
  );
  const during = await state();
  const reloaded = await pageTwo(0);
  await sleep(500);
  const after = await state();
  check(
    "a multi-page Songs list keeps its rows and saved copy through a reload",
    loaded && asked && reloaded && whole(during) && whole(after),
    { loaded, asked, reloaded, during, after },
  );
  await configure({ delayPaths: [], delayMs: 800 });

  await configure({ failNextLibraryPage: { path: SONGS_PAGE_TWO } });
  await page.evaluate(
    `document.querySelector('button[aria-label="Refresh library"]')?.click(); return true;`,
  );
  const noted = await waitFor(page, staleNote, 10_000);
  const failed = await state();
  check(
    "a refresh whose second page fails keeps the list and its saved copy",
    noted && whole(failed),
    { noted, ...failed },
  );

  const retryMark = await requestMark(page);
  await reopen(page, "#/library/songs");
  const retried = await pageTwo(retryMark);
  const cleared = await waitFor(page, `!(${staleNote})`, 10_000);
  const quickMark = await requestMark(page);
  await reopen(page, "#/library/songs");
  await sleep(1000);
  const quick = await requestsSince(
    page,
    quickMark,
    (request) =>
      request.path.startsWith(SONGS_PATH) &&
      request.query?.extend !== "inFavorites",
  );
  check(
    "a failed refresh is tried again on the next visit, a good one is not",
    retried && cleared && quick.length === 0,
    { retried, cleared, quickRequests: quick.length },
  );

  try {
    await ageClock(page);
    const ageMark = await requestMark(page);
    await reopen(page, "#/library/songs");
    const refreshed = await pageTwo(ageMark);
    await sleep(500);
    const aged = await state();
    check(
      "a section reopened after 15 minutes refreshes every page in place",
      refreshed && whole(aged),
      { refreshed, ...aged },
    );
  } finally {
    await restoreClock(page);
  }

  // Apple says how long the list is; the fixture leaves that out.
  const listAsks = async (mark) => {
    await sleep(2000);
    const asked = await requestsSince(
      page,
      mark,
      (request) =>
        request.path.startsWith(SONGS_PATH) &&
        request.query?.extend !== "inFavorites",
    );
    return { requests: asked.length, ...(await state()) };
  };
  await appleSongs(page, { total: SONG_COUNT });
  let unchanged;
  try {
    await ageClock(page);
    const mark = await requestMark(page);
    await reopen(page, "#/library/songs");
    unchanged = await listAsks(mark);
  } finally {
    await restoreClock(page);
  }
  await reloadApp(page);
  await configure();
  await appleSongs(page, { total: SONG_COUNT + 1 });
  const longerMark = await requestMark(page);
  await open(page, "#/library/songs");
  const longer = await listAsks(longerMark);
  check(
    "an unchanged list reopened later asks for its first page only",
    unchanged.requests === 1 &&
      whole(unchanged) &&
      longer.requests === 2 &&
      whole(longer),
    { unchanged, longer },
  );

  // Apple lists ten more songs, on page 2, once one is added.
  await clearSection(page, "songs");
  await reloadApp(page);
  await configure();
  await appleSongs(page, { heldBack: "lv-song-00110" });
  await open(page, "#/library/songs");
  const before = await waitFor(
    page,
    `${lastRowNumber} === "${SONG_COUNT - 10}"`,
    15_000,
  );
  await fixtureCall(page, "selectContext", ["top-3"]);
  const menu = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="add-to-library"]')`,
    10_000,
  );
  await page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="add-to-library"]')?.click(); return true;`,
  );
  const grown = await waitCacheCount(page, "songs", SONG_COUNT, 15_000);
  const summary = await cacheSectionSummary(page, "songs");
  check(
    "after Add to library, a song that sorts past page 1 is in the list",
    before && menu && grown && summary?.lastId === "lv-song-00119",
    { before, menu, grown, summary },
  );
}

// Failure modes: the list end is reached while a refresh is still saving, and
// that call is dropped, so page two never loads; or it is asked for twice.
async function runLoadMoreDuringSave(page, check) {
  await clearSection(page, "songs");
  await reloadApp(page);
  await fixtureCall(page, "configure", [{ libraryView: true }]);
  try {
    // Holds the save of the refreshed list, as a slow disk would.
    await page.evaluate(`
      const real = window.fetch;
      window.__ARLET_E2E_UNPATCH__ = () => { window.fetch = real; };
      window.fetch = async (input, init) => {
        const url = String(input?.url ?? input);
        if (url.includes("library_cache_replace_section")) {
          window.__ARLET_E2E_SAVE_HELD__ = true;
          await new Promise((resolve) => setTimeout(resolve, 3000));
        }
        return real.call(window, input, init);
      };
      return true;`);
    const mark = await requestMark(page);
    await open(page, "#/library/songs");
    const complete = await waitFor(
      page,
      `${lastRowNumber} === "${SONG_COUNT}"`,
      15_000,
    );
    const held = await page.evaluate(
      "return window.__ARLET_E2E_SAVE_HELD__ === true;",
    );
    const asked = await requestsSince(page, mark, (request) =>
      request.path.includes(SONGS_PAGE_TWO),
    );
    check(
      "the list end reached while a refresh saves loads the next page once",
      held && complete && asked.length === 1,
      { held, complete, pageTwoRequests: asked.length },
    );
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_UNPATCH__?.();
      delete window.__ARLET_E2E_UNPATCH__;
      delete window.__ARLET_E2E_SAVE_HELD__;
      return true;`);
  }
}

const trackRows = `document.querySelectorAll("button.library-track-row").length`;
const albumCards = `document.querySelectorAll(".artist-albums .library-card").length`;

// Failure modes: an album's songs wait for the shelves below them; the shelves
// that arrive late are not saved.
async function runSongsBeforeShelves(page, check) {
  const section = "album:library-album-discover";
  const shelf = `document.getElementById("album-other-versions")`;
  await clearSection(page, section);
  await reloadApp(page);
  await fixtureCall(page, "configure", [
    { delayPaths: ["/v1/catalog/us/albums/album-discover"], delayMs: 4000 },
  ]);
  await open(page, "#/album/library-album-discover");
  const shown = await waitFor(page, `${trackRows} === 4`, 15_000);
  const first = await page.evaluate(`return !${shelf};`);
  const merged = await waitFor(page, shelf, 15_000);
  await sleep(500);
  const saved = await page.evaluate(`
    const cached = await window.__TAURI_INTERNALS__.invoke(
      "library_cache_read_section",
      { scope: ${q(CACHE_SCOPE)}, section: ${q(section)} },
    );
    return Boolean(cached?.items?.[0]?.shelves);`);
  check(
    "a library album lists its songs before the catalog shelves arrive",
    shown && first && merged && saved,
    { shown, first, merged, saved },
  );
}

// Failure modes: a detail page stays loading until its cache write ends.
async function runSongsBeforeSave(page, check) {
  await clearSection(page, "album:album-1");
  await reloadApp(page);
  try {
    await page.evaluate(`
      const real = window.fetch;
      window.__ARLET_E2E_UNPATCH__ = () => { window.fetch = real; };
      window.fetch = async (input, init) => {
        const url = String(input?.url ?? input);
        if (url.includes("library_cache_replace_section")) {
          await new Promise((resolve) => setTimeout(resolve, 5000));
          window.__ARLET_E2E_SAVE_RELEASED__ = true;
        }
        return real.call(window, input, init);
      };
      return true;`);
    await open(page, "#/album/album-1");
    const shown = await waitFor(page, `${trackRows} > 0`, 15_000);
    const early = await page.evaluate(
      "return window.__ARLET_E2E_SAVE_RELEASED__ !== true;",
    );
    const saved = await waitFor(
      page,
      "window.__ARLET_E2E_SAVE_RELEASED__ === true",
      10_000,
    );
    check(
      "a detail page lists its songs while they are still being saved",
      shown && early && saved,
      { shown, early, saved },
    );
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_UNPATCH__?.();
      delete window.__ARLET_E2E_UNPATCH__;
      delete window.__ARLET_E2E_SAVE_RELEASED__;
      return true;`);
  }
}

// Failure modes: an artist page waits for every album page; a failed later
// page saves a cut-off album list over the whole one.
async function runArtistAlbumPages(page, check) {
  const section = "artist:library-artist-views";
  const secondPage = "/view/full-albums?offset=25";
  await clearSection(page, section);
  await reloadApp(page);
  await fixtureCall(page, "configure", [
    { delayPaths: [secondPage], delayMs: 4000 },
  ]);
  await open(page, "#/artist/library-artist-views");
  const first = await waitFor(page, `${albumCards} === 25`, 15_000);
  const all = await waitFor(page, `${albumCards} === 30`, 15_000);
  // The header and the thirty albums.
  const saved = await waitCacheCount(page, section, 31);
  check(
    "an artist page shows its first albums before the rest arrive",
    first && all && saved,
    { first, all, saved },
  );

  await fixtureCall(page, "configure", [
    { delayPaths: [], delayMs: 800, rejectPaths: [secondPage] },
  ]);
  const mark = await requestMark(page);
  await page.evaluate(
    `document.querySelector('button[aria-label="Refresh this page"]')?.click(); return true;`,
  );
  const failed = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${mark}).some((request) => request.path.includes(${q(secondPage)}) && request.error)`,
    15_000,
  );
  await sleep(1500);
  const cards = await page.evaluate(`return ${albumCards};`);
  const cached = await cacheCount(page, section);
  check(
    "a failed later album page keeps every saved album",
    failed && cards === 30 && cached === 31,
    { failed, cards, cached },
  );
}

// Failure modes: a saved album the catalog leaves out is missing from its
// artist's page, or one the catalog lists is shown a second time.
async function runOwnedAlbums(page, check) {
  const saved = (id, title, extra = {}) => ({
    id,
    type: "library-albums",
    title,
    artistName: "Discovery Artist",
    ...extra,
  });
  await replaceCache(page, "albums", [
    saved("l.only", "Home Recordings"),
    saved("l.same-title", "artist views album 1"),
    saved("l.same-id", "Renamed", { catalogId: "artist-views-album-02" }),
    saved("l.other", "Elsewhere", { artistName: "Someone Else" }),
  ]);
  await reloadApp(page);
  await open(page, "#/artist/library-artist-views");
  const listed = await waitFor(page, `${albumCards} === 30`, 15_000);
  await sleep(500);
  const titles = await page.evaluate(`
    return [...document.querySelectorAll("#artist-library .library-card-copy strong")]
      .map((node) => node.textContent.trim());`);
  check(
    "a library artist's page lists the saved albums the catalog leaves out",
    listed && titles.join() === "Home Recordings",
    { listed, titles },
  );
}

// Failure modes: a long catalog playlist is read 100 songs at a time, or its
// first page is large and slow; an artist's albums come 25 at a time.
async function runPageSizes(page, check) {
  const limitOf = (request) =>
    Number(
      new URLSearchParams(request.path.split("?")[1] ?? "").get("limit") ??
        request.query?.limit,
    );
  await clearSection(page, "playlist:catalog:pl.catalog-fixture");
  await reloadApp(page);
  const mark = await requestMark(page);
  await open(page, "#/playlist/pl.catalog-fixture?source=catalog");
  const listed = await waitFor(page, `${trackRows} === 30`, 15_000);
  const tracks = (
    await requestsSince(page, mark, (request) =>
      request.path.includes("pl.catalog-fixture/tracks"),
    )
  ).map((request) => ({
    later: request.path.includes("offset="),
    limit: limitOf(request),
  }));
  check(
    "a catalog playlist's later track pages ask for 300 songs, not its first",
    listed &&
      tracks.some((request) => request.later) &&
      tracks.every((request) => request.limit === (request.later ? 300 : 100)),
    { listed, tracks },
  );

  await clearSection(page, "artist:library-artist-views");
  await reloadApp(page);
  await fixtureCall(page, "configure", [{ rejectQueryKeys: ["views"] }]);
  const albumsMark = await requestMark(page);
  await open(page, "#/artist/library-artist-views");
  const albums = await waitFor(page, `${albumCards} === 30`, 15_000);
  const asked = (
    await requestsSince(page, albumsMark, (request) =>
      request.path.split("?")[0].endsWith("/artists/artist-views/albums"),
    )
  ).map(limitOf);
  await fixtureCall(page, "configure", [{ rejectQueryKeys: [] }]);
  check(
    "an artist's albums relationship is read 100 at a time",
    albums && asked.join() === "100",
    { albums, asked },
  );
}

/** The app's library database, beside the profile's settings folder. */
const libraryDatabase = (dataDir) =>
  path.join(dataDir, "..", "local", "arlet-library.db");

// Failure modes: saving an unchanged list rewrites every item it holds.
async function runUnchangedSave(page, check, { dataDir }) {
  await clearSection(page, "albums");
  await reloadApp(page);
  await fixtureCall(page, "configure", [{ librarySize: REOPEN_LIBRARY }]);
  await open(page, "#/library/albums");
  const loaded = await waitCacheCount(page, "albums", 100);
  await sleep(1000);
  const since = Date.now();
  await page.evaluate(
    `document.querySelector('button[aria-label="Refresh library"]')?.click(); return true;`,
  );
  await sleep(3000);
  const db = new DatabaseSync(libraryDatabase(dataDir), { readOnly: true });
  let written;
  try {
    written = db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM music_pages
             WHERE section = 'albums' AND updated_at >= ?1) AS pages,
           (SELECT COUNT(*) FROM music_page_items i
             JOIN music_resources r ON r.scope = i.scope
               AND r.resource_type = i.resource_type
               AND r.resource_id = i.resource_id
             WHERE i.section = 'albums' AND r.updated_at >= ?1) AS items`,
      )
      .get(since);
  } finally {
    db.close();
  }
  check(
    "saving an unchanged list again leaves its stored items alone",
    loaded && written.pages === 1 && written.items === 0,
    { loaded, ...written },
  );
}

// Failure modes: paging stops at 50,000; the cache drops its first pages; a
// sorted list is shown again for every page of it.
async function runLargeLibrary(page, check) {
  const seed = Array.from({ length: 101 }, (_, index) => ({
    id: `lib-library-albums-${String(index).padStart(5, "0")}`,
    type: "library-albums",
    title: `Saved album ${index + 1}`,
  }));
  await replaceCache(
    page,
    "albums",
    seed,
    "/v1/me/library/albums?offset=101&limit=100",
  );
  // A sort is what loads the rest of a list.
  await page.evaluate(
    `localStorage.setItem(${q(VIEW_KEY)}, ${q(JSON.stringify({ albums: { sort: "title-asc", favorites: false, content: "all" } }))}); return true;`,
  );
  await reloadApp(page);
  await fixtureCall(page, "configure", [{ librarySize: LARGE_LIBRARY }]);
  await open(page, "#/library/albums");
  // Past a thousand, the list is shown ten pages at a time.
  const counts = await page.evaluate(`
    const seen = new Set();
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline && seen.size < 6) {
      const text = document.querySelector("[data-library-loading-all]")?.textContent ?? "";
      const count = Number(/([0-9][0-9,.]*) loaded/.exec(text)?.[1]?.replace(/[,.]/g, ""));
      if (count > 1000) seen.add(count);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return [...seen];`);
  check(
    "a long list loading for a sort is shown in batches of ten pages",
    counts.length > 1 && counts.every((count) => count % 1000 === 0),
    { counts },
  );
  const complete = await waitCacheCount(
    page,
    "albums",
    LARGE_LIBRARY,
    120_000,
    3000,
  );
  await page.evaluate(`localStorage.removeItem(${q(VIEW_KEY)}); return true;`);
  const summary = await cacheSectionSummary(page, "albums");
  check(
    "a library over 50,000 loads and saves every page, first one included",
    complete &&
      summary?.firstId === "lib-library-albums-00000" &&
      summary.lastId === "lib-library-albums-50099" &&
      summary.next === null,
    { complete, summary },
  );
}

// Failure modes: an empty playlist shows an error or keeps its removed songs;
// another failure reads as an empty playlist.
async function runEmptiedPlaylist(page, check) {
  const ids = await page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const create = async (name) => {
      const response = await api.music("/v1/me/library/playlists", undefined, {
        fetchOptions: {
          method: "POST",
          body: JSON.stringify({ attributes: { name } }),
        },
      });
      return response.data.data[0].id;
    };
    return [await create("Emptied"), await create("Broken")];`);
  await replaceCache(page, EMPTIED_SECTION, [
    { id: ids[0], type: "library-playlists", title: "Emptied", trackCount: 1 },
    { id: "gone-1", type: "library-songs", title: "Removed Song" },
  ]);
  await clearSection(page, BROKEN_SECTION);
  await fixtureCall(page, "configure", [
    {
      emptyTracks404: true,
      // Twice: a read answered 500 is sent once more.
      failPaths: [{ path: `${ids[1]}/tracks`, status: 500, times: 2 }],
    },
  ]);
  // The whole-page state has an h1; under a header it is an h2.
  const emptyTitle = `document.querySelector(".empty-state h1, .empty-state h2")?.textContent`;
  await open(page, `#/playlist/${ids[0]}`);
  const nothing = await waitFor(
    page,
    `${emptyTitle} === "Nothing here yet"`,
    15_000,
  );
  const removed = await waitCacheCount(page, EMPTIED_SECTION, 1, 10_000);
  const noNote = !(await page.evaluate(`return ${staleNote};`));
  check(
    "an emptied playlist shows Nothing here yet and drops its saved songs",
    nothing && removed && noNote,
    { nothing, removed, noNote },
  );

  await open(page, `#/playlist/${ids[1]}`);
  const kept = await waitFor(
    page,
    `${emptyTitle} === "Playlist could not be loaded"`,
    15_000,
  );
  check("a playlist whose songs answer 500 keeps its error", kept, { kept });
}

// Failure modes: Recently Played leaves out library albums; Home is never read
// again in a long session, or is read on every visit.
async function runHomeRefresh(page, check) {
  await reloadApp(page);
  const recent = `${FIXTURE}.snapshot().requests.filter((request) => request.path === ${q(RECENT_PATH)})`;
  const first = await waitFor(page, `${recent}.length >= 1`, 15_000);
  const types = await page.evaluate(
    `return String(${recent}[0]?.query?.types ?? "");`,
  );
  await sleep(1000);
  const mark = await requestMark(page);
  await reopen(page, "#/home");
  await sleep(1000);
  const quick = await requestsSince(
    page,
    mark,
    (request) => request.path === RECENT_PATH,
  );
  let aged = false;
  try {
    await ageClock(page);
    const ageMark = await requestMark(page);
    await reopen(page, "#/home");
    aged = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${ageMark}).some((request) => request.path === ${q(RECENT_PATH)})`,
      10_000,
    );
  } finally {
    await restoreClock(page);
  }
  check(
    "Home asks for library albums and refreshes only after 15 minutes",
    first &&
      types.split(",").includes("library-albums") &&
      quick.length === 0 &&
      aged,
    { first, types, quickRequests: quick.length, aged },
  );
}

// Failure modes: a failed read with extras is sent again whatever the answer;
// a refused extra takes the page down with it.
async function runViewsRetry(page, check) {
  const attempts = async (status) => {
    await reloadApp(page);
    await fixtureCall(page, "configure", [
      { failPaths: [{ path: ARTIST_VIEWS_PATH, status, times: 1 }] },
    ]);
    const mark = await requestMark(page);
    await open(page, "#/artist/artist-views?source=catalog");
    await waitFor(
      page,
      `${FIXTURE}.snapshot().failPathHits.length === 1`,
      15_000,
    );
    await sleep(1500);
    const sent = await requestsSince(
      page,
      mark,
      (request) => request.path === ARTIST_VIEWS_PATH,
    );
    return sent.length;
  };
  const afterForbidden = await attempts(403);
  const afterRefusal = await attempts(400);
  check(
    "a read with extras is retried without them only after 400 or 404",
    afterForbidden === 1 && afterRefusal === 2,
    { afterForbidden, afterRefusal },
  );
}

// Failure modes: track bodies sent beside the identifiers are not found, so
// the tracks are asked for a second time.
async function runIncludedTracks(page, check) {
  await reloadApp(page);
  const path = `/v1/catalog/us/playlists/${POLISH_PLAYLIST}`;
  try {
    await page.evaluate(`
      const api = window.MusicKit.getInstance().api;
      const real = api.music;
      window.__ARLET_E2E_UNPATCH__ = () => { api.music = real; };
      api.music = async (path, query, options) => {
        const response = await real.call(api, path, query, options);
        if (String(path) === ${q(path)} && query?.include) {
          const tracks = response.data.data[0].relationships.tracks;
          response.data.included = tracks.data;
          tracks.data = tracks.data.map(({ id, type }) => ({ id, type }));
        }
        return response;
      };
      return true;`);
    const mark = await requestMark(page);
    await open(page, `#/playlist/${POLISH_PLAYLIST}?source=catalog`);
    const listed = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${mark}).some((request) => request.path === ${q(path)} && request.completedAt) && document.querySelectorAll(".library-track-row").length > 0`,
      15_000,
    );
    await sleep(500);
    const extra = await requestsSince(page, mark, (request) =>
      request.path.startsWith(`${path}/tracks`),
    );
    check(
      "track bodies in included are read without a second request",
      listed && extra.length === 0,
      { listed, extraRequests: extra.length },
    );
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_UNPATCH__?.();
      delete window.__ARLET_E2E_UNPATCH__;
      return true;`);
  }
}

// Failure modes: one failed id chunk drops what the other chunks answered, so a
// found playlist is asked for again on its own.
async function runPartialPlaylistLookup(page, check) {
  const known = "pl.e2e-known";
  const unknown = Array.from({ length: 25 }, (_, index) => `pl.e2e-${index}`);
  const saved = await page.evaluate(
    `return (await window.__TAURI_INTERNALS__.invoke("load_pins")) ?? null;`,
  );
  const pin = async (id) => {
    await fixtureCall(page, "selectContext", [
      { id, kind: "playlist", source: "catalog" },
    ]);
    const item = `document.querySelector('.context-menu [data-menu-item="pin-playlist"]')`;
    await waitFor(page, item, 5_000);
    await page.evaluate(`${item}?.click(); return true;`);
    await sleep(100);
  };
  try {
    // Catalog ids go 25 to a request, so a 26th pin makes a second one.
    await page.evaluate(`
      const api = window.MusicKit.getInstance().api;
      const real = api.music;
      window.__ARLET_E2E_UNPATCH__ = () => { api.music = real; };
      const calls = (window.__ARLET_E2E_PINS__ = { batches: [], single: [] });
      const playlist = {
        id: ${q(known)},
        type: "playlists",
        attributes: { name: "Known Playlist" },
      };
      const refuse = (status) =>
        Object.assign(new Error(String(status)), { data: { status } });
      api.music = async (path, query, options) => {
        const text = String(path);
        // A menu also asks inFavorites by id; that is not a pin's batch.
        if (
          !text.startsWith("/v1/catalog/us/playlists") ||
          query?.extend === "inFavorites"
        ) {
          return real.call(api, path, query, options);
        }
        if (query?.ids === undefined) {
          const id = text.split("/").pop();
          calls.single.push(id);
          if (id !== playlist.id) throw refuse(404);
          return { data: { data: [playlist] } };
        }
        const ids = String(query.ids).split(",");
        calls.batches.push(ids.length);
        if (calls.failFull && ids.length === 25) throw refuse(403);
        const data = ids.includes(playlist.id) ? [playlist] : [];
        return { data: { data } };
      };
      return true;`);
    for (const id of unknown) await pin(id);
    await sleep(1000);
    await page.evaluate(`
      Object.assign(window.__ARLET_E2E_PINS__, {
        batches: [], single: [], failFull: true,
      });
      return true;`);
    await pin(known);
    const named = await waitFor(
      page,
      `String(await window.__TAURI_INTERNALS__.invoke("load_pins")).includes("Known Playlist")`,
      15_000,
    );
    await sleep(500);
    const calls = await page.evaluate("return window.__ARLET_E2E_PINS__;");
    check(
      "one failed id chunk keeps the playlists the other chunks found",
      named &&
        calls.batches.length === 2 &&
        calls.single.length === unknown.length &&
        !calls.single.includes(known),
      { named, ...calls },
    );
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_UNPATCH__?.();
      delete window.__ARLET_E2E_UNPATCH__;
      delete window.__ARLET_E2E_PINS__;
      await window.__TAURI_INTERNALS__.invoke("save_pins", {
        json: ${q(saved ?? '{"schemaVersion":1,"pins":[]}')},
      });
      return true;`);
    // The pins just made are still in the app's memory.
    await reloadApp(page);
  }
}

const rowSelector = ".library-track-list > li:not([aria-hidden])";

// Failure modes: a failed detail load reads as "Nothing here yet"; Try again
// drops focus, or is disabled so focus leaves it; an hour-long song reads as
// more than sixty minutes.
async function runDetailFailure(page, check) {
  await clearSection(page, REPEATED_SECTION);
  await reloadApp(page);
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  // The header of the failed page comes from this list row. Home and the
  // sidebar can show the same playlist before the list itself has loaded.
  await open(page, "#/library/playlists");
  const inList = await waitFor(
    page,
    `document.querySelector('.playlist-tree [data-context-id="playlist-1"]') &&
      !document.querySelector(".content-scroll .skeleton-status") &&
      !document.querySelector('button[aria-label="Refresh library"][aria-disabled="true"]')`,
    15_000,
  );
  await fixtureCall(page, "configure", [
    // Twice: a read answered 500 is sent once more.
    { failPaths: [{ path: "playlist-1/tracks", status: 500, times: 2 }] },
  ]);
  await open(page, "#/playlist/playlist-1");
  const view = `return {
    h1: [...document.querySelectorAll(".content-scroll h1")].map((node) => node.textContent.trim()),
    h2: document.querySelector(".empty-state h2")?.textContent ?? null,
    nothing: document.querySelector(".content-scroll")?.textContent.includes("Nothing here yet") ?? null,
    rows: document.querySelectorAll(${q(rowSelector)}).length,
    focused: document.activeElement?.tagName ?? null,
    busy: document.activeElement?.getAttribute("aria-disabled") ?? null,
  };`;
  const button = `document.querySelector(".content-scroll .empty-action button")`;
  const shown = await waitFor(page, button, 15_000);
  const failed = await page.evaluate(view);
  check(
    "a playlist whose songs fail shows the error under its header, not empty",
    inList &&
      shown &&
      failed.h1.join() === "Fixture Playlist" &&
      failed.h2 === "Playlist could not be loaded" &&
      failed.nothing === false,
    { inList, ...failed },
  );

  await fixtureCall(page, "configure", [
    { delayPaths: ["playlist-1/tracks"], delayMs: 1500 },
  ]);
  await page.evaluate(`${button}.focus(); ${button}.click(); return true;`);
  const waiting = await waitFor(
    page,
    `${button}?.getAttribute("aria-disabled") === "true"`,
    5_000,
  );
  const during = await page.evaluate(view);
  const listed = await waitFor(
    page,
    `document.querySelector(${q(rowSelector)}) && document.activeElement?.tagName === "H1"`,
    15_000,
  );
  const retried = await page.evaluate(view);
  check(
    "Try again keeps focus while it runs, then hands it to the heading",
    waiting && during.busy === "true" && listed && retried.rows > 0,
    { waiting, during, retried },
  );
  await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);

  try {
    await page.evaluate(`
      const api = window.MusicKit.getInstance().api;
      const real = api.music;
      window.__ARLET_E2E_UNPATCH__ = () => { api.music = real; };
      api.music = async (path, query, options) => {
        const response = await real.call(api, path, query, options);
        if (!String(path).includes("playlist-1/tracks")) return response;
        const data = response.data.data.map((item, index) =>
          index
            ? item
            : { ...item, attributes: { ...item.attributes, durationInMillis: 3723000 } },
        );
        return { ...response, data: { ...response.data, data } };
      };
      return true;`);
    await page.evaluate(
      `document.querySelector('button[aria-label="Refresh this page"]')?.click(); return true;`,
    );
    const long = await waitFor(
      page,
      `document.querySelector(".library-track-list .library-row-duration")?.textContent.trim() === "1:02:03"`,
      15_000,
    );
    check("a song over an hour reads as h:mm:ss", long, { long });
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_UNPATCH__?.();
      delete window.__ARLET_E2E_UNPATCH__;
      return true;`);
  }
}

// Failure modes: the page is titled with Apple's raw id, or reads as empty,
// while it loads; an unplayable row is not marked; two copies of a song select
// as one, a Shift range starts at the other copy, or an unselected copy offers
// the selection's menu.
async function runDetailRows(page, check) {
  await clearSection(page, BIG_SECTION);
  await reloadApp(page);
  await fixtureCall(page, "configure", [
    {
      bigPlaylistDuplicate: { from: 3, to: 5 },
      delayPaths: ["playlist-big"],
      delayMs: 1500,
    },
  ]);
  try {
    await page.evaluate(`
      const seen = (window.__ARLET_E2E_TITLES__ = { titles: [], empty: false });
      const observer = new MutationObserver(() => {
        const title = document.querySelector(".content-scroll h1")?.textContent.trim();
        if (title && !seen.titles.includes(title)) seen.titles.push(title);
        if (document.querySelector(".content-scroll")?.textContent.includes("Nothing here yet")) {
          seen.empty = true;
        }
      });
      observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      window.__ARLET_E2E_UNPATCH__ = () => observer.disconnect();
      return true;`);
    await open(page, "#/playlist/playlist-big");
    const listed = await waitFor(
      page,
      `document.querySelectorAll(${q(rowSelector)}).length > 8`,
      20_000,
    );
    const seen = await page.evaluate("return window.__ARLET_E2E_TITLES__;");
    check(
      "a loading playlist never shows its id or an empty state",
      listed && !seen.titles.includes("playlist-big") && !seen.empty,
      { listed, ...seen },
    );

    const playable = await page.evaluate(`
      return [...document.querySelectorAll(${q(`${rowSelector} .song-row-shell`)})]
        .slice(0, 3)
        .map((row) => row.getAttribute("data-context-playable"));`);
    check(
      "a row that cannot play is marked for the menu",
      playable.join() === ",false,",
      { playable },
    );
    const unnamed = await page.evaluate(`
      return {
        images: document.querySelectorAll('.library-track-list [role="img"][aria-label=""]').length,
        groups: document.querySelectorAll(".song-row-actions[aria-label]").length,
      };`);
    check(
      "song rows have no empty image label or unnamed labelled group",
      unnamed.images === 0 && unnamed.groups === 0,
      unnamed,
    );

    const row = (place) =>
      `document.querySelector('.library-track-list > li[aria-posinset="${place}"] .library-track-row')`;
    const press = (place, type, keys) =>
      page.evaluate(`
        ${row(place)}.dispatchEvent(new MouseEvent(${q(type)}, {
          bubbles: true, cancelable: true, clientX: 300, clientY: 300, ...${q(keys)},
        }));
        return true;`);
    const selected = () =>
      page.evaluate(`
        return [...document.querySelectorAll(".library-track-list > li.is-selected")]
          .map((node) => Number(node.getAttribute("aria-posinset")));`);
    const escape = (target) =>
      page.evaluate(`
        ${target}?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        return true;`);
    const menuText = async (place) => {
      await press(place, "contextmenu", {});
      const item = `document.querySelector('.context-menu [data-menu-item="play-next"]')`;
      await waitFor(page, item, 5_000);
      const text = await page.evaluate(
        `return ${item}?.textContent.trim() ?? null;`,
      );
      await escape(`document.querySelector(".context-menu")`);
      await waitFor(page, `!document.querySelector(".context-menu")`, 5_000);
      return text;
    };
    const ids = await page.evaluate(
      `return [4, 6].map((place) => document.querySelector('.library-track-list > li[aria-posinset="' + place + '"] .song-row-shell')?.getAttribute("data-context-id"));`,
    );
    await press(6, "click", { ctrlKey: true });
    await sleep(100);
    const one = await selected();
    await press(8, "click", { shiftKey: true });
    await sleep(100);
    const range = await selected();
    const otherCopy = await menuText(4);
    const ownCopy = await menuText(6);
    await escape(row(6));
    await sleep(100);
    const cleared = await selected();
    check(
      "two copies of a song select by row",
      ids[0] === ids[1] &&
        one.join() === "6" &&
        range.join() === "6,7,8" &&
        !otherCopy?.includes("songs") &&
        ownCopy?.includes("3 songs") &&
        cleared.length === 0,
      { ids, one, range, otherCopy, ownCopy, cleared },
    );
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_UNPATCH__?.();
      delete window.__ARLET_E2E_UNPATCH__;
      delete window.__ARLET_E2E_TITLES__;
      return true;`);
    await clearSection(page, BIG_SECTION);
  }
}

// Failure modes: Recently Added mounts every card of a large list; "Updating…"
// shows with no refresh running, or stays after it; a failed refresh reads as
// "Load more" failing, or drops the saved list.
// Failure modes: a repeated ID in the first in-order batch collapses, so the
// queue loses the chosen song's place and skips the songs after it.
async function runRepeatedStartSong(page, check) {
  await clearSection(page, BIG_SECTION);
  await reloadApp(page);
  await fixtureCall(page, "configure", [
    { bigPlaylistDuplicate: { from: 3, to: 5 } },
  ]);
  try {
    await open(page, "#/playlist/playlist-big");
    const row = `document.querySelector('.library-track-list > li[aria-posinset="3"] .library-track-row')`;
    const ready = await waitFor(page, row, 20_000);
    const clicked = await page.evaluate(`
      const target = ${row};
      if (!target || target.disabled) return false;
      target.click();
      return true;`);
    const started = await waitFor(
      page,
      `${FIXTURE}.snapshot().queue.activeId === "big-0002" &&
        document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
      15_000,
    );
    const trace = await snapshot(page);
    const nextId = trace.queue.items[trace.queue.index + 1]?.id ?? null;
    await fixtureCall(page, "finishCurrentTrack");
    const advanced = await waitFor(
      page,
      `${FIXTURE}.snapshot().queue.activeId === "big-0003" &&
        document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Big Track 3"`,
      10_000,
    );
    check(
      "starting on a song before a repeated song plays the next row first",
      ready && clicked && started && nextId === "big-0003" && advanced,
      { ready, clicked, started, nextId, advanced, queue: trace.queue },
    );
  } finally {
    await fixtureCall(page, "configure", [{ bigPlaylistDuplicate: null }]);
    await clearSection(page, BIG_SECTION);
  }
}
async function runRecentlyAdded(page, check) {
  const items = Array.from({ length: RECENT_SEED }, (_, index) => ({
    id: `recent-seed-${index}`,
    type: "library-albums",
    title: `Recent album ${index + 1}`,
  }));
  const view = `return (() => {
    const section = document.querySelector('section[aria-label="Recently added collections"]');
    return {
      cards: section?.querySelectorAll(".library-card").length ?? 0,
      setsize: section?.querySelector('[role="listitem"]')?.getAttribute("aria-setsize") ?? null,
      badge: document.querySelector(".library-source-badge")?.textContent.trim() ?? null,
      note: document.querySelector(".library-stale-note")?.textContent.trim() ?? null,
    };
  })();`;
  const badge = `document.querySelector(".library-source-badge")?.textContent.trim()`;

  await replaceCache(page, "recent", items);
  await reloadApp(page);
  await fixtureCall(page, "configure", [
    { delayPaths: [RECENT_ADDED_PATH], delayMs: 4000 },
  ]);
  await open(page, "#/library/recent");
  await waitFor(page, `${badge} === "Updating…"`, 5_000);
  const during = await page.evaluate(view);
  const settled = await waitFor(page, `${badge} !== "Updating…"`, 15_000);
  const after = await page.evaluate(view);
  check(
    "a large Recently Added list mounts a window, and says Updating… only while it refreshes",
    during.badge === "Updating…" &&
      during.cards > 0 &&
      during.cards < 200 &&
      during.setsize === String(RECENT_SEED) &&
      settled &&
      after.badge !== "Updating…",
    { during, after },
  );

  await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);
  await replaceCache(page, "recent", items);
  await reloadApp(page);
  await fixtureCall(page, "configure", [
    { failPaths: [{ path: RECENT_ADDED_PATH, status: 500, times: 2 }] },
  ]);
  await open(page, "#/library/recent");
  await waitFor(page, staleNote, 15_000);
  const failed = await page.evaluate(view);
  check(
    "a failed refresh keeps the saved list, marked Cached, and says so",
    failed.note?.startsWith("Refresh failed. Showing saved data.") &&
      failed.badge === "Cached" &&
      failed.setsize === String(RECENT_SEED),
    failed,
  );
}

// Failure modes: an empty section is called an empty library.
async function runEmptySection(page, check) {
  await clearSection(page, "artists");
  await reloadApp(page);
  try {
    await page.evaluate(`
      const api = window.MusicKit.getInstance().api;
      const real = api.music;
      window.__ARLET_E2E_UNPATCH__ = () => { api.music = real; };
      api.music = async (path, query, options) =>
        String(path).startsWith("/v1/me/library/artists")
          ? { data: { data: [] } }
          : real.call(api, path, query, options);
      return true;`);
    await open(page, "#/library/artists");
    const title = `document.querySelector(".content-scroll .empty-state h2")?.textContent`;
    const named = await waitFor(page, `${title} === "No artists yet"`, 15_000);
    check("an empty section is named", named, {
      title: await page.evaluate(`return ${title} ?? null;`),
    });
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_UNPATCH__?.();
      delete window.__ARLET_E2E_UNPATCH__;
      return true;`);
  }
}

// Failure modes: the shared album grid is not a list, or its cards are not
// items of it.
async function runShelfList(page, check) {
  await open(page, "#/label/rl-fixture-1");
  const cards = `document.querySelectorAll('.library-card-grid[role="list"] > [role="listitem"]')`;
  await waitFor(page, `${cards}.length > 0`, 15_000);
  const grid = await page.evaluate(`
    return {
      items: ${cards}.length,
      cards: document.querySelectorAll(".content-scroll .library-card-grid .library-card").length,
    };`);
  check(
    "album shelf grids are lists of their cards",
    grid.items > 0 && grid.items === grid.cards,
    grid,
  );
}

// Failure modes: an offline detail page asks for a sign-in; the signed-out or
// offline state has no h1.
async function runSignedOutDetail(page, check) {
  const state = `return {
    h1: [...document.querySelectorAll(".content-scroll h1")].map((node) => node.textContent.trim()),
    buttons: [...document.querySelectorAll(".content-scroll .empty-action button")].map((node) => node.textContent.trim()),
  };`;
  const titled = (title) =>
    `document.querySelector(".content-scroll h1")?.textContent.trim() === ${q(title)}`;
  try {
    await reloadWithFixtureOptions(page, { startUnauthorized: true });
    await open(page, "#/album/album-1");
    await waitFor(page, titled("Sign in to open this library item"), 15_000);
    const signedOut = await page.evaluate(state);
    await page.evaluate(
      `Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false }); window.dispatchEvent(new Event("offline")); return true;`,
    );
    await waitFor(page, titled("You're offline"), 5_000);
    const offline = await page.evaluate(state);
    check(
      "a detail page has an h1 signed out, and says offline before asking for a sign-in",
      signedOut.h1.join() === "Sign in to open this library item" &&
        signedOut.buttons.includes("Sign in") &&
        offline.h1.join() === "You're offline" &&
        !offline.buttons.includes("Sign in"),
      { signedOut, offline },
    );
  } finally {
    await page.evaluate(
      `delete navigator.onLine; window.dispatchEvent(new Event("online")); return true;`,
    );
    await fixtureCall(page, "configure", [{ startUnauthorized: false }]);
    await reloadApp(page);
  }
}

/** Overwrites every page after the first, as a failing disk could. */
function damageDatabase(file) {
  // The log is folded in first, or its pages would stand in for the damaged ones.
  const db = new DatabaseSync(file);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const pageSize = Number(db.prepare("PRAGMA page_size").get().page_size);
  db.close();
  const bytes = fs.readFileSync(file);
  bytes.fill(0xa5, pageSize);
  fs.writeFileSync(file, bytes);
  for (const suffix of ["-wal", "-shm"]) {
    fs.rmSync(`${file}${suffix}`, { force: true });
  }
  return bytes.length > pageSize;
}

/**
 * A library database damaged while Arlet is closed. Failure modes: the list
 * never loads again; nothing is saved again; the new database is lost on the
 * next launch. `launch(body)` starts Arlet connected on the fixture, runs
 * `body(page)` and closes it.
 */
export async function runDamagedCache({ check, databasePath, launch }) {
  const listed = async (page) => {
    await fixtureCall(page, "configure", [{ librarySize: REOPEN_LIBRARY }]);
    await open(page, "#/library/albums");
    const shown = await waitFor(
      page,
      `document.querySelector(".content-scroll [data-context-id]")`,
      30_000,
    );
    return shown && (await waitCacheCount(page, "albums", 100, 15_000));
  };
  const before = await launch(listed);
  const damaged = damageDatabase(databasePath);
  const after = await launch(listed);
  const kept = await launch((page) => cacheCount(page, "albums"));
  check(
    "a damaged library database is replaced, and lasts another launch",
    before && damaged && after && kept === 100,
    { before, damaged, after, kept },
  );
}

export async function runLoaderRobustness({ page, check, dataDir }) {
  try {
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runDetailPaging(page, check);
    await runPlaylistRevisit(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runRepeatedDetailCursor(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runTenThousandPlaylist(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runFavoritesFailure(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runInFavoritesFailure(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runRateLimitedPage(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runRateLimitedPost(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runPlayDuringOutage(
      page,
      check,
      1,
      "a Play whose song lookup answers 503 once still starts",
    );
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runPlayDuringOutage(
      page,
      check,
      2,
      "a Play whose song lookup answers 503 twice starts on the retry",
    );
    for (const run of [
      runPlaylistSavedRows,
      runSectionRefresh,
      runListReopen,
      runLoadMoreDuringSave,
      runEmptiedPlaylist,
      runHomeRefresh,
      runViewsRetry,
      runIncludedTracks,
      runPartialPlaylistLookup,
      runDetailFailure,
      runDetailRows,
      runRepeatedStartSong,
      runRecentlyAdded,
      runEmptySection,
      runShelfList,
      runSignedOutDetail,
      runSongsBeforeShelves,
      runSongsBeforeSave,
      runArtistAlbumPages,
      runOwnedAlbums,
      runPageSizes,
      runUnchangedSave,
      runLargeLibrary,
    ]) {
      await fixtureCall(page, "reset");
      await dismissToasts(page);
      await run(page, check, { dataDir });
    }
  } finally {
    await fixtureCall(page, "reset");
    await fixtureCall(page, "configure", [
      {
        failNextLibraryPage: null,
        rejectPaths: [],
        repeatPlaylistCursor: false,
        repeatLibraryCursor: false,
        tenThousandPlaylist: false,
      },
    ]);
    await page.evaluate(`
      for (const section of ${q([...CLEANUP_SECTIONS, ...CLEANUP_LISTS])}) {
        await window.__TAURI_INTERNALS__.invoke("library_cache_clear_section", {
          scope: ${q(CACHE_SCOPE)},
          section,
        });
      }
      return true;`);
    // The long lists above would otherwise stay in the app's memory.
    await reloadApp(page);
    await dismissToasts(page);
  }
}
