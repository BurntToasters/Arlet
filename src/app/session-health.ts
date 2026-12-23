import { httpStatusOf, musicKitReasonOf } from "../musickit/errors.ts";

/** Least time between two verification probes. */
export const PROBE_COOLDOWN_MS = 30_000;

/** MusicKit reasons that can mean the user token is dead. */
const SUSPECT_REASONS = new Set([
  "AUTHORIZATION_ERROR",
  "UNAUTHORIZED_ERROR",
  "ACCESS_DENIED",
  "TOKEN_EXPIRED",
  "MEDIA_LICENSE",
]);
const REJECTED_REASONS = new Set(["UNAUTHORIZED_ERROR", "ACCESS_DENIED"]);

/** Least time between two fetches of the hosted token after a 401. */
export const TOKEN_REFRESH_INTERVAL_MS = 5 * 60_000;
/** Survives the reload a new token triggers, so the limit holds across it. */
const TOKEN_REFRESH_KEY = "arlet-developer-token-refresh";

export interface DeveloperTokenRetryDependencies {
  /** The token MusicKit was configured with. */
  current(): string | undefined;
  /** Asks native for the hosted token again, ahead of its expiry. */
  fetch(): Promise<string>;
  /** Restarts MusicKit, which is how it takes a new token. */
  apply(): void;
  now(): number;
  log(message: string): void;
}

interface TokenRefresh {
  at: number;
  fetched: boolean;
}

function readRefresh(): TokenRefresh | undefined {
  try {
    const value: unknown = JSON.parse(
      sessionStorage.getItem(TOKEN_REFRESH_KEY) ?? "null",
    );
    const record = value as Partial<TokenRefresh> | null;
    return typeof record?.at === "number"
      ? { at: record.at, fetched: record.fetched === true }
      : undefined;
  } catch {
    return undefined;
  }
}

function writeRefresh(refresh: TokenRefresh): void {
  try {
    sessionStorage.setItem(TOKEN_REFRESH_KEY, JSON.stringify(refresh));
  } catch {
    // Without storage a reload forgets the limit; an unchanged token still
    // ends the retries.
  }
}

/**
 * Apple answers 401 when it is the developer token it refuses, so a newer one
 * is tried before the sign-in is blamed. Resolves true while that is still
 * open, and false once a freshly fetched token is the one already refused.
 */
export function createDeveloperTokenRetry(
  dependencies: DeveloperTokenRetryDependencies,
): () => Promise<boolean> {
  let applying = false;
  let last = readRefresh();
  return async () => {
    if (applying) return true;
    const at = dependencies.now();
    if (last && at - last.at < TOKEN_REFRESH_INTERVAL_MS) return !last.fetched;
    last = { at, fetched: false };
    writeRefresh(last);
    let token: string;
    try {
      token = await dependencies.fetch();
    } catch {
      dependencies.log("Apple Music access could not be refreshed.");
      return true;
    }
    last = { at, fetched: true };
    writeRefresh(last);
    if (!token || token === dependencies.current()) return false;
    applying = true;
    dependencies.log("Apple Music access was renewed. Reloading to use it.");
    dependencies.apply();
    return true;
  };
}

/**
 * True once the embedded developer token has run out. Apple then refuses
 * every request, including the sign-in probe, so that refusal says nothing
 * about the user's sign-in.
 */
export function isDeveloperTokenExpired(
  expiresAt: number | undefined,
  now: number,
): boolean {
  return expiresAt !== undefined && expiresAt <= now;
}

export interface SessionHealthDependencies {
  /** One cheap user-scoped request, sent past the expiry guard. */
  probe(): Promise<unknown>;
  /** The probe was refused with 401 or 403. */
  onExpired(reason: string): void;
  /** True while a 401 may still be the developer token's fault. */
  retryDeveloperToken(): Promise<boolean>;
  /** An expired developer token makes probe refusals meaningless. */
  developerTokenExpired(): boolean;
  /** False when expiry is already known or sign-in is in flux. */
  active(): boolean;
  /** Account ownership for probes and deferred checks. */
  epoch(): number;
  /** MusicKit's own `isAuthorized`; false means it holds no user token. */
  musicKitAuthorized(): boolean;
  now(): number;
  log(message: string): void;
}

