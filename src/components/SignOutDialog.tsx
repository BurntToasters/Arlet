import { LogOut } from "lucide-preact";
import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { useAppController } from "../app/context.tsx";
import { safeErrorMessage } from "../app/controller-support.ts";
import { useModalDialog } from "./use-modal-dialog.ts";

const SIGN_OUT_REQUEST = "arlet:sign-out";

/** Opens the Sign out confirmation from Settings, the title bar or the notice. */
export function requestSignOut(): void {
  window.dispatchEvent(new Event(SIGN_OUT_REQUEST));
}

/** Confirms the erasure Sign out performs; the controller stays immediate. */
export function SignOutDialog(): JSX.Element | null {
  const controller = useAppController();
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onRequest = (): void => {
      setError(null);
      setSigningOut(false);
      setOpen(true);
    };
    window.addEventListener(SIGN_OUT_REQUEST, onRequest);
    return () => window.removeEventListener(SIGN_OUT_REQUEST, onRequest);
  }, []);

  useModalDialog(dialogRef, {
    active: open,
    // Cancel gets focus so Enter never signs out by accident.
    initialFocus: () => cancelButton.current,
    deferFocus: true,
    escapeAnywhere: true,
    onEscape: (event) => {
      event.preventDefault();
      if (!signingOut) setOpen(false);
    },
  });

  // Both buttons are disabled while signing out; after a failure Cancel is
  // enabled again and takes focus back.
  useEffect(() => {
    if (open && error && !signingOut) cancelButton.current?.focus();
  }, [open, error, signingOut]);

  if (!open) return null;

  const cancel = (): void => {
    if (!signingOut) setOpen(false);
  };
  const confirm = (): void => {
    if (signingOut) return;
    setSigningOut(true);
    setError(null);
    void controller.signOut().then(
      () => {
        setSigningOut(false);
        setOpen(false);
      },
      (reason: unknown) => {
        setSigningOut(false);
        setError(`Could not sign out. ${safeErrorMessage(reason)}`);
      },
    );
  };

  return (
    <div className="update-modal-scrim" role="presentation">
      <section
        ref={dialogRef}
        className="update-modal"
        role="alertdialog"
        aria-modal="true"
        aria-busy={signingOut}
        aria-labelledby="sign-out-title"
        aria-describedby="sign-out-description"
        tabIndex={-1}
      >
        <div className="update-modal-icon" aria-hidden="true">
          <LogOut size={20} strokeWidth={1.8} />
        </div>
        <p className="eyebrow">Apple Music</p>
        <h2 id="sign-out-title">Sign out of Apple Music?</h2>
        <div id="sign-out-description" className="reset-settings-details">
          <p>Signing out erases this device's saved data:</p>
          <ul className="reset-settings-list">
            <li>Recent searches</li>
            <li>Saved queue and playback position</li>
            <li>Pinned playlists</li>
            <li>Saved library data</li>
          </ul>
          <p>Pinned playlists are not restored when you sign in again.</p>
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
            disabled={signingOut}
            onClick={cancel}
          >
            Cancel
          </button>
          <button
            className="primary-button"
            type="button"
            data-action="confirm-sign-out"
            disabled={signingOut}
            onClick={confirm}
          >
            <LogOut
              aria-hidden="true"
              size={15}
              strokeWidth={1.9}
              className={signingOut ? "spin" : undefined}
            />
            {signingOut ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </section>
    </div>
  );
}
