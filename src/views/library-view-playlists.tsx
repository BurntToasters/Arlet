import { ChevronDown, ChevronRight, Folder } from "lucide-preact";
import type { JSX } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useAppRouter } from "../app/context.tsx";
import { sortItems, type LibrarySort } from "../library/view-options.ts";
import type { ResourceLike } from "./library-view-convert.ts";
import { ResourceCard } from "./library-view-cards.tsx";
import { contextData, remembered } from "./library-view-shared.ts";

export function PlaylistTree({
  resources,
  router,
  sort,
  filtered,
}: {
  resources: ResourceLike[];
  router: ReturnType<typeof useAppRouter>;
  sort: LibrarySort;
  /** A text or favorites filter is on, so folders with no match are hidden. */
  filtered: boolean;
}): JSX.Element {
  const [, setToggles] = useState(0);
  useEffect(() => {
    if (!filtered) remembered.filterClosedFolders = {};
  }, [filtered]);
  const folders = resources.filter((resource) => resource.isFolder);
  const playlists = resources.filter((resource) => !resource.isFolder);
  const folderIds = new Set(folders.map((folder) => folder.id));
  const children = new Map<string, ResourceLike[]>();
  for (const resource of resources) {
    if (!resource.parentId) continue;
    const siblings = children.get(resource.parentId);
    if (siblings) siblings.push(resource);
    else children.set(resource.parentId, [resource]);
  }
  const childrenOf = (parentId: string): ResourceLike[] =>
    children.get(parentId) ?? [];
  const isRoot = (resource: ResourceLike): boolean =>
    !resource.parentId || !folderIds.has(resource.parentId);
  // Folders sort by title only for title sorts; otherwise they keep their order.
  const orderFolders = (list: ResourceLike[]): ResourceLike[] =>
    sort === "title-asc" || sort === "title-desc"
      ? sortItems(list, sort)
      : list;
  // Only matching playlists are in `resources`, so a folder shows when one sits below it.
  const hasShownContent = (folder: ResourceLike): boolean =>
    childrenOf(folder.id).some(
      (child) => !child.isFolder || hasShownContent(child),
    );
  const shownFolders = (list: ResourceLike[]): ResourceLike[] =>
    orderFolders(filtered ? list.filter(hasShownContent) : list);
  const renderPlaylist = (
    playlist: ResourceLike,
    listItem = false,
  ): JSX.Element => (
    <ResourceCard
      key={playlist.id}
      listItem={listItem}
      resource={playlist}
      kind="playlist"
      editInAppleMusic
      onOpen={() => router.navigate({ kind: "playlist", id: playlist.id })}
    />
  );
  const renderFolder = (folder: ResourceLike, depth = 0): JSX.Element => {
    const isOpen = filtered
      ? !remembered.filterClosedFolders[folder.id]
      : (remembered.openFolders[folder.id] ?? true);
    const nestedPlaylists = childrenOf(folder.id).filter(
      (child) => !child.isFolder,
    );
    const nestedFolders = shownFolders(
      childrenOf(folder.id).filter((child) => child.isFolder),
    );
    return (
      <div
        className="playlist-folder"
        key={folder.id}
        style={{ "--folder-depth": depth }}
      >
        <button
          className="playlist-folder-heading"
          type="button"
          aria-expanded={isOpen}
          {...contextData(folder, "folder")}
          onClick={() => {
            if (filtered) {
              if (isOpen) remembered.filterClosedFolders[folder.id] = true;
              else delete remembered.filterClosedFolders[folder.id];
            } else {
              remembered.openFolders[folder.id] = !isOpen;
            }
            setToggles((count) => count + 1);
          }}
        >
          {isOpen ? (
            <ChevronDown size={16} aria-hidden="true" />
          ) : (
            <ChevronRight size={16} aria-hidden="true" />
          )}
          <Folder size={16} aria-hidden="true" />
          <span>{folder.title}</span>
        </button>
        {isOpen ? (
          <div className="library-card-grid playlist-folder-content">
            {nestedFolders.map((child) => renderFolder(child, depth + 1))}
            {nestedPlaylists.map((playlist) => renderPlaylist(playlist))}
          </div>
        ) : null}
      </div>
    );
  };
  const rootFolders = shownFolders(folders.filter(isRoot));
  const rootPlaylists = playlists.filter(isRoot);
  return (
    <div className="playlist-tree">
      {rootFolders.map((folder) => renderFolder(folder))}
      {rootPlaylists.length ? (
        <div className="library-card-grid" role="list">
          {rootPlaylists.map((playlist) => renderPlaylist(playlist, true))}
        </div>
      ) : null}
    </div>
  );
}
