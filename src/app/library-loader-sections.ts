import {
  LIBRARY_PAGE_LIMIT,
  type AppleMusicLibraryClient,
} from "../musickit/library.ts";
import { LIBRARY_CACHE_SCOPE, type CachedPage } from "../library/cache.ts";
import { safeNextPath } from "../musickit/response.ts";
import {
  appendLibraryCollectionItems,
  getState,
  setAccountSummary,
  setLibraryCollectionItems,
  setLibraryCollectionState,
  type LibraryEntity,
  type LibrarySection,
} from "../state.ts";
import {
  asPage,
  libraryMethod,
  safeErrorMessage,
} from "./controller-support.ts";
import {
  OFFLINE_MESSAGE,
  STALE_AFTER_MS,
  chunkedCachePages,
  type LibraryLoaderDeps,
} from "./library-loader-helpers.ts";

/**
 * Most pages one load-all call fetches: Apple's library limit of 100,000 songs
 * at 100 a page. It only stops a cursor that never ends.
 */
const MAX_LOAD_ALL_PAGES = 1_000;

/**
 * Longest list saved one cache page per Apple page. The native cache keeps 512
 * pages a section and drops the oldest, which are the first ones, so a longer
 * list is saved in one piece of bigger pages once it is complete.
 */
const PAGE_BY_PAGE_CACHE_ITEMS = 40_000;

/** Time-ordered feeds: a refresh reloads what was shown, not the whole feed. */
const FEED_SECTIONS: ReadonlySet<LibrarySection> = new Set([
  "recent",
  "history",
]);

const REPEATED_LIBRARY_PAGE_MESSAGE =
  "Apple Music repeated a library page. Refresh to try again.";

const libraryMethodForSection: Record<LibrarySection, string> = {
  recent: "getRecentlyAdded",
  history: "getRecentlyPlayedTracks",
  artists: "getArtists",
  albums: "getAlbums",
  songs: "getSongs",
  playlists: "getPlaylists",
};

/**
 * Library lists take the largest page Apple allows. Recent and history keep
 * Apple's default because their endpoints cap the size lower.
 */
const pageLimitForSection: Partial<Record<LibrarySection, number>> = {
  artists: LIBRARY_PAGE_LIMIT,
  albums: LIBRARY_PAGE_LIMIT,
  songs: LIBRARY_PAGE_LIMIT,
  playlists: LIBRARY_PAGE_LIMIT,
};

