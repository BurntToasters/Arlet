/*
 * The songs the user added with Play next or Play later that have not played
 * yet, and the question asked before a Play would drop them.
 */

import { isSameTrack, type Track } from "../domain/music.ts";
import { getState, setUiState, subscribe } from "../state.ts";
import type { PlaybackSession } from "./playback.ts";

export type QueueChoice = "keep" | "clear" | "cancel";

/** A hand-added song, and whether it sits first (Play next) or last (Play later). */
export interface AddedSong {
  track: Track;
  where: "next" | "later";
}

interface AheadCandidate {
  track: Track;
  /** Provider queue position, or undefined for a song still in the rest. */
  queueIndex?: number;
}

/** Upcoming user songs, those in the provider queue first, then the rest. */
function aheadCandidates(
  session: PlaybackSession,
  queue: readonly Track[],
  queueIndex: number,
): AheadCandidate[] {
  const candidates: AheadCandidate[] = [];
  for (let index = queueIndex + 1; index < queue.length; index += 1) {
    const track = queue[index];
    if (track && !track.autoplay) {
      candidates.push({ track, queueIndex: index });
    }
  }
  // The rest counts only while it belongs to the queue on screen.
  if (
    session.queueRest.length > 0 &&
    queue.some((track) => isSameTrack(track, session.restAnchor))
  ) {
    for (const track of session.queueRest) {
      if (!track.autoplay) candidates.push({ track });
    }
  }
  return candidates;
}

/** Matches each hand-added song to the upcoming copy its mark names. */
function matchAdded(
  session: PlaybackSession,
  queue: readonly Track[],
  queueIndex: number,
): Array<{
  entry: AddedSong;
  candidateIndex: number;
  candidate: AheadCandidate;
}> {
  if (session.handAdded.length === 0) return [];
  const candidates = aheadCandidates(session, queue, queueIndex);
  if (candidates.length === 0) return [];
  const claimed = new Set<number>();
  const matched: Array<{
    entry: AddedSong;
    candidateIndex: number;
    candidate: AheadCandidate;
  }> = [];
  for (const entry of session.handAdded) {
    if (entry.where !== "next") continue;
    const at = candidates.findIndex(
      (candidate, index) =>
        !claimed.has(index) && isSameTrack(candidate.track, entry.track),
    );
    if (at < 0) continue;
    claimed.add(at);
    matched.push({ entry, candidateIndex: at, candidate: candidates[at]! });
  }
  for (const entry of session.handAdded) {
    if (entry.where !== "later") continue;
    let at = -1;
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const candidate = candidates[index];
      if (
        candidate &&
        !claimed.has(index) &&
        isSameTrack(candidate.track, entry.track)
      ) {
        at = index;
        break;
      }
    }
    if (at < 0) continue;
    claimed.add(at);
    matched.push({ entry, candidateIndex: at, candidate: candidates[at]! });
  }
  return matched.sort(
    (left, right) => left.candidateIndex - right.candidateIndex,
  );
}

/** Added songs that are still ahead, one per copy, in queue order. */
function addedAhead(session: PlaybackSession): Track[] {
  const { queue, queueIndex } = getState().playback;
  return matchAdded(session, queue, queueIndex).map(({ entry }) => entry.track);
}

/** Added songs a new Play would drop, including any it is still re-adding. */
export function waitingSongs(session: PlaybackSession): Track[] {
  return [...session.keptPending, ...addedAhead(session)];
}

export function rememberAdded(
  session: PlaybackSession,
  songs: readonly Track[],
  where: "next" | "later" = "next",
): void {
  session.handAdded = [
    ...session.handAdded,
    ...songs.map((track) => {
      const { autoplay: _autoplay, ...song } = track;
      return { track: song as Track, where };
    }),
  ];
}

/** Forgets one copy of a song that became the current song. */
export function forgetAdded(session: PlaybackSession, song: Track): void {
  const at = session.handAdded.findIndex((entry) =>
    isSameTrack(entry.track, song),
  );
  if (at >= 0) {
    session.handAdded = session.handAdded.filter((_, index) => index !== at);
  }
}

/** Forgets one exact added-song entry after its row was removed. */
export function forgetAddedEntry(
  session: PlaybackSession,
  entry: AddedSong,
): void {
  session.handAdded = session.handAdded.filter((current) => current !== entry);
}

/** Which hand-added copies are in the upcoming provider queue, by position. */
export function addedQueuePositions(
  session: PlaybackSession,
  queue: readonly Track[],
  queueIndex: number,
): Map<number, AddedSong> {
  const positions = new Map<number, AddedSong>();
  for (const { entry, candidate } of matchAdded(session, queue, queueIndex)) {
    if (candidate.queueIndex !== undefined) {
      positions.set(candidate.queueIndex, entry);
    }
  }
  return positions;
}

/** After a removal, a clear or a jump, only songs still ahead are waiting. */
export function pruneAdded(session: PlaybackSession): void {
  // A queue still being set up does not show what is ahead yet.
  if (session.queueSetup) return;
  const { queue, queueIndex } = getState().playback;
  session.handAdded = matchAdded(session, queue, queueIndex).map(
    ({ entry }) => entry,
  );
}

/** Watches the queue and forgets each added song as it starts. */
export function watchAddedSongs(session: PlaybackSession): () => void {
  const positions = (
    state: ReturnType<typeof getState>["playback"],
  ): Map<AddedSong, number> => {
    const map = new Map<AddedSong, number>();
    for (const { entry, candidate } of matchAdded(
      session,
      state.queue,
      state.queueIndex,
    )) {
      if (candidate.queueIndex !== undefined) {
        map.set(entry, candidate.queueIndex);
      }
    }
    return map;
  };
  let seen = getState().playback;
  let ahead = positions(seen);
  return subscribe(() => {
    const now = getState().playback;
    if (
      now.queue === seen.queue &&
      now.queueIndex === seen.queueIndex &&
      now.current === seen.current
    ) {
      return;
    }
    const previous = seen;
    seen = now;
    if (session.queueSetup) {
      ahead = positions(now);
      return;
    }
    const nextAhead = positions(now);
    const queueChanged =
      previous.queue.length !== now.queue.length ||
      now.queue.some(
        (track, index) =>
          !previous.queue[index] || !isSameTrack(track, previous.queue[index]),
      );
    // An added copy that is now at or behind the playing song has played or
    // been passed; a different copy becoming current leaves it ahead. When the
    // queue itself changed, use the copy's new position so a reorder or index
    // jump does not forget a song still ahead.
    const kept = session.handAdded.filter((entry) => {
      const oldAt = ahead.get(entry);
      const newAt = nextAhead.get(entry);
      if (queueChanged) {
        if (newAt !== undefined) return newAt > now.queueIndex;
        if (oldAt !== undefined) return false;
        return true;
      }
      return oldAt === undefined || oldAt > now.queueIndex;
    });
    if (kept.length !== session.handAdded.length) {
      session.handAdded = kept;
    }
    ahead = nextAhead;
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
