import type { AppleMusicLibraryClient } from "../musickit/library.ts";
import type { CachedPage } from "../library/cache.ts";
import { safeNextPath } from "../musickit/response.ts";
import type { LibraryDetailState, LibraryEntity } from "../state.ts";
import type { ControllerContext } from "./controller-support.ts";
import type { LibraryCacheCoordinator } from "./library-cache-coordinator.ts";

/**
 * Detail request keys kept for stale checks. A newer request for one key
 * replaces its entry; the oldest keys fall out once the map is past this cap.
 */
const DETAIL_REQUEST_LIMIT = 200;

/** A loaded list older than this is refreshed when it is opened again. */
export const STALE_AFTER_MS = 15 * 60 * 1000;

/** A long list shows every page up to this many songs, then in batches. */
export const PUBLISH_EVERY_PAGE_LIMIT = 1_000;
export const PUBLISH_BATCH_PAGES = 10;

/**
 * Cache pages stay well under the native page caps (10,000 items and 16 MiB
 * of item data) so one big list can be split across chained pages.
 */
const CACHE_PAGE_ITEMS = 4_000;
const CACHE_PAGE_BYTES = 8 * 1024 * 1024;
const CACHE_CURSOR_PREFIX = "arlet-detail-page-";

const utf8 = new TextEncoder();

function serializedItemBytes(item: unknown): number {
  const text = JSON.stringify(item);
  return text === undefined ? 0 : utf8.encode(text).length;
}

/**
 * Splits one whole list into chained cache pages, for one atomic replacement.
 * Small lists stay a single page; big ones link chunks with internal cursors
 * and only the last chunk keeps the real remaining `next`.
 */
export function chunkedCachePages(
  entries: LibraryEntity[],
  next: string | undefined,
  updatedAt: number,
): CachedPage<LibraryEntity>[] {
  const chunks: LibraryEntity[][] = [];
  let chunk: LibraryEntity[] = [];
  let chunkBytes = 0;
  for (const entry of entries) {
    const size = serializedItemBytes(entry);
    if (
      chunk.length > 0 &&
      (chunk.length >= CACHE_PAGE_ITEMS || chunkBytes + size > CACHE_PAGE_BYTES)
    ) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
    chunk.push(entry);
    chunkBytes += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  if (chunks.length <= 1) {
    return [{ cursor: undefined, items: chunks[0] ?? [], next, updatedAt }];
  }
  return chunks.map((items, index) => ({
    cursor: index === 0 ? undefined : `${CACHE_CURSOR_PREFIX}${index}`,
    items,
    next:
      index === chunks.length - 1 ? next : `${CACHE_CURSOR_PREFIX}${index + 1}`,
    updatedAt,
  }));
}

export interface DetailLoadOptions {
  refresh?: boolean;
}

export type DetailKind = "album" | "artist" | "playlist";

/** For a call made before Apple Music started; offline, it never does. */
export function notReadyMessage(): string {
  return globalThis.navigator?.onLine === false
    ? "You're offline."
    : "Apple Music is still starting.";
}

export const OFFLINE_MESSAGE =
  "You're offline. Reconnect to load the latest from Apple Music.";

/**
 * Apple's next cursor when it is a relative path in either Apple area a
 * paged read can resolve to: `/v1/me/` (library) or `/v1/catalog/` (a library
 * item enriched through its catalog twin pages catalog paths). Anything else is
 * undefined, which means there are no more pages, so nothing is requested.
 */
export function followableCursor(next: string | undefined): string | undefined {
  return safeNextPath(next, ["/v1/me/", "/v1/catalog/"]);
}

export function detailLabels(kind: DetailKind): {
  read: string;
  write: string;
  load: string;
} {
  return kind === "playlist"
    ? {
        read: "Playlist cache read failed",
        write: "Playlist cache write failed",
        load: "Playlist load failed",
      }
    : {
        read: `Library detail cache read failed (${kind})`,
        write: `Library detail cache write failed (${kind})`,
        load: `Library detail load failed (${kind})`,
      };
}

/** Playlists expose `tracks`; albums expose `tracks`; artists expose `albums`. */
export function detailChildren(
  kind: DetailKind,
  items: LibraryEntity[],
): Partial<LibraryDetailState> {
  return kind === "playlist"
    ? { tracks: items }
    : {
        tracks: kind === "album" ? items : undefined,
        albums: kind === "artist" ? items : undefined,
      };
}

export function cachedDetailPatch(
  kind: DetailKind,
  page: CachedPage<LibraryEntity>,
  error: string | undefined,
): Partial<LibraryDetailState> {
  const items = page.items.slice(1);
  return {
    status: "success",
    source: "cache",
    item: page.items[0],
    resource: page.items[0],
    items,
    ...detailChildren(kind, items),
    next: page.next,
    lastUpdatedAt: page.updatedAt,
    stale: true,
    error,
  };
}

export function createDetailRequests() {
  const requests = new Map<string, number>();
  // Every detail request gets a fresh number. A key can leave the map without
  // its old number being handed out again, so stale continuations stay stale.
  let sequence = 0;
  // When every page of a key was last read from Apple.
  const complete = new Map<string, number>();
  return {
    begin(requestKey: string): number {
      sequence += 1;
      requests.delete(requestKey);
      requests.set(requestKey, sequence);
      while (requests.size > DETAIL_REQUEST_LIMIT) {
        const oldest = requests.keys().next().value;
        if (oldest === undefined) break;
        requests.delete(oldest);
      }
      return sequence;
    },
    isLatest(requestKey: string, requestId: number): boolean {
      return requests.get(requestKey) === requestId;
    },
    markComplete(requestKey: string): void {
      complete.set(requestKey, Date.now());
    },
    forgetComplete(requestKey: string): void {
      complete.delete(requestKey);
    },
    wasComplete(requestKey: string): boolean {
      const at = complete.get(requestKey);
      return at !== undefined && Date.now() - at < STALE_AFTER_MS;
    },
    clear(): void {
      requests.clear();
      complete.clear();
    },
  };
}

export type DetailRequests = ReturnType<typeof createDetailRequests>;

/** Shared dependencies every library loader group receives. */
export interface LibraryLoaderDeps {
  context: ControllerContext;
  cache: LibraryCacheCoordinator;
  getLibraryClient: () => AppleMusicLibraryClient | null;
  requireLibrary: () => AppleMusicLibraryClient;
  requireMusicClient: () => AppleMusicLibraryClient;
  isOffline: () => boolean;
}
