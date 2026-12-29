import {
  reportActionError,
  reportNotice,
} from "../components/action-errors.ts";
import {
  resolveMusicKitMusicRequest,
  resolveStorefront,
} from "../musickit/catalog.ts";
import {
  addFavorites,
  addToLibrary as addToLibraryRequest,
  clearRating,
  getFavoriteFlags,
  getRatings,
  removeFavorites,
  setRating as putRating,
  type AddToLibraryIds,
  type FavoriteRef,
  type MusicRequest,
  type RatingResourceType,
} from "../musickit/library.ts";
import {
  resourceTypeForId,
  type RatingValue,
  type Track,
} from "../domain/music.ts";
import { httpStatusOf } from "../musickit/errors.ts";
import { sendWhenAllowed } from "../musickit/rate-limit.ts";
import {
  clearRatings,
  getState,
  ratingKey,
  setRating,
  setRatings,
} from "../state.ts";
import {
  safeErrorMessage,
  type ControllerContext,
} from "./controller-support.ts";
import { STALE_AFTER_MS } from "./library-loader-helpers.ts";

/** A song, album or playlist, by Apple resource type and ID. */
export interface RatingTarget {
  type: string;
  id: string;
  /** The catalog twin's ID, when the source knows it. Favorites are sent with it. */
  catalogId?: string;
}

export type RatableKind = "songs" | "albums" | "playlists";

const RATABLE_KINDS: Readonly<Record<string, RatableKind>> = {
  song: "songs",
  songs: "songs",
  album: "albums",
  albums: "albums",
  playlist: "playlists",
  playlists: "playlists",
};

/** Library IDs carry an `i.`, `l.` or `p.` prefix; catalog IDs are numeric. */
export function isLibraryTarget(target: RatingTarget): boolean {
  return (
    target.type.startsWith("library-") || /^[ilp]\./u.test(target.id.trim())
  );
}

function ratableKind(target: RatingTarget): RatableKind | undefined {
  const kind = target.type.replace(/^library-/u, "");
  return RATABLE_KINDS[kind];
}

const numericId = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed && /^\d+$/u.test(trimmed) ? trimmed : undefined;
};

interface ResolvedTarget {
  kind: RatableKind;
  type: RatingResourceType;
  id: string;
}

/**
 * One key per item: a numeric catalog ID addresses its catalog twin, so the
 * library and catalog forms of a song share a rating and a favorite.
 */
function resolveTarget(target: RatingTarget): ResolvedTarget | undefined {
  const kind = ratableKind(target);
  if (!kind) return undefined;
  const catalogId = numericId(target.catalogId) ?? numericId(target.id);
  if (catalogId) return { kind, type: kind, id: catalogId };
  const type = (
    isLibraryTarget(target) ? `library-${kind}` : kind
  ) as RatingResourceType;
  return { kind, type, id: target.id };
}

/** Rating endpoint kind for a target, or undefined when Apple does not rate it. */
export function ratingResourceType(
  target: RatingTarget,
): RatingResourceType | undefined {
  return resolveTarget(target)?.type;
}

/** State key for a target's rating, or undefined when it cannot be rated. */
export function ratingKeyOf(target: RatingTarget): string | undefined {
  const resolved = resolveTarget(target);
  return resolved ? ratingKey(resolved.type, resolved.id) : undefined;
}

/** Most entries kept per ratings cache for the session. */
const RATINGS_CACHE_LIMIT = 2000;

interface BoundedCache {
  readonly size: number;
  keys(): IterableIterator<string>;
  delete(key: string): boolean;
}

/**
 * Evicts the oldest entries past the cap. Entries in flight and `keep` are
 * skipped, so a pending write or lookup is never dropped.
 */
function trimCache(
  cache: BoundedCache,
  keep: string,
  isBusy: (key: string) => boolean,
): void {
  for (const key of cache.keys()) {
    if (cache.size <= RATINGS_CACHE_LIMIT) return;
    if (key !== keep && !isBusy(key)) cache.delete(key);
  }
}

