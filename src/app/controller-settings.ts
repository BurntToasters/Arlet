import { setNativeLogDebugMode } from "../diagnostics/native.ts";
import { reportActionError } from "../components/action-errors.ts";
import {
  readMusicKitBitrate,
  setAutoplayEnabled,
  writeMusicKitBitrate,
} from "../musickit/player.ts";
import {
  getState,
  setSettings,
  setWindowEffectState,
  type AppSettings,
  type AudioQuality,
  type ExplicitContentPreference,
  type ThemePreference,
  type UpdateChannel,
  type WindowEffectPreference,
} from "../state.ts";
import {
  applyWindowEffect,
  readSettings as readPersistedSettings,
  resetSettings as resetPersistedSettings,
  saveSettings as savePersistedSettings,
  watchSystemTheme,
  type InvokeFunction,
} from "./settings.ts";
import { errorMessage, type ControllerContext } from "./controller-support.ts";
import type { createPlayback } from "./playback.ts";
import type { createPlaybackSession } from "./playback-session.ts";

const VOLUME_SAVE_DELAY_MS = 300;

export interface ControllerSettingsDependencies {
  invokeFn: InvokeFunction;
  playback: ReturnType<typeof createPlayback>;
  playbackSession: ReturnType<typeof createPlaybackSession>;
  /** Hands the updater the settings whenever the update preferences change. */
  configureUpdater(settings: AppSettings): void;
  /** Reloads the saved pins after settings load. */
  loadPins(): Promise<void>;
  /** Waits for playlist saves in flight before a reset cuts them off. */
  waitForPlaylistWrites(): Promise<void>;
}

