import { isRateLimited, retryAfterMs } from "./catalog.ts";

/** Waits between tries of a rate-limited write when Apple names none. */
const RATE_LIMIT_WAITS_MS = [2_000, 5_000, 10_000];

/**
 * Sends a write again only after a 429: Apple rejected it, so nothing can be
 * duplicated. Any other failure may have been applied and is not retried.
 */
export async function sendWhenAllowed<T>(
  send: () => Promise<T>,
  stillWanted: () => boolean,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      const wait = RATE_LIMIT_WAITS_MS[attempt];
      if (wait === undefined || !isRateLimited(error)) throw error;
      await new Promise((resolve) =>
        setTimeout(resolve, retryAfterMs(error) ?? wait),
      );
      // The account may have changed during the wait.
      if (!stillWanted()) throw error;
    }
  }
}
