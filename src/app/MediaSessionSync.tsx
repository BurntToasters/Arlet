import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { useAppController, useAppSlices } from "./context.tsx";
import {
  clearWindowsMediaSession,
  updateWindowsMediaSession,
  updateWindowsMediaTimeline,
} from "../platform/windows-media.ts";
import { safeErrorMessage } from "./controller-support.ts";
import type { AppController } from "./controller.ts";
import {
  isUpdateRequired,
  subscribeUpdateRequirement,
} from "../platform/min-version.ts";
import { latestTransportIntent } from "../musickit/player.ts";
import { getState, subscribe } from "../state.ts";
import type { PlaybackState, Track } from "../domain/music.ts";

/** Playback as it last stood still, before MusicKit began loading. */
interface SettledPlayback {
  status: PlaybackState["status"];
  /** The transport button presses made by then. */
  press: number;
  trackId: string | undefined;
  queue: readonly Track[];
  /** A restored queue was waiting for its first Play. */
  parked: boolean;
}

// Outside the component: switching to the mini player mounts it again.
let settled: SettledPlayback | undefined;
let seenStatus: PlaybackState["status"] | undefined;

function settle(press: number): void {
  const { status, current, queue, pendingRestore } = getState().playback;
  if (status === "loading") return;
  settled = {
    status,
    press,
    trackId: current?.id,
    queue,
    parked: pendingRestore !== undefined,
  };
}

// Watched at the store: an effect runs a frame or more later, when a Play
// pressed meanwhile would look as old as the pause before it.
function watchPlayback(): void {
  const { status } = getState().playback;
  if (status !== seenStatus) {
    seenStatus = status;
    settle(latestTransportIntent().generation);
    return;
  }
  // A Play writes its queue just before "loading". Reading after that burst
  // keeps the old queue here, so the new one counts as a change.
  queueMicrotask(() => {
    if (settled) settle(settled.press);
  });
}

watchPlayback();
subscribe(watchPlayback);

/**
 * Whether a "loading" player is on its way to sound. MusicKit reports loading,
 * buffering and seeking alike, so a seek in a paused song looks the same.
 */
function isLoadingToPlay(
  trackId: string | undefined,
  queue: readonly Track[],
): boolean {
  if (!settled) return false;
  if (settled.status === "playing") return true;
  const press = latestTransportIntent();
  if (press.generation !== settled.press) return press.playing;
  // A song picked or a restored queue started, with no transport button.
  return (
    settled.parked || settled.trackId !== trackId || settled.queue !== queue
  );
}

/** Logs only the first failure of a streak; `reset` after a success. */
function createFailureStreak(controller: Pick<AppController, "log">): {
  reset(): void;
  catchWith(label: string): (error: unknown) => void;
} {
  let failing = false;
  return {
    reset: () => {
      failing = false;
    },
    catchWith: (label) => (error) => {
      if (failing) return;
      failing = true;
      controller.log(`${label}: ${safeErrorMessage(error)}`);
    },
  };
}

/**
 * Mirrors the playback state into the Windows media session. It renders
 * nothing, so its playback subscription does not re-render the app shell.
 */
export function MediaSessionSync(): JSX.Element | null {
  const controller = useAppController();
  const [updateRequired, setUpdateRequired] = useState(isUpdateRequired);
  // One streak per mounted sync, so a persistent failure logs once.
  const streak = useMemo(() => createFailureStreak(controller), [controller]);
  const { playback } = useAppSlices("playback");
  const {
    current,
    status: playbackStatus,
    queueIndex,
    shuffleMode,
    repeatMode,
    queue,
  } = playback;
  const queueLength = queue.length;
  const queueRest = playback.queueRest ?? 0;
  useEffect(
    () =>
      subscribeUpdateRequirement(() => setUpdateRequired(isUpdateRequired())),
    [],
  );
  useEffect(() => {
    if (
      !current ||
      playbackStatus === "idle" ||
      playbackStatus === "stopped" ||
      playbackStatus === "error"
    ) {
      void clearWindowsMediaSession().then(
        streak.reset,
        streak.catchWith("Media session clear failed"),
      );
      return;
    }
    // A buffering song stays "playing", so media keys and the tray pause it.
    const playing =
      playbackStatus === "playing" ||
      (playbackStatus === "loading" && isLoadingToPlay(current.id, queue));
    void updateWindowsMediaSession({
      title: current.title,
      artist: current.artistName,
      album: current.albumTitle,
      artworkUrl: current.artwork?.url,
      playbackStatus: playing ? "playing" : "paused",
      playEnabled: !playing && !updateRequired,
      pauseEnabled: playing,
      // More of a long playlist is still to be added after the last song,
      // and Repeat All goes on from the last song to the first.
      nextEnabled:
        !updateRequired &&
        (queueIndex < queueLength - 1 || queueRest > 0 || repeatMode === "all"),
      // Previous restarts the song or steps back into the playlist, as the
      // in-app button does; the OS controls stay disabled at a required gate.
      previousEnabled: !updateRequired,
      shuffle: shuffleMode === "songs",
      repeat: repeatMode ?? "off",
    })
      .then(() => {
        // A paused or restored song never ticks, and a timeline sent before
        // the session existed was dropped, so it goes out after each update.
        const { positionSeconds, durationSeconds } = getState().playback;
        return updateWindowsMediaTimeline({ positionSeconds, durationSeconds });
      })
      .then(streak.reset, streak.catchWith("Media session update failed"));
  }, [
    streak,
    current,
    playbackStatus,
    queueIndex,
    queue,
    queueLength,
    queueRest,
    shuffleMode,
    repeatMode,
    updateRequired,
  ]);
  return null;
}
