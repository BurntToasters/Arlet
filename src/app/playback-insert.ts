import { MAX_QUEUE_LENGTH, appendTargetIndex } from "./queue-window.ts";
import {
  queueDescriptorsForTracks,
  queueOptionsForTracks,
  readMusicKitQueue,
  syncMusicKitQueue,
} from "../musickit/player.ts";
import { normalizeTrack } from "../musickit/normalize.ts";
import type { Track } from "../domain/music.ts";
import {
  findRestrictedDrops,
  restrictedSkipNotice,
} from "./restricted-drops.ts";
import {
  skippedMessage,
  unresolvedIds,
  withResolvableTracks,
} from "../musickit/unresolved.ts";
import { musicKitReasonOf } from "../musickit/errors.ts";
import { resolveCleanTracks } from "../musickit/catalog.ts";
import {
  reportActionError,
  reportNotice,
} from "../components/action-errors.ts";
import { getState, setQueue, setQueueSnapshot } from "../state.ts";
import {
  errorMessage,
  materializeTracks,
  sameTrackIds,
  trackIds,
} from "./controller-support.ts";
import type { PlaybackContext } from "./playback.ts";

type QueueInsertMethod = "playNext" | "playLater";

/**
 * The inserted songs MusicKit kept under a content restriction. MusicKit drops
 * explicit songs from an insert without reporting them, so the provider queue
 * is compared with what was queued. Nothing is removed unless the provider
 * already holds this insert (MusicKit can acknowledge an insert before it
 * publishes its queue) and its queue can be read.
 */
function keptInsertedSongs(
  instance: MusicKit.MusicKitInstance,
  before: readonly Track[],
  inserted: readonly Track[],
): { kept: Track[]; dropped: number } {
  const provider = readMusicKitQueue(instance);
  if (!provider) return { kept: [...inserted], dropped: 0 };
  const { dropped, missing } = findRestrictedDrops(
    [...before, ...inserted],
    provider.items.map((item) => normalizeTrack(item)),
  );
  const offset = before.length;
  const newDropped = new Set(
    dropped.filter((index) => index >= offset).map((index) => index - offset),
  );
  const newMissing = missing.filter((index) => index >= offset);
  const matched = inserted.length - newDropped.size - newMissing.length;
  if (matched === 0 || newMissing.length > 0) {
    return { kept: [...inserted], dropped: 0 };
  }
  return {
    kept: inserted.filter((_, index) => !newDropped.has(index)),
    dropped: newDropped.size,
  };
}

/** Shown when a station is playing; MusicKit has no queue to insert into. */
export const STATION_INSERT_MESSAGE =
  "Play next and Play later aren't available while a station is playing.";

/**
 * Play Next and Play Later. Built on the shared playback context; an empty
 * queue is handed to `playTracks` instead.
 */
