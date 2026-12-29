import {
  authorize,
  authPopupState,
  closeAuthPopup,
  focusAuthPopup,
  isAuthorized,
  unauthorize,
} from "../musickit/auth.ts";
import { configuredDeveloperToken } from "../musickit/bootstrap.ts";
import {
  probeUserToken,
  resolveMusicKitMusicRequest,
} from "../musickit/catalog.ts";
import type { AppleMusicLibraryClient } from "../musickit/library.ts";
import {
  ACCOUNT_DATA_CATEGORIES,
  beginAccountDataInvalidation,
  cancelAccountDataInvalidation,
  commitAccountDataInvalidation,
  completeAccountDataClear,
  settlePendingAccountData,
  storedBlockedAccountData,
  type AccountDataCategory,
} from "../platform/account-data.ts";
import type { PinnedPlaylist } from "../domain/music.ts";
import { registerSensitiveValue } from "../platform/redact.ts";
import {
  clearRecentSearches,
  getState,
  rememberSignedIn,
  resetState,
  setAccountSubscription,
  setAccountSummary,
  setAuthPending,
  setAuthState,
  setDeveloperTokenExpiry,
  setInitializationState,
  setPins,
  setSessionExpired,
} from "../state.ts";
import {
  reloadAfterDownload,
  safeErrorMessage,
  type ControllerContext,
} from "./controller-support.ts";
import type { InvokeFunction } from "./pins.ts";
import {
  createDeveloperTokenRetry,
  createSessionHealth,
  isDeveloperTokenExpired,
} from "./session-health.ts";
import type { createCollectionPlayback } from "./collection-playback.ts";
import type { createControllerPins } from "./controller-pins.ts";
import type { createDiscovery } from "./discovery.ts";
import type { LibraryLoader } from "./library-loader.ts";
import type { createPlayback } from "./playback.ts";
import type { createPlaybackSession } from "./playback-session.ts";
import type { createRatings } from "./ratings.ts";
import type { createSleepTimer } from "./sleep-timer.ts";
import type { createStreamRelease } from "./stream-release.ts";
import type { createTrackNavigationResolver } from "../musickit/song-navigation.ts";

/** True when Apple rejected the signed-in session and the user must sign in again. */
export function isSessionExpired(): boolean {
  return (
    getState().auth.status === "authorized" &&
    getState().auth.sessionExpired === true
  );
}

export interface ControllerAccountDependencies {
  invokeFn: InvokeFunction;
  createLibraryClient(
    instance: MusicKit.MusicKitInstance,
  ): AppleMusicLibraryClient;
  library: Pick<
    LibraryLoader,
    "client" | "setClient" | "clearLibraryCache" | "ensureLibraryCache"
  >;
  pinning: Pick<
    ReturnType<typeof createControllerPins>,
    "reload" | "clearStored" | "restoreIfOwned"
  >;
  playbackSession: Pick<ReturnType<typeof createPlaybackSession>, "clear">;
  ratings: Pick<ReturnType<typeof createRatings>, "reset" | "syncCurrentTrack">;
  discovery: Pick<ReturnType<typeof createDiscovery>, "resetAccount">;
  playback: Pick<
    ReturnType<typeof createPlayback>,
    "cancelPendingPlayback" | "clearContinuation" | "forgetQueueMemory"
  >;
  /** Closes the queued songs question and drops its answer. */
  queueGate: { reset(): void };
  collections: Pick<ReturnType<typeof createCollectionPlayback>, "invalidate">;
  sleepTimer: Pick<ReturnType<typeof createSleepTimer>, "cancel">;
  streamRelease: Pick<
    ReturnType<typeof createStreamRelease>,
    "cancel" | "releaseNow"
  >;
  trackNavigation: Pick<
    ReturnType<typeof createTrackNavigationResolver>,
    "clear"
  >;
  /** Drops the per-account station lookups. */
  resetStations(): void;
  /** Reloads the current view after a successful re-auth. */
  refreshCurrentData(): Promise<void>;
}

