import { asRecord, responseBody } from "./response.ts";
import type {
  Album,
  Artist,
  Artwork,
  LibraryItem,
  MusicEntityRef,
  MusicResourceRef,
  MusicResourceType,
  MusicSource,
  Playlist,
  PlaylistCurator,
  PlaylistFolder,
  PlaylistTrackResourceType,
  SongInfo,
  Track,
} from "../domain/music.ts";

export interface AppleMusicResource {
  id?: unknown;
  type?: unknown;
  href?: unknown;
  attributes?: unknown;
  relationships?: unknown;
  meta?: unknown;
}

type UnknownRecord = Record<string, unknown>;

function stringValue(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Apple's `dateAdded` when it is a date string that `Date.parse` accepts. */
function dateAddedOf(value: unknown): string | undefined {
  const date = stringValue(value);
  return date && Number.isFinite(Date.parse(date)) ? date : undefined;
}

function resourceId(resource: AppleMusicResource): string | undefined {
  return stringValue(asRecord(resource)?.id);
}

function resourceType(
  resource: AppleMusicResource,
): MusicResourceType | undefined {
  return stringValue(asRecord(resource)?.type) as MusicResourceType | undefined;
}

function resourceSource(type: MusicResourceType | undefined): MusicSource {
  return type?.startsWith("library-") ? "library" : "catalog";
}

function attributesOf(resource: AppleMusicResource): UnknownRecord {
  return asRecord(asRecord(resource)?.attributes) ?? {};
}

function relationshipsOf(resource: AppleMusicResource): UnknownRecord {
  return asRecord(asRecord(resource)?.relationships) ?? {};
}

function relationshipData(resource: AppleMusicResource, name: string): unknown {
  const relationship = asRecord(relationshipsOf(resource)[name]);
  return relationship?.data;
}

function sourceFromType(value: unknown, fallback: MusicSource): MusicSource {
  const source = stringValue(value);
  if (source === "library" || source === "catalog") return source;
  if (source?.startsWith("library-")) return "library";
  if (
    source?.startsWith("catalog-") ||
    source === "albums" ||
    source === "artists"
  ) {
    return "catalog";
  }
  return fallback;
}

function entityRef(
  value: unknown,
  fallbackSource: MusicSource,
  fallbackName?: string,
): MusicEntityRef | undefined {
  const record = asRecord(value);
  const id = stringValue(record?.id);
  if (!id) return undefined;
  const attributes = asRecord(record?.attributes);
  const name =
    stringValue(record?.name, record?.title, attributes?.name) ?? fallbackName;
  return {
    id,
    ...(name ? { name } : {}),
    source: sourceFromType(record?.source ?? record?.type, fallbackSource),
  };
}

function relationValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value === undefined || value === null ? [] : [value];
}

function relationRefs(
  resource: AppleMusicResource,
  name: string,
  fallbackSource: MusicSource,
  fallbackNames: string[],
): MusicEntityRef[] {
  return relationValues(relationshipData(resource, name))
    .map((value, index) =>
      entityRef(value, fallbackSource, fallbackNames[index]),
    )
    .filter((value): value is MusicEntityRef => value !== undefined);
}

function resourceWithRelationships(value: unknown): {
  resource: AppleMusicResource;
  included: unknown[];
} {
  // MusicKit v3 wraps the JSON body as `{ request, response, data }`.
  // A resource with its own `id` is the data itself, not an envelope.
  const body = responseBody(value);
  const root =
    body && typeof body.id !== "string" && "data" in body
      ? body
      : asRecord(value);
  const data = root?.data;
  const firstData = Array.isArray(data) ? data[0] : data;
  const candidate = asRecord(firstData);
  const resource =
    candidate && typeof candidate.id === "string"
      ? (candidate as AppleMusicResource)
      : ((root ?? {}) as AppleMusicResource);
  const included = Array.isArray(root?.included) ? root.included : [];
  return { resource, included };
}