// Apple's ratings endpoint takes up to 100 ids in one request.
const RATING_BATCH_IDS = 100;
// A whole library asks for a hundred batches, and Apple answers a burst with 429.
const RATING_CONCURRENCY = 4;
const FAVORITE_BATCH_IDS = 100;
// Apple takes fewer ids in one catalog playlists request.
const CATALOG_PLAYLIST_IDS = 25;
// Apple answers 202 before a change is done; reads may lag for this long.
const FRESH_WRITE_MS = 60_000;
const CANNOT_REMOVE_FAVORITE =
  "Arlet couldn't remove this favorite. Remove it in Apple Music.";

/** Runs one request of a write or lookup, at once or behind a limiter. */
type Slot = <T>(task: () => Promise<T>) => Promise<T>;
const direct: Slot = (task) => task();

/** One key's change, claimed in click order. */
interface Claim {
  key: string;
  type: RatingResourceType;
  id: string;
  /** What the favorites service is sent for this item. */
  favorite: FavoriteRef;
  generation: number;
  /** The value shown when the change was made; undefined when unknown. */
  from: RatingValue | undefined;
}

interface Failure {
  claim: Claim;
  error: unknown;
}

function chunksOf<T>(list: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(list.length / size) }, (_, index) =>
    list.slice(index * size, (index + 1) * size),
  );
}

/** A favorite wins over a rating; without the flag the rating decides. */
function mergedValue(
  rating: RatingValue,
  favorite: boolean | undefined,
): RatingValue {
  if (favorite === true) return 1;
  if (rating === -1) return -1;
  return favorite === false ? 0 : rating;
}

/** Runs at most `limit` tasks at once, the rest in call order. */
function createLimiter(
  limit: number,
): <T>(task: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    // A finished task hands its slot straight to the next waiter.
    if (active >= limit) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}
// Set by createRatings, the one ratings owner the app builds.
let batchLoader:
  | ((targets: readonly RatingTarget[]) => Promise<readonly string[]>)
  | undefined;
// True when a stored key is old enough to read again; set by createRatings.
let staleChecker: (key: string) => boolean = () => false;

/** True when a stored rating is old and requestRatings would read it again. */
export function ratingIsStale(key: string): boolean {
  return staleChecker(key);
}

/**
 * Loads ratings for songs on screen, in requests of up to 100 ids per endpoint.
 * Resolves with the keys whose lookup failed, so a caller waiting on them (the
 * favorites filter) can stop waiting. Values already in the store and lookups
 * already in flight are skipped. Does nothing before the app has created its
 * ratings. Callers check sign-in and connectivity first.
 */
export function requestRatings(
  targets: readonly RatingTarget[],
): Promise<readonly string[]> {
  return batchLoader?.(targets) ?? Promise.resolve([]);
}

export function trackRatingTarget(track: Track): RatingTarget {
  // A library type with a catalog ID asks Apple for a library rating of a
  // catalog song, which it rejects (400).
  return {
    type: resourceTypeForId(track.id, track.resourceType),
    id: track.id,
    ...(track.catalogId ? { catalogId: track.catalogId } : {}),
  };
}

export interface Ratings {
  rate(target: RatingTarget, value: RatingValue): Promise<void>;
  /** Rates many items at once and reports the outcome in one message. */
  rateMany(targets: readonly RatingTarget[], value: RatingValue): Promise<void>;
  loadRating(target: RatingTarget): Promise<void>;
  /** Resolves to the library section that gained the item, if it was added. */
  addToLibrary(target: RatingTarget): Promise<RatableKind | undefined>;
  /** Loads the rating once per now-playing track; a no-op otherwise. */
  syncCurrentTrack(): void;
  /** Marks every stored rating old, so the next request reads it again. */
  markStale(): void;
  /** Invalidates account-specific state and actions at sign-out or reauth. */
  reset(): void;
}

