import type {
  Album,
  Artist,
  Playlist,
  Station,
  Track,
} from "../domain/music.ts";
import { idSource } from "../domain/music.ts";
import { httpStatusOf, mapErrorToCode } from "./errors.ts";
import { asRecord, dataArray, resultsOf } from "./response.ts";
import {
  normalizeAlbumResource,
  normalizeArtistResource,
  normalizePlaylistResource,
  artworkFromUnknown,
  normalizeTrackResource,
  plainTextFromHtml,
  type AppleMusicResource,
} from "./normalize.ts";

export interface SearchResourceGroups {
  songs: Track[];
  albums: Album[];
  artists: Artist[];
  playlists: Playlist[];
}

function resourceData(raw: unknown, type: string): AppleMusicResource[] {
  if (Array.isArray(raw)) return raw as AppleMusicResource[];
  const results = resultsOf(raw);
  const typed = asRecord(results?.[type]);
  const data = typed?.data;
  if (Array.isArray(data)) return data as AppleMusicResource[];
  const typedEntries = results?.[type];
  if (Array.isArray(typedEntries)) {
    const chartData: AppleMusicResource[] = [];
    for (const entry of typedEntries) {
      const record = asRecord(entry);
      if (Array.isArray(record?.data)) {
        chartData.push(...(record.data as AppleMusicResource[]));
      }
    }
    if (chartData.length > 0) return chartData;
    const resources = typedEntries.filter(
      (entry): entry is AppleMusicResource =>
        typeof asRecord(entry)?.id === "string",
    );
    if (resources.length > 0) return resources;
    return [];
  }
  if (Array.isArray(results?.data)) return results.data as AppleMusicResource[];
  return dataArray(raw) as AppleMusicResource[];
}

function normalizeResourceList<T>(
  values: AppleMusicResource[],
  normalize: (value: AppleMusicResource) => T | undefined,
): T[] {
  return values
    .map(normalize)
    .filter((value): value is T => value !== undefined);
}

function normalizeSearchGroups(
  raw: unknown,
  prefix = "",
): SearchResourceGroups {
  const songs =
    prefix && resourceData(raw, `${prefix}songs`).length === 0
      ? resourceData(raw, "songs")
      : resourceData(raw, `${prefix}songs`);
  const albums =
    prefix && resourceData(raw, `${prefix}albums`).length === 0
      ? resourceData(raw, "albums")
      : resourceData(raw, `${prefix}albums`);
  const artists =
    prefix && resourceData(raw, `${prefix}artists`).length === 0
      ? resourceData(raw, "artists")
      : resourceData(raw, `${prefix}artists`);
  const playlists =
    prefix && resourceData(raw, `${prefix}playlists`).length === 0
      ? resourceData(raw, "playlists")
      : resourceData(raw, `${prefix}playlists`);
  return {
    songs: normalizeResourceList(songs, normalizeTrackResource),
    albums: normalizeResourceList(albums, normalizeAlbumResource),
    artists: normalizeResourceList(artists, normalizeArtistResource),
    playlists: normalizeResourceList(playlists, normalizePlaylistResource),
  };
}

function limitSearchGroups(
  groups: SearchResourceGroups,
  limit: number,
): SearchResourceGroups {
  return {
    songs: groups.songs.slice(0, limit),
    albums: groups.albums.slice(0, limit),
    artists: groups.artists.slice(0, limit),
    playlists: groups.playlists.slice(0, limit),
  };
}

export type MusicKitMusicRequest = (
  path: string,
  query?: Record<string, unknown>,
  options?: Record<string, unknown>,
) => Promise<unknown>;

/** The request options that let `signal` stop a read, when there is one. */
export function abortable(
  signal: AbortSignal | undefined,
): [] | [Record<string, unknown>] {
  return signal ? [{ fetchOptions: { signal } }] : [];
}

/** Backoff for HTTP 429 on reads; Retry-After wins, capped at 10 s. */
export const RATE_LIMIT_RETRY_DELAYS_MS = [1_000, 3_000] as const;
const MAX_RETRY_AFTER_MS = 10_000;
/** Pause before the one retry of a read that hit a 5xx or a lost connection. */
const TRANSIENT_RETRY_DELAY_MS = 500;
/** How long a failed language lookup is left alone. */
const LANGUAGE_RETRY_COOLDOWN_MS = 60_000;

