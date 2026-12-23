import type { Track } from "../domain/music.ts";
import { foldText } from "../library/view-options.ts";
import { isRateLimited, retryAfterMs } from "../musickit/catalog.ts";
import { getState, type LibraryEntity } from "../state.ts";
import {
  asLibraryEntities,
  asRecord,
  libraryMethod,
  safeErrorMessage,
  trackIds,
  trackRefs,
  type ControllerContext,
} from "./controller-support.ts";
import type { LibraryLoader } from "./library-loader.ts";

export interface CreatePlaylistRequest {
  name: string;
  description?: string;
  tracks?: readonly Track[] | readonly string[];
  /** Library folder to create the playlist in; omitted means the root. */
  parentFolderId?: string;
}

export interface PlaylistEditingDependencies {
  /** Bumped on sign-in and sign-out; work started earlier must not land. */
  accountGeneration(): number;
}

/**
 * Apple's library API caps batched IDs and paged reads at 100. The playlist
 * mutation endpoints publish no larger bound, so one request carries at most
 * this many tracks; a longer save creates with the first batch and appends the
 * rest one batch at a time.
 */
export const PLAYLIST_TRACK_CHUNK_SIZE = 100;

/** Waits between tries of a rate-limited write when Apple names none. */
const RATE_LIMIT_WAITS_MS = [2_000, 5_000, 10_000];

/**
 * Sends a write again only after a 429: Apple rejected it, so nothing can be
 * duplicated. Any other failure may have been applied and is not retried.
 */
async function sendWhenAllowed<T>(
  send: () => Promise<T>,
  stillWanted: () => boolean,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      const wait = RATE_LIMIT_WAITS_MS[attempt];
      if (wait === undefined || !isRateLimited(error)) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, retryAfterMs(error) ?? wait),
      );
      // The account may have changed during the wait.
      if (!stillWanted()) throw error;
    }
  }
}

/** A save that created its playlist but stopped partway through its tracks. */
export class PlaylistPartialSaveError extends Error {
  readonly savedCount: number;
  readonly totalCount: number;
  readonly playlistId: string | undefined;

  constructor(savedCount: number, totalCount: number, playlistId?: string) {
    const missing = totalCount - savedCount;
    super(
      `Saved ${savedCount} of ${totalCount} ${totalCount === 1 ? "song" : "songs"}. ${missing} could not be added.`,
    );
    this.name = "PlaylistPartialSaveError";
    this.savedCount = savedCount;
    this.totalCount = totalCount;
    this.playlistId = playlistId;
  }
}

/**
 * A batched save stopped because the Apple Music account changed before the
 * remaining batches were sent. It stays a partial save so callers close the
 * form instead of retrying against the new account.
 */
export class PlaylistAccountChangedError extends PlaylistPartialSaveError {
  constructor(savedCount: number, totalCount: number, playlistId?: string) {
    super(savedCount, totalCount, playlistId);
    this.name = "PlaylistAccountChangedError";
    this.message = `The Apple Music account changed before all songs were saved. Saved ${savedCount} of ${totalCount} songs.`;
  }
}

/**
 * Searching, creating, and adding to library playlists. Each change refreshes
 * the playlist list or the edited playlist so the library shows it.
 */
