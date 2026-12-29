import {
  friendlyPlaybackMessage,
  httpStatusOf,
  mapErrorToCode,
  musicKitReasonOf,
  playbackErrorMark,
} from "../musickit/errors.ts";
import {
  assertStarted,
  cancelPendingPause,
  changeToMediaAtIndex,
  endShuffleLease,
  holdAutoplayOff,
  holdProviderShuffleOff,
  holdQueueEvents,
  holdStopEchoes,
  isProviderShuffleHeldOff,
  latestSeek,
  pausePlayer,
  playSpaced,
  providerStartWith,
  queuedSong,
  queueDescriptorsForTracks,
  queueOptionsForTracks,
  preparePlaybackModesForPlay,
  readMusicKitQueue,
  readPlaybackModes,
  seekToTime,
  setProviderQueue,
  setShuffleMode,
  skipSerial,
  syncMusicKitQueue,
} from "../musickit/player.ts";
import { labelOccurrences } from "../musickit/queue-edit.ts";
import { isSameTrack, type Track } from "../domain/music.ts";
import { resolveCleanTracks } from "../musickit/catalog.ts";
import { normalizeTrack } from "../musickit/normalize.ts";
import {
  keptStartIndex,
  NONE_AVAILABLE_MESSAGE,
  skippedMessage,
  unresolvedIds,
  withResolvableTracks,
} from "../musickit/unresolved.ts";
import {
  reportActionError,
  reportNotice,
} from "../components/action-errors.ts";
import type { PlayTiming } from "./collection-playback.ts";
import {
  FIRST_BATCH_LENGTH,
  startWindow,
  type PlayOptions,
} from "./queue-window.ts";
import {
  clearPlaybackError,
  getState,
  setPlaybackError,
  setPlaybackPosition,
  setPlaybackStatus,
  setPendingRestore,
  setQueue,
  setQueueSnapshot,
  subscribe,
} from "../state.ts";
import { errorMessage, safeErrorMessage } from "./controller-support.ts";
import { holdPlaybackSessionSave } from "./playback-session.ts";
import { waitingSongs } from "./queue-memory.ts";
import type { PlaybackContext, PlaybackSession } from "./playback.ts";
import {
  beginQueueSetup,
  markQueuePlaced,
  stationShuffle,
  waitForCleanClear,
} from "./queue-setup.ts";
import {
  findRestrictedDrops,
  restrictedSkipNotice,
} from "./restricted-drops.ts";
import { isUpdateRequired } from "../platform/min-version.ts";
import {
  heldByProvider,
  type QueueContinuation,
  type SetAsideList,
} from "./queue-continuation.ts";

/** A Play that is not audible by then is not timed. */
const PLAY_TIMING_TIMEOUT_MS = 60_000;

/** First batches tried when every song in one is unavailable. */
const MAX_UNAVAILABLE_BATCHES = 4;
/** Pause before retrying a queue setup that failed on a song lookup. */
const SET_QUEUE_RETRY_DELAY_MS = 600;

/** Autoplay as the settings ask for it; Clean always keeps it off. */
export function autoplayWanted(): boolean {
  const { settings } = getState();
  return settings.explicitContent !== "clean" && settings.autoplay;
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** A lookup that returned no usable body, as opposed to a real refusal. */
function isTransientLookupFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const status = httpStatusOf(error);
  return (
    /Unable to read body as JSON/iu.test(message) ||
    status === 429 ||
    (status !== undefined && status >= 500)
  );
}

function captureSession(session: PlaybackSession) {
  const { playback } = getState();
  return {
    pendingRestore: playback.pendingRestore,
    queue: [...playback.queue],
    queueIndex: playback.queueIndex,
    positionSeconds: playback.positionSeconds,
    durationSeconds: playback.durationSeconds,
    collection: [...session.collection],
    collectionIntact: session.collectionIntact,
    occurrences: [...session.occurrences],
    startHistory: session.startHistory,
    historyAnchor: session.historyAnchor,
    station: session.station,
    handAdded: [
      ...session.keptPending.map((track) => ({
        track,
        where: "next" as const,
      })),
      ...session.handAdded,
    ],
    waiting: waitingSongs(session),
  };
}

/** What the app showed before a Play, to return to if the Play fails. */
export type BeforePlay = ReturnType<typeof captureSession> & {
  /** The playlist rest as it was when the first of these Plays cleared it. */
  cleared?: SetAsideList;
};

/**
 * Call before a Play changes anything. A Play that replaces one still being set
 * up keeps that one's snapshot, since nothing newer has played.
 */
export function rememberBeforePlay(session: PlaybackSession): BeforePlay {
  const pending = session.queueSetup ? session.beforePlay : undefined;
  session.beforePlay = pending ?? captureSession(session);
  return session.beforePlay;
}

