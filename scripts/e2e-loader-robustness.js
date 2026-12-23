// Library loader hardening: a failed later detail page must not collapse a
// cached long playlist or overwrite its cache, and a failed favorites lookup
// must leave "Checking favorites…" instead of waiting forever.
// Failure modes: a repeated detail cursor replaces the cached full list and
// calls it fresh; a rejected native section replacement leaves the section
// missing; a 10,000-song playlist drops a song and caches as complete.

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
    return { invalid, oversized };`);
  const afterReplace = await cacheSectionSummary(page, BIG_SECTION);
  check(
    "a rejected section replace leaves the previous cache intact",
    replaceErrors.invalid?.includes("Library cache") === true &&
      replaceErrors.oversized?.includes("Library cache") === true &&
      beforeReplace?.count === BIG_ITEM_COUNT &&
      afterReplace?.count === beforeReplace.count &&
      afterReplace?.firstId === beforeReplace.firstId &&
      afterReplace?.lastId === beforeReplace.lastId &&
      afterReplace?.next === beforeReplace.next,
    { beforeReplace, afterReplace, replaceErrors },
  );

  await page.evaluate(`location.hash = "#/library/playlists"; return true;`);
  await sleep(200);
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
    `document.querySelector('button[aria-label="Refresh details"]')?.click(); return true;`,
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
  await fixtureCall(page, "configure", [{ repeatPlaylistCursor: true }]);
  const requestMark = (await snapshot(page)).requests.length;
  await page.evaluate(`location.hash = "#/playlist/playlist-1"; return true;`);
  const repeatedRequest = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${requestMark}).some((request) => request.path.includes("playlist-1/tracks?offset=4"))`,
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
  await fixtureCall(page, "configure", [{ tenThousandPlaylist: false }]);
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
      return Boolean(button) && !button.disabled;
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
}

export async function runLoaderRobustness({ page, check }) {
  try {
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runDetailPaging(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runRepeatedDetailCursor(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runTenThousandPlaylist(page, check);
    await fixtureCall(page, "reset");
    await dismissToasts(page);
    await runFavoritesFailure(page, check);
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
      for (const section of ${q(CLEANUP_SECTIONS)}) {
        await window.__TAURI_INTERNALS__.invoke("library_cache_clear_section", {
          scope: ${q(CACHE_SCOPE)},
          section,
        });
      }
      return true;`);
    await dismissToasts(page);
  }
}
