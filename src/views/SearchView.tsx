import { AlertCircle, LoaderCircle, Search as SearchIcon } from "lucide-preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { JSX, TargetedEvent } from "preact";
import {
  useAppController,
  useAppRouter,
  useAppSlices,
} from "../app/context.tsx";
import { SearchSuggestions } from "../components/SearchSuggestions.tsx";
import { SearchTile } from "../components/SearchCards.tsx";
import { EmptyState } from "./EmptyState.tsx";
import {
  OfflineState,
  SignInActions,
  StartingState,
  useAccess,
} from "./CatalogPage.tsx";
import { reportActionError } from "../components/action-errors.ts";
import { parseRoute, type Route } from "../routing/router.ts";
import {
  appleDestinationOf,
  appleLinkIn,
  isAppleLinkText,
  isAppleMusicLink,
  mayBecomeAppleLink,
} from "../musickit/apple-link.ts";
import {
  SEARCH_GROUP_KINDS,
  type PagedSearchGroupKind,
  type SearchItem,
} from "../musickit/search.ts";
import {
  addRecentSearch,
  clearRecentSearches,
  getState,
  removeRecentSearch,
} from "../state.ts";
import {
  SEARCH_DELAY_MS,
  SUGGESTION_DELAY_MS,
  arrivedInOneStep,
  displayFor,
  insertedText,
  linkFailure,
  linkedRoute,
  overviewHref,
  type PopupOption,
} from "./search-view-model.ts";
import type { SearchGroupsContext } from "./search-view-groups.tsx";
import {
  groupSection,
  overviewSection,
  SeeAllView,
} from "./search-view-sections.tsx";
import { SearchSourceTabs } from "./search-view-tabs.tsx";

export { TrackRow } from "./search-view-rows.tsx";

const CANNOT_OPEN_LINK =
  "Arlet can't open this link. Try a link to a song, album, artist, playlist, or station.";
const SONG_NOT_FOUND = "Arlet couldn't find the album for this song link.";

/** True while the current history entry came from typing in the box. */
function isTypedSearchEntry(): boolean {
  const state = window.history.state as Record<string, unknown> | null;
  return state?.arletSearchEntry === "typed";
}

/** Marks the current entry as typed, or as a confirmed search. */
function setSearchEntryTyped(typed: boolean): void {
  const state = (window.history.state ?? {}) as Record<string, unknown>;
  if (typed) {
    window.history.replaceState({ ...state, arletSearchEntry: "typed" }, "");
    return;
  }
  if (!("arletSearchEntry" in state)) return;
  const rest = { ...state };
  delete rest.arletSearchEntry;
  window.history.replaceState(rest, "");
}

