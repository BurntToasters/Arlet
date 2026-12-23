import { CircleAlert, X } from "lucide-preact";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useAppSlices } from "../app/context.tsx";
import { isDeveloperTokenExpired } from "../app/session-health.ts";
import { reloadAfterDownload } from "../app/controller-support.ts";

export const TOKEN_EXPIRY_WARNING_DAYS = 14;
const DAY_MS = 86_400_000;
const WARNING_MS = TOKEN_EXPIRY_WARNING_DAYS * DAY_MS;
/** Longest single timer; the warning start is often days away. */
const MAX_TIMER_MS = 3_600_000;

type ExpiryPhase = "warning" | "expired";

/**
 * Kept at module level, not in component state, because the notice unmounts
 * when the app enters the mini player. Tied to one token and phase, so a
 * dismissed warning returns once the token has actually expired.
 */
let dismissal: { expiresAt: number; phase: ExpiryPhase } | undefined;

/** The next moment the notice changes: the warning start, or the expiry. */
function nextBoundaryAt(
  expiresAt: number | undefined,
  nowMs: number,
): number | undefined {
  if (expiresAt === undefined || isDeveloperTokenExpired(expiresAt, nowMs)) {
    return undefined;
  }
  const warningStart = expiresAt - WARNING_MS;
  return nowMs < warningStart ? warningStart : expiresAt;
}

/**
 * Apple Music access uses a developer token that Arlet downloads at launch.
 * Warn before it expires; Reconnect reloads the window, which downloads a
 * fresh token.
 */
export function TokenExpiryNotice({
  now = Date.now,
  isDevelopment = import.meta.env.DEV,
  reload = reloadAfterDownload,
}: {
  now?: () => number;
  isDevelopment?: boolean;
  reload?: () => void;
}): JSX.Element | null {
  const state = useAppSlices("developerTokenExpiresAt");
  // Only a re-render: the phase is derived from the clock on each render.
  const [tick, setTick] = useState(0);
  const expiresAt = state.developerTokenExpiresAt;
  const nowMs = now();
  const boundaryAt = nextBoundaryAt(expiresAt, nowMs);

  useEffect(() => {
    if (boundaryAt === undefined) return undefined;
    const delay = Math.min(Math.max(boundaryAt - now(), 1_000), MAX_TIMER_MS);
    const timer = setTimeout(() => setTick((value) => value + 1), delay);
    return () => clearTimeout(timer);
  }, [boundaryAt, now, tick]);

  if (isDevelopment || expiresAt === undefined) return null;
  const remaining = expiresAt - nowMs;
  if (remaining > WARNING_MS) return null;
  const phase: ExpiryPhase = isDeveloperTokenExpired(expiresAt, nowMs)
    ? "expired"
    : "warning";
  if (dismissal?.expiresAt === expiresAt && dismissal.phase === phase) {
    return null;
  }
  const days = Math.max(1, Math.floor(remaining / DAY_MS));
  const message =
    phase === "expired"
      ? "Arlet's Apple Music access has expired. Reconnect to refresh it."
      : `Arlet's Apple Music access expires in ${days} ${days === 1 ? "day" : "days"}. Reconnect to refresh it.`;
  return (
    <div className="token-expiry-notice" role="alert">
      <CircleAlert aria-hidden="true" size={16} strokeWidth={1.9} />
      <span>{message}</span>
      <button className="token-expiry-action" type="button" onClick={reload}>
        Reconnect
      </button>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => {
          dismissal = { expiresAt, phase };
          setTick((value) => value + 1);
        }}
      >
        <X aria-hidden="true" size={14} strokeWidth={1.9} />
      </button>
    </div>
  );
}
