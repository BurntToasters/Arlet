import { installAuthPopupProbe, isAuthorized } from "../musickit/auth.ts";
import {
  probeMusicKitScript,
  type initializeMusicKit,
} from "../musickit/bootstrap.ts";
import {
  createNativeTokenProvider,
  developerTokenExpiry,
} from "../musickit/token.ts";
import { setUserTokenGuard } from "../musickit/catalog.ts";
import { normalizeTrack } from "../musickit/normalize.ts";
import { registerMusicKitEvents } from "../musickit/events.ts";
import { mapErrorToCode } from "../musickit/errors.ts";
import { syncMusicKitQueue } from "../musickit/player.ts";
import type { AppleMusicLibraryClient } from "../musickit/library.ts";
import { registerSensitiveValue } from "../platform/redact.ts";
import {
  clearLibraryState,
  clearRecentSearches,
  getState,
  rememberSignedIn,
  restoreRecentSearches,
  setAccountSummary,
  setAuthState,
  setCurrentTrack,
  setDeveloperTokenExpiry,
  setInitializationState,
  setLibrarySavedCopy,
  wasSignedIn,
} from "../state.ts";
import { TOKEN_EXPIRY_WARNING_DAYS } from "./session-health.ts";
import {
  reloadAfterDownload,
  safeErrorMessage,
  type ControllerContext,
} from "./controller-support.ts";
import {
  isSessionExpired,
  type createControllerAccount,
} from "./controller-account.ts";
import type { createAutoSkip } from "./auto-skip.ts";
import type { createControllerPins } from "./controller-pins.ts";
import type { createControllerSettings } from "./controller-settings.ts";
import type { createLibraryLoader } from "./library-loader.ts";
import type { createPlayback } from "./playback.ts";
import type { createPlaybackSession } from "./playback-session.ts";
import type { createRatings } from "./ratings.ts";
import type { createSleepTimer } from "./sleep-timer.ts";

/** Reloads at most this often when the connection returns after a failed init. */
const ONLINE_RELOAD_DEBOUNCE_MS = 30_000;

/** Delay before each recovery tick after a failed start; the last one repeats. */
const RECOVERY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
/** Bounds the script probe so a hung request cannot stall the schedule. */
const RECOVERY_PROBE_TIMEOUT_MS = 10_000;
/** Longest single renewal timer; the warning start is often days away. */
const RENEWAL_MAX_TIMER_MS = 3_600_000;
/** Wait before the first look for a newer token, and while Arlet is busy. */
const RENEWAL_SOON_MS = 90_000;
/** Wait between looks while there is no newer token. */
const RENEWAL_RETRY_MS = 86_400_000;
const DAY_MS = 86_400_000;
/** Survives the reload a recovery tick triggers, so back-off continues. */
const RECOVERY_ATTEMPT_KEY = "arlet-musickit-recovery-attempt";

function readRecoveryAttempt(): number {
  try {
    const attempt = Number(sessionStorage.getItem(RECOVERY_ATTEMPT_KEY));
    return Number.isInteger(attempt) && attempt >= 0 ? attempt : 0;
  } catch {
    return 0;
  }
}

function writeRecoveryAttempt(attempt: number): void {
  try {
    sessionStorage.setItem(RECOVERY_ATTEMPT_KEY, String(attempt));
  } catch {
    // Without storage the back-off restarts after a reload.
  }
}

function isUpdateRequired(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "UPDATE_REQUIRED";
}

/**
 * Reloads the app when the window comes back online, so a MusicKit init that
 * failed for a network reason retries. Returns a function that stops listening.
 */
function reloadWhenOnline(
  now: () => number,
  log: (message: string) => void,
): () => void {
  let lastReload: number | undefined;
  const onOnline = (): void => {
    const at = now();
    if (
      lastReload !== undefined &&
      at - lastReload < ONLINE_RELOAD_DEBOUNCE_MS
    ) {
      return;
    }
    lastReload = at;
    log("Connection restored. Reloading to retry Apple Music.");
    reloadAfterDownload();
  };
  window.addEventListener("online", onOnline);
  return () => window.removeEventListener("online", onOnline);
}

