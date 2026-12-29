import {
  assertResumed,
  assertSkipped,
  beginSeek,
  cancelPendingPause,
  changeToMediaAtIndex,
  endSeek,
  endShuffleLease,
  holdAutoplayOff,
  holdStopEchoes,
  isAutoplayHeld,
  playSpaced,
  queueOptionsForTracks,
  readPlaybackModes,
  recordTransportIntent,
  type NormalizedRepeatMode,
  type PlaybackModeCapabilities,
  seekToTime,
  settleSeek,
  setRepeatMode as setMusicRepeatMode,
  setAutoplayEnabled,
  SET_QUEUE_WAIT_MS,
  setProviderQueue,
  setShuffleMode as setMusicShuffleMode,
  settledWithin,
  setVolume as setMusicVolume,
  skipSerial,
  skipToNext,
  skipToPrevious,
  syncMusicKitQueue,
} from "../musickit/player.ts";
import { musicKitReasonOf, playbackErrorMark } from "../musickit/errors.ts";
import { isSameTrack, type Station, type Track } from "../domain/music.ts";
import {
  skippedMessage,
  withResolvableTracks,
} from "../musickit/unresolved.ts";
import {
  reportActionError,
  reportNotice,
} from "../components/action-errors.ts";
import { resolveCleanTracks } from "../musickit/catalog.ts";
import {
  MAX_QUEUE_LENGTH,
  lastUserIndex,
  nearestTrackIndex,
  shuffledCopy,
  withoutUpcomingAutoplay,
} from "./queue-window.ts";
import {
  editQueue,
  labelOccurrences,
  planClear,
  planMove,
  planRemove,
  planRestoreOrder,
  type QueueEditPlan,
  type QueueEditTier,
  type RestoreOrder,
  settleQueueEdits,
  shuffleOnAdds,
} from "../musickit/queue-edit.ts";
import {
  clearPlaybackError,
  DEFAULT_SETTINGS,
  getState,
  setCurrentTrack,
  setMuted,
  setPendingRestore,
  setPlaybackModes,
  setPlaybackPosition,
  setPlaybackStatus,
  setQueue,
  setQueueRest,
  setQueueSnapshot,
  setVolume,
  subscribe,
} from "../state.ts";
import {
  errorMessage,
  sameTrackIds,
  type ControllerContext,
} from "./controller-support.ts";
import {
  autoplayWanted,
  type BeforePlay,
  createPlayRequests,
  createPlayTracks,
  rememberBeforePlay,
  restoreBeforePlay,
} from "./playback-play.ts";
import { createQueueInsert } from "./playback-insert.ts";
import { createPlayHistory } from "./play-history.ts";
import { createQueueContinuation } from "./queue-continuation.ts";
import {
  addedQueuePositions,
  forgetAdded,
  forgetAddedEntry,
  pruneAdded,
  rememberAdded,
  waitingSongs,
  watchAddedSongs,
  type AddedSong,
} from "./queue-memory.ts";
import {
  beginQueueSetup,
  markQueuePlaced,
  stationShuffle,
  waitForCleanClear,
} from "./queue-setup.ts";
import { isUpdateRequired } from "../platform/min-version.ts";

/**
 * Mutable playback bookkeeping shared by the playback modules. One instance
 * exists per `createPlayback`; every module reads and writes these fields
 * through `PlaybackContext.session`, so no module keeps its own copy.
 */
export interface PlaybackSession {
  // Bumped by a newer play, sign-out, or authorization. A play it supersedes
  // must not write playback state or report errors.
  playIntent: number;
  // Bumped when another queue replaces this one; a row click does not.
  listIntent: number;
  // Bumped by a pause. A play still awaiting queue setup must not start audio.
  pauseCount: number;
  // Bumped when a Play starts replacing the provider queue. An insert started
  // during setup waits on `queueSetup`, then plans against the new queue, and
  // aborts if another setup claims the provider before its calls land.
  queueSetupGeneration: number;
  queueSetup: Promise<void> | undefined;
  // Settles once that Play's queue is in; queue commands wait only for this.
  queuePlaced: Promise<void> | undefined;
  // What the app showed before the Play being set up, to return to if it
  // fails, and how many plays have failed.
  beforePlay: BeforePlay | undefined;
  playFailures: number;
  // Provider calls of a Clean clear still running. A Play waits for them so
  // its older empty setQueue cannot land after the new Play's queue.
  cleanClear: Promise<void> | undefined;
  // `pauseCount` when the user last pressed play. A play pressed after the
  // latest pause is the user's last word, so setup may still start audio.
  playPressedAt: number;
  readonly pauseListeners: Set<() => void>;
  // Songs from a capped playlist not yet in the provider queue. A new
  // generation drops a pending refill for a queue that has been replaced.
  queueRest: Track[];
  restGeneration: number;
  // Last song this playlist added. If the queue no longer holds it, the
  // queue was replaced elsewhere and the rest must not be appended.
  restAnchor: Track | undefined;
  // Songs before the one a Play started at. MusicKit's queue begins at that
  // song, so Previous on it steps back through these instead. Valid while
  // the queue still starts with `historyAnchor`.
  startHistory: Track[];
  historyAnchor: Track | undefined;
  // With Repeat All, the whole collection in Play order (`startHistory`,
  // then the first pass), kept for each next pass of that Play.
  repeatCycle: Track[] | undefined;
  // The pass added on the last song: the song before it, the pass songs
  // confirmed in the queue so far, and the queue boundary of that arrival.
  repeatPass: { after: Track; songs: Track[]; from: number } | undefined;
  // The station the latest play started, so a handoff can restart it.
  station: Station | undefined;
  // Songs added with Play next or Play later that have not played yet.
  handAdded: AddedSong[];
  // Added songs a Play answered with Keep is still putting back.
  keptPending: Track[];
  // Whether the next Play that replaces the queue takes them along.
  keepWaiting: boolean;
  // The whole ordered list the latest Play started. It holds only while the
  // queue still has it as the user heard it: an edit clears `collectionIntact`.
  // `occurrences` gives each queue position's collection index (-1 if none).
  collection: Track[];
  collectionIntact: boolean;
  occurrences: number[];
  labeledQueue: readonly Track[] | undefined;
  // Shuffle toggles run one after another, each reading what the last left.
  shuffleChain: Promise<void>;
}

/** What the controller does for playback alone. */
export interface PlaybackHooks {
  /** Stops a live station, which cannot pause; Play starts it again. */
  releaseLiveStation?: () => void;
  /** Auto-skip for a start that failed; true when it moved on. */
  autoSkipStart?: (error: unknown) => boolean;
}

/** The controller context plus the one shared playback session. */
export type PlaybackContext = ControllerContext &
  PlaybackHooks & {
    readonly session: PlaybackSession;
  };

/** Previous restarts the song after this many seconds, as in Apple Music. */
const RESTART_THRESHOLD_SECONDS = 3;

/** Two MusicKit volume levels closer than this are the same level. */
const MUSIC_VOLUME_TOLERANCE = 0.001;
/** Levels this app wrote recently, kept for their volume echoes. */
const MAX_SENT_MUSIC_VOLUMES = 16;

const STATION_SHUFFLE_MESSAGE =
  "Shuffle isn't available while a station is playing.";
const STATION_REPEAT_MESSAGE =
  "Repeat isn't available while a station is playing.";
const STATION_CLEAR_MESSAGE =
  "Clear Playing Next isn't available while a station is playing.";
const AUTOPLAY_MODE_MESSAGE =
  "Shuffle and Repeat aren't available while an Autoplay song is playing.";
/** Bounded waits for shuffle presses that land while newer Plays replace setup. */
const MAX_SHUFFLE_SETUP_ROUNDS = 4;