export interface ControllerAccount {
  authorize(): Promise<void>;
  /**
   * Reauthorizes; the popup may change Apple IDs, so old account data is cleared.
   */
  reauthorize(): Promise<void>;
  signOut(): Promise<void>;
  /** Clears the pending sign-in at once; a late success still signs in. */
  cancelSignIn(): void;
  /** MusicKit reported an authorization change; a revoked session expires. */
  onMusicKitAuthorizationChange(instance: MusicKit.MusicKitInstance): void;
  /** Reports an error that may mean the Apple sign-in expired. */
  suspectSession(error: unknown, path?: string): void;
  /**
   * Asks MusicKit whether the account has a subscription. The status stays
   * "unknown" while the lookup runs and when it fails. Never rejects.
   */
  refreshSubscription(): Promise<void>;
  /** Bumped on sign-in and sign-out; work started earlier must not land. */
  generation(): number;
  /**
   * Startup: clears again each category a failed clear left fenced, and
   * releases its fence only on success. Never rejects.
   */
  retryBlockedAccountData(): Promise<void>;
  /**
   * Startup, once MusicKit is configured: decides a fence left by a process
   * that stopped with a sign-in window open. Never rejects.
   */
  settlePendingSignIn(instance: MusicKit.MusicKitInstance): Promise<void>;
}

interface SignInAttempt {
  abandoned: boolean;
  invalidatedBySignOut: boolean;
  /** Resolves once the attempt has ended, however it ended. */
  settled: Promise<void>;
}

/**
 * Sign-in, re-auth, sign-out, session expiry, and MusicKit authorization
 * changes. Every authorization popup is treated as a possible account change;
 * a successful one clears old account data before loading the new account.
 */
