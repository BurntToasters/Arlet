import { loadRadioStations } from "../musickit/catalog.ts";
import {
  BROWSE_PAGE_LIMIT,
  loadBrowseCharts,
  loadBrowseGenres,
  loadBrowseShelfPage,
  loadStationGenreStations,
  loadStationGenres,
  type BrowseCharts,
  type BrowseShelfKind,
  type BrowseShelfResult,
} from "../musickit/browse.ts";
import {
  LIBRARY_SEARCH_KINDS,
  SEARCH_GROUP_KINDS,
  SEARCH_OVERVIEW_LIMIT,
  SEARCH_PAGE_LIMIT,
  loadSearchSuggestions,
  searchCatalog,
  searchCatalogPage,
  searchLibrary,
  searchLibraryPage,
  type CatalogSearchResult,
  type LibrarySearchKind,
  type LibrarySearchResult,
  type SearchGroupKind,
  type SearchPage,
} from "../musickit/search.ts";
import type { Track } from "../domain/music.ts";
import { safeNextPath } from "../musickit/response.ts";
import {
  getState,
  resetDiscoveryState,
  setBrowseState,
  setRadioState,
  setSearchState,
  type BrowseShelfPaging,
  type BrowseState,
  type RadioSectionState,
  type SearchPagingState,
  type SearchResourceGroups,
} from "../state.ts";
import {
  safeErrorMessage,
  type ControllerContext,
} from "./controller-support.ts";
import { STALE_AFTER_MS } from "./library-loader-helpers.ts";

/** Longest Radio holds its stations back for the genre chips above them. */
const RADIO_GENRE_WAIT_MS = 500;
const RADIO_SHELVES = ["personal", "live", "recent"] as const;

type SearchSource = "catalog" | "library";

function emptySearchGroups(): SearchResourceGroups {
  return {
    songs: [],
    albums: [],
    artists: [],
    playlists: [],
    stations: [],
    curators: [],
    recordLabels: [],
    activities: [],
    paging: {},
    status: "idle",
  };
}

/** Each group's next offset; a short first page means nothing more to load. */
function pagingFromCounts(
  counts: CatalogSearchResult["counts"],
): SearchResourceGroups["paging"] {
  const paging: SearchResourceGroups["paging"] = {};
  for (const kind of SEARCH_GROUP_KINDS) {
    paging[kind] = {
      status: counts[kind] < SEARCH_OVERVIEW_LIMIT ? "done" : "idle",
      offset: counts[kind],
    };
  }
  return paging;
}

function catalogGroups(result: CatalogSearchResult): SearchResourceGroups {
  return {
    songs: result.songs,
    albums: result.albums,
    artists: result.artists,
    playlists: result.playlists,
    stations: result.stations,
    curators: result.curators,
    recordLabels: result.recordLabels ?? [],
    activities: result.activities ?? [],
    top: result.top,
    paging: pagingFromCounts(result.counts),
    status: "success",
  };
}

function libraryGroups(result: LibrarySearchResult): SearchResourceGroups {
  const paging: SearchResourceGroups["paging"] = {};
  for (const kind of LIBRARY_SEARCH_KINDS) {
    const count = result.counts[kind];
    paging[kind] = {
      status: count < SEARCH_PAGE_LIMIT ? "done" : "idle",
      offset: count,
    };
  }
  return {
    songs: result.songs,
    albums: result.albums,
    artists: result.artists,
    playlists: result.playlists,
    stations: [],
    curators: [],
    recordLabels: [],
    activities: [],
    paging,
    status: "success",
  };
}

const isLibrarySearchKind = (
  kind: SearchGroupKind,
): kind is LibrarySearchKind =>
  (LIBRARY_SEARCH_KINDS as readonly SearchGroupKind[]).includes(kind);

/** Keeps the first copy of each id, so a page that overlaps is harmless. */
function mergeById<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
): T[] {
  const seen = new Set(existing.map((item) => item.id));
  return [
    ...existing,
    ...incoming.filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    }),
  ];
}