export interface MusicRequestOptions {
  sleep?: (ms: number) => Promise<void>;
  /** Preferred UI languages, most preferred first. */
  languages?: () => readonly string[];
}

// MKError keeps the HTTP status and Response on `data`, and reports a 429
// as errorCode QUOTA_EXCEEDED; httpStatusOf reads all of these.
export function isRateLimited(error: unknown): boolean {
  if (httpStatusOf(error) === 429) return true;
  return mapErrorToCode(error) === "RATE_LIMITED";
}

export function retryAfterMs(error: unknown): number | undefined {
  const record = asRecord(error);
  const header = [record?.data, record?.response]
    .map(
      (value) =>
        asRecord(value)?.headers as
          { get?: (name: string) => string | null } | undefined,
    )
    .map((headers) => headers?.get?.("retry-after"))
    .find((value) => value !== undefined && value !== null);
  // An absent header must not read as Number(null) === 0.
  if (header === undefined || header === null) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
    : undefined;
}

/** A 5xx, or no answer at all; a refusal is never one of these. */
function isTransientFailure(error: unknown): boolean {
  const status = httpStatusOf(error);
  if (status !== undefined) return status >= 500;
  return mapErrorToCode(error) === "NETWORK";
}

const isOffline = (): boolean =>
  typeof navigator !== "undefined" && navigator.onLine === false;

/** Windows names Chinese by region; Apple's storefronts name the script. */
const CHINESE_SCRIPTS: Record<string, string> = {
  tw: "hant",
  hk: "hant",
  mo: "hant",
  cn: "hans",
  sg: "hans",
};

/**
 * Best supported tag for the user's languages, in their order of preference:
 * each one is tried exactly, then by base language, before the next.
 */
function pickLanguage(
  preferred: readonly string[],
  supported: readonly string[],
): string | undefined {
  const lower = supported.map((tag) => tag.toLowerCase());
  for (const language of preferred) {
    const wanted = language.toLowerCase();
    const exact = lower.indexOf(wanted);
    if (exact >= 0) return supported[exact];
    const [primary, ...rest] = wanted.split("-");
    const script =
      primary === "zh"
        ? (rest.find((part) => part === "hans" || part === "hant") ??
          CHINESE_SCRIPTS[rest[0] ?? ""])
        : undefined;
    const index = lower.findIndex((tag) => {
      const parts = tag.split("-");
      return (
        parts[0] === primary && (script === undefined || parts.includes(script))
      );
    });
    if (index >= 0) return supported[index];
  }
  return undefined;
}

/**
 * Reads that carry `l`: the catalog, and the user's recommendations, recently
 * played, heavy rotation and Replay. Library reads go without it, because
 * their names are cached. Writes never carry it.
 */
const isLocalizedPath = (path: string): boolean =>
  path.startsWith("/v1/catalog/") ||
  /^\/v1\/me\/(?:recommendations|recent|history\/heavy-rotation|music-summaries)(?:[/?]|$)/u.test(
    path,
  );

/** The signal of a request the caller may give up on. */
function abortSignalOf(
  requestOptions: Record<string, unknown> | undefined,
): AbortSignal | undefined {
  return asRecord(requestOptions?.fetchOptions)?.signal as
    AbortSignal | undefined;
}

/**
 * Wraps MusicKit's request function: rate-limited reads are retried with
 * bounded backoff, a read that failed with a 5xx or a lost connection is tried
 * once more, and localized reads carry `l` for the user's language when the
 * storefront supports it (otherwise Apple's default applies). A read whose
 * signal is aborted is not retried.
 */
