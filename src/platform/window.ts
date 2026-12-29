import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, type Window } from "@tauri-apps/api/window";

export type InvokeFunction = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

function currentWindow(): Window | null {
  try {
    return getCurrentWindow();
  } catch {
    return null;
  }
}

export async function minimizeWindow(window = currentWindow()): Promise<void> {
  await window?.minimize();
}

export async function toggleMaximize(
  window = currentWindow(),
): Promise<boolean | undefined> {
  if (!window) return undefined;
  // Maximizing under full screen leaves a window that cannot be resized.
  if (await window.isFullscreen()) await window.setFullscreen(false);
  else await window.toggleMaximize();
  return window.isMaximized();
}

export async function closeWindow(window = currentWindow()): Promise<void> {
  await window?.close();
}

/** The native side ignores it in full screen or once the button is up. */
export async function startWindowDrag(
  invokeFn: InvokeFunction = invoke as InvokeFunction,
): Promise<void> {
  await invokeFn("start_window_drag");
}

const DRAG_THRESHOLD_PX = 4;

/**
 * Starts the native window drag once the pointer moves with the left button
 * held. A drag that ends without movement blocks every later one
 * (https://github.com/tauri-apps/tao/issues/1470).
 */
export function beginWindowDragOnMove(event: MouseEvent): void {
  if (event.button !== 0) return;
  // No text selection or focus change from a press on window chrome.
  event.preventDefault();
  const { clientX, clientY } = event;
  const stop = (): void => {
    window.removeEventListener("mousemove", onMove);
    window.removeEventListener("mouseup", stop);
    window.removeEventListener("blur", stop);
  };
  const onMove = (move: MouseEvent): void => {
    // The release can be lost, for example to a native dialog.
    if ((move.buttons & 1) === 0) {
      stop();
      return;
    }
    const distance = Math.hypot(move.clientX - clientX, move.clientY - clientY);
    if (distance < DRAG_THRESHOLD_PX) return;
    stop();
    void startWindowDrag().catch((error: unknown) => {
      console.error("Window drag failed", error);
    });
  };
  window.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", stop);
  window.addEventListener("blur", stop);
}

export async function isWindowMaximized(
  window = currentWindow(),
): Promise<boolean | undefined> {
  return window ? window.isMaximized() : undefined;
}

export async function listenWindowResize(
  listener: () => void,
  window = currentWindow(),
): Promise<() => void> {
  if (!window) return () => undefined;
  return window.onResized(() => listener());
}

export interface SnapBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export async function setSnapOverlayBounds(
  bounds: SnapBounds,
  invokeFn: InvokeFunction = invoke as InvokeFunction,
): Promise<void> {
  try {
    await invokeFn("set_snap_overlay_bounds", { ...bounds });
  } catch {
    // Older native builds do not register the snap adapter yet.
  }
}

export interface SnapLayoutBinding {
  dispose(): void;
}

function physicalRect(element: HTMLElement, scale: number): SnapBounds {
  const rect = element.getBoundingClientRect();
  return {
    x: Math.round(rect.left * scale),
    y: Math.round(rect.top * scale),
    width: Math.round(rect.width * scale),
    height: Math.round(rect.height * scale),
  };
}

/** Bind the maximize button to the native Snap Layout hit-test overlay. */
export function bindSnapLayout(
  button: HTMLElement,
  options: {
    invokeFn?: InvokeFunction;
    window?: Window | null;
    resizeObserver?: typeof ResizeObserver;
  } = {},
): SnapLayoutBinding {
  const windowHandle = options.window ?? currentWindow();
  const invokeFn = options.invokeFn ?? (invoke as InvokeFunction);
  let disposed = false;
  let scaleQuery: MediaQueryList | undefined;
  let observer: ResizeObserver | undefined;
  let unlistenResize: (() => void) | undefined;
  let unlistenHover: (() => void) | undefined;

  // Read on every report: the scale changes with the monitor.
  const report = async (): Promise<void> => {
    if (disposed) return;
    const scale = window.devicePixelRatio || 1;
    await setSnapOverlayBounds(physicalRect(button, scale), invokeFn);
  };

  // A resolution query matches one scale only, so it is re-armed each change.
  const onScaleChange = (): void => {
    watchScale();
    void report();
  };
  const watchScale = (): void => {
    scaleQuery?.removeEventListener("change", onScaleChange);
    scaleQuery = window.matchMedia(
      `(resolution: ${window.devicePixelRatio || 1}dppx)`,
    );
    scaleQuery.addEventListener("change", onScaleChange);
  };

  if (options.resizeObserver ?? globalThis.ResizeObserver) {
    const ResizeObserverCtor =
      options.resizeObserver ?? globalThis.ResizeObserver;
    observer = new ResizeObserverCtor(() => void report());
    observer.observe(button);
  }
  watchScale();
  void report();

  if (windowHandle) {
    void windowHandle
      .onResized(() => void report())
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlistenResize = unlisten;
      })
      .catch(() => undefined);
    void windowHandle
      .listen<boolean>("snap-max-hover", ({ payload }) => {
        if (payload) button.setAttribute("data-snap-hover", "true");
        else button.removeAttribute("data-snap-hover");
      })
      .then((unlisten) => {
        if (disposed) unlisten();
        else unlistenHover = unlisten;
      })
      .catch(() => undefined);
  }

  return {
    dispose() {
      disposed = true;
      observer?.disconnect();
      scaleQuery?.removeEventListener("change", onScaleChange);
      unlistenResize?.();
      unlistenHover?.();
      button.removeAttribute("data-snap-hover");
      void setSnapOverlayBounds({ x: 0, y: 0, width: 0, height: 0 }, invokeFn);
    },
  };
}

/** Mirrors `SHOWN_EVENT` in src-tauri/src/window_proc.rs. */
const SHOWN_EVENT = "arlet-window-shown";
/** On the root while the window is minimized or hidden; pauses animations. */
const HIDDEN_ATTRIBUTE = "data-window-hidden";

const shownListeners = new Set<(shown: boolean) => void>();

/** Calls `listener` when the window goes out of sight or comes back. */
export function subscribeWindowShown(
  listener: (shown: boolean) => void,
): () => void {
  shownListeners.add(listener);
  return () => shownListeners.delete(listener);
}

function applyShown(shown: boolean): void {
  document.documentElement.toggleAttribute(HIDDEN_ATTRIBUTE, !shown);
  for (const listener of shownListeners) listener(shown);
}

async function watchWindowShown(): Promise<void> {
  let heard = false;
  await listen<boolean>(SHOWN_EVENT, ({ payload }) => {
    heard = true;
    applyShown(payload);
  });
  // The window may have been out of sight before this page loaded.
  const shown = await invoke<boolean>("is_window_shown");
  if (!heard) applyShown(shown);
}

// Started with the module: the mini player has no title bar to start it.
if ("__TAURI_INTERNALS__" in globalThis) {
  void watchWindowShown().catch((error: unknown) => {
    console.error("Window visibility is not watched", error);
  });
}
