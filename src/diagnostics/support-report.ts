import { redactSensitive } from "../platform/redact.ts";
import { formatPersistedEntry } from "./store.ts";
import type { DiagnosticsSnapshot } from "./types.ts";

export const SUPPORT_REPORT_MAX_ENTRIES = 200;

/** Token-free app state facts that explain most bug reports. */
export interface SupportReportState {
  initialization: { status: string; message?: string };
  auth: {
    status: string;
    sessionExpired?: boolean;
    pending?: boolean;
    signingOut?: boolean;
  };
  /** Only settings that differ from their defaults. */
  settings: Readonly<Record<string, unknown>>;
  updates: {
    status: string;
    channel: string;
    resolvedChannel?: string;
  };
  online: boolean;
  musicKitVersion: string;
}

function stateLines(state: SupportReportState | undefined): string[] {
  if (!state) return [];
  const initialization = state.initialization.message
    ? `${state.initialization.status}: ${state.initialization.message}`
    : state.initialization.status;
  const auth = [
    state.auth.status,
    state.auth.sessionExpired ? "session expired" : "",
    state.auth.pending ? "pending" : "",
    state.auth.signingOut ? "signing out" : "",
  ]
    .filter(Boolean)
    .join(", ");
  const settings = Object.entries(state.settings).map(
    ([key, value]) =>
      `${key}=${typeof value === "string" ? value : String(value)}`,
  );
  const updates = `${state.updates.status} (${state.updates.channel}${
    state.updates.resolvedChannel ? `, ${state.updates.resolvedChannel}` : ""
  })`;
  return [
    "## State",
    `Initialization: ${redactSensitive(initialization)}`,
    `Auth: ${redactSensitive(auth)}`,
    `Settings: ${redactSensitive(settings.length ? settings.join(", ") : "defaults")}`,
    `Updates: ${redactSensitive(updates)}`,
    `Online: ${state.online ? "yes" : "no"}`,
    `MusicKit: ${redactSensitive(state.musicKitVersion)}`,
    "",
  ];
}

/**
 * Plain-text report a release user can paste into a bug report. Entries are
 * already redacted by the store; they are redacted again here because this
 * text leaves the machine.
 */
export function createSupportReport(
  snapshot: DiagnosticsSnapshot,
  now: Date = new Date(),
  state?: SupportReportState,
): string {
  const env = snapshot.environment;
  const environment = env
    ? [
        `Arlet ${env.version} (${env.debug ? "debug" : "release"})`,
        `Tauri ${env.tauriVersion} / ${env.os}-${env.arch}`,
        `WebView2 ${env.webviewVersion ?? "unknown"}`,
        `Windows ${env.windowsBuild ?? "unknown"}`,
      ]
    : ["Environment: unavailable"];
  const entries = snapshot.entries
    .slice(-SUPPORT_REPORT_MAX_ENTRIES)
    .map((entry) => redactSensitive(formatPersistedEntry(entry)));
  const failures = snapshot.failures
    .slice(-20)
    .map((failure) => `- ${redactSensitive(failure)}`);
  return [
    "# Arlet diagnostics report",
    `Generated: ${now.toISOString()}`,
    "",
    ...environment,
    "",
    `Session started: ${snapshot.sessionStartedAt.toISOString()}`,
    `Playback: ${snapshot.playbackStatus} (${snapshot.playbackKind})`,
    `Tracks played: ${snapshot.tracksPlayed}`,
    "",
    ...stateLines(state),
    "## Recent failures",
    ...(failures.length ? failures : ["(none)"]),
    "",
    `## Recent log (last ${entries.length})`,
    ...entries,
    "",
  ].join("\n");
}
