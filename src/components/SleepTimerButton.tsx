import { Timer } from "lucide-preact";
import type { JSX } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useAppController, useAppSlices } from "../app/context.tsx";
import type { SleepTimerOption } from "../app/sleep-timer.ts";
import type { SleepTimerState } from "../domain/music.ts";
import { reportActionError } from "./action-errors.ts";

const MINUTE_OPTIONS = [15, 30, 45, 60];
const REFRESH_MS = 15_000;
// Matches `.sleep-timer-menu` in 25-sleep-timer.css.
const MENU_WIDTH = 176;

/** Short text for the active timer, or undefined when none is armed. */
export function sleepTimerLabel(
  timer: SleepTimerState | undefined,
  now: number,
): string | undefined {
  if (!timer) return undefined;
  if (timer.mode === "endOfTrack") return "End of song";
  return `${Math.max(0, Math.ceil((timer.endsAt - now) / 60_000))} min`;
}

// Kept outside the component, which unmounts in the mini player. The timer
// state holds only its deadline, not the option that set it.
let chosenMinutes: number | undefined;

/** Sleep timer menu for the player bar; the timer itself lives in the controller. */
export function SleepTimerButton(): JSX.Element {
  const state = useAppSlices("playback");
  const controller = useAppController();
  const timer = state.playback.sleepTimer;
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ left: number; bottom: number }>();
  const [now, setNow] = useState(() => Date.now());
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const endsAt = timer?.mode === "minutes" ? timer.endsAt : undefined;

  useEffect(() => {
    if (endsAt === undefined) return undefined;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), REFRESH_MS);
    return () => window.clearInterval(id);
  }, [endsAt]);

  // A layout effect: a late passive one could take focus back into the menu.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (
        !buttonRef.current?.contains(target) &&
        !menuRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setOpen(false);
        buttonRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        setOpen(false);
        return;
      }
      const items = Array.from(
        menuRef.current?.querySelectorAll<HTMLButtonElement>(
          "button[role='menuitemradio']",
        ) ?? [],
      );
      if (!items.length) return;
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        items[(index + delta + items.length) % items.length]?.focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        (event.key === "Home" ? items[0] : items.at(-1))?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    // A menu takes focus on open so arrow keys work right away.
    menuRef.current
      ?.querySelector<HTMLButtonElement>("button[role='menuitemradio']")
      ?.focus();
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const toggle = (): void => {
    if (!open) {
      const rect = buttonRef.current?.getBoundingClientRect();
      setAnchor(
        rect
          ? {
              left: Math.max(
                8,
                Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8),
              ),
              bottom: window.innerHeight - rect.top + 8,
            }
          : undefined,
      );
    }
    setOpen(!open);
  };

  const choose = (option: SleepTimerOption | undefined): void => {
    setOpen(false);
    // The focused menu item is about to unmount.
    buttonRef.current?.focus();
    try {
      if (option) {
        controller.startSleepTimer(option);
        chosenMinutes = option.mode === "minutes" ? option.minutes : undefined;
      } else controller.cancelSleepTimer();
    } catch (error) {
      reportActionError(error);
    }
  };

  const label = sleepTimerLabel(timer, now);
  return (
    <>
      <button
        ref={buttonRef}
        className={`icon-button sleep-timer-button${timer ? " is-active" : ""}`}
        type="button"
        aria-label={label ? `Sleep timer, ${label}` : "Sleep timer"}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
      >
        <Timer aria-hidden="true" size={18} strokeWidth={1.8} />
        {label ? <span className="sleep-timer-label">{label}</span> : null}
      </button>
      {open ? (
        <div
          ref={menuRef}
          className="context-menu sleep-timer-menu"
          role="menu"
          aria-label="Sleep timer options"
          // Preact 11 sets numeric style values as-is, and the browser drops
          // a length without a unit, so the units are explicit.
          style={
            anchor
              ? { left: `${anchor.left}px`, bottom: `${anchor.bottom}px` }
              : undefined
          }
        >
          {MINUTE_OPTIONS.map((minutes) => (
            <button
              key={minutes}
              className="context-menu-item"
              type="button"
              role="menuitemradio"
              aria-checked={
                timer?.mode === "minutes" && chosenMinutes === minutes
              }
              onClick={() => choose({ mode: "minutes", minutes })}
            >
              {minutes} minutes
            </button>
          ))}
          <button
            className="context-menu-item"
            type="button"
            role="menuitemradio"
            aria-checked={timer?.mode === "endOfTrack"}
            onClick={() => choose({ mode: "endOfTrack" })}
          >
            End of song
          </button>
          <button
            className="context-menu-item"
            type="button"
            role="menuitemradio"
            aria-checked={!timer}
            onClick={() => choose(undefined)}
          >
            Off
          </button>
        </div>
      ) : null}
    </>
  );
}
