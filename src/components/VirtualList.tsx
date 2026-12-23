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
}

/**
 * The item holding focus inside `root`, found by its `aria-posinset`, so a
 * virtual list or grid can keep it mounted while it is scrolled out of view.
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
    if (!virtual || !element) return undefined;
    const onFocusIn = (event: Event): void => {
      const item = (event.target as Element).closest("[aria-posinset]");
      if (!item || !element.contains(item)) return;
      const index = Number(item.getAttribute("aria-posinset")) - 1;
      const key = keyAtRef.current(index);
      if (key !== undefined) setFocused({ index, key });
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
    const row = list.querySelector<HTMLElement>(
      ":scope > li:not([aria-hidden])",
    );
    const height = row && row.offsetHeight > 0 ? row.offsetHeight : rowHeight;
    // The list's offset inside the scroller, so the row lands at its top edge.
    const listTop =
      list.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top +
      scroller.scrollTop;
    scroller.scrollTop = listTop + revealIndex * height;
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
