// Failure modes this scenario guards. Each one has a check named below.

// 1. Sort applies only to the loaded first page, so a page-3 item is missing
//    or misplaced. Checked by "title-desc" (page-3 album leads), by the text
//    filter that reaches a page-3 album, and by the page-3 favorite.
// 2. Z-A is the reverse of A-Z, so tied titles come out in reverse Apple order.
//    Checked by "Z-A keeps Apple order for tied titles" (Écho and echo).

// 3. Numeric collation is wrong, so "Album 10" sorts before "Album 2".
//    Checked by "title-asc is numeric" against the reference order.
// 4. Missing dateAdded breaks the added sorts, or ties are not stable.
//    Checked by the added-desc and added-asc tail checks, and by the
//    songs and playlists added-desc checks.

// 5. Favorites shows unrated or disliked items, or ratings stop after the
//    first 100 ids, so a rated page-3 album is missing. Checked by the album,
//    song and playlist favorites checks.
// 6. Explicit/clean filter is wrong for albums or songs. Checked by the
//    album and song content checks (counts and rendered ids).
// 7. Text filter is case- or diacritic-sensitive. Checked by "ÉCHO" and
//    "echo" against the same 10 albums, and by the song "orchard" check.
// 8. No "No matches" state, or the clear button leaves filters set. Checked
//    by "no-match state and clear".

// 9. Playlist folders dropped, folders sorted after playlists, or folders
//    with no matching playlist kept under a filter. Checked by the playlist
//    layout checks.
// 10. A choice is not persisted after reload, or one section's choice bleeds
//    into another. Checked by the persistence checks after the reload.

// 11. Auto-load loops forever after a page error, or Load more stays visible
//    while auto-loading. Checked by the bounded request count and the
//    Load more checks.
// 12. A cyclic list cursor loops hundreds of times instead of stopping with
//    the loaded items and a recoverable error, or Refresh cannot recover it.
//    Checked by "a cyclic list cursor stops requesting" and its Refresh check.
// 13. One folder that fails hides the whole tree or replaces the saved one, or
//    Refresh leaves the folders as they were. Checked by the folder checks.
// 14. The text filter needs ø, ł, ß or a curly apostrophe typed exactly.
//    Checked by "text filter folds letters and apostrophes".

// 15. The filter named "Clean" also lists unrated items. Checked by the option
//    label in the songs toolbar check.
// 16. A rating change re-sorts the list with Favorites off.
// 17. The result count is announced for every loaded page, or never.

// 18. The filter text or a closed folder is lost after opening an item and
//    going Back.
// 19. A folder error is not shown or cannot be retried.
// 20. A filter over a list with a failed page reads as "No matches", or offers
//    no retry.
// 21. Load more drops focus while busy, or leaves it on no card in view.
// 22. A playlist's Refresh button wraps to a row of its own at 1000 px.
// 23. The saved library stays hidden while MusicKit starts, is shown as
//     offline then, or stays on screen when the start ends signed out.

import fs from "node:fs";
import path from "node:path";
import {
  answerQueueQuestion,
  fixtureCall,
  openQueueDrawer,
  sleep,
  waitFor,
} from "./e2e-helpers.js";
import { reloadHeld } from "./e2e-account-session.js";

const STORAGE_KEY = "arlet.library.view.v1";
const LIBRARY_CACHE_SCOPE = "current-account";
const ALBUM_COUNT = 250;
const SONG_COUNT = 120;
const TOTAL = {
  albums: ALBUM_COUNT,
  artists: ALBUM_COUNT,
  songs: SONG_COUNT,
  playlists: 6,
};
const ROOTS = {
  albums: 'section[aria-label="Albums"]',
  artists: 'section[aria-label="Artists"]',
  songs: ".library-track-list",
  playlists: ".playlist-tree",
};
const LIST_PATHS = {
  albums: "/v1/me/library/albums",
  artists: "/v1/me/library/artists",
  songs: "/v1/me/library/songs",
  playlists: "/v1/me/library/playlists",
};
// Collation the app uses for sorting; the reference order is built with it.
const COLLATOR = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
});
const FOLDER_ID = "lv-folder-road";
const FOLDER_MEMBERS = ["lv-pl-01", "lv-pl-06"];
const FOLDER_CACHE_SECTION = "playlist-folder:root";
const ALBUM_FAVORITES = [3, 230];
const ALBUM_DISLIKED = [150];
const SONG_FAVORITES = [2, 105];
const PLAYLIST_FAVORITES = ["lv-pl-01", "lv-pl-06"];

const albumId = (index) =>
  `lib-library-albums-${String(index).padStart(5, "0")}`;
const songId = (index) => `lv-song-${String(index).padStart(5, "0")}`;
const RATINGS = {
  ...Object.fromEntries(
    ALBUM_FAVORITES.map((index) => [`library-albums:${albumId(index)}`, 1]),
  ),
  ...Object.fromEntries(
    ALBUM_DISLIKED.map((index) => [`library-albums:${albumId(index)}`, -1]),
  ),
  ...Object.fromEntries(
    SONG_FAVORITES.map((index) => [`library-songs:${songId(index)}`, 1]),
  ),
  ...Object.fromEntries(
    PLAYLIST_FAVORITES.map((id) => [`library-playlists:${id}`, 1]),
  ),
};

const q = (value) => JSON.stringify(value);
const snapshot = (page) =>
  page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();");

function favoriteIds(section) {
  if (section === "albums") return ALBUM_FAVORITES.map(albumId);
  if (section === "songs") return SONG_FAVORITES.map(songId);
  if (section === "playlists") return PLAYLIST_FAVORITES;
  return [];
}

// Reads the rendered section: ids in DOM order, with each playlist's folder.
function viewScript(selector) {
  return `(() => {
    const root = document.querySelector(${q(selector)});
    const field = (query) => document.querySelector(query);
    const items = root
      ? [...root.querySelectorAll("[data-context-id]")].map((node) => {
          const owner = node.closest(".playlist-folder-content")?.parentElement;
          const heading = owner?.querySelector(":scope > .playlist-folder-heading");
          return {
            id: node.getAttribute("data-context-id"),
            kind: node.getAttribute("data-context-kind"),
            folder: heading?.getAttribute("data-context-id") ?? null,
          };
        })
      : [];
    return {
      toolbar: Boolean(field(".library-toolbar")),
      sort: field("select[data-library-sort]")?.value ?? null,
      text: field("input[data-library-filter]")?.value ?? null,
      favorites: field("button[data-library-favorites]")?.getAttribute("aria-pressed") ?? null,
      content: field("select[data-library-content]")?.value ?? null,
      count: field(".library-result-count")?.textContent.trim() ?? null,
      loadingAll: Boolean(field("[data-library-loading-all]")),
      loadMore: Boolean(field(".library-load-more")),
      clearVisible: Boolean(field("[data-library-clear]")),
      noMatches: document.body.textContent.includes("No matches"),
      items,
    };
  })()`;
}

function scrollEdgeScript(selector, edge) {
  return `(() => {
    let node = document.querySelector(${q(selector)});
    while (node && node.scrollHeight <= node.clientHeight) node = node.parentElement;
    if (!node) return false;
    node.scrollTop = ${edge === "end" ? "node.scrollHeight" : "0"};
    return true;
  })()`;
}

const readView = (page, section) =>
  page.evaluate(`return ${viewScript(ROOTS[section])};`);

// Sets a control's value and fires the events the app listens for.
function setControl(page, selector, value) {
  return page.evaluate(`
    const el = document.querySelector(${q(selector)});
    if (!el) return false;
    el.value = ${q(value)};
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  `);
}

async function applyControls(page, controls) {
  await setControl(
    page,
    "select[data-library-sort]",
    controls.sort ?? "default",
  );
  await setControl(page, "input[data-library-filter]", controls.text ?? "");
  await setControl(
    page,
    "select[data-library-content]",
    controls.content ?? "all",
  );
  const pressed = await page.evaluate(
    "return document.querySelector('button[data-library-favorites]')?.getAttribute('aria-pressed') ?? null;",
  );
  if (
    pressed !== null &&
    (pressed === "true") !== Boolean(controls.favorites)
  ) {
    await page.evaluate(
      "document.querySelector('button[data-library-favorites]')?.click(); return true;",
    );
  }
}

// Items the fixture answered for one list path, in Apple order. Ids are
// deduplicated, so a refreshed page is not counted twice.
async function appleItems(page, section) {
  const { requests } = await snapshot(page);
  const seen = new Set();
  const items = [];
  for (const request of requests) {
    if (
      request.path.split("?")[0] !== LIST_PATHS[section] ||
      request.path.includes("ids=") ||
      request.query?.ids !== undefined ||
      !request.response
    ) {
      continue;
    }
    for (const raw of request.response.data ?? []) {
      if (seen.has(raw.id)) continue;
      seen.add(raw.id);
      const attributes = raw.attributes ?? {};
      items.push({
        id: raw.id,
        title: attributes.name ?? "",
        artist: attributes.artistName,
        album: attributes.albumName,
        added: attributes.dateAdded
          ? Date.parse(attributes.dateAdded)
          : undefined,
        contentRating: attributes.contentRating,
      });
    }
  }
  return items;
}

function compareAdded(a, b, direction) {
  if (a.added === undefined || b.added === undefined) {
    if (a.added === undefined && b.added === undefined) return 0;
    return a.added === undefined ? 1 : -1;
  }
  return direction === "desc" ? b.added - a.added : a.added - b.added;
}