export interface MusicKitStartupDependencies {
  initialize: typeof initializeMusicKit;
  createLibraryClient(
    instance: MusicKit.MusicKitInstance,
  ): AppleMusicLibraryClient;
  setMusic(instance: MusicKit.MusicKitInstance): void;
  library: ReturnType<typeof createLibraryLoader>;
  preferences: ReturnType<typeof createControllerSettings>;
  playback: ReturnType<typeof createPlayback>;
  playbackSession: ReturnType<typeof createPlaybackSession>;
  accounts: ReturnType<typeof createControllerAccount>;
  pinning: ReturnType<typeof createControllerPins>;
  ratings: ReturnType<typeof createRatings>;
  autoSkip: ReturnType<typeof createAutoSkip>;
  sleepTimer: ReturnType<typeof createSleepTimer>;
  syncPlaybackDiagnostics(): void;
  /** True while a change to the library or a playlist is being saved. */
  writesRunning(): Promise<boolean>;
}

/** MusicKit startup, auth probe, and event wiring. The controller owns the instance. */
export function createMusicKitStartup(
  context: ControllerContext,
  deps: MusicKitStartupDependencies,
) {
  const { log, now } = context;
  const {
    initialize,
    createLibraryClient,
    setMusic,
    library,
    preferences,
    playback,
    playbackSession,
    accounts,
    pinning,
    ratings,
    autoSkip,
    sleepTimer,
    syncPlaybackDiagnostics,
    writesRunning,
  } = deps;
  const { ensureLibraryCache } = library;
  let restoreAuthProbe: (() => void) | undefined;
  let stopMusicKitEvents: (() => void) | undefined;
  let stopOnlineReload: (() => void) | undefined;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  // Bumped on every stop or reschedule so a tick already awaiting a token
  // cannot act on a schedule that has since been replaced.
  let recoveryGeneration = 0;

  const stopRecovery = (): void => {
    recoveryGeneration += 1;
    clearTimeout(recoveryTimer);
    recoveryTimer = undefined;
  };

  const scheduleRecovery = (): void => {
    stopRecovery();
    const attempt = readRecoveryAttempt();
    const delay =
      RECOVERY_DELAYS_MS[Math.min(attempt, RECOVERY_DELAYS_MS.length - 1)];
    recoveryTimer = setTimeout(() => void runRecoveryTick(), delay);
  };

  /**
   * Reloads only when a token can be fetched and Apple's script is reachable
   * or already present. Otherwise the next, longer delay is scheduled.
   */
  const runRecoveryTick = async (): Promise<void> => {
    recoveryTimer = undefined;
    const generation = recoveryGeneration;
    const attempt = readRecoveryAttempt();
    writeRecoveryAttempt(attempt + 1);
    let tokenReady = false;
    try {
      await createNativeTokenProvider().getToken();
      tokenReady = true;
    } catch {
      // Including an update requirement: a reload cannot help until the
      // policy is relaxed, which only a later tick can see.
    }
    if (generation !== recoveryGeneration) return;
    const scriptReady =
      tokenReady &&
      (Boolean(window.MusicKit) ||
        (await probeMusicKitScript(
          AbortSignal.timeout(RECOVERY_PROBE_TIMEOUT_MS),
        )));
    if (generation !== recoveryGeneration) return;
    if (scriptReady) {
      log("Apple Music is reachable again. Reloading to retry.");
      reloadAfterDownload();
      return;
    }
    scheduleRecovery();
  };

  let renewalTimer: ReturnType<typeof setTimeout> | undefined;

  const renewalWait = (): number | undefined => {
    const expiresAt = getState().developerTokenExpiresAt;
    return expiresAt === undefined
      ? undefined
      : expiresAt - TOKEN_EXPIRY_WARNING_DAYS * DAY_MS - now();
  };

  const scheduleRenewal = (delay: number): void => {
    clearTimeout(renewalTimer);
    renewalTimer = setTimeout(() => void renewDeveloperToken(), delay);
  };

  /** Looks for a newer token once the loaded one is close to its end. */
  const armRenewal = (): void => {
    const wait = renewalWait();
    if (wait === undefined) return;
    scheduleRenewal(
      wait > 0 ? Math.min(wait, RENEWAL_MAX_TIMER_MS) : RENEWAL_SOON_MS,
    );
  };

  /** A reload now would cut off what the user is doing. */
  const busy = async (): Promise<boolean> => {
    const { auth, playback: shown, updates } = getState();
    return (
      shown.status === "playing" ||
      shown.status === "loading" ||
      auth.pending === true ||
      updates.status === "installing" ||
      [
        ...document.querySelectorAll(
          '[role="dialog"], [role="alertdialog"], dialog[open]',
        ),
      ].some((dialog) => dialog.getClientRects().length > 0) ||
      (await writesRunning())
    );
  };

  /**
   * A token that runs out while Arlet is open costs the Apple sign-in, so a
   * newer one is taken up before that, at a moment nothing is interrupted.
   */
  const renewDeveloperToken = async (): Promise<void> => {
    const expiresAt = getState().developerTokenExpiresAt;
    const wait = renewalWait();
    if (expiresAt === undefined || wait === undefined) return;
    if (wait > 0) {
      armRenewal();
      return;
    }
    let token: string | undefined;
    try {
      token = (await createNativeTokenProvider().getToken()).token;
      registerSensitiveValue(token);
    } catch (error) {
      log(`Apple Music access not renewed: ${safeErrorMessage(error)}`);
    }
    if ((developerTokenExpiry(token) ?? 0) <= expiresAt) {
      scheduleRenewal(RENEWAL_RETRY_MS);
      return;
    }
    if (await busy()) {
      scheduleRenewal(RENEWAL_SOON_MS);
      return;
    }
    log("Apple Music access was renewed. Reloading to use it.");
    reloadAfterDownload();
  };

  /**
   * Lets the saved library be read while MusicKit starts, for someone who was
   * signed in. Sign-out clears it, so it belongs to that account.
   */
  const showSavedCopy = async (): Promise<void> => {
    await ensureLibraryCache();
    const { initialization, library: shown } = getState();
    if (
      initialization.status !== "loading" ||
      (!shown.account.storefront && !shown.account.lastRefreshAt)
    ) {
      return;
    }
    setLibrarySavedCopy(true);
  };

  const initializeController = async (): Promise<void> => {
    playbackSession.start();
    // Clears what a failed earlier clear left fenced. It runs before any local
    // read, so restore, pins, and library cache see the outcome.
    await accounts.retryBlockedAccountData();
    setInitializationState({ status: "loading" });
    log("Initializing MusicKit…");
    // Opens the SQLite cache during MusicKit configure. Nothing is shown from
    // it here: the account is unknown until configure finishes.
    void library.openLibraryCache();
    if (wasSignedIn()) void showSavedCopy();
    try {
      const instance = await initialize();
      setMusic(instance);
      // Records MusicKit's startup bitrate before any write below.
      preferences.captureStartupBitrate(instance);
      setUserTokenGuard(instance, {
        blocked: isSessionExpired,
        onRejected: (error, path) => accounts.suspectSession(error, path),
      });
      registerSensitiveValue(instance.developerToken);
      setDeveloperTokenExpiry(developerTokenExpiry(instance.developerToken));
      registerSensitiveValue(instance.musicUserToken);
      playback.applyPlaybackVolume(getState().settings.volume);
      try {
        library.setClient(createLibraryClient(instance));
      } catch (error) {
        // Some preview/test instances intentionally omit the catalog API. Keep
        // playback and authorization usable; library actions will report the
        // narrower capability error when invoked.
        library.setClient(null);
        log(
          `Library API unavailable until MusicKit catalog is ready: ${safeErrorMessage(error)}`,
        );
      }
      stopMusicKitEvents?.();
      stopMusicKitEvents = undefined;
      if (typeof instance.addEventListener === "function") {
        stopMusicKitEvents = registerMusicKitEvents(
          instance,
          () => {
            if (getState().playback.status === "playing") autoSkip.onPlaying();
            playback.maybeRefillQueue();
            sleepTimer.observe(getState().playback);
            syncPlaybackDiagnostics();
            // Loads ratings only when the now-playing track changes.
            ratings.syncCurrentTrack();
          },
          (message, error) => {
            log(`Media playback error: ${message}`);
            autoSkip.onPlaybackError(error);
            accounts.suspectSession(error);
            if (mapErrorToCode(error) === "SUBSCRIPTION_REQUIRED") {
              void accounts.refreshSubscription();
            }
          },
          undefined,
          () => playback.syncPlaybackModes(instance),
          {
            // While a queue is parked the provider's is empty or stale. Every
            // resume clears the parked queue before it touches the provider.
            // Nor is it shown once signed out: MusicKit may still hold the
            // previous account's songs.
            ignoreProviderPlayback: () =>
              getState().playback.pendingRestore !== undefined ||
              getState().auth.status !== "authorized",
            onAuthorizationChange: () =>
              accounts.onMusicKitAuthorizationChange(instance),
            onSongEnded: () => sleepTimer.songEnded(),
            onMusicVolumeChange: (volume) => {
              if (!playback.reflectMusicVolume(volume)) return;
              // Saved on the same debounce as a drag, so it survives a restart.
              preferences.scheduleVolumeSave();
            },
            log,
          },
        );
        playback.syncPlaybackModes(instance);
      }
      syncMusicKitQueue(instance);
      preferences.applyAutoplaySetting(instance);
      preferences.applyAudioQuality(instance);
      // Before anything reads account data: a fence left by a sign-in window
      // is decided by whether MusicKit now holds a token.
      await accounts.settlePendingSignIn(instance);
      restoreAuthProbe = installAuthPopupProbe(log);
      stopRecovery();
      writeRecoveryAttempt(0);
      setInitializationState({ status: "ready" });
      log("MusicKit initialized successfully.");
      armRenewal();
      // Saved recents with no signed-in account belong to a session that
      // ended, so they are not carried into the next sign-in.
      if (!isAuthorized(instance)) {
        clearRecentSearches();
        rememberSignedIn(false);
        // The saved library was shown to someone who is not signed in now.
        if (getState().library.savedCopy) clearLibraryState();
      }
      if (isAuthorized(instance)) {
        setAuthState({ status: "authorized" });
        setLibrarySavedCopy(false);
        restoreRecentSearches();
        void accounts.refreshSubscription();
        const cachePromise = ensureLibraryCache();
        const storefront = String(instance.storefrontId ?? "").trim();
        const nowPlaying = instance.nowPlayingItem
          ? normalizeTrack(instance.nowPlayingItem)
          : undefined;
        if (nowPlaying) setCurrentTrack(nowPlaying);
        // The saved queue restores now rather than after the cache metadata
        // read; it is applied only to this authorized account.
        playbackSession.tryRestore();
        await cachePromise;
        if (storefront) setAccountSummary({ storefront });
        log("Already authorized from previous session.");
        void pinning.resolveDetails();
      }
      // Not awaited: a restored queue must never hold up the update check.
      playbackSession.tryRestore();
      syncPlaybackDiagnostics();
      ratings.syncCurrentTrack();
    } catch (error) {
      const message = safeErrorMessage(error);
      setInitializationState({ status: "error", message });
      log(`MusicKit init failed: ${message}`);
      // An expired token shows the expiry notice. The cached library and
      // Reconnect still apply: an offline launch with an expired saved token
      // recovers once a reload can download a fresh one.
      if ((error as { code?: unknown } | null)?.code === "TOKEN_EXPIRED") {
        setDeveloperTokenExpiry(now());
      }
      // Under the update gate a reload cannot help, so the connection listener
      // is installed only for other failures. The scheduled retry still runs:
      // it reloads only after the policy lets a token out again.
      stopOnlineReload?.();
      stopOnlineReload = undefined;
      if (!isUpdateRequired(error)) {
        stopOnlineReload = reloadWhenOnline(now, log);
      }
      scheduleRecovery();
      // The offline view takes over from here.
      setLibrarySavedCopy(false);
      if (await library.enterOfflineMode()) {
        log("Showing the cached library offline.");
      }
    }
  };

  return {
    initialize: initializeController,
    stopOnlineReloadListener: (): void => {
      stopOnlineReload?.();
      stopRecovery();
      clearTimeout(renewalTimer);
    },
    stopMusicKitListeners: (): void => {
      stopMusicKitEvents?.();
      stopMusicKitEvents = undefined;
      restoreAuthProbe?.();
      restoreAuthProbe = undefined;
    },
  };
}
