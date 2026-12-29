import type { AppleMusicLibraryClient } from "../musickit/library.ts";
import { LIBRARY_CACHE_SCOPE, type LibraryCache } from "../library/cache.ts";
import { createLibraryCacheCoordinator } from "./library-cache-coordinator.ts";
import {
  clearHomeState,
  clearLibraryState,
  getState,
  libraryDetailKey,
  setLibraryCollectionState,
  setLibraryOffline,
  type LibraryDetailState,
  type LibraryEntity,
  type LibrarySection,
} from "../state.ts";
import {
  detailRequestKey,
  safeErrorMessage,
  type ControllerContext,
} from "./controller-support.ts";
import {
  createDetailRequests,
  notReadyMessage,
  type LibraryLoaderDeps,
} from "./library-loader-helpers.ts";
import { createSectionLoader } from "./library-loader-sections.ts";
import { createHomeLoader } from "./library-loader-home.ts";
import { createDetailLoader } from "./library-loader-detail.ts";
import { createPlaylistFolderLoader } from "./library-loader-folders.ts";

export type { DetailLoadOptions } from "./library-loader-helpers.ts";

/** Lists an added song, album or playlist can appear in. */
const CHANGED_BY_ADD: readonly LibrarySection[] = [
  "recent",
  "songs",
  "albums",
  "artists",
  "playlists",
];

/** Apple accepts a change before it has finished it. */
const CHANGE_SETTLE_MS = 2_000;
/** Read again after Apple's delay; together about 3 s and 15 s. */
const MISSING_RETRY_WAITS_MS = [3_000, 12_000];

/**
 * Library, Home, and detail loading with stale-while-revalidate caching.
 * Owns the library client, the request generations, and the SQLite cache.
 */
