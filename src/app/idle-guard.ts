import { getState, subscribe } from "../state.ts";

/**
 * Playback that runs this long with no user activity is paused. Written as a
 * literal so E2E can map the setTimeout delay to a short one by its value.
 */
export const IDLE_PLAYBACK_LIMIT_MS = 14_400_000;

const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel"] as const;

export interface IdleGuard {
  /**
   * Clears a remembered expiry and re-arms the timer when playback is
   * `playing` or a timer is already running, so input during a song change
   * still counts as activity. Called for user input and for every playback
   * command.
   */
  noteActivity(): void;
  dispose(): void;
}

/**
 * Calls `onIdle` once playback has been `playing` for IDLE_PLAYBACK_LIMIT_MS
 * with no activity. One timer only, so a pause cannot fire twice.
 *
 * The timer is cleared only by `paused`, the user's own pause, because there
 * is nothing to cap then. `loading`, `stopped` and `idle` leave it running, so
 * the 4-hour count spans song changes (MusicKit reports `loading` between
 * songs). When the timer expires while playback is not `playing`, the expiry
 * is remembered and `onIdle` runs as soon as playback is `playing` again with
 * no activity in between; `paused` and `noteActivity()` clear the remembered
 * expiry. Invocation from a state change is deferred and re-checked, so it is
 * safe inside a state subscriber and never runs after `dispose()`.
 */
export function createIdleGuard(onIdle: () => void): IdleGuard {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  let scheduled = false;
  let disposed = false;

  const clear = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const fireIfWanted = (): void => {
    if (disposed || !expired || getState().playback.status !== "playing") {
      return;
    }
    expired = false;
    onIdle();
  };
  const scheduleOnIdle = (): void => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      fireIfWanted();
    });
  };
  const arm = (): void => {
    clear();
    expired = false;
    timer = setTimeout(() => {
      timer = undefined;
      expired = true;
      if (getState().playback.status === "playing") fireIfWanted();
    }, IDLE_PLAYBACK_LIMIT_MS);
  };
  const noteActivity = (): void => {
    expired = false;
    if (getState().playback.status === "playing" || timer !== undefined) arm();
  };
  const sync = (): void => {
    const status = getState().playback.status;
    if (status === "paused") {
      expired = false;
      clear();
    } else if (status === "playing") {
      if (expired) scheduleOnIdle();
      else if (timer === undefined) arm();
    }
  };

  const unsubscribe = subscribe(sync);
  const target = typeof window === "undefined" ? undefined : window;
  const onInput = (): void => noteActivity();
  for (const event of ACTIVITY_EVENTS) {
    target?.addEventListener(event, onInput, { passive: true });
  }
  sync();

  return {
    noteActivity,
    dispose(): void {
      disposed = true;
      expired = false;
      clear();
      unsubscribe();
      for (const event of ACTIVITY_EVENTS) {
        target?.removeEventListener(event, onInput);
      }
    },
  };
}
