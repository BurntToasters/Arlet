import {
  CircleAlert,
  ListMusic,
  PictureInPicture2,
  Repeat,
  Repeat1,
  Shuffle,
  Star,
} from "lucide-preact";
import type { JSX } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  speakSongAfter,
  useAppController,
  useAppRouter,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import { safeErrorMessage } from "../app/controller-support.ts";
import { ratingKeyOf, trackRatingTarget } from "../app/ratings.ts";
import { isDeveloperTokenExpired } from "../app/session-health.ts";
import type { AppErrorCode } from "../domain/errors.ts";
import type { Track } from "../domain/music.ts";
import {
  useLiveMetadata,
  type LiveMetadata,
} from "../musickit/live-metadata.ts";
import type { TrackNavigation } from "../musickit/song-navigation.ts";
import {
  takeMiniPlayerReturnFocus,
  toggleMiniPlayer,
} from "../app/mini-player.ts";
import { getState, setUiState } from "../state.ts";
import { Artwork } from "./Artwork.tsx";
import { IconButton, shortcutHint } from "./IconButton.tsx";
import { SleepTimerButton } from "./SleepTimerButton.tsx";
import { VolumeControl } from "./VolumeControl.tsx";
import { reportActionError } from "./action-errors.ts";
import { useSerializedContextRefs } from "./context-refs.ts";
import { reopenPreviewNotice } from "./PreviewNotice.tsx";
import { PlaybackProgress, TransportControls } from "./TransportControls.tsx";
import { displayArtistLinks } from "./artist-links.ts";
import { trackContextAttributes } from "./track-context.ts";

export function playerErrorLabel(
  code: AppErrorCode,
  developerTokenExpired = isDeveloperTokenExpired(
    getState().developerTokenExpiresAt,
    Date.now(),
  ),
): string {
  switch (code) {
    case "NETWORK":
      return "No connection";
    case "AUTH_REQUIRED":
      return "Sign in needed";
    case "SUBSCRIPTION_REQUIRED":
      return "Subscription needed";
    case "TOKEN_EXPIRED":
      // An expired developer token is fixed by Reconnect, not by signing in.
      return developerTokenExpired ? "Access expired" : "Session expired";
    case "UPDATE_REQUIRED":
      return "Update required";
    case "MUSICKIT_INIT_FAILED":
      return "Player unavailable";
    case "PLAYBACK_FAILED":
      return "Can't play";
    case "CONTENT_UNAVAILABLE":
      return "Unavailable";
    case "RATE_LIMITED":
      return "Rate limited";
    case "UPDATER_FAILED":
      return "Update failed";
    case "UNKNOWN":
      return "Error";
  }
}

/**
 * Subtitle for a live station: its program text as plain text, or the station
 * name while the stream has not reported any.
 */
export function liveSubtitle(
  metadata: LiveMetadata | undefined,
  stationName: string,
): string {
  const text = metadata
    ? [metadata.title, metadata.artist].filter(Boolean).join(" · ")
    : "";
  return text || stationName;
}

/** Why Shuffle and Repeat are off. */
export const AUTOPLAY_LOCKED_TITLE = "Not available for Autoplay songs";

/** Why playback stopped. "Subscription needed" also reopens its notice. */
export function PlayerError({
  error,
  announce = true,
  onSubscription = reopenPreviewNotice,
}: {
  error: { code: AppErrorCode; message: string };
  announce?: boolean;
  onSubscription?: () => void;
}): JSX.Element {
  return (
    <div
      className="player-error"
      role={announce ? "status" : undefined}
      title={error.message}
    >
      <CircleAlert aria-hidden="true" size={15} strokeWidth={1.9} />
      {error.code === "SUBSCRIPTION_REQUIRED" ? (
        <button
          className="player-error-action"
          type="button"
          data-no-drag
          onClick={onSubscription}
        >
          {playerErrorLabel(error.code)}
        </button>
      ) : (
        <span>{playerErrorLabel(error.code)}</span>
      )}
    </div>
  );
}

