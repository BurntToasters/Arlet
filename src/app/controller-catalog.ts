import {
  loadCuratorPage,
  loadCuratorPlaylistsPage,
  loadPlaylistCurator,
  type CuratorPage,
  type CuratorPlaylistsPage,
} from "../musickit/curators.ts";
import { loadRecordLabel } from "../musickit/record-labels.ts";
import { loadActivity } from "../musickit/activities.ts";
import { loadSongInfo } from "../musickit/song-info.ts";
import { safeNextPath } from "../musickit/response.ts";
import type { CuratorKind } from "../routing/router.ts";
import {
  bumpCuratorRevision,
  getState,
  setActivityState,
  setRecordLabelState,
  setSongInfoState,
} from "../state.ts";
import type {
  Activity,
  RecordLabel,
  SongInfo,
  Track,
} from "../domain/music.ts";
import { safeErrorMessage } from "./controller-support.ts";
import { STALE_AFTER_MS } from "./library-loader-helpers.ts";

/** Loaded label, activity, and curator pages kept so Back shows them at once. */
const KEPT_PAGES = 6;
const INTERRUPTED_MESSAGE = "A sign-in interrupted this page. Try again.";

interface LoadOptions {
  /** Read Apple again. A page already shown stays until the answer is in. */
  refresh?: boolean;
}

interface KeptPage {
  page: unknown;
  readAt: number;
  /** IDs of the curator playlists that "Load more" added to the first page. */
  added?: ReadonlySet<string>;
}

const isOld = (entry: KeptPage): boolean =>
  Date.now() - entry.readAt >= STALE_AFTER_MS;

/** A curator page read again, with the further playlists already loaded. */
function withAdded(
  fresh: CuratorPage,
  old: CuratorPage,
  added: ReadonlySet<string>,
): CuratorPage {
  const seen = new Set(fresh.playlists.map((playlist) => playlist.id));
  return {
    ...fresh,
    playlists: [
      ...fresh.playlists,
      ...old.playlists.filter(
        (playlist) => added.has(playlist.id) && !seen.has(playlist.id),
      ),
    ],
    next: old.next,
  };
}

/**
 * True when the newest load was dropped for an account change and its state
 * would otherwise stay loading (or reset) with nothing left to finish it.
 */
function leftUnsettled(
  slice: { status: string; id?: string },
  id: string,
): boolean {
  return (
    slice.status === "idle" || (slice.status === "loading" && slice.id === id)
  );
}

