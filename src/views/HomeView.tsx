import {
  AlertCircle,
  ArrowRight,
  Disc3,
  Headphones,
  ListMusic,
  LoaderCircle,
  RefreshCw,
  Search,
} from "lucide-preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import {
  useAppController,
  useAppRouter,
  useAppSlices,
} from "../app/context.tsx";
import { Artwork } from "../components/Artwork.tsx";
import { CardActions, CardShell } from "../components/CardActions.tsx";
import { SkeletonCardGrid, SkeletonStatus } from "../components/Skeleton.tsx";
import { EmptyState } from "./EmptyState.tsx";
import { toResource, toTrack, type ResourceLike } from "./LibraryView.tsx";
import { OfflineState } from "./CatalogPage.tsx";
import { reloadAfterDownload } from "../app/controller-support.ts";
import { AlbumCardGrid, shelfResources } from "./AlbumShelves.tsx";
import { detailContext } from "./detail-context.ts";
import { reportActionError } from "../components/action-errors.ts";
import { OfflineBanner } from "../components/OfflineBanner.tsx";
import { SongRow } from "../components/SongRow.tsx";
import type { Artist, ReplaySummary, Station, Track } from "../domain/music.ts";
import type { RuntimeAppState } from "../state.ts";

type DiscoverySource = "library" | "catalog";
type HomeStatus = "idle" | "loading" | "refreshing" | "success" | "error";

interface HomeSectionLike {
  items: unknown[];
  status: HomeStatus;
  error?: string;
  source?: DiscoverySource;
}

interface RecommendationGroupLike extends HomeSectionLike {
  id: string;
  title: string;
}

interface HomeModelLike {
  recentPlaylists: HomeSectionLike;
  recommendations: RecommendationGroupLike[];
  heavyRotation: HomeSectionLike;
  status: HomeStatus;
  stale: boolean;
  error?: string;
}

interface CollectionCard {
  id: string;
  kind: "album" | "playlist";
  source: DiscoverySource;
  resource: ResourceLike;
}

/** Stations play directly; they have no detail page to open. */
interface StationCard {
  id: string;
  kind: "station";
  source: "catalog";
  resource: ResourceLike;
  station: Station;
}

type DiscoveryCard = CollectionCard | StationCard;

function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(...values: unknown[]): string | undefined {
  return values.find(
    (value): value is string =>
      typeof value === "string" && value.trim().length > 0,
  );
}

function sourceValue(value: unknown): DiscoverySource | undefined {
  return value === "library" || value === "catalog" ? value : undefined;
}

function readHome(state: Pick<RuntimeAppState, "home">): HomeModelLike {
  const home = state.home;
  const section = (
    items: unknown[],
    error?: string,
    source?: DiscoverySource,
  ): HomeSectionLike => ({
    items,
    error,
    source,
    status: error
      ? "error"
      : home.status === "loading" || home.status === "refreshing"
        ? home.status
        : items.length
          ? "success"
          : home.status,
  });
  const recommendationGroups = home.recommendations.map(
    (group): RecommendationGroupLike => ({
      ...section(group.items, home.errors.recommendations, "catalog"),
      id: group.id,
      title: group.title,
    }),
  );
  return {
    recentPlaylists: section(
      home.recentPlaylists,
      home.errors.recentPlaylists,
      "library",
    ),
    recommendations: recommendationGroups,
    heavyRotation: section(
      home.heavyRotation,
      home.errors.heavyRotation,
      "catalog",
    ),
    status: home.status,
    stale: home.stale,
    error: home.errors.recommendations,
  };
}

function cardSource(
  value: unknown,
  fallback: DiscoverySource = "catalog",
): DiscoverySource {
  const raw = objectValue(value);
  const attributes = objectValue(raw?.attributes);
  const explicit = sourceValue(raw?.source) ?? sourceValue(attributes?.source);
  if (explicit) return explicit;
  const type = stringValue(
    raw?.type,
    raw?.resourceType,
    attributes?.type,
    attributes?.resourceType,
  );
  return type?.toLowerCase().startsWith("library-") ? "library" : fallback;
}

