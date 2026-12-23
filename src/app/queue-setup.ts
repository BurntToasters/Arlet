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

/** Marks provider queue setup as running until the returned release runs. */
export function beginQueueSetup(session: QueueSetupOwner): () => void {
  const generation = ++session.queueSetupGeneration;
  let settle = (): void => {};
  session.queueSetup = new Promise<void>((resolve) => {
    settle = resolve;
  });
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
 * superseded; a failed clear never fails the waiting Play.
 */
export async function waitForCleanClear(
  session: CleanClearOwner,
  isCurrent: () => boolean,
): Promise<boolean> {
  while (session.cleanClear) {
    const clear = session.cleanClear;
    try {
      await clear;
    } catch {
      // The clear reports its own failure; it must not fail this Play.
    }
    if (!isCurrent()) return false;
  }
  return true;
}
