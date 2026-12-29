import type { LibrarySection } from "../routing/router.ts";

export type LibrarySort =
  "default" | "title-asc" | "title-desc" | "added-desc" | "added-asc";

/**
 * `"clean"` here means "not marked explicit", so it keeps songs Apple has not
 * rated. That is wider than the Clean explicit-content setting.
 */
export type LibraryContentFilter = "all" | "explicit" | "clean";

export interface LibraryViewOptions {
  sort: LibrarySort;
  favorites: boolean;
  content: LibraryContentFilter;
}

export interface LibraryViewCapabilities {
  sorts: readonly LibrarySort[];
  favorites: boolean;
  content: boolean;
}

const TITLE_SORTS: readonly LibrarySort[] = [
  "default",
  "title-asc",
  "title-desc",
];
const ALL_SORTS: readonly LibrarySort[] = [
  "default",
  "title-asc",
  "title-desc",
  "added-desc",
  "added-asc",
];
const CONTENT_FILTERS: readonly LibraryContentFilter[] = [
  "all",
  "explicit",
  "clean",
];

/** Sections without a toolbar (recent, history) have no entry. */
const CAPABILITIES: Partial<Record<LibrarySection, LibraryViewCapabilities>> = {
  artists: { sorts: TITLE_SORTS, favorites: false, content: false },
  albums: { sorts: ALL_SORTS, favorites: true, content: true },
  songs: { sorts: ALL_SORTS, favorites: true, content: true },
  playlists: { sorts: ALL_SORTS, favorites: true, content: false },
};

export const defaultViewOptions: Readonly<LibraryViewOptions> = {
  sort: "default",
  favorites: false,
  content: "all",
};

export const LIBRARY_VIEW_STORAGE_KEY = "arlet.library.view.v1";

export function libraryViewCapabilities(
  section: LibrarySection,
): LibraryViewCapabilities | undefined {
  return CAPABILITIES[section];
}

/** True when any control differs from its default, so the list is narrowed or reordered. */
export function isActive(options: LibraryViewOptions, text: string): boolean {
  return (
    options.sort !== "default" ||
    options.favorites ||
    options.content !== "all" ||
    text.trim().length > 0
  );
}

function viewStorage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    // Blocked site data makes the accessor throw; choices then last the session.
    return undefined;
  }
}

