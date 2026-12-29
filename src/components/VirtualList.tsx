import {
  Fragment,
  type ComponentChildren,
  type JSX,
  type RefObject,
} from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";

/** Lists at or below this size render in full. */
export const VIRTUALIZE_THRESHOLD = 200;
const OVERSCAN_ROWS = 8;

interface Window {
  start: number;
  end: number;
  /** Row height the spacer rows were rendered with. */
  height: number;
}

export interface VirtualListProps<T> {
  items: readonly T[];
  getKey: (item: T, index: number) => string;
  renderRow: (item: T, index: number) => ComponentChildren;
  /** Renders one `<li>`. Fallback height is used until a row is measured. */
  rowHeight?: number;
  className?: string;
  "aria-label"?: string;
  /** Ancestor that scrolls the list. Defaults to the main content scroller. */
  scrollParentSelector?: string;
  /**
   * Row to bring to the top of the scroller when the list mounts. Later
   * changes do not scroll, so a list that stays mounted keeps its place.
   */
  revealIndex?: number;
}

export function scrollParent(
  element: HTMLElement,
  selector: string,
): HTMLElement | null {
  return element.closest<HTMLElement>(selector);
}

/**
 * Runs `callback` at most once per animation frame, so a burst of scroll or
 * resize events costs one measurement.
 */
export function frameScheduler(callback: () => void): {
  schedule: () => void;
  cancel: () => void;
} {
  let frame = 0;
  return {
    schedule: () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        callback();
      });
    },
    cancel: () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      frame = 0;
    },
  };
}

export interface FocusedItem {
  index: number;
  key: string;
  /** Position of the focused control within the item, in DOM order. */
  control?: number;
}

const ITEM_CONTROL = "button, a[href], summary, [tabindex]";

function controlOfItem(item: Element, target: EventTarget | null): number {
  if (!(target instanceof Element)) return -1;
  const control = target.closest(ITEM_CONTROL);
  if (!control || !item.contains(control)) return -1;
  return Array.from(item.querySelectorAll(ITEM_CONTROL)).indexOf(control);
}

/**
 * The item holding focus inside `root`, found by its `aria-posinset`, so a
 * virtual list or grid can keep it mounted while it is scrolled out of view.
 * It also tracks focus before a list turns virtual and the focused control.
 */
export function useFocusedItem(
  root: RefObject<HTMLElement | null>,
  virtual: boolean,
  keyAt: (index: number) => string | undefined,
): FocusedItem | undefined {
  const [focused, setFocused] = useState<FocusedItem>();
  const keyAtRef = useRef(keyAt);
  keyAtRef.current = keyAt;
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return undefined;
    const onFocusIn = (event: Event): void => {
      const item = (event.target as Element).closest?.("[aria-posinset]");
      if (!item || !element.contains(item)) return;
      const index = Number(item.getAttribute("aria-posinset")) - 1;
      const key = keyAtRef.current(index);
      if (key === undefined) return;
      const control = controlOfItem(item, event.target);
      setFocused((current) =>
        current?.index === index &&
        current.key === key &&
        current.control === (control >= 0 ? control : undefined)
          ? current
          : {
              index,
              key,
              ...(control >= 0 ? { control } : {}),
            },
      );
    };
    const onFocusOut = (event: Event): void => {
      const next = (event as FocusEvent).relatedTarget;
      if (next instanceof Node && element.contains(next)) return;
      // A window that loses focus keeps its focused element.
      if (!next && document.activeElement === event.target) return;
      setFocused(undefined);
    };
    element.addEventListener("focusin", onFocusIn);
    element.addEventListener("focusout", onFocusOut);
    return () => {
      element.removeEventListener("focusin", onFocusIn);
      element.removeEventListener("focusout", onFocusOut);
    };
    // `virtual` is part of the signature for callers; tracking starts before.
  }, [root, virtual]);
  return focused;
}

/** Where the focused item is now, or -1 once it left the list. */
export function focusedIndex<T>(
  focused: FocusedItem | undefined,
  items: readonly T[],
  getKey: (item: T, index: number) => string,
): number {
  if (!focused) return -1;
  const same = items[focused.index];
  if (same !== undefined && getKey(same, focused.index) === focused.key) {
    return focused.index;
  }
  return items.findIndex((item, index) => getKey(item, index) === focused.key);
}

