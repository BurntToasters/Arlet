import { LoaderCircle, X } from "lucide-preact";
import type { JSX } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useAppController, useAppSlices } from "../app/context.tsx";
import type { SongInfo, Track } from "../domain/music.ts";
import { useModalDialog } from "./use-modal-dialog.ts";

export const SONG_INFO_REQUEST = "arlet:song-info";

interface SongInfoRequestDetail {
  track: Track;
  restoreFocus?: HTMLElement;
}

/** Opens Get info for a song. The dialog mounts once in App.tsx. */
export function requestSongInfo(
  track: Track,
  restoreFocus?: HTMLElement,
): void {
  window.dispatchEvent(
    new CustomEvent<SongInfoRequestDetail>(SONG_INFO_REQUEST, {
      detail: { track, restoreFocus },
    }),
  );
}

interface InfoField {
  label: string;
  value: string;
}

function formatDuration(durationMs: number | undefined): string | undefined {
  if (!durationMs || durationMs <= 0) return undefined;
  const total = Math.floor(durationMs / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** Apple's YYYY, YYYY-MM or YYYY-MM-DD, written out for the user's locale. */
function formatReleaseDate(value: string | undefined): string | undefined {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/u.exec(value ?? "");
  if (!match) return value;
  const [, year, month, day] = match;
  const date = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day ?? 1)),
  );
  if (date.getUTCMonth() !== Number(month) - 1) return value;
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "long",
    ...(day ? { day: "numeric" } : {}),
    // The date has no time, so no zone may move it to another day.
    timeZone: "UTC",
  }).format(date);
}

function discAndTrack(info: SongInfo): string | undefined {
  const parts: string[] = [];
  if (info.discNumber) parts.push(`Disc ${info.discNumber}`);
  if (info.trackNumber) parts.push(`Track ${info.trackNumber}`);
  return parts.length ? parts.join(", ") : undefined;
}

function ratingLabel(rating: SongInfo["contentRating"]): string | undefined {
  if (rating === "explicit") return "Explicit";
  if (rating === "clean") return "Clean";
  return undefined;
}

/** Only the fields Apple returned, in display order. Every value is plain text. */
function fieldsOf(info: SongInfo): InfoField[] {
  const candidates: [string, string | undefined][] = [
    ["Composer", info.composerName],
    ["Genre", info.genreNames.join(", ") || undefined],
    ["Release date", formatReleaseDate(info.releaseDate)],
    ["Disc and track", discAndTrack(info)],
    ["Duration", formatDuration(info.durationMs)],
    ["Content rating", ratingLabel(info.contentRating)],
    ["ISRC", info.isrc],
    ["Record label", info.recordLabel],
    ["Copyright", info.copyright],
  ];
  return candidates
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([label, value]) => ({ label, value }));
}

export function SongInfoDialog(): JSX.Element | null {
  const controller = useAppController();
  const state = useAppSlices("songInfo");
  const [request, setRequest] = useState<SongInfoRequestDetail | null>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const onRequest = (event: Event): void => {
      const detail = (event as CustomEvent<SongInfoRequestDetail>).detail;
      if (!detail?.track) return;
      // Each open asks again, before the first render, so the last answer is
      // never shown. A failure is kept in the slice for the dialog to show.
      void controller.loadSongInfo(detail.track).catch(() => undefined);
      setRequest(detail);
    };
    window.addEventListener(SONG_INFO_REQUEST, onRequest);
    return () => window.removeEventListener(SONG_INFO_REQUEST, onRequest);
  }, [controller]);

  const open = request !== null;

  const close = (): void => setRequest(null);
  // Capture phase, so Escape closes this dialog before App.tsx's window
  // listener can also close Now Playing underneath it.
  useModalDialog(dialogRef, {
    active: open,
    capture: true,
    escapeAnywhere: true,
    initialFocus: () => closeButton.current,
    returnFocus: request?.restoreFocus,
    onEscape: (event) => {
      event.preventDefault();
      event.stopPropagation();
      close();
    },
  });

  if (!request) return null;

  const track = request.track;
  // The Try again button unmounts while loading, so focus stays on the dialog
  // instead of falling back to the page behind it.
  const retry = (): void => {
    dialogRef.current?.focus();
    void controller.loadSongInfo(track).catch(() => undefined);
  };
  // The slice is shared, so it only counts when it belongs to this song.
  // Anything else, including a previous song's answer, reads as loading.
  const current = state.songInfo.id === track.id ? state.songInfo : undefined;
  const info = current?.status === "success" ? current.info : undefined;
  const fields = info ? fieldsOf(info) : [];
  const failed = current?.status === "error";

  return (
    <div
      className="playlist-dialog-backdrop song-info-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <section
        ref={dialogRef}
        className="playlist-dialog song-info-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Song info"
        // A click on dialog text focuses the section, not the page behind it.
        tabIndex={-1}
      >
        <header className="playlist-dialog-header">
          <div className="song-info-heading">
            <span className="eyebrow">Get info</span>
            <h2>{track.title}</h2>
            {track.artistName ? <p>{track.artistName}</p> : null}
          </div>
          <button
            ref={closeButton}
            className="icon-button"
            type="button"
            aria-label="Close song info"
            onClick={close}
          >
            <X aria-hidden="true" size={17} />
          </button>
        </header>
        {failed ? (
          <div className="song-info-error">
            <p className="playlist-dialog-error" role="alert">
              {current?.error ?? "Song info could not be loaded."}
            </p>
            <button className="secondary-button" type="button" onClick={retry}>
              Try again
            </button>
          </div>
        ) : !info ? (
          <p className="song-info-status" role="status">
            <LoaderCircle className="spin" aria-hidden="true" size={16} />{" "}
            Loading song info…
          </p>
        ) : fields.length ? (
          <dl
            className="song-info-list"
            role="group"
            aria-label="Song details"
            tabIndex={0}
          >
            {fields.map((field) => (
              <div className="song-info-row" key={field.label}>
                <dt>{field.label}</dt>
                <dd>{field.value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="song-info-status">
            Apple Music has no other details for this song.
          </p>
        )}
      </section>
    </div>
  );
}