/** Every saved section; anything malformed is treated as nothing saved. */
function readSavedViews(): Record<string, unknown> {
  try {
    const raw = viewStorage()?.getItem(LIBRARY_VIEW_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : undefined;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Unknown values and options the section does not offer fall back to defaults. */
function normalizeOptions(
  value: unknown,
  capabilities: LibraryViewCapabilities,
): LibraryViewOptions {
  const saved =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const sort =
    capabilities.sorts.find((candidate) => candidate === saved.sort) ??
    defaultViewOptions.sort;
  const content =
    CONTENT_FILTERS.find((candidate) => candidate === saved.content) ??
    defaultViewOptions.content;
  return {
    sort,
    favorites: capabilities.favorites && saved.favorites === true,
    content: capabilities.content ? content : defaultViewOptions.content,
  };
}

/**
 * Apple may send no added date for songs, and sorting by one would then do
 * nothing. Until songs are loaded, every sort is offered.
 */
export function capabilitiesForItems(
  section: LibrarySection,
  items: readonly { dateAdded?: string }[],
): LibraryViewCapabilities | undefined {
  const capabilities = libraryViewCapabilities(section);
  const undated =
    section === "songs" &&
    items.length > 0 &&
    !items.some((item) => item.dateAdded);
  return capabilities && undated
    ? { ...capabilities, sorts: TITLE_SORTS }
    : capabilities;
}

/** A saved sort the list cannot use shows as the default, and stays saved. */
export function offeredOptions(
  options: LibraryViewOptions,
  capabilities: LibraryViewCapabilities | undefined,
): LibraryViewOptions {
  return !capabilities || capabilities.sorts.includes(options.sort)
    ? options
    : { ...options, sort: defaultViewOptions.sort };
}

export function loadViewOptions(section: LibrarySection): LibraryViewOptions {
  const capabilities = libraryViewCapabilities(section);
  if (!capabilities) return { ...defaultViewOptions };
  return normalizeOptions(readSavedViews()[section], capabilities);
}

/** Saves one section; other sections are kept as they were stored. */
export function saveViewOptions(
  section: LibrarySection,
  options: LibraryViewOptions,
): void {
  const capabilities = libraryViewCapabilities(section);
  if (!capabilities) return;
  try {
    const storage = viewStorage();
    if (!storage) return;
    const views = readSavedViews();
    views[section] = normalizeOptions(options, capabilities);
    storage.setItem(LIBRARY_VIEW_STORAGE_KEY, JSON.stringify(views));
  } catch {
    // A failed write only loses the choice across restarts.
  }
}

/** One collator for every title comparison, so sorts and matches agree. */
const collator = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});

export interface SortableItem {
  title: string;
  dateAdded?: string;
}

function addedTime(item: SortableItem): number | undefined {
  const time = Date.parse(item.dateAdded ?? "");
  return Number.isFinite(time) ? time : undefined;
}

function compareAdded(
  leftTime: number | undefined,
  rightTime: number | undefined,
  direction: 1 | -1,
): number {
  if (leftTime === undefined || rightTime === undefined) {
    // Undated items go last in both directions.
    if (leftTime === rightTime) return 0;
    return leftTime === undefined ? 1 : -1;
  }
  return direction * (leftTime - rightTime);
}

/** Quotation marks, and an article after them, do not count when sorting. */
const IGNORED_START =
  /^["'\u2018\u2019\u201a\u201c\u201d\u201e\u00ab\u00bb\s]*(?:(?:the|an|a)\s+(?=\S))?["'\u2018\u2019\u201c\u201d]*/iu;

const titleKey = (title: string): string =>
  title.replace(IGNORED_START, "") || title;

/** Returns a new array. Items that compare equal keep their original order. */
export function sortItems<T extends SortableItem>(
  items: readonly T[],
  sort: LibrarySort,
): T[] {
  if (sort === "default") return [...items];
  // Each key is worked out once, not at every comparison.
  if (sort === "title-asc" || sort === "title-desc") {
    const direction = sort === "title-asc" ? 1 : -1;
    return items
      .map((item) => ({ item, key: titleKey(item.title) }))
      .sort(
        (left, right) =>
          direction *
          (collator.compare(left.key, right.key) ||
            collator.compare(left.item.title, right.item.title)),
      )
      .map(({ item }) => item);
  }
  const direction = sort === "added-asc" ? 1 : -1;
  return items
    .map((item) => ({ item, time: addedTime(item) }))
    .sort((left, right) => compareAdded(left.time, right.time, direction))
    .map(({ item }) => item);
}

/** Letters NFD cannot split, and the quote marks a keyboard does not type. */
const FOLDED_CHARACTERS: Readonly<Record<string, string>> = {
  ø: "o",
  ł: "l",
  ß: "ss",
  æ: "ae",
  œ: "oe",
  đ: "d",
  ð: "d",
  þ: "th",
  ı: "i",
  "\u2018": "'",
  "\u2019": "'",
  "\u02bc": "'",
  "\u201c": '"',
  "\u201d": '"',
  "\u201e": '"',
};

/** Lowercase, with accents removed, so "Beyonce" matches "Beyoncé". */
export function foldText(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(
      /[øłßæœđðþı\u2018\u2019\u02bc\u201c\u201d\u201e]/gu,
      (character) => FOLDED_CHARACTERS[character] ?? character,
    );
}

export interface SearchableItem {
  title: string;
  artistName?: string;
  albumTitle?: string;
}

/**
 * A test for one query: every word of it, in any of the item's names. An empty
 * query matches everything.
 */
export function textMatcher(text: string): (item: SearchableItem) => boolean {
  const words = foldText(text).split(/\s+/u).filter(Boolean);
  if (words.length === 0) return () => true;
  return (item) => {
    const names = [item.title, item.artistName, item.albumTitle].map((value) =>
      foldText(value ?? ""),
    );
    return words.every((word) => names.some((name) => name.includes(word)));
  };
}

export function matchesContent(
  item: { explicit?: boolean },
  content: LibraryContentFilter,
): boolean {
  if (content === "all") return true;
  const explicit = item.explicit === true;
  return content === "explicit" ? explicit : !explicit;
}
