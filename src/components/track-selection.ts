import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { shortcutLetter } from "../app/shortcuts.ts";
import type { Track } from "../domain/music.ts";
import { focusFirstSongRow, moveSongRowFocus } from "./VirtualList.tsx";

/** Drag type for song rows. Its payload is a JSON array of track ids. */
export const TRACK_DRAG_TYPE = "application/x-arlet-tracks";

/**
 * The selection of the song list on screen, when it holds 2 or more songs.
 * `owner` is that list's panel, so a row with the same song in another panel
 * (the queue drawer, say) does not pick up the selection.
 */
let activeSelection:
  { tracks: readonly Track[]; owner: HTMLElement | null } | undefined;

export function setActiveSelection(
  tracks: readonly Track[] | undefined,
  owner: HTMLElement | null = null,
): void {
  activeSelection = tracks && tracks.length > 1 ? { tracks, owner } : undefined;
}

/**
 * The selected songs, in list order, when `from` is a selected row of the
 * selecting list and holds `trackId`, with 2 or more rows selected. Undefined
 * otherwise, so a single row keeps its menu.
 */
export function activeSelectionFor(
  trackId: string,
  from: Element | null,
): Track[] | undefined {
  const active = activeSelection;
  if (!active || !from || !active.owner?.contains(from)) return undefined;
  // Another copy of a selected song is a different row.
  if (!from.closest("li")?.classList.contains("is-selected")) return undefined;
  if (!active.tracks.some((track) => track.id === trackId)) return undefined;
  return [...active.tracks];
}

/** The songs of the drag in progress, from dragstart to dragend. */
let dragPayload: readonly Track[] | undefined;

export function startTrackDrag(tracks: readonly Track[]): void {
  dragPayload = tracks;
}

export function endTrackDrag(): void {
  dragPayload = undefined;
}

export function draggedTracks(): readonly Track[] | undefined {
  return dragPayload;
}

/**
 * True when a drag carries songs. Only the type list is read, because a
 * dragover handler cannot read the data.
 */
export function isTrackDrag(
  dataTransfer: DataTransfer | null | undefined,
): boolean {
  return Boolean(
    dataTransfer && Array.from(dataTransfer.types).includes(TRACK_DRAG_TYPE),
  );
}

export interface TrackSelection {
  /** The selected songs, in list order. */
  tracks: Track[];
  /** `index` is the row's position in `tracks`. */
  isSelected: (index: number) => boolean;
  /**
   * Ctrl or Meta toggles a row, Shift selects the range from the anchor. A
   * plain click only moves the anchor. Returns true when the click was a
   * selection gesture, so the row must not play.
   */
  handleClick: (event: MouseEvent, index: number) => boolean;
  selectAll: () => void;
  clear: () => void;
  /** Ctrl+A selects the loaded rows; Escape clears a selection. */
  onKeyDown: (event: KeyboardEvent) => void;
  /** Callback ref for the list panel the selection belongs to. */
  setPanel: (node: HTMLElement | null) => void;
}

/**
 * One key per row: the song id and which copy of it this is, so two copies
 * select separately and a selection survives a sort or a reload.
 */
function rowKeys(tracks: readonly Track[]): string[] {
  const copies = new Map<string, number>();
  return tracks.map((track) => {
    const copy = copies.get(track.id) ?? 0;
    copies.set(track.id, copy + 1);
    return `${copy}:${track.id}`;
  });
}

/**
 * Multi-select for one song list. The selection is kept by row key, so it
 * survives rows leaving the DOM. `scope` names the list (section or album
 * or playlist); a change of scope clears the selection.
 */