export function createMusicRequest(
  instance: MusicKit.MusicKitInstance,
  options: MusicRequestOptions = {},
): MusicKitMusicRequest {
  // Looked up per call: MusicKit replaces its API object, and the user token
  // in its headers, on every sign-in and sign-out.
  const raw: MusicKitMusicRequest = (path, query, requestOptions) => {
    const music = rawMusicKitMusicRequest(instance);
    return requestOptions !== undefined
      ? music(path, query, requestOptions)
      : query !== undefined
        ? music(path, query)
        : music(path);
  };
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const languages =
    options.languages ??
    (() =>
      typeof navigator === "undefined"
        ? []
        : navigator.languages?.length
          ? navigator.languages
          : [navigator.language]);
  let storefrontLanguages: Promise<readonly string[]> | undefined;
  // The instance outlives sign-out; another account can have another storefront.
  let languageStorefront = "";
  let languageRetryAt = 0;

  const withRetry = async (
    path: string,
    query?: Record<string, unknown>,
    requestOptions?: Record<string, unknown>,
    rateLimitDelays: readonly number[] = RATE_LIMIT_RETRY_DELAYS_MS,
  ): Promise<unknown> => {
    const method = String(
      requestOptions?.method ??
        asRecord(requestOptions?.fetchOptions)?.method ??
        "GET",
    ).toUpperCase();
    const call = (): Promise<unknown> => raw(path, query, requestOptions);
    const signal = abortSignalOf(requestOptions);
    let rateLimited = 0;
    let retriedFailure = false;
    for (;;) {
      try {
        return await call();
      } catch (error) {
        // A write may already have been applied, so it is never sent again.
        if (method !== "GET" || signal?.aborted) throw error;
        if (isRateLimited(error)) {
          const delay = rateLimitDelays[rateLimited];
          if (delay === undefined) throw error;
          rateLimited += 1;
          await sleep(retryAfterMs(error) ?? delay);
        } else {
          if (retriedFailure || !isTransientFailure(error) || isOffline()) {
            throw error;
          }
          retriedFailure = true;
          await sleep(TRANSIENT_RETRY_DELAY_MS);
        }
        // Given up on during the pause.
        if (signal?.aborted) throw error;
      }
    }
  };

  const resolveLanguage = async (): Promise<string | undefined> => {
    const storefront = String(instance.storefrontId ?? "").trim();
    // Before sign-in there is no storefront yet; nothing is cached, so the
    // language is looked up once one exists.
    if (!storefront) return undefined;
    if (storefront !== languageStorefront) {
      languageStorefront = storefront;
      storefrontLanguages = undefined;
      languageRetryAt = 0;
    }
    // Asking again before every read would delay each one while Apple refuses.
    if (!storefrontLanguages && Date.now() < languageRetryAt) return undefined;
    // Only the storefront's tags are kept: the preferred languages can change
    // while the app runs.
    storefrontLanguages ??= (async () => {
      try {
        const resource = asRecord(
          dataArray(
            await withRetry(
              `/v1/storefronts/${encodeURIComponent(storefront)}`,
              undefined,
              undefined,
              [],
            ),
          )[0],
        );
        const supported = asRecord(resource?.attributes)?.supportedLanguageTags;
        return Array.isArray(supported)
          ? supported.filter((tag): tag is string => typeof tag === "string")
          : [];
      } catch {
        // An older account's failure must not forget a newer one's lookup.
        if (languageStorefront === storefront) {
          storefrontLanguages = undefined;
          languageRetryAt = Date.now() + LANGUAGE_RETRY_COOLDOWN_MS;
        }
        return [];
      }
    })();
    return pickLanguage(languages(), await storefrontLanguages);
  };

  const request: MusicKitMusicRequest = async (path, query, requestOptions) => {
    // Apple's next-page paths can already carry `l`; never send it twice.
    if (
      isLocalizedPath(path) &&
      (requestOptions?.method ?? "GET") === "GET" &&
      query?.l === undefined &&
      !/[?&]l=/u.test(path)
    ) {
      const tag = await resolveLanguage();
      if (tag)
        return withRetry(path, { ...(query ?? {}), l: tag }, requestOptions);
    }
    return withRetry(path, query, requestOptions);
  };

  return async (path, query, requestOptions) => {
    const guard = userTokenGuards.get(instance);
    const userPath = isUserPath(path);
    if (guard && userPath && guard.blocked()) {
      throw new Error(SESSION_EXPIRED_MESSAGE);
    }
    try {
      return await request(path, query, requestOptions);
    } catch (error) {
      // Given up on by the caller: not a refusal, nor a lost connection.
      if (abortSignalOf(requestOptions)?.aborted) throw error;
      if (guard && userPath) guard.onRejected(error, path);
      throw readableRefusal(error, userPath);
    }
  };
}