// Apple sorts past leading quotes and articles; the whole title breaks a tie.
const sortName = (title) =>
  title.replace(/^["'“‘\s]*(?:(?:the|an|a)\s+(?=\S))?["'“‘]*/iu, "") || title;
const compareTitles = (a, b) =>
  COLLATOR.compare(sortName(a.title), sortName(b.title)) ||
  COLLATOR.compare(a.title, b.title);

const COMPARE = {
  default: () => 0,
  "title-asc": compareTitles,
  "title-desc": (a, b) => compareTitles(b, a),
  "added-desc": (a, b) => compareAdded(a, b, "desc"),
  "added-asc": (a, b) => compareAdded(a, b, "asc"),
};

// Stable: ties keep the order they had in Apple's list.
function ordered(items, sort) {
  const compare = COMPARE[sort];
  return items
    .map((item, index) => ({ item, index }))
    .sort((x, y) => compare(x.item, y.item) || x.index - y.index)
    .map(({ item }) => item);
}

const fold = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();

function filtered(section, items, controls) {
  const words = fold(controls.text ?? "")
    .split(/\s+/u)
    .filter(Boolean);
  const favorites = favoriteIds(section);
  return items.filter((item) => {
    if (
      !words.every((word) =>
        [item.title, item.artist, item.album].some((value) =>
          fold(value).includes(word),
        ),
      )
    ) {
      return false;
    }
    if (controls.favorites && !favorites.includes(item.id)) return false;
    if (controls.content === "explicit" && item.contentRating !== "explicit") {
      return false;
    }
    if (controls.content === "clean" && item.contentRating === "explicit") {
      return false;
    }
    return true;
  });
}

// The reference for a view. Playlists give a layout (root and folder rows);
// the other sections give an id list.
function expectation(section, items, controls) {
  const sort = controls.sort ?? "default";
  const visible = filtered(section, items, controls);
  if (section !== "playlists") {
    return ordered(visible, sort).map((item) => item.id);
  }
  const rootItems = visible.filter((item) => !FOLDER_MEMBERS.includes(item.id));
  const folderItems = visible.filter((item) =>
    FOLDER_MEMBERS.includes(item.id),
  );
  return {
    root: [
      ...(folderItems.length ? [`folder:${FOLDER_ID}`] : []),
      ...ordered(rootItems, sort).map((item) => item.id),
    ],
    folder: ordered(folderItems, sort).map((item) => item.id),
  };
}

function layoutOf(items) {
  return {
    root: items
      .filter((item) => item.folder === null)
      .map((item) => (item.kind === "folder" ? `folder:${item.id}` : item.id)),
    folder: items
      .filter((item) => item.folder === FOLDER_ID && item.kind !== "folder")
      .map((item) => item.id),
  };
}

const sameList = (a, b) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

function prefixMatches(rendered, expected, minimum = 12) {
  return (
    rendered.length <= expected.length &&
    rendered.length >= Math.min(expected.length, minimum) &&
    rendered.every((id, index) => id === expected[index])
  );
}

function viewMatches(section, view, expected, controls) {
  if (view.loadingAll) return false;
  if (view.sort !== (controls.sort ?? "default")) return false;
  if (view.text !== (controls.text ?? "")) return false;
  if (
    view.favorites !== null &&
    view.favorites !== String(Boolean(controls.favorites))
  ) {
    return false;
  }
  if (view.content !== null && view.content !== (controls.content ?? "all")) {
    return false;
  }
  if (section === "playlists") {
    const layout = layoutOf(view.items);
    return (
      sameList(layout.root, expected.root) &&
      sameList(layout.folder, expected.folder)
    );
  }
  const ids = view.items.map((item) => item.id);
  if (!prefixMatches(ids, expected)) return false;
  if (section === "albums" || section === "songs") {
    return view.count === `${expected.length} of ${TOTAL[section]}`;
  }
  return true;
}

function summarize(section, view, expected, apple, controls) {
  const rendered =
    section === "playlists"
      ? layoutOf(view.items)
      : view.items.map((item) => item.id).slice(0, 15);
  const reference = section === "playlists" ? expected : expected.slice(0, 15);
  return {
    controls,
    loaded: apple.length,
    count: view.count,
    sort: view.sort,
    text: view.text,
    favorites: view.favorites,
    content: view.content,
    loadingAll: view.loadingAll,
    loadMore: view.loadMore,
    rendered,
    expected: reference,
  };
}

// Applies the controls, then waits until the whole list is loaded and the
// rendered view matches the reference order. Returns what was seen.
async function expectView(page, section, controls) {
  await applyControls(page, controls);
  const deadline = Date.now() + 15_000;
  for (;;) {
    const apple = await appleItems(page, section);
    const view = await readView(page, section);
    const expected = expectation(section, apple, controls);
    const ok =
      apple.length === TOTAL[section] &&
      viewMatches(section, view, expected, controls);
    if (ok || Date.now() >= deadline) {
      return {
        ok,
        view,
        expected,
        apple,
        summary: summarize(section, view, expected, apple, controls),
      };
    }
    await sleep(150);
  }
}

// Scrolls to the end of the list and compares the last rendered rows with
// the reference's last rows. Virtualized lists only render what is visible.
async function tailMatches(page, section, controls) {
  const result = await expectView(page, section, controls);
  const expected = result.expected;
  const length = Math.min(8, expected.length);
  let rendered = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    await page.evaluate(`return ${scrollEdgeScript(ROOTS[section], "end")};`);
    await sleep(250);
    rendered = (await readView(page, section)).items.map((item) => item.id);
    if (rendered.slice(-length).join() === expected.slice(-length).join()) {
      break;
    }
  }
  const tail = {
    expected: expected.slice(-length),
    rendered: rendered.slice(-length),
  };
  await page.evaluate(`return ${scrollEdgeScript(ROOTS[section], "start")};`);
  await sleep(200);
  return {
    ok:
      result.ok &&
      tail.rendered.length === tail.expected.length &&
      tail.rendered.every((id, index) => id === tail.expected[index]),
    tail,
    summary: result.summary,
  };
}

async function openSection(page, section) {
  await page.evaluate(
    `location.hash = ${q(`#/library/${section}`)}; return true;`,
  );
  return waitFor(
    page,
    `document.querySelector(${q(ROOTS[section])}) && document.querySelector('.library-toolbar, .playlist-tree')`,
    15_000,
  );
}

async function reloadApp(page) {
  await page.evaluate("location.hash = '#/home'; return true;");
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  return waitFor(
    page,
    "window.__ARLET_E2E_MUSIC__ && document.querySelector('.app-shell .player-bar')",
    30_000,
  );
}

async function startFixture(page, extra = {}) {
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [
    { librarySize: ALBUM_COUNT, libraryView: true, ratings: RATINGS, ...extra },
  ]);
}

const readStorage = (page) =>
  page.evaluate(`return localStorage.getItem(${q(STORAGE_KEY)});`);

const clearCachedSection = (page, section) =>
  page.evaluate(`
    await window.__TAURI_INTERNALS__.invoke("library_cache_clear_section", {
      scope: ${q(LIBRARY_CACHE_SCOPE)},
      section: ${q(section)},
    });
    return true;`);

const clearCache = (page) =>
  page.evaluate(
    `await window.__TAURI_INTERNALS__.invoke("library_cache_clear", { scope: ${q(LIBRARY_CACHE_SCOPE)} }); return true;`,
  );

// Rates the first album from its menu and counts the title comparisons that
// follow. The control: a new sort must compare.
async function ratingWithoutFavorites(page) {
  await expectView(page, "albums", { sort: "title-asc" });
  await page.evaluate(`
    const original = Object.getOwnPropertyDescriptor(Intl.Collator.prototype, "compare");
    window.__ARLET_E2E_COMPARES__ = 0;
    Object.defineProperty(Intl.Collator.prototype, "compare", {
      configurable: true,
      get() {
        const compare = original.get.call(this);
        return (left, right) => {
          window.__ARLET_E2E_COMPARES__ += 1;
          return compare(left, right);
        };
      },
    });
    window.__ARLET_E2E_UNPATCH__ = () =>
      Object.defineProperty(Intl.Collator.prototype, "compare", original);
    return true;`);
  const favorite = `document.querySelector('.context-menu [data-menu-item="favorite"]:not(:disabled)')`;
  const openMenu = async () => {
    await page.evaluate(`
      document.querySelector('${ROOTS.albums} [data-context-id]')
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 300 }));
      return true;`);
    await waitFor(page, favorite, 8000);
    return page.evaluate(`return ${favorite}?.textContent.trim() ?? null;`);
  };
  const toggle = async () => {
    await page.evaluate(`${favorite}?.click(); return true;`);
    await waitFor(page, `!document.querySelector(".context-menu")`, 5000);
    await sleep(500);
  };
  const compares = () => page.evaluate("return window.__ARLET_E2E_COMPARES__;");
  try {
    await setControl(page, "select[data-library-sort]", "title-desc");
    await waitFor(page, "window.__ARLET_E2E_COMPARES__ > 0", 5000);
    const sorting = await compares();
    await sleep(300);
    await page.evaluate("window.__ARLET_E2E_COMPARES__ = 0; return true;");
    const before = await openMenu();
    await toggle();
    const rating = await compares();
    const after = await openMenu();
    // Back to unrated.
    await toggle();
    return { sorting, rating, before, after };
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_UNPATCH__?.();
      delete window.__ARLET_E2E_UNPATCH__;
      delete window.__ARLET_E2E_COMPARES__;
      return true;`);
  }
}

// A filtered, part-folded playlist page, left for a playlist and reached again.
async function checkRemembered(page, record) {
  const folder = `document.querySelector('.playlist-folder-heading[data-context-id="${FOLDER_ID}"]')`;
  // The filter text applies after a pause; wait for the cleared list before
  // clicking, or the click is remembered as a filtered collapse instead.
  const unfiltered = await waitFor(
    page,
    `!document.querySelector(".library-result-count") && ${folder}?.getAttribute("aria-expanded") === "true"`,
    8000,
  );
  await page.evaluate(`${folder}?.click(); return true;`);
  const closedBefore = await waitFor(
    page,
    `${folder}?.getAttribute("aria-expanded") === "false" && !document.querySelector('.playlist-tree [data-context-id="lv-pl-01"]')`,
    5000,
  );
  await applyControls(page, { text: "sunday" });
  const filteredOpen = await waitFor(
    page,
    `document.querySelector(".library-result-count")?.textContent.trim() === "3 of 6" && ${folder}?.getAttribute("aria-expanded") === "true" && document.querySelector('.playlist-tree [data-context-id="lv-pl-01"]') !== null`,
    8000,
  );
  await applyControls(page, {});
  const restoredClosed = await waitFor(
    page,
    `!document.querySelector(".library-result-count") && ${folder}?.getAttribute("aria-expanded") === "false" && !document.querySelector('.playlist-tree [data-context-id="lv-pl-01"]')`,
    8000,
  );
  record(
    "a filter opens a closed folder with a match, and clearing it restores the closed folder",
    unfiltered && closedBefore && filteredOpen && restoredClosed,
    { unfiltered, closedBefore, filteredOpen, restoredClosed },
  );
  await page.evaluate(`${folder}?.click(); return true;`);
  await waitFor(
    page,
    `${folder}?.getAttribute("aria-expanded") === "true"`,
    5000,
  );
  await expectView(page, "playlists", { sort: "default", text: "sunday" });
  await page.evaluate(`${folder}?.click(); return true;`);
  await page.evaluate(
    `document.querySelector('.playlist-tree [data-context-id="lv-pl-03"] .library-card')?.click(); return true;`,
  );
  const left = await waitFor(
    page,
    `location.hash.startsWith("#/playlist/lv-pl-03")`,
    8000,
  );
  await page.evaluate("history.back(); return true;");
  const restored = await waitFor(
    page,
    `document.querySelector('input[data-library-filter]')?.value === "sunday" && ${folder}?.getAttribute("aria-expanded") === "false"`,
    8000,
  );
  record(
    "filter text and a closed folder survive opening an item and Back",
    left && restored,
    { left, restored },
  );
  await page.evaluate(`${folder}?.click(); return true;`);
  await applyControls(page, {});
  await waitFor(page, `!document.querySelector(".library-result-count")`, 8000);

  const kinds = await page.evaluate(
    "return [...new Set([...document.querySelectorAll('.playlist-tree .library-card-copy small')].map((node) => node.textContent.trim()))];",
  );
  record(
    "a card with no artist names its kind with a capital",
    sameList(kinds, ["Playlist"]),
    { kinds },
  );
}

// Loads a list page by page with Load more, watching where focus goes.
async function checkLoadMoreFocus(page, record) {
  await clearCachedSection(page, "albums");
  await reloadApp(page);
  await startFixture(page, { delayPaths: ["offset="], delayMs: 1500 });
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.evaluate(
    `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
  );
  await openSection(page, "albums");
  const button = `document.querySelector(".library-load-more")`;
  await waitFor(page, button, 15_000);
  // Scrolling the button into view also loads the next page.
  const press = `const node = ${button}; node?.scrollIntoView(); node?.focus(); node?.click(); return true;`;
  await page.evaluate(press);
  const busy = await waitFor(
    page,
    `${button}?.getAttribute("aria-disabled") === "true" && document.activeElement === ${button}`,
    5000,
  );
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const idle = await waitFor(
      page,
      `!${button} || !${button}.getAttribute("aria-disabled")`,
      8000,
    );
    if (!idle || !(await page.evaluate(`return Boolean(${button});`))) break;
    await page.evaluate(press);
  }
  // Where focus is, and whether that element is in the scrolled view.
  const where = `(() => {
    const active = document.activeElement;
    const view = document.querySelector(".content-scroll").getBoundingClientRect();
    const box = active.getBoundingClientRect();
    return {
      tag: active.tagName,
      class: active.className,
      text: active.textContent.trim().slice(0, 40),
      inView: active !== document.body && box.top < view.bottom && box.bottom > view.top,
    };
  })()`;
  const moved = await waitFor(
    page,
    `!${button} && document.activeElement?.classList.contains("library-card") && ${where}.inView`,
    8000,
  );
  await page.evaluate(
    "window.__ARLET_E2E_FOCUSED__ = document.activeElement; return true;",
  );
  // The grid measures its cards a frame after it turns virtual.
  await sleep(1000);
  const focus = await page.evaluate(`return ${where};`);
  const held = await page.evaluate(`
    const same = document.activeElement === window.__ARLET_E2E_FOCUSED__;
    delete window.__ARLET_E2E_FOCUSED__;
    return same;`);
  const pages = (await snapshot(page)).requests
    .filter(
      (request) =>
        request.path.split("?")[0] === LIST_PATHS.albums && request.response,
    )
    .map((request) => request.path.split("?")[1] ?? "first");
  record(
    "Load more keeps focus while busy, then hands it to a card",
    busy && moved && held && focus.inView,
    { busy, moved, held, focus, pages },
  );
  await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);
}

