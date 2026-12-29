import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { serializeRoute, type HashRouter } from "../routing/router.ts";
import { getState, setUiState, subscribePlaybackPosition } from "../state.ts";
import type { AppController } from "./controller.ts";
import {
  browserKey,
  hasOpenDialog,
  isEditableTarget,
  isShortcutOverlayKey,
  isTextEntryTarget,
  shortcutFor,
  shortcutLetter,
  type ShortcutAction,
} from "./shortcuts.ts";
import { reportActionError } from "../components/action-errors.ts";
import { toggleMute, volumeValueText } from "../components/VolumeControl.tsx";
import { formatTime } from "../components/TransportControls.tsx";
import {
  closeNowPlayingLeavingFullscreen,
  toggleWindowFullscreen,
} from "../components/window-fullscreen.ts";
import {
  AppProvider,
  SPOKEN_EVENT,
  speakSongAfter,
  speakStatus,
  useAppController,
  useAppRouter,
  useAppSlices,
} from "./context.tsx";
import { QueueDrawer } from "../components/QueueDrawer.tsx";
import { Sidebar } from "../components/Sidebar.tsx";
import { PlayerBar } from "../components/PlayerBar.tsx";
import { NowPlaying } from "../components/NowPlaying.tsx";
import { Titlebar } from "../components/Titlebar.tsx";
import { RouteView } from "../views/RouteView.tsx";
import { DevDiagnostics } from "./DevDiagnostics.tsx";
import { MediaSessionSync } from "./MediaSessionSync.tsx";
import { MiniPlayer } from "../components/MiniPlayer.tsx";
import { exitMiniPlayer, toggleMiniPlayer } from "./mini-player.ts";
import { openSearch } from "./open-search.ts";
import { UpdateReadyModal } from "../components/UpdateReadyModal.tsx";
import { UpdateRequiredDialog } from "../components/UpdateRequiredDialog.tsx";
import { QueueChoiceDialog } from "../components/QueueChoiceDialog.tsx";
import { ContextMenu } from "../components/ContextMenu.tsx";
import { PlaylistDialogs } from "../components/PlaylistDialogs.tsx";
import { ShortcutOverlay } from "../components/ShortcutOverlay.tsx";
import { SongInfoDialog } from "../components/SongInfoDialog.tsx";
import { SignOutDialog } from "../components/SignOutDialog.tsx";
import { ActionToasts } from "../components/ActionToasts.tsx";
import { PreviewNotice } from "../components/PreviewNotice.tsx";
import { SessionExpiredNotice } from "../components/SessionExpiredNotice.tsx";
import { TokenExpiryNotice } from "../components/TokenExpiryNotice.tsx";
import type { DiagnosticsStore } from "../diagnostics/store.ts";
import {
  clampWindowsMediaSeek,
  createTimelineSync,
  listenWindowsMediaControls,
  listenWindowsMediaRepeat,
  listenWindowsMediaSeek,
  listenWindowsMediaShuffle,
  updateWindowsMediaTimeline,
  type WindowsMediaControl,
} from "../platform/windows-media.ts";
import { listenBeforeQuit } from "../platform/quit.ts";
import { safeErrorMessage } from "./controller-support.ts";

export interface AppProps {
  controller: AppController;
  router: HashRouter;
  diagnosticsStore?: DiagnosticsStore;
}

/** Logs `<label>: <message>` for a failed call; never rethrows. */
function logFailure(
  controller: Pick<AppController, "log">,
  label: string,
): (error: unknown) => void {
  return (error) => controller.log(`${label}: ${safeErrorMessage(error)}`);
}

/** Logs only the first failure of a streak; `reset` after a success. */
function createFailureStreak(controller: Pick<AppController, "log">): {
  reset(): void;
  catchWith(label: string): (error: unknown) => void;
} {
  let failing = false;
  return {
    reset: () => {
      failing = false;
    },
    catchWith: (label) => (error) => {
      if (failing) return;
      failing = true;
      controller.log(`${label}: ${safeErrorMessage(error)}`);
    },
  };
}

/** True when the page on screen already says why its refresh failed. */
function pageShows(message: string): boolean {
  const text = document.querySelector(".content-scroll")?.textContent ?? "";
  // Home and Radio join one reason per failed request with "; ".
  return message.split("; ").some((part) => part && text.includes(part));
}

/** Logs a failed refresh, and says why where the page itself does not. */
function reportRefreshFailure(
  controller: Pick<AppController, "log">,
): (error: unknown) => void {
  return (error) => {
    logFailure(controller, "Refresh failed")(error);
    // A task later, so the page has rendered the failure.
    window.setTimeout(() => {
      if (!pageShows(safeErrorMessage(error))) reportActionError(error);
    }, 0);
  };
}

