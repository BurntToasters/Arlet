import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { HashRouter } from "../routing/router.ts";

// Scroll position of each history entry. Kept outside the view, which the mini
// player unmounts, and only in memory.
const positions = new Map<string, number>();
const MAX_ENTRIES = 50;
/** Longest wait for late content to grow to the saved position. */
const RESTORE_LIMIT_MS = 8000;
/** The position counts as restored once it holds this long. */
const SETTLED_MS = 500;
const STEP_MS = 50;
/** Scrolls this soon after a resize come from the reflow, not the user. */
const RESIZE_QUIET_MS = 300;
const USER_INPUT = ["wheel", "pointerdown", "keydown", "touchstart"] as const;

function remember(entry: string, top: number): void {
  positions.delete(entry);
  positions.set(entry, top);
  const oldest = positions.keys().next().value;
  if (positions.size > MAX_ENTRIES && oldest !== undefined) {
    positions.delete(oldest);
  }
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
      if (shown.current) remember(shown.current.entry, scroller.scrollTop);
    };
    const onResize = (): void => {
      quietUntil = Date.now() + RESIZE_QUIET_MS;
    };
    // The router reports before the next page renders.
    const unsubscribe = router.subscribe(save);
    scroller.addEventListener("scroll", save, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      unsubscribe();
      scroller.removeEventListener("scroll", save);
      window.removeEventListener("resize", onResize);
      cancelRestore.current?.();
    };
  }, [root, router]);

  useLayoutEffect(() => {
    const scroller = scrollerOf(root);
    const previous = shown.current;
    if (!scroller) return;
    shown.current = { entry, page };
    cancelRestore.current?.();
    // A replaced entry holds another page now, so its old position is stale.
    const replaced =
      previous !== null && previous.entry === entry && previous.page !== page;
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
