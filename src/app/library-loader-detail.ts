import {
  LIBRARY_PAGE_LIMIT,
  type AppleMusicLibraryClient,
} from "../musickit/library.ts";
import { CATALOG_TRACK_PAGE_LIMIT } from "../musickit/library-pages.ts";
import { LIBRARY_CACHE_SCOPE, type CachedPage } from "../library/cache.ts";
import type { MusicSource } from "../domain/music.ts";
import { httpStatusOf } from "../musickit/errors.ts";
import {
  getState,
  libraryDetailKey,
  setLibraryDetailState,
  type LibraryDetailState,
  type LibraryEntity,
  type LibrarySection,
} from "../state.ts";
import {
  asLibraryEntities,
  asNext,
  detailCacheSection,
  detailFromResponse,
  detailRequestKey,
  libraryMethod,
  safeErrorMessage,
} from "./controller-support.ts";
import {
  OFFLINE_MESSAGE,
  PUBLISH_BATCH_PAGES,
  PUBLISH_EVERY_PAGE_LIMIT,
  cachedDetailPatch,
  chunkedCachePages,
  detailChildren,
  detailLabels,
  followableCursor,
  type DetailKind,
  type DetailLoadOptions,
  type DetailRequests,
  type LibraryLoaderDeps,
} from "./library-loader-helpers.ts";

/**
 * Upper bound for one detail list: Apple's library limit. The cap only stops
 * asking for more pages; songs already fetched are never dropped, and a
 * remaining `next` keeps the list incomplete.
 */
const MAX_DETAIL_ITEMS = 100_000;

/** Album header fields read after the album itself. */
const EXTRA_FIELDS = ["shelves", "recordLabelId", "recordLabelName"] as const;

const savedExtras = (
  header: LibraryEntity | undefined,
): Partial<LibraryEntity> =>
  Object.fromEntries(
    EXTRA_FIELDS.flatMap((field) =>
      header?.[field] === undefined ? [] : [[field, header[field]]],
    ),
  );

/** The first page stays small so it shows sooner. */
const trackPageLimit = (
  source: MusicSource,
  cursor: string | undefined,
): number =>
  cursor && source === "catalog"
    ? CATALOG_TRACK_PAGE_LIMIT
    : LIBRARY_PAGE_LIMIT;

/**
 * Apple's sign that a list changed, so an unchanged one is not paged again:
 * when it was last edited, else how many songs it holds.
 */
function changeMarker(item: LibraryEntity | undefined): string | undefined {
  if (typeof item?.lastModifiedDate === "string") return item.lastModifiedDate;
  return typeof item?.trackCount === "number"
    ? `tracks:${item.trackCount}`
    : undefined;
}

interface DetailResult {
  item?: LibraryEntity;
  items: LibraryEntity[];
  next?: string;
  /** The header loaded and its list did not. */
  error?: string;
  /** Header fields that arrive after the songs. */
  extras?: Promise<Partial<LibraryEntity> | undefined>;
}

export interface DetailLoaderDeps extends LibraryLoaderDeps {
  detailRequests: DetailRequests;
  loadLibrarySection: (section: LibrarySection) => Promise<void>;
  showCachedSection: (section: LibrarySection) => Promise<void>;
}