// A held seek key takes about five steps a second.
const HELD_SEEK_GAP_MS = 200;

/** Keys that move focus, so what follows is keyboard use. */
function movesFocus(event: KeyboardEvent): boolean {
  if (event.key === "Tab") return true;
  if (!event.key.startsWith("Arrow")) return false;
  // Arrows with a modifier are shortcuts, which leave the focus alone.
  return !(event.ctrlKey || event.altKey || event.shiftKey || event.metaKey);
}

/** A focused slider already says its own value. */
function sliderSpeaks(label: "Volume" | "Playback position"): boolean {
  return (
    document.activeElement?.matches(`input[aria-label="${label}"]`) === true
  );
}

function speakVolume(): void {
  if (sliderSpeaks("Volume")) return;
  const { volume, muted } = getState().playback;
  speakStatus(
    muted || volume <= 0 ? "Muted" : `Volume ${volumeValueText(volume)}`,
  );
}

function speakPosition(): void {
  if (sliderSpeaks("Playback position")) return;
  const { positionSeconds, durationSeconds, pendingRestore } =
    getState().playback;
  // A parked station has no position to move.
  if (durationSeconds <= 0 || pendingRestore?.station) return;
  speakStatus(formatTime(positionSeconds));
}

/** Speaks the user's own playback commands, which the screen only shows. */
function SpokenStatus(): JSX.Element {
  const [said, setSaid] = useState({ message: "", count: 0 });
  useEffect(() => {
    const onSpoken = (event: Event): void => {
      const message = (event as CustomEvent<string>).detail;
      setSaid((last) => ({ message, count: last.count + 1 }));
    };
    window.addEventListener(SPOKEN_EVENT, onSpoken);
    return () => window.removeEventListener(SPOKEN_EVENT, onSpoken);
  }, []);
  // A new node each time, so the same words are said again.
  return (
    <div className="sr-only spoken-status" role="status" data-spoken-status>
      <span key={said.count}>{said.message}</span>
    </div>
  );
}

/** Runs a transport shortcut; false means it did not apply to this state. */
function runShortcut(
  controller: AppController,
  action: ShortcutAction,
): boolean {
  const { playback, initialization, ui } = getState();
  const transportReady =
    initialization.status === "ready" && playback.current !== undefined;
  switch (action.type) {
    case "togglePlayback":
      if (!transportReady) return false;
      void controller.togglePlayback().catch(reportActionError);
      return true;
    case "next":
      if (!transportReady) return false;
      void speakSongAfter(controller.next).catch(reportActionError);
      return true;
    case "previous":
      if (!transportReady) return false;
      void speakSongAfter(controller.previous).catch(reportActionError);
      return true;
    case "seekBy":
      if (!transportReady) return false;
      controller.seekBy(action.seconds);
      speakPosition();
      return true;
    case "adjustVolume":
      controller.adjustVolume(action.delta);
      speakVolume();
      return true;
    case "toggleMute":
      toggleMute(controller);
      speakVolume();
      return true;
    case "closeNowPlaying":
      if (!ui.nowPlayingOpen) return false;
      void closeNowPlayingLeavingFullscreen();
      return true;
    case "toggleFullscreen":
      // The compact window keeps its size; fullscreen would ignore it.
      if (ui.miniPlayer) return false;
      void toggleWindowFullscreen().catch(reportActionError);
      return true;
  }
}

