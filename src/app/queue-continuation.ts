import {
  readMusicKitQueue,
  readPlaybackModes,
  SET_QUEUE_WAIT_MS,
  settledWithin,
  syncMusicKitQueue,
} from "../musickit/player.ts";
import { normalizeTrack } from "../musickit/normalize.ts";
import { resolveCleanTracks } from "../musickit/catalog.ts";
import { editQueue, planRemoveRange } from "../musickit/queue-edit.ts";
import { isSameTrack, type Track } from "../domain/music.ts";
import { errorMessage } from "./controller-support.ts";
import {
  QUEUE_REFILL_SIZE,
  QUEUE_REFILL_THRESHOLD,
  appendTargetIndex,
  lastUserIndex,
  shuffledCopy,
  upcomingUserCount,
  withoutUpcomingAutoplay,
} from "./queue-window.ts";
import { getState, setQueueRest } from "../state.ts";
import type { PlaybackContext } from "./playback.ts";
import type { InsertTracks } from "./playback-insert.ts";

/** Pauses before a failed refill is tried again. After the last, its songs are given up. */
const REFILL_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

/** `rest` less one copy of each sent song; a page or reshuffle may have moved them. */
function withoutSent(rest: readonly Track[], sent: readonly Track[]): Track[] {
  const pending = new Map<string, number>();
  for (const track of sent) {
    pending.set(track.id, (pending.get(track.id) ?? 0) + 1);
  }
  return rest.filter((track) => {
    const count = pending.get(track.id);
    if (!count) return true;
    pending.set(track.id, count - 1);
    return false;
  });
}

/**
 * `songs` less any MusicKit does not hold, since it can drop one without
 * saying so and the rest must be anchored on a song in its queue. All of them
 * when its queue cannot be read, or does not show them yet.
 */
export function heldByProvider(
  instance: MusicKit.MusicKitInstance | null | undefined,
  songs: readonly Track[],
): readonly Track[] {
  const provider = instance ? readMusicKitQueue(instance) : undefined;
  if (!provider) return songs;
  const items = provider.items.map((item) => normalizeTrack(item));
  const held = songs.filter((song) =>
    items.some((item) => isSameTrack(item, song)),
  );
  return held.length ? held : songs;
}

/** A list set aside by a new Play, until that Play succeeds or fails. */
export interface SetAsideList {
  /** The Play failed: the list is as it was when it was set aside. */
  restore(): void;
  /** Something else replaced it. */
  discard(): void;
}

/** One refill: its songs, and any MusicKit took for a superseded insert. */
interface Refill {
  generation: number;
  chunk: readonly Track[];
  /** How many of the chunk are not Play Later songs. */
  own: number;
  taken?: readonly Track[];
  done: Promise<void>;
}

