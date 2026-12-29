import { catalogLinkOf } from "../components/context-target.ts";
import type { Station } from "../domain/music.ts";
import type { Route } from "../routing/router.ts";

/**
 * Where an Apple Music link leads. A song and a curator need a lookup first,
 * as does an album whose link names another country's `storefront`.
 */
export type AppleDestination =
  | { kind: "route"; route: Route; storefront?: string }
  | { kind: "song"; id: string; storefront?: string }
  | { kind: "curator"; id: string }
  | { kind: "station"; station: Station };

const HOST = "music.apple.com";
const ITUNES_HOST = "itunes.apple.com";
/** Other addresses Apple uses for the same pages. */
const ALIASES = ["geo.music.apple.com", "embed.music.apple.com", ITUNES_HOST];
/** itunes.apple.com also lists apps and films. */
const ITUNES_MUSIC_PATH =
  /^\/(?:[a-z]{2}\/)?(?:album|artist|playlist|song|curator|station)\//iu;
/** The starts a link typed or half pasted can have. */
const LINK_STARTS = ["https://", "http://"].flatMap((scheme) =>
  [HOST, ...ALIASES].map((host) => `${scheme}${host}`),
);
const DIGITS = /^\d{1,20}$/u;
const PLAYLIST_ID = /^pl\.[\w.-]{1,128}$/u;
const STATION_ID = /^ra\.[\w.-]{1,128}$/u;
const LIBRARY_PLAYLIST_ID = /^p\.[\w-]{1,128}$/u;
const LIBRARY_ALBUM_ID = /^l\.[\w-]{1,128}$/u;

/**
 * The first word of the text, so words shared after a link are left out. Every
 * form of an Apple Music address comes back as https on music.apple.com; other
 * text comes back as it is. Nothing is fetched.
 */
function addressOf(text: string): string {
  const word = text.trim().split(/\s/u, 1)[0] ?? "";
  // An address written without a scheme counts as https.
  const written = /^music\.apple\.com\//iu.test(word)
    ? `https://${word}`
    : word;
  let url: URL;
  try {
    url = new URL(written);
  } catch {
    return written;
  }
  const known =
    url.hostname === HOST ||
    (ALIASES.includes(url.hostname) &&
      (url.hostname !== ITUNES_HOST || ITUNES_MUSIC_PATH.test(url.pathname)));
  if (
    !known ||
    !/^https?:$/u.test(url.protocol) ||
    url.username ||
    url.password ||
    url.port
  ) {
    return written;
  }
  url.protocol = "https:";
  url.hostname = HOST;
  return url.href;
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

/** The first Apple Music link among the words of pasted text. */
export function appleLinkIn(text: string): string | undefined {
  return text
    .split(/\s+/u)
    .map((word) => word.replace(/^[(<["']+|[)>\]"'.,;!?]+$/gu, ""))
    .find((word) => word !== "" && isAppleMusicLink(word));
}

/** True while the text could still be typed on into an Apple Music link. */
export function mayBecomeAppleLink(text: string): boolean {
  const start = text.trim().toLowerCase();
  if (!start) return false;
  return (
    LINK_STARTS.some((link) => link.startsWith(start)) ||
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

const to = (route: Route): Extract<AppleDestination, { kind: "route" }> => ({
  kind: "route",
  route,
});

/**
 * The destination of an Apple Music link with a known path, else undefined.
 * The storefront and the name in the path are optional.
 */
export function appleDestinationOf(text: string): AppleDestination | undefined {
  const href = catalogLinkOf(addressOf(text));
  if (!href) return undefined;
  const url = new URL(href);
  const parts = url.pathname.split("/").filter(Boolean);
  const country = /^[a-z]{2}$/iu.test(parts[0] ?? "")
    ? parts.shift()?.toLowerCase()
    : undefined;
  const from = country ? { storefront: country } : {};
  if (parts.length !== 2 && parts.length !== 3) return undefined;
  const type = parts[0];
  // Old iTunes links write numeric IDs as "id123".
  const id = (parts[parts.length - 1] ?? "").replace(/^id(?=\d)/u, "");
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
    const song = url.searchParams.get("i") ?? "";
    return {
      ...to({
        kind: "album",
        id,
        source: "catalog",
        ...(DIGITS.test(song) ? { song } : {}),
      }),
      ...from,
    };
  }
  if (type === "artist" && DIGITS.test(id)) {
    return to({ kind: "artist", id, source: "catalog" });
  }
  if (type === "playlist" && PLAYLIST_ID.test(id)) {
    return to({ kind: "playlist", id, source: "catalog" });
  }
  if (type === "song" && DIGITS.test(id)) return { kind: "song", id, ...from };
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