/** What a failed Play leaves on screen. */
export interface AfterFailedPlay {
  /** MusicKit's status when the previous queue is back. */
  status?: "playing" | "paused";
  /** The new list stays, so its rest and later pages belong with it. */
  newListStays: boolean;
}

/**
 * Shows what is really loaded after a Play failed. `taken` says MusicKit had
 * accepted the new queue, which then stays. The caller applies the returned
 * status after reporting the error. `dropRest` clears a rest whose queue is
 * gone though this Play never cleared it.
 */
export function restoreBeforePlay(
  session: PlaybackSession,
  instance: MusicKit.MusicKitInstance,
  before: BeforePlay,
  taken: boolean,
  dropRest: () => void,
): AfterFailedPlay {
  const restoreQueue = (): void => {
    session.collection = before.collection;
    session.collectionIntact = before.collectionIntact;
    session.occurrences = before.occurrences;
    session.startHistory = before.startHistory;
    session.historyAnchor = before.historyAnchor;
    session.station = before.station;
    setQueueSnapshot(before.queue, before.queueIndex, false);
    // The failed Play left MusicKit with nothing of this queue, the same as a
    // handoff, so its echoes are ignored until Play builds it again.
    if (before.pendingRestore) {
      setPendingRestore({ ...before.pendingRestore, released: true });
    }
    // After the parked state, which drops the rest of a handed-off queue.
    before.cleared?.restore();
    setPlaybackPosition(before.positionSeconds, before.durationSeconds);
    session.handAdded = before.handAdded;
  };
  // A parked queue needs nothing from MusicKit: Play builds it again.
  if (before.pendingRestore) {
    restoreQueue();
    setPlaybackStatus("paused");
    // MusicKit may still hold the failed Play's queue or station.
    void (async () => instance.stop())().catch(() => undefined);
    return { newListStays: false };
  }
  // The station this Play named never started.
  if (!taken) session.station = before.station;
  if (before.queue.length === 0) {
    before.cleared?.discard();
    // A restriction can empty the queue MusicKit accepted.
    return {
      newListStays: !taken || readMusicKitQueue(instance)?.items.length !== 0,
    };
  }
  const provider = readMusicKitQueue(instance)?.items.map((item) =>
    normalizeTrack(item),
  );
  const previous = before.queue.filter((track) => !track.autoplay);
  const { dropped, missing } = findRestrictedDrops(
    previous,
    provider ?? previous,
  );
  if (taken || dropped.length + missing.length > 0) {
    if (!taken || provider?.length === 0) {
      session.collectionIntact = false;
      syncMusicKitQueue(instance);
      reportNotice("The queue you were playing is no longer loaded.");
    }
    if (before.cleared) before.cleared.discard();
    else dropRest();
    return { newListStays: taken && provider?.length !== 0 };
  }
  restoreQueue();
  // MusicKit has the last word on the song and order it holds.
  syncMusicKitQueue(instance);
  const states = MusicKit.PlaybackStates;
  const status =
    instance.playbackState === states.playing
      ? "playing"
      : instance.playbackState === states.paused
        ? "paused"
        : undefined;
  return { status, newListStays: false };
}