// Focus stays on a grid card when the list turns virtual and when a resize
// changes the column count; a resize never steals focus from elsewhere.
async function checkVirtualFocus(page, record) {
  await clearCachedSection(page, "albums");
  await reloadApp(page);
  await startFixture(page);
  await page.evaluate(
    `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
  );
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  try {
    await openSection(page, "albums");
    await waitFor(
      page,
      "document.querySelectorAll('section[aria-label=\"Albums\"] .library-card').length >= 100",
      15_000,
    );
    const album60 = albumId(60);
    const focused60 = await page.evaluate(`
      const card = document.querySelector('section[aria-label="Albums"] [data-context-id="${album60}"] .library-card');
      if (!card) return false;
      card.focus();
      return document.activeElement === card;`);
    const more = `(() => {
      const button = document.querySelector(".library-load-more");
      if (!button) return false;
      button.click();
      return true;
    })()`;
    await page.evaluate(more);
    await waitFor(
      page,
      "document.querySelectorAll('section[aria-label=\"Albums\"] .library-card').length >= 200",
      15_000,
    );
    await page.evaluate(more);
    const virtualized = await waitFor(
      page,
      `document.querySelector('section[aria-label="Albums"] [aria-posinset]')?.getAttribute('aria-setsize') === "250"`,
      15_000,
    );
    await sleep(400);
    const afterCross = await page.evaluate(`
      const active = document.activeElement;
      const owner = active?.closest("[data-context-id]");
      return {
        id: owner?.getAttribute("data-context-id") ?? null,
        isCard: active?.classList.contains("library-card") ?? false,
      };`);
    record(
      "a grid card keeps focus when loading turns the grid virtual at 200 items",
      focused60 &&
        virtualized &&
        afterCross.id === album60 &&
        afterCross.isCard,
      { focused60, virtualized, afterCross },
    );

    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1000,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFor(page, "window.innerWidth === 1000", 3000);
    await sleep(250);
    const before = await page.evaluate(`
      const card = document.querySelector('section[aria-label="Albums"] [aria-posinset="6"] .library-card') ??
        document.querySelector('section[aria-label="Albums"] .library-card');
      if (!card) return null;
      card.focus();
      const owner = card.closest("[data-context-id]");
      return {
        id: owner?.getAttribute("data-context-id") ?? null,
        focused: document.activeElement === card,
      };`);
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 760,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFor(page, "window.innerWidth === 760", 3000);
    await sleep(500);
    const afterResize = await page.evaluate(`
      const active = document.activeElement;
      const owner = active?.closest("[data-context-id]");
      return {
        id: owner?.getAttribute("data-context-id") ?? null,
        isCard: active?.classList.contains("library-card") ?? false,
      };`);
    const headingFocused = await page.evaluate(`
      const heading = document.querySelector(".library-heading h1");
      heading?.focus();
      return document.activeElement === heading;`);
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1000,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFor(page, "window.innerWidth === 1000", 3000);
    await sleep(400);
    const headingStays = await page.evaluate(
      `return document.activeElement === document.querySelector(".library-heading h1");`,
    );
    record(
      "a column change keeps focus on the same grid card and leaves other focus alone",
      Boolean(before?.focused) &&
        afterResize.id === before?.id &&
        afterResize.isCard &&
        headingFocused &&
        headingStays,
      { before, afterResize, headingFocused, headingStays },
    );
  } finally {
    await page
      .send("Emulation.clearDeviceMetricsOverride", {})
      .catch(() => undefined);
  }
}

// Arrow keys move by song row, and the list has one Tab stop.
async function checkSongRowKeys(page, record) {
  await clearCachedSection(page, "songs");
  await reloadApp(page);
  await startFixture(page);
  await page.evaluate(
    `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
  );
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await openSection(page, "songs");
  await waitFor(
    page,
    "document.querySelector('.library-track-list .song-row-shell')",
    15_000,
  );
  await waitFor(page, `document.querySelector(".library-load-more")`, 8000);
  await page.evaluate(
    `document.querySelector(".library-load-more")?.click(); return true;`,
  );
  await waitFor(
    page,
    "document.querySelectorAll('.library-track-list li[aria-posinset]').length >= 120",
    15_000,
  );
  const focused = `(() => {
    const active = document.activeElement;
    const row = active?.closest("li[aria-posinset]");
    return {
      posinset: Number(row?.getAttribute("aria-posinset") ?? 0),
      role: active?.getAttribute("data-row-control") ?? null,
      inList: Boolean(row),
    };
  })()`;
  const press = async (key, options = {}) => {
    const before = await page.evaluate(`return ${focused};`);
    const event = `(() => {
      const active = document.activeElement;
      return active?.dispatchEvent(new KeyboardEvent("keydown", {
        key: ${q(key)},
        bubbles: true,
        cancelable: true,
        shiftKey: ${Boolean(options.shiftKey)},
      }));
    })()`;
    const result = await page.evaluate(`return ${event};`);
    await sleep(40);
    return { before, result, after: await page.evaluate(`return ${focused};`) };
  };
  await page.evaluate(`
    document.querySelector('.library-track-list li[aria-posinset="1"] [data-row-control="play"]')?.focus();
    return true;`);
  const first = await page.evaluate(`return ${focused};`);
  const downs = [];
  for (let step = 0; step < 3; step += 1) downs.push(await press("ArrowDown"));
  const downOk =
    first.posinset === 1 &&
    first.role === "play" &&
    downs.every(
      (item, index) =>
        item.after.posinset === index + 2 && item.after.role === "play",
    );
  const right = await press("ArrowRight");
  const rightAgain = await press("ArrowRight");
  const left = await press("ArrowLeft");
  const home = await press("Home");
  const backToPlay = await press("ArrowLeft");
  const end = await press("End");
  const shift = await press("ArrowDown", { shiftKey: true });
  const tabStops = await page.evaluate(`
    return [...document.querySelectorAll(".library-track-list li .song-row-shell button")]
      .filter((button) => button.tabIndex === 0)
      .map((button) => ({
        row: Number(button.closest("li")?.getAttribute("aria-posinset") ?? 0),
        role: button.getAttribute("data-row-control"),
      }));`);
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Tab",
    code: "Tab",
    windowsVirtualKeyCode: 9,
  });
  await sleep(100);
  const tabLeft = await page.evaluate(
    "return !document.activeElement?.closest('.library-track-list');",
  );
  record(
    "arrow keys move between song rows and controls, one row is in the Tab order, Shift+arrows stay put",
    downOk &&
      right.after.role === "next" &&
      right.after.posinset === 4 &&
      rightAgain.after.role === "more" &&
      left.after.role === "next" &&
      home.after.posinset === 1 &&
      home.after.role === "next" &&
      backToPlay.after.posinset === 1 &&
      backToPlay.after.role === "play" &&
      end.after.posinset === 120 &&
      end.after.role === "play" &&
      shift.after.posinset === 120 &&
      shift.result === true &&
      tabStops.length === 1 &&
      tabStops[0]?.row === 120 &&
      tabStops[0]?.role === "play" &&
      tabLeft,
    {
      first,
      downs,
      right,
      rightAgain,
      left,
      home,
      backToPlay,
      end,
      shift,
      tabStops,
      tabLeft,
    },
  );
}