export function createSectionLoader(deps: LibraryLoaderDeps) {
  const { context, cache, requireLibrary, isOffline } = deps;
  const { requireMusic, now, log } = context;
  const {
    libraryCache,
    isAccountGenerationCurrent,
    enqueueCacheMutation,
    ensureLibraryCache,
  } = cache;
  /** Sections with a refresh in flight; "load more" and load-all wait for it. */
  const refreshingSections = new Map<LibrarySection, Promise<void>>();
  /** The next-page load in flight; a second call for that page joins it. */
  const pageLoads = new Map<
    LibrarySection,
    { cursor: string; requestId: number; load: Promise<void> }
  >();
  /** When each section last refreshed successfully this session. */
  const refreshedAt = new Map<LibrarySection, number>();
  const libraryRequests = new Map<LibrarySection, number>();
  /** Load-all calls in flight; a new account generation starts its own. */
  const loadingAllSections = new Map<
    LibrarySection,
    { generation: number; load: Promise<void> }
  >();
  /** Cursors requested since the last first-page load, to spot a cycle. */
  const requestedCursors = new Map<LibrarySection, Set<string>>();
  const cursorHistory = (section: LibrarySection): Set<string> => {
    let history = requestedCursors.get(section);
    if (!history) {
      history = new Set();
      requestedCursors.set(section, history);
    }
    return history;
  };
  const resetCursorHistory = (section: LibrarySection): void => {
    requestedCursors.delete(section);
  };

  const fetchSectionPage = (
    client: AppleMusicLibraryClient,
    section: LibrarySection,
    cursor: string | undefined,
  ): Promise<unknown> => {
    const limit = pageLimitForSection[section];
    return libraryMethod(
      client,
      libraryMethodForSection[section],
    )(limit === undefined ? cursor : { cursor, limit });
  };

  const libraryPage = async (
    section: LibrarySection,
    cursor: string | undefined,
    isCurrent: () => boolean = () => true,
  ): Promise<CachedPage<LibraryEntity>> => {
    const raw = await fetchSectionPage(requireLibrary(), section, cursor);
    const storefront = String(requireMusic().storefrontId ?? "").trim();
    if (
      isCurrent() &&
      storefront &&
      storefront !== getState().library.account.storefront
    ) {
      setAccountSummary({ storefront });
    }
    return asPage(raw, cursor, now());
  };

  const shownSection = (section: LibrarySection) =>
    getState().library.collections[section];

  /** Shows the saved copy of a section that has nothing on screen. */
  const showCachedSection = async (
    section: LibrarySection,
    generation = cache.currentGeneration(),
  ): Promise<void> => {
    const isCurrent = (): boolean => isAccountGenerationCurrent(generation);
    await ensureLibraryCache(generation);
    if (!isCurrent()) return;
    try {
      const cached = await libraryCache.readSection<LibraryEntity>(
        LIBRARY_CACHE_SCOPE,
        section,
      );
      // An empty saved section is an answer only when Apple cannot be asked.
      if (
        isCurrent() &&
        cached &&
        shownSection(section).items.length === 0 &&
        (cached.items.length > 0 || isOffline())
      ) {
        resetCursorHistory(section);
        setLibraryCollectionItems(section, cached.items, {
          source: "cache",
          status: "success",
          next: cached.next,
          lastUpdatedAt: cached.updatedAt,
          stale: true,
        });
      }
    } catch (error) {
      log(`Library cache read failed (${section}): ${safeErrorMessage(error)}`);
    }
  };

  /** Offline: the saved copy, or an error that says nothing is saved. */
  const showOfflineSection = async (
    section: LibrarySection,
    generation: number,
  ): Promise<void> => {
    if (shownSection(section).items.length > 0) return;
    setLibraryCollectionState(section, {
      status: "loading",
      error: undefined,
    });
    await showCachedSection(section, generation);
    if (
      isAccountGenerationCurrent(generation) &&
      shownSection(section).status === "loading"
    ) {
      setLibraryCollectionState(section, {
        status: "error",
        error: OFFLINE_MESSAGE,
      });
    }
  };

  const refreshLibrarySection = async (
    section: LibrarySection,
    generation = cache.currentGeneration(),
  ): Promise<void> => {
    if (!isAccountGenerationCurrent(generation)) return;
    if (isOffline()) throw new Error(OFFLINE_MESSAGE);
    const requestId = (libraryRequests.get(section) ?? 0) + 1;
    libraryRequests.set(section, requestId);
    const isCurrent = (): boolean =>
      isAccountGenerationCurrent(generation) &&
      libraryRequests.get(section) === requestId;
    resetCursorHistory(section);
    // Only success sets it again, so a failed refresh is retried next visit.
    refreshedAt.delete(section);
    const refresh = refreshSection(section, generation, isCurrent);
    refreshingSections.set(section, refresh);
    try {
      await refresh;
    } finally {
      if (refreshingSections.get(section) === refresh) {
        refreshingSections.delete(section);
      }
    }
  };

  /**
   * Reads every page after `first`, up to `target` items, without showing any.
   * Resolves undefined once a newer load replaced this one.
   */
  const readWholeList = async (
    section: LibrarySection,
    first: CachedPage<LibraryEntity>,
    target: number,
    isCurrent: () => boolean,
  ): Promise<{ items: LibraryEntity[]; next?: string } | undefined> => {
    const items = [...first.items];
    const seen = new Set(items.map((item) => item.id));
    const cursors = new Set<string>();
    let cursor = safeNextPath(first.next, ["/v1/me/"]);
    while (cursor && items.length < target) {
      if (cursors.has(cursor)) throw new Error(REPEATED_LIBRARY_PAGE_MESSAGE);
      if (cursors.size >= MAX_LOAD_ALL_PAGES) break;
      cursors.add(cursor);
      const page = await libraryPage(section, cursor, isCurrent);
      if (!isCurrent()) return undefined;
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      cursor = safeNextPath(page.next, ["/v1/me/"]);
    }
    return { items, next: cursor };
  };

  const refreshSection = async (
    section: LibrarySection,
    generation: number,
    isCurrent: () => boolean,
  ): Promise<void> => {
    try {
      if (shownSection(section).items.length === 0) {
        setLibraryCollectionState(section, {
          status: "loading",
          error: undefined,
        });
        // The saved list comes first, so page 1 never replaces a longer one.
        await showCachedSection(section, generation);
        if (!isCurrent()) return;
      }
      setLibraryCollectionState(section, {
        status:
          shownSection(section).items.length > 0 ? "refreshing" : "loading",
        error: undefined,
      });
      const first = await libraryPage(section, undefined, isCurrent);
      if (!isCurrent()) return;
      const shown = shownSection(section);
      // A list that is complete, or longer than a page, stays on screen and in
      // the cache until every page is back: page 1 alone would cut it short.
      const reloadAll =
        first.next !== undefined &&
        shown.items.length > 0 &&
        (shown.items.length > first.items.length || shown.next === undefined);
      let list: { items: LibraryEntity[]; next?: string } = first;
      if (reloadAll) {
        const target =
          FEED_SECTIONS.has(section) && shown.next !== undefined
            ? shown.items.length
            : Number.POSITIVE_INFINITY;
        const whole = await readWholeList(section, first, target, isCurrent);
        if (!whole) return;
        list = whole;
      }
      refreshedAt.set(section, Date.now());
      // Shown before it is saved. The save runs in the cache queue, which
      // skips it once a newer refresh starts, so it never overwrites newer data.
      setLibraryCollectionItems(section, list.items, {
        source: "network",
        status: "success",
        next: list.next,
        lastUpdatedAt: first.updatedAt,
        stale: false,
      });
      const storefront = getState().library.account.storefront;
      setAccountSummary({ lastRefreshAt: first.updatedAt });
      await ensureLibraryCache(generation);
      if (!isCurrent()) return;
      let stored = false;
      try {
        // One replacement, so a crash leaves the old list or the new one.
        stored = await enqueueCacheMutation(isCurrent, () =>
          libraryCache.replaceSection(
            LIBRARY_CACHE_SCOPE,
            section,
            reloadAll
              ? chunkedCachePages(list.items, list.next, first.updatedAt)
              : [first],
          ),
        );
      } catch (error) {
        log(
          `Library cache write failed (${section}): ${safeErrorMessage(error)}`,
        );
      }
      if (!stored) return;
      try {
        await enqueueCacheMutation(isCurrent, () =>
          libraryCache.setMeta({
            scope: LIBRARY_CACHE_SCOPE,
            storefront,
            lastRefreshAt: first.updatedAt,
          }),
        );
      } catch (error) {
        log(`Library cache metadata write failed: ${safeErrorMessage(error)}`);
      }
    } catch (error) {
      if (!isCurrent()) return;
      const message = safeErrorMessage(error);
      const latest = shownSection(section);
      // `stale` with an error means the refresh failed; a failed later page
      // alone leaves `stale` as it was.
      setLibraryCollectionState(section, {
        status: latest.items.length > 0 ? "success" : "error",
        source: latest.items.length > 0 ? latest.source : "none",
        error: message,
        stale: latest.items.length > 0,
      });
      log(`Library refresh failed (${section}): ${message}`);
      if (latest.items.length === 0) throw error;
    }
  };

  const loadLibrarySection = async (
    section: LibrarySection,
    options: { refresh?: boolean; cursor?: string } = {},
  ): Promise<void> => {
    const generation = cache.currentGeneration();
    if (isOffline()) {
      await showOfflineSection(section, generation);
      return;
    }
    requireLibrary();
    if (options.cursor) {
      await loadMoreLibrarySection(section, options.cursor, generation);
      return;
    }
    if (!options.refresh) {
      const inFlight = refreshingSections.get(section);
      if (inFlight) {
        // Whoever started it reports its failure.
        await inFlight.catch(() => undefined);
        return;
      }
      const refreshed = refreshedAt.get(section);
      if (
        refreshed !== undefined &&
        Date.now() - refreshed < STALE_AFTER_MS &&
        shownSection(section).items.length > 0
      ) {
        return;
      }
    }
    await refreshLibrarySection(section, generation);
  };

  const loadNextPage = async (
    section: LibrarySection,
    client: AppleMusicLibraryClient,
    cursor: string,
    generation: number,
    requestId: number,
  ): Promise<void> => {
    const history = cursorHistory(section);
    const isCurrent = (): boolean =>
      isAccountGenerationCurrent(generation) &&
      libraryRequests.get(section) === requestId;
    setLibraryCollectionState(section, {
      status: "loading",
      error: undefined,
    });
    try {
      const raw = await fetchSectionPage(client, section, cursor);
      const page = asPage(raw, cursor, now());
      if (!isCurrent()) return;
      const nextPath =
        page.next === undefined
          ? undefined
          : safeNextPath(page.next, ["/v1/me/"]);
      const repeated =
        nextPath === cursor ||
        (nextPath !== undefined && history.has(nextPath));
      // A repeated cursor would loop forever, so the cached page and the list
      // both drop that cursor while keeping the items already received.
      const storedPage = repeated ? { ...page, next: undefined } : page;
      await ensureLibraryCache(generation);
      if (!isCurrent()) return;
      const pageByPage =
        shownSection(section).items.length + page.items.length <=
        PAGE_BY_PAGE_CACHE_ITEMS;
      const save = async (write: () => Promise<void>): Promise<void> => {
        try {
          await enqueueCacheMutation(isCurrent, write);
        } catch (error) {
          log(
            `Library cache write failed (${section}): ${safeErrorMessage(error)}`,
          );
        }
      };
      if (pageByPage) {
        await save(() =>
          libraryCache.writePage(LIBRARY_CACHE_SCOPE, section, storedPage),
        );
      }
      if (!isCurrent()) return;
      history.add(cursor);
      appendLibraryCollectionItems(section, page.items, {
        source: "network",
        next: storedPage.next,
        lastUpdatedAt: page.updatedAt,
      });
      if (repeated) {
        const latest = getState().library.collections[section];
        setLibraryCollectionState(section, {
          status: latest.items.length > 0 ? "success" : "error",
          error: REPEATED_LIBRARY_PAGE_MESSAGE,
        });
        log(
          `Library paging stopped (${section}): ${REPEATED_LIBRARY_PAGE_MESSAGE}`,
        );
      }
      if (!pageByPage && !storedPage.next) {
        const whole = shownSection(section).items;
        await save(() =>
          libraryCache.replaceSection(
            LIBRARY_CACHE_SCOPE,
            section,
            chunkedCachePages(whole, undefined, page.updatedAt),
          ),
        );
      }
    } catch (error) {
      if (!isCurrent()) return;
      const message = safeErrorMessage(error);
      const latest = getState().library.collections[section];
      setLibraryCollectionState(section, {
        status: latest.items.length > 0 ? "success" : "error",
        error: message,
      });
      log(`Library page load failed (${section}): ${message}`);
      throw error;
    }
  };

  const loadMoreLibrarySection = async (
    section: LibrarySection,
    cursorOverride?: string,
    generation = cache.currentGeneration(),
  ): Promise<void> => {
    if (!isAccountGenerationCurrent(generation)) return;
    if (isOffline()) return;
    // A refresh replaces the list from its first page; appending a page now
    // would cancel that refresh, so wait and continue the refreshed list. The
    // observer does not fire again for a call dropped here.
    const refreshing = refreshingSections.get(section);
    if (refreshing) {
      // Whoever started it reports its failure.
      await refreshing.catch(() => undefined);
      if (shownSection(section).error) return;
      // The cursor passed in belongs to the list from before the refresh.
      await loadMoreLibrarySection(section, undefined, generation);
      return;
    }
    const current = shownSection(section);
    const cursor = safeNextPath(cursorOverride ?? current.next, ["/v1/me/"]);
    if (!cursor) return;
    const running = pageLoads.get(section);
    if (
      running?.cursor === cursor &&
      running.requestId === libraryRequests.get(section)
    ) {
      return running.load;
    }
    const client = requireLibrary();
    const requestId = (libraryRequests.get(section) ?? 0) + 1;
    libraryRequests.set(section, requestId);
    const load = loadNextPage(section, client, cursor, generation, requestId);
    pageLoads.set(section, { cursor, requestId, load });
    try {
      await load;
    } finally {
      if (pageLoads.get(section)?.load === load) pageLoads.delete(section);
    }
  };

  /**
   * Fetches every remaining page so client-side sort and filter see the whole
   * list. Pages run one at a time because each cursor comes from the page
   * before it. An unchanged `next` means the page was not applied (a refresh
   * replaced the load), so stop instead of asking for the same page again.
   */
  const loadAllLibraryPages = async (
    section: LibrarySection,
    generation: number,
  ): Promise<void> => {
    for (let pages = 0; pages < MAX_LOAD_ALL_PAGES; pages += 1) {
      // A refresh shows its list before it finishes writing the cache, and the
      // next cursor is only settled once it ends.
      const refreshing = refreshingSections.get(section);
      if (refreshing) {
        await refreshing.catch(() => undefined);
        // A failed refresh kept the old list; paging on would hide its error.
        if (getState().library.collections[section].error) return;
      }
      const next = getState().library.collections[section].next;
      if (!next || !isAccountGenerationCurrent(generation) || isOffline()) {
        return;
      }
      try {
        await loadMoreLibrarySection(section, undefined, generation);
      } catch {
        // loadMoreLibrarySection already recorded the error in the collection.
        return;
      }
      if (getState().library.collections[section].next === next) return;
    }
  };

  const loadAllLibrarySection = (section: LibrarySection): Promise<void> => {
    const generation = cache.currentGeneration();
    const inFlight = loadingAllSections.get(section);
    if (inFlight?.generation === generation) return inFlight.load;
    // `finally` runs after this assignment, so the entry is always stored first.
    const load = loadAllLibraryPages(section, generation).finally(() => {
      if (loadingAllSections.get(section)?.load === load) {
        loadingAllSections.delete(section);
      }
    });
    loadingAllSections.set(section, { generation, load });
    return load;
  };
  return {
    showCachedSection,
    /** Drops in-flight section state when the library cache is cleared. */
    reset(): void {
      refreshedAt.clear();
      refreshingSections.clear();
      pageLoads.clear();
      libraryRequests.clear();
      requestedCursors.clear();
    },
    refreshLibrarySection,
    loadLibrarySection,
    loadMoreLibrarySection,
    loadAllLibrarySection,
  };
}

export type SectionLoader = ReturnType<typeof createSectionLoader>;