export function createRatings(
  context: Pick<ControllerContext, "requireMusic" | "log">,
): Ratings {
  // Newest rate() call per key. Only that call may roll the UI back.
  const generations = new Map<string, number>();
  // Last server-confirmed value per key, the rollback target.
  const settled = new Map<string, RatingValue>();
  // The rating alone, as last read or written. An old Arlet favorite is 1.
  const rated = new Map<string, RatingValue>();
  // Writes Apple may not show in reads yet.
  const fresh = new Map<string, { value: RatingValue; until: number }>();
  // When each stored value was last read from Apple; old answers are asked again.
  const readAt = new Map<string, number>();
  let favoritesLogged = false;
  // Lookups in flight per key, so repeated opens share one GET. Ratings are
  // never reused from earlier lookups: another device may have changed them.
  // Cleared by reset(), which runs on sign-in and sign-out.
  const lookups = new Map<string, Promise<void>>();
  // Keys whose last lookup failed, so the favorites filter stops waiting.
  const failed = new Set<string>();
  // Writes for one key run in click order, so the last click wins on the server.
  const tails = new Map<string, Promise<void>>();
  const inFlight = new Map<string, number>();
  const adding = new Set<string>();
  const added = new Map<string, number>();
  // Responses may write state only for the last explicit load and the playing track.
  let loadKey: string | undefined;
  let playingKey: string | undefined;
  let accountGeneration = 0;
  // Separate, so a bulk change does not wait behind a long filter load.
  const lookupSlot = createLimiter(RATING_CONCURRENCY);
  const bulkSlot = createLimiter(RATING_CONCURRENCY);
  staleChecker = (key: string): boolean => {
    const at = readAt.get(key);
    return at !== undefined && Date.now() - at >= STALE_AFTER_MS;
  };

  // A key with a write or lookup in flight is never evicted from the caches.
  const isBusy = (key: string): boolean =>
    inFlight.has(key) || lookups.has(key) || tails.has(key);
  // Writes the entry as the newest, so a re-set key is not evicted first.
  const remember = <V>(map: Map<string, V>, key: string, value: V): void => {
    map.delete(key);
    map.set(key, value);
    trimCache(map, key, isBusy);
  };

  const request = (): MusicRequest =>
    resolveMusicKitMusicRequest(context.requireMusic()) as MusicRequest;

  // A failed key stays newest; old failures fall out with the ratings cache.
  const markFailed = (key: string): void => {
    failed.delete(key);
    failed.add(key);
    trimCache(failed, key, () => false);
  };

  const fetchRating = (
    resolved: ResolvedTarget,
    key: string,
    accountAtStart = accountGeneration,
  ): Promise<void> => {
    const pending = lookups.get(key);
    if (pending) return pending;
    const lookup: Promise<void> = fetchRatingNow(
      resolved,
      key,
      accountAtStart,
    ).finally(() => {
      if (lookups.get(key) === lookup) lookups.delete(key);
    });
    lookups.set(key, lookup);
    return lookup;
  };

  const contradictsWrite = (key: string, value: RatingValue): boolean => {
    const write = fresh.get(key);
    return (
      write !== undefined && Date.now() < write.until && write.value !== value
    );
  };

  interface FavoriteRead {
    flags: Map<string, boolean>;
    failed: Set<string>;
  }

  /** The `inFavorites` flags Apple gives, and the ids whose read failed. */
  const readFavorites = async (
    type: RatingResourceType,
    ids: readonly string[],
    accountAtStart: number,
    slot: Slot,
  ): Promise<FavoriteRead> => {
    const flags = new Map<string, boolean>();
    const failedIds = new Set<string>();
    const size = type === "playlists" ? CATALOG_PLAYLIST_IDS : RATING_BATCH_IDS;
    await Promise.all(
      chunksOf(ids, size).map((chunk) =>
        slot(async () => {
          if (accountGeneration !== accountAtStart) return;
          try {
            const storefront = type.startsWith("library-")
              ? ""
              : await resolveStorefront(context.requireMusic());
            const answer = await getFavoriteFlags(
              request(),
              type,
              chunk,
              storefront,
            );
            if (accountGeneration !== accountAtStart) return;
            for (const [id, flag] of answer) flags.set(id, flag);
          } catch (error) {
            // Apple answers 404 when it knows none of the ids.
            if (httpStatusOf(error) === 404) return;
            for (const id of chunk) failedIds.add(id);
            if (accountGeneration !== accountAtStart || favoritesLogged) return;
            favoritesLogged = true;
            context.log(`Favorites lookup failed: ${safeErrorMessage(error)}`);
          }
        }),
      ),
    );
    return { flags, failed: failedIds };
  };

  const fetchRatingNow = async (
    resolved: ResolvedTarget,
    key: string,
    accountAtStart: number,
  ): Promise<void> => {
    const ratingGeneration = generations.get(key) ?? 0;
    const isCurrent = (): boolean => loadKey === key || playingKey === key;
    // Shows a value only if no newer change, and no unsettled or fresh write,
    // owns the key.
    const apply = (rating: RatingValue, favorite?: boolean): void => {
      if (
        accountGeneration !== accountAtStart ||
        inFlight.has(key) ||
        (generations.get(key) ?? 0) !== ratingGeneration
      ) {
        return;
      }
      remember(rated, key, rating);
      const value = mergedValue(rating, favorite);
      if (!isCurrent() || contradictsWrite(key, value)) return;
      remember(settled, key, value);
      readAt.set(key, Date.now());
      setRating(key, value);
    };
    try {
      const [rating, favorites] = await Promise.all([
        getRatings(request(), resolved.type, [resolved.id]).then(
          (values) => values.get(resolved.id) ?? 0,
          (error: unknown) => {
            // Apple answers 404 when the item has no rating.
            if (httpStatusOf(error) === 404) return 0 as const;
            throw error;
          },
        ),
        readFavorites(resolved.type, [resolved.id], accountAtStart, direct),
      ]);
      // A failed favorites read stores nothing unless the rating is definite;
      // the star on screen stays until a good read.
      if (favorites.failed.has(resolved.id) && rating !== 1 && rating !== -1) {
        markFailed(key);
        return;
      }
      failed.delete(key);
      apply(rating, favorites.flags.get(resolved.id));
    } catch (error) {
      markFailed(key);
      context.log(`Rating lookup failed: ${safeErrorMessage(error)}`);
    }
  };

  const loadRating = async (target: RatingTarget): Promise<void> => {
    const resolved = resolveTarget(target);
    if (!resolved) return;
    loadKey = ratingKey(resolved.type, resolved.id);
    await fetchRating(resolved, loadKey, accountGeneration);
  };

  const syncCurrentTrack = (): void => {
    const current = getState().playback.current;
    const target = current ? trackRatingTarget(current) : undefined;
    const resolved = target ? resolveTarget(target) : undefined;
    const key = resolved ? ratingKey(resolved.type, resolved.id) : undefined;
    if (key === playingKey) return;
    playingKey = key;
    if (resolved && key) {
      void fetchRating(resolved, key, accountGeneration);
    }
  };

  /**
   * Claims a key for a new write, before the new value is shown. The caller
   * trims the caches once after its claims.
   */
  const claim = (resolved: ResolvedTarget): Claim => {
    const key = ratingKey(resolved.type, resolved.id);
    const from = getState().ratings[key];
    const generation = (generations.get(key) ?? 0) + 1;
    generations.delete(key);
    generations.set(key, generation);
    // With no write in flight, the displayed value is the server's value.
    // No displayed value means unknown, not "no rating".
    if (!inFlight.has(key)) {
      settled.delete(key);
      if (from !== undefined) settled.set(key, from);
    }
    inFlight.set(key, (inFlight.get(key) ?? 0) + 1);
    const favorite: FavoriteRef = { type: resolved.type, id: resolved.id };
    return {
      key,
      type: resolved.type,
      id: resolved.id,
      favorite,
      generation,
      from,
    };
  };

  const trimClaimed = (keep: string): void => {
    trimCache(generations, keep, isBusy);
    trimCache(settled, keep, isBusy);
  };

  /**
   * Runs `send` after the earlier writes for every claimed key. A failed key
   * shows what the server last had, unless a newer change owns it.
   */
  const queueWrite = async (
    claims: readonly Claim[],
    send: () => Promise<readonly Failure[]>,
  ): Promise<readonly Failure[]> => {
    const accountAtStart = accountGeneration;
    let failures: readonly Failure[] = [];
    const earlier = claims.map(({ key }) => tails.get(key));
    const write = Promise.all(earlier).then(async () => {
      if (accountGeneration !== accountAtStart) return;
      const result = await send();
      if (accountGeneration !== accountAtStart) return;
      failures = result;
      setRatings(
        result
          .filter(
            ({ claim }) => generations.get(claim.key) === claim.generation,
          )
          .map(({ claim }) => [claim.key, settled.get(claim.key)]),
      );
      for (const error of new Set(result.map((failure) => failure.error))) {
        context.log(`Rating update failed: ${safeErrorMessage(error)}`);
      }
      for (const { key } of claims) {
        const remaining = (inFlight.get(key) ?? 1) - 1;
        if (remaining > 0) inFlight.set(key, remaining);
        else {
          inFlight.delete(key);
          // The rollback target only matters while a write is in flight.
          // `generations` stays: it still fences older lookups.
          settled.delete(key);
        }
      }
    });
    for (const { key } of claims) tails.set(key, write);
    // Settled chains are not kept for the rest of the session.
    void write.then(() => {
      for (const { key } of claims) {
        if (tails.get(key) === write) tails.delete(key);
      }
    });
    await write;
    return failures;
  };

  /** One request of a write; never sent for a replaced account. */
  const sendWrite = (
    slot: Slot,
    accountAtStart: number,
    send: (music: MusicRequest) => Promise<void>,
  ): Promise<void> =>
    slot(() =>
      sendWhenAllowed(
        async () => {
          if (accountGeneration !== accountAtStart) {
            throw new Error("The account changed.");
          }
          await send(request());
        },
        () => accountGeneration === accountAtStart,
      ),
    );

  /** Records what the server has after an accepted write. */
  const confirm = (
    key: string,
    value: RatingValue,
    accountAtStart: number,
  ): void => {
    if (accountGeneration !== accountAtStart) return;
    settled.set(key, value);
    readAt.set(key, Date.now());
    remember(fresh, key, { value, until: Date.now() + FRESH_WRITE_MS });
  };

  const dropRating = async (
    claimed: Claim,
    slot: Slot,
    accountAtStart: number,
  ): Promise<void> => {
    await sendWrite(slot, accountAtStart, (music) =>
      clearRating(music, claimed.type, claimed.id),
    );
    if (accountGeneration !== accountAtStart) return;
    remember(rated, claimed.key, 0);
    confirm(claimed.key, 0, accountAtStart);
  };

  const dropFavorite = async (
    claimed: Claim,
    slot: Slot,
    accountAtStart: number,
  ): Promise<void> => {
    try {
      await sendWrite(slot, accountAtStart, (music) =>
        removeFavorites(music, [claimed.favorite]),
      );
    } catch (error) {
      const status = httpStatusOf(error);
      if (status !== 404 && status !== 405) throw error;
      throw new Error(CANNOT_REMOVE_FAVORITE);
    }
    confirm(claimed.key, 0, accountAtStart);
  };

  /** Reads the item's favorite state when a write starts from unknown state. */
  const readFavoriteFlag = (
    claimed: Claim,
    slot: Slot,
    accountAtStart: number,
  ): Promise<boolean> =>
    slot(async () => {
      if (accountGeneration !== accountAtStart) {
        throw new Error("The account changed.");
      }
      const storefront = claimed.type.startsWith("library-")
        ? ""
        : await resolveStorefront(context.requireMusic());
      if (accountGeneration !== accountAtStart) {
        throw new Error("The account changed.");
      }
      const answer = await getFavoriteFlags(
        request(),
        claimed.type,
        [claimed.id],
        storefront,
      );
      if (accountGeneration !== accountAtStart) {
        throw new Error("The account changed.");
      }
      return answer.get(claimed.id) === true;
    });

  /** Dislike, remove dislike, or undo favorite for one item. */
  const change = async (
    claimed: Claim,
    value: 0 | -1,
    slot: Slot,
    accountAtStart: number,
  ): Promise<void> => {
    const had = settled.get(claimed.key);
    if (value === -1) {
      const favorite =
        had === undefined
          ? await readFavoriteFlag(claimed, slot, accountAtStart)
          : had === 1;
      if (favorite) await dropFavorite(claimed, slot, accountAtStart);
      await sendWrite(slot, accountAtStart, (music) =>
        putRating(music, claimed.type, claimed.id, -1),
      );
      if (accountGeneration !== accountAtStart) return;
      remember(rated, claimed.key, -1);
      confirm(claimed.key, -1, accountAtStart);
      return;
    }
    if ((had ?? claimed.from) !== 1) {
      await dropRating(claimed, slot, accountAtStart);
      return;
    }
    await dropFavorite(claimed, slot, accountAtStart);
    // A rating of 1 from an older Arlet would keep the star.
    const rating = rated.get(claimed.key);
    if (rating !== undefined && rating !== 1) return;
    try {
      await dropRating(claimed, slot, accountAtStart);
    } catch (error) {
      if (httpStatusOf(error) !== 404) throw error;
    }
  };

  /** One favorites request for the claims, after clearing their dislikes. */
  const addFavorite = async (
    claims: readonly Claim[],
    slot: Slot,
    accountAtStart: number,
  ): Promise<readonly Failure[]> => {
    const failures: Failure[] = [];
    const failedClaims = new Set<Claim>();
    const unknown = claims.filter(
      (claimed) => settled.get(claimed.key) === undefined,
    );
    const unknownRatings = new Map<string, RatingValue>();
    if (unknown.length > 0) {
      const byType = new Map<RatingResourceType, Claim[]>();
      for (const claimed of unknown) {
        const list = byType.get(claimed.type) ?? [];
        list.push(claimed);
        byType.set(claimed.type, list);
      }
      try {
        await Promise.all(
          [...byType].map(async ([type, list]) => {
            await Promise.all(
              chunksOf(list, RATING_BATCH_IDS).map((chunk) =>
                slot(async () => {
                  if (accountGeneration !== accountAtStart) {
                    throw new Error("The account changed.");
                  }
                  const values = await getRatings(
                    request(),
                    type,
                    chunk.map((claimed) => claimed.id),
                  );
                  if (accountGeneration !== accountAtStart) {
                    throw new Error("The account changed.");
                  }
                  for (const claimed of chunk) {
                    const rating = values.get(claimed.id) ?? 0;
                    unknownRatings.set(claimed.key, rating);
                    remember(rated, claimed.key, rating);
                  }
                }),
              ),
            );
          }),
        );
      } catch (error) {
        for (const claimed of unknown) {
          failedClaims.add(claimed);
          failures.push({ claim: claimed, error });
        }
      }
    }
    const ready: Claim[] = [];
    await Promise.all(
      claims.map(async (claimed) => {
        if (failedClaims.has(claimed)) return;
        try {
          const current = settled.get(claimed.key);
          const disliked =
            current === -1 ||
            (current === undefined && unknownRatings.get(claimed.key) === -1);
          if (disliked) {
            await dropRating(claimed, slot, accountAtStart);
          }
          ready.push(claimed);
        } catch (error) {
          failures.push({ claim: claimed, error });
        }
      }),
    );
    if (ready.length === 0) return failures;
    try {
      await sendWrite(slot, accountAtStart, (music) =>
        addFavorites(
          music,
          ready.map(({ favorite }) => favorite),
        ),
      );
      for (const { key } of ready) confirm(key, 1, accountAtStart);
    } catch (error) {
      for (const claimed of ready) failures.push({ claim: claimed, error });
    }
    return failures;
  };

  /** Queues the requests that give every claimed key `value`. */
  const write = async (
    claims: readonly Claim[],
    value: RatingValue,
    slot: Slot,
  ): Promise<readonly Failure[]> => {
    const accountAtStart = accountGeneration;
    if (value === 1) {
      const batches = chunksOf(claims, FAVORITE_BATCH_IDS).map((batch) =>
        queueWrite(batch, () => addFavorite(batch, slot, accountAtStart)),
      );
      return (await Promise.all(batches)).flat();
    }
    const single = claims.map((claimed) =>
      queueWrite([claimed], async () => {
        try {
          await change(claimed, value, slot, accountAtStart);
          return [];
        } catch (error) {
          return [{ claim: claimed, error }];
        }
      }),
    );
    return (await Promise.all(single)).flat();
  };

  const rate = async (
    target: RatingTarget,
    value: RatingValue,
  ): Promise<void> => {
    const resolved = resolveTarget(target);
    if (!resolved) {
      reportActionError(new Error("This item cannot be rated."));
      return;
    }
    const claimed = claim(resolved);
    trimClaimed(claimed.key);
    setRating(claimed.key, value);
    const [failure] = await write([claimed], value, direct);
    if (failure) reportActionError(failure.error);
  };

  const rateMany = async (
    targets: readonly RatingTarget[],
    value: RatingValue,
  ): Promise<void> => {
    const accountAtStart = accountGeneration;
    const wanted = new Map<string, ResolvedTarget>();
    let ratable = 0;
    for (const target of targets) {
      const resolved = resolveTarget(target);
      if (!resolved) continue;
      ratable += 1;
      const key = ratingKey(resolved.type, resolved.id);
      if (getState().ratings[key] !== value) wanted.set(key, resolved);
    }
    if (wanted.size === 0) {
      reportNotice(
        ratable === 0
          ? "These items cannot be rated."
          : "Nothing to change. The ratings are already set.",
      );
      return;
    }
    const claimed = [...wanted.values()].map((resolved) => claim(resolved));
    trimClaimed("");
    setRatings(claimed.map(({ key }) => [key, value]));
    const failures = await write(claimed, value, bulkSlot);
    if (accountGeneration !== accountAtStart) return;
    const failed = failures.length;
    const total = claimed.length;
    const items = total === 1 ? "item" : "items";
    if (failed > 0) {
      const errors = [
        ...new Set(failures.map((failure) => safeErrorMessage(failure.error))),
      ];
      const cause = errors.length === 1 ? ` ${errors[0]}` : "";
      reportActionError(
        new Error(`Could not update ${failed} of ${total} ${items}.${cause}`),
      );
      return;
    }
    reportNotice(
      value === 1
        ? `Added ${total} ${items} to Favorites.`
        : `Updated ${total} ${items}.`,
    );
  };

  const addToLibrary = async (
    target: RatingTarget,
  ): Promise<RatableKind | undefined> => {
    const accountAtStart = accountGeneration;
    try {
      const resolved = resolveTarget(target);
      if (!resolved) {
        throw new Error("This item cannot be added to your library.");
      }
      const kind = resolved.kind;
      if (isLibraryTarget(target)) {
        throw new Error("This item is already in your library.");
      }
      const flight = `${kind}:${resolved.id}`;
      const addedAt = added.get(flight);
      if (addedAt !== undefined && Date.now() - addedAt < FRESH_WRITE_MS) {
        reportNotice("Already added to your library.");
        return undefined;
      }
      if (adding.has(flight)) return undefined;
      adding.add(flight);
      try {
        const ids: AddToLibraryIds = {};
        ids[kind] = [resolved.id];
        await addToLibraryRequest(request(), ids);
        if (accountGeneration !== accountAtStart) return undefined;
        added.delete(flight);
        added.set(flight, Date.now());
        trimCache(added, flight, (key) => adding.has(key));
        reportNotice("Added to your library.");
        return kind;
      } finally {
        if (accountGeneration === accountAtStart) adding.delete(flight);
      }
    } catch (error) {
      if (accountGeneration === accountAtStart) {
        context.log(`Add to library failed: ${safeErrorMessage(error)}`);
        reportActionError(error);
      }
      return undefined;
    }
  };

  // The ratings and favorites reads for one batch of ids of one type. Only ids
  // with no stored value or an old one, and no lookup in flight, are requested.
  // Returns what to store, with each key's generation from when the request went out.
  const fetchBatch = async (
    type: RatingResourceType,
    ids: readonly string[],
    accountAtStart: number,
  ): Promise<
    {
      key: string;
      start: number;
      rating: RatingValue;
      value: RatingValue;
    }[]
  > => {
    let starts: { id: string; key: string; start: number }[] = [];
    const [values, favorites] = await Promise.all([
      lookupSlot(async () => {
        // The account may have changed while this batch waited for its turn.
        if (accountGeneration !== accountAtStart) return undefined;
        starts = ids.map((id) => {
          const key = ratingKey(type, id);
          return { id, key, start: generations.get(key) ?? 0 };
        });
        try {
          return await getRatings(request(), type, ids);
        } catch (error) {
          // Apple answers 404 when the items have no rating.
          if (httpStatusOf(error) === 404) {
            return new Map<string, RatingValue>();
          }
          for (const { key } of starts) markFailed(key);
          context.log(`Rating lookup failed: ${safeErrorMessage(error)}`);
          return undefined;
        }
      }),
      readFavorites(type, ids, accountAtStart, lookupSlot),
    ]);
    if (!values) return [];
    const results: {
      key: string;
      start: number;
      rating: RatingValue;
      value: RatingValue;
    }[] = [];
    for (const { id, key, start } of starts) {
      const rating = values.get(id) ?? 0;
      if (favorites.failed.has(id) && rating !== 1 && rating !== -1) {
        markFailed(key);
        continue;
      }
      failed.delete(key);
      results.push({
        key,
        start,
        rating,
        value: mergedValue(rating, favorites.flags.get(id)),
      });
    }
    return results;
  };

  /** Runs a few batches and stores their answers in one update. */
  const fetchGroup = async (
    group: readonly {
      type: RatingResourceType;
      batch: readonly string[];
    }[],
    accountAtStart: number,
  ): Promise<void> => {
    const results = await Promise.all(
      group.map(({ type, batch }) => fetchBatch(type, batch, accountAtStart)),
    );
    if (accountGeneration !== accountAtStart) return;
    const entries: [string, RatingValue][] = [];
    for (const { key, start, rating, value } of results.flat()) {
      // Same guards as a single lookup: no newer change and no unsettled write.
      if (inFlight.has(key) || (generations.get(key) ?? 0) !== start) continue;
      remember(rated, key, rating);
      if (contradictsWrite(key, value)) continue;
      remember(settled, key, value);
      readAt.set(key, Date.now());
      entries.push([key, value]);
    }
    setRatings(entries);
  };

  const loadRatings = async (
    targets: readonly RatingTarget[],
  ): Promise<readonly string[]> => {
    const accountAtStart = accountGeneration;
    const byType = new Map<RatingResourceType, string[]>();
    const queued = new Set<string>();
    // Every key this call is responsible for, including in-flight lookups.
    const wanted = new Set<string>();
    const shared: Promise<void>[] = [];
    for (const target of targets) {
      const resolved = resolveTarget(target);
      if (!resolved) continue;
      const key = ratingKey(resolved.type, resolved.id);
      if (queued.has(key)) continue;
      const stored = getState().ratings[key];
      if (stored !== undefined && !staleChecker(key)) continue;
      const inFlight = lookups.get(key);
      if (inFlight) {
        wanted.add(key);
        shared.push(inFlight);
        continue;
      }
      queued.add(key);
      wanted.add(key);
      const list = byType.get(resolved.type) ?? [];
      list.push(resolved.id);
      byType.set(resolved.type, list);
    }
    const batches = [...byType].flatMap(([type, list]) =>
      chunksOf(list, RATING_BATCH_IDS).map((batch) => ({ type, batch })),
    );
    const pending: Promise<void>[] = [];
    for (let start = 0; start < batches.length; start += RATING_CONCURRENCY) {
      const group = batches.slice(start, start + RATING_CONCURRENCY);
      const keys = group.flatMap(({ type, batch }) =>
        batch.map((id) => ratingKey(type, id)),
      );
      const lookup = fetchGroup(group, accountAtStart);
      // Single lookups for these ids now share this request.
      for (const key of keys) lookups.set(key, lookup);
      pending.push(
        lookup.finally(() => {
          for (const key of keys) {
            if (lookups.get(key) === lookup) lookups.delete(key);
          }
        }),
      );
    }
    // In-flight lookups may have started before this call; waiting for them
    // keeps the failure list accurate for every key the caller asked about.
    await Promise.all([...pending, ...shared]);
    return [...wanted].filter((key) => failed.has(key));
  };
  batchLoader = loadRatings;

  const markStale = (): void => {
    for (const key of Object.keys(getState().ratings)) readAt.set(key, 0);
  };

  const reset = (): void => {
    accountGeneration += 1;
    generations.clear();
    settled.clear();
    rated.clear();
    fresh.clear();
    readAt.clear();
    favoritesLogged = false;
    lookups.clear();
    failed.clear();
    tails.clear();
    inFlight.clear();
    adding.clear();
    added.clear();
    loadKey = undefined;
    playingKey = undefined;
    clearRatings();
  };

  return {
    rate,
    rateMany,
    loadRating,
    addToLibrary,
    syncCurrentTrack,
    markStale,
    reset,
  };
}
