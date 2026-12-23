/*
 * History in Playing Next: the songs heard in earlier queues. The songs heard
 * in the current queue wait here until a new queue or station replaces it.
 */

import { isSameTrack, type Track } from "../domain/music.ts";
import { getState, setPlayHistory, subscribe } from "../state.ts";
import type { PlaybackSession } from "./playback.ts";

const HISTORY_LIMIT = 50;

const without = (
  list: readonly Track[],
  songs: readonly Track[],
): readonly Track[] => {
  const kept = list.filter(
    (track) => !songs.some((song) => isSameTrack(track, song)),
  );
  return kept.length === list.length ? list : kept;
};

export function createPlayHistory(session: PlaybackSession) {
  // Songs heard in the current queue, oldest first.
  let played: readonly Track[] = [];
  let last: Track | undefined;

  /** Notes the current song once it is really playing. */
  const record = (): void => {
    const { auth, playback, playHistory } = getState();
    const song = playback.current;
    if (!song || song === last || playback.status !== "playing") return;
    // A queue being set up is not audible yet, and may still fail.
    if (session.queueSetup || auth.pending || auth.status !== "authorized") {
      return;
    }
    // A station has no queue position to agree with.
    if (
      session.station === undefined &&
      !isSameTrack(song, playback.queue[playback.queueIndex])
    ) {
      return;
    }
    last = song;
    if (
      song.isLive ||
      song.resourceType === "stations" ||
      song.playable === false
    ) {
      return;
    }
    const { autoplay: _autoplay, ...kept } = song;
    played = [...without(played, [kept]), kept].slice(-HISTORY_LIMIT);
    const earlier = without(playHistory, [kept]);
    if (earlier !== playHistory) setPlayHistory(earlier);
  };

  const unsubscribe = subscribe(record);

  return {
    record,
    dispose: unsubscribe,
    /** A new queue or station took over; the old queue's songs move up. */
    replaced(): void {
      const moved = played;
      played = [];
      last = undefined;
      if (moved.length === 0) return;
      const earlier = without(getState().playHistory, moved);
      setPlayHistory([...earlier, ...moved].slice(-HISTORY_LIMIT));
    },
    reset(): void {
      played = [];
      // The old account's song may still read as playing for a moment.
      last = getState().playback.current;
      setPlayHistory([]);
    },
  };
}
