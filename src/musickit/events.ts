import {
  getState,
  setPlaybackStatus,
  setCurrentTrack,
  setPlaybackBitrate,
  setPlaybackPosition,
  setPlaybackError,
} from "../state.ts";
import { normalizeTrack } from "./normalize.ts";
import {
  friendlyPlaybackMessage,
  mapErrorToCode,
  musicKitReasonOf,
  playbackErrorMark,
  playbackErrorSince,
} from "./errors.ts";
import { redactSensitive } from "../platform/redact.ts";
import type { PlaybackState } from "../domain/music.ts";
import {
  applyPendingPause,
  areQueueEventsHeld,
  cancelPendingPause,
  endSeek,
  isAutoplayHeld,
  isSelectingSong,
  isStartingSong,
  queuedSong,
  readMusicKitBitrate,
  seekAwarePosition,
  setAutoplayEnabled,
  syncMusicKitQueue,
  unstickAutoplayNearEnd,
} from "./player.ts";
import {
  isLiveMediaItem,
  liveMetadataFromEvent,
  setLiveMetadata,
} from "./live-metadata.ts";

function finiteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Some runtimes omit newer events (the E2E fixture does), so each optional
 * name is looked up and only registered when it is a string.
 */
function optionalEventName(key: string): string | undefined {
  const name = (MusicKit.Events as Record<string, unknown>)[key];
  return typeof name === "string" ? name : undefined;
}

/** Callbacks for events whose meaning belongs to the controller. */
export interface MusicKitEventHandlers {
  /** Authorization changed. Read `instance.isAuthorized` for the new state. */
  onAuthorizationChange?: () => void;
  /** MusicKit reported a volume. The caller decides whether it is new. */
  onMusicVolumeChange?: (volume: number) => void;
  /** Diagnostics sink for runtime changes that Arlet did not request. */
  log?: (message: string) => void;
  /**
   * True while a parked queue stands for a stopped player, so MusicKit's stop
   * and now-playing echoes must not overwrite it.
   */
  ignoreProviderPlayback?: () => boolean;
  /** A song played to its end. */
  onSongEnded?: () => void;
}

/** MusicKit's item states for a song it gave up on. */
const ITEM_FAILURES: Record<number, string> = {
  5: "CONTENT_UNAVAILABLE",
  6: "CONTENT_RESTRICTED",
  7: "MEDIA_PLAYBACK",
  8: "CONTENT_UNSUPPORTED",
};

function mapPlaybackState(state: number): PlaybackState["status"] {
  const states = MusicKit.PlaybackStates;
  switch (state) {
    case states.playing:
      return "playing";
    case states.paused:
      return "paused";
    case states.loading:
    case states.waiting:
    case states.stalled:
    case states.seeking:
      return "loading";
    case states.stopped:
    case states.ended:
    case states.completed:
      return "stopped";
    default:
      return "idle";
  }
}