export function createDetailLoader(deps: DetailLoaderDeps) {
  const {
    context,
    cache,
    requireLibrary,
    requireMusicClient,
    isOffline,
    getLibraryClient,
    detailRequests,
    loadLibrarySection,
    showCachedSection,
  } = deps;
  const { now, log } = context;
  const {
    libraryCache,
    isAccountGenerationCurrent,
    enqueueCacheMutation,
    ensureLibraryCache,
  } = cache;

  /** Cache-only detail read for offline mode; never touches the network. */
  const loadOfflineDetail = async (
    kind: DetailKind | "playlistFolder",
    cacheSection: string,
    id?: string,
    source?: MusicSource,
    isCurrent: () => boolean = () => true,
  ): Promise<void> => {
    await cache.awaitCacheReset();
    if (!isCurrent()) return;
    const cached = await libraryCache.readSection<LibraryEntity>(
      LIBRARY_CACHE_SCOPE,
      cacheSection,
    );
    if (!isCurrent()) return;
    if (!cached?.items.length) {
      setLibraryDetailState(
        kind,
        {
          status: "error",
          source: "none",
          error: OFFLINE_MESSAGE,
          stale: false,
        },
        id,
        source,
      );
      return;
    }
    setLibraryDetailState(
      kind,
      kind === "playlistFolder"
        ? {
            status: "success",
            source: "cache",
            item: cached.items[0],
            items: cached.items.slice(1),
            lastUpdatedAt: cached.updatedAt,
            stale: true,
          }
        : cachedDetailPatch(kind, cached, undefined),
      id,
      source,
    );
  };
  /** The one album-track path: the client builds it, for every caller. */
  const loadAlbumTracks = async (
    client: AppleMusicLibraryClient,
    id: string,
    source: MusicSource,
    cursor?: string,
  ): Promise<{ items: LibraryEntity[]; next?: string }> => {
    const page = await client.getAlbumTracks(id, source, {
      cursor,
      limit: trackPageLimit(source, cursor),
    });
    return { items: asLibraryEntities(page), next: asNext(page) };
  };

  /**
   * The artist's first album page; the rest load like any long list. `first`
   * is the views page when the artist request carried it.
   */
  const loadArtistAlbums = async (
    id: string,
    source: MusicSource,
    artistName: unknown,
    first?: { items: unknown[]; next?: string },
  ): Promise<{ items: LibraryEntity[]; next?: string; error?: string }> => {
    let refused: string | undefined;
    const client = getLibraryClient();
    // Test and preview clients may not implement the relationship.
    if (client && typeof client.getArtistAlbums === "function") {
      // The artist's own albums relationship lists every album, not just
      // those on the first loaded page of the whole library.
      try {
        const page =
          first ?? (await client.getArtistAlbums(id, undefined, source));
        return { items: asLibraryEntities(page), next: asNext(page) };
      } catch (error) {
        log(
          `Artist albums request failed (${source}): ${safeErrorMessage(error)}`,
        );
        // Apple answers 404 where there is no such list.
        if (httpStatusOf(error) !== 404) refused = safeErrorMessage(error);
        // Fall back to the loaded library so a failed relationship request
        // does not leave the artist with no albums.
      }
    }
    // A catalog artist is not in the library, so the library holds none of
    // its albums to fall back on.
    if (source === "catalog") return { items: [], error: refused };
    // The saved list will do; refreshing it could mean every page.
    await showCachedSection("albums");
    if (getState().library.collections.albums.items.length === 0) {
      await loadLibrarySection("albums");
    }
    const owned = getState().library.collections.albums.items.filter(
      (album) => {
        const candidate = album as LibraryEntity;
        return (
          typeof candidate.artistName === "string" &&
          typeof artistName === "string" &&
          candidate.artistName.localeCompare(artistName, undefined, {
            sensitivity: "base",
          }) === 0
        );
      },
    );
    return { items: owned, error: owned.length ? undefined : refused };
  };

  /**
   * Loads the pages after the first, so long playlists and albums list every
   * song. `onPage` shows each page as it arrives; without it the result is
   * returned in one piece. Resolves undefined once a newer load replaced it.
   */
  const loadRemainingDetailPages = async (
    kind: DetailKind,
    first: { items: LibraryEntity[]; next: string },
    fetchPage: (
      cursor: string,
    ) => Promise<{ items: LibraryEntity[]; next?: string }>,
    isCurrent: () => boolean,
    hasLeft: () => boolean,
    onPage?: (items: LibraryEntity[], next: string | undefined) => void,
  ): Promise<
    { items: LibraryEntity[]; next?: string; failed?: string } | undefined
  > => {
    const cursors = new Set<string>();
    const items = [...first.items];
    let cursor: string | undefined = followableCursor(first.next);
    let failure: string | undefined;
    let pagesSincePublish = 0;
    const publish = (): void => {
      onPage?.([...items], cursor);
      pagesSincePublish = 0;
    };
    while (cursor && items.length < MAX_DETAIL_ITEMS) {
      // Nobody is waiting for the rest; the next visit starts again.
      if (hasLeft()) return undefined;
      if (cursors.has(cursor)) {
        const article = kind === "playlist" ? "a" : "an";
        failure = `Apple Music repeated ${article} ${kind} page.`;
        log(`Detail paging stopped: ${failure}`);
        break;
      }
      cursors.add(cursor);
      let page: { items: LibraryEntity[]; next?: string };
      try {
        page = await fetchPage(cursor);
      } catch (error) {
        failure = safeErrorMessage(error);
        log(`Loading more of the ${kind} failed: ${failure}`);
        break;
      }
      if (!isCurrent()) return undefined;
      for (const item of page.items) items.push(item);
      cursor = followableCursor(page.next);
      pagesSincePublish += 1;
      if (
        items.length <= PUBLISH_EVERY_PAGE_LIMIT ||
        pagesSincePublish >= PUBLISH_BATCH_PAGES
      ) {
        publish();
      }
    }
    if (!isCurrent()) return undefined;
    // A partial refresh must not replace the cache or the list already shown.
    if (failure) {
      // Show every page fetched before the failure when there is no cache.
      if (pagesSincePublish > 0) publish();
      return { items, next: cursor, failed: failure };
    }
    return { items, next: cursor };
  };

  /** A full list still held for this session, when the cache has none. */
  const completeInMemory = (
    kind: DetailKind,
    id: string,
    source: MusicSource,
  ): CachedPage<LibraryEntity> | undefined => {
    const entry = (
      getState().library.details[kind] as unknown as Record<
        string,
        LibraryDetailState | undefined
      >
    )[libraryDetailKey(id, source)];
    if (entry?.status !== "success" || entry.next || entry.error) {
      return undefined;
    }
    return entry.item && entry.items.length > 0
      ? {
          items: [entry.item, ...entry.items],
          updatedAt: entry.lastUpdatedAt ?? now(),
        }
      : undefined;
  };

  /**
   * The saved songs after the first page, when the saved list is whole and
   * neither that page nor Apple's change marker differs from it.
   */
  const unchangedRest = (
    previous: CachedPage<LibraryEntity>,
    fresh: DetailResult,
    requestKey: string,
  ): LibraryEntity[] | undefined => {
    const [header, ...saved] = previous.items;
    if (previous.next || saved.length <= fresh.items.length) return undefined;
    if (fresh.items.some((item, index) => saved[index]?.id !== item.id)) {
      return undefined;
    }
    const before = changeMarker(header);
    const after = changeMarker(fresh.item);
    // Without a marker, one full read a session has to do.
    const unchanged =
      before === undefined && after === undefined
        ? detailRequests.wasComplete(requestKey)
        : before === after;
    return unchanged ? saved.slice(fresh.items.length) : undefined;
  };

  /**
   * Shared stale-while-revalidate flow for album, artist, and playlist
   * details. `fetchDetail` returns `undefined` once its request is stale.
   */
  const loadDetailResource = async (
    kind: DetailKind,
    id: string,
    source: MusicSource,
    options: DetailLoadOptions,
    fetchDetail: (
      client: AppleMusicLibraryClient,
      isCurrent: () => boolean,
    ) => Promise<DetailResult | undefined>,
    fetchMore?: (
      client: AppleMusicLibraryClient,
      cursor: string,
    ) => Promise<{ items: LibraryEntity[]; next?: string }>,
  ): Promise<void> => {
    const generation = cache.currentGeneration();
    const isAccountCurrent = (): boolean =>
      isAccountGenerationCurrent(generation);
    if (isOffline()) {
      await loadOfflineDetail(
        kind,
        detailCacheSection(kind, id, source),
        id,
        source,
        isAccountCurrent,
      );
      return;
    }
    const client =
      source === "library" ? requireLibrary() : requireMusicClient();
    const cacheSection = detailCacheSection(kind, id, source);
    const requestKey = detailRequestKey(kind, id, source);
    const requestId = detailRequests.begin(requestKey);
    const isCurrent = (): boolean =>
      isAccountCurrent() && detailRequests.isLatest(requestKey, requestId);
    const labels = detailLabels(kind);
    const setLoading = (): void =>
      setLibraryDetailState(
        kind,
        { status: "loading", error: undefined },
        id,
        source,
      );
    const explicit = options.refresh === true;
    if (explicit) detailRequests.forgetComplete(requestKey);
    const isShown = (): boolean => {
      const route = getState().navigation as {
        kind: string;
        id?: string;
        source?: MusicSource;
      };
      return (
        route.kind === kind &&
        route.id === id &&
        (route.source ?? "library") === source
      );
    };
    // Loads started away from the page, such as after an edit, run to the end.
    let wasShown = isShown();
    const hasLeft = (): boolean => {
      if (!isShown()) return wasShown;
      wasShown = true;
      return false;
    };
    // Read before the loading state below changes what it looks at.
    const held = completeInMemory(kind, id, source);
    let stalePage: CachedPage<LibraryEntity> | undefined;
    if (!explicit) {
      try {
        await ensureLibraryCache(generation);
        if (!isAccountCurrent()) return;
        const cached = await libraryCache.readSection<LibraryEntity>(
          LIBRARY_CACHE_SCOPE,
          cacheSection,
        );
        if (!isCurrent()) {
          stalePage = undefined;
        } else if (cached?.items.length) {
          stalePage = cached;
          setLibraryDetailState(
            kind,
            cachedDetailPatch(kind, cached, undefined),
            id,
            source,
          );
        } else {
          setLoading();
        }
      } catch (error) {
        log(`${labels.read}: ${safeErrorMessage(error)}`);
        if (isCurrent()) setLoading();
      }
    } else {
      setLoading();
      // The cache still supplies the previous list while the refresh runs, so
      // a failed later page can keep showing it instead of a partial first page.
      try {
        await ensureLibraryCache(generation);
        if (!isAccountCurrent()) return;
        const cached = await libraryCache.readSection<LibraryEntity>(
          LIBRARY_CACHE_SCOPE,
          cacheSection,
        );
        if (isCurrent() && cached?.items.length) stalePage = cached;
      } catch (error) {
        log(`${labels.read}: ${safeErrorMessage(error)}`);
      }
    }
    if (!isAccountCurrent()) return;
    stalePage ??= held;
    try {
      const detail = await fetchDetail(client, isCurrent);
      if (!detail || !isCurrent()) return;
      if (detail.error && detail.items.length === 0) {
        // The header alone must not replace a saved list, here or on disk.
        setLibraryDetailState(
          kind,
          stalePage && stalePage.items.length > 1
            ? cachedDetailPatch(kind, stalePage, detail.error)
            : {
                status: "success",
                source: "network",
                item: detail.item,
                resource: detail.item,
                items: [],
                ...detailChildren(kind, []),
                stale: false,
                error: detail.error,
              },
          id,
          source,
        );
        return;
      }
      const page: CachedPage<LibraryEntity> = {
        cursor: undefined,
        items: detail.item ? [detail.item, ...detail.items] : detail.items,
        next: followableCursor(detail.next),
        updatedAt: now(),
      };
      // Until the extras arrive, the saved ones hold their place.
      const fresh = detail.item;
      if (detail.extras && fresh) {
        detail.item = { ...savedExtras(stalePage?.items[0]), ...fresh };
      }
      let showingFresh = false;
      const extrasMerged = detail.extras?.then((extras) => {
        if (!extras || !fresh || !isCurrent()) return;
        detail.item = { ...fresh, ...extras };
        if (showingFresh) {
          setLibraryDetailState(
            kind,
            { item: detail.item, resource: detail.item },
            id,
            source,
          );
        }
      });
      const publish = (
        items: LibraryEntity[],
        next: string | undefined,
      ): void => {
        showingFresh = true;
        setLibraryDetailState(
          kind,
          {
            status: "success",
            source: "network",
            item: detail.item,
            resource: detail.item,
            items,
            ...detailChildren(kind, items),
            next,
            lastUpdatedAt: page.updatedAt,
            stale: false,
            error: undefined,
          },
          id,
          source,
        );
      };
      const morePages = Boolean(fetchMore && page.next);
      if (morePages && !explicit && stalePage) {
        const saved = unchangedRest(stalePage, detail, requestKey);
        if (saved) {
          publish([...detail.items, ...saved], undefined);
          await extrasMerged;
          return;
        }
      }
      // A cached full list stays on screen while every page reloads, so a
      // revisit never collapses to the first page and jumps the scroll.
      const quiet = morePages && Boolean(stalePage?.items.length);
      if (!quiet) publish(detail.items, page.next);
      let whole = { items: detail.items, next: page.next };
      if (fetchMore && page.next) {
        const all = await loadRemainingDetailPages(
          kind,
          { items: detail.items, next: page.next },
          (cursor) => fetchMore(client, cursor),
          isCurrent,
          hasLeft,
          quiet ? undefined : publish,
        );
        if (!all) {
          // Left part way: the saved list is still what the page holds.
          if (quiet && stalePage && isCurrent()) {
            setLibraryDetailState(
              kind,
              cachedDetailPatch(kind, stalePage, undefined),
              id,
              source,
            );
          }
          return;
        }
        if (all.failed) {
          // The pages already on screen stay; the error note explains why the
          // full refresh stopped and the cache keeps its last complete list.
          if (stalePage?.items.length) showingFresh = false;
          setLibraryDetailState(
            kind,
            stalePage?.items.length
              ? cachedDetailPatch(kind, stalePage, all.failed)
              : { error: all.failed },
            id,
            source,
          );
          return;
        }
        publish(all.items, all.next);
        if (!all.next) detailRequests.markComplete(requestKey);
        whole = { items: all.items, next: all.next };
      }
      // Saved once, after it is shown, with everything the header gained.
      await extrasMerged;
      if (!isCurrent()) return;
      try {
        await ensureLibraryCache(generation);
        if (!isCurrent()) return;
        const entries = detail.item
          ? [detail.item, ...whole.items]
          : whole.items;
        await enqueueCacheMutation(isCurrent, () =>
          libraryCache.replaceSection(
            LIBRARY_CACHE_SCOPE,
            cacheSection,
            chunkedCachePages(entries, whole.next, page.updatedAt),
          ),
        );
      } catch (error) {
        log(`${labels.write}: ${safeErrorMessage(error)}`);
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (stalePage?.items.length) {
        setLibraryDetailState(
          kind,
          cachedDetailPatch(kind, stalePage, safeErrorMessage(error)),
          id,
          source,
        );
        log(`${labels.load}: ${safeErrorMessage(error)}`);
        if (explicit) throw error;
        return;
      }
      try {
        await ensureLibraryCache(generation);
        if (!isCurrent()) return;
        const cached = await libraryCache.readSection<LibraryEntity>(
          LIBRARY_CACHE_SCOPE,
          cacheSection,
        );
        if (!isCurrent()) return;
        if (cached?.items.length) {
          setLibraryDetailState(
            kind,
            cachedDetailPatch(kind, cached, safeErrorMessage(error)),
            id,
            source,
          );
          log(`${labels.load}: ${safeErrorMessage(error)}`);
          if (explicit) throw error;
          return;
        }
      } catch (cacheError) {
        log(`${labels.read}: ${safeErrorMessage(cacheError)}`);
      }
      if (!isCurrent()) return;
      const message = safeErrorMessage(error);
      setLibraryDetailState(
        kind,
        { status: "error", source: "none", error: message, stale: false },
        id,
        source,
      );
      log(`${labels.load}: ${message}`);
      throw error;
    }
  };

  const loadDetail = (
    kind: "album" | "artist",
    id: string,
    source: MusicSource = "library",
    options: DetailLoadOptions = {},
  ): Promise<void> => {
    if (kind === "artist" && source === "library") {
      // The page also lists the saved albums Apple's catalog leaves out.
      void showCachedSection("albums").catch((error: unknown) => {
        log(`Saved albums unavailable: ${safeErrorMessage(error)}`);
      });
    }
    return loadDetailResource(
      kind,
      id,
      source,
      options,
      async (client, isCurrent) => {
        // An album response can carry its first track page; the track
        // request below then runs only when that page is missing or partial.
        const album =
          kind === "album"
            ? await client.getAlbumDetail(id, source)
            : undefined;
        // An artist response can carry the page's shelves and first albums.
        // Test and preview clients may lack the method and use the plain read.
        const artist =
          kind === "artist" && typeof client.getArtistDetail === "function"
            ? await client.getArtistDetail(id, source)
            : undefined;
        const raw =
          album !== undefined
            ? album.item
            : artist !== undefined
              ? artist.item
              : await libraryMethod(
                  client,
                  `get${kind.charAt(0).toUpperCase()}${kind.slice(1)}`,
                )(id, source);
        if (!isCurrent()) return undefined;
        const detail: DetailResult = detailFromResponse(raw);
        detail.extras = album?.extras as DetailResult["extras"];
        if (!detail.item && detail.items.length > 0) {
          detail.item = detail.items[0];
          detail.items = detail.items.slice(1);
        }
        if (kind === "album" && detail.items.length === 0) {
          const tracks = album?.firstTracks
            ? { items: asLibraryEntities(album.firstTracks), next: undefined }
            : await loadAlbumTracks(client, id, source);
          detail.items = tracks.items;
          detail.next = tracks.next;
          if (!isCurrent()) return undefined;
        }
        if (kind === "artist" && detail.items.length === 0) {
          try {
            const albums = await loadArtistAlbums(
              id,
              source,
              detail.item?.name,
              artist?.albums,
            );
            detail.items = albums.items;
            detail.next = albums.next;
            detail.error = albums.error;
          } catch (error) {
            detail.error = safeErrorMessage(error);
            log(`Artist album expansion failed: ${detail.error}`);
          }
          if (!isCurrent()) return undefined;
        }
        return detail;
      },
      kind === "album"
        ? (client, cursor) => loadAlbumTracks(client, id, source, cursor)
        : async (client, cursor) => {
            const page = await client.getArtistAlbums(id, cursor, source);
            return { items: asLibraryEntities(page), next: asNext(page) };
          },
    );
  };

  const loadPlaylist = (
    id: string,
    source: MusicSource = "library",
    options: DetailLoadOptions = {},
  ): Promise<void> =>
    loadDetailResource(
      "playlist",
      id,
      source,
      options,
      async (client) => {
        // A catalog playlist response can carry its first track page; only
        // when that page is missing or partial are tracks requested. Library
        // playlists keep the two requests in parallel.
        const catalog =
          source === "catalog"
            ? await client.getPlaylistDetail(id, source)
            : undefined;
        // Apple answers 404, not an empty page, for a playlist with no songs.
        let noTracks: unknown;
        const firstTracks = Promise.resolve(
          catalog?.firstTracks ??
            libraryMethod(client, "getPlaylistTracks")(
              id,
              { limit: LIBRARY_PAGE_LIMIT },
              source,
            ),
        ).catch((error: unknown) => {
          if (httpStatusOf(error) !== 404) throw error;
          noTracks = error;
          return undefined;
        });
        const [playlistRaw, tracksRaw] = await Promise.all([
          catalog
            ? catalog.item
            : libraryMethod(client, "getPlaylist")(id, source),
          firstTracks,
        ]);
        const detail = detailFromResponse(playlistRaw);
        const tracks = asLibraryEntities(tracksRaw);
        if (!detail.item && detail.items.length > 0) {
          detail.item = detail.items[0];
        }
        // With no playlist either, the 404 is about the playlist itself.
        if (noTracks && !detail.item) throw noTracks;
        return {
          item: detail.item,
          items: tracks.length > 0 ? tracks : detail.items.slice(1),
          next: asNext(tracksRaw) ?? detail.next,
        };
      },
      async (client, cursor) => {
        const raw = await libraryMethod(client, "getPlaylistTracks")(
          id,
          { cursor, limit: trackPageLimit(source, cursor) },
          source,
        );
        return { items: asLibraryEntities(raw), next: asNext(raw) };
      },
    );
  return { loadOfflineDetail, loadDetail, loadPlaylist };
}

export type DetailLoader = ReturnType<typeof createDetailLoader>;