// A row named in an album link is revealed and marked briefly, and focus
// stays on the page heading.
async function checkSongReveal(page, record) {
  await reloadApp(page);
  await startFixture(page);
  await page.evaluate(
    `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
  );
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  try {
    const playingBefore = (await snapshot(page)).transitions.length;
    await page.evaluate(
      `location.hash = "#/album/album-1?song=album-d"; return true;`,
    );
    const laterShown = await waitFor(
      page,
      `location.hash === "#/album/album-1?song=album-d" &&
        document.querySelector('.library-track-list [data-context-id="album-d"]')
          ?.closest(".song-row-shell")?.getAttribute("data-revealed") === "true"`,
      15_000,
    );
    const later = await page.evaluate(`
      const shell = document.querySelector('.library-track-list [data-context-id="album-d"]')?.closest(".song-row-shell");
      const row = shell?.closest("li");
      const view = document.querySelector(".content-scroll")?.getBoundingClientRect();
      const box = row?.getBoundingClientRect();
      const active = document.activeElement;
      return {
        marked: shell?.classList.contains("is-revealed") ?? false,
        inView: Boolean(box && view && box.top < view.bottom && box.bottom > view.top),
        activeTag: active?.tagName ?? null,
        activeText: active?.textContent?.trim().slice(0, 60) ?? null,
      };`);
    const playing = (await snapshot(page)).transitions
      .slice(playingBefore)
      .some((item) =>
        ["play", "selectIndex", "playNext", "playLater"].includes(item.type),
      );
    await sleep(2800);
    const cleared = await page.evaluate(
      `return document.querySelector('.library-track-list [data-context-id="album-d"]')
        ?.closest(".song-row-shell")?.hasAttribute("data-revealed") === false;`,
    );
    record(
      "a song link reveals and briefly marks its row on a later page, without playing",
      laterShown &&
        later.marked &&
        later.inView &&
        later.activeTag === "H1" &&
        !playing &&
        cleared,
      { laterShown, later, playing, cleared },
    );

    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1000,
      height: 360,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFor(page, "window.innerWidth === 1000", 3000);
    // Load the album once so the second visit has its rows at once, then
    // leave the page scrolled before opening the song link.
    await page.evaluate(
      `location.hash = "#/album/album-polish?source=catalog"; return true;`,
    );
    await waitFor(
      page,
      `document.querySelector(".library-detail-hero h1")?.textContent === "Polish Fixture Album" && document.querySelectorAll(".library-disc").length >= 2`,
      15_000,
    );
    await sleep(200);
    await page.evaluate(`
      const scroller = document.querySelector(".content-scroll");
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
      return true;`);
    await sleep(100);
    await page.evaluate(
      `location.hash = "#/album/album-polish?source=catalog&song=polish-d2-t2"; return true;`,
    );
    const discShown = await waitFor(
      page,
      `location.hash.includes("song=polish-d2-t2") &&
        document.querySelectorAll(".library-disc").length >= 2 &&
        document.querySelector('.library-track-list [data-context-id="polish-d2-t2"]')
          ?.closest(".song-row-shell")?.getAttribute("data-revealed") === "true"`,
      15_000,
    );
    const disc = await page.evaluate(`
      const shell = document.querySelector('.library-track-list [data-context-id="polish-d2-t2"]')?.closest(".song-row-shell");
      const row = shell?.closest("li");
      const scroller = document.querySelector(".content-scroll");
      const view = scroller?.getBoundingClientRect();
      const box = row?.getBoundingClientRect();
      return {
        marked: shell?.getAttribute("data-revealed") === "true",
        inView: Boolean(box && view && box.top >= view.top - 1 && box.bottom <= view.bottom + 1),
        scrollTop: scroller?.scrollTop ?? 0,
        activeTag: document.activeElement?.tagName ?? null,
      };`);
    record(
      "an album link reveals a song on a later disc after the page scroll reset and keeps heading focus",
      discShown &&
        disc.marked &&
        disc.inView &&
        disc.scrollTop > 0 &&
        disc.activeTag === "H1",
      { discShown, disc },
    );
  } finally {
    await page
      .send("Emulation.clearDeviceMetricsOverride", {})
      .catch(() => undefined);
  }
}

// Playing an unfiltered, unsorted Songs row uses the whole library list.
async function checkPlayLibrarySongs(page, record) {
  await clearCachedSection(page, "songs");
  await reloadApp(page);
  await startFixture(page);
  await page.evaluate(
    `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
  );
  await openSection(page, "songs");
  await waitFor(
    page,
    `document.querySelectorAll(".library-track-list .song-row-shell").length >= 100`,
    15_000,
  );
  const clickSong = async (id) => {
    await page.evaluate(`
      document.querySelector('.library-track-list .song-row-shell[data-context-id="${id}"] [data-row-play]')?.click();
      return true;`);
    if (
      await waitFor(
        page,
        `document.querySelector(".queue-choice-dialog")`,
        1500,
      )
    ) {
      await answerQueueQuestion(page, "Clear");
    }
  };
  const queueIds = () =>
    page.evaluate(
      `return window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id);`,
    );
  const restCount = `(() => {
    const note = document.querySelector(".queue-rest-note")?.textContent ?? "";
    const match = /([0-9,]+) more songs?/.exec(note);
    return match ? Number(match[1].replace(/,/g, "")) : 0;
  })()`;
  const allSongs = Array.from({ length: 120 }, (_, index) => songId(index));
  const initialSongs = allSongs.slice(0, 100);
  const expectedTail = allSongs.slice(100);
  const closeDrawer = async () => {
    await page.evaluate(`
      const drawer = document.querySelector(".queue-drawer");
      if (drawer?.getAttribute("data-state") === "open") {
        document.querySelector('button[aria-label="Toggle Playing Next"]')?.click();
      }
      return true;`);
    await waitFor(
      page,
      `document.querySelector(".queue-drawer")?.getAttribute("data-state") !== "open"`,
      3000,
    );
  };

  const startTop = await page.evaluate(
    `return document.querySelector(".content-scroll")?.scrollTop ?? 0;`,
  );
  await clickSong(songId(0));
  const offStarted = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.activeId === ${q(songId(0))}`,
    15_000,
  );
  const heldOff = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length === 100`,
    15_000,
  );
  await openQueueDrawer(page);
  const waitingOff = await waitFor(page, `${restCount} === 20`, 8000);
  const initialOff = await queueIds();
  const offInitial =
    heldOff && waitingOff && sameList(initialOff, initialSongs);
  await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    await instance.changeToMediaAtIndex(90);
    return true;`);
  const drainedOff = await waitFor(
    page,
    `(() => {
      const ids = window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id);
      return ids.length === 120 && ${restCount} === 0;
    })()`,
    15_000,
  );
  const offIds = await queueIds();
  const offOrder = sameList(offIds, allSongs);
  await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    await instance.changeToMediaAtIndex(99);
    return true;`);
  const at100 = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.activeId === ${q(songId(99))}`,
    8000,
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Next song"]')?.click(); return true;`,
  );
  const at101 = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.activeId === ${q(songId(100))}`,
    8000,
  );
  await page.evaluate(`
    const instance = window.MusicKit.getInstance();
    await instance.changeToMediaAtIndex(119);
    return true;`);
  const at120 = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.activeId === ${q(songId(119))}`,
    8000,
  );
  const offOk =
    startTop === 0 &&
    offStarted &&
    offInitial &&
    drainedOff &&
    offOrder &&
    at100 &&
    at101 &&
    at120;

  const shuffle = `document.querySelector('button[aria-label="Toggle shuffle"]')`;
  await page.evaluate(`${shuffle}?.click(); return true;`);
  const shuffleOn = await waitFor(
    page,
    `${shuffle}?.getAttribute("aria-pressed") === "true"`,
    5000,
  );
  const markOn = (await snapshot(page)).transitions.length;
  await clickSong(songId(0));
  const onStarted = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${markOn}).some((item) => item.type === "play") &&
      window.__ARLET_E2E_MUSIC__.snapshot().queue.activeId === ${q(songId(0))}`,
    15_000,
  );
  await openQueueDrawer(page);
  const onSettled = await waitFor(
    page,
    `(() => {
      const ids = window.__ARLET_E2E_MUSIC__.snapshot().queue.items.map((item) => item.id);
      return ids.length >= 100 && ids.length + ${restCount} === 120;
    })()`,
    15_000,
  );
  const onIds = await queueIds();
  const onRest = await page.evaluate(`return ${restCount};`);
  const onOk =
    shuffleOn &&
    onStarted &&
    onSettled &&
    onIds.length + onRest === 120 &&
    new Set(onIds).size === onIds.length &&
    onIds.every((id) => allSongs.includes(id));
  record(
    "playing the first songs row plays on through the whole library, in order with Shuffle off and all queued or waiting with Shuffle on",
    offOk && onOk,
    {
      offOk,
      startTop,
      offStarted,
      offInitial,
      initialOff: initialOff.slice(0, 5),
      waitingOff,
      drainedOff,
      offOrder,
      offTail: offIds.slice(100, 120),
      expectedTail,
      at100,
      at101,
      at120,
      shuffleOn,
      onOk,
      onStarted,
      onSettled,
      onCount: onIds.length,
      onWaiting: onRest,
      onTail: onIds.filter((id) => expectedTail.includes(id)),
    },
  );
  await closeDrawer();
  await page.evaluate(`${shuffle}?.click(); return true;`);
}

// A catalog playlist's curator comes with the detail's tracks in one request.
async function checkCuratorSingleRequest(page, record) {
  await reloadApp(page);
  await fixtureCall(page, "reset");
  await clearCachedSection(page, "playlist:catalog:pl.discovery-apple-1");
  await clearCachedSection(page, `playlist:pl.discovery-apple-1`);
  const mark = (await snapshot(page)).requests.length;
  await page.evaluate(
    `location.hash = "#/playlist/pl.discovery-apple-1?source=catalog"; return true;`,
  );
  const shown = await waitFor(
    page,
    `document.querySelector(".library-detail-meta .curator-link")?.textContent.includes("Curated by Apple Discovery Editors")`,
    15_000,
  );
  const requests = (await snapshot(page)).requests
    .slice(mark)
    .filter(
      (request) =>
        request.path.split("?")[0] ===
        "/v1/catalog/us/playlists/pl.discovery-apple-1",
    );
  const include = String(requests[0]?.query?.include ?? "");
  record(
    "a catalog playlist reads its curator with its tracks in one request",
    shown &&
      requests.length === 1 &&
      include.includes("tracks") &&
      include.includes("curator"),
    {
      shown,
      count: requests.length,
      includes: requests.map((r) => r.query?.include),
    },
  );
}

// A fresh Albums list proves Favorites waits for every page and rates once.
async function checkFavoritesFullList(page, record) {
  await clearCachedSection(page, "albums");
  await reloadApp(page);
  await startFixture(page, {
    delayPaths: ["offset=100", "offset=200"],
    delayMs: 1200,
  });
  await page.evaluate(
    `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
  );
  await openSection(page, "albums");
  const firstPage = await waitFor(
    page,
    `document.querySelectorAll('section[aria-label="Albums"] [data-context-id]').length === 100`,
    15_000,
  );
  const ratingMark = (await snapshot(page)).requests.length;
  await applyControls(page, { sort: "title-desc", favorites: true });
  const laterPageStarted = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${ratingMark}).some((request) => request.path.includes("offset=100"))`,
    8000,
  );
  await sleep(500);
  const earlyRatings = (await snapshot(page)).requests
    .slice(ratingMark)
    .filter(
      (request) =>
        request.method === "GET" &&
        request.path.startsWith("/v1/me/ratings/") &&
        request.query?.ids !== undefined,
    );
  const favorites = await expectView(page, "albums", {
    sort: "title-desc",
    favorites: true,
  });
  await fixtureCall(page, "configure", [{ delayPaths: [] }]);
  const ratingRequests = (await snapshot(page)).requests
    .slice(ratingMark)
    .filter(
      (request) =>
        request.method === "GET" &&
        request.path.startsWith("/v1/me/ratings/") &&
        request.query?.ids !== undefined,
    );
  const ratingCounts = new Map();
  for (const request of ratingRequests) {
    for (const id of String(request.query.ids).split(",").filter(Boolean)) {
      ratingCounts.set(id, (ratingCounts.get(id) ?? 0) + 1);
    }
  }
  const albumIds = Array.from({ length: ALBUM_COUNT }, (_, index) =>
    albumId(index),
  );
  record(
    "the Favorites filter waits for every page and rates the list once",
    firstPage &&
      laterPageStarted &&
      earlyRatings.length === 0 &&
      favorites.ok &&
      sameList(
        favorites.view.items.map((item) => item.id),
        [albumId(230), albumId(3)],
      ) &&
      albumIds.every((id) => ratingCounts.get(id) === 1),
    {
      firstPage,
      laterPageStarted,
      earlyRatings: earlyRatings.map((request) => request.query?.ids),
      ratingRequests: ratingRequests.length,
      maxPerId: Math.max(0, ...ratingCounts.values()),
      missing: albumIds.filter((id) => !ratingCounts.has(id)).slice(0, 5),
    },
  );
}

// Creates a folder inside the root, a playlist inside that folder, and a
// playlist whose name needs folding.
const createFolderFixtures = (page) =>
  page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const create = async (path, name, parent) => {
      const body = { attributes: { name } };
      if (parent) {
        body.relationships = {
          parent: { data: [{ id: parent, type: "library-playlist-folders" }] },
        };
      }
      const response = await api.music(path, undefined, {
        fetchOptions: { method: "POST", body: JSON.stringify(body) },
      });
      return response.data.data[0].id;
    };
    const folder = await create(
      "/v1/me/library/playlist-folders", "Keepers", "fixture-playlists-root");
    const inside = await create("/v1/me/library/playlists", "Inside", folder);
    const folded = await create(
      "/v1/me/library/playlists", "R\u00f8yksopp \u0141ona Stra\u00dfe Don\u2019t");
    return { folder, inside, folded };`);

