import { asRecord, resultsOf } from "./response.ts";
import type {
  Album,
  Artist,
  Artwork,
  Playlist,
  SearchActivity,
  SearchNamedItem,
  SearchRecordLabel,
  Station,
  Track,
} from "../domain/music.ts";
import {
  abortable,
  normalizeStation,
  resolveMusicKitMusicRequest,
  resolveStorefront,
  searchLimit,
} from "./catalog.ts";
import {
  artworkFromUnknown,
  normalizeAlbumResource,
  normalizeArtistResource,
  normalizePlaylistResource,
  normalizeTrackResource,
  type AppleMusicResource,
} from "./normalize.ts";

/** Catalog result groups that have a "See all" page, in display order. */
export const SEARCH_GROUP_KINDS = [
  "songs",
  "albums",
  "artists",
  "playlists",
  "stations",
  "curators",
] as const;

export type PagedSearchGroupKind = (typeof SEARCH_GROUP_KINDS)[number];

/**
 * Overview-only groups: record labels and activities appear on the first page
 * of results and have no "See all" page yet.
 */
export const SEARCH_OVERVIEW_GROUP_KINDS = [
  "record-labels",
  "activities",
] as const;

export type SearchGroupKind =
  PagedSearchGroupKind | (typeof SEARCH_OVERVIEW_GROUP_KINDS)[number];

/** Apple type behind each group. Curators are Apple's editorial curators. */
const GROUP_APPLE_TYPES: Record<SearchGroupKind, string> = {
  songs: "songs",
  albums: "albums",
  artists: "artists",
  playlists: "playlists",
  stations: "stations",
  curators: "apple-curators",
  "record-labels": "record-labels",
  activities: "activities",
};

/** Music videos are left out: playback is not supported for them. */
const SEARCH_TYPES = [
  ...SEARCH_GROUP_KINDS.map((kind) => GROUP_APPLE_TYPES[kind]),
  ...SEARCH_OVERVIEW_GROUP_KINDS.map((kind) => GROUP_APPLE_TYPES[kind]),
].join(",");

/** First-page size for the overview; "See all" pages use the larger size. */
export const SEARCH_OVERVIEW_LIMIT = 10;
export const SEARCH_PAGE_LIMIT = 25;
const SUGGESTION_LIMIT = 5;
const SUGGESTION_TYPES = "songs,albums,artists,playlists,stations";

/** Result groups Your Library search returns, all paged. */
export const LIBRARY_SEARCH_KINDS = [
  "songs",
  "albums",
  "artists",
  "playlists",
] as const;

export type LibrarySearchKind = (typeof LIBRARY_SEARCH_KINDS)[number];

export interface LibrarySearchResult {
  songs: Track[];
  albums: Album[];
  artists: Artist[];
  playlists: Playlist[];
  /** Raw Apple item count per group; a full page means more may follow. */
  counts: Record<LibrarySearchKind, number>;
}

export interface SearchCurator {
  id: string;
  name: string;
  artwork?: Artwork;
}

/** One playable or openable catalog result, as the Search view shows it. */
export type SearchItem =
  | { kind: "songs"; track: Track }
  | { kind: "albums"; album: Album }
  | { kind: "artists"; artist: Artist }
  | { kind: "playlists"; playlist: Playlist }
  | { kind: "stations"; station: Station }
  | { kind: "curators"; curator: SearchCurator }
  | { kind: "record-labels"; recordLabel: SearchRecordLabel }
  | { kind: "activities"; activity: SearchActivity };

/** A typeahead row: a term to search for, or a result to open. */
export type SearchSuggestion =
  | { kind: "term"; term: string; displayTerm: string }
  | { kind: "item"; item: SearchItem };

/** One "See all" page of a single group, appended to the overview. */
export type SearchPage =
  | { kind: "songs"; items: Track[]; count: number }
  | { kind: "albums"; items: Album[]; count: number }
  | { kind: "artists"; items: Artist[]; count: number }
  | { kind: "playlists"; items: Playlist[]; count: number }
  | { kind: "stations"; items: Station[]; count: number }
  | { kind: "curators"; items: SearchCurator[]; count: number }
  | { kind: "record-labels"; items: SearchRecordLabel[]; count: number }
  | { kind: "activities"; items: SearchActivity[]; count: number };