export function createPlaylistEditing(
  context: Pick<ControllerContext, "log">,
  library: Pick<
    LibraryLoader,
    "requireLibrary" | "refreshPlaylistsAfterMutation" | "loadPlaylist"
  >,
  deps: PlaylistEditingDependencies,
) {
  const { log } = context;
  const { requireLibrary } = library;
  const { accountGeneration } = deps;

  /** True while the operation still belongs to the account that started it. */
  const isCurrentAccount = (generation: number): boolean =>
    accountGeneration() === generation;

  /** Saves still running, so an update install does not cut one off. */
  const writes = new Set<Promise<unknown>>();
  const tracked = <A extends unknown[], R>(
    write: (...args: A) => Promise<R>,
  ): ((...args: A) => Promise<R>) => {
    return (...args: A): Promise<R> => {
      const running = write(...args);
      writes.add(running);
      const done = (): void => {
        writes.delete(running);
      };
      void running.then(done, done);
      return running;
    };
  };

  /** Appends one batch, waiting out a rate limit. */
  const addBatch = (
    playlistId: string,
    chunk: ReturnType<typeof trackRefs>,
    generation: number,
  ): Promise<unknown> =>
    sendWhenAllowed(
      async () =>
        libraryMethod(requireLibrary(), "addTracksToPlaylist")(
          playlistId,
          chunk,
        ),
      () => isCurrentAccount(generation),
    );

  /** Reloads the edited playlist after a write; a failed reload only logs. */
  const refreshEditedPlaylist = async (playlistId: string): Promise<void> => {
    try {
      await library.loadPlaylist(playlistId, "library", { refresh: true });
    } catch (error) {
      log(
        `Playlist refresh failed after adding tracks: ${safeErrorMessage(error)}`,
      );
    }
  };

  /**
   * Apple's search misses some of the user's own playlists, so loaded matches
   * are added to its answer. Read-only playlists are left out.
   */
  const searchPlaylists = async (query: string): Promise<LibraryEntity[]> => {
    const trimmed = query.trim();
    if (!trimmed) return [];
    const raw = await libraryMethod(
      requireLibrary(),
      "searchPlaylists",
    )(trimmed);
    const field = (item: LibraryEntity, key: "name" | "canEdit"): unknown =>
      item[key] ?? asRecord(item.attributes)?.[key];
    const needle = foldText(trimmed);
    const loaded = getState().library.collections.playlists.items;
    const local = loaded.filter((item) =>
      foldText(String(field(item, "name") ?? "")).includes(needle),
    );
    const seen = new Set(
      loaded
        .filter((item) => field(item, "canEdit") === false)
        .map((item) => item.id),
    );
    return [...local, ...asLibraryEntities(raw)].filter((item) => {
      if (seen.has(item.id) || field(item, "canEdit") === false) return false;
      seen.add(item.id);
      return true;
    });
  };

  const operations = {
    async createPlaylist(
      requestOrName: CreatePlaylistRequest | string,
      legacyDescription?: string,
      legacyTracks?: readonly Track[] | readonly string[],
    ): Promise<LibraryEntity | undefined> {
      const generation = accountGeneration();
      const request: CreatePlaylistRequest =
        typeof requestOrName === "string"
          ? {
              name: requestOrName,
              description: legacyDescription,
              tracks: legacyTracks,
            }
          : requestOrName;
      const trimmed = request.name.trim();
      if (!trimmed) throw new Error("Playlist name is required.");
      const refs =
        request.tracks && request.tracks.length > 0
          ? trackRefs(request.tracks)
          : [];
      // Small saves stay one request, exactly as before. Larger saves put the
      // first batch in the create and append the rest sequentially, so a
      // failed batch never leaves a half-written request in flight.
      const firstChunk = refs.slice(0, PLAYLIST_TRACK_CHUNK_SIZE);
      const raw = await sendWhenAllowed(
        async () =>
          libraryMethod(
            requireLibrary(),
            "createPlaylist",
          )({
            name: trimmed,
            description:
              request.description && request.description.trim().length > 0
                ? request.description.trim()
                : undefined,
            parentFolderId: request.parentFolderId,
            ...(firstChunk.length > 0 ? { tracks: firstChunk } : {}),
          }),
        () => isCurrentAccount(generation),
      );
      const items = asLibraryEntities(raw);
      const playlist = items[0];
      if (!playlist || refs.length <= PLAYLIST_TRACK_CHUNK_SIZE) {
        if (isCurrentAccount(generation)) {
          await library.refreshPlaylistsAfterMutation(
            "Playlist list refresh failed after create",
          );
        }
        return playlist;
      }
      let saved = firstChunk.length;
      try {
        for (
          let start = PLAYLIST_TRACK_CHUNK_SIZE;
          start < refs.length;
          start += PLAYLIST_TRACK_CHUNK_SIZE
        ) {
          if (!isCurrentAccount(generation)) {
            throw new PlaylistAccountChangedError(
              saved,
              refs.length,
              playlist.id,
            );
          }
          const chunk = refs.slice(start, start + PLAYLIST_TRACK_CHUNK_SIZE);
          await addBatch(playlist.id, chunk, generation);
          saved += chunk.length;
        }
      } catch (error) {
        if (!isCurrentAccount(generation)) {
          // Nothing more may land on the new account, including a refresh
          // after a batch that rejected because the account changed.
          throw error instanceof PlaylistAccountChangedError
            ? error
            : new PlaylistAccountChangedError(saved, refs.length, playlist.id);
        }
        // The playlist stays with the batches that did arrive. No retry:
        // retrying the save would create a second playlist.
        await library.refreshPlaylistsAfterMutation(
          "Playlist list refresh failed after partial create",
        );
        throw new PlaylistPartialSaveError(saved, refs.length, playlist.id);
      }
      if (isCurrentAccount(generation)) {
        await library.refreshPlaylistsAfterMutation(
          "Playlist list refresh failed after create",
        );
      }
      return playlist;
    },

    async createPlaylistFolder(
      name: string,
      parentFolderId?: string,
    ): Promise<LibraryEntity | undefined> {
      const generation = accountGeneration();
      const trimmed = name.trim();
      if (!trimmed) throw new Error("Folder name is required.");
      const raw = await sendWhenAllowed(
        async () =>
          libraryMethod(
            requireLibrary(),
            "createPlaylistFolder",
          )({ name: trimmed, parentFolderId }),
        () => isCurrentAccount(generation),
      );
      const items = asLibraryEntities(raw);
      if (isCurrentAccount(generation)) {
        await library.refreshPlaylistsAfterMutation(
          "Playlist list refresh failed after folder create",
        );
      }
      return items[0];
    },

    async addTracksToPlaylist(
      playlistId: string,
      tracks: readonly Track[] | readonly string[],
    ): Promise<void> {
      const generation = accountGeneration();
      const ids = trackIds(tracks);
      if (!playlistId.trim()) throw new Error("Playlist id is required.");
      if (ids.length === 0) throw new Error("At least one song is required.");
      const detail = getState().library.details.playlist[playlistId];
      const listed = getState().library.collections.playlists.items.find(
        (item) => item.id === playlistId,
      );
      const playlist = asRecord(detail)?.item ?? listed;
      if (asRecord(playlist)?.canEdit === false) {
        throw new Error("This playlist cannot be edited.");
      }
      for (const track of tracks) {
        if (typeof track !== "string" && track.addable === false) {
          throw new Error(
            `This song cannot be added to the playlist: ${track.title}`,
          );
        }
      }
      const refs = trackRefs(tracks);
      // Same chunking as createPlaylist. A failure in the first chunk wrote
      // nothing, so its error is rethrown; a later failure keeps the batches
      // that arrived and reports the count, without retrying the request.
      let saved = 0;
      try {
        for (
          let start = 0;
          start < refs.length;
          start += PLAYLIST_TRACK_CHUNK_SIZE
        ) {
          if (!isCurrentAccount(generation)) {
            throw new PlaylistAccountChangedError(
              saved,
              refs.length,
              playlistId,
            );
          }
          const chunk = refs.slice(start, start + PLAYLIST_TRACK_CHUNK_SIZE);
          await addBatch(playlistId, chunk, generation);
          saved += chunk.length;
        }
      } catch (error) {
        if (!isCurrentAccount(generation)) {
          throw error instanceof PlaylistAccountChangedError
            ? error
            : new PlaylistAccountChangedError(saved, refs.length, playlistId);
        }
        if (saved === 0) throw error;
        await refreshEditedPlaylist(playlistId);
        throw new PlaylistPartialSaveError(saved, refs.length, playlistId);
      }
      if (isCurrentAccount(generation)) {
        await refreshEditedPlaylist(playlistId);
      }
    },
  };

  return {
    searchPlaylists,
    createPlaylist: tracked(operations.createPlaylist),
    createPlaylistFolder: tracked(operations.createPlaylistFolder),
    addTracksToPlaylist: tracked(operations.addTracksToPlaylist),
    /** False when a save is still running after `timeoutMs`. */
    async waitForWrites(timeoutMs: number): Promise<boolean> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      });
      const finished = async (): Promise<true> => {
        while (writes.size > 0) await Promise.allSettled([...writes]);
        return true;
      };
      try {
        return await Promise.race([finished(), timedOut]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