export function SearchView(): JSX.Element {
  const state = useAppSlices("auth", "initialization", "navigation", "search");
  const controller = useAppController();
  const router = useAppRouter();
  const route =
    state.navigation.kind === "search" ? state.navigation : undefined;
  const routeQuery = route?.query ?? "";
  const expanded = route?.all;
  const access = useAccess();
  const [term, setTerm] = useState(routeQuery);
  const [popupOpen, setPopupOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const debounceTimer = useRef<number | undefined>(undefined);
  const suggestTimer = useRef<number | undefined>(undefined);
  const pendingEntryTyped = useRef(false);
  // The term the last search ran for, so picking a suggestion does not
  // schedule the same search again after the debounce.
  const lastSearched = useRef("");
  // The route query this view wrote or last showed. Any other one came from
  // Back, Forward or a link, and replaces the typed text.
  const ownQuery = useRef(routeQuery);
  const routeSeen = useRef(false);
  // The last search that was not on its way to being a link. It is what Back
  // returns to after a link has opened.
  const earlier = useRef(
    isAppleLinkText(routeQuery) ? getState().search.query : routeQuery,
  );
  // Counts link openings, so a lookup that was overtaken does nothing.
  const linkRequest = useRef(0);
  const [openingLink, setOpeningLink] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const source = state.search.activeSource;
  const groups =
    source === "catalog" ? state.search.catalog : state.search.library;
  const canPlay =
    state.initialization.status === "ready" &&
    state.auth.status === "authorized";
  const authorizationPending = state.auth.pending === true;
  const total =
    groups.songs.length +
    groups.albums.length +
    groups.artists.length +
    groups.playlists.length +
    groups.stations.length +
    groups.curators.length +
    (groups.recordLabels?.length ?? 0) +
    (groups.activities?.length ?? 0);
  const groupError = groups.status === "error";
  const trimmedTerm = term.trim();
  const linkText = isAppleLinkText(trimmedTerm);
  const suggesting = source === "catalog" && canPlay;
  const searching = state.search.status === "loading";
  const stale = searching && total > 0;
  const groupsContext: SearchGroupsContext = {
    groups,
    source,
    canPlay,
    stale,
    controller,
  };

  const remember = useCallback((value: string): void => {
    if (!mayBecomeAppleLink(value)) earlier.current = value;
  }, []);

  const saveCurrentTerm = (): void => {
    const { query } = getState().search;
    if (query && !isAppleLinkText(query)) addRecentSearch(query);
  };

  const cancelLink = useCallback((): void => {
    linkRequest.current += 1;
    setOpeningLink(false);
  }, []);

  const runSearch = (value: string): void => {
    const trimmed = value.trim();
    if (isAppleMusicLink(trimmed)) {
      openLink(trimmed);
      return;
    }
    cancelLink();
    remember(trimmed);
    lastSearched.current = trimmed;
    setTerm(trimmed);
    setPopupOpen(false);
    setActiveIndex(-1);
    if (trimmed && !isAppleLinkText(trimmed)) addRecentSearch(trimmed);
    if (debounceTimer.current !== undefined) {
      window.clearTimeout(debounceTimer.current);
    }
    // The debounce may have run this search already.
    const held = getState().search;
    const repeat =
      trimmed !== "" &&
      held.query === trimmed &&
      held.status !== "error" &&
      held.catalog.status !== "error" &&
      held.library.status !== "error";
    ownQuery.current = trimmed;
    // Enter or a pick replaces an entry made by typing; an empty entry is
    // replaced as before.
    const replace = isTypedSearchEntry() || !routeQuery || !trimmed;
    router.navigate({ kind: "search", query: trimmed }, replace);
    if (replace) setSearchEntryTyped(false);
    if (!repeat) void controller.search(trimmed);
  };

  const showInRoute = useCallback(
    (value: string): void => {
      // A late timer must not overwrite the address of another page.
      if (
        ownQuery.current === value ||
        parseRoute(window.location.hash).kind !== "search"
      ) {
        return;
      }
      ownQuery.current = value;
      router.navigate({ kind: "search", query: value }, true);
    },
    [router],
  );

  // Typing over a confirmed search adds one entry, then replaces that entry
  // until the search is confirmed or cleared.
  const showTypedInRoute = useCallback(
    (value: string): void => {
      if (
        ownQuery.current === value ||
        parseRoute(window.location.hash).kind !== "search"
      ) {
        return;
      }
      const current = parseRoute(window.location.hash);
      const currentQuery = current.kind === "search" ? current.query : "";
      const typed = isTypedSearchEntry();
      const confirmedSearch = !typed && currentQuery !== "";
      ownQuery.current = value;
      if (!confirmedSearch) {
        router.navigate({ kind: "search", query: value }, true);
        setSearchEntryTyped(true);
        return;
      }
      if (value === "") window.location.hash = "#/search";
      else router.navigate({ kind: "search", query: value }, false);
      pendingEntryTyped.current = true;
    },
    [router],
  );

  /** Opens what an Apple Music link names. The link is never searched. */
  const openLink = useCallback(
    (text: string): void => {
      cancelLink();
      window.clearTimeout(debounceTimer.current);
      window.clearTimeout(suggestTimer.current);
      setPopupOpen(false);
      setActiveIndex(-1);
      void controller.suggestSearch("");
      const destination = appleDestinationOf(text);
      if (!destination) {
        reportActionError(CANNOT_OPEN_LINK);
        return;
      }
      // The earlier search goes back under the page the link opens.
      const open = (route: Route): void => {
        showInRoute(earlier.current);
        router.navigate(route);
      };
      // An album from another country's store may have another ID in this one.
      const local = getState().account?.storefront?.toLowerCase();
      if (
        destination.kind === "route" &&
        (destination.storefront === undefined ||
          destination.storefront === local)
      ) {
        open(destination.route);
        return;
      }
      if (destination.kind === "station") {
        // A station has no page, so the box goes back to the earlier search.
        const previous = earlier.current;
        lastSearched.current = previous;
        setTerm(previous);
        // A term set back within one paste is not rendered again.
        if (inputRef.current) inputRef.current.value = previous;
        showInRoute(previous);
        if (getState().search.query !== previous) {
          void controller.search(previous);
        }
        void Promise.resolve(controller.playStation(destination.station)).catch(
          reportActionError,
        );
        return;
      }
      const request = linkRequest.current;
      const entry = router.getEntry();
      setOpeningLink(true);
      const settle = (route: Route | undefined, failure: unknown): void => {
        // The text changed, Search was left, or another link was opened.
        if (request !== linkRequest.current) return;
        setOpeningLink(false);
        // Something else was opened within Search.
        if (router.getEntry() !== entry) return;
        if (route) open(route);
        else reportActionError(failure);
      };
      void linkedRoute(controller, destination).then(
        (route) =>
          settle(
            route,
            destination.kind === "song" ? SONG_NOT_FOUND : CANNOT_OPEN_LINK,
          ),
        (error: unknown) => settle(undefined, linkFailure(error)),
      );
    },
    [cancelLink, controller, router, showInRoute],
  );

  const playItem = (item: SearchItem): (() => void) | undefined => {
    if (!canPlay) return undefined;
    switch (item.kind) {
      case "songs":
        return item.track.playable === false
          ? undefined
          : () =>
              void controller.playTracks([item.track]).catch(reportActionError);
      case "albums":
        return item.album.playable === false
          ? undefined
          : () =>
              void Promise.resolve(
                controller.playCollection("album", item.album.id, "catalog", 0),
              ).catch(reportActionError);
      case "playlists":
        return () =>
          void Promise.resolve(
            controller.playCollection(
              "playlist",
              item.playlist.id,
              "catalog",
              0,
            ),
          ).catch(reportActionError);
      case "stations":
        return item.station.url
          ? () =>
              void Promise.resolve(controller.playStation(item.station)).catch(
                reportActionError,
              )
          : undefined;
      case "artists":
      case "curators":
      case "record-labels":
      case "activities":
        return undefined;
    }
  };

  /** Opens a result: albums, artists, and playlists navigate; songs and stations play. */
  const openItem = (item: SearchItem): void => {
    switch (item.kind) {
      case "albums":
        router.navigate({
          kind: "album",
          id: item.album.id,
          source: "catalog",
        });
        return;
      case "artists":
        router.navigate({
          kind: "artist",
          id: item.artist.id,
          source: "catalog",
        });
        return;
      case "playlists":
        router.navigate({
          kind: "playlist",
          id: item.playlist.id,
          source: "catalog",
        });
        return;
      case "songs":
      case "stations":
        playItem(item)?.();
        return;
      case "curators":
        router.navigate({
          kind: "curator",
          id: item.curator.id,
          curatorKind: "apple",
        });
        return;
      case "record-labels":
      case "activities": {
        // Hash routes, so the router's hashchange listener opens the page.
        const href = overviewHref(item);
        if (href) window.location.hash = href.slice(1);
        return;
      }
    }
  };

  const popupOptions: PopupOption[] = [];
  if (suggesting && !trimmedTerm) {
    state.search.recent.forEach((recentTerm, index) => {
      popupOptions.push({
        id: `search-option-${index}`,
        label: recentTerm,
        recentTerm,
        run: () => runSearch(recentTerm),
      });
    });
  } else if (
    suggesting &&
    !linkText &&
    (state.search.suggestions.status === "success" ||
      state.search.suggestions.status === "loading")
  ) {
    // Rows for an earlier term stay up until the new reply lands; see stale.
    state.search.suggestions.items.forEach((suggestion, index) => {
      const id = `search-option-${index}`;
      if (suggestion.kind === "term") {
        popupOptions.push({
          id,
          label: suggestion.displayTerm,
          run: () => runSearch(suggestion.term),
        });
        return;
      }
      const item = suggestion.item;
      const display = displayFor(item);
      const cannotPlay =
        (item.kind === "songs" || item.kind === "stations") &&
        playItem(item) === undefined;
      popupOptions.push({
        id,
        label: display.title,
        detail:
          display.subtitle === display.kindLabel
            ? display.kindLabel
            : `${display.kindLabel} · ${display.subtitle}`,
        artwork: display.artwork,
        mediaKind: item.kind,
        disabled: cannotPlay,
        run: () => openItem(item),
      });
    });
  }
  // Rows are stale while a reply is pending or the term has moved on.
  const suggestionsStale =
    suggesting &&
    trimmedTerm !== "" &&
    (state.search.suggestions.status === "loading" ||
      state.search.suggestions.term !== trimmedTerm);
  const popupVisible = popupOpen && popupOptions.length > 0;
  const activeOption = popupVisible ? popupOptions[activeIndex] : undefined;

  const confirmTypedPick = (): void => {
    if (!isTypedSearchEntry()) return;
    const value = trimmedTerm;
    if (!value || isAppleLinkText(value)) return;
    const current = parseRoute(window.location.hash);
    if (current.kind !== "search") return;
    ownQuery.current = value;
    router.navigate({ kind: "search", query: value }, true);
    setSearchEntryTyped(false);
  };

  const selectOption = (index: number): void => {
    const option = popupOptions[index];
    if (!option || option.disabled) return;
    if (option.mediaKind !== undefined) {
      confirmTypedPick();
      saveCurrentTerm();
    }
    setPopupOpen(false);
    setActiveIndex(-1);
    option.run();
  };

  // Declared before the debounce, which must see what this searched.
  useEffect(() => {
    const external = routeQuery !== ownQuery.current;
    if (routeSeen.current && !external) return;
    routeSeen.current = true;
    if (external) {
      // A pending search of the old text would overwrite this entry.
      window.clearTimeout(debounceTimer.current);
      cancelLink();
      ownQuery.current = routeQuery;
      setTerm(routeQuery);
      setPopupOpen(false);
      setActiveIndex(-1);
    }
    if (!routeQuery) return;
    // The sidebar field or a typed address can put a link in the route.
    if (isAppleMusicLink(routeQuery)) {
      showInRoute(earlier.current);
      openLink(routeQuery);
      return;
    }
    remember(routeQuery);
    lastSearched.current = routeQuery;
    // Results the store still holds are shown without asking again.
    const held = getState().search;
    if (held.query !== routeQuery || held.status === "error") {
      void controller.search(routeQuery);
    }
  }, [routeQuery, controller, cancelLink, openLink, remember, showInRoute]);

  // A pushed entry gets its typed mark once the router has named it.
  useEffect(() => {
    if (!pendingEntryTyped.current) return;
    pendingEntryTyped.current = false;
    setSearchEntryTyped(true);
  }, [routeQuery, expanded]);

  // A search sent while Apple Music was starting, or before sign-in, runs once
  // it can. Declared after the effect above, so the first search is not doubled.
  const termRef = useRef(term);
  termRef.current = term;
  useEffect(() => {
    if (!canPlay || authorizationPending) return;
    const value = termRef.current.trim();
    if (!value || isAppleLinkText(value)) return;
    const held = getState().search;
    if (
      held.query === value &&
      (held.status === "success" || held.status === "loading")
    ) {
      return;
    }
    window.clearTimeout(debounceTimer.current);
    lastSearched.current = value;
    void controller.search(value);
    showInRoute(value);
  }, [canPlay, authorizationPending, controller, showInRoute]);

  // A reset account scope, such as Sign in again, leaves the box term with
  // no results; ask again once the account can search.
  useEffect(() => {
    if (!canPlay || authorizationPending) return;
    if (state.search.status !== "idle") return;
    const value = termRef.current.trim();
    if (!value || isAppleLinkText(value)) return;
    const live = getState().search;
    if (live.status !== "idle") return;
    window.clearTimeout(debounceTimer.current);
    lastSearched.current = value;
    void controller.search(value);
    showInRoute(value);
  }, [
    canPlay,
    authorizationPending,
    state.search.status,
    controller,
    showInRoute,
  ]);

  useEffect(() => {
    const value = term.trim();
    if (!value) {
      lastSearched.current = "";
      remember("");
      showTypedInRoute("");
      return undefined;
    }
    if (value === lastSearched.current || isAppleLinkText(value)) {
      return undefined;
    }
    debounceTimer.current = window.setTimeout(() => {
      lastSearched.current = value;
      remember(value);
      void controller.search(value);
      showTypedInRoute(value);
    }, SEARCH_DELAY_MS);
    return () => {
      if (debounceTimer.current !== undefined) {
        window.clearTimeout(debounceTimer.current);
      }
    };
  }, [term, controller, remember, showTypedInRoute]);

  useEffect(() => {
    if (
      term.trim() ||
      (state.search.status === "idle" && state.search.results.length === 0)
    ) {
      return;
    }
    void controller.search("");
  }, [controller, state.search.results.length, state.search.status, term]);

  // A new suggestion list starts with nothing highlighted.
  useEffect(() => {
    setActiveIndex(-1);
  }, [state.search.suggestions]);

  // Switching source drops the catalog rows and cancels any request in flight.
  useEffect(() => {
    void controller.suggestSearch("");
  }, [source, controller]);

  useEffect(
    () => () => {
      // A lookup still running must not navigate once Search is gone.
      linkRequest.current += 1;
      if (suggestTimer.current !== undefined) {
        window.clearTimeout(suggestTimer.current);
      }
    },
    [],
  );

  const onTermInput = (
    typed: string,
    atOnce: boolean,
    data: string | null | undefined,
  ): void => {
    // A link pasted beside other text is taken out of it and opened alone.
    const pasted = atOnce
      ? appleLinkIn(data ?? insertedText(term, typed))
      : undefined;
    const value = pasted ?? typed;
    // A term set back within one paste is not rendered again.
    if (pasted !== undefined && inputRef.current) {
      inputRef.current.value = pasted;
    }
    cancelLink();
    setTerm(value);
    setActiveIndex(-1);
    if (suggestTimer.current !== undefined) {
      window.clearTimeout(suggestTimer.current);
    }
    if (isAppleLinkText(value)) {
      setPopupOpen(false);
      void controller.suggestSearch("");
      // A link typed by hand waits for Enter.
      if (atOnce && isAppleMusicLink(value)) openLink(value.trim());
      return;
    }
    setPopupOpen(true);
    suggestTimer.current = window.setTimeout(() => {
      void controller.suggestSearch(value.trim());
    }, SUGGESTION_DELAY_MS);
  };

  const submit = (event: TargetedEvent<HTMLFormElement>): void => {
    event.preventDefault();
    runSearch(term);
  };

  const selectSource = (next: "catalog" | "library"): void => {
    controller.setSearchSource(next);
  };

  // Combobox keys: Up/Down move through the popup, Enter picks, Escape closes,
  // and Delete removes the active recent search. Other keys type as usual.
  const onSearchKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const count = popupOptions.length;
      if (!count) return;
      event.preventDefault();
      setPopupOpen(true);
      setActiveIndex(
        event.key === "ArrowDown"
          ? (activeIndex + 1) % count
          : activeIndex <= 0
            ? count - 1
            : activeIndex - 1,
      );
      return;
    }
    if (!popupVisible) return;
    if (event.key === "Escape") {
      event.preventDefault();
      setPopupOpen(false);
      setActiveIndex(-1);
    } else if (event.key === "Enter" && activeOption) {
      event.preventDefault();
      selectOption(activeIndex);
    } else if (
      event.key === "Delete" &&
      activeOption?.recentTerm !== undefined
    ) {
      event.preventDefault();
      removeRecentSearch(activeOption.recentTerm);
      setActiveIndex(-1);
    }
  };

  const openSeeAll = (kind: PagedSearchGroupKind): void => {
    // The entry left behind must show the results this list comes from.
    const { query } = state.search;
    showInRoute(query);
    router.navigate({ kind: "search", query, all: kind });
    if (groups.paging[kind]?.status === "idle") {
      void controller.loadMoreSearch(kind);
    }
  };

  const top = source === "catalog" ? groups.top : undefined;
  const topDisplay = top ? displayFor(top) : undefined;
  const authorized = state.auth.status === "authorized";
  const hasMore = SEARCH_GROUP_KINDS.some((kind) => {
    const paging = groups.paging[kind];
    return paging !== undefined && paging.status !== "done";
  });
  const countLabel = `${total}${hasMore ? "+" : ""} ${total === 1 ? "result" : "results"}`;
  const noMatches =
    state.search.query !== "" && state.search.status === "success";
  // Cleared while loading, so an unchanged count is announced again.
  const announcement =
    authorized && state.search.status === "success" && state.search.query
      ? total
        ? countLabel
        : "No results"
      : "";

  return (
    <>
      <div className="page-heading search-heading">
        <div>
          <span className="eyebrow">
            {source === "library" ? "Your Library" : "Apple Music"}
          </span>
          <h1 ref={headingRef} tabIndex={-1}>
            Search
          </h1>
        </div>
        {total ? <span className="search-count">{countLabel}</span> : null}
      </div>
      <p className="sr-only" role="status" data-search-count-status>
        {announcement}
      </p>
      {/* Named apart from the sidebar's search landmark. */}
      <form
        className="search-form"
        role="search"
        aria-label="Search page"
        onSubmit={submit}
        // The popup stays open while focus moves to its buttons.
        onFocusOut={(event) => {
          const next = event.relatedTarget;
          if (next instanceof Node && event.currentTarget.contains(next))
            return;
          setPopupOpen(false);
          setActiveIndex(-1);
        }}
        onKeyDown={(event) => {
          // The field handles its own Escape.
          if (event.key !== "Escape" || event.target === inputRef.current) {
            return;
          }
          event.preventDefault();
          inputRef.current?.focus();
          setPopupOpen(false);
        }}
      >
        <SearchIcon aria-hidden="true" size={20} />
        <input
          ref={inputRef}
          aria-label={`Search ${source === "library" ? "your library" : "Apple Music"}`}
          role="combobox"
          // Preact types a combobox input as needing `list`; no datalist is used.
          list={undefined}
          aria-autocomplete="list"
          aria-controls="search-suggestions-list"
          // Says how to remove a recent search: its button is not in Tab order.
          aria-describedby={
            popupVisible && suggesting && !trimmedTerm
              ? "search-suggestions-list-hint"
              : undefined
          }
          aria-expanded={popupVisible}
          aria-activedescendant={activeOption?.id}
          type="search"
          value={term}
          placeholder="Artists, albums, songs, or a link"
          // Apple refuses very long terms; a shared link still fits.
          maxLength={1000}
          onInput={(event) =>
            onTermInput(
              event.currentTarget.value,
              arrivedInOneStep(event),
              (event as unknown as InputEvent).data,
            )
          }
          onFocus={() => setPopupOpen(true)}
          onKeyDown={onSearchKeyDown}
        />
        {term ? (
          <button
            className="clear-search"
            type="button"
            aria-label="Clear search"
            onClick={() => {
              cancelLink();
              lastSearched.current = "";
              setTerm("");
              setActiveIndex(-1);
              showTypedInRoute("");
              void controller.search("");
              inputRef.current?.focus();
            }}
          >
            ×
          </button>
        ) : null}
        <button className="search-submit" type="submit">
          Search
        </button>
        <SearchSuggestions
          listId="search-suggestions-list"
          heading={trimmedTerm ? "Suggestions" : "Recent searches"}
          open={popupVisible}
          options={popupOptions}
          activeIndex={activeIndex}
          stale={suggestionsStale}
          announceCount={suggesting && popupOpen && trimmedTerm !== ""}
          onSelect={selectOption}
          onRemoveRecent={(recent) => {
            removeRecentSearch(recent);
            setActiveIndex(-1);
            inputRef.current?.focus();
          }}
          onClearRecent={
            suggesting && !trimmedTerm
              ? () => {
                  clearRecentSearches();
                  setActiveIndex(-1);
                  inputRef.current?.focus();
                }
              : undefined
          }
        />
      </form>
      {!authorized && access === "offline" ? (
        <OfflineState headingLevel={2} />
      ) : !authorized && access === "starting" ? (
        <StartingState />
      ) : !authorized ? (
        <EmptyState
          icon={SearchIcon}
          title="Sign in to search Apple Music"
          description="Connect your Apple Music account to search and start playback."
          action={
            <SignInActions
              pending={authorizationPending}
              disabled={state.initialization.status !== "ready"}
              onSignIn={() =>
                void controller.authorize().catch(reportActionError)
              }
            />
          }
        />
      ) : (
        <>
          <SearchSourceTabs
            source={source}
            tabRefs={tabRefs}
            onSelect={selectSource}
          />
          <div
            id="search-source-panel"
            className="search-source-panel"
            role="tabpanel"
            tabIndex={0}
            aria-labelledby={`search-source-tab-${source}`}
            aria-busy={searching ? "true" : undefined}
            onClick={(event) => {
              const target = event.target;
              if (!(target instanceof Element)) return;
              if (
                target.closest(
                  "button.search-row, .home-discovery-card, button.search-tile, a.search-tile, .card-action-play",
                )
              ) {
                saveCurrentTerm();
              }
            }}
          >
            {openingLink ? (
              <div className="search-feedback" role="status">
                <LoaderCircle className="spin" size={22} /> Opening link…
              </div>
            ) : groupError && total === 0 ? (
              <EmptyState
                icon={AlertCircle}
                title="Search could not be completed"
                description={
                  groups.error ?? state.search.error ?? "Try again in a moment."
                }
                action={
                  <button
                    className="secondary-button"
                    type="button"
                    onClick={() => {
                      // The button goes away, so focus moves to the heading.
                      headingRef.current?.focus({ preventScroll: true });
                      void controller.search(
                        linkText ? state.search.query : term,
                      );
                    }}
                  >
                    Try again
                  </button>
                }
              />
            ) : searching && total === 0 ? (
              <div className="search-feedback" role="status">
                <LoaderCircle className="spin" size={22} />{" "}
                {source === "library"
                  ? "Searching your library…"
                  : "Searching Apple Music…"}
              </div>
            ) : total === 0 ? (
              <EmptyState
                icon={SearchIcon}
                // Only a search that succeeded can have no matches.
                title={
                  noMatches
                    ? "No matches"
                    : source === "library"
                      ? "Search your library"
                      : "Search Apple Music"
                }
                description={
                  noMatches
                    ? `We couldn't find anything for “${state.search.query}”. Try another search.`
                    : "Find a song, artist, album, or playlist."
                }
                compact
              />
            ) : expanded && !stale ? (
              <SeeAllView
                key={expanded}
                ctx={groupsContext}
                kind={expanded}
                onBack={() =>
                  router.backTo({ kind: "search", query: routeQuery })
                }
              />
            ) : (
              <div
                className={stale ? "search-groups is-stale" : "search-groups"}
                aria-busy={stale ? "true" : undefined}
              >
                {groupError ? (
                  <p className="library-stale-note" role="status">
                    Refresh failed. Some{" "}
                    {source === "library" ? "library" : "Apple Music"} results
                    show saved data. {groups.error ?? "Try again in a moment."}
                  </p>
                ) : null}
                {top && topDisplay ? (
                  <section
                    className="search-top-section"
                    aria-labelledby="search-top-heading"
                  >
                    <div className="section-heading">
                      <h2 id="search-top-heading">Top Result</h2>
                    </div>
                    <SearchTile
                      title={topDisplay.title}
                      subtitle={topDisplay.subtitle}
                      kindLabel={topDisplay.kindLabel}
                      artwork={topDisplay.artwork}
                      catalogUrl={topDisplay.catalogUrl}
                      contextData={topDisplay.contextData}
                      featured
                      menu={Object.keys(topDisplay.contextData).length > 0}
                      href={overviewHref(top)}
                      onOpen={() => openItem(top)}
                      onPlay={playItem(top)}
                    />
                  </section>
                ) : null}
                {SEARCH_GROUP_KINDS.map((kind) =>
                  groupSection(groupsContext, kind, openSeeAll),
                )}
                {overviewSection(groupsContext, "record-labels")}
                {overviewSection(groupsContext, "activities")}
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
