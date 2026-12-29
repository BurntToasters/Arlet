import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  ArrowLeft,
  ArrowRight,
  Bug,
  ChevronDown,
  Check,
  CircleAlert,
  Copy,
  Database,
  LoaderCircle,
  LogIn,
  LogOut,
  Menu,
  Minus,
  RefreshCw,
  RotateCcw,
  Settings,
  Square,
  X,
} from "lucide-preact";
import type { JSX, TargetedMouseEvent } from "preact";
import appIconUrl from "../assets/app-icon.png";
import {
  useAppController,
  useAppRouter,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import { isDeveloperTokenExpired } from "../app/session-health.ts";
import { useOnline } from "../app/use-online.ts";
import { getState, setUiState, type RuntimeAppState } from "../state.ts";
import {
  closeWindow,
  isWindowMaximized,
  listenWindowResize,
  minimizeWindow,
  beginWindowDragOnMove,
  toggleMaximize,
  bindSnapLayout,
} from "../platform/window.ts";
import { IconButton } from "./IconButton.tsx";
import { reconnect } from "./OfflineBanner.tsx";
import { storefrontName } from "./Sidebar.tsx";
import { reportActionError } from "./action-errors.ts";
import { requestSignOut } from "./SignOutDialog.tsx";
import { useMenuKeys } from "./use-menu-keys.ts";
import { subscribeScrimDialogs } from "./use-modal-dialog.ts";
import { closeNowPlayingLeavingFullscreen } from "./window-fullscreen.ts";

function readLastRefresh(
  state: Pick<RuntimeAppState, "account" | "library">,
): number | undefined {
  const accountRefresh = state.account.lastRefreshAt;
  if (accountRefresh !== undefined && Number.isFinite(accountRefresh)) {
    return accountRefresh;
  }
  const timestamps = Object.values(state.library.collections)
    .map((collection) => collection.lastUpdatedAt)
    .filter((value): value is number => value !== undefined)
    .filter((value) => Number.isFinite(value));
  return timestamps.length ? Math.max(...timestamps) : undefined;
}

function formatLastRefresh(value: number | undefined): string {
  if (value === undefined) return "Not refreshed yet";
  return `Last refreshed ${new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(value))}`;
}

export function Titlebar(): JSX.Element {
  const state = useAppSlices(
    "account",
    "auth",
    "developerTokenExpiresAt",
    "initialization",
    "library",
    "navigation",
  );
  const sidebarOpen = useAppSelector((store) => store.ui.sidebarOpen);
  const diagnosticsOpen = useAppSelector((store) => store.ui.diagnosticsOpen);
  const controller = useAppController();
  const router = useAppRouter();
  const maximizeButton = useRef<HTMLButtonElement>(null);
  const statusButton = useRef<HTMLButtonElement>(null);
  const statusMenu = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const navigation = useRef<HTMLDivElement>(null);
  const statusWrap = useRef<HTMLDivElement>(null);
  const [maximized, setMaximized] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const showDiagnostics = import.meta.env.DEV;
  const account = state.account;
  const country = storefrontName(account.storefront);
  const online = useOnline();
  const lastRefresh = readLastRefresh(state);

  // Dialogs leave the title bar free: dragging and the window buttons work,
  // while the menu, history and connection controls stay inert. Applied
  // synchronously so a closing dialog can return focus to the status button.
  useLayoutEffect(() => {
    const apply = (open: boolean): void => {
      for (const node of [
        menuButton.current,
        navigation.current,
        statusWrap.current,
      ]) {
        if (node) node.inert = open;
      }
      if (open) setStatusOpen(false);
    };
    return subscribeScrimDialogs(apply);
  }, []);

  useEffect(() => {
    let active = true;
    // A denied or failed IPC call only leaves the maximize icon as it is.
    const syncMaximized = (): void => {
      void isWindowMaximized()
        .then((value) => {
          if (active && value !== undefined) setMaximized(value);
        })
        .catch(() => undefined);
    };
    syncMaximized();
    let stopResize: (() => void) | undefined;
    void listenWindowResize(syncMaximized)
      .then((cleanup) => {
        if (active) stopResize = cleanup;
        else cleanup();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      stopResize?.();
    };
  }, []);

  useMenuKeys(statusMenu, statusButton, statusOpen, () => setStatusOpen(false));

  useEffect(() => {
    const button = maximizeButton.current;
    if (!button) return undefined;
    const binding = bindSnapLayout(button);
    return () => binding.dispose();
  }, []);

  const runWindowAction = (action: () => Promise<unknown>): void => {
    void action().catch((error: unknown) => {
      controller.log(
        `Window action failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  };

  const onTitlebarPointer = (event: TargetedMouseEvent<HTMLElement>): void => {
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-window-control], [data-no-drag]")) return;
    beginWindowDragOnMove(event);
  };

  const onTitlebarDoubleClick = (
    event: TargetedMouseEvent<HTMLElement>,
  ): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-no-drag]")) return;
    runWindowAction(async () => {
      const value = await toggleMaximize();
      if (value !== undefined) setMaximized(value);
    });
  };

  const onMaximize = (): void => {
    runWindowAction(async () => {
      const value = await toggleMaximize();
      if (value !== undefined) setMaximized(value);
    });
  };

  // The menu item that had focus is gone, so focus returns to the button.
  const closeStatusMenu = (): void => {
    setStatusOpen(false);
    statusButton.current?.focus();
  };

  const runStatusAction = (
    action: (() => Promise<unknown>) | undefined,
  ): void => {
    if (!action) return;
    closeStatusMenu();
    void action().catch((error: unknown) => {
      controller.log(
        `Connection menu action failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      reportActionError(error);
    });
  };

  const refreshCurrentView = (): void => {
    runStatusAction(() => controller.refreshCurrentData());
  };

  const sessionExpired =
    state.auth.status === "authorized" && state.auth.sessionExpired === true;
  const cancelSignIn = (): void => {
    closeStatusMenu();
    controller.cancelSignIn();
  };
  const accessExpired = isDeveloperTokenExpired(
    state.developerTokenExpiresAt,
    Date.now(),
  );
  const signingOut =
    state.auth.status === "unauthorized" && state.auth.signingOut === true;
  const statusLabel =
    state.initialization.status === "ready"
      ? accessExpired
        ? "Access expired"
        : state.auth.status === "authorized"
          ? sessionExpired
            ? "Sign in needed"
            : "Connected"
          : "Ready"
      : state.initialization.status === "error"
        ? online
          ? "Can't connect"
          : "Offline"
        : "Starting";
  const statusTone =
    sessionExpired || accessExpired ? "error" : state.initialization.status;
  const signedInLabel = "Apple Music account";

  return (
    // No data-tauri-drag-region: Tauri would start the drag on the press itself.
    <header
      className="titlebar"
      onMouseDown={onTitlebarPointer}
      onDblClick={onTitlebarDoubleClick}
    >
      <button
        ref={menuButton}
        className="mobile-menu-button icon-button"
        type="button"
        aria-label={sidebarOpen ? "Close navigation" : "Open navigation"}
        title={sidebarOpen ? "Close navigation" : "Open navigation"}
        aria-expanded={sidebarOpen}
        onClick={() => setUiState({ sidebarOpen: !sidebarOpen })}
        data-no-drag
      >
        <Menu aria-hidden="true" size={18} strokeWidth={1.9} />
      </button>
      <div className="titlebar-brand">
        <img
          className="brand-mark"
          src={appIconUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
        />
        <span className="brand-name">Arlet</span>
      </div>

      <div ref={navigation} className="titlebar-navigation" data-no-drag>
        <IconButton
          icon={ArrowLeft}
          label="Go back"
          shortcut="Alt+←"
          className="titlebar-nav-button"
          onClick={router.back}
        />
        <IconButton
          icon={ArrowRight}
          label="Go forward"
          shortcut="Alt+→"
          className="titlebar-nav-button"
          onClick={router.forward}
        />
      </div>

      <div ref={statusWrap} className="titlebar-status-wrap" data-no-drag>
        <button
          ref={statusButton}
          className="titlebar-status"
          type="button"
          aria-label={`${statusLabel}, Apple Music connection`}
          aria-haspopup="menu"
          aria-expanded={statusOpen}
          onClick={() => setStatusOpen((open) => !open)}
          data-no-drag
        >
          <span
            className={`status-dot status-${statusTone}`}
            aria-hidden="true"
          />
          <span>{statusLabel}</span>
          <ChevronDown aria-hidden="true" size={14} strokeWidth={1.8} />
        </button>
        {statusOpen ? (
          // Only the action buttons are a menu; the status text stays plain.
          <div ref={statusMenu} className="connection-popover" data-no-drag>
            <div className="connection-popover-heading">
              <span className="eyebrow">Apple Music</span>
              <strong>
                {state.auth.status === "authorized"
                  ? sessionExpired
                    ? "Sign-in expired"
                    : signedInLabel
                  : "Not signed in"}
              </strong>
              <small>
                {sessionExpired
                  ? "Sign in again to keep listening"
                  : state.auth.status === "authorized"
                    ? (country ?? "Connected for this session")
                    : state.initialization.status === "error"
                      ? online
                        ? "Apple Music couldn't start"
                        : "You're offline"
                      : "Sign in to sync your library"}
              </small>
            </div>
            <div className="connection-popover-meta">
              <span>
                {state.initialization.status === "ready" ? (
                  <Check aria-hidden="true" size={14} strokeWidth={1.9} />
                ) : state.initialization.status === "error" ? (
                  <CircleAlert aria-hidden="true" size={14} strokeWidth={1.9} />
                ) : (
                  <LoaderCircle
                    aria-hidden="true"
                    className="spin"
                    size={14}
                    strokeWidth={1.9}
                  />
                )}
                {state.initialization.status === "ready"
                  ? "Apple Music is ready"
                  : state.initialization.status === "error"
                    ? "Apple Music couldn't start"
                    : "Starting Apple Music…"}
              </span>
              <span>
                <Database aria-hidden="true" size={14} strokeWidth={1.8} />
                {formatLastRefresh(lastRefresh)}
              </span>
            </div>
            <div
              className="connection-popover-actions"
              role="menu"
              aria-label="Connection actions"
            >
              <button
                type="button"
                role="menuitem"
                onClick={refreshCurrentView}
                disabled={state.auth.status !== "authorized" || sessionExpired}
              >
                <RefreshCw aria-hidden="true" size={15} strokeWidth={1.8} />
                Refresh this page
              </button>
              {accessExpired ? (
                <button
                  type="button"
                  role="menuitem"
                  data-action="reconnect"
                  onClick={() => {
                    closeStatusMenu();
                    reconnect();
                  }}
                >
                  <RotateCcw aria-hidden="true" size={15} strokeWidth={1.8} />
                  Reconnect
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  closeStatusMenu();
                  // Already on Settings, no route change would uncover it.
                  if (getState().ui.nowPlayingOpen) {
                    void closeNowPlayingLeavingFullscreen();
                  }
                  router.navigate({ kind: "settings" });
                }}
              >
                <Settings aria-hidden="true" size={15} strokeWidth={1.8} />
                Open Settings
              </button>
              {sessionExpired ? (
                <button
                  type="button"
                  role="menuitem"
                  disabled={state.auth.pending === true}
                  onClick={() => runStatusAction(controller.reauthorize)}
                >
                  <LogIn aria-hidden="true" size={15} strokeWidth={1.8} />
                  {state.auth.pending === true
                    ? "Signing in…"
                    : "Sign in again"}
                </button>
              ) : null}
              {sessionExpired && state.auth.pending === true ? (
                <button
                  type="button"
                  role="menuitem"
                  data-action="cancel-sign-in"
                  onClick={cancelSignIn}
                >
                  <X aria-hidden="true" size={15} strokeWidth={1.8} />
                  Cancel
                </button>
              ) : null}
              {state.auth.status === "authorized" ? (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    closeStatusMenu();
                    requestSignOut();
                  }}
                >
                  <LogOut aria-hidden="true" size={15} strokeWidth={1.8} />
                  Sign out
                </button>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  disabled={
                    state.initialization.status !== "ready" ||
                    state.auth.pending === true ||
                    signingOut
                  }
                  onClick={() => runStatusAction(controller.authorize)}
                >
                  <LogIn aria-hidden="true" size={15} strokeWidth={1.8} />
                  {signingOut
                    ? "Signing out…"
                    : state.auth.pending === true
                      ? "Signing in…"
                      : "Sign in"}
                </button>
              )}
              {state.auth.status !== "authorized" &&
              state.auth.pending === true ? (
                <button
                  type="button"
                  role="menuitem"
                  data-action="cancel-sign-in"
                  onClick={cancelSignIn}
                >
                  <X aria-hidden="true" size={15} strokeWidth={1.8} />
                  Cancel
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      <div className="titlebar-spacer" />

      {showDiagnostics ? (
        <button
          className={`titlebar-debug icon-button ${diagnosticsOpen ? "is-active" : ""}`.trim()}
          type="button"
          aria-label="Toggle developer diagnostics"
          aria-pressed={diagnosticsOpen}
          onClick={controller.toggleDiagnostics}
          data-no-drag
        >
          <Bug aria-hidden="true" size={16} strokeWidth={1.8} />
        </button>
      ) : null}

      <div className="window-controls" data-no-drag>
        <button
          className="window-control"
          type="button"
          aria-label="Minimize window"
          title="Minimize window"
          onClick={() => runWindowAction(minimizeWindow)}
          data-window-control
        >
          <Minus aria-hidden="true" size={15} strokeWidth={1.7} />
        </button>
        <button
          ref={maximizeButton}
          className="window-control"
          type="button"
          aria-label={maximized ? "Restore window" : "Maximize window"}
          title={maximized ? "Restore window" : "Maximize window"}
          onClick={onMaximize}
          data-window-control
        >
          {maximized ? (
            <Copy
              aria-hidden="true"
              className="restore-icon"
              size={12}
              strokeWidth={1.7}
            />
          ) : (
            <Square aria-hidden="true" size={12} strokeWidth={1.7} />
          )}
        </button>
        <button
          className="window-control window-control-close"
          type="button"
          aria-label="Close window"
          title="Close window"
          onClick={() => runWindowAction(closeWindow)}
          data-window-control
        >
          <X aria-hidden="true" size={15} strokeWidth={1.7} />
        </button>
      </div>
    </header>
  );
}