export function PlayerBar(): JSX.Element {
  const state = useAppSlices("initialization", "playback");
  const queueOpen = useAppSelector((store) => store.ui.queueOpen);
  // Now Playing covers the bar, so it does the announcing while it is open.
  const covered = useAppSelector((store) => store.ui.nowPlayingOpen);
  const barRef = useRef<HTMLElement>(null);
  const miniToggleRef = useRef<HTMLButtonElement>(null);
  // A layout effect, so a dialog opening with the shell still takes focus last.
  // Play takes it, so Space after the mini player still means playback.
  useLayoutEffect(() => {
    if (!takeMiniPlayerReturnFocus()) return;
    const play = barRef.current?.querySelector<HTMLButtonElement>(
      ".play-button:not(:disabled)",
    );
    (play ?? miniToggleRef.current)?.focus();
  }, []);
  const controller = useAppController();
  const router = useAppRouter();
  const playback = state.playback;
  const current = playback.current;
  const playing = playback.status === "playing";
  const loading = playback.status === "loading";
  const canControl =
    state.initialization.status === "ready" && Boolean(current);
  // Apple Music locks Shuffle and Repeat while an autoplay song plays.
  const autoplaying = playback.queue[playback.queueIndex]?.autoplay === true;
  const favoriteTarget = current ? trackRatingTarget(current) : undefined;
  const favoriteKey = favoriteTarget ? ratingKeyOf(favoriteTarget) : undefined;
  // Only the playing track's rating, so other ratings do not re-render the bar.
  const favorite = useAppSelector(
    (store) => favoriteKey !== undefined && store.ratings[favoriteKey] === 1,
  );
  const live = useLiveMetadata();
  const liveText = current?.isLive
    ? liveSubtitle(live, current.title)
    : undefined;
  const [resolvedNavigation, setResolvedNavigation] = useState<{
    track: Track;
    value: TrackNavigation;
  }>();

  const artistRefsKey = JSON.stringify(current?.artistRefs ?? []);
  useEffect(() => {
    let active = true;
    if (!current) {
      setResolvedNavigation(undefined);
      return () => {
        active = false;
      };
    }
    const resolve = controller.resolveTrackNavigation;
    if (!resolve) {
      setResolvedNavigation({
        track: current,
        value: {
          album: current.albumRef,
          artists: current.artistRefs ?? [],
        },
      });
      return () => {
        active = false;
      };
    }
    void resolve(current)
      .then((value) => {
        if (active) setResolvedNavigation({ track: current, value });
      })
      .catch((error: unknown) => {
        // A passive lookup on every song change must not toast offline.
        if (active) {
          controller.log(
            `Song navigation lookup failed: ${safeErrorMessage(error)}`,
          );
        }
      });
    return () => {
      active = false;
    };
  }, [
    controller,
    current,
    current?.id,
    current?.catalogId,
    current?.albumTitle,
    current?.artistName,
    current?.albumRef?.id,
    artistRefsKey,
  ]);

  const navigation =
    current &&
    resolvedNavigation?.track.id === current.id &&
    resolvedNavigation.track.catalogId === current.catalogId
      ? resolvedNavigation.value
      : {
          album: current?.albumRef,
          artists: current?.artistRefs ?? [],
        };
  const refs = useSerializedContextRefs(navigation.album, navigation.artists);

  const artistLinks = displayArtistLinks(
    navigation.artists,
    current?.artistName,
  );

  const navigateTo = (
    kind: "album" | "artist",
    ref: NonNullable<TrackNavigation["album"]>,
  ): void => {
    router.navigate({
      kind,
      id: ref.id,
      ...(ref.source === "catalog" ? { source: "catalog" } : {}),
    });
  };

  const run = (action: () => Promise<void>): void => {
    void action().catch(reportActionError);
  };

  return (
    <footer className="player-bar" aria-label="Now Playing" ref={barRef}>
      <div
        className="player-track"
        {...(current ? trackContextAttributes(current) : {})}
        data-context-current={current ? "" : undefined}
        // Looked up for songs that arrive without them.
        data-context-album-ref={refs.album}
        data-context-artist-refs={refs.artists}
      >
        <button
          className="player-artwork-button"
          type="button"
          aria-label="Open Now Playing"
          disabled={!current}
          onClick={() => setUiState({ nowPlayingOpen: true })}
        >
          <Artwork
            track={current}
            size="sm"
            alt={current ? `${current.title} artwork` : "No song playing"}
          />
        </button>
        <div className="player-track-copy">
          <strong title={current?.title}>
            {current?.title && navigation.album ? (
              <button
                className="player-title-album"
                type="button"
                data-player-navigation="album"
                data-player-navigation-id={navigation.album.id}
                // The name starts with the visible song title.
                aria-label={
                  navigation.album.name &&
                  navigation.album.name !== current.title
                    ? `${current.title}, go to album: ${navigation.album.name}`
                    : `Go to album: ${current.title}`
                }
                onClick={() => navigateTo("album", navigation.album!)}
              >
                {current.title}
              </button>
            ) : (
              (current?.title ?? "Nothing playing")
            )}
          </strong>
          <div className="player-track-links">
            {liveText !== undefined ? (
              <span
                className="live-metadata-text"
                aria-live={covered ? "off" : "polite"}
                title={liveText}
              >
                {liveText}
              </span>
            ) : artistLinks.length ? (
              artistLinks.map((artist, index) => (
                <span
                  className="player-track-link-group"
                  key={`${artist.source}:${artist.id}`}
                >
                  {index > 0 ? <span aria-hidden="true">, </span> : null}
                  <button
                    type="button"
                    data-player-navigation="artist"
                    data-player-navigation-id={artist.id}
                    aria-label={`Go to artist: ${artist.name ?? current?.artistName ?? "Artist"}`}
                    title={artist.name ?? current?.artistName}
                    onClick={() => navigateTo("artist", artist)}
                  >
                    {artist.name ?? current?.artistName ?? "Artist"}
                  </button>
                </span>
              ))
            ) : current?.artistName ? (
              <span title={current.artistName}>{current.artistName}</span>
            ) : (
              <span>Choose something to listen to</span>
            )}
          </div>
          {playback.error ? (
            <PlayerError error={playback.error} announce={!covered} />
          ) : null}
        </div>
        {favoriteKey && favoriteTarget ? (
          <IconButton
            icon={Star}
            label={favorite ? "Undo favorite" : "Favorite"}
            className={favorite ? "is-active" : ""}
            disabled={!canControl}
            onClick={() =>
              run(() => controller.rate(favoriteTarget, favorite ? 0 : 1))
            }
          />
        ) : null}
        {current?.explicit ? (
          <span className="explicit-badge" role="img" aria-label="Explicit">
            E
          </span>
        ) : null}
      </div>

      <div className="player-center">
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
      </div>

      <div className="player-actions">
        {playback.modeCapabilities?.shuffle ? (
          <IconButton
            icon={Shuffle}
            label="Toggle shuffle"
            title={autoplaying ? AUTOPLAY_LOCKED_TITLE : undefined}
            disabled={autoplaying}
            pressed={playback.shuffleMode === "songs"}
            className={playback.shuffleMode === "songs" ? "is-active" : ""}
            onClick={() =>
              void Promise.resolve(
                controller.setShuffleMode(
                  playback.shuffleMode === "songs" ? "off" : "songs",
                ),
              ).catch(reportActionError)
            }
          />
        ) : null}
        {playback.modeCapabilities?.repeat ? (
          <IconButton
            icon={playback.repeatMode === "one" ? Repeat1 : Repeat}
            label={`Repeat ${playback.repeatMode ?? "off"}`}
            title={autoplaying ? AUTOPLAY_LOCKED_TITLE : undefined}
            disabled={autoplaying}
            className={playback.repeatMode !== "off" ? "is-active" : ""}
            onClick={() =>
              void Promise.resolve(controller.cycleRepeatMode()).catch(
                reportActionError,
              )
            }
          />
        ) : null}
        <SleepTimerButton />
        <VolumeControl />
        <button
          ref={miniToggleRef}
          className="icon-button"
          type="button"
          data-mini-player-toggle
          aria-label="Mini player"
          {...shortcutHint("Mini player", "Ctrl+Shift+M")}
          onClick={() => void toggleMiniPlayer().catch(reportActionError)}
        >
          <PictureInPicture2 aria-hidden="true" size={18} strokeWidth={1.8} />
        </button>
        <IconButton
          icon={ListMusic}
          label="Toggle Playing Next"
          pressed={queueOpen}
          className={queueOpen ? "is-active" : ""}
          onClick={controller.toggleQueue}
        />
      </div>
    </footer>
  );
}
