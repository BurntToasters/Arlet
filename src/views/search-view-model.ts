import type {
  Album,
  Artist,
  Artwork as ArtworkData,
  Playlist,
  Track,
} from "../domain/music.ts";
import type { AppController } from "../app/controller.ts";
import { trackContextAttributes } from "../components/track-context.ts";
import type { SearchSuggestionOption } from "../components/SearchSuggestions.tsx";
import type { AppleDestination } from "../musickit/apple-link.ts";
import { httpStatusOf, mapErrorToCode } from "../musickit/errors.ts";
import type { SearchGroupKind, SearchItem } from "../musickit/search.ts";
import type { LinkedTrack } from "../musickit/song-navigation.ts";
import { serializeRoute, type Route } from "../routing/router.ts";
import { OFFLINE_MESSAGE } from "../app/library-loader-helpers.ts";

export function itemTrack(item: Album | Artist | Playlist): Track {
  return {
    id: item.id,
    title: "name" in item ? item.name : item.title,
    artistName: "artistName" in item ? item.artistName : "Apple Music",
    artwork: item.artwork,
    resourceType: item.resourceType,
  };
}

/** Search tabs in display order; the panel below follows the active one. */
export const SEARCH_SOURCES = [
  { id: "catalog", label: "Apple Music" },
  { id: "library", label: "Your Library" },
] as const;

export const GROUP_TITLES: Record<SearchGroupKind, string> = {
  songs: "Songs",
  albums: "Albums",
  artists: "Artists",
  playlists: "Playlists",
  stations: "Stations",
  curators: "Curators",
  "record-labels": "Record Labels",
  activities: "Activities",
};

/** Hash link to a record label or activity page; undefined for other results. */
export function overviewHref(item: SearchItem): string | undefined {
  switch (item.kind) {
    case "record-labels":
      return serializeRoute({ kind: "label", id: item.recordLabel.id });
    case "activities":
      return serializeRoute({ kind: "activity", id: item.activity.id });
    default:
      return undefined;
  }
}

/** Waits this long after a keystroke before asking for suggestions. */
export const SUGGESTION_DELAY_MS = 150;
/** Waits this long after a keystroke before the results search runs. */
export const SEARCH_DELAY_MS = 250;

export interface PopupOption extends SearchSuggestionOption {
  run(): void;
}

/** True for a paste, a drop, or Arlet's own Paste; typing adds one character. */
export function arrivedInOneStep(event: Event): boolean {
  const { inputType, data } = event as InputEvent;
  // Arlet's Paste can send a bare input event, with no type.
  if (!inputType) return true;
  return (
    inputType === "insertFromPaste" ||
    inputType === "insertFromDrop" ||
    inputType === "insertReplacementText" ||
    (inputType === "insertText" && (data?.length ?? 0) > 1)
  );
}