export function useTrackSelection(
  tracks: readonly Track[],
  scope: string,
): TrackSelection {
  const [keys, setKeys] = useState<ReadonlySet<string>>(() => new Set());
  const anchorRef = useRef<string | undefined>(undefined);
  const panelRef = useRef<HTMLElement | null>(null);
  const activeControl = useRef<HTMLElement | null>(null);
  const activeRow = useRef<{ id?: string; role: string }>({ role: "play" });
  const rovingTarget = (panel: HTMLElement): HTMLElement | null => {
    const current = activeControl.current;
    if (current?.isConnected && panel.contains(current)) return current;
    const preferred = activeRow.current;
    let fallback: HTMLElement | null = null;
    for (const shell of panel.querySelectorAll<HTMLElement>(
      ".song-row-shell",
    )) {
      const play = shell.querySelector<HTMLElement>(
        '[data-row-control="play"]:not(:disabled)',
      );
      if (!play) continue;
      const id = shell.getAttribute("data-context-id") ?? undefined;
      if (preferred.id && id === preferred.id) {
        const roleControl = shell.querySelector<HTMLElement>(
          `[data-row-control="${preferred.role}"]:not(:disabled)`,
        );
        if (roleControl) return roleControl;
      }
      fallback ??= play;
    }
    return fallback;
  };
  const applyTabStop = (
    panel: HTMLElement,
    target: HTMLElement | null,
  ): void => {
    for (const control of panel.querySelectorAll<HTMLElement>(
      "ol.library-track-list li .song-row-shell button",
    )) {
      const value = control === target ? 0 : -1;
      if (control.tabIndex !== value) control.tabIndex = value;
    }
  };
  const setPanel = useCallback((node: HTMLElement | null) => {
    panelRef.current = node;
  }, []);
  const rows = useMemo(() => rowKeys(tracks), [tracks]);
  const selected = useMemo(
    () => tracks.filter((_, index) => keys.has(rows[index] as string)),
    [tracks, rows, keys],
  );

  useLayoutEffect(() => {
    anchorRef.current = undefined;
    activeControl.current = null;
    activeRow.current = { role: "play" };
    setKeys((current) => (current.size ? new Set() : current));
  }, [scope]);

  useLayoutEffect(() => {
    const panel = panelRef.current;
    if (!panel) return undefined;
    const sync = (): void => {
      const target = rovingTarget(panel);
      activeControl.current = target;
      applyTabStop(panel, target);
    };
    sync();
    const onFocusIn = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !panel.contains(target)) return;
      const control = target.closest<HTMLElement>("[data-row-control]");
      const shell = control?.closest<HTMLElement>(".song-row-shell");
      if (!control || !shell) return;
      activeControl.current = control;
      activeRow.current = {
        id: shell.getAttribute("data-context-id") ?? undefined,
        role: control.getAttribute("data-row-control") ?? "play",
      };
      applyTabStop(panel, control);
    };
    panel.addEventListener("focusin", onFocusIn);
    const scroller = panel.closest<HTMLElement>(".content-scroll");
    let frame = 0;
    const onScroll = (): void => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const active = activeControl.current;
        if (active?.isConnected && panel.contains(active)) return;
        sync();
      });
    };
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      panel.removeEventListener("focusin", onFocusIn);
      scroller?.removeEventListener("scroll", onScroll);
      if (frame) window.cancelAnimationFrame(frame);
    };
  });

  // Drops selected rows that a filter or a new sort has hidden.
  useLayoutEffect(() => {
    if (!tracks.length) return;
    setKeys((current) => {
      if (current.size === 0) return current;
      const loaded = new Set(rows);
      const kept = new Set([...current].filter((key) => loaded.has(key)));
      return kept.size === current.size ? current : kept;
    });
  }, [tracks, rows]);

  // Read by the context menu and by dragstart, so it follows every change.
  useLayoutEffect(() => {
    setActiveSelection(selected, panelRef.current);
  }, [selected]);
  useLayoutEffect(() => () => setActiveSelection(undefined), []);

  const selectAll = (): void => {
    if (!tracks.length) return;
    anchorRef.current = rows[0];
    setKeys(new Set(rows));
  };

  const clear = (): void => {
    const anchor = anchorRef.current;
    anchorRef.current = undefined;
    setKeys((current) => (current.size ? new Set() : current));
    const panel = panelRef.current;
    if (!panel) return;
    const id = anchor?.slice(anchor.indexOf(":") + 1);
    const shell = id
      ? Array.from(panel.querySelectorAll<HTMLElement>(".song-row-shell")).find(
          (node) => node.getAttribute("data-context-id") === id,
        )
      : undefined;
    const control = shell?.querySelector<HTMLElement>(
      '[data-row-control="play"]:not(:disabled), [data-row-control]:not(:disabled)',
    );
    if (control) control.focus({ preventScroll: true });
    else focusFirstSongRow(panel);
  };

  const handleClick = (event: MouseEvent, index: number): boolean => {
    const key = rows[index];
    if (key === undefined) return false;
    const toggle = event.ctrlKey || event.metaKey;
    if (!toggle && !event.shiftKey) {
      anchorRef.current = key;
      return false;
    }
    if (event.shiftKey) {
      const anchorIndex = anchorRef.current
        ? rows.indexOf(anchorRef.current)
        : -1;
      // Without a usable anchor, Shift starts a selection at this row.
      if (anchorIndex < 0) {
        anchorRef.current = key;
        setKeys(new Set([key]));
        return true;
      }
      const from = Math.min(anchorIndex, index);
      const to = Math.max(anchorIndex, index);
      const range = rows.slice(from, to + 1);
      setKeys(toggle ? new Set([...keys, ...range]) : new Set(range));
      return true;
    }
    anchorRef.current = key;
    setKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    return true;
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      shortcutLetter(event) === "a"
    ) {
      if (!tracks.length) return;
      event.preventDefault();
      selectAll();
      return;
    }
    if (event.key === "Escape" && keys.size > 0) {
      event.preventDefault();
      clear();
      return;
    }
    const panel = panelRef.current;
    if (panel && moveSongRowFocus(panel, event)) event.preventDefault();
  };

  return {
    tracks: selected,
    isSelected: (index) => keys.has(rows[index] ?? ""),
    handleClick,
    selectAll,
    clear,
    onKeyDown,
    setPanel,
  };
}