/**
 * The sentence for a status. mapErrorToCode reads words in messages, so each
 * one must keep its status's code: 404 "unavailable", 429 "too many requests",
 * and none of those words for a server error.
 */
function refusalMessage(
  status: number | undefined,
  userPath: boolean,
): string | undefined {
  if (status === 401 || status === 403) {
    return userPath
      ? "Apple Music didn't accept your sign-in. Sign in again from Settings."
      : "Apple Music refused the request. Try again later.";
  }
  if (status === 404) {
    return "Apple Music couldn't find this. It may have been removed or is unavailable.";
  }
  if (status === 429) {
    return "Apple Music is getting too many requests. Wait a minute and try again.";
  }
  if (status !== undefined && status >= 500) {
    return "Apple Music is having a problem right now. Try again later.";
  }
  if (status !== undefined && status >= 400) {
    return "Apple Music couldn't answer this request.";
  }
  return undefined;
}

/**
 * MusicKit reports a refused request as its bare status ("403"). The status
 * and reason stay on the error; only the message the views show is replaced.
 */
function readableRefusal(error: unknown, userPath: boolean): unknown {
  const message = refusalMessage(httpStatusOf(error), userPath);
  if (message === undefined) return error;
  if (!(error instanceof Error) || !/^\s*\d*\s*$/u.test(error.message)) {
    return error;
  }
  try {
    error.message = message;
  } catch {
    // A read-only message keeps the original text.
  }
  return error;
}

export const SESSION_EXPIRED_MESSAGE =
  "Your Apple Music sign-in expired. Sign in again to load your library.";

export interface UserTokenGuard {
  /** True while the sign-in is known expired; `/v1/me` calls then fail at once. */
  blocked(): boolean;
  /** A `/v1/me` request failed. The caller decides whether the token is dead. */
  onRejected(error: unknown, path: string): void;
}

const userTokenGuards = new WeakMap<object, UserTokenGuard>();

const isUserPath = (path: string): boolean => /^\/v1\/me(?:[/?]|$)/u.test(path);

export function setUserTokenGuard(
  instance: MusicKit.MusicKitInstance,
  guard: UserTokenGuard | undefined,
): void {
  if (guard) userTokenGuards.set(instance, guard);
  else userTokenGuards.delete(instance);
}

/** Cheapest user-scoped call; sent without the guard to test the token. */
export function probeUserToken(
  instance: MusicKit.MusicKitInstance,
): Promise<unknown> {
  return rawMusicKitMusicRequest(instance)("/v1/me/storefront");
}

const musicRequests = new WeakMap<object, MusicKitMusicRequest>();

export function resolveMusicKitMusicRequest(
  instance: MusicKit.MusicKitInstance,
): MusicKitMusicRequest {
  let request = musicRequests.get(instance);
  if (!request) {
    request = createMusicRequest(instance);
    musicRequests.set(instance, request);
  }
  return request;
}

function rawMusicKitMusicRequest(
  instance: MusicKit.MusicKitInstance,
): MusicKitMusicRequest {
  const api = instance.api as unknown;
  if (typeof api === "function") {
    return (api as MusicKitMusicRequest).bind(api);
  }
  if (api && typeof api === "object") {
    const record = api as Record<string, unknown>;
    if (typeof record.music === "function") {
      return (record.music as MusicKitMusicRequest).bind(record);
    }
    const v3 = record.v3;
    if (v3 && typeof v3 === "object") {
      const v3Record = v3 as Record<string, unknown>;
      if (typeof v3Record.music === "function") {
        return (v3Record.music as MusicKitMusicRequest).bind(v3Record);
      }
    }
  }
  throw new Error("Apple Music is not available right now.");
}