function AppLayout({
  diagnosticsStore,
}: {
  diagnosticsStore?: DiagnosticsStore;
}): JSX.Element {
  // Playback, diagnostics and search are read by child components that own
  // their subscriptions, so a playback tick does not re-render the shell.
  const state = useAppSlices("navigation", "settings", "ui", "windowEffect");
  const controller = useAppControllerForLayout();
  const router = useAppRouter();
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    if (state.settings.theme === "system") {
      delete root.dataset.theme;
    } else {
      root.dataset.theme = state.settings.theme;
    }
    root.dataset.windowEffect = state.windowEffect.applied;
  }, [state.settings.theme, state.windowEffect.applied]);

  // Now Playing covers the page, so a new page would open out of sight. As in
  // RouteView, Search rewriting its address while typing is the same page.
  const route = state.navigation;
  const pageKey = `${router.getEntry()} ${
    route.kind === "search"
      ? `search:${route.all ?? ""}`
      : serializeRoute(route)
  }`;
  const shownPage = useRef(pageKey);
  useEffect(() => {
    if (shownPage.current === pageKey) return;
    shownPage.current = pageKey;
    if (getState().ui.nowPlayingOpen) void closeNowPlayingLeavingFullscreen();
  }, [pageKey]);

  // Whether the focus was last placed by a pointer: a clicked button must not
  // keep Space from playback.
  const clickFocus = useRef(false);

  // Layout effect, so keys work as soon as the shell is on screen.
  useLayoutEffect(() => {
    let lastSeekAt = 0;
    const onPointerDown = (): void => {
      clickFocus.current = true;
    };
    const onFocusKey = (event: KeyboardEvent): void => {
      if (movesFocus(event)) clickFocus.current = false;
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      const miniActive = getState().ui.miniPlayer === true;
      // Taken from the WebView first, also where Arlet then does nothing.
      const browser = browserKey(event);
      if (browser) {
        const used = event.defaultPrevented;
        event.preventDefault();
        if (
          browser === "refresh" &&
          !used &&
          !event.repeat &&
          !hasOpenDialog()
        ) {
          void controller
            .refreshCurrentData()
            .catch(reportRefreshFailure(controller));
        }
        return;
      }
      // A menu, popover or dialog already used this key: one layer per press.
      if (event.defaultPrevented) return;
      const singleKeys = getState().settings.singleKeyShortcuts !== false;
      if (
        event.ctrlKey &&
        event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        shortcutLetter(event) === "m"
      ) {
        // Entering is blocked while typing or in a dialog; leaving never is.
        if (
          !miniActive &&
          (isTextEntryTarget(event.target) || hasOpenDialog())
        ) {
          return;
        }
        event.preventDefault();
        if (!event.repeat) void toggleMiniPlayer().catch(reportActionError);
        return;
      }
      if (
        miniActive &&
        event.key === "Escape" &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        !event.metaKey
      ) {
        if (isEditableTarget(event.target) || hasOpenDialog()) return;
        event.preventDefault();
        if (!event.repeat) void exitMiniPlayer().catch(reportActionError);
        return;
      }
      const action = shortcutFor(event, singleKeys, clickFocus.current);
      if (action) {
        // A held key repeats only seeking, slowed down, and volume.
        const held =
          event.repeat &&
          action.type !== "adjustVolume" &&
          (action.type !== "seekBy" ||
            event.timeStamp - lastSeekAt < HELD_SEEK_GAP_MS);
        if (held) {
          event.preventDefault();
          return;
        }
        if (action.type === "seekBy") lastSeekAt = event.timeStamp;
      }
      if (action && runShortcut(controller, action)) {
        event.preventDefault();
      } else if (action?.type === "togglePlayback" && clickFocus.current) {
        // With nothing to toggle yet, the clicked button must not run again.
        event.preventDefault();
      } else if (isShortcutOverlayKey(event, singleKeys)) {
        // Typing `?` in a field or stacking on another dialog must not open it.
        // The overlay is not rendered in mini mode, so it cannot open there.
        if (miniActive || isEditableTarget(event.target) || hasOpenDialog()) {
          return;
        }
        event.preventDefault();
        if (!event.repeat) setShortcutsOpen(true);
      } else if (
        event.ctrlKey &&
        event.shiftKey &&
        shortcutLetter(event) === "d"
      ) {
        if (!import.meta.env.DEV) return;
        event.preventDefault();
        if (event.repeat) return;
        setUiState({ diagnosticsOpen: !getState().ui.diagnosticsOpen });
      } else if (
        event.ctrlKey &&
        shortcutLetter(event) === "k" &&
        !miniActive
      ) {
        if (hasOpenDialog()) return;
        event.preventDefault();
        if (!event.repeat) openSearch();
      } else if (event.altKey && event.key === "ArrowLeft") {
        // Prevented even behind a dialog, or the WebView goes back itself.
        event.preventDefault();
        if (!event.repeat && !hasOpenDialog()) router.back();
      } else if (event.altKey && event.key === "ArrowRight") {
        event.preventDefault();
        if (!event.repeat && !hasOpenDialog()) router.forward();
      }
    };
    // Capture, so a handler that stops the event cannot hide the input type.
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onFocusKey, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onFocusKey, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [controller, router]);

  // Quitting waits for the queue position to be saved (see tray.rs).
  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    void listenBeforeQuit(() => controller.prepareToQuit())
      .then((unlisten) => {
        if (active) stop = unlisten;
        else unlisten();
      })
      .catch(logFailure(controller, "Quit listener failed to start"));
    return () => {
      active = false;
      stop?.();
    };
  }, [controller]);

  useEffect(() => {
    let active = true;
    let stop: (() => void) | undefined;
    void listenWindowsMediaControls((control) => {
      const run: Record<WindowsMediaControl, () => unknown> = {
        play: () => controller.play(),
        pause: () => controller.pause(),
        next: () => speakSongAfter(controller.next),
        previous: () => speakSongAfter(controller.previous),
      };
      void Promise.resolve()
        .then(run[control])
        .catch(logFailure(controller, `Media control ${control} failed`));
    })
      .then((unlisten) => {
        if (active) stop = unlisten;
        else unlisten();
      })
      .catch(logFailure(controller, "Media control listener failed to start"));
    return () => {
      active = false;
      stop?.();
    };
  }, [controller]);

  useEffect(() => {
    // MusicKit stays the source of truth: these requests call the same
    // controller methods as the in-app buttons, and SMTC then reflects the
    // state the payload effect reads back. Requests before sign-in and
    // MusicKit setup are dropped, not queued.
    let active = true;
    const stops: Array<() => void> = [];
    const track = (listening: Promise<() => void>): void => {
      void listening
        .then((stop) => {
          if (active) stops.push(stop);
          else stop();
        })
        .catch(
          logFailure(controller, "Media control listener failed to start"),
        );
    };
    const ready = (): boolean => getState().initialization.status === "ready";
    track(
      listenWindowsMediaSeek((seconds) => {
        if (!ready()) return;
        const target = clampWindowsMediaSeek(
          seconds,
          getState().playback.durationSeconds,
        );
        if (target !== undefined) {
          void Promise.resolve()
            .then(() => controller.seek(target))
            .catch(logFailure(controller, "Media control seek failed"));
        }
      }),
    );
    track(
      listenWindowsMediaShuffle((enabled) => {
        if (!ready()) return;
        void Promise.resolve()
          .then(() => controller.setShuffleMode(enabled ? "songs" : "off"))
          .catch(logFailure(controller, "Media control shuffle failed"));
      }),
    );
    track(
      listenWindowsMediaRepeat((mode) => {
        if (!ready()) return;
        void Promise.resolve()
          .then(() => controller.setRepeatMode(mode))
          .catch(logFailure(controller, "Media control repeat failed"));
      }),
    );
    return () => {
      active = false;
      for (const stop of stops) stop();
    };
  }, [controller]);

  useEffect(() => {
    const streak = createFailureStreak(controller);
    const onFailure = streak.catchWith("Timeline update failed");
    const sync = createTimelineSync((timeline) => {
      void updateWindowsMediaTimeline(timeline).then(streak.reset, onFailure);
    });
    return subscribePlaybackPosition(() => {
      const { positionSeconds, durationSeconds, status } = getState().playback;
      sync({ positionSeconds, durationSeconds, playing: status === "playing" });
    });
  }, [controller]);

  if (state.ui.miniPlayer) {
    // Only the visible layout changes: playback sync stays on, and toasts live
    // in App. The notices and modals keep their state in the store.
    return (
      <>
        <MediaSessionSync />
        <MiniPlayer />
      </>
    );
  }

  return (
    <div className="app-shell">
      <MediaSessionSync />
      <Titlebar />
      <div className="app-body">
        <Sidebar />
        {state.ui.sidebarOpen ? (
          <button
            className="sidebar-scrim"
            type="button"
            aria-label="Close navigation"
            onClick={() => setUiState({ sidebarOpen: false })}
          />
        ) : null}
        <RouteView route={state.navigation} />
        <QueueDrawer />
      </div>
      <DevDiagnostics diagnosticsStore={diagnosticsStore} />
      <PlayerBar />
      <NowPlaying />
      <ContextMenu />
      <PlaylistDialogs />
      <SongInfoDialog />
      {shortcutsOpen ? (
        <ShortcutOverlay onClose={() => setShortcutsOpen(false)} />
      ) : null}
      <div className="notice-stack">
        <SessionExpiredNotice />
        <PreviewNotice />
        <TokenExpiryNotice />
      </div>
    </div>
  );
}

function useAppControllerForLayout(): AppController {
  // Kept as a named helper so AppLayout's diagnostics wiring remains easy to
  // replace with a richer worker-owned drawer without changing shell markup.
  return useAppController();
}

function UpdateModals(): JSX.Element | null {
  // The mini player is too small for these dialogs, so they render only in
  // the normal shell; the required-update exit is handled by the controller.
  const state = useAppSlices("ui");
  if (state.ui.miniPlayer) return null;
  return (
    <>
      <QueueChoiceDialog />
      <UpdateReadyModal />
      <UpdateRequiredDialog />
    </>
  );
}

export function App({
  controller,
  router,
  diagnosticsStore,
}: AppProps): JSX.Element {
  return (
    <AppProvider controller={controller} router={router}>
      <AppLayout diagnosticsStore={diagnosticsStore} />
      {/* Outside the layout, so a toast survives the mini player switch. */}
      <ActionToasts />
      <SignOutDialog />
      <UpdateModals />
      <SpokenStatus />
    </AppProvider>
  );
}

export default App;
