import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { SelectionBar } from "../components/SelectionBar.tsx";
import { useTrackSelection } from "../components/track-selection.ts";
import { VirtualList } from "../components/VirtualList.tsx";
import type { Track } from "../domain/music.ts";
import { LibraryTrackRow, toTrack, type ResourceLike } from "./LibraryView.tsx";
import { discNumberOf, groupByDisc, type DiscGroup } from "./detail-meta.ts";
import type { DetailSource } from "./library-detail-helpers.ts";

const revealedEntries = new Set<string>();

function rememberRevealed(entry: string): void {
  revealedEntries.add(entry);
  if (revealedEntries.size > 100) {
    const oldest = revealedEntries.values().next().value;
    if (oldest !== undefined) revealedEntries.delete(oldest);
  }
}

export function TrackList({
  resources,
  canPlay,
  onPlay,
  parentKind,
  parentId,
  parentSource,
  revealSong,
  revealEntry,
}: {
  resources: ResourceLike[];
  canPlay: boolean;
  onPlay: (track: Track, index: number) => void;
  parentKind: "album" | "playlist";
  parentId: string;
  parentSource: DetailSource;
  /** Song named by an album link, revealed once its row exists. */
  revealSong?: string;
  revealEntry?: string;
}): JSX.Element {
  // Each disc is its own list, so headings sit outside the virtualized rows
  // and row-height spacers stay exact. Rows keep the album-wide index for Play.
  const groups = useMemo(
    () =>
      groupByDisc(resources, parentKind === "album" ? discNumberOf : () => 1),
    [resources, parentKind],
  );
  // Selection spans every disc, in the album's track order.
  const loadedTracks = useMemo(
    () => resources.map(toTrack).filter((item): item is Track => Boolean(item)),
    [resources],
  );
  const selection = useTrackSelection(
    loadedTracks,
    `${parentKind}:${parentId}`,
  );
  // Several discs show each track's position on its disc; play still uses the
  // album-wide index.
  const multiDisc = groups.length > 1;
  const target = useMemo(() => {
    if (!revealSong) return undefined;
    for (const group of groups) {
      const index = group.items.findIndex(
        ({ item }) => item.id === revealSong || item.catalogId === revealSong,
      );
      if (index >= 0) {
        const match = group.items[index];
        if (!match) continue;
        // Rows are keyed by their album-wide index, not the disc-local one.
        return {
          disc: group.disc,
          index,
          key: `${group.disc}:${match.index}`,
        };
      }
    }
    return undefined;
  }, [groups, revealSong]);
  const targetKey = target?.key;
  const [marked, setMarked] = useState<string>();
  useEffect(() => {
    if (!revealEntry || !targetKey || revealedEntries.has(revealEntry)) return;
    rememberRevealed(revealEntry);
    setMarked(targetKey);
    const timer = window.setTimeout(() => setMarked(undefined), 2500);
    return () => window.clearTimeout(timer);
  }, [revealEntry, targetKey]);
  const showReveal = Boolean(revealEntry && !revealedEntries.has(revealEntry));
  const renderRows = (
    rows: DiscGroup<ResourceLike>["items"],
    disc: number,
  ): JSX.Element => (
    <VirtualList
      className="library-track-list"
      items={rows}
      getKey={({ item, index }) =>
        `${item.type ?? "track"}:${item.id}:${index}`
      }
      revealIndex={
        showReveal && target?.disc === disc ? target.index : undefined
      }
      renderRow={({ item, index }) => (
        <LibraryTrackRow
          resource={item}
          index={index}
          onPlay={onPlay}
          disabled={!canPlay}
          discTrackNumbers={multiDisc}
          contextData={{
            "data-context-parent-kind": parentKind,
            "data-context-parent-id": parentId,
            "data-context-parent-source": parentSource,
            "data-context-parent-index": String(index),
          }}
          selected={selection.isSelected(index)}
          onSelect={selection.handleClick}
          marked={marked === `${disc}:${index}`}
        />
      )}
    />
  );
  if (groups.length < 2) {
    return (
      <>
        <section
          className="library-list-panel"
          aria-label="Songs"
          ref={selection.setPanel}
          onKeyDown={selection.onKeyDown}
        >
          {renderRows(groups[0]?.items ?? [], groups[0]?.disc ?? 1)}
        </section>
        <SelectionBar tracks={selection.tracks} onClear={selection.clear} />
      </>
    );
  }
  return (
    <>
      <div
        className="library-disc-groups"
        ref={selection.setPanel}
        onKeyDown={selection.onKeyDown}
      >
        {groups.map((group) => (
          <section
            key={group.disc}
            className="library-disc"
            aria-labelledby={`library-disc-${group.disc}`}
          >
            <h2
              id={`library-disc-${group.disc}`}
              className="library-disc-heading"
            >
              Disc {group.disc}
            </h2>
            <div className="library-list-panel">
              {renderRows(group.items, group.disc)}
            </div>
          </section>
        ))}
      </div>
      <SelectionBar tracks={selection.tracks} onClear={selection.clear} />
    </>
  );
}