export function createLibraryLoader(
  context: ControllerContext,
  storedCache: LibraryCache,
) {
  const { requireMusic, log } = context;
  let libraryClient: AppleMusicLibraryClient | null = null;
  const cache = createLibraryCacheCoordinator(context, { storedCache });
  const {
    libraryCache,
    isAccountGenerationCurrent,
    ensureLibraryCache,
    openLibraryCache,
  } = cache;
  const detailRequests = createDetailRequests();

  const isOffline = (): boolean => getState().library.offline;

  /**
   * MusicKit loads from Apple's CDN, so offline it never starts. When the
   * cache holds a signed-in library (sign-out clears it), show that instead.
   */
  const enterOfflineMode = async (): Promise<boolean> => {
    const generation = cache.currentGeneration();
    try {
      await ensureLibraryCache(generation);
      const meta = await libraryCache.getMeta(LIBRARY_CACHE_SCOPE);
      if (!isAccountGenerationCurrent(generation)) return false;
      if (!meta?.storefront && !meta?.lastRefreshAt) return false;
      setLibraryOffline(true);
      return true;
    } catch (error) {
      log(`Offline library unavailable: ${safeErrorMessage(error)}`);
      return false;
    }
  };

  const requireLibrary = (): AppleMusicLibraryClient => {
    requireMusic();
    if (getState().auth.status !== "authorized") {
      throw new Error("Sign in to access your Apple Music library.");
    }
    if (!libraryClient) {
      throw new Error(notReadyMessage());
    }
    return libraryClient;
  };

  const requireMusicClient = (): AppleMusicLibraryClient => {
    requireMusic();
    if (!libraryClient) {
      throw new Error(notReadyMessage());
    }
    return libraryClient;
  };

  const deps: LibraryLoaderDeps = {
    context,
    cache,
    getLibraryClient: () => libraryClient,
    requireLibrary,
    requireMusicClient,
    isOffline,
  };
  const sections = createSectionLoader(deps);
  const home = createHomeLoader(deps);
  const details = createDetailLoader({
    ...deps,
    detailRequests,
    loadLibrarySection: sections.loadLibrarySection,
    showCachedSection: sections.showCachedSection,
  });
  const folders = createPlaylistFolderLoader({
    ...deps,
    detailRequests,
    loadOfflineDetail: details.loadOfflineDetail,
    refreshLibrarySection: sections.refreshLibrarySection,
  });

  /** Playlists created here that Apple's own list has not shown yet. */
  const pendingPlaylists = new Map<string, LibraryEntity>();
  const retryingPlaylists = new Set<string>();

  const insertPlaylist = (playlist: LibraryEntity): void => {
    const items = getState().library.collections.playlists.items;
    setLibraryCollectionState("playlists", {
      items: [playlist, ...items.filter((item) => item.id !== playlist.id)],
    });
  };

  /** Keeps a created playlist on screen while Apple's list lacks it. */
  const reconcilePendingPlaylists = (): void => {
    for (const [id, playlist] of pendingPlaylists) {
      const items = getState().library.collections.playlists.items;
      if (items.some((item) => item.id === id)) {
        pendingPlaylists.delete(id);
        continue;
      }
      insertPlaylist(playlist);
      sections.expire(["playlists"]);
    }
  };

  /** Replays a read after Apple's delay while the new item is still missing. */
  const retryWhileMissing = (
    generation: number,
    stillMissing: () => Promise<boolean>,
    onDone: () => void,
    step = 0,
  ): void => {
    const wait = MISSING_RETRY_WAITS_MS[step];
    if (wait === undefined) {
      onDone();
      return;
    }
    setTimeout(() => {
      if (!isAccountGenerationCurrent(generation)) {
        onDone();
        return;
      }
      void Promise.resolve()
        .then(stillMissing)
        .then((missing) => {
          if (!isAccountGenerationCurrent(generation)) {
            onDone();
          } else if (missing) {
            retryWhileMissing(generation, stillMissing, onDone, step + 1);
          } else {
            onDone();
          }
        })
        .catch((error: unknown) => {
          log(`Library refresh retry failed: ${safeErrorMessage(error)}`);
          onDone();
        });
    }, wait);
  };

  const verifyPendingPlaylists = (generation: number): void => {
    reconcilePendingPlaylists();
    for (const [id, playlist] of pendingPlaylists) {
      if (retryingPlaylists.has(id)) continue;
      retryingPlaylists.add(id);
      retryWhileMissing(
        generation,
        async () => {
          if (!isAccountGenerationCurrent(generation)) return false;
          if (!pendingPlaylists.has(id)) return false;
          const route = getState().navigation;
          if (route.kind !== "library" || route.section !== "playlists") {
            return true;
          }
          await sections.refreshLibrarySection("playlists");
          if (!isAccountGenerationCurrent(generation)) return false;
          const items = getState().library.collections.playlists.items;
          if (items.some((item) => item.id === id)) {
            pendingPlaylists.delete(id);
            return false;
          }
          insertPlaylist(playlist);
          sections.expire(["playlists"]);
          return true;
        },
        () => retryingPlaylists.delete(id),
      );
    }
  };

  const notePlaylistCreated = (playlist: LibraryEntity): void => {
    pendingPlaylists.set(playlist.id, playlist);
    insertPlaylist(playlist);
  };

  const playlistHasTrack = (playlistId: string, trackId: string): boolean => {
    const entries = getState().library.details.playlist as unknown as Record<
      string,
      LibraryDetailState | undefined
    >;
    const detail = entries[libraryDetailKey(playlistId)];
    const tracks = detail?.tracks ?? detail?.items ?? [];
    return tracks.some(
      (item) => item.id === trackId || item.catalogId === trackId,
    );
  };

  /** Reloads a playlist after adding songs and rechecks while one is missing. */
  const refreshPlaylistAfterAdd = async (
    playlistId: string,
    trackId?: string,
  ): Promise<void> => {
    const generation = cache.currentGeneration();
    try {
      await details.loadPlaylist(playlistId, "library", { refresh: true });
    } catch (error) {
      log(
        `Playlist refresh failed after adding tracks: ${safeErrorMessage(error)}`,
      );
      return;
    }
    if (!isAccountGenerationCurrent(generation) || !trackId) return;
    const requestKey = detailRequestKey("playlist", playlistId, "library");
    if (playlistHasTrack(playlistId, trackId)) return;
    detailRequests.forgetComplete(requestKey);
    retryWhileMissing(
      generation,
      async () => {
        if (!isAccountGenerationCurrent(generation)) return false;
        if (playlistHasTrack(playlistId, trackId)) return false;
        const route = getState().navigation;
        if (
          route.kind !== "playlist" ||
          route.id !== playlistId ||
          (route.source ?? "library") !== "library"
        ) {
          return true;
        }
        await details.loadPlaylist(playlistId, "library", {});
        if (!isAccountGenerationCurrent(generation)) return false;
        if (playlistHasTrack(playlistId, trackId)) return false;
        detailRequests.forgetComplete(requestKey);
        return true;
      },
      () => undefined,
    );
  };

  /** Keeps the saved playlists list showing a created playlist until Apple lists it. */
  const afterPlaylistsRefresh = (generation: number): void => {
    if (!isAccountGenerationCurrent(generation)) return;
    reconcilePendingPlaylists();
    if (pendingPlaylists.size > 0) verifyPendingPlaylists(generation);
  };

  /** Refresh of the playlists section reloads their folders too. */
  const refreshLibrarySection = async (
    section: LibrarySection,
  ): Promise<void> => {
    if (section !== "playlists") {
      return sections.refreshLibrarySection(section);
    }
    const generation = cache.currentGeneration();
    const results = await Promise.allSettled([
      sections.refreshLibrarySection(section),
      folders.loadPlaylistFolder(undefined, { refresh: true }),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
    afterPlaylistsRefresh(generation);
  };

  const loadLibrarySection = async (
    section: LibrarySection,
    options?: Parameters<typeof sections.loadLibrarySection>[1],
  ): Promise<void> => {
    const generation = cache.currentGeneration();
    await sections.loadLibrarySection(section, options);
    if (section === "playlists" && !options?.cursor) {
      afterPlaylistsRefresh(generation);
    }
  };

  /**
   * Marks the changed lists to be read on their next visit, and reads the one
   * on screen after a short wait.
   */
  const noteLibraryChange = (changed: readonly LibrarySection[]): void => {
    sections.expire(changed);
    if (changed.includes("playlists")) folders.expire();
    const generation = cache.currentGeneration();
    setTimeout(() => {
      const route = getState().navigation;
      if (route.kind !== "library" || !changed.includes(route.section)) return;
      if (!isAccountGenerationCurrent(generation)) return;
      const { section } = route;
      const loads = [sections.loadLibrarySection(section)];
      if (section === "playlists") loads.push(folders.loadPlaylistFolder());
      void Promise.all(loads)
        .catch((error: unknown) => {
          log(`Library refresh after a change: ${safeErrorMessage(error)}`);
        })
        // Apple may still not list it, so the next visit looks again.
        .then(() => sections.expire([section]));
    }, CHANGE_SETTLE_MS);
  };

  const clearLibraryCache = (): Promise<void> =>
    cache.clearLibraryCache(() => {
      sections.reset();
      detailRequests.clear();
      pendingPlaylists.clear();
      retryingPlaylists.clear();
      home.invalidate();
      clearHomeState();
      clearLibraryState();
    });

  return {
    client: (): AppleMusicLibraryClient | null => libraryClient,
    setClient(client: AppleMusicLibraryClient | null): void {
      libraryClient = client;
    },
    requireLibrary,
    enterOfflineMode,
    openLibraryCache,
    ensureLibraryCache,
    clearLibraryCache,
    loadLibrarySection,
    loadMoreLibrarySection: sections.loadMoreLibrarySection,
    loadAllLibrarySection: sections.loadAllLibrarySection,
    refreshLibrarySection,
    loadHome: home.loadHome,
    loadDetail: details.loadDetail,
    loadPlaylist: details.loadPlaylist,
    loadPlaylistFolder: folders.loadPlaylistFolder,
    refreshPlaylistsAfterMutation(failureLabel: string): Promise<void> {
      noteLibraryChange(["recent"]);
      const generation = cache.currentGeneration();
      return folders
        .refreshPlaylistsAfterMutation(failureLabel)
        .then(() => afterPlaylistsRefresh(generation));
    },
    notePlaylistCreated,
    refreshPlaylistAfterAdd,
    noteLibraryAdd(): void {
      noteLibraryChange(CHANGED_BY_ADD);
    },
  };
}

export type LibraryLoader = ReturnType<typeof createLibraryLoader>;