function discoveryCards(
  section: Pick<HomeSectionLike, "items" | "source">,
  fallbackSource: DiscoverySource,
): DiscoveryCard[] {
  const seen = new Set<string>();
  const cards: DiscoveryCard[] = [];
  for (const item of section.items) {
    const resource = toResource(item);
    if (!resource || seen.has(resource.id)) continue;
    const type = `${resource.type ?? ""} ${resource.kind ?? ""}`.toLowerCase();
    const kind = type.includes("station")
      ? "station"
      : type.includes("playlist")
        ? "playlist"
        : type.includes("album")
          ? "album"
          : undefined;
    if (!kind || type.includes("folder")) continue;
    seen.add(resource.id);
    if (kind === "station") {
      // Apple Music stations are catalog-only, whatever the shelf's source.
      cards.push({
        id: resource.id,
        kind,
        source: "catalog",
        resource,
        station: item as Station,
      });
      continue;
    }
    cards.push({
      id: resource.id,
      kind,
      source: cardSource(item, section.source ?? fallbackSource),
      resource,
    });
  }
  return cards;
}

function run(action: () => Promise<unknown> | undefined): void {
  void Promise.resolve(action()).catch(() => undefined);
}

/**
 * A station card plays through the same path as the Radio view. Stations
 * have no context-menu target, so there is no "..." button.
 */
function StationCardView({ station }: { station: Station }): JSX.Element {
  const controller = useAppController();
  const playable = Boolean(station.url);
  const track: Track = {
    id: station.id,
    title: station.name,
    artistName: station.isLive ? "Live Radio" : "Apple Music",
    artwork: station.artwork,
  };
  const play = (): void => {
    void Promise.resolve(controller.playStation(station)).catch(
      reportActionError,
    );
  };
  return (
    <CardShell listItem>
      <button
        className="home-discovery-card"
        type="button"
        disabled={!playable}
        onClick={playable ? play : undefined}
      >
        <Artwork
          track={track}
          size="lg"
          alt={`${station.name} artwork`}
          className="home-discovery-art"
        />
        <span className="home-discovery-copy">
          <strong title={station.name}>{station.name}</strong>
          <small>
            {station.description ?? (station.isLive ? "Live radio" : "Station")}
          </small>
        </span>
        <span className="home-discovery-source">Apple Music</span>
      </button>
      <CardActions
        title={station.name}
        menu={false}
        onPlay={playable ? play : undefined}
      />
    </CardShell>
  );
}

function DiscoveryCardView({
  card,
  onOpen,
}: {
  card: DiscoveryCard;
  onOpen: () => void;
}): JSX.Element {
  const controller = useAppController();
  if (card.kind === "station") {
    return <StationCardView station={card.station} />;
  }
  const track = toTrack(card.resource);
  const Icon = card.kind === "playlist" ? ListMusic : Disc3;
  return (
    <CardShell
      listItem
      contextData={{
        "data-context-kind": card.kind,
        "data-context-id": card.id,
        "data-context-title": card.resource.title,
        "data-context-route-kind": card.kind,
        "data-context-source": card.source,
      }}
      catalogUrl={card.resource.catalogUrl}
    >
      <button className="home-discovery-card" type="button" onClick={onOpen}>
        {track ? (
          <Artwork
            track={track}
            size="lg"
            alt={`${card.resource.title} artwork`}
            className="home-discovery-art"
          />
        ) : (
          <span className="home-discovery-art home-discovery-art-icon">
            <Icon aria-hidden="true" size={27} strokeWidth={1.5} />
          </span>
        )}
        <span className="home-discovery-copy">
          <strong title={card.resource.title}>{card.resource.title}</strong>
          <small title={card.resource.artistName}>
            {card.resource.artistName ??
              (card.kind === "playlist" ? "Playlist" : "Album")}
          </small>
        </span>
        <span className="home-discovery-source">
          {card.source === "library" ? "Library" : "Apple Music"}
        </span>
      </button>
      <CardActions
        title={card.resource.title}
        onPlay={
          card.resource.playable === false
            ? undefined
            : () =>
                void Promise.resolve(
                  controller.playCollection(card.kind, card.id, card.source, 0),
                ).catch(reportActionError)
        }
      />
    </CardShell>
  );
}

