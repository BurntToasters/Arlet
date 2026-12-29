import type { PlaybackState } from "../domain/music.ts";
import { musicKitReasonOf } from "../musickit/errors.ts";

/**
 * MusicKit reasons that belong to one song. Account-wide failures
 * (subscription, sign-in, DRM licence, device limit, network) are left out:
 * every song would fail the same way, so skipping would only race the queue.
 */
const SKIPPABLE_REASONS = new Set([
  "CONTENT_UNAVAILABLE",
  "CONTENT_RESTRICTED",
  "CONTENT_UNSUPPORTED",
  "NOT_FOUND",
]);

/** Consecutive failures skipped before playback stops on the error. */
export const MAX_CONSECUTIVE_SKIPS = 3;

export interface AutoSkipDependencies {
  readPlayback(): Pick<
    PlaybackState,
    "current" | "queue" | "queueIndex" | "repeatMode" | "queueRest"
  >;
  skipToNext(): Promise<void>;
  notify(message: string): void;
  log(message: string): void;
  /**
   * True while a Play is still setting up its queue. MusicKit reports a
   * restriction synchronously inside setQueue, before that Play has settled
   * which songs it kept, so the Play path reports it instead.
   */
  isPlaySetupPending(): boolean;
}

export interface AutoSkip {
  /**
   * Returns true when the failing song was skipped. `fromStart` marks a start
   * the user asked for, which is reported after its setup is done.
   */
  onPlaybackError(error: unknown, options?: { fromStart?: boolean }): boolean;
  /** Real playback resets the consecutive-failure count. */
  onPlaying(): void;
  /** A fresh song choice starts a new run of skips. */
  reset(): void;
}

/** Skips a song that fails when it starts, like Apple Music does. */
export function createAutoSkip(dependencies: AutoSkipDependencies): AutoSkip {
  let consecutive = 0;
  let pending: { error: unknown; options: { fromStart?: boolean } } | undefined;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let restWaitStartedAt: number | undefined;

  const clearPending = (): void => {
    pending = undefined;
    if (pendingTimer !== undefined) clearTimeout(pendingTimer);
    pendingTimer = undefined;
    restWaitStartedAt = undefined;
  };

  const skipFailed = (
    error: unknown,
    options: { fromStart?: boolean } = {},
  ): boolean => {
    const reason = musicKitReasonOf(error);
    if (!reason || !SKIPPABLE_REASONS.has(reason)) return false;
    if (
      reason === "CONTENT_RESTRICTED" &&
      !options.fromStart &&
      dependencies.isPlaySetupPending()
    ) {
      return false;
    }
    const { current, queue, queueIndex, repeatMode } =
      dependencies.readPlayback();
    const hasNext =
      queueIndex < queue.length - 1 ||
      (repeatMode === "all" && queue.length > 1);
    if (!hasNext || consecutive >= MAX_CONSECUTIVE_SKIPS) return false;
    consecutive += 1;
    const title = current?.title ?? "A song";
    dependencies.log(`Skipping unplayable song (${reason}).`);
    dependencies.notify(
      reason === "CONTENT_RESTRICTED"
        ? `Skipped “${title}” because Apple Music restricted this song.`
        : `Skipped “${title}” because it can't be played.`,
    );
    void dependencies.skipToNext().catch((skipError: unknown) => {
      dependencies.log(
        `Skip after playback error failed: ${
          skipError instanceof Error ? skipError.message : String(skipError)
        }`,
      );
    });
    return true;
  };

  /**
   * A Play still setting up has only its first batch queued; the rest joins
   * once the queue is in. A failure reported now is skipped after that, or
   * the skip would see a shortened queue and stop at the batch's end.
   */
  const waitForQueue = (): void => {
    pendingTimer = undefined;
    if (!pending) return;
    if (dependencies.isPlaySetupPending()) {
      restWaitStartedAt = undefined;
      pendingTimer = setTimeout(waitForQueue, 10);
      return;
    }
    if ((dependencies.readPlayback().queueRest ?? 0) > 0) {
      restWaitStartedAt ??= Date.now();
      if (Date.now() - restWaitStartedAt < 1000) {
        pendingTimer = setTimeout(waitForQueue, 10);
        return;
      }
    }
    const entry = pending;
    pending = undefined;
    restWaitStartedAt = undefined;
    skipFailed(entry.error, entry.options);
  };

  const defer = (error: unknown, options: { fromStart?: boolean }): boolean => {
    pending = { error, options };
    pendingTimer ??= setTimeout(waitForQueue, 0);
    return true;
  };

  return {
    onPlaybackError(error, options = {}): boolean {
      const reason = musicKitReasonOf(error);
      if (!reason || !SKIPPABLE_REASONS.has(reason)) return false;
      if (!options.fromStart && dependencies.isPlaySetupPending()) {
        if (reason === "CONTENT_RESTRICTED") return false;
        return defer(error, options);
      }
      if (options.fromStart) clearPending();
      return skipFailed(error, options);
    },
    onPlaying(): void {
      consecutive = 0;
    },
    reset(): void {
      consecutive = 0;
      clearPending();
    },
  };
}
