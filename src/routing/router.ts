import type { MusicSource } from "../domain/music.ts";
import {
  SEARCH_GROUP_KINDS,
  type PagedSearchGroupKind,
} from "../musickit/search.ts";
import type { BrowseShelfKind } from "../musickit/browse.ts";

export type LibrarySection =
  "recent" | "history" | "artists" | "albums" | "songs" | "playlists";

/** Which Apple curator endpoint a curator page reads. */
export type CuratorKind = "curator" | "apple";

export type Route =
  | { kind: "home" }
  /** `all` is the shelf whose "See all" list is open. */
  | { kind: "browse"; all?: BrowseShelfKind }
  /** Legacy route shape accepted by old callers; parser keeps it stable. */
  | { kind: "new" }
  | { kind: "radio" }
  /** `all` is the group whose "See all" list is open. */
  | { kind: "search"; query: string; all?: PagedSearchGroupKind }
  | { kind: "library"; section: LibrarySection }
  /** `song` names the linked track to reveal in the album. */
  | { kind: "album"; id: string; source?: MusicSource; song?: string }
  | { kind: "artist"; id: string; source?: MusicSource }
  | { kind: "playlist"; id: string; source?: MusicSource }
  | { kind: "curator"; id: string; curatorKind: CuratorKind }
  | { kind: "label"; id: string }
  | { kind: "activity"; id: string }
  | { kind: "settings" };

export function routeSource(route: Route): MusicSource {
  return (route.kind === "album" ||
    route.kind === "artist" ||
    route.kind === "playlist") &&
    route.source === "catalog"
    ? "catalog"
    : "library";
}

const librarySections = new Set<LibrarySection>([
  "recent",
  "history",
  "artists",
  "albums",
  "songs",
  "playlists",
]);

const BROWSE_SHELVES: readonly BrowseShelfKind[] = [
  "songs",
  "albums",
  "playlists",
  "cityCharts",
  "dailyCharts",
];

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function encode(value: string): string {
  return encodeURIComponent(value);
}

