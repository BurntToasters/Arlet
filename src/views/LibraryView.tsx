import { Music2, RefreshCw, SearchX } from "lucide-preact";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import type { JSX } from "preact";
import {
  useAppController,
  useAppRouter,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import { nearestTrackIndex } from "../app/queue-window.ts";
import { ratingKeyOf, requestRatings } from "../app/ratings.ts";
import { LibraryToolbar } from "../components/LibraryToolbar.tsx";
import { OfflineBanner } from "../components/OfflineBanner.tsx";
import { SelectionBar } from "../components/SelectionBar.tsx";
import { useTrackSelection } from "../components/track-selection.ts";
import { VirtualGrid } from "../components/VirtualGrid.tsx";
import { VirtualList } from "../components/VirtualList.tsx";
import type { Track } from "../domain/music.ts";
import type { RuntimeAppState } from "../state.ts";
import {
  isActive,
  capabilitiesForItems,
  loadViewOptions,
  offeredOptions,
  saveViewOptions,
  type LibraryViewOptions,
} from "../library/view-options.ts";
import type { LibrarySection } from "../routing/router.ts";
import {
  arrangeResources,
  ratingKeyFor,
  ratingTargetOf,
} from "./library-view-arrange.ts";
import { LibraryTrackRow, ResourceCard } from "./library-view-cards.tsx";
import {
  toResource,
  toTrack,
  type ResourceLike,
} from "./library-view-convert.ts";
import { CollectionFeedback } from "./library-view-feedback.tsx";
import {
  NO_ITEMS,
  readCollection,
  readPlaylistFolderItems,
  readPlaylistFolderStatus,
} from "./library-view-read.ts";
import { PlaylistTree } from "./library-view-playlists.tsx";
import {
  act,
  formatUpdated,
  remembered,
  run,
  SECTION_COPY,
} from "./library-view-shared.ts";
import {
  OfflineState,
  SignInActions,
  StartingState,
  useAccess,
} from "./CatalogPage.tsx";
import { EmptyState } from "./EmptyState.tsx";

export type { CollectionLike, ResourceLike } from "./library-view-convert.ts";
export { toResource, toTrack } from "./library-view-convert.ts";
export { readCollection, readDetail } from "./library-view-read.ts";
export { LibraryTrackRow } from "./library-view-cards.tsx";

const NO_RATINGS: RuntimeAppState["ratings"] = {};

/** Focuses the last card or song row on screen, preferring a whole one. */
function focusLastInView(scroller: Element): void {
  const view = scroller.getBoundingClientRect();
  const shown = Array.from(
    scroller.querySelectorAll<HTMLElement>(
      ".library-card, .library-track-row:not(:disabled)",
    ),
    (item) => ({ item, box: item.getBoundingClientRect() }),
  ).filter(({ box }) => box.bottom > view.top && box.top < view.bottom);
  const whole = shown.filter(
    ({ box }) => box.top >= view.top && box.bottom <= view.bottom,
  );
  (whole.at(-1) ?? shown.at(-1))?.item.focus({ preventScroll: true });
}

export function LibraryView({
  section,
}: {
  section: LibrarySection;
}): JSX.Element {
  const state = useAppSlices("auth", "initialization", "library");
  const controller = useAppController();
  const router = useAppRouter();
  const loadMoreTrigger = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const loadMoreFocused = useRef(false);
  // Toolbar choices per section. Sections that have no toolbar read the
  // defaults.
  const [chosen, setChosen] = useState<
    Partial<Record<LibrarySection, LibraryViewOptions>>
  >({});
  const [, setTextRevision] = useState(0);
  // Keys whose last favorites lookup failed; they stop the filter waiting.
  const [ratingFailures, setRatingFailures] = useState<
    Partial<Record<LibrarySection, ReadonlySet<string>>>
  >({});
  const copy = SECTION_COPY[section];
  const saved = useMemo(
    () => chosen[section] ?? loadViewOptions(section),
    [chosen, section],
  );
  const text = remembered.text[section] ?? "";
  // Ratings only matter to the Favorites filter, so a change re-sorts nothing
  // without it.
  const ratings = useAppSelector((store) =>
    saved.favorites ? store.ratings : NO_RATINGS,
  );
  const collection = readCollection(state, section);
  const authorized =
    state.auth.status === "authorized" &&
    state.initialization.status === "ready";
  const offline = state.library.offline;
  const access = useAccess();
  // Still starting: the saved library is shown, for reading only.
  const savedOnly = !authorized && state.library.savedCopy === true;
  const canView = authorized || offline || savedOnly;
  const canAutoLoad = authorized && !offline;
  // Nothing more can be read: the saved part of a list is all there is.
  const readOnly = offline || savedOnly;
  const folderItems =
    section === "playlists" ? readPlaylistFolderItems(state) : NO_ITEMS;
  // Rebuilt only when the stored items change; converted items are cached,
  // so an appended page converts just its own rows.
  const resources = useMemo(() => {
    const items = [...folderItems, ...collection.items]
      .map(toResource)
      .filter((resource): resource is ResourceLike => Boolean(resource));
    const seen = new Set<string>();
    return items.filter((resource) => {
      if (seen.has(resource.id)) return false;
      seen.add(resource.id);
      return true;
    });
  }, [collection.items, folderItems]);
  const capabilities = useMemo(
    () => capabilitiesForItems(section, resources),
    [section, resources],
  );
  const options = useMemo(
    () => offeredOptions(saved, capabilities),
    [saved, capabilities],
  );
  const controlsActive = capabilities !== undefined && isActive(options, text);
  const favoritesOn = controlsActive && options.favorites;
  // The list in the order and subset the controls show. With no control
  // active, it is the stored order, as before the toolbar.
  const visibleResources = useMemo(
    () =>
      controlsActive
        ? arrangeResources(resources, section, options, text, ratings)
        : resources,
    [controlsActive, resources, section, options, text, ratings],
  );
  const visibleCount = visibleResources.filter(
    (resource) => !resource.isFolder,
  ).length;
  const totalCount = resources.filter((resource) => !resource.isFolder).length;
  const failedRatings = ratingFailures[section];
  const favoritesPending =
    favoritesOn &&
    canAutoLoad &&
    resources.some((resource) => {
      const key = resource.isFolder
        ? undefined
        : ratingKeyFor(resource, section);
      return (
        key !== undefined &&
        ratings[key] === undefined &&
        !failedRatings?.has(key)
      );
    });
  const favoritesFailed =
    favoritesOn && canAutoLoad && Boolean(failedRatings?.size);
  const loadingAll =
    controlsActive &&
    canAutoLoad &&
    Boolean(collection.next) &&
    collection.status === "loading";
  const refreshing = collection.status === "refreshing";
  const busy = refreshing || collection.status === "loading";
  const cached =
    collection.source === "cache" ||
    collection.stale === true ||
    collection.isStale === true;
  // A stale list with an error is a failed refresh; without it, a later page
  // failed and the list may stop short.
  const failure = collection.stale ? "Refresh failed." : "Could not load more.";
  const savedPart =
    readOnly &&
    controlsActive &&
    Boolean(collection.next) &&
    collection.items.length > 0;
  const partial =
    !readOnly &&
    controlsActive &&
    Boolean(collection.error) &&
    collection.items.length > 0 &&
    (Boolean(collection.next) || !collection.stale);
  const folderStatus =
    section === "playlists" ? readPlaylistFolderStatus(state) : undefined;
  const folderError = folderStatus?.error
    ? folderStatus.stale
      ? `Refresh failed. Showing saved folders. ${folderStatus.error}`
      : folderStatus.failed
        ? `Folders could not be loaded. ${folderStatus.error}`
        : folderStatus.error
    : undefined;
  const noMatches =
    !partial &&
    !savedPart &&
    controlsActive &&
    totalCount > 0 &&
    visibleCount === 0 &&
    !loadingAll &&
    !favoritesPending;
  const status = loadingAll
    ? `Loading full library… ${collection.items.length} loaded`
    : favoritesPending
      ? "Checking favorites…"
      : favoritesFailed
        ? "Could not check favorites"
        : undefined;

  const { recentCards, trackResources } = useMemo(() => {
    if (section !== "recent") {
      return {
        recentCards: [] as ResourceLike[],
        trackResources: visibleResources,
      };
    }
    const cards = visibleResources.filter((resource) =>
      ["album", "artist", "playlist"].some((kind) =>
        resource.type?.includes(kind),
      ),
    );
    const cardSet = new Set(cards);
    return {
      recentCards: cards,
      trackResources: visibleResources.filter(
        (resource) => !cardSet.has(resource),
      ),
    };
  }, [visibleResources, section]);
  const loadedTracks = useMemo(
    () =>
      trackResources
        .map(toTrack)
        .filter((item): item is Track => Boolean(item)),
    [trackResources],
  );
  const selection = useTrackSelection(loadedTracks, section);

  useEffect(() => {
    if (!canView) return;
    run(() => controller.loadLibrarySection(section));
    if (section === "playlists" && !savedOnly) {
      run(() => controller.loadPlaylistFolder());
    }
  }, [canView, savedOnly, controller, section]);

  useEffect(() => {
    // Filters and sorts need every page. After an error the loading stops, and
    // Load more or Refresh retries.
    if (
      !controlsActive ||
      !canAutoLoad ||
      !collection.next ||
      collection.status === "loading" ||
      collection.error
    ) {
      return;
    }
    run(() => controller.loadAllLibrarySection(section));
  }, [
    controlsActive,
    canAutoLoad,
    collection.next,
    collection.status,
    collection.error,
    controller,
    section,
  ]);

  useEffect(() => {
    if (!favoritesOn || !canAutoLoad) return undefined;
    // Filters load every page; rate the complete list once.
    if (collection.next && !collection.error) return undefined;
    const targets = resources
      .filter((resource) => !resource.isFolder)
      .map((resource) => ratingTargetOf(resource, section));
    if (!targets.length) return undefined;
    const keys = targets
      .map((target) => ratingKeyOf(target))
      .filter((key): key is string => key !== undefined);
    let current = true;
    // A retry shows the pending state again until it resolves or fails.
    setRatingFailures((failures) =>
      failures[section] === undefined
        ? failures
        : { ...failures, [section]: undefined },
    );
    run(async () => {
      let failedKeys: readonly string[];
      try {
        failedKeys = await requestRatings(targets);
      } catch {
        failedKeys = keys;
      }
      if (!current) return;
      const next = new Set(failedKeys);
      setRatingFailures((failures) => ({
        ...failures,
        [section]: next.size ? next : undefined,
      }));
    });
    return () => {
      current = false;
    };
  }, [
    favoritesOn,
    canAutoLoad,
    resources,
    section,
    collection.next,
    collection.error,
  ]);

  // Options are saved here; text is session-only.
  const changeOptions = (next: LibraryViewOptions): void => {
    saveViewOptions(section, next);
    setChosen((current) => ({ ...current, [section]: next }));
  };
  const changeText = (next: string): void => {
    remembered.text[section] = next;
    setTextRevision((revision) => revision + 1);
  };
  // Clears text, favorites and content. The sort stays.
  const clearFilters = (): void => {
    headingRef.current?.focus();
    changeOptions({ ...options, favorites: false, content: "all" });
    changeText("");
  };

  const retry = (): void => {
    run(() => controller.refreshLibrarySection(section));
  };
  // A Try again button goes away while its retry runs, so focus moves first.
  const retryFrom = (action: () => Promise<unknown>): void => {
    headingRef.current?.focus();
    run(action);
  };
  const loadMore = (): void => {
    if (collection.next && collection.status !== "loading") {
      run(() =>
        controller.loadMoreLibrarySection(
          section,
          collection.next ?? undefined,
        ),
      );
    }
  };
  // The observer is rebuilt only when the list state changes; it calls the
  // latest loadMore, which is recreated on every render.
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;
  useEffect(() => {
    const target = loadMoreTrigger.current;
    if (
      !target ||
      !authorized ||
      // Load more is hidden while a control is active; every page loads anyway.
      controlsActive ||
      !collection.next ||
      collection.status === "loading" ||
      // After a failed page load the trigger is still visible; observing
      // again would retry in a tight loop. "Load more" stays the retry.
      collection.error ||
      typeof IntersectionObserver === "undefined"
    ) {
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadMoreRef.current();
        }
      },
      { rootMargin: "180px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [
    authorized,
    controlsActive,
    collection.next,
    collection.status,
    collection.error,
    section,
  ]);
  // The last page takes the Load more button away; its focus goes to the last
  // item in view.
  const loadMoreShown =
    Boolean(collection.next) && !controlsActive && !readOnly;
  useLayoutEffect(() => {
    if (loadMoreShown || !loadMoreFocused.current) return;
    loadMoreFocused.current = false;
    // The last page can turn the list virtual, and a virtual list renders its
    // window after this commit, in a microtask queued ahead of this one.
    queueMicrotask(() => {
      const scroller = headingRef.current?.closest(".content-scroll");
      if (scroller && document.activeElement === document.body) {
        focusLastInView(scroller);
      }
    });
  }, [loadMoreShown]);
  // Like Apple Music: the clicked song plays first and the rest of the list
  // follows (the songs loaded so far; long queues continue as they play).
  const playTrack = (track: Track, index: number): void => {
    if (section === "songs" && !controlsActive) {
      act(() => controller.playLibrarySongs({ trackId: track.id }));
      return;
    }
    const tracks = trackResources
      .map(toTrack)
      .filter((item): item is Track => Boolean(item));
    const start = nearestTrackIndex(tracks, index, track.id);
    act(() =>
      start >= 0
        ? controller.playTracks(tracks, start)
        : controller.playTracks([track]),
    );
  };
  const updatedLabel = formatUpdated(collection.lastUpdatedAt);
  return (
    <>
      <div className="page-heading library-heading">
        <div>
          <span className="eyebrow">{copy.eyebrow}</span>
          <h1 ref={headingRef} tabIndex={-1}>
            {copy.title}
          </h1>
          <p className="library-description">{copy.description}</p>
        </div>
        <div className="library-heading-actions">
          {refreshing || cached ? (
            <span className="library-source-badge">
              {refreshing ? "Updating…" : "Cached"}
            </span>
          ) : null}
          {updatedLabel ? (
            <span className="library-updated">{updatedLabel}</span>
          ) : null}
          <button
            className="icon-button"
            type="button"
            aria-label="Refresh library"
            onClick={() => {
              if (!busy) retry();
            }}
            disabled={!authorized}
            aria-disabled={busy || undefined}
          >
            <RefreshCw
              aria-hidden="true"
              size={16}
              className={busy ? "spin" : ""}
            />
          </button>
        </div>
      </div>

      {capabilities && canView ? (
        <LibraryToolbar
          key={section}
          title={copy.title}
          nameSort={section === "artists"}
          capabilities={capabilities}
          options={options}
          text={text}
          favoritesDisabled={!canAutoLoad}
          status={status}
          count={
            controlsActive ? `${visibleCount} of ${totalCount}` : undefined
          }
          busy={
            favoritesPending ||
            collection.status === "idle" ||
            (busy && collection.items.length === 0) ||
            (canAutoLoad && Boolean(collection.next) && !collection.error)
          }
          onOptionsChange={changeOptions}
          onTextChange={changeText}
        />
      ) : null}

      {offline ? <OfflineBanner /> : null}
      {!canView && access === "offline" ? (
        <OfflineState headingLevel={2} />
      ) : !canView && access === "starting" ? (
        <StartingState rows />
      ) : !canView ? (
        <EmptyState
          icon={Music2}
          title="Sign in to view your library"
          description="Connect your Apple Music account to sync playlists, albums, songs, and recent listening."
          action={
            <SignInActions
              pending={state.auth.pending === true}
              disabled={state.initialization.status !== "ready"}
              onSignIn={() => act(controller.authorize)}
            />
          }
        />
      ) : (
        <>
          <CollectionFeedback
            collection={collection}
            section={section}
            offline={offline}
            onRetry={() =>
              retryFrom(() => controller.refreshLibrarySection(section))
            }
          />
          {partial ? (
            <div className="library-stale-note library-retry-note">
              <p role="status">
                {failure} The library is not fully loaded, so results may be
                missing. {collection.error}
              </p>
              {canAutoLoad ? (
                <button
                  className="secondary-button"
                  type="button"
                  data-library-retry
                  onClick={() =>
                    retryFrom(() =>
                      collection.next
                        ? controller.loadAllLibrarySection(section)
                        : controller.refreshLibrarySection(section),
                    )
                  }
                >
                  Try again
                </button>
              ) : null}
            </div>
          ) : null}
          {savedPart ? (
            <p className="library-stale-note" role="status" data-library-saved>
              Only the {copy.title.toLowerCase()} saved on this PC are searched.
            </p>
          ) : null}
          {folderError ? (
            <div className="library-stale-note library-retry-note">
              <p role="status">{folderError}</p>
              {canAutoLoad ? (
                <button
                  className="secondary-button"
                  type="button"
                  data-folder-retry
                  onClick={() =>
                    retryFrom(() => controller.loadPlaylistFolder())
                  }
                >
                  Try again
                </button>
              ) : null}
            </div>
          ) : null}
          {noMatches ? (
            <EmptyState
              icon={SearchX}
              title="No matches"
              description="Nothing in this section matches the current filters."
              compact
              action={
                <button
                  className="secondary-button"
                  type="button"
                  data-library-clear
                  onClick={clearFilters}
                >
                  Clear filters
                </button>
              }
            />
          ) : null}
          {trackResources.length &&
          !["artists", "albums", "playlists"].includes(section) ? (
            <>
              <section
                className="library-list-panel"
                aria-label={copy.title}
                ref={selection.setPanel}
                onKeyDown={selection.onKeyDown}
              >
                <VirtualList
                  className="library-track-list"
                  items={trackResources}
                  getKey={(resource) => resource.id}
                  renderRow={(resource, index) => (
                    <LibraryTrackRow
                      resource={resource}
                      index={index}
                      onPlay={playTrack}
                      onPlayNext={(track) =>
                        act(() => controller.playNextTracks([track]))
                      }
                      disabled={!authorized}
                      selected={selection.isSelected(index)}
                      onSelect={selection.handleClick}
                    />
                  )}
                />
              </section>
              <SelectionBar
                tracks={selection.tracks}
                onClear={selection.clear}
              />
            </>
          ) : null}
          {recentCards.length ? (
            <section aria-label="Recently added collections">
              <VirtualGrid
                className="library-card-grid"
                items={recentCards}
                getKey={(resource) => resource.id}
                renderItem={(resource) => {
                  const kind = resource.type?.includes("artist")
                    ? "artist"
                    : resource.type?.includes("playlist")
                      ? "playlist"
                      : "album";
                  return (
                    <ResourceCard
                      resource={resource}
                      kind={kind}
                      listItem
                      onOpen={() => router.navigate({ kind, id: resource.id })}
                    />
                  );
                }}
              />
            </section>
          ) : null}
          {visibleResources.length && section === "albums" ? (
            <section aria-label="Albums">
              <VirtualGrid
                className="library-card-grid"
                items={visibleResources}
                getKey={(resource) => resource.id}
                renderItem={(resource) => (
                  <ResourceCard
                    resource={resource}
                    kind="album"
                    listItem
                    onOpen={() =>
                      router.navigate({ kind: "album", id: resource.id })
                    }
                  />
                )}
              />
            </section>
          ) : null}
          {visibleResources.length && section === "artists" ? (
            <section aria-label="Artists">
              <VirtualGrid
                className="library-card-grid"
                items={visibleResources}
                getKey={(resource) => resource.id}
                renderItem={(resource) => (
                  <ResourceCard
                    resource={resource}
                    kind="artist"
                    listItem
                    onOpen={() =>
                      router.navigate({ kind: "artist", id: resource.id })
                    }
                  />
                )}
              />
            </section>
          ) : null}
          {visibleResources.length && section === "playlists" ? (
            <PlaylistTree
              resources={visibleResources}
              router={router}
              sort={options.sort}
              filtered={favoritesOn || text.trim().length > 0}
            />
          ) : null}
          {collection.error && collection.items.length && !partial ? (
            <p className="library-stale-note" role="status">
              {collection.stale
                ? "Refresh failed. Showing saved data."
                : failure}{" "}
              {collection.error}
            </p>
          ) : null}
          {loadMoreShown ? (
            <button
              ref={loadMoreTrigger}
              className="secondary-button library-load-more"
              type="button"
              aria-disabled={collection.status === "loading" || undefined}
              onClick={loadMore}
              onFocus={() => {
                loadMoreFocused.current = true;
              }}
              onBlur={(event) => {
                // Removing the button blurs it with nowhere to go.
                if (event.relatedTarget) loadMoreFocused.current = false;
              }}
            >
              {collection.status === "loading" ? "Loading…" : "Load more"}
            </button>
          ) : null}
        </>
      )}
    </>
  );
}
