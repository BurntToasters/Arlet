import { invoke } from "@tauri-apps/api/core";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUpToLine,
  Clipboard,
  Copy,
  Disc3,
  FolderPlus,
  Forward,
  Info,
  LibraryBig,
  Link,
  ListPlus,
  Music2,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Scissors,
  Settings,
  Shuffle,
  SkipForward,
  SquareStack,
  Star,
  ThumbsDown,
  UserRound,
  X,
} from "lucide-preact";
import type { LucideIcon } from "lucide-preact";
import { useAppRouter } from "../app/context.tsx";
import { openSearch } from "../app/open-search.ts";
import { isEditableTarget } from "../app/shortcuts.ts";
import type { AppController } from "../app/controller.ts";
import {
  isLibraryTarget,
  ratingResourceType,
  trackRatingTarget,
} from "../app/ratings.ts";
import { idSource, type Track } from "../domain/music.ts";
import { isUnplayableAlbum } from "../musickit/normalize.ts";
import { catalogSongIdOf } from "../musickit/song-info.ts";
import type { TrackNavigation } from "../musickit/song-navigation.ts";
import type { Route } from "../routing/router.ts";
import { getState, ratingKey } from "../state.ts";
import { requestPlaylistDialog } from "./playlist-events.ts";
import { requestSongInfo } from "./SongInfoDialog.tsx";
import {
  reportActionError,
  reportNotice,
  reportQueueEdit,
} from "./action-errors.ts";
import { nameArtistLinks } from "./artist-links.ts";
import {
  CONTEXT_MENU_REQUEST,
  type ContextMenuRequestDetail,
} from "./context-menu-events.ts";
import { closeNowPlayingLeavingFullscreen } from "./window-fullscreen.ts";
import {
  closestContextTarget,
  ratingTargetOf,
  type ContextKind,
  type ContextTarget,
} from "./context-target.ts";

export interface MenuItem {
  id: string;
  label: string;
  shortcut?: string;
  icon: LucideIcon;
  disabled?: boolean;
  targetId?: string;
  /** Paste receives the click so it can require a trusted user gesture. */
  action: (event?: Event) => void;
}

/** A visual divider between groups. Arrow keys skip it. */
export interface MenuSeparator {
  separator: true;
  id: string;
}

export type MenuEntry = MenuItem | MenuSeparator;

export function isSeparator(entry: MenuEntry): entry is MenuSeparator {
  return "separator" in entry;
}

// A menu is built from the row's data alone. Its element is kept here, so
// "Play now" can press the row's own play button.
let menuRow: HTMLElement | null = null;
window.addEventListener(
  "contextmenu",
  (event) => {
    const node = event.target instanceof Element ? event.target : null;
    if (node?.closest(".context-menu")) return;
    menuRow = closestContextTarget(node);
  },
  true,
);
window.addEventListener(
  CONTEXT_MENU_REQUEST,
  (event) => {
    const { detail } = event as CustomEvent<ContextMenuRequestDetail>;
    menuRow = closestContextTarget(detail?.target ?? null);
  },
  true,
);

/** "Play now" on the song already playing: from the start, or on if paused. */
function replayCurrent(controller: AppController): void {
  const { status, current } = getState().playback;
  if (status === "loading") return;
  if (status !== "playing") {
    void controller.togglePlayback().catch(reportActionError);
  } else if (!current?.isLive) {
    void controller.seek(0).catch(reportActionError);
  }
}

/** A page opened from a menu would otherwise stay behind Now Playing. */
function leaveNowPlaying(): void {
  if (getState().ui.nowPlayingOpen) void closeNowPlayingLeavingFullscreen();
}