function nameFromIncluded(
  ref: MusicEntityRef,
  included: unknown[],
): string | undefined {
  for (const value of included) {
    const record = asRecord(value);
    if (
      stringValue(record?.id) === ref.id &&
      sourceFromType(record?.type, ref.source) === ref.source
    ) {
      return stringValue(asRecord(record?.attributes)?.name);
    }
  }
  return undefined;
}

/** Extract routable IDs only from real song relationships or carried refs. */
export function normalizeTrackNavigation(
  value: unknown,
): Pick<Track, "albumRef" | "artistRefs"> {
  const root = asRecord(value);
  const { resource, included } = resourceWithRelationships(value);
  const attributes = attributesOf(resource);
  const resourceRecord = asRecord(resource) ?? {};
  const trackRecord = resourceRecord;
  const type =
    resourceType(resource) ??
    (stringValue(trackRecord.resourceType) as MusicResourceType | undefined);
  const fallbackSource = resourceSource(type);
  const albumFallbackName =
    stringValue(
      trackRecord.albumTitle,
      trackRecord.albumName,
      root?.albumTitle,
      root?.albumName,
      attributes.albumName,
    ) ?? undefined;
  const carriedAlbum = entityRef(
    trackRecord.albumRef ?? root?.albumRef,
    fallbackSource,
    albumFallbackName,
  );
  const relatedAlbums = relationRefs(
    resource,
    "albums",
    fallbackSource,
    albumFallbackName ? [albumFallbackName] : [],
  );
  const legacyAlbum = relationRefs(
    resource,
    "album",
    fallbackSource,
    albumFallbackName ? [albumFallbackName] : [],
  );
  let albumRef = carriedAlbum ?? relatedAlbums[0] ?? legacyAlbum[0];
  if (albumRef && !albumRef.name) {
    albumRef = {
      ...albumRef,
      name: nameFromIncluded(albumRef, included) ?? albumFallbackName,
    };
    if (!albumRef.name) delete albumRef.name;
  }

  const rawArtists = trackRecord.artistRefs ?? root?.artistRefs;
  const carriedArtists = Array.isArray(rawArtists)
    ? rawArtists
        .map((ref) => entityRef(ref, fallbackSource))
        .filter((ref): ref is MusicEntityRef => ref !== undefined)
    : [];
  const relatedArtists = relationRefs(resource, "artists", fallbackSource, []);
  const artistRefs = carriedArtists.length ? carriedArtists : relatedArtists;
  const fallbackArtistName =
    artistRefs.length === 1
      ? stringValue(
          trackRecord.artistName,
          root?.artistName,
          attributes.artistName,
        )
      : undefined;
  const uniqueArtists = new Map<string, MusicEntityRef>();
  for (const ref of artistRefs) {
    const key = `${ref.source}:${ref.id}`;
    const name =
      ref.name ?? nameFromIncluded(ref, included) ?? fallbackArtistName;
    const named = name ? { ...ref, name } : ref;
    const existing = uniqueArtists.get(key);
    if (!existing || (!existing.name && named.name))
      uniqueArtists.set(key, named);
  }
  const normalizedArtists = [...uniqueArtists.values()];
  return {
    ...(albumRef ? { albumRef } : {}),
    ...(normalizedArtists.length
      ? {
          artistRefs: normalizedArtists,
        }
      : {}),
  };
}

function firstResourceId(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = firstResourceId(item);
      if (id) return id;
    }
    return undefined;
  }
  return stringValue(asRecord(value)?.id);
}

function relationshipTotal(
  resource: AppleMusicResource,
  name: string,
): number | undefined {
  const relationship = asRecord(relationshipsOf(resource)[name]);
  const meta = asRecord(relationship?.meta);
  return positiveNumber(meta?.total);
}