export function registerMusicKitEvents(
  instance: MusicKit.MusicKitInstance,
  onStateChange?: () => void,
  onPlaybackError?: (message: string, error: unknown) => void,
  onQueueChange?: () => void,
  onModeChange?: () => void,
  handlers: MusicKitEventHandlers = {},
): () => void {
  const ignored = (): boolean => handlers.ignoreProviderPlayback?.() === true;
  // Repeat One stops MusicKit and plays the same song again.
  const repeatsOne = (): boolean => getState().playback.repeatMode === "one";
  let replaying = false;
  /** The song whose failure was reported, so its second report is dropped. */
  let failedId: string | undefined;
  let seenErrors = playbackErrorMark();
  const onPlaybackStateChange = (event: Record<string, unknown>): void => {
    if (ignored()) return;
    // `oldState` is the state being left; without `state`, ask the player.
    const state =
      typeof event.state === "number" ? event.state : instance.playbackState;
    const states = MusicKit.PlaybackStates;
    if (typeof state === "number") {
      let status = mapPlaybackState(state);
      // MusicKit's own stop before Arlet's selection is not the user's stop.
      if (status === "stopped" && isSelectingSong(instance)) return;
      if (state === states.ended) replaying = repeatsOne();
      else if (state !== states.stopped) replaying = false;
      if (status === "stopped" && replaying) status = "loading";
      // The empty item was passed over for Repeat One, but this stop is real.
      else if (status === "stopped" && !instance.nowPlayingItem) {
        if (repeatsOne()) setCurrentTrack(undefined);
      }
      if (state === states.playing) {
        failedId = undefined;
        seenErrors = playbackErrorMark();
      }
      // Past the queue's end nothing starts on its own.
      if (state === states.paused || state === states.completed) {
        cancelPendingPause(instance);
      }
      setPlaybackStatus(status);
    }
    onStateChange?.();
    if (state === states.ended) handlers.onSongEnded?.();
    // Last, so a pause sent here is not overwritten by this "playing" report.
    if (state === states.playing) applyPendingPause(instance);
  };
  let lastItemId: string | undefined;
  const onNowPlayingItemChange = (event: Record<string, unknown>): void => {
    if (ignored()) return;
    const item = (event.item ?? null) as MusicKit.MediaItem | null;
    // An empty item during Arlet's own selection, or before a repeat, is the
    // stop echo, not a real end of the queue.
    if (!item && (isSelectingSong(instance) || repeatsOne())) return;
    // Live text belongs to one stream. Drop it when the item changes, and
    // always when the new item is not live.
    if (!item || !isLiveMediaItem(item) || item.id !== lastItemId) {
      setLiveMetadata(undefined);
    }
    // A seek target belongs to the song it was made in.
    if (item?.id !== lastItemId) endSeek();
    lastItemId = item?.id;
    // The queue is being replaced; the Play reads it once it is in.
    if (item && areQueueEventsHeld(instance)) return;
    if (item) unstickAutoplayNearEnd(instance);
    const queueWasSynced = item ? syncMusicKitQueue(instance, event) : false;
    if (item && !queueWasSynced) {
      setCurrentTrack(normalizeTrack(item));
    } else if (!item) {
      setCurrentTrack(undefined);
    }
    onStateChange?.();
  };
  // Ticks arrive several times a second; listeners only care when the
  // duration (and so the preview/full classification) changes.
  let lastDuration: number | undefined;
  const onPlaybackTimeChange = (event: Record<string, unknown>): void => {
    if (ignored()) return;
    // NaN before metadata loads would also defeat the duration check below.
    const position = seekAwarePosition(finiteOrZero(event.currentPlaybackTime));
    const duration = finiteOrZero(event.currentPlaybackDuration);
    setPlaybackPosition(position, duration);
    if (duration === lastDuration) return;
    lastDuration = duration;
    onStateChange?.();
  };
  // Duration can arrive after the first ticks, when metadata finishes loading.
  // It goes through the same tick channel, keeping the last reported position.
  const onPlaybackDurationChange = (event: Record<string, unknown>): void => {
    if (ignored()) return;
    const duration = firstFiniteNumber(
      event.currentPlaybackDuration,
      event.duration,
      instance.currentPlaybackDuration,
    );
    if (duration === undefined) return;
    setPlaybackPosition(getState().playback.positionSeconds, duration);
    if (duration === lastDuration) return;
    lastDuration = duration;
    onStateChange?.();
  };
  const reportFailure = (event: Record<string, unknown>): void => {
    const safeMessage = redactSensitive(
      friendlyPlaybackMessage({
        ...event,
        message: String(event.message ?? "Playback error"),
      }),
    );
    setPlaybackError(mapErrorToCode(event), safeMessage);
    onPlaybackError?.(safeMessage, event);
    onStateChange?.();
  };

  const onMediaPlaybackError = (event: Record<string, unknown>): void => {
    if (ignored()) return;
    const id = queuedSong(instance).item?.id;
    if (id !== undefined && id === failedId) return;
    failedId = id;
    reportFailure(event);
  };

  // MusicKit's own handler throws for most song failures, so only the item's
  // state reports them. Arlet's own starts hear from their calls instead.
  const onItemStateChange = (event: Record<string, unknown>): void => {
    if (ignored() || isStartingSong(instance)) return;
    const item = event as unknown as { id?: string; state?: number };
    const failure = ITEM_FAILURES[item.state ?? 0];
    if (!failure || item.id === failedId) return;
    if (item.id !== queuedSong(instance).item?.id) return;
    failedId = item.id;
    // MusicKit logs the real reason before it marks the item.
    const reason = musicKitReasonOf(playbackErrorSince(seenErrors)) ?? failure;
    seenErrors = playbackErrorMark();
    // The player empties after a failure, so name the failed song first.
    syncMusicKitQueue(instance);
    reportFailure({ errorCode: reason, reason, message: reason });
  };

  const onQueueItemsChange = (event: Record<string, unknown>): void => {
    if (ignored() || areQueueEventsHeld(instance)) return;
    if (syncMusicKitQueue(instance, event)) onQueueChange?.();
    onStateChange?.();
  };

  const onPlaybackModeChange = (): void => {
    onModeChange?.();
  };

  // MusicKit can turn autoplay on or off by itself. The app's own toggle
  // writes MusicKit before it saves settings, so the comparison waits one
  // microtask for that save. A runtime-only change is kept in memory and is
  // never saved.
  let loggedAutoplayMismatch: boolean | undefined;
  const onAutoplayEnabledChange = (): void => {
    if (ignored()) return;
    // Arlet holds it off itself while it replaces a queue.
    if (isAutoplayHeld(instance)) return;
    queueMicrotask(() => {
      const runtimeEnabled = instance.autoplayEnabled;
      if (typeof runtimeEnabled !== "boolean") return;
      const settings = getState().settings;
      const expected =
        settings.explicitContent === "clean" ? false : settings.autoplay;
      if (runtimeEnabled === expected) {
        loggedAutoplayMismatch = undefined;
      } else if (settings.explicitContent === "clean" && runtimeEnabled) {
        if (!setAutoplayEnabled(instance, false)) {
          handlers.log?.(
            "MusicKit autoplay could not be disabled for Clean playback.",
          );
        }
      } else if (loggedAutoplayMismatch !== runtimeEnabled) {
        // Log only: MusicKit may flip autoplay itself, and the saved setting
        // must never follow it.
        loggedAutoplayMismatch = runtimeEnabled;
        handlers.log?.(
          `MusicKit reports Autoplay ${runtimeEnabled ? "on" : "off"}, which differs from the saved setting. The saved setting is unchanged.`,
        );
      }
      // Autoplay rows appear or disappear with the queue, so re-sync it.
      onQueueItemsChange({});
    });
  };

  const listeners: Array<{
    name: string;
    callback: (event: Record<string, unknown>) => void;
  }> = [
    {
      name: MusicKit.Events.playbackStateDidChange,
      callback: onPlaybackStateChange,
    },
    {
      name: MusicKit.Events.nowPlayingItemDidChange,
      callback: onNowPlayingItemChange,
    },
    {
      name: MusicKit.Events.playbackTimeDidChange,
      callback: onPlaybackTimeChange,
    },
    {
      name: MusicKit.Events.mediaPlaybackError,
      callback: onMediaPlaybackError,
    },
  ];

  // Queue data can appear only after playback starts, so register the event
  // whenever the runtime advertises it. The handler safely ignores hidden
  // queue shapes and the controller maintains a deterministic local fallback.
  if (typeof MusicKit.Events.queueItemsDidChange === "string") {
    listeners.push({
      name: MusicKit.Events.queueItemsDidChange,
      callback: onQueueItemsChange,
    });
  }

  // Shuffle moves the queue position after reordering the items.
  const queuePositionDidChange = (MusicKit.Events as Record<string, unknown>)
    .queuePositionDidChange;
  if (typeof queuePositionDidChange === "string") {
    listeners.push({
      name: queuePositionDidChange,
      callback: () => onQueueItemsChange({}),
    });
  }

  for (const name of [
    (MusicKit.Events as Record<string, unknown>).shuffleModeDidChange,
    (MusicKit.Events as Record<string, unknown>).repeatModeDidChange,
  ]) {
    if (typeof name === "string") {
      listeners.push({ name, callback: onPlaybackModeChange });
    }
  }

  const itemStateName = optionalEventName("mediaItemStateDidChange");
  if (itemStateName) {
    listeners.push({ name: itemStateName, callback: onItemStateChange });
  }

  const durationName = optionalEventName("playbackDurationDidChange");
  if (durationName) {
    listeners.push({
      name: durationName,
      callback: onPlaybackDurationChange,
    });
  }

  // Sign-out from another app or a revoked token reports here. The handler
  // checks `isAuthorized` itself; this only forwards the change.
  const authorizationName = optionalEventName("authorizationStatusDidChange");
  if (authorizationName) {
    listeners.push({
      name: authorizationName,
      callback: () => handlers.onAuthorizationChange?.(),
    });
  }

  // MusicKit picks the bitrate itself when the quality is "automatic", and it
  // reports each change, so the displayed value follows the runtime.
  const bitrateName = optionalEventName("playbackBitrateDidChange");
  if (bitrateName) {
    listeners.push({
      name: bitrateName,
      callback: () => setPlaybackBitrate(readMusicKitBitrate(instance)),
    });
  }

  const autoplayName = optionalEventName("autoplayEnabledDidChange");
  if (autoplayName) {
    listeners.push({
      name: autoplayName,
      callback: onAutoplayEnabledChange,
    });
  }

  // Reports every level MusicKit exposes, including echoes of levels this app
  // wrote. The caller tells those apart from outside changes.
  const volumeName = optionalEventName("playbackVolumeDidChange");
  if (volumeName) {
    listeners.push({
      name: volumeName,
      callback: (event) => {
        const volume = firstFiniteNumber(event.volume, instance.volume);
        if (volume !== undefined) handlers.onMusicVolumeChange?.(volume);
      },
    });
  }

  // Live radio reports "now playing" text through timed metadata. Some
  // runtimes call it `metadataDidChange` instead; the first name present wins
  // so the same report is not handled twice.
  const metadataName =
    optionalEventName("timedMetadataDidChange") ??
    optionalEventName("metadataDidChange");
  if (metadataName) {
    listeners.push({
      name: metadataName,
      callback: (event) => {
        const metadata = liveMetadataFromEvent(event);
        // MusicKit publishes nothing when the song's text ends.
        if (metadata || !event) setLiveMetadata(metadata);
      },
    });
  }

  setPlaybackBitrate(readMusicKitBitrate(instance));
  for (const listener of listeners) {
    instance.addEventListener(listener.name, listener.callback);
  }

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (typeof instance.removeEventListener !== "function") return;
    for (const listener of listeners) {
      instance.removeEventListener(listener.name, listener.callback);
    }
  };
}