async function refreshAndSettle(page) {
  // A click on a busy Refresh is ignored.
  await waitFor(
    page,
    `document.querySelector('button[aria-label="Refresh library"]:not([aria-disabled="true"])')`,
    15_000,
  );
  await page.evaluate(
    `document.querySelector('button[aria-label="Refresh library"]')?.click(); return true;`,
  );
  // Longer than the wait before a failed read is sent again.
  await sleep(3000);
}

async function folderView(page) {
  const view = await readView(page, "playlists");
  const cached = await page.evaluate(`
    const cached = await window.__TAURI_INTERNALS__.invoke(
      "library_cache_read_section",
      { scope: ${q(LIBRARY_CACHE_SCOPE)}, section: ${q(FOLDER_CACHE_SECTION)} },
    );
    return cached?.items?.length ?? 0;`);
  const inFolder = (id) =>
    view.items.filter((item) => item.folder === id).map((item) => item.id);
  return {
    folders: view.items
      .filter((item) => item.kind === "folder")
      .map((item) => item.id),
    inFolder,
    cached,
  };
}

async function checkFolders(page, record) {
  const made = await createFolderFixtures(page);
  // Root, two folders, the two road trip playlists and the new one inside.
  const whole = 6;
  await refreshAndSettle(page);
  const both = [FOLDER_ID, made.folder];
  const refreshed = await folderView(page);
  record(
    "Refresh on Playlists reloads the folders",
    sameList(refreshed.folders, both) &&
      sameList(refreshed.inFolder(made.folder), [made.inside]) &&
      refreshed.cached === whole,
    { folders: refreshed.folders, cached: refreshed.cached },
  );

  // A playlist's own page saves the same playlist with fewer fields.
  await page.evaluate(`location.hash = "#/playlist/lv-pl-01"; return true;`);
  await waitFor(
    page,
    "document.querySelector('.library-track-list [data-context-id]')",
    15_000,
  );
  await sleep(1000);
  const parent = await page.evaluate(`
    const cached = await window.__TAURI_INTERNALS__.invoke(
      "library_cache_read_section",
      { scope: ${q(LIBRARY_CACHE_SCOPE)}, section: ${q(FOLDER_CACHE_SECTION)} },
    );
    return cached?.items?.find((item) => item.id === "lv-pl-01")?.parentId ?? null;`);
  record(
    "opening a playlist keeps it in its folder in the saved tree",
    parent === FOLDER_ID,
    { parent },
  );
  await openSection(page, "playlists");
  await waitFor(
    page,
    "document.querySelector('.playlist-folder-heading')",
    15_000,
  );

  // Twice: a read answered 500 is sent once more.
  await fixtureCall(page, "configure", [
    {
      failPaths: [
        {
          path: `/playlist-folders/${FOLDER_ID}/children`,
          status: 500,
          times: 2,
        },
      ],
    },
  ]);
  await refreshAndSettle(page);
  const broken = await folderView(page);
  record(
    "one failing folder stays empty, the others load, and the saved tree is kept",
    sameList(broken.folders, both) &&
      broken.inFolder(FOLDER_ID).length === 0 &&
      sameList(broken.inFolder(made.folder), [made.inside]) &&
      broken.cached === whole,
    {
      folders: broken.folders,
      road: broken.inFolder(FOLDER_ID),
      cached: broken.cached,
    },
  );

  const note = `document.querySelector("[data-folder-retry]")?.parentElement.textContent.trim()`;
  const shown = await page.evaluate(`return ${note} ?? null;`);
  await page.evaluate(
    `document.querySelector("[data-folder-retry]")?.click(); return true;`,
  );
  const retried = await waitFor(
    page,
    `!document.querySelector("[data-folder-retry]") && document.querySelectorAll('.playlist-folder-content [data-context-id]').length === ${FOLDER_MEMBERS.length + 1}`,
    15_000,
  );
  const focused = await page.evaluate(
    "return document.activeElement?.tagName ?? null;",
  );
  record(
    "a folder error is shown, and Try again reloads it",
    Boolean(shown?.includes("Some folders could not be loaded.")) &&
      retried &&
      focused === "H1",
    { shown, retried, focused },
  );

  await fixtureCall(page, "configure", [
    {
      failPaths: [
        {
          path: `/playlist-folders/${made.folder}/children`,
          status: 404,
          times: 1,
        },
      ],
    },
  ]);
  await refreshAndSettle(page);
  const empty = await folderView(page);
  record(
    "a folder answering 404 is an empty folder, and that tree is saved",
    sameList(empty.folders, both) &&
      empty.inFolder(made.folder).length === 0 &&
      empty.inFolder(FOLDER_ID).length === FOLDER_MEMBERS.length &&
      empty.cached === whole - 1,
    { folders: empty.folders, cached: empty.cached },
  );

  const found = {};
  for (const text of ["royksopp", "lona strasse", "don't"]) {
    await applyControls(page, { text });
    await sleep(300);
    found[text] = (await readView(page, "playlists")).items.map(
      (item) => item.id,
    );
  }
  record(
    "text filter folds letters and apostrophes (royksopp, lona strasse, don't)",
    Object.values(found).every((list) => sameList(list, [made.folded])),
    found,
  );
  await applyControls(page, {});

  const article = await page.evaluate(`
    const response = await window.MusicKit.getInstance().api.music(
      "/v1/me/library/playlists", undefined,
      { fetchOptions: { method: "POST",
        body: JSON.stringify({ attributes: { name: "The Aardvark" } }) } });
    return response.data.data[0].id;`);
  await refreshAndSettle(page);
  await applyControls(page, { sort: "title-asc" });
  await sleep(300);
  const sorted = (await readView(page, "playlists")).items.filter(
    (item) => item.kind !== "folder" && !item.folder,
  );
  record(
    "a title sort passes over a leading The (The Aardvark comes first)",
    sorted[0]?.id === article,
    { article, first: sorted.slice(0, 3).map((item) => item.id) },
  );
  await applyControls(page, {});

  const nested = await page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const create = async (path, name, parent) => {
      const body = { attributes: { name } };
      if (parent) {
        body.relationships = {
          parent: { data: [{ id: parent, type: "library-playlist-folders" }] },
        };
      }
      const response = await api.music(path, undefined, {
        fetchOptions: { method: "POST", body: JSON.stringify(body) },
      });
      return response.data.data[0].id;
    };
    const folder = await create(
      "/v1/me/library/playlist-folders", "Nested", ${q(made.folder)});
    const playlist = await create(
      "/v1/me/library/playlists", "Nested Mix", folder);
    return { folder, playlist };`);
  await refreshAndSettle(page);
  await waitFor(
    page,
    `document.querySelector('.playlist-folder-heading[data-context-id="${nested.folder}"]')`,
    15_000,
  );
  const nestedWidth = await page.evaluate(`
    const parentHeading = document.querySelector('.playlist-folder-heading[data-context-id="${made.folder}"]');
    const parentContent = parentHeading?.parentElement?.querySelector(":scope > .playlist-folder-content");
    const nestedHeading = document.querySelector('.playlist-folder-heading[data-context-id="${nested.folder}"]');
    const nestedFolder = nestedHeading?.closest(".playlist-folder");
    const nestedContent = nestedFolder?.querySelector(":scope > .playlist-folder-content");
    return {
      parent: parentContent?.getBoundingClientRect().width ?? null,
      nested: nestedFolder?.getBoundingClientRect().width ?? null,
      playlist: Boolean(nestedContent?.querySelector(${q(`[data-context-id="${nested.playlist}"]`)})) || Boolean(nestedContent),
    };`);
  record(
    "a folder inside a folder spans its parent's content width",
    nestedWidth.parent !== null &&
      nestedWidth.nested !== null &&
      Math.abs(nestedWidth.parent - nestedWidth.nested) <= 1 &&
      nestedWidth.playlist,
    nestedWidth,
  );

  // A start with the tree just saved shows it without asking Apple again.
  await refreshAndSettle(page);
  await reloadApp(page);
  await startFixture(page);
  const treeMark = (await snapshot(page)).requests.length;
  await openSection(page, "playlists");
  const kept = await waitFor(
    page,
    `document.querySelectorAll('.playlist-folder-content [data-context-id]').length >= ${FOLDER_MEMBERS.length}`,
    10_000,
  );
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  await sleep(200);
  await openSection(page, "playlists");
  await sleep(1500);
  const asked = (await snapshot(page)).requests
    .slice(treeMark)
    .filter((request) => request.path.includes("playlist-folder"));
  record(
    "a tree saved just now opens in its folders without being read again",
    kept && asked.length === 0,
    { kept, asked: asked.map((request) => request.path) },
  );
  // Later checks count the seeded playlists only.
  await clearCachedSection(page, "playlists");
  await clearCachedSection(page, FOLDER_CACHE_SECTION);
}

/** What the albums page holds while, or after, MusicKit starts. */
const savedCopyState = (page) =>
  page.evaluate(`return {
    rows: document.querySelectorAll(${q(`${ROOTS.albums} [data-context-id]`)}).length,
    offlineBanner: Boolean(document.querySelector(".offline-banner")),
    refreshOff: document.querySelector('button[aria-label="Refresh library"]')?.disabled ?? null,
    signIn: document.body.textContent.includes("Sign in to view your library"),
  };`);

const savedRows = `document.querySelector(${q(`${ROOTS.albums} [data-context-id]`)})`;
const connected = `document.querySelector(".titlebar-status")?.textContent.includes("Connected")`;

async function checkSavedCopyAtStart(page, record) {
  const options = { librarySize: ALBUM_COUNT, libraryView: true };
  const openHeld = async (extra) => {
    await page.evaluate(`location.hash = "#/home"; return true;`);
    const held = await reloadHeld(page, { ...options, ...extra });
    await page.evaluate(`location.hash = "#/library/albums"; return true;`);
    const shown = await waitFor(page, savedRows, 8_000);
    return { held, shown, state: await savedCopyState(page) };
  };

  // A favorites or content filter would need answers Apple has not given yet.
  await page.evaluate(
    `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
  );
  await openSection(page, "albums");
  await waitFor(page, savedRows, 15_000);
  await sleep(1000);
  const starting = await openHeld({});
  record(
    "the saved library is shown for reading while MusicKit starts, not as offline",
    starting.held &&
      starting.shown &&
      !starting.state.offlineBanner &&
      starting.state.refreshOff === true,
    starting,
  );
  await page.evaluate("window.__ARLET_E2E_START__?.run(); return true;");
  const ready = await waitFor(
    page,
    `${connected} && ${savedRows} && document.querySelector('button[aria-label="Refresh library"]')?.disabled === false`,
    20_000,
  );
  record("the saved library stays and unlocks once MusicKit is ready", ready, {
    ready,
    state: await savedCopyState(page),
  });

  const signedOut = await openHeld({ startUnauthorized: true });
  await page.evaluate("window.__ARLET_E2E_START__?.run(); return true;");
  const dropped = await waitFor(
    page,
    `!${savedRows} && document.body.textContent.includes("Sign in to view your library")`,
    20_000,
  );
  record(
    "the saved library is dropped when MusicKit starts signed out",
    signedOut.shown && dropped,
    { signedOut, dropped, state: await savedCopyState(page) },
  );
  await reloadApp(page);
}

