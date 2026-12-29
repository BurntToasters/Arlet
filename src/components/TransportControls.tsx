import {
  LoaderCircle,
  Pause,
  Play,
  SkipBack,
  SkipForward,
} from "lucide-preact";
import type { JSX } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { usePlaybackPosition } from "../app/context.tsx";
import { IconButton, shortcutHint } from "./IconButton.tsx";

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const rest = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}`
    : `${minutes}:${rest}`;
}

export interface TransportControlsProps {
  canControl: boolean;
  playing: boolean;
  loading: boolean;
  onPrevious: () => void;
  onTogglePlayback: () => void;
  onNext: () => void;
}

export function TransportControls({
  canControl,
  playing,
  loading,
  onPrevious,
  onTogglePlayback,
  onNext,
}: TransportControlsProps): JSX.Element {
  return (
    <div className="transport-controls">
      <IconButton
        icon={SkipBack}
        label="Previous song"
        shortcut="Ctrl+←"
        disabled={!canControl}
        onClick={onPrevious}
      />
      <button
        className="play-button"
        type="button"
        // The label carries the state, so the button is not also a toggle.
        aria-label={playing ? "Pause" : "Play"}
        {...shortcutHint(playing ? "Pause" : "Play", "Space")}
        disabled={!canControl}
        // Busy, not disabled: disabling would drop the keyboard focus.
        aria-disabled={loading || undefined}
        onClick={() => {
          if (!loading) onTogglePlayback();
        }}
      >
        {loading ? (
          <LoaderCircle
            className="spin"
            aria-hidden="true"
            size={18}
            strokeWidth={2}
          />
        ) : playing ? (
          <Pause
            aria-hidden="true"
            size={18}
            fill="currentColor"
            strokeWidth={1.8}
          />
        ) : (
          <Play
            aria-hidden="true"
            size={18}
            fill="currentColor"
            strokeWidth={1.8}
          />
        )}
      </button>
      <IconButton
        icon={SkipForward}
        label="Next song"
        shortcut="Ctrl+→"
        disabled={!canControl}
        onClick={onNext}
      />
    </div>
  );
}

/** Re-renders on playback ticks without re-rendering the whole bar. */
export function PlaybackProgress({
  trackId,
  hasTrack,
  seekable = true,
  onSeek,
}: {
  /** The playing song, so a press held across a song change seeks nothing. */
  trackId: string | undefined;
  hasTrack: boolean;
  /** False for a parked station, which cannot be scrubbed. */
  seekable?: boolean;
  onSeek: (seconds: number) => void;
}): JSX.Element {
  const { positionSeconds, durationSeconds } = usePlaybackPosition();
  // While pressed or dragged the slider shows the pointer, not playback. A
  // tick re-rendering `value` mid-press would move the thumb and reset
  // Chromium's change baseline, so the release would seek to the tick.
  const [scrub, setScrub] = useState<{
    seconds: number;
    trackId: string | undefined;
  } | null>(null);
  // The song the current press or key started on. The change event still fires
  // on release after a song change, so this marks that press as stale.
  const press = useRef<{ trackId: string | undefined } | null>(null);
  // A layout effect, so the listeners are in place before the next frame; a
  // blur straight after the press would otherwise be missed.
  useLayoutEffect(() => {
    // A release where the press started fires no change; drop the hold once
    // the release's own change event has had its turn. A blur can swallow the
    // release when focus leaves mid-drag, so it drops the hold too.
    let timer: number | undefined;
    const drop = (): void => {
      timer = window.setTimeout(() => setScrub(null), 0);
    };
    const release = (): void => {
      timer = window.setTimeout(() => {
        press.current = null;
        setScrub(null);
      }, 0);
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("blur", drop);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("blur", drop);
      window.clearTimeout(timer);
    };
  }, []);
  const shownSeconds =
    scrub && scrub.trackId === trackId ? scrub.seconds : positionSeconds;
  const progress =
    durationSeconds > 0
      ? Math.min(100, Math.max(0, (shownSeconds / durationSeconds) * 100))
      : 0;
  const fullText = `${formatTime(shownSeconds)} of ${formatTime(durationSeconds)}`;
  // What a screen reader hears while the slider has focus. It stands still
  // through playback ticks, which would otherwise be read out every second.
  const [spoken, setSpoken] = useState<string>();
  const heard = useRef({ trackId, durationSeconds, positionSeconds });
  useLayoutEffect(() => {
    const last = heard.current;
    heard.current = { trackId, durationSeconds, positionSeconds };
    let next: string | undefined;
    if (last.trackId !== trackId || last.durationSeconds !== durationSeconds) {
      next = fullText;
    } else if (
      // Ticks move forward a little at a time, so any other step is a seek.
      positionSeconds < last.positionSeconds ||
      positionSeconds - last.positionSeconds > 2
    ) {
      next = formatTime(positionSeconds);
    }
    if (next !== undefined) {
      setSpoken((text) => (text === undefined ? undefined : next));
    }
  }, [trackId, durationSeconds, positionSeconds, fullText]);
  return (
    <div className="player-progress">
      <span>{formatTime(shownSeconds)}</span>
      <input
        aria-label="Playback position"
        type="range"
        min="0"
        max={String(Math.max(0, durationSeconds))}
        step="1"
        value={Math.min(durationSeconds, Math.max(0, shownSeconds))}
        aria-valuetext={spoken ?? fullText}
        style={{ "--range-progress": `${progress}%` }}
        disabled={!hasTrack || !seekable || durationSeconds <= 0}
        onFocus={() => setSpoken(fullText)}
        onBlur={() => setSpoken(undefined)}
        onPointerDown={() => {
          press.current = { trackId };
        }}
        onKeyDown={(event) => {
          // A slider key starts afresh; app keys do not end a mouse press.
          if (!event.ctrlKey && /^(Arrow|Home|End|Page)/u.test(event.key)) {
            press.current = null;
          }
        }}
        onInput={(event) => {
          press.current ??= { trackId };
          if (press.current.trackId !== trackId) return;
          const seconds = Number(event.currentTarget.value);
          setScrub({ seconds, trackId });
          if (spoken !== undefined) setSpoken(formatTime(seconds));
        }}
        onChange={(event) => {
          const started = press.current;
          press.current = null;
          setScrub(null);
          if (started && started.trackId !== trackId) return;
          onSeek(Number(event.currentTarget.value));
        }}
      />
      <span>{formatTime(durationSeconds)}</span>
    </div>
  );
}