export interface SessionHealth {
  /** Flags an error that may mean an expired sign-in, then verifies once. */
  suspect(error: unknown, path?: string): void;
  verify(): Promise<void>;
  /**
   * Runs the check a sign-in in progress deferred. Errors from requests sent
   * while it finished would otherwise never be looked at again.
   */
  afterTransition(): Promise<void>;
}

/**
 * A single forbidden resource or a dropped connection must not read as an
 * expired sign-in, so a suspect error only triggers one rate-limited probe,
 * and only a 401 or 403 from that probe counts.
 */
export function createSessionHealth(
  dependencies: SessionHealthDependencies,
): SessionHealth {
  let inFlight: { epoch: number; promise: Promise<void> } | undefined;
  let lastProbeAt = Number.NEGATIVE_INFINITY;
  let lastProbeEpoch = dependencies.epoch();
  /** A suspect error arrived while a sign-in was still in progress. */
  let deferredEpoch: number | undefined;

  const syncEpoch = (epoch: number): void => {
    if (lastProbeEpoch !== epoch) {
      lastProbeEpoch = epoch;
      lastProbeAt = Number.NEGATIVE_INFINITY;
    }
    if (deferredEpoch !== undefined && deferredEpoch !== epoch) {
      deferredEpoch = undefined;
    }
  };

  const verify = (): Promise<void> => {
    const epoch = dependencies.epoch();
    syncEpoch(epoch);
    if (dependencies.developerTokenExpired()) return Promise.resolve();
    if (inFlight?.epoch === epoch) return inFlight.promise;
    if (!dependencies.active()) {
      deferredEpoch = epoch;
      return Promise.resolve();
    }
    deferredEpoch = undefined;
    if (!dependencies.musicKitAuthorized()) {
      // MusicKit already dropped the token, so no probe can succeed.
      if (dependencies.epoch() === epoch && dependencies.active()) {
        dependencies.onExpired("MusicKit no longer holds a user token");
      }
      return Promise.resolve();
    }
    const at = dependencies.now();
    if (at - lastProbeAt < PROBE_COOLDOWN_MS) return Promise.resolve();
    lastProbeAt = at;
    const flight = { epoch, promise: Promise.resolve() };
    inFlight = flight;
    flight.promise = (async () => {
      try {
        await dependencies.probe();
        if (dependencies.epoch() === epoch && dependencies.active()) {
          dependencies.log("Sign-in check passed.");
        }
      } catch (error) {
        if (dependencies.epoch() !== epoch || !dependencies.active()) return;
        const status = httpStatusOf(error);
        const reason = musicKitReasonOf(error);
        if (status === 401 && (await dependencies.retryDeveloperToken())) {
          return;
        }
        // The token fetch above takes a while; the account may have changed.
        if (dependencies.epoch() !== epoch || !dependencies.active()) return;
        if (
          status === 401 ||
          status === 403 ||
          (reason !== undefined && REJECTED_REASONS.has(reason))
        ) {
          dependencies.onExpired(
            `Apple rejected the sign-in (${status ?? reason})`,
          );
        } else {
          dependencies.log("Sign-in check inconclusive; keeping the session.");
        }
      } finally {
        // An older request must not clear a newer epoch's deduplication slot.
        if (inFlight === flight) inFlight = undefined;
      }
    })();
    return flight.promise;
  };

  return {
    suspect(error, path) {
      const reason = musicKitReasonOf(error);
      const status = httpStatusOf(error);
      const suspicious =
        (reason !== undefined && SUSPECT_REASONS.has(reason)) ||
        (path?.startsWith("/v1/me") === true &&
          (status === 401 || status === 403));
      if (suspicious) void verify();
    },
    verify,
    afterTransition(): Promise<void> {
      const epoch = dependencies.epoch();
      syncEpoch(epoch);
      if (deferredEpoch !== epoch) return Promise.resolve();
      // The deferred errors came from the new sign-in; an older probe's
      // cooldown must not hide them.
      lastProbeAt = Number.NEGATIVE_INFINITY;
      deferredEpoch = undefined;
      return verify();
    },
  };
}