/** Moves the song to the head of Playing Next, wherever it is by now. */
function moveToTop(
  controller: AppController,
  queueIndex: number,
  trackId: string,
): void {
  const { queue, queueIndex: current } = getState().playback;
  const from =
    queue[queueIndex]?.id === trackId
      ? queueIndex
      : queue.findIndex((item, at) => at > current && item.id === trackId);
  if (from <= current + 1) return;
  reportQueueEdit(controller.moveQueueItem(from, current + 1, trackId));
}

/** Kinds whose Apple Music web link can be copied. */
const COPYABLE_KINDS: ReadonlySet<ContextKind> = new Set<ContextKind>([
  "track",
  "album",
  "artist",
  "playlist",
]);

function executeCommand(command: "cut" | "copy" | "paste" | "selectAll"): void {
  try {
    document.execCommand(command);
  } catch {
    // WebView2 may reject execCommand for an unfocused target. Clipboard
    // actions below still use the Tauri permissioned adapter where needed.
  }
}

function insertClipboardText(text: string): void {
  if (!text) return;
  try {
    if (document.execCommand("insertText", false, text)) return;
  } catch {
    // Fall through to the native input value path below.
  }
  const active = document.activeElement;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement
  ) {
    const start = active.selectionStart ?? active.value.length;
    const end = active.selectionEnd ?? start;
    active.value = `${active.value.slice(0, start)}${text}${active.value.slice(end)}`;
    active.setSelectionRange(start + text.length, start + text.length);
    active.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

/**
 * Joins item groups with one separator between each non-empty pair. Empty
 * groups are dropped, so the menu never starts or ends with a divider.
 */
function joinGroups(groups: readonly (readonly MenuItem[])[]): MenuEntry[] {
  const entries: MenuEntry[] = [];
  for (const group of groups) {
    if (!group.length) continue;
    if (entries.length) {
      // Keyed by the item that follows, so a rebuild does not remount the
      // dividers around items that did not change.
      entries.push({ separator: true, id: `separator-${group[0]?.id}` });
    }
    entries.push(...group);
  }
  return entries;
}

export function buildItems({
  controller,
  router,
  target,
  track,
  navigation,
  editable,
  selected,
  modal,
  selectionTracks,
  close,
  restoreFocus,
  restoreTarget,
}: {
  controller: AppController;
  router: ReturnType<typeof useAppRouter>;
  target: ContextTarget;
  track?: Track;
  navigation?: TrackNavigation;
  editable: boolean;
  selected: boolean;
  /** A dialog is open: nothing that leaves or covers it is offered. */
  modal: boolean;
  /** The songs of a 2+ selection that the row belongs to, in list order. */
  selectionTracks?: readonly Track[];
  close: () => void;
  restoreFocus: () => void;
  restoreTarget?: HTMLElement;
}): MenuEntry[] {
  const row = menuRow;
  const run =
    (action: () => void): (() => void) =>
    () => {
      close();
      // Focus goes back first; a dialog or page the action opens takes it on.
      restoreFocus();
      action();
    };
  const navigationItems: MenuItem[] = [
    {
      id: "back",
      label: "Back",
      shortcut: "Alt+Left",
      icon: ArrowLeft,
      action: run(router.back),
    },
    {
      id: "forward",
      label: "Forward",
      shortcut: "Alt+Right",
      icon: ArrowRight,
      action: run(router.forward),
    },
    {
      id: "refresh",
      label: "Refresh this page",
      shortcut: "Ctrl+R",
      icon: RefreshCw,
      action: run(() => {
        void controller.refreshCurrentData().catch(() => undefined);
      }),
    },
  ];

  const editItems: MenuItem[] = [];
  if (editable || selected) {
    editItems.push(
      {
        id: "cut",
        label: "Cut",
        shortcut: "Ctrl+X",
        icon: Scissors,
        disabled: !editable,
        action: run(() => executeCommand("cut")),
      },
      {
        id: "copy",
        label: "Copy",
        shortcut: "Ctrl+C",
        icon: Copy,
        action: run(() => {
          const text = window.getSelection()?.toString();
          if (text)
            void controller.copyText(text).catch(() => executeCommand("copy"));
          else executeCommand("copy");
        }),
      },
      {
        id: "paste",
        label: "Paste",
        shortcut: "Ctrl+V",
        icon: Clipboard,
        disabled: !editable,
        action: (event?: Event) => {
          // A synthetic click must not read the clipboard. The editable target
          // is rechecked after focus returns and again before insertion.
          if (event?.isTrusted !== true || !editable) {
            close();
            return;
          }
          restoreFocus();
          if (!isEditableTarget(document.activeElement)) {
            close();
            return;
          }
          close();
          void invoke<string>("paste_clipboard_text")
            .then((text: string) => {
              if (isEditableTarget(document.activeElement)) {
                insertClipboardText(text);
              }
            })
            .catch(() => undefined);
        },
      },
      {
        id: "select-all",
        label: "Select all",
        shortcut: "Ctrl+A",
        icon: SquareStack,
        disabled: !editable,
        action: run(() => executeCommand("selectAll")),
      },
    );
  }

  const appItems: MenuItem[] = [
    {
      id: "search",
      label: "Search Apple Music",
      shortcut: "Ctrl+K",
      icon: Search,
      action: run(openSearch),
    },
    {
      id: "settings",
      label: "Settings",
      icon: Settings,
      action: run(() => router.navigate({ kind: "settings" })),
    },
  ];

  const pageItems = modal ? [] : navigationItems;
  const shellItems = modal ? [] : appItems;

  // A row in a 2+ selection gets the bulk actions only. Single-song items
  // (navigation to its album or artist, station, queue removal) are left out.
  if (selectionTracks && selectionTracks.length > 1) {
    const tracks = selectionTracks;
    const count = tracks.length;
    const bulkPlayback: MenuItem[] = [
      {
        id: "play-next",
        label: `Play ${count} songs next`,
        icon: SkipForward,
        action: run(() => {
          void controller.playNextTracks(tracks).catch(reportActionError);
        }),
      },
      {
        id: "play-later",
        label: `Play ${count} songs later`,
        icon: Forward,
        action: run(() => {
          void controller.playLaterTracks(tracks).catch(reportActionError);
        }),
      },
      {
        id: "add-to-playlist",
        label: `Add ${count} songs to playlist…`,
        icon: ListPlus,
        action: run(() => {
          requestPlaylistDialog("picker", tracks, restoreTarget);
        }),
      },
    ];
    const bulkLibrary: MenuItem[] = [
      {
        id: "favorite",
        label: `Favorite ${count} songs`,
        icon: Star,
        action: run(() => {
          const targets = tracks.map((item) => trackRatingTarget(item));
          void controller.rateMany(targets, 1).catch(reportActionError);
        }),
      },
    ];
    return joinGroups([
      pageItems,
      editItems,
      bulkPlayback,
      bulkLibrary,
      shellItems,
    ]);
  }

  const playbackItems: MenuItem[] = [];
  const libraryItems: MenuItem[] = [];
  const goToItems: MenuItem[] = [];
  const createItems: MenuItem[] = [];
  const infoItems: MenuItem[] = [];

  if (track) {
    // Library-only songs have no catalog entry to read, so Get info is hidden.
    if (catalogSongIdOf(track)) {
      infoItems.push({
        id: "get-info",
        label: "Get info",
        icon: Info,
        action: run(() => requestSongInfo(track, restoreTarget)),
      });
    }
    const playNow = (): void => {
      const parentAction =
        target.parentKind === "playlist"
          ? controller.playPlaylist
          : target.parentKind === "album"
            ? controller.playAlbum
            : undefined;
      if (
        target.parentId &&
        target.parentIndex !== undefined &&
        typeof parentAction === "function"
      ) {
        void parentAction(
          target.parentId,
          target.parentSource,
          target.parentIndex,
          track.id,
        ).catch(reportActionError);
        return;
      }
      // "Play now" does what a click on the row does, so the queue or the list
      // stays. Without a row it plays the one song.
      if (row?.isConnected) {
        // The row holds another song by now: it and the queue are left alone.
        const held = row.dataset.contextId ?? row.dataset.contextTrackId;
        if (held !== track.id) return;
        const { current, stationPlaying } = getState().playback;
        // Any row of a station's own song: a click on it could start over.
        if (
          row.dataset.contextCurrent !== undefined ||
          (stationPlaying && current?.id === track.id)
        ) {
          replayCurrent(controller);
          return;
        }
        const button = row.querySelector<HTMLButtonElement>(
          "[data-row-play]:not(:disabled)",
        );
        if (button) {
          button.click();
          return;
        }
      }
      void statefulPlay(controller, track).catch(reportActionError);
    };
    const playable = target.playable !== false;
    const queueActions: MenuItem[] = [
      {
        id: "play-now",
        label: "Play now",
        icon: Play,
        action: run(playNow),
      },
      {
        id: "play-next",
        label: "Play next",
        icon: SkipForward,
        action: run(() => {
          void controller.playNextTracks([track]).catch(reportActionError);
        }),
      },
      {
        id: "play-later",
        label: "Play later",
        icon: Forward,
        action: run(() => {
          void controller.playLaterTracks([track]).catch(reportActionError);
        }),
      },
    ];
    if (playable) playbackItems.push(...queueActions);
    // A station comes from a catalog song; a library-only song has none.
    if (catalogSongIdOf(track) || idSource(track.id) !== "library") {
      playbackItems.push({
        id: "start-station",
        label: "Start station",
        icon: Radio,
        action: run(() => {
          void controller
            .startStation({
              kind: "song",
              id: track.id,
              catalogId: track.catalogId,
            })
            .catch(reportActionError);
        }),
      });
    }
    if (playable) {
      playbackItems.push({
        id: "add-to-playlist",
        label: "Add to playlist…",
        icon: ListPlus,
        action: run(() => {
          requestPlaylistDialog("picker", [track], restoreTarget);
        }),
      });
    }
    const queueIndex = target.queueIndex;
    if (queueIndex !== undefined) {
      const { queue, queueIndex: current } = getState().playback;
      // Not for the song already next, nor for an Autoplay song.
      if (queueIndex > current + 1 && queue[queueIndex]?.autoplay !== true) {
        playbackItems.push({
          id: "move-to-top",
          label: "Move to top",
          icon: ArrowUpToLine,
          action: run(() => moveToTop(controller, queueIndex, track.id)),
        });
      }
      playbackItems.push({
        id: "remove-from-queue",
        label: "Remove from queue",
        icon: X,
        action: run(() => {
          reportQueueEdit(controller.removeQueueItem(queueIndex, track.id));
        }),
      });
    }

    const trackNavigation = navigation ?? {
      album: track.albumRef,
      artists: track.artistRefs ?? [],
    };
    if (trackNavigation.album) {
      const album = trackNavigation.album;
      goToItems.push({
        id: "go-to-album",
        label: album.name ? `Go to album: ${album.name}` : "Go to album",
        icon: Disc3,
        targetId: album.id,
        action: run(() => {
          leaveNowPlaying();
          router.navigate({
            kind: "album",
            id: album.id,
            ...(album.source === "catalog" ? { source: "catalog" } : {}),
          });
        }),
      });
    }
    // The same artist can be listed twice with one source; one entry each.
    const artists = nameArtistLinks(
      trackNavigation.artists,
      track.artistName,
    ).filter(
      (artist, index, all) =>
        all.findIndex(
          (other) => other.id === artist.id && other.source === artist.source,
        ) === index,
    );
    const artistCounts = new Map<string, number>();
    for (const artist of artists) {
      artistCounts.set(artist.id, (artistCounts.get(artist.id) ?? 0) + 1);
    }
    for (const artist of artists) {
      goToItems.push({
        id: `go-to-artist-${encodeURIComponent(artist.id)}${
          artistCounts.get(artist.id) === 1 ? "" : `-${artist.source}`
        }`,
        label: artist.name ? `Go to artist: ${artist.name}` : "Go to artist",
        icon: UserRound,
        targetId: artist.id,
        action: run(() => {
          leaveNowPlaying();
          router.navigate({
            kind: "artist",
            id: artist.id,
            ...(artist.source === "catalog" ? { source: "catalog" } : {}),
          });
        }),
      });
    }
  }

  if (target.kind === "album" && target.artistRefs?.length) {
    const artists = nameArtistLinks(
      target.artistRefs,
      target.artistName,
    ).filter(
      (artist, index, all) =>
        all.findIndex(
          (other) => other.id === artist.id && other.source === artist.source,
        ) === index,
    );
    const artistCounts = new Map<string, number>();
    for (const artist of artists) {
      artistCounts.set(artist.id, (artistCounts.get(artist.id) ?? 0) + 1);
    }
    for (const artist of artists) {
      goToItems.push({
        id: `go-to-artist-${encodeURIComponent(artist.id)}${
          artistCounts.get(artist.id) === 1 ? "" : `-${artist.source}`
        }`,
        label: artist.name ? `Go to artist: ${artist.name}` : "Go to artist",
        icon: UserRound,
        targetId: artist.id,
        action: run(() => {
          leaveNowPlaying();
          router.navigate({
            kind: "artist",
            id: artist.id,
            ...(artist.source === "catalog" ? { source: "catalog" } : {}),
          });
        }),
      });
    }
  }

  const ratingTarget = ratingTargetOf(target);
  const ratingType = ratingTarget && ratingResourceType(ratingTarget);
  if (ratingTarget && ratingType) {
    const liked = getState().ratings[ratingKey(ratingType, ratingTarget.id)];
    // Toggle against the value at click time, not at menu build time.
    const toggle = (value: 1 | -1): (() => void) =>
      run(() => {
        const current =
          getState().ratings[ratingKey(ratingType, ratingTarget.id)];
        void controller.rate(ratingTarget, current === value ? 0 : value);
      });
    libraryItems.push(
      {
        id: "favorite",
        label: liked === 1 ? "Undo favorite" : "Favorite",
        icon: Star,
        action: toggle(1),
      },
      {
        id: "dislike",
        label: liked === -1 ? "Remove dislike" : "Dislike",
        icon: ThumbsDown,
        action: toggle(-1),
      },
    );
    if (!isLibraryTarget(ratingTarget) && target.source !== "library") {
      libraryItems.push({
        id: "add-to-library",
        label: "Add to library",
        icon: LibraryBig,
        action: run(() => {
          void controller.addToLibrary(ratingTarget);
        }),
      });
    }
  }

  if (target.route) {
    goToItems.push({
      id: "open-resource",
      label: `Open ${target.route.kind}`,
      icon: Music2,
      action: run(() => router.navigate(target.route as Route)),
    });
  }

  const playlistId =
    target.kind === "playlist"
      ? target.id
      : target.route?.kind === "playlist"
        ? target.route.id
        : undefined;
  if (playlistId) {
    const source =
      target.source ??
      (target.route?.kind === "playlist" ? target.route.source : undefined) ??
      "library";
    const pinned = controller.isPinned(playlistId);
    goToItems.push({
      id: pinned ? "unpin-playlist" : "pin-playlist",
      label: pinned ? "Unpin playlist" : "Pin playlist",
      icon: pinned ? PinOff : Pin,
      action: run(() => {
        if (pinned) void controller.unpin(playlistId).catch(reportActionError);
        else
          void controller
            .togglePin(playlistId, source)
            .catch(reportActionError);
      }),
    });
  }

  const catalogUrl = target.catalogUrl;
  if (catalogUrl && target.kind && COPYABLE_KINDS.has(target.kind)) {
    goToItems.push({
      id: "copy-link",
      label: "Copy Apple Music link",
      icon: Link,
      action: run(() => {
        // Through the controller, so a busy clipboard times out into the error toast.
        void controller
          .copyText(catalogUrl)
          .then(() => reportNotice("Link copied."))
          .catch(() => reportActionError("Could not copy the link."));
      }),
    });
  }

  if (
    target.kind === "playlist" &&
    target.editInAppleMusic === true &&
    target.id &&
    target.source !== "catalog"
  ) {
    const playlistId = target.id;
    goToItems.push({
      id: "edit-in-apple-music",
      label: "Edit in Apple Music",
      icon: Pencil,
      action: run(() => {
        void controller
          .openPlaylistInAppleMusic(playlistId)
          .catch(() => reportActionError("Could not open Apple Music."));
      }),
    });
  }

  // An album with nothing to stream offers no Play or Shuffle.
  const unplayableAlbum =
    target.kind === "album" &&
    target.id !== undefined &&
    isUnplayableAlbum(target.id);
  if (
    (target.kind === "playlist" || target.kind === "album") &&
    target.id &&
    !unplayableAlbum
  ) {
    const kind = target.kind;
    const collectionId = target.id;
    const source =
      target.source ??
      (target.route?.kind === "playlist" || target.route?.kind === "album"
        ? target.route.source
        : undefined) ??
      "library";
    playbackItems.push(
      {
        id: "play-now",
        label: "Play now",
        icon: Play,
        action: run(() => {
          void controller
            .playCollection(kind, collectionId, source, 0)
            .catch(reportActionError);
        }),
      },
      {
        id: "shuffle-collection",
        label: "Shuffle",
        icon: Shuffle,
        action: run(() => {
          void controller
            .playCollection(kind, collectionId, source, 0, { shuffle: true })
            .catch(reportActionError);
        }),
      },
      {
        id: "play-next-collection",
        label: "Play next",
        icon: SkipForward,
        action: run(() => {
          void controller
            .queueCollection(kind, collectionId, source, "next")
            .catch(reportActionError);
        }),
      },
      {
        id: "play-later-collection",
        label: "Play later",
        icon: Forward,
        action: run(() => {
          void controller
            .queueCollection(kind, collectionId, source, "later")
            .catch(reportActionError);
        }),
      },
    );
  }

  if (target.kind === "artist" && target.id) {
    const artistId = target.id;
    playbackItems.push({
      id: "start-station",
      label: "Start station",
      icon: Radio,
      action: run(() => {
        void controller
          .startStation({
            kind: "artist",
            id: artistId,
            catalogId: target.catalogId,
            source: target.source,
          })
          .catch(reportActionError);
      }),
    });
  }

  if (target.kind === "playlist" || target.kind === "folder" || !target.kind) {
    // Right-clicking a folder creates inside it; elsewhere the root is used.
    const parentFolderId = target.kind === "folder" ? target.id : undefined;
    createItems.push(
      {
        id: "new-playlist",
        label: "New playlist",
        icon: Plus,
        action: run(() => {
          requestPlaylistDialog("create", [], restoreTarget, parentFolderId);
        }),
      },
      {
        id: "new-folder",
        label: "New playlist folder",
        icon: FolderPlus,
        action: run(() =>
          requestPlaylistDialog("folder", [], restoreTarget, parentFolderId),
        ),
      },
    );
  }

  return joinGroups([
    pageItems,
    editItems,
    playbackItems,
    libraryItems,
    goToItems,
    infoItems,
    // A second playlist dialog would replace the one being filled in.
    modal ? [] : createItems,
    shellItems,
  ]);
}

async function statefulPlay(
  controller: AppController,
  track: Track,
): Promise<void> {
  await controller.playTracks([track]);
}
