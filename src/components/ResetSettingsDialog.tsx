import { RotateCcw } from "lucide-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { safeErrorMessage } from "../app/controller-support.ts";
import { useModalDialog } from "./use-modal-dialog.ts";

export interface ResetSettingsDialogProps {
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}

/** Confirms a settings reset; Arlet restarts as soon as it succeeds. */
export function ResetSettingsDialog({
  onCancel,
  onConfirm,
}: ResetSettingsDialogProps): JSX.Element {
  const dialogRef = useRef<HTMLElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [resetting, setResetting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useModalDialog(dialogRef, {
    // Cancel gets focus so Enter never resets by accident.
    initialFocus: () => cancelButton.current,
    deferFocus: true,
    escapeAnywhere: true,
    onEscape: (event) => {
      event.preventDefault();
      if (!resetting) onCancel();
    },
  });

  // Both buttons are disabled while resetting; after a failure Cancel is
  // enabled again and takes focus back.
  useEffect(() => {
    if (error && !resetting) cancelButton.current?.focus();
  }, [error, resetting]);

  const confirm = (): void => {
    setResetting(true);
    setError(null);
    void onConfirm().catch((reason: unknown) => {
      setResetting(false);
      setError(`Could not reset settings. ${safeErrorMessage(reason)}`);
    });
  };

  return (
    <div className="update-modal-scrim" role="presentation">
      <section
        ref={dialogRef}
        className="update-modal"
        role="alertdialog"
        aria-modal="true"
        aria-busy={resetting}
        aria-labelledby="reset-settings-title"
        aria-describedby="reset-settings-description"
        tabIndex={-1}
      >
        <div className="update-modal-icon" aria-hidden="true">
          <RotateCcw size={20} strokeWidth={1.8} />
        </div>
        <p className="eyebrow">Settings</p>
        <h2 id="reset-settings-title">Reset settings and restart?</h2>
        <div
          id="reset-settings-description"
          className="reset-settings-details"
          role="group"
          aria-label="What reset changes"
          tabIndex={0}
        >
          <p>These go back to their defaults, then Arlet restarts.</p>
          <ul className="reset-settings-list">
            <li>Theme and window material</li>
            <li>Volume and audio quality</li>
            <li>Autoplay and Resume where I left off</li>
            <li>Explicit content (Clean is turned off)</li>
            <li>Tray icon and launch at startup</li>
            <li>Single-key shortcuts and Debug mode</li>
            <li>Update settings</li>
            <li>Window size and position</li>
          </ul>
          <p>Your account, library and pins are kept.</p>
        </div>
        {error ? (
          <p className="update-modal-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className="update-modal-actions">
          <button
            ref={cancelButton}
            className="secondary-button"
            type="button"
            disabled={resetting}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            className="primary-button"
            type="button"
            disabled={resetting}
            onClick={confirm}
          >
            <RotateCcw
              aria-hidden="true"
              size={15}
              strokeWidth={1.9}
              className={resetting ? "spin" : undefined}
            />
            {resetting ? "Restarting…" : "Reset and restart"}
          </button>
        </div>
      </section>
    </div>
  );
}
