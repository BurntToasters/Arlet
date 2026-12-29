import { loadReplay } from "../musickit/replay.ts";
import { getState, setHomeState, type HomeState } from "../state.ts";
import {
  asLibraryEntities,
  asRecord,
  libraryMethod,
  safeErrorMessage,
} from "./controller-support.ts";
import {
  OFFLINE_MESSAGE,
  STALE_AFTER_MS,
  type LibraryLoaderDeps,
} from "./library-loader-helpers.ts";

export function createHomeLoader(deps: LibraryLoaderDeps) {
  const { context, cache, requireLibrary, isOffline } = deps;
  const { requireMusic, now, log } = context;
  const { isAccountGenerationCurrent } = cache;
  let homeRequestId = 0;
  /** When all three shelves last loaded from Apple this session. */
  let loadedAt = 0;
  let pending: { generation: number; load: Promise<void> } | undefined;

  const readHome = async (options: { refresh?: boolean }): Promise<void> => {
    const generation = cache.currentGeneration();
    if (isOffline()) throw new Error(OFFLINE_MESSAGE);
    requireLibrary();
    const current = getState().home;
    const loaded = current.status === "success";
    if (!options.refresh && loaded && Date.now() - loadedAt < STALE_AFTER_MS) {
      return;
    }
    // Reopening an old Home refreshes it under the shelves already shown.
    const quiet = !options.refresh && loaded;
    const requestId = ++homeRequestId;
    const isCurrent = (): boolean =>
      isAccountGenerationCurrent(generation) && homeRequestId === requestId;
    if (!quiet) {
      setHomeState({
        status:
          current.recentPlaylists.length ||
          current.heavyRotation.length ||
          current.recommendations.length
            ? "refreshing"
            : "loading",
        errors: {},
      });
    }
    const client = requireLibrary();

    // Replay arrives on its own, so it never delays or fails Home. A failed
    // read keeps the shelves shown; only Apple saying there is none drops them.
    void Promise.resolve()
      .then(() => loadReplay(requireMusic()))
      .then((replay) => {
        if (isCurrent()) setHomeState({ replay: replay ?? null });
      })
      .catch((error: unknown) => {
        log(`Replay unavailable: ${safeErrorMessage(error)}`);
      });

    let successful = 0;
    // Each shelf is shown as its own read ends. A settled shelf has its key in
    // `errors`, with no value when it loaded.
    const shelf = async (
      name: keyof HomeState["errors"],
      read: () => Promise<unknown>,
      patch: (value: unknown) => Partial<HomeState>,
    ): Promise<void> => {
      try {
        const value = await read();
        if (!isCurrent()) return;
        successful += 1;
        setHomeState({
          ...patch(value),
          errors: { ...getState().home.errors, [name]: undefined },
        });
      } catch (error) {
        if (!isCurrent()) return;
        setHomeState({
          errors: {
            ...getState().home.errors,
            [name]: safeErrorMessage(error),
          },
        });
      }
    };
    // Home resources include stations, which HomeState does not type yet.
    const entities = (value: unknown): unknown =>
      asLibraryEntities(asRecord(value)?.items ?? value);
    await Promise.all([
      shelf(
        "recentPlaylists",
        async () => libraryMethod(client, "getRecentlyPlayed")(20),
        (value) => ({
          recentPlaylists: entities(value) as HomeState["recentPlaylists"],
        }),
      ),
      shelf(
        "heavyRotation",
        async () => libraryMethod(client, "getHeavyRotation")(10),
        (value) => ({
          heavyRotation: entities(value) as HomeState["heavyRotation"],
        }),
      ),
      shelf(
        "recommendations",
        async () => libraryMethod(client, "getRecommendations")(10),
        (value) => ({
          recommendations: Array.isArray(value)
            ? (value as HomeState["recommendations"])
            : [],
        }),
      ),
    ]);
    if (!isCurrent()) return;

    const home = getState().home;
    const { errors } = home;
    // Saved items are on screen only where a shelf that failed still has some.
    const stale = (
      ["recentPlaylists", "heavyRotation", "recommendations"] as const
    ).some((name) => Boolean(errors[name]) && home[name].length > 0);
    // A shelf that failed is asked for again on the next visit.
    loadedAt = successful === 3 ? Date.now() : 0;
    setHomeState({
      status: successful > 0 || quiet ? "success" : "error",
      lastUpdatedAt: successful > 0 ? now() : current.lastUpdatedAt,
      stale,
    });
    if (successful === 0 && !quiet) {
      throw new Error(
        Object.values(errors).filter(Boolean).join("; ") ||
          "Apple Music Home is unavailable.",
      );
    }
  };

  const loadHome = (options: { refresh?: boolean } = {}): Promise<void> => {
    const generation = cache.currentGeneration();
    // A visit or a returning window during a load joins it.
    if (!options.refresh && pending?.generation === generation) {
      return pending.load;
    }
    const load = readHome(options);
    const entry = { generation, load };
    pending = entry;
    const settled = (): void => {
      if (pending === entry) pending = undefined;
    };
    void load.then(settled, settled);
    return load;
  };

  return {
    loadHome,
    /** Stops a Home load in flight, so its result is ignored. */
    invalidate(): void {
      homeRequestId += 1;
      pending = undefined;
    },
  };
}
