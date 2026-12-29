import {
  AlertCircle,
  LoaderCircle,
  Play,
  Radio as RadioIcon,
  RefreshCw,
} from "lucide-preact";
import { useEffect, useRef } from "preact/hooks";
import type { JSX } from "preact";
import { useAppController, useAppSlices } from "../app/context.tsx";
import { Artwork } from "../components/Artwork.tsx";
import { CardActions, CardShell } from "../components/CardActions.tsx";
import { SkeletonCardGrid, SkeletonStatus } from "../components/Skeleton.tsx";
import { EmptyState } from "./EmptyState.tsx";
import {
  OfflineState,
  SignInActions,
  StartingState,
  useOffline,
} from "./CatalogPage.tsx";
import type { Track } from "../domain/music.ts";
import type { RadioSectionState } from "../state.ts";
import { reportActionError } from "../components/action-errors.ts";
import { useReturnToWindow } from "./page-scroll.ts";

function StationCard({
  section,
  title,
  onPlay,
  omitWhenEmpty,
}: {
  section: RadioSectionState;
  title: string;
  onPlay: (id: string) => void;
  omitWhenEmpty?: boolean;
}): JSX.Element | null {
  const headingId = `radio-${title.toLowerCase().replace(/[^a-z0-9]+/gu, "-")}-heading`;
  if (section.status === "error" && section.items.length === 0) {
    return (
      <p className="library-stale-note" role="status">
        {title} unavailable: {section.error}
      </p>
    );
  }
  const pending = section.status === "loading" || section.status === "idle";
  if (!section.items.length && pending) return null;
  if (!section.items.length && omitWhenEmpty) return null;
  return (
    <section className="home-feed-section" aria-labelledby={headingId}>
      <div className="section-heading">
        <div>
          <span className="eyebrow">Apple Music</span>
          <h2 id={headingId}>{title}</h2>
        </div>
        {section.status === "loading" ? (
          <LoaderCircle className="spin" size={16} />
        ) : null}
      </div>
      {section.items.length ? (
        <div className="home-discovery-grid" role="list">
          {section.items.map((station) => {
            const text =
              station.description ??
              (station.isLive ? "Live radio" : "Station");
            const track: Track = {
              id: station.id,
              title: station.name,
              artistName: station.isLive ? "Live Radio" : "Apple Music",
              artwork: station.artwork,
            };
            return (
              <CardShell key={station.id} listItem>
                <button
                  className="home-discovery-card"
                  type="button"
                  disabled={!station.url}
                  onClick={() => onPlay(station.id)}
                >
                  <Artwork
                    track={track}
                    size="lg"
                    alt=""
                    className="home-discovery-art"
                  />
                  <span className="home-discovery-copy">
                    <strong title={station.name}>{station.name}</strong>
                    <small title={text}>{text}</small>
                  </span>
                  <span className="home-discovery-source">
                    <Play size={14} fill="currentColor" /> Play
                  </span>
                </button>
                {/* Stations have no context-menu target, so no "..." button. */}
                <CardActions
                  title={station.name}
                  menu={false}
                  onPlay={station.url ? () => onPlay(station.id) : undefined}
                />
              </CardShell>
            );
          })}
        </div>
      ) : (
        <EmptyState
          icon={RadioIcon}
          title={`No ${title.toLowerCase()}`}
          description="Apple Music returned no stations for this section."
          compact
        />
      )}
    </section>
  );
}