export function createControllerAccount(
  context: ControllerContext,
  deps: ControllerAccountDependencies,
): ControllerAccount {
  const { requireMusic, now, log } = context;
  const {
    library,
    pinning,
    playbackSession,
    ratings,
    discovery,
    playback,
    collections,
    sleepTimer,
    streamRelease,
    trackNavigation,
    queueGate,
  } = deps;

  /** Bumped on sign-in and sign-out; work started earlier must not land. */
  let accountGeneration = 0;
  /** Explicit logout intent; re-auth continuations started earlier must stop. */
  let signOutGeneration = 0;
  /** Sign-out work in progress, whose MusicKit auth events are our own. */
  let accountTransitions = 0;
  /** The attempt the user is waiting on; cancelSignIn abandons it. */
  let signInAttempt: SignInAttempt | undefined;
  /** Includes cancelled popups that may still authorize after their UI attempt ends. */
  const activeSignInAttempts = new Set<SignInAttempt>();

  /**
   * True while Arlet itself is signing in, out, or re-authorizing. An
   * abandoned attempt is no longer the current one, so it does not count.
   */
  const transitioning = (): boolean =>
    accountTransitions > 0 ||
    signInAttempt !== undefined ||
    getState().auth.pending === true;

  /**
   * Cancels everything tied to the current account. Sign-in runs it too,
   * because the popup may sign in a different Apple ID.
   */
  const resetAccountScope = (): void => {
    accountGeneration += 1;
    queueGate.reset();
    collections.invalidate();
    ratings.reset();
    discovery.resetAccount();
    playback.cancelPendingPlayback();
    // A timer armed for this account must not pause the next sign-in.
    sleepTimer.cancel();
    streamRelease.cancel();
    playback.clearContinuation();
    playback.forgetQueueMemory();
    // Library artist mappings belong to the previous account.
    deps.resetStations();
    trackNavigation.clear();
  };

  /** Local clear and log label for each persisted category. */
  const persistedClears: Record<
    AccountDataCategory,
    { label: string; clear: () => Promise<void> }
  > = {
    library: {
      label: "Library cache clear failed",
      clear: () => library.clearLibraryCache(),
    },
    pins: {
      label: "Pinned playlists clear failed",
      clear: () => pinning.clearStored(),
    },
    queue: {
      label: "Playback session clear failed",
      clear: () => playbackSession.clear(),
    },
  };

  /**
   * Clears each listed category independently and releases its fence only on
   * success. Every category is listed by default.
   */
  const clearPersistedAccountData = async (
    ownsClear: () => boolean = () => true,
    categories: readonly AccountDataCategory[] = ACCOUNT_DATA_CATEGORIES,
  ): Promise<void> => {
    const failures: string[] = [];
    await Promise.all(
      categories.map(async (category) => {
        const { label, clear } = persistedClears[category];
        try {
          await clear();
          // A later sign-out may have installed a newer durable fence while
          // this clear was in flight. Only its owning transition may release it.
          if (ownsClear()) completeAccountDataClear(category);
        } catch (error) {
          const message = safeErrorMessage(error);
          log(`${label}: ${message}`);
          failures.push(`${label}: ${message}`);
        }
      }),
    );
    if (failures.length > 0) {
      throw new Error(`Account data clear failed: ${failures.join("; ")}`);
    }
  };

  /** Clears fenced categories at startup, before any account is loaded. */
  const clearAtStartup = async (
    categories: readonly AccountDataCategory[],
  ): Promise<void> => {
    const generation = accountGeneration;
    // A sign-in or sign-out that starts during the clear installs its own
    // fence, so this clear must not release it.
    const ownsClear = (): boolean =>
      accountGeneration === generation && !transitioning();
    try {
      await clearPersistedAccountData(ownsClear, categories);
    } catch (error) {
      log(`Startup account data retry failed: ${safeErrorMessage(error)}`);
    }
  };

  const retryBlockedAccountData = async (): Promise<void> => {
    const blocked = storedBlockedAccountData();
    if (blocked.length === 0) return;
    log(`Retrying account data clear at startup: ${blocked.join(", ")}.`);
    await clearAtStartup(blocked);
  };

  const settlePendingSignIn = async (
    instance: MusicKit.MusicKitInstance,
  ): Promise<void> => {
    // MusicKit holds no token while its window is open, so none now means no
    // window finished. Anything but a clear "no" counts as an account change.
    const unchanged = instance.isAuthorized === false;
    try {
      const pending = settlePendingAccountData(unchanged);
      if (pending.length === 0) return;
      if (unchanged) {
        log("The last sign-in window never finished; account data is kept.");
        // Pins read as empty while they were fenced.
        await pinning.reload();
        return;
      }
      log("The last sign-in window finished; clearing the previous account.");
      clearRecentSearches();
      await clearAtStartup(pending);
    } catch (error) {
      log(`Account data stays fenced: ${safeErrorMessage(error)}`);
    }
  };

  /**
   * Local sign-out: drops the account's cached library, pins, and saved queue.
   * It never calls Apple, so it also serves a session Apple already ended.
   */
  const clearSignedInData = async (
    persistedClear: Promise<void>,
  ): Promise<void> => {
    let clearError: unknown;
    try {
      await persistedClear;
    } catch (error) {
      clearError = error;
    } finally {
      discovery.resetAccount();
      resetState();
      setPins([]);
      setInitializationState({ status: "ready" });
    }
    if (clearError) throw clearError;
  };

  const developerTokenExpired = (): boolean =>
    isDeveloperTokenExpired(getState().developerTokenExpiresAt, now());

  /**
   * Apple rejected the sign-in (password change, revoked token). Playback is
   * handed back and the UI asks for a new sign-in. Nothing local is deleted.
   */
  /** Marks the session expired. Callers decide whether a transition blocks it. */
  const markSessionExpired = (reason: string): void => {
    // An expired developer token makes Apple refuse every request, so the
    // refusal is not a sign-in expiry and the user token stays valid.
    if (developerTokenExpired()) {
      log(
        `Apple Music developer token expired; sign-in left as is (${reason}).`,
      );
      return;
    }
    const { auth } = getState();
    if (auth.status !== "authorized" || auth.sessionExpired) return;
    collections.invalidate();
    playback.cancelPendingPlayback();
    sleepTimer.cancel();
    streamRelease.releaseNow("sign-in expired");
    setSessionExpired(true);
    log(`Apple Music sign-in expired: ${reason}`);
  };

  const handleSessionExpired = (reason: string): void => {
    if (transitioning()) return;
    markSessionExpired(reason);
  };

  /**
   * MusicKit's own view of the user token. An unknown value or a MusicKit that
   * is not configured yet counts as authorized, so it never expires a session.
   */
  const musicKitAuthorized = (): boolean => {
    try {
      const value = isAuthorized(requireMusic());
      return typeof value !== "boolean" || value;
    } catch {
      return true;
    }
  };

  /**
   * A re-auth or cancelled sign-in that left MusicKit without a token. A
   * sign-in still in flight decides its own outcome, so it is skipped here.
   */
  const expireUnlessAuthorized = (reason: string): void => {
    if (getState().auth.pending === true) return;
    if (getState().auth.status !== "authorized") return;
    if (musicKitAuthorized()) return;
    markSessionExpired(reason);
  };

  const sessionHealth = createSessionHealth({
    probe: () => probeUserToken(requireMusic()),
    onExpired: handleSessionExpired,
    probeDeveloperToken: async () => {
      const instance = requireMusic();
      const storefront = String(instance.storefrontId ?? "").trim() || "us";
      await resolveMusicKitMusicRequest(instance)(
        `/v1/catalog/${encodeURIComponent(storefront)}/genres`,
        { limit: 1 },
      );
    },
    onAccessRefused: () => {
      log("Apple refused Arlet's Apple Music access.");
      // Shows the access notice, which offers Reconnect.
      setDeveloperTokenExpiry(now());
    },
    retryDeveloperToken: createDeveloperTokenRetry({
      current: () =>
        configuredDeveloperToken() ?? requireMusic().developerToken,
      fetch: async () => {
        const token = await deps.invokeFn<string>("get_developer_token", {
          refresh: true,
        });
        registerSensitiveValue(token);
        return token;
      },
      apply: reloadAfterDownload,
      now,
      log,
    }),
    developerTokenExpired,
    epoch: () => accountGeneration,
    active: () => {
      const { auth } = getState();
      return (
        auth.status === "authorized" && !auth.sessionExpired && !transitioning()
      );
    },
    musicKitAuthorized,
    now,
    log,
  });

  /** Bumped on each subscription lookup; only the newest one may write. */
  let subscriptionSequence = 0;
  /** The account generation the shown subscription status belongs to. */
  let subscriptionGeneration: number | undefined;

  const refreshSubscription = async (): Promise<void> => {
    if (getState().auth.status !== "authorized") return;
    const instance = context.getMusic();
    subscriptionSequence += 1;
    const sequence = subscriptionSequence;
    const generation = accountGeneration;
    // A sign-out or sign-in starts a new generation, and a newer lookup bumps
    // the sequence; either makes this answer stale.
    const isCurrent = (): boolean =>
      sequence === subscriptionSequence && generation === accountGeneration;
    // A recheck for the same account keeps the known status until the answer
    // lands, so the Previews only notice does not flicker on each error.
    if (subscriptionGeneration !== generation) {
      subscriptionGeneration = generation;
      setAccountSubscription("unknown");
    }
    if (!instance || typeof instance.hasMusicSubscription !== "function") {
      return;
    }
    // MusicKit silently drops the user token when this lookup is refused, so
    // the sign-in is checked first.
    try {
      await probeUserToken(instance);
    } catch (error) {
      if (isCurrent()) {
        log(`Subscription check skipped: ${safeErrorMessage(error)}`);
        sessionHealth.suspect(error, "/v1/me/storefront");
      }
      return;
    }
    if (!isCurrent()) return;
    try {
      const subscribed = await instance.hasMusicSubscription();
      if (!isCurrent() || typeof subscribed !== "boolean") return;
      setAccountSubscription(subscribed ? "active" : "none");
    } catch (error) {
      if (isCurrent()) {
        log(`Subscription check failed: ${safeErrorMessage(error)}`);
      }
    }
  };

  const onMusicKitAuthorizationChange = (
    instance: MusicKit.MusicKitInstance,
  ): void => {
    if (transitioning()) return;
    if (typeof instance.isAuthorized !== "boolean") return;
    if (isAuthorized(instance)) {
      void refreshSubscription();
      return;
    }
    if (getState().auth.status !== "authorized") return;
    handleSessionExpired("MusicKit no longer authorizes the session");
  };

  const developerTokenExpiredError = (): Error =>
    new Error(
      "Arlet's Apple Music access has expired. Reconnect to refresh it.",
    );

  /** stop() leaves the songs in MusicKit's queue, which Arlet would show again. */
  const clearProviderQueue = async (
    instance: MusicKit.MusicKitInstance,
  ): Promise<void> => {
    const provider = instance as MusicKit.MusicKitInstance & {
      clearQueue?: () => Promise<unknown>;
    };
    try {
      await provider.clearQueue?.();
    } catch (error) {
      // A station's queue cannot be cleared.
      log(`Queue clear failed: ${safeErrorMessage(error)}`);
    }
  };

  const closeSignInWindowError = (): Error => {
    focusAuthPopup();
    return new Error("Close the Apple Music sign-in window first.");
  };

  const signIn = async (options: { reauth: boolean }): Promise<void> => {
    // Checked before any state changes: the sign-in would fail anyway, and
    // clearing account data first would lose it.
    if (developerTokenExpired()) throw developerTokenExpiredError();
    // A window left open across Sign out cannot be replaced until it closes.
    for (const older of activeSignInAttempts) {
      if (!older.invalidatedBySignOut) continue;
      if (authPopupState() !== "closed") throw closeSignInWindowError();
      await older.settled;
    }
    if (
      getState().auth.pending ||
      signInAttempt !== undefined ||
      accountTransitions > 0
    ) {
      return;
    }
    // MusicKit ends only the first of two attempts when its window closes, so
    // a cancelled one that still runs is taken up again, not replaced.
    const [older] = activeSignInAttempts;
    if (older) {
      if (authPopupState() !== "closed") {
        older.abandoned = false;
        signInAttempt = older;
        setAuthPending(true);
        focusAuthPopup();
        return;
      }
      await older.settled;
      return signIn(options);
    }
    let settle = (): void => undefined;
    const attempt: SignInAttempt = {
      abandoned: false,
      invalidatedBySignOut: false,
      settled: new Promise<void>((resolve) => {
        settle = resolve;
      }),
    };
    let popupRequested = false;
    let authorizationStarted = false;
    let authorized = false;
    let instance: MusicKit.MusicKitInstance | undefined;
    let invalidation:
      ReturnType<typeof beginAccountDataInvalidation> | undefined;
    let previousPins: readonly PinnedPlaylist[] = [];
    const cleanUpSignedOutAuthorization = async (
      musicInstance: MusicKit.MusicKitInstance,
    ): Promise<void> => {
      try {
        await unauthorize(musicInstance);
      } catch (error) {
        log(
          `Late authorization cleanup after sign-out failed: ${safeErrorMessage(error)}`,
        );
      }
    };
    const stopIfSignedOut = async (): Promise<boolean> => {
      if (!attempt.invalidatedBySignOut) return false;
      if (authorized && instance) {
        await cleanUpSignedOutAuthorization(instance);
      }
      return true;
    };
    try {
      instance = requireMusic();
      // Any authorization popup can select another Apple ID. Fence account
      // data before opening it. The queue is discarded; pins come back only
      // for the account that still owns their playlists.
      previousPins = [...getState().pins];
      invalidation = beginAccountDataInvalidation();
      authorizationStarted = true;
      signInAttempt = attempt;
      activeSignInAttempts.add(attempt);
      setAuthPending(true);
      resetAccountScope();
      const generation = accountGeneration;
      log("Authorizing… waiting for Apple Music sign-in window.");
      popupRequested = true;
      const userToken = await authorize(instance);
      authorized = true;
      // The popup authorized: keep the fence until the clears succeed, and
      // ignore late failures from overlapping popups.
      try {
        // Fence again, as an overlapping sign-in may already have cleared and
        // unfenced everything. After Sign out nothing here will clear it.
        if (!attempt.invalidatedBySignOut) beginAccountDataInvalidation();
        commitAccountDataInvalidation();
      } catch (error) {
        log(
          `Account data stays fenced after sign-in: ${safeErrorMessage(error)}`,
        );
      }
      registerSensitiveValue(userToken);
      if (await stopIfSignedOut()) return;
      await clearProviderQueue(instance);
      if (await stopIfSignedOut()) return;
      // MusicKit may have switched accounts while the popup was open. Drop
      // the old in-memory view before any new account data can load.
      const initialization = getState().initialization;
      const wasSessionExpired = getState().auth.sessionExpired === true;
      resetState();
      // Recents are persisted; a switched Apple ID must not get them back.
      clearRecentSearches();
      setPins([]);
      if (options.reauth) {
        // Keep the re-auth transition visible until every persisted category
        // has cleared. Otherwise resetState briefly looks signed out, hiding
        // the expired-session notice before the native clears finish.
        setAuthState({ status: "authorized" });
        if (wasSessionExpired) setSessionExpired(true);
      }
      setAuthPending(true);
      setInitializationState(initialization);
      try {
        await clearPersistedAccountData(() => !attempt.invalidatedBySignOut);
      } catch (error) {
        // Categories whose clear failed stay fenced, while the new sign-in
        // can continue without reading or writing those files.
        log(
          `Account data clear after authorization failed: ${safeErrorMessage(error)}`,
        );
      }
      if (await stopIfSignedOut()) return;
      setInitializationState({ status: "ready" });
      if (await stopIfSignedOut()) return;
      // Keep the user token private to MusicKit; only expose auth status.
      setAuthState({ status: "authorized" });
      void refreshSubscription();
      // A lookup made while the popup was open used the old sign-in; look
      // the playing song's rating up again for the new one.
      ratings.reset();
      ratings.syncCurrentTrack();
      try {
        if (!library.client()) {
          library.setClient(deps.createLibraryClient(instance));
        }
      } catch (error) {
        library.setClient(null);
        log(
          `Library API unavailable after authorization: ${safeErrorMessage(error)}`,
        );
      }
      await Promise.all([library.ensureLibraryCache(), pinning.reload()]);
      if (await stopIfSignedOut()) return;
      await pinning.restoreIfOwned(
        previousPins,
        () => !attempt.invalidatedBySignOut && generation === accountGeneration,
      );
      if (await stopIfSignedOut()) return;
      const storefront = String(instance.storefrontId ?? "").trim();
      if (storefront) setAccountSummary({ storefront, connectedAt: now() });
      log("Authorization successful.");
    } catch (error) {
      if (!authorized && invalidation && !attempt.invalidatedBySignOut) {
        try {
          cancelAccountDataInvalidation(invalidation);
        } catch (fenceError) {
          log(
            `Account data remains fenced after sign-in ended: ${safeErrorMessage(fenceError)}`,
          );
        }
      }
      if (attempt.invalidatedBySignOut) {
        if (authorized && instance) {
          await cleanUpSignedOutAuthorization(instance);
        }
        log(
          `Sign-in ended after explicit sign-out: ${safeErrorMessage(error)}`,
        );
        return;
      }
      if (attempt.abandoned) {
        // The user moved on; a rejection from the old popup is not an error.
        log(`Abandoned sign-in ended: ${safeErrorMessage(error)}`);
        return;
      }
      const message = safeErrorMessage(error);
      log(`Authorization failed: ${message}`);
      if (authorized || !popupRequested) throw error;
      // A refused developer token also fails here, on every try.
      void sessionHealth.checkDeveloperToken();
      // MusicKit's own words say neither what happened nor what to do.
      throw new Error(
        message.includes("Storefront Country Code")
          ? "Apple Music couldn't finish the sign-in. Check your connection and try again."
          : "Sign-in wasn't finished. Try again when you're ready.",
        { cause: error },
      );
    } finally {
      if (authorizationStarted) activeSignInAttempts.delete(attempt);
      // A newer attempt may own the pending flag now; only the current one
      // clears it.
      if (authorizationStarted && signInAttempt === attempt) {
        signInAttempt = undefined;
        setAuthPending(false);
        void sessionHealth.afterTransition();
      }
      settle();
    }
  };

  /** Set while Sign in again waits for Apple to end the old sign-in. */
  let reauthWait: { cancelled: boolean } | undefined;

  const authorizeAccount = async (): Promise<void> => {
    await signIn({ reauth: false });
  };

  const reauthorize = async (): Promise<void> => {
    if (developerTokenExpired()) throw developerTokenExpiredError();
    if (getState().auth.pending || accountTransitions > 0) return;
    // The window of an attempt still running may be about to hand over a new
    // token, which dropping the old one now would lose.
    if (activeSignInAttempts.size > 0 && authPopupState() !== "closed") {
      await signIn({ reauth: true });
      return;
    }
    // Apple's window cannot load offline, and the old sign-in would be gone.
    if (navigator.onLine === false) {
      throw new Error("You're offline. Connect, then sign in again.");
    }
    const signOutAtStart = signOutGeneration;
    const instance = requireMusic();
    // Apple's logout can take long; Signing in and Cancel show meanwhile.
    const wait = { cancelled: false };
    reauthWait = wait;
    setAuthPending(true);
    // MusicKit hands back the stale token without a popup while it still
    // looks valid, so it is dropped first; its own event is not a revocation.
    accountTransitions += 1;
    try {
      await unauthorize(instance);
    } catch (error) {
      setAuthPending(false);
      throw error;
    } finally {
      accountTransitions -= 1;
      reauthWait = undefined;
    }
    if (signOutAtStart !== signOutGeneration) return;
    setAuthPending(false);
    if (wait.cancelled) {
      expireUnlessAuthorized("sign-in cancelled");
      return;
    }
    try {
      await signIn({ reauth: true });
    } finally {
      // A closed, cancelled, or rejected re-auth leaves MusicKit without a
      // token while Arlet still says "Connected". Expire it even mid-transition.
      if (signOutAtStart === signOutGeneration) {
        expireUnlessAuthorized("re-auth did not finish with a user token");
      }
    }
    if (signOutAtStart !== signOutGeneration) return;
    // A cancelled or failed re-auth leaves the session expired; refresh only
    // once it is healthy again.
    const { auth } = getState();
    if (auth.status !== "authorized" || auth.sessionExpired) return;
    try {
      await deps.refreshCurrentData();
    } catch (error) {
      log(`Refresh after sign-in failed: ${safeErrorMessage(error)}`);
    }
  };

  const signOut = async (): Promise<void> => {
    // Establish the durable fence before resetting state or dropping Apple's
    // token. If storage cannot verify it, no destructive transition proceeds.
    beginAccountDataInvalidation();
    // Explicit sign-out owns the fence; late popup failures must not lift it.
    commitAccountDataInvalidation();
    signOutGeneration += 1;
    // Explicit sign-out revokes every still-running popup, including one the
    // user previously cancelled. Cancel alone does not invalidate success.
    for (const attempt of activeSignInAttempts) {
      attempt.invalidatedBySignOut = true;
    }
    // Closing Apple's window ends the attempt instead of leaving it to block
    // the next sign-in.
    if (activeSignInAttempts.size > 0) closeAuthPopup();
    rememberSignedIn(false);
    accountTransitions += 1;
    try {
      // Late responses from this account must not land after sign-out.
      resetAccountScope();
      // Recents are synchronous local storage. Clear them before publishing
      // the signed-out state, even while native data clears are still pending.
      clearRecentSearches();
      const { initialization } = getState();
      resetState();
      // MusicKit stays started while Apple's logout runs.
      setInitializationState(initialization);
      setAuthState({ status: "unauthorized", signingOut: true });
      setPins([]);
      const persistedClear = clearPersistedAccountData();
      // The clear is also awaited below; this handler prevents an early
      // rejection from becoming unhandled while MusicKit is unauthorizing.
      void persistedClear.catch(() => undefined);
      const failures: unknown[] = [];
      let unauthorizeFailed = false;
      let instance: MusicKit.MusicKitInstance | undefined;
      try {
        instance = requireMusic();
        // Sign-out resets the UI to idle; audio must not keep playing.
        try {
          instance.stop?.();
        } catch (error) {
          log(`Stop before sign-out failed: ${safeErrorMessage(error)}`);
        }
        await clearProviderQueue(instance);
        await unauthorize(instance);
      } catch (error) {
        unauthorizeFailed = true;
        failures.push(error);
      }
      try {
        await clearSignedInData(persistedClear);
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) {
        // MusicKit may still have the old account if unauthorize failed. Its
        // persisted data is empty or remains fenced, so restoring auth state
        // cannot reveal an old cache, pin list, or saved queue.
        let stillAuthorized = false;
        try {
          stillAuthorized =
            unauthorizeFailed &&
            instance !== undefined &&
            isAuthorized(instance);
        } catch {
          // An unreadable MusicKit state stays signed out in the UI.
        }
        if (stillAuthorized) {
          setAuthState({ status: "authorized" });
        }
        throw new Error(failures.map(safeErrorMessage).join("; "));
      }
      log("Signed out.");
    } catch (error) {
      const message = safeErrorMessage(error);
      log(`Sign out failed: ${message}`);
      throw error;
    } finally {
      accountTransitions -= 1;
    }
  };

  const cancelSignIn = (): void => {
    const attempt = signInAttempt;
    if (!attempt && getState().auth.pending !== true) return;
    if (reauthWait) reauthWait.cancelled = true;
    if (attempt) {
      attempt.abandoned = true;
      signInAttempt = undefined;
      log("Sign-in cancelled; the Apple Music window may still finish.");
      closeAuthPopup();
    }
    setAuthPending(false);
    if (attempt) expireUnlessAuthorized("sign-in cancelled");
  };

  return {
    authorize: authorizeAccount,
    reauthorize,
    signOut,
    cancelSignIn,
    onMusicKitAuthorizationChange,
    suspectSession: (error, path) => sessionHealth.suspect(error, path),
    refreshSubscription,
    generation: () => accountGeneration,
    retryBlockedAccountData,
    settlePendingSignIn,
  };
}
