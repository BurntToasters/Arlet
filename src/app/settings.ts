import { invoke } from "@tauri-apps/api/core";
import * as z from "zod/mini";
import type { AppSettings, ThemePreference } from "../state.ts";
import { DEFAULT_SETTINGS } from "../state.ts";
import {
  loadSettingsPayload,
  resetSettingsPayload,
  saveSettingsPayload,
  type InvokeFunction,
} from "../platform/settings.ts";

export {
  applyWindowEffect,
  type InvokeFunction,
  type WindowEffectResult,
} from "../platform/settings.ts";

const themeSchema = z.enum(["system", "light", "dark"]);
const windowEffectSchema = z.enum(["acrylic", "mica", "solid"]);
const updateChannelSchema = z.enum(["auto", "stable", "beta"]);
const audioQualitySchema = z.enum(["high", "standard", "automatic"]);
const explicitContentSchema = z.enum(["auto", "clean"]);
const volumeSchema = z.number().check(z.gte(0), z.lte(1));

function systemMediaQuery(): Pick<MediaQueryList, "matches"> {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    try {
      return window.matchMedia("(prefers-color-scheme: dark)");
    } catch {
      return { matches: false };
    }
  }
  return { matches: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Migrate persisted settings without allowing arbitrary persisted values to
 * become application state. Only reserved `_` keys are carried forward.
 */
export function migrateSettings(raw: unknown): AppSettings {
  let parsed: Record<string, unknown> = {};
  if (typeof raw === "string") {
    try {
      const value: unknown = JSON.parse(raw);
      if (isRecord(value)) parsed = value;
    } catch {
      parsed = {};
    }
  } else if (isRecord(raw)) {
    parsed = raw;
  }

  const candidate = {
    theme: themeSchema.safeParse(parsed.theme),
    windowEffect: windowEffectSchema.safeParse(parsed.windowEffect),
    autoCheckUpdates: z.boolean().safeParse(parsed.autoCheckUpdates),
    updateChannel: updateChannelSchema.safeParse(parsed.updateChannel),
    volume: volumeSchema.safeParse(parsed.volume),
    audioQuality: audioQualitySchema.safeParse(parsed.audioQuality),
    autoplay: z.boolean().safeParse(parsed.autoplay),
    restoreSession: z.boolean().safeParse(parsed.restoreSession),
    trayIcon: z.boolean().safeParse(parsed.trayIcon),
    launchAtStartup: z.boolean().safeParse(parsed.launchAtStartup),
    debugMode: z.boolean().safeParse(parsed.debugMode),
    explicitContent: explicitContentSchema.safeParse(parsed.explicitContent),
  };
  const explicitContent = candidate.explicitContent.success
    ? candidate.explicitContent.data
    : DEFAULT_SETTINGS.explicitContent;
  const reserved = Object.fromEntries(
    Object.entries(parsed).filter(([key]) => key.startsWith("_")),
  );
  return {
    ...reserved,
    schemaVersion: 1,
    theme: candidate.theme.success
      ? candidate.theme.data
      : DEFAULT_SETTINGS.theme,
    windowEffect: candidate.windowEffect.success
      ? candidate.windowEffect.data
      : DEFAULT_SETTINGS.windowEffect,
    autoCheckUpdates: candidate.autoCheckUpdates.success
      ? candidate.autoCheckUpdates.data
      : DEFAULT_SETTINGS.autoCheckUpdates,
    updateChannel: candidate.updateChannel.success
      ? candidate.updateChannel.data
      : DEFAULT_SETTINGS.updateChannel,
    volume: candidate.volume.success
      ? candidate.volume.data
      : DEFAULT_SETTINGS.volume,
    audioQuality: candidate.audioQuality.success
      ? candidate.audioQuality.data
      : DEFAULT_SETTINGS.audioQuality,
    autoplay: candidate.autoplay.success
      ? candidate.autoplay.data
      : DEFAULT_SETTINGS.autoplay,
    restoreSession: candidate.restoreSession.success
      ? candidate.restoreSession.data
      : DEFAULT_SETTINGS.restoreSession,
    trayIcon: candidate.trayIcon.success
      ? candidate.trayIcon.data
      : DEFAULT_SETTINGS.trayIcon,
    launchAtStartup: candidate.launchAtStartup.success
      ? candidate.launchAtStartup.data
      : DEFAULT_SETTINGS.launchAtStartup,
    debugMode: candidate.debugMode.success
      ? candidate.debugMode.data
      : DEFAULT_SETTINGS.debugMode,
    // Legacy "allow" is not in the schema, so it always migrates to Auto.
    explicitContent,
  };
}

export function serializeSettings(settings: AppSettings): string {
  const reserved = Object.fromEntries(
    Object.entries(settings).filter(([key]) => key.startsWith("_")),
  );
  return JSON.stringify({
    ...reserved,
    schemaVersion: 1,
    theme: settings.theme,
    windowEffect: settings.windowEffect,
    autoCheckUpdates: settings.autoCheckUpdates,
    updateChannel: settings.updateChannel,
    volume: settings.volume,
    audioQuality: settings.audioQuality,
    autoplay: settings.autoplay,
    restoreSession: settings.restoreSession,
    trayIcon: settings.trayIcon,
    launchAtStartup: settings.launchAtStartup,
    debugMode: settings.debugMode,
    explicitContent: settings.explicitContent,
  });
}

export function darkModeForTheme(
  theme: ThemePreference,
  mediaQuery: Pick<MediaQueryList, "matches"> = systemMediaQuery(),
): boolean {
  return theme === "dark" || (theme === "system" && mediaQuery.matches);
}

export function watchSystemTheme(
  listener: (dark: boolean) => void,
  matchMedia: (query: string) => MediaQueryList = (query) =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(query)
      : ({ matches: false } as MediaQueryList),
): () => void {
  let query: MediaQueryList;
  try {
    query = matchMedia("(prefers-color-scheme: dark)");
  } catch {
    return () => undefined;
  }
  const onChange = (event: MediaQueryListEvent): void =>
    listener(event.matches);
  if (typeof query.addEventListener === "function") {
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }
  if (typeof query.addListener === "function") {
    query.addListener(onChange);
    return () => query.removeListener?.(onChange);
  }
  return () => undefined;
}

export interface SettingsReadResult {
  settings: AppSettings;
  /** False when the native read failed. `settings` is then a copy of the defaults. */
  readable: boolean;
  error?: unknown;
}

/**
 * Reads the saved settings and says whether the read worked. A failed read
 * returns the defaults, which must not be saved over the file.
 */
export async function readSettings(
  invokeFn: InvokeFunction = invoke as InvokeFunction,
): Promise<SettingsReadResult> {
  try {
    const raw = await loadSettingsPayload(invokeFn);
    return { settings: migrateSettings(raw), readable: true };
  } catch (error) {
    return { settings: { ...DEFAULT_SETTINGS }, readable: false, error };
  }
}

export async function loadSettings(
  invokeFn: InvokeFunction = invoke as InvokeFunction,
): Promise<AppSettings> {
  return (await readSettings(invokeFn)).settings;
}

export async function saveSettings(
  settings: AppSettings,
  invokeFn: InvokeFunction = invoke as InvokeFunction,
): Promise<void> {
  await saveSettingsPayload(serializeSettings(settings), invokeFn);
}

export async function resetSettings(
  invokeFn: InvokeFunction = invoke as InvokeFunction,
): Promise<void> {
  await resetSettingsPayload(invokeFn);
}