/** What one input step put into the field, from the text before and after. */
export function insertedText(before: string, after: string): string {
  let start = 0;
  while (start < before.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (
    end < Math.min(before.length, after.length) - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1;
  }
  return after.slice(start, after.length - end);
}

/** A 404 means "not there"; any other failure says nothing about the link. */
function notFound(error: unknown): false {
  if (httpStatusOf(error) !== 404) throw error;
  return false;
}

/**
 * The page of a link that needs a lookup; undefined when there is none.
 * Rejects when Apple Music could not be asked.
 */
export async function linkedRoute(
  controller: Pick<AppController, "resolveTrackNavigation" | "loadCurator">,
  destination: Extract<
    AppleDestination,
    { kind: "route" | "song" | "curator" }
  >,
): Promise<Route | undefined> {
  if (destination.kind === "curator") {
    const { id } = destination;
    // A curator link does not say which kind it is, so both are tried. The
    // page loaded here is kept for the curator view.
    for (const curatorKind of ["apple", "curator"] as const) {
      const found = await controller
        .loadCurator(id, curatorKind)
        .then(() => true, notFound);
      if (found) return { kind: "curator", id, curatorKind };
    }
    return undefined;
  }
  let lookup: LinkedTrack;
  if (destination.kind === "song") {
    lookup = { id: destination.id, title: "", artistName: "" };
  } else if (destination.route.kind === "album") {
    lookup = {
      id: destination.route.id,
      title: "",
      artistName: "",
      resourceType: "albums",
    };
  } else {
    return destination.route;
  }
  const song =
    destination.kind === "song"
      ? destination.id
      : destination.route.kind === "album"
        ? destination.route.song
        : undefined;
  if (destination.storefront) lookup.linkStorefront = destination.storefront;
  try {
    const { album } = await controller.resolveTrackNavigation(lookup);
    return album
      ? {
          kind: "album",
          id: album.id,
          source: "catalog",
          ...(song ? { song } : {}),
        }
      : undefined;
  } catch (error) {
    notFound(error);
    return undefined;
  }
}

/** What to say when a link could not be looked up. */
export function linkFailure(error: unknown): unknown {
  if (
    httpStatusOf(error) !== undefined ||
    mapErrorToCode(error) !== "NETWORK"
  ) {
    return error;
  }
  return navigator.onLine === false
    ? OFFLINE_MESSAGE
    : "Arlet couldn't reach Apple Music. Check your connection.";
}

export function routeContextData(
  kind: "album" | "artist" | "playlist",
  id: string,
  title: string,
): Record<string, string> {
  return {
    "data-context-kind": kind,
    "data-context-id": id,
    "data-context-title": title,
    "data-context-route-kind": kind,
    "data-context-source": "catalog",
  };
}

/** Text, artwork, and context-menu data for a catalog result. */
export function displayFor(item: SearchItem): {
  title: string;
  subtitle: string;
  kindLabel: string;
  artwork?: ArtworkData;
  catalogUrl?: string;
  contextData: Record<string, string>;
} {
  switch (item.kind) {
    case "songs":
      return {
        title: item.track.title,
        subtitle: item.track.artistName,
        kindLabel: "Song",
        artwork: item.track.artwork,
        catalogUrl: item.track.catalogUrl,
        contextData: trackContextAttributes(item.track),
      };
    case "albums":
      return {
        title: item.album.title,
        subtitle: item.album.artistName,
        kindLabel: "Album",
        artwork: item.album.artwork,
        catalogUrl: item.album.catalogUrl,
        contextData: {
          ...routeContextData("album", item.album.id, item.album.title),
          ...(item.album.explicit ? { "data-context-explicit": "true" } : {}),
        },
      };
    case "artists":
      return {
        title: item.artist.name,
        subtitle: "Artist",
        kindLabel: "Artist",
        artwork: item.artist.artwork,
        catalogUrl: item.artist.catalogUrl,
        contextData: routeContextData(
          "artist",
          item.artist.id,
          item.artist.name,
        ),
      };
    case "playlists":
      return {
        title: item.playlist.name,
        subtitle: item.playlist.curatorName ?? "Playlist",
        kindLabel: "Playlist",
        artwork: item.playlist.artwork,
        catalogUrl: item.playlist.catalogUrl,
        contextData: routeContextData(
          "playlist",
          item.playlist.id,
          item.playlist.name,
        ),
      };
    case "stations":
      return {
        title: item.station.name,
        subtitle:
          item.station.description ??
          (item.station.isLive ? "Live radio" : "Station"),
        kindLabel: item.station.isLive ? "Live radio" : "Station",
        artwork: item.station.artwork,
        contextData: {},
      };
    case "curators":
      return {
        title: item.curator.name,
        subtitle: "Curator",
        kindLabel: "Curator",
        artwork: item.curator.artwork,
        contextData: {},
      };
    case "record-labels":
      return {
        title: item.recordLabel.name,
        subtitle: "Record label",
        kindLabel: "Record label",
        artwork: item.recordLabel.artwork,
        contextData: {},
      };
    case "activities":
      return {
        title: item.activity.name,
        subtitle: "Activity",
        kindLabel: "Activity",
        artwork: item.activity.artwork,
        contextData: {},
      };
  }
}
