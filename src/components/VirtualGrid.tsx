import { Fragment, type ComponentChildren, type JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  VIRTUALIZE_THRESHOLD,
  focusedIndex,
  frameScheduler,
  scrollParent,
  setPositions,
  useFocusedItem,
} from "./VirtualList.tsx";

/** Gap between cards and rows; matches `.library-card-grid` in CSS. */
const GAP = 12;
const GRID_CONTROL = "button, a[href], summary, [tabindex]";
/** Card height until one is rendered and measured. */
const FALLBACK_CARD_HEIGHT = 240;
const OVERSCAN_ROWS = 4;

interface GridWindow {
  columns: number;
  cardHeight: number;
  startRow: number;
  endRow: number;
}

export interface VirtualGridProps<T> {
  items: readonly T[];
  getKey: (item: T, index: number) => string;
  renderItem: (item: T, index: number) => ComponentChildren;
  /** Narrowest card; columns fill the width like `minmax(min, 1fr)`. */
  minCardWidth?: number;
  /** Grid class for the cards. Virtual rows reuse it, so the look matches. */
  className?: string;
  /** Ancestor that scrolls the grid. Defaults to the main content scroller. */
  scrollParentSelector?: string;
}

/** Column count the CSS `repeat(auto-fit, minmax(min, 1fr))` would pick. */
function columnCount(width: number, minCardWidth: number): number {
  return Math.max(1, Math.floor((width + GAP) / (minCardWidth + GAP)));
}

/**
 * A card grid that renders only the rows inside the scroll viewport (plus
 * overscan) once a grid is large. Spacer blocks keep the scrollbar honest.
 * Every card has the height of the first rendered card. The grid is a list, so
 * each card needs the listitem role.
 */