function validArtworkUrl(value: string): boolean {
  // An unfilled template placeholder would load as a broken image.
  if (/[{}]/u.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

// "20261030T210828Z", the AWS signature date format.
const AMZ_DATE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u;

/**
 * True when `url` is a signed link past its expiry. Apple serves uploaded
 * playlist covers from such links (`X-Amz-Date` plus `X-Amz-Expires`
 * seconds, 24 hours), so a saved copy goes dead. Other links never expire.
 */
export function artworkLinkExpired(url: string, now = Date.now()): boolean {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return false;
  }
  const date = AMZ_DATE.exec(params.get("X-Amz-Date") ?? "");
  const lifetime = Number(params.get("X-Amz-Expires"));
  if (!date || !Number.isFinite(lifetime)) return false;
  const [, year, month, day, hour, minute, second] = date.map(Number);
  const signedAt = Date.UTC(year!, month! - 1, day, hour, minute, second);
  return now >= signedAt + lifetime * 1000;
}

/** Fixed sizes for Apple artwork requests so the WebView HTTP cache hits. */
export const ARTWORK_BUCKETS = [96, 300, 640] as const;
/** Blurred backdrops never show detail, so they take the smallest request. */
export const ARTWORK_BACKDROP_BUCKET = 64;

/** Smallest bucket that covers the rendered CSS size at the given DPR. */
export function artworkBucketFor(
  cssPixels: number,
  devicePixelRatio = 1,
): number {
  const needed = cssPixels * devicePixelRatio;
  if (!Number.isFinite(needed) || needed <= 0) return 300;
  return ARTWORK_BUCKETS.find((bucket) => bucket >= needed) ?? 640;
}

// Baked Apple URLs end in "NNNxNNN" plus an optional crop and quality suffix,
// e.g. "/300x300bb.jpg" or "/600x600bb-60.jpg".
const BAKED_ARTWORK_DIMENSION =
  /\/\d+x\d+(?=(?:bb|cc|sr)?(?:-\d+)?\.[a-z0-9]+$)/iu;

export function normalizeArtworkUrl(url: string, size: number): string {
  const dimension = Number.isFinite(size) && size > 0 ? Math.round(size) : 300;
  const source = typeof url === "string" ? url : "";
  // Editorial and playlist art also template the crop ({c}) and format
  // ({f}); "bb" keeps the whole image inside the box.
  const filled = source
    .replace(/\{w\}/gu, String(dimension))
    .replace(/\{h\}/gu, String(dimension))
    .replace(/\{c\}/gu, "bb")
    .replace(/\{f\}/gu, "jpg");
  // Persisted rows hold URLs baked at an older size, so rewrite Apple's
  // dimension in place. Only the path is touched; query and hash pass through.
  const queryAt = filled.search(/[?#]/u);
  const base = queryAt < 0 ? filled : filled.slice(0, queryAt);
  const rest = queryAt < 0 ? "" : filled.slice(queryAt);
  if (!isAppleArtworkHost(base)) return filled;
  return `${base.replace(BAKED_ARTWORK_DIMENSION, `/${dimension}x${dimension}`)}${rest}`;
}

function isAppleArtworkHost(value: string): boolean {
  try {
    return new URL(value).hostname.endsWith(".mzstatic.com");
  } catch {
    return false;
  }
}

/** Apple's `bgColor` is exactly six hex digits with no leading '#'. */
const ARTWORK_BG_COLOR = /^[0-9a-f]{6}$/iu;

export function artworkFromUnknown(
  value: unknown,
  size = 300,
): Artwork | undefined {
  const artwork = asRecord(value);
  const rawUrl = stringValue(artwork?.url);
  if (!rawUrl) return undefined;
  const url = normalizeArtworkUrl(rawUrl, size);
  if (!validArtworkUrl(url)) return undefined;
  const bgColor = stringValue(artwork?.bgColor);
  return {
    url,
    width: Number.isFinite(size) && size > 0 ? Math.round(size) : 300,
    height: Number.isFinite(size) && size > 0 ? Math.round(size) : 300,
    // Anything but six hex digits is dropped, so the tint falls back to none.
    ...(bgColor && ARTWORK_BG_COLOR.test(bgColor)
      ? { bgColor: bgColor.toLowerCase() }
      : {}),
  };
}

export function normalizeArtwork(
  item: MusicKit.MediaItem,
  size = 300,
): Artwork | undefined {
  const record = asRecord(item);
  return (
    artworkFromUnknown(record?.artwork, size) ??
    artworkFromUnknown(
      record?.artworkURL ? { url: record.artworkURL } : undefined,
      size,
    )
  );
}

function catalogDurationMs(item: MusicKit.MediaItem): number | undefined {
  const record = asRecord(item);
  const attributes = asRecord(record?.attributes);
  const fromAttributes = positiveNumber(attributes?.durationInMillis);
  if (fromAttributes !== undefined && fromAttributes > 0) {
    return fromAttributes;
  }
  const playbackDuration = positiveNumber(record?.playbackDuration);
  if (playbackDuration !== undefined && playbackDuration > 0) {
    return playbackDuration * 1000;
  }
  return undefined;
}

export function normalizeTrack(item: MusicKit.MediaItem): Track {
  const record = asRecord(item);
  const attributes = asRecord(record?.attributes);
  const id = stringValue(record?.id) ?? "";
  const title =
    stringValue(record?.title, record?.name, attributes?.name) ??
    "Unknown Title";
  const artistName =
    stringValue(record?.artistName, attributes?.artistName) ?? "Unknown Artist";
  const albumName = stringValue(record?.albumName, attributes?.albumName);
  const type = stringValue(record?.type, attributes?.type) as
    MusicResourceType | undefined;
  const playParams =
    asRecord(record?.playParams) ?? asRecord(attributes?.playParams);
  const contentRating = stringValue(
    record?.contentRating,
    attributes?.contentRating,
  )?.toLowerCase();
  // Same rule as live-metadata's isLiveMediaItem; absent unless it applies.
  const isLive = attributes?.isLive === true || /station/iu.test(type ?? "");
  return {
    id,
    title,
    artistName,
    albumTitle: albumName,
    ...normalizeTrackNavigation(item),
    artwork: normalizeArtwork(item),
    durationMs: catalogDurationMs(item),
    ...(type ? { resourceType: type } : {}),
    ...(isLive ? { isLive: true } : {}),
    ...(stringValue(playParams?.catalogId)
      ? { catalogId: stringValue(playParams?.catalogId) }
      : {}),
    ...(contentRating === "explicit"
      ? { explicit: true }
      : contentRating === "clean"
        ? { explicit: false }
        : {}),
  };
}

/**
 * Apple leaves out `playParams` when a catalog song cannot be streamed, e.g.
 * removed from Apple Music or unavailable in the storefront. Library items
 * without them are left playable; MusicKit decides at queue time.
 */
function streamable(
  attributes: Record<string, unknown>,
  type: MusicResourceType | undefined,
): boolean {
  if (typeof attributes.playable === "boolean") return attributes.playable;
  if (asRecord(attributes.playParams)) return true;
  return type !== "songs" && type !== "music-videos";
}

/** Apple's `attributes.url` page link. `href` is an API path (/v1/...), not one. */
function catalogUrlOf(attributes: UnknownRecord): string | undefined {
  return stringValue(attributes.url);
}

/** A library resource has no page link; its included catalog twin does. */
function linkedCatalogUrlOf(resource: AppleMusicResource): string | undefined {
  const twin = asRecord(
    relationValues(relationshipData(resource, "catalog"))[0],
  );
  return catalogUrlOf(asRecord(twin?.attributes) ?? {});
}

function normalizeResourceTrack(
  resource: AppleMusicResource,
  type: MusicResourceType,
): Track | undefined {
  const id = resourceId(resource);
  if (!id) return undefined;
  const attributes = attributesOf(resource);
  const playParams = asRecord(attributes.playParams);
  const durationInMillis = positiveNumber(attributes.durationInMillis);
  const durationMs =
    durationInMillis !== undefined && durationInMillis > 0
      ? durationInMillis
      : undefined;
  const track: Track = {
    id,
    title: stringValue(attributes.name) ?? "Unknown Title",
    artistName: stringValue(attributes.artistName) ?? "Unknown Artist",
    albumTitle: stringValue(attributes.albumName),
    ...normalizeTrackNavigation(resource),
    artwork: artworkFromUnknown(attributes.artwork),
    durationMs,
    resourceType: type,
    playable: streamable(attributes, type),
    addable:
      type === "songs" ||
      type === "library-songs" ||
      type === "music-videos" ||
      type === "library-music-videos",
  };
  const contentRating = stringValue(attributes.contentRating)?.toLowerCase();
  if (contentRating === "explicit") track.explicit = true;
  if (contentRating === "clean") track.explicit = false;
  const dateAdded = dateAddedOf(attributes.dateAdded);
  if (dateAdded) track.dateAdded = dateAdded;
  const discNumber = positiveInteger(attributes.discNumber);
  if (discNumber) track.discNumber = discNumber;
  const trackNumber = positiveInteger(attributes.trackNumber);
  if (trackNumber) track.trackNumber = trackNumber;
  const catalogId =
    stringValue(playParams?.catalogId) ??
    firstResourceId(relationshipData(resource, "catalog"));
  if (catalogId) track.catalogId = catalogId;
  const catalogUrl = catalogUrlOf(attributes) ?? linkedCatalogUrlOf(resource);
  if (catalogUrl) track.catalogUrl = catalogUrl;
  return track;
}

export function normalizeArtistResource(
  resource: AppleMusicResource,
): Artist | undefined {
  const id = resourceId(resource);
  if (!id) return undefined;
  const attributes = attributesOf(resource);
  const artist: Artist = {
    id,
    name:
      stringValue(attributes.name) ??
      stringValue(attributes.artistName) ??
      "Unknown Artist",
    artwork:
      artworkFromUnknown(attributes.artwork) ?? catalogArtistArtwork(resource),
    resourceType: resourceType(resource) ?? "artists",
  };
  const albumCount =
    positiveNumber(attributes.albumCount) ??
    relationshipTotal(resource, "albums");
  if (albumCount !== undefined) artist.albumCount = albumCount;
  const catalogId = firstResourceId(relationshipData(resource, "catalog"));
  if (catalogId) artist.catalogId = catalogId;
  const catalogUrl = catalogUrlOf(attributes) ?? linkedCatalogUrlOf(resource);
  if (catalogUrl) artist.catalogUrl = catalogUrl;
  // Present only when the request asked for `extend=editorialNotes,...`.
  const editorialNotes = editorialText(attributes.editorialNotes);
  if (editorialNotes) artist.editorialNotes = editorialNotes;
  const editorialBanner = editorialBannerOf(attributes.editorialArtwork);
  if (editorialBanner) artist.editorialBanner = editorialBanner;
  return artist;
}

/** A library artist has no artwork of its own; `include=catalog` carries its catalog twin's. */
function catalogArtistArtwork(
  resource: AppleMusicResource,
): Artwork | undefined {
  const catalog = asRecord(
    relationValues(relationshipData(resource, "catalog"))[0],
  );
  return artworkFromUnknown(asRecord(catalog?.attributes)?.artwork);
}

/** Wide enough for a full-width artist banner on a high-DPI screen. */
const ARTIST_BANNER_SIZE = 1280;

/** Apple's banner for an artist page: `bannerUber`, else `storeFlowcase`. */
function editorialBannerOf(value: unknown): Artwork | undefined {
  const artwork = asRecord(value);
  return (
    artworkFromUnknown(artwork?.bannerUber, ARTIST_BANNER_SIZE) ??
    artworkFromUnknown(artwork?.storeFlowcase, ARTIST_BANNER_SIZE)
  );
}

/** One `views.<name>` block of a catalog resource: its entries and next page. */
export interface AppleViewBlock {
  data: unknown[];
  next?: string;
}

/**
 * The `views.<name>` block Apple returns beside a resource's own attributes,
 * or undefined when the view is missing (not requested, or left out).
 */
export function viewBlockOf(
  resource: unknown,
  name: string,
): AppleViewBlock | undefined {
  const block = asRecord(asRecord(asRecord(resource)?.views)?.[name]);
  if (!block) return undefined;
  return {
    data: Array.isArray(block.data) ? block.data : [],
    next: stringValue(block.next),
  };
}

/** For menus, which know only an album's ID. */
const unplayableAlbumIds = new Set<string>();

export function isUnplayableAlbum(id: string): boolean {
  return unplayableAlbumIds.has(id);
}

/**
 * Apple sends a catalog album without `playParams` when none of it can play.
 * A library album or a bare reference says nothing, so it stays unknown.
 */
function albumPlayable(
  resource: AppleMusicResource,
  attributes: UnknownRecord,
): boolean | undefined {
  if (typeof attributes.playable === "boolean") return attributes.playable;
  if (asRecord(attributes.playParams)) return true;
  return resourceType(resource) === "albums" &&
    asRecord(resource.attributes) !== undefined
    ? false
    : undefined;
}

export function normalizeAlbumResource(
  resource: AppleMusicResource,
): Album | undefined {
  const id = resourceId(resource);
  if (!id) return undefined;
  const attributes = attributesOf(resource);
  const album: Album = {
    id,
    title: stringValue(attributes.name) ?? "Unknown Album",
    artistName: stringValue(attributes.artistName) ?? "Unknown Artist",
    artwork: artworkFromUnknown(attributes.artwork),
    resourceType: resourceType(resource) ?? "albums",
    source: resourceSource(resourceType(resource) ?? "albums"),
  };
  const trackCount =
    positiveNumber(attributes.trackCount) ??
    relationshipTotal(resource, "tracks");
  if (trackCount !== undefined) album.trackCount = trackCount;
  const releaseDate = stringValue(attributes.releaseDate);
  if (releaseDate && /^\d{4}/u.test(releaseDate)) {
    album.releaseDate = releaseDate;
  }
  const dateAdded = dateAddedOf(attributes.dateAdded);
  if (dateAdded) album.dateAdded = dateAdded;
  const contentRating = stringValue(attributes.contentRating)?.toLowerCase();
  if (contentRating === "explicit") album.explicit = true;
  if (contentRating === "clean") album.explicit = false;
  const playable = albumPlayable(resource, attributes);
  if (playable !== undefined) album.playable = playable;
  if (playable === false) unplayableAlbumIds.add(id);
  else unplayableAlbumIds.delete(id);
  const artistRefs = relationRefs(
    resource,
    "artists",
    resourceSource(resourceType(resource) ?? "albums"),
    [],
  );
  if (artistRefs.length) album.artistRefs = artistRefs;
  const catalogId = firstResourceId(relationshipData(resource, "catalog"));
  if (catalogId) album.catalogId = catalogId;
  const catalogUrl = catalogUrlOf(attributes) ?? linkedCatalogUrlOf(resource);
  if (catalogUrl) album.catalogUrl = catalogUrl;
  const editorialNotes = editorialText(attributes.editorialNotes);
  if (editorialNotes) album.editorialNotes = editorialNotes;
  const recordLabel = stringValue(attributes.recordLabel);
  if (recordLabel) album.recordLabel = recordLabel;
  const copyright = stringValue(attributes.copyright);
  if (copyright) album.copyright = copyright;
  const genreNames = stringList(attributes.genreNames);
  if (genreNames.length) album.genreNames = genreNames;
  if (typeof attributes.isSingle === "boolean")
    album.isSingle = attributes.isSingle;
  if (typeof attributes.isCompilation === "boolean")
    album.isCompilation = attributes.isCompilation;
  return album;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  gt: ">",
  hellip: "…",
  ldquo: "“",
  lsquo: "‘",
  lt: "<",
  mdash: "—",
  nbsp: " ",
  ndash: "–",
  quot: '"',
  rdquo: "”",
  rsquo: "’",
};

/**
 * Plain text from Apple's limited HTML (`<br>`, `<i>`, `<b>`, ...): line breaks
 * are kept, tags are dropped, and common entities are decoded. The result is
 * only ever rendered as text, never as HTML.
 */
export function plainTextFromHtml(value: string): string {
  const withBreaks = value
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<\/(?:p|div|li|h[1-6])\s*>/giu, "\n");
  const stripped = withBreaks.replace(/<\/?[a-z][^>]*>/giu, "");
  // One pass, so an entity that decodes to "&" is not decoded again.
  const decoded = stripped.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/giu,
    (match: string, entity: string) => {
      if (entity.startsWith("#")) {
        const hex = /^#x/iu.test(entity);
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return NAMED_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );
  return decoded
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/** Apple's `{ short, standard }` notes, or a plain string, as plain text. */
export function editorialText(value: unknown): string | undefined {
  const record = asRecord(value);
  const raw =
    typeof value === "string"
      ? stringValue(value)
      : (stringValue(record?.standard) ?? stringValue(record?.short));
  if (!raw) return undefined;
  return plainTextFromHtml(raw) || undefined;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => stringValue(item))
    .filter((item): item is string => Boolean(item));
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

/** The curator a catalog playlist's relationship names, when there is one. */
export function normalizePlaylistCurator(
  resource: AppleMusicResource,
): PlaylistCurator | undefined {
  const entries = [
    ...relationValues(relationshipData(resource, "curator")),
    ...relationValues(relationshipData(resource, "curators")),
  ];
  for (const entry of entries) {
    const record = asRecord(entry);
    const id = stringValue(record?.id);
    if (!id) continue;
    const type = stringValue(record?.type);
    return {
      id,
      kind:
        type === "apple-curators"
          ? "apple"
          : type === "activities"
            ? "activity"
            : "curator",
    };
  }
  return undefined;
}

export function normalizePlaylistResource(
  resource: AppleMusicResource,
): Playlist | undefined {
  const id = resourceId(resource);
  if (!id) return undefined;
  const attributes = attributesOf(resource);
  const playlist: Playlist = {
    id,
    name: stringValue(attributes.name) ?? "Untitled Playlist",
    artwork: artworkFromUnknown(attributes.artwork),
    resourceType: resourceType(resource) ?? "playlists",
    source: resourceSource(resourceType(resource) ?? "playlists"),
  };
  const description = editorialText(attributes.description);
  if (description) playlist.description = description;
  const curatorName = stringValue(attributes.curatorName);
  if (curatorName) playlist.curatorName = curatorName;
  const curator = normalizePlaylistCurator(resource);
  if (curator) playlist.curator = curator;
  const trackCount =
    positiveNumber(attributes.trackCount) ??
    relationshipTotal(resource, "tracks");
  if (trackCount !== undefined) playlist.trackCount = trackCount;
  if (typeof attributes.canEdit === "boolean")
    playlist.canEdit = attributes.canEdit;
  if (typeof attributes.canDelete === "boolean") {
    playlist.canDelete = attributes.canDelete;
  }
  if (typeof attributes.isPublic === "boolean")
    playlist.isPublic = attributes.isPublic;
  const dateAdded = dateAddedOf(attributes.dateAdded);
  if (dateAdded) playlist.dateAdded = dateAdded;
  const catalogUrl = catalogUrlOf(attributes);
  if (catalogUrl) playlist.catalogUrl = catalogUrl;
  return playlist;
}

export function normalizePlaylistFolderResource(
  resource: AppleMusicResource,
): PlaylistFolder | undefined {
  const id = resourceId(resource);
  if (!id) return undefined;
  const attributes = attributesOf(resource);
  const folder: PlaylistFolder = {
    id,
    name: stringValue(attributes.name) ?? "Untitled Folder",
    resourceType: resourceType(resource) ?? "library-playlist-folders",
  };
  const parentId = firstResourceId(relationshipData(resource, "parent"));
  if (parentId) folder.parentId = parentId;
  if (typeof attributes.canEdit === "boolean")
    folder.canEdit = attributes.canEdit;
  return folder;
}

export function normalizeLibraryItemResource(
  resource: AppleMusicResource,
): LibraryItem | undefined {
  const type = resourceType(resource);
  switch (type) {
    case "songs":
    case "library-songs":
    case "music-videos":
    case "library-music-videos":
      return normalizeResourceTrack(resource, type);
    case "albums":
    case "library-albums":
      return normalizeAlbumResource(resource);
    case "artists":
    case "library-artists":
      return normalizeArtistResource(resource);
    case "playlists":
    case "library-playlists":
      return normalizePlaylistResource(resource);
    case "playlist-folders":
    case "library-playlist-folders":
      return normalizePlaylistFolderResource(resource);
    default:
      return undefined;
  }
}

/** Normalize a mixed Apple resource list and skip malformed/unknown entries. */
export function normalizeLibraryItems(resources: unknown[]): LibraryItem[] {
  const items: LibraryItem[] = [];
  for (const value of resources) {
    const resource = asRecord(value) as AppleMusicResource | undefined;
    if (!resource) continue;
    const item = normalizeLibraryItemResource(resource);
    if (item) items.push(item);
  }
  return items;
}

export function normalizeMusicResourceRef(
  value: unknown,
): MusicResourceRef | undefined {
  const record = asRecord(value);
  const id = stringValue(record?.id);
  const type = stringValue(record?.type);
  if (!id || !type) return undefined;
  if (
    type !== "songs" &&
    type !== "library-songs" &&
    type !== "music-videos" &&
    type !== "library-music-videos"
  ) {
    return undefined;
  }
  return { id, type: type as PlaylistTrackResourceType };
}

export function normalizeTrackResource(
  resource: AppleMusicResource,
): Track | undefined {
  const type = resourceType(resource);
  if (
    type !== "songs" &&
    type !== "library-songs" &&
    type !== "music-videos" &&
    type !== "library-music-videos"
  ) {
    return undefined;
  }
  return normalizeResourceTrack(resource, type);
}

/** One string field of Apple's response as plain text, or undefined. */
function plainField(value: unknown): string | undefined {
  const text = stringValue(value);
  if (!text) return undefined;
  return plainTextFromHtml(text) || undefined;
}

/**
 * Get Info fields for a catalog song. `album` is the song's album, read with
 * `include=record-labels`; it supplies the copyright, label, and label ID.
 */
export function normalizeSongInfo(
  song: AppleMusicResource,
  album?: AppleMusicResource,
): SongInfo | undefined {
  const id = resourceId(song);
  if (!id) return undefined;
  const attributes = attributesOf(song);
  const albumAttributes = album ? attributesOf(album) : {};
  const info: SongInfo = {
    id,
    title: plainField(attributes.name) ?? "Unknown Title",
    artistName: plainField(attributes.artistName) ?? "Unknown Artist",
    genreNames: stringList(attributes.genreNames)
      .map((name) => plainTextFromHtml(name))
      .filter((name) => name !== ""),
  };
  const albumTitle = plainField(attributes.albumName);
  if (albumTitle) info.albumTitle = albumTitle;
  const composerName = plainField(attributes.composerName);
  if (composerName) info.composerName = composerName;
  const isrc = plainField(attributes.isrc);
  if (isrc) info.isrc = isrc;
  const durationMs = positiveNumber(attributes.durationInMillis);
  if (durationMs !== undefined && durationMs > 0) info.durationMs = durationMs;
  const discNumber = positiveInteger(attributes.discNumber);
  if (discNumber) info.discNumber = discNumber;
  const trackNumber = positiveInteger(attributes.trackNumber);
  if (trackNumber) info.trackNumber = trackNumber;
  const releaseDate = stringValue(attributes.releaseDate);
  if (releaseDate && /^\d{4}/u.test(releaseDate)) {
    info.releaseDate = releaseDate;
  }
  const contentRating = stringValue(attributes.contentRating)?.toLowerCase();
  if (contentRating === "explicit" || contentRating === "clean") {
    info.contentRating = contentRating;
  }
  const copyright = plainField(albumAttributes.copyright);
  if (copyright) info.copyright = copyright;
  const recordLabel = plainField(albumAttributes.recordLabel);
  if (recordLabel) info.recordLabel = recordLabel;
  if (album) {
    const recordLabelId = firstResourceId(
      relationshipData(album, "record-labels"),
    );
    if (recordLabelId) info.recordLabelId = recordLabelId;
  }
  return info;
}