/** Tells assistive tech each mounted item's place in the whole list. */
export function setPositions(
  elements: ArrayLike<Element>,
  indices: readonly number[],
  total: number,
): void {
  for (let at = 0; at < elements.length; at += 1) {
    const element = elements[at] as Element;
    element.setAttribute("aria-setsize", String(total));
    element.setAttribute("aria-posinset", String((indices[at] ?? at) + 1));
  }
}

const SONG_LIST = "ol.library-track-list";
const ROW_CONTROL = "button, a[href], summary";
const pendingRowFocus = new WeakMap<HTMLElement, number>();

function songLists(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(SONG_LIST)).filter(
    (list) => list.querySelector(":scope > li:not([aria-hidden])") !== null,
  );
}

function rowItems(list: HTMLElement): HTMLElement[] {
  return Array.from(
    list.querySelectorAll<HTMLElement>(":scope > li:not([aria-hidden])"),
  );
}

function rowCountOf(list: HTMLElement): number {
  const size = Number(rowItems(list)[0]?.getAttribute("aria-setsize"));
  return Number.isInteger(size) && size > 0 ? size : rowItems(list).length;
}

function rowAt(list: HTMLElement, index: number): HTMLElement | undefined {
  const rows = rowItems(list);
  return (
    rows.find(
      (row) => Number(row.getAttribute("aria-posinset")) === index + 1,
    ) ?? rows[index]
  );
}

function rowHeightOf(list: HTMLElement): number {
  const row = rowItems(list)[0];
  return row && row.offsetHeight > 0 ? row.offsetHeight : 65;
}

function rowControl(row: HTMLElement, role: string): HTMLElement | undefined {
  const preferred = row.querySelector<HTMLElement>(
    `[data-row-control="${role}"]`,
  );
  if (preferred && !preferred.matches(":disabled")) return preferred;
  return Array.from(row.querySelectorAll<HTMLElement>(ROW_CONTROL)).find(
    (control) => !control.matches(":disabled"),
  );
}

function rowPlayable(row: HTMLElement): boolean {
  const play = row.querySelector<HTMLElement>("[data-row-play]");
  return Boolean(play && !play.matches(":disabled"));
}

function scrollRowIntoView(list: HTMLElement, index: number): void {
  const scroller = scrollParent(list, ".content-scroll");
  if (!scroller) return;
  const view = scroller.getBoundingClientRect();
  const row = rowAt(list, index);
  let top: number;
  let bottom: number;
  if (row) {
    const rect = row.getBoundingClientRect();
    top = rect.top;
    bottom = rect.bottom;
  } else {
    const height = rowHeightOf(list);
    top = list.getBoundingClientRect().top + index * height;
    bottom = top + height;
  }
  const margin = 8;
  if (top < view.top + margin) {
    scroller.scrollTop += top - (view.top + margin);
  } else if (bottom > view.bottom - margin) {
    scroller.scrollTop += bottom - (view.bottom - margin);
  }
}

interface RowSpot {
  list: HTMLElement;
  index: number;
}

function locateRow(
  lists: readonly HTMLElement[],
  counts: readonly number[],
  position: number,
): RowSpot | undefined {
  let offset = 0;
  for (let index = 0; index < lists.length; index += 1) {
    const list = lists[index];
    const count = counts[index] ?? 0;
    if (!list) return undefined;
    if (position < offset + count) {
      return { list, index: position - offset };
    }
    offset += count;
  }
  return undefined;
}

function seekSongRow(
  panel: HTMLElement,
  lists: readonly HTMLElement[],
  counts: readonly number[],
  start: number,
  direction: 1 | -1,
  role: string,
): void {
  const total = counts.reduce((sum, count) => sum + count, 0);
  const token = (pendingRowFocus.get(panel) ?? 0) + 1;
  pendingRowFocus.set(panel, token);
  const scan = (position: number, attempt: number): void => {
    if (pendingRowFocus.get(panel) !== token) return;
    if (position < 0 || position >= total) return;
    const spot = locateRow(lists, counts, position);
    if (!spot) return;
    const mounted = rowAt(spot.list, spot.index);
    if (!mounted) {
      if (attempt >= 24) return;
      scrollRowIntoView(spot.list, spot.index);
      window.setTimeout(() => scan(position, attempt + 1), 16);
      return;
    }
    if (!rowPlayable(mounted)) {
      scan(position + direction, 0);
      return;
    }
    scrollRowIntoView(spot.list, spot.index);
    rowControl(mounted, role)?.focus({ preventScroll: true });
  };
  scan(start, 0);
}