function SectionMessage({
  status,
  error,
  loadingLabel,
  emptyTitle,
  emptyDescription,
  onRetry,
}: {
  status: HomeStatus;
  error?: string;
  loadingLabel: string;
  emptyTitle: string;
  emptyDescription: string;
  onRetry: () => void;
}): JSX.Element | null {
  // "idle" is a load that has not started yet, not an empty shelf.
  if (status !== "success" && status !== "error" && !error) {
    return (
      <SkeletonStatus label={loadingLabel}>
        <SkeletonCardGrid count={6} />
      </SkeletonStatus>
    );
  }
  if (error) {
    return (
      <div className="home-section-feedback home-section-error" role="alert">
        <AlertCircle aria-hidden="true" size={18} />
        <span>{error}</span>
        <button
          className="quiet-button"
          type="button"
          onClick={(event) => retryFrom(event.currentTarget, onRetry)}
        >
          Try again
        </button>
      </div>
    );
  }
  return (
    <EmptyState
      icon={ListMusic}
      title={emptyTitle}
      description={emptyDescription}
      compact
    />
  );
}

/** A retry replaces its own button, so focus moves to the section's heading. */
function retryFrom(button: HTMLElement, onRetry: () => void): void {
  button.closest("section")?.querySelector<HTMLElement>("h2, h3")?.focus();
  onRetry();
}

function DiscoverySection({
  id,
  eyebrow,
  title,
  description,
  section,
  cards,
  onOpen,
  onRetry,
  emptyTitle,
  emptyDescription,
}: {
  id: string;
  eyebrow: string;
  title: string;
  description: string;
  section: HomeSectionLike;
  cards: DiscoveryCard[];
  onOpen: (card: DiscoveryCard) => void;
  onRetry: () => void;
  emptyTitle: string;
  emptyDescription: string;
}): JSX.Element {
  return (
    <section className="home-feed-section" aria-labelledby={`${id}-heading`}>
      <div className="section-heading">
        <div>
          <span className="eyebrow">{eyebrow}</span>
          <h2 id={`${id}-heading`} tabIndex={-1}>
            {title}
          </h2>
          <p className="home-feed-description">{description}</p>
        </div>
        {section.status === "refreshing" ? (
          <LoaderCircle
            className="home-section-refresh spin"
            role="img"
            aria-label={`Refreshing ${title}`}
            size={16}
          />
        ) : null}
      </div>
      {cards.length ? (
        <div className="home-discovery-grid" role="list">
          {cards.map((card) => (
            <DiscoveryCardView
              key={`${card.source}:${card.kind}:${card.id}`}
              card={card}
              onOpen={() => onOpen(card)}
            />
          ))}
        </div>
      ) : (
        <SectionMessage
          status={section.status}
          error={section.error}
          loadingLabel={`Loading ${title}…`}
          emptyTitle={emptyTitle}
          emptyDescription={emptyDescription}
          onRetry={onRetry}
        />
      )}
      {section.error && cards.length ? (
        <p className="home-section-stale" role="status">
          Refresh failed. Showing saved data. {section.error}
        </p>
      ) : null}
    </section>
  );
}

function RecommendationSection({
  group,
  onOpen,
  onRetry,
}: {
  group: RecommendationGroupLike;
  onOpen: (card: DiscoveryCard) => void;
  onRetry: () => void;
}): JSX.Element {
  const cards = discoveryCards(group, "catalog");
  return (
    <section
      className="home-feed-section home-recommendation-group"
      aria-labelledby={`${group.id}-heading`}
    >
      <div className="section-heading">
        <div>
          <span className="eyebrow">Recommendations</span>
          <h3 id={`${group.id}-heading`} tabIndex={-1}>
            {group.title}
          </h3>
        </div>
        {group.status === "refreshing" ? (
          <LoaderCircle
            className="home-section-refresh spin"
            role="img"
            aria-label={`Refreshing ${group.title}`}
            size={16}
          />
        ) : null}
      </div>
      {cards.length ? (
        <div className="home-discovery-grid" role="list">
          {cards.map((card) => (
            <DiscoveryCardView
              key={`${card.source}:${card.kind}:${card.id}`}
              card={card}
              onOpen={() => onOpen(card)}
            />
          ))}
        </div>
      ) : (
        <SectionMessage
          status={group.status}
          error={group.error}
          loadingLabel={`Loading ${group.title}…`}
          emptyTitle="No recommendations yet"
          emptyDescription="Apple Music will show recommendations after you listen to more music."
          onRetry={onRetry}
        />
      )}
    </section>
  );
}

/** "Replay 2026: Top Songs" when Apple names the year, else "Replay: Top Songs". */
function replayTitle(replay: ReplaySummary, name: string): string {
  return replay.year ? `Replay ${replay.year}: ${name}` : `Replay: ${name}`;
}

