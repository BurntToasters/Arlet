import {
  AlertCircle,
  Disc3,
  LoaderCircle,
  Play,
  Radio,
  RefreshCw,
  Shuffle,
} from "lucide-preact";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { Fragment, type JSX } from "preact";
import {
  useAppController,
  useAppRouter,
  useAppSelector,
  useAppSlices,
} from "../app/context.tsx";
import { nameArtistLinks } from "../components/artist-links.ts";
import { Artwork } from "../components/Artwork.tsx";
import {
  canEditOf,
  editInAppleMusicAttribute,
} from "../components/context-target.ts";
import {
  OfflineState,
  SignInActions,
  StartingState,
  useAccess,
} from "./CatalogPage.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { readCollection, readDetail, toTrack } from "./LibraryView.tsx";
import type { AlbumShelves, Playlist, Track } from "../domain/music.ts";
import {
  ARTWORK_BACKDROP_BUCKET,
  normalizeArtworkUrl,
} from "../musickit/normalize.ts";
import { OfflineBanner } from "../components/OfflineBanner.tsx";
import { detailContext, resourceSource } from "./detail-context.ts";
import {
  AlbumCardGrid,
  AlbumPageShelves,
  shelfResources,
} from "./AlbumShelves.tsx";
import {
  ARTIST_TOP_SONGS_SHOWN,
  ArtistBio,
  ArtistShelves,
  ArtistShelvesSkeleton,
  artistBannerOf,
  artistBioOf,
  artistHasShelves,
  artistShelvesOf,
} from "./ArtistShelves.tsx";
import {
  act,
  callLoader,
  detailCopy,
  detailItems,
  detailResource,
  findResource,
  type DetailKind,
  type DetailSource,
} from "./library-detail-helpers.ts";
import {
  DetailHeroActions,
  DetailMoreActions,
} from "./library-detail-hero-actions.tsx";
import { DetailMore } from "./library-detail-more.tsx";
import {
  DetailSummary,
  usePlaylistCurator,
} from "./library-detail-summary.tsx";
import { TrackList } from "./library-detail-track-list.tsx";
import {
  libraryOnlyAlbums,
  useArtistTopSongs,
} from "./library-detail-artist.ts";

