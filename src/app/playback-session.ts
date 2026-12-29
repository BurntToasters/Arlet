import * as z from "zod/mini";
import type { Station, Track } from "../domain/music.ts";
import {
  deletePlaybackSessionPayload,
  loadPlaybackSessionPayload,
  savePlaybackPositionPayload,
  savePlaybackSessionPayload,
  type InvokeFunction,
} from "../platform/playback-session.ts";
import { subscribeWindowShown } from "../platform/window.ts";
import {
  accountDataReadVersion,
  isAccountDataBlocked,
  isAccountDataReadCurrent,
} from "../platform/account-data.ts";
import {
  getState,
  setPendingRestore,
  setPlaybackPosition,
  setPlaybackStatus,
  setQueueSnapshot,
  subscribe,
  subscribePlaybackPosition,
} from "../state.ts";
import { safeErrorMessage } from "./controller-support.ts";
import type { PlayOptions } from "./queue-window.ts";

/** Both limits must match src-tauri/src/playback_session.rs. */
export const MAX_SESSION_ITEMS = 5_000;
export const MAX_SESSION_BYTES = 4 * 1024 * 1024;
export const SESSION_SAVE_DEBOUNCE_MS = 2_000;
export const SESSION_SAVE_INTERVAL_MS = 30_000;
/** A cut window moves on when fewer saved songs than this remain ahead. */
const SESSION_WINDOW_MARGIN = 500;

const utf8Encoder = new TextEncoder();

/**
 * While a parked queue is being started, state briefly holds only the first
 * batch. A save then would replace the saved session with that batch if the
 * Play fails. The hold keeps the file intact until the Play succeeds or its
 * caller has restored the parked queue.
 */
let restoreSaveHolds = 0;

/** Holds session saves; the returned function releases the hold once. */
export function holdPlaybackSessionSave(): () => void {
  restoreSaveHolds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    restoreSaveHolds = Math.max(0, restoreSaveHolds - 1);
  };
}

const artworkSchema = z.object({
  url: z.string().check(z.startsWith("https://"), z.maxLength(2048)),
  width: z.number().check(z.nonnegative()),
  height: z.number().check(z.nonnegative()),
  // Files saved before the tint existed have no bgColor; a bad one is dropped.
  bgColor: z.catch(
    z.optional(z.string().check(z.regex(/^[0-9a-f]{6}$/iu))),
    undefined,
  ),
});

/**
 * Only id, title, and artist are required. Optional fields that fail
 * validation are dropped instead of dropping the whole track.
 */
const trackLiteSchema = z.object({
  id: z.string().check(z.minLength(1), z.maxLength(512)),
  catalogId: z.catch(
    z.optional(z.string().check(z.minLength(1), z.maxLength(512))),
    undefined,
  ),
  resourceType: z.catch(
    z.optional(z.string().check(z.minLength(1), z.maxLength(100))),
    undefined,
  ),
  title: z.string().check(z.minLength(1), z.maxLength(1000)),
  artistName: z.string().check(z.maxLength(1000)),
  albumTitle: z.catch(
    z.optional(z.string().check(z.maxLength(1000))),
    undefined,
  ),
  artwork: z.catch(z.optional(artworkSchema), undefined),
  durationMs: z.catch(z.optional(z.number().check(z.positive())), undefined),
  // Queued as song details, a restored song is not looked up again, so its
  // rating and playability must come from the file.
  explicit: z.catch(z.optional(z.boolean()), undefined),
  playable: z.catch(z.optional(z.boolean()), undefined),
});

const sessionSchema = z.object({
  schemaVersion: z.literal(1),
  items: z.array(z.unknown()).check(z.maxLength(MAX_SESSION_ITEMS)),
  index: z.catch(z.number(), 0),
  positionSeconds: z.catch(z.number().check(z.nonnegative()), 0),
  savedAt: z.catch(z.number().check(z.nonnegative()), 0),
});