/** Catalog page loads. Each loader drops a response a newer request superseded. */
export function createCatalogLoaders(deps: {
  requireMusic(): MusicKit.MusicKitInstance;
  accountGeneration(): number;
}) {
  const { requireMusic, accountGeneration } = deps;
  // Each loader counts its own requests; an older response never overwrites a newer one.
  let recordLabelRequestId = 0;
  let activityRequestId = 0;
  let songInfoRequestId = 0;

  // Oldest first. Kept in memory only, and for one account.
  const kept = new Map<string, KeptPage>();
  let keptAccount = 0;
  const pages = (): Map<string, KeptPage> => {
    if (keptAccount !== accountGeneration()) {
      kept.clear();
      keptAccount = accountGeneration();
    }
    return kept;
  };
  /** Stores an entry as the newest one. */
  const store = (key: string, entry: KeptPage): void => {
    const held = pages();
    held.delete(key);
    held.set(key, entry);
    for (const oldest of held.keys()) {
      if (held.size <= KEPT_PAGES) break;
      held.delete(oldest);
    }
  };
  const keep = (key: string, page: unknown): void => {
    store(key, { page, readAt: Date.now() });
  };
  const keptEntry = (key: string): KeptPage | undefined => {
    const entry = pages().get(key);
    if (entry) store(key, entry);
    return entry;
  };
  /** Adds a further page to the kept curator whose cursor asked for it. */
  const extendKeptCurator = (
    cursor: string,
    more: CuratorPlaylistsPage,
  ): void => {
    for (const [key, entry] of pages()) {
      const page = entry.page as CuratorPage;
      if (!key.startsWith("curator:") || page.next !== cursor) continue;
      const seen = new Set(page.playlists.map((playlist) => playlist.id));
      const extra = more.playlists.filter((playlist) => !seen.has(playlist.id));
      // A new object: the open view still adds its own copy to the old one.
      store(key, {
        readAt: entry.readAt,
        added: new Set([
          ...(entry.added ?? []),
          ...extra.map((playlist) => playlist.id),
        ]),
        page: {
          ...page,
          playlists: [...page.playlists, ...extra],
          next: more.next,
        },
      });
      return;
    }
  };

  const rereading = new Set<string>();
  /** Reads an old kept curator again behind the copy already on screen. */
  const rereadCurator = async (
    id: string,
    kind: CuratorKind,
    key: string,
  ): Promise<void> => {
    const before = pages().get(key);
    if (!before || rereading.has(key)) return;
    rereading.add(key);
    try {
      const page = await loadCuratorPage(requireMusic(), id, kind);
      // Dropped when the kept copy changed meanwhile, as by "Load more".
      if (page.partial || pages().get(key) !== before) return;
      store(key, {
        readAt: Date.now(),
        added: before.added,
        page: before.added
          ? withAdded(page, before.page as CuratorPage, before.added)
          : page,
      });
      bumpCuratorRevision();
    } catch {
      // The kept page stays, and the next visit tries again.
    } finally {
      rereading.delete(key);
    }
  };

  return {
    async loadCurator(
      id: string,
      kind: CuratorKind,
      options: LoadOptions = {},
    ): Promise<CuratorPage> {
      const key = `curator:${kind}:${id}`;
      const held = keptEntry(key);
      if (held && !options.refresh) {
        if (isOld(held)) void rereadCurator(id, kind, key);
        return held.page as CuratorPage;
      }
      const account = accountGeneration();
      const page = await loadCuratorPage(requireMusic(), id, kind);
      if (!page.partial && account === accountGeneration()) keep(key, page);
      return page;
    },
    async loadMoreCuratorPlaylists(
      next: string,
    ): Promise<CuratorPlaylistsPage> {
      const cursor = safeNextPath(next, ["/v1/catalog/"]);
      if (!cursor) return { playlists: [] };
      const account = accountGeneration();
      const more = await loadCuratorPlaylistsPage(requireMusic(), cursor);
      if (!more.partial && account === accountGeneration()) {
        extendKeptCurator(cursor, more);
      }
      return more;
    },
    loadPlaylistCurator: (playlistId: string) =>
      loadPlaylistCurator(requireMusic(), playlistId),
    async loadRecordLabel(
      id: string,
      options: LoadOptions = {},
    ): Promise<RecordLabel | undefined> {
      const account = accountGeneration();
      const requestId = ++recordLabelRequestId;
      const current = (): boolean =>
        requestId === recordLabelRequestId && account === accountGeneration();
      const settleDropped = (): undefined => {
        if (
          requestId === recordLabelRequestId &&
          leftUnsettled(getState().recordLabel, id)
        ) {
          setRecordLabelState({
            status: "error",
            id,
            error: INTERRUPTED_MESSAGE,
          });
        }
      };
      const key = `label:${id}`;
      const held = keptEntry(key);
      const shown = getState().recordLabel;
      // What stays on screen while Apple is read.
      const visible =
        (held?.page as RecordLabel | undefined) ??
        (shown.id === id && shown.status === "success"
          ? shown.page
          : undefined);
      setRecordLabelState(
        visible
          ? { status: "success", id, page: visible }
          : { status: "loading", id },
      );
      if (held && !options.refresh && !isOld(held)) return visible;
      try {
        const page = await loadRecordLabel(requireMusic(), id);
        if (!current()) return settleDropped();
        keep(key, page);
        setRecordLabelState({ status: "success", id, page });
        return page;
      } catch (error) {
        if (!current()) return settleDropped();
        if (!visible) {
          setRecordLabelState({
            status: "error",
            id,
            error: safeErrorMessage(error),
          });
        }
        throw error;
      }
    },
    async loadActivity(
      id: string,
      options: LoadOptions = {},
    ): Promise<Activity | undefined> {
      const account = accountGeneration();
      const requestId = ++activityRequestId;
      const current = (): boolean =>
        requestId === activityRequestId && account === accountGeneration();
      const settleDropped = (): undefined => {
        if (
          requestId === activityRequestId &&
          leftUnsettled(getState().activity, id)
        ) {
          setActivityState({ status: "error", id, error: INTERRUPTED_MESSAGE });
        }
      };
      const key = `activity:${id}`;
      const held = keptEntry(key);
      const shown = getState().activity;
      const visible =
        (held?.page as Activity | undefined) ??
        (shown.id === id && shown.status === "success"
          ? shown.page
          : undefined);
      setActivityState(
        visible
          ? { status: "success", id, page: visible }
          : { status: "loading", id },
      );
      if (held && !options.refresh && !isOld(held)) return visible;
      try {
        const page = await loadActivity(requireMusic(), id);
        if (!current()) return settleDropped();
        // A page with lookups missing never replaces a whole one.
        if (page.partial && held) return visible;
        if (!page.partial) keep(key, page);
        setActivityState({ status: "success", id, page });
        return page;
      } catch (error) {
        if (!current()) return settleDropped();
        if (!visible) {
          setActivityState({
            status: "error",
            id,
            error: safeErrorMessage(error),
          });
        }
        throw error;
      }
    },
    async loadSongInfo(track: Track): Promise<SongInfo | undefined> {
      const account = accountGeneration();
      const requestId = ++songInfoRequestId;
      const current = (): boolean =>
        requestId === songInfoRequestId && account === accountGeneration();
      const settleDropped = (): undefined => {
        if (
          requestId === songInfoRequestId &&
          leftUnsettled(getState().songInfo, track.id)
        ) {
          setSongInfoState({
            status: "error",
            id: track.id,
            error: INTERRUPTED_MESSAGE,
          });
        }
      };
      setSongInfoState({ status: "loading", id: track.id });
      try {
        const info = await loadSongInfo(requireMusic(), track);
        if (!current()) return settleDropped();
        setSongInfoState({ status: "success", id: track.id, info });
        return info;
      } catch (error) {
        if (!current()) return settleDropped();
        setSongInfoState({
          status: "error",
          id: track.id,
          error: safeErrorMessage(error),
        });
        throw error;
      }
    },
  };
}
