import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { useModalDialog } from "./use-modal-dialog.ts";
import {
  Album,
  Clock3,
  Heart,
  History as HistoryIcon,
  House,
  ListMusic,
  Music2,
  Radio,
  Search,
  Settings,
  Sparkles,
  UserRound,
} from "lucide-preact";
import type { LucideIcon } from "lucide-preact";
import type { JSX, TargetedEvent } from "preact";
import {
  useAppController,
  useAppRouter,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import {
  addRecentSearch,
  libraryDetailKey,
  setUiState,
  wasSignedIn,
  type RuntimeAppState,
} from "../state.ts";
import { isAppleLinkText } from "../musickit/apple-link.ts";
import { openSupportPage } from "../platform/support.ts";
import { openSearch } from "../app/open-search.ts";
import { reportActionError, reportNotice } from "./action-errors.ts";
import { draggedTracks, isTrackDrag } from "./track-selection.ts";
import { canEditOf, editInAppleMusicAttribute } from "./context-target.ts";
import type { PinnedPlaylist } from "../domain/music.ts";
import { artworkLinkExpired } from "../musickit/normalize.ts";
import type { LibrarySection, Route } from "../routing/router.ts";
import { shortcutHint } from "./IconButton.tsx";

interface NavItem {
  label: string;
  route: Route;
  icon: LucideIcon;
}

const primaryItems: NavItem[] = [
  { label: "Home", route: { kind: "home" }, icon: House },
  { label: "Browse", route: { kind: "browse" }, icon: Sparkles },
  { label: "Radio", route: { kind: "radio" }, icon: Radio },
];

const libraryItems: Array<
  NavItem & { route: { kind: "library"; section: LibrarySection } }
> = [
  {
    label: "Recently Added",
    route: { kind: "library", section: "recent" },
    icon: Clock3,
  },
  {
    label: "Recently Played",
    route: { kind: "library", section: "history" },
    icon: HistoryIcon,
  },
  {
    label: "Artists",
    route: { kind: "library", section: "artists" },
    icon: UserRound,
  },
  {
    label: "Albums",
    route: { kind: "library", section: "albums" },
    icon: Album,
  },
  {
    label: "Songs",
    route: { kind: "library", section: "songs" },
    icon: Music2,
  },
  {
    label: "Playlists",
    route: { kind: "library", section: "playlists" },
    icon: ListMusic,
  },
];

function sameRoute(left: Route, right: Route): boolean {
  if (
    (left.kind === "new" && right.kind === "browse") ||
    (left.kind === "browse" && right.kind === "new")
  ) {
    return true;
  }
  if (left.kind !== right.kind) return false;
  if (left.kind === "search" && right.kind === "search") {
    return left.query === right.query;
  }
  if (left.kind === "library" && right.kind === "library") {
    return left.section === right.section;
  }
  if (
    (left.kind === "album" ||
      left.kind === "artist" ||
      left.kind === "playlist") &&
    right.kind === left.kind
  ) {
    return (
      left.id === right.id &&
      (left.source ?? "library") === (right.source ?? "library")
    );
  }
  return true;
}

function displayNameOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const direct = record.name ?? record.title;
  if (typeof direct === "string" && direct.trim().length > 0) return direct;
  const attributes = record.attributes;
  if (attributes && typeof attributes === "object") {
    const name = (attributes as Record<string, unknown>).name;
    if (typeof name === "string" && name.trim().length > 0) return name;
  }
  return undefined;
}

function artworkUrlOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const artwork = record.artwork;
  if (artwork && typeof artwork === "object") {
    const url = (artwork as Record<string, unknown>).url;
    if (typeof url === "string" && url.trim().length > 0) return url;
  }
  const attributes = record.attributes;
  if (attributes && typeof attributes === "object") {
    const nested = (attributes as Record<string, unknown>).artwork;
    if (nested && typeof nested === "object") {
      const url = (nested as Record<string, unknown>).url;
      if (typeof url === "string" && url.trim().length > 0) return url;
    }
  }
  return undefined;
}

