/**
 * Album, artist and playlist detail reads for the Apple library and catalog
 * client: the views and extend requests that come with a detail read, and the
 * paged track, album and playlist lists that follow it.
 */
import {
  asRecord,
  findResourceArray,
  responseBody,
  safeNextPath,
} from "./response.ts";
import { httpStatusOf } from "./errors.ts";
import {
  LIBRARY_PAGE_LIMIT,
  APPLE_PAGE_PREFIXES,
  createPageReaders,
  encodePathPart,
  firstResource,
  MAX_BATCH_IDS,
  nonEmptyString,
  resourceKey,
  type LibraryPageOptions,
  type MusicRequest,
  type Page,
  type Query,
} from "./library-pages.ts";
import { resolveStorefront } from "./catalog.ts";
import {
  normalizeAlbumResource,
  normalizeArtistResource,
  normalizePlaylistResource,
  normalizeTrackResource,
  viewBlockOf,
  type AppleMusicResource,
} from "./normalize.ts";
import type {
  Album,
  AlbumShelves,
  Artist,
  ArtistShelves,
  MusicSource,
  Playlist,
  Track,
} from "../domain/music.ts";

/** Most ids Apple takes in one catalog multi-get request. */
const MAX_CATALOG_BATCH_IDS = 25;

/** `failedIds` holds the ids whose request failed: unknown, not missing. */
export type PlaylistLookup = Playlist[] & { failedIds?: string[] };

/** A record plus its first track page, when the response carried a full one. */
export interface DetailWithTracks<T> {
  item?: T;
  firstTracks?: Page<Track>;
  /** A library album's shelves and label, read from its catalog twin. */
  extras?: Promise<Partial<T> | undefined>;
}

/** An artist with the albums from its views request, when Apple returned them. */
export interface ArtistDetail {
  item?: Artist;
  /** The full-albums view's first page; `next` pages through the rest. */
  albums?: Page<Album>;
}

/** Catalog artist views the artist page reads in its one request. */
const ARTIST_PAGE_VIEWS = [
  "latest-release",
  "top-songs",
  "full-albums",
  "singles",
  "live-albums",
  "compilation-albums",
  "appears-on-albums",
  "similar-artists",
  "featured-playlists",
] as const;

/** Artist attributes the bio and banner need beyond the default record. */
const ARTIST_PAGE_EXTEND = "editorialArtwork,editorialNotes";

/** Catalog album views the album page reads beside its track list. */
const ALBUM_PAGE_VIEWS = [
  "other-versions",
  "related-albums",
  "more-by-artist",
] as const;

interface DetailRequestOptions<T> {
  /** Relationships to include; albums and playlists default to `tracks`. */
  include?: string;
  /** Views to read on the same request; the record loads without them on failure. */
  views?: readonly string[];
  /** Attaches what the views returned to the record. */
  decorate?: (item: T, resource: AppleMusicResource) => T;
}

/** Entries of one view, normalized; undefined when Apple left the view out. */
function viewItems<T>(
  resource: AppleMusicResource,
  name: string,
  normalize: (resource: AppleMusicResource) => T | undefined,
): T[] | undefined {
  const block = viewBlockOf(resource, name);
  if (!block) return undefined;
  const items: T[] = [];
  for (const value of block.data) {
    const entry = asRecord(value) as AppleMusicResource | undefined;
    const item = entry ? normalize(entry) : undefined;
    if (item !== undefined) items.push(item);
  }
  return items;
}

/** Artist shelves from the views; undefined when none of them came back. */
function artistShelvesOf(
  resource: AppleMusicResource,
): ArtistShelves | undefined {
  const shelves: ArtistShelves = {
    latestRelease: viewItems(
      resource,
      "latest-release",
      normalizeAlbumResource,
    ),
    topSongs: viewItems(resource, "top-songs", normalizeTrackResource),
    singles: viewItems(resource, "singles", normalizeAlbumResource),
    liveAlbums: viewItems(resource, "live-albums", normalizeAlbumResource),
    compilations: viewItems(
      resource,
      "compilation-albums",
      normalizeAlbumResource,
    ),
    appearsOn: viewItems(resource, "appears-on-albums", normalizeAlbumResource),
    playlists: viewItems(
      resource,
      "featured-playlists",
      normalizePlaylistResource,
    ),
    similarArtists: viewItems(
      resource,
      "similar-artists",
      normalizeArtistResource,
    ),
  };
  return Object.values(shelves).some((items) => items !== undefined)
    ? shelves
    : undefined;
}