/**
 * Keyboard movement inside the song lists of one panel: Up and Down move to
 * the same control in the next playable row, Home and End to the ends, and
 * Left and Right between the controls of the focused row. Returns true when
 * the key was used.
 */
export function moveSongRowFocus(
  panel: HTMLElement,
  event: KeyboardEvent,
): boolean {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  ) {
    return false;
  }
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !panel.contains(active)) {
    return false;
  }
  const row = active.closest<HTMLElement>("li");
  if (!row) return false;
  if (
    row.closest(SONG_LIST) === null ||
    row.getAttribute("aria-hidden") === "true"
  ) {
    return false;
  }
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const control = active.closest<HTMLElement>(ROW_CONTROL);
    if (!control) return false;
    const controls = Array.from(
      row.querySelectorAll<HTMLElement>(ROW_CONTROL),
    ).filter((node) => !node.matches(":disabled"));
    const at = controls.indexOf(control);
    if (at < 0) return false;
    const next = controls[at + (event.key === "ArrowRight" ? 1 : -1)];
    if (next) next.focus({ preventScroll: true });
    return true;
  }
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
    return false;
  }
  const lists = songLists(panel);
  if (!lists.length) return false;
  const list = row.parentElement;
  const listIndex = list ? lists.indexOf(list as HTMLElement) : -1;
  if (listIndex < 0) return false;
  const counts = lists.map(rowCountOf);
  const total = counts.reduce((sum, count) => sum + count, 0);
  if (total === 0) return false;
  const posinset = Number(row.getAttribute("aria-posinset")) - 1;
  const inList =
    Number.isInteger(posinset) && posinset >= 0
      ? posinset
      : rowItems(list as HTMLElement).indexOf(row);
  const base = counts
    .slice(0, listIndex)
    .reduce((sum, count) => sum + count, 0);
  const current = base + inList;
  let target: number;
  let direction: 1 | -1;
  if (event.key === "ArrowDown") {
    target = current + 1;
    direction = 1;
  } else if (event.key === "ArrowUp") {
    target = current - 1;
    direction = -1;
  } else if (event.key === "Home") {
    target = 0;
    direction = 1;
  } else {
    target = total - 1;
    direction = -1;
  }
  if (target < 0 || target >= total) return true;
  const role =
    active
      .closest<HTMLElement>("[data-row-control]")
      ?.getAttribute("data-row-control") ?? "play";
  seekSongRow(panel, lists, counts, target, direction, role);
  return true;
}

/** Focuses the first playable row of the panel, scrolling it in if needed. */
export function focusFirstSongRow(panel: HTMLElement): boolean {
  const lists = songLists(panel);
  if (!lists.length) return false;
  const counts = lists.map(rowCountOf);
  if (counts.reduce((sum, count) => sum + count, 0) === 0) return false;
  seekSongRow(panel, lists, counts, 0, 1, "play");
  return true;
}

/**
 * An `<ol>` that renders only the rows inside the scroll viewport (plus
 * overscan) once a list is large. Spacer rows keep the scrollbar honest.
 */