export interface CatalogSearchResult {
  songs: Track[];
  albums: Album[];
  artists: Artist[];
  playlists: Playlist[];
  stations: Station[];
  curators: SearchCurator[];
  /** Overview-only groups; callers that build an empty result may leave them out. */
  recordLabels?: SearchRecordLabel[];
  activities?: SearchActivity[];
  /** Raw Apple item count per paged group; a full page means more may follow. */
  counts: Record<PagedSearchGroupKind, number>;
  top?: SearchItem;
}

function resourcesAt(
  results: Record<string, unknown> | undefined,
  appleType: string,
): AppleMusicResource[] {
  const data = asRecord(results?.[appleType])?.data;
  return Array.isArray(data) ? (data as AppleMusicResource[]) : [];
}

function normalizeList<T>(
  resources: AppleMusicResource[],
  normalize: (resource: AppleMusicResource) => T | undefined,
): T[] {
  const items: T[] = [];
  for (const resource of resources) {
    const value = normalize(resource);
    if (value !== undefined) items.push(value);
  }
  return items;
}

function normalizeCurator(
  resource: AppleMusicResource,
): SearchCurator | undefined {
  const record = asRecord(resource);
  const attributes = asRecord(record?.attributes);
  const id = typeof record?.id === "string" ? record.id : "";
  const name =
    typeof attributes?.name === "string" ? attributes.name.trim() : "";
  if (!id || !name) return undefined;
  return { id, name, artwork: artworkFromUnknown(attributes?.artwork, 300) };
}

/** Id, name, and artwork of a record label or activity; no name, no item. */
function normalizeNamedResource(
  resource: AppleMusicResource,
): SearchNamedItem | undefined {
  const record = asRecord(resource);
  const attributes = asRecord(record?.attributes);
  const id = typeof record?.id === "string" ? record.id : "";
  const name =
    typeof attributes?.name === "string" ? attributes.name.trim() : "";
  if (!id || !name) return undefined;
  return { id, name, artwork: artworkFromUnknown(attributes?.artwork, 300) };
}

/** Maps one Apple resource to a Search item; unknown types yield undefined. */
export function searchItemFromResource(
  resource: AppleMusicResource,
): SearchItem | undefined {
  switch (asRecord(resource)?.type) {
    case "songs": {
      const track = normalizeTrackResource(resource);
      return track ? { kind: "songs", track } : undefined;
    }
    case "albums": {
      const album = normalizeAlbumResource(resource);
      return album ? { kind: "albums", album } : undefined;
    }
    case "artists": {
      const artist = normalizeArtistResource(resource);
      return artist ? { kind: "artists", artist } : undefined;
    }
    case "playlists": {
      const playlist = normalizePlaylistResource(resource);
      return playlist ? { kind: "playlists", playlist } : undefined;
    }
    case "stations": {
      const station = normalizeStation(resource);
      return station ? { kind: "stations", station } : undefined;
    }
    case "apple-curators":
    case "curators": {
      const curator = normalizeCurator(resource);
      return curator ? { kind: "curators", curator } : undefined;
    }
    case "record-labels": {
      const recordLabel = normalizeNamedResource(resource);
      return recordLabel ? { kind: "record-labels", recordLabel } : undefined;
    }
    case "activities": {
      const activity = normalizeNamedResource(resource);
      return activity ? { kind: "activities", activity } : undefined;
    }
    default:
      return undefined;
  }
}

function topItemFrom(
  results: Record<string, unknown> | undefined,
): SearchItem | undefined {
  for (const resource of resourcesAt(results, "top")) {
    const item = searchItemFromResource(resource);
    if (item) return item;
  }
  return undefined;
}

/**
 * Overview search: every group plus the top result in one request. The
 * `with=topResults` parameter adds `results.top`.
 */