export function LibraryDetailView({
  kind,
  id,
  source,
}: {
  kind: DetailKind;
  id: string;
  source?: DetailSource;
}): JSX.Element {
  const state = useAppSlices("auth", "initialization", "library");
  const controller = useAppController();
  const router = useAppRouter();
  const route = router.getRoute();
  const requestedSong =
    kind === "album" && route.kind === "album" && route.id === id
      ? route.song
      : undefined;
  const entry = router.getEntry();
  const sourceDetail =
    source === "catalog" ? readDetail(state, kind, `catalog:${id}`) : undefined;
  const detail =
    sourceDetail && sourceDetail.status !== "idle"
      ? sourceDetail
      : readDetail(state, kind, id);
  // Keyed on the raw state arrays, which keep their identity between
  // renders; `detail` and `resource` are rebuilt every render.
  const collectionItems = readCollection(
    state,
    kind === "album" ? "albums" : kind === "artist" ? "artists" : "playlists",
  ).items;
  const savedAlbums = readCollection(state, "albums").items;
  const fallback = useMemo(
    () => findResource(collectionItems, id),
    [collectionItems, id],
  );
  const { resource: rawResource, item: rawItem } = detail;
  const { tracks: rawTracks, albums: rawAlbums, items: rawItems } = detail;
  const resource = useMemo(
    () => detailResource({ resource: rawResource, item: rawItem }, fallback),
    [rawResource, rawItem, fallback],
  );
  const resources = useMemo(
    () =>
      detailItems(
        { tracks: rawTracks, albums: rawAlbums, items: rawItems },
        resource,
      ),
    [rawTracks, rawAlbums, rawItems, resource],
  );
  // Albums newest first, so an artist's latest work leads the shelf.
  const artistAlbums = useMemo(
    () =>
      kind === "artist"
        ? [...resources].sort((left, right) =>
            String(right.releaseDate ?? "").localeCompare(
              String(left.releaseDate ?? ""),
            ),
          )
        : [],
    [kind, resources],
  );
  const copy = detailCopy(kind);
  const DetailIcon = copy.icon;
  const authorized =
    state.auth.status === "authorized" &&
    state.initialization.status === "ready";
  const offline = state.library.offline;
  // "idle" is a load that has not started yet, not an empty item.
  const busy = detail.status === "loading" || detail.status === "refreshing";
  const arriving = busy || detail.status === "idle";
  const known = Boolean(resource) || resources.length > 0;
  const access = useAccess();
  // Another item can reuse this component, so what follows is kept per item.
  const itemKey = `${kind}:${source ?? ""}:${id}`;
  // The error stays on screen while its retry runs, so its button keeps focus.
  const [retried, setRetried] = useState<{ item: string; error?: string }>();
  const shownError =
    detail.error ??
    (busy && retried?.item === itemKey ? retried.error : undefined);
  useEffect(() => {
    if (detail.status === "success") setRetried(undefined);
  }, [detail.status]);
  const retrying = useRef<string | undefined>(undefined);
  const waited = useRef<string | undefined>(undefined);
  // The heading takes the focus that a loading notice or a retry button left
  // behind.
  useLayoutEffect(() => {
    const retryingThis = retrying.current === itemKey;
    if (
      retryingThis ? busy || shownError : waited.current !== itemKey || !known
    ) {
      return;
    }
    retrying.current = undefined;
    waited.current = undefined;
    const active = document.activeElement;
    if (active !== document.body && active?.tagName !== "MAIN") return;
    document
      .querySelector<HTMLElement>(".content-scroll h1")
      ?.focus({ preventScroll: true });
  });

  useEffect(() => {
    if (!authorized && !offline) return;
    const loader =
      kind === "album"
        ? controller.loadAlbum
        : kind === "artist"
          ? controller.loadArtist
          : controller.loadPlaylist;
    callLoader(loader, id, source);
  }, [
    authorized,
    offline,
    controller.loadAlbum,
    controller.loadArtist,
    controller.loadPlaylist,
    id,
    kind,
    source,
  ]);

  const playbackSource: DetailSource =
    source ?? (resource ? resourceSource(resource) : undefined) ?? "library";
  // The page's songs, when it holds every one: Play starts from them
  // instead of fetching the pages again.
  const shownTracks = (): Track[] | undefined => {
    if (detail.next || detail.status === "loading") return undefined;
    const tracks = resources
      .map(toTrack)
      .filter((track): track is Track => Boolean(track));
    return tracks.length ? tracks : undefined;
  };
  const playCollection = (
    startIndex: number,
    trackId?: string,
  ): Promise<void> | undefined => {
    const shown = shownTracks();
    if ((kind === "playlist" || kind === "album") && shown) {
      return controller.playCollection(kind, id, playbackSource, startIndex, {
        trackId,
        shown,
      });
    }
    if (kind === "playlist") {
      return controller.playPlaylist(id, playbackSource, startIndex, trackId);
    }
    if (kind === "album") {
      return controller.playAlbum(id, playbackSource, startIndex, trackId);
    }
    const tracks = resources
      .map(toTrack)
      .filter((track): track is Track => Boolean(track));
    return tracks.length
      ? controller.playTracks(tracks, startIndex)
      : undefined;
  };
  const playTrack = (track: Track, index: number): void =>
    act(() => playCollection(index, track.id));
  const playAll = (): void => {
    if (resources.length) act(() => playCollection(0));
  };
  const shuffleAll = (): void => {
    if (kind === "artist") return;
    act(() =>
      controller.playCollection(kind, id, playbackSource, 0, {
        shuffle: true,
        shown: shownTracks(),
      }),
    );
  };
  // The artist's shelves come with its one request. Top songs are read on
  // their own only when that request lacked them, and only once it settled.
  const artistShelves =
    kind === "artist" ? artistShelvesOf(resource) : undefined;
  const viewTopSongs = artistShelves?.topSongs;
  // A library artist's page lists the catalog's albums, which can leave out
  // saved ones. They are compared once Apple's list is all here.
  const compareSaved =
    kind === "artist" &&
    (source ?? "library") === "library" &&
    Boolean(resource?.catalogId) &&
    (detail.status === "success" || resources.length > 0) &&
    !(detail.next && !detail.error);
  const libraryOnly = useMemo(
    () =>
      compareSaved && resource
        ? shelfResources(
            libraryOnlyAlbums(
              savedAlbums,
              resource.title,
              artistAlbums,
              artistShelves,
            ),
          )
        : [],
    [compareSaved, savedAlbums, resource, artistAlbums, artistShelves],
  );
  // Only a settled detail counts: before the first read lands the status is
  // still idle, and the fallback would fire ahead of the artist request.
  const topSongsFallback =
    kind === "artist" &&
    authorized &&
    detail.status === "success" &&
    viewTopSongs === undefined;
  const fallbackTopSongs = useArtistTopSongs(
    controller,
    topSongsFallback,
    id,
    playbackSource,
    resource?.catalogId,
  );
  // A saved page may lack the curator reference; only then read it on its own.
  const detailCurator =
    kind === "playlist" && resource
      ? (resource.raw as Partial<Playlist>).curator
      : undefined;
  const playlistCurator = usePlaylistCurator(
    controller,
    authorized &&
      kind === "playlist" &&
      source === "catalog" &&
      Boolean(resource?.raw.curatorName) &&
      !detailCurator,
    id,
  );
  const topSongs = (viewTopSongs ?? fallbackTopSongs ?? []).slice(
    0,
    ARTIST_TOP_SONGS_SHOWN,
  );
  const topSongsPending = topSongsFallback && fallbackTopSongs === undefined;
  const playTopSongs = (): void => {
    if (topSongs.length) act(() => controller.playTracks(topSongs, 0));
  };
  const shuffleTopSongs = (): void => {
    if (topSongs.length) act(() => controller.playTracksShuffled(topSongs));
  };
  const startArtistStation = (): void =>
    act(() =>
      controller.startStation({
        kind: "artist",
        id,
        catalogId: resource?.catalogId,
        source: playbackSource,
      }),
    );
  const pending = useAppSelector((store) => store.ui.pendingCollection);
  const collectionBusy =
    kind !== "artist" && pending?.kind === kind && pending.id === id;

  if (!authorized && !offline) {
    if (access === "offline") return <OfflineState />;
    if (access === "starting") {
      return <StartingState heading={copy.fallback} rows />;
    }
    return (
      <EmptyState
        headingLevel={1}
        icon={copy.icon}
        title="Sign in to open this library item"
        description="Connect your Apple Music account to view its details and play it."
        action={
          <SignInActions
            pending={state.auth.pending === true}
            disabled={state.initialization.status !== "ready"}
            onSignIn={() => act(controller.authorize)}
          />
        }
      />
    );
  }

  const loadingNotice = (
    <div className="library-feedback" role="status">
      <LoaderCircle className="spin" aria-hidden="true" size={22} /> Loading{" "}
      {copy.fallback.toLowerCase()}…
    </div>
  );

  const refresh = (): void => {
    const loader =
      kind === "album"
        ? controller.loadAlbum
        : kind === "artist"
          ? controller.loadArtist
          : controller.loadPlaylist;
    callLoader(loader, id, source, { refresh: true });
  };
  /** A failed load with nothing to list; `level` 1 when it is the whole page. */
  const errorState = (level: 1 | 2): JSX.Element => (
    <EmptyState
      headingLevel={level}
      icon={AlertCircle}
      title={`${copy.fallback} could not be loaded`}
      description={shownError ?? ""}
      compact={level === 2}
      action={
        <button
          className="secondary-button"
          type="button"
          aria-disabled={busy || undefined}
          onClick={() => {
            if (busy) return;
            setRetried({ item: itemKey, error: detail.error });
            retrying.current = itemKey;
            refresh();
          }}
        >
          Try again
        </button>
      }
    />
  );

  // Until the item is known there is nothing to name the page with.
  if (!known) {
    if (shownError) return errorState(1);
    if (arriving) {
      waited.current = itemKey;
      if (kind === "artist") return <ArtistShelvesSkeleton />;
      return loadingNotice;
    }
    return (
      <EmptyState
        headingLevel={1}
        icon={DetailIcon}
        title={kind === "artist" ? "No albums found" : "Nothing here yet"}
        description={
          kind === "artist"
            ? "Apple Music did not return albums for this artist."
            : "This item has no playable songs."
        }
      />
    );
  }

  const title = resource?.title ?? copy.fallback;
  const artist = resource?.artistName;
  const headerArtists =
    kind === "album" && resource?.artistRefs?.length
      ? nameArtistLinks(resource.artistRefs, artist)
      : undefined;
  const artworkTrack = resource ? toTrack(resource) : undefined;
  const isArtist = kind === "artist";
  // A saved list without an error is still being refreshed, unless offline.
  const refreshing =
    !offline && (busy || (detail.stale === true && !detail.error));
  // Album and playlist headers glow behind their cover; artist pages keep
  // their own banner/backdrop selectors (e2e-discovery checks those).
  const detailBackdrop =
    !isArtist && artworkTrack?.artwork?.url
      ? artworkTrack.artwork.url
      : undefined;
  // Totals only count songs that are all loaded; a partial list would under-state them.
  const complete = !detail.next && !arriving;
  // Apple's editorial banner when it has one; otherwise the blurred portrait.
  const artistBanner = isArtist ? artistBannerOf(resource) : undefined;
  const artistBackdrop =
    isArtist && !artistBanner ? artworkTrack?.artwork?.url : undefined;
  const artistBio = isArtist ? artistBioOf(resource) : undefined;
  const albumShelves =
    kind === "album" && resource
      ? (resource.raw.shelves as AlbumShelves | undefined)
      : undefined;
  // Nothing but the header: no albums, top songs or other shelves came back.
  const artistEmpty =
    isArtist &&
    libraryOnly.length === 0 &&
    artistAlbums.length === 0 &&
    topSongs.length === 0 &&
    !topSongsPending &&
    !artistHasShelves(artistShelves);
  const nothingListed = isArtist ? artistEmpty : resources.length === 0;
  return (
    <>
      {offline ? <OfflineBanner /> : null}
      <section
        className={`library-detail-hero${isArtist ? " artist-hero" : ""}${
          detailBackdrop ? " has-hero-backdrop" : ""
        }`}
        {...(resource ? detailContext(resource, kind) : {})}
        {...(resource && kind === "playlist"
          ? editInAppleMusicAttribute(
              resourceSource(resource),
              canEditOf(resource.raw),
            )
          : {})}
      >
        {/* Images, not CSS url(): the artwork URL never enters CSS. */}
        {artistBanner ? (
          <img
            className="artist-hero-banner"
            src={artistBanner}
            alt=""
            aria-hidden="true"
            decoding="async"
          />
        ) : null}
        {artistBackdrop ? (
          <img
            className="artist-hero-backdrop"
            src={normalizeArtworkUrl(artistBackdrop, ARTWORK_BACKDROP_BUCKET)}
            alt=""
            aria-hidden="true"
            decoding="async"
          />
        ) : null}
        {detailBackdrop ? (
          <img
            className="detail-hero-backdrop"
            src={normalizeArtworkUrl(detailBackdrop, ARTWORK_BACKDROP_BUCKET)}
            alt=""
            aria-hidden="true"
            decoding="async"
          />
        ) : null}
        <div className="library-detail-art">
          {artworkTrack ? (
            <Artwork
              track={artworkTrack}
              size="hero"
              alt={`${title} artwork`}
              priority
            />
          ) : (
            <span className="library-detail-icon">
              <DetailIcon aria-hidden="true" size={42} strokeWidth={1.4} />
            </span>
          )}
        </div>
        <div className="library-detail-copy">
          <span className="eyebrow">{copy.eyebrow}</span>
          <h1 tabIndex={-1} title={title}>
            {title}
          </h1>
          {artist ? (
            <p className="library-detail-artist">
              {headerArtists?.length
                ? headerArtists.map((ref, index) => (
                    <Fragment key={`${ref.source}:${ref.id}:${index}`}>
                      {index > 0 ? ", " : null}
                      <button
                        className="curator-link"
                        type="button"
                        onClick={() =>
                          router.navigate({
                            kind: "artist",
                            id: ref.id,
                            ...(ref.source === "catalog"
                              ? { source: "catalog" }
                              : {}),
                          })
                        }
                      >
                        {ref.name ?? artist}
                      </button>
                    </Fragment>
                  ))
                : artist}
            </p>
          ) : null}
          {kind !== "artist" && resource ? (
            <DetailSummary
              kind={kind}
              resource={resource}
              tracks={resources}
              complete={complete}
              curator={detailCurator ?? playlistCurator}
            />
          ) : null}
          <div className="library-detail-actions">
            {!isArtist && resources.length ? (
              <button
                className="primary-button"
                type="button"
                aria-busy={collectionBusy || undefined}
                aria-disabled={collectionBusy || undefined}
                onClick={() => {
                  if (!collectionBusy) playAll();
                }}
              >
                {collectionBusy ? (
                  <LoaderCircle className="spin" aria-hidden="true" size={16} />
                ) : (
                  <Play aria-hidden="true" size={16} fill="currentColor" />
                )}{" "}
                Play
              </button>
            ) : null}
            {!isArtist && resources.length ? (
              <button
                className="secondary-button"
                type="button"
                aria-busy={collectionBusy || undefined}
                aria-disabled={collectionBusy || undefined}
                onClick={() => {
                  if (!collectionBusy) shuffleAll();
                }}
              >
                <Shuffle aria-hidden="true" size={16} /> Shuffle
              </button>
            ) : null}
            {isArtist ? (
              <>
                {topSongs.length ? (
                  <>
                    <button
                      className="primary-button"
                      type="button"
                      onClick={playTopSongs}
                    >
                      <Play aria-hidden="true" size={16} fill="currentColor" />{" "}
                      Play
                    </button>
                    <button
                      className="secondary-button"
                      type="button"
                      onClick={shuffleTopSongs}
                    >
                      <Shuffle aria-hidden="true" size={16} /> Shuffle
                    </button>
                  </>
                ) : null}
                <button
                  className="secondary-button"
                  type="button"
                  onClick={startArtistStation}
                >
                  <Radio aria-hidden="true" size={16} /> Station
                </button>
              </>
            ) : null}
            {kind !== "artist" && resource ? (
              <DetailHeroActions
                kind={kind}
                id={id}
                resource={resource}
                controller={controller}
                online={authorized && !offline}
              />
            ) : null}
            <span className="library-detail-icon-actions">
              {kind !== "artist" && resource ? (
                <DetailMoreActions title={title} />
              ) : null}
              <button
                className="icon-button"
                type="button"
                aria-label="Refresh this page"
                onClick={refresh}
              >
                <RefreshCw
                  aria-hidden="true"
                  size={16}
                  className={refreshing ? "spin" : undefined}
                />
              </button>
            </span>
            {refreshing && resources.length ? (
              <span
                className="library-detail-refresh-status"
                role="status"
                title="Showing saved data while Apple Music refreshes."
              >
                Updating…
              </span>
            ) : null}
          </div>
        </div>
      </section>
      {kind !== "artist" && resource ? (
        <DetailMore kind={kind} resource={resource} />
      ) : null}
      {artistBio ? <ArtistBio key={id} notes={artistBio} /> : null}
      {detail.error && !nothingListed ? (
        <p className="library-stale-note" role="status">
          {detail.stale
            ? "Refresh failed. Showing saved data."
            : "Could not load more."}{" "}
          {detail.error}
        </p>
      ) : null}
      {!nothingListed ? (
        isArtist ? (
          <>
            {libraryOnly.length ? (
              <section
                id="artist-library"
                className="artist-shelf"
                aria-labelledby="artist-library-heading"
              >
                <h2 id="artist-library-heading">In your library</h2>
                <AlbumCardGrid albums={libraryOnly} fallbackSource="library" />
              </section>
            ) : null}
            <ArtistShelves
              shelves={artistShelves}
              albums={artistAlbums}
              topSongs={topSongs}
              topSongsPending={topSongsPending}
              authorized={authorized}
              playbackSource={playbackSource}
            />
          </>
        ) : (
          <TrackList
            resources={resources}
            canPlay={authorized}
            onPlay={playTrack}
            parentKind={kind === "playlist" ? "playlist" : "album"}
            parentId={id}
            parentSource={playbackSource}
            revealSong={requestedSong}
            revealEntry={entry}
          />
        )
      ) : shownError ? (
        errorState(2)
      ) : arriving ? (
        // Albums and songs are still arriving; no empty state until they land.
        isArtist ? (
          <ArtistShelvesSkeleton />
        ) : (
          loadingNotice
        )
      ) : isArtist ? (
        <EmptyState
          icon={Disc3}
          title="No albums found"
          description="Apple Music did not return albums for this artist."
          compact
        />
      ) : (
        <EmptyState
          icon={DetailIcon}
          title="Nothing here yet"
          description="This item has no playable songs."
          compact
        />
      )}
      {kind === "album" && resource ? (
        <AlbumPageShelves
          shelves={albumShelves}
          artistName={resource.artistName}
        />
      ) : null}
    </>
  );
}
