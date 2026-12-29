import { WifiOff } from "lucide-preact";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { reloadAfterDownload } from "../app/controller-support.ts";
import { reportNotice } from "./action-errors.ts";

/** For a Reconnect button: says why nothing happens yet. */
export function reconnect(): void {
  if (reloadAfterDownload()) {
    reportNotice("Arlet reconnects when the update has downloaded.");
  }
}

/**
 * Shown while MusicKit cannot start. MusicKit loads from Apple's CDN, so a
 * reload is the reliable way to retry once the connection is back.
 */
export function OfflineBanner({
  reload = reconnect,
}: {
  reload?: () => void;
}): JSX.Element {
  const [offline, setOffline] = useState(() => !navigator.onLine);

  useEffect(() => {
    // The browser can be online while Apple's services are not, so the copy
    // follows navigator.onLine rather than assuming a network outage.
    const update = (): void => setOffline(!navigator.onLine);
    window.addEventListener("online", update);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", update);
      window.removeEventListener("offline", update);
    };
  }, []);

  return (
    <div className="offline-banner" role="status">
      <WifiOff aria-hidden="true" size={16} strokeWidth={1.9} />
      <span>
        {offline
          ? "You're offline."
          : "Arlet can't connect to Apple Music right now."}{" "}
        Showing your cached library; playback needs a connection.
      </span>
      <button className="secondary-button" type="button" onClick={reload}>
        Reconnect
      </button>
    </div>
  );
}