export async function searchCatalog(
  instance: MusicKit.MusicKitInstance,
  term: string,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<CatalogSearchResult> {
  const trimmed = term.trim();
  const limit = searchLimit(options.limit, SEARCH_OVERVIEW_LIMIT);
  if (!trimmed) {
    return {
      songs: [],
      albums: [],
      artists: [],
      playlists: [],
      stations: [],
      curators: [],
      recordLabels: [],
      activities: [],
      counts: {
        songs: 0,
        albums: 0,
        artists: 0,
        playlists: 0,
        stations: 0,
        curators: 0,
      },
    };
  }
  const storefront = await resolveStorefront(instance);
  const raw = await resolveMusicKitMusicRequest(instance)(
    `/v1/catalog/${encodeURIComponent(storefront)}/search`,
    {
      term: trimmed,
      types: SEARCH_TYPES,
      limit,
      with: "topResults",
    },
    ...abortable(options.signal),
  );
  const results = resultsOf(raw);
  const songs = resourcesAt(results, GROUP_APPLE_TYPES.songs);
  const albums = resourcesAt(results, GROUP_APPLE_TYPES.albums);
  const artists = resourcesAt(results, GROUP_APPLE_TYPES.artists);
  const playlists = resourcesAt(results, GROUP_APPLE_TYPES.playlists);
  const stations = resourcesAt(results, GROUP_APPLE_TYPES.stations);
  const curators = resourcesAt(results, GROUP_APPLE_TYPES.curators);
  return {
    songs: normalizeList(songs, normalizeTrackResource),
    albums: normalizeList(albums, normalizeAlbumResource),
    artists: normalizeList(artists, normalizeArtistResource),
    playlists: normalizeList(playlists, normalizePlaylistResource),
    stations: normalizeList(stations, normalizeStation),
    curators: normalizeList(curators, normalizeCurator),
    recordLabels: normalizeList(
      resourcesAt(results, "record-labels"),
      normalizeNamedResource,
    ),
    activities: normalizeList(
      resourcesAt(results, "activities"),
      normalizeNamedResource,
    ),
    counts: {
      songs: songs.length,
      albums: albums.length,
      artists: artists.length,
      playlists: playlists.length,
      stations: stations.length,
      curators: curators.length,
    },
    top: topItemFrom(results),
  };
}

/**
 * One "See all" page for a single group. Offset counts Apple's raw items, so
 * `count` (not the normalized length) decides whether another page exists.
 */
export async function searchCatalogPage(
  instance: MusicKit.MusicKitInstance,
  term: string,
  kind: SearchGroupKind,
  offset: number,
): Promise<SearchPage> {
  const trimmed = term.trim();
  if (!trimmed) return { kind: "songs", items: [], count: 0 };
  const storefront = await resolveStorefront(instance);
  const raw = await resolveMusicKitMusicRequest(instance)(
    `/v1/catalog/${encodeURIComponent(storefront)}/search`,
    {
      term: trimmed,
      types: GROUP_APPLE_TYPES[kind],
      limit: SEARCH_PAGE_LIMIT,
      offset: Math.max(0, Math.floor(offset)),
    },
  );
  const resources = resourcesAt(resultsOf(raw), GROUP_APPLE_TYPES[kind]);
  const count = resources.length;
  switch (kind) {
    case "songs":
      return {
        kind,
        items: normalizeList(resources, normalizeTrackResource),
        count,
      };
    case "albums":
      return {
        kind,
        items: normalizeList(resources, normalizeAlbumResource),
        count,
      };
    case "artists":
      return {
        kind,
        items: normalizeList(resources, normalizeArtistResource),
        count,
      };
    case "playlists":
      return {
        kind,
        items: normalizeList(resources, normalizePlaylistResource),
        count,
      };
    case "stations":
      return { kind, items: normalizeList(resources, normalizeStation), count };
    case "curators":
      return { kind, items: normalizeList(resources, normalizeCurator), count };
    case "record-labels":
      return {
        kind,
        items: normalizeList(resources, normalizeNamedResource),
        count,
      };
    case "activities":
      return {
        kind,
        items: normalizeList(resources, normalizeNamedResource),
        count,
      };
  }
}

function libraryResourcesAt(
  results: Record<string, unknown> | undefined,
  kind: LibrarySearchKind,
): AppleMusicResource[] {
  const prefixed = resourcesAt(results, `library-${kind}`);
  return prefixed.length > 0 ? prefixed : resourcesAt(results, kind);
}

/** Your Library search: every paged group in one request, with raw counts. */
export async function searchLibrary(
  instance: MusicKit.MusicKitInstance,
  term: string,
  options: { limit?: number; offset?: number; signal?: AbortSignal } = {},
): Promise<LibrarySearchResult> {
  const trimmed = term.trim();
  if (!trimmed) {
    return {
      songs: [],
      albums: [],
      artists: [],
      playlists: [],
      counts: { songs: 0, albums: 0, artists: 0, playlists: 0 },
    };
  }
  const limit = searchLimit(options.limit, SEARCH_PAGE_LIMIT);
  const raw = await resolveMusicKitMusicRequest(instance)(
    "/v1/me/library/search",
    {
      term: trimmed,
      types: LIBRARY_SEARCH_KINDS.map((kind) => `library-${kind}`).join(","),
      limit,
      offset: Math.max(0, Math.floor(options.offset ?? 0)),
    },
    ...abortable(options.signal),
  );
  const results = resultsOf(raw);
  const songs = libraryResourcesAt(results, "songs");
  const albums = libraryResourcesAt(results, "albums");
  const artists = libraryResourcesAt(results, "artists");
  const playlists = libraryResourcesAt(results, "playlists");
  return {
    songs: normalizeList(songs, normalizeTrackResource),
    albums: normalizeList(albums, normalizeAlbumResource),
    artists: normalizeList(artists, normalizeArtistResource),
    playlists: normalizeList(playlists, normalizePlaylistResource),
    counts: {
      songs: songs.length,
      albums: albums.length,
      artists: artists.length,
      playlists: playlists.length,
    },
  };
}

function libraryPage(
  kind: LibrarySearchKind,
  resources: AppleMusicResource[],
): SearchPage {
  const count = resources.length;
  switch (kind) {
    case "songs":
      return {
        kind,
        items: normalizeList(resources, normalizeTrackResource),
        count,
      };
    case "albums":
      return {
        kind,
        items: normalizeList(resources, normalizeAlbumResource),
        count,
      };
    case "artists":
      return {
        kind,
        items: normalizeList(resources, normalizeArtistResource),
        count,
      };
    case "playlists":
      return {
        kind,
        items: normalizeList(resources, normalizePlaylistResource),
        count,
      };
  }
}

/** One further page of a Your Library search group. */
export async function searchLibraryPage(
  instance: MusicKit.MusicKitInstance,
  term: string,
  kind: LibrarySearchKind,
  offset: number,
): Promise<SearchPage> {
  const trimmed = term.trim();
  if (!trimmed) return libraryPage(kind, []);
  const raw = await resolveMusicKitMusicRequest(instance)(
    "/v1/me/library/search",
    {
      term: trimmed,
      types: `library-${kind}`,
      limit: SEARCH_PAGE_LIMIT,
      offset: Math.max(0, Math.floor(offset)),
    },
  );
  return libraryPage(kind, libraryResourcesAt(resultsOf(raw), kind));
}

export function suggestionsFromResponse(raw: unknown): SearchSuggestion[] {
  const entries = resultsOf(raw)?.suggestions;
  if (!Array.isArray(entries)) return [];
  const suggestions: SearchSuggestion[] = [];
  for (const entry of entries) {
    const record = asRecord(entry);
    if (record?.kind === "terms") {
      const term =
        typeof record.searchTerm === "string" ? record.searchTerm.trim() : "";
      const displayTerm =
        typeof record.displayTerm === "string" ? record.displayTerm.trim() : "";
      if (term) {
        suggestions.push({
          kind: "term",
          term,
          displayTerm: displayTerm || term,
        });
      }
    } else if (record?.kind === "topResults") {
      const content = asRecord(record.content);
      const item = content ? searchItemFromResource(content) : undefined;
      if (item) suggestions.push({ kind: "item", item });
    }
  }
  return suggestions;
}

/** Typeahead for the Search field; callers skip terms shorter than 2 chars. */
export async function loadSearchSuggestions(
  instance: MusicKit.MusicKitInstance,
  term: string,
  options: { signal?: AbortSignal } = {},
): Promise<SearchSuggestion[]> {
  const trimmed = term.trim();
  if (trimmed.length < 2) return [];
  const storefront = await resolveStorefront(instance);
  const raw = await resolveMusicKitMusicRequest(instance)(
    `/v1/catalog/${encodeURIComponent(storefront)}/search/suggestions`,
    {
      term: trimmed,
      kinds: "terms,topResults",
      types: SUGGESTION_TYPES,
      limit: SUGGESTION_LIMIT,
    },
    ...abortable(options.signal),
  );
  return suggestionsFromResponse(raw);
}
