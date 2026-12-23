import { SET_QUEUE_WAIT_MS, settledWithin } from "../musickit/player.ts";

/**
 * Provider queue setup shared by Play and Play Next/Play Later. A Play
 * replaces the provider queue; an insert started while that setup runs must
 * wait for it and plan against the new queue instead of the one being
 * replaced. The generation also lets an insert abort if another setup starts
 * while its provider calls are in flight.
 */
export interface QueueSetupOwner {
  queueSetupGeneration: number;
  queueSetup: Promise<void> | undefined;
}

/** The provider calls of an in-flight Clean clear, if any. */
export interface CleanClearOwner {
  cleanClear: Promise<void> | undefined;
}

/**
 * The user's Shuffle setting while a station plays, per MusicKit instance. A
 * station reads shuffle off and ignores writes, so the setting is kept here
 * until a songs Play applies it.
 */
export const stationShuffle = new WeakMap<object, boolean>();

/** Ends the wait on each owner's latest setup. */
const setupSettlers = new WeakMap<QueueSetupOwner, () => void>();

/** Marks provider queue setup as running until the returned release runs. */
export function beginQueueSetup(session: QueueSetupOwner): () => void {
  const generation = ++session.queueSetupGeneration;
  const settlePrevious = setupSettlers.get(session);
  let settle = (): void => {};
  session.queueSetup = new Promise<void>((resolve) => {
    settle = resolve;
  });
  setupSettlers.set(session, settle);
  // Waiters move on to the newer setup, so one that is stuck holds nobody.
  settlePrevious?.();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    settle();
    if (session.queueSetupGeneration === generation) {
      session.queueSetup = undefined;
    }
  };
}

/**
 * Waits for an in-flight Clean clear's provider calls to settle before a new
 * Play sets its queue. Returns false once `isCurrent` reports the Play was
 * superseded; a failed clear never fails the waiting Play, and one that never
 * settles is passed over.
 */
export async function waitForCleanClear(
  session: CleanClearOwner,
  isCurrent: () => boolean,
): Promise<boolean> {
  while (session.cleanClear) {
    const clear = session.cleanClear;
    // The clear reports its own failure, so only its end matters here.
    await settledWithin(clear, SET_QUEUE_WAIT_MS);
    if (!isCurrent()) return false;
    if (session.cleanClear === clear) session.cleanClear = undefined;
  }
  return true;
}