export function RadioView(): JSX.Element {
  const state = useAppSlices("auth", "radio", "initialization");
  const controller = useAppController();
  const radio = state.radio;
  const authorized = state.auth.status === "authorized";
  const loading = radio.status === "loading" || radio.status === "refreshing";
  // "idle" is a load that has not started yet, not an empty result.
  const waiting = loading || radio.status === "idle";
  const hasStations =
    radio.personal.items.length > 0 ||
    radio.live.items.length > 0 ||
    radio.recent.items.length > 0;

  // Also reloads once a sign-in finishes, which resets Radio to idle. The
  // in-flight state is read from a ref: as an effect trigger it would retry a
  // failing load forever.
  const idle = radio.status === "idle";
  const pending = state.auth.pending;
  const loadingRef = useRef(loading);
  loadingRef.current = loading;
  const pageHeading = useRef<HTMLHeadingElement>(null);
  const offline = useOffline();
  useEffect(() => {
    if (authorized && !pending && !loadingRef.current) {
      void Promise.resolve(controller.loadRadio()).catch(() => undefined);
    }
  }, [authorized, pending, idle, controller]);
  useReturnToWindow(() => {
    if (authorized && !pending && radio.status === "success") {
      void Promise.resolve(controller.loadRadio()).catch(() => undefined);
    }
  }, radio);

  if (!authorized) {
    if (offline) return <OfflineState />;
    if (state.initialization.status !== "ready") {
      return <StartingState heading="Radio" />;
    }
    return (
      <EmptyState
        headingLevel={1}
        icon={RadioIcon}
        title="Sign in to listen to Radio"
        description="Connect your Apple Music account to play stations."
        action={
          <SignInActions
            pending={pending === true}
            disabled={false}
            onSignIn={() =>
              void controller.authorize().catch(reportActionError)
            }
          />
        }
      />
    );
  }
  const failed = radio.status === "error" && !hasStations;
  // A reload of a page with no stations keeps its genres on screen.
  const skeleton =
    waiting &&
    !hasStations &&
    !(radio.status === "refreshing" && radio.genres.length);
  const refresh = (): void => {
    void Promise.resolve(controller.loadRadio({ refresh: true })).catch(
      () => undefined,
    );
  };
  // A shelf with nothing to show says so itself; the note covers the others.
  const staleErrors = [
    ...new Set(
      [radio.personal, radio.live, radio.recent, radio.genreStations].flatMap(
        (section) =>
          section.error && section.items.length ? [section.error] : [],
      ),
    ),
  ].join("; ");

  const stations = [
    ...radio.personal.items,
    ...radio.live.items,
    ...radio.recent.items,
    ...radio.genreStations.items,
  ];
  const openGenre = radio.genres.find((genre) => genre.id === radio.genreId);
  // Selecting the open genre again closes it.
  const chooseGenre = (genreId: string): void => {
    void Promise.resolve(controller.loadRadioGenre(genreId)).catch(
      () => undefined,
    );
  };
  const play = (id: string): void => {
    const station = stations.find((item) => item.id === id);
    if (station) {
      void Promise.resolve(controller.playStation(station)).catch(
        reportActionError,
      );
    }
  };

  return (
    <>
      <div className="page-heading">
        <div>
          <span className="eyebrow">Stations</span>
          <h1 ref={pageHeading} tabIndex={-1}>
            Radio
          </h1>
        </div>
        <button
          className="icon-button"
          type="button"
          aria-label="Refresh Radio"
          aria-disabled={loading || undefined}
          onClick={() => {
            if (!loading) refresh();
          }}
        >
          <RefreshCw size={16} className={loading ? "spin" : ""} />
        </button>
      </div>
      {staleErrors ? (
        <p className="library-stale-note" role="status">
          Refresh failed.{" "}
          {radio.status === "error"
            ? "Showing saved stations."
            : "Some stations show saved data."}{" "}
          {staleErrors}
        </p>
      ) : null}
      {failed ? (
        <EmptyState
          icon={AlertCircle}
          title="Radio could not be loaded"
          description={radio.error ?? "Try again in a moment."}
          action={
            <button
              className="secondary-button"
              type="button"
              onClick={() => {
                pageHeading.current?.focus();
                refresh();
              }}
            >
              Try again
            </button>
          }
        />
      ) : skeleton ? (
        <SkeletonStatus label="Loading Radio…">
          <SkeletonCardGrid count={4} />
        </SkeletonStatus>
      ) : (
        <div className="radio-feed">
          {radio.genres.length ? (
            <section
              className="home-feed-section"
              aria-labelledby="radio-genres-heading"
            >
              <div className="section-heading">
                <div>
                  <span className="eyebrow">Apple Music</span>
                  <h2 id="radio-genres-heading">Genres</h2>
                </div>
              </div>
              <div
                className="browse-chip-row"
                role="group"
                aria-labelledby="radio-genres-heading"
              >
                {radio.genres.map((genre) => {
                  const pressed = genre.id === radio.genreId;
                  return (
                    <button
                      key={genre.id}
                      className="browse-chip"
                      type="button"
                      aria-pressed={pressed}
                      onClick={() => chooseGenre(pressed ? "" : genre.id)}
                    >
                      {genre.name}
                    </button>
                  );
                })}
              </div>
            </section>
          ) : null}
          {openGenre ? (
            radio.genreStations.status === "loading" &&
            !radio.genreStations.items.length ? (
              <SkeletonStatus label={`Loading ${openGenre.name} stations…`}>
                <SkeletonCardGrid count={4} />
              </SkeletonStatus>
            ) : (
              <StationCard
                section={radio.genreStations}
                title={`${openGenre.name} Stations`}
                onPlay={play}
              />
            )
          ) : null}
          <StationCard
            section={radio.personal}
            title="Your Station"
            onPlay={play}
            omitWhenEmpty
          />
          <StationCard section={radio.live} title="Live Radio" onPlay={play} />
          <StationCard
            section={radio.recent}
            title="Recently Played Stations"
            onPlay={play}
            omitWhenEmpty
          />
        </div>
      )}
    </>
  );
}