/** Queue and transport commands over the MusicKit instance. */
export function createPlayback(context: ControllerContext & PlaybackHooks) {
  const { requireMusic, getMusic, log } = context;
  const session: PlaybackSession = {
    playIntent: 0,
    listIntent: 0,
    pauseCount: 0,
    playPressedAt: -1,
    pauseListeners: new Set<() => void>(),
    queueSetupGeneration: 0,
    queueSetup: undefined,
    queuePlaced: undefined,
    beforePlay: undefined,
    playFailures: 0,
    cleanClear: undefined,
    queueRest: [],
    restGeneration: 0,
    restAnchor: undefined,
    startHistory: [],
    historyAnchor: undefined,
    repeatCycle: undefined,
    repeatPass: undefined,
    station: undefined,
    handAdded: [],
    keptPending: [],
    keepWaiting: false,
    collection: [],
    collectionIntact: false,
    occurrences: [],
    labeledQueue: undefined,
    shuffleChain: Promise.resolve(),
  };
  const shared: PlaybackContext = { ...context, session };
  const subscriptions: Array<() => void> = [];
  const watch = (listener: () => void): void => {
    subscriptions.push(subscribe(listener));
  };
  subscriptions.push(watchAddedSongs(session));
  const history = createPlayHistory(session);
  subscriptions.push(history.dispose);
  // Whether the capabilities last written hid shuffle and repeat for a station.
  let stationModesWritten = false;

  // Each queue change re-labels the collection index of every queue position,
  // so a shuffle toggle reads the copy of a duplicate song that is playing.
  watch(() => {
    const { queue, queueIndex } = getState().playback;
    if (queue === session.labeledQueue) return;
    session.labeledQueue = queue;
    session.occurrences = session.collectionIntact
      ? labelOccurrences(
          session.collection,
          queue,
          queueIndex,
          session.occurrences,
        )
      : [];
  });

  // Account transitions reset the playback scope. A station from the previous
  // scope must not label a handoff's parked queue.
  watch(() => {
    const { auth } = getState();
    if (auth.pending === true || auth.status !== "authorized") {
      session.station = undefined;
    }
  });

  /** Levels written to MusicKit, so its volume events can be told apart. */
  const sentMusicVolumes: number[] = [];
  const rememberSentMusicVolume = (level: number): void => {
    sentMusicVolumes.push(level);
    if (sentMusicVolumes.length > MAX_SENT_MUSIC_VOLUMES)
      sentMusicVolumes.shift();
  };

  // The level the speaker button brings back from 0. `settings.volume` changes
  // only once a slider drag settles, so the steps of a drag are not kept.
  let lastAudibleVolume = DEFAULT_SETTINGS.volume;
  watch(() => {
    const { volume } = getState().settings;
    if (volume > 0) lastAudibleVolume = volume;
  });

  /** Sets the unmuted level. Any explicit volume change also unmutes. */
  const applyPlaybackVolume = (volume: number): number => {
    const safeVolume = Number.isFinite(volume)
      ? Math.max(0, Math.min(1, volume))
      : DEFAULT_SETTINGS.volume;
    if (getState().playback.muted) setMuted(false);
    setVolume(safeVolume);
    const music = getMusic();
    if (music) {
      rememberSentMusicVolume(safeVolume);
      setMusicVolume(music, safeVolume);
    }
    return safeVolume;
  };

  /**
   * Mirrors a volume MusicKit reports on its own, such as one changed from
   * another app. A level this app just wrote is an echo and is ignored, and
   * the audio is never written here, so the change cannot loop. Returns true
   * when `playback.volume` changed, so the caller can persist it.
   */
  const reflectMusicVolume = (volume: number): boolean => {
    if (!Number.isFinite(volume)) return false;
    const level = Math.max(0, Math.min(1, volume));
    const echoIndex = sentMusicVolumes.findIndex(
      (sent) => Math.abs(sent - level) <= MUSIC_VOLUME_TOLERANCE,
    );
    if (echoIndex !== -1) {
      sentMusicVolumes.splice(0, echoIndex + 1);
      return false;
    }
    const { muted, volume: audible } = getState().playback;
    const heard = muted ? 0 : audible;
    if (Math.abs(heard - level) <= MUSIC_VOLUME_TOLERANCE) return false;
    if (muted) setMuted(false);
    setVolume(level);
    return true;
  };

  const editQueueLogged = async (
    label: string,
    instance: MusicKit.MusicKitInstance,
    plan: (
      queue: readonly Track[],
      current: number,
    ) => QueueEditPlan | undefined,
  ): Promise<QueueEditTier> => {
    const playIntent = session.playIntent;
    const isCurrent = (): boolean => session.playIntent === playIntent;
    try {
      if (!isCurrent()) return "noop";
      // A restored queue has no MusicKit queue until Play; edit the snapshot.
      if (getState().playback.pendingRestore) {
        const { queue, queueIndex } = getState().playback;
        const edit = plan(queue, queueIndex);
        if (!edit) return "noop";
        setQueue(edit.next, queueIndex);
        // Nothing is playing yet, so no audio restarts.
        return "native";
      }
      // A rebuild drops unplayable songs; say so like the other play paths.
      return await editQueue(
        instance,
        plan,
        (count) => {
          if (!isCurrent()) return;
          log(`Skipped ${count} unavailable songs.`);
          const message = skippedMessage(count);
          if (message) reportActionError(new Error(message));
        },
        isCurrent,
      );
    } catch (error) {
      if (!isCurrent()) return "noop";
      log(`${label}: ${errorMessage(error)}`);
      throw error;
    }
  };

  /**
   * A station plays without MusicKit shuffle or repeat, so both stay hidden
   * while one plays. Songs bring the runtime's capabilities back.
   */
  const stationCapabilities = (
    capabilities: PlaybackModeCapabilities,
  ): PlaybackModeCapabilities =>
    session.station === undefined
      ? capabilities
      : { ...capabilities, shuffle: false, repeat: false };

  const syncPlaybackModes = (instance: MusicKit.MusicKitInstance): void => {
    const modes = readPlaybackModes(instance);
    const playing = session.station !== undefined;
    stationModesWritten = playing;
    setPlaybackModes({
      shuffleMode: modes.shuffleMode,
      repeatMode: modes.repeatMode,
      modeCapabilities: stationCapabilities(modes.capabilities),
      stationPlaying: playing,
    });
  };

  // A play that starts or ends a station changes `session.station` without a
  // MusicKit mode event. The next state write re-reads the capabilities and
  // the station flag the UI reads.
  watch(() => {
    const playing = session.station !== undefined;
    if (playing === stationModesWritten) return;
    const music = getMusic();
    if (music) {
      syncPlaybackModes(music);
      return;
    }
    stationModesWritten = playing;
    setPlaybackModes({ stationPlaying: playing });
  });

  /** True while the song at the queue position is one MusicKit added on its own. */
  const autoplayPlaying = (): boolean => {
    const { queue, queueIndex } = getState().playback;
    return queue[queueIndex]?.autoplay === true;
  };

  /** Writes a repeat mode; throws when the runtime cannot change it. */
  const applyRepeatMode = (
    instance: MusicKit.MusicKitInstance,
    mode: NormalizedRepeatMode,
  ): void => {
    if (session.station !== undefined) throw new Error(STATION_REPEAT_MESSAGE);
    if (autoplayPlaying()) throw new Error(AUTOPLAY_MODE_MESSAGE);
    const current = readPlaybackModes(instance);
    if (!current.capabilities.repeat) {
      throw new Error("Repeat is not available right now.");
    }
    if (!setMusicRepeatMode(instance, mode)) {
      setPlaybackModes({
        modeCapabilities: stationCapabilities({
          ...current.capabilities,
          repeat: false,
        }),
      });
      throw new Error("Repeat could not be changed right now.");
    }
    syncPlaybackModes(instance);
  };

  /** Writes shuffle to MusicKit and syncs the modes; throws when unsupported. */
  const setShuffleModeNow = async (mode: "off" | "songs"): Promise<void> => {
    const instance = requireMusic();
    if (!setMusicShuffleMode(instance, mode === "songs")) {
      const modes = readPlaybackModes(instance);
      setPlaybackModes({
        modeCapabilities: stationCapabilities({
          ...modes.capabilities,
          shuffle: false,
        }),
      });
      throw new Error("Shuffle is not available right now.");
    }
    stationShuffle.delete(instance);
    syncPlaybackModes(instance);
  };

  const requests = createPlayRequests(shared);
  const { beginPlayRequest, startAudio, reportPlayFailure, silence } = requests;

  const cancelPendingPlayback = (): void => {
    const instance = getMusic();
    if (instance) cancelPendingPause(instance);
    session.playIntent += 1;
    session.listIntent += 1;
    session.beforePlay = undefined;
  };

  const pausePlayback = (): void => {
    session.pauseCount += 1;
    if (getState().playback.status === "loading") setPlaybackStatus("paused");
    for (const listener of session.pauseListeners) listener();
  };

  /** Cancels a transport continuation if policy changed while it awaited. */
  const pauseIfUpdateRequired = (): boolean => {
    if (!isUpdateRequired()) return false;
    recordTransportIntent(false);
    pausePlayback();
    const instance = getMusic();
    if (instance) silence(instance);
    return true;
  };

  /** Shows the failed song, then lets auto-skip move past it. */
  const skipStart = (error: unknown): boolean => {
    if (!musicKitReasonOf(error)) return false;
    const instance = getMusic();
    if (instance) syncMusicKitQueue(instance);
    return context.autoSkipStart?.(error) === true;
  };

  // Continuation refills go through `insert`, which is declared below; the
  // lookup happens only when a refill runs, after both exist.
  const continuation = createQueueContinuation(shared, {
    insertTracks: (method, tracks, options) =>
      insert.insertTracks(method, tracks, options),
  });
  const { clearContinuation, maybeRefillQueue, appendContinuation, setRest } =
    continuation;
  /**
   * A new queue or station took over: the old one's songs join History, and
   * the songs added to it are put back after the first song, or forgotten.
   */
  const listReplaced = async (
    before: BeforePlay,
    station = false,
  ): Promise<void> => {
    history.replaced();
    session.handAdded = [];
    const songs = session.keepWaiting && !station ? before.waiting : [];
    if (songs.length === 0) return;
    // Holds the songs not yet put back, for a Play that starts meanwhile.
    let pending = songs;
    session.keptPending = pending;
    // A newer Play takes those over.
    const intent = session.playIntent;
    const isCurrent = (): boolean => session.playIntent === intent;
    try {
      // One insert is limited. Each lands after the current song, so the last
      // part goes in first.
      for (
        let end = songs.length;
        end > 0 && isCurrent();
        end -= MAX_QUEUE_LENGTH
      ) {
        const start = Math.max(0, end - MAX_QUEUE_LENGTH);
        const settle = (): void => {
          if (session.keptPending !== pending) return;
          pending = songs.slice(0, start);
          session.keptPending = pending;
        };
        await insertTracks("playNext", songs.slice(start, end), {
          duringSetup: true,
          isCurrent,
          added: (kept) => {
            settle();
            rememberAdded(session, kept, "next");
          },
        });
        // A part Clean left nothing of is not waiting either.
        if (isCurrent()) settle();
      }
    } catch (error) {
      // The new choice keeps playing.
      log(`Adding the queued songs again failed: ${errorMessage(error)}`);
      reportActionError(new Error("Your queued songs couldn't be added."));
    } finally {
      if (session.keptPending === pending) session.keptPending = [];
    }
  };

  const { playTracks: startTracks } = createPlayTracks(
    shared,
    continuation,
    requests,
    {
      syncModes: syncPlaybackModes,
      listReplaced,
      // The queue watch is held during setup, so a parked queue that started
      // on another song forgets it here.
      resumedAt: (before) => {
        const { queue, queueIndex } = getState().playback;
        const song = queue[queueIndex];
        if (song && !isSameTrack(song, before.queue[before.queueIndex])) {
          forgetAdded(session, song);
        }
      },
      setupDone: history.record,
      syncAutoplay: (instance) => void syncEffectiveAutoplay(instance),
      skipStart,
    },
  );
  // This is the shared entry point for collection, restore, retry, and queue
  // navigation plays, so one gate covers every path into MusicKit setQueue.
  const playTracks: typeof startTracks = (...args) =>
    isUpdateRequired() ? Promise.resolve(undefined) : startTracks(...args);
  const insert = createQueueInsert(shared, {
    playTracks,
    playLast: continuation.playLast,
    waitLast: continuation.waitLast,
  });
  const { insertTracks } = insert;

  // A handed-off queue already holds the songs that were still waiting, so
  // they are no longer counted or added.
  let handedOff = false;
  watch(() => {
    const released = getState().playback.pendingRestore?.released === true;
    const parkedNow = released && !handedOff;
    handedOff = released;
    if (parkedNow) clearContinuation({ keepPages: true });
  });

  /**
   * Queue commands wait for a Play still being set up, so they act on the queue
   * the user will hear. False when that Play failed or a newer one replaced it.
   */
  const afterPlaySetup = async (): Promise<boolean> => {
    const generation = session.queueSetupGeneration;
    const failures = session.playFailures;
    while (session.queuePlaced) {
      const placed = session.queuePlaced;
      await settledWithin(placed, SET_QUEUE_WAIT_MS);
      // MusicKit never answered, so there is no queue to act on.
      if (session.queuePlaced === placed) return false;
    }
    // The Play's first refill starts with its setup, and goes in first.
    await continuation.settleRefills();
    return (
      session.queueSetupGeneration === generation &&
      session.playFailures === failures &&
      getState().playback.queue.length > 0
    );
  };

  /** A queue change that cannot be mapped ends the collection it was built from. */
  const breakCollection = (): void => {
    session.collectionIntact = false;
  };

  /** True when the queue still holds the whole collection and can be reordered. */
  const collectionUsable = (): boolean =>
    session.collectionIntact &&
    session.collection.length > 0 &&
    session.station === undefined &&
    !getState().playback.pendingRestore;

  /**
   * Drops removed collection occurrences and relabels the current queue.
   * `priorLabels` are the old occurrence labels of the rows that remain, in
   * their current order.
   */
  const removeCollectionOccurrences = (
    removed: ReadonlySet<number>,
    priorLabels: readonly number[],
  ): void => {
    if (removed.size === 0 || !session.collectionIntact) return;
    const oldCollection = session.collection;
    const remap = new Map<number, number>();
    const nextCollection: Track[] = [];
    oldCollection.forEach((track, occurrence) => {
      if (removed.has(occurrence)) return;
      remap.set(occurrence, nextCollection.length);
      nextCollection.push(track);
    });
    if (nextCollection.length === oldCollection.length) return;
    session.collection = nextCollection;
    const { queue, queueIndex } = getState().playback;
    const previous = priorLabels.map((label) =>
      label >= 0 ? (remap.get(label) ?? -1) : -1,
    );
    session.occurrences = labelOccurrences(
      session.collection,
      queue,
      queueIndex,
      previous,
    );
  };

  /** Collection occurrences Clear Playing Next removes from the list. */
  const collectionOccurrencesClearedBy = (
    queue: readonly Track[],
    current: number,
  ): Set<number> => {
    const removed = new Set<number>();
    if (!session.collectionIntact || session.collection.length === 0) {
      return removed;
    }
    const kept = new Set<number>();
    for (
      let position = 0;
      position <= current && position < queue.length;
      position += 1
    ) {
      const label = session.occurrences[position];
      if (label !== undefined && label >= 0) kept.add(label);
    }
    for (const track of session.startHistory) {
      const at = session.collection.findIndex(
        (candidate, occurrence) =>
          !kept.has(occurrence) && isSameTrack(candidate, track),
      );
      if (at >= 0) kept.add(at);
    }
    session.collection.forEach((_, occurrence) => {
      if (!kept.has(occurrence)) removed.add(occurrence);
    });
    return removed;
  };

  /** The last song the user queued: the song the rest is appended after. */
  const lastUserSong = (queue: readonly Track[]): Track | undefined =>
    queue[lastUserIndex(queue)];

  /**
   * Shuffle on for an intact collection. The songs of the list not in the
   * queue join the shuffle, so the songs before the one playing come back, as
   * in Apple Music. Up to MAX_QUEUE_LENGTH they join the queue at once; a
   * longer list refills from the rest in random order.
   */
  const shuffleOnCollection = async (
    instance: MusicKit.MusicKitInstance,
  ): Promise<void> => {
    const intent = session.playIntent;
    if (!readPlaybackModes(instance).capabilities.shuffle) {
      return setShuffleModeNow("songs");
    }
    await settleQueueEdits(instance);
    await continuation.settleRefills();
    if (!collectionUsable()) return setShuffleModeNow("songs");
    const { queue, queueIndex } = getState().playback;
    const playing = session.occurrences[queueIndex] ?? -1;
    const adds = shuffleOnAdds(
      session.collection,
      playing,
      queue.filter((track) => !track.autoplay),
      session.queueRest,
    );
    if (!adds) {
      // The playing song cannot be placed in the collection. Shuffle then
      // covers the queue alone, as it did before the collection was tracked.
      breakCollection();
      return setShuffleModeNow("songs");
    }
    const rest = [...session.queueRest];
    const anchor = session.restAnchor ?? lastUserSong(queue);
    const listLength = session.collection.length;
    setRest([]);
    let inserted = false;
    let bigList = false;
    let superseded = false;
    await continuation.holdRefills(async () => {
      try {
        if (listLength <= MAX_QUEUE_LENGTH) {
          if (adds.length > 0) {
            // Before the shuffle, so MusicKit shuffles the whole list at once.
            await insert.insertTracks("playLater", adds, { quiet: true });
            inserted = true;
          }
          superseded = session.playIntent !== intent;
          await setShuffleModeNow("songs");
        } else {
          await setShuffleModeNow("songs");
          setRest(shuffledCopy(adds), anchor);
          bigList = true;
        }
      } catch (error) {
        if (!inserted && !superseded) setRest(rest, anchor);
        breakCollection();
        throw error;
      }
    });
    if (superseded) return;
    session.startHistory = [];
    session.historyAnchor = undefined;
    if (!syncMusicKitQueue(instance)) breakCollection();
    const now = getState().playback;
    session.occurrences = labelOccurrences(
      session.collection,
      now.queue,
      now.queueIndex,
      session.occurrences,
      playing,
    );
    // A longer list refills at once. Without it, the queue's in-order songs
    // hold the first refill back for about 65 song ends, and the songs from
    // before the start cannot come up sooner.
    maybeRefillQueue(bigList);
    if (bigList) await continuation.settleRefills();
  };

  /**
   * Shuffle off for an intact collection. The queue goes back to collection
   * order from the playing song, with autoplay songs last. Songs that are not
   * in the provider queue go to the rest, and songs before the run go to the
   * Previous history. The playing copy is the recorded collection index, not
   * MusicKit's position, which a duplicate ID can leave on the wrong copy.
   */
  const shuffleOffCollection = async (
    instance: MusicKit.MusicKitInstance,
  ): Promise<void> => {
    const intent = session.playIntent;
    if (!collectionUsable()) return setShuffleModeNow("off");
    const before = getState().playback;
    // Read before the write: MusicKit's unshuffle can drop a copy of a
    // duplicate ID or leave it on the wrong copy, so the queue it leaves is
    // not the true membership, and the recorded occurrence is the true one.
    const playingBefore = session.occurrences[before.queueIndex] ?? -1;
    const playingTrack = before.queue[before.queueIndex];
    // Songs before a resumed Play's start are in Arlet's history, not in
    // MusicKit's queue, and are still part of the run.
    const history =
      before.queue[0] !== undefined &&
      isSameTrack(before.queue[0], session.historyAnchor)
        ? session.startHistory
        : [];
    const queuedBefore = [
      ...history,
      ...before.queue.filter((track) => !track.autoplay),
    ];
    const restBefore = [...session.queueRest];
    if (playingBefore < 0) {
      breakCollection();
      return setShuffleModeNow("off");
    }
    const collection = session.collection;
    try {
      // The explicit off reaches the provider at once: a held or stale edit
      // must not hold it back. The queue is restored once pending work settles.
      await setShuffleModeNow("off");
      await settleQueueEdits(instance);
      await continuation.settleRefills();
    } catch (error) {
      breakCollection();
      throw error;
    }
    if (session.playIntent !== intent || !collectionUsable()) return;
    // A refill during the wait moved songs from the front of the rest into
    // the queue. Anything else that changed the rest leaves no usable order.
    const consumed = restBefore.length - session.queueRest.length;
    const restIntact =
      consumed >= 0 &&
      session.queueRest.every(
        (track, index) => track === restBefore[consumed + index],
      );
    if (!restIntact) {
      breakCollection();
      return;
    }
    // The song may have ended during the wait. The now-playing song tells,
    // not the queue position, which MusicKit's unshuffle can leave wrong.
    const settled = getState().playback;
    const songChanged =
      settled.current !== undefined &&
      !isSameTrack(settled.current, before.current ?? playingTrack);
    const playing = songChanged
      ? (session.occurrences[settled.queueIndex] ?? -1)
      : playingBefore;
    if (playing < 0) {
      breakCollection();
      return;
    }
    const queued = [...queuedBefore, ...restBefore.slice(0, consumed)];
    const autoplay = settled.queue.filter((track) => track.autoplay === true);
    const rest = [...session.queueRest];
    const anchor = session.restAnchor;
    // Set by the plan, which runs against the provider queue as it reads
    // after the shuffle went off.
    const result: { order?: RestoreOrder } = {};
    await continuation.holdRefills(async () => {
      try {
        setRest([]);
        await editQueueLogged(
          "Queue restore failed",
          instance,
          (queue, current) => {
            const restored = planRestoreOrder({
              collection,
              playing,
              queued,
              rest,
              autoplay,
              provider: queue,
              providerIndex: current,
            });
            result.order = restored?.order;
            return restored?.plan;
          },
        );
        if (session.playIntent !== intent) return;
        const applied = result.order;
        if (!applied) {
          breakCollection();
          return;
        }
        const now = getState().playback;
        session.startHistory = applied.startHistory;
        session.historyAnchor = now.queue[0];
        session.repeatPass = undefined;
        session.occurrences = labelOccurrences(
          collection,
          now.queue,
          now.queueIndex,
          applied.occurrences,
          playing,
        );
        setRest(applied.rest, lastUserSong(now.queue));
      } catch (error) {
        if (session.playIntent === intent) setRest(rest, anchor);
        breakCollection();
        throw error;
      }
    });
    maybeRefillQueue();
  };

  /**
   * A parked queue resumes in its saved order, so a shuffle toggle reorders it:
   * on, the playing song leads the others; off, a handed-off queue goes back to
   * its collection's order.
   */
  const shuffleParkedQueue = async (mode: "off" | "songs"): Promise<void> => {
    const { queue, queueIndex, pendingRestore } = getState().playback;
    const labels = session.occurrences;
    await setShuffleModeNow(mode);
    const current = queue[queueIndex];
    if (!current) return;
    if (mode === "songs") {
      const others = queue
        .map((track, position) => ({ track, label: labels[position] ?? -1 }))
        .filter(
          (entry, position) => position !== queueIndex && !entry.track.autoplay,
        );
      const next = [
        { track: current, label: labels[queueIndex] ?? -1 },
        ...shuffledCopy(others),
      ];
      session.occurrences = next.map((entry) => entry.label);
      setQueueSnapshot(
        next.map((entry) => entry.track),
        0,
        false,
      );
      return;
    }
    const playing = labels[queueIndex] ?? -1;
    if (!pendingRestore?.released || !session.collectionIntact || playing < 0) {
      return;
    }
    // The collection also holds the pages that arrived while parked.
    clearContinuation({ keepPages: true });
    session.occurrences = session.collection.map((_, position) => position);
    setQueueSnapshot([...session.collection], playing, false);
  };

  /** One shuffle toggle, with the collection kept when it can be. */
  const toggleShuffle = async (mode: "off" | "songs"): Promise<void> => {
    const instance = requireMusic();
    const unchanged = readPlaybackModes(instance).shuffleMode === mode;
    const { pendingRestore } = getState().playback;
    if (!unchanged && pendingRestore && !pendingRestore.station) {
      return shuffleParkedQueue(mode);
    }
    if (!collectionUsable() || unchanged) return setShuffleModeNow(mode);
    if (mode === "songs") return shuffleOnCollection(instance);
    return shuffleOffCollection(instance);
  };

  /** The rest still to be added, but only while it belongs to `queue`. */
  const currentRest = (queue: Track[]): Track[] =>
    session.queueRest.length > 0 &&
    queue.some((track) => isSameTrack(track, session.restAnchor))
      ? session.queueRest
      : [];

  const seek = async (seconds: number): Promise<void> => {
    if (!Number.isFinite(seconds)) return;
    const safeSeconds = Math.max(0, seconds);
    const { pendingRestore, durationSeconds } = getState().playback;
    // A parked station restarts on Play, so it has no position to move to.
    if (pendingRestore?.station) return;
    if (pendingRestore) {
      // Nothing is loaded yet; resume starts from the new position, within
      // the song when its length is known.
      const resumeSeconds =
        Number.isFinite(durationSeconds) && durationSeconds > 0
          ? Math.min(safeSeconds, durationSeconds)
          : safeSeconds;
      setPendingRestore({ ...pendingRestore, positionSeconds: resumeSeconds });
      setPlaybackPosition(resumeSeconds, durationSeconds);
      return;
    }
    // Show the target at once; stale ticks are held until the seek lands.
    const previousSeconds = getState().playback.positionSeconds;
    const generation = beginSeek(safeSeconds);
    setPlaybackPosition(safeSeconds, durationSeconds);
    try {
      await seekToTime(requireMusic(), safeSeconds);
      // Paused playback may not tick, so confirm the position here unless
      // a newer seek or a song change took over.
      if (settleSeek(generation)) {
        setPlaybackPosition(safeSeconds, getState().playback.durationSeconds);
      }
    } catch (error) {
      if (endSeek(generation)) {
        setPlaybackPosition(
          previousSeconds,
          getState().playback.durationSeconds,
        );
      }
      log(`Seek failed: ${errorMessage(error)}`);
      throw error;
    }
  };

  const fullQueueSnapshot = (): { tracks: Track[]; index: number } => {
    const { queue, queueIndex, pendingRestore } = getState().playback;
    const upcoming = withoutUpcomingAutoplay(queue, queueIndex);
    if (pendingRestore) return { tracks: upcoming, index: queueIndex };
    const history =
      queue[0] !== undefined && isSameTrack(queue[0], session.historyAnchor)
        ? session.startHistory
        : [];
    return {
      tracks: [...history, ...upcoming, ...currentRest(queue)],
      index: history.length + queueIndex,
    };
  };

  let cleanQueueWork: Promise<void> | undefined;
  let cleanQueueRetryPending = false;
  let cleanResumeIntent: { playIntent: number; pauseCount: number } | undefined;
  const syncEffectiveAutoplay = (
    instance: MusicKit.MusicKitInstance | null,
  ): boolean => {
    if (!instance) return true;
    const settings = getState().settings;
    const enabled =
      settings.explicitContent === "clean" ? false : settings.autoplay;
    const actual = instance.autoplayEnabled;
    if (actual === enabled || (enabled === false && actual !== true)) {
      return true;
    }
    // A queue replacement holds it off and turns it back on itself.
    if (enabled && isAutoplayHeld(instance)) return true;
    if (!setAutoplayEnabled(instance, enabled)) {
      log(
        settings.explicitContent === "clean"
          ? "MusicKit autoplay could not be disabled for Clean playback."
          : "MusicKit autoplay preference could not be restored.",
      );
      return false;
    }
    return true;
  };
  const pauseForCleanVerification = (
    instance: MusicKit.MusicKitInstance | null,
  ): void => {
    const playback = getState().playback;
    if (
      (playback.status !== "playing" && playback.status !== "loading") ||
      !instance ||
      getState().settings.explicitContent !== "clean"
    ) {
      return;
    }
    cleanResumeIntent =
      playback.status === "playing"
        ? {
            playIntent: session.playIntent,
            pauseCount: session.pauseCount,
          }
        : undefined;
    void Promise.resolve(instance.pause()).catch((error: unknown) => {
      log(`Pausing for Clean verification failed: ${errorMessage(error)}`);
    });
    setPlaybackStatus("paused");
  };
  const shouldResumeAfterCleanVerification = (): boolean =>
    cleanResumeIntent?.playIntent === session.playIntent &&
    cleanResumeIntent.pauseCount === session.pauseCount;
  const clearForNoCleanTrack = async (
    instance: MusicKit.MusicKitInstance | null,
  ): Promise<boolean> => {
    const intent = session.playIntent;
    const isCurrent = (): boolean => session.playIntent === intent;
    const providerClear = (async (): Promise<void> => {
      try {
        await instance?.stop();
        if (!isCurrent() || !instance) return;
        await setProviderQueue(instance, { songs: [] }, () => {
          if (!isCurrent()) {
            throw new Error("Queue request is no longer current.");
          }
        });
      } catch (error) {
        if (isCurrent()) {
          log(`Clearing a Clean-filtered queue failed: ${errorMessage(error)}`);
        }
      }
    })();
    session.cleanClear = providerClear;
    try {
      await providerClear;
    } finally {
      if (session.cleanClear === providerClear) session.cleanClear = undefined;
    }
    if (!isCurrent()) {
      cleanQueueRetryPending = true;
      return false;
    }
    clearContinuation();
    setRest([]);
    session.station = undefined;
    session.collection = [];
    session.collectionIntact = false;
    session.occurrences = [];
    session.startHistory = [];
    session.historyAnchor = undefined;
    cleanResumeIntent = undefined;
    setQueue([]);
    setCurrentTrack(undefined);
    setPendingRestore(undefined);
    setPlaybackStatus("paused");
    return true;
  };

  const enforceCleanQueue = (): Promise<void> => {
    if (cleanQueueWork) return cleanQueueWork;
    const enforce = async (): Promise<void> => {
      if (getState().settings.explicitContent !== "clean") return;
      const instance = getMusic();
      if (session.station !== undefined) {
        if (await clearForNoCleanTrack(instance)) {
          reportNotice(
            "Clean stopped station playback because its songs cannot be verified.",
          );
        }
        return;
      }
      while (session.queueSetup) {
        await session.queueSetup;
        if (getState().settings.explicitContent !== "clean") return;
      }
      await continuation.settleRefills();
      if (
        !syncEffectiveAutoplay(instance) &&
        instance?.autoplayEnabled === true
      ) {
        if (await clearForNoCleanTrack(instance)) {
          reportNotice(
            "Clean stopped playback because Autoplay could not be turned off.",
          );
        }
        return;
      }
      const before = getState().playback;
      if (before.queue.length === 0) {
        if (before.current && before.current.explicit !== false) {
          if (await clearForNoCleanTrack(instance)) {
            reportNotice(
              "Clean stopped playback because the current song has no verified clean rating.",
            );
          }
        }
        return;
      }
      const full = fullQueueSnapshot();
      if (!instance) return;
      const intent = session.playIntent;
      const result = await resolveCleanTracks(instance, full.tracks);
      if (getState().settings.explicitContent !== "clean") return;
      const afterLookup = getState().playback;
      if (
        session.playIntent !== intent ||
        afterLookup.queue !== before.queue ||
        afterLookup.queueIndex !== before.queueIndex ||
        afterLookup.pendingRestore !== before.pendingRestore ||
        afterLookup.status !== before.status
      ) {
        cleanQueueRetryPending = true;
        return;
      }
      if (result.lookupFailures > 0) {
        log(
          `Clean could not verify ${result.lookupFailures} catalog song lookup${result.lookupFailures === 1 ? "" : "s"}.`,
        );
      }
      if (result.skipped.length > 0) {
        const count = result.skipped.length;
        reportNotice(
          `Clean skipped ${count} song${count === 1 ? "" : "s"} without a verified clean rating.`,
        );
      }
      const startIndex = result.originalIndices.findIndex(
        (index) => index >= full.index,
      );
      const resumePlayback =
        before.status === "playing" || shouldResumeAfterCleanVerification();
      if (startIndex < 0 || result.tracks.length === 0) {
        if (await clearForNoCleanTrack(instance)) {
          if (result.skipped.length === 0) {
            reportNotice(
              "Clean stopped playback because no remaining song has a verified clean rating.",
            );
          }
        }
        return;
      }
      const alreadyVerified =
        result.tracks.length === full.tracks.length &&
        full.tracks.every(
          (track, index) =>
            track.explicit === false && result.tracks[index]?.id === track.id,
        );
      if (alreadyVerified) return;

      // Keep the collection's own order (not the queue's heard order) and drop
      // only the occurrences Clean skipped.
      let filteredCollection: Track[] | undefined;
      if (session.collectionIntact && session.collection.length > 0) {
        const labels = labelOccurrences(
          session.collection,
          full.tracks,
          full.index,
          session.occurrences,
          session.occurrences[before.queueIndex],
        );
        const keptFull = new Set(result.originalIndices);
        const skippedOccurrences = new Set<number>();
        const replacement = new Map<number, Track>();
        result.tracks.forEach((clean, position) => {
          const original = result.originalIndices[position];
          if (original === undefined) return;
          const occurrence = labels[original];
          if (occurrence !== undefined && occurrence >= 0) {
            replacement.set(occurrence, clean);
          }
        });
        full.tracks.forEach((_, position) => {
          const occurrence = labels[position];
          if (
            occurrence !== undefined &&
            occurrence >= 0 &&
            !keptFull.has(position)
          ) {
            skippedOccurrences.add(occurrence);
          }
        });
        const filtered = session.collection
          .map((track, occurrence) => replacement.get(occurrence) ?? track)
          .filter((_, occurrence) => !skippedOccurrences.has(occurrence));
        if (filtered.length > 0) filteredCollection = filtered;
      }

      const currentSurvived = result.originalIndices[startIndex] === full.index;
      if (before.pendingRestore) {
        setQueueSnapshot(result.tracks, startIndex, false);
        session.queueRest = [];
        session.restAnchor = undefined;
        setQueueRest(0);
        session.collection = filteredCollection
          ? [...filteredCollection]
          : [...result.tracks];
        session.collectionIntact = true;
        session.occurrences = filteredCollection
          ? labelOccurrences(filteredCollection, result.tracks, startIndex, [])
          : [];
        session.startHistory = [];
        session.historyAnchor = undefined;
        if (!currentSurvived) {
          const replacement = result.tracks[startIndex];
          setPlaybackPosition(0, (replacement?.durationMs ?? 0) / 1000);
          setPendingRestore({
            ...before.pendingRestore,
            positionSeconds: 0,
          });
        }
        return;
      }
      const hasUpcomingAutoplay = before.queue.some(
        (track, index) => index > before.queueIndex && track.autoplay,
      );
      if (result.skipped.length > 0 || hasUpcomingAutoplay) {
        await playTracks(result.tracks, startIndex, undefined, {
          keepOrder: true,
          startPaused: !resumePlayback,
          sameList: true,
          resumeSeconds: currentSurvived
            ? getState().playback.positionSeconds
            : 0,
          ...(filteredCollection ? { collection: filteredCollection } : {}),
        });
        cleanResumeIntent = undefined;
        return;
      }

      // Rating lookups may prove an unchanged queue clean. Keep the provider
      // playing and replace only the local copies with the verified ratings.
      const userQueue = withoutUpcomingAutoplay(
        before.queue,
        before.queueIndex,
      );
      const currentHistory =
        full.tracks.length -
        userQueue.length -
        currentRest(before.queue).length;
      let fullPosition = currentHistory;
      const verifiedQueue = before.queue.map((track, index) => {
        if (index > before.queueIndex && track.autoplay) return track;
        return result.tracks[fullPosition++] ?? track;
      });
      session.startHistory = result.tracks.slice(0, currentHistory);
      session.queueRest = result.tracks.slice(fullPosition);
      session.restAnchor =
        session.queueRest.length > 0
          ? result.tracks[fullPosition - 1]
          : undefined;
      setQueueRest(session.queueRest.length);
      session.collection = filteredCollection
        ? [...filteredCollection]
        : [...result.tracks];
      setQueueSnapshot(verifiedQueue, before.queueIndex, false);
      if (
        resumePlayback &&
        instance &&
        instance.playbackState !== MusicKit.PlaybackStates.playing
      ) {
        if (shouldResumeAfterCleanVerification()) {
          await playSpaced(instance);
        }
      }
      cleanResumeIntent = undefined;
    };
    // Pages that arrive meanwhile would be lost with the queue being replaced.
    const work =
      getState().settings.explicitContent === "clean"
        ? continuation.holdPages(enforce)
        : enforce();
    cleanQueueWork = work;
    const retryIfNeeded = (): void => {
      if (cleanQueueWork === work) cleanQueueWork = undefined;
      if (
        !cleanQueueRetryPending ||
        getState().settings.explicitContent !== "clean"
      ) {
        return;
      }
      cleanQueueRetryPending = false;
      void Promise.resolve()
        .then(() => enforceCleanQueue())
        .catch((error: unknown) => {
          log(`Clean queue enforcement failed: ${errorMessage(error)}`);
        });
    };
    void work.then(retryIfNeeded, (error: unknown) => {
      log(`Clean queue enforcement failed: ${errorMessage(error)}`);
      retryIfNeeded();
    });
    return work;
  };

  /** Plays what is loaded, and fails when MusicKit only seemed to. */
  const resume = async (instance: MusicKit.MusicKitInstance): Promise<void> => {
    recordTransportIntent(true);
    session.playPressedAt = session.pauseCount;
    const intent = session.playIntent;
    const skips = skipSerial();
    const mark = playbackErrorMark();
    const current = (): boolean =>
      session.playIntent === intent && skipSerial() === skips;
    const wanted = (): boolean => session.pauseCount === session.playPressedAt;
    try {
      const judged = await playSpaced(instance, wanted);
      if (pauseIfUpdateRequired()) return;
      // A Play still being set up judges its own start.
      if (judged && wanted() && current() && !session.queueSetup) {
        assertResumed(instance, mark);
      }
    } catch (error) {
      if (!current()) return;
      reportPlayFailure("Play failed", error);
      throw error;
    }
  };

  /** Next or Previous in MusicKit, which resolves most failed skips. */
  const skipSong = async (forward: boolean): Promise<void> => {
    const instance = requireMusic();
    const intent = session.playIntent;
    const mark = playbackErrorMark();
    const sent = (forward ? skipToNext : skipToPrevious)(instance);
    const mine = skipSerial();
    const current = (): boolean =>
      session.playIntent === intent && skipSerial() === mine;
    try {
      await sent;
      if (current()) assertSkipped(instance, mark);
    } catch (error) {
      if (!current() || (forward && skipStart(error))) return;
      reportPlayFailure(forward ? "Next failed" : "Previous failed", error);
      throw error;
    }
  };

  const playback = {
    applyPlaybackVolume,
    reflectMusicVolume,
    syncPlaybackModes,
    playTracks,
    enforceCleanQueue,
    maybeRefillQueue,
    clearContinuation,
    appendContinuation,
    /** Whether a queue still takes later pages (`appendContinuation`). */
    isCurrentList: continuation.isCurrentList,

    /**
     * The whole queue as the user sees it: every song before the one a Play
     * started at, MusicKit's queue, and the rest still to be added. Saved for
     * restore and for Save as playlist; a saved file keeps a window of it.
     * Upcoming autoplay songs are left out: MusicKit adds them again.
     */
    fullQueue(): { tracks: Track[]; index: number } {
      return fullQueueSnapshot();
    },

    /** The station playing now, or undefined when songs are playing. */
    currentStation: (): Station | undefined => session.station,

    async playStation(station: Station): Promise<void> {
      if (pauseIfUpdateRequired()) return;
      if (getState().settings.explicitContent === "clean") {
        throw new Error(
          "Stations cannot be verified clean and will not play while Clean is on.",
        );
      }
      const url = station.url?.trim();
      const id = station.id.trim();
      if (!url && !id) throw new Error("This station cannot be played.");
      const instance = requireMusic();
      // Read before the station replaces the songs queue that holds it.
      const userShuffle =
        stationShuffle.get(instance) ??
        readPlaybackModes(instance).shuffleMode === "songs";
      const before = rememberBeforePlay(session);
      // Resuming a parked station replaces nothing.
      const resumes = before.pendingRestore?.station?.id === station.id;
      const request = beginPlayRequest(instance);
      if (!request.shuffleReady) {
        const error = new Error(
          "Shuffle could not be restored before playback.",
        );
        reportPlayFailure("Station play failed", error);
        throw error;
      }
      stationShuffle.set(instance, userShuffle);
      const cleared = continuation.setAside();
      before.cleared ??= cleared;
      breakCollection();
      session.station = station;
      clearPlaybackError();
      setPlaybackStatus("loading");
      const releaseQueueSetup = beginQueueSetup(session);
      const releaseEchoes = holdStopEchoes(instance);
      let taken = false;
      try {
        if (session.cleanClear) {
          if (!(await waitForCleanClear(session, request.current))) return;
        }
        await setProviderQueue(
          instance,
          url ? { url } : { station: id },
          () => {
            if (!request.current()) {
              throw new Error("Play request is no longer current.");
            }
          },
        );
        taken = true;
        endShuffleLease(instance);
        if (request.current()) markQueuePlaced(session);
        await startAudio(instance, request);
        releaseEchoes();
        if (request.current()) {
          before.cleared?.discard();
          session.beforePlay = undefined;
          if (!resumes) await listReplaced(before, true);
        }
      } catch (error) {
        // A superseded or signed-out station play reports nothing.
        if (!request.current()) return;
        const { status, newListStays } = restoreBeforePlay(
          session,
          instance,
          before,
          taken,
          clearContinuation,
        );
        reportPlayFailure("Station play failed", error);
        session.beforePlay = undefined;
        syncPlaybackModes(instance);
        if (status) {
          setPlaybackStatus(status);
          maybeRefillQueue();
        }
        if (newListStays && taken && !resumes) {
          await listReplaced(before, true);
        }
        throw error;
      } finally {
        releaseEchoes();
        releaseQueueSetup();
        history.record();
      }
    },

    playNextTracks: async (
      tracks: readonly Track[] | readonly string[],
    ): Promise<void> => {
      await insertTracks("playNext", tracks, {
        added: (kept) => rememberAdded(session, kept, "next"),
      });
    },

    playLaterTracks: async (
      tracks: readonly Track[] | readonly string[],
    ): Promise<void> => {
      await insertTracks("playLater", tracks, {
        added: (kept) => rememberAdded(session, kept, "later"),
      });
    },

    /**
     * A History row: the song goes in after the current one and plays, so the
     * queue is kept. A station has no queue, so it plays alone there.
     */
    async playFromHistory(track: Track): Promise<void> {
      if (pauseIfUpdateRequired()) return;
      if (
        session.station !== undefined ||
        getState().playback.queue.length === 0
      ) {
        await playTracks([track]);
        return;
      }
      const [added] = await insertTracks("playNext", [track]);
      if (!added) return;
      const { queue, queueIndex } = getState().playback;
      const index = queue.findIndex(
        (item, at) => at > queueIndex && isSameTrack(item, added),
      );
      if (index >= 0) await playback.playQueueItem(index);
    },

    /** The added songs a new Play would drop. */
    waitingSongs: (): readonly Track[] =>
      session.queueSetup && session.beforePlay
        ? session.beforePlay.waiting
        : waitingSongs(session),

    setKeepWaiting(keep: boolean): void {
      session.keepWaiting = keep;
    },

    /** Call after a removal, a clear or a jump to a queue row. */
    pruneAdded: (): void => pruneAdded(session),

    /** Sign-out and account changes forget the added songs and History. */
    forgetQueueMemory(): void {
      session.handAdded = [];
      session.keptPending = [];
      session.keepWaiting = false;
      history.reset();
    },

    async playQueueItem(row: number): Promise<void> {
      if (pauseIfUpdateRequired()) return;
      const instance = requireMusic();
      let index = row;
      if (session.queueSetup) {
        const clicked = getState().playback.queue[row];
        if (!(await afterPlaySetup()) || pauseIfUpdateRequired()) return;
        // The new queue can order its songs differently, as with shuffle.
        const { queue } = getState().playback;
        if (clicked && !isSameTrack(queue[row], clicked)) {
          index = queue.findIndex((track) => isSameTrack(track, clicked));
          if (index < 0) return;
        }
      }
      if (getState().settings.explicitContent === "clean") {
        const before = getState().playback;
        await enforceCleanQueue();
        if (pauseIfUpdateRequired()) return;
        const after = getState().playback;
        if (!sameTrackIds(before.queue, after.queue)) {
          if (after.queue.length > 0 && before.status !== "playing") {
            await playback.playQueueItem(after.queueIndex);
          }
          return;
        }
      }
      // Checked before any sync or loading status: both would drop the restore.
      if (getState().playback.pendingRestore) {
        const saved = getState().playback.queue;
        if (!Number.isInteger(index) || index < 0 || index >= saved.length) {
          throw new Error("Queue item is unavailable.");
        }
        // Builds the provider queue from the saved snapshot at the chosen song.
        await playTracks(saved, index, undefined, { keepOrder: true });
        return;
      }
      // A selection keeps MusicKit's order, so the clicked index still names
      // the clicked song.
      const request = beginPlayRequest(instance, { selection: true });
      if (session.cleanClear) {
        if (!(await waitForCleanClear(session, request.current))) return;
      }
      syncMusicKitQueue(instance);
      const snapshot = getState().playback;
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= snapshot.queue.length
      ) {
        throw new Error("Queue item is unavailable.");
      }
      clearPlaybackError();
      setPlaybackStatus("loading");
      const skips = skipSerial();
      let releaseAutoplay = (): void => {};
      try {
        // Selecting in the provider queue keeps history and shuffle order.
        const selected = await changeToMediaAtIndex(instance, index);
        // The indexed call is asynchronous too. A newer Play may own the
        // provider before this compatibility fallback gets a chance to run.
        if (!request.current()) return;
        if (selected) {
          await startAudio(instance, request);
          // A refill may have added songs meanwhile, so MusicKit's queue is
          // read again. A hidden queue keeps the app's latest copy.
          if (request.current() && !syncMusicKitQueue(instance)) {
            setQueueSnapshot(getState().playback.queue, index);
          }
          return;
        }
        // The rebuild drops the songs before the selected one, and replaces
        // a station with plain songs.
        breakCollection();
        session.station = undefined;
        session.listIntent += 1;
        releaseAutoplay = holdAutoplayOff(instance, autoplayWanted);
        log(
          "Queue selection unavailable; rebuilding the queue from the selected song.",
        );
        const { entries, skipped } = await withResolvableTracks(
          snapshot.queue.slice(index),
          async (attempt) => {
            await setProviderQueue(
              instance,
              queueOptionsForTracks(attempt.map((entry) => entry.track)),
              () => {
                if (!request.current()) {
                  throw new Error("Queue request is no longer current.");
                }
              },
            );
          },
          request.current,
        );
        if (!request.current()) return;
        const queue = entries.map((entry) => entry.track);
        if (skipped.length) log(`Skipped ${skipped.length} unavailable songs.`);
        await startAudio(instance, request);
        if (request.current()) {
          setQueue(queue, 0);
          setCurrentTrack(queue[0], 0);
          const message = skippedMessage(skipped.length);
          if (message) reportActionError(new Error(message));
        }
      } catch (error) {
        // A superseded or signed-out selection reports nothing.
        if (!request.current() || skipSerial() !== skips) return;
        if (skipStart(error)) return;
        reportPlayFailure("Queue item play failed", error);
        throw error;
      } finally {
        releaseAutoplay();
        syncEffectiveAutoplay(instance);
      }
    },

    /**
     * Mute keeps the unmuted level in `playback.volume` and silences the output.
     * At level 0 there is nothing to mute, so the last level comes back.
     */
    toggleMute(): void {
      if (getState().playback.volume <= 0) {
        applyPlaybackVolume(lastAudibleVolume);
        return;
      }
      const muted = !getState().playback.muted;
      setMuted(muted);
      const music = getMusic();
      if (music) {
        const level = muted ? 0 : getState().playback.volume;
        rememberSentMusicVolume(level);
        setMusicVolume(music, level);
      }
    },

    // Async so a missing MusicKit instance rejects instead of throwing into the caller.
    /**
     * `trackId` is the song the user chose. The queue can shift while a menu
     * is open, so the index is re-checked and the nearest copy is removed.
     */
    async removeQueueItem(
      index: number,
      trackId?: string,
    ): Promise<QueueEditTier> {
      if (session.queueSetup && !(await afterPlaySetup())) return "noop";
      const instance = requireMusic();
      const intent = session.playIntent;
      const anchorBefore = session.restAnchor;
      const removed: {
        track?: Track;
        added?: AddedSong;
        occurrence?: number;
        previousOccurrences?: number[];
        anchorChanged?: boolean;
      } = {};
      const tier = await continuation.holdRefills(async () => {
        try {
          return await editQueueLogged(
            "Queue remove failed",
            instance,
            (queue, current) => {
              const target =
                trackId === undefined
                  ? index
                  : nearestTrackIndex(queue, index, trackId);
              if (target < 0) return undefined;
              const edit = planRemove(queue, current, target);
              removed.track = queue[target];
              removed.added = addedQueuePositions(session, queue, current).get(
                target,
              );
              removed.occurrence = removed.added
                ? undefined
                : session.occurrences[target];
              if (!removed.added) {
                removed.previousOccurrences = session.occurrences.filter(
                  (_, position) => position !== target,
                );
              }
              const anchor = session.restAnchor;
              if (
                anchor &&
                removed.track &&
                isSameTrack(removed.track, anchor) &&
                !edit.next.some((track) => isSameTrack(track, anchor))
              ) {
                const last = lastUserIndex(edit.next);
                session.restAnchor = last >= 0 ? edit.next[last] : undefined;
                removed.anchorChanged = true;
              }
              return edit;
            },
          );
        } catch (error) {
          if (session.playIntent === intent && removed.anchorChanged) {
            session.restAnchor = anchorBefore;
          }
          throw error;
        }
      });
      if (tier === "noop" || session.playIntent !== intent) {
        if (
          tier === "noop" &&
          session.playIntent === intent &&
          removed.anchorChanged
        ) {
          session.restAnchor = anchorBefore;
        }
        if (tier === "noop" && session.playIntent === intent) {
          maybeRefillQueue();
        }
        return tier;
      }
      if (removed.track) {
        if (removed.added) {
          forgetAddedEntry(session, removed.added);
        } else {
          const track = removed.track;
          if (session.repeatCycle) {
            const at = session.repeatCycle.findIndex((song) =>
              isSameTrack(song, track),
            );
            if (at >= 0) {
              session.repeatCycle = [
                ...session.repeatCycle.slice(0, at),
                ...session.repeatCycle.slice(at + 1),
              ];
            }
          }
          if (session.repeatPass) {
            const at = session.repeatPass.songs.findIndex((song) =>
              isSameTrack(song, track),
            );
            if (at >= 0) {
              session.repeatPass = {
                ...session.repeatPass,
                songs: [
                  ...session.repeatPass.songs.slice(0, at),
                  ...session.repeatPass.songs.slice(at + 1),
                ],
              };
            }
          }
          if (removed.occurrence !== undefined && removed.occurrence >= 0) {
            removeCollectionOccurrences(
              new Set([removed.occurrence]),
              removed.previousOccurrences ?? [],
            );
          }
        }
      }
      maybeRefillQueue();
      return tier;
    },

    /**
     * `trackId` is the song being moved. If the queue shifted since the user
     * picked it (a background top-up, a sync), the move follows the song and
     * keeps the same offset; a song that is gone moves nothing.
     */
    async moveQueueItem(
      from: number,
      to: number,
      trackId?: string,
    ): Promise<QueueEditTier> {
      if (session.queueSetup && !(await afterPlaySetup())) return "noop";
      const instance = requireMusic();
      const tier = await continuation.holdRefills(() =>
        editQueueLogged("Queue move failed", instance, (queue, current) => {
          if (trackId === undefined) {
            return planMove(queue, current, from, to);
          }
          const actual = nearestTrackIndex(queue, from, trackId);
          if (actual < 0) return undefined;
          const target = Math.max(
            0,
            Math.min(queue.length - 1, to + (actual - from)),
          );
          return actual === target
            ? undefined
            : planMove(queue, current, actual, target);
        }),
      );
      maybeRefillQueue();
      return tier;
    },

    async clearUpNext(): Promise<QueueEditTier> {
      if (session.queueSetup && !(await afterPlaySetup())) return "noop";
      // A station has no MusicKit queue to edit, so a clear would only fail.
      if (session.station !== undefined) throw new Error(STATION_CLEAR_MESSAGE);
      const instance = requireMusic();
      // A clear takes ownership from older inserts and queue rebuilds.
      cancelPendingPlayback();
      const clearIntent = session.playIntent;
      let clearedOccurrences = new Set<number>();
      let clearedPreviousOccurrences: number[] = [];
      // No refill may add songs while the upcoming ones are being removed.
      const tier = await continuation.holdRefills(() =>
        editQueueLogged("Queue clear failed", instance, (queue, current) => {
          const plan = planClear(queue, current);
          clearedOccurrences = collectionOccurrencesClearedBy(queue, current);
          clearedPreviousOccurrences = session.occurrences.filter(
            (_, position) =>
              position <= current || queue[position]?.autoplay === true,
          );
          return plan;
        }),
      );
      // Clearing Up Next also drops the rest of a capped playlist and any
      // Repeat All pass, even when nothing loaded is upcoming; a failed clear
      // keeps them. A newer Play owns its own continuation.
      if (session.playIntent === clearIntent) {
        clearContinuation();
        removeCollectionOccurrences(
          clearedOccurrences,
          clearedPreviousOccurrences,
        );
      }
      return tier;
    },

    async togglePlayback(): Promise<void> {
      if (pauseIfUpdateRequired()) return;
      try {
        const instance = requireMusic();
        // A song still loading already shows as playing, so the press means
        // pause even though MusicKit has not started yet.
        if (
          getState().playback.status === "loading" ||
          instance.playbackState === MusicKit.PlaybackStates.playing
        ) {
          recordTransportIntent(false);
          pausePlayback();
          silence(instance);
          pauseIfUpdateRequired();
          return;
        }
        await enforceCleanQueue();
        if (pauseIfUpdateRequired()) return;
        if (
          getState().settings.explicitContent === "clean" &&
          getState().playback.queue.length === 0
        ) {
          return;
        }
        await resume(instance);
      } catch (error) {
        log(`Toggle failed: ${errorMessage(error)}`);
        throw error;
      }
    },

    async play(): Promise<void> {
      if (pauseIfUpdateRequired()) return;
      const instance = requireMusic();
      await enforceCleanQueue();
      if (pauseIfUpdateRequired()) return;
      if (
        getState().settings.explicitContent === "clean" &&
        getState().playback.queue.length === 0
      ) {
        throw new Error("No songs with a verified clean rating are queued.");
      }
      await resume(instance);
    },

    async pause(): Promise<void> {
      recordTransportIntent(false);
      // A parked or signed-out session has no player to pause.
      pausePlayback();
      const instance = getMusic();
      if (instance) silence(instance);
    },

    /**
     * Runs on every pause so a pending playlist or station load can stop.
     * Returns a function that removes the listener.
     */
    onPause(listener: () => void): () => void {
      session.pauseListeners.add(listener);
      return () => session.pauseListeners.delete(listener);
    },

    /** Changes with every play request; tells a caller its play was replaced. */
    playIntent: (): number => session.playIntent,

    /** Changes with every pause; used to cancel a resume waiting on handoff. */
    pauseCount: (): number => session.pauseCount,

    /** True while a Play replaces the provider queue; see `beginQueueSetup`. */
    isPlaySetupPending: (): boolean => session.queueSetup !== undefined,

    /** Supersedes a play still awaiting queue setup (sign-out, authorization). */
    cancelPendingPlayback,

    /** Shuffle from the UI, media controls or shortcuts. Refused during a station. */
    async setShuffleMode(mode: "off" | "songs"): Promise<void> {
      if (session.station !== undefined)
        throw new Error(STATION_SHUFFLE_MESSAGE);
      if (autoplayPlaying()) throw new Error(AUTOPLAY_MODE_MESSAGE);
      // Toggles run one at a time, so each reads the collection the last left.
      const toggle = session.shuffleChain.then(async () => {
        for (let round = 0; round < MAX_SHUFFLE_SETUP_ROUNDS; round += 1) {
          if (session.queueSetup === undefined) break;
          const generation = session.queueSetupGeneration;
          await afterPlaySetup();
          if (session.station !== undefined)
            throw new Error(STATION_SHUFFLE_MESSAGE);
          if (autoplayPlaying()) throw new Error(AUTOPLAY_MODE_MESSAGE);
          if (session.queueSetup === undefined) break;
          if (session.queueSetupGeneration === generation) break;
        }
        await continuation.holdPages(() => toggleShuffle(mode));
      });
      session.shuffleChain = toggle.then(
        () => undefined,
        () => undefined,
      );
      await toggle;
    },

    /**
     * Shuffle for a play about to start. A playing station ignores the write,
     * so the play that replaces it applies the mode.
     */
    setShuffleModeForPlay(mode: "off" | "songs"): Promise<void> {
      if (session.station === undefined) return setShuffleModeNow(mode);
      stationShuffle.set(requireMusic(), mode === "songs");
      return Promise.resolve();
    },

    async cycleRepeatMode(): Promise<void> {
      const instance = requireMusic();
      const current = readPlaybackModes(instance);
      const next =
        current.repeatMode === "off"
          ? "all"
          : current.repeatMode === "all"
            ? "one"
            : "off";
      applyRepeatMode(instance, next);
      // Repeat All adds the collection's next pass; leaving it removes one.
      maybeRefillQueue();
    },

    async setRepeatMode(mode: NormalizedRepeatMode): Promise<void> {
      applyRepeatMode(requireMusic(), mode);
      maybeRefillQueue();
    },

    async previous(): Promise<void> {
      if (pauseIfUpdateRequired()) return;
      try {
        if (session.queueSetup && !(await afterPlaySetup())) return;
        if (pauseIfUpdateRequired()) return;
        const before = getState().playback;
        if (getState().settings.explicitContent === "clean") {
          await enforceCleanQueue();
          if (pauseIfUpdateRequired()) return;
          const after = getState().playback;
          if (
            (before.current || after.current) &&
            !isSameTrack(before.current, after.current)
          ) {
            return;
          }
        }
        const {
          pendingRestore,
          queue,
          queueIndex,
          positionSeconds,
          repeatMode,
        } = getState().playback;
        // MusicKit's Previous only restarts the current song (the first song,
        // or any song with Repeat One), so Arlet steps back itself: a restart
        // past the first seconds happens here, and with Repeat One Previous
        // plays the song before. A station has no steps.
        const restart =
          positionSeconds >= RESTART_THRESHOLD_SECONDS &&
          session.station === undefined &&
          !pendingRestore?.station;
        const repeatOne =
          repeatMode === "one" &&
          session.station === undefined &&
          !pendingRestore;
        // A restored queue has no MusicKit queue to step back in yet. Like
        // MusicKit, Repeat All goes from the first song to the last.
        if (pendingRestore && queue.length > 0) {
          const index = restart
            ? queueIndex
            : queueIndex > 0
              ? queueIndex - 1
              : repeatMode === "all"
                ? queue.length - 1
                : 0;
          await playTracks(queue, index, undefined, { keepOrder: true });
          return;
        }
        if (restart) {
          await seek(0);
          return;
        }
        // With Repeat One, Previous plays the song before the current one and
        // keeps Repeat One, as Apple Music does.
        if (repeatOne && queueIndex > 0) {
          await playback.playQueueItem(queueIndex - 1);
          return;
        }
        // On the song a Play started at, step back into the songs before
        // it. Past the first seconds, Previous restarts the song instead.
        const onStartSong =
          queueIndex === 0 &&
          positionSeconds < RESTART_THRESHOLD_SECONDS &&
          queue[0] !== undefined &&
          isSameTrack(queue[0], session.historyAnchor);
        if (onStartSong && session.startHistory.length > 0) {
          const history = session.startHistory;
          // The same list, rebuilt from an earlier song: no new shuffle.
          await playTracks(
            [
              ...history,
              ...withoutUpcomingAutoplay(queue, queueIndex),
              ...currentRest(queue),
            ],
            history.length - 1,
            undefined,
            { keepOrder: true, sameList: true, keepCollection: true },
          );
          return;
        }
        // Nothing before this song: MusicKit would only restart it, so seek.
        if (repeatOne) {
          await seek(0);
          return;
        }
        await skipSong(false);
      } catch (error) {
        log(`Previous failed: ${errorMessage(error)}`);
        throw error;
      }
    },

    async next(): Promise<void> {
      if (pauseIfUpdateRequired()) return;
      try {
        if (session.queueSetup && !(await afterPlaySetup())) return;
        const before = getState().playback;
        if (getState().settings.explicitContent === "clean") {
          await enforceCleanQueue();
          if (pauseIfUpdateRequired()) return;
          const after = getState().playback;
          if (
            (before.current || after.current) &&
            !isSameTrack(before.current, after.current)
          ) {
            return;
          }
        }
        const { pendingRestore, queue, queueIndex, repeatMode } =
          getState().playback;
        if (pendingRestore && queue.length > 0) {
          // As in MusicKit, past the last song only Repeat All goes on, to
          // the first song.
          const index =
            queueIndex + 1 < queue.length
              ? queueIndex + 1
              : repeatMode === "all"
                ? 0
                : undefined;
          if (index !== undefined) {
            await playTracks(queue, index, undefined, { keepOrder: true });
          }
          return;
        }
        // With Repeat One, Next plays the next song and keeps Repeat One.
        // MusicKit's skip would only restart the current song.
        if (
          repeatMode === "one" &&
          session.station === undefined &&
          !pendingRestore
        ) {
          if (queueIndex + 1 < queue.length) {
            await playback.playQueueItem(queueIndex + 1);
            return;
          }
          // The last loaded song: songs still waiting in the rest come in
          // first, so Next moves on as it would mid-list.
          if (session.queueRest.length > 0 || continuation.isRefilling()) {
            maybeRefillQueue(true);
            await continuation.settleRefills();
            if (pauseIfUpdateRequired()) return;
            const now = getState().playback;
            if (now.queueIndex + 1 < now.queue.length) {
              await playback.playQueueItem(now.queueIndex + 1);
              return;
            }
          }
          log("Next with Repeat One: no next song.");
          return;
        }
        if (pauseIfUpdateRequired()) return;
        await skipSong(true);
      } catch (error) {
        log(`Next failed: ${errorMessage(error)}`);
        throw error;
      }
    },

    seek,

    /** Stops reacting to state changes. */
    dispose(): void {
      for (const unsubscribe of subscriptions) unsubscribe();
      subscriptions.length = 0;
    },
  };
  let observedQueue = getState().playback.queue;
  let observedQueueIndex = getState().playback.queueIndex;
  let observedCurrentId = getState().playback.current?.id;
  let observedExplicitContent = getState().settings.explicitContent;
  let observedAutoplayPreference = getState().settings.autoplay;
  watch(() => {
    const { settings, playback: current } = getState();
    const policyChanged = settings.explicitContent !== observedExplicitContent;
    const autoplayChanged = settings.autoplay !== observedAutoplayPreference;
    const queueChanged = current.queue !== observedQueue;
    const positionChanged = current.queueIndex !== observedQueueIndex;
    const currentChanged = current.current?.id !== observedCurrentId;
    observedExplicitContent = settings.explicitContent;
    observedAutoplayPreference = settings.autoplay;
    observedQueue = current.queue;
    observedQueueIndex = current.queueIndex;
    observedCurrentId = current.current?.id;

    if (settings.explicitContent === "clean") {
      syncEffectiveAutoplay(getMusic());
      const queuedCurrent = current.queue[current.queueIndex];
      const candidate =
        queuedCurrent &&
        (!current.current || isSameTrack(queuedCurrent, current.current))
          ? queuedCurrent
          : current.current;
      if (
        (policyChanged || queueChanged || positionChanged || currentChanged) &&
        candidate &&
        candidate.explicit !== false
      ) {
        pauseForCleanVerification(getMusic());
      }
      if (policyChanged || queueChanged || positionChanged || currentChanged) {
        void enforceCleanQueue().catch((error: unknown) => {
          log(`Clean queue enforcement failed: ${errorMessage(error)}`);
        });
      }
    } else {
      const resumeAfterAuto =
        policyChanged &&
        shouldResumeAfterCleanVerification() &&
        !isUpdateRequired();
      if (policyChanged || autoplayChanged) {
        syncEffectiveAutoplay(getMusic());
      }
      cleanResumeIntent = undefined;
      const instance = getMusic();
      if (resumeAfterAuto && current.status === "paused" && instance) {
        void playSpaced(instance)
          .then(() => {
            if (isUpdateRequired()) instance.pause();
          })
          .catch((error: unknown) => {
            log(
              `Resuming after Auto was selected failed: ${errorMessage(error)}`,
            );
          });
      }
    }
  });
  return playback;
}