export function parseRoute(hash: string): Route {
  const normalized = hash.trim().replace(/^#/, "");
  const [pathPart = "", queryPart = ""] = normalized.split("?", 2);
  const segments = pathPart.split("/").filter(Boolean).map(decode);
  const head = segments[0] ?? "home";

  if (head === "search") {
    const params = new URLSearchParams(queryPart);
    const query = params.get("q")?.trim() ?? "";
    const all = SEARCH_GROUP_KINDS.find((kind) => kind === params.get("all"));
    return query && all
      ? { kind: "search", query, all }
      : { kind: "search", query };
  }
  if (
    head === "library" &&
    librarySections.has(segments[1] as LibrarySection)
  ) {
    return { kind: "library", section: segments[1] as LibrarySection };
  }
  if (
    (head === "album" || head === "artist" || head === "playlist") &&
    segments[1]
  ) {
    const params = new URLSearchParams(queryPart);
    if (head === "album") {
      const song = params.get("song")?.trim();
      return {
        kind: "album",
        id: segments[1],
        ...(params.get("source") === "catalog" ? { source: "catalog" } : {}),
        ...(song ? { song } : {}),
      };
    }
    if (params.get("source") === "catalog") {
      return { kind: head, id: segments[1], source: "catalog" };
    }
    return { kind: head, id: segments[1] };
  }
  if (head === "curator" && segments[1]) {
    const kind = new URLSearchParams(queryPart).get("kind");
    return {
      kind: "curator",
      id: segments[1],
      curatorKind: kind === "apple" ? "apple" : "curator",
    };
  }
  if (head === "label" && segments[1])
    return { kind: "label", id: segments[1] };
  if (head === "activity" && segments[1]) {
    return { kind: "activity", id: segments[1] };
  }
  if (head === "new") return { kind: "new" };
  if (head === "browse") {
    const value = new URLSearchParams(queryPart).get("all");
    const all = BROWSE_SHELVES.find((kind) => kind === value);
    return all ? { kind: "browse", all } : { kind: "browse" };
  }
  if (head === "radio") return { kind: "radio" };
  if (head === "settings") return { kind: "settings" };
  return { kind: "home" };
}

export function serializeRoute(route: Route): string {
  switch (route.kind) {
    case "home":
      return "#/home";
    case "browse":
      return route.all ? `#/browse?all=${route.all}` : "#/browse";
    case "new":
      return "#/new";
    case "radio":
      return "#/radio";
    case "search": {
      const query = route.query.trim();
      if (!query) return "#/search";
      const all = route.all ? `&all=${route.all}` : "";
      return `#/search?q=${encode(query)}${all}`;
    }
    case "library":
      return `#/library/${encode(route.section)}`;
    case "album": {
      const query = [
        ...(route.source === "catalog" ? ["source=catalog"] : []),
        ...(route.song ? [`song=${encode(route.song)}`] : []),
      ];
      return `#/album/${encode(route.id)}${query.length ? `?${query.join("&")}` : ""}`;
    }
    case "artist":
    case "playlist":
      return route.source === "catalog"
        ? `#/${route.kind}/${encode(route.id)}?source=catalog`
        : `#/${route.kind}/${encode(route.id)}`;
    case "curator":
      return `#/curator/${encode(route.id)}?kind=${route.curatorKind}`;
    case "label":
      return `#/label/${encode(route.id)}`;
    case "activity":
      return `#/activity/${encode(route.id)}`;
    case "settings":
      return "#/settings";
  }
}

export interface HashRouter {
  getRoute(): Route;
  /** Names the history entry shown, so Back and Forward can find it again. */
  getEntry(): string;
  navigate(route: Route, replace?: boolean): void;
  /** Goes Back if the previous entry is `route`, else replaces this one. */
  backTo(route: Route): void;
  back(): void;
  forward(): void;
  subscribe(listener: (route: Route) => void): () => void;
  start(): () => void;
}

interface EntryState {
  arletEntry: string;
  /** The address of the entry this one was opened from. */
  from: string;
}

export function createHashRouter(
  target: Pick<
    Window,
    "location" | "history" | "addEventListener" | "removeEventListener"
  > = window,
): HashRouter {
  let current = parseRoute(target.location.hash);
  const listeners = new Set<(route: Route) => void>();
  // Entry names survive a reload in history.state, so each run needs its own.
  const run = Date.now().toString(36);
  let count = 0;
  let entry = "";
  let shownHash = "";

  const entryState = (): Partial<EntryState> =>
    (target.history.state as Partial<EntryState> | null) ?? {};

  const emit = (): void => {
    current = parseRoute(target.location.hash);
    let state = entryState();
    if (!state.arletEntry) {
      state = { arletEntry: `${run}-${(count += 1)}`, from: shownHash };
      target.history.replaceState(state, "");
    }
    entry = state.arletEntry ?? "";
    shownHash = target.location.hash;
    for (const listener of listeners) listener(current);
  };

  const onHashChange = (): void => {
    // Back and Forward already reported this entry through popstate.
    if (
      entryState().arletEntry === entry &&
      target.location.hash === shownHash
    ) {
      return;
    }
    emit();
  };

  // Only known entries: a new address still arrives with hashchange. This also
  // catches Back between two entries that share an address.
  const onPopState = (): void => {
    if (entryState().arletEntry) onHashChange();
  };

  const navigate = (route: Route, replace = false): void => {
    const hash = serializeRoute(route);
    if (replace) {
      target.history.replaceState(target.history.state, "", hash);
      emit();
      return;
    }
    // Opening Search again keeps the query and results on screen.
    if (hash === "#/search" && current.kind === "search") return;
    if (target.location.hash !== hash) target.location.hash = hash;
  };

  return {
    getRoute: () => current,
    getEntry: () => entry,
    navigate,
    backTo(route) {
      if (entryState().from === serializeRoute(route)) target.history.back();
      else navigate(route, true);
    },
    back: () => target.history.back(),
    forward: () => target.history.forward(),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      target.addEventListener("hashchange", onHashChange);
      target.addEventListener("popstate", onPopState);
      if (!target.location.hash) {
        target.history.replaceState(null, "", serializeRoute(current));
      }
      emit();
      return () => {
        target.removeEventListener("hashchange", onHashChange);
        target.removeEventListener("popstate", onPopState);
      };
    },
  };
}