/** Shared request tokens and failure reporting for every play path. */
export function createPlayRequests(context: PlaybackContext) {
  const { log, session, suspectSession } = context;
  const { requireMusic } = context;

  const reportPlayFailure = (label: string, error: unknown): void => {
    const message = safeErrorMessage(error);
    session.playFailures += 1;
    setPlaybackError(mapErrorToCode(error), friendlyPlaybackMessage(error));
    log(`${label}: ${message}`);
    suspectSession?.(error);
  };

  /**
   * One play request. `current` gates state writes; `mayStart` gates audio.
   *
   * A `selection` moves within the queue MusicKit already holds. It keeps the
   * station and the shuffle hold: writing shuffle on would make MusicKit
   * reshuffle the queue just before the chosen position is selected.
   */
  const beginPlayRequest = (
    instance?: MusicKit.MusicKitInstance,
    options: { selection?: boolean } = {},
  ) => {
    const intent = ++session.playIntent;
    if (instance) cancelPendingPause(instance);
    if (!options.selection) session.listIntent += 1;
    const list = session.listIntent;
    let shuffleReady = true;
    if (!options.selection) {
      // Any new play replaces a station; playStation sets it again after this.
      session.station = undefined;
      const music = instance ?? requireMusic();
      shuffleReady = preparePlaybackModesForPlay(music);
    }
    const pauses = session.pauseCount;
    return {
      current: (): boolean => intent === session.playIntent,
      /** True until another queue replaces this one; row clicks do not. */
      ownsList: (): boolean => list === session.listIntent,
      shuffleReady,
      mayStart: (): boolean =>
        intent === session.playIntent &&
        !isUpdateRequired() &&
        (pauses === session.pauseCount ||
          session.playPressedAt === session.pauseCount),
    };
  };

  /** A live station cannot pause, so it is stopped instead. */
  const silence = (instance: MusicKit.MusicKitInstance): void => {
    const live = instance.capabilities?.canPause === false;
    if (session.station && live && instance.nowPlayingItem) {
      context.releaseLiveStation?.();
    } else {
      pausePlayer(instance);
    }
  };

  /**
   * Starts audio only while the request may. A request paused during setup
   * stays paused, even if MusicKit started playing after its selection.
   * Throws when MusicKit answered but nothing started.
   */
  const startAudio = async (
    instance: MusicKit.MusicKitInstance,
    request: ReturnType<typeof beginPlayRequest>,
    shouldStart = true,
  ): Promise<void> => {
    if (!request.mayStart() || !shouldStart) {
      if (!request.current()) return;
      silence(instance);
      // MusicKit's own stop was kept out of the status.
      if (getState().playback.status === "loading") setPlaybackStatus("paused");
      return;
    }
    const mark = playbackErrorMark();
    const skips = skipSerial();
    /** A newer Play or a skip now says what plays. */
    const overtaken = (): boolean =>
      !request.current() || skipSerial() !== skips;
    try {
      // A new songs queue starts by selection, which fails with MusicKit's
      // reason and is never ignored as a repeated play().
      if (!session.station && !instance.nowPlayingItem) {
        const { index, total } = queuedSong(instance);
        if (total > 0) await changeToMediaAtIndex(instance, index ?? 0);
      }
      if (overtaken()) return;
      const judged = await playSpaced(instance, request.mayStart);
      // A pause or a required update can arrive while MusicKit starts.
      if (!request.mayStart()) {
        if (request.current()) silence(instance);
        return;
      }
      if (judged && !overtaken()) assertStarted(instance, mark);
    } catch (error) {
      if (!overtaken()) throw error;
    }
  };

  return { beginPlayRequest, startAudio, reportPlayFailure, silence };
}

export type PlayRequests = ReturnType<typeof createPlayRequests>;

