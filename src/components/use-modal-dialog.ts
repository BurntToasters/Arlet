import { useLayoutEffect, useRef } from "preact/hooks";

/** Everything a modal can Tab to. Shared so dialogs agree on focus order. */
export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** Open key layers, newest last. Only the newest acts on Tab and Escape. */
const layers: object[] = [];
/** Scrim dialogs leave the title bar's controls inert while they are open. */
const blockingLayers = new Set<object>();
const blockingSubscribers = new Set<(open: boolean) => void>();
/** A press the top layer took, so closing it cannot pass the press down. */
const taken = new WeakSet<Event>();

function notifyBlocking(): void {
  const open = blockingLayers.size > 0;
  for (const listener of blockingSubscribers) listener(open);
}

/** Subscribes to scrim-dialog state; runs at once and before focus returns. */
export function subscribeScrimDialogs(
  listener: (open: boolean) => void,
): () => void {
  blockingSubscribers.add(listener);
  listener(blockingLayers.size > 0);
  return () => {
    blockingSubscribers.delete(listener);
  };
}

export function pushKeyLayer(): { isTop: () => boolean; release: () => void } {
  const layer = {};
  layers.push(layer);
  return {
    isTop: () => layers.at(-1) === layer,
    release: () => {
      const index = layers.indexOf(layer);
      if (index >= 0) layers.splice(index, 1);
    },
  };
}

export interface ModalDialogOptions {
  /** Whether the dialog is showing. Defaults to true. */
  active?: boolean;
  /** Focused on activation, synchronously unless deferFocus is set. */
  initialFocus?: () => HTMLElement | null | undefined;
  /** Focus after a timer tick, so a key that opened the dialog cannot press it. */
  deferFocus?: boolean;
  /** Elements Tab cycles through. Defaults to FOCUSABLE_SELECTOR. */
  selector?: string;
  /** Focused on close if focus was lost. Defaults to the element focused on open. */
  returnFocus?: HTMLElement | null | (() => HTMLElement | null | undefined);
  /** Escape handler. The caller decides preventDefault and stopPropagation. */
  onEscape?: (event: KeyboardEvent) => void;
  /** Also handle Escape when focus is outside the dialog. */
  escapeAnywhere?: boolean;
  /** Listen in the capture phase, before the page's own key handlers. */
  capture?: boolean;
}

function isShown(element: HTMLElement): boolean {
  return (
    !element.matches(":disabled, [aria-disabled='true']") &&
    !element.closest(
      "[hidden], [inert], details:not([open]) > :not(summary)",
    ) &&
    element.getClientRects().length > 0
  );
}

/** Wraps Tab and Shift+Tab at the dialog edges, and pulls focus back in. */
function trapTab(
  dialog: HTMLElement,
  event: KeyboardEvent,
  selector: string,
): void {
  const focusable = Array.from(
    dialog.querySelectorAll<HTMLElement>(selector),
  ).filter(isShown);
  if (focusable.length === 0) {
    event.preventDefault();
    dialog.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!first || !last) return;
  const active = document.activeElement;
  // The dialog itself, or a control skipped as busy, counts as outside: Tab
  // from it wraps instead of leaving.
  const outside =
    !dialog.contains(active) ||
    active === dialog ||
    !focusable.includes(active as HTMLElement);
  const wrap = event.shiftKey
    ? active === first || outside
    : active === last || outside;
  if (wrap) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

function focusedElementOrNull(): HTMLElement | null {
  return document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
}

/**
 * Traps Tab in a modal dialog, routes Escape, and moves focus in and back
 * out. Keys are listened for on the document so focus outside is pulled in.
 */
export function useModalDialog<T extends HTMLElement>(
  dialogRef: { readonly current: T | null },
  options: ModalDialogOptions = {},
): void {
  const latest = useRef(options);
  latest.current = options;
  const active = options.active ?? true;
  const capture = options.capture === true;

  useLayoutEffect(() => {
    if (!active) return undefined;
    const dialog = dialogRef.current;
    const { returnFocus } = latest.current;
    // A function is read at close: its ref may be filled after this effect.
    const opener =
      typeof returnFocus === "function"
        ? null
        : returnFocus === undefined
          ? focusedElementOrNull()
          : returnFocus;
    const focusInitial = (): void => {
      latest.current.initialFocus?.()?.focus();
    };
    let focusTimer: number | undefined;
    if (latest.current.deferFocus)
      focusTimer = window.setTimeout(focusInitial, 0);
    else focusInitial();
    const layer = pushKeyLayer();
    const blocking =
      dialog?.closest(".update-modal-scrim, .playlist-dialog-backdrop") != null;
    if (blocking) {
      blockingLayers.add(layer);
      notifyBlocking();
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" && event.key !== "Tab") return;
      if (taken.has(event) || !layer.isTop()) return;
      taken.add(event);
      const node = dialogRef.current;
      if (event.key === "Escape") {
        const { onEscape, escapeAnywhere } = latest.current;
        const inside = node?.contains(event.target as Node | null) ?? false;
        if (onEscape && (escapeAnywhere || inside)) onEscape(event);
        return;
      }
      if (node) {
        trapTab(node, event, latest.current.selector ?? FOCUSABLE_SELECTOR);
      }
    };
    document.addEventListener("keydown", onKeyDown, capture);
    return () => {
      if (focusTimer !== undefined) window.clearTimeout(focusTimer);
      document.removeEventListener("keydown", onKeyDown, capture);
      layer.release();
      if (blocking) {
        blockingLayers.delete(layer);
        notifyBlocking();
      }
      const current = document.activeElement;
      const lost =
        !current ||
        current === document.body ||
        Boolean(dialog?.contains(current));
      const target =
        typeof returnFocus === "function" ? (returnFocus() ?? null) : opener;
      if (target?.isConnected && lost) target.focus();
    };
  }, [active, capture, dialogRef]);
}