export function storefrontFromMeResponse(raw: unknown): string | null {
  // The envelope's `data` is the body, so the entries come from dataArray.
  const single = asRecord(raw)?.data;
  const listed = dataArray(raw);
  const entries = listed.length > 0 ? listed : single ? [single] : [];
  for (const entry of entries) {
    const record = asRecord(entry);
    const id = record?.id;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  return null;
}

/**
 * Fallback lookups by instance. An entry is valid only for the user token it
 * was made with, so sign-out or a different account never reuses it.
 */
const storefrontFallbacks = new WeakMap<
  object,
  { userToken: string; storefront: Promise<string> }
>();

async function fetchStorefrontFromMe(
  instance: MusicKit.MusicKitInstance,
): Promise<string> {
  const request = resolveMusicKitMusicRequest(instance);
  const fromMe = storefrontFromMeResponse(await request("/v1/me/storefront"));
  if (fromMe) return fromMe;
  throw new Error(
    "Apple Music couldn't tell your account's country. Sign in and try again.",
  );
}

export async function resolveStorefront(
  instance: MusicKit.MusicKitInstance,
): Promise<string> {
  const existing = String(instance.storefrontId ?? "").trim();
  if (existing) return existing;
  const userToken = String(instance.musicUserToken ?? "");
  let cached = storefrontFallbacks.get(instance);
  if (cached?.userToken !== userToken) {
    const lookup = fetchStorefrontFromMe(instance);
    cached = { userToken, storefront: lookup };
    storefrontFallbacks.set(instance, cached);
    // A failed lookup is not kept, so the next call asks Apple again.
    void lookup.catch(() => {
      if (storefrontFallbacks.get(instance)?.storefront === lookup) {
        storefrontFallbacks.delete(instance);
      }
    });
  }
  return cached.storefront;
}

/** Apple accepts 1 to 25 search results per type; anything else is a 400. */
export function searchLimit(
  requested: number | undefined,
  fallback: number,
): number {
  const value = requested ?? fallback;
  return Number.isFinite(value)
    ? Math.min(25, Math.max(1, Math.floor(value)))
    : fallback;
}

/**
 * Never called. `ControllerDependencies` in app/controller.ts still names this
 * type; delete both together.
 */
export function searchCatalogSongs(
  _instance: MusicKit.MusicKitInstance,
  _term: string,
  _options: { limit?: number } = {},
): Promise<Track[]> {
  return Promise.resolve([]);
}

export interface CleanTrackResolution {
  tracks: Track[];
  originalIndices: number[];
  skipped: Track[];
  lookupFailures: number;
}

function catalogIdOf(track: Track): string | undefined {
  return [track.catalogId, track.id].find(
    (id): id is string => id !== undefined && idSource(id) === "catalog",
  );
}

function resourcesById(raw: unknown): Map<string, AppleMusicResource> {
  const resources = new Map<string, AppleMusicResource>();
  for (const value of dataArray(raw)) {
    const record = asRecord(value);
    if (typeof record?.id === "string" && record.id) {
      resources.set(record.id, value as AppleMusicResource);
    }
  }
  return resources;
}

function cleanRatedTrack(
  track: Track,
  resource: AppleMusicResource,
): Track | undefined {
  const normalized = normalizeTrackResource(resource);
  if (normalized?.explicit !== false) return undefined;
  return {
    ...track,
    ...(normalized.title !== "Unknown Title"
      ? { title: normalized.title }
      : {}),
    ...(normalized.artistName !== "Unknown Artist"
      ? { artistName: normalized.artistName }
      : {}),
    ...(normalized.albumTitle ? { albumTitle: normalized.albumTitle } : {}),
    ...(normalized.artwork ? { artwork: normalized.artwork } : {}),
    ...(normalized.durationMs ? { durationMs: normalized.durationMs } : {}),
    ...(normalized.resourceType
      ? { resourceType: normalized.resourceType }
      : {}),
    catalogId: normalized.id,
    explicit: false,
  };
}

/** Most ids Apple takes in one songs lookup. */
const CLEAN_LOOKUP_BATCH_IDS = 300;
/**
 * Most characters of joined ids in one lookup, to bound the URL. 300 ids of
 * ten digits are 3,299 characters, or 3,897 with each comma sent as %2C, so
 * only longer ids split a batch early.
 */
const CLEAN_LOOKUP_ID_CHARS = 4_000;
/** Lookups sent at a time. */
const CLEAN_LOOKUP_CONCURRENCY = 3;

function cleanLookupBatches(ids: readonly string[]): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let chars = 0;
  for (const id of ids) {
    // Three more for the comma, as it is when encoded.
    const size = id.length + 3;
    if (
      batch.length >= CLEAN_LOOKUP_BATCH_IDS ||
      (batch.length > 0 && chars + size > CLEAN_LOOKUP_ID_CHARS)
    ) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(id);
    chars += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/**
 * Resolves tracks for Clean playback. Known clean tracks pass through; every
 * other track needs an exact catalog `clean` rating. Explicit tracks are
 * skipped; an equivalent is a different recording and is never selected
 * without the user asking for it.
 */
export async function resolveCleanTracks(
  instance: MusicKit.MusicKitInstance | null | undefined,
  tracks: readonly Track[],
): Promise<CleanTrackResolution> {
  const resolved = new Map<number, Track>();
  const skipped = new Set<number>();
  const unknownIds = new Map<string, number[]>();
  let lookupFailures = 0;

  tracks.forEach((track, index) => {
    if (track.explicit === false) {
      resolved.set(index, track);
      return;
    }
    if (track.explicit === true) {
      skipped.add(index);
      return;
    }
    const id = catalogIdOf(track);
    if (!id) {
      skipped.add(index);
      return;
    }
    const positions = unknownIds.get(id);
    if (positions) positions.push(index);
    else unknownIds.set(id, [index]);
  });

  if (unknownIds.size > 0) {
    let request: MusicKitMusicRequest | undefined;
    try {
      if (instance) request = resolveMusicKitMusicRequest(instance);
    } catch {
      request = undefined;
    }
    const storefront =
      instance && request
        ? await resolveStorefront(instance).catch(() => undefined)
        : undefined;
    if (!storefront || !instance || !request) {
      lookupFailures += unknownIds.size;
      for (const positions of unknownIds.values()) {
        positions.forEach((index) => skipped.add(index));
      }
    } else {
      const base = `/v1/catalog/${encodeURIComponent(storefront)}/songs`;
      const originalResources = new Map<string, AppleMusicResource>();
      const batches = cleanLookupBatches([...unknownIds.keys()]);
      const lookup = request;
      let nextBatch = 0;
      const lookUpBatches = async (): Promise<void> => {
        for (
          let batch = batches[nextBatch++];
          batch;
          batch = batches[nextBatch++]
        ) {
          try {
            const resources = resourcesById(
              await lookup(base, { ids: batch.join(",") }),
            );
            for (const [id, resource] of resources) {
              originalResources.set(id, resource);
            }
          } catch {
            // Missing resources below count each song whose rating could not
            // be obtained; a failed batch does not add another failure count.
          }
        }
      };
      await Promise.all(
        Array.from(
          { length: Math.min(CLEAN_LOOKUP_CONCURRENCY, batches.length) },
          lookUpBatches,
        ),
      );

      for (const [id, positions] of unknownIds) {
        const resource = originalResources.get(id);
        const normalized = resource
          ? normalizeTrackResource(resource)
          : undefined;
        if (resource && normalized?.explicit === false) {
          for (const index of positions) {
            const track = tracks[index];
            const clean = track ? cleanRatedTrack(track, resource) : undefined;
            if (clean) resolved.set(index, clean);
            else skipped.add(index);
          }
        } else {
          if (!resource || !normalized) lookupFailures += 1;
          positions.forEach((index) => skipped.add(index));
        }
      }
    }
  }

  const resultTracks: Track[] = [];
  const originalIndices: number[] = [];
  const resultSkipped: Track[] = [];
  tracks.forEach((track, index) => {
    const clean = resolved.get(index);
    if (!clean || skipped.has(index)) {
      resultSkipped.push(track);
      return;
    }
    resultTracks.push(clean);
    originalIndices.push(index);
  });
  return {
    tracks: resultTracks,
    originalIndices,
    skipped: resultSkipped,
    lookupFailures,
  };
}

/** Search in the user's own library. */
export async function searchMusicResources(
  instance: MusicKit.MusicKitInstance,
  term: string,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<SearchResourceGroups> {
  const trimmed = term.trim();
  if (!trimmed) {
    return { songs: [], albums: [], artists: [], playlists: [] };
  }
  const limit = searchLimit(options.limit, 10);
  const raw = await resolveMusicKitMusicRequest(instance)(
    "/v1/me/library/search",
    {
      term: trimmed,
      types: "library-songs,library-albums,library-artists,library-playlists",
      limit,
    },
    ...abortable(options.signal),
  );
  return limitSearchGroups(normalizeSearchGroups(raw, "library-"), limit);
}

function stationUrl(resource: AppleMusicResource): string | undefined {
  const record = asRecord(resource);
  const attributes = asRecord(record?.attributes);
  const playParams = asRecord(attributes?.playParams);
  const candidate = [
    attributes?.url,
    attributes?.stationUrl,
    playParams?.url,
  ].find(
    (value): value is string =>
      typeof value === "string" && value.trim().length > 0,
  );
  return candidate?.trim();
}

/**
 * Apple's station text on one line: the short note, else the tagline, else the
 * long one. `description` is read last; Apple does not document it.
 */
function stationText(
  attributes: Record<string, unknown> | undefined,
): string | undefined {
  const notes = asRecord(attributes?.editorialNotes);
  for (const value of [notes?.short, notes?.tagline, notes?.standard]) {
    if (typeof value !== "string") continue;
    const text = plainTextFromHtml(value).replace(/\s+/gu, " ").trim();
    if (text) return text;
  }
  return typeof attributes?.description === "string"
    ? attributes.description
    : undefined;
}

/**
 * Another broadcaster's station. MusicKit plays these only with a feature
 * Arlet does not turn on, and the content policy would block the stream.
 */
function isThirdPartyBroadcast(
  attributes: Record<string, unknown> | undefined,
): boolean {
  return (
    attributes?.streamingRadioSubType === "Shoutcast" &&
    Boolean(attributes.stationProviderName)
  );
}

export function normalizeStation(
  resource: AppleMusicResource,
): Station | undefined {
  const record = asRecord(resource);
  const attributes = asRecord(record?.attributes);
  const id = typeof record?.id === "string" ? record.id : undefined;
  if (!id || isThirdPartyBroadcast(attributes)) return undefined;
  // Shared with every other resource: fills all template fields and drops
  // URLs that are not http(s).
  const artwork = artworkFromUnknown(attributes?.artwork, 300);
  const resourceType =
    typeof record?.type === "string" ? record.type : "stations";
  const isLive =
    attributes?.isLive === true ||
    resourceType.includes("live") ||
    String(attributes?.kind ?? "")
      .toLowerCase()
      .includes("live") ||
    String(attributes?.stationType ?? "")
      .toLowerCase()
      .includes("live");
  const name =
    (typeof attributes?.name === "string" ? attributes.name.trim() : "") ||
    (typeof attributes?.title === "string" ? attributes.title.trim() : "");
  if (!name) return undefined;
  return {
    id,
    name,
    description: stationText(attributes),
    artwork,
    url: stationUrl(resource),
    isLive,
    resourceType,
  };
}

export function stationsFromResponse(raw: unknown): Station[] {
  return dataArray(raw)
    .map((value) => normalizeStation(value as AppleMusicResource))
    .filter((value): value is Station => Boolean(value));
}

export async function loadRadioStations(
  instance: MusicKit.MusicKitInstance,
  kind: "personal" | "live" | "recent",
): Promise<Station[]> {
  const request = resolveMusicKitMusicRequest(instance);
  const path =
    kind === "recent"
      ? "/v1/me/recent/radio-stations"
      : `/v1/catalog/${encodeURIComponent(await resolveStorefront(instance))}/stations`;
  const query =
    kind === "personal"
      ? { "filter[identity]": "personal", limit: 10 }
      : kind === "live"
        ? { "filter[featured]": "apple-music-live-radio", limit: 25 }
        : { limit: 10 };
  const stations = stationsFromResponse(await request(path, query));
  return kind === "live"
    ? stations.map((station) => ({ ...station, isLive: true }))
    : stations;
}