/** Replay's top songs; a song plays from its place in the list, as on an artist page. */
function ReplaySongs({
  title,
  tracks,
}: {
  title: string;
  tracks: Track[];
}): JSX.Element {
  const controller = useAppController();
  return (
    <section
      className="home-feed-section"
      aria-labelledby="replay-songs-heading"
      data-shelf="replay-songs"
    >
      <div className="section-heading">
        <div>
          <span className="eyebrow">Apple Music Replay</span>
          <h2 id="replay-songs-heading">{title}</h2>
        </div>
      </div>
      <div className="library-list-panel">
        <ol className="library-track-list">
          {tracks.map((track, index) => (
            <SongRow
              key={`${track.id}:${index}`}
              track={track}
              index={index}
              onPlay={() =>
                void Promise.resolve(
                  controller.playTracks(tracks, index),
                ).catch(reportActionError)
              }
              onPlayNext={() =>
                void Promise.resolve(controller.playNextTracks([track])).catch(
                  reportActionError,
                )
              }
              disabled={false}
              rowClassName="library-track-row"
              numberClassName="library-row-number"
              copyClassName="library-row-copy"
              durationClassName="library-row-duration"
              contextData={{
                "data-context-kind": "track",
                "data-context-id": track.id,
                "data-context-title": track.title,
                "data-context-artist": track.artistName,
                ...(track.albumTitle
                  ? { "data-context-album": track.albumTitle }
                  : {}),
                ...(track.artwork?.url
                  ? { "data-context-artwork": track.artwork.url }
                  : {}),
                ...(track.resourceType
                  ? { "data-context-resource-type": track.resourceType }
                  : {}),
                ...(track.catalogId
                  ? { "data-context-catalog-id": track.catalogId }
                  : {}),
              }}
            />
          ))}
        </ol>
      </div>
    </section>
  );
}

/** Replay's top albums, as the same album cards the artist and album pages use. */
function ReplayAlbums({
  title,
  albums,
}: {
  title: string;
  albums: ReplaySummary["topAlbums"];
}): JSX.Element | null {
  const cards = shelfResources(albums);
  if (cards.length === 0) return null;
  return (
    <section
      className="home-feed-section"
      aria-labelledby="replay-albums-heading"
      data-shelf="replay-albums"
    >
      <div className="section-heading">
        <div>
          <span className="eyebrow">Apple Music Replay</span>
          <h2 id="replay-albums-heading">{title}</h2>
        </div>
      </div>
      <AlbumCardGrid albums={cards} fallbackSource="catalog" />
    </section>
  );
}

/** A round card for one of Replay's artists; opens that artist's page. */
function ReplayArtistCard({ artist }: { artist: ResourceLike }): JSX.Element {
  const router = useAppRouter();
  return (
    <CardShell
      listItem
      contextData={detailContext(artist, "artist")}
      catalogUrl={artist.catalogUrl}
    >
      <button
        className="library-card"
        type="button"
        onClick={() =>
          router.navigate({ kind: "artist", id: artist.id, source: "catalog" })
        }
      >
        <Artwork
          track={toTrack(artist)}
          size="lg"
          alt={`${artist.title} artwork`}
          className="library-card-art artist-card-art"
        />
        <span className="library-card-copy">
          <strong>{artist.title}</strong>
          <small>Artist</small>
        </span>
      </button>
      <CardActions title={artist.title} />
    </CardShell>
  );
}

/** Replay's top artists; each card opens its artist page. */
function ReplayArtists({
  title,
  artists,
}: {
  title: string;
  artists: Artist[];
}): JSX.Element | null {
  const cards = shelfResources(artists);
  if (cards.length === 0) return null;
  return (
    <section
      className="home-feed-section"
      aria-labelledby="replay-artists-heading"
      data-shelf="replay-artists"
    >
      <div className="section-heading">
        <div>
          <span className="eyebrow">Apple Music Replay</span>
          <h2 id="replay-artists-heading">{title}</h2>
        </div>
      </div>
      <div className="library-card-grid" role="list" aria-label={title}>
        {cards.map((artist) => (
          <ReplayArtistCard key={artist.id} artist={artist} />
        ))}
      </div>
    </section>
  );
}

