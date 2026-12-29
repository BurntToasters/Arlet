import type { RefObject } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";

const ITEMS = '[role^="menuitem"]:not(:disabled)';

/**
 * Focus and keys of a menu opened by a button: the first item takes focus,
 * arrows, Home and End move, Escape returns to the button, and Tab or a press
 * elsewhere closes it.
 */
export function useMenuKeys(
  menuRef: RefObject<HTMLElement | null>,
  buttonRef: RefObject<HTMLElement | null>,
  open: boolean,
  close: () => void,
): void {
  const closeRef = useRef(close);
  closeRef.current = close;

  // Set up in the commit that opens it: a late passive effect would take focus
  // back after an item was already chosen.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const items = (): HTMLElement[] =>
      Array.from(menuRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? []);
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (
        !menuRef.current?.contains(target) &&
        !buttonRef.current?.contains(target)
      ) {
        closeRef.current();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRef.current();
        buttonRef.current?.focus();
        return;
      }
      // Focus moves on by itself.
      if (event.key === "Tab") {
        closeRef.current();
        return;
      }
      const list = items();
      if (!list.length) return;
      const index = list.indexOf(document.activeElement as HTMLElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        list[(index + delta + list.length) % list.length]?.focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        (event.key === "Home" ? list[0] : list.at(-1))?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    items()[0]?.focus();
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, menuRef, buttonRef]);
}