export function VirtualGrid<T>({
  items,
  getKey,
  renderItem,
  minCardWidth = 180,
  className = "",
  scrollParentSelector = ".content-scroll",
}: VirtualGridProps<T>): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  // Null until a card is in the DOM. A width change clears it, because the
  // artwork is square and card height follows card width.
  const measuredHeight = useRef<number | null>(null);
  const renderedColumns = useRef(1);
  const updateRef = useRef<() => void>(() => undefined);
  const pendingFocus = useRef<
    { key: string; control?: number; attempts: number } | undefined
  >(undefined);
  const virtual = items.length > VIRTUALIZE_THRESHOLD;
  const [view, setView] = useState<GridWindow>({
    columns: 1,
    cardHeight: FALLBACK_CARD_HEIGHT,
    startRow: 0,
    endRow: 0,
  });
  const root = rootRef.current;
  const active = document.activeElement;
  if (root && active instanceof HTMLElement && root.contains(active)) {
    const item = active.closest<HTMLElement>("[aria-posinset]");
    const index = item ? Number(item.getAttribute("aria-posinset")) - 1 : -1;
    const value = index >= 0 ? items[index] : undefined;
    if (item && value !== undefined) {
      const control = active.closest<HTMLElement>(GRID_CONTROL);
      const controls = control
        ? Array.from(item.querySelectorAll<HTMLElement>(GRID_CONTROL))
        : [];
      const at = control ? controls.indexOf(control) : -1;
      pendingFocus.current = {
        key: getKey(value, index),
        ...(at >= 0 ? { control: at } : {}),
        attempts: 0,
      };
    }
  }

  useLayoutEffect(() => {
    if (!virtual) return undefined;
    const root = rootRef.current;
    if (!root) return undefined;
    const scroller = scrollParent(root, scrollParentSelector);
    const scrollTarget: EventTarget = scroller ?? window;
    const update = (): void => {
      const columns = columnCount(root.clientWidth, minCardWidth);
      if (renderedColumns.current !== columns) {
        measuredHeight.current = null;
      } else if (measuredHeight.current === null) {
        const card = root.querySelector<HTMLElement>(".virtual-grid-row > *");
        if (card && card.offsetHeight > 0) {
          measuredHeight.current = card.offsetHeight;
        }
      }
      const cardHeight = measuredHeight.current ?? FALLBACK_CARD_HEIGHT;
      const rows = Math.ceil(items.length / columns);
      const stride = cardHeight + GAP;
      const viewport =
        (scroller ? scroller.clientHeight : 0) || window.innerHeight;
      const viewportTop = scroller ? scroller.getBoundingClientRect().top : 0;
      const above = Math.max(0, viewportTop - root.getBoundingClientRect().top);
      const startRow = Math.min(
        rows,
        Math.max(0, Math.floor(above / stride) - OVERSCAN_ROWS),
      );
      const endRow = Math.min(
        rows,
        Math.max(
          startRow,
          Math.ceil((above + viewport) / stride) + OVERSCAN_ROWS,
        ),
      );
      setView((current) =>
        current.columns === columns &&
        current.cardHeight === cardHeight &&
        current.startRow === startRow &&
        current.endRow === endRow
          ? current
          : { columns, cardHeight, startRow, endRow },
      );
    };
    updateRef.current = update;
    const frame = frameScheduler(update);
    let width = -1;
    const observer = new ResizeObserver(() => {
      // Only width matters here; the grid's own height changes as rows render.
      if (root.clientWidth === width) return;
      width = root.clientWidth;
      measuredHeight.current = null;
      frame.schedule();
    });
    observer.observe(root);
    update();
    scrollTarget.addEventListener("scroll", frame.schedule, { passive: true });
    return () => {
      frame.cancel();
      observer.disconnect();
      scrollTarget.removeEventListener("scroll", frame.schedule);
      updateRef.current = () => undefined;
    };
  }, [virtual, items.length, minCardWidth, scrollParentSelector]);

  // Cards exist only once the window has rendered, so a height that is still
  // unknown is read from the committed DOM on the next commit.
  useLayoutEffect(() => {
    if (virtual && measuredHeight.current === null) updateRef.current();
  });

  /** Item index of each mounted card, in DOM order. */
  const shown: number[] = [];
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    setPositions(
      virtual
        ? root.querySelectorAll(":scope > .virtual-grid-row > *")
        : root.children,
      shown,
      items.length,
    );
  });
  // A remounted card can drop focus to the body; put it back on the same
  // control, and only there.
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    const active = document.activeElement;
    if (active !== document.body && active !== document.documentElement) {
      pendingFocus.current = undefined;
      return;
    }
    const root = rootRef.current;
    if (!root) {
      pendingFocus.current = undefined;
      return;
    }
    const index = items.findIndex(
      (item, at) => getKey(item, at) === pending.key,
    );
    const item =
      index < 0
        ? null
        : root.querySelector<HTMLElement>(`[aria-posinset="${index + 1}"]`);
    if (!item) {
      pending.attempts += 1;
      if (pending.attempts >= 3) pendingFocus.current = undefined;
      return;
    }
    const controls = Array.from(
      item.querySelectorAll<HTMLElement>(GRID_CONTROL),
    );
    const control = controls[pending.control ?? 0] ?? controls[0];
    if (control) control.focus({ preventScroll: true });
    pendingFocus.current = undefined;
  });
  // The card height carries over when the grid grows past the threshold, so its
  // first virtual window is already in place.
  useLayoutEffect(() => {
    if (virtual) return;
    const first = rootRef.current?.firstElementChild as HTMLElement | null;
    const height = first?.offsetHeight ?? 0;
    measuredHeight.current = height > 0 ? height : null;
  });
  const focused = useFocusedItem(rootRef, virtual, (index) => {
    const item = items[index];
    return item === undefined ? undefined : getKey(item, index);
  });
  const card = (index: number): JSX.Element => {
    const item = items[index] as T;
    shown.push(index);
    return (
      <Fragment key={getKey(item, index)}>{renderItem(item, index)}</Fragment>
    );
  };

  if (!virtual) {
    return (
      <div ref={rootRef} className={className} role="list">
        {items.map((_, index) => card(index))}
      </div>
    );
  }
  const { columns, cardHeight, startRow, endRow } = view;
  renderedColumns.current = columns;
  const rows = Math.ceil(items.length / columns);
  const first = Math.min(startRow, rows);
  const last = Math.min(Math.max(endRow, first), rows);
  const stride = cardHeight + GAP;
  const children: ComponentChildren[] = [];
  const addSpacer = (name: string, height: number): void => {
    children.push(
      <div
        key={`spacer:${name}`}
        aria-hidden="true"
        style={{ height: `${height}px` }}
      />,
    );
  };
  const addRow = (row: number): void => {
    const from = row * columns;
    const to = Math.min(items.length, from + columns);
    children.push(
      <div
        key={row}
        className={`virtual-grid-row ${className}`.trim()}
        style={{
          gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
          marginBottom: `${GAP}px`,
        }}
      >
        {Array.from({ length: to - from }, (_, offset) => card(from + offset))}
      </div>,
    );
  };
  // Each row carries a bottom margin of GAP, so the rows below the last one
  // mounted take their height less the last gap.
  const tail = (count: number): number =>
    count > 0 ? count * stride - GAP : 0;
  // The focused card's row stays mounted outside the window, in its own place.
  const kept = focusedIndex(focused, items, getKey);
  const keptRow = kept < 0 ? -1 : Math.floor(kept / columns);
  if (keptRow >= 0 && keptRow < first) {
    addSpacer("top", keptRow * stride);
    addRow(keptRow);
    addSpacer("above", (first - keptRow - 1) * stride);
  } else {
    addSpacer("top", first * stride);
  }
  for (let row = first; row < last; row += 1) addRow(row);
  if (keptRow >= last) {
    addSpacer("below", (keptRow - last) * stride);
    addRow(keptRow);
    addSpacer("bottom", tail(rows - keptRow - 1));
  } else {
    addSpacer("bottom", tail(rows - last));
  }
  return (
    <div ref={rootRef} role="list">
      {children}
    </div>
  );
}
