import {
  friendlyPlaybackMessage,
  httpStatusOf,
  mapErrorToCode,
} from "../musickit/errors.ts";
import {
  changeToMediaAtIndex,
  holdProviderShuffleOff,
  isProviderShuffleHeldOff,
  queueDescriptorsForTracks,
  queueOptionsForTracks,
  preparePlaybackModesForPlay,
  readMusicKitQueue,
  readPlaybackModes,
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
  setQueueRest,
  setQueueSnapshot,
  subscribe,
} from "../state.ts";
import { errorMessage, safeErrorMessage } from "./controller-support.ts";
import { holdPlaybackSessionSave } from "./playback-session.ts";
import type { PlaybackContext } from "./playback.ts";
import { beginQueueSetup, waitForCleanClear } from "./queue-setup.ts";
import {
  findRestrictedDrops,
  restrictedSkipNotice,
} from "./restricted-drops.ts";
import { isUpdateRequired } from "../platform/min-version.ts";
import type { QueueContinuation } from "./queue-continuation.ts";

/** A Play that is not audible by then is not timed. */
const PLAY_TIMING_TIMEOUT_MS = 60_000;

/** First batches tried when every song in one is unavailable. */
const MAX_UNAVAILABLE_BATCHES = 4;
/** Pause before retrying a queue setup that failed on a song lookup. */
const SET_QUEUE_RETRY_DELAY_MS = 600;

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

/** Shared request tokens and failure reporting for every play path. */
export function createPlayRequests(context: PlaybackContext) {
  const { log, session, suspectSession } = context;
  const { requireMusic } = context;

  const reportPlayFailure = (label: string, error: unknown): void => {
    const message = safeErrorMessage(error);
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
      shuffleReady,
      mayStart: (): boolean =>
        intent === session.playIntent &&
        !isUpdateRequired() &&
        (pauses === session.pauseCount ||
          session.playPressedAt === session.pauseCount),
    };
  };

  /**
   * Starts audio only while the request may. A request paused during setup
   * stays paused, even if MusicKit started playing after its selection.
   */
  const startAudio = async (
    instance: MusicKit.MusicKitInstance,
    request: ReturnType<typeof beginPlayRequest>,
    shouldStart = true,
  ): Promise<void> => {
    if (request.mayStart() && shouldStart) {
      await instance.play();
      // A policy can arrive while MusicKit's asynchronous play call is still
      // settling; pause again after it resolves so it cannot win that race.
      if (isUpdateRequired()) instance.pause();
    } else if (request.current()) instance.pause();
  };

  return { beginPlayRequest, startAudio, reportPlayFailure };
}

export type PlayRequests = ReturnType<typeof createPlayRequests>;