/** Settings persistence, the debounced volume save, and settings setters. */
export function createControllerSettings(
  context: ControllerContext,
  deps: ControllerSettingsDependencies,
) {
  const { log } = context;
  const { invokeFn, playback, playbackSession, configureUpdater } = deps;
  let volumeSaveQueue: Promise<void> = Promise.resolve();
  let volumeSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let volumeSaveWaiters: Array<() => void> = [];
  let stopThemeWatcher: (() => void) | undefined;
  /**
   * Set while the saved file cannot be read: the defaults the app is running
   * on. A save then merges the user's changes into a fresh read of the file
   * instead of writing these defaults over it. Cleared once that merge is saved.
   */
  let unreadableDefaults: AppSettings | undefined;
  /** What the settings file holds, as far as the app knows. */
  let persisted: AppSettings = getState().settings;

  const applyCurrentEffect = async (): Promise<void> => {
    const settings = getState().settings;
    const result = await applyWindowEffect(
      settings.windowEffect,
      settings.theme,
      invokeFn,
    );
    setWindowEffectState(result);
    if (result.fallbackReason) {
      log(`Window effect fallback: ${result.fallbackReason}`);
    }
  };

  /**
   * Writes the current settings. While the saved file cannot be read, it reads
   * the file again first and writes only the values the user changed from the
   * defaults, on top of the file. If the file still cannot be read, nothing is
   * written and the save is rejected.
   */
  const writeCurrentSettings = async (): Promise<void> => {
    const defaults = unreadableDefaults;
    if (defaults === undefined) {
      const settings = getState().settings;
      await savePersistedSettings(settings, invokeFn);
      persisted = settings;
      return;
    }
    const read = await readPersistedSettings(invokeFn);
    if (!read.readable) {
      throw new Error(
        "Settings could not be read, so this change was not saved.",
      );
    }
    const changed = Object.fromEntries(
      Object.entries(getState().settings).filter(
        ([key, value]) =>
          JSON.stringify(value) !==
          JSON.stringify(defaults[key as keyof AppSettings]),
      ),
    );
    const merged: AppSettings = { ...read.settings, ...changed };
    persisted = read.settings;
    await applyLoadedSettings(merged);
    unreadableDefaults = undefined;
    await savePersistedSettings(merged, invokeFn);
    persisted = merged;
  };

  /**
   * Every settings save goes through one queue and reads the settings when it
   * runs, so an older snapshot can never land after a newer one. `refused`
   * runs before the next save reads them.
   */
  const queueSettingsSave = (refused?: () => Promise<void>): Promise<void> => {
    const save = volumeSaveQueue
      .then(() => writeCurrentSettings())
      .catch(async (error: unknown) => {
        await refused?.();
        throw error;
      });
    volumeSaveQueue = save.then(
      () => undefined,
      (error: unknown) => {
        try {
          log(`Settings save failed: ${errorMessage(error)}`);
        } catch {
          return;
        }
      },
    );
    return save;
  };

  /**
   * Puts back what a refused save changed, unless something newer changed it
   * since, so a later save cannot carry the refused value into the file. The
   * running app follows the restored values.
   */
  const rollBack = async (
    attempted: AppSettings,
    keys: readonly (keyof AppSettings)[],
  ): Promise<void> => {
    const current = getState().settings;
    const refused = keys.filter((key) => current[key] === attempted[key]);
    // Published even when nothing differs: a control the user moved redraws.
    setSettings({
      ...current,
      ...Object.fromEntries(refused.map((key) => [key, persisted[key]])),
    });
    const changed = (...names: (keyof AppSettings)[]): boolean =>
      names.some((name) => refused.includes(name));
    const settings = getState().settings;
    try {
      if (changed("debugMode")) setNativeLogDebugMode(settings.debugMode);
      if (changed("autoCheckUpdates", "updateChannel")) {
        configureUpdater(settings);
      }
      const music = context.getMusic();
      if (music && changed("autoplay", "explicitContent")) {
        applyAutoplaySetting(music);
      }
      if (music && changed("audioQuality")) applyAudioQuality(music);
      if (changed("theme", "windowEffect")) await applyCurrentEffect();
    } catch (error) {
      // The save error is the one to report.
      log(`Could not restore a setting: ${errorMessage(error)}`);
    }
  };

  /** Shows the new values at once, then saves them. */
  const persistSettings = async (
    change: Partial<AppSettings>,
  ): Promise<void> => {
    const previous = getState().settings;
    const attempted = { ...previous, ...change } as AppSettings;
    const keys = (Object.keys(change) as (keyof AppSettings)[]).filter(
      (key) => attempted[key] !== previous[key],
    );
    setSettings(attempted);
    await queueSettingsSave(() => rollBack(attempted, keys));
  };

  /** A control the user moved redraws when its change never starts. */
  const redrawSettings = (): void => setSettings({ ...getState().settings });

  /** MusicKit, for a setting that cannot change without it. */
  const musicForSetting = (): MusicKit.MusicKitInstance => {
    try {
      return context.requireMusic();
    } catch (error) {
      redrawSettings();
      throw error;
    }
  };

  /** Pushes the saved autoplay preference to MusicKit once it is available. */
  const applyAutoplaySetting = (instance: MusicKit.MusicKitInstance): void => {
    playback.syncPlaybackModes(instance);
    if (!getState().playback.modeCapabilities?.autoplay) return;
    const enabled =
      getState().settings.explicitContent === "clean"
        ? false
        : getState().settings.autoplay;
    if (!setAutoplayEnabled(instance, enabled)) {
      log("Autoplay setting could not be applied in this MusicKit runtime.");
    }
    playback.syncPlaybackModes(instance);
    if (getState().settings.explicitContent === "clean") {
      void playback.enforceCleanQueue().catch((error: unknown) => {
        log(`Clean queue enforcement failed: ${errorMessage(error)}`);
      });
    }
  };

  /**
   * The bitrate MusicKit chose at construction from network speed. "automatic"
   * writes this value back. It is read once per instance, before Arlet writes.
   */
  let startupInstance: MusicKit.MusicKitInstance | undefined;
  let startupBitrate: number | undefined;

  const captureStartupBitrate = (instance: MusicKit.MusicKitInstance): void => {
    if (startupInstance === instance) return;
    startupInstance = instance;
    startupBitrate = readMusicKitBitrate(instance);
  };

  /** The kbps value a quality asks MusicKit for; undefined when there is nothing to write. */
  const bitrateForQuality = (quality: AudioQuality): number | undefined => {
    if (quality === "high") return MusicKit.PlaybackBitrate?.HIGH ?? 256;
    if (quality === "standard") return MusicKit.PlaybackBitrate?.STANDARD ?? 64;
    return startupBitrate;
  };

  /**
   * Pushes an audio quality to MusicKit. MusicKit applies it when the next song
   * is prepared. Returns false when the runtime rejects the write.
   */
  const applyAudioQuality = (
    instance: MusicKit.MusicKitInstance,
    quality: AudioQuality = getState().settings.audioQuality,
  ): boolean => {
    captureStartupBitrate(instance);
    const target = bitrateForQuality(quality);
    if (target === undefined || readMusicKitBitrate(instance) === target) {
      return true;
    }
    if (writeMusicKitBitrate(instance, target)) return true;
    log("Audio quality could not be applied in this MusicKit runtime.");
    return false;
  };

  /**
   * Saves the latest settings once a volume drag settles. During a drag the
   * live level is only in `playback.volume`, so it is copied into settings here.
   */
  const flushVolumeSave = (): void => {
    volumeSaveTimer = undefined;
    const waiters = volumeSaveWaiters;
    volumeSaveWaiters = [];
    const { volume } = getState().playback;
    if (getState().settings.volume !== volume) {
      setSettings({ ...getState().settings, volume });
    }
    void queueSettingsSave().then(
      () => {
        for (const resolve of waiters) resolve();
      },
      (error: unknown) => {
        try {
          reportActionError(error);
        } catch (reportError) {
          log(
            `Could not report volume save failure: ${errorMessage(reportError)}`,
          );
        } finally {
          for (const resolve of waiters) resolve();
        }
      },
    );
  };

  /** Restarts the debounce, so the save waits until the input settles. */
  const scheduleVolumeSave = (): void => {
    if (volumeSaveTimer !== undefined) clearTimeout(volumeSaveTimer);
    volumeSaveTimer = setTimeout(flushVolumeSave, VOLUME_SAVE_DELAY_MS);
  };

  /** Saves a debounced volume change now, instead of waiting for the timer. */
  const flushPendingVolume = (): void => {
    if (volumeSaveTimer !== undefined) {
      clearTimeout(volumeSaveTimer);
      flushVolumeSave();
    }
  };

  /**
   * Pushes loaded settings into the running app: state, native logging, the
   * playback volume, MusicKit autoplay and quality, the updater, and the window
   * effect. The promise settles once the window effect is applied.
   */
  const applyLoadedSettings = (settings: AppSettings): Promise<void> => {
    setSettings(settings);
    setNativeLogDebugMode(settings.debugMode);
    playback.applyPlaybackVolume(settings.volume);
    const music = context.getMusic();
    if (music) {
      applyAutoplaySetting(music);
      applyAudioQuality(music);
    }
    configureUpdater(settings);
    return applyCurrentEffect();
  };

  const loadSettings = async (): Promise<void> => {
    const read = await readPersistedSettings(invokeFn);
    persisted = read.settings;
    if (read.readable) {
      unreadableDefaults = undefined;
    } else {
      // Keep the defaults in use, so a later save can tell what the user changed.
      unreadableDefaults = { ...read.settings };
      log(
        `Settings could not be read: ${errorMessage(read.error)}. Changes are not saved until they can be read.`,
      );
    }
    const effectPromise = applyLoadedSettings(read.settings);
    playbackSession.markSettingsLoaded();
    const pinsPromise = deps.loadPins();
    stopThemeWatcher?.();
    // The material and title bar tint do not follow Windows by themselves.
    stopThemeWatcher = watchSystemTheme(() => {
      if (getState().settings.theme === "system") void applyCurrentEffect();
    });
    await Promise.all([effectPromise, pinsPromise]);
  };

  const setVolume = async (volume: number): Promise<void> => {
    // Slider input fires many times a second. The audio and `playback.volume`
    // follow each one without touching settings, which are written once the
    // drag settles.
    playback.applyPlaybackVolume(volume);
    scheduleVolumeSave();
    await new Promise<void>((resolve) => volumeSaveWaiters.push(resolve));
  };

  const setTheme = async (theme: ThemePreference): Promise<void> => {
    await persistSettings({ theme });
    await applyCurrentEffect();
  };

  const setWindowEffect = async (
    preference: WindowEffectPreference,
  ): Promise<void> => {
    await persistSettings({ windowEffect: preference });
    await applyCurrentEffect();
  };

  const setAutoCheckUpdates = async (enabled: boolean): Promise<void> => {
    const save = persistSettings({ autoCheckUpdates: enabled });
    configureUpdater(getState().settings);
    await save;
  };

  const setAutoplay = async (enabled: boolean): Promise<void> => {
    if (enabled && getState().settings.explicitContent === "clean") {
      redrawSettings();
      throw new Error("Autoplay stays off while Clean is on.");
    }
    const instance = musicForSetting();
    if (!setAutoplayEnabled(instance, enabled)) {
      playback.syncPlaybackModes(instance);
      redrawSettings();
      throw new Error("Autoplay is not available right now.");
    }
    playback.syncPlaybackModes(instance);
    await persistSettings({ autoplay: enabled });
  };

  const setAudioQuality = async (quality: AudioQuality): Promise<void> => {
    const instance = musicForSetting();
    if (!applyAudioQuality(instance, quality)) {
      redrawSettings();
      throw new Error("Audio quality is not available right now.");
    }
    await persistSettings({ audioQuality: quality });
  };

  /** Saves the local content filter and applies it to the current queue. */
  const setExplicitContent = async (
    preference: ExplicitContentPreference,
  ): Promise<void> => {
    if (preference !== "auto" && preference !== "clean") {
      redrawSettings();
      throw new Error("This explicit-content setting is not available.");
    }
    const save = persistSettings({ explicitContent: preference });
    const filter =
      preference === "clean" ? playback.enforceCleanQueue() : Promise.resolve();
    await Promise.all([save, filter]);
  };

  const setTrayIcon = async (enabled: boolean): Promise<void> => {
    await persistSettings({ trayIcon: enabled });
  };

  const setLaunchAtStartup = async (enabled: boolean): Promise<void> => {
    await persistSettings({ launchAtStartup: enabled });
  };

  const setDebugMode = async (enabled: boolean): Promise<void> => {
    await persistSettings({ debugMode: enabled });
    setNativeLogDebugMode(enabled);
    log(enabled ? "Debug Mode turned on." : "Debug Mode turned off.");
  };

  const setSingleKeyShortcuts = async (enabled: boolean): Promise<void> => {
    await persistSettings({ singleKeyShortcuts: enabled });
  };

  const setRestoreSession = async (enabled: boolean): Promise<void> => {
    await persistSettings({ restoreSession: enabled });
    if (!enabled) await playbackSession.discardSavedSession();
  };

  const setUpdateChannel = async (channel: UpdateChannel): Promise<void> => {
    const save = persistSettings({ updateChannel: channel });
    configureUpdater(getState().settings);
    await save;
  };

  const resetSettingsAndRestart = async (): Promise<void> => {
    // A debounced volume save would write the old settings back after the
    // reset, so drop it and let any save already running finish first.
    if (volumeSaveTimer !== undefined) {
      clearTimeout(volumeSaveTimer);
      volumeSaveTimer = undefined;
    }
    const waiters = volumeSaveWaiters;
    volumeSaveWaiters = [];
    for (const resolve of waiters) resolve();
    await volumeSaveQueue;
    // The restart exits without the quit handshake; save the queue and playlists.
    await Promise.all([
      playbackSession.saveNow().catch(() => undefined),
      deps.waitForPlaylistWrites(),
    ]);
    log("Resetting settings to defaults and restarting.");
    await resetPersistedSettings(invokeFn);
  };

  return {
    loadSettings,
    setVolume,
    setTheme,
    setWindowEffect,
    setAutoCheckUpdates,
    setAutoplay,
    setAudioQuality,
    setExplicitContent,
    setTrayIcon,
    setLaunchAtStartup,
    setDebugMode,
    setSingleKeyShortcuts,
    setRestoreSession,
    setUpdateChannel,
    resetSettingsAndRestart,
    applyAutoplaySetting,
    applyAudioQuality,
    captureStartupBitrate,
    scheduleVolumeSave,
    flushPendingVolume,
    /** Settles when every queued settings write has finished. */
    saveQueue: (): Promise<void> => volumeSaveQueue,
    stopThemeWatching: (): void => {
      stopThemeWatcher?.();
      stopThemeWatcher = undefined;
    },
  };
}

export type ControllerSettings = ReturnType<typeof createControllerSettings>;
