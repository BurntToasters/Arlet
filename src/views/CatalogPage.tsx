import { AlertCircle, ChevronDown, UserRound, WifiOff } from "lucide-preact";
import type { ComponentChildren, JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useAppController, useAppSelector } from "../app/context.tsx";
import { useOnline } from "../app/use-online.ts";
import { reconnect as reconnectNow } from "../components/OfflineBanner.tsx";
import {
  SkeletonCardGrid,
  SkeletonRows,
  SkeletonStatus,
} from "../components/Skeleton.tsx";
import { wasSignedIn } from "../state.ts";
import { EmptyState } from "./EmptyState.tsx";

/** The read of one catalog page: a failure message, or the loaded page. */
export type CatalogLoad<T> =
  { status: "error"; message: string } | { status: "ready"; page: T };

/** The per-page strings shown for each state; the page's own wording. */
export interface CatalogTexts {
  /** Hidden heading shown while the page loads. */
  heading: string;
  loadingLabel: string;
  signInTitle: string;
  signInDescription: string;
  errorTitle: string;
}

export interface CatalogPageProps<T> {
  texts: CatalogTexts;
  authorized: boolean;
  signInPending: boolean;
  signInDisabled: boolean;
  onSignIn: () => void;
  /** undefined while the page is still loading. */
  load: CatalogLoad<T> | undefined;
  onRetry: () => void;
  renderPage: (page: T) => JSX.Element;
}

/** True while Apple Music is out of reach, so "Sign in" would be wrong. */
export function useOffline(): boolean {
  const unreachable = useAppSelector(
    (state) => state.library.offline || state.initialization.status === "error",
  );
  const online = useOnline();
  return unreachable || !online;
}

export type AccessState = "starting" | "offline" | "signed-out" | "ready";

/** What a page that needs the Apple sign-in should show. */
export function useAccess(): AccessState {
  const authorized = useAppSelector(
    (state) => state.auth.status === "authorized",
  );
  const started = useAppSelector(
    (state) => state.initialization.status === "ready",
  );
  const offline = useOffline();
  if (authorized && started) return "ready";
  if (offline) return "offline";
  return started ? "signed-out" : "starting";
}

/**
 * Shown while MusicKit starts. Someone who was signed in sees the page load;
 * anyone else waits for the welcome.
 */
export function StartingState({
  heading,
  rows = false,
}: {
  /** Omit where the page shows its own heading. */
  heading?: string;
  rows?: boolean;
}): JSX.Element {
  const returning = wasSignedIn();
  return (
    <div className="starting-state">
      {heading ? (
        <h1 className="sr-only" tabIndex={-1}>
          {heading}
        </h1>
      ) : null}
      <p className="library-description" role="status">
        Connecting to Apple Music…
      </p>
      {!returning ? null : rows ? (
        <SkeletonRows count={6} />
      ) : (
        <SkeletonCardGrid count={6} />
      )}
    </div>
  );
}

/** The sign-in button, with a way out while Apple's window is open. */
export function SignInActions({
  pending,
  disabled,
  onSignIn,
  label = "Sign in",
  icon,
}: {
  pending: boolean;
  disabled: boolean;
  onSignIn: () => void;
  label?: string;
  icon?: ComponentChildren;
}): JSX.Element {
  const controller = useAppController();
  const signingOut = useAppSelector(
    (state) =>
      state.auth.status === "unauthorized" && state.auth.signingOut === true,
  );
  return (
    <>
      <button
        className="primary-button"
        type="button"
        disabled={disabled || pending || signingOut}
        onClick={onSignIn}
      >
        {icon}
        {signingOut ? "Signing out…" : pending ? "Signing in…" : label}
      </button>
      {pending ? (
        <>
          {" "}
          <button
            className="secondary-button"
            type="button"
            data-action="cancel-sign-in"
            onClick={() => controller.cancelSignIn()}
          >
            Cancel
          </button>
          <p className="library-description">
            Finish signing in in the Apple Music window.
          </p>
        </>
      ) : null}
    </>
  );
}

/** Shown in place of a signed-out state while offline. */
export function OfflineState({
  headingLevel = 1,
  reconnect = true,
}: {
  headingLevel?: 1 | 2;
  /** False where the offline banner already offers Reconnect. */
  reconnect?: boolean;
}): JSX.Element {
  const online = useOnline();
  return (
    <EmptyState
      icon={WifiOff}
      headingLevel={headingLevel}
      title={
        online
          ? "Arlet can't connect to Apple Music right now"
          : "You're offline"
      }
      description="Reconnect to load the latest from Apple Music."
      action={
        reconnect ? (
          <button
            className="secondary-button"
            type="button"
            onClick={reconnectNow}
          >
            Reconnect
          </button>
        ) : undefined
      }
    />
  );
}

/**
 * Offline, signed-out, error, and loading states for an Apple Music catalog page. Once
 * the page is ready, it renders the page itself through renderPage.
 */
export function CatalogPage<T>({
  texts,
  authorized,
  signInPending,
  signInDisabled,
  onSignIn,
  load,
  onRetry,
  renderPage,
}: CatalogPageProps<T>): JSX.Element {
  const access = useAccess();
  const root = useRef<HTMLDivElement>(null);
  const shown = authorized ? (load?.status ?? "loading") : access;
  const previous = useRef(shown);
  // Read during render, while the old heading or button is still in the page.
  const heldFocus =
    previous.current !== shown &&
    Boolean(root.current?.contains(document.activeElement));
  useLayoutEffect(() => {
    previous.current = shown;
    if (heldFocus && !root.current?.contains(document.activeElement)) {
      root.current?.querySelector("h1")?.focus({ preventScroll: true });
    }
  });

  const body = (): JSX.Element => {
    if (!authorized) {
      if (access === "offline") return <OfflineState />;
      if (access === "starting") {
        return <StartingState heading={texts.heading} />;
      }
      return (
        <EmptyState
          headingLevel={1}
          icon={UserRound}
          title={texts.signInTitle}
          description={texts.signInDescription}
          action={
            <SignInActions
              pending={signInPending}
              disabled={signInDisabled}
              onSignIn={onSignIn}
            />
          }
        />
      );
    }

    if (!load) {
      return (
        <>
          <h1 className="sr-only" tabIndex={-1}>
            {texts.heading}
          </h1>
          <SkeletonStatus label={texts.loadingLabel}>
            <SkeletonCardGrid count={6} />
          </SkeletonStatus>
        </>
      );
    }

    if (load.status === "error") {
      return (
        <EmptyState
          headingLevel={1}
          icon={AlertCircle}
          title={texts.errorTitle}
          description={load.message}
          action={
            <button
              className="secondary-button"
              type="button"
              onClick={onRetry}
            >
              Try again
            </button>
          }
        />
      );
    }

    return renderPage(load.page);
  };

  return <div ref={root}>{body()}</div>;
}

/** Collapsed plain-text notes under a catalog header, like an album's "More". */
export function CatalogNotes({
  notes,
  label,
  panelId,
  className,
}: {
  notes: string;
  label: string;
  panelId: string;
  className?: string;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <section className={`library-detail-more ${className ?? ""}`.trim()}>
      <button
        className="library-detail-more-toggle"
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        {label} <ChevronDown aria-hidden="true" size={14} />
      </button>
      <div id={panelId} className="library-detail-more-body" hidden={!open}>
        {/* Plain text: Apple's line breaks survive, its markup does not. */}
        <p className="library-detail-notes">{notes}</p>
      </div>
    </section>
  );
}
