import { getVersion } from "@tauri-apps/api/app";
import { Channel, invoke, Resource } from "@tauri-apps/api/core";
import type { DownloadEvent } from "@tauri-apps/plugin-updater";
import { errorMessage, safeErrorMessage } from "./app/controller-support.ts";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type UpdateChannel,
  type UpdateState,
} from "./state.ts";

export const UPDATE_CHECK_TIMEOUT_MS = 30_000;
// The plugin only has a limit on the whole download, and a slow link that runs
// into it starts from zero every time.
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
/**
 * Public beta manifests can briefly point at an asset while GitHub finishes
 * publishing it. Keep the retry window finite so a real download failure is
 * still surfaced to the user.
 */
export const UPDATE_DOWNLOAD_RETRY_DELAYS_MS = [1_000, 3_000, 7_000] as const;
/** Keep release-note parsing bounded even when a feed contains an oversized body. */
export const MAX_RELEASE_NOTES_BYTES = 64 * 1024;

export interface UpdateCheckOptions {
  channel: "stable" | "beta";
}

interface UpdateMetadata {
  rid: number;
  version: string;
  body?: string;
}

/** The small portion of the Tauri Update resource used by the app. */
export interface UpdaterUpdate {
  version: string;
  body?: string;
  download(
    onEvent?: (event: DownloadEvent) => void,
    options?: { timeout?: number },
  ): Promise<void>;
  install(options?: { restartAfterInstall?: boolean }): Promise<void>;
  close?(): Promise<void>;
}

export type UpdateCheck = (
  options?: UpdateCheckOptions,
) => Promise<UpdaterUpdate | null>;
export type UpdateVersion = () => Promise<string>;
export type UpdateInvoke = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface UpdaterServiceOptions {
  checkFn?: UpdateCheck;
  getVersionFn?: UpdateVersion;
  invokeFn?: UpdateInvoke;
  now?: () => number;
  /** Test hook for advancing the bounded beta-download retry backoff. */
  waitForRetry?: (delayMs: number) => Promise<void>;
  isDevelopment?: boolean;
  onStateChange?: (state: UpdateState) => void;
  onLog?: (message: string) => void;
}

export interface UpdaterService {
  configure(settings: AppSettings): void;
  startupCheck(): Promise<void>;
  checkNow(): Promise<void>;
  /** Reopens the prompt for a downloaded update without another network check. */
  showPending(): void;
  dismissPending(): void;
  /**
   * Installs the downloaded update. `prepare` runs first, with the state
   * already "installing"; when it throws, nothing is installed.
   */
  installPending(prepare?: () => Promise<void>): Promise<void>;
  dispose(): void;
}

