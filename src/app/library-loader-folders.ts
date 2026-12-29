import { LIBRARY_CACHE_SCOPE } from "../library/cache.ts";
import {
  getState,
  setLibraryDetailState,
  type LibraryEntity,
} from "../state.ts";
import {
  detailFromResponse,
  flattenFolderChildren,
  libraryMethod,
  safeErrorMessage,
} from "./controller-support.ts";
import {
  STALE_AFTER_MS,
  type DetailRequests,
  type LibraryLoaderDeps,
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

  /** A playlist changed, so the tree is read again whatever its age. */
  let changed = false;

  /**
   * Shows the saved tree while nothing is shown, so the list does not open
   * flat. True when what is shown is recent enough to keep.
   */
  const showSavedTree = async (
    section: string,
    generation: number,
    isCurrent: () => boolean,
  ): Promise<boolean> => {
    if (!getState().library.details.playlistFolder.items?.length) {
      try {
        await ensureLibraryCache(generation);
        if (!isCurrent()) return false;
        const cached = await libraryCache.readSection<LibraryEntity>(
          LIBRARY_CACHE_SCOPE,
          section,
        );
        if (!isCurrent() || !cached?.items.length) return false;
        setLibraryDetailState("playlistFolder", {
          status: "success",
          source: "cache",
          item: cached.items[0],
          items: cached.items.slice(1),
          lastUpdatedAt: cached.updatedAt,
          stale: true,
          error: cached.items.some((item) => item.childrenFailed)
            ? "Some folders could not be loaded."
            : undefined,
        });
      } catch (error) {
        log(`Playlist folder cache read failed: ${safeErrorMessage(error)}`);
        return false;
      }
    }
    const shown = getState().library.details.playlistFolder;
    return (
      !shown.error &&
      shown.lastUpdatedAt !== undefined &&
      now() - shown.lastUpdatedAt < STALE_AFTER_MS
    );
  };

  const loadPlaylistFolder = async (
    id?: string,
    options: { refresh?: boolean } = {},
  ): Promise<void> => {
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
    const fresh = await showSavedTree(section, generation, isCurrent);
    if (!isCurrent()) return;
    if (fresh && !changed && !options.refresh) return;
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
      const partial = items.some((item) => item.childrenFailed);
      changed = false;
      // Shown before it is saved; a slow cache write must not hold it back.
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
      await ensureLibraryCache(generation);
      if (!isCurrent()) return;
      // A partial tree never replaces a complete saved one.
      const keepSaved = partial && (await hasCompleteCachedTree(section));
      if (!isCurrent() || keepSaved) return;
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
      await loadPlaylistFolder(undefined, { refresh: true });
    } catch (error) {
      log(`${failureLabel}: ${safeErrorMessage(error)}`);
    }
  };
  return {
    loadPlaylistFolder,
    refreshPlaylistsAfterMutation,
    expire(): void {
      changed = true;
    },
  };
}
