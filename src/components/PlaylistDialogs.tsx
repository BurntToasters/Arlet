import { LoaderCircle, Plus, Search, X } from "lucide-preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX, TargetedEvent } from "preact";
import type { AppController } from "../app/controller.ts";
import { PlaylistPartialSaveError } from "../app/playlist-editing.ts";
import { useAppController, useAppSlices } from "../app/context.tsx";
import { safeErrorMessage } from "../app/controller-support.ts";
import type { Track } from "../domain/music.ts";
import { getState, type LibraryEntity } from "../state.ts";
import { reportActionError, reportNotice } from "./action-errors.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import {
  PLAYLIST_DIALOG_REQUEST,
  type PlaylistDialogMode,
  type PlaylistDialogRequestDetail,
} from "./playlist-events.ts";

interface PlaylistOption {
  id: string;
  name: string;
  description?: string;
  canEdit?: boolean;
  raw: Record<string, unknown>;
}

interface DialogState {
  mode: PlaylistDialogMode;
  tracks: readonly Track[];
  fromPicker: boolean;
  restoreFocus?: HTMLElement;
}

interface FolderOption {
  id: string;
  label: string;
}

/** Each nesting level adds one dash before the folder name. */
const FOLDER_LEVEL_MARK = "— ";

type PlaylistController = Pick<
  AppController,
  | "loadLibrarySection"
  | "loadAllLibrarySection"
  | "loadPlaylistFolder"
  | "searchPlaylists"
  | "createPlaylist"
  | "createPlaylistFolder"
  | "addTracksToPlaylist"
>;

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function textValue(...values: unknown[]): string | undefined {
  return values.find(
    (value): value is string =>
      typeof value === "string" && value.trim().length > 0,
  );
}

function toPlaylistOption(value: unknown): PlaylistOption | undefined {
  const raw = recordValue(value);
  if (!raw) return undefined;
  const attributes = recordValue(raw.attributes) ?? raw;
  const id = textValue(raw.id, attributes.id);
  const name = textValue(
    raw.name,
    raw.title,
    attributes.name,
    attributes.title,
  );
  if (!id || !name) return undefined;
  return {
    id,
    name,
    description: textValue(raw.description, attributes.description),
    canEdit:
      typeof raw.canEdit === "boolean"
        ? raw.canEdit
        : typeof attributes.canEdit === "boolean"
          ? attributes.canEdit
          : undefined,
    raw,
  };
}

function localPlaylists(items: readonly unknown[]): PlaylistOption[] {
  return items
    .map(toPlaylistOption)
    .filter((item): item is PlaylistOption => Boolean(item))
    .filter((item) => item.canEdit !== false);
}

/** A save outlives its dialog, so a failure after closing is still told. */
function reportLateFailure(action: string, reason: unknown): void {
  // A partial save already says how many songs arrived.
  reportActionError(
    reason instanceof PlaylistPartialSaveError
      ? reason
      : `${action} ${safeErrorMessage(reason)}`,
  );
}

function isFolderEntity(item: LibraryEntity): boolean {
  if (item.isFolder === true) return true;
  return [item.type, item.kind, item.resourceType].some(
    (value) =>
      typeof value === "string" && value.toLowerCase().includes("folder"),
  );
}

/**
 * The folders a playlist or folder can be created in, in tree order, each
 * after its parent. Folders the user cannot edit are left out with their
 * contents. The library root is not listed; it is the empty option.
 */
function folderOptions(items: readonly LibraryEntity[]): FolderOption[] {
  const folders = new Map<string, LibraryEntity>();
  for (const item of items) {
    if (isFolderEntity(item) && !folders.has(item.id)) {
      folders.set(item.id, item);
    }
  }
  const childrenOf = new Map<string, LibraryEntity[]>();
  const roots: LibraryEntity[] = [];
  for (const folder of folders.values()) {
    const parentId = textValue(folder.parentId);
    if (parentId && folders.has(parentId)) {
      childrenOf.set(parentId, [...(childrenOf.get(parentId) ?? []), folder]);
    } else {
      roots.push(folder);
    }
  }
  const options: FolderOption[] = [];
  const visited = new Set<string>();
  const visit = (folder: LibraryEntity, depth: number): void => {
    if (visited.has(folder.id) || folder.canEdit === false) return;
    visited.add(folder.id);
    const name = textValue(folder.name, folder.title) ?? folder.id;
    options.push({
      id: folder.id,
      label: `${FOLDER_LEVEL_MARK.repeat(depth)}${name}`,
    });
    for (const child of childrenOf.get(folder.id) ?? []) {
      visit(child, depth + 1);
    }
  };
  for (const root of roots) visit(root, 0);
  return options;
}

