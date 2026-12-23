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

/** Loaded label, activity, and curator pages kept so Back shows them at once. */
const KEPT_PAGES = 6;
const INTERRUPTED_MESSAGE = "A sign-in interrupted this page. Try again.";

interface LoadOptions {
  /** Read Apple again instead of showing the kept page. */
  refresh?: boolean;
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
  const kept = new Map<string, unknown>();
  let keptAccount = 0;
  const pages = (): Map<string, unknown> => {
    if (keptAccount !== accountGeneration()) {
      kept.clear();
      keptAccount = accountGeneration();
    }
    return kept;
  };
  const keep = (key: string, page: unknown): void => {
    const held = pages();
    held.delete(key);
    held.set(key, page);
    for (const oldest of held.keys()) {
      if (held.size <= KEPT_PAGES) break;
      held.delete(oldest);
    }
  };
  const keptPage = <T>(key: string, options: LoadOptions): T | undefined => {
    const held = pages();
    if (options.refresh) held.delete(key);
    const page = held.get(key) as T | undefined;
    if (page) keep(key, page);
    return page;
  };
  /** Adds a further page to the kept curator whose cursor asked for it. */
  const extendKeptCurator = (
    cursor: string,
    more: CuratorPlaylistsPage,
  ): void => {
    for (const [key, value] of pages()) {
      const page = value as CuratorPage;
      if (!key.startsWith("curator:") || page.next !== cursor) continue;
      const seen = new Set(page.playlists.map((playlist) => playlist.id));
      // A new object: the open view still adds its own copy to the old one.
      keep(key, {
        ...page,
        playlists: [
          ...page.playlists,
          ...more.playlists.filter((playlist) => !seen.has(playlist.id)),
        ],
        next: more.next,
      });
      return;
    }
  };

  return {
    /** Drops every kept page; for an explicit refresh. */
    forgetPages(): void {
      kept.clear();
    },
    async loadCurator(
      id: string,
      kind: CuratorKind,
      options: LoadOptions = {},
    ): Promise<CuratorPage> {
      const key = `curator:${kind}:${id}`;
      const held = keptPage<CuratorPage>(key, options);
      if (held) return held;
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
      const held = keptPage<RecordLabel>(key, options);
      if (held) {
        setRecordLabelState({ status: "success", id, page: held });
        return held;
      }
      setRecordLabelState({ status: "loading", id });
      try {
        const page = await loadRecordLabel(requireMusic(), id);
        if (!current()) return settleDropped();
        keep(key, page);
        setRecordLabelState({ status: "success", id, page });
        return page;
      } catch (error) {
        if (!current()) return settleDropped();
        setRecordLabelState({
          status: "error",
          id,
          error: safeErrorMessage(error),
        });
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
      const held = keptPage<Activity>(key, options);
      if (held) {
        setActivityState({ status: "success", id, page: held });
        return held;
      }
      setActivityState({ status: "loading", id });
      try {
        const page = await loadActivity(requireMusic(), id);
        if (!current()) return settleDropped();
        if (!page.partial) keep(key, page);
        setActivityState({ status: "success", id, page });
        return page;
      } catch (error) {
        if (!current()) return settleDropped();
        setActivityState({
          status: "error",
          id,
          error: safeErrorMessage(error),
        });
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
