import { LIBRARY_CACHE_SCOPE } from "../library/cache.ts";
import { setLibraryDetailState, type LibraryEntity } from "../state.ts";
import {
  detailFromResponse,
  flattenFolderChildren,
  libraryMethod,
  safeErrorMessage,
} from "./controller-support.ts";
import type {
  DetailRequests,
  LibraryLoaderDeps,
} from "./library-loader-helpers.ts";
import type { DetailLoader } from "./library-loader-detail.ts";
import type { SectionLoader } from "./library-loader-sections.ts";

export interface PlaylistFolderDeps extends LibraryLoaderDeps {
  detailRequests: DetailRequests;
  loadOfflineDetail: DetailLoader["loadOfflineDetail"];
  refreshLibrarySection: SectionLoader["refreshLibrarySection"];
}

export function createPlaylistFolderLoader(deps: PlaylistFolderDeps) {
  const {
    context,
    cache,
    requireLibrary,
    isOffline,
    detailRequests,
    loadOfflineDetail,
    refreshLibrarySection,
  } = deps;
  const { now, log } = context;
  const {
    libraryCache,
    isAccountGenerationCurrent,
    enqueueCacheMutation,
    ensureLibraryCache,
  } = cache;

  /** True when a saved tree lists every folder's children. */
  const hasCompleteCachedTree = async (section: string): Promise<boolean> => {
    try {
      const cached = await libraryCache.readSection<LibraryEntity>(
        LIBRARY_CACHE_SCOPE,
        section,
      );
      return Boolean(
        cached?.items.length &&
        !cached.items.some((item) => item.childrenFailed),
      );
    } catch (error) {
      log(`Playlist folder cache read failed: ${safeErrorMessage(error)}`);
      // Unknown, so keep whatever is saved.
      return true;
    }
  };

  const loadPlaylistFolder = async (id?: string): Promise<void> => {
    const section = `playlist-folder:${id ?? "root"}`;
    const generation = cache.currentGeneration();
    const requestKey = `playlist-folder:${id ?? "root"}`;
    const requestId = detailRequests.begin(requestKey);
    const isCurrent = (): boolean =>
      isAccountGenerationCurrent(generation) &&
      detailRequests.isLatest(requestKey, requestId);
    if (isOffline()) {
      await loadOfflineDetail(
        "playlistFolder",
        section,
        undefined,
        undefined,
        isCurrent,
      );
      return;
    }
    const client = requireLibrary();
    setLibraryDetailState("playlistFolder", {
      status: "loading",
      error: undefined,
    });
    try {
      const raw = id
        ? await libraryMethod(client, "getPlaylistFolder")(id)
        : await libraryMethod(client, "getRootPlaylistFolder")();
      if (!isCurrent()) return;
      const detail = detailFromResponse(raw);
      const items = flattenFolderChildren(raw);
      const updatedAt = now();
      await ensureLibraryCache(generation);
      if (!isCurrent()) return;
      const partial = items.some((item) => item.childrenFailed);
      // A partial tree never replaces a complete saved one.
      const keepSaved = partial && (await hasCompleteCachedTree(section));
      if (!isCurrent()) return;
      if (!keepSaved) {
        try {
          await enqueueCacheMutation(isCurrent, () =>
            libraryCache.replaceSection(LIBRARY_CACHE_SCOPE, section, [
              {
                items: detail.item ? [detail.item, ...items] : items,
                updatedAt,
              },
            ]),
          );
        } catch (cacheError) {
          log(
            `Playlist folder cache write failed: ${safeErrorMessage(cacheError)}`,
          );
        }
      }
      if (!isCurrent()) return;
      setLibraryDetailState("playlistFolder", {
        status: "success",
        source: "network",
        item: detail.item,
        items,
        next: detail.next,
        lastUpdatedAt: updatedAt,
        stale: false,
        error: partial ? "Some folders could not be loaded." : undefined,
      });
    } catch (error) {
      if (!isCurrent()) return;
      try {
        await ensureLibraryCache(generation);
        if (!isCurrent()) return;
        const cached = await libraryCache.readSection<LibraryEntity>(
          LIBRARY_CACHE_SCOPE,
          section,
        );
        if (!isCurrent()) return;
        if (cached?.items.length) {
          setLibraryDetailState("playlistFolder", {
            status: "success",
            source: "cache",
            item: cached.items[0],
            items: cached.items.slice(1),
            lastUpdatedAt: cached.updatedAt,
            stale: true,
            error: safeErrorMessage(error),
          });
          return;
        }
      } catch (cacheError) {
        log(
          `Playlist folder cache read failed: ${safeErrorMessage(cacheError)}`,
        );
      }
      const message = safeErrorMessage(error);
      setLibraryDetailState("playlistFolder", {
        status: "error",
        source: "none",
        error: message,
        stale: false,
      });
      log(`Playlist folder load failed: ${message}`);
      throw error;
    }
  };

  /** Re-fetches the playlist list and root folder after a library mutation. */
  const refreshPlaylistsAfterMutation = async (
    failureLabel: string,
  ): Promise<void> => {
    const generation = cache.currentGeneration();
    try {
      await refreshLibrarySection("playlists", generation);
      if (!isAccountGenerationCurrent(generation)) return;
      await loadPlaylistFolder();
    } catch (error) {
      log(`${failureLabel}: ${safeErrorMessage(error)}`);
    }
  };
  return { loadPlaylistFolder, refreshPlaylistsAfterMutation };
}
