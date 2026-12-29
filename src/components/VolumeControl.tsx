import { Volume2, VolumeX } from "lucide-preact";
import type { JSX } from "preact";
import {
  useAppController,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import type { AppController } from "../app/controller.ts";
import { getState } from "../state.ts";
import { reportActionError } from "./action-errors.ts";
import { shortcutHint } from "./IconButton.tsx";

/** Spoken volume for the slider, e.g. `60%`. */
export function volumeValueText(volume: number): string {
  return `${Math.round(volume * 100)}%`;
}

/** The speaker button and the M key. */
export function toggleMute(controller: AppController): void {
  const silent = getState().playback.volume <= 0;
  controller.toggleMute();
  // Coming back from 0 is a new level, so it is saved like a slider move.
  if (silent) {
    void controller
      .setVolume(getState().playback.volume)
      .catch(reportActionError);
  }
}

/** Mute toggle and volume slider, shared by Now Playing. Mirrors the player bar. */
export function VolumeControl(): JSX.Element {
  const state = useAppSlices("playback");
  const controller = useAppController();
  const playback = state.playback;
  const muted = playback.muted === true;
  const shownVolume = muted ? 0 : playback.volume;
  const singleKeys = useAppSelector(
    (store) => store.settings.singleKeyShortcuts !== false,
  );
  const label = shownVolume === 0 ? "Unmute" : "Mute";
  return (
    <div className="volume-control">
      <button
        className={`volume-mute-button${muted ? " is-active" : ""}`}
        type="button"
        aria-label={label}
        {...shortcutHint(label, singleKeys ? "M" : undefined)}
        onClick={() => toggleMute(controller)}
      >
        {shownVolume === 0 ? (
          <VolumeX aria-hidden="true" size={16} strokeWidth={1.8} />
        ) : (
          <Volume2 aria-hidden="true" size={16} strokeWidth={1.8} />
        )}
      </button>
      <input
        aria-label="Volume"
        aria-valuetext={volumeValueText(shownVolume)}
        type="range"
        min="0"
        max="1"
        step="0.01"
        value={shownVolume}
        style={{ "--range-progress": `${shownVolume * 100}%` }}
        onInput={(event) => {
          void controller.setVolume(Number(event.currentTarget.value));
        }}
      />
    </div>
  );
}
