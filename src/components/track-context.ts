import type { Track } from "../domain/music.ts";
import { serializeContextRefs } from "./context-refs.ts";

/**
 * Context-menu data for a track row. It carries what a queued song needs, since
 * the menu rebuilds the song from these attributes.
 */
export function trackContextAttributes(track: Track): Record<string, string> {
  return {
    "data-context-kind": "track",
    "data-context-id": track.id,
    "data-context-title": track.title,
    "data-context-artist": track.artistName,
    ...(track.albumRef
      ? { "data-context-album-ref": serializeContextRefs(track.albumRef) }
      : {}),
    ...(track.artistRefs?.length
      ? {
          "data-context-artist-refs": serializeContextRefs(track.artistRefs),
        }
      : {}),
    ...(track.albumTitle ? { "data-context-album": track.albumTitle } : {}),
    ...(track.artwork?.url
      ? { "data-context-artwork": track.artwork.url }
      : {}),
    ...(track.resourceType
      ? { "data-context-resource-type": track.resourceType }
      : {}),
    ...(track.catalogId ? { "data-context-catalog-id": track.catalogId } : {}),
    ...(track.explicit !== undefined
      ? { "data-context-explicit": String(track.explicit) }
      : {}),
    ...(track.playable === false ? { "data-context-playable": "false" } : {}),
    ...(track.catalogUrl
      ? { "data-context-catalog-url": track.catalogUrl }
      : {}),
    ...(track.durationMs && track.durationMs > 0
      ? { "data-context-duration": String(track.durationMs) }
      : {}),
  };
}
