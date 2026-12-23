/*
 * The songs the user added with Play next or Play later that have not played
 * yet, and the question asked before a Play would drop them.
 */

import { isSameTrack, type Track } from "../domain/music.ts";
import { getState, setUiState, subscribe } from "../state.ts";
import type { PlaybackSession } from "./playback.ts";

export type QueueChoice = "keep" | "clear" | "cancel";

/** Songs still ahead: after the current one, then those still to be added. */
function songsAhead(session: PlaybackSession): Track[] {
  const { queue, queueIndex } = getState().playback;
  const upcoming = queue.slice(queueIndex + 1);
  // The rest counts only while it belongs to the queue on screen.
  if (
    session.queueRest.length > 0 &&
    queue.some((track) => isSameTrack(track, session.restAnchor))
  ) {
    upcoming.push(...session.queueRest);
  }
  return upcoming.filter((track) => !track.autoplay);
}

/** Added songs that are still ahead, one per copy, in queue order. */
function addedAhead(session: PlaybackSession): Track[] {
  if (session.handAdded.length === 0) return [];
  const unmatched = [...session.handAdded];
  const found: Track[] = [];
  for (const song of songsAhead(session)) {
    const at = unmatched.findIndex((track) => isSameTrack(track, song));
    if (at < 0) continue;
    found.push(...unmatched.splice(at, 1));
    if (unmatched.length === 0) break;
  }
  return found;
}

/** Added songs a new Play would drop, including any it is still re-adding. */
export function waitingSongs(session: PlaybackSession): Track[] {
  return [...session.keptPending, ...addedAhead(session)];
}

export function rememberAdded(
  session: PlaybackSession,
  songs: readonly Track[],
): void {
  session.handAdded = [
    ...session.handAdded,
    ...songs.map(({ autoplay: _autoplay, ...song }) => song),
  ];
}

/** Forgets one copy of a song that became the current song. */
export function forgetAdded(session: PlaybackSession, song: Track): void {
  const at = session.handAdded.findIndex((track) => isSameTrack(track, song));
  if (at >= 0) {
    session.handAdded = session.handAdded.filter((_, index) => index !== at);
  }
}

/** After a removal, a clear or a jump, only songs still ahead are waiting. */
export function pruneAdded(session: PlaybackSession): void {
  // A queue still being set up does not show what is ahead yet.
  if (!session.queueSetup) session.handAdded = addedAhead(session);
}

/** Watches the queue and forgets each added song as it starts. */
export function watchAddedSongs(session: PlaybackSession): () => void {
  let seen = getState().playback;
  let ahead: Track[] = [];
  const copies = (list: readonly Track[], song: Track): number =>
    list.filter((track) => isSameTrack(track, song)).length;
  return subscribe(() => {
    const now = getState().playback;
    if (
      now.queue === seen.queue &&
      now.queueIndex === seen.queueIndex &&
      now.current === seen.current
    ) {
      return;
    }
    seen = now;
    const before = ahead;
    ahead = songsAhead(session);
    const song = now.queue[now.queueIndex];
    // Fewer copies ahead means this one started; a mere index shift does not.
    if (
      song &&
      !session.queueSetup &&
      copies(before, song) > copies(ahead, song)
    )
      forgetAdded(session, song);
  });
}

/**
 * Asks before a Play drops added songs. `start` runs `play` at once when there
 * is nothing to ask, and not at all when the user cancels.
 */
export function createQueueGate(deps: {
  waiting(): readonly Track[];
  /** Whether the next Play that replaces the queue takes the songs along. */
  setKeep(keep: boolean): void;
  /** Changes when a pending collection or station load is cancelled. */
  generation(): number;
  isPlaySetupPending(): boolean;
}) {
  let settle: ((choice: QueueChoice) => void) | undefined;
  let asked = 0;
  // The answer of a Play that has not finished yet.
  let pending: { choice: QueueChoice; generation: number } | undefined;

  const answer = (choice: QueueChoice): void => {
    const resolve = settle;
    if (!resolve) return;
    settle = undefined;
    setUiState({ queueQuestion: undefined });
    resolve(choice);
  };

  const ask = (
    kind: "play" | "station",
    count: number,
  ): Promise<QueueChoice> => {
    answer("cancel");
    // The mini player renders no dialogs.
    if (getState().ui.miniPlayer) return Promise.resolve("cancel");
    return new Promise((resolve) => {
      settle = resolve;
      asked += 1;
      setUiState({ queueQuestion: { id: asked, kind, count } });
    });
  };

  const run = (
    play: () => Promise<void>,
    choice: QueueChoice,
  ): Promise<void> => {
    deps.setKeep(choice === "keep");
    const mine = { choice, generation: 0 };
    pending = mine;
    const done = play();
    mine.generation = deps.generation();
    const settled = (): void => {
      if (pending === mine) pending = undefined;
    };
    void done.then(settled, settled);
    return done;
  };

  const start = (
    kind: "play" | "station",
    /** False for a command that would be refused anyway. */
    allowed: boolean,
    play: () => Promise<void>,
  ): Promise<void> => {
    // It replaces nothing, so an earlier answer stays as it is.
    if (!allowed) return play();
    const carried =
      pending &&
      (pending.generation === deps.generation() || deps.isPlaySetupPending())
        ? pending.choice
        : undefined;
    // A station cannot hold kept songs, so it asks about them again.
    if (carried === "clear" || (carried === "keep" && kind === "play")) {
      return run(play, carried);
    }
    const count = deps.waiting().length;
    if (count === 0) {
      deps.setKeep(false);
      return play();
    }
    return ask(kind, count).then((choice) =>
      choice === "cancel" ? undefined : run(play, choice),
    );
  };

  const stopWatching = subscribe(() => {
    if (getState().ui.miniPlayer) answer("cancel");
  });

  return {
    start,
    answer,
    /** Sign-out and account changes drop the question and its answer. */
    reset(): void {
      pending = undefined;
      answer("cancel");
    },
    dispose: stopWatching,
  };
}
