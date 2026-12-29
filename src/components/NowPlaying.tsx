import {
  Maximize,
  Minimize,
  MoreHorizontal,
  Radio,
  Repeat,
  Repeat1,
  Shuffle,
  Star,
  ThumbsDown,
  X,
} from "lucide-preact";
import type { JSX } from "preact";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import {
  shallowEqual,
  speakSongAfter,
  useAppController,
  useAppRouter,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import { ratingKeyOf, trackRatingTarget } from "../app/ratings.ts";
import type { MusicEntityRef } from "../domain/music.ts";
import { useLiveMetadata } from "../musickit/live-metadata.ts";
import {
  ARTWORK_BACKDROP_BUCKET,
  normalizeArtworkUrl,
} from "../musickit/normalize.ts";
import { catalogSongIdOf } from "../musickit/song-info.ts";
import { Artwork } from "./Artwork.tsx";
import { IconButton } from "./IconButton.tsx";
import {
  AUTOPLAY_LOCKED_TITLE,
  liveSubtitle,
  PlayerError,
} from "./PlayerBar.tsx";
import { VirtualList } from "./VirtualList.tsx";
import { reportActionError } from "./action-errors.ts";
import { useModalDialog } from "./use-modal-dialog.ts";
import { PlaybackProgress, TransportControls } from "./TransportControls.tsx";
import { VolumeControl } from "./VolumeControl.tsx";
import { displayArtistLinks } from "./artist-links.ts";
import { requestContextMenu } from "./context-menu-events.ts";
import { trackContextAttributes } from "./track-context.ts";
import {
  closeNowPlayingLeavingFullscreen,
  isWindowFullscreen,
  toggleWindowFullscreen,
} from "./window-fullscreen.ts";

/** Matches the `.now-playing` exit transition in 24-now-playing.css. */
const CLOSE_TRANSITION_MS = 200;

function prefersReducedMotion(): boolean {
  return (
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false
  );
}

/**
 * Keeps the dialog mounted through its exit transition after `open` turns
 * false. Reduced motion unmounts at once, so no transition is waited for.
 */
function useDialogPresence(open: boolean): {
  rendered: boolean;
  closing: boolean;
} {
  const [exiting, setExiting] = useState(false);
  const wasOpen = useRef(false);
  // The closing dialog takes focus as it mounts, so it must not mount late.
  useLayoutEffect(() => {
    if (open) {
      wasOpen.current = true;
      setExiting(false);
      return undefined;
    }
    if (!wasOpen.current) return undefined;
    wasOpen.current = false;
    if (prefersReducedMotion()) return undefined;
    setExiting(true);
    const id = window.setTimeout(() => setExiting(false), CLOSE_TRANSITION_MS);
    return () => window.clearTimeout(id);
  }, [open]);
  return { rendered: open || exiting, closing: !open && exiting };
}

/** Full-window Now Playing view. Mounted while open and through its exit. */
export function NowPlaying(): JSX.Element | null {
  // Only `ui` decides mounting; playback ticks re-render the dialog alone.
  const nowPlayingOpen = useAppSelector((store) => store.ui.nowPlayingOpen);
  const { rendered, closing } = useDialogPresence(nowPlayingOpen);
  if (!rendered) return null;
  return <NowPlayingDialog closing={closing} />;
}

function NowPlayingDialog({ closing }: { closing: boolean }): JSX.Element {
  const state = useAppSlices("initialization", "playback");
  const controller = useAppController();
  const router = useAppRouter();
  const dialogRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [fullscreen, setFullscreenState] = useState(false);
  const playback = state.playback;
  const current = playback.current;
  const playing = playback.status === "playing";
  const loading = playback.status === "loading";
  const canControl =
    state.initialization.status === "ready" && Boolean(current);
  const favoriteTarget = current ? trackRatingTarget(current) : undefined;
  const favoriteKey = favoriteTarget ? ratingKeyOf(favoriteTarget) : undefined;
  // Only the playing track's rating, so other ratings do not re-render the dialog.
  const rating = useAppSelector((store) =>
    favoriteKey !== undefined ? store.ratings[favoriteKey] : undefined,
  );
  const favorite = rating === 1;
  const disliked = rating === -1;
  const shuffling = playback.shuffleMode === "songs";
  const repeating = playback.repeatMode !== "off";
  // Apple Music locks Shuffle and Repeat while an autoplay song plays.
  const autoplaying = playback.queue[playback.queueIndex]?.autoplay === true;
  const live = useLiveMetadata();
  // One element for the dialog's life, so its re-renders skip the rows.
  const upNext = useMemo(() => <UpNext />, []);
  const liveText = current?.isLive
    ? liveSubtitle(live, current.title)
    : undefined;

  // Layout effects for focus: a passive one can run late enough to take focus
  // back from wherever it has moved since.
  useLayoutEffect(() => {
    // Unmounting happens on every close path, including the global Esc
    // shortcut, so focus always goes back to whatever opened the overlay.
    openerRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  }, []);

  // Trapping pauses during the exit fade, so Tab reaches the page behind.
  // Focus returns to the opener on close or unmount, if it was lost here.
  useModalDialog(dialogRef, {
    active: !closing,
    returnFocus: () => openerRef.current,
    onEscape: (event) => {
      event.preventDefault();
      event.stopPropagation();
      void closeNowPlayingLeavingFullscreen();
    },
  });

  useLayoutEffect(() => {
    // The exit transition hands focus back at once, so keys and clicks reach
    // the page behind while the overlay fades out.
    if (closing) {
      const opener = openerRef.current;
      if (opener?.isConnected) opener.focus();
    } else {
      // The dialog itself: on a button, Space would press it, not play or pause.
      dialogRef.current?.focus();
    }
  }, [closing]);

  useEffect(() => {
    // Fullscreen can change outside this view (F11), so the button re-reads
    // the window state on every resize.
    let active = true;
    const refresh = (): void => {
      void isWindowFullscreen().then((value) => {
        if (active) setFullscreenState(value);
      });
    };
    refresh();
    window.addEventListener("resize", refresh);
    return () => {
      active = false;
      window.removeEventListener("resize", refresh);
    };
  }, []);

  const run = (action: () => Promise<void>): void => {
    void action().catch(reportActionError);
  };

  const onToggleFullscreen = (): void => {
    void toggleWindowFullscreen()
      .then(setFullscreenState)
      .catch(reportActionError);
  };

  const navigateTo = (kind: "album" | "artist", ref: MusicEntityRef): void => {
    // Also for the page already open, which changes no route.
    void closeNowPlayingLeavingFullscreen();
    router.navigate({
      kind,
      id: ref.id,
      ...(ref.source === "catalog" ? { source: "catalog" } : {}),
    });
  };

  const album = current?.albumRef;
  const artists = displayArtistLinks(
    current?.artistRefs ?? [],
    current?.artistName,
  );
  // Without Apple's bgColor the class and property are absent: the plain surface.
  const tint = current?.artwork?.bgColor;
  // A tiny blurred source is enough for the full-canvas and cover blooms.
  const backdropUrl = current?.artwork?.url
    ? normalizeArtworkUrl(current.artwork.url, ARTWORK_BACKDROP_BUCKET)
    : undefined;

  return (
    <div
      className={[
        "now-playing",
        tint ? "has-artwork-tint" : "",
        backdropUrl ? "has-artwork-bloom" : "",
        playing ? "is-playing" : "",
        closing ? "is-closing" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={tint ? { "--now-playing-tint": `#${tint}` } : undefined}
      role="dialog"
      aria-modal="true"
      aria-label="Now Playing"
      tabIndex={-1}
      ref={dialogRef}
    >
      {backdropUrl ? (
        <img
          className="now-playing-backdrop"
          src={backdropUrl}
          alt=""
          aria-hidden="true"
          decoding="async"
        />
      ) : null}
      <header className="now-playing-header">
        <span className="eyebrow">Now Playing</span>
        <div className="now-playing-header-actions">
          <button
            className="secondary-button"
            type="button"
            // Apple builds a song station from the catalog song only.
            disabled={
              !canControl || !current || catalogSongIdOf(current) === undefined
            }
            onClick={() => {
              if (!current) return;
              controller
                .startStation({
                  kind: "song",
                  id: current.id,
                  catalogId: current.catalogId,
                })
                .catch(reportActionError);
            }}
          >
            <Radio aria-hidden="true" size={16} /> Start station
          </button>
          <IconButton
            icon={fullscreen ? Minimize : Maximize}
            label={fullscreen ? "Exit full screen" : "Enter full screen"}
            onClick={onToggleFullscreen}
          />
          <IconButton
            icon={X}
            label="Close Now Playing"
            onClick={() => void closeNowPlayingLeavingFullscreen()}
          />
        </div>
      </header>
      <div className="now-playing-body">
        <section
          className="now-playing-hero"
          {...(current ? trackContextAttributes(current) : {})}
          data-context-current={current ? "" : undefined}
        >
          <div className="now-playing-artwork-stage">
            {backdropUrl ? (
              <img
                className="now-playing-artwork-bloom"
                src={backdropUrl}
                alt=""
                aria-hidden="true"
                decoding="async"
              />
            ) : null}
            <Artwork
              track={current}
              size="xl"
              alt={current ? `${current.title} artwork` : "No song playing"}
              priority
            />
          </div>
          <div className="now-playing-meta">
            <h2 title={current?.title}>
              {current?.title ?? "Nothing playing"}
            </h2>
            <p className="now-playing-artists">
              {liveText !== undefined ? (
                <span className="live-metadata-text" aria-live="polite">
                  {liveText}
                </span>
              ) : (
                <>
                  {album?.name && current ? (
                    <button
                      type="button"
                      aria-label={`Go to album: ${album.name}`}
                      onClick={() => navigateTo("album", album)}
                    >
                      {album.name}
                    </button>
                  ) : null}
                  {artists.length > 0
                    ? artists.map((artist, index) => (
                        <span key={artist.id}>
                          {index > 0 || album?.name ? (
                            <span aria-hidden="true"> · </span>
                          ) : null}
                          <button
                            type="button"
                            aria-label={`Go to artist: ${artist.name ?? current?.artistName ?? "Artist"}`}
                            onClick={() => navigateTo("artist", artist)}
                          >
                            {artist.name ?? current?.artistName}
                          </button>
                        </span>
                      ))
                    : (current?.artistName ?? null)}
                </>
              )}
            </p>
            {playback.error ? <PlayerError error={playback.error} /> : null}
          </div>
          <div className="now-playing-controls">
            <TransportControls
              canControl={canControl}
              playing={playing}
              loading={loading}
              onPrevious={() => run(() => speakSongAfter(controller.previous))}
              onTogglePlayback={() => run(controller.togglePlayback)}
              onNext={() => run(() => speakSongAfter(controller.next))}
            />
            <PlaybackProgress
              trackId={current?.id}
              hasTrack={Boolean(current)}
              seekable={!playback.pendingRestore?.station}
              onSeek={(seconds) => run(() => controller.seek(seconds))}
            />
            <div className="now-playing-actions">
              <div className="now-playing-group">
                {current ? (
                  <button
                    className="icon-button"
                    type="button"
                    aria-label={`More actions for ${current.title} by ${current.artistName}`}
                    title="More actions"
                    aria-haspopup="menu"
                    onClick={(event) => {
                      const target = event.currentTarget.closest<HTMLElement>(
                        "[data-context-kind]",
                      );
                      if (target) {
                        requestContextMenu(target, event.currentTarget);
                      }
                    }}
                  >
                    <MoreHorizontal
                      aria-hidden="true"
                      size={18}
                      strokeWidth={1.8}
                    />
                  </button>
                ) : null}
                {favoriteKey && favoriteTarget ? (
                  <>
                    <IconButton
                      icon={Star}
                      label={favorite ? "Undo favorite" : "Favorite"}
                      className={favorite ? "is-active" : ""}
                      disabled={!canControl}
                      onClick={() =>
                        run(() =>
                          controller.rate(favoriteTarget, favorite ? 0 : 1),
                        )
                      }
                    />
                    <IconButton
                      icon={ThumbsDown}
                      label={disliked ? "Remove dislike" : "Dislike"}
                      className={disliked ? "is-active" : ""}
                      disabled={!canControl}
                      onClick={() =>
                        run(() =>
                          controller.rate(favoriteTarget, disliked ? 0 : -1),
                        )
                      }
                    />
                  </>
                ) : null}
              </div>
              <div className="now-playing-group">
                {playback.modeCapabilities?.shuffle ? (
                  <IconButton
                    icon={Shuffle}
                    label="Toggle shuffle"
                    title={autoplaying ? AUTOPLAY_LOCKED_TITLE : undefined}
                    disabled={autoplaying}
                    pressed={shuffling}
                    className={shuffling ? "is-active" : ""}
                    onClick={() =>
                      run(() =>
                        controller.setShuffleMode(shuffling ? "off" : "songs"),
                      )
                    }
                  />
                ) : null}
                {playback.modeCapabilities?.repeat ? (
                  <IconButton
                    icon={playback.repeatMode === "one" ? Repeat1 : Repeat}
                    label={`Repeat ${playback.repeatMode ?? "off"}`}
                    title={autoplaying ? AUTOPLAY_LOCKED_TITLE : undefined}
                    disabled={autoplaying}
                    className={repeating ? "is-active" : ""}
                    onClick={() => run(() => controller.cycleRepeatMode())}
                  />
                ) : null}
              </div>
              <VolumeControl />
            </div>
          </div>
        </section>
        <section className="now-playing-side">
          <h3 className="now-playing-side-heading">Playing Next</h3>
          {upNext}
        </section>
      </div>
    </div>
  );
}

/**
 * The rest of the queue. It reads the store itself, so a volume drag, which
 * replaces `playback`, renders no row.
 */
function UpNext(): JSX.Element {
  const controller = useAppController();
  const { queue, queueIndex, autoplayStation, stationPlaying } = useAppSelector(
    ({ playback }) => ({
      queue: playback.queue,
      queueIndex: playback.queueIndex,
      autoplayStation: playback.autoplayStation,
      stationPlaying: playback.stationPlaying,
    }),
    shallowEqual,
  );
  const upcoming = queue
    .map((track, index) => ({ track, index }))
    .slice(queueIndex + 1);
  if (upcoming.length === 0) {
    return <p className="now-playing-empty">Nothing else is queued.</p>;
  }
  // Autoplay songs leave the user's list, by the same rule as the drawer.
  const split = autoplayStation !== false;
  const listed = upcoming.filter(({ track }) => !split || !track.autoplay);
  const suggested = upcoming.filter(({ track }) => split && track.autoplay);
  const renderRow = (
    { track, index }: (typeof upcoming)[number],
    editable: boolean,
  ) => (
    <li
      key={`${track.id}-${index}`}
      {...trackContextAttributes(track)}
      data-context-queue-index={editable ? String(index) : undefined}
    >
      <button
        type="button"
        data-row-play
        onClick={() =>
          void controller.playQueueItem(index).catch(reportActionError)
        }
      >
        <Artwork track={track} size="sm" alt="" />
        <span className="now-playing-queue-copy">
          <strong>{track.title}</strong>
          <small>{track.artistName}</small>
        </span>
      </button>
    </li>
  );
  // The Autoplay heading stays outside VirtualList, which needs equal rows.
  return (
    <div className="now-playing-scroll">
      <VirtualList
        className="now-playing-queue"
        aria-label="Playing Next"
        items={listed}
        getKey={({ track, index }) => `${track.id}-${index}`}
        // A station's queue cannot be edited.
        renderRow={(entry) => renderRow(entry, stationPlaying !== true)}
        scrollParentSelector=".now-playing-scroll"
      />
      {suggested.length > 0 ? (
        <section aria-labelledby="now-playing-autoplay-heading">
          <h3
            id="now-playing-autoplay-heading"
            className="now-playing-side-heading now-playing-autoplay-heading"
          >
            Autoplay
          </h3>
          <ol
            className="now-playing-queue now-playing-autoplay-list"
            aria-label="Autoplay songs"
          >
            {suggested.map((entry) => renderRow(entry, false))}
          </ol>
        </section>
      ) : null}
    </div>
  );
}
