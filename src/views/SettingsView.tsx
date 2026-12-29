import {
  AlertCircle,
  AudioLines,
  Ban,
  Bug,
  Check,
  ClipboardCopy,
  Download,
  ExternalLink,
  Info,
  Keyboard,
  LifeBuoy,
  ListMusic,
  LoaderCircle,
  Minimize2,
  MonitorCog,
  Palette,
  Play,
  RefreshCw,
  RotateCcw,
  Scale,
  UserRound,
  X,
} from "lucide-preact";
import type { JSX, TargetedEvent } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import {
  useAppController,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import { SHORTCUT_HELP } from "../app/shortcuts.ts";
import { useOnline } from "../app/use-online.ts";
import { lazyView } from "../components/lazy.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { ResetSettingsDialog } from "../components/ResetSettingsDialog.tsx";
import { requestSignOut } from "../components/SignOutDialog.tsx";
import { useModalDialog } from "../components/use-modal-dialog.ts";
import {
  createTauriEnvironmentAdapter,
  type NativeDiagnosticsInfo,
} from "../diagnostics/native.ts";
import { wasSignedIn } from "../state.ts";
import type {
  ExplicitContentPreference,
  RuntimeAppState,
  ThemePreference,
  UpdateChannel,
  UpdateState,
  WindowEffectPreference,
} from "../state.ts";
import type { AudioQuality } from "../state-types.ts";
import { reportActionError } from "../components/action-errors.ts";
import { openAboutLink } from "../platform/support.ts";
import { storefrontName } from "../components/Sidebar.tsx";

interface LicensesDialogProps {
  onClose: () => void;
}

function LicensesDialogShell({
  onClose,
  retry,
}: {
  onClose: () => void;
  retry?: () => void;
}): JSX.Element {
  const dialogRef = useRef<HTMLElement>(null);
  useModalDialog(dialogRef, {
    escapeAnywhere: true,
    initialFocus: () => dialogRef.current,
    onEscape: (event) => {
      event.preventDefault();
      onClose();
    },
  });
  return (
    <div
      className="playlist-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="playlist-dialog licenses-dialog"
        role="dialog"
        aria-modal="true"
        aria-busy={retry ? undefined : true}
        aria-label="Open-source licenses"
        tabIndex={-1}
      >
        <header className="playlist-dialog-header">
          <div>
            <span className="eyebrow">Arlet</span>
            <h2 id="licenses-dialog-title">Open-source licenses</h2>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label="Close licenses"
            onClick={onClose}
          >
            <X aria-hidden="true" size={17} />
          </button>
        </header>
        {retry ? (
          <EmptyState
            compact
            icon={AlertCircle}
            title="Licenses couldn't be shown"
            description="The license list didn't load. Try again, or close this dialog."
            action={
              <button
                className="secondary-button"
                type="button"
                onClick={retry}
              >
                Try again
              </button>
            }
          />
        ) : (
          <p className="licenses-intro" role="status">
            Loading licenses…
          </p>
        )}
      </section>
    </div>
  );
}

// The licenses list is large and opened rarely, so its dialog is a separate
// chunk. Loading and failure keep the dialog shell so Close still works.
const LicensesDialogView = lazyView<LicensesDialogProps>(
  () =>
    import("../components/LicensesDialog.tsx").then(
      (module) => module.LicensesDialog,
    ),
  {
    name: "Licenses",
    loading: ({ onClose }) => <LicensesDialogShell onClose={onClose} />,
    failed: (retry, { onClose }) => (
      <LicensesDialogShell onClose={onClose} retry={retry} />
    ),
  },
);

function updateStatusCopy(updates: UpdateState): string {
  switch (updates.status) {
    case "checking":
      return "Checking for updates…";
    case "downloading":
      return updates.message ?? "Downloading update…";
    case "ready":
      return updates.version
        ? `Version ${updates.version} is downloaded and ready to install.`
        : "Update downloaded and ready to install.";
    case "up-to-date":
      return "You are running the latest version.";
    case "error":
      return updates.message ?? "Unable to check for updates.";
    case "installing":
      return updates.message ?? "Installing update…";
    case "idle":
      return updates.message ?? "Updates have not been checked yet.";
  }
}

function updateChannelDescription(channel: UpdateChannel): string {
  switch (channel) {
    case "auto":
      return "Auto follows stable releases on a stable install and beta releases on a beta install.";
    case "stable":
      return "Stable offers only published stable releases.";
    case "beta":
      return "Beta offers stable and beta preview releases.";
  }
}

function initializationCopy(status: RuntimeAppState["initialization"]): string {
  switch (status.status) {
    case "ready":
      return "Apple Music is ready";
    case "loading":
      return "Starting Apple Music…";
    case "error":
      return status.message;
    case "idle":
      return "Apple Music has not started";
  }
}

export function SettingsView(): JSX.Element {
  const state = useAppSlices(
    "account",
    "auth",
    "initialization",
    "settings",
    "updates",
    "windowEffect",
  );
  // Selected alone so volume drags, which change playback, do not re-render Settings.
  const autoplayAvailable = useAppSelector(
    (store) => store.playback.modeCapabilities?.autoplay,
  );
  const streamingBitrate = useAppSelector((store) => store.playback.bitrate);
  const controller = useAppController();
  const settings = state.settings;
  const online = useOnline();
  const musicReady = state.initialization.status === "ready";
  const musicBlocked = !online
    ? "can't change while you're offline."
    : !musicReady
      ? "can change once Arlet connects to Apple Music."
      : undefined;
  const clean = settings.explicitContent === "clean";
  const authorized = state.auth.status === "authorized";
  const authorizationPending = state.auth.pending === true;
  const signingOut =
    state.auth.status === "unauthorized" && state.auth.signingOut === true;
  // Signed in before, and MusicKit has not said yet whether that still holds.
  const connecting =
    !authorized &&
    wasSignedIn() &&
    (state.initialization.status === "idle" ||
      state.initialization.status === "loading");
  const sessionExpired = authorized && state.auth.sessionExpired === true;
  const account = state.account;
  const country = storefrontName(account.storefront);
  const [licensesOpen, setLicensesOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [aboutExpanded, setAboutExpanded] = useState(false);
  const [advancedExpanded, setAdvancedExpanded] = useState(false);
  // undefined while loading, null when app info is unavailable (browser dev).
  const [appInfo, setAppInfo] = useState<NativeDiagnosticsInfo | null>();
  useEffect(() => {
    let current = true;
    void createTauriEnvironmentAdapter()()
      .then((info) => {
        if (current) setAppInfo(info);
      })
      .catch(() => {
        if (current) setAppInfo(null);
      });
    return () => {
      current = false;
    };
  }, []);
  const appVersion =
    appInfo?.version && appInfo.version !== "unknown"
      ? appInfo.version
      : undefined;
  const versionCopy =
    appVersion ?? (appInfo === undefined ? "Loading…" : "Unknown");
  const { resolvedChannel } = state.updates;
  const channelInUse = resolvedChannel
    ? `${resolvedChannel === "beta" ? "Beta" : "Stable"}${settings.updateChannel === "auto" ? " (auto)" : ""}`
    : "Not checked yet";
  const [reportCopied, setReportCopied] = useState(false);
  useEffect(() => {
    if (!reportCopied) return undefined;
    const timer = window.setTimeout(() => setReportCopied(false), 2500);
    return () => window.clearTimeout(timer);
  }, [reportCopied]);
  const copyReport = (): void => {
    void Promise.resolve(controller.copyDiagnosticsReport())
      .then(() => setReportCopied(true))
      .catch(reportActionError);
  };

  const updateTheme = (event: TargetedEvent<HTMLSelectElement>): void => {
    void controller
      .setTheme(event.currentTarget.value as ThemePreference)
      .catch(reportActionError);
  };
  const updateAudioQuality = (
    event: TargetedEvent<HTMLSelectElement>,
  ): void => {
    void Promise.resolve(
      controller.setAudioQuality(event.currentTarget.value as AudioQuality),
    ).catch(reportActionError);
  };
  const updateExplicitContent = (
    event: TargetedEvent<HTMLSelectElement>,
  ): void => {
    void Promise.resolve(
      controller.setExplicitContent(
        event.currentTarget.value as ExplicitContentPreference,
      ),
    ).catch(reportActionError);
  };
  const updateEffect = (event: TargetedEvent<HTMLSelectElement>): void => {
    void controller
      .setWindowEffect(event.currentTarget.value as WindowEffectPreference)
      .catch(reportActionError);
  };
  const updateChannel = (event: TargetedEvent<HTMLSelectElement>): void => {
    void controller
      .setUpdateChannel(event.currentTarget.value as UpdateChannel)
      .catch(reportActionError);
  };
  const updateBusy = ["checking", "downloading", "installing"].includes(
    state.updates.status,
  );
  const updaterAvailable = !import.meta.env.DEV;
  const updateProgress =
    state.updates.progress === undefined
      ? undefined
      : Math.round(state.updates.progress * 100);

  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">Arlet</span>
          <h1 tabIndex={-1}>Settings</h1>
        </div>
      </div>

      <div className="settings-layout">
        <section className="settings-section" aria-labelledby="account-heading">
          <div className="settings-section-heading">
            <span className="settings-icon">
              <UserRound aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="account-heading">Account</h2>
              <p>Your Apple Music connection.</p>
            </div>
          </div>
          <div className="account-card">
            <span className="account-avatar large" aria-hidden="true">
              <UserRound size={22} strokeWidth={1.7} />
            </span>
            <div className="account-card-copy">
              <strong>
                {sessionExpired
                  ? "Apple Music sign-in expired"
                  : authorized
                    ? "Apple Music connected"
                    : connecting
                      ? "Connecting to Apple Music…"
                      : "Apple Music not connected"}
              </strong>
              <span>
                {initializationCopy(state.initialization)}
                {authorized && country ? ` · ${country}` : ""}
              </span>
              {authorized ? (
                <span id="sign-in-again-help">
                  Sign in again ends this sign-in when Apple's window opens.
                  Arlet then clears saved library data and the queue. Pins stay
                  only for the same Apple Account.
                </span>
              ) : null}
            </div>
            {authorized ? (
              <>
                <button
                  className={
                    sessionExpired ? "primary-button" : "secondary-button"
                  }
                  type="button"
                  aria-disabled={authorizationPending || undefined}
                  aria-describedby="sign-in-again-help"
                  onClick={() => {
                    if (authorizationPending) return;
                    void controller.reauthorize().catch(reportActionError);
                  }}
                >
                  {authorizationPending ? "Signing in…" : "Sign in again"}
                </button>
                {authorizationPending ? (
                  <button
                    className="secondary-button"
                    type="button"
                    data-action="cancel-sign-in"
                    onClick={() => controller.cancelSignIn()}
                  >
                    Cancel
                  </button>
                ) : null}
                <button
                  className="secondary-button"
                  type="button"
                  onClick={requestSignOut}
                >
                  Sign out
                </button>
              </>
            ) : (
              <button
                className="primary-button"
                type="button"
                disabled={state.initialization.status !== "ready"}
                aria-disabled={authorizationPending || signingOut || undefined}
                onClick={() => {
                  if (authorizationPending || signingOut) return;
                  void controller.authorize().catch(reportActionError);
                }}
              >
                {signingOut
                  ? "Signing out…"
                  : authorizationPending
                    ? "Signing in…"
                    : "Sign in"}
              </button>
            )}
            {!authorized && authorizationPending ? (
              <button
                className="secondary-button"
                type="button"
                data-action="cancel-sign-in"
                onClick={() => controller.cancelSignIn()}
              >
                Cancel
              </button>
            ) : null}
          </div>
        </section>

        <section className="settings-section" aria-labelledby="updates-heading">
          <div className="settings-section-heading">
            <span className="settings-icon">
              <RefreshCw aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="updates-heading">Updates</h2>
              <p>Keep Arlet current with signed Windows releases.</p>
            </div>
          </div>
          <div className="settings-fields">
            <label className="settings-field settings-toggle-field">
              <span>
                <Download aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                Check for updates on startup
              </span>
              <input
                type="checkbox"
                checked={settings.autoCheckUpdates}
                disabled={updateBusy}
                onChange={(event) =>
                  void controller
                    .setAutoCheckUpdates(event.currentTarget.checked)
                    .catch(reportActionError)
                }
              />
            </label>
            <div className="settings-item">
              <label className="settings-field">
                <span>
                  <RefreshCw aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                  Release channel
                </span>
                <select
                  value={settings.updateChannel}
                  disabled={updateBusy}
                  aria-describedby="release-channel-help"
                  onChange={updateChannel}
                >
                  <option value="auto">Auto (follow installed release)</option>
                  <option value="stable">Stable</option>
                  <option value="beta">Beta</option>
                </select>
              </label>
              <p id="release-channel-help" className="settings-field-help">
                {updateChannelDescription(settings.updateChannel)}
              </p>
            </div>
          </div>
          {!updaterAvailable ? (
            <p id="update-dev-note" className="update-dev-note" role="note">
              Update checks are available in packaged builds only.
            </p>
          ) : null}
          {state.updates.status === "downloading" ? (
            <div
              className="update-progress"
              role="progressbar"
              aria-label="Update download progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={updateProgress}
            >
              <span
                style={{
                  width: `${updateProgress ?? 0}%`,
                }}
              />
            </div>
          ) : null}
          <div className="update-footer">
            <div
              className={`update-status update-status-${state.updates.status}`}
              role="status"
              aria-live="polite"
              aria-atomic="true"
            >
              {state.updates.status === "downloading" ||
              state.updates.status === "checking" ||
              state.updates.status === "installing" ? (
                <LoaderCircle aria-hidden="true" size={15} className="spin" />
              ) : state.updates.status === "ready" ? (
                <Download aria-hidden="true" size={15} strokeWidth={1.8} />
              ) : state.updates.status === "error" ? (
                <Info aria-hidden="true" size={15} strokeWidth={1.8} />
              ) : (
                <Check aria-hidden="true" size={15} strokeWidth={1.8} />
              )}
              <span>{updateStatusCopy(state.updates)}</span>
            </div>
            <div className="update-actions">
              {state.updates.status === "ready" ? (
                <button
                  className="primary-button"
                  type="button"
                  onClick={() => controller.showPendingUpdate()}
                >
                  <Download aria-hidden="true" size={15} strokeWidth={1.8} />
                  Install update
                </button>
              ) : null}
              <button
                className="secondary-button"
                type="button"
                disabled={!updaterAvailable}
                aria-disabled={updateBusy || undefined}
                aria-describedby={
                  updaterAvailable ? undefined : "update-dev-note"
                }
                onClick={() => {
                  // The updater reports its own failures in this panel.
                  if (updaterAvailable && !updateBusy) {
                    void controller.checkForUpdates().catch(() => undefined);
                  }
                }}
              >
                {updateBusy && state.updates.status === "checking"
                  ? "Checking…"
                  : "Check now"}
              </button>
            </div>
          </div>
        </section>

        <section
          className="settings-section"
          aria-labelledby="playback-heading"
        >
          <div className="settings-section-heading">
            <span className="settings-icon">
              <ListMusic aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="playback-heading">Playback</h2>
              <p>Choose what happens between launches and after the queue.</p>
            </div>
          </div>
          <div className="settings-fields">
            <div className="settings-item">
              <label className="settings-field settings-toggle-field">
                <span>
                  <ListMusic aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                  Resume where I left off
                </span>
                <input
                  type="checkbox"
                  checked={settings.restoreSession}
                  aria-describedby="resume-help"
                  onChange={(event) =>
                    void controller
                      .setRestoreSession(event.currentTarget.checked)
                      .catch(reportActionError)
                  }
                />
              </label>
              <p id="resume-help" className="settings-field-help">
                Resume where I left off restores your last queue and position
                after a restart, paused. Turning it off deletes the saved queue.
              </p>
            </div>
            {/* Until Apple Music is ready, whether it has Autoplay is unknown. */}
            {autoplayAvailable || !musicReady ? (
              <div className="settings-item">
                <label className="settings-field settings-toggle-field">
                  <span>
                    <Play aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                    Autoplay
                  </span>
                  <input
                    type="checkbox"
                    checked={!clean && settings.autoplay}
                    disabled={clean || musicBlocked !== undefined}
                    aria-describedby="autoplay-help"
                    onChange={(event) =>
                      void Promise.resolve(
                        controller.setAutoplay(event.currentTarget.checked),
                      ).catch(reportActionError)
                    }
                  />
                </label>
                <p id="autoplay-help" className="settings-field-help">
                  {clean
                    ? "Autoplay is off while Explicit content is Clean."
                    : musicBlocked
                      ? `Autoplay ${musicBlocked}`
                      : "Autoplay keeps playing similar music after the queue ends."}
                </p>
              </div>
            ) : null}
            <div className="settings-item">
              <label className="settings-field">
                <span>
                  <AudioLines aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                  Audio quality
                </span>
                <select
                  aria-label="Audio quality"
                  value={settings.audioQuality}
                  disabled={musicBlocked !== undefined}
                  aria-describedby="audio-quality-help"
                  onChange={updateAudioQuality}
                >
                  <option value="high">High</option>
                  <option value="standard">Standard</option>
                  <option value="automatic">Automatic</option>
                </select>
              </label>
              <p id="audio-quality-help" className="settings-field-help">
                {musicBlocked
                  ? `Audio quality ${musicBlocked}`
                  : "Audio quality changes apply from the next song."}
              </p>
              {streamingBitrate !== undefined ? (
                <p className="settings-field-help" aria-live="polite">
                  {`Streaming at ${streamingBitrate} kbps`}
                </p>
              ) : null}
            </div>
            <div className="settings-item">
              <label className="settings-field">
                <span>
                  <Ban aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                  Explicit content
                </span>
                <select
                  aria-label="Explicit content"
                  value={settings.explicitContent}
                  aria-describedby="explicit-content-help"
                  onChange={updateExplicitContent}
                >
                  <option value="auto">Auto</option>
                  <option value="clean">Clean</option>
                </select>
              </label>
              <p id="explicit-content-help" className="settings-field-help">
                Clean skips explicit or unrated songs on this device, without
                swapping recordings. Auto leaves content decisions to Apple
                Music.
              </p>
            </div>
          </div>
        </section>

        <section
          className="settings-section"
          aria-labelledby="appearance-heading"
        >
          <div className="settings-section-heading">
            <span className="settings-icon">
              <Palette aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="appearance-heading">Appearance</h2>
              <p>
                Choose how Arlet sits in your Windows desktop. It follows
                Windows contrast and reduced-motion preferences.
              </p>
            </div>
          </div>
          <div className="settings-fields">
            <div className="settings-item">
              <label className="settings-field">
                <span>
                  <MonitorCog aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                  Theme
                </span>
                <select
                  value={settings.theme}
                  aria-describedby="theme-help"
                  onChange={updateTheme}
                >
                  <option value="system">Use system setting</option>
                  <option value="light">Light</option>
                  <option value="dark">Dark</option>
                </select>
              </label>
              <p id="theme-help" className="settings-field-help">
                Use the system theme to keep Arlet in sync with Windows light
                and dark mode.
              </p>
            </div>
            <label className="settings-field">
              <span>
                <Palette aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                Window material
              </span>
              <select value={settings.windowEffect} onChange={updateEffect}>
                <option value="acrylic">Acrylic</option>
                <option value="mica">Mica</option>
                <option value="solid">Solid</option>
              </select>
            </label>
          </div>
          {/* Release builds speak up only when Windows forced a fallback. */}
          {state.windowEffect.fallbackReason || import.meta.env.DEV ? (
            <div className="effect-status" role="status">
              {state.windowEffect.fallbackReason ? (
                <Info aria-hidden="true" size={15} strokeWidth={1.8} />
              ) : (
                <Check aria-hidden="true" size={15} strokeWidth={1.8} />
              )}
              <span>
                Requested {state.windowEffect.requested}; using{" "}
                {state.windowEffect.applied}.
              </span>
              {state.windowEffect.fallbackReason ? (
                <small>{state.windowEffect.fallbackReason}</small>
              ) : null}
            </div>
          ) : null}
        </section>

        <section className="settings-section" aria-labelledby="window-heading">
          <div className="settings-section-heading">
            <span className="settings-icon">
              <Minimize2 aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="window-heading">Window</h2>
              <p>Choose whether Arlet keeps running in the tray.</p>
            </div>
          </div>
          <div className="settings-fields">
            <div className="settings-item">
              <label className="settings-field settings-toggle-field">
                <span>
                  <Minimize2 aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                  Show tray icon
                </span>
                <input
                  type="checkbox"
                  checked={settings.trayIcon}
                  aria-describedby="tray-icon-help"
                  onChange={(event) =>
                    void Promise.resolve(
                      controller.setTrayIcon(event.currentTarget.checked),
                    ).catch(reportActionError)
                  }
                />
              </label>
              <p id="tray-icon-help" className="settings-field-help">
                With Show tray icon on, closing the window keeps Arlet playing
                in the tray. Click the icon to show or hide Arlet, or
                right-click it for playback controls and Quit. With Show tray
                icon off, closing the window quits Arlet.
              </p>
            </div>
            <div className="settings-item">
              <label className="settings-field settings-toggle-field">
                <span>
                  <Minimize2 aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                  Launch Arlet when Windows starts
                </span>
                <input
                  type="checkbox"
                  checked={settings.launchAtStartup}
                  aria-describedby="launch-at-startup-help"
                  onChange={(event) =>
                    void Promise.resolve(
                      controller.setLaunchAtStartup(
                        event.currentTarget.checked,
                      ),
                    ).catch(reportActionError)
                  }
                />
              </label>
              <p id="launch-at-startup-help" className="settings-field-help">
                Launch Arlet when Windows starts opens Arlet at Windows sign-in,
                in the tray when Show tray icon is on.
              </p>
            </div>
          </div>
        </section>

        <section
          className="settings-section"
          aria-labelledby="shortcuts-heading"
        >
          <div className="settings-section-heading">
            <span className="settings-icon">
              <Keyboard aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="shortcuts-heading">Keyboard shortcuts</h2>
              <p>Playback keys are off while you type in a field or dialog.</p>
            </div>
          </div>
          <div className="settings-fields">
            <div className="settings-item">
              <label className="settings-field settings-toggle-field">
                <span>
                  <Keyboard aria-hidden="true" size={16} strokeWidth={1.8} />{" "}
                  Single-key shortcuts
                </span>
                <input
                  type="checkbox"
                  checked={settings.singleKeyShortcuts}
                  aria-describedby="single-key-help"
                  onChange={(event) =>
                    void controller
                      .setSingleKeyShortcuts(event.currentTarget.checked)
                      .catch(reportActionError)
                  }
                />
              </label>
              <p id="single-key-help" className="settings-field-help">
                Single-key shortcuts are M to mute and ? for the shortcut list.
                Ctrl+/ still opens the list when they are off.
              </p>
            </div>
          </div>
          <dl className="shortcut-list">
            {SHORTCUT_HELP.map((entry) => (
              <div
                key={`${entry.keys}:${entry.action}`}
                className="shortcut-row"
              >
                <dt>
                  <kbd>{entry.keys}</kbd>
                </dt>
                <dd>{entry.action}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="settings-section" aria-labelledby="about-heading">
          <div className="settings-section-heading">
            <span className="settings-icon">
              <Info aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="about-heading">About</h2>
              <p>Installed version and active update channel.</p>
            </div>
          </div>
          <div className="settings-fields about-summary-fields">
            <div className="settings-field">
              <span>Arlet version</span>
              <strong>{versionCopy}</strong>
            </div>
            <div className="settings-field">
              <span>Update channel in use</span>
              <strong>{channelInUse}</strong>
            </div>
          </div>
          <button
            className="settings-disclosure-toggle"
            type="button"
            aria-expanded={aboutExpanded}
            aria-controls="about-details"
            aria-describedby="about-heading"
            onClick={() => setAboutExpanded((expanded) => !expanded)}
          >
            {aboutExpanded ? "Show less" : "Show more"}
          </button>
          <div
            id="about-details"
            className="settings-disclosure-panel"
            hidden={!aboutExpanded}
          >
            <div className="settings-fields about-details-fields">
              {appInfo?.webview_version ? (
                <div className="settings-field">
                  <span>WebView2 runtime</span>
                  <strong>{appInfo.webview_version}</strong>
                </div>
              ) : null}
              <button
                className="settings-field about-link"
                type="button"
                onClick={() =>
                  void openAboutLink("project").catch(reportActionError)
                }
              >
                <span>Project page</span>
                <strong>BurntToasters/Arlet</strong>
                <ExternalLink aria-hidden="true" size={14} strokeWidth={1.8} />
              </button>
              <button
                className="settings-field about-link"
                type="button"
                disabled={!appVersion}
                onClick={() =>
                  void openAboutLink("release_notes").catch(reportActionError)
                }
              >
                <span>Release notes</span>
                <strong>
                  {appVersion
                    ? `Version ${appVersion}`
                    : appInfo === undefined
                      ? "Loading…"
                      : "Unavailable"}
                </strong>
                <ExternalLink aria-hidden="true" size={14} strokeWidth={1.8} />
              </button>
              <button
                className="settings-field about-link"
                type="button"
                onClick={() =>
                  void openAboutLink("license").catch(reportActionError)
                }
              >
                <span>License</span>
                <strong>GPL-3.0 license</strong>
                <ExternalLink aria-hidden="true" size={14} strokeWidth={1.8} />
              </button>
            </div>
          </div>
        </section>

        <section className="settings-section" aria-labelledby="support-heading">
          <div className="settings-section-heading">
            <span className="settings-icon">
              <LifeBuoy aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="support-heading">Support</h2>
              <p id="diagnostics-report-help">
                Attach the diagnostics report to bug reports. Tokens are
                removed. The report lists recent app events and errors.
              </p>
            </div>
          </div>
          <div className="settings-actions">
            <button
              className="secondary-button"
              type="button"
              aria-describedby="diagnostics-report-help"
              onClick={copyReport}
            >
              {reportCopied ? (
                <Check aria-hidden="true" size={15} strokeWidth={1.8} />
              ) : (
                <ClipboardCopy aria-hidden="true" size={15} strokeWidth={1.8} />
              )}
              {reportCopied ? "Copied" : "Copy diagnostics report"}
            </button>
            <button
              className="secondary-button"
              type="button"
              onClick={() => setLicensesOpen(true)}
            >
              <Scale aria-hidden="true" size={15} strokeWidth={1.8} />
              Open-source licenses
            </button>
          </div>
        </section>

        <section
          className="settings-section"
          aria-labelledby="advanced-heading"
        >
          <div className="settings-section-heading">
            <span className="settings-icon">
              <Bug aria-hidden="true" size={19} strokeWidth={1.8} />
            </span>
            <div>
              <h2 id="advanced-heading">Advanced</h2>
              <p>Optional diagnostic and reset controls.</p>
            </div>
          </div>
          <button
            className="settings-disclosure-toggle"
            type="button"
            aria-expanded={advancedExpanded}
            aria-controls="advanced-details"
            aria-describedby="advanced-heading"
            onClick={() => setAdvancedExpanded((expanded) => !expanded)}
          >
            {advancedExpanded ? "Show less" : "Show more"}
          </button>
          <div
            id="advanced-details"
            className="settings-disclosure-panel settings-advanced-panel"
            hidden={!advancedExpanded}
          >
            <div className="settings-advanced-details">
              <div className="settings-advanced-group">
                <div className="settings-advanced-heading">
                  <h3>Debug mode</h3>
                </div>
                <div className="settings-fields">
                  <label className="settings-field settings-toggle-field">
                    <span>
                      <Bug aria-hidden="true" size={16} strokeWidth={1.8} />
                      Debug mode
                    </span>
                    <input
                      type="checkbox"
                      checked={settings.debugMode}
                      aria-describedby="debug-mode-help"
                      onChange={(event) =>
                        void Promise.resolve(
                          controller.setDebugMode(event.currentTarget.checked),
                        ).catch(reportActionError)
                      }
                    />
                  </label>
                </div>
                <p id="debug-mode-help" className="settings-field-help">
                  Debug mode writes Arlet's log, including how long each song
                  takes to start, to
                  %LOCALAPPDATA%\run.rosie.arlet\logs\arlet.log. The log never
                  contains your Apple Music tokens. Leave it off unless you are
                  looking into a problem.
                </p>
              </div>
              <div className="settings-advanced-group">
                <div className="settings-advanced-heading">
                  <h3>Reset</h3>
                  <p id="reset-help">
                    Reset restores the default settings and restarts Arlet. Your
                    account, library and pins are kept.
                  </p>
                </div>
                <button
                  className="secondary-button"
                  type="button"
                  aria-describedby="reset-help"
                  onClick={() => setResetOpen(true)}
                >
                  <RotateCcw aria-hidden="true" size={15} strokeWidth={1.8} />
                  Reset settings…
                </button>
              </div>
            </div>
          </div>
        </section>

        {import.meta.env.DEV ? (
          <section
            className="settings-section settings-developer"
            aria-labelledby="developer-heading"
          >
            <div className="settings-section-heading">
              <span className="settings-icon">
                <Info aria-hidden="true" size={19} strokeWidth={1.8} />
              </span>
              <div>
                <h2 id="developer-heading">Developer</h2>
                <p>
                  Protected playback diagnostics are available in development
                  builds.
                </p>
              </div>
            </div>
            <button
              className="secondary-button"
              type="button"
              onClick={() =>
                void controller.openMusicDiagnostic().catch(reportActionError)
              }
            >
              Open music.apple.com diagnostic{" "}
              <ExternalLink aria-hidden="true" size={15} strokeWidth={1.8} />
            </button>
          </section>
        ) : null}
      </div>
      {licensesOpen ? (
        <LicensesDialogView onClose={() => setLicensesOpen(false)} />
      ) : null}
      {resetOpen ? (
        <ResetSettingsDialog
          onCancel={() => setResetOpen(false)}
          onConfirm={controller.resetSettingsAndRestart}
        />
      ) : null}
    </>
  );
}