export function createQueueInsert(
  context: PlaybackContext,
  deps: {
    playTracks: (tracks: readonly Track[]) => Promise<unknown>;
    playLast: (tracks: readonly Track[]) => boolean;
  },
) {
  const { requireMusic, log } = context;
  const { playTracks, playLast } = deps;

  /**
   * Play Next / Play Later. The local snapshot is captured before crossing
   * the provider boundary: a queue event can replace app state while the
   * call is awaiting, so a post-await read would lose the insertion index
   * when MusicKit does not expose its queue yet. Resolves to the songs
   * actually inserted; `quiet` logs skipped songs instead of showing a toast.
   */
  const insertTracks = async (
    method: QueueInsertMethod,
    tracks: readonly Track[] | readonly string[],
    options: { quiet?: boolean; isCurrent?: () => boolean } = {},
  ): Promise<Track[]> => {
    const playIntent = context.session.playIntent;
    // Refills belong to the queue generation they extend. Manual insertions
    // belong to the play intent that was current when the user started them.
    const isCurrent =
      options.isCurrent ?? (() => context.session.playIntent === playIntent);
    const ids = trackIds(tracks);
    if (ids.length === 0) throw new Error("At least one song is required.");
    if (!isCurrent()) return [];
    // A station's MusicKit queue refuses inserts, so none is sent. Background
    // refills stop quietly; a user's request gets the toast.
    if (context.session.station !== undefined) {
      if (!options.quiet) reportActionError(new Error(STATION_INSERT_MESSAGE));
      return [];
    }
    const allTracks = materializeTracks(tracks);
    // Same request limit as playTracks; the first songs are kept in order.
    let requestedTracks = allTracks.slice(0, MAX_QUEUE_LENGTH);
    if (requestedTracks.length < allTracks.length) {
      log(
        `Added the first ${requestedTracks.length} of ${allTracks.length} songs to stay within Apple's request limits.`,
      );
    }
    if (getState().settings.explicitContent === "clean") {
      const clean = await resolveCleanTracks(
        context.getMusic(),
        requestedTracks,
      );
      if (!isCurrent()) return [];
      requestedTracks = clean.tracks;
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
      if (requestedTracks.length === 0) return [];
    }
    // A Play may still be replacing the provider queue. Wait for that setup so
    // the snapshot below is the queue the user will actually hear. The settled
    // generation then gates every write: a newer setup aborts this insert.
    while (context.session.queueSetup) {
      await context.session.queueSetup;
      if (!isCurrent()) return [];
    }
    const setupGeneration = context.session.queueSetupGeneration;
    const setupCurrent = (): boolean =>
      context.session.queueSetupGeneration === setupGeneration;
    const current = (): boolean => isCurrent() && setupCurrent();
    const currentQueue = getState().playback.queue;
    const currentIndex = getState().playback.queueIndex;
    if (currentQueue.length === 0) {
      await playTracks(requestedTracks);
      return requestedTracks;
    }
    const beforeQueue = [...currentQueue];
    const snapshotIndex = Math.max(
      0,
      Math.min(currentIndex, beforeQueue.length - 1),
    );
    // A restored queue has no MusicKit queue until Play, so only the saved
    // snapshot changes. Provider calls would otherwise hit an empty queue.
    const restoring = getState().playback.pendingRestore !== undefined;
    // A user's Play Later goes after songs still waiting to be queued. Refills
    // and shuffle pass `quiet`, and add to MusicKit's queue.
    if (
      method === "playLater" &&
      !options.quiet &&
      !restoring &&
      typeof tracks[0] !== "string" &&
      playLast(requestedTracks)
    ) {
      return requestedTracks;
    }
    const instance = restoring
      ? undefined
      : (requireMusic() as unknown as Record<string, unknown>);
    const insert = instance?.[method];
    if (instance && typeof insert !== "function") {
      throw new Error(
        method === "playNext"
          ? "Play next is not available right now."
          : "Play later is not available right now.",
      );
    }
    const byId = typeof tracks[0] === "string";
    // One unavailable song would otherwise reject the whole insertion.
    let resolved: Awaited<ReturnType<typeof withResolvableTracks>>;
    try {
      resolved = await withResolvableTracks(
        requestedTracks,
        async (attempt) => {
          if (!instance || typeof insert !== "function") return;
          // The owner may have changed while this insertion was waiting.
          if (!current()) {
            throw new Error("Queue request is no longer current.");
          }
          const run = (queueOptions: MusicKit.QueueOptions): Promise<void> =>
            (insert as (options: MusicKit.QueueOptions) => Promise<void>).call(
              instance,
              queueOptions,
            );
          const attemptTracks = attempt.map((entry) => entry.track);
          if (
            getState().settings.explicitContent === "clean" &&
            attemptTracks.some((track) => track.explicit !== false)
          ) {
            throw new Error(
              "Clean was enabled while songs were being added. Try the queue action again.",
            );
          }
          // Song details skip MusicKit's lookup (one request per 16 songs).
          const detailed = byId
            ? undefined
            : queueDescriptorsForTracks(attemptTracks);
          if (detailed) {
            try {
              await run(detailed);
              return;
            } catch (error) {
              if (
                unresolvedIds(error) ||
                !current() ||
                musicKitReasonOf(error) === "UNSUPPORTED_ERROR"
              ) {
                throw error;
              }
              log(
                `Adding songs by details failed; using IDs: ${errorMessage(error)}`,
              );
            }
          }
          if (!current()) {
            throw new Error("Queue request is no longer current.");
          }
          await run(
            byId
              ? { songs: attemptTracks.map((track) => track.id) }
              : queueOptionsForTracks(attemptTracks),
          );
        },
        current,
      );
    } catch (error) {
      if (!current()) return [];
      // The station state can be stale: MusicKit may be on a station this
      // module has not recorded. Its refusal gets the same message.
      if (musicKitReasonOf(error) === "UNSUPPORTED_ERROR") {
        log(`${method} refused by MusicKit: ${errorMessage(error)}`);
        reportActionError(new Error(STATION_INSERT_MESSAGE));
        return [];
      }
      throw error;
    }
    if (!current()) return [];
    const { entries, skipped } = resolved;
    const normalizedTracks = entries.map((entry) => entry.track);
    if (
      getState().settings.explicitContent === "clean" &&
      normalizedTracks.some((track) => track.explicit !== false)
    ) {
      throw new Error(
        "Clean was enabled while songs were being added. Try the queue action again.",
      );
    }
    if (skipped.length) {
      log(`Skipped ${skipped.length} unavailable songs.`);
      const message = skippedMessage(skipped.length);
      if (message && !options.quiet) reportActionError(new Error(message));
    }
    // Explicit songs MusicKit removed under a restriction are not in its queue,
    // so they are neither planned nor returned: a refill anchors on the last
    // song returned, and that song must be in the queue.
    const providerKept = instance
      ? keptInsertedSongs(
          instance as unknown as MusicKit.MusicKitInstance,
          beforeQueue,
          normalizedTracks,
        )
      : undefined;
    const kept = providerKept?.kept ?? normalizedTracks;
    if (providerKept && providerKept.dropped > 0) {
      const count = providerKept.dropped;
      log(
        `MusicKit removed ${count} explicit song${count === 1 ? "" : "s"} from the added songs as restricted.`,
      );
      if (!options.quiet) reportNotice(restrictedSkipNotice(count));
    }
    const expectedQueue = [...beforeQueue];
    let expectedIndex = snapshotIndex;
    if (method === "playNext") {
      expectedQueue.splice(snapshotIndex + 1, 0, ...kept);
    } else {
      // MusicKit's playLater lands before the autoplay songs, not at the end.
      const at = appendTargetIndex(beforeQueue);
      expectedQueue.splice(at, 0, ...kept);
      // Songs inserted at or before the playing song move it along.
      if (at <= snapshotIndex) expectedIndex += kept.length;
    }
    if (!instance) {
      setQueue(expectedQueue, expectedIndex);
      return kept;
    }
    // A replaced queue or a moved selection happened during the await. It is
    // newer than this insertion, so the captured snapshot must not overwrite
    // it. A queue setup that started meanwhile owns the provider now, so its
    // new queue must not be replaced by this insert's snapshot either.
    const latest = getState().playback;
    if (
      !current() ||
      !sameTrackIds(latest.queue, beforeQueue) ||
      latest.queueIndex !== currentIndex
    ) {
      return kept;
    }
    const synced = syncMusicKitQueue(
      instance as unknown as MusicKit.MusicKitInstance,
    );
    // MusicKit can acknowledge the operation before publishing its updated
    // queue. Keep the provider snapshot when it contains the requested
    // mutation; otherwise use the captured local snapshot deterministically
    // until queueItemsDidChange reports the authoritative queue.
    if (synced && sameTrackIds(getState().playback.queue, expectedQueue)) {
      return kept;
    }
    setQueueSnapshot(expectedQueue, expectedIndex);
    return kept;
  };

  return { insertTracks };
}

export type InsertTracks = ReturnType<typeof createQueueInsert>["insertTracks"];
