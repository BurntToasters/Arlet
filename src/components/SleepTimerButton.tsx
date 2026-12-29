import { Timer } from "lucide-preact";
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useAppController, useAppSlices } from "../app/context.tsx";
import type { SleepTimerOption } from "../app/sleep-timer.ts";
import type { SleepTimerState } from "../domain/music.ts";
import { reportActionError } from "./action-errors.ts";
import { useMenuKeys } from "./use-menu-keys.ts";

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

  useMenuKeys(menuRef, buttonRef, open, () => setOpen(false));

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
        // Plain, so the countdown is not repeated in the tooltip.
        title="Sleep timer"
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