/** Library view: sort, text, favorites and content on the four sections, with auto-load. */
export async function runLibraryView({ page, check, artifactDir }) {
  const results = [];
  const record = (name, passed, details) => {
    const ok = Boolean(passed);
    results.push({ name, passed: ok, details });
    check(name, ok, details);
  };

  try {
    // A list saved by an earlier scenario would be reloaded in full.
    await clearCache(page);
    await reloadApp(page);
    await startFixture(page);
    await page.evaluate(
      `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
    );

    // Albums: first page, then the sorted and filtered views.
    await openSection(page, "albums");
    await waitFor(page, "document.querySelector('[data-context-id]')", 15_000);
    const firstPage = await readView(page, "albums");
    const applePartial = await appleItems(page, "albums");
    record(
      "albums default: first page in Apple order, Load more shown",
      prefixMatches(
        firstPage.items.map((item) => item.id),
        applePartial.map((item) => item.id),
      ) &&
        firstPage.sort === "default" &&
        firstPage.loadMore,
      {
        loaded: applePartial.length,
        rendered: firstPage.items.map((item) => item.id).slice(0, 12),
        loadMore: firstPage.loadMore,
      },
    );

    await openSection(page, "artists");
    await waitFor(page, "document.querySelector('.library-toolbar')", 15_000);
    const artistOptions = await page.evaluate(
      "return [...document.querySelectorAll('select[data-library-sort] option')].map((option) => option.value);",
    );
    const artistControls = await page.evaluate(
      "return { favorites: Boolean(document.querySelector('[data-library-favorites]')), content: Boolean(document.querySelector('[data-library-content]')) };",
    );
    record(
      "artists toolbar has title sorts only, no added sorts, favorites or content",
      artistOptions.includes("title-desc") &&
        !artistOptions.some((value) => value.startsWith("added-")) &&
        !artistControls.favorites &&
        !artistControls.content,
      { artistOptions, artistControls },
    );
    const artistDesc = await expectView(page, "artists", {
      sort: "title-desc",
    });
    record(
      "artists title-desc: auto-loads all 250 and lists the page-3 artist first",
      artistDesc.ok &&
        artistDesc.view.items[0]?.id === "lib-library-artists-00249",
      artistDesc.summary,
    );
    await applyControls(page, {});

    // Albums: Load more is hidden and the status shows while auto-loading.
    await openSection(page, "albums");
    await waitFor(page, "document.querySelector('[data-context-id]')", 15_000);
    await fixtureCall(page, "configure", [
      { delayPaths: ["offset=100"], delayMs: 1500 },
    ]);
    await applyControls(page, { sort: "title-desc" });
    const loadingShown = await waitFor(
      page,
      "document.querySelector('[data-library-loading-all][role=\"status\"]')",
      4000,
    );
    const during = await readView(page, "albums");
    const announce = `document.querySelector("[data-library-announce][role='status']")?.textContent`;
    const saidDuring = await page.evaluate(`return ${announce} ?? null;`);
    record(
      "albums auto-load: status shows and Load more is hidden while pages load",
      loadingShown && during.loadingAll && !during.loadMore,
      {
        loadingShown,
        loadingAll: during.loadingAll,
        loadMore: during.loadMore,
      },
    );
    await fixtureCall(page, "configure", [{ delayPaths: [] }]);

    const albumDesc = await expectView(page, "albums", { sort: "title-desc" });
    const saidAfter = await waitFor(
      page,
      `${announce} === "Showing 250 of 250"`,
      5000,
    );
    record(
      "the result count is announced once the list has loaded, not per page",
      saidDuring === "" && saidAfter,
      { saidDuring, saidAfter },
    );
    record(
      "albums title-desc: auto-loads every page and lists the page-3 album first",
      albumDesc.ok &&
        albumDesc.view.items[0]?.id === albumId(249) &&
        albumDesc.apple.length === ALBUM_COUNT,
      albumDesc.summary,
    );

    const albumAsc = await expectView(page, "albums", { sort: "title-asc" });
    record(
      "title-asc is numeric: Library Album 2 before Library Album 10, Écho first",
      albumAsc.ok,
      albumAsc.summary,
    );

    const tieDesc = await expectView(page, "albums", {
      sort: "title-desc",
      text: "echo",
    });
    record(
      "Z-A keeps Apple order for tied titles (Écho and echo, 10 albums)",
      tieDesc.ok && tieDesc.expected.length === 10,
      tieDesc.summary,
    );

    const upperCase = await expectView(page, "albums", {
      sort: "title-asc",
      text: "ÉCHO",
    });
    const lowerCase = await expectView(page, "albums", {
      sort: "title-asc",
      text: "echo",
    });
    record(
      "text filter ignores case and diacritics (ÉCHO and echo both find 10)",
      upperCase.ok && lowerCase.ok,
      { upper: upperCase.summary, lower: lowerCase.summary },
    );

    const addedDesc = await tailMatches(page, "albums", {
      sort: "added-desc",
    });
    record(
      "albums added-desc: ties keep Apple order and undated albums end the list",
      addedDesc.ok,
      { ...addedDesc.summary, tail: addedDesc.tail },
    );
    const addedAsc = await tailMatches(page, "albums", { sort: "added-asc" });
    record("albums added-asc: undated albums end the list", addedAsc.ok, {
      ...addedAsc.summary,
      tail: addedAsc.tail,
    });

    const explicit = await expectView(page, "albums", {
      sort: "default",
      content: "explicit",
    });
    record(
      "albums explicit filter lists only explicit albums (50 of 250)",
      explicit.ok && explicit.expected.length === 50,
      explicit.summary,
    );
    const clean = await expectView(page, "albums", {
      sort: "default",
      content: "clean",
    });
    record(
      "albums clean filter lists every other album (200 of 250)",
      clean.ok && clean.expected.length === 200,
      clean.summary,
    );

    const favorites = await expectView(page, "albums", {
      sort: "title-desc",
      favorites: true,
    });
    record(
      "albums favorites show only rated 1, including the page-3 album, not the disliked one",
      favorites.ok &&
        sameList(
          favorites.view.items.map((item) => item.id),
          [albumId(230), albumId(3)],
        ),
      favorites.summary,
    );

    await applyControls(page, {
      sort: "title-desc",
      favorites: true,
      content: "explicit",
      text: "zzqx",
    });
    const noMatches = await waitFor(
      page,
      "document.body.textContent.includes('No matches')",
      8000,
    );
    const emptyView = await readView(page, "albums");
    await page.evaluate(
      "document.querySelector('[data-library-clear]')?.scrollIntoView(); document.querySelector('[data-library-clear]')?.focus(); document.querySelector('[data-library-clear]')?.click(); return true;",
    );
    const cleared = await waitFor(
      page,
      `(() => {
        const state = {
          text: document.querySelector('input[data-library-filter]')?.value,
          favorites: document.querySelector('button[data-library-favorites]')?.getAttribute('aria-pressed'),
          content: document.querySelector('select[data-library-content]')?.value,
        };
        return state.text === '' && state.favorites === 'false' && state.content === 'all' && document.querySelectorAll('[data-context-id]').length > 0;
      })()`,
      8000,
    );
    const clearFocus = await page.evaluate(
      "return document.activeElement?.tagName === 'H1';",
    );
    record(
      "no-match state and clear: clear resets text, favorites and content and focuses the heading",
      noMatches && emptyView.clearVisible && cleared && clearFocus,
      {
        noMatches,
        clearVisible: emptyView.clearVisible,
        cleared,
        clearFocus,
      },
    );

    const page3Text = await expectView(page, "albums", {
      sort: "default",
      text: "Library Album 250",
    });
    record(
      "text filter reaches the page-3 album",
      page3Text.ok &&
        sameList(
          page3Text.view.items.map((item) => item.id),
          [albumId(249)],
        ),
      page3Text.summary,
    );
    await applyControls(page, {});

    const rated = await ratingWithoutFavorites(page);
    record(
      "a rating change does not re-sort the list while Favorites is off",
      rated.sorting > 0 && rated.rating === 0 && rated.before !== rated.after,
      rated,
    );
    await applyControls(page, {});

    // Songs.
    await openSection(page, "songs");
    await waitFor(
      page,
      "document.querySelector('.library-track-list [data-context-id]')",
      15_000,
    );
    const songControls = await page.evaluate(
      `return {
        sort: Boolean(document.querySelector('select[data-library-sort]')),
        text: Boolean(document.querySelector('input[data-library-filter]')),
        favorites: Boolean(document.querySelector('button[data-library-favorites]')),
        content: Boolean(document.querySelector('select[data-library-content]')),
      };`,
    );
    const unrated = await page.evaluate(
      `return document.querySelector('select[data-library-content] option[value="clean"]')?.textContent ?? null;`,
    );
    record(
      "songs toolbar has sort, text, favorites and content controls",
      Object.values(songControls).every(Boolean) && unrated === "Not explicit",
      { ...songControls, unrated },
    );

    const songAsc = await expectView(page, "songs", { sort: "title-asc" });
    record(
      "songs title-asc is numeric and folds Écho titles in with Echo",
      songAsc.ok,
      songAsc.summary,
    );
    const songDesc = await expectView(page, "songs", { sort: "title-desc" });
    record(
      "songs title-desc lists the page-2 song first",
      songDesc.ok && songDesc.view.items[0]?.id === songId(119),
      songDesc.summary,
    );
    const songAdded = await tailMatches(page, "songs", { sort: "added-desc" });
    record(
      "songs added-desc: ties keep Apple order and undated songs end the list",
      songAdded.ok,
      { ...songAdded.summary, tail: songAdded.tail },
    );
    const songExplicit = await expectView(page, "songs", {
      sort: "default",
      content: "explicit",
    });
    record(
      "songs explicit filter lists 30 of 120",
      songExplicit.ok && songExplicit.expected.length === 30,
      songExplicit.summary,
    );
    const songClean = await expectView(page, "songs", {
      sort: "default",
      content: "clean",
    });
    record(
      "songs clean filter lists the other 90 of 120",
      songClean.ok && songClean.expected.length === 90,
      songClean.summary,
    );
    const songFavorites = await expectView(page, "songs", {
      sort: "default",
      favorites: true,
    });
    record(
      "songs favorites show the two rated songs, one from page 2",
      songFavorites.ok &&
        sameList(
          songFavorites.view.items.map((item) => item.id),
          [songId(2), songId(105)],
        ),
      songFavorites.summary,
    );
    const orchard = await expectView(page, "songs", {
      sort: "default",
      text: "orchard",
    });
    record(
      "songs text filter matches album titles and reaches page-2 songs (20 of 120)",
      orchard.ok &&
        orchard.expected.length === 20 &&
        orchard.expected.includes(songId(100)),
      orchard.summary,
    );
    const words = await expectView(page, "songs", {
      sort: "default",
      text: "holt song",
    });
    record(
      "songs text filter takes each word from any field (artist and title)",
      words.ok && words.expected.length > 0,
      words.summary,
    );
    await applyControls(page, {});

    // Playlists: folder layout under each sort and filter.
    await openSection(page, "playlists");
    await waitFor(
      page,
      "document.querySelector('.playlist-folder-heading')",
      15_000,
    );
    const playlistDefault = await expectView(page, "playlists", {
      sort: "default",
    });
    record(
      "playlists default: the Road Trip folder holds its two playlists and sorts first",
      playlistDefault.ok,
      playlistDefault.summary,
    );
    const playlistAsc = await expectView(page, "playlists", {
      sort: "title-asc",
    });
    record(
      "playlists title-asc: folders first at the root, sorted inside each level",
      playlistAsc.ok,
      playlistAsc.summary,
    );
    const playlistDesc = await expectView(page, "playlists", {
      sort: "title-desc",
    });
    record(
      "playlists title-desc: tied Sunday Drive playlists keep Apple order",
      playlistDesc.ok,
      playlistDesc.summary,
    );
    const playlistAdded = await expectView(page, "playlists", {
      sort: "added-desc",
    });
    record(
      "playlists added-desc: an undated playlist ends its level",
      playlistAdded.ok,
      playlistAdded.summary,
    );
    const playlistFavorites = await expectView(page, "playlists", {
      sort: "added-desc",
      favorites: true,
    });
    record(
      "playlists favorites hide unrated root playlists and keep the folder",
      playlistFavorites.ok,
      playlistFavorites.summary,
    );
    const playlistNoFolder = await expectView(page, "playlists", {
      sort: "default",
      text: "afterglow",
    });
    record(
      "playlists text filter hides a folder with no matching playlist",
      playlistNoFolder.ok &&
        playlistNoFolder.view.items.every((item) => item.kind !== "folder"),
      playlistNoFolder.summary,
    );
    const playlistFolder = await expectView(page, "playlists", {
      sort: "default",
      text: "bravo",
    });
    record(
      "playlists text filter keeps a folder whose playlist matches",
      playlistFolder.ok,
      playlistFolder.summary,
    );
    await applyControls(page, {});
    await checkRemembered(page, record);
    await checkFolders(page, record);

    // Auto-load after a page error: the request count stays bounded and the
    // status and Load more settle (reload with nothing saved, so the list loads
    // page by page; a saved full list is refreshed out of sight instead).
    await clearCachedSection(page, "albums");
    await reloadApp(page);
    await startFixture(page, { rejectPaths: ["offset=200"] });
    await page.evaluate(
      `localStorage.setItem(${q(STORAGE_KEY)}, JSON.stringify({ albums: { sort: "title-desc", favorites: false, content: "all" } })); return true;`,
    );
    await openSection(page, "albums");
    await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((r) => r.path.includes("offset=200"))`,
      15_000,
    );
    await sleep(2500);
    const attemptsEarly = await snapshot(page).then(
      ({ requests }) =>
        requests.filter((request) => request.path.includes("offset=200"))
          .length,
    );
    await sleep(2000);
    const errorView = await readView(page, "albums");
    const attemptsLate = await snapshot(page).then(
      ({ requests }) =>
        requests.filter((request) => request.path.includes("offset=200"))
          .length,
    );
    record(
      "auto-load after a failed page stops: bounded requests, no Load more, status settles",
      attemptsEarly >= 1 &&
        attemptsLate <= 3 &&
        attemptsLate === attemptsEarly &&
        !errorView.loadingAll &&
        !errorView.loadMore,
      {
        attemptsEarly,
        attemptsLate,
        loadingAll: errorView.loadingAll,
        loadMore: errorView.loadMore,
      },
    );

    // The third page holds this album, and it failed.
    await applyControls(page, {
      sort: "title-desc",
      text: "Library Album 250",
    });
    const partialNote = `document.querySelector("[data-library-retry]")?.parentElement.textContent.trim()`;
    await waitFor(page, partialNote, 8000);
    const partial = await readView(page, "albums");
    const partialText = await page.evaluate(`return ${partialNote} ?? null;`);
    await fixtureCall(page, "configure", [{ rejectPaths: [] }]);
    await page.evaluate(
      `document.querySelector("[data-library-retry]")?.click(); return true;`,
    );
    const whole = await waitFor(
      page,
      `document.querySelector(".library-result-count")?.textContent.trim() === "1 of 250" && !document.querySelector(".library-stale-note")`,
      15_000,
    );
    const retryFocus = await page.evaluate(
      "return document.activeElement?.tagName ?? null;",
    );
    record(
      "a filter over a partly loaded list says so and retries, not No matches",
      Boolean(partialText?.includes("not fully loaded")) &&
        !partial.noMatches &&
        whole &&
        retryFocus === "H1",
      {
        partialText,
        noMatches: partial.noMatches,
        whole,
        retryFocus,
      },
    );
    await applyControls(page, {});

    // Cyclic list cursor: a returned next that was already requested keeps
    // the items, stops paging, shows an error, and Refresh recovers.
    await clearCachedSection(page, "albums");
    await reloadApp(page);
    await startFixture(page, { repeatLibraryCursor: true });
    await page.evaluate(
      `localStorage.setItem(${q(STORAGE_KEY)}, JSON.stringify({ albums: { sort: "title-desc", favorites: false, content: "all" } })); return true;`,
    );
    const listRequests = async () =>
      (await snapshot(page)).requests.filter(
        (request) =>
          request.path.split("?")[0] === LIST_PATHS.albums &&
          !request.path.includes("ids=") &&
          request.query?.ids === undefined,
      ).length;
    await openSection(page, "albums");
    // A later page failed, so it is not worded as a failed refresh.
    const cycleNoteShown = await waitFor(
      page,
      `[...document.querySelectorAll(".library-stale-note")].some((node) => node.textContent.includes("Could not load more") && !node.textContent.includes("Refresh failed"))`,
      15_000,
    );
    const cycleSettled = await waitFor(
      page,
      `!document.querySelector("[data-library-loading-all]")`,
      10_000,
    );
    const cycleRequestsEarly = await listRequests();
    await sleep(1500);
    const cycleRequestsLate = await listRequests();
    const cycleView = await readView(page, "albums");
    const cycleCache = await page.evaluate(`
      const cached = await window.__TAURI_INTERNALS__.invoke(
        "library_cache_read_section",
        { scope: ${q(LIBRARY_CACHE_SCOPE)}, section: "albums" },
      );
      return {
        count: cached?.items?.length ?? 0,
        next: cached?.next ?? null,
      };`);
    record(
      "a cyclic list cursor stops requesting, keeps the items, and shows the error",
      cycleNoteShown &&
        cycleSettled &&
        cycleRequestsEarly >= 2 &&
        cycleRequestsEarly <= 4 &&
        cycleRequestsLate === cycleRequestsEarly &&
        cycleView.count === "200 of 200" &&
        cycleView.items.length > 0 &&
        cycleCache.count === 200 &&
        cycleCache.next === null,
      {
        cycleNoteShown,
        cycleSettled,
        cycleRequestsEarly,
        cycleRequestsLate,
        count: cycleView.count,
        rendered: cycleView.items.length,
        cycleCache,
      },
    );

    await fixtureCall(page, "configure", [{ repeatLibraryCursor: false }]);
    await page.evaluate(
      `document.querySelector('button[aria-label="Refresh library"]')?.click(); return true;`,
    );
    const cycleRecovered = await waitFor(
      page,
      `document.querySelector(".library-result-count")?.textContent.trim() === "250 of 250" && !document.querySelector(".library-stale-note")`,
      20_000,
    );
    const recoveredRequests = await listRequests();
    const recoveredView = await readView(page, "albums");
    record(
      "Refresh recovers from a cyclic list cursor once the fixture is normal",
      cycleRecovered &&
        recoveredRequests > cycleRequestsLate &&
        recoveredView.count === "250 of 250" &&
        recoveredView.items.length > 0,
      {
        cycleRecovered,
        before: cycleRequestsLate,
        after: recoveredRequests,
        count: recoveredView.count,
        rendered: recoveredView.items.length,
      },
    );

    await checkLoadMoreFocus(page, record);
    await checkVirtualFocus(page, record);
    await checkSongRowKeys(page, record);
    await checkSongReveal(page, record);
    await checkPlayLibrarySongs(page, record);
    await checkCuratorSingleRequest(page, record);
    await checkFavoritesFullList(page, record);

    // Persistence: choices survive a reload and stay per section.
    await reloadApp(page);
    await startFixture(page);
    await openSection(page, "albums");
    await expectView(page, "albums", { sort: "title-desc", favorites: true });
    await openSection(page, "songs");
    await waitFor(
      page,
      "document.querySelector('.library-track-list [data-context-id]')",
      15_000,
    );
    await applyControls(page, { sort: "added-desc" });
    await openSection(page, "playlists");
    await waitFor(page, "document.querySelector('.playlist-tree')", 15_000);
    await applyControls(page, { sort: "title-desc" });
    await openSection(page, "albums");
    await waitFor(page, "document.querySelector('[data-context-id]')", 15_000);
    await sleep(500);
    const stored = JSON.parse((await readStorage(page)) ?? "null") ?? {};
    record(
      "choices are stored per section in arlet.library.view.v1",
      stored.albums?.sort === "title-desc" &&
        Boolean(stored.albums?.favorites) &&
        stored.songs?.sort === "added-desc" &&
        stored.playlists?.sort === "title-desc" &&
        !stored.songs?.favorites,
      stored,
    );

    await reloadApp(page);
    await startFixture(page);
    await openSection(page, "albums");
    const restoredAlbums = await waitFor(
      page,
      `(() => {
        const sort = document.querySelector('select[data-library-sort]')?.value;
        const pressed = document.querySelector('button[data-library-favorites]')?.getAttribute('aria-pressed');
        return sort === 'title-desc' && pressed === 'true' && document.querySelector('.library-result-count')?.textContent.trim() === '2 of 250';
      })()`,
      15_000,
    );
    record(
      "albums choice (Z-A and favorites) is restored after reload",
      restoredAlbums,
      await readView(page, "albums").then((view) => view.count),
    );

    await openSection(page, "songs");
    await waitFor(
      page,
      "document.querySelector('.library-track-list [data-context-id]')",
      15_000,
    );
    // Read before any control is applied, so this is the restored state.
    const songsRestored = await readView(page, "songs");
    record(
      "songs keep their own choice after reload and do not take albums' favorites",
      songsRestored.sort === "added-desc" &&
        songsRestored.favorites === "false" &&
        songsRestored.content === "all",
      {
        sort: songsRestored.sort,
        favorites: songsRestored.favorites,
        content: songsRestored.content,
      },
    );

    // Apple sends no added date for these songs.
    await clearCachedSection(page, "songs");
    await reloadApp(page);
    await startFixture(page);
    await page.evaluate(`
      const api = window.MusicKit.getInstance().api;
      const real = api.music;
      api.music = async (path, query, options) => {
        const response = await real.call(api, path, query, options);
        const data = response?.data?.data;
        if (!data || String(path).split("?")[0] !== "/v1/me/library/songs") {
          return response;
        }
        return {
          ...response,
          data: {
            ...response.data,
            data: data.map((item) => {
              const { dateAdded, ...attributes } = item.attributes ?? {};
              return { ...item, attributes };
            }),
          },
        };
      };
      return true;`);
    await openSection(page, "songs");
    await waitFor(
      page,
      "document.querySelector('.library-track-list [data-context-id]')",
      15_000,
    );
    await sleep(500);
    const undated = await page.evaluate(`
      const select = document.querySelector("select[data-library-sort]");
      return {
        options: [...(select?.options ?? [])].map((option) => option.value),
        value: select?.value ?? null,
      };`);
    const kept = JSON.parse((await readStorage(page)) ?? "null")?.songs?.sort;
    record(
      "songs without an added date offer no added sorts and keep the saved one",
      sameList(undated.options, ["default", "title-asc", "title-desc"]) &&
        undated.value === "default" &&
        kept === "added-desc",
      { ...undated, kept },
    );
    await clearCachedSection(page, "songs");
    await reloadApp(page);
    await startFixture(page);

    for (const hash of ["#/library/recent", "#/library/history"]) {
      await page.evaluate(`location.hash = ${q(hash)}; return true;`);
      await waitFor(
        page,
        "document.querySelector('.library-heading h1')",
        15_000,
      );
      const hasToolbar = await page.evaluate(
        "return Boolean(document.querySelector('.library-toolbar'));",
      );
      record(
        `${hash.replace("#/library/", "")} has no library toolbar`,
        !hasToolbar,
        { hasToolbar },
      );
    }

    // Detail refresh indicator: a revisit shows saved tracks while the delayed
    // refresh runs; the first track row must not move when the indicator goes.
    const firstRowTop = `(document.querySelector('.library-track-list [data-context-id]')?.getBoundingClientRect().top ?? null)`;
    await page.evaluate(
      `location.hash = "#/playlist/playlist-1"; return true;`,
    );
    await waitFor(
      page,
      "document.querySelector('.library-track-list [data-context-id]')",
      15_000,
    );
    await sleep(300);
    await page.evaluate(`location.hash = "#/library/playlists"; return true;`);
    await sleep(200);
    await fixtureCall(page, "configure", [
      { delayPaths: ["playlist-1/tracks"], delayMs: 1500 },
    ]);
    await page.evaluate(
      `location.hash = "#/playlist/playlist-1"; return true;`,
    );
    const rowsCached = await waitFor(
      page,
      "document.querySelector('.library-track-list [data-context-id]')",
      5_000,
    );
    const indicatorShown = await waitFor(
      page,
      "document.querySelector('.library-detail-refresh-status[role=\"status\"]')",
      4_000,
    );
    const topWhileUpdating = await page.evaluate(`return ${firstRowTop};`);
    const indicatorCleared = await waitFor(
      page,
      "!document.querySelector('.library-detail-refresh-status')",
      10_000,
    );
    const topAfterUpdate = await page.evaluate(`return ${firstRowTop};`);
    await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);

    let actionRows;
    try {
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: 1000,
        height: 700,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await waitFor(page, "window.innerWidth === 1000", 3000);
      await sleep(300);
      actionRows = await page.evaluate(`
        const buttons = [...document.querySelectorAll(".library-detail-actions button")];
        return {
          count: buttons.length,
          centers: [...new Set(buttons.map((button) => {
            const box = button.getBoundingClientRect();
            return Math.round(box.top + box.height / 2);
          }))],
        };`);
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride", {});
    }
    record(
      "a playlist's actions, Refresh included, fit one row at 1000 px",
      actionRows.count >= 5 && actionRows.centers.length === 1,
      actionRows,
    );
    record(
      "detail refresh indicator leaves the track list in place",
      rowsCached &&
        indicatorShown &&
        indicatorCleared &&
        typeof topWhileUpdating === "number" &&
        topWhileUpdating === topAfterUpdate,
      {
        rowsCached,
        indicatorShown,
        indicatorCleared,
        topWhileUpdating,
        topAfterUpdate,
      },
    );

    await checkSavedCopyAtStart(page, record);
  } finally {
    await page.evaluate(
      `localStorage.removeItem(${q(STORAGE_KEY)}); return true;`,
    );
    await fixtureCall(page, "reset");
    fs.writeFileSync(
      path.join(artifactDir, "library-view-results.json"),
      `${JSON.stringify(
        {
          checks: results.map(({ name, passed }) => ({ name, passed })),
          observed: Object.fromEntries(
            results.map(({ name, details }) => [name, details]),
          ),
        },
        null,
        2,
      )}\n`,
    );
    // The 250 albums and 120 songs above would otherwise stay in the native
    // library cache and the in-memory store, and the next scenario (performance)
    // would start from them. Clear the cache, then reload for a fresh store.
    await clearCache(page);
    await reloadApp(page);
  }
}
