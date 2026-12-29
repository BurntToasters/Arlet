import { createContext } from "preact";
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import {
  getState,
  subscribe,
  subscribePlaybackPosition,
  type RuntimeAppState,
} from "../state.ts";
import type { AppController } from "./controller.ts";
import type { HashRouter } from "../routing/router.ts";

export const AppControllerContext = createContext<AppController | null>(null);
export const AppRouterContext = createContext<HashRouter | null>(null);

export function AppProvider({
  controller,
  router,
  children,
}: {
  controller: AppController;
  router: HashRouter;
  children: ComponentChildren;
}): JSX.Element {
  return (
    <AppControllerContext.Provider value={controller}>
      <AppRouterContext.Provider value={router}>
        {children}
      </AppRouterContext.Provider>
    </AppControllerContext.Provider>
  );
}

export function useAppController(): AppController {
  const controller = useContext(AppControllerContext);
  if (!controller) {
    throw new Error("useAppController must be used inside AppProvider");
  }
  return controller;
}

/** Shallow equality: same own keys, each value compared with `Object.is`. */
export function shallowEqual<T>(previous: T, next: T): boolean {
  if (Object.is(previous, next)) return true;
  if (
    typeof previous !== "object" ||
    typeof next !== "object" ||
    previous === null ||
    next === null
  ) {
    return false;
  }
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(before);
  if (keys.length !== Object.keys(after).length) return false;
  return keys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(after, key) &&
      Object.is(before[key], after[key]),
  );
}

/**
 * Position ticks replace `playback` with a new object, so the playback slice
 * is compared without `positionSeconds` and `durationSeconds`. Readers of
 * those fields use `usePlaybackPosition`; see `setPlaybackPosition`.
 */
function playbackSliceEqual(
  previous: RuntimeAppState["playback"],
  next: RuntimeAppState["playback"],
): boolean {
  return shallowEqual(
    { ...previous, positionSeconds: 0, durationSeconds: 0 },
    { ...next, positionSeconds: 0, durationSeconds: 0 },
  );
}

function sliceChanged<K extends keyof RuntimeAppState>(
  key: K,
  previous: RuntimeAppState[K],
  next: RuntimeAppState[K],
): boolean {
  if (key === "playback") {
    return !playbackSliceEqual(
      previous as RuntimeAppState["playback"],
      next as RuntimeAppState["playback"],
    );
  }
  return !Object.is(previous, next);
}

/**
 * Subscribes to named top-level slices only. A component re-renders when one
 * of its slices changes, not on every store update, and a playback position
 * tick is not a `playback` change. The result is a `Pick`, so reading a slice
 * that was not requested fails to type-check; prefer this over subscribing to
 * the whole store.
 */
export function useAppSlices<K extends keyof RuntimeAppState>(
  ...keys: K[]
): Pick<RuntimeAppState, K> {
  const [, setVersion] = useState(0);
  // Keys are fixed per call site; a ref keeps the subscription stable.
  const keysRef = useRef(keys);
  const seenRef = useRef<Pick<RuntimeAppState, K> | undefined>(undefined);
  useEffect(() => {
    const check = (): void => {
      const seen = seenRef.current;
      const state = getState();
      if (
        !seen ||
        keysRef.current.some((key) => sliceChanged(key, seen[key], state[key]))
      ) {
        setVersion((version) => version + 1);
      }
    };
    const unsubscribe = subscribe(check);
    // An update between render and subscribing would otherwise be missed.
    check();
    return unsubscribe;
  }, []);
  const state = getState();
  const slices = {} as Pick<RuntimeAppState, K>;
  for (const key of keys) slices[key] = state[key];
  seenRef.current = slices;
  return slices;
}

/**
 * Subscribes to one derived value and re-renders only when `equal` says it
 * changed. Use it for a single field, e.g. `useAppSelector((state) => state.ui.queueOpen)`.
 */
export function useAppSelector<T>(
  selector: (state: Readonly<RuntimeAppState>) => T,
  equal: (previous: T, next: T) => boolean = Object.is,
): T {
  const [, setVersion] = useState(0);
  // The selector and equality may close over props; refs keep the single
  // subscription pointing at the latest ones.
  const selectorRef = useRef(selector);
  const equalRef = useRef(equal);
  selectorRef.current = selector;
  equalRef.current = equal;
  const selected = selector(getState());
  const seenRef = useRef(selected);
  seenRef.current = selected;
  useEffect(() => {
    const check = (): void => {
      const next = selectorRef.current(getState());
      if (!equalRef.current(seenRef.current, next)) {
        setVersion((version) => version + 1);
      }
    };
    const unsubscribe = subscribe(check);
    // An update between render and subscribing would otherwise be missed.
    check();
    return unsubscribe;
  }, []);
  return selected;
}

export interface PlaybackPosition {
  positionSeconds: number;
  durationSeconds: number;
}

/** Subscribes only to playback ticks; see `setPlaybackPosition`. */
export function usePlaybackPosition(): PlaybackPosition {
  const [, setVersion] = useState(0);
  useEffect(
    () => subscribePlaybackPosition(() => setVersion((version) => version + 1)),
    [],
  );
  const { positionSeconds, durationSeconds } = getState().playback;
  return { positionSeconds, durationSeconds };
}

export const SPOKEN_EVENT = "arlet:spoken-status";

/** Says `message` to screen readers through the shell's status region. */
export function speakStatus(message: string): void {
  window.dispatchEvent(
    new CustomEvent<string>(SPOKEN_EVENT, { detail: message }),
  );
}

const SONG_SETTLE_MS = 250;
/** How long after the last command a new song still counts as its result. */
const SONG_WATCH_MS = 1500;
let stopSongWatch: (() => void) | undefined;
let songCommands = 0;
let songWatchEnd: number | undefined;

function songKey(): string {
  const { current, queueIndex } = getState().playback;
  return `${queueIndex}:${current?.id ?? ""}`;
}

/**
 * Runs a Next or Previous of the user's and speaks the song it leads to. Songs
 * that change by themselves are never spoken.
 */
export function speakSongAfter(command: () => Promise<void>): Promise<void> {
  window.clearTimeout(songWatchEnd);
  if (!stopSongWatch) {
    let seen = songKey();
    let settle: number | undefined;
    stopSongWatch = subscribe(() => {
      const key = songKey();
      if (key === seen) return;
      seen = key;
      window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        const { current } = getState().playback;
        if (current) speakStatus(`${current.title}, ${current.artistName}`);
      }, SONG_SETTLE_MS);
    });
  }
  songCommands += 1;
  const result = command();
  const done = (): void => {
    songCommands -= 1;
    if (songCommands > 0) return;
    songWatchEnd = window.setTimeout(() => {
      stopSongWatch?.();
      stopSongWatch = undefined;
    }, SONG_WATCH_MS);
  };
  void result.then(done, done);
  return result;
}

export function useOptionalAppController(): AppController | null {
  return useContext(AppControllerContext);
}

export function useAppRouter(): HashRouter {
  const router = useContext(AppRouterContext);
  if (!router) throw new Error("useAppRouter must be used inside AppProvider");
  return router;
}