/** The Play path: queue setup, the first batch, and the rest of a playlist. */
export function createPlayTracks(
  context: PlaybackContext,
  continuation: QueueContinuation,
  requests: PlayRequests,
) {
  const { requireMusic, log, session } = context;
  const { beginPlayRequest, startAudio, reportPlayFailure } = requests;
  const { clearContinuation, setRest, maybeRefillQueue } = continuation;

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
    const request = beginPlayRequest(instance);
    if (!request.shuffleReady) {
      const error = new Error("Shuffle could not be restored before playback.");
      reportPlayFailure("Play failed", error);
      throw error;
    }
    // Hold queue inserts while Clean checks catalog ratings, so an insertion
    // started after this Play can target the queue this Play will set.
    const releaseQueueSetup = beginQueueSetup(session);
    let tracks = requestedTracks;
    let startIndex = requestedStart;
    if (getState().settings.explicitContent === "clean") {
      let clean: Awaited<ReturnType<typeof resolveCleanTracks>>;
      try {
        clean = await resolveCleanTracks(instance, requestedTracks);
      } catch (error) {
        releaseQueueSetup();
        reportPlayFailure("Play failed", error);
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
        readPlaybackModes(instance).shuffleMode === "songs"
      ) {
        nextClean = 0;
      }
      if (nextClean < 0) {
        releaseQueueSetup();
        const error = new Error(
          "No verified clean songs are available from this selection.",
        );
        reportPlayFailure("Play failed", error);
        throw error;
      }
      startIndex = nextClean;
    }
    const shuffled = readPlaybackModes(instance).shuffleMode === "songs";
    const split = startWindow(tracks, startIndex, shuffled, options);
    let batch = split.batch;
    let rest = split.rest;
    const playbackBefore = getState().playback;
    // A parked queue is replaced by the first batch below. Keep everything a
    // failed Play must put back so the restore survives offline/5xx failures.
    const parked = playbackBefore.pendingRestore
      ? {
          restore: playbackBefore.pendingRestore,
          queue: [...playbackBefore.queue],
          queueIndex: playbackBefore.queueIndex,
          positionSeconds: playbackBefore.positionSeconds,
          durationSeconds: playbackBefore.durationSeconds,
          rest: [...session.queueRest],
          restAnchor: session.restAnchor,
        }
      : undefined;
    // The collection a failed Play puts back with the parked queue.
    const parkedCollection = {
      collection: session.collection,
      intact: session.collectionIntact,
      occurrences: session.occurrences,
    };
    const releaseSave = parked ? holdPlaybackSessionSave() : undefined;
    clearContinuation();
    const generation = session.restGeneration;
    const setProviderQueue = async (
      options: MusicKit.QueueOptions,
    ): Promise<void> => {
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
      await instance.setQueue(options);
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
    ): { queue: Track[]; start: number; moved: boolean } => {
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
          throw new Error(
            "MusicKit restricted this song. Check your Apple Music content settings.",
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
      return { queue, start, moved: chosenDropped };
    };
    if (rest.length) {
      log(
        `Queued ${batch.length} of ${tracks.length} songs; the rest load as the queue plays.`,
      );
    }
    clearPlaybackError();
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
      setQueue([...batch], batchStart);
      // A Play starts a new collection: the whole list in the order it came.
      session.collection = [...tracks];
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
              const startWith = keptStartIndex(entries, batchStart);
              const options = { ...queueOptionsForTracks(queued), startWith };
              // Song details skip MusicKit's lookup; IDs are the fallback.
              const detailed = queueDescriptorsForTracks(queued);
              if (detailed) {
                try {
                  await setProviderQueue({ ...detailed, startWith });
                  usedDetails = true;
                  return;
                } catch (error) {
                  // Named unavailable songs go to the skip logic as with IDs.
                  if (!request.current() || unresolvedIds(error)) throw error;
                  log(
                    `Queue setup with song details failed; using IDs: ${errorMessage(error)}`,
                  );
                }
              }
              usedDetails = false;
              try {
                await setProviderQueue(options);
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
                await setProviderQueue(options);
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
      const index = providerStartIndex(
        instance,
        queue,
        start,
        reconciled.moved,
      );
      if (index !== undefined && request.current()) {
        const selected = await changeToMediaAtIndex(instance, index);
        if (!selected) {
          throw new Error(
            "Selecting a song in the MusicKit queue is not available in this runtime.",
          );
        }
        step("select");
      }
      // The rest of the playlist is still recorded below for a paused queue.
      let retriedById = false;
      try {
        await startAudio(instance, request, options.startPaused !== true);
      } catch (error) {
        // MusicKit took the song details but could not start them: queue the
        // same songs by ID once, which makes it look them up first.
        if (!usedDetails || !request.current()) throw error;
        log(
          `Playback from song details failed; retrying by ID: ${errorMessage(error)}`,
        );
        usedDetails = false;
        retriedById = true;
        // By ID MusicKit looks the songs up, so one it cannot resolve is
        // dropped (or retried by its library ID) as on the first setup.
        const retried = await withResolvableTracks(
          queue,
          async (entries) => {
            await setProviderQueue({
              ...queueOptionsForTracks(entries.map((entry) => entry.track)),
              startWith: keptStartIndex(entries, start),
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
        if (request.current()) session.historyAnchor = queue[start];
        // Same -1 position as the first setup when the retried start was removed.
        const retriedIndex = reconciledRetry.moved
          ? providerStartIndex(instance, queue, start, true)
          : undefined;
        if (retriedIndex !== undefined && request.current()) {
          const selected = await changeToMediaAtIndex(instance, retriedIndex);
          if (!selected) {
            throw new Error(
              "Selecting a song in the MusicKit queue is not available in this runtime.",
            );
          }
          step("select");
        }
        await startAudio(instance, request, options.startPaused !== true);
      }
      step(retriedById ? "play() after ID retry" : "play()");
      // Labels the chosen song's collection index on the queue MusicKit now
      // holds, after its own shuffle, so a duplicate names the copy playing.
      if (request.current()) {
        syncMusicKitQueue(instance);
        const now = getState().playback;
        session.occurrences = labelOccurrences(
          session.collection,
          now.queue,
          now.queueIndex,
          [],
          startIndex,
        );
      }
      if (generation === session.restGeneration) {
        setRest(rest, queue.at(-1));
        // The first batch is under the refill threshold; append the next
        // songs now rather than on MusicKit's next event.
        maybeRefillQueue();
      }
      logWhenAudible(request, startedAt, steps);
      // Identifies this Play's queue for later pages (`appendContinuation`);
      // undefined once a newer Play replaced it.
      return request.current() && generation === session.restGeneration
        ? generation
        : undefined;
    } catch (error) {
      // A superseded or signed-out play reports nothing.
      if (!request.current()) return undefined;
      if (parked) {
        // The provider never accepted this Play. Put the parked queue back
        // with its index and position instead of leaving the first batch.
        setQueueSnapshot(parked.queue, parked.queueIndex, false);
        session.queueRest = parked.rest;
        session.restAnchor = parked.restAnchor;
        session.collection = parkedCollection.collection;
        session.collectionIntact = parkedCollection.intact;
        session.occurrences = parkedCollection.occurrences;
        setQueueRest(parked.rest.length);
        setPendingRestore(parked.restore);
        setPlaybackPosition(parked.positionSeconds, parked.durationSeconds);
        setPlaybackStatus("paused");
      }
      reportPlayFailure("Play failed", error);
      throw error;
    } finally {
      releaseSave?.();
      releaseQueueSetup();
    }
  };

  return { playTracks };
}
