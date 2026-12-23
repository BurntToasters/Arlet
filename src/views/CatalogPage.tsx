import { AlertCircle, ChevronDown, UserRound, WifiOff } from "lucide-preact";
import type { JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useAppSelector } from "../app/context.tsx";
import { reloadAfterDownload } from "../app/controller-support.ts";
import { useOnline } from "../app/use-online.ts";
import { SkeletonCardGrid, SkeletonStatus } from "../components/Skeleton.tsx";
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
  const cached = useAppSelector((state) => state.library.offline);
  const online = useOnline();
  return cached || !online;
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
            onClick={reloadAfterDownload}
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
  const offline = useOffline();
  const root = useRef<HTMLDivElement>(null);
  const shown = authorized
    ? (load?.status ?? "loading")
    : offline
      ? "offline"
      : "signed-out";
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
      if (offline) return <OfflineState />;
      return (
        <EmptyState
          headingLevel={1}
          icon={UserRound}
          title={texts.signInTitle}
          description={texts.signInDescription}
          action={
            <button
              className="primary-button"
              type="button"
              disabled={signInDisabled}
              onClick={onSignIn}
            >
              {signInPending ? "Signing in…" : "Sign in"}
            </button>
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