/**
 * The folder a dialog was opened from. The context menu passes the element
 * that was right-clicked, so a folder heading or a row inside a folder both
 * resolve to that folder. Anywhere else, the answer is the library root.
 */
function folderOfOpener(opener: HTMLElement | undefined): string {
  const folder = opener?.closest<HTMLElement>(".playlist-folder");
  const heading = folder?.querySelector<HTMLElement>(
    ':scope > [data-context-kind="folder"]',
  );
  return heading?.dataset.contextId ?? "";
}

async function createPlaylistWithTracks(
  controller: PlaylistController,
  name: string,
  description: string,
  tracks: readonly Track[],
  parentFolderId: string,
): Promise<void> {
  const input = {
    name,
    description: description || undefined,
    tracks: tracks.length ? tracks : undefined,
    parentFolderId: parentFolderId || undefined,
  };
  await controller.createPlaylist(input);
}

export function PlaylistDialogs(): JSX.Element | null {
  const controller = useAppController();
  const state = useAppSlices("library");
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlaylistOption[]>([]);
  const [loadingPlaylists, setLoadingPlaylists] = useState(false);
  const [loadingFolders, setLoadingFolders] = useState(false);
  const [searching, setSearching] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [parentFolderId, setParentFolderId] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  // Bumped whenever a dialog opens or closes. Async work for an earlier
  // dialog must not close or update the one shown now.
  const dialogGeneration = useRef(0);
  const isOpenDialog = (generation: number): boolean =>
    dialogGeneration.current === generation;

  useEffect(() => {
    const onRequest = (event: Event): void => {
      const detail = (event as CustomEvent<PlaylistDialogRequestDetail>).detail;
      if (
        !detail ||
        (detail.mode !== "picker" &&
          detail.mode !== "create" &&
          detail.mode !== "folder")
      )
        return;
      const generation = ++dialogGeneration.current;
      setDialog({
        mode: detail.mode,
        tracks: detail.tracks ?? [],
        fromPicker: false,
        restoreFocus: detail.restoreFocus,
      });
      setQuery("");
      setResults([]);
      setName("");
      setDescription("");
      setParentFolderId(
        detail.parentFolderId ?? folderOfOpener(detail.restoreFocus),
      );
      setError(undefined);
      setBusy(false);
      setLoadingPlaylists(detail.mode === "picker");
      const folder = getState().library.details.playlistFolder;
      const needsFolder =
        folder.lastUpdatedAt === undefined &&
        folder.items.length === 0 &&
        folder.status !== "loading";
      setLoadingFolders(needsFolder);
      if (needsFolder) {
        void Promise.resolve()
          .then(() => controller.loadPlaylistFolder())
          .catch((reason: unknown) => {
            if (isOpenDialog(generation)) setError(safeErrorMessage(reason));
          })
          .finally(() => {
            if (isOpenDialog(generation)) setLoadingFolders(false);
          });
      }
      if (detail.mode === "picker") {
        void Promise.resolve()
          .then(() => controller.loadLibrarySection("playlists"))
          .then(() => controller.loadAllLibrarySection("playlists"))
          .catch((reason: unknown) => {
            if (isOpenDialog(generation)) setError(safeErrorMessage(reason));
          })
          .finally(() => {
            if (isOpenDialog(generation)) setLoadingPlaylists(false);
          });
      }
      window.setTimeout(() => inputRef.current?.focus(), 0);
    };
    window.addEventListener(PLAYLIST_DIALOG_REQUEST, onRequest);
    return () => window.removeEventListener(PLAYLIST_DIALOG_REQUEST, onRequest);
  }, [controller]);

  const playlistItems = state.library.collections.playlists.items;
  const availablePlaylists = useMemo(
    () => localPlaylists(playlistItems),
    [playlistItems],
  );
  const folderItems = state.library.details.playlistFolder.items;
  const folderChoices = useMemo(
    () => folderOptions([...folderItems, ...playlistItems]),
    [folderItems, playlistItems],
  );
  // A preselected folder that is no longer listed falls back to the library
  // root, so the select and the request agree.
  const selectedFolderId = folderChoices.some(
    (option) => option.id === parentFolderId,
  )
    ? parentFolderId
    : "";

  useEffect(() => {
    if (dialog?.mode !== "picker") return undefined;
    const trimmed = query.trim();
    if (!trimmed) {
      setResults(availablePlaylists);
      setSearching(false);
      return undefined;
    }
    let active = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void controller
        .searchPlaylists(trimmed)
        .then((values) => {
          if (!active) return;
          setResults(
            values
              .map(toPlaylistOption)
              .filter((item): item is PlaylistOption => Boolean(item))
              .filter((item) => item.canEdit !== false),
          );
          setSearching(false);
        })
        .catch((reason: unknown) => {
          if (!active) return;
          setSearching(false);
          setError(safeErrorMessage(reason));
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [availablePlaylists, controller, dialog, query]);

  const closeDialog = (): void => {
    dialogGeneration.current += 1;
    setDialog(null);
  };
  useModalDialog(dialogRef, {
    active: dialog !== null,
    escapeAnywhere: true,
    returnFocus: dialog?.restoreFocus ?? null,
    onEscape: (event) => {
      event.preventDefault();
      closeDialog();
    },
  });

  const addToPlaylist = (playlist: PlaylistOption): void => {
    if (!dialog?.tracks.length) {
      closeDialog();
      return;
    }
    const generation = dialogGeneration.current;
    const count = dialog.tracks.length;
    setBusy(true);
    setError(undefined);
    void controller
      .addTracksToPlaylist(playlist.id, dialog.tracks)
      .then(() => {
        if (isOpenDialog(generation)) closeDialog();
        const songs = count === 1 ? "song" : "songs";
        reportNotice(`Added ${count} ${songs} to “${playlist.name}”.`);
      })
      .catch((reason: unknown) => {
        if (!isOpenDialog(generation)) {
          reportLateFailure(`Could not add to “${playlist.name}”.`, reason);
          return;
        }
        // Some batches were saved; leaving the form open would let a retry
        // add them again. Close it and report how much was saved.
        if (reason instanceof PlaylistPartialSaveError) {
          closeDialog();
          reportActionError(reason);
          return;
        }
        setBusy(false);
        setError(safeErrorMessage(reason));
      });
  };

  const submitCreate = (event: TargetedEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    const generation = dialogGeneration.current;
    const trimmed = name.trim();
    if (dialog?.mode === "folder") {
      if (!trimmed) {
        setError("Folder name is required.");
        return;
      }
      setBusy(true);
      setError(undefined);
      void controller
        .createPlaylistFolder(trimmed, selectedFolderId)
        .then(() => {
          if (isOpenDialog(generation)) closeDialog();
          reportNotice(`Created “${trimmed}”.`);
        })
        .catch((reason: unknown) => {
          if (!isOpenDialog(generation)) {
            reportLateFailure(`Could not create “${trimmed}”.`, reason);
            return;
          }
          setBusy(false);
          setError(safeErrorMessage(reason));
        });
      return;
    }
    if (!trimmed) {
      setError("Playlist name is required.");
      return;
    }
    setBusy(true);
    setError(undefined);
    const seedTracks = dialog?.tracks ?? [];
    void createPlaylistWithTracks(
      controller,
      trimmed,
      description.trim(),
      seedTracks,
      selectedFolderId,
    )
      .then(() => {
        if (isOpenDialog(generation)) closeDialog();
        const count = seedTracks.length;
        if (count > 1) {
          reportNotice(`Saved ${count} songs to “${trimmed}”.`);
        } else {
          reportNotice(`Created “${trimmed}”.`);
        }
      })
      .catch((reason: unknown) => {
        if (!isOpenDialog(generation)) {
          reportLateFailure(`Could not save “${trimmed}”.`, reason);
          return;
        }
        // The playlist already exists; leaving the form open would invite a
        // second one. Close it and report how much was saved.
        if (reason instanceof PlaylistPartialSaveError) {
          closeDialog();
          reportActionError(reason);
          return;
        }
        setBusy(false);
        setError(safeErrorMessage(reason));
      });
  };

  if (!dialog) return null;
  const picker = dialog.mode === "picker";
  const folder = dialog.mode === "folder";
  const unfiltered = query.trim() === "";
  const loadingList = unfiltered && loadingPlaylists && !searching;
  const listError =
    picker && unfiltered && !searching && !loadingPlaylists
      ? state.library.collections.playlists.error
      : undefined;
  const shownError = error ?? listError;
  return (
    <div
      className="playlist-dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeDialog();
      }}
    >
      <section
        ref={dialogRef}
        className="playlist-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="playlist-dialog-title"
      >
        <header className="playlist-dialog-header">
          <div>
            <span className="eyebrow">Apple Music</span>
            <h2 id="playlist-dialog-title">
              {picker
                ? "Add to playlist"
                : folder
                  ? "New playlist folder"
                  : "New playlist"}
            </h2>
          </div>
          <button
            className="icon-button"
            type="button"
            aria-label="Close playlist dialog"
            onClick={closeDialog}
          >
            <X aria-hidden="true" size={17} />
          </button>
        </header>

        {picker ? (
          <>
            <label className="playlist-dialog-search">
              <Search aria-hidden="true" size={16} />
              <span className="sr-only">Search playlists</span>
              <input
                ref={inputRef}
                type="search"
                value={query}
                placeholder="Search your playlists"
                onInput={(event) => {
                  setQuery(event.currentTarget.value);
                  setError(undefined);
                }}
              />
            </label>
            <div
              className="playlist-dialog-list"
              role="group"
              aria-label="Editable playlists"
            >
              {searching ||
              (unfiltered && loadingPlaylists && results.length === 0) ? (
                <p className="playlist-dialog-feedback" role="status">
                  <LoaderCircle className="spin" aria-hidden="true" size={16} />
                  {searching ? "Searching playlists…" : "Loading playlists…"}
                </p>
              ) : results.length ? (
                <>
                  {results.map((playlist) => (
                    <button
                      className="playlist-dialog-option"
                      type="button"
                      key={playlist.id}
                      aria-disabled={busy || undefined}
                      onClick={() => {
                        if (busy) return;
                        addToPlaylist(playlist);
                      }}
                    >
                      <span>
                        <strong>{playlist.name}</strong>
                        {playlist.description ? (
                          <small>{playlist.description}</small>
                        ) : null}
                      </span>
                      <Plus aria-hidden="true" size={16} />
                    </button>
                  ))}
                  {loadingList ? (
                    <p className="playlist-dialog-feedback" role="status">
                      <LoaderCircle
                        className="spin"
                        aria-hidden="true"
                        size={16}
                      />
                      Loading playlists…
                    </p>
                  ) : null}
                </>
              ) : (
                <p className="playlist-dialog-feedback">
                  No editable playlists found.
                </p>
              )}
            </div>
            {busy ? (
              <p className="playlist-dialog-feedback" role="status">
                <LoaderCircle className="spin" aria-hidden="true" size={16} />
                Adding…
              </p>
            ) : null}
            <div className="playlist-dialog-footer">
              <button
                className="secondary-button"
                type="button"
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (busy) return;
                  setDialog({ ...dialog, mode: "create", fromPicker: true });
                  setError(undefined);
                  window.setTimeout(() => inputRef.current?.focus(), 0);
                }}
              >
                <Plus aria-hidden="true" size={15} /> New playlist
              </button>
            </div>
          </>
        ) : (
          <form className="playlist-dialog-form" onSubmit={submitCreate}>
            <label>
              <span>Name</span>
              <input
                ref={inputRef}
                type="text"
                value={name}
                required
                maxLength={255}
                placeholder={folder ? "Folder name" : "Playlist name"}
                onInput={(event) => {
                  setName(event.currentTarget.value);
                  setError(undefined);
                }}
              />
            </label>
            {folder ? null : (
              <label>
                <span>
                  Description <small>(optional)</small>
                </span>
                <textarea
                  value={description}
                  rows={3}
                  maxLength={1000}
                  placeholder="What is this playlist for?"
                  onInput={(event) => setDescription(event.currentTarget.value)}
                />
              </label>
            )}
            <label>
              <span>Folder</span>
              <select
                value={selectedFolderId}
                disabled={busy}
                onChange={(event) =>
                  setParentFolderId(event.currentTarget.value)
                }
              >
                {loadingFolders ? (
                  <option disabled>Loading folders…</option>
                ) : null}
                <option value="">Library</option>
                {folderChoices.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            {!folder && dialog.tracks.length ? (
              <p className="playlist-dialog-seed">
                {dialog.tracks.length === 1
                  ? "The selected song will be added."
                  : `${dialog.tracks.length} selected songs will be added.`}
              </p>
            ) : null}
            <div className="playlist-dialog-footer">
              <button
                className="secondary-button"
                type="button"
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (busy) return;
                  if (!dialog.fromPicker) {
                    closeDialog();
                    return;
                  }
                  setDialog({ ...dialog, mode: "picker" });
                  setError(undefined);
                  setQuery("");
                  window.setTimeout(() => inputRef.current?.focus(), 0);
                }}
              >
                {dialog.fromPicker ? "Back to playlists" : "Cancel"}
              </button>
              <button
                className="primary-button"
                type="submit"
                aria-disabled={busy || undefined}
              >
                {busy
                  ? "Creating…"
                  : folder
                    ? "Create folder"
                    : "Create playlist"}
              </button>
            </div>
          </form>
        )}
        {shownError ? (
          <p className="playlist-dialog-error" role="alert">
            {shownError}
          </p>
        ) : null}
      </section>
    </div>
  );
}
