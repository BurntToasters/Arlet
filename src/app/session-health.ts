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
/** How long before expiry a newer access token is looked for and announced. */
export const TOKEN_EXPIRY_WARNING_DAYS = 14;

/**
 * "reloading": a new token is being applied. "pending": not known yet.
 * "unchanged": the newest token is the one already in use.
 */
export type DeveloperTokenRefresh = "reloading" | "pending" | "unchanged";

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
 * is tried before the sign-in is blamed.
 */
export function createDeveloperTokenRetry(
  dependencies: DeveloperTokenRetryDependencies,
): () => Promise<DeveloperTokenRefresh> {
  let applying = false;
  let last = readRefresh();
  return async () => {
    if (applying) return "reloading";
    const at = dependencies.now();
    if (last && at - last.at < TOKEN_REFRESH_INTERVAL_MS) {
      return last.fetched ? "unchanged" : "pending";
    }
    last = { at, fetched: false };
    writeRefresh(last);
    let token: string;
    try {
      token = await dependencies.fetch();
    } catch {
      dependencies.log("Apple Music access could not be refreshed.");
      return "pending";
    }
    last = { at, fetched: true };
    writeRefresh(last);
    if (!token || token === dependencies.current()) return "unchanged";
    applying = true;
    dependencies.log("Apple Music access was renewed. Reloading to use it.");
    dependencies.apply();
    return "reloading";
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
  /** Looks for a newer developer token, and applies one. */
  retryDeveloperToken(): Promise<DeveloperTokenRefresh>;
  /** One catalog request, which needs only the developer token. */
  probeDeveloperToken(): Promise<unknown>;
  /** Apple refuses Arlet's own token, and there is no newer one. */
  onAccessRefused(): void;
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
  /** A sign-in failed: the developer token may be the reason. */
  checkDeveloperToken(): Promise<void>;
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

  /** True once Apple refuses a catalog request too: not the user's sign-in. */
  const developerTokenRefused = async (): Promise<boolean> => {
    try {
      await dependencies.probeDeveloperToken();
      return false;
    } catch (error) {
      return httpStatusOf(error) === 401;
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
    // MusicKit drops its token on any 401, then no probe can succeed.
    const held = dependencies.musicKitAuthorized();
    if (held) {
      const at = dependencies.now();
      if (at - lastProbeAt < PROBE_COOLDOWN_MS) return Promise.resolve();
      lastProbeAt = at;
    }
    const flight = { epoch, promise: Promise.resolve() };
    inFlight = flight;
    /** The requests below take a while; the account may have changed. */
    const stale = (): boolean =>
      dependencies.epoch() !== epoch || !dependencies.active();
    /** True when the developer token explains the refusal. */
    const developerTokenAtFault = async (
      refresh: DeveloperTokenRefresh,
    ): Promise<boolean> => {
      if (refresh === "reloading") return true;
      if (stale() || !(await developerTokenRefused())) return false;
      if (!stale()) dependencies.onAccessRefused();
      return true;
    };
    const lostToken = async (): Promise<void> => {
      const refresh = await dependencies.retryDeveloperToken();
      if (stale() || (await developerTokenAtFault(refresh)) || stale()) return;
      dependencies.onExpired("MusicKit no longer holds a user token");
    };
    const probeSignIn = async (): Promise<void> => {
      try {
        await dependencies.probe();
        if (!stale()) dependencies.log("Sign-in check passed.");
      } catch (error) {
        if (stale()) return;
        const status = httpStatusOf(error);
        const reason = musicKitReasonOf(error);
        if (status === 401) {
          const refresh = await dependencies.retryDeveloperToken();
          if (refresh === "pending") return;
          if (await developerTokenAtFault(refresh)) return;
        }
        if (stale()) return;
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
      }
    };
    flight.promise = (async () => {
      try {
        await (held ? probeSignIn() : lostToken());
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
    async checkDeveloperToken(): Promise<void> {
      if (dependencies.developerTokenExpired()) return;
      const epoch = dependencies.epoch();
      const refresh = await dependencies.retryDeveloperToken();
      if (refresh !== "unchanged" || !(await developerTokenRefused())) return;
      if (dependencies.epoch() === epoch) dependencies.onAccessRefused();
    },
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