/** The rest of a capped playlist, appended to the queue as it plays. */
export function createQueueContinuation(
  context: PlaybackContext,
  deps: { insertTracks: InsertTracks },
) {
  const { getMusic, log, session } = context;
  const { insertTracks } = deps;

  // Work changing the queue from the rest. Each belongs to one queue, so one
  // that never settles cannot block the next queue's refills.
  const holds = new Set<{ generation: number; settled: Promise<void> }>();
  // Failed tries of the chunk at the front of the rest, and the pause after one.
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  // Names the list that later pages belong to. A rebuild of that list keeps it.
  // Numbers are never reused, so a restored list can take its own back.
  let listToken = 0;
  let lastToken = 0;
  // The latest refill, until it ends.
  let refill: Refill | undefined;
  // Pages join in order, and wait while the queue is rebuilt or reshuffled.
  let pages: Promise<void> | undefined;
  // Settles when a new list replaces this one, so nothing waits on stuck work.
  let replaceList = (): void => {};
  const listEnd = (): Promise<void> =>
    new Promise<void>((resolve) => {
      replaceList = resolve;
    });
  let replaced = listEnd();
  // Play Later songs at the end of the rest; later pages go in before them.
  let playedLast = 0;

  const playLastLength = (): number =>
    Math.min(playedLast, session.queueRest.length);

  const setRest = (tracks: Track[], anchor?: Track): void => {
    session.queueRest = tracks;
    if (anchor) session.restAnchor = anchor;
    if (tracks.length === 0) {
      session.restAnchor = undefined;
      playedLast = 0;
    }
    setQueueRest(tracks.length);
  };

  const endRetry = (): void => {
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    retryTimer = undefined;
  };

  /** Drops the songs still to be added and any refill in flight. */
  const dropRest = (): void => {
    session.restGeneration += 1;
    failures = 0;
    endRetry();
    setRest([]);
  };

  const dropList = (keepPages = false): void => {
    if (!keepPages) listToken = ++lastToken;
    dropRest();
    session.repeatCycle = undefined;
    session.repeatPass = undefined;
  };

  /** Pages of a new list stop waiting on those of a replaced one. */
  const endPages = (): void => {
    pages = undefined;
    replaceList();
    replaced = listEnd();
  };

  /** A new Play, Clear, or replaced queue also ends Repeat All's passes. */
  const clearContinuation = (options: { keepPages?: boolean } = {}): void => {
    dropList(options.keepPages);
    if (!options.keepPages) endPages();
  };

  /** Waits out any Play being set up, which may bring the list back. */
  const isCurrentList = async (token: number): Promise<boolean> => {
    while (session.queueSetup) await session.queueSetup;
    return token === listToken;
  };

  const currentHolds = () =>
    [...holds].filter((hold) => hold.generation === session.restGeneration);

  const isRefilling = (): boolean => currentHolds().length > 0;

  /** No refill of this queue starts while `work` runs. */
  const holdRefills = async <T>(work: () => Promise<T>): Promise<T> => {
    let release = (): void => {};
    const hold = {
      generation: session.restGeneration,
      settled: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    holds.add(hold);
    try {
      return await work();
    } finally {
      holds.delete(hold);
      release();
    }
  };

  /** Later pages wait for `work`; with none pending, it starts at once. */
  const holdPages = <T>(work: () => Promise<T>): Promise<T> => {
    const run = pages ? Promise.race([pages, replaced]).then(work) : work();
    const done = (): void => {
      if (pages === settled) pages = undefined;
    };
    const settled: Promise<void> = run.then(done, done);
    pages = settled;
    return run;
  };

  const repeatsAll = (): boolean => {
    const instance = getMusic();
    return (
      instance !== undefined &&
      instance !== null &&
      readPlaybackModes(instance).repeatMode === "all"
    );
  };

  /**
   * Apple Music's Repeat All loops through the whole collection, but a Play
   * started mid-collection begins MusicKit's queue at the chosen song. On
   * the last song, the next pass (from the collection's first song) becomes
   * the queue's rest. Returns true when it did.
   */
  const startRepeatPass = (): boolean => {
    const { queue, queueIndex, pendingRestore } = getState().playback;
    // The collection ends at the user's last song; autoplay songs follow it.
    const lastIndex = lastUserIndex(queue);
    const last = queue[lastIndex];
    if (!last || pendingRestore || session.station) return false;
    if (queueIndex !== lastIndex) return false;
    if (
      session.startHistory.length === 0 ||
      !isSameTrack(queue[0], session.historyAnchor)
    ) {
      return false;
    }
    // playLater lands before the autoplay songs, so the pass starts there.
    const from = appendTargetIndex(queue);
    // Once per last song, so a pass that failed is not retried on every event.
    if (session.repeatPass?.from === from || !repeatsAll()) {
      return false;
    }
    session.repeatCycle ??= [
      ...session.startHistory,
      ...withoutUpcomingAutoplay(queue, lastIndex),
    ];
    session.repeatPass = { from, anchor: last, count: 0 };
    setRest([...session.repeatCycle], last);
    return true;
  };

  /** Takes songs a refill put in the queue out of the rest. */
  const markSent = ({ chunk, own }: Refill, sent: readonly Track[]): void => {
    // A parked queue is Arlet's alone; MusicKit's says nothing about it.
    const added = getState().playback.pendingRestore
      ? sent
      : heldByProvider(getMusic(), sent);
    // Counted from the chunk: the rest may have changed since it was taken.
    if (session.repeatPass) {
      session.repeatPass.count += Math.min(added.length, own);
    }
    setRest(withoutSent(session.queueRest, chunk), added.at(-1));
  };

  /**
   * Clears the list for a new Play, keeping what a failed one must bring back.
   * Pages already waiting to join it keep their place until it is discarded.
   */
  const setAside = (options: { keepPages?: boolean } = {}): SetAsideList => {
    const token = listToken;
    const rest = session.queueRest;
    const anchor = session.restAnchor;
    const later = playedLast;
    const collection = session.collection;
    const repeatCycle = session.repeatCycle;
    const repeatPass = session.repeatPass && { ...session.repeatPass };
    const inFlight =
      refill?.generation === session.restGeneration ? refill : undefined;
    dropList(options.keepPages);
    return {
      discard: (): void => {
        if (listToken !== token) endPages();
      },
      restore: (): void => {
        // Refills of the failed Play's list stop with it.
        dropRest();
        listToken = token;
        session.collection = collection;
        session.repeatCycle = repeatCycle;
        session.repeatPass = repeatPass;
        session.queueRest = rest;
        session.restAnchor = anchor;
        playedLast = later;
        setQueueRest(rest.length);
        if (!inFlight) return;
        // Its songs may have reached MusicKit before the Play failed, so no
        // refill starts until it ends.
        refill = inFlight;
        const generation = session.restGeneration;
        inFlight.generation = generation;
        void holdRefills(async () => {
          await settledWithin(inFlight.done, SET_QUEUE_WAIT_MS);
          if (generation !== session.restGeneration) return;
          if (refill === inFlight) refill = undefined;
          if (!inFlight.taken?.length) return;
          const instance = getMusic();
          if (instance && !getState().playback.pendingRestore) {
            syncMusicKitQueue(instance);
          }
          markSent(inFlight, inFlight.taken);
        }).then(() => maybeRefillQueue());
      },
    };
  };

  /** Repeat All went off: removes the next pass unless it already started. */
  const dropRepeatPass = (): void => {
    const pass = session.repeatPass;
    session.repeatPass = undefined;
    if (!pass) return;
    // The part of the pass not added yet. The collection order is kept for
    // a later Repeat All. Play Later songs waiting behind it stay.
    if (session.queueRest.length > 0) {
      const waiting = session.queueRest.length - playLastLength();
      const later = session.queueRest.slice(waiting);
      dropRest();
      if (later.length > 0) {
        const { queue } = getState().playback;
        playedLast = later.length;
        setRest(later, queue[lastUserIndex(queue)]);
      }
    }
    const instance = getMusic();
    // A parked queue has no MusicKit queue to edit.
    if (!instance || pass.count === 0 || getState().playback.pendingRestore) {
      return;
    }
    const generation = session.restGeneration;
    void holdRefills(() =>
      editQueue(
        instance,
        (queue, current) =>
          current < pass.from && isSameTrack(queue[pass.from - 1], pass.anchor)
            ? planRemoveRange(queue, current, pass.from, pass.count)
            : undefined,
        undefined,
        () => generation === session.restGeneration,
      ),
    ).catch((error: unknown) => {
      log(`Removing the Repeat All pass failed: ${errorMessage(error)}`);
    });
  };

  // readPlaybackModes reports the UI's shuffle, even while a keep-order lease
  // holds MusicKit's shuffle off.
  const shuffleOn = (): boolean => {
    const instance = getMusic();
    return (
      instance !== undefined &&
      instance !== null &&
      readPlaybackModes(instance).shuffleMode === "songs"
    );
  };

  /**
   * Appends the next songs of a capped playlist once fewer than
   * QUEUE_REFILL_THRESHOLD upcoming songs remain, and with Repeat All the
   * collection's next pass. Runs once at a time; a new play or `Clear`
   * drops a refill that is still in flight. `force` skips the pause after a
   * failure, for a user waiting on the next song. `fromPlay` marks the call a
   * Play makes for the queue it just set.
   */
  const maybeRefillQueue = (force = false, fromPlay = false): void => {
    if (isRefilling()) return;
    if (session.repeatPass && !repeatsAll()) {
      dropRepeatPass();
      return;
    }
    if (retryTimer !== undefined && !force) return;
    if (session.queueRest.length === 0) {
      // A Play being set up replaces the rest, so only it may begin a pass.
      if (session.queueSetup && !fromPlay) return;
      if (!startRepeatPass()) return;
    }
    const { queue, queueIndex } = getState().playback;
    if (queue.length === 0) return;
    if (!queue.some((track) => isSameTrack(track, session.restAnchor))) {
      log("Queue was replaced; dropping the rest of the previous playlist.");
      clearContinuation();
      return;
    }
    if (
      !force &&
      upcomingUserCount(queue, queueIndex) >= QUEUE_REFILL_THRESHOLD
    )
      return;
    const music = getMusic();
    // A refused setQueue leaves the list here with nothing in MusicKit to add
    // to.
    if (
      music &&
      !getState().playback.pendingRestore &&
      readMusicKitQueue(music)?.items.length === 0
    ) {
      return;
    }
    endRetry();
    const generation = session.restGeneration;
    const chunk = session.queueRest.slice(0, QUEUE_REFILL_SIZE);
    // MusicKit keeps playLater's order under a keep-order lease, so the chunk
    // is shuffled here. Play Later songs keep their place at the end.
    const mixable = session.queueRest.length - playLastLength();
    const ordered = shuffleOn()
      ? [...shuffledCopy(chunk.slice(0, mixable)), ...chunk.slice(mixable)]
      : chunk;
    const sending: Refill = {
      generation,
      chunk,
      own: Math.min(chunk.length, mixable),
      done: Promise.resolve(),
    };
    refill = sending;
    sending.done = holdRefills(async () => {
      let inserted: Track[] = [];
      try {
        // A background refill never toasts; the user did not start it.
        inserted = await insertTracks("playLater", ordered, {
          quiet: true,
          isCurrent: () => generation === session.restGeneration,
          superseded: (taken) => {
            sending.taken = taken;
          },
        });
        failures = 0;
      } catch (error) {
        if (generation !== session.restGeneration) return;
        const delay = REFILL_RETRY_DELAYS_MS[failures];
        if (delay !== undefined) {
          failures += 1;
          log(`Queue refill failed, trying again: ${errorMessage(error)}`);
          retryTimer = setTimeout(() => {
            retryTimer = undefined;
            maybeRefillQueue();
          }, delay);
          return;
        }
        log(
          `Queue refill failed ${failures + 1} times; skipping ${chunk.length} songs: ${errorMessage(error)}`,
        );
        failures = 0;
      }
      if (generation !== session.restGeneration) {
        sending.taken ??= inserted;
        return;
      }
      if (refill === sending) refill = undefined;
      // A Play being set up turned the songs away, so they stay in the rest.
      if (sending.taken?.length === 0) return;
      markSent(sending, sending.taken ?? inserted);
    });
    void sending.done.then(() => {
      // Repeat All may have gone off while this chunk was being added.
      if (session.repeatPass && !repeatsAll()) dropRepeatPass();
    });
  };

  /** Adds one later page to the rest, filtered and shuffled like the first. */
  const appendPage = async (
    token: number,
    tracks: readonly Track[],
  ): Promise<void> => {
    if (!(await isCurrentList(token))) return;
    let added = tracks;
    if (getState().settings.explicitContent === "clean") {
      const clean = await resolveCleanTracks(getMusic(), tracks);
      if (!(await isCurrentList(token))) return;
      added = clean.tracks;
      if (clean.skipped.length > 0) {
        log(
          `Clean skipped ${clean.skipped.length} songs from a later page (${clean.lookupFailures} lookups failed).`,
        );
      }
    }
    if (added.length === 0) return;
    // The later pages belong to the collection the Play started, so shuffle
    // off can put them back in order.
    session.collection = [...session.collection, ...added];
    const queue = getState().playback.queue;
    const anchor =
      session.restAnchor ?? queue[lastUserIndex(queue)] ?? queue.at(-1);
    if (!anchor) return;
    const mixable = session.queueRest.length - playLastLength();
    const waiting = [...session.queueRest.slice(0, mixable), ...added];
    setRest(
      [
        ...(shuffleOn() ? shuffledCopy(waiting) : waiting),
        ...session.queueRest.slice(mixable),
      ],
      anchor,
    );
    maybeRefillQueue();
  };

  /**
   * Appends songs that finished loading after their Play started (the later
   * pages of a playlist). `token` is `continuationToken()` from right after
   * that Play; a newer queue makes it stale and the songs are dropped.
   */
  const appendContinuation = (
    token: number,
    tracks: readonly Track[],
  ): void => {
    if (token !== listToken || tracks.length === 0) return;
    void holdPages(() => appendPage(token, tracks)).catch((error: unknown) => {
      log(`Adding a later page failed: ${errorMessage(error)}`);
    });
  };

  /**
   * Play Later while songs still wait to be queued: they go after all of them.
   * False when none wait, so the caller adds them to MusicKit's queue.
   */
  const playLast = (tracks: readonly Track[]): boolean => {
    const { queue } = getState().playback;
    if (
      (session.repeatPass && playLastLength() === 0) ||
      session.queueRest.length === 0 ||
      !queue.some((track) => isSameTrack(track, session.restAnchor))
    ) {
      return false;
    }
    playedLast = playLastLength() + tracks.length;
    setRest([...session.queueRest, ...tracks]);
    maybeRefillQueue();
    return true;
  };

  /**
   * Play Later songs past what one insert adds wait like the others, after any
   * already waiting, so later pages go in before them. `inserted` are the songs
   * that did go to MusicKit's queue.
   */
  const waitLast = (
    tracks: readonly Track[],
    inserted: readonly Track[],
  ): void => {
    const { queue } = getState().playback;
    // Songs waiting for a list that left the queue are dropped with it.
    if (
      session.queueRest.length > 0 &&
      !session.repeatPass &&
      !queue.some((track) => isSameTrack(track, session.restAnchor))
    ) {
      clearContinuation();
    }
    const anchor =
      heldByProvider(getMusic(), inserted).at(-1) ??
      session.restAnchor ??
      queue[lastUserIndex(queue)];
    playedLast = playLastLength() + tracks.length;
    setRest([...session.queueRest, ...tracks], anchor);
  };

  /**
   * Waits for a refill in flight to land, so a shuffle toggle plans against
   * the queue the refill leaves behind.
   */
  const settleRefills = async (): Promise<void> => {
    for (let round = 0; round < 4 && isRefilling(); round += 1) {
      await Promise.all(currentHolds().map((hold) => hold.settled));
    }
  };

  return {
    setRest,
    clearContinuation,
    setAside,
    isCurrentList,
    waitLast,
    maybeRefillQueue,
    appendContinuation,
    playLast,
    holdRefills,
    holdPages,
    isRefilling,
    settleRefills,
    continuationToken: (): number => listToken,
  };
}

export type QueueContinuation = ReturnType<typeof createQueueContinuation>;