function appendPage(
  groups: SearchResourceGroups,
  page: SearchPage,
): SearchResourceGroups {
  switch (page.kind) {
    case "songs":
      return { ...groups, songs: mergeById(groups.songs, page.items) };
    case "albums":
      return { ...groups, albums: mergeById(groups.albums, page.items) };
    case "artists":
      return { ...groups, artists: mergeById(groups.artists, page.items) };
    case "playlists":
      return { ...groups, playlists: mergeById(groups.playlists, page.items) };
    case "stations":
      return { ...groups, stations: mergeById(groups.stations, page.items) };
    case "curators":
      return { ...groups, curators: mergeById(groups.curators, page.items) };
    case "record-labels":
      return {
        ...groups,
        recordLabels: mergeById(groups.recordLabels ?? [], page.items),
      };
    case "activities":
      return {
        ...groups,
        activities: mergeById(groups.activities ?? [], page.items),
      };
  }
}

/** Apple cursors this app may follow; anything else ends the paging. */
const CATALOG_NEXT_PREFIXES = ["/v1/catalog/"] as const;

/**
 * Paging for a freshly loaded shelf: idle, with Apple's cursor if one came and
 * it points inside the catalog. An invalid cursor leaves the shelf with no more pages.
 */
function shelfPaging(page: { next?: string }): BrowseShelfPaging {
  const next = safeNextPath(page.next, CATALOG_NEXT_PREFIXES);
  return { status: "idle", ...(next ? { next } : {}) };
}

/**
 * A shelf page still loading when its refresh fails is dropped with that
 * refresh, so the shelf goes back to idle and keeps its cursor for Load more.
 */
function settleLoadingPaging(
  paging: BrowseState["paging"],
): BrowseState["paging"] {
  const settled: BrowseState["paging"] = { ...paging };
  for (const kind of Object.keys(paging) as BrowseShelfKind[]) {
    const shelf = paging[kind];
    if (shelf?.status === "loading") {
      settled[kind] = { ...shelf, status: "idle" };
    }
  }
  return settled;
}

function pagingFromCharts(charts: BrowseCharts): BrowseState["paging"] {
  return {
    songs: shelfPaging(charts.songs),
    albums: shelfPaging(charts.albums),
    playlists: shelfPaging(charts.playlists),
    cityCharts: shelfPaging(charts.cityCharts),
    dailyCharts: shelfPaging(charts.dailyCharts),
  };
}

/** The shelf that a further page belongs to, with its first copies kept. */
function appendShelfPage(
  browse: BrowseState,
  page: BrowseShelfResult,
): Partial<BrowseState> {
  switch (page.kind) {
    case "songs":
      return { songs: mergeById(browse.songs, page.items) };
    case "albums":
      return { albums: mergeById(browse.albums, page.items) };
    case "playlists":
      return { playlists: mergeById(browse.playlists, page.items) };
    case "cityCharts":
      return { cityCharts: mergeById(browse.cityCharts, page.items) };
    case "dailyCharts":
      return { dailyCharts: mergeById(browse.dailyCharts, page.items) };
  }
}

/** Loaded long enough ago that the next visit reads it again. */
function isStale(loadedAt: number | undefined): boolean {
  return Date.now() - (loadedAt ?? 0) >= STALE_AFTER_MS;
}

