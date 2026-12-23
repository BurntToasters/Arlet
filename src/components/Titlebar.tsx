import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  ArrowLeft,
  ArrowRight,
  Bug,
  ChevronDown,
  Check,
  CircleAlert,
  Database,
  LoaderCircle,
  LogIn,
  LogOut,
  Menu,
  Minus,
  RefreshCw,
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
import { storefrontName } from "./Sidebar.tsx";
import { reportActionError } from "./action-errors.ts";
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
  const [maximized, setMaximized] = useState(false);
  const [statusOpen, setStatusOpen] = useState(false);
  const showDiagnostics = import.meta.env.DEV;
  const account = state.account;
  const country = storefrontName(account.storefront);
  const online = useOnline();
  const lastRefresh = readLastRefresh(state);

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

  // The menu's keys and focus are set up in the commit that opens it: a late
  // passive effect would take focus back after an item was already chosen.
  useLayoutEffect(() => {
    if (!statusOpen) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (
        target instanceof Node &&
        (statusMenu.current?.contains(target) ||
          statusButton.current?.contains(target))
      ) {
        return;
      }
      setStatusOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setStatusOpen(false);
        statusButton.current?.focus();
        return;
      }
      const items = Array.from(
        statusMenu.current?.querySelectorAll<HTMLButtonElement>(
          'button[role="menuitem"]:not(:disabled)',
        ) ?? [],
      );
      const current = items.indexOf(
        document.activeElement as HTMLButtonElement,
      );
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        items[(current + delta + items.length) % items.length]?.focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        (event.key === "Home" ? items[0] : items.at(-1))?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [statusOpen]);

  useLayoutEffect(() => {
    if (!statusOpen) return;
    statusMenu.current
      ?.querySelector<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      )
      ?.focus();
  }, [statusOpen]);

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
  const statusLabel =
    state.initialization.status === "ready"
      ? state.auth.status === "authorized"
        ? sessionExpired
          ? "Sign in needed"
          : "Connected"
        : "Ready"
      : state.initialization.status === "error"
        ? online
          ? "Can't connect"
          : "Offline"
        : "Starting";
  const statusTone = sessionExpired ? "error" : state.initialization.status;
  const signedInLabel = "Apple Music account";

  return (
    // No data-tauri-drag-region: Tauri would start the drag on the press itself.
    <header
      className="titlebar"
      onMouseDown={onTitlebarPointer}
      onDblClick={onTitlebarDoubleClick}
    >
      <button
        className="mobile-menu-button icon-button"
        type="button"
        aria-label={sidebarOpen ? "Close navigation" : "Open navigation"}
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

      <div className="titlebar-navigation" data-no-drag>
        <IconButton
          icon={ArrowLeft}
          label="Go back"
          className="titlebar-nav-button"
          onClick={router.back}
        />
        <IconButton
          icon={ArrowRight}
          label="Go forward"
          className="titlebar-nav-button"
          onClick={router.forward}
        />
      </div>

      <div className="titlebar-status-wrap" data-no-drag>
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
                  onClick={() => runStatusAction(controller.signOut)}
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
                    state.auth.pending === true
                  }
                  onClick={() => runStatusAction(controller.authorize)}
                >
                  <LogIn aria-hidden="true" size={15} strokeWidth={1.8} />
                  {state.auth.pending === true ? "Signing in…" : "Sign in"}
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
          onClick={() => runWindowAction(minimizeWindow)}
          data-window-control
        >
          <Minus aria-hidden="true" size={15} strokeWidth={1.7} />
        </button>
        <button
          ref={maximizeButton}
          className={`window-control${maximized ? " is-active" : ""}`}
          type="button"
          aria-label={maximized ? "Restore window" : "Maximize window"}
          onClick={onMaximize}
          data-window-control
        >
          <Square aria-hidden="true" size={12} strokeWidth={1.7} />
        </button>
        <button
          className="window-control window-control-close"
          type="button"
          aria-label="Close window"
          onClick={() => runWindowAction(closeWindow)}
          data-window-control
        >
          <X aria-hidden="true" size={15} strokeWidth={1.7} />
        </button>
      </div>
    </header>
  );
}