/** Playlists by id, in lookup priority order, built once per state change. */
function playlistIndex(
  sources: readonly (readonly unknown[] | undefined)[],
): Map<string, unknown[]> {
  const index = new Map<string, unknown[]>();
  for (const items of sources) {
    for (const item of items ?? []) {
      const id = (item as { id?: unknown }).id;
      if (typeof id !== "string") continue;
      const list = index.get(id);
      if (list) list.push(item);
      else index.set(id, [item]);
    }
  }
  return index;
}

/** Loaded items that may describe the pin: the open detail first, then lists. */
function pinCandidates(
  state: Pick<RuntimeAppState, "library">,
  index: Map<string, unknown[]>,
  pin: PinnedPlaylist,
): unknown[] {
  // A pinned playlist that is open but not in the loaded list still has a name.
  const opened = (
    state.library?.details?.playlist as Record<string, unknown> | undefined
  )?.[libraryDetailKey(pin.id, pin.source)] as { item?: unknown } | undefined;
  return [
    ...(opened?.item ? [opened.item] : []),
    ...(index.get(pin.id) ?? []),
  ].filter((item) => {
    // An item that names its source must match the pin's source.
    const source = (item as { source?: unknown }).source;
    return source === undefined || source === pin.source;
  });
}

/** Apple's canEdit for a pin, from the first loaded item that states it. */
function pinCanEdit(
  state: Pick<RuntimeAppState, "library">,
  index: Map<string, unknown[]>,
  pin: PinnedPlaylist,
): boolean | undefined {
  for (const item of pinCandidates(state, index, pin)) {
    const canEdit = canEditOf(item as Record<string, unknown>);
    if (canEdit !== undefined) return canEdit;
  }
  return undefined;
}

function resolvePinDisplay(
  state: Pick<RuntimeAppState, "library">,
  index: Map<string, unknown[]>,
  pin: PinnedPlaylist,
): { name?: string; artworkUrl?: string } {
  for (const item of pinCandidates(state, index, pin)) {
    const name = displayNameOf(item);
    if (name) {
      return {
        name,
        artworkUrl: liveLink(artworkUrlOf(item)) ?? liveLink(pin.artworkUrl),
      };
    }
  }
  // Saved with the pin, so a playlist outside the loaded list keeps its name.
  return pin.name
    ? { name: pin.name, artworkUrl: liveLink(pin.artworkUrl) }
    : {};
}

const regionNames = new Intl.DisplayNames(["en"], {
  type: "region",
  fallback: "none",
});

/** "us" reads as "United States"; a code Windows cannot name shows nothing. */
export function storefrontName(code: string | undefined): string | undefined {
  if (!code || !/^[a-z]{2}$/iu.test(code)) return undefined;
  return regionNames.of(code.toUpperCase());
}

// A cover link that expires while Arlet runs has already loaded, so only
// links that were dead at startup are dropped.
const STARTED_AT = Date.now();

/** Drops a signed cover link that had expired by startup; the pin lookup renews it. */
function liveLink(url: string | undefined): string | undefined {
  return url && !artworkLinkExpired(url, STARTED_AT) ? url : undefined;
}

/** A cover that fails to load falls back to the playlist icon. */
function PinIcon({ artworkUrl }: { artworkUrl?: string }): JSX.Element {
  const [failedUrl, setFailedUrl] = useState<string>();
  if (artworkUrl && artworkUrl !== failedUrl) {
    return (
      <img
        className="sidebar-pin-art"
        src={artworkUrl}
        alt=""
        aria-hidden="true"
        loading="lazy"
        draggable={false}
        onError={() => setFailedUrl(artworkUrl)}
      />
    );
  }
  return <ListMusic aria-hidden="true" size={18} strokeWidth={1.8} />;
}

// Matches the breakpoint in 13-responsive.css, where the sidebar is a drawer.
const compactQuery = "(max-width: 720px)";

