import { ArrowLeft, LoaderCircle } from "lucide-preact";
import type { JSX } from "preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import {
  SEARCH_OVERVIEW_LIMIT,
  SEARCH_PAGE_LIMIT,
  type PagedSearchGroupKind,
} from "../musickit/search.ts";
import { GROUP_TITLES } from "./search-view-model.ts";
import {
  searchGroupItems,
  type SearchGroupsContext,
} from "./search-view-groups.tsx";

/** Overview-only groups: first page only, no "See all" page. */
export function overviewSection(
  ctx: SearchGroupsContext,
  kind: "record-labels" | "activities",
): JSX.Element | null {
  const { groups } = ctx;
  const count =
    kind === "record-labels"
      ? (groups.recordLabels?.length ?? 0)
      : (groups.activities?.length ?? 0);
  if (!count) return null;
  return (
    <section
      className="home-feed-section"
      aria-labelledby={`search-${kind}-heading`}
      data-search-group={kind}
    >
      <div className="section-heading">
        <h2 id={`search-${kind}-heading`}>{GROUP_TITLES[kind]}</h2>
      </div>
      {searchGroupItems(ctx, kind, SEARCH_OVERVIEW_LIMIT)}
    </section>
  );
}

export function groupSection(
  ctx: SearchGroupsContext,
  kind: PagedSearchGroupKind,
  onSeeAll: (kind: PagedSearchGroupKind) => void,
): JSX.Element | null {
  const { groups, source, stale } = ctx;
  if (!groups[kind].length) return null;
  const limit =
    source === "library" ? SEARCH_PAGE_LIMIT : SEARCH_OVERVIEW_LIMIT;
  const seeAll = stale ? null : (
    <button
      className="search-see-all"
      type="button"
      aria-label={`See all ${GROUP_TITLES[kind].toLowerCase()}`}
      onClick={() => onSeeAll(kind)}
    >
      See all
    </button>
  );
  const heading = <h2 id={`search-${kind}-heading`}>{GROUP_TITLES[kind]}</h2>;
  if (kind === "songs") {
    return (
      <section
        className="search-results-panel"
        aria-labelledby="search-songs-heading"
      >
        <div className="results-toolbar">
          {heading}
          {seeAll}
        </div>
        {searchGroupItems(ctx, kind, limit)}
      </section>
    );
  }
  return (
    <section
      className="home-feed-section"
      aria-labelledby={`search-${kind}-heading`}
    >
      <div className="section-heading">
        {heading}
        {seeAll}
      </div>
      {searchGroupItems(ctx, kind, limit)}
    </section>
  );
}

export function SeeAllView({
  ctx,
  kind,
  onBack,
}: {
  ctx: SearchGroupsContext;
  kind: PagedSearchGroupKind;
  onBack: () => void;
}): JSX.Element {
  const { groups, controller } = ctx;
  const paging = groups.paging[kind];
  const count = groups[kind].length;
  const busy = paging?.status === "loading";
  const more = paging !== undefined && paging.status !== "done";
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const shownCount = useRef(0);
  // Read during render, while a focused "Load more" is still in the page.
  const moreLeaving =
    !more &&
    moreButton.current !== null &&
    document.activeElement === moreButton.current;
  useLayoutEffect(() => {
    const items = Array.from(
      section.current?.querySelectorAll<HTMLButtonElement>(
        "button.search-row, button.home-discovery-card, button.search-tile",
      ) ?? [],
    );
    if (moreLeaving) {
      // The first item the last page added, else the heading.
      const added = items
        .slice(shownCount.current)
        .find((item) => !item.disabled);
      (added ?? heading.current)?.focus();
    }
    shownCount.current = items.length;
  });
  return (
    <section
      ref={section}
      className="search-see-all-view"
      aria-labelledby="search-see-all-heading"
    >
      <div className="section-heading search-see-all-heading">
        <button
          className="secondary-button"
          type="button"
          onClick={() => onBack()}
        >
          <ArrowLeft aria-hidden="true" size={16} /> Back to results
        </button>
        <h2 id="search-see-all-heading" ref={heading} tabIndex={-1}>
          {GROUP_TITLES[kind]}
        </h2>
      </div>
      {count ? searchGroupItems(ctx, kind) : null}
      {busy ? (
        <div className="search-feedback" role="status">
          <LoaderCircle className="spin" size={22} /> Loading more…
        </div>
      ) : null}
      {paging?.status === "error" ? (
        <p className="library-stale-note" role="alert">
          More {GROUP_TITLES[kind].toLowerCase()} could not be loaded:{" "}
          {paging.error ?? "Try again in a moment."}
        </p>
      ) : null}
      {more ? (
        <div className="search-see-all-more">
          <button
            ref={moreButton}
            className="secondary-button"
            type="button"
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) void controller.loadMoreSearch(kind);
            }}
          >
            Load more
          </button>
        </div>
      ) : null}
      {paging?.status === "done" ? (
        <p className="search-see-all-end">
          {count === 1
            ? // "Activities" and "Record Labels" have their own singulars.
              `1 ${GROUP_TITLES[kind].toLowerCase().replace(/ies$/u, "y").replace(/s$/u, "")} is shown.`
            : `All ${count} ${GROUP_TITLES[kind].toLowerCase()} are shown.`}
        </p>
      ) : null}
    </section>
  );
}