/** Album shelves from the views; the album itself is left out of its own shelves. */
function albumShelvesOf(
  resource: AppleMusicResource,
): AlbumShelves | undefined {
  const ownId = typeof resource.id === "string" ? resource.id : undefined;
  const others = (name: string): Album[] | undefined =>
    viewItems(resource, name, normalizeAlbumResource)?.filter(
      (album) => album.id !== ownId,
    );
  const shelves: AlbumShelves = {
    moreByArtist: others("more-by-artist"),
    otherVersions: others("other-versions"),
    relatedAlbums: others("related-albums"),
  };
  return Object.values(shelves).some((items) => items !== undefined)
    ? shelves
    : undefined;
}

/**
 * A playlist with Apple's change marker, when Apple sends one, so a saved full
 * track list can be told from a changed one.
 */
function normalizeDetailPlaylist(
  resource: AppleMusicResource,
): (Playlist & { lastModifiedDate?: string }) | undefined {
  const playlist = normalizePlaylistResource(resource);
  const changed = nonEmptyString(
    asRecord(resource.attributes)?.lastModifiedDate,
  );
  return playlist && changed
    ? { ...playlist, lastModifiedDate: changed }
    : playlist;
}

/** The album's record label ID, and its name when Apple included the label. */
function recordLabelFieldsOf(
  resource: AppleMusicResource,
): Pick<Album, "recordLabelId" | "recordLabelName"> {
  const relationship = asRecord(
    asRecord(resource.relationships)?.["record-labels"],
  );
  const first = Array.isArray(relationship?.data)
    ? asRecord(relationship.data[0])
    : undefined;
  const id = nonEmptyString(first?.id);
  if (!id) return {};
  const name = nonEmptyString(asRecord(first?.attributes)?.name);
  return name
    ? { recordLabelId: id, recordLabelName: name }
    : { recordLabelId: id };
}