export function VirtualList<T>({
  items,
  getKey,
  renderRow,
  rowHeight = 65,
  className,
  "aria-label": ariaLabel,
  scrollParentSelector = ".content-scroll",
  revealIndex,
}: VirtualListProps<T>): JSX.Element {
  const listRef = useRef<HTMLOListElement>(null);
  const measured = useRef(rowHeight);
  const revealed = useRef(false);
  // Read from the DOM once; a window resize clears it so zoom or font
  // changes are picked up without measuring on every scroll.
  const rowKnown = useRef(false);
  const virtual = items.length > VIRTUALIZE_THRESHOLD;
  const [range, setRange] = useState<Window>({
    start: 0,
    end: Math.min(items.length, OVERSCAN_ROWS * 3),
    height: rowHeight,
  });

  useLayoutEffect(() => {
    if (!virtual) return undefined;
    const list = listRef.current;
    if (!list) return undefined;
    // Without the expected scroller the window scrolls the list; the range
    // must still follow it, or the list stops after its first rows.
    const scroller = scrollParent(list, scrollParentSelector);
    // A list can be its own scroller (Up Next). Its rows then start at its
    // scroll origin rather than at a viewport edge above it.
    const listScrolls = scroller === list;
    const scrollTarget: EventTarget = scroller ?? window;
    const update = (): void => {
      if (!rowKnown.current) {
        const row = list.querySelector<HTMLElement>(
          ":scope > li:not([aria-hidden])",
        );
        if (row && row.offsetHeight > 0) {
          measured.current = row.offsetHeight;
          rowKnown.current = true;
        }
      }
      const height = measured.current;
      const viewport =
        (scroller ? scroller.clientHeight : 0) || window.innerHeight;
      const above = listScrolls
        ? list.scrollTop
        : Math.max(
            0,
            (scroller ? scroller.getBoundingClientRect().top : 0) -
              list.getBoundingClientRect().top,
          );
      const start = Math.max(0, Math.floor(above / height) - OVERSCAN_ROWS);
      const end = Math.min(
        items.length,
        Math.ceil((above + viewport) / height) + OVERSCAN_ROWS,
      );
      setRange((current) =>
        current.start === start &&
        current.end === end &&
        current.height === height
          ? current
          : { start, end, height },
      );
    };
    const frame = frameScheduler(update);
    const onResize = (): void => {
      rowKnown.current = false;
      frame.schedule();
    };
    update();
    scrollTarget.addEventListener("scroll", frame.schedule, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      frame.cancel();
      scrollTarget.removeEventListener("scroll", frame.schedule);
      window.removeEventListener("resize", onResize);
    };
  }, [virtual, items.length, scrollParentSelector]);

  /** Item index of each mounted row, in DOM order. */
  const shown: number[] = [];
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    setPositions(
      list.querySelectorAll(":scope > li:not([aria-hidden])"),
      shown,
      items.length,
    );
  });
  const focused = useFocusedItem(listRef, virtual, (index) => {
    const item = items[index];
    return item === undefined ? undefined : getKey(item, index);
  });

  // Scrolling fires the range effect's listener, so virtual rows follow it.
  useLayoutEffect(() => {
    if (revealed.current || revealIndex === undefined) return;
    revealed.current = true;
    const list = listRef.current;
    const scroller = list ? scrollParent(list, scrollParentSelector) : null;
    if (!list || !scroller || scroller === list) return;
    const index = revealIndex;
    // Runs after the page's own layout effect has reset a new page to the top.
    queueMicrotask(() => {
      if (!list.isConnected) return;
      const row = list.querySelector<HTMLElement>(
        ":scope > li:not([aria-hidden])",
      );
      const height = row && row.offsetHeight > 0 ? row.offsetHeight : rowHeight;
      // The list's offset inside the scroller, so the row lands at its top edge.
      const listTop =
        list.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop;
      scroller.scrollTop = listTop + index * height;
    });
  }, [revealIndex, rowHeight, scrollParentSelector]);

  const rows: ComponentChildren[] = [];
  const addRow = (index: number): void => {
    const item = items[index] as T;
    shown.push(index);
    rows.push(
      <Fragment key={getKey(item, index)}>{renderRow(item, index)}</Fragment>,
    );
  };
  if (!virtual) {
    for (let index = 0; index < items.length; index += 1) addRow(index);
  } else {
    const start = Math.min(range.start, items.length);
    const end = Math.min(Math.max(range.end, start), items.length);
    const addSpacer = (name: string, count: number): void => {
      rows.push(
        <li
          key={`spacer:${name}`}
          aria-hidden="true"
          style={{ height: `${count * range.height}px` }}
        />,
      );
    };
    // The focused row stays mounted outside the window, in its own place.
    const kept = focusedIndex(focused, items, getKey);
    if (kept >= 0 && kept < start) {
      addSpacer("top", kept);
      addRow(kept);
      addSpacer("above", start - kept - 1);
    } else {
      addSpacer("top", start);
    }
    for (let index = start; index < end; index += 1) addRow(index);
    if (kept >= end) {
      addSpacer("below", kept - end);
      addRow(kept);
      addSpacer("bottom", items.length - kept - 1);
    } else {
      addSpacer("bottom", items.length - end);
    }
  }
  return (
    <ol ref={listRef} className={className} aria-label={ariaLabel}>
      {rows}
    </ol>
  );
}
