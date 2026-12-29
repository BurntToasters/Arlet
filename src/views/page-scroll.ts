import type { RefObject } from "preact";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import type { HashRouter } from "../routing/router.ts";

// Scroll position of each history entry. Kept outside the view, which the mini
// player unmounts, and only in memory.
const positions = new Map<string, number>();
// The control each entry was left from, described well enough to find it again.
const marks = new Map<string, Mark>();
// The active element when the latest entry committed, so a later focus wins.
let committedEntry: string | null = null;
let committedActive: Element | null = null;
const MAX_ENTRIES = 50;
/** Longest wait for late content to grow to the saved position. */
const RESTORE_LIMIT_MS = 8000;
/** The position counts as restored once it holds this long. */
const SETTLED_MS = 500;
const STEP_MS = 50;
/** Scrolls this soon after a resize come from the reflow, not the user. */
const RESIZE_QUIET_MS = 300;
const RETURN_GAP_MS = 60_000;
const USER_INPUT = ["wheel", "pointerdown", "keydown", "touchstart"] as const;
/** Fields are left out: focusing one again can reopen its suggestions. */
const CONTROLS = "button, a[href], summary";

interface Mark {
  /** Heading of the shelf, since one item can sit on several. */
  shelf: string;
  item: string;
  control: string;
  index: number;
}

function remember<T>(map: Map<string, T>, entry: string, value: T): void {
  map.delete(entry);
  map.set(entry, value);
  const oldest = map.keys().next().value;
  if (map.size > MAX_ENTRIES && oldest !== undefined) map.delete(oldest);
}

function describe(node: HTMLElement): Omit<Mark, "index"> {
  const owner = node.closest<HTMLElement>("[data-context-id]");
  const item = owner
    ? `${owner.dataset.contextKind}:${owner.dataset.contextId}`
    : "";
  return {
    shelf:
      node
        .closest("section[aria-labelledby]")
        ?.getAttribute("aria-labelledby") ?? "",
    item,
    // A row's text changes while it plays; its item and class do not.
    control: item
      ? node.className
      : `${node.className}\n${node.getAttribute("aria-label") ?? node.textContent}`,
  };
}

function matching(root: HTMLElement, mark: Omit<Mark, "index">): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(CONTROLS)).filter(
    (node) => {
      const other = describe(node);
      return (
        other.shelf === mark.shelf &&
        other.item === mark.item &&
        other.control === mark.control
      );
    },
  );
}

function markFocus(scroller: HTMLElement, entry: string): void {
  const active = document.activeElement;
  if (
    !(active instanceof HTMLElement) ||
    !scroller.contains(active) ||
    !active.matches(CONTROLS)
  ) {
    marks.delete(entry);
    return;
  }
  const mark = describe(active);
  const index = matching(scroller, mark).indexOf(active);
  remember(marks, entry, { ...mark, index });
}

/**
 * Focuses the control `entry` was left from, or the heading until the page has
 * it. Any user input ends the wait. Returns a function that ends it too.
 */
export function returnFocus(
  root: HTMLElement,
  entry: string,
  heading: () => HTMLElement | null,
): () => void {
  const mark = marks.get(entry);
  const find = (): HTMLElement | undefined => {
    if (!mark) return undefined;
    const found = matching(root, mark);
    const node = found[mark.index] ?? found[0];
    return node?.matches(":disabled") ? undefined : node;
  };
  const active = document.activeElement;
  if (
    active instanceof HTMLElement &&
    committedEntry === entry &&
    committedActive !== active &&
    root.contains(active) &&
    active.matches(CONTROLS)
  ) {
    return () => undefined;
  }
  const known = find();
  // The scroll position belongs to usePageScroll.
  (known ?? heading())?.focus({ preventScroll: true });
  if (!mark || known) return () => undefined;
  const fallback = document.activeElement;
  const started = Date.now();
  let timer: number | undefined;
  const stop = (): void => {
    window.clearTimeout(timer);
    for (const type of USER_INPUT) window.removeEventListener(type, stop, true);
  };
  const step = (): void => {
    const active = document.activeElement;
    // Something else took focus, such as a dialog.
    if (active !== fallback && active !== document.body) return stop();
    const node = find();
    if (node) node.focus({ preventScroll: true });
    if (node || Date.now() - started >= RESTORE_LIMIT_MS) return stop();
    timer = window.setTimeout(step, STEP_MS);
  };
  for (const type of USER_INPUT) window.addEventListener(type, stop, true);
  timer = window.setTimeout(step, STEP_MS);
  return stop;
}

