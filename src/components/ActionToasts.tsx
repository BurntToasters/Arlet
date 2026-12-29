import { Check, CircleAlert, X } from "lucide-preact";
import type { JSX } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ACTION_ERROR_EVENT, ACTION_NOTICE_EVENT } from "./action-errors.ts";

export const ACTION_TOAST_LIMIT = 3;
export const ACTION_TOAST_TIMEOUT_MS = 6_000;

type ToastKind = "error" | "success";

interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
}

/** Bottom-right stack of failed-action and success messages, newest last. */
export function ActionToasts(): JSX.Element {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // A status region announces only changes made after it is on the page.
  const [notice, setNotice] = useState<Toast>();
  const nextId = useRef(0);
  const timers = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number): void => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setToasts((current) => current.filter((toast) => toast.id !== id));
    setNotice((current) => (current?.id === id ? undefined : current));
  }, []);

  const arm = useCallback(
    (id: number): void => {
      window.clearTimeout(timers.current.get(id));
      timers.current.set(
        id,
        window.setTimeout(() => dismiss(id), ACTION_TOAST_TIMEOUT_MS),
      );
    },
    [dismiss],
  );

  // The timeout stops while the pointer or focus is on a toast.
  const hold = (id: number): void => {
    window.clearTimeout(timers.current.get(id));
  };

  // Layout effect so a notice reported during startup finds its listener.
  useLayoutEffect(() => {
    const listen =
      (kind: ToastKind) =>
      (event: Event): void => {
        const message = (event as CustomEvent<string>).detail;
        if (!message) return;
        const id = ++nextId.current;
        arm(id);
        if (kind === "success") setNotice({ id, kind, message });
        setToasts((current) =>
          [
            ...current.filter((toast) => toast.message !== message),
            { id, kind, message },
          ].slice(-ACTION_TOAST_LIMIT),
        );
      };
    const onError = listen("error");
    const onNotice = listen("success");
    window.addEventListener(ACTION_ERROR_EVENT, onError);
    window.addEventListener(ACTION_NOTICE_EVENT, onNotice);
    const pending = timers.current;
    return () => {
      window.removeEventListener(ACTION_ERROR_EVENT, onError);
      window.removeEventListener(ACTION_NOTICE_EVENT, onNotice);
      for (const timer of pending.values()) window.clearTimeout(timer);
      pending.clear();
    };
  }, [arm]);

  return (
    <div className="action-toasts">
      <div className="sr-only" role="status">
        {notice ? <span key={notice.id}>{notice.message}</span> : null}
      </div>
      {toasts.map((toast) => (
        <div
          className={
            toast.kind === "success"
              ? "action-toast action-toast-success"
              : "action-toast"
          }
          key={toast.id}
          // Errors interrupt; notices wait their turn in the region above.
          role={toast.kind === "error" ? "alert" : undefined}
          onPointerEnter={() => hold(toast.id)}
          onPointerLeave={(event) => {
            if (!event.currentTarget.contains(document.activeElement)) {
              arm(toast.id);
            }
          }}
          onFocusIn={() => hold(toast.id)}
          onFocusOut={(event) => {
            const toastNode = event.currentTarget;
            const next = event.relatedTarget as Node | null;
            if (!toastNode.contains(next) && !toastNode.matches(":hover")) {
              arm(toast.id);
            }
          }}
        >
          {toast.kind === "success" ? (
            <Check aria-hidden="true" size={16} strokeWidth={1.9} />
          ) : (
            <CircleAlert aria-hidden="true" size={16} strokeWidth={1.9} />
          )}
          {/* The mini player clamps long messages; the tooltip has the rest. */}
          <span className="action-toast-message" title={toast.message}>
            {toast.message}
          </span>
          <button
            type="button"
            aria-label="Dismiss"
            onClick={() => dismiss(toast.id)}
          >
            <X aria-hidden="true" size={14} strokeWidth={1.9} />
          </button>
        </div>
      ))}
    </div>
  );
}
