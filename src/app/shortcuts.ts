/** Transport and volume keys. Routing to the controller happens in App.tsx. */
export type ShortcutAction =
  | { type: "togglePlayback" }
  | { type: "next" }
  | { type: "previous" }
  | { type: "seekBy"; seconds: number }
  | { type: "adjustVolume"; delta: number }
  | { type: "toggleMute" }
  | { type: "closeNowPlaying" }
  | { type: "toggleFullscreen" };

/** Headings the shortcut overlay groups entries under, in display order. */
export type ShortcutGroup = "Playback" | "Navigation" | "Window";

export interface ShortcutHelp {
  keys: string;
  action: string;
  group?: ShortcutGroup;
}

/**
 * Listed in Settings and the shortcut overlay; keep in step with `shortcutFor`
 * and the App.tsx keys.
 */
export const SHORTCUT_HELP: readonly ShortcutHelp[] = [
  { keys: "Space", action: "Play or pause", group: "Playback" },
  { keys: "Ctrl+→", action: "Next song", group: "Playback" },
  { keys: "Ctrl+←", action: "Previous song", group: "Playback" },
  { keys: "Ctrl+↑", action: "Volume up", group: "Playback" },
  { keys: "Ctrl+↓", action: "Volume down", group: "Playback" },
  { keys: "Shift+→", action: "Skip forward 10 seconds", group: "Playback" },
  { keys: "Shift+←", action: "Skip back 10 seconds", group: "Playback" },
  { keys: "M", action: "Mute or unmute", group: "Playback" },
  { keys: "Esc", action: "Close Now Playing", group: "Navigation" },
  { keys: "F11", action: "Toggle full screen", group: "Window" },
  { keys: "Ctrl+K", action: "Search Apple Music", group: "Navigation" },
  { keys: "Ctrl+R", action: "Refresh this page", group: "Window" },
  { keys: "Alt+←", action: "Back", group: "Navigation" },
  { keys: "Alt+→", action: "Forward", group: "Navigation" },
  { keys: "Ctrl+/", action: "Show keyboard shortcuts", group: "Window" },
  { keys: "Ctrl+Shift+M", action: "Mini player", group: "Window" },
  {
    keys: "Ctrl+Click / Shift+Click",
    action: "Select songs",
    group: "Navigation",
  },
  {
    keys: "Ctrl+A",
    action: "Select all loaded songs in list",
    group: "Navigation",
  },
  { keys: "Esc", action: "Clear selection", group: "Navigation" },
];

const VOLUME_STEP = 0.05;
const SEEK_STEP_SECONDS = 10;

const EDITABLE_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='slider']",
].join(", ");
// Now Playing is a full-window view where transport keys should still work.
// `alertdialog` covers the reset-settings confirmation, which would otherwise
// let shortcuts unmount Settings (sending the app to mini player) underneath it.
const DIALOG_SELECTOR =
  "[role='dialog']:not(.now-playing), [role='alertdialog'], dialog[open]";
const NATIVE_ACTIVATION_SELECTOR =
  "button, a[href], [role='button'], [role='link']";
// Space picks the item here, however the focus got there.
const MENU_SELECTOR = "[role='menu'], [role='menubar'], [role='listbox']";

function elementOf(target: EventTarget | null): Element | undefined {
  return target instanceof Element ? target : undefined;
}

/** True when typing or adjusting a control owns the key press. */
export function isEditableTarget(target: EventTarget | null): boolean {
  return elementOf(target)?.closest(EDITABLE_SELECTOR) != null;
}

/** An input with no text to type into, so some app keys may act from it. */
function inputTypeOf(
  target: EventTarget | null,
): "range" | "checkbox" | "radio" | undefined {
  const element = elementOf(target);
  if (!(element instanceof HTMLInputElement)) return undefined;
  const { type } = element;
  return type === "range" || type === "checkbox" || type === "radio"
    ? type
    : undefined;
}

/** True in a control that takes typed text or letters: never a slider or box. */
export function isTextEntryTarget(target: EventTarget | null): boolean {
  return isEditableTarget(target) && inputTypeOf(target) === undefined;
}

/**
 * Space, M and Ctrl+arrows from a slider, or M from a checkbox or radio: the
 * control has no use for them.
 */
function passesControl(event: KeyboardEvent): boolean {
  const type = inputTypeOf(event.target);
  if (type === undefined) return false;
  if (shortcutLetter(event) === "m") return true;
  if (type !== "range") return false;
  if (event.key === " ") return true;
  return event.ctrlKey && !event.shiftKey && event.key.startsWith("Arrow");
}