export function createDetailMethods(
  request: MusicRequest,
  instance: MusicKit.MusicKitInstance,
) {
  const { getOne, getPage } = createPageReaders(request);

  /**
   * Reads one album or playlist with its `tracks` relationship included. The
   * first track page is returned only when it is provably whole: no `next`,
   * every entry resolvable, and not fewer than the declared track count.
   * Otherwise the caller pages the track endpoint as before.
   */
  async function getWithFirstTracks<T>(
    path: string,
    normalize: (resource: AppleMusicResource) => T | undefined,
    options: DetailRequestOptions<T> = {},
  ): Promise<DetailWithTracks<T>> {
    const query: Query = { include: options.include ?? "tracks" };
    const raw = options.views
      ? await requestWithViews(path, query, options.views)
      : await request(path, query);
    const resource = firstResource(raw);
    const built = resource ? normalize(resource) : undefined;
    const item =
      built !== undefined && resource && options.decorate
        ? options.decorate(built, resource)
        : built;
    const declared = asRecord(resource?.attributes)?.trackCount;
    const relationship = asRecord(asRecord(resource?.relationships)?.tracks);
    const data = Array.isArray(relationship?.data)
      ? relationship.data
      : undefined;
    if (!data || data.length === 0 || nonEmptyString(relationship?.next)) {
      return { item };
    }
    if (typeof declared === "number" && data.length < declared) return { item };
    const includedByKey = new Map<string, unknown>();
    const included = responseBody(raw)?.included;
    for (const value of Array.isArray(included) ? included : []) {
      const key = resourceKey(value);
      if (key) includedByKey.set(key, value);
    }
    const items: Track[] = [];
    for (const entry of data) {
      const record = asRecord(entry);
      // Apple sends full objects here, or only identifiers with the bodies in `included`.
      const full =
        record?.attributes !== undefined
          ? record
          : includedByKey.get(resourceKey(record) ?? "");
      const track = full
        ? normalizeTrackResource(full as AppleMusicResource)
        : undefined;
      if (!track) return { item };
      items.push(track);
    }
    return { item, firstTracks: { items } };
  }

  /**
   * Adds views (and `extend`) to a read. Views are an extra: when Apple
   * rejects them, the same read runs again without them, so the record still
   * loads and the caller falls back to its separate requests.
   */
  async function requestWithViews(
    path: string,
    query: Query | undefined,
    views: readonly string[],
    extend?: string,
  ): Promise<unknown> {
    const withViews: Query = {
      ...(query ?? {}),
      views: views.join(","),
      ...(extend ? { extend } : {}),
    };
    try {
      return await request(path, withViews);
    } catch (error) {
      // Only a refusal of the extras themselves is worth asking again.
      const status = httpStatusOf(error);
      if (status !== 400 && status !== 404) throw error;
      return query === undefined ? request(path) : request(path, query);
    }
  }

  async function catalogArtistPath(id: string): Promise<string> {
    return `/v1/catalog/${encodePathPart(await resolveStorefront(instance))}/artists/${encodePathPart(id)}`;
  }

  /** One catalog artist request carries its shelves and the first album page. */
  async function catalogArtistDetail(id: string): Promise<ArtistDetail> {
    const raw = await requestWithViews(
      await catalogArtistPath(id),
      undefined,
      ARTIST_PAGE_VIEWS,
      ARTIST_PAGE_EXTEND,
    );
    const resource = firstResource(raw);
    const item = resource ? normalizeArtistResource(resource) : undefined;
    if (!resource || !item) return { item };
    const shelves = artistShelvesOf(resource);
    const fullAlbums = viewBlockOf(resource, "full-albums");
    return {
      item: shelves ? { ...item, shelves } : item,
      albums: fullAlbums
        ? {
            items:
              viewItems(resource, "full-albums", normalizeAlbumResource) ?? [],
            next: safeNextPath(fullAlbums.next, APPLE_PAGE_PREFIXES),
          }
        : undefined,
    };
  }

  /**
   * A library album's views and record label come from its catalog twin; a
   * failed read leaves them out.
   */
  async function catalogAlbumExtras(catalogId: string): Promise<
    | (Pick<Album, "recordLabelId" | "recordLabelName" | "artistRefs"> & {
        shelves?: AlbumShelves;
      })
    | undefined
  > {
    try {
      const raw = await request(await albumPath(catalogId, "catalog"), {
        views: ALBUM_PAGE_VIEWS.join(","),
        include: "record-labels,artists",
      });
      const resource = firstResource(raw);
      if (!resource) return undefined;
      const shelves = albumShelvesOf(resource);
      const artistRefs = normalizeAlbumResource(resource)?.artistRefs;
      return {
        ...(shelves ? { shelves } : {}),
        ...recordLabelFieldsOf(resource),
        ...(artistRefs ? { artistRefs } : {}),
      };
    } catch {
      return undefined;
    }
  }

  async function albumPath(id: string, source: MusicSource): Promise<string> {
    return source === "catalog"
      ? `/v1/catalog/${encodePathPart(await resolveStorefront(instance))}/albums/${encodePathPart(id)}`
      : `/v1/me/library/albums/${encodePathPart(id)}`;
  }

  async function playlistPath(
    id: string,
    source: MusicSource,
  ): Promise<string> {
    return source === "catalog"
      ? `/v1/catalog/${encodePathPart(await resolveStorefront(instance))}/playlists/${encodePathPart(id)}`
      : `/v1/me/library/playlists/${encodePathPart(id)}`;
  }

  return {
    async getAlbum(
      id: string,
      source: MusicSource = "library",
    ): Promise<Album | undefined> {
      return getOne(await albumPath(id, source), normalizeAlbumResource);
    },
    async getAlbumDetail(
      id: string,
      source: MusicSource = "library",
    ): Promise<DetailWithTracks<Album>> {
      const decorate = (album: Album, resource: AppleMusicResource): Album => {
        const withLabel = { ...album, ...recordLabelFieldsOf(resource) };
        const shelves = albumShelvesOf(resource);
        return shelves ? { ...withLabel, shelves } : withLabel;
      };
      // A library album asks for its catalog ID too, to find its views.
      const detail = await getWithFirstTracks(
        await albumPath(id, source),
        normalizeAlbumResource,
        source === "catalog"
          ? {
              include: "tracks,record-labels,artists",
              views: ALBUM_PAGE_VIEWS,
              decorate,
            }
          : // Library albums have no record-labels relationship; the label
            // comes from the catalog twin below.
            { include: "tracks,catalog,artists", decorate },
      );
      const catalogId =
        source === "library" ? detail.item?.catalogId : undefined;
      if (!detail.item || !catalogId) return detail;
      // Not awaited: the songs must not wait for the shelves below them.
      return { ...detail, extras: catalogAlbumExtras(catalogId) };
    },
    async getAlbumTracks(
      id: string,
      source: MusicSource = "library",
      cursor?: string | LibraryPageOptions,
    ): Promise<Page<Track>> {
      const path =
        source === "catalog"
          ? `/v1/catalog/${encodePathPart(await resolveStorefront(instance))}/albums/${encodePathPart(id)}/tracks`
          : `/v1/me/library/albums/${encodePathPart(id)}/tracks`;
      return getPage(path, cursor, undefined, normalizeTrackResource);
    },
    async getArtist(
      id: string,
      source: MusicSource = "library",
    ): Promise<Artist | undefined> {
      const path =
        source === "catalog"
          ? `/v1/catalog/${encodePathPart(await resolveStorefront(instance))}/artists/${encodePathPart(id)}`
          : `/v1/me/library/artists/${encodePathPart(id)}`;
      return getOne(path, normalizeArtistResource);
    },
    async getArtistDetail(
      id: string,
      source: MusicSource = "library",
    ): Promise<ArtistDetail> {
      if (source === "catalog") return catalogArtistDetail(id);
      const library = await getOne(
        `/v1/me/library/artists/${encodePathPart(id)}`,
        normalizeArtistResource,
        { include: "catalog" },
      );
      if (!library?.catalogId) return { item: library };
      const catalogId = library.catalogId;
      // Without the catalog artist the library record still renders, as before.
      const catalog = await catalogArtistDetail(catalogId).catch(
        () => undefined,
      );
      // Without the views, the catalog albums still come from the catalog
      // artist: the library relationship lists only albums in the library,
      // and Apple can answer it with 404.
      const albums =
        catalog?.albums ??
        (await getPage(
          `${await catalogArtistPath(catalogId)}/albums`,
          { limit: LIBRARY_PAGE_LIMIT },
          undefined,
          normalizeAlbumResource,
        ).catch(() => undefined));
      if (!catalog) return { item: library, albums };
      return {
        item: {
          ...library,
          artwork: library.artwork ?? catalog.item?.artwork,
          editorialNotes: catalog.item?.editorialNotes,
          editorialBanner: catalog.item?.editorialBanner,
          shelves: catalog.item?.shelves,
        },
        albums,
      };
    },
    async getArtistAlbums(
      id: string,
      cursor?: string | LibraryPageOptions,
      source: MusicSource = "library",
    ): Promise<Page<Album>> {
      const path =
        source === "catalog"
          ? `/v1/catalog/${encodePathPart(await resolveStorefront(instance))}/artists/${encodePathPart(id)}/albums`
          : `/v1/me/library/artists/${encodePathPart(id)}/albums`;
      const page = typeof cursor === "string" ? { cursor } : (cursor ?? {});
      // Apple documents 100 for the relationship, and nothing for the view.
      return getPage(
        path,
        page.cursor?.includes("/view/")
          ? page.cursor
          : { limit: LIBRARY_PAGE_LIMIT, ...page },
        undefined,
        normalizeAlbumResource,
      );
    },
    async getPlaylist(
      id: string,
      source: MusicSource = "library",
    ): Promise<Playlist | undefined> {
      return getOne(await playlistPath(id, source), normalizeDetailPlaylist);
    },
    async getPlaylistDetail(
      id: string,
      source: MusicSource = "library",
    ): Promise<DetailWithTracks<Playlist>> {
      return getWithFirstTracks(
        await playlistPath(id, source),
        normalizeDetailPlaylist,
        source === "catalog" ? { include: "tracks,curator" } : undefined,
      );
    },
    async getPlaylistsByIds(
      ids: readonly string[],
      source: MusicSource = "library",
    ): Promise<PlaylistLookup> {
      const list = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
      // Apple documents a per-type multi-fetch for each root, with its own cap.
      const path =
        source === "catalog"
          ? `/v1/catalog/${encodePathPart(await resolveStorefront(instance))}/playlists`
          : "/v1/me/library/playlists";
      const maxIds =
        source === "catalog" ? MAX_CATALOG_BATCH_IDS : MAX_BATCH_IDS;
      const chunks: string[][] = [];
      for (let start = 0; start < list.length; start += maxIds) {
        chunks.push(list.slice(start, start + maxIds));
      }
      const responses = await Promise.allSettled(
        chunks.map((chunk) => request(path, { ids: chunk.join(",") })),
      );
      const playlists: PlaylistLookup = [];
      const failedIds: string[] = [];
      let failure: unknown;
      for (const [index, response] of responses.entries()) {
        if (response.status === "rejected") {
          failure ??= response.reason;
          failedIds.push(...(chunks[index] ?? []));
          continue;
        }
        for (const value of findResourceArray(response.value) ?? []) {
          const resource = asRecord(value) as AppleMusicResource | undefined;
          const item = resource
            ? normalizePlaylistResource(resource)
            : undefined;
          if (item) playlists.push(item);
        }
      }
      if (failedIds.length > 0) {
        // An empty answer would read as "none of these exist".
        if (playlists.length === 0) throw failure;
        playlists.failedIds = failedIds;
      }
      return playlists;
    },
    async getPlaylistTracks(
      id: string,
      cursor?: string | LibraryPageOptions,
      source: MusicSource = "library",
    ): Promise<Page<Track>> {
      // Permit the convenient getPlaylistTracks(id, "catalog") form while
      // retaining the existing opaque-cursor position in the API.
      if (cursor === "catalog" || cursor === "library") {
        source = cursor;
        cursor = undefined;
      }
      const path =
        source === "catalog"
          ? `/v1/catalog/${encodePathPart(await resolveStorefront(instance))}/playlists/${encodePathPart(id)}/tracks`
          : `/v1/me/library/playlists/${encodePathPart(id)}/tracks`;
      return getPage(path, cursor, undefined, normalizeTrackResource);
    },
  };
}
