import {
  idSource,
  type MusicEntityRef,
  type MusicSource,
  type Track,
} from "../domain/music.ts";
import { resolveMusicKitMusicRequest, resolveStorefront } from "./catalog.ts";
import { httpStatusOf } from "./errors.ts";
import { normalizeTrackNavigation } from "./normalize.ts";
import { asRecord, dataArray } from "./response.ts";

export interface TrackNavigation {
  album?: MusicEntityRef;
  artists: MusicEntityRef[];
}

/**
 * A song, or an album with `resourceType` "albums", named by an Apple Music
 * link from the `linkStorefront` country's store.
 */
export type LinkedTrack = Track & { linkStorefront?: string };

type NavigationRefs = Pick<Track, "albumRef" | "artistRefs">;

function sourceForTrack(track: Track): MusicSource {
  // The ID decides: a library type with a catalog ID would ask the library
  // endpoint for a catalog song (404).
  const fromId = track.id ? idSource(track.id) : undefined;
  if (fromId) return fromId;
  if (track.resourceType)
    return track.resourceType.startsWith("library-") ? "library" : "catalog";
  if (track.albumRef?.source) return track.albumRef.source;
  return track.artistRefs?.[0]?.source ?? "catalog";
}

function resourcePathForTrack(track: Track): string {
  const type = track.resourceType?.replace(/^library-/u, "");
  return type === "music-videos" ? "music-videos" : "songs";
}

function isComplete(track: Track, refs: NavigationRefs): boolean {
  const albumNameAvailable = Boolean(refs.albumRef?.name ?? track.albumTitle);
  const artists = refs.artistRefs ?? [];
  const artistNamesAvailable = artists.every((artist) =>
    Boolean(
      artist.name ?? (artists.length === 1 ? track.artistName : undefined),
    ),
  );
  return (
    Boolean(refs.albumRef && artists.length > 0) &&
    albumNameAvailable &&
    artistNamesAvailable
  );
}

function navigationFrom(track: Track, refs: NavigationRefs): TrackNavigation {
  const artists = refs.artistRefs ?? [];
  return {
    ...(refs.albumRef
      ? {
          album: {
            ...refs.albumRef,
            name: refs.albumRef.name ?? track.albumTitle,
          },
        }
      : {}),
    artists: artists.map((artist) => ({
      ...artist,
      ...(artist.name
        ? {}
        : artists.length === 1 && track.artistName
          ? { name: track.artistName }
          : {}),
    })),
  };
}

function mergeRefs(
  known: NavigationRefs,
  loaded: NavigationRefs,
): NavigationRefs {
  const loadedArtists = loaded.artistRefs ?? [];
  const knownArtists = known.artistRefs ?? [];
  const mergedArtists = new Map(
    knownArtists.map((artist) => [`${artist.source}:${artist.id}`, artist]),
  );
  for (const artist of loadedArtists) {
    const key = `${artist.source}:${artist.id}`;
    const knownArtist = mergedArtists.get(key);
    mergedArtists.set(key, {
      ...artist,
      ...knownArtist,
      name: knownArtist?.name ?? artist.name,
    });
  }
  const albumRef = known.albumRef
    ? {
        ...loaded.albumRef,
        ...known.albumRef,
        name: known.albumRef.name ?? loaded.albumRef?.name,
      }
    : loaded.albumRef;
  return {
    ...(albumRef ? { albumRef } : {}),
    artistRefs: [...mergedArtists.values()],
  };
}

/** Most resolved or in-flight lookups kept so duplicate requests still share. */
const PENDING_LIMIT = 200;

/** Shares pending song relationship requests for one MusicKit session. */
export function createTrackNavigationResolver(
  requireMusic: () => MusicKit.MusicKitInstance,
): {
  resolve(track: Track): Promise<TrackNavigation>;
  clear(): void;
} {
  const pending = new Map<string, Promise<NavigationRefs>>();
  let generation = 0;

  const load = async (
    track: Track,
    source: MusicSource,
    storefront: string,
  ): Promise<NavigationRefs> => {
    const prefix =
      source === "catalog"
        ? `/v1/catalog/${encodeURIComponent(storefront)}`
        : "/v1/me/library";
    const resource = resourcePathForTrack(track);
    const raw = await resolveMusicKitMusicRequest(requireMusic())(
      `${prefix}/${resource}/${encodeURIComponent(track.id)}`,
      { include: "albums,artists" },
    );
    return normalizeTrackNavigation(raw);
  };

  /** This store's ID for another store's song or album, if Apple has one. */
  const equivalentId = async (
    type: "songs" | "albums",
    storefront: string,
    id: string,
  ): Promise<string | undefined> => {
    const raw = await resolveMusicKitMusicRequest(requireMusic())(
      `/v1/catalog/${encodeURIComponent(storefront)}/${type}`,
      { "filter[equivalents]": id },
    );
    const first = asRecord(dataArray(raw)[0])?.id;
    return typeof first === "string" && first ? first : undefined;
  };

  /**
   * The linked ID is tried in the user's own store first, as an ID that works
   * in both can name another edition there.
   */
  const resolveLinked = async (
    track: LinkedTrack,
  ): Promise<TrackNavigation> => {
    const { linkStorefront, ...plain } = track;
    const storefront = await resolveStorefront(requireMusic());
    const foreign = linkStorefront !== storefront.toLowerCase();
    if (plain.resourceType === "albums") {
      const albumAt = (id: string): TrackNavigation => ({
        album: { id, source: "catalog" },
        artists: [],
      });
      if (!foreign) return albumAt(plain.id);
      try {
        await resolveMusicKitMusicRequest(requireMusic())(
          `/v1/catalog/${encodeURIComponent(storefront)}/albums/${encodeURIComponent(plain.id)}`,
        );
        return albumAt(plain.id);
      } catch (error) {
        if (httpStatusOf(error) !== 404) throw error;
        const local = await equivalentId("albums", storefront, plain.id);
        return albumAt(local ?? plain.id);
      }
    }
    try {
      return await resolve(plain);
    } catch (error) {
      if (!foreign || httpStatusOf(error) !== 404) throw error;
      const local = await equivalentId("songs", storefront, plain.id);
      if (!local) throw error;
      return resolve({ ...plain, id: local });
    }
  };

  const resolve = async (track: LinkedTrack): Promise<TrackNavigation> => {
    if (track.linkStorefront !== undefined) return resolveLinked(track);
    const requestGeneration = generation;
    const known = normalizeTrackNavigation(track);
    if (!track.id || isComplete(track, known)) {
      return navigationFrom(track, known);
    }

    const source = sourceForTrack(track);
    // Shares the catalog's storefront lookup, so it is asked once per account.
    const storefront = await resolveStorefront(requireMusic());
    if (requestGeneration !== generation) return { artists: [] };
    const key = `${source}|${storefront}|${resourcePathForTrack(track)}|${track.id}`;
    let request = pending.get(key);
    if (!request) {
      request = load(track, source, storefront);
      pending.delete(key);
      pending.set(key, request);
      while (pending.size > PENDING_LIMIT) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
      }
      void request.catch(() => {
        if (pending.get(key) === request) pending.delete(key);
      });
    }
    const loaded = await request;
    if (requestGeneration !== generation) return { artists: [] };
    return navigationFrom(track, mergeRefs(known, loaded));
  };

  return {
    resolve,
    clear(): void {
      generation += 1;
      pending.clear();
    },
  };
}