/** Read live at each use, so focus and keys follow the rendered layout. */
function isCompactShell(): boolean {
  return window.matchMedia(compactQuery).matches;
}

/** Re-renders when the breakpoint changes; the value itself is not cached. */
function useCompactShell(): boolean {
  const [compact, setCompact] = useState(
    () => window.matchMedia(compactQuery).matches,
  );
  useEffect(() => {
    const query = window.matchMedia(compactQuery);
    const sync = (): void => setCompact(query.matches);
    query.addEventListener("change", sync);
    sync();
    return () => query.removeEventListener("change", sync);
  }, []);
  return compact;
}

export function Sidebar(): JSX.Element {
  const state = useAppSlices(
    "account",
    "auth",
    "home",
    "initialization",
    "library",
    "navigation",
    "pins",
  );
  const router = useAppRouter();
  const controller = useAppController();
  const account = state.account;
  const country = storefrontName(account.storefront);
  const authorized = state.auth.status === "authorized";
  // Sign-out, or a start that has yet to say whether the last sign-in holds.
  const accountWait =
    state.auth.status === "unauthorized" && state.auth.signingOut === true
      ? "Signing out…"
      : !authorized &&
          wasSignedIn() &&
          (state.initialization.status === "idle" ||
            state.initialization.status === "loading")
        ? "Connecting…"
        : undefined;
  const hasAccount = authorized || accountWait !== undefined;
  const accountTitle = hasAccount ? "Apple Music" : "Sign in";
  const accountDetail = !authorized
    ? (accountWait ?? "Connect account")
    : state.auth.sessionExpired
      ? "Sign in again"
      : country
        ? `${country} · Connected`
        : "Connected";
  // Key of the pinned playlist a song drag is over, while it can take the drop.
  const [dropTarget, setDropTarget] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState(
    state.navigation.kind === "search" ? state.navigation.query : "",
  );
  const drawerRef = useRef<HTMLElement>(null);
  // Only a re-render trigger; the checks below read the live breakpoint.
  const compactShell = useCompactShell();
  const drawerOpen = useAppSelector((store) => store.ui.sidebarOpen);

  useEffect(() => {
    if (state.navigation.kind === "search") setQuery(state.navigation.query);
  }, [state.navigation]);

  // Layout effects run in the same commit as the open class, so the drawer is
  // already focusable (not inert) when focus and key handling are set up.
  // A closed compact drawer is inert: off-screen, but kept out of Tab order.
  useLayoutEffect(() => {
    if (drawerRef.current) {
      drawerRef.current.inert = isCompactShell() && !drawerOpen;
    }
  }, [compactShell, drawerOpen]);

  // Compact drawer only: opening moves focus in, closing returns it to the
  // menu button unless focus already went elsewhere. Escape closes it.
  useModalDialog(drawerRef, {
    // Read live: compactShell is only a re-render trigger and can lag.
    active: drawerOpen && isCompactShell(),
    escapeAnywhere: true,
    // Same control set as the drawer checks: enabled buttons and inputs.
    selector: "button, input",
    initialFocus: () =>
      drawerRef.current?.querySelector<HTMLElement>(".sidebar-link"),
    returnFocus: () =>
      document.querySelector<HTMLElement>(".mobile-menu-button"),
    onEscape: (event) => {
      if (event.defaultPrevented) return;
      event.preventDefault();
      setUiState({ sidebarOpen: false });
      document.querySelector<HTMLElement>(".mobile-menu-button")?.focus();
    },
  });

  const navigate = (route: Route): void => {
    router.navigate(route);
    if (drawerOpen) setUiState({ sidebarOpen: false });
  };

  const submitSearch = (event: TargetedEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = query.trim();
    navigate({ kind: "search", query: trimmed });
    if (trimmed && !isAppleLinkText(trimmed)) addRecentSearch(trimmed);
  };

  const renderItem = (item: NavItem): JSX.Element => {
    const Icon = item.icon;
    return (
      <button
        className={`sidebar-link ${sameRoute(state.navigation, item.route) ? "is-active" : ""}`.trim()}
        type="button"
        aria-label={item.label}
        title={item.label}
        aria-current={
          sameRoute(state.navigation, item.route) ? "page" : undefined
        }
        onClick={() => navigate(item.route)}
      >
        <Icon aria-hidden="true" size={18} strokeWidth={1.8} />
        <span>{item.label}</span>
      </button>
    );
  };

  const pins = state.pins ?? [];
  const playlistItems = state.library?.collections?.playlists?.items;
  const folderItems = state.library?.details?.playlistFolder?.items;
  const recentPlaylists = state.home?.recentPlaylists;
  const heavyRotation = state.home?.heavyRotation;
  const pinIndex = useMemo(
    () =>
      playlistIndex([
        playlistItems,
        folderItems,
        recentPlaylists,
        heavyRotation,
      ]),
    [playlistItems, folderItems, recentPlaylists, heavyRotation],
  );
  const playlistsStatus = state.library?.collections?.playlists?.status;
  const pinsSettled =
    playlistsStatus === "success" || playlistsStatus === "refreshing";

  // Library pins that Apple lets Arlet edit take a drop of songs from the song
  // lists. Others get no handlers and never call preventDefault.
  const dropHandlers = (pin: PinnedPlaylist, name: string) => {
    if (pin.source !== "library") return {};
    if (pinCanEdit(state, pinIndex, pin) === false) return {};
    const key = `${pin.source}:${pin.id}`;
    return {
      onDragOver: (event: DragEvent) => {
        if (!isTrackDrag(event.dataTransfer)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
        setDropTarget(key);
      },
      onDragLeave: (event: DragEvent) => {
        const next = event.relatedTarget;
        if (
          next instanceof Node &&
          event.currentTarget instanceof Node &&
          event.currentTarget.contains(next)
        ) {
          return;
        }
        setDropTarget((current) => (current === key ? undefined : current));
      },
      onDrop: (event: DragEvent) => {
        setDropTarget(undefined);
        if (!isTrackDrag(event.dataTransfer)) return;
        event.preventDefault();
        const tracks = draggedTracks();
        if (!tracks?.length) return;
        const count = tracks.length;
        void controller
          .addTracksToPlaylist(pin.id, tracks)
          .then(() =>
            reportNotice(
              `Added ${count} ${count === 1 ? "song" : "songs"} to ${name}.`,
            ),
          )
          .catch(reportActionError);
      },
    };
  };

  const renderPin = (pin: PinnedPlaylist): JSX.Element => {
    const route: Route =
      pin.source === "catalog"
        ? { kind: "playlist", id: pin.id, source: "catalog" }
        : { kind: "playlist", id: pin.id };
    const active = sameRoute(state.navigation, route);
    const display = resolvePinDisplay(state, pinIndex, pin);
    const name = display.name;
    const key = `${pin.source}:${pin.id}`;
    // A pin that stopped taking drops mid-drag must not stay highlighted.
    const dropping =
      dropTarget === key && pinCanEdit(state, pinIndex, pin) !== false;
    if (name) {
      return (
        <button
          key={key}
          className={[
            "sidebar-link",
            active ? "is-active" : "",
            dropping ? "is-drop-target" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          type="button"
          aria-label={name}
          title={name}
          aria-current={active ? "page" : undefined}
          data-context-kind="playlist"
          data-context-id={pin.id}
          data-context-route-kind="playlist"
          data-context-source={pin.source}
          {...editInAppleMusicAttribute(
            pin.source,
            pinCanEdit(state, pinIndex, pin),
          )}
          onClick={() => navigate(route)}
          {...dropHandlers(pin, name)}
        >
          <PinIcon artworkUrl={display.artworkUrl} />
          <span>{name}</span>
        </button>
      );
    }
    if (!pinsSettled) {
      return (
        <button
          key={key}
          className="sidebar-link"
          type="button"
          aria-label="Pinned playlist"
          title="Pinned playlist"
          style={{ opacity: 0.55 }}
          data-context-kind="playlist"
          data-context-id={pin.id}
          data-context-route-kind="playlist"
          data-context-source={pin.source}
          {...editInAppleMusicAttribute(
            pin.source,
            pinCanEdit(state, pinIndex, pin),
          )}
          onClick={() => navigate(route)}
        >
          <ListMusic aria-hidden="true" size={18} strokeWidth={1.8} />
          <span>Playlist</span>
        </button>
      );
    }
    return (
      <button
        key={key}
        className="sidebar-link"
        type="button"
        aria-label="Unknown playlist"
        title="Unknown playlist"
        aria-disabled="true"
        style={{ opacity: 0.55 }}
        data-context-kind="playlist"
        data-context-id={pin.id}
        data-context-route-kind="playlist"
        data-context-source={pin.source}
      >
        <ListMusic aria-hidden="true" size={18} strokeWidth={1.8} />
        <span>Unknown playlist</span>
      </button>
    );
  };

  return (
    <aside
      ref={drawerRef}
      className={`sidebar ${drawerOpen ? "is-open" : ""}`.trim()}
      aria-label="Main navigation"
    >
      <form className="sidebar-search" role="search" onSubmit={submitSearch}>
        {/* In the narrow rail only this button is left of the search box. */}
        <button
          className="sidebar-search-open"
          type="button"
          aria-label="Open search"
          {...shortcutHint("Search", "Ctrl+K")}
          onClick={openSearch}
        >
          <Search aria-hidden="true" size={17} strokeWidth={1.8} />
        </button>
        <input
          aria-label="Search Apple Music"
          type="search"
          value={query}
          placeholder="Search"
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <kbd>Ctrl K</kbd>
      </form>

      <nav className="sidebar-nav" aria-label="Library navigation">
        <div className="sidebar-group">{primaryItems.map(renderItem)}</div>
        {pins.length > 0 ? (
          <>
            <div className="sidebar-heading">Pinned</div>
            <div
              className="sidebar-group sidebar-pins"
              role="group"
              aria-label="Pinned playlists"
            >
              {pins.map(renderPin)}
            </div>
          </>
        ) : null}
        <div className="sidebar-heading">Library</div>
        <div className="sidebar-group">{libraryItems.map(renderItem)}</div>
      </nav>

      <div className="sidebar-footer">
        <button
          className="sidebar-link sidebar-support"
          type="button"
          aria-label="Support me (opens rosie.run/support in your browser)"
          title="Support me"
          onClick={() => void openSupportPage().catch(reportActionError)}
        >
          <Heart aria-hidden="true" size={18} strokeWidth={1.8} />
          <span>Support me</span>
        </button>
        <button
          className={`sidebar-link ${state.navigation.kind === "settings" ? "is-active" : ""}`.trim()}
          type="button"
          aria-label="Settings"
          title="Settings"
          aria-current={
            state.navigation.kind === "settings" ? "page" : undefined
          }
          onClick={() => navigate({ kind: "settings" })}
        >
          <Settings aria-hidden="true" size={18} strokeWidth={1.8} />
          <span>Settings</span>
        </button>
        <button
          className="account-link"
          type="button"
          // The visible words come first; the CSS rail hides them.
          aria-label={`${accountTitle} ${accountDetail}, ${
            hasAccount ? "account" : "Apple Music"
          }`}
          title={hasAccount ? "Apple Music account" : "Sign in to Apple Music"}
          onClick={() => navigate({ kind: "settings" })}
        >
          <span className="account-avatar" aria-hidden="true">
            <UserRound size={16} strokeWidth={1.8} />
          </span>
          <span className="account-copy">
            <strong>{accountTitle}</strong>
            <small>{accountDetail}</small>
          </span>
        </button>
      </div>
    </aside>
  );
}