export interface PlaybackSessionSnapshot {
  tracks: Track[];
  index: number;
  positionSeconds: number;
  durationSeconds: number;
  savedAt: number;
}

function parseRaw(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Validates a stored session. The index follows its track when earlier
 * entries are dropped, and the position is clamped to the track's duration.
 */
export function parsePlaybackSession(
  raw: unknown,
): PlaybackSessionSnapshot | undefined {
  const envelope = sessionSchema.safeParse(parseRaw(raw));
  if (!envelope.success || envelope.data.items.length === 0) return undefined;
  const { items, positionSeconds, savedAt } = envelope.data;
  const wanted = Math.max(
    0,
    Math.min(Math.trunc(envelope.data.index), items.length - 1),
  );
  const tracks: Track[] = [];
  let index = 0;
  items.forEach((item, position) => {
    if (position === wanted) index = tracks.length;
    const candidate = trackLiteSchema.safeParse(item);
    if (candidate.success) tracks.push(candidate.data);
  });
  if (tracks.length === 0) return undefined;
  const selected = tracks[Math.min(index, tracks.length - 1)];
  if (!selected) return undefined;
  const durationSeconds = selected.durationMs ? selected.durationMs / 1000 : 0;
  const maxPosition =
    durationSeconds > 0 ? durationSeconds : Number.POSITIVE_INFINITY;
  return {
    tracks,
    index: Math.min(index, tracks.length - 1),
    positionSeconds: Math.min(positionSeconds, maxPosition),
    durationSeconds,
    savedAt,
  };
}

/**
 * Writes a bounded UTF-8 snapshot window that always contains the current
 * track. `start` and `count` locate the window in `snapshot.tracks`.
 */
export function serializePlaybackSession(snapshot: {
  tracks: readonly Track[];
  index: number;
  positionSeconds: number;
  savedAt: number;
}): { json: string; start: number; count: number } {
  const currentIndex = snapshot.tracks.length
    ? Math.max(
        0,
        Math.min(Math.trunc(snapshot.index), snapshot.tracks.length - 1),
      )
    : 0;
  const windowStart = Math.max(
    0,
    Math.min(
      currentIndex - Math.floor(MAX_SESSION_ITEMS / 2),
      snapshot.tracks.length - MAX_SESSION_ITEMS,
    ),
  );
  const windowEnd = Math.min(
    windowStart + MAX_SESSION_ITEMS,
    snapshot.tracks.length,
  );
  const selectedIndex = currentIndex - windowStart;
  let start = 0;
  let end = windowEnd - windowStart;
  const items: Record<string, unknown>[] = snapshot.tracks
    .slice(windowStart, windowEnd)
    .map((track) => ({
      id: track.id,
      catalogId: track.catalogId,
      resourceType: track.resourceType,
      title: track.title,
      artistName: track.artistName,
      albumTitle: track.albumTitle,
      artwork: track.artwork
        ? {
            url: track.artwork.url,
            width: track.artwork.width,
            height: track.artwork.height,
            bgColor: track.artwork.bgColor,
          }
        : undefined,
      durationMs: track.durationMs,
      explicit: track.explicit,
      playable: track.playable,
    }));
  const itemBytes = items.map(
    (item) => utf8Encoder.encode(JSON.stringify(item)).byteLength,
  );
  // prefixBytes[n] is the total size of the first n items.
  const prefixBytes = [0];
  for (const size of itemBytes) {
    prefixBytes.push((prefixBytes.at(-1) ?? 0) + size);
  }
  const prefixAt = (position: number): number => prefixBytes[position] ?? 0;

  const serializedSize = (): number => {
    const count = end - start;
    const index = count > 0 ? selectedIndex - start : 0;
    const envelope = JSON.stringify({
      schemaVersion: 1,
      items: [],
      index,
      positionSeconds: snapshot.positionSeconds,
      savedAt: snapshot.savedAt,
    });
    const envelopeBytes = utf8Encoder.encode(envelope).byteLength;
    if (count === 0) return envelopeBytes;
    return envelopeBytes + prefixAt(end) - prefixAt(start) + count - 1;
  };

  while (end - start > 1 && serializedSize() > MAX_SESSION_BYTES) {
    const leftOfCurrent = selectedIndex - start;
    const rightOfCurrent = end - 1 - selectedIndex;
    if (
      leftOfCurrent > 0 &&
      (leftOfCurrent >= rightOfCurrent || rightOfCurrent === 0)
    ) {
      start += 1;
    } else if (rightOfCurrent > 0) {
      end -= 1;
    } else {
      break;
    }
  }

  if (end - start === 1 && serializedSize() > MAX_SESSION_BYTES) {
    const current = snapshot.tracks[currentIndex];
    if (!current) throw new RangeError("The current track is missing.");
    items[start] = {
      id: current.id,
      title: current.title,
      artistName: current.artistName,
    };
    itemBytes[start] = utf8Encoder.encode(
      JSON.stringify(items[start]),
    ).byteLength;
    prefixBytes[0] = 0;
    for (let position = 0; position < itemBytes.length; position += 1) {
      prefixBytes[position + 1] =
        prefixAt(position) + (itemBytes[position] ?? 0);
    }
    if (serializedSize() > MAX_SESSION_BYTES) {
      throw new RangeError(
        "The current track exceeds the playback session size limit.",
      );
    }
  }

  const index = end > start ? selectedIndex - start : 0;
  const json = JSON.stringify({
    schemaVersion: 1,
    items: items.slice(start, end),
    index,
    positionSeconds: snapshot.positionSeconds,
    savedAt: snapshot.savedAt,
  });
  if (utf8Encoder.encode(json).byteLength > MAX_SESSION_BYTES) {
    throw new RangeError("Playback session exceeds the serialized size limit.");
  }
  return { json, start: windowStart + start, count: end - start };
}

/** The song list last written, which position saves refer to. */
interface SavedList {
  /** Every song of the queue it was cut from, in order. */
  ids: readonly string[];
  start: number;
  count: number;
  /** Saved songs after the current one at the time of writing. */
  ahead: number;
  savedAt: number;
}

function needsListWrite(
  saved: SavedList,
  ids: readonly string[],
  index: number,
): boolean {
  if (
    ids.length !== saved.ids.length ||
    ids.some((id, position) => id !== saved.ids[position])
  ) {
    return true;
  }
  const end = saved.start + saved.count;
  if (index < saved.start || index >= end) return true;
  // `saved.ahead` stops a window that byte limits keep short from being
  // rewritten when nothing moved.
  return (
    end < ids.length &&
    end - 1 - index < Math.min(SESSION_WINDOW_MARGIN, saved.ahead)
  );
}

export interface PlaybackSessionDependencies {
  invokeFn?: InvokeFunction;
  now?: () => number;
  log: (message: string) => void;
  playTracks: (
    tracks: readonly Track[],
    startIndex: number,
    options?: PlayOptions,
  ) => Promise<void>;
  seek: (seconds: number) => Promise<void>;
  /** Restarts a station that was playing when the stream was handed back. */
  playStation?: (station: Station) => Promise<void>;
  /** Awaited before a resume, e.g. a handoff's `stop()` still in flight. */
  beforeResume?: () => Promise<void>;
  /**
   * Changes with every play request. When it moved during the restored play,
   * a newer play replaced it and the saved position must not be applied.
   */
  playIntent?: () => number;
  /** Changes with each pause, so a pause during a handoff wait cancels resume. */
  pauseCount?: () => number;
  /**
   * The queue to save, when it holds more than the provider queue (songs
   * before the Play and the rest still to be added). Defaults to state.
   */
  fullQueue?: () => { tracks: readonly Track[]; index: number };
}

export interface PlaybackSession {
  /** Begins observing playback so queue changes are saved. Idempotent. */
  start(): void;
  stop(): void;
  /** Settings must be loaded before the saved file is read. */
  markSettingsLoaded(): void;
  /** Reads the saved queue once MusicKit is ready and the user is signed in. */
  tryRestore(): void;
  /**
   * Starts the restored queue on the first play request. Resolves true when
   * it handled the request, so the caller skips the normal toggle.
   */
  resumePendingRestore(): Promise<boolean>;
  /** True while the restored queue is being started. */
  isResuming(): boolean;
  /** Deletes the saved file and cancels any save already scheduled. */
  clear(): Promise<void>;
  /**
   * Deletes the saved file, scheduled saves and any prefetched or in-flight
   * startup read, without dropping the parked queue or a resume in flight.
   */
  discardSavedSession(): Promise<void>;
  /** Saves now and resolves once the write finished (before quitting). */
  saveNow(): Promise<void>;
}

/**
 * Shows a queue as paused with nothing loaded in MusicKit. Play starts it
 * through `resumePendingRestore`. Used for a restored file and for a handoff.
 */
export function parkQueue(
  snapshot: PlaybackSessionSnapshot & { released?: true; station?: Station },
): void {
  setQueueSnapshot(snapshot.tracks, snapshot.index, false);
  setPlaybackStatus("paused");
  setPlaybackPosition(snapshot.positionSeconds, snapshot.durationSeconds);
  setPendingRestore({
    positionSeconds: snapshot.positionSeconds,
    savedAt: snapshot.savedAt,
    ...(snapshot.released ? { released: true } : {}),
    ...(snapshot.station ? { station: snapshot.station } : {}),
  });
}

/**
 * Saves and restores the queue. Nothing is sent to MusicKit until the user
 * presses play. Every file operation runs in order on one chain.
 */
export function createPlaybackSession(
  dependencies: PlaybackSessionDependencies,
): PlaybackSession {
  const { invokeFn } = dependencies;
  const now = dependencies.now ?? Date.now;
  let started = false;
  let settingsLoaded = false;
  let restoreStarted = false;
  // The saved-file read started before MusicKit was ready, if restore is on.
  let prefetched:
    { fileGeneration: number; payload: Promise<unknown> } | undefined;
  // Saves stay off until the saved file has been read or deliberately skipped;
  // otherwise an early save would overwrite the file before it is restored.
  let ready = false;
  // Bumped on clear so a resume in flight sees it is no longer current.
  let generation = 0;
  // Bumped when the saved file is invalidated so a queued save or a startup
  // read cannot bring it back.
  let fileGeneration = 0;
  let chain: Promise<void> = Promise.resolve();
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let lastSaveAt = Number.NEGATIVE_INFINITY;
  // Unset until this run has written the list, and again once the file is
  // deleted or a write fails; the next save then writes the whole list.
  let savedList: SavedList | undefined;
  // `savedAt` names a list, so it only ever increases, even if the clock moved.
  let listStamp = 0;
  let resuming: Promise<boolean> | undefined;
  let observed = {
    queue: getState().playback.queue,
    index: getState().playback.queueIndex,
    status: getState().playback.status,
    rest: getState().playback.queueRest,
  };
  let unsubscribeState: (() => void) | undefined;
  let unsubscribePosition: (() => void) | undefined;
  let unsubscribeShown: (() => void) | undefined;

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const result = chain.then(() => task());
    chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const cancelSaveTimer = (): void => {
    if (saveTimer !== undefined) clearTimeout(saveTimer);
    saveTimer = undefined;
  };

  const canSave = (): boolean => {
    const state = getState();
    return (
      ready &&
      state.auth.status === "authorized" &&
      state.settings.restoreSession &&
      state.playback.queue.length > 0
    );
  };

  const persist = (): void => {
    // A resume's provisional batch must not overwrite the parked queue.
    if (restoreSaveHolds > 0 || !canSave()) return;
    const { playback } = getState();
    const time = now();
    const full = dependencies.fullQueue?.() ?? {
      tracks: playback.queue,
      index: playback.queueIndex,
    };
    const { positionSeconds } = playback;
    const ids = full.tracks.map((track) => track.id);
    const index = Math.max(0, Math.min(Math.trunc(full.index), ids.length - 1));
    let record = savedList;
    let write: () => Promise<void>;
    if (!record || needsListWrite(record, ids, index)) {
      const savedAt = Math.max(time, listStamp + 1);
      let list: ReturnType<typeof serializePlaybackSession>;
      try {
        list = serializePlaybackSession({
          tracks: full.tracks,
          index,
          positionSeconds,
          savedAt,
        });
      } catch (error) {
        // Runs inside timers, pagehide, and position subscribers; a throw
        // here would stop the remaining subscribers.
        dependencies.log(
          `Playback session not saved: ${safeErrorMessage(error)}`,
        );
        return;
      }
      listStamp = savedAt;
      const { json, start, count } = list;
      const ahead = start + count - 1 - index;
      record = savedList = { ids, start, count, ahead, savedAt };
      write = () => savePlaybackSessionPayload(json, invokeFn);
    } else {
      const json = JSON.stringify({
        schemaVersion: 1,
        savedAt: record.savedAt,
        index: index - record.start,
        positionSeconds,
      });
      const listed = record;
      // A list that failed or was replaced makes this place meaningless.
      write = async () => {
        if (savedList === listed) {
          await savePlaybackPositionPayload(json, invokeFn);
        }
      };
    }
    lastSaveAt = time;
    const saveGeneration = fileGeneration;
    void enqueue(async () => {
      if (saveGeneration !== fileGeneration) return;
      try {
        await write();
      } catch (error) {
        if (savedList === record) savedList = undefined;
        throw error;
      }
    }).catch((error: unknown) => {
      dependencies.log(
        `Playback session save failed: ${safeErrorMessage(error)}`,
      );
    });
  };

  const scheduleSave = (): void => {
    cancelSaveTimer();
    saveTimer = setTimeout(() => {
      saveTimer = undefined;
      persist();
    }, SESSION_SAVE_DEBOUNCE_MS);
  };

  const flushSave = (): void => {
    cancelSaveTimer();
    persist();
  };

  const onStateChange = (): void => {
    const { playback } = getState();
    if (
      playback.queue === observed.queue &&
      playback.queueIndex === observed.index &&
      playback.status === observed.status &&
      playback.queueRest === observed.rest
    ) {
      return;
    }
    observed = {
      queue: playback.queue,
      index: playback.queueIndex,
      status: playback.status,
      rest: playback.queueRest,
    };
    scheduleSave();
  };

  // Position ticks arrive several times a second; at most one write per interval.
  const onPosition = (): void => {
    if (now() - lastSaveAt < SESSION_SAVE_INTERVAL_MS) return;
    persist();
  };

  const onPageHide = (): void => flushSave();
  const onVisibilityChange = (): void => {
    if (document.visibilityState === "hidden") flushSave();
  };

  const applySnapshot = (
    snapshot: PlaybackSessionSnapshot | undefined,
  ): void => {
    if (!snapshot) return;
    // Playback the user or MusicKit started while the file was loading wins.
    // Restoring over it would pause a live queue and make seek skip MusicKit.
    const playback = getState().playback;
    if (playback.queue.length > 0 || playback.current !== undefined) return;
    if (["loading", "playing", "paused"].includes(playback.status)) return;
    parkQueue(snapshot);
    dependencies.log(
      `Restored ${snapshot.tracks.length} queued tracks, paused. Press play to resume.`,
    );
  };

  /**
   * Reads the saved file ahead of MusicKit configure when restore is on. The
   * read only fetches; it applies nothing until tryRestore sees an authorized
   * account, and clear or discarding bumps the file generation so a stale read
   * is dropped.
   */
  const prefetchSavedSession = (): void => {
    if (prefetched || restoreStarted || !getState().settings.restoreSession) {
      return;
    }
    const payload = enqueue(() => loadPlaybackSessionPayload(invokeFn));
    // Nobody may await it yet, so a failed read must not go unhandled here.
    void payload.catch(() => undefined);
    prefetched = { fileGeneration, payload };
  };

  const tryRestore = (): void => {
    if (restoreStarted || !settingsLoaded) return;
    const state = getState();
    if (state.initialization.status !== "ready") return;
    restoreStarted = true;
    // Only an authorized account with restore enabled reads the file. Other
    // cases need no read, so saves can start right away.
    if (state.auth.status !== "authorized" || !state.settings.restoreSession) {
      prefetched = undefined;
      ready = true;
      return;
    }
    const restoreGeneration = fileGeneration;
    const payload =
      prefetched?.fileGeneration === fileGeneration
        ? prefetched.payload
        : enqueue(() => loadPlaybackSessionPayload(invokeFn));
    prefetched = undefined;
    void payload
      .then((raw) => {
        if (
          restoreGeneration === fileGeneration &&
          !isAccountDataBlocked("queue")
        ) {
          const snapshot = parsePlaybackSession(raw);
          listStamp = Math.max(listStamp, snapshot?.savedAt ?? 0);
          applySnapshot(snapshot);
        }
      })
      .catch((error: unknown) => {
        dependencies.log(
          `Playback session restore failed: ${safeErrorMessage(error)}`,
        );
      })
      .finally(() => {
        ready = true;
      });
  };

  const resumeRestoredQueue = async (): Promise<boolean> => {
    const { playback } = getState();
    const pending = playback.pendingRestore;
    if (!pending) return false;
    // A handoff may still be stopping MusicKit. Capture ownership before
    // waiting so a newer play or account clear can supersede this resume.
    const resumeGeneration = generation;
    const resumeIntent = dependencies.playIntent?.();
    const resumePauseCount = dependencies.pauseCount?.();
    const queueVersion = accountDataReadVersion("queue");
    // Only a resume that actually reached the provider consumes its parked
    // queue; a failed one leaves it parked for the next Play.
    let handled = false;
    const isCurrentResume = (): boolean =>
      generation === resumeGeneration &&
      getState().playback.pendingRestore === pending &&
      (resumeIntent === undefined ||
        dependencies.playIntent?.() === resumeIntent) &&
      (resumePauseCount === undefined ||
        dependencies.pauseCount?.() === resumePauseCount) &&
      queueVersion !== undefined &&
      isAccountDataReadCurrent("queue", queueVersion);
    /**
     * A pause, a newer play, or an account change owns the press now. Its
     * caller must not follow up with a normal Play.
     */
    const abandoned = (): boolean =>
      generation !== resumeGeneration ||
      (resumeIntent !== undefined &&
        dependencies.playIntent?.() !== resumeIntent) ||
      (resumePauseCount !== undefined &&
        dependencies.pauseCount?.() !== resumePauseCount) ||
      queueVersion === undefined ||
      !isAccountDataReadCurrent("queue", queueVersion);
    try {
      // The parked queue was still current when resumePendingRestore checked
      // it; only a fenced account can make the first check fail here.
      if (!isCurrentResume()) return true;
      await dependencies.beforeResume?.();
      // A newer play may have started while the old provider stop settled.
      // Drop this resume before it can change the provider queue or seek.
      if (!isCurrentResume()) return abandoned();
      if (pending.station && dependencies.playStation) {
        // A station has no fixed songs or position to return to.
        await dependencies.playStation(pending.station);
        handled = true;
        return true;
      }
      // A parked queue keeps its saved order, so played songs never return.
      const current = getState().playback;
      const played = dependencies.playTracks(
        current.queue,
        current.queueIndex,
        { keepOrder: true },
      );
      // playTracks registers its request before its first await.
      const intent = dependencies.playIntent?.();
      await played;
      handled = true;
      const stillCurrent =
        generation === resumeGeneration &&
        getState().playback.pendingRestore === undefined &&
        queueVersion !== undefined &&
        isAccountDataReadCurrent("queue", queueVersion) &&
        (intent === undefined || dependencies.playIntent?.() === intent);
      if (stillCurrent && pending.positionSeconds > 0) {
        try {
          await dependencies.seek(pending.positionSeconds);
        } catch (error) {
          dependencies.log(
            `Restored position not applied: ${safeErrorMessage(error)}`,
          );
        }
      }
      return true;
    } finally {
      // A completed resume consumes the exact restore it started with. A
      // failed one was restored by playTracks, so another Play can retry it.
      if (handled && getState().playback.pendingRestore === pending) {
        setPendingRestore(undefined);
      }
    }
  };

  return {
    start(): void {
      if (started) return;
      started = true;
      observed = {
        queue: getState().playback.queue,
        index: getState().playback.queueIndex,
        status: getState().playback.status,
        rest: getState().playback.queueRest,
      };
      unsubscribeState = subscribe(onStateChange);
      unsubscribePosition = subscribePlaybackPosition(onPosition);
      // Minimizing or hiding to the tray leaves the page "visible".
      unsubscribeShown = subscribeWindowShown((shown) => {
        if (!shown) flushSave();
      });
      if (typeof window !== "undefined") {
        window.addEventListener("pagehide", onPageHide);
      }
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", onVisibilityChange);
      }
    },

    stop(): void {
      if (!started) return;
      started = false;
      unsubscribeState?.();
      unsubscribePosition?.();
      unsubscribeShown?.();
      unsubscribeShown = undefined;
      unsubscribeState = undefined;
      unsubscribePosition = undefined;
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onPageHide);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
      cancelSaveTimer();
    },

    markSettingsLoaded(): void {
      settingsLoaded = true;
      prefetchSavedSession();
      tryRestore();
    },

    tryRestore,

    isResuming: (): boolean => resuming !== undefined,

    resumePendingRestore(): Promise<boolean> {
      // A second press while the first resume is running waits for it, and
      // gets the same answer: false when nothing was started.
      if (resuming) return resuming;
      const { playback } = getState();
      if (!playback.pendingRestore) return Promise.resolve(false);
      if (playback.queue.length === 0) {
        setPendingRestore(undefined);
        return Promise.resolve(false);
      }
      const startResume = (): Promise<boolean> => {
        resuming = resumeRestoredQueue().finally(() => {
          resuming = undefined;
        });
        return resuming;
      };
      return startResume().then((handled) => {
        if (handled) return true;
        // The restore changed while the resume waited (a seek moved its
        // position). The parked queue is still there, so this press starts
        // the current one, as a fresh press would.
        if (!getState().playback.pendingRestore) return false;
        return startResume();
      });
    },

    async saveNow(): Promise<void> {
      cancelSaveTimer();
      persist();
      await chain;
    },

    async clear(): Promise<void> {
      generation += 1;
      fileGeneration += 1;
      prefetched = undefined;
      savedList = undefined;
      cancelSaveTimer();
      if (getState().playback.pendingRestore) setPendingRestore(undefined);
      try {
        await enqueue(() => deletePlaybackSessionPayload(invokeFn));
      } catch (error) {
        dependencies.log(
          `Playback session clear failed: ${safeErrorMessage(error)}`,
        );
        throw error;
      }
    },

    async discardSavedSession(): Promise<void> {
      fileGeneration += 1;
      prefetched = undefined;
      savedList = undefined;
      cancelSaveTimer();
      try {
        await enqueue(() => deletePlaybackSessionPayload(invokeFn));
      } catch (error) {
        dependencies.log(
          `Playback session clear failed: ${safeErrorMessage(error)}`,
        );
        throw error;
      }
    },
  };
}