/** The three Replay shelves; each one is left out when Apple sent none of its items. */
function ReplayShelves({ replay }: { replay: ReplaySummary }): JSX.Element {
  return (
    <>
      {replay.topSongs.length ? (
        <ReplaySongs
          title={replayTitle(replay, "Top Songs")}
          tracks={replay.topSongs}
        />
      ) : null}
      <ReplayAlbums
        title={replayTitle(replay, "Top Albums")}
        albums={replay.topAlbums}
      />
      <ReplayArtists
        title={replayTitle(replay, "Top Artists")}
        artists={replay.topArtists}
      />
    </>
  );
}

export function HomeView(): JSX.Element {
  const state = useAppSlices("auth", "home", "initialization", "library");
  const controller = useAppController();
  const router = useAppRouter();
  const authorized = state.auth.status === "authorized";
  const authorizationPending = state.auth.pending === true;
  // Signed in, with MusicKit out of reach: the sign-in welcome would be wrong.
  const offline = !authorized && state.library.offline;
  const pageHeading = useRef<HTMLHeadingElement>(null);
  const home = readHome(state);
  // readHome rebuilds its sections each render, so the cards are keyed on the
  // state arrays, which keep their identity between renders.
  const recentItems = state.home.recentPlaylists;
  const heavyItems = state.home.heavyRotation;
  const recentCards = useMemo(
    () => discoveryCards({ items: recentItems, source: "library" }, "library"),
    [recentItems],
  );
  const heavyCards = useMemo(
    () => discoveryCards({ items: heavyItems, source: "catalog" }, "catalog"),
    [heavyItems],
  );
  const loading = home.status === "loading" || home.status === "refreshing";
  const [today, setToday] = useState(() => new Date());
  const [announcement, setAnnouncement] = useState("");
  // Set by the user's refresh action; only that refresh gets "Home updated.".
  const refreshAsked = useRef(false);
  const refreshStarted = useRef(false);

  useEffect(() => {
    let timer = 0;
    const armMidnight = (): void => {
      const now = new Date();
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(() => {
        setToday(new Date());
        armMidnight();
      }, midnight.getTime() - now.getTime());
    };
    armMidnight();
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (loading) {
      refreshStarted.current = refreshAsked.current;
      setAnnouncement("Loading Home…");
      return;
    }
    if (refreshAsked.current && refreshStarted.current) {
      refreshAsked.current = false;
      refreshStarted.current = false;
      setAnnouncement(home.status === "success" ? "Home updated." : "");
      return;
    }
    setAnnouncement("");
  }, [loading, home.status]);

  useEffect(() => {
    if (!authorized) return;
    run(() => controller.loadHome());
  }, [authorized, controller]);

  const refresh = (): void => {
    refreshAsked.current = true;
    run(() => controller.loadHome({ refresh: true }));
  };

  const openCard = (card: DiscoveryCard): void => {
    router.navigate({
      kind: card.kind,
      id: card.id,
      source: card.source,
    } as Parameters<typeof router.navigate>[0]);
  };

  return (
    <>
      {state.library.offline ? <OfflineBanner /> : null}
      <div className="page-heading home-heading">
        <div>
          <span className="eyebrow">Your music, your space</span>
          <h1 ref={pageHeading} tabIndex={-1}>
            Home
          </h1>
        </div>
        <div className="home-heading-actions">
          <span className="home-date">
            {new Intl.DateTimeFormat(undefined, {
              weekday: "long",
              month: "long",
              day: "numeric",
            }).format(today)}
          </span>
          {authorized ? (
            <button
              className="icon-button"
              type="button"
              aria-label="Refresh Home"
              aria-disabled={loading || undefined}
              onClick={() => {
                if (!loading) refresh();
              }}
            >
              <RefreshCw
                aria-hidden="true"
                size={16}
                className={loading ? "spin" : ""}
              />
            </button>
          ) : null}
        </div>
      </div>
      <p className="sr-only" role="status">
        {announcement}
      </p>

      {offline ? (
        <OfflineState headingLevel={2} reconnect={false} />
      ) : !authorized ? (
        <>
          <section className="welcome-card">
            <div className="welcome-copy">
              <span className="welcome-kicker">
                <span className="pulse-dot" /> Apple Music on Arlet
              </span>
              <h2>A quieter way to listen.</h2>
              <p>
                Sign in with your Apple Music account to search and play your
                library.
              </p>
              {state.initialization.status === "error" ? (
                <p role="status">{state.initialization.message}</p>
              ) : null}
              <div className="welcome-actions">
                {state.initialization.status === "error" ? (
                  <button
                    className="primary-button"
                    type="button"
                    onClick={reloadAfterDownload}
                  >
                    <RefreshCw aria-hidden="true" size={17} strokeWidth={2} />
                    Try again
                  </button>
                ) : (
                  <button
                    className="primary-button"
                    type="button"
                    disabled={
                      state.initialization.status !== "ready" ||
                      authorizationPending
                    }
                    onClick={() =>
                      void controller.authorize().catch(reportActionError)
                    }
                  >
                    <Headphones aria-hidden="true" size={17} strokeWidth={2} />
                    {authorizationPending
                      ? "Signing in…"
                      : state.initialization.status === "ready"
                        ? "Sign in to Apple Music"
                        : "Connecting…"}
                  </button>
                )}
                <button
                  className="quiet-button"
                  type="button"
                  onClick={() => router.navigate({ kind: "browse" })}
                >
                  Explore new music{" "}
                  <ArrowRight aria-hidden="true" size={16} strokeWidth={1.8} />
                </button>
              </div>
            </div>
            <div className="welcome-art" aria-hidden="true">
              <span className="orb orb-one" />
              <span className="orb orb-two" />
              <span className="orb orb-three" />
            </div>
          </section>
          <section className="home-empty-section">
            <div className="section-heading">
              <div>
                <span className="eyebrow">Library</span>
                <h2>Nothing here yet</h2>
              </div>
            </div>
            <EmptyState
              icon={Headphones}
              title="Connect your account to begin"
              description="Your Apple Music catalog and library will be available after sign-in."
              compact
            />
          </section>
        </>
      ) : (
        <div className="home-feed">
          <DiscoverySection
            id="recently-played"
            eyebrow="Jump back in"
            title="Recently Played"
            description="Pick up where you left off."
            section={home.recentPlaylists}
            cards={recentCards}
            onOpen={openCard}
            onRetry={refresh}
            emptyTitle="Nothing played recently"
            emptyDescription="Albums, playlists and stations you play in Apple Music will appear here."
          />
          <section
            className="home-feed-section"
            aria-labelledby="recommendations-heading"
          >
            <div className="section-heading">
              <div>
                <span className="eyebrow">For you</span>
                <h2 id="recommendations-heading" tabIndex={-1}>
                  Recommendations
                </h2>
                <p className="home-feed-description">
                  Albums, playlists and stations chosen from your Apple Music
                  listening.
                </p>
              </div>
            </div>
            {home.recommendations.length ? (
              <div className="home-recommendations">
                {home.recommendations.map((group) => (
                  <RecommendationSection
                    key={group.id}
                    group={group}
                    onOpen={openCard}
                    onRetry={refresh}
                  />
                ))}
              </div>
            ) : (
              <SectionMessage
                // A failed load with no error of its own reads as empty.
                status={home.status === "error" ? "success" : home.status}
                error={loading ? undefined : home.error}
                loadingLabel="Loading recommendations…"
                emptyTitle="No recommendations yet"
                emptyDescription="Apple Music will show recommendations after you listen to more music."
                onRetry={refresh}
              />
            )}
          </section>
          <DiscoverySection
            id="heavy-rotation"
            eyebrow="Your rotation"
            title="Heavy Rotation"
            description="Favorites worth another listen."
            section={home.heavyRotation}
            cards={heavyCards}
            onOpen={openCard}
            onRetry={refresh}
            emptyTitle="Heavy Rotation is empty"
            emptyDescription="Your most-played albums, playlists and stations will appear here."
          />
          {state.home.replay ? (
            <ReplayShelves replay={state.home.replay} />
          ) : null}
          {home.stale ? (
            <p className="home-section-stale" role="status">
              Refresh failed. Some Home sections show saved data.{" "}
              {Object.values(state.home.errors).find(Boolean)}{" "}
              <button
                className="quiet-button"
                type="button"
                onClick={() => {
                  pageHeading.current?.focus();
                  refresh();
                }}
              >
                Try again
              </button>
            </p>
          ) : null}
          <div className="home-feed-search">
            <button
              className="secondary-button"
              type="button"
              onClick={() => router.navigate({ kind: "search", query: "" })}
            >
              <Search aria-hidden="true" size={16} /> Find something else
            </button>
          </div>
        </div>
      )}
    </>
  );
}