/** The Play path: queue setup, the first batch, and the rest of a playlist. */
export function createPlayTracks(
  context: PlaybackContext,
  continuation: QueueContinuation,
  requests: PlayRequests,
  deps: {
    syncModes: (instance: MusicKit.MusicKitInstance) => void;
    /** Called when the new list takes over, played or left after a failure. */
    listReplaced: (before: BeforePlay) => Promise<void>;
    /** Called when a keep-order Play started a queue that was already there. */
    resumedAt: (before: BeforePlay) => void;
    /** Called once this Play no longer holds the queue. */
    setupDone: () => void;
    /** Puts Autoplay back to what the settings ask for. */
    syncAutoplay: (instance: MusicKit.MusicKitInstance) => void;
    /** True when auto-skip moved past a song that failed to start. */
    skipStart: (error: unknown) => boolean;
  },
) {
  const { requireMusic, log, session } = context;
  const { beginPlayRequest, startAudio, reportPlayFailure } = requests;
  const { clearContinuation, setPagesExpected, setRest, maybeRefillQueue } =
    continuation;
  const { setAside } = continuation;

  /**
   * Index to select after `setQueue`, or undefined when MusicKit already sits
   * on the chosen song. With shuffle on MusicKit reorders the rest, so the
   * chosen occurrence is located by ID. Songs MusicKit removed as restricted
   * are already out of Arlet's queue (`reconcileRestrictedDrops`), so the
   * chosen song is found here. The given index is only the fallback for a
   * runtime that reorders or drops songs without reporting it. `force` selects
   * the chosen song even when MusicKit appears to sit on it, for a start whose
   * own item was removed (see the call sites).
   */
  const providerStartIndex = (
    instance: MusicKit.MusicKitInstance,
    queue: readonly Track[],
    startIndex: number,
    force = false,
  ): number | undefined => {
    const chosen = queue[startIndex];
    const provider = readMusicKitQueue(instance);
    if (!provider) return startIndex;
    // A keep-order lease holds MusicKit's shuffle off, so its order is the
    // saved order even though the UI reports shuffle on.
    const shuffled =
      readPlaybackModes(instance).shuffleMode === "songs" &&
      !isProviderShuffleHeldOff(instance);
    const matches: number[] = [];
    provider.items.forEach((item, index) => {
      if (isSameTrack(normalizeTrack(item), chosen)) matches.push(index);
    });
    if (matches.length === 0) return startIndex;
    // Without shuffle the order is kept, so pick the same duplicate occurrence.
    const occurrence = queue
      .slice(0, startIndex)
      .filter((track) => isSameTrack(track, chosen)).length;
    const expected = shuffled
      ? undefined
      : (matches[occurrence] ?? matches[matches.length - 1]);
    const onChosen = shuffled
      ? matches.includes(provider.index)
      : provider.index === expected;
    if (onChosen && !force) return undefined;
    return expected ?? matches[0];
  };

  /**
   * Logs how long a Play took from the request to audible playback, step by
   * step, so slow starts can be diagnosed from a support report. Gives up
   * quietly if the play is replaced or nothing plays within the timeout.
   */
  const logWhenAudible = (
    request: ReturnType<typeof beginPlayRequest>,
    startedAt: number,
    steps: readonly string[],
  ): void => {
    let stop = (): void => undefined;
    const check = (): void => {
      if (!request.current()) {
        stop();
        return;
      }
      if (getState().playback.status !== "playing") return;
      stop();
      log(
        `Play timing: audible after ${Math.round(performance.now() - startedAt)}ms (${steps.join(", ")}).`,
      );
    };
    const unsubscribe = subscribe(check);
    const timer = setTimeout(() => stop(), PLAY_TIMING_TIMEOUT_MS);
    stop = () => {
      unsubscribe();
      clearTimeout(timer);
    };
    check();
  };

  const playTracks = async (
    requestedTracks: readonly Track[],
    requestedStart = 0,
    timing?: PlayTiming,
    options: PlayOptions = {},
  ): Promise<number | undefined> => {
    const startedAt = timing?.startedAt ?? performance.now();
    const steps = [...(timing?.steps ?? [])];
    let stepStartedAt = performance.now();
    const step = (name: string): void => {
      const now = performance.now();
      steps.push(`${name} ${Math.round(now - stepStartedAt)}ms`);
      stepStartedAt = now;
    };
    const instance = requireMusic();
    if (requestedTracks.length === 0) throw new Error("Queue is empty");
    if (
      !Number.isInteger(requestedStart) ||
      requestedStart < 0 ||
      requestedStart >= requestedTracks.length
    ) {
      throw new Error("The selected song is unavailable.");
    }
    // Nothing in the list can play, so what is playing now is left alone.
    if (requestedTracks.every((track) => track.playable === false)) {
      throw new Error(NONE_AVAILABLE_MESSAGE);
    }
    const seekAtStart = latestSeek().generation;
    // The Clean filter rebuilding the playing list: its songs are the list now.
    const cleanRebuild = options.sameList === true && !options.keepCollection;
    // Resumes, shuffles and rebuilds keep the list; anything else replaces it.
    const replaces = !options.keepOrder && !options.sameList;
    const before = rememberBeforePlay(session);
    // A queue Arlet parked itself is still the list it was built from, plus
    // any songs that arrived while it was parked.
    const released =
      options.keepOrder === true &&
      getState().playback.pendingRestore?.released === true;
    const parkedLabels = released ? session.occurrences : [];
    const source = released
      ? [...requestedTracks, ...session.queueRest]
      : requestedTracks;
    const request = beginPlayRequest(instance);
    if (!request.shuffleReady) {
      const error = new Error("Shuffle could not be restored before playback.");
      reportPlayFailure("Play failed", error);
      throw error;
    }
    // Hold queue inserts while Clean checks catalog ratings, so an insertion
    // started after this Play can target the queue this Play will set.
    const releaseQueueSetup = beginQueueSetup(session);
    let tracks = source;
    let startIndex = requestedStart;
    // Set once MusicKit accepts a queue from this Play; the old one is gone.
    let taken = false;
    /** True when the new list is what stays on screen. */
    const failPlay = (error: unknown): boolean => {
      // A Clean rebuild must not bring back the queue it was filtering; a
      // parked one is filtered again when it resumes.
      let after: AfterFailedPlay;
      if (cleanRebuild && !before.pendingRestore) {
        before.cleared?.discard();
        after = {
          newListStays:
            !taken || readMusicKitQueue(instance)?.items.length !== 0,
        };
      } else {
        after = restoreBeforePlay(
          session,
          instance,
          before,
          taken,
          clearContinuation,
        );
      }
      reportPlayFailure("Play failed", error);
      session.beforePlay = undefined;
      deps.syncModes(instance);
      if (after.status) {
        setPlaybackStatus(after.status);
        maybeRefillQueue(false, true);
      }
      // Queue events were ignored while the queue was replaced.
      if (taken && after.newListStays) syncMusicKitQueue(instance);
      return after.newListStays;
    };
    // MusicKit still reads a station's shuffle (off) until the new queue is in.
    const kept = stationShuffle.get(instance);
    const shuffleOn = (): boolean =>
      kept ?? readPlaybackModes(instance).shuffleMode === "songs";
    if (getState().settings.explicitContent === "clean") {
      let clean: Awaited<ReturnType<typeof resolveCleanTracks>>;
      try {
        clean = await resolveCleanTracks(instance, source);
      } catch (error) {
        releaseQueueSetup();
        failPlay(error);
        throw error;
      }
      if (!request.current()) {
        releaseQueueSetup();
        return undefined;
      }
      tracks = clean.tracks;
      if (clean.lookupFailures > 0) {
        log(
          `Clean could not verify ${clean.lookupFailures} catalog song lookup${clean.lookupFailures === 1 ? "" : "s"}.`,
        );
      }
      if (clean.skipped.length > 0) {
        const count = clean.skipped.length;
        reportNotice(
          `Clean skipped ${count} song${count === 1 ? "" : "s"} without a verified clean rating.`,
        );
      }
      let nextClean = clean.originalIndices.findIndex(
        (index) => index >= requestedStart,
      );
      // With provider shuffle on, the start position does not name a song;
      // fall back to the first verified clean song when none follows it.
      if (
        nextClean < 0 &&
        clean.originalIndices.length > 0 &&
        !options.keepOrder &&
        shuffleOn()
      ) {
        nextClean = 0;
      }
      if (nextClean < 0) {
        releaseQueueSetup();
        const error = new Error(
          "No verified clean songs are available from this selection.",
        );
        failPlay(error);
        throw error;
      }
      startIndex = nextClean;
    }
    const shuffled = shuffleOn();
    const split = startWindow(tracks, startIndex, shuffled, options);
    let batch = split.batch;
    let rest = split.rest;
    const keepsCollection =
      !cleanRebuild &&
      (released || options.keepCollection === true) &&
      session.collectionIntact &&
      session.collection.length > 0;
    // The chosen song's place in a kept collection, whose order is not the
    // order of the list played here, or in the collection a Clean rebuild
    // filtered.
    const labelCollection = keepsCollection
      ? session.collection
      : options.collection;
    const keptChoice = labelCollection
      ? (labelOccurrences(
          labelCollection,
          tracks,
          startIndex,
          keepsCollection ? parkedLabels : [],
          keepsCollection ? parkedLabels[startIndex] : undefined,
        )[startIndex] ?? -1)
      : -1;
    // A first batch replaces the parked queue below; a save then would keep
    // only the batch if the Play fails.
    const releaseSave = before.pendingRestore
      ? holdPlaybackSessionSave()
      : undefined;
    const cleared = setAside({
      keepPages: options.sameList === true || released,
    });
    before.cleared ??= cleared;
    const generation = session.restGeneration;
    const listToken = continuation.continuationToken();
    const keepOrder = options.keepOrder === true;
    const sendQueue = async (options: MusicKit.QueueOptions): Promise<void> => {
      // MusicKit reports the old queue while it replaces it.
      const releaseEvents = holdQueueEvents(instance);
      try {
        await setProviderQueue(instance, options, () => {
          if (!request.current()) {
            throw new Error("Play request is no longer current.");
          }
          if (
            getState().settings.explicitContent === "clean" &&
            tracks.some((track) => track.explicit !== false)
          ) {
            throw new Error(
              "Clean was enabled while the queue was being prepared. Try Play again.",
            );
          }
        });
      } finally {
        releaseEvents();
      }
      taken = true;
      // A held Shuffle shuffles the new queue, never the one that was kept.
      if (!keepOrder && request.current()) endShuffleLease(instance);
    };
    /**
     * Under a content restriction MusicKit removes explicit songs from the
     * queue during setQueue and reports that only once the queue is empty.
     * The removals are found by comparing what Arlet queued with what MusicKit
     * holds, never by reading the restriction itself. Returns the queue and
     * start to use from here on. When the chosen song was removed, `startIndex`
     * moves to its replacement's position in `tracks`, except with shuffle,
     * whose batch does not map onto `tracks` in order. `moved` reports that
     * the chosen song itself was removed. With shuffle MusicKit has reordered
     * the batch, so when no kept song follows the chosen one, playback starts
     * at the first kept song instead.
     */
    const reconcileRestrictedDrops = (
      instance: MusicKit.MusicKitInstance,
      queued: readonly Track[],
      queuedStart: number,
    ): {
      queue: Track[];
      start: number;
      moved: boolean;
      restricted?: boolean;
    } => {
      // A superseded Play must not judge the queue a newer Play now holds.
      const provider = request.current()
        ? readMusicKitQueue(instance)
        : undefined;
      if (!provider) {
        return { queue: [...queued], start: queuedStart, moved: false };
      }
      const { dropped: droppedIndexes } = findRestrictedDrops(
        queued,
        provider.items.map((item) => normalizeTrack(item)),
      );
      const dropped = new Set<number>(droppedIndexes);
      if (dropped.size === 0) {
        return { queue: [...queued], start: queuedStart, moved: false };
      }
      const kept = queued
        .map((track, index) => ({ track, index }))
        .filter((entry) => !dropped.has(entry.index));
      let start = kept.findIndex((entry) => entry.index >= queuedStart);
      if (start < 0) {
        // In-order play has no later song to fall back to, and nothing kept
        // means nothing to play; both are reported as a restricted song.
        if (!(shuffled && !options.keepOrder) || kept.length === 0) {
          throw Object.assign(
            new Error(
              "Apple Music restricted this song. Check your Apple Music content settings.",
            ),
            { reason: "CONTENT_RESTRICTED" },
          );
        }
        start = 0;
      }
      const queue = kept.map((entry) => entry.track);
      const count = dropped.size;
      log(
        `MusicKit removed ${count} explicit song${count === 1 ? "" : "s"} from the queue as restricted.`,
      );
      setQueue(queue, start);
      reportNotice(restrictedSkipNotice(count));
      const chosenDropped = dropped.has(queuedStart);
      if (chosenDropped && !(shuffled && !options.keepOrder)) {
        const movedIndex = tracks.findIndex(
          (track, index) =>
            index >= startIndex && isSameTrack(track, queue[start]),
        );
        if (movedIndex >= 0) startIndex = movedIndex;
      }
      return { queue, start, moved: chosenDropped, restricted: true };
    };
    if (rest.length) {
      log(
        `Queued ${batch.length} of ${tracks.length} songs; the rest load as the queue plays.`,
      );
    }
    clearPlaybackError();
    const releaseEchoes = holdStopEchoes(instance);
    let releaseQueueEvents = (): void => {};
    let releaseAutoplay = (): void => {};
    /** The start is over: stops count again and Autoplay comes back. */
    const startSettled = (): void => {
      releaseEchoes();
      releaseAutoplay();
      deps.syncAutoplay(instance);
    };
    // Inserts wait on this while the Play replaces the provider queue, so they
    // plan against the new queue instead of the one being replaced.
    try {
      // A newer Play waits for an older Clean clear first, so the clear's
      // empty setQueue cannot land after this Play's queue.
      if (session.cleanClear) {
        if (!(await waitForCleanClear(session, request.current))) {
          return undefined;
        }
      }
      // Live MusicKit reshuffles the whole queue on every setQueue while its
      // shuffle is on, which would undo a resume's saved order. With keepOrder
      // and shuffle on, hold MusicKit's shuffle off for this queue; the UI
      // still reports shuffle on. This runs after beginPlayRequest, which
      // lifts any earlier hold, and before the first setQueue.
      if (options.keepOrder && shuffled && !holdProviderShuffleOff(instance)) {
        log(
          "Shuffle could not be held off; the saved order may be reshuffled.",
        );
      }
      let batchStart = split.startIndex;
      releaseQueueEvents = holdQueueEvents(instance);
      // setQueue would wait for Autoplay and take the old station's songs.
      releaseAutoplay = holdAutoplayOff(instance, autoplayWanted);
      setQueue([...batch], batchStart);
      // A Play starts a new collection, the whole list in the order it came,
      // unless it rebuilds the list already playing.
      if (!keepsCollection) {
        session.collection = options.collection
          ? [...options.collection]
          : [...tracks];
      }
      session.collectionIntact = true;
      session.occurrences = [];
      // The previous song's position would otherwise show until MusicKit's
      // first time event, and Previous would read it as past the restart point.
      setPlaybackPosition(0, (batch[batchStart]?.durationMs ?? 0) / 1000);
      setPlaybackStatus("loading");
      // MusicKit's queue starts at the chosen song, so it never prepares a
      // different item first. A batch with no playable song moves on to the
      // next one rather than failing a Play that later songs could satisfy.
      let resolved: Awaited<ReturnType<typeof withResolvableTracks>>;
      let usedDetails = false;
      const skippedBefore: Track[] = [];
      for (let attempt = 1; ; attempt += 1) {
        try {
          resolved = await withResolvableTracks(
            batch,
            async (entries) => {
              const queued = entries.map((entry) => entry.track);
              const startWith = providerStartWith(
                queued,
                keptStartIndex(entries, batchStart),
              );
              const options = { ...queueOptionsForTracks(queued), startWith };
              // Song details skip MusicKit's lookup; IDs are the fallback.
              const detailed = queueDescriptorsForTracks(queued);
              if (detailed) {
                try {
                  await sendQueue({ ...detailed, startWith });
                  usedDetails = true;
                  return;
                } catch (error) {
                  // Named unavailable songs go to the skip logic as with IDs.
                  const reason = musicKitReasonOf(error);
                  if (
                    !request.current() ||
                    unresolvedIds(error) ||
                    reason === "CONTENT_RESTRICTED" ||
                    reason === "CONTENT_UNAVAILABLE"
                  ) {
                    throw error;
                  }
                  log(
                    `Queue setup with song details failed; using IDs: ${errorMessage(error)}`,
                  );
                }
              }
              usedDetails = false;
              try {
                await sendQueue(options);
              } catch (error) {
                // One of MusicKit's song lookups can fail with an empty or
                // HTML body (Apple throttling); try once more.
                if (!isTransientLookupFailure(error) || !request.current()) {
                  throw error;
                }
                log(
                  `Queue setup failed once; retrying: ${errorMessage(error)}`,
                );
                await delay(SET_QUEUE_RETRY_DELAY_MS);
                // A newer Play during the pause owns MusicKit's queue now.
                if (!request.current()) throw error;
                await sendQueue(options);
              }
            },
            request.current,
          );
          break;
        } catch (error) {
          const unavailable =
            error instanceof Error && error.message === NONE_AVAILABLE_MESSAGE;
          if (
            !unavailable ||
            rest.length === 0 ||
            attempt >= MAX_UNAVAILABLE_BATCHES ||
            !request.current()
          ) {
            throw error;
          }
          skippedBefore.push(...batch);
          batch = rest.slice(0, FIRST_BATCH_LENGTH);
          rest = rest.slice(FIRST_BATCH_LENGTH);
          batchStart = 0;
          if (request.current()) setQueue([...batch], 0);
        }
      }
      step(`setQueue (${batch.length} songs${usedDetails ? ", details" : ""})`);
      // The songs queue has replaced any station, so shuffle can be written.
      if (kept !== undefined && request.current()) {
        const applied =
          options.keepOrder && kept
            ? holdProviderShuffleOff(instance)
            : setShuffleMode(instance, kept);
        if (applied) stationShuffle.delete(instance);
        else log("Shuffle could not be restored after the station.");
        deps.syncModes(instance);
      }
      let queue = resolved.entries.map((entry) => entry.track);
      let start = keptStartIndex(resolved.entries, batchStart);
      const skipped = [...skippedBefore, ...resolved.skipped];
      if (skipped.length) {
        log(`Skipped ${skipped.length} unavailable songs.`);
        if (request.current()) {
          setQueue(queue, start);
          const message = skippedMessage(skipped.length);
          if (message) reportActionError(new Error(message));
        }
      }
      const reconciled = reconcileRestrictedDrops(instance, queue, start);
      queue = reconciled.queue;
      start = reconciled.start;
      let restricted = reconciled.restricted === true;
      if (request.current()) {
        session.startHistory = split.history;
        session.historyAnchor = queue[start];
      }
      // Normally undefined: MusicKit already sits on the chosen song. Kept
      // as a safety net for a runtime that reorders or drops items, and shows
      // as a "select" step in the timing log when it is needed. Live MusicKit
      // leaves its position at -1 when the start song itself was removed, and
      // readMusicKitQueue then falls back to 0, so a moved start is always
      // selected rather than read as already in place.
      // MusicKit can only seek a loaded song, and selecting it loads it.
      const resumeSeconds = options.resumeSeconds ?? 0;
      releaseQueueEvents();
      if (request.current()) syncMusicKitQueue(instance);
      const index = providerStartIndex(
        instance,
        queue,
        start,
        reconciled.moved || resumeSeconds > 0,
      );
      const skips = skipSerial();
      let skippedStart = false;
      const startChosen = async (chosen: number | undefined): Promise<void> => {
        if (chosen !== undefined && request.current()) {
          if (!(await changeToMediaAtIndex(instance, chosen))) {
            throw new Error(
              "Selecting a song in Playing Next is not available right now.",
            );
          }
          step("select");
        }
        // Next, Previous and queue edits need not wait for the audio.
        if (request.current()) markQueuePlaced(session);
        await startAudio(instance, request, options.startPaused !== true);
      };
      /** A song that cannot play is skipped, as when the queue reaches it. */
      const skipPast = (error: unknown): void => {
        // The user's own skip or newer Play already moved on.
        if (!request.current()) throw error;
        if (skipSerial() !== skips) return;
        if (!deps.skipStart(error)) throw error;
        skippedStart = true;
      };
      // The rest of the playlist is still recorded below for a paused queue.
      let retriedById = false;
      try {
        await startChosen(index);
      } catch (error) {
        // MusicKit took the song details but could not start them: queue the
        // same songs by ID once, which makes it look them up first.
        if (!usedDetails || !request.current() || skipSerial() !== skips) {
          skipPast(error);
        } else {
          log(
            `Playback from song details failed; retrying by ID: ${errorMessage(error)}`,
          );
          usedDetails = false;
          retriedById = true;
          setPlaybackStatus("loading");
          // By ID MusicKit looks the songs up, so one it cannot resolve is
          // dropped (or retried by its library ID) as on the first setup.
          const retried = await withResolvableTracks(
            queue,
            async (entries) => {
              const queued = entries.map((entry) => entry.track);
              await sendQueue({
                ...queueOptionsForTracks(queued),
                startWith: providerStartWith(
                  queued,
                  keptStartIndex(entries, start),
                ),
              });
            },
            request.current,
          );
          const retriedStart = keptStartIndex(retried.entries, start);
          queue = retried.entries.map((entry) => entry.track);
          start = retriedStart;
          if (retried.skipped.length) {
            log(`Skipped ${retried.skipped.length} unavailable songs.`);
            if (request.current()) {
              setQueue(queue, start);
              const message = skippedMessage(retried.skipped.length);
              if (message) reportActionError(new Error(message));
            }
          }
          const reconciledRetry = reconcileRestrictedDrops(
            instance,
            queue,
            start,
          );
          queue = reconciledRetry.queue;
          start = reconciledRetry.start;
          restricted ||= reconciledRetry.restricted === true;
          if (request.current()) session.historyAnchor = queue[start];
          // Same -1 position as the first setup when the retried start was removed.
          const retriedIndex = reconciledRetry.moved
            ? providerStartIndex(instance, queue, start, true)
            : undefined;
          try {
            await startChosen(retriedIndex);
          } catch (again) {
            skipPast(again);
          }
        }
      }
      startSettled();
      step(retriedById ? "play() after ID retry" : "play()");
      const moved = skippedStart || skipSerial() !== skips;
      if (resumeSeconds > 0 && request.current() && !moved) {
        // A seek made while the queue was set up is the newer position.
        const seek = latestSeek();
        const target =
          seek.generation === seekAtStart ? resumeSeconds : seek.seconds;
        try {
          await seekToTime(instance, target);
          setPlaybackPosition(target, getState().playback.durationSeconds);
        } catch (error) {
          log(`Playback position not restored: ${errorMessage(error)}`);
        }
      }
      // Labels the chosen song's collection index on the queue MusicKit now
      // holds, after its own shuffle, so a duplicate names the copy playing.
      if (request.ownsList()) {
        let choice =
          keepsCollection || options.collection
            ? keptChoice >= 0
              ? keptChoice
              : startIndex
            : startIndex;
        if (restricted) {
          // MusicKit takes no explicit song under this restriction, so none is
          // kept for Shuffle or Previous either.
          const allowed = (track: Track): boolean => track.explicit !== true;
          choice -= session.collection
            .slice(0, Math.max(0, choice))
            .filter((track) => !allowed(track)).length;
          session.collection = session.collection.filter(allowed);
          session.startHistory = session.startHistory.filter(allowed);
        }
        syncMusicKitQueue(instance);
        const now = getState().playback;
        session.occurrences = labelOccurrences(
          session.collection,
          now.queue,
          now.queueIndex,
          [],
          choice,
        );
        before.cleared?.discard();
        session.beforePlay = undefined;
      }
      if (generation === session.restGeneration) {
        if (options.pagesPending !== undefined) {
          setPagesExpected(options.pagesPending);
        }
        setRest(rest, heldByProvider(instance, queue).at(-1));
        // The first batch is under the refill threshold; append the next
        // songs now rather than on MusicKit's next event.
        maybeRefillQueue(false, request.ownsList());
      }
      logWhenAudible(request, startedAt, steps);
      if (request.ownsList()) {
        if (replaces) await deps.listReplaced(before);
        else if (!options.sameList) deps.resumedAt(before);
      }
      // Identifies this Play's queue for later pages (`appendContinuation`);
      // undefined once a newer Play replaced it.
      return request.ownsList() && generation === session.restGeneration
        ? listToken
        : undefined;
    } catch (error) {
      // A superseded or signed-out play reports nothing.
      if (!request.current()) return undefined;
      if (failPlay(error) && generation === session.restGeneration) {
        if (options.pagesPending !== undefined) {
          setPagesExpected(options.pagesPending);
        }
        const shown = getState().playback.queue.filter(
          (track) => !track.autoplay,
        );
        setRest(rest, heldByProvider(instance, shown).at(-1));
        options.onListKept?.(listToken);
        // A queue MusicKit never took has nothing to add the rest to yet.
        if (taken) {
          maybeRefillQueue(false, true);
          if (replaces) await deps.listReplaced(before);
        }
      }
      throw error;
    } finally {
      releaseSave?.();
      releaseQueueEvents();
      startSettled();
      releaseQueueSetup();
      deps.setupDone();
    }
  };

  return { playTracks };
}
