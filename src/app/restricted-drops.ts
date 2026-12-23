import { isSameTrack, type Track } from "../domain/music.ts";

/**
 * Songs MusicKit removed under a content restriction, found by comparing what
 * Arlet queued with the provider's queue. Each provider song answers for at
 * most one queued song, so duplicates count. Indexes refer to `queued`:
 * `dropped` holds the unmatched explicit songs, `missing` the other unmatched
 * songs. The restriction flags are never read.
 */
export function findRestrictedDrops(
  queued: readonly Track[],
  providerTracks: readonly Track[],
): { dropped: number[]; missing: number[] } {
  const unmatched = [...providerTracks];
  const dropped: number[] = [];
  const missing: number[] = [];
  queued.forEach((track, index) => {
    const match = unmatched.findIndex((item) => isSameTrack(item, track));
    if (match >= 0) {
      unmatched.splice(match, 1);
    } else if (track.explicit === true) {
      dropped.push(index);
    } else {
      missing.push(index);
    }
  });
  return { dropped, missing };
}

/** The notice shown when MusicKit removed explicit songs under a restriction. */
export function restrictedSkipNotice(count: number): string {
  return `Skipped ${count} explicit song${count === 1 ? "" : "s"} because Apple Music restricted explicit content.`;
}
