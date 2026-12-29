import { useEffect, useState } from "preact/hooks";
import type { AppController } from "../app/controller.ts";
import type { ArtistShelves, Track } from "../domain/music.ts";
import { foldText } from "../library/view-options.ts";
import type { DetailSource } from "./library-detail-helpers.ts";

/**
 * Top songs read on their own, for an artist page whose request lacked them.
 * Results from a previous artist are ignored. Undefined until a read lands.
 */
export function useArtistTopSongs(
  controller: AppController,
  enabled: boolean,
  id: string,
  source: DetailSource,
  catalogId: string | undefined,
): Track[] | undefined {
  const key = `${source}:${id}`;
  const [loaded, setLoaded] = useState<{ key: string; tracks: Track[] }>();
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    controller
      .loadArtistTopSongs(id, source, catalogId)
      .then((tracks) => {
        if (current) setLoaded({ key, tracks });
      })
      .catch((error: unknown) => {
        controller.log(
          `Top songs unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
        if (current) setLoaded({ key, tracks: [] });
      });
    return () => {
      current = false;
    };
  }, [controller, enabled, id, source, catalogId, key]);
  return loaded?.key === key ? loaded.tracks : undefined;
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/**
 * Saved albums by this artist that the catalog's albums and shelves do not
 * show. Matched by catalog ID, else by title: library albums often lack one.
 */
export function libraryOnlyAlbums(
  saved: readonly unknown[],
  artistName: string,
  albums: readonly unknown[],
  shelves: ArtistShelves | undefined,
): unknown[] {
  const listed = new Set<string>();
  const titles = new Set<string>();
  for (const entry of [
    ...albums,
    ...(shelves?.latestRelease ?? []),
    ...(shelves?.singles ?? []),
    ...(shelves?.liveAlbums ?? []),
    ...(shelves?.compilations ?? []),
    ...(shelves?.appearsOn ?? []),
  ] as { id?: unknown; title?: unknown; name?: unknown }[]) {
    const id = text(entry.id);
    if (id) listed.add(id);
    const title = text(entry.title) ?? text(entry.name);
    if (title) titles.add(foldText(title));
  }
  const names = new Intl.Collator(undefined, { sensitivity: "base" });
  return saved.filter((entry) => {
    const album = entry as Record<string, unknown>;
    const by = text(album.artistName);
    const title = text(album.title) ?? text(album.name) ?? "";
    return (
      by !== undefined &&
      names.compare(by, artistName) === 0 &&
      !listed.has(String(album.id)) &&
      !listed.has(String(album.catalogId)) &&
      !titles.has(foldText(title))
    );
  });
}
