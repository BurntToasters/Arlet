import type { Track } from "../domain/music.ts";

/**
 * MusicKit fetches every queued song from Apple, 16 per request, before Play
 * can start. A Play therefore queues only the chosen song and the next few,
 * one request's worth, as MusicKit's first items; the rest is appended in the
 * background once audio starts (see QUEUE_REFILL_THRESHOLD).
 */
export const FIRST_BATCH_LENGTH = 16;
/**
 * With shuffle on, lists up to this size are handed to MusicKit whole so it
 * can shuffle and unshuffle them; longer ones are sampled by Arlet.
 */
export const SHUFFLE_IN_ORDER_LIMIT = 100;
/** Most songs one Play next or Play later adds at once. */
export const MAX_QUEUE_LENGTH = 500;
/** Refill when fewer upcoming songs than this remain in the queue. */
export const QUEUE_REFILL_THRESHOLD = 50;
/** Songs appended per refill. */
export const QUEUE_REFILL_SIZE = 100;

export interface StartWindow {
  /** Every song before the chosen one, kept by Arlet for Previous. */
  history: Track[];
  /** MusicKit's first items. */
  batch: Track[];
  /** The chosen song's position in `batch`: 0 except a whole short shuffle. */
  startIndex: number;
  /** Songs after the batch, in play order, appended as the queue drains. */
  rest: Track[];
}

/**
 * Index of `trackId` nearest `index`, or -1 when it is gone. Lists can shift
 * between what the user saw and what is played, so a chosen position is
 * re-checked against the chosen song.
 */
export function nearestTrackIndex(
  tracks: readonly Track[],
  index: number,
  trackId: string,
): number {
  if (tracks[index]?.id === trackId) return index;
  let nearest = -1;
  tracks.forEach((track, position) => {
    if (track.id !== trackId) return;
    if (nearest < 0 || Math.abs(position - index) < Math.abs(nearest - index)) {
      nearest = position;
    }
  });
  return nearest;
}

/** The ID MusicKit keys its queue by; it keeps one copy per ID in one call. */
export function queueTrackId(track: Pick<Track, "id" | "catalogId">): string {
  return track.catalogId ?? track.id;
}

/** First position whose queue ID appeared earlier, or length when unique. */
export function firstRepeatedQueueIndex(tracks: readonly Track[]): number {
  const seen = new Set<string>();
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    if (!track) continue;
    const id = queueTrackId(track);
    if (seen.has(id)) return index;
    seen.add(id);
  }
  return tracks.length;
}

/** Uniform random index in [0, length) from the platform CSPRNG. */
export function randomIndex(length: number): number {
  // Values past the last whole multiple of `length` are redrawn, so the
  // modulo below has no bias toward low indexes.
  const limit = 2 ** 32 - (2 ** 32 % length);
  const values = new Uint32Array(1);
  let value = 0;
  do {
    crypto.getRandomValues(values);
    value = values[0] ?? 0;
  } while (value >= limit);
  return value % length;
}

/** Fisher-Yates over a copy. */
export function shuffledCopy<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = randomIndex(i + 1);
    // Both indexes are in range, so the reads are real items.
    [result[i], result[j]] = [result[j] as T, result[i] as T];
  }
  return result;
}

/** Options for one Play. */
export interface PlayOptions {
  /**
   * Resumes a parked queue in its saved order, even with shuffle on. Songs
   * before the chosen one are history only, never upcoming.
   */
  keepOrder?: boolean;
  /** Rebuild the queue without starting it; used to preserve a paused queue. */
  startPaused?: boolean;
  /** Rebuilds the list already playing, so its pages still loading join it. */
  sameList?: boolean;
  /** Keeps the collection's own order, so Shuffle off can still return to it. */
  keepCollection?: boolean;
  /** Collection to store for a rebuilt list whose tracks are not the collection. */
  collection?: readonly Track[];
  /** True while later pages are still being loaded for this list. */
  pagesPending?: boolean;
  /** Position to continue the chosen song from. */
  resumeSeconds?: number;
  /**
   * Called when the Play fails but its list stays on screen, with the token
   * its later pages join by.
   */
  onListKept?: (token: number) => void;
}

/**
 * Splits a Play into Arlet-side history, MusicKit's first batch (the chosen
 * song first), and the rest. Shuffled, the chosen song leads a random order
 * of the whole list, so shuffle still draws from every song. With `keepOrder`
 * the split is always the in-order one.
 */
export function startWindow(
  tracks: readonly Track[],
  startIndex: number,
  shuffled: boolean,
  options: PlayOptions = {},
): StartWindow {
  const chosen = tracks[startIndex];
  if (!chosen) return { history: [], batch: [], startIndex: 0, rest: [] };
  const shuffle = shuffled && !options.keepOrder;
  // A short list goes to MusicKit whole and in order: MusicKit shuffles it
  // with the chosen song first (`startWith`), and turning shuffle off then
  // restores the playlist order. Repeated IDs go later, after setQueue.
  if (shuffle && tracks.length <= SHUFFLE_IN_ORDER_LIMIT) {
    const batch: Track[] = [];
    const rest: Track[] = [];
    const seen = new Set<string>();
    for (const track of tracks) {
      const id = queueTrackId(track);
      if (seen.has(id)) rest.push(track);
      else {
        seen.add(id);
        batch.push(track);
      }
    }
    const chosenId = queueTrackId(chosen);
    return {
      history: [],
      batch,
      startIndex: Math.max(
        0,
        batch.findIndex((track) => queueTrackId(track) === chosenId),
      ),
      rest,
    };
  }
  if (shuffle) {
    const others = shuffledCopy(
      tracks.filter((_, index) => index !== startIndex),
    );
    const ordered = [chosen, ...others];
    const take = Math.min(FIRST_BATCH_LENGTH, firstRepeatedQueueIndex(ordered));
    return {
      history: [],
      batch: ordered.slice(0, take),
      startIndex: 0,
      rest: ordered.slice(take),
    };
  }
  const remaining = tracks.slice(startIndex);
  const take = Math.min(FIRST_BATCH_LENGTH, firstRepeatedQueueIndex(remaining));
  return {
    history: tracks.slice(0, startIndex),
    batch: remaining.slice(0, take),
    startIndex: 0,
    rest: remaining.slice(take),
  };
}

/** Songs after `index` that the user queued, not autoplay. */
export function upcomingUserCount(
  queue: readonly Track[],
  index: number,
): number {
  let count = 0;
  for (let position = index + 1; position < queue.length; position += 1) {
    if (!queue[position]?.autoplay) count += 1;
  }
  return count;
}

/** The queue without autoplay songs after `index`; history and the current song stay. */
export function withoutUpcomingAutoplay(
  queue: readonly Track[],
  index: number,
): Track[] {
  return queue.filter(
    (track, position) => position <= index || !track.autoplay,
  );
}

/**
 * Where MusicKit appends a playLater song: before the first autoplay song
 * only while the current song is before it, else at the queue's end.
 */
export function appendTargetIndex(
  queue: readonly Track[],
  position = -1,
): number {
  const first = queue.findIndex((track) => track.autoplay === true);
  if (first < 0) return queue.length;
  return position >= 0 && position < first ? first : queue.length;
}

/** Index of the last song the user queued, or -1 when there is none. */
export function lastUserIndex(queue: readonly Track[]): number {
  for (let position = queue.length - 1; position >= 0; position -= 1) {
    if (!queue[position]?.autoplay) return position;
  }
  return -1;
}