const STABLE_CHANNEL = "stable" as const;
const BETA_CHANNEL = "beta" as const;
const BETA_TARGET_PATTERN = /^windows-beta-(x86_64|aarch64)-nsis$/u;
const PUBLISHED_BETA_VERSION_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-beta\.(?:0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Release notes are optional metadata. Invalid metadata should never prevent a
 * signed update from downloading or installing, so unusable bodies are
 * represented as `undefined` and the UI supplies its generic fallback.
 */
export function normalizeReleaseNotes(body: unknown): string | undefined {
  if (typeof body !== "string" || !body.trim()) return undefined;
  if (!isWellFormedUtf16(body)) return undefined;
  try {
    if (new TextEncoder().encode(body).byteLength > MAX_RELEASE_NOTES_BYTES) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return body;
}

function releaseNotesForUpdate(
  update: UpdaterUpdate | null,
): string | undefined {
  if (!update) return undefined;
  try {
    return normalizeReleaseNotes(update.body);
  } catch {
    // A malformed resource getter is optional metadata, never a check error.
    return undefined;
  }
}

/** Auto follows the beta feed only for the beta versions Arlet publishes. */
export function isBetaVersion(version: string): boolean {
  return PUBLISHED_BETA_VERSION_PATTERN.test(version);
}

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

function parseSemver(
  version: string,
): { core: number[]; prerelease: string[] } | undefined {
  const match = SEMVER_PATTERN.exec(version);
  if (!match) return undefined;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/**
 * Semver precedence: negative when `a` is older, positive when newer, 0 when
 * equal. Undefined when either side is not semver, so callers keep the update
 * they already have.
 */
export function compareVersions(a: string, b: string): number | undefined {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return undefined;
  for (let index = 0; index < 3; index += 1) {
    const diff = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (diff !== 0) return diff;
  }
  // A release outranks its own prereleases.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return right.prerelease.length - left.prerelease.length;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const x = left.prerelease[index];
    const y = right.prerelease[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/u.test(x);
    const yNumeric = /^\d+$/u.test(y);
    if (xNumeric && yNumeric) return Number(x) - Number(y);
    if (xNumeric) return -1;
    if (yNumeric) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function createUpdaterService(
  options: UpdaterServiceOptions = {},
): UpdaterService {
  const getVersionFn = options.getVersionFn ?? getVersion;
  const invokeFn = options.invokeFn ?? (invoke as unknown as UpdateInvoke);
  const now = options.now ?? Date.now;
  const waitForRetry = options.waitForRetry;
  const isDevelopment = options.isDevelopment ?? import.meta.env.DEV;
  const onStateChange = options.onStateChange ?? (() => undefined);
  const onLog = options.onLog ?? (() => undefined);
  const updateFromMetadata = (metadata: UpdateMetadata): UpdaterUpdate => {
    let bytesRid: number | undefined;
    const updateResource = new Resource(metadata.rid);
    return {
      version: metadata.version,
      body: metadata.body,
      async download(onEvent) {
        const channel = new Channel<DownloadEvent>();
        if (onEvent) channel.onmessage = onEvent;
        const downloaded = await invokeFn<number>("download_update", {
          rid: metadata.rid,
          onEvent: channel,
        });
        if (bytesRid !== undefined) {
          const previous = new Resource(bytesRid);
          bytesRid = undefined;
          await previous.close().catch(() => undefined);
        }
        bytesRid = downloaded;
      },
      async install(installOptions) {
        if (bytesRid === undefined) {
          throw new Error("Update.install called before Update.download");
        }
        await invokeFn("install_update", {
          updateRid: metadata.rid,
          bytesRid,
          ...(installOptions?.restartAfterInstall !== undefined
            ? { restartAfterInstall: installOptions.restartAfterInstall }
            : {}),
        });
        bytesRid = undefined;
      },
      async close() {
        if (bytesRid !== undefined) {
          const bytes = new Resource(bytesRid);
          bytesRid = undefined;
          await bytes.close().catch(() => undefined);
        }
        await updateResource.close();
      },
    };
  };
  const checkFn =
    options.checkFn ??
    (async ({ channel }: UpdateCheckOptions): Promise<UpdaterUpdate | null> => {
      const metadata = await invokeFn<UpdateMetadata | null>("check_update", {
        channel,
      });
      return metadata ? updateFromMetadata(metadata) : null;
    });

  let settings: AppSettings = { ...DEFAULT_SETTINGS };
  let state: UpdateState = {
    status: "idle",
    channel: settings.updateChannel,
    promptOpen: false,
  };
  let pendingUpdate: UpdaterUpdate | null = null;
  let pendingTarget: string | undefined;
  let pendingResolvedChannel: "stable" | "beta" = STABLE_CHANNEL;
  let checkInFlight: Promise<void> | null = null;
  let checkInFlightGeneration: number | null = null;
  let inFlightCheckIsInteractive = false;
  /** Native install must own the Update resource until its promise settles. */
  let installInFlight = false;
  let discardPendingAfterInstall = false;
  let generation = 0;
  let disposed = false;
  const retryWaiters = new Set<() => void>();

  const advanceGeneration = (): void => {
    generation += 1;
    // A channel change/dispose should wake a retry immediately. The stale
    // operation then closes its resource after its current native call settles.
    const waiters = [...retryWaiters];
    for (const cancel of waiters) cancel();
  };

  const emit = (patch: Partial<UpdateState>): void => {
    state = { ...state, ...patch, channel: settings.updateChannel };
    onStateChange({ ...state });
  };

  const closeUpdate = (update: UpdaterUpdate | null): void => {
    if (!update?.close) return;
    void update.close().catch((error: unknown) => {
      onLog(
        `Failed to release pending update resources: ${safeErrorMessage(error)}`,
      );
    });
  };

  const clearPending = (): void => {
    if (installInFlight) {
      // Closing an Update while install() is live races the native updater.
      // Defer cleanup until install() has settled instead.
      discardPendingAfterInstall = true;
      return;
    }
    const update = pendingUpdate;
    pendingUpdate = null;
    pendingTarget = undefined;
    pendingResolvedChannel = STABLE_CHANNEL;
    if (update) closeUpdate(update);
  };

  const discardPending = (): void => {
    if (installInFlight) {
      // Keep the native resource alive until install() resolves/rejects. A
      // failed install will be discarded once it is safe to close it.
      discardPendingAfterInstall = true;
      emit({ releaseNotes: undefined });
      return;
    }
    // Incrementing the generation also makes a currently downloading update
    // close itself as soon as the Tauri resource settles.
    advanceGeneration();
    clearPending();
    emit({
      status: "idle",
      target: undefined,
      version: undefined,
      progress: undefined,
      downloadedBytes: undefined,
      contentLength: undefined,
      releaseNotes: undefined,
      error: undefined,
      message: undefined,
      promptOpen: false,
    });
  };

  const isSignatureOrVersionError = (error: unknown): boolean =>
    /signature|minisign|signed for version|does not specify the version/iu.test(
      errorMessage(error),
    );

  const updateFailureText = (
    downloading: boolean,
    version: string | undefined,
  ): string => {
    const reason = downloading
      ? `Couldn't download version ${version ?? "the update"}.`
      : "Couldn't check for updates.";
    const offline =
      typeof navigator !== "undefined" && navigator.onLine === false;
    return offline ? `${reason} You're offline.` : reason;
  };

  const waitForDownloadRetry = (
    delayMs: number,
    expectedGeneration: number,
  ): Promise<boolean> => {
    if (disposed || expectedGeneration !== generation) {
      return Promise.resolve(false);
    }
    if (waitForRetry) {
      return waitForRetry(delayMs).then(
        () => !disposed && expectedGeneration === generation,
      );
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (active: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        retryWaiters.delete(cancel);
        resolve(active && !disposed && expectedGeneration === generation);
      };
      const cancel = (): void => finish(false);
      retryWaiters.add(cancel);
      timer = setTimeout(() => finish(true), delayMs);
      if (disposed || expectedGeneration !== generation) finish(false);
    });
  };

  const betaTarget = async (): Promise<string> => {
    const target = await invokeFn<string>("get_beta_updater_target");
    if (!BETA_TARGET_PATTERN.test(target)) {
      throw new Error(
        `Native updater returned an invalid beta target: ${target}`,
      );
    }
    return target;
  };

  const resolveFeed = async (
    channel: UpdateChannel,
  ): Promise<{
    target: string | undefined;
    resolvedChannel: "stable" | "beta";
  }> => {
    if (channel === "stable") {
      return { target: undefined, resolvedChannel: STABLE_CHANNEL };
    }
    if (channel === "beta") {
      return { target: await betaTarget(), resolvedChannel: BETA_CHANNEL };
    }
    const version = await getVersionFn();
    if (!isBetaVersion(version)) {
      return { target: undefined, resolvedChannel: STABLE_CHANNEL };
    }
    return { target: await betaTarget(), resolvedChannel: BETA_CHANNEL };
  };

  const checkFeed = async (
    channel: "stable" | "beta",
    target: string | undefined,
    interactive: boolean,
  ): Promise<UpdaterUpdate | null> => {
    const checkOptions: UpdateCheckOptions = { channel };
    try {
      const update = await checkFn(checkOptions);
      // Beta manifests are synchronized onto the latest stable release. The
      // automatic check looks again right away to mask the short window while
      // GitHub assets are renamed; a manual check reports the first answer
      // instead of making the user wait for a second lookup.
      if (!update && target && !interactive) return await checkFn(checkOptions);
      return update;
    } catch (error) {
      if (!target || interactive) throw error;
      return await checkFn(checkOptions);
    }
  };

  const downloadUpdate = async (
    update: UpdaterUpdate,
    checkGeneration: number,
    onEvent: (event: DownloadEvent) => void,
  ): Promise<boolean> => {
    let retryIndex = 0;
    while (true) {
      try {
        await update.download(onEvent, { timeout: UPDATE_DOWNLOAD_TIMEOUT_MS });
        return true;
      } catch (error) {
        if (
          isSignatureOrVersionError(error) ||
          retryIndex >= UPDATE_DOWNLOAD_RETRY_DELAYS_MS.length
        ) {
          throw error;
        }
        if (disposed || checkGeneration !== generation) return false;
        // The guard above keeps retryIndex inside the delay list.
        const delayMs = UPDATE_DOWNLOAD_RETRY_DELAYS_MS[retryIndex] ?? 0;
        retryIndex += 1;
        onLog(
          `Update download failed; retrying in ${delayMs}ms (${retryIndex}/${UPDATE_DOWNLOAD_RETRY_DELAYS_MS.length}): ${safeErrorMessage(error)}`,
        );
        if (!(await waitForDownloadRetry(delayMs, checkGeneration))) {
          return false;
        }
      }
    }
  };

  /** Re-presents the downloaded update after a check that found nothing newer. */
  const emitPendingReady = (interactive: boolean): void => {
    emit({
      status: "ready",
      releaseNotes: releaseNotesForUpdate(pendingUpdate),
      promptOpen: interactive || state.promptOpen,
      error: undefined,
      message: "Update downloaded and ready to install.",
    });
  };

  const runCheck = async (
    interactive: boolean,
    keepError?: string,
  ): Promise<void> => {
    let checkedUpdate: UpdaterUpdate | null = null;
    /** The downloaded update this check is replacing; it stays ready until the swap. */
    let replacedPending: UpdaterUpdate | null = null;
    let downloadStarted = false;
    let downloadVersion: string | undefined;
    const checkGeneration = generation;
    const checkChannel = settings.updateChannel;
    try {
      if (disposed || isDevelopment) return;
      // Mark the whole operation busy, including target/version resolution, so
      // settings controls cannot change underneath an in-flight check.
      emit({
        status: keepError === undefined ? "checking" : "ready",
        releaseNotes: pendingUpdate
          ? releaseNotesForUpdate(pendingUpdate)
          : undefined,
        message:
          keepError !== undefined
            ? "Update is ready to install."
            : interactive
              ? undefined
              : "Checking for updates…",
        error: keepError,
        // An open prompt for a downloaded update stays open; a periodic
        // re-check must not close it under the user.
        promptOpen: pendingUpdate ? state.promptOpen : keepError !== undefined,
      });
      const feed = await resolveFeed(checkChannel);
      if (disposed || checkGeneration !== generation) return;

      emit({
        resolvedChannel: feed.resolvedChannel,
        target: feed.target,
      });

      if (
        pendingUpdate &&
        (pendingTarget !== feed.target ||
          pendingResolvedChannel !== feed.resolvedChannel)
      ) {
        clearPending();
        emit({ releaseNotes: undefined, promptOpen: false });
      }
      // A check that started before Install must not flip "installing"
      // back to "ready", which would re-enable Install on the same resource,
      // nor download an update during the install.
      if (pendingUpdate && installInFlight) return;

      onLog(
        `Update check started (interactive=${interactive}, target=${feed.target ?? "default"}).`,
      );
      checkedUpdate = await checkFeed(
        feed.resolvedChannel,
        feed.target,
        interactive,
      );
      if (disposed || checkGeneration !== generation || installInFlight) {
        closeUpdate(checkedUpdate);
        checkedUpdate = null;
        return;
      }
      if (pendingUpdate) {
        // Only a strictly newer release replaces the downloaded one; a same or
        // unreadable version keeps it installable with its prompt state.
        const pending: UpdaterUpdate = pendingUpdate;
        const order = checkedUpdate
          ? compareVersions(checkedUpdate.version, pending.version)
          : undefined;
        if (!checkedUpdate || order === undefined || order <= 0) {
          closeUpdate(checkedUpdate);
          checkedUpdate = null;
          onLog(
            `Update check: ${pending.version} is still the newest version offered.`,
          );
          emitPendingReady(interactive);
          return;
        }
        // The pending update stays installable until the newer one has fully
        // downloaded; the swap below releases it.
        replacedPending = pending;
        onLog(
          `Newer update ${checkedUpdate.version} downloading; ${pending.version} stays ready until it is complete.`,
        );
        emitPendingReady(interactive);
      }
      if (!checkedUpdate) {
        onLog(
          interactive
            ? "No updates available."
            : "Auto-update check: no updates available.",
        );
        if (keepError !== undefined) {
          emit({
            status: "error",
            version: undefined,
            progress: undefined,
            downloadedBytes: undefined,
            contentLength: undefined,
            releaseNotes: undefined,
            message: keepError,
            error: keepError,
            promptOpen: false,
            lastCheckedAt: now(),
          });
          return;
        }
        emit({
          status: "up-to-date",
          version: undefined,
          progress: undefined,
          downloadedBytes: undefined,
          contentLength: undefined,
          releaseNotes: undefined,
          message: "You are running the latest version.",
          error: undefined,
          promptOpen: false,
          lastCheckedAt: now(),
        });
        return;
      }

      onLog(`Update available: ${checkedUpdate.version}`);
      let downloadedBytes = 0;
      let contentLength: number | undefined;
      downloadStarted = true;
      downloadVersion = checkedUpdate.version;
      // A replacement downloads silently while the pending update stays ready.
      if (!replacedPending && keepError === undefined) {
        emit({
          status: "downloading",
          version: checkedUpdate.version,
          progress: 0,
          downloadedBytes: 0,
          contentLength: undefined,
          releaseNotes: undefined,
          message: `Downloading version ${checkedUpdate.version}…`,
          error: undefined,
          promptOpen: false,
        });
      }
      const downloaded = await downloadUpdate(
        checkedUpdate,
        checkGeneration,
        (event: DownloadEvent): void => {
          if (
            disposed ||
            checkGeneration !== generation ||
            replacedPending ||
            keepError !== undefined
          ) {
            return;
          }
          if (event.event === "Started") {
            downloadedBytes = 0;
            contentLength = event.data.contentLength;
          } else if (event.event === "Progress") {
            downloadedBytes += event.data.chunkLength;
          } else if (
            event.event === "Finished" &&
            contentLength !== undefined
          ) {
            downloadedBytes = contentLength;
          }
          emit({
            status: "downloading",
            progress:
              contentLength && contentLength > 0
                ? Math.min(1, downloadedBytes / contentLength)
                : undefined,
            downloadedBytes,
            contentLength,
          });
        },
      );
      if (
        !downloaded ||
        disposed ||
        checkGeneration !== generation ||
        installInFlight ||
        (replacedPending !== null && pendingUpdate !== replacedPending)
      ) {
        // The newer resource is released; a replaced pending update was never
        // closed, so it stays installable.
        if (replacedPending) {
          onLog(
            `Newer update ${checkedUpdate.version} was not completed; ${replacedPending.version} stays ready.`,
          );
        }
        closeUpdate(checkedUpdate);
        checkedUpdate = null;
        return;
      }

      // The newer update is complete: release the old one and present it.
      const previous = pendingUpdate;
      pendingUpdate = checkedUpdate;
      pendingTarget = feed.target;
      pendingResolvedChannel = feed.resolvedChannel;
      checkedUpdate = null;
      if (previous) closeUpdate(previous);
      onLog(`Update ${pendingUpdate.version} downloaded and ready to install.`);
      emit({
        status: "ready",
        version: pendingUpdate.version,
        progress: 1,
        downloadedBytes,
        contentLength,
        releaseNotes: releaseNotesForUpdate(pendingUpdate),
        message: "Update downloaded and ready to install.",
        error: keepError,
        promptOpen: true,
        lastCheckedAt: now(),
      });
    } catch (error) {
      if (disposed || checkGeneration !== generation) return;
      const message = safeErrorMessage(error);
      const failure = updateFailureText(downloadStarted, downloadVersion);
      const visibleError = keepError ?? failure;
      const pending = pendingUpdate;
      if (pending && !installInFlight) {
        // A failed check must not hide a downloaded update. Interactive checks
        // may show the error, but Install stays available.
        onLog(
          `${interactive ? "Updater error" : "Update check failed"} (pending ${pending.version} kept): ${message}`,
        );
        emit({
          status: "ready",
          releaseNotes: releaseNotesForUpdate(pending),
          promptOpen: interactive || state.promptOpen,
          message: "Update downloaded and ready to install.",
          error: interactive ? failure : undefined,
        });
        return;
      }
      onLog(
        `${interactive ? "Updater error" : "Update check failed"}: ${message}`,
      );
      emit({
        status: "error",
        message: failure,
        error: visibleError,
        releaseNotes: pendingUpdate
          ? releaseNotesForUpdate(pendingUpdate)
          : undefined,
        promptOpen: false,
        lastCheckedAt: now(),
      });
    } finally {
      if (checkedUpdate && checkedUpdate !== pendingUpdate) {
        closeUpdate(checkedUpdate);
      }
    }
  };

  const startCheck = (
    interactive: boolean,
    keepError?: string,
  ): Promise<void> => {
    if (disposed || isDevelopment || installInFlight) return Promise.resolve();
    if (checkInFlight) {
      const checkIsStale = checkInFlightGeneration !== generation;
      if (
        checkIsStale ||
        keepError !== undefined ||
        (interactive && !inFlightCheckIsInteractive)
      ) {
        // A channel change invalidates the existing promise. Always queue a
        // fresh check for the current generation instead of handing the
        // caller the stale promise and swallowing its manual request.
        return checkInFlight.then(() => startCheck(interactive, keepError));
      }
      return checkInFlight;
    }
    checkInFlightGeneration = generation;
    inFlightCheckIsInteractive = interactive;
    checkInFlight = runCheck(interactive, keepError).finally(() => {
      checkInFlight = null;
      checkInFlightGeneration = null;
      inFlightCheckIsInteractive = false;
    });
    return checkInFlight;
  };

  return {
    configure(nextSettings: AppSettings): void {
      const channelChanged =
        settings.updateChannel !== nextSettings.updateChannel;
      settings = { ...nextSettings };
      emit({
        channel: settings.updateChannel,
        ...(channelChanged ? { resolvedChannel: undefined } : {}),
      });
      if (channelChanged) discardPending();
    },

    startupCheck(): Promise<void> {
      if (settings.autoCheckUpdates !== true) return Promise.resolve();
      return startCheck(false);
    },

    checkNow(): Promise<void> {
      return startCheck(true);
    },

    showPending(): void {
      if (!pendingUpdate || state.status === "installing") return;
      emitPendingReady(true);
    },

    dismissPending(): void {
      if (!pendingUpdate || state.status === "installing") return;
      emit({
        status: "ready",
        promptOpen: false,
        error: undefined,
        message: "Update downloaded and ready to install.",
      });
    },

    async installPending(prepare?: () => Promise<void>): Promise<void> {
      const update = pendingUpdate;
      if (!update || installInFlight) return;
      const installGeneration = generation;
      installInFlight = true;
      emit({
        status: "installing",
        promptOpen: false,
        error: undefined,
        message: `Installing version ${update.version}…`,
      });
      let installing = false;
      let recoveryFailure: string | undefined;
      try {
        await prepare?.();
        // A channel change or dispose while preparing drops this update.
        if (
          disposed ||
          installGeneration !== generation ||
          discardPendingAfterInstall
        ) {
          return;
        }
        installing = true;
        // On Windows the passive NSIS updater exits and starts Arlet again.
        // Do not invoke a second process restart; it would race that handoff.
        await update.install();
        // install() has settled, so it is now safe to detach the resource.
        if (pendingUpdate === update) {
          pendingUpdate = null;
          pendingTarget = undefined;
          pendingResolvedChannel = STABLE_CHANNEL;
        }
        if (!disposed && installGeneration === generation) {
          emit({
            status: "idle",
            version: undefined,
            progress: undefined,
            downloadedBytes: undefined,
            contentLength: undefined,
            releaseNotes: undefined,
            promptOpen: false,
            message: "Update installed. Restarting Arlet…",
            error: undefined,
          });
        }
      } catch (error) {
        if (disposed || installGeneration !== generation) return;
        const message = safeErrorMessage(error);
        onLog(`Update install failed: ${message}`);
        if (installing) {
          const failure = `Failed to install update. ${message}`;
          recoveryFailure = failure;
          // The updater's exit hook hid the window, removed the tray and
          // emptied the resource table, so the old update cannot be closed.
          pendingUpdate = null;
          pendingTarget = undefined;
          pendingResolvedChannel = STABLE_CHANNEL;
          emit({
            status: "ready",
            promptOpen: true,
            message: "Update is ready to install.",
            error: failure,
          });
          await invokeFn("restore_after_failed_update").catch(
            (restoreError: unknown) => {
              onLog(
                `Restoring Arlet after a failed update failed: ${safeErrorMessage(restoreError)}`,
              );
            },
          );
        } else {
          emit({
            status: "ready",
            promptOpen: true,
            message: "Update is ready to install.",
            error: message,
          });
        }
        throw error;
      } finally {
        installInFlight = false;
        if (discardPendingAfterInstall) {
          discardPendingAfterInstall = false;
          if (pendingUpdate) {
            advanceGeneration();
            clearPending();
            if (!disposed) {
              emit({
                status: "idle",
                target: undefined,
                version: undefined,
                progress: undefined,
                downloadedBytes: undefined,
                contentLength: undefined,
                releaseNotes: undefined,
                error: undefined,
                message: undefined,
                promptOpen: false,
              });
            }
          }
        }
        if (
          recoveryFailure !== undefined &&
          !disposed &&
          installGeneration === generation
        ) {
          void startCheck(true, recoveryFailure).catch((error: unknown) => {
            onLog(`Update recovery check failed: ${safeErrorMessage(error)}`);
          });
        }
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      advanceGeneration();
      clearPending();
      emit({ releaseNotes: undefined });
    },
  };
}