/**
 * The letter a key press stands for. A layout with another alphabet reports its
 * own letter, so the key's US position names it there. Latin layouts such as
 * AZERTY and Dvorak keep their own letters.
 */
export function shortcutLetter(event: KeyboardEvent): string {
  const { key } = event;
  if (/^[\p{L}\p{M}]$/u.test(key) && !/\p{Script=Latin}/u.test(key)) {
    const physical = /^Key([A-Z])$/u.exec(event.code)?.[1];
    if (physical) return physical.toLowerCase();
  }
  return key.toLowerCase();
}

function isInsideDialog(target: EventTarget | null): boolean {
  return elementOf(target)?.closest(DIALOG_SELECTOR) != null;
}

/** True when any dialog other than Now Playing is open in the document. */
export function hasOpenDialog(): boolean {
  return document.querySelector(DIALOG_SELECTOR) != null;
}

/**
 * Keys the WebView would act on itself: reload (`refresh`), print and find in
 * page (`ignore`). App.tsx keeps all of them from the browser.
 */
export function browserKey(
  event: KeyboardEvent,
): "refresh" | "ignore" | undefined {
  if (event.key === "F5") return "refresh";
  if (!event.ctrlKey || event.altKey || event.metaKey) return undefined;
  const key = shortcutLetter(event);
  if (key === "r") return "refresh";
  return key === "p" || key === "f" ? "ignore" : undefined;
}

/**
 * Ctrl+/ or `?` (Shift+/ on US layouts) opens the shortcut overlay; `?` only
 * while single-key shortcuts are on.
 */
export function isShortcutOverlayKey(
  event: KeyboardEvent,
  singleKeys = true,
): boolean {
  if (event.altKey || event.metaKey) return false;
  // Some layouts need Shift to type the slash.
  if (event.ctrlKey) return event.key === "/";
  return singleKeys && event.key === "?";
}

/**
 * Maps a keydown to a transport action. Returns undefined when the key belongs
 * to the focused control, an open dialog, or Alt-based history navigation.
 * `clickFocus` says a pointer left the focus where it is, not the keyboard.
 */
export function shortcutFor(
  event: KeyboardEvent,
  singleKeys = true,
  clickFocus = false,
): ShortcutAction | undefined {
  if (event.altKey) return undefined;
  // Fullscreen is a window action, so it works while typing or in any dialog.
  if (event.key === "F11" && !event.ctrlKey && !event.metaKey) {
    return event.shiftKey ? undefined : { type: "toggleFullscreen" };
  }
  if (
    (isEditableTarget(event.target) && !passesControl(event)) ||
    isInsideDialog(event.target)
  ) {
    return undefined;
  }
  const { key, ctrlKey, metaKey, shiftKey } = event;
  const bare = !ctrlKey && !metaKey && !shiftKey;

  if (key === "Escape" && bare) return { type: "closeNowPlaying" };
  if (key === " " && bare) {
    // Native activation already runs the focused button or link. One that was
    // only clicked keeps Space for playback, or it would run a second time.
    const control = elementOf(event.target)?.closest(
      NATIVE_ACTIVATION_SELECTOR,
    );
    if (control && (!clickFocus || control.closest(MENU_SELECTOR))) {
      return undefined;
    }
    return { type: "togglePlayback" };
  }
  if (singleKeys && shortcutLetter(event) === "m" && !ctrlKey && !metaKey) {
    if (!shiftKey || key === key.toUpperCase()) return { type: "toggleMute" };
    return undefined;
  }
  if (ctrlKey && !metaKey && !shiftKey) {
    switch (key) {
      case "ArrowRight":
        return { type: "next" };
      case "ArrowLeft":
        return { type: "previous" };
      case "ArrowUp":
        return { type: "adjustVolume", delta: VOLUME_STEP };
      case "ArrowDown":
        return { type: "adjustVolume", delta: -VOLUME_STEP };
    }
  }
  if (shiftKey && !ctrlKey && !metaKey) {
    if (key === "ArrowRight") {
      return { type: "seekBy", seconds: SEEK_STEP_SECONDS };
    }
    if (key === "ArrowLeft") {
      return { type: "seekBy", seconds: -SEEK_STEP_SECONDS };
    }
  }
  return undefined;
}
