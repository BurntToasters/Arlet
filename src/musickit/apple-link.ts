import { catalogLinkOf } from "../components/context-target.ts";
import type { Station } from "../domain/music.ts";
import type { Route } from "../routing/router.ts";

/** Where an Apple Music link leads. A song and a curator need a lookup first. */
export type AppleDestination =
  | { kind: "route"; route: Route }
  | { kind: "song"; id: string }
  | { kind: "curator"; id: string }
  | { kind: "station"; station: Station };

const HOST = "music.apple.com";
const DIGITS = /^\d{1,20}$/u;
const PLAYLIST_ID = /^pl\.[\w.-]{1,128}$/u;
const STATION_ID = /^ra\.[\w.-]{1,128}$/u;
const LIBRARY_PLAYLIST_ID = /^p\.[\w-]{1,128}$/u;
const LIBRARY_ALBUM_ID = /^l\.[\w-]{1,128}$/u;

/** An address written without a scheme counts as https. */
function addressOf(text: string): string {
  const trimmed = text.trim();
  return /^music\.apple\.com\//iu.test(trimmed)
    ? `https://${trimmed}`
    : trimmed;
}

/** True for any web link to Apple Music, whether or not Arlet can open it. */
export function isAppleMusicLink(text: string): boolean {
  try {
    const url = new URL(addressOf(text));
    return /^https?:$/u.test(url.protocol) && url.hostname === HOST;
  } catch {
    return false;
  }
}

/** True while the text could still be typed on into an Apple Music link. */
export function mayBecomeAppleLink(text: string): boolean {
  const start = text.trim().toLowerCase();
  if (!start) return false;
  return (
    `https://${HOST}`.startsWith(start) ||
    `http://${HOST}`.startsWith(start) ||
    // Shorter starts, such as "music", are ordinary searches.
    (start.length > "music.".length && HOST.startsWith(start))
  );
}

/** A link, or the typed start of one: neither is searched as it is typed. */
export function isAppleLinkText(text: string): boolean {
  return (
    isAppleMusicLink(text) || (text.includes("://") && mayBecomeAppleLink(text))
  );
}

const to = (route: Route): AppleDestination => ({ kind: "route", route });

/**
 * The destination of an https music.apple.com link with a known path, else
 * undefined. The storefront and the name in the path are optional.
 */
export function appleDestinationOf(text: string): AppleDestination | undefined {
  const href = catalogLinkOf(addressOf(text));
  if (!href) return undefined;
  const url = new URL(href);
  const parts = url.pathname.split("/").filter(Boolean);
  if (/^[a-z]{2}$/iu.test(parts[0] ?? "")) parts.shift();
  if (parts.length !== 2 && parts.length !== 3) return undefined;
  const type = parts[0];
  const id = parts[parts.length - 1] ?? "";
  if (type === "library") {
    if (parts[1] === "playlist" && LIBRARY_PLAYLIST_ID.test(id)) {
      return to({ kind: "playlist", id });
    }
    if (parts[1] === "albums" && LIBRARY_ALBUM_ID.test(id)) {
      return to({ kind: "album", id });
    }
    return undefined;
  }
  if (type === "album" && DIGITS.test(id)) {
    return to({ kind: "album", id, source: "catalog" });
  }
  if (type === "artist" && DIGITS.test(id)) {
    return to({ kind: "artist", id, source: "catalog" });
  }
  if (type === "playlist" && PLAYLIST_ID.test(id)) {
    return to({ kind: "playlist", id, source: "catalog" });
  }
  if (type === "song" && DIGITS.test(id)) return { kind: "song", id };
  if (type === "curator" && DIGITS.test(id)) return { kind: "curator", id };
  if (type === "station" && STATION_ID.test(id)) {
    return {
      kind: "station",
      station: {
        id,
        name: "Apple Music station",
        url: `${url.origin}${url.pathname}`,
        isLive: false,
      },
    };
  }
  return undefined;
}