/**
 * Calls `reload` when the window is focused or shown again, so a page left open
 * is not stuck with old lists. The loader decides whether they are old.
 * `data` is the page's state: it changes each time a read answers.
 */
export function useReturnToWindow(reload: () => void, data: unknown): void {
  const latest = useRef(reload);
  latest.current = reload;
  // A list that keeps failing is not read again on every Alt+Tab.
  const readAt = useRef(0);
  useEffect(() => {
    readAt.current = Date.now();
  }, [data]);
  useEffect(() => {
    const onReturn = (): void => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - readAt.current < RETURN_GAP_MS) return;
      readAt.current = Date.now();
      latest.current();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, []);
}

const scrollerOf = (root: RefObject<HTMLElement | null>): HTMLElement | null =>
  root.current?.querySelector<HTMLElement>(".content-scroll") ?? null;

/** Holds `top` while content loads; any user input ends it at once. */
function restore(
  scroller: HTMLElement,
  top: number,
  done: () => void,
): () => void {
  const started = Date.now();
  let steadySince = started;
  let height = -1;
  let timer: number | undefined;
  const stop = (): void => {
    window.clearTimeout(timer);
    for (const type of USER_INPUT) window.removeEventListener(type, stop, true);
    done();
  };
  const step = (): void => {
    if (Math.abs(scroller.scrollTop - top) > 1) scroller.scrollTop = top;
    const now = Date.now();
    if (
      Math.abs(scroller.scrollTop - top) > 1 ||
      scroller.scrollHeight !== height
    ) {
      steadySince = now;
    }
    height = scroller.scrollHeight;
    if (now - started >= RESTORE_LIMIT_MS || now - steadySince >= SETTLED_MS) {
      stop();
    } else {
      timer = window.setTimeout(step, STEP_MS);
    }
  };
  for (const type of USER_INPUT) window.addEventListener(type, stop, true);
  step();
  return stop;
}

/**
 * Back and Forward return to the place the entry was left at; a new page starts
 * at the top. `page` changes when the entry's content does.
 */
export function usePageScroll(
  root: RefObject<HTMLElement | null>,
  router: HashRouter,
  entry: string,
  page: string,
): void {
  const shown = useRef<{ entry: string; page: string } | null>(null);
  const cancelRestore = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    const scroller = scrollerOf(root);
    if (!scroller) return undefined;
    let quietUntil = 0;
    const save = (): void => {
      if (cancelRestore.current || Date.now() < quietUntil) return;
      if (shown.current) {
        remember(positions, shown.current.entry, scroller.scrollTop);
      }
    };
    const leave = (): void => {
      save();
      if (shown.current) markFocus(scroller, shown.current.entry);
    };
    const onResize = (): void => {
      quietUntil = Date.now() + RESIZE_QUIET_MS;
    };
    // The router reports before the next page renders.
    const unsubscribe = router.subscribe(leave);
    scroller.addEventListener("scroll", save, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      unsubscribe();
      scroller.removeEventListener("scroll", save);
      window.removeEventListener("resize", onResize);
      cancelRestore.current?.();
      committedEntry = null;
      committedActive = null;
    };
  }, [root, router]);

  useLayoutEffect(() => {
    const scroller = scrollerOf(root);
    const previous = shown.current;
    if (!scroller) return;
    committedEntry = entry;
    committedActive = document.activeElement;
    shown.current = { entry, page };
    cancelRestore.current?.();
    // A replaced entry holds another page now, so its old position is stale.
    const replaced =
      previous !== null && previous.entry === entry && previous.page !== page;
    if (replaced) marks.delete(entry);
    const top = replaced ? 0 : (positions.get(entry) ?? 0);
    if (top > 0) {
      cancelRestore.current = restore(scroller, top, () => {
        cancelRestore.current = undefined;
      });
    } else if (previous) {
      scroller.scrollTop = 0;
    }
  }, [root, entry, page]);
}
