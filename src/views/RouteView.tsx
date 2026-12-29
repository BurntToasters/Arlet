import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { AlertCircle } from "lucide-preact";
import type { Route } from "../routing/router.ts";
import { serializeRoute } from "../routing/router.ts";
import { HomeView } from "./HomeView.tsx";
import { SearchView } from "./SearchView.tsx";
import { LibraryView } from "./LibraryView.tsx";
import { LibraryDetailView } from "./LibraryDetailView.tsx";
import { useAppController, useAppRouter } from "../app/context.tsx";
import { safeErrorMessage } from "../app/controller-support.ts";
import { ErrorBoundary } from "../components/ErrorBoundary.tsx";
import { lazyView } from "../components/lazy.tsx";
import {
  SkeletonCardGrid,
  SkeletonRows,
  SkeletonStatus,
} from "../components/Skeleton.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { returnFocus, usePageScroll } from "./page-scroll.ts";

type DetailSource = "library" | "catalog";

// Rarely opened surfaces load their chunk on first visit, keeping the entry
// bundle small. Each keeps its skeleton while loading and its error boundary.
const SettingsRoute = lazyView(
  () => import("./SettingsView.tsx").then((module) => module.SettingsView),
  {
    name: "Settings",
    loading: () => (
      <SkeletonStatus label="Loading Settings…">
        <SkeletonRows count={6} />
      </SkeletonStatus>
    ),
  },
);
const CuratorRoute = lazyView(
  () => import("./CuratorView.tsx").then((module) => module.CuratorView),
  {
    name: "Curator",
    loading: () => (
      <SkeletonStatus label="Loading curator…">
        <SkeletonCardGrid count={6} />
      </SkeletonStatus>
    ),
  },
);
const RecordLabelRoute = lazyView(
  () =>
    import("./RecordLabelView.tsx").then((module) => module.RecordLabelView),
  {
    name: "Record label",
    loading: () => (
      <SkeletonStatus label="Loading record label…">
        <SkeletonCardGrid count={6} />
      </SkeletonStatus>
    ),
  },
);
const ActivityRoute = lazyView(
  () => import("./ActivityView.tsx").then((module) => module.ActivityView),
  {
    name: "Activity",
    loading: () => (
      <SkeletonStatus label="Loading activity…">
        <SkeletonCardGrid count={6} />
      </SkeletonStatus>
    ),
  },
);
const BrowseRoute = lazyView(
  () => import("./BrowseView.tsx").then((module) => module.BrowseView),
  {
    name: "Browse",
    loading: () => (
      <SkeletonStatus label="Loading Browse…">
        <SkeletonRows count={6} />
      </SkeletonStatus>
    ),
  },
);
const RadioRoute = lazyView(
  () => import("./RadioView.tsx").then((module) => module.RadioView),
  {
    name: "Radio",
    loading: () => (
      <SkeletonStatus label="Loading Radio…">
        <SkeletonCardGrid count={6} />
      </SkeletonStatus>
    ),
  },
);

function routeSource(route: Route): DetailSource | undefined {
  const source = (route as Route & { source?: unknown }).source;
  return source === "library" || source === "catalog" ? source : undefined;
}

export function RouteView({ route }: { route: Route }): JSX.Element {
  const page = useRef<HTMLElement>(null);
  const controller = useAppController();
  const router = useAppRouter();
  const hasMounted = useRef(false);
  const focusPending = useRef(false);
  const stopFocus = useRef<(() => void) | undefined>(undefined);
  const [loadedCount, setLoadedCount] = useState(0);
  const routeKey = serializeRoute(route);
  const onViewReady = (): void => setLoadedCount((count) => count + 1);
  const entry = router.getEntry();
  const shownEntry = useRef(entry);
  shownEntry.current = entry;
  // Typing in Search rewrites the address without leaving the page.
  const pageKey =
    route.kind === "search" ? `search:${route.all ?? ""}` : routeKey;
  usePageScroll(page, router, entry, pageKey);

  const focusPage = (): void => {
    // A shortcut such as Ctrl+K may already have focused a field on the new page.
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      page.current?.contains(active) &&
      active.matches("input, textarea, select")
    ) {
      return;
    }
    const root = page.current;
    if (!root) return;
    stopFocus.current?.();
    // Back and Forward return to the control the entry was left from. Signed-out,
    // loading and error states have no h1, so the heading falls back twice.
    stopFocus.current = returnFocus(
      root,
      shownEntry.current,
      () =>
        root.querySelector<HTMLElement>("h1") ??
        root.querySelector<HTMLElement>(".empty-state h2") ??
        root,
    );
  };

  useEffect(() => {
    if (!hasMounted.current) {
      hasMounted.current = true;
      return;
    }
    focusPending.current = true;
    focusPage();
  }, [entry, pageKey]);

  useEffect(() => () => stopFocus.current?.(), []);

  // A lazy view renders after the navigation focus, so its h1 is focused once
  // it loads. Initial load never sets focusPending, so startup keeps focus.
  useEffect(() => {
    if (focusPending.current && loadedCount > 0) focusPage();
  }, [loadedCount]);

  const view = (() => {
    switch (route.kind) {
      case "home":
        return <HomeView />;
      case "browse":
      // Old URLs go through the replacement Browse experience.
      case "new":
        return (
          <BrowseRoute
            all={route.kind === "browse" ? route.all : undefined}
            onReady={onViewReady}
          />
        );
      case "radio":
        return <RadioRoute onReady={onViewReady} />;
      case "search":
        return <SearchView />;
      case "curator":
        return (
          <CuratorRoute
            id={route.id}
            kind={route.curatorKind}
            onReady={onViewReady}
          />
        );
      case "label":
        return <RecordLabelRoute id={route.id} onReady={onViewReady} />;
      case "activity":
        return <ActivityRoute id={route.id} onReady={onViewReady} />;
      case "settings":
        return <SettingsRoute onReady={onViewReady} />;
      case "library":
        return <LibraryView section={route.section} />;
      case "album":
        return (
          <LibraryDetailView
            kind="album"
            id={route.id}
            source={routeSource(route)}
          />
        );
      case "artist":
        return (
          <LibraryDetailView
            kind="artist"
            id={route.id}
            source={routeSource(route)}
          />
        );
      case "playlist":
        return (
          <LibraryDetailView
            kind="playlist"
            id={route.id}
            source={routeSource(route)}
          />
        );
    }
  })();

  return (
    <main
      ref={page}
      className="content-area"
      data-route={route.kind}
      tabIndex={-1}
    >
      <div className="content-scroll">
        {/* Keyed by route: navigating away always clears a failed page.
            Search keeps one key so typing never remounts its field, and Browse
            so that "See all" stays on the same page. */}
        <ErrorBoundary
          key={
            route.kind === "search" || route.kind === "browse"
              ? route.kind
              : routeKey
          }
          onError={(error) =>
            controller.log(
              `Page failed to render (${route.kind}): ${safeErrorMessage(error)}`,
            )
          }
          fallback={(retry) => (
            <EmptyState
              icon={AlertCircle}
              title="This page couldn't be shown"
              description="Something went wrong while showing it. The rest of Arlet still works; try again or go to another page."
              action={
                <button
                  className="secondary-button"
                  type="button"
                  onClick={() => {
                    // The button goes away, so focus moves to the page.
                    page.current?.focus({ preventScroll: true });
                    retry();
                  }}
                >
                  Try again
                </button>
              }
            />
          )}
        >
          {view}
        </ErrorBoundary>
      </div>
    </main>
  );
}