/** Browse charts, radio shelves, and catalog/library search. */
export function createDiscovery(
  context: ControllerContext,
  _dependencies?: object,
) {
  const { requireMusic, now, log } = context;
  let browseRequestId = 0;
  let radioRequestId = 0;
  let radioGenreRequestId = 0;
  let searchRequestId = 0;
  let suggestRequestId = 0;
  // Stop the reads a newer term has replaced.
  let searchAbort: AbortController | undefined;
  let suggestAbort: AbortController | undefined;
  // A list that failed is asked for again on the next visit. An empty one that
  // Apple sent is not.
  let browseGenresFailed = false;
  let radioGenresFailed = false;
  let lastSearchTracks: Track[] = [];
  let lastSearchSource: SearchSource = "catalog";
  // The term whose results each source holds: a failed search keeps them only
  // when it was for that same term.
  let resultTerms = { catalog: "", library: "" };

  /** Genre names are optional: without them the picker keeps "All genres". */
  const storeBrowseGenres = async (
    instance: MusicKit.MusicKitInstance,
    requestId: number,
  ): Promise<void> => {
    browseGenresFailed = false;
    try {
      const genres = await loadBrowseGenres(instance);
      if (requestId === browseRequestId) setBrowseState({ genres });
    } catch (error) {
      log(`Browse genres failed: ${safeErrorMessage(error)}`);
      if (requestId === browseRequestId) browseGenresFailed = true;
    }
  };

  const loadBrowse = async (
    options: { refresh?: boolean; genreId?: string } = {},
  ): Promise<void> => {
    const current = getState().browse;
    // "" is the All genres choice, so only an absent option keeps the genre.
    const genreId = options.genreId ?? current.genreId;
    const genreChanged = genreId !== current.genreId;
    // An old Browse is read again under the shelves already shown.
    if (
      !options.refresh &&
      !genreChanged &&
      current.status === "success" &&
      !isStale(current.lastUpdatedAt)
    ) {
      if (browseGenresFailed) {
        await storeBrowseGenres(requireMusic(), browseRequestId);
      }
      return;
    }
    const requestId = ++browseRequestId;
    const hadCharts =
      current.songs.length > 0 ||
      current.albums.length > 0 ||
      current.playlists.length > 0;
    // A different genre starts with empty shelves, so its first load shows
    // skeletons rather than the previous genre's charts.
    setBrowseState({
      genreId,
      status: hadCharts && !genreChanged ? "refreshing" : "loading",
      ...(genreChanged
        ? {
            songs: [],
            albums: [],
            playlists: [],
            cityCharts: [],
            dailyCharts: [],
            paging: {},
          }
        : {}),
      error: undefined,
    });
    try {
      const instance = requireMusic();
      // Stored as they arrive and not waited for: charts that fail (one genre
      // Apple cannot answer) must still leave the list to pick another from.
      if (!current.genres.length) void storeBrowseGenres(instance, requestId);
      const charts = await loadBrowseCharts(instance, {
        genreId,
        limit: BROWSE_PAGE_LIMIT,
      });
      // A response for an older genre, refresh, or account is dropped.
      if (requestId !== browseRequestId) return;
      setBrowseState({
        status: "success",
        songs: charts.songs.items,
        albums: charts.albums.items,
        playlists: charts.playlists.items,
        cityCharts: charts.cityCharts.items,
        dailyCharts: charts.dailyCharts.items,
        paging: pagingFromCharts(charts),
        lastUpdatedAt: now(),
        error: undefined,
      });
    } catch (error) {
      if (requestId !== browseRequestId) return;
      const message = safeErrorMessage(error);
      setBrowseState({
        status: "error",
        error: message,
        paging: settleLoadingPaging(getState().browse.paging),
      });
      log(`Browse load failed: ${message}`);
      throw error;
    }
  };

  /** A failure keeps the chips hidden and does not count against a shelf. */
  const storeRadioGenres = async (requestId: number): Promise<void> => {
    radioGenresFailed = false;
    try {
      const genres = await loadStationGenres(requireMusic());
      if (requestId === radioRequestId) setRadioState({ genres });
    } catch (error) {
      log(`Radio genres failed: ${safeErrorMessage(error)}`);
      if (requestId === radioRequestId) radioGenresFailed = true;
    }
  };

  const setRadioShelf = (
    kind: (typeof RADIO_SHELVES)[number],
    shelf: RadioSectionState,
  ): void => {
    setRadioState({ [kind]: shelf });
    const radio = getState().radio;
    const errors = RADIO_SHELVES.flatMap((name) => radio[name].error ?? []);
    setRadioState({ error: errors.join("; ") || undefined });
  };

  /** Reads again only what failed on a Radio that is otherwise current. */
  const fillRadioGaps = async (): Promise<void> => {
    const requestId = radioRequestId;
    const radio = getState().radio;
    const reads = RADIO_SHELVES.filter(
      (kind) => radio[kind].status === "error",
    ).map(async (kind) => {
      const { items } = radio[kind];
      setRadioShelf(kind, { status: "loading", items });
      try {
        const stations = await loadRadioStations(requireMusic(), kind);
        if (requestId !== radioRequestId) return;
        setRadioShelf(kind, { status: "success", items: stations });
      } catch (error) {
        if (requestId !== radioRequestId) return;
        setRadioShelf(kind, {
          status: "error",
          items,
          error: safeErrorMessage(error),
        });
      }
    });
    if (radioGenresFailed) reads.push(storeRadioGenres(requestId));
    if (radio.genreId && radio.genreStations.status === "error") {
      reads.push(loadRadioGenre(radio.genreId, true));
    }
    await Promise.all(reads);
  };

  const loadRadio = async (
    options: { refresh?: boolean } = {},
  ): Promise<void> => {
    const current = getState().radio;
    const loaded = current.status === "success";
    if (!options.refresh && loaded && !isStale(current.lastUpdatedAt)) {
      await fillRadioGaps();
      return;
    }
    // Reopening an old Radio refreshes it under the shelves already shown.
    const quiet = !options.refresh && loaded;
    const requestId = ++radioRequestId;
    const hadData =
      current.personal.items.length > 0 ||
      current.live.items.length > 0 ||
      current.recent.items.length > 0;
    setRadioState({
      status: hadData || quiet ? "refreshing" : "loading",
      personal: { ...current.personal, status: "loading", error: undefined },
      live: { ...current.live, status: "loading", error: undefined },
      recent: { ...current.recent, status: "loading", error: undefined },
      error: undefined,
    });
    // Station genres are a separate, optional list, stored as they arrive.
    const genreLoad = current.genres.length
      ? undefined
      : storeRadioGenres(requestId);
    const results = await Promise.allSettled(
      RADIO_SHELVES.map((kind) =>
        Promise.resolve().then(() => loadRadioStations(requireMusic(), kind)),
      ),
    );
    // A short wait keeps late chips from pushing the stations down.
    if (genreLoad) {
      await Promise.race([
        genreLoad,
        new Promise<void>((resolve) =>
          setTimeout(resolve, RADIO_GENRE_WAIT_MS),
        ),
      ]);
    }
    if (requestId !== radioRequestId) return;
    let successCount = 0;
    const next = {
      personal: { ...current.personal },
      live: { ...current.live },
      recent: { ...current.recent },
    };
    results.forEach((result, index) => {
      const kind = RADIO_SHELVES[index];
      if (!kind) return;
      if (result.status === "fulfilled") {
        successCount += 1;
        next[kind] = { status: "success", items: result.value };
      } else {
        next[kind] = {
          status: "error",
          items: current[kind].items,
          error: safeErrorMessage(result.reason),
        };
      }
    });
    const errors = results
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      )
      .map((result) => safeErrorMessage(result.reason));
    setRadioState({
      ...next,
      // With no saved stations, a failed quiet reload keeps the page rather
      // than replacing it with the error page.
      status: successCount > 0 || (quiet && !hadData) ? "success" : "error",
      error: errors.length ? errors.join("; ") : undefined,
      lastUpdatedAt: successCount > 0 ? now() : current.lastUpdatedAt,
    });
    if (successCount === 0)
      throw new Error(errors.join("; ") || "Radio unavailable.");
    // A refresh also refreshes the station genre that is open.
    const openGenre = getState().radio.genreId;
    if (openGenre) void loadRadioGenre(openGenre, quiet);
  };

  /**
   * Stations of one station genre for the open Radio shelf. An empty id closes
   * it. Failures show inside the shelf, so this does not throw. `keep` leaves
   * the stations shown in place while they are read again, and if that fails.
   */
  const loadRadioGenre = async (
    genreId: string,
    keep = false,
  ): Promise<void> => {
    const requestId = ++radioGenreRequestId;
    const id = genreId.trim();
    if (!id) {
      setRadioState({
        genreId: "",
        genreStations: { status: "idle", items: [] },
      });
      return;
    }
    const shown = getState().radio;
    const kept = keep && shown.genreId === id ? shown.genreStations.items : [];
    setRadioState({
      genreId: id,
      genreStations: { status: "loading", items: kept },
    });
    try {
      const items = await loadStationGenreStations(requireMusic(), id);
      if (requestId !== radioGenreRequestId) return;
      setRadioState({ genreStations: { status: "success", items } });
    } catch (error) {
      if (requestId !== radioGenreRequestId) return;
      const message = safeErrorMessage(error);
      setRadioState({
        genreStations: { status: "error", items: kept, error: message },
      });
      log(`Radio genre load failed: ${message}`);
    }
  };

  /**
   * Appends the next page of one Browse shelf. The shelf's cursor is kept
   * until a page comes back without one; a shelf reload drops the response.
   * Nothing loads while a Browse load or refresh is running.
   */
  const loadMoreBrowseShelf = async (kind: BrowseShelfKind): Promise<void> => {
    const browse = getState().browse;
    // A load or refresh replaces the shelves and their cursors, so no page
    // follows the old cursor while one runs.
    if (browse.status === "loading" || browse.status === "refreshing") return;
    const paging = browse.paging[kind];
    if (!paging?.next || paging.status === "loading") return;
    const requestId = browseRequestId;
    // Re-checked where the cursor is followed; an invalid one ends the shelf.
    const next = safeNextPath(paging.next, CATALOG_NEXT_PREFIXES);
    if (!next) {
      setBrowseState({
        paging: {
          ...getState().browse.paging,
          [kind]: { status: "idle" },
        },
      });
      return;
    }
    const setPaging = (patch: BrowseShelfPaging): void => {
      setBrowseState({
        paging: { ...getState().browse.paging, [kind]: patch },
      });
    };
    setPaging({ ...paging, status: "loading", error: undefined });
    try {
      const page = await loadBrowseShelfPage(requireMusic(), kind, next);
      if (requestId !== browseRequestId) return;
      const browse = getState().browse;
      setBrowseState({
        ...appendShelfPage(browse, page),
        paging: { ...browse.paging, [kind]: shelfPaging(page) },
      });
    } catch (error) {
      if (requestId !== browseRequestId) return;
      const message = safeErrorMessage(error);
      setPaging({ ...paging, status: "error", error: message });
      log(`Browse ${kind} page failed: ${message}`);
    }
  };

  const setSearchSource = (source: SearchSource): void => {
    const search = getState().search;
    const groups = source === "catalog" ? search.catalog : search.library;
    lastSearchSource = source;
    lastSearchTracks = groups.songs;
    setSearchState({
      activeSource: source,
      results: groups.songs,
    });
  };

  /** A source's results after a failed search: only the same term's survive. */
  const keptGroups = (
    source: SearchSource,
    groups: SearchResourceGroups,
    term: string,
  ): SearchResourceGroups =>
    resultTerms[source] === term ? groups : emptySearchGroups();

  const search = async (term: string): Promise<Track[]> => {
    const trimmed = term.trim();
    const requestId = ++searchRequestId;
    searchAbort?.abort();
    searchAbort = new AbortController();
    const { signal } = searchAbort;
    setSearchState({
      query: trimmed,
      status: trimmed ? "loading" : "idle",
      results: [],
      catalog: trimmed
        ? {
            ...getState().search.catalog,
            status: "loading",
            error: undefined,
          }
        : emptySearchGroups(),
      library: trimmed
        ? {
            ...getState().search.library,
            status: "loading",
            error: undefined,
          }
        : emptySearchGroups(),
      error: undefined,
      requestId,
    });
    if (!trimmed) {
      lastSearchTracks = [];
      return [];
    }
    try {
      const instance = requireMusic();
      const results = await Promise.allSettled([
        searchCatalog(instance, trimmed, {
          limit: SEARCH_OVERVIEW_LIMIT,
          signal,
        }),
        searchLibrary(instance, trimmed, {
          limit: SEARCH_PAGE_LIMIT,
          signal,
        }),
      ]);
      if (requestId !== searchRequestId) return [];
      const currentSearch = getState().search;
      // A user can switch source tabs while both requests are in flight.
      // Preserve that selection when the response settles instead of
      // restoring the tab that started the request.
      const selectedSource = currentSearch.activeSource;
      const catalog: SearchResourceGroups =
        results[0].status === "fulfilled"
          ? catalogGroups(results[0].value)
          : {
              ...keptGroups("catalog", currentSearch.catalog, trimmed),
              status: "error",
              error: safeErrorMessage(results[0].reason),
              top: undefined,
              paging: {},
            };
      // The library source has no stations, curators, or top result.
      const library: SearchResourceGroups =
        results[1].status === "fulfilled"
          ? libraryGroups(results[1].value)
          : {
              ...keptGroups("library", currentSearch.library, trimmed),
              stations: [],
              curators: [],
              recordLabels: [],
              activities: [],
              paging: {},
              status: "error",
              error: safeErrorMessage(results[1].reason),
            };
      if (results[0].status === "fulfilled") resultTerms.catalog = trimmed;
      if (results[1].status === "fulfilled") resultTerms.library = trimmed;
      const groups = selectedSource === "catalog" ? catalog : library;
      const tracks = groups.songs;
      const successful = results.some(
        (result) => result.status === "fulfilled",
      );
      const providerErrors = results
        .filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        )
        .map((result) => safeErrorMessage(result.reason));
      lastSearchSource = selectedSource;
      lastSearchTracks = tracks;
      setSearchState({
        query: trimmed,
        status: successful ? "success" : "error",
        results: tracks,
        catalog,
        library,
        activeSource: selectedSource,
        error: successful ? undefined : providerErrors.join("; "),
        requestId,
      });
      log(`Found ${tracks.length} song${tracks.length === 1 ? "" : "s"}.`);
      return tracks;
    } catch (error) {
      if (requestId !== searchRequestId) return [];
      const message = safeErrorMessage(error);
      const currentSearch = getState().search;
      setSearchState({
        query: trimmed,
        status: "error",
        results: [],
        catalog: {
          ...keptGroups("catalog", currentSearch.catalog, trimmed),
          status: "error",
          error: message,
        },
        library: {
          ...keptGroups("library", currentSearch.library, trimmed),
          status: "error",
          error: message,
        },
        error: message,
        requestId,
      });
      log(`Search failed: ${message}`);
      return [];
    }
  };

  /**
   * Typeahead for the Search field. Only the newest response is kept, and
   * terms under two characters clear the list without a request.
   */
  const suggestSearch = async (term: string): Promise<void> => {
    const trimmed = term.trim();
    const requestId = ++suggestRequestId;
    suggestAbort?.abort();
    suggestAbort = new AbortController();
    const { signal } = suggestAbort;
    const current = getState().search;
    if (trimmed.length < 2 || current.activeSource !== "catalog") {
      setSearchState({
        suggestions: { term: trimmed, status: "idle", items: [] },
      });
      return;
    }
    // Rows from the previous term stay up as stale while this one loads; the
    // loading status is what marks them stale in the view.
    setSearchState({
      suggestions: {
        term: trimmed,
        status: "loading",
        items: current.suggestions.items,
      },
    });
    try {
      const items = await loadSearchSuggestions(requireMusic(), trimmed, {
        signal,
      });
      if (requestId !== suggestRequestId) return;
      setSearchState({
        suggestions: { term: trimmed, status: "success", items },
      });
    } catch {
      if (requestId !== suggestRequestId) return;
      setSearchState({
        suggestions: { term: trimmed, status: "error", items: [] },
      });
    }
  };

  /**
   * Appends the next "See all" page of one group, catalog or Your Library.
   * Each group pages from its own offset; a search that starts meanwhile
   * drops the response.
   */
  const loadMoreSearch = async (kind: SearchGroupKind): Promise<void> => {
    const search = getState().search;
    if (search.status === "loading") return;
    const source = search.activeSource;
    const groups = source === "catalog" ? search.catalog : search.library;
    const paging = groups.paging[kind];
    if (!paging || paging.status === "loading" || paging.status === "done") {
      return;
    }
    const requestId = searchRequestId;
    const term = search.query;
    const setPaging = (next: SearchPagingState): void => {
      const current = getState().search[source];
      setSearchState({
        [source]: { ...current, paging: { ...current.paging, [kind]: next } },
      });
    };
    setPaging({ ...paging, status: "loading", error: undefined });
    try {
      let page: SearchPage;
      if (source === "catalog") {
        page = await searchCatalogPage(
          requireMusic(),
          term,
          kind,
          paging.offset,
        );
      } else {
        if (!isLibrarySearchKind(kind)) return;
        page = await searchLibraryPage(
          requireMusic(),
          term,
          kind,
          paging.offset,
        );
      }
      if (requestId !== searchRequestId) return;
      const next = appendPage(getState().search[source], page);
      const nextPaging: SearchPagingState = {
        status: page.count < SEARCH_PAGE_LIMIT ? "done" : "idle",
        offset: paging.offset + page.count,
      };
      // The page is cached under its source either way. Playback only follows
      // it while that source is still selected; otherwise a tab selected
      // mid-request would show rows with the other source's play indices.
      const updatesPlayback =
        kind === "songs" && getState().search.activeSource === source;
      setSearchState({
        [source]: {
          ...next,
          paging: { ...next.paging, [kind]: nextPaging },
        },
        ...(updatesPlayback ? { results: next.songs } : {}),
      });
      if (updatesPlayback) lastSearchTracks = next.songs;
    } catch (error) {
      if (requestId !== searchRequestId) return;
      const message = safeErrorMessage(error);
      setPaging({ ...paging, status: "error", error: message });
      log(`Search ${kind} page failed: ${message}`);
    }
  };

  /** Tracks the play actions use for the current search source. */
  const searchTracks = (): Track[] =>
    lastSearchTracks.length
      ? lastSearchTracks
      : lastSearchSource === "catalog"
        ? getState().search.catalog.songs
        : getState().search.library.songs;

  return {
    loadBrowse,
    loadMoreBrowseShelf,
    loadRadio,
    loadRadioGenre,
    search,
    suggestSearch,
    loadMoreSearch,
    setSearchSource,
    searchTracks,
    lastSearchTracks: (): Track[] => lastSearchTracks,
    /**
     * Invalidates in-flight browse, radio, and search responses and forgets
     * search results. Runs on sign-out and authorization so a late response
     * cannot land in the next account's state.
     */
    resetAccount(): void {
      browseRequestId += 1;
      radioRequestId += 1;
      radioGenreRequestId += 1;
      searchRequestId += 1;
      suggestRequestId += 1;
      searchAbort?.abort();
      suggestAbort?.abort();
      browseGenresFailed = false;
      radioGenresFailed = false;
      lastSearchTracks = [];
      resultTerms = { catalog: "", library: "" };
      resetDiscoveryState();
    },
  };
}
