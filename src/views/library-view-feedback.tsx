import {
  AlertCircle,
  Disc3,
  History as HistoryIcon,
  ListMusic,
  Music2,
  UserRound,
  WifiOff,
} from "lucide-preact";
import type { JSX } from "preact";
import type { LibrarySection } from "../routing/router.ts";
import {
  SkeletonCardGrid,
  SkeletonRows,
  SkeletonStatus,
} from "../components/Skeleton.tsx";
import { EmptyState } from "./EmptyState.tsx";
import type { CollectionLike } from "./library-view-convert.ts";
import { SECTION_COPY } from "./library-view-shared.ts";

const EMPTY_TITLES: Record<LibrarySection, string> = {
  recent: "Nothing added yet",
  history: "No recent listening yet",
  artists: "No artists yet",
  albums: "No albums yet",
  songs: "No songs yet",
  playlists: "No playlists yet",
};

/** What a section with nothing to list shows instead. */
export function CollectionFeedback({
  collection,
  section,
  offline,
  onRetry,
}: {
  collection: CollectionLike;
  section: LibrarySection;
  offline: boolean;
  onRetry: () => void;
}): JSX.Element | null {
  if (collection.items.length > 0) return null;
  const { title } = SECTION_COPY[section];
  if (collection.error) {
    if (offline) {
      return (
        <EmptyState
          icon={WifiOff}
          title="You're offline"
          description={`Nothing is saved for ${title} yet. Reconnect to load it.`}
        />
      );
    }
    return (
      <EmptyState
        icon={AlertCircle}
        title="Library could not be loaded"
        description={collection.error}
        action={
          <button className="secondary-button" type="button" onClick={onRetry}>
            Try again
          </button>
        }
      />
    );
  }
  // "idle" is a load that has not started yet, not an empty section.
  if (collection.status !== "success") {
    const label = `Loading ${title}…`;
    if (section === "recent") {
      return (
        <SkeletonStatus label={label}>
          <SkeletonRows count={5} />
          <SkeletonCardGrid count={4} />
        </SkeletonStatus>
      );
    }
    if (
      section === "artists" ||
      section === "albums" ||
      section === "playlists"
    ) {
      return (
        <SkeletonStatus label={label}>
          <SkeletonCardGrid count={8} />
        </SkeletonStatus>
      );
    }
    return (
      <SkeletonStatus label={label}>
        <SkeletonRows count={8} />
      </SkeletonStatus>
    );
  }
  const Icon =
    section === "history"
      ? HistoryIcon
      : section === "artists"
        ? UserRound
        : section === "albums"
          ? Disc3
          : section === "playlists"
            ? ListMusic
            : Music2;
  return (
    <EmptyState
      icon={Icon}
      title={EMPTY_TITLES[section]}
      description={SECTION_COPY[section].description}
      compact
    />
  );
}
