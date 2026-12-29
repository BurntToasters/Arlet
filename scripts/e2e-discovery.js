/* Apple Music discovery checks against the discovery fixture ids in
 * scripts/e2e-music-fixture.js. Each check names its failure mode in
 * docs/TESTING.md ("Apple Music discovery features"). Browser code runs as
 * strings inside the page, as in the other native scenarios. External sign-out
 * runs last and is restored through the app's sign-in flow in `finally`. */

import fs from "node:fs";
import path from "node:path";
import {
  fixtureCall,
  sleep,
  waitFor,
  leaveNoParkedQueue,
} from "./e2e-helpers.js";
import {
  clickSignOut,
  confirmSignOut,
  reloadHeld,
  reloadWithFixtureOptions,
} from "./e2e-account-session.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const ARTIST_PATH = "/v1/catalog/us/artists/artist-views";
const ARTIST_HASH = "#/artist/artist-views?source=catalog";
const ARTIST_VIEWS = [
  "compilation-albums",
  "featured-playlists",
  "full-albums",
  "latest-release",
  "live-albums",
  "appears-on-albums",
  "similar-artists",
  "singles",
  "top-songs",
];
const SEARCH_INPUT = '.search-form input[role="combobox"]';
const SUGGESTION_OPTIONS = '#search-suggestions-list [role="option"]';
const SUGGESTION_POPUP = ".search-suggestions";
const RECENT_KEY = "arlet.search.recent";
const SEARCH_PANEL = `document.querySelector("#search-source-panel")`;
const SEARCH_IDLE = `${SEARCH_PANEL}?.getAttribute("aria-busy") !== "true"`;
const SEEK = 'input[aria-label="Playback position"]';
const VOLUME = 'input[aria-label="Volume"]';
const LIVE_TEXT = ".player-track-links .live-metadata-text";
const POP_STATION_URL =
  "https://music.apple.com/us/station/pop-station-one/ra.genre-pop-1";
const BROWSE_SONGS = 'section[aria-labelledby="browse-songs-heading"]';
// A curator header blooms behind its cover; its copy must stay inside the box.
const CURATOR_HERO = `const hero = document.querySelector("header.library-detail-hero.curator-header"); const image = hero?.querySelector("img.detail-hero-backdrop"); const box = hero?.getBoundingClientRect(); const copy = hero?.querySelector(".library-detail-copy")?.getBoundingClientRect(); return { present: Boolean(image), classed: hero?.classList.contains("has-hero-backdrop") ?? null, alt: image?.getAttribute("alt") ?? null, hidden: image?.getAttribute("aria-hidden") ?? null, src: image?.getAttribute("src") ?? null, artistImages: document.querySelectorAll("img.artist-hero-backdrop, img.artist-hero-banner").length, copyInside: Boolean(box && copy) ? copy.right <= box.right + 1 : null, pageOverflowX: document.documentElement.scrollWidth - window.innerWidth };`;

const q = (value) => JSON.stringify(value);
const at = (hash) => `location.hash === ${q(hash)}`;
const heroIs = (title) =>
  `document.querySelector("section.library-detail-hero h1")?.textContent?.trim() === ${q(title)}`;
const sectionFor = (title) =>
  `[...document.querySelectorAll("section")].find((node) => node.querySelector("h2")?.textContent?.trim() === ${q(title)})`;
const pathOnly = (item) => String(item.path).split("?")[0];
const pathsOf = (items) => items.map((item) => item.path);
const snapshot = (page) => fixtureCall(page, "snapshot");
const requestCount = async (page) => (await snapshot(page)).requests.length;
const sinceOf = (snap, index) => snap.requests.slice(index);
const sameList = (left, right) =>
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

/** Runs one group; a throw becomes one failed check instead of a lost run. */
async function group(check, name, body) {
  try {
    await body();
  } catch (error) {
    check(`${name} completes`, false, String(error?.message ?? error));
  }
}

/** Visible text of every node a selector matches, in document order. */
const textOf = (page, selector) =>
  page.evaluate(
    `return [...document.querySelectorAll(${q(selector)})].map((node) => node.textContent.trim());`,
  );

async function openHash(page, hash, ready, timeoutMs = 12_000) {
  await page.evaluate(`location.hash = ${q(hash)}; return true;`);
  return waitFor(page, ready, timeoutMs);
}

async function home(page) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await sleep(300);
}

/** Opens an empty Search so held results are forgotten, then returns Home. */
async function emptySearch(page) {
  const cleared = await openHash(
    page,
    "#/search",
    `document.querySelector(${q(SEARCH_INPUT)})?.value === "" && !document.querySelector(".search-groups") && ${SEARCH_IDLE}`,
    10_000,
  );
  await home(page);
  return cleared;
}

/** Replaces the field's text: the selection is typed over, as a user would. */
async function typeInto(page, selector, text) {
  await page.evaluate(
    `const input = document.querySelector(${q(selector)}); if (!input) return false; input.focus(); input.select(); return true;`,
  );
  await page.send("Input.insertText", { text });
}

async function pressKey(page, key, code, keyCode, text) {
  const common = { key, code, windowsVirtualKeyCode: keyCode };
  await page.send("Input.dispatchKeyEvent", {
    type: text ? "keyDown" : "rawKeyDown",
    text,
    ...common,
  });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
}

async function setSelect(page, selector, value) {
  return page.evaluate(
    `const select = document.querySelector(${q(selector)}); if (!select) return null; select.value = ${q(value)}; select.dispatchEvent(new Event("change", { bubbles: true })); return select.value;`,
  );
}

/** Clicks the first button whose text matches, and reports whether it did. */
const clickByText = (page, selector, text) =>
  page.evaluate(
    `const node = [...document.querySelectorAll(${q(selector)})].find((item) => item.textContent.trim() === ${q(text)}); if (!node) return false; node.click(); return true;`,
  );

/** Clicks "Load more" until it is gone or the rows stop growing. */
async function loadAll(page, moreSelector, rowSelector, maxRounds = 6) {
  for (let round = 0; round < maxRounds; round += 1) {
    const before = await page.evaluate(
      `return document.querySelectorAll(${q(rowSelector)}).length;`,
    );
    const clicked = await page.evaluate(
      `const button = document.querySelector(${q(moreSelector)}); if (!button) return false; button.click(); return true;`,
    );
    if (!clicked) break;
    await waitFor(
      page,
      `document.querySelectorAll(${q(rowSelector)}).length > ${before} || !document.querySelector(${q(moreSelector)})`,
      8000,
    );
  }
}

/** Saved volume in settings.json, polled until it matches or time runs out. */
async function waitForSavedVolume(file, expected, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = JSON.parse(fs.readFileSync(file, "utf8")).volume;
      if (typeof last === "number" && Math.abs(last - expected) < 0.01) {
        return { saved: true, last };
      }
    } catch {
      // The file is written by the app; a missing or partial read is retried.
    }
    await sleep(100);
  }
  return { saved: false, last };
}

/** Puts the player and saved setting back at the volume every scenario starts with. */
async function restoreVolume(page, dataDir) {
  await fixtureCall(page, "emitPlaybackVolume", [1]);
  await waitFor(page, `${FIXTURE}.snapshot().volume === 1`, 4000);
  await waitForSavedVolume(path.join(dataDir, "settings.json"), 1, 5000);
}

async function artistPage(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const ready = await openHash(
    page,
    ARTIST_HASH,
    `${heroIs("Discovery Artist")} && document.querySelectorAll(".artist-albums .library-card").length >= 30`,
    20_000,
  );
  const snap = await snapshot(page);
  const artistRequests = snap.requests.filter(
    (item) => pathOnly(item) === ARTIST_PATH,
  );
  const views = String(artistRequests[0]?.query?.views ?? "")
    .split(",")
    .sort();
  const extend = String(artistRequests[0]?.query?.extend ?? "")
    .split(",")
    .sort();
  const refetched = snap.requests.filter(
    (item) =>
      pathOnly(item).endsWith("/albums") ||
      item.path.startsWith(`${ARTIST_PATH}/view/top-songs`),
  );
  check(
    "artist page makes one artist request when views succeed",
    ready &&
      artistRequests.length === 1 &&
      sameList(views, [...ARTIST_VIEWS].sort()) &&
      sameList(extend, ["editorialArtwork", "editorialNotes"]) &&
      refetched.length === 0,
    {
      ready,
      artistRequests: artistRequests.length,
      views,
      extend,
      refetched: pathsOf(refetched),
      paths: pathsOf(snap.requests),
    },
  );

  const names = await textOf(page, ".artist-albums .library-card-copy strong");
  const albumPages = snap.requests.filter((item) =>
    item.path.includes("/view/full-albums"),
  );
  check(
    "artist albums fill from the views with one next page and no duplicates",
    names.length === 30 &&
      new Set(names).size === 30 &&
      albumPages.length === 1 &&
      albumPages[0].path.includes("offset=25"),
    {
      albums: names.length,
      unique: new Set(names).size,
      pages: pathsOf(albumPages),
    },
  );

  const topSongs = await textOf(
    page,
    ".artist-top-songs .library-row-copy strong",
  );
  check(
    "artist top songs show the five inline songs, each once",
    topSongs.length === 5 && new Set(topSongs).size === 5,
    { topSongs },
  );

  const bio = await page.evaluate(`
    const notes = document.querySelector(".artist-bio .library-detail-notes");
    return {
      present: Boolean(notes),
      text: notes?.textContent ?? "",
      markupElements: notes ? notes.querySelectorAll("b, a, i, script").length : -1,
      scripts: document.querySelectorAll(".artist-bio script").length,
      scriptFlag: window.__ARLET_DISCOVERY_XSS__ === true,
    };
  `);
  check(
    "artist bio shows its markup as text and runs no script",
    bio.present &&
      bio.text.includes("markup") &&
      bio.markupElements === 0 &&
      bio.scripts === 0 &&
      !bio.scriptFlag,
    bio,
  );

  const banner = await page.evaluate(`
    const image = document.querySelector("img.artist-hero-banner, img.artist-hero-backdrop");
    return { className: image?.className ?? null, src: image?.getAttribute("src") ?? null };
  `);
  check(
    "artist banner comes from the editorial artwork",
    String(banner.src ?? "").includes("artist-views"),
    banner,
  );
  const detailBloom = await page.evaluate(
    `return document.querySelectorAll("img.detail-hero-backdrop").length;`,
  );
  check(
    "an artist header keeps its own banner selectors and no detail bloom",
    detailBloom === 0,
    { detailBloom },
  );
}

async function artistFallback(page, check) {
  // Leave the views artist first, so its detail is read again with the
  // rejection in place rather than reused from memory.
  await fixtureCall(page, "reset");
  await home(page);
  await openHash(
    page,
    "#/artist/artist-views-sparse?source=catalog",
    heroIs("Sparse Discovery Artist"),
    20_000,
  );
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [{ rejectQueryKeys: ["views"] }]);
  try {
    const ready = await openHash(
      page,
      ARTIST_HASH,
      `${heroIs("Discovery Artist")} && document.querySelectorAll(".artist-albums .library-card").length >= 30 && document.querySelectorAll(".artist-top-songs .library-row-copy").length >= 5`,
      20_000,
    );
    // Each request must finish before the snapshot: the rejected views read,
    // the plain artist read, the albums page and the top-songs read.
    const settled = await waitFor(
      page,
      `(() => {
        const requests = window.__ARLET_E2E_MUSIC__.snapshot().requests;
        const done = (match) =>
          requests.some((item) => match(item) && (item.completedAt || item.error));
        const pathOf = (item) => item.path.split("?")[0];
        return (
          done((item) => item.error && item.query?.views !== undefined) &&
          done((item) => pathOf(item) === "/v1/catalog/us/artists/artist-views" && item.query?.views === undefined) &&
          done((item) => pathOf(item).endsWith("/artist-views/albums")) &&
          done((item) => pathOf(item).endsWith("/view/top-songs"))
        );
      })()`,
      20_000,
    );
    const snap = await snapshot(page);
    const rejected = snap.requests.filter(
      (item) => item.error && item.query?.views !== undefined,
    );
    const plain = snap.requests.filter(
      (item) =>
        pathOnly(item) === ARTIST_PATH &&
        item.query?.views === undefined &&
        item.completedAt,
    );
    check(
      "artist page falls back to its separate requests when views fail",
      ready &&
        settled &&
        rejected.length >= 1 &&
        plain.length >= 1 &&
        snap.requests.some(
          (item) => pathOnly(item) === `${ARTIST_PATH}/albums`,
        ) &&
        snap.requests.some((item) =>
          item.path.startsWith(`${ARTIST_PATH}/view/top-songs`),
        ),
      {
        ready,
        settled,
        rejected: rejected.length,
        plain: plain.length,
        paths: pathsOf(snap.requests),
      },
    );
  } finally {
    await fixtureCall(page, "configure", [{ rejectQueryKeys: [] }]);
  }
}

async function sparseArtist(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  // artistFallback visited this artist just before, so its hero can paint
  // from memory before any request goes out. Wait for a request that this
  // visit sent and finished, so the shelves are read from a fresh response.
  const ready = await openHash(
    page,
    "#/artist/artist-views-sparse?source=catalog",
    `${heroIs("Sparse Discovery Artist")} && document.querySelectorAll(".artist-albums .library-card").length >= 2`,
    20_000,
  );
  const fresh = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/artists/artist-views-sparse" && item.completedAt)`,
    20_000,
  );
  const shelves = await page.evaluate(`
    return ["#artist-latest", "#artist-live", "#artist-singles", "#artist-compilations", "#artist-appears-on", "#artist-essentials", "#artist-similar"]
      .map((id) => [id, Boolean(document.querySelector(id))]);
  `);
  const bio = await page.evaluate(
    `return Boolean(document.querySelector(".artist-bio"));`,
  );
  const banner = await page.evaluate(
    `return Boolean(document.querySelector("img.artist-hero-banner"));`,
  );
  const snap = await snapshot(page);
  const requested = snap.requests.find(
    (item) => pathOnly(item) === "/v1/catalog/us/artists/artist-views-sparse",
  );
  check(
    "sparse artist hides the shelves Apple left out, along with its bio and banner",
    ready &&
      fresh &&
      shelves.every(([, present]) => present === false) &&
      bio === false &&
      banner === false &&
      requested?.query?.views?.includes("live-albums") === true,
    { ready, fresh, shelves, bio, banner, views: requested?.query?.views },
  );
}

async function libraryArtist(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const ready = await openHash(
    page,
    "#/artist/library-artist-views",
    `${heroIs("Discovery Artist")} && document.querySelectorAll(".artist-albums .library-card").length >= 30`,
    20_000,
  );
  const snap = await snapshot(page);
  const library = snap.requests.filter(
    (item) => pathOnly(item) === "/v1/me/library/artists/library-artist-views",
  );
  const catalog = snap.requests.filter(
    (item) => pathOnly(item) === ARTIST_PATH,
  );
  check(
    "library artist reads its catalog twin, then the catalog views",
    ready &&
      library.some((item) => item.query?.include === "catalog") &&
      catalog.length === 1 &&
      String(catalog[0].query?.views ?? "").includes("full-albums"),
    { ready, library: pathsOf(library), catalog: pathsOf(catalog) },
  );
  await libraryArtistViewsFail(page, check);
  await artistAlbumPageFails(page, check);
}

const ALBUM_CARDS = ".artist-albums .library-card";
const albumTitles = (page) =>
  page.evaluate(
    `return [...document.querySelectorAll(${q(`${ALBUM_CARDS} .library-card-copy strong`)})].map((node) => node.textContent.trim());`,
  );

// Views rejected: the albums come from the catalog artist, never from the
// library relationship (404 here, as on a real account) or the name fallback.
async function libraryArtistViewsFail(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  await fixtureCall(page, "configure", [{ rejectQueryKeys: ["views"] }]);
  try {
    const ready = await openHash(
      page,
      "#/artist/library-artist-views",
      `${heroIs("Discovery Artist")} && document.querySelectorAll(${q(ALBUM_CARDS)}).length >= 30`,
      20_000,
    );
    // An earlier visit may have cached 30 albums: wait for this load's own
    // catalog albums read, then for the page to settle on its result.
    const settled = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((item) => item.path.split("?")[0] === ${q(`${ARTIST_PATH}/albums`)} && item.completedAt)`,
      20_000,
    );
    const thirty = await waitFor(
      page,
      `document.querySelectorAll(${q(ALBUM_CARDS)}).length === 30`,
      5_000,
    );
    const count = await page.evaluate(
      `return document.querySelectorAll(${q(ALBUM_CARDS)}).length;`,
    );
    const snap = await snapshot(page);
    const catalogAlbums = snap.requests.filter(
      (item) => pathOnly(item) === `${ARTIST_PATH}/albums`,
    );
    check(
      "library artist lists its catalog albums when the views fail",
      ready && settled && thirty && count === 30 && catalogAlbums.length >= 1,
      {
        ready,
        settled,
        count,
        catalogAlbums: pathsOf(catalogAlbums),
        titles: (await albumTitles(page)).slice(0, 5),
      },
    );
  } finally {
    await fixtureCall(page, "reset");
  }
}

// The second full-albums page fails on a refresh: the saved 30 stay.
async function artistAlbumPageFails(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const thirty = `document.querySelectorAll(${q(ALBUM_CARDS)}).length === 30`;
  try {
    const ready = await openHash(
      page,
      "#/artist/library-artist-views",
      `${heroIs("Discovery Artist")} && ${thirty}`,
      20_000,
    );
    // Its own read is over, so the refresh below is the one that fails.
    await sleep(1500);
    await fixtureCall(page, "configure", [
      { rejectPaths: ["/view/full-albums?offset=25"] },
    ]);
    await page.evaluate(
      `document.querySelector('button[aria-label="Refresh this page"]')?.click(); return true;`,
    );
    const settled = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().requests.some((item) => item.path.includes("/view/full-albums?offset=25") && item.error)`,
      20_000,
    );
    await sleep(1500);
    const count = await page.evaluate(
      `return document.querySelectorAll(${q(ALBUM_CARDS)}).length;`,
    );
    check(
      "artist page keeps its saved albums when a later album page fails",
      ready && settled && count === 30,
      { ready, settled, count, titles: (await albumTitles(page)).slice(0, 5) },
    );
  } finally {
    await fixtureCall(page, "reset");
  }
}

async function albumShelves(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const ready = await openHash(
    page,
    "#/album/album-discover?source=catalog",
    `${at("#/album/album-discover?source=catalog")} && ${heroIs("Fixture Discovery Album")} && Boolean(document.getElementById("album-related"))`,
    20_000,
  );
  const rows = await textOf(page, "button.library-track-row");
  const shelves = await page.evaluate(`
    return ["album-other-versions", "album-related", "album-more-by"]
      .map((id) => [id, Boolean(document.getElementById(id))]);
  `);
  check(
    "album shelves keep all four tracks and hide the empty more-by-artist shelf",
    ready &&
      rows.length === 4 &&
      rows.every((text) => text.includes("Discovery Album Track")) &&
      shelves[0][1] === true &&
      shelves[1][1] === true &&
      shelves[2][1] === false,
    { ready, rows, shelves },
  );

  await fixtureCall(page, "reset");
  await home(page);
  const libraryReady = await openHash(
    page,
    "#/album/library-album-discover",
    `${at("#/album/library-album-discover")} && Boolean(document.getElementById("album-other-versions"))`,
    20_000,
  );
  const libraryRows = await textOf(page, "button.library-track-row");
  const snap = await snapshot(page);
  const catalogViews = snap.requests.find(
    (item) =>
      pathOnly(item) === "/v1/catalog/us/albums/album-discover" &&
      item.query?.views !== undefined,
  );
  check(
    "a library album keeps its tracks and loads the catalog album views",
    libraryReady && libraryRows.length === 4 && Boolean(catalogViews),
    {
      libraryReady,
      rows: libraryRows.length,
      views: catalogViews?.query?.views ?? null,
    },
  );
}

async function searchSuggestions(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const iconUrl = await page.evaluate(
    `return document.querySelector("img.brand-mark")?.src ?? null;`,
  );
  const artworkTemplate = iconUrl ? `${iconUrl}?artwork={id}` : "";
  await fixtureCall(page, "configure", [{ artworkTemplate }]);
  const ready = await openHash(
    page,
    "#/search",
    `Boolean(document.querySelector(${q(SEARCH_INPUT)}))`,
  );

  const sinceOne = await requestCount(page);
  await typeInto(page, SEARCH_INPUT, "p");
  await sleep(700);
  const oneChar = sinceOf(await snapshot(page), sinceOne).filter((item) =>
    pathOnly(item).endsWith("/search/suggestions"),
  );
  check(
    "a one-character term sends no suggestion request",
    ready && oneChar.length === 0,
    { suggestions: pathsOf(oneChar) },
  );

  await typeInto(page, SEARCH_INPUT, "pol");
  const shown = await waitFor(
    page,
    `document.querySelectorAll(${q(SUGGESTION_OPTIONS)}).length >= 3`,
    6000,
  );
  const thumbnailLoaded = await waitFor(
    page,
    `(() => {
      const row = [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})]
        .find((node) => node.querySelector(".search-suggestion-copy > span")?.textContent === "Polish Fixture Album");
      const image = row?.querySelector(".search-suggestion-art img");
      return Boolean(image?.complete && image.naturalWidth > 0);
    })()`,
    8000,
  );
  const labels = await textOf(page, SUGGESTION_OPTIONS);
  const suggestionArt = await page.evaluate(`
    return [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})].map((node) => {
      const art = node.querySelector(".search-suggestion-art");
      const image = art?.querySelector("img");
      return {
        label: node.querySelector(".search-suggestion-copy > span")?.textContent ?? null,
        detail: node.querySelector(".search-suggestion-copy > small")?.textContent ?? null,
        art: Boolean(art),
        alt: image?.getAttribute("alt") ?? null,
        src: image?.getAttribute("src") ?? null,
        loaded: Boolean(image?.complete && image.naturalWidth > 0),
        naturalWidth: image?.naturalWidth ?? 0,
      };
    });
  `);
  const mediaRow = suggestionArt.find(
    (row) => row.label === "Polish Fixture Album",
  );
  const termRows = suggestionArt.filter((row) =>
    ["Polish Fixture", "Polka"].includes(row.label),
  );
  check(
    "media suggestions load deterministic decorative art; term suggestions stay text-only",
    Boolean(iconUrl) &&
      shown &&
      thumbnailLoaded &&
      mediaRow?.art === true &&
      mediaRow.alt === "" &&
      mediaRow.src === `${iconUrl}?artwork=album-polish` &&
      mediaRow.loaded === true &&
      mediaRow.naturalWidth > 0 &&
      mediaRow.detail === "Album · Fixture Artist" &&
      termRows.length === 2 &&
      termRows.every((row) => row.art === false),
    { iconUrl, shown, thumbnailLoaded, suggestionArt },
  );
  const dispatchedError = await page.evaluate(`
    const row = [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})]
      .find((node) => node.querySelector(".search-suggestion-copy > span")?.textContent === "Polish Fixture Album");
    const image = row?.querySelector(".search-suggestion-art img");
    if (!image) return false;
    image.dispatchEvent(new Event("error"));
    return true;
  `);
  const fallbackShown = await waitFor(
    page,
    `(() => {
      const row = [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})]
        .find((node) => node.querySelector(".search-suggestion-copy > span")?.textContent === "Polish Fixture Album");
      const art = row?.querySelector(".search-suggestion-art");
      return art?.getAttribute("aria-hidden") === "true" &&
        art.querySelector("img") === null &&
        art.querySelector("span[aria-hidden='true']")?.textContent?.trim() === "PF";
    })()`,
    3000,
  );
  const fallback = await page.evaluate(`
    const row = [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})]
      .find((node) => node.querySelector(".search-suggestion-copy > span")?.textContent === "Polish Fixture Album");
    const art = row?.querySelector(".search-suggestion-art");
    return {
      role: art?.getAttribute("role") ?? null,
      hidden: art?.getAttribute("aria-hidden") ?? null,
      hasImage: Boolean(art?.querySelector("img")),
      initials: art?.querySelector("span[aria-hidden='true']")?.textContent?.trim() ?? null,
    };
  `);
  check(
    "a failed decorative suggestion cover falls back to initials",
    dispatchedError &&
      fallbackShown &&
      fallback.role === null &&
      fallback.hidden === "true" &&
      fallback.hasImage === false &&
      fallback.initials === "PF",
    { dispatchedError, fallbackShown, fallback },
  );
  const openBefore = await page.evaluate(
    `return !document.querySelector(${q(SUGGESTION_POPUP)})?.hidden;`,
  );
  await pressKey(page, "Escape", "Escape", 27);
  const closed = await waitFor(
    page,
    `document.querySelector(${q(SUGGESTION_POPUP)})?.hidden === true`,
    3000,
  );
  check(
    "suggestions list terms and a top result, and Escape closes them",
    shown &&
      labels.some((label) => label.includes("Polish Fixture")) &&
      labels.some((label) => label.includes("Polka")) &&
      openBefore &&
      closed,
    { shown, labels, openBefore, closed },
  );

  await typeInto(page, SEARCH_INPUT, "pol");
  const reopened = await waitFor(
    page,
    `document.querySelectorAll(${q(SUGGESTION_OPTIONS)}).length >= 3 && document.querySelector(${q(SUGGESTION_POPUP)})?.hidden === false`,
    6000,
  );
  const expandedBefore = await page.evaluate(
    `return document.querySelector(${q(SEARCH_INPUT)})?.getAttribute("aria-expanded") === "true";`,
  );
  const focusStops = [];
  for (let step = 0; step < 2; step += 1) {
    await pressKey(page, "Tab", "Tab", 9);
    focusStops.push(
      await page.evaluate(`
        const active = document.activeElement;
        return {
          insideList: Boolean(active?.closest?.(".search-suggestions")),
          tag: active?.tagName ?? null,
          className: typeof active?.className === "string" ? active.className : null,
          label: active?.getAttribute?.("aria-label") ?? active?.textContent?.trim() ?? null,
        };
      `),
    );
  }
  check(
    "Tab leaves the suggestion list instead of holding focus",
    reopened &&
      expandedBefore &&
      focusStops.length === 2 &&
      focusStops.every(
        (stop) => stop.insideList === false && stop.tag === "BUTTON",
      ) &&
      focusStops[0].className?.split(/\s+/u).includes("clear-search") ===
        true &&
      focusStops[1].className?.split(/\s+/u).includes("search-submit") === true,
    { reopened, expandedBefore, focusStops },
  );
  await typeInto(page, SEARCH_INPUT, "zz");
  const noneAnnounced = await waitFor(
    page,
    `document.querySelector("[data-search-suggestion-status]")?.textContent === "No suggestions"`,
    5000,
  );
  const noneText = await page.evaluate(
    `return document.querySelector("[data-search-suggestion-status]")?.textContent ?? null;`,
  );
  check(
    "the suggestion status says when none match",
    noneAnnounced && noneText === "No suggestions",
    { noneAnnounced, noneText },
  );
}

async function searchSuggestionOrder(page, check) {
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [{ delayTerms: { pol: 1200 } }]);
  try {
    await home(page);
    await openHash(
      page,
      "#/search",
      `Boolean(document.querySelector(${q(SEARCH_INPUT)}))`,
    );
    await typeInto(page, SEARCH_INPUT, "pol");
    const polStarted = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0].endsWith("/search/suggestions") && item.query?.term === "pol")`,
      6000,
    );
    await typeInto(page, SEARCH_INPUT, "fix");
    const newer = await waitFor(
      page,
      `[...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})].some((node) => node.textContent.includes("Fixture Discovery"))`,
      6000,
    );
    // The slow "pol" reply lands after 1200 ms; wait past it before judging.
    await sleep(1600);
    const after = await textOf(page, SUGGESTION_OPTIONS);
    const input = await page.evaluate(
      `return document.querySelector(${q(SEARCH_INPUT)})?.value ?? null;`,
    );
    check(
      "a late suggestion reply never replaces a newer one",
      polStarted &&
        newer &&
        input === "fix" &&
        after.some((label) => label.includes("Fixture Discovery")) &&
        !after.some(
          (label) => label.includes("Polka") || label.includes("Polish"),
        ),
      { polStarted, newer, input, after },
    );
  } finally {
    await fixtureCall(page, "configure", [{ delayTerms: {} }]);
  }
}

async function searchSuggestionPick(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  await openHash(
    page,
    "#/search",
    `Boolean(document.querySelector(${q(SEARCH_INPUT)}))`,
  );
  await typeInto(page, SEARCH_INPUT, "pol");
  await waitFor(
    page,
    `document.querySelectorAll(${q(SUGGESTION_OPTIONS)}).length >= 3`,
    6000,
  );
  const since = await requestCount(page);
  await pressKey(page, "ArrowDown", "ArrowDown", 40);
  await pressKey(page, "Enter", "Enter", 13, "\r");
  const searched = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "polish fixture")`,
    8000,
  );
  const requests = sinceOf(await snapshot(page), since);
  check("picking a suggested term runs that search", searched, {
    searches: requests
      .filter((item) => pathOnly(item) === "/v1/catalog/us/search")
      .map((item) => item.query?.term ?? null),
  });
}

/**
 * A media suggestion that is a song. Failure modes: the pick leaves the popup
 * open over the results; a song that cannot play is clickable or does nothing
 * silently; the pick does not save the searched term as a recent search.
 */
async function searchSongSuggestionPick(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  await openHash(
    page,
    "#/search",
    `Boolean(document.querySelector(${q(SEARCH_INPUT)})) && !document.querySelector(".search-groups") && ${SEARCH_IDLE}`,
  );
  try {
    await patchMusic(
      page,
      `if (String(path).endsWith("/search/suggestions") && query?.term === "pol") {
        const data = JSON.parse(JSON.stringify(response.data));
        const song = (id, name, playable) => ({
          id,
          type: "songs",
          attributes: {
            name,
            artistName: "Fixture Artist",
            albumName: "Fixture Album",
            durationInMillis: 180000,
            playable,
            playParams: { id, kind: "song", catalogId: id },
          },
        });
        data.results.suggestions = [
          { kind: "terms", searchTerm: "polish fixture", displayTerm: "Polish Fixture" },
          { kind: "topResults", content: song("song-a", "Track A", true) },
          { kind: "topResults", content: song("song-c", "Track C", false) },
        ];
        response = { ...response, data };
      }`,
    );
    await typeInto(page, SEARCH_INPUT, "pol");
    const suggestions = await waitFor(
      page,
      `[...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})].some((node) => node.querySelector(".search-suggestion-copy > span")?.textContent === "Track A")`,
      6000,
    );
    const searched = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "pol" && item.completedAt !== undefined) && ${SEARCH_IDLE}`,
      8000,
    );
    const rows = await page.evaluate(`
      return [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})].map((node) => ({
        label: node.querySelector(".search-suggestion-copy > span")?.textContent ?? null,
        disabled: node.getAttribute("aria-disabled") === "true",
      }));`);
    const blocked = await page.evaluate(`
      const row = [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})]
        .find((node) => node.querySelector(".search-suggestion-copy > span")?.textContent === "Track C");
      if (!row) return false;
      row.click();
      return true;`);
    const stillOpen = await page.evaluate(
      `return !document.querySelector(${q(SUGGESTION_POPUP)})?.hidden && Boolean(document.querySelector(${q(SUGGESTION_OPTIONS)})) && ${FIXTURE}.snapshot().queue.items.length === 0;`,
    );
    const played = await page.evaluate(`
      const row = [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})]
        .find((node) => node.querySelector(".search-suggestion-copy > span")?.textContent === "Track A");
      if (!row) return false;
      row.click();
      return true;`);
    const playback = await waitFor(
      page,
      `${FIXTURE}.snapshot().queue.items[0]?.id === "song-a" && document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track A"`,
      10_000,
    );
    const closed = await page.evaluate(
      `return document.querySelector(${q(SUGGESTION_POPUP)})?.hidden === true && document.querySelector(${q(SEARCH_INPUT)})?.getAttribute("aria-expanded") === "false" && !document.querySelector(${q(SEARCH_INPUT)})?.getAttribute("aria-activedescendant");`,
    );
    const recents = await page.evaluate(
      `return JSON.parse(localStorage.getItem(${q(RECENT_KEY)}) ?? "[]");`,
    );
    const trackA = rows.find((row) => row.label === "Track A");
    const trackC = rows.find((row) => row.label === "Track C");
    check(
      "a song suggestion plays it and closes the list; an unplayable row is disabled and does nothing",
      suggestions &&
        searched &&
        trackA?.disabled === false &&
        trackC?.disabled === true &&
        blocked &&
        stillOpen &&
        played &&
        playback &&
        closed &&
        recents.includes("pol"),
      {
        suggestions,
        searched,
        rows,
        blocked,
        stillOpen,
        played,
        playback,
        closed,
        recents,
      },
    );
  } finally {
    await unpatchMusic(page);
    await fixtureCall(page, "reset");
    await emptySearch(page);
  }
}

/**
 * Typing a new term while results show. Failure modes: the page empties to a
 * spinner and jumps; old rows lose their busy mark; See all stays over the old
 * list with the new query; old rows are shown without any cue.
 */
async function searchStaleResults(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const loaded = await openHash(
    page,
    "#/search?q=discovery",
    `Boolean(document.querySelector(".search-top-section .search-tile-featured")) && document.querySelectorAll(".search-results-panel .search-row").length > 0 && ${SEARCH_IDLE}`,
    15_000,
  );
  const firstRows = await page.evaluate(
    `return [...document.querySelectorAll(".search-results-panel .search-row")].map((row) => row.textContent.trim());`,
  );
  const seeAllBefore = await page.evaluate(
    `return document.querySelectorAll(".search-see-all").length > 0;`,
  );
  let during = null;
  let started = false;
  let finished = false;
  let after = null;
  try {
    await fixtureCall(page, "configure", [
      { delayPaths: ["/v1/catalog/us/search"], delayMs: 2000 },
    ]);
    const since = await requestCount(page);
    await typeInto(page, SEARCH_INPUT, "discovery new");
    started = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "discovery new")`,
      6000,
    );
    await sleep(180);
    during = await page.evaluate(`
      const groups = document.querySelector(".search-groups");
      return {
        busyPanel: document.querySelector("#search-source-panel")?.getAttribute("aria-busy") === "true",
        busyGroups: groups?.getAttribute("aria-busy") === "true",
        staleClass: groups?.classList.contains("is-stale") === true,
        opacity: groups ? Number(getComputedStyle(groups).opacity) : null,
        top: Boolean(document.querySelector(".search-top-section .search-tile-featured")),
        rows: [...document.querySelectorAll(".search-results-panel .search-row")].map((row) => row.textContent.trim()),
        spinner: Boolean(document.querySelector(".search-feedback")),
        seeAll: document.querySelectorAll(".search-see-all").length,
      };`);
    finished = await waitFor(
      page,
      `${SEARCH_IDLE} && !document.querySelector(".search-groups.is-stale") && document.querySelectorAll(".search-see-all").length > 0 && ${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "discovery new" && item.completedAt !== undefined)`,
      12_000,
    );
    after = await page.evaluate(`
      return {
        rows: [...document.querySelectorAll(".search-results-panel .search-row")].map((row) => row.textContent.trim()),
        seeAll: document.querySelectorAll(".search-see-all").length,
      };`);
  } finally {
    await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);
    await emptySearch(page);
  }
  check(
    "old results stay dimmed and busy while a new term loads, then the new results replace them",
    loaded &&
      firstRows.length > 0 &&
      seeAllBefore &&
      started &&
      during?.busyPanel === true &&
      during?.busyGroups === true &&
      during?.staleClass === true &&
      typeof during.opacity === "number" &&
      during.opacity < 1 &&
      during.top === true &&
      during.rows.length > 0 &&
      during.spinner === false &&
      during.seeAll === 0 &&
      finished &&
      after?.rows.length > 0 &&
      after.seeAll > 0,
    {
      loaded,
      firstRows: firstRows.length,
      seeAllBefore,
      started,
      during,
      finished,
      after,
    },
  );
}

/**
 * Your Library search paging. Failure modes: only 25 items load with no See
 * all; the first request asks for 10; See all cannot load the next page; the
 * heading calls the shown count a total.
 */
async function librarySearchPaging(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const term = "library paging";
  const hash = `#/search?q=${encodeURIComponent(term)}`;
  const ready = await openHash(
    page,
    hash,
    `location.hash === ${q(hash)} && ${SEARCH_IDLE} && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/me/library/search" && item.query?.term === ${q(term)} && item.completedAt !== undefined)`,
    15_000,
  );
  await page.evaluate(
    `document.querySelector("#search-source-tab-library")?.click(); return true;`,
  );
  const libraryShown = await waitFor(
    page,
    `document.querySelector("#search-source-tab-library")?.getAttribute("aria-selected") === "true" && document.querySelectorAll(".search-results-panel .search-row").length === 25 && Boolean(document.querySelector('button[aria-label="See all albums"]'))`,
    8000,
  );
  const overview = await page.evaluate(`
    return {
      count: document.querySelector(".search-count")?.textContent ?? null,
      songs: document.querySelectorAll(".search-results-panel .search-row").length,
      albums: document.querySelectorAll('section[aria-labelledby="search-albums-heading"] .home-discovery-card').length,
      artists: document.querySelectorAll('section[aria-labelledby="search-artists-heading"] .home-discovery-card').length,
      playlists: document.querySelectorAll('section[aria-labelledby="search-playlists-heading"] .home-discovery-card').length,
      seeAllSongs: Boolean(document.querySelector('button[aria-label="See all songs"]')),
      seeAllAlbums: Boolean(document.querySelector('button[aria-label="See all albums"]')),
    };`);
  const first = (await snapshot(page)).requests.find(
    (item) =>
      pathOnly(item) === "/v1/me/library/search" &&
      item.query?.term === term &&
      String(item.query?.types ?? "").includes("library-songs") &&
      String(item.query?.types ?? "").includes("library-albums"),
  );
  check(
    "Your Library search asks Apple for 25 per group and says when more exist",
    ready &&
      libraryShown &&
      overview.songs === 25 &&
      overview.albums === 25 &&
      overview.artists === 25 &&
      overview.playlists === 25 &&
      overview.seeAllSongs &&
      overview.seeAllAlbums &&
      String(overview.count).startsWith("100+") &&
      String(first?.query?.limit) === "25" &&
      Number(first?.query?.offset ?? 0) === 0,
    { ready, libraryShown, overview, first: first?.query ?? null },
  );

  const sinceSongs = await requestCount(page);
  await page.evaluate(
    `document.querySelector('button[aria-label="See all songs"]')?.click(); return true;`,
  );
  const seeAllSongs = await waitFor(
    page,
    `Boolean(document.querySelector(".search-see-all-view")) && document.querySelectorAll(".search-see-all-view button.search-row").length === 50`,
    10_000,
  );
  const moreButton = `document.querySelector(".search-see-all-view .search-see-all-more button")`;
  const moreShown = await waitFor(page, `Boolean(${moreButton})`, 5000);
  await page.evaluate(`${moreButton}?.click(); return true;`);
  const allSongs = await waitFor(
    page,
    `document.querySelectorAll(".search-see-all-view button.search-row").length === 60 && Boolean(document.querySelector(".search-see-all-end"))`,
    10_000,
  );
  const songState = await page.evaluate(`
    const titles = [...document.querySelectorAll(".search-see-all-view button.search-row strong")].map((node) => node.textContent);
    return {
      titles: titles.length,
      unique: new Set(titles).size,
      end: document.querySelector(".search-see-all-end")?.textContent ?? null,
    };`);
  const songPages = sinceOf(await snapshot(page), sinceSongs)
    .filter(
      (item) =>
        pathOnly(item) === "/v1/me/library/search" &&
        String(item.query?.types ?? "") === "library-songs",
    )
    .map((item) => ({
      limit: String(item.query?.limit ?? ""),
      offset: Number(item.query?.offset ?? 0),
    }));
  check(
    "See all and Load more reach every page of a library song group",
    seeAllSongs &&
      moreShown &&
      allSongs &&
      songState.titles === 60 &&
      songState.unique === 60 &&
      songState.end === "All 60 songs are shown." &&
      sameList(
        songPages
          .map((item) => item.offset)
          .sort((left, right) => left - right),
        [25, 50],
      ) &&
      songPages.every((item) => item.limit === "25"),
    { seeAllSongs, moreShown, allSongs, songState, songPages },
  );

  await page.evaluate(
    `document.querySelector(".search-see-all-view .secondary-button")?.click(); return true;`,
  );
  await waitFor(page, `!document.querySelector(".search-see-all-view")`, 5000);
  const sinceAlbums = await requestCount(page);
  await page.evaluate(
    `document.querySelector('button[aria-label="See all albums"]')?.click(); return true;`,
  );
  const allAlbums = await waitFor(
    page,
    `document.querySelectorAll(".search-see-all-view .home-discovery-card").length === 32 && Boolean(document.querySelector(".search-see-all-end"))`,
    10_000,
  );
  const albumState = await page.evaluate(`
    const titles = [...document.querySelectorAll(".search-see-all-view .home-discovery-card strong")].map((node) => node.textContent);
    return {
      titles: titles.length,
      unique: new Set(titles).size,
      end: document.querySelector(".search-see-all-end")?.textContent ?? null,
    };`);
  const albumPages = sinceOf(await snapshot(page), sinceAlbums)
    .filter(
      (item) =>
        pathOnly(item) === "/v1/me/library/search" &&
        String(item.query?.types ?? "") === "library-albums",
    )
    .map((item) => ({
      limit: String(item.query?.limit ?? ""),
      offset: Number(item.query?.offset ?? 0),
    }));
  check(
    "See all albums pages the rest of a library group",
    allAlbums &&
      albumState.titles === 32 &&
      albumState.unique === 32 &&
      albumState.end === "All 32 albums are shown." &&
      albumPages.length === 1 &&
      albumPages[0]?.offset === 25 &&
      albumPages[0]?.limit === "25",
    { allAlbums, albumState, albumPages },
  );
  await page.evaluate(
    `document.querySelector("#search-source-tab-catalog")?.click(); return true;`,
  );
  await emptySearch(page);
}

/**
 * Recent searches saved by using a result or a suggestion, not only Enter.
 * Failure modes: a mixed term is not saved; a debounce saves a prefix; a
 * result played or opened does not save; a media pick does not save; Enter in
 * the sidebar does not save; a link is saved.
 */
async function recentSearchOpens(page, check) {
  await fixtureCall(page, "reset");
  await page.evaluate(
    `localStorage.removeItem(${q(RECENT_KEY)}); return true;`,
  );
  await reloadWithFixtureOptions(page, {});
  await home(page);
  const opened = await openHash(
    page,
    "#/search",
    `document.querySelector(${q(SEARCH_INPUT)})?.value === "" && !document.querySelector(".search-groups") && ${SEARCH_IDLE}`,
  );
  await typeInto(page, SEARCH_INPUT, "disc");
  const prefixDone = await waitFor(
    page,
    `location.hash === "#/search?q=disc" && ${SEARCH_IDLE} && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "disc" && item.completedAt !== undefined)`,
    8000,
  );
  const prefixRecents = await page.evaluate(
    `return JSON.parse(localStorage.getItem(${q(RECENT_KEY)}) ?? "[]");`,
  );
  await typeInto(page, SEARCH_INPUT, "discovery");
  const fullDone = await waitFor(
    page,
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && document.querySelector(".search-results-panel")?.textContent.includes("Discovery Search Song 1") === true && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "discovery" && item.completedAt !== undefined)`,
    10_000,
  );
  const playedRow = await page.evaluate(`
    const row = document.querySelector(".search-results-panel .search-row");
    if (!row || row.disabled) return false;
    row.click();
    return true;`);
  const playing = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Discovery Search Song 1"`,
    10_000,
  );
  const playedRecents = await page.evaluate(
    `return JSON.parse(localStorage.getItem(${q(RECENT_KEY)}) ?? "[]");`,
  );

  await openHash(
    page,
    "#/search",
    `document.querySelector(${q(SEARCH_INPUT)})?.value === "" && !document.querySelector(".search-groups") && ${SEARCH_IDLE}`,
  );
  await page.evaluate(`
    const input = document.querySelector(${q(SEARCH_INPUT)});
    if (!input) return false;
    input.blur();
    input.focus();
    return document.activeElement === input;`);
  const recentRowShown = await waitFor(
    page,
    `!document.querySelector(${q(SUGGESTION_POPUP)})?.hidden && [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})].some((node) => node.querySelector(".search-suggestion-copy > span")?.textContent === "discovery")`,
    5000,
  );
  const recentLabels = await page.evaluate(
    `return [...document.querySelectorAll(${q(SUGGESTION_OPTIONS)})].map((node) => node.querySelector(".search-suggestion-copy > span")?.textContent ?? null);`,
  );

  await typeInto(page, SEARCH_INPUT, "pol");
  const polDone = await waitFor(
    page,
    `location.hash === "#/search?q=pol" && ${SEARCH_IDLE} && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "pol" && item.completedAt !== undefined)`,
    8000,
  );
  await typeInto(page, SEARCH_INPUT, "polish");
  const polishDone = await waitFor(
    page,
    `location.hash === "#/search?q=polish" && ${SEARCH_IDLE} && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "polish" && item.completedAt !== undefined) && Boolean(document.querySelector('section[aria-labelledby="search-albums-heading"] .home-discovery-card'))`,
    10_000,
  );
  const openedCard = await page.evaluate(`
    const card = document.querySelector('section[aria-labelledby="search-albums-heading"] .home-discovery-card');
    if (!card) return false;
    card.click();
    return true;`);
  const albumOpened = await waitFor(
    page,
    `location.hash.startsWith("#/album/") && !document.querySelector(".search-form")`,
    8000,
  );
  const openedRecents = await page.evaluate(
    `return JSON.parse(localStorage.getItem(${q(RECENT_KEY)}) ?? "[]");`,
  );

  await home(page);
  const sidebarSubmitted = await page.evaluate(`
    const input = document.querySelector(".sidebar-search input");
    if (!input) return false;
    input.focus();
    input.value = "sidebar term";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    input.form?.requestSubmit();
    return true;`);
  const sidebarSaved = await waitFor(
    page,
    `location.hash === "#/search?q=sidebar%20term" && document.querySelector(${q(SEARCH_INPUT)})?.value === "sidebar term" && JSON.parse(localStorage.getItem(${q(RECENT_KEY)}) ?? "[]").includes("sidebar term")`,
    8000,
  );
  const sidebarState = await page.evaluate(`
    return {
      hash: location.hash,
      value: document.querySelector(${q(SEARCH_INPUT)})?.value ?? null,
    };`);

  const linkSubmitted = await page.evaluate(`
    const input = document.querySelector(".sidebar-search input");
    if (!input) return false;
    input.focus();
    input.value = "https://music.apple.com/us/album/fixture-album/1440857781";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    input.form?.requestSubmit();
    return true;`);
  await sleep(700);
  const linkRecents = await page.evaluate(
    `return JSON.parse(localStorage.getItem(${q(RECENT_KEY)}) ?? "[]");`,
  );
  await dismissToasts(page);
  check(
    "using a result or a sidebar search saves the term; a prefix or a link is not saved",
    opened &&
      prefixDone &&
      !prefixRecents.includes("disc") &&
      fullDone &&
      playedRow &&
      playing &&
      playedRecents.filter((term) => term === "discovery").length === 1 &&
      !playedRecents.includes("disc") &&
      recentRowShown &&
      recentLabels.filter((term) => term === "discovery").length === 1 &&
      !recentLabels.includes("disc") &&
      polDone &&
      polishDone &&
      openedCard &&
      albumOpened &&
      openedRecents.filter((term) => term === "polish").length === 1 &&
      !openedRecents.includes("pol") &&
      sidebarSubmitted &&
      sidebarSaved &&
      sidebarState.value === "sidebar term" &&
      linkSubmitted &&
      !linkRecents.some((term) => term.includes("music.apple")),
    {
      opened,
      prefixDone,
      prefixRecents,
      fullDone,
      playedRow,
      playing,
      playedRecents,
      recentRowShown,
      recentLabels,
      polDone,
      polishDone,
      openedCard,
      albumOpened,
      openedRecents,
      sidebarSubmitted,
      sidebarSaved,
      sidebarState,
      linkSubmitted,
      linkRecents,
    },
  );
  await emptySearch(page);
}

/**
 * Arrow keys in a short window. Failure modes: the highlight moves below the
 * popup's visible part with nothing scrolling it into view.
 */
async function recentSearchScroll(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const recents = Array.from(
    { length: 10 },
    (_, index) => `Recent term ${index + 1}`,
  );
  let opened = false;
  let popped = false;
  let active = false;
  let box = null;
  try {
    await page.evaluate(
      `localStorage.setItem(${q(RECENT_KEY)}, ${q(JSON.stringify(recents))}); return true;`,
    );
    await reloadWithFixtureOptions(page, {});
    await home(page);
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 900,
      height: 480,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFor(page, `window.innerHeight === 480`, 3000);
    opened = await openHash(
      page,
      "#/search",
      `Boolean(document.querySelector(${q(SEARCH_INPUT)}))`,
      12_000,
    );
    await page.evaluate(
      `document.querySelector(${q(SEARCH_INPUT)})?.focus(); return true;`,
    );
    popped = await waitFor(
      page,
      `document.querySelectorAll(${q(SUGGESTION_OPTIONS)}).length === 10 && document.querySelector(${q(SEARCH_INPUT)})?.getAttribute("aria-expanded") === "true"`,
      5000,
    );
    for (let step = 0; step < 10; step += 1) {
      await pressKey(page, "ArrowDown", "ArrowDown", 40);
    }
    active = await waitFor(
      page,
      `document.querySelector(${q(SEARCH_INPUT)})?.getAttribute("aria-activedescendant") === "search-option-9"`,
      3000,
    );
    await sleep(200);
    box = await page.evaluate(`
      const popup = document.querySelector(${q(SUGGESTION_POPUP)})?.getBoundingClientRect();
      const option = document.getElementById("search-option-9")?.getBoundingClientRect();
      return {
        popup: popup ? { top: popup.top, bottom: popup.bottom } : null,
        option: option ? { top: option.top, bottom: option.bottom } : null,
        scrollTop: document.querySelector(${q(SUGGESTION_POPUP)})?.scrollTop ?? null,
      };`);
  } finally {
    await page.send("Emulation.clearDeviceMetricsOverride", {});
    await waitFor(page, `window.innerHeight !== 480`, 1000);
    await fixtureCall(page, "reset");
    await home(page);
  }
  check(
    "arrow keys scroll the highlighted suggestion into view in a short window",
    opened &&
      popped &&
      active &&
      box?.popup !== null &&
      box?.option !== null &&
      box.option.top >= box.popup.top - 1 &&
      box.option.bottom <= box.popup.bottom + 1 &&
      box.scrollTop > 0,
    { opened, popped, active, ...box },
  );
}

/**
 * Back over search history. Failure modes: Enter pushes over a half-typed
 * entry so Back shows the prefix; typing over a confirmed search replaces it;
 * clearing a confirmed search replaces it instead of adding an entry.
 */
async function searchHistoryBack(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const opened = await openHash(
    page,
    "#/search",
    `document.querySelector(${q(SEARCH_INPUT)})?.value === "" && !document.querySelector(".search-groups") && ${SEARCH_IDLE}`,
  );
  await typeInto(page, SEARCH_INPUT, "disc");
  const partial = await waitFor(
    page,
    `location.hash === "#/search?q=disc" && ${SEARCH_IDLE} && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "disc" && item.completedAt !== undefined)`,
    8000,
  );
  await typeInto(page, SEARCH_INPUT, "discovery");
  await pressKey(page, "Enter", "Enter", 13, "\r");
  const confirmed = await waitFor(
    page,
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && Boolean(document.querySelector(".search-top-section .search-tile-featured")) && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "discovery" && item.completedAt !== undefined)`,
    10_000,
  );
  await page.evaluate(`history.back(); return true;`);
  const away = await waitFor(
    page,
    `location.hash !== "#/search?q=discovery"`,
    5000,
  );
  await sleep(250);
  const backState = await page.evaluate(
    `return { hash: location.hash, value: document.querySelector(${q(SEARCH_INPUT)})?.value ?? null };`,
  );
  check(
    "Enter replaces an entry made by typing, so Back never stops at a half-typed term",
    opened &&
      partial &&
      confirmed &&
      away &&
      backState.hash !== "#/search?q=disc" &&
      backState.value !== "disc",
    { opened, partial, confirmed, away, backState },
  );

  await fixtureCall(page, "reset");
  await home(page);
  await openHash(
    page,
    "#/search",
    `document.querySelector(${q(SEARCH_INPUT)})?.value === "" && !document.querySelector(".search-groups") && ${SEARCH_IDLE}`,
  );
  await typeInto(page, SEARCH_INPUT, "discovery");
  await pressKey(page, "Enter", "Enter", 13, "\r");
  const confirmedFirst = await waitFor(
    page,
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "discovery" && item.completedAt !== undefined)`,
    10_000,
  );
  await typeInto(page, SEARCH_INPUT, "pol");
  const typedSecond = await waitFor(
    page,
    `location.hash === "#/search?q=pol" && ${SEARCH_IDLE} && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "pol" && item.completedAt !== undefined)`,
    8000,
  );
  await page.evaluate("history.back(); return true;");
  const backAfterTyping = await waitFor(
    page,
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && document.querySelector(${q(SEARCH_INPUT)})?.value === "discovery"`,
    8000,
  );
  const beforePolForward = await requestCount(page);
  await page.evaluate("history.forward(); return true;");
  const forwardToTyped = await waitFor(
    page,
    `location.hash === "#/search?q=pol" && ${SEARCH_IDLE} && document.querySelector(${q(SEARCH_INPUT)})?.value === "pol" && ${FIXTURE}.snapshot().requests.slice(${beforePolForward}).some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "pol" && item.completedAt !== undefined)`,
    8000,
  );
  await typeInto(page, SEARCH_INPUT, "polish");
  const typedReplaced = await waitFor(
    page,
    `location.hash === "#/search?q=polish" && ${SEARCH_IDLE} && ${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "polish" && item.completedAt !== undefined)`,
    8000,
  );
  await page.evaluate("history.back(); return true;");
  const backAfterReplace = await waitFor(
    page,
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && document.querySelector(${q(SEARCH_INPUT)})?.value === "discovery"`,
    8000,
  );
  const beforePolishForward = await requestCount(page);
  await page.evaluate("history.forward(); return true;");
  const forwardToPolish = await waitFor(
    page,
    `location.hash === "#/search?q=polish" && ${SEARCH_IDLE} && document.querySelector(${q(SEARCH_INPUT)})?.value === "polish" && ${FIXTURE}.snapshot().requests.slice(${beforePolishForward}).some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === "polish" && item.completedAt !== undefined)`,
    8000,
  );
  await pressKey(page, "Enter", "Enter", 13, "\r");
  const confirmedSecond = await waitFor(
    page,
    `location.hash === "#/search?q=polish" && ${SEARCH_IDLE}`,
    8000,
  );
  const cleared = await page.evaluate(`
    const button = document.querySelector('.search-form .clear-search[aria-label="Clear search"]');
    if (!button) return false;
    button.click();
    return true;`);
  const emptyRoute = await waitFor(
    page,
    `location.hash === "#/search" && document.querySelector(${q(SEARCH_INPUT)})?.value === "" && ${SEARCH_IDLE}`,
    8000,
  );
  await page.evaluate("history.back(); return true;");
  const backToClearedSearch = await waitFor(
    page,
    `location.hash === "#/search?q=polish" && ${SEARCH_IDLE} && document.querySelector(${q(SEARCH_INPUT)})?.value === "polish"`,
    8000,
  );
  check(
    "typing over a confirmed search adds one entry and then replaces that one",
    confirmedFirst &&
      typedSecond &&
      backAfterTyping &&
      forwardToTyped &&
      typedReplaced &&
      backAfterReplace &&
      forwardToPolish &&
      confirmedSecond,
    {
      confirmedFirst,
      typedSecond,
      backAfterTyping,
      forwardToTyped,
      typedReplaced,
      backAfterReplace,
      forwardToPolish,
      confirmedSecond,
    },
  );
  check(
    "clearing a confirmed search adds one entry and Back returns to its results",
    cleared && emptyRoute && backToClearedSearch,
    { cleared, emptyRoute, backToClearedSearch },
  );
  await emptySearch(page);
}

/**
 * Sign in again on Search. Failure modes: the empty placeholder says No
 * matches while the sign-in window is open; results do not return after a
 * rejected or successful sign-in.
 */
async function searchSignInAgain(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const clickSignInAgain = () =>
    page.evaluate(
      `const button = [...document.querySelectorAll(".session-expired-notice button")].find((node) => node.textContent.trim() === "Sign in again" && !node.disabled); if (!button) return false; button.click(); return true;`,
    );
  let opened = false;
  let expired = false;
  let clicked = false;
  let held = false;
  let duringReauth = null;
  let released = false;
  let rejectedResults = false;
  let succeeded = false;
  try {
    opened = await openHash(
      page,
      "#/search?q=discovery",
      `document.querySelector("#search-source-tab-catalog")?.getAttribute("aria-selected") === "true" && ${SEARCH_IDLE} && document.querySelector("#search-source-panel")?.textContent.includes("Discovery Search Song 1") === true`,
      15_000,
    );
    await fixtureCall(page, "configure", [
      { rejectMeStatus: 403, rejectAuthorize: true, hangAuthorize: true },
    ]);
    await page.evaluate(
      `document.querySelector(".titlebar-status")?.click(); return true;`,
    );
    await waitFor(
      page,
      `Boolean(document.querySelector(".connection-popover"))`,
      5000,
    );
    await page.evaluate(`
      [...document.querySelectorAll(".connection-popover [role=menuitem]")]
        .find((node) => node.textContent.trim() === "Refresh this page")?.click();
      return true;`);
    expired = await waitFor(
      page,
      `Boolean(document.querySelector(".session-expired-notice"))`,
      10_000,
    );
    clicked = await clickSignInAgain();
    held = await waitFor(
      page,
      `${FIXTURE}.snapshot().authorizeHeld === 1 && Boolean(document.querySelector(".session-expired-notice button[data-action='cancel-sign-in']"))`,
      10_000,
    );
    duringReauth = await page.evaluate(`
      const panel = document.querySelector("#search-source-panel");
      const title = panel?.querySelector(".empty-state h2")?.textContent ?? null;
      return {
        title,
        text: panel?.textContent ?? null,
        saysNoMatches: Boolean(panel?.textContent?.includes("No matches")),
      };`);
    await fixtureCall(page, "configure", [
      { rejectMeStatus: 403, rejectAuthorize: true, hangAuthorize: false },
    ]);
    const releaseCount = await fixtureCall(page, "releaseAuthorize");
    const settle = await waitFor(
      page,
      `${FIXTURE}.snapshot().authorizeHeld === 0 && !document.querySelector(".account-card button[data-action='cancel-sign-in']")`,
      10_000,
    );
    rejectedResults = await waitFor(
      page,
      `${SEARCH_IDLE} && document.querySelector("#search-source-panel")?.textContent.includes("Discovery Search Song 1") === true && !document.querySelector("#search-source-panel")?.textContent.includes("No matches")`,
      12_000,
    );
    released = releaseCount === 1 && settle;
    await fixtureCall(page, "configure", [
      { rejectMeStatus: 0, rejectAuthorize: false, hangAuthorize: false },
    ]);
    const secondClick = await clickSignInAgain();
    const signedIn = await waitFor(
      page,
      `!document.querySelector(".session-expired-notice") && document.querySelector(".titlebar-status")?.textContent.includes("Connected") === true && ${SEARCH_IDLE} && document.querySelector("#search-source-panel")?.textContent.includes("Discovery Search Song 1") === true && !document.querySelector("#search-source-panel")?.textContent.includes("No matches")`,
      15_000,
    );
    const inputValue = await page.evaluate(
      `return document.querySelector(${q(SEARCH_INPUT)})?.value ?? null;`,
    );
    succeeded = secondClick && signedIn && inputValue === "discovery";
    check(
      "Sign in again on Search never says No matches and returns the results after cancel or success",
      opened &&
        expired &&
        clicked &&
        held &&
        duringReauth?.saysNoMatches === false &&
        duringReauth.title !== "No matches" &&
        released &&
        rejectedResults &&
        succeeded,
      {
        opened,
        expired,
        clicked,
        held,
        duringReauth,
        released,
        rejectedResults,
        succeeded,
      },
    );
  } finally {
    await fixtureCall(page, "configure", [
      { rejectMeStatus: 0, rejectAuthorize: true, hangAuthorize: false },
    ]);
    await fixtureCall(page, "releaseAuthorize");
    await fixtureCall(page, "configure", [{ rejectAuthorize: false }]);
    await restoreSignedIn(page);
    await fixtureCall(page, "reset");
    await emptySearch(page);
  }
}

async function searchResults(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const overviewReady = await openHash(
    page,
    "#/search?q=discovery",
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && Boolean(document.querySelector(".search-top-section .search-tile-featured")) && Boolean(document.getElementById("search-albums-heading"))`,
    15_000,
  );
  const snap = await snapshot(page);
  const overview = snap.requests.find(
    (item) =>
      pathOnly(item) === "/v1/catalog/us/search" &&
      item.query?.term === "discovery" &&
      item.query?.with === "topResults",
  );
  check(
    "overview search asks every group with topResults and a limit of 10",
    overviewReady &&
      String(overview?.query?.types) ===
        "songs,albums,artists,playlists,stations,apple-curators,record-labels,activities" &&
      String(overview?.query?.limit) === "10",
    { ready: overviewReady, query: overview?.query ?? null },
  );

  const sinceSeeAll = await requestCount(page);
  const seeAllClicked = await page.evaluate(
    `const button = document.querySelector('button.search-see-all[aria-label="See all albums"]'); if (!button) return false; button.click(); return true;`,
  );
  const seeAllOpen = await waitFor(
    page,
    `Boolean(document.querySelector(".search-see-all-view"))`,
    8000,
  );
  // Albums render as ResourceCard tiles (home-discovery-card) in See all.
  await loadAll(
    page,
    ".search-see-all-view .search-see-all-more button",
    ".search-see-all-view .home-discovery-card",
  );
  const titles = await textOf(
    page,
    ".search-see-all-view .home-discovery-card strong",
  );
  const albumRequests = sinceOf(await snapshot(page), sinceSeeAll).filter(
    (item) =>
      pathOnly(item) === "/v1/catalog/us/search" &&
      item.query?.types === "albums",
  );
  const offsets = albumRequests.map((item) => Number(item.query?.offset ?? 0));
  check(
    "See all albums pages through all 60 with no duplicate pages or albums",
    seeAllClicked &&
      seeAllOpen &&
      titles.length === 60 &&
      new Set(titles).size === 60 &&
      new Set(offsets).size === offsets.length &&
      albumRequests.every((item) => String(item.query?.limit) === "25"),
    {
      seeAllOpen,
      titles: titles.length,
      unique: new Set(titles).size,
      offsets,
      limits: albumRequests.map((item) => item.query?.limit ?? null),
    },
  );

  await page.evaluate(
    `document.querySelector(".search-see-all-view .secondary-button")?.click(); return true;`,
  );
  // Back to results goes back through history, which takes a moment.
  await waitFor(page, `!document.querySelector(".search-see-all-view")`, 5000);
  await home(page);
  await openHash(
    page,
    "#/search?q=discovery",
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && Boolean(document.getElementById("search-curators-heading")) && Boolean(document.getElementById("search-stations-heading"))`,
    15_000,
  );
  const curatorSection = await page.evaluate(`
    const section = document.getElementById("search-curators-heading")?.closest("section");
    const albums = document.getElementById("search-albums-heading")?.closest("section");
    return {
      curatorsHaveCurator: Boolean(section?.textContent.includes("Apple Discovery Editors")),
      albumsHaveCurator: Boolean(albums?.textContent.includes("Apple Discovery Editors")),
    };
  `);
  const tiled = await page.evaluate(
    `const tile = [...document.querySelectorAll(".search-tile")].find((node) => node.textContent.includes("Apple Discovery Editors")); if (!tile) return false; tile.click(); return true;`,
  );
  const curatorOpened = await waitFor(
    page,
    `location.hash.startsWith("#/curator/apple.discovery-fixture?kind=apple")`,
    8000,
  );
  check(
    "stations and curators get their own sections, and a curator tile opens its page",
    curatorSection.curatorsHaveCurator &&
      !curatorSection.albumsHaveCurator &&
      tiled &&
      curatorOpened,
    {
      ...curatorSection,
      tiled,
      hash: await page.evaluate("return location.hash"),
    },
  );
  // Hold the See all songs page after catalog results are ready. Switching to
  // Your Library must keep both its visible row and its playback source when
  // that catalog response lands.
  await fixtureCall(page, "reset");
  await home(page);
  try {
    // The app still holds the "discovery" results, so its rows show at once and
    // no search is pending when the delay is configured.
    const sourceSearchReady = await openHash(
      page,
      "#/search?q=discovery",
      `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && Boolean(document.querySelector('#search-source-tab-catalog')) && Boolean(document.querySelector('.search-results-panel .search-row'))`,
      15_000,
    );
    await fixtureCall(page, "configure", [
      { delayPaths: ["/v1/catalog/us/search"], delayMs: 1200 },
    ]);
    const seeAllSongs = await page.evaluate(`
      const button = document.querySelector('button[aria-label="See all songs"]');
      if (!button) return false;
      button.click();
      return true;
    `);
    const catalogPageStarted = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.types === "songs" && Number(item.query?.offset) === 10)`,
      5000,
    );
    const libraryTabClicked = await page.evaluate(`
      const button = document.querySelector("#search-source-tab-library");
      if (!button) return false;
      button.click();
      return true;
    `);
    const libraryRowReady = await waitFor(
      page,
      `document.querySelector('#search-source-tab-library')?.getAttribute('aria-selected') === 'true' && [...document.querySelectorAll('.search-see-all-view .search-row')].some((button) => button.getAttribute('aria-label')?.includes('Discovery Library Song'))`,
      10_000,
    );
    const catalogPageCompletedWhileLibrary = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.types === "songs" && Number(item.query?.offset) === 10 && item.completedAt !== undefined) && document.querySelector('#search-source-tab-library')?.getAttribute('aria-selected') === 'true'`,
      10_000,
    );
    const libraryRowClicked = await page.evaluate(`
      const button = [...document.querySelectorAll('.search-see-all-view .search-row')]
        .find((item) => item.getAttribute('aria-label')?.includes('Discovery Library Song'));
      if (!button || button.disabled) return false;
      button.click();
      return true;
    `);
    const librarySongPlayed = await waitFor(
      page,
      `document.querySelector('.player-bar .player-track-copy strong')?.textContent === 'Discovery Library Song' && ${FIXTURE}.snapshot().queue.items[0]?.id === 'library-discovery-song'`,
      10_000,
    );
    const catalogTabClicked = await page.evaluate(`
      const button = document.querySelector("#search-source-tab-catalog");
      if (!button) return false;
      button.click();
      return true;
    `);
    const catalogPageMerged = await waitFor(
      page,
      `document.querySelector('#search-source-tab-catalog')?.getAttribute('aria-selected') === 'true' && document.querySelectorAll('.search-see-all-view .search-row').length === 12`,
      10_000,
    );
    const switchResult = await page.evaluate(`
      return {
        librarySelected: document.querySelector('#search-source-tab-library')?.getAttribute('aria-selected') === 'true',
        visibleRows: [...document.querySelectorAll('.search-see-all-view .search-row')].map((button) => button.getAttribute('aria-label')),
        catalogSongs: document.querySelectorAll('.search-see-all-view .search-row').length,
        playerTitle: document.querySelector('.player-bar .player-track-copy strong')?.textContent ?? null,
        queueIds: ${FIXTURE}.snapshot().queue.items.map((item) => item.id),
      };
    `);
    check(
      "a delayed catalog songs page leaves Library playback authoritative and remains cached",
      sourceSearchReady &&
        seeAllSongs &&
        catalogPageStarted &&
        libraryTabClicked &&
        libraryRowReady &&
        catalogPageCompletedWhileLibrary &&
        libraryRowClicked &&
        librarySongPlayed &&
        catalogTabClicked &&
        catalogPageMerged,
      {
        sourceSearchReady,
        seeAllSongs,
        catalogPageStarted,
        libraryTabClicked,
        libraryRowReady,
        catalogPageCompletedWhileLibrary,
        libraryRowClicked,
        librarySongPlayed,
        catalogTabClicked,
        catalogPageMerged,
        switchResult,
      },
    );
  } finally {
    await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);
  }
}

async function browseCharts(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const ready = await openHash(
    page,
    "#/browse",
    `Boolean(document.querySelector("#browse-genre")) && document.querySelectorAll(${q(`${BROWSE_SONGS} .library-track-row`)}).length > 0`,
    15_000,
  );
  const songsInclude = (text) =>
    `[...document.querySelectorAll(${q(`${BROWSE_SONGS} .library-track-row`)})].some((node) => node.textContent.includes(${q(text)}))`;

  const sinceGenre = await requestCount(page);
  const selected = await setSelect(page, "#browse-genre", "14");
  const pop = await waitFor(page, songsInclude("Pop Chart Song 1"), 10_000);
  const chartRequests = sinceOf(await snapshot(page), sinceGenre).filter(
    (item) => pathOnly(item) === "/v1/catalog/us/charts",
  );
  check(
    "choosing Pop sends genre 14 to charts and shows its songs",
    ready &&
      pop &&
      chartRequests.some((item) => String(item.query?.genre) === "14"),
    {
      ready,
      selected,
      pop,
      genres: chartRequests.map((item) => item.query?.genre ?? null),
    },
  );

  const shelves = `({
    city: Boolean(document.getElementById("browse-city-heading")),
    daily: Boolean(document.getElementById("browse-daily-heading")),
    songs: Boolean(document.getElementById("browse-songs-heading")),
  })`;
  await setSelect(page, "#browse-genre", "21");
  await waitFor(page, songsInclude("Rock Chart Song 1"), 10_000);
  const rock = await page.evaluate(`return ${shelves};`);
  await setSelect(page, "#browse-genre", "");
  await waitFor(
    page,
    `Boolean(document.getElementById("browse-city-heading")) && Boolean(document.getElementById("browse-daily-heading"))`,
    10_000,
  );
  const all = await page.evaluate(`return ${shelves};`);
  check(
    "city and daily shelves hide only where the genre has none; Top Songs stays",
    rock.songs && !rock.city && !rock.daily && all.city && all.daily,
    { rock, all },
  );

  await setSelect(page, "#browse-genre", "");
  await waitFor(page, songsInclude("Chart Song 1"), 10_000);
  const sinceSeeAll = await requestCount(page);
  const seeAll = await page.evaluate(
    `const button = document.querySelector('section[aria-labelledby="browse-songs-heading"] button[aria-label="See all top songs"]'); if (!button) return false; button.click(); return true;`,
  );
  const open = await waitFor(
    page,
    `Boolean(document.querySelector(".browse-see-all-view"))`,
    8000,
  );
  await loadAll(
    page,
    ".browse-see-all-view .browse-see-all-more button",
    ".browse-see-all-view .library-track-row",
  );
  const rows = await textOf(page, ".browse-see-all-view .library-track-row");
  const chartPaths = sinceOf(await snapshot(page), sinceSeeAll)
    .filter((item) => pathOnly(item) === "/v1/catalog/us/charts")
    .map((item) => item.path);
  check(
    "Top Songs See all pages through 30 songs with no duplicates, via the chart's next link",
    seeAll &&
      open &&
      rows.length === 30 &&
      new Set(rows).size === 30 &&
      chartPaths.some((item) => item.includes("offset=20")) &&
      chartPaths.every((item) => item.startsWith("/v1/catalog/us/charts")),
    { seeAll, open, rows: rows.length, unique: new Set(rows).size, chartPaths },
  );
  await page.evaluate(
    `document.querySelector(".browse-see-all-view .secondary-button")?.click(); return true;`,
  );
}

const REFRESH_BUTTON = 'button[aria-label="Refresh Browse"]';
const idleRefresh = (selector) =>
  `(() => { const button = document.querySelector(${q(selector)}); return Boolean(button) && !button.disabled && button.getAttribute("aria-disabled") !== "true" && !button.querySelector(".spin"); })()`;
const REFRESH_IDLE = idleRefresh(REFRESH_BUTTON);
const REFRESH_SPINNING = `Boolean(document.querySelector(${q(`${REFRESH_BUTTON} .spin`)}))`;
const TOP_SONGS_SEE_ALL =
  'section[aria-labelledby="browse-songs-heading"] button[aria-label="See all top songs"]';
const SEE_ALL_LOAD_MORE = ".browse-see-all-view .browse-see-all-more button";
const SEE_ALL_ROWS = ".browse-see-all-view .library-track-row";

/** Clicks the first node a selector matches, and reports whether it found one. */
const clickSelector = (page, selector) =>
  page.evaluate(
    `const node = document.querySelector(${q(selector)}); if (!node) return false; node.click(); return true;`,
  );

/**
 * Opens Browse and refreshes it, so Top Songs has its first-page cursor, then
 * opens its See all view. Returns what each step saw.
 */
async function openTopSongsSeeAll(page) {
  await home(page);
  const ready = await openHash(
    page,
    "#/browse",
    `Boolean(document.querySelector(${q(REFRESH_BUTTON)})) && document.querySelectorAll(${q(`${BROWSE_SONGS} .library-track-row`)}).length > 0`,
    15_000,
  );
  // The chart check leaves Top Songs with no next page, so a refresh is what
  // gives the shelf its first-page cursor again.
  const sinceRefresh = await requestCount(page);
  const refreshed = await clickSelector(page, REFRESH_BUTTON);
  const reloaded = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.length > ${sinceRefresh} && ${REFRESH_IDLE}`,
    8000,
  );
  const seeAll = await clickSelector(page, TOP_SONGS_SEE_ALL);
  const open = await waitFor(
    page,
    `Boolean(document.querySelector(".browse-see-all-view"))`,
    8000,
  );
  const firstPage = await waitFor(
    page,
    `Boolean(document.querySelector(${q(SEE_ALL_LOAD_MORE)}))`,
    8000,
  );
  return { ready, refreshed, reloaded, seeAll, open, firstPage };
}

/** Closes See all, after the fixture's delays and rejections are cleared. */
async function leaveSeeAll(page) {
  await fixtureCall(page, "reset");
  await page.evaluate(
    `document.querySelector(".browse-see-all-view .secondary-button")?.click(); return true;`,
  );
}

/**
 * A Browse refresh that fails while a See all page is loading. The page's
 * response is dropped with the refresh, so the shelf must go back to idle
 * with its cursor, and Load more appends the rest once.
 */
async function browseRefreshFailure(page, check) {
  await fixtureCall(page, "reset");
  try {
    const opened = await openTopSongsSeeAll(page);
    // The page is held past the refresh below, so its response lands after the
    // refresh has started and is dropped.
    await fixtureCall(page, "configure", [
      { delayPaths: ["offset=20"], delayMs: 4000 },
    ]);
    const held = await clickSelector(page, SEE_ALL_LOAD_MORE);
    const pending = await waitFor(
      page,
      `Boolean(document.querySelector(".browse-see-all-view .browse-feedback"))`,
      4000,
    );
    await fixtureCall(page, "configure", [
      { rejectPaths: ["/v1/catalog/us/charts"] },
    ]);
    const failedRefresh = await clickSelector(page, REFRESH_BUTTON);
    const failed = await waitFor(
      page,
      // All charts are one request, so the note must not say only some failed.
      `[...document.querySelectorAll(".library-stale-note")].some((node) => node.textContent.startsWith("Refresh failed. Showing saved charts."))`,
      8000,
    );
    await fixtureCall(page, "configure", [{ rejectPaths: [], delayPaths: [] }]);
    const usable = await waitFor(
      page,
      `Boolean(document.querySelector(${q(SEE_ALL_LOAD_MORE)})) && !document.querySelector(".browse-see-all-view .browse-feedback")`,
      8000,
    );
    const rowsBeforeMore = (await textOf(page, SEE_ALL_ROWS)).length;
    const more = await clickSelector(page, SEE_ALL_LOAD_MORE);
    const appended = await waitFor(
      page,
      `document.querySelectorAll(${q(SEE_ALL_ROWS)}).length > ${rowsBeforeMore}`,
      8000,
    );
    const shown = await textOf(page, SEE_ALL_ROWS);
    check(
      "a failed Browse refresh during a See all page does not strand Load more; the next page appends once",
      Object.values(opened).every(Boolean) &&
        held &&
        pending &&
        failedRefresh &&
        failed &&
        usable &&
        rowsBeforeMore === 20 &&
        more &&
        appended &&
        shown.length === 30 &&
        new Set(shown).size === 30,
      {
        opened,
        held,
        pending,
        failedRefresh,
        failed,
        usable,
        rowsBeforeMore,
        rows: shown.length,
        unique: new Set(shown).size,
      },
    );
  } finally {
    await leaveSeeAll(page);
  }
}

/**
 * Load More pressed while a Browse refresh is still running. The shelf must not
 * follow its old cursor then, so no chart page is requested until the refresh
 * ends, and the next page appends to the refreshed list once.
 */
async function browseRefreshRace(page, check) {
  await fixtureCall(page, "reset");
  try {
    const opened = await openTopSongsSeeAll(page);
    const shownBefore = (await textOf(page, SEE_ALL_ROWS)).length;
    // Chart requests are held, so the refresh stays pending while Load more is
    // pressed.
    await fixtureCall(page, "configure", [
      { delayPaths: ["/v1/catalog/us/charts"], delayMs: 4000 },
    ]);
    const sinceRefresh = await requestCount(page);
    const refreshed = await clickSelector(page, REFRESH_BUTTON);
    const pending = await waitFor(page, REFRESH_SPINNING, 4000);
    const clicked = await clickSelector(page, SEE_ALL_LOAD_MORE);
    await sleep(1000);
    const stillPending = await page.evaluate(`return ${REFRESH_SPINNING};`);
    // Busy, not disabled, so keyboard focus can stay on it.
    const busyWhilePending = await page.evaluate(
      `const button = document.querySelector(${q(SEE_ALL_LOAD_MORE)}); return Boolean(button) && !button.disabled && button.getAttribute("aria-disabled") === "true";`,
    );
    const pagesWhilePending = sinceOf(await snapshot(page), sinceRefresh)
      .filter(
        (item) =>
          pathOnly(item) === "/v1/catalog/us/charts" &&
          String(item.path).includes("offset="),
      )
      .map((item) => item.path);
    await fixtureCall(page, "configure", [{ delayPaths: [] }]);
    const settled = await waitFor(page, REFRESH_IDLE, 8000);
    const rowsAfterRefresh = (await textOf(page, SEE_ALL_ROWS)).length;
    const more = await waitFor(
      page,
      `(() => { const button = document.querySelector(${q(SEE_ALL_LOAD_MORE)}); return Boolean(button) && !button.disabled && button.getAttribute("aria-disabled") !== "true"; })()`,
      8000,
    );
    const clickedAgain = await clickSelector(page, SEE_ALL_LOAD_MORE);
    const appended = await waitFor(
      page,
      `document.querySelectorAll(${q(SEE_ALL_ROWS)}).length > ${rowsAfterRefresh}`,
      8000,
    );
    const shown = await textOf(page, SEE_ALL_ROWS);
    check(
      "Load more during a Browse refresh is off until it ends, requests no chart page, and the next page appends once after it",
      Object.values(opened).every(Boolean) &&
        shownBefore === 20 &&
        refreshed &&
        pending &&
        clicked &&
        stillPending &&
        busyWhilePending &&
        pagesWhilePending.length === 0 &&
        settled &&
        rowsAfterRefresh === 20 &&
        more &&
        clickedAgain &&
        appended &&
        shown.length === 30 &&
        new Set(shown).size === 30,
      {
        opened,
        shownBefore,
        refreshed,
        pending,
        clicked,
        stillPending,
        busyWhilePending,
        pagesWhilePending,
        settled,
        rowsAfterRefresh,
        more,
        clickedAgain,
        rows: shown.length,
        unique: new Set(shown).size,
      },
    );
  } finally {
    await leaveSeeAll(page);
  }
}

/**
 * Load more in See all. Failure modes: the button is disabled or removed while
 * the page loads, so focus drops to the body; a second press reads again; the
 * last page removes the button and leaves focus on the body.
 */
async function seeAllMoreFocus(page, check) {
  await fixtureCall(page, "reset");
  try {
    const opened = await openTopSongsSeeAll(page);
    await fixtureCall(page, "configure", [
      { delayPaths: ["offset=20"], delayMs: 2000 },
    ]);
    const button = `document.querySelector(${q(SEE_ALL_LOAD_MORE)})`;
    const since = await requestCount(page);
    await page.evaluate(`${button}?.focus(); ${button}?.click(); return true;`);
    const loading = await waitFor(
      page,
      `Boolean(document.querySelector(".browse-see-all-view .browse-feedback"))`,
      4000,
    );
    const during = await page.evaluate(
      `const node = ${button};
       node?.click();
       return { focused: Boolean(node) && document.activeElement === node, disabled: node?.disabled ?? null, ariaDisabled: node?.getAttribute("aria-disabled") ?? null };`,
    );
    // Nothing to wait for: a second read would have started by now.
    await sleep(300);
    const reads = sinceOf(await snapshot(page), since).filter((item) =>
      String(item.path).includes("offset=20"),
    ).length;
    const appended = await waitFor(
      page,
      `document.querySelectorAll(${q(SEE_ALL_ROWS)}).length === 30 && !${button}`,
      8000,
    );
    const onNewRow = await waitFor(
      page,
      `document.activeElement === document.querySelectorAll(${q(SEE_ALL_ROWS)})[20]`,
      3000,
    );
    check(
      "See all Load more keeps focus while it loads, then moves to the first new song",
      Object.values(opened).every(Boolean) &&
        loading &&
        during.focused &&
        during.disabled === false &&
        during.ariaDisabled === "true" &&
        reads === 1 &&
        appended &&
        onNewRow,
      { opened, loading, during, reads, appended, onNewRow },
    );
  } finally {
    await leaveSeeAll(page);
  }
}

/**
 * Load more in Search's See all. Failure modes: as above; the page that loads
 * by itself as the list opens must keep the button too.
 */
async function searchMoreFocus(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  // An empty Search forgets held results, so the list starts at one page.
  await openHash(
    page,
    "#/search",
    `document.querySelector(${q(SEARCH_INPUT)})?.value === "" && !document.querySelector('button[aria-label="See all songs"]')`,
  );
  const ready = await openHash(
    page,
    "#/search?q=discovery",
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && Boolean(document.querySelector('button[aria-label="See all songs"]'))`,
    15_000,
  );
  const button = `document.querySelector(".search-see-all-view .search-see-all-more button")`;
  const rows = `document.querySelectorAll(".search-see-all-view button.search-row")`;
  try {
    await fixtureCall(page, "configure", [
      { delayPaths: ["/v1/catalog/us/search"], delayMs: 2000 },
    ]);
    const since = await requestCount(page);
    await page.evaluate(
      `document.querySelector('button[aria-label="See all songs"]').click(); return true;`,
    );
    // The new page takes focus first.
    const open = await waitFor(
      page,
      `${button} && document.activeElement?.tagName === "H1"`,
      4000,
    );
    const during = await page.evaluate(
      `const node = ${button};
       node?.focus();
       node?.click();
       return { focused: Boolean(node) && document.activeElement === node, disabled: node?.disabled ?? null, ariaDisabled: node?.getAttribute("aria-disabled") ?? null };`,
    );
    const appended = await waitFor(
      page,
      `${rows}.length === 12 && !${button}`,
      8000,
    );
    const onNewRow = await waitFor(
      page,
      `document.activeElement === ${rows}[10]`,
      3000,
    );
    const reads = sinceOf(await snapshot(page), since).filter(
      (item) => item.query?.types === "songs",
    ).length;
    check(
      "Search See all Load more keeps focus while it loads, then moves to the first new song",
      ready &&
        open &&
        during.focused &&
        during.disabled === false &&
        during.ariaDisabled === "true" &&
        appended &&
        onNewRow &&
        reads === 1,
      { ready, open, during, appended, onNewRow, reads },
    );
  } finally {
    await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);
    await home(page);
  }
}

/**
 * Catalog language. Failure modes: no `l` is sent because the storefront is
 * read from the wrong envelope field; an exact match for a later language
 * beats a base match for the first one (es, en-US gives en-US); a Chinese
 * region gets the other script or English; a language the storefront lacks is
 * sent anyway; Home recommendations are read without `l`, or other library
 * reads get one.
 */
async function catalogLanguage(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const ready = await openHash(
    page,
    "#/browse",
    `document.querySelectorAll(${q(`${BROWSE_SONGS} .library-track-row`)}).length > 0 && ${REFRESH_IDLE}`,
    15_000,
  );
  const useLanguages = (languages) =>
    page.evaluate(
      `Object.defineProperty(navigator, "languages", { configurable: true, get: () => ${q(languages)} }); return true;`,
    );
  const cases = [
    { languages: ["es", "en-US"], expected: "es-MX" },
    { languages: ["zh-HK", "en-US"], expected: "zh-Hant-TW" },
    { languages: ["zh-CN", "en-US"], expected: "zh-Hans-CN" },
    { languages: ["de-DE"], expected: null },
  ];
  const seen = [];
  try {
    for (const { languages, expected } of cases) {
      await useLanguages(languages);
      const since = await requestCount(page);
      await clickSelector(page, REFRESH_BUTTON);
      await waitFor(
        page,
        `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === "/v1/catalog/us/charts" && item.completedAt !== undefined) && ${REFRESH_IDLE}`,
        8000,
      );
      const chart = sinceOf(await snapshot(page), since).find(
        (item) => pathOnly(item) === "/v1/catalog/us/charts",
      );
      seen.push({
        languages,
        expected,
        sent: chart ? (chart.query?.l ?? null) : "no chart request",
      });
    }
    check(
      "catalog reads carry the storefront language that fits the preferred languages",
      ready && seen.every((item) => item.sent === item.expected),
      { ready, seen },
    );

    await useLanguages(["es", "en-US"]);
    await openHash(page, "#/home", `Boolean(${sectionFor("Recently Played")})`);
    const since = await requestCount(page);
    const refreshed = await waitFor(
      page,
      `(() => { const button = document.querySelector('button[aria-label="Refresh Home"]'); if (!(${idleRefresh('button[aria-label="Refresh Home"]')})) return false; button.click(); return true; })()`,
      15_000,
    );
    const answered = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === "/v1/me/recommendations" && item.completedAt !== undefined)`,
      15_000,
    );
    await sleep(500);
    const meReads = sinceOf(await snapshot(page), since).filter((item) =>
      pathOnly(item).startsWith("/v1/me/"),
    );
    const sent = meReads.map((item) => ({
      path: pathOnly(item),
      l: item.query?.l ?? null,
    }));
    const appleList =
      /^\/v1\/me\/(recommendations|recent|history\/heavy-rotation|music-summaries)(\/|$)/u;
    check(
      "Home reads Apple's own lists in that language, and library reads carry none",
      refreshed &&
        answered &&
        sent.some((item) => item.path.startsWith("/v1/me/recent/")) &&
        sent.some((item) => item.path === "/v1/me/music-summaries") &&
        sent.every(
          (item) => item.l === (appleList.test(item.path) ? "es-MX" : null),
        ),
      { refreshed, answered, sent },
    );
  } finally {
    // The own property shadows the built-in getter; removing it restores it.
    await page.evaluate(`delete navigator.languages; return true;`);
  }
}

/**
 * A second search that fails. Failure modes: the first term's rows stay under
 * the new term, where they can be played; no error is shown.
 */
async function failedSearch(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const ready = await openHash(
    page,
    "#/search?q=discovery",
    `location.hash === "#/search?q=discovery" && ${SEARCH_IDLE} && Boolean(document.querySelector("#search-source-tab-catalog"))`,
    15_000,
  );
  await page.evaluate(
    `document.querySelector("#search-source-tab-catalog")?.click(); return true;`,
  );
  const firstShown = await waitFor(
    page,
    `${SEARCH_IDLE} && document.querySelector("#search-source-panel")?.textContent.includes("Discovery Search Song 1") === true`,
    10_000,
  );
  try {
    await fixtureCall(page, "configure", [
      { rejectPaths: ["/v1/catalog/us/search"] },
    ]);
    const since = await requestCount(page);
    await typeInto(page, SEARCH_INPUT, "discovery again");
    const failed = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.error) && document.querySelector("#search-source-panel")?.textContent.includes("Search could not be completed") === true`,
      10_000,
    );
    const shown = await page.evaluate(`
      const panel = document.querySelector("#search-source-panel");
      return {
        rows: panel?.querySelectorAll(".search-row").length ?? null,
        oldResults: panel?.textContent.includes("Discovery Search") ?? null,
      };
    `);
    check(
      "a failed second search does not show the first search's results",
      ready && firstShown && failed && shown.rows === 0 && !shown.oldResults,
      { ready, firstShown, failed, ...shown },
    );
  } finally {
    await fixtureCall(page, "reset");
    await home(page);
  }
}

async function radioStations(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const ready = await openHash(
    page,
    "#/radio",
    `document.querySelectorAll('[role="group"][aria-labelledby="radio-genres-heading"] .browse-chip').length >= 2`,
    15_000,
  );
  const sinceChip = await requestCount(page);
  const chipClicked = await clickByText(page, ".browse-chip", "Pop");
  const shelf = await waitFor(
    page,
    `Boolean(${sectionFor("Pop Stations")})`,
    8000,
  );
  const cards = await textOf(page, ".home-discovery-card");
  const stationRequests = sinceOf(await snapshot(page), sinceChip).filter(
    (item) =>
      pathOnly(item) === "/v1/catalog/us/station-genres/sg-pop/stations",
  );
  check(
    "a genre chip opens its station shelf from station-genres",
    ready &&
      chipClicked &&
      shelf &&
      cards.some((text) => text.includes("Pop Station One")) &&
      cards.some((text) => text.includes("Pop Station Two")) &&
      stationRequests.length >= 1,
    { ready, chipClicked, shelf, cards, requests: pathsOf(stationRequests) },
  );

  await fixtureCall(page, "reset");
  const played = await page.evaluate(
    `const card = [...document.querySelectorAll(".home-discovery-card")].find((node) => node.textContent.includes("Pop Station One")); if (!card) return false; card.click(); return true;`,
  );
  const queued = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueue" && (item.options?.url === ${q(POP_STATION_URL)} || item.options?.station === "ra.genre-pop-1"))`,
    8000,
  );
  const withoutUrl = await page.evaluate(`
    const card = [...document.querySelectorAll(".home-discovery-card")].find((node) => node.textContent.includes("Pop Station Two"));
    return { found: Boolean(card), disabled: card ? card.disabled === true : null };
  `);
  const snap = await snapshot(page);
  check(
    "a station with a URL plays from its card, and one without has no Play",
    played && queued && withoutUrl.found && withoutUrl.disabled === true,
    {
      played,
      queued,
      withoutUrl,
      setQueue: snap.transitions
        .filter((item) => item.type === "setQueue")
        .at(-1),
    },
  );
}

/**
 * A genre's stations in more than one page. Failure modes: only the first page
 * is shown; a page is read twice.
 */
async function stationPages(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const ready = await openHash(
    page,
    "#/radio",
    `document.querySelectorAll('[role="group"][aria-labelledby="radio-genres-heading"] .browse-chip').length >= 2`,
    15_000,
  );
  await clickByText(page, ".browse-chip", "Rock");
  await waitFor(page, `Boolean(${sectionFor("Rock Stations")})`, 8000);
  await fixtureCall(page, "configure", [{ genreStationPageSize: 1 }]);
  const since = await requestCount(page);
  await clickByText(page, ".browse-chip", "Pop");
  const both = await waitFor(
    page,
    `["Pop Station One", "Pop Station Two"].every((name) => ${sectionFor("Pop Stations")}?.textContent.includes(name))`,
    8000,
  );
  const reads = sinceOf(await snapshot(page), since)
    .map((item) => item.path)
    .filter((path) => path.includes("/station-genres/sg-pop/stations"));
  check(
    "a genre's stations are followed past the first page",
    ready && both && reads.length === 2 && reads[1].includes("offset=1"),
    { ready, both, reads },
  );
  await fixtureCall(page, "reset");
}

async function liveText(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  await waitFor(
    page,
    `Boolean(document.querySelector(".player-track-links"))`,
    8000,
  );
  await fixtureCall(page, "setLive", [true]);
  await fixtureCall(page, "emitTimedMetadata", [
    { title: "Live Show", artist: "DJ Live" },
  ]);
  const shown = await waitFor(
    page,
    `[...document.querySelectorAll(${q(LIVE_TEXT)})].some((node) => node.textContent.includes("Live Show"))`,
    8000,
  );
  const politeness = await page.evaluate(
    `return document.querySelector(${q(LIVE_TEXT)})?.getAttribute("aria-live") ?? null;`,
  );
  await fixtureCall(page, "setCurrentTrack", ["song-c"]);
  const cleared = await waitFor(
    page,
    `!document.querySelector(${q(LIVE_TEXT)})`,
    8000,
  );
  check(
    "live radio text shows for a live item and clears when the item changes",
    shown && politeness === "polite" && cleared,
    { shown, politeness, cleared },
  );
}

async function curatorPages(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const groupsOf = `[...document.querySelectorAll('[data-curator-shelf="group"]')].map((shelf) => ({
    heading: shelf.querySelector("h2")?.textContent?.trim() ?? null,
    tiles: [...shelf.querySelectorAll(".library-card-copy strong")].map((node) => node.textContent.trim()),
  }))`;

  const appleReady = await openHash(
    page,
    "#/curator/apple.discovery-fixture?kind=apple",
    `document.querySelector(".curator-header h1")?.textContent?.trim() === "Apple Discovery Editors" && document.querySelectorAll('[data-curator-shelf="group"]').length === 1`,
    15_000,
  );
  const apple = await page.evaluate(`
    return { groups: ${groupsOf}, kind: document.querySelector(".curator-page")?.getAttribute("data-curator-kind") ?? null };
  `);
  const appleHero = await page.evaluate(CURATOR_HERO);
  check(
    "an Apple curator header blooms its artwork without leaking artist selectors",
    appleHero.present &&
      appleHero.classed === true &&
      appleHero.alt === "" &&
      appleHero.hidden === "true" &&
      appleHero.src?.includes("/64x64bb.jpg") === true &&
      appleHero.artistImages === 0 &&
      appleHero.copyInside === true &&
      appleHero.pageOverflowX <= 0,
    appleHero,
  );
  const appleBatch = (await snapshot(page)).requests.filter(
    (item) => pathOnly(item) === "/v1/catalog/us/playlists",
  );
  check(
    "an Apple curator shows its editorial group, resolved through the playlists batch",
    appleReady &&
      apple.kind === "apple" &&
      apple.groups.length === 1 &&
      apple.groups[0].heading === "Editors' Picks" &&
      apple.groups[0].tiles.includes("Discovery Editors Pick") &&
      appleBatch.some((item) =>
        String(item.query?.ids).includes("pl.discovery-apple-1"),
      ),
    {
      appleReady,
      apple,
      batches: appleBatch.map((item) => item.query?.ids ?? null),
    },
  );

  await fixtureCall(page, "reset");
  await home(page);
  // A non-Apple curator has no grouped view: its playlists are one flat shelf.
  const curatorReady = await openHash(
    page,
    "#/curator/cur.discovery-fixture?kind=curator",
    `document.querySelector(".curator-header h1")?.textContent?.trim() === "Discovery Curator" && document.querySelectorAll('[data-curator-shelf="playlists"] .library-card').length === 3`,
    15_000,
  );
  const flat = await textOf(
    page,
    '[data-curator-shelf="playlists"] .library-card-copy strong',
  );
  const flatHero = await page.evaluate(CURATOR_HERO);
  check(
    "a curator header blooms its artwork without leaking artist selectors",
    flatHero.present &&
      flatHero.classed === true &&
      flatHero.alt === "" &&
      flatHero.hidden === "true" &&
      flatHero.src?.includes("/64x64bb.jpg") === true &&
      flatHero.artistImages === 0 &&
      flatHero.copyInside === true &&
      flatHero.pageOverflowX <= 0,
    flatHero,
  );
  const batches = (await snapshot(page)).requests.filter(
    (item) => pathOnly(item) === "/v1/catalog/us/playlists",
  );
  const batchIds = batches.flatMap((item) =>
    String(item.query?.ids ?? "")
      .split(",")
      .filter(Boolean),
  );
  check(
    "a curator's flat playlist shelf lists its three playlists, and batches stay at 25 ids or fewer",
    curatorReady &&
      sameList(flat, [
        "Discovery Mix One",
        "Discovery Mix Two",
        "Discovery Featured One",
      ]) &&
      batches.every(
        (item) => String(item.query?.ids).split(",").length <= 25,
      ) &&
      [
        "pl.discovery-curated-1",
        "pl.discovery-curated-2",
        "pl.discovery-featured-1",
      ].every((id) => batchIds.includes(id)),
    {
      curatorReady,
      flat,
      batchSizes: batches.map(
        (item) => String(item.query?.ids).split(",").length,
      ),
    },
  );

  const tileClicked = await page.evaluate(
    `const card = [...document.querySelectorAll('[data-curator-shelf] .library-card')].find((node) => node.textContent.includes("Discovery Mix One")); if (!card) return false; card.click(); return true;`,
  );
  const playlistOpen = await waitFor(
    page,
    `location.hash.startsWith("#/playlist/pl.discovery-curated-1") && document.querySelectorAll("button.library-track-row").length === 2`,
    12_000,
  );
  const playlistRows = await textOf(page, "button.library-track-row");
  check(
    "a curator's playlist opens and lists its tracks (no dead link)",
    tileClicked &&
      playlistOpen &&
      playlistRows.every((text) => text.includes("Discovery Mix One Track")),
    {
      tileClicked,
      playlistOpen,
      rows: playlistRows,
      hash: await page.evaluate("return location.hash"),
    },
  );

  await fixtureCall(page, "reset");
  await home(page);
  const linkReady = await openHash(
    page,
    "#/playlist/pl.discovery-apple-1?source=catalog",
    `Boolean(document.querySelector(".library-detail-meta .curator-link"))`,
    15_000,
  );
  const linkText = await page.evaluate(
    `return document.querySelector(".library-detail-meta .curator-link")?.textContent.trim() ?? null;`,
  );
  const linkClicked = await page.evaluate(
    `const link = document.querySelector(".library-detail-meta .curator-link"); if (!link) return false; link.click(); return true;`,
  );
  const linkOpened = await waitFor(
    page,
    `location.hash.startsWith("#/curator/apple.discovery-fixture?kind=apple")`,
    8000,
  );
  check(
    "a playlist's curator link opens the curator page",
    linkReady &&
      linkText === "Curated by Apple Discovery Editors" &&
      linkClicked &&
      linkOpened,
    { linkReady, linkText, linkClicked, linkOpened },
  );

  await home(page);
  await patchMusic(
    page,
    `if (String(query?.include ?? "").split(",").includes("curator") && String(path).includes("/playlists/pl.discovery-apple-1")) {
      const data = JSON.parse(JSON.stringify(response.data));
      data.data[0].attributes.curatorName = "Fixture Activity";
      data.data[0].relationships = { ...data.data[0].relationships, curators: undefined, curator: { data: [{ id: "act-fixture-1", type: "activities" }] } };
      response = { ...response, data };
    }`,
  );
  try {
    // The saved playlist shows first; wait until the refreshed response lands.
    const ready = await openHash(
      page,
      "#/playlist/pl.discovery-apple-1?source=catalog",
      `document.querySelector(".library-detail-meta .curator-link")?.textContent.trim() === "Curated by Fixture Activity"`,
      15_000,
    );
    const clicked = await page.evaluate(
      `const link = document.querySelector(".library-detail-meta .curator-link"); if (!link) return false; link.click(); return true;`,
    );
    const listed = await waitFor(
      page,
      `location.hash === "#/activity/act-fixture-1" && document.querySelectorAll('[aria-label="Activity playlists"] .library-card').length > 0`,
      10_000,
    );
    check(
      "a playlist curated by an activity links to the activity page",
      ready && clicked && listed,
      {
        ready,
        clicked,
        listed,
        hash: await page.evaluate("return location.hash;"),
      },
    );
  } finally {
    await unpatchMusic(page);
    await home(page);
  }
}

async function homeLists(page, check) {
  await fixtureCall(page, "reset");
  const ready = await openHash(
    page,
    "#/home",
    `Boolean(${sectionFor("Recently Played")})`,
    15_000,
  );
  // Home loads once per session, so Refresh is what reads the fixture again.
  await fixtureCall(page, "reset");
  await page.evaluate(
    `document.querySelector('button[aria-label="Refresh Home"]')?.click(); return true;`,
  );
  const reloaded = await waitFor(
    page,
    `(() => {
      const requests = window.__ARLET_E2E_MUSIC__.snapshot().requests.filter(
        (item) => item.path.split("?")[0] === "/v1/me/recent/played",
      );
      return requests.length >= 2 && requests.every((item) => item.completedAt || item.error);
    })() && document.querySelectorAll("section.home-recommendation-group h3").length >= 3`,
    15_000,
  );
  const recent = await page.evaluate(`
    const section = ${sectionFor("Recently Played")};
    if (!section) return null;
    const cards = [...section.querySelectorAll(".home-discovery-card")].map((card) => ({
      text: card.textContent.trim(),
      play: Boolean(card.closest(".card-shell")?.querySelector(".card-action-play")),
      menu: Boolean(card.closest(".card-shell")?.querySelector(".card-action-more")),
    }));
    return { cards, recentPlaylists: Boolean(${sectionFor("Recent Playlists")}) };
  `);
  const snap = await snapshot(page);
  const recentRequests = snap.requests.filter(
    (item) => pathOnly(item) === "/v1/me/recent/played",
  );
  const stationCards = (recent?.cards ?? []).filter((card) =>
    card.text.includes("Discovery Station One"),
  );
  check(
    "Home shows Recently Played with albums and stations, and station cards have no menu",
    ready &&
      reloaded &&
      recent !== null &&
      (recent.cards ?? []).some((card) =>
        card.text.includes("Fixture Discovery Album"),
      ) &&
      stationCards.length === 1 &&
      stationCards.every((card) => card.play === true && card.menu === false) &&
      recent.recentPlaylists === false &&
      recentRequests.length === 2 &&
      recentRequests.some((item) => item.path.includes("offset=4")),
    {
      ready,
      cards: recent?.cards?.map((card) => card.text),
      recentPlaylists: recent?.recentPlaylists,
      recentRequests: pathsOf(recentRequests),
    },
  );

  const heavy = await page.evaluate(`
    const section = ${sectionFor("Heavy Rotation")};
    return section ? [...section.querySelectorAll(".home-discovery-card")].map((card) => card.textContent.trim()) : null;
  `);
  check(
    "Heavy Rotation keeps stations, albums and playlists unfiltered",
    heavy !== null &&
      heavy.some((text) => text.includes("Pop Station One")) &&
      heavy.some((text) => text.includes("Heavy Rotation Album")) &&
      heavy.some((text) => text.includes("Discovery Featured One")),
    { heavy },
  );

  const groups = await page.evaluate(`
    return [...document.querySelectorAll("section.home-recommendation-group")].map((node) => ({
      heading: node.querySelector("h3")?.textContent?.trim() ?? null,
      text: node.textContent,
    }));
  `);
  const byHeading = (title) => groups.find((group) => group.heading === title);
  const nested = byHeading("Nested Picks");
  const mixed = byHeading("Mixed Picks");
  check(
    "a nested recommendation group becomes its own titled shelf",
    ["Discovery Albums", "Mixed Picks", "Nested Picks"].every((title) =>
      Boolean(byHeading(title)),
    ) &&
      Boolean(nested?.text.includes("Nested Album Three")) &&
      mixed?.text.includes("Discovery Station One") === true &&
      mixed?.text.includes("Nested Album Three") === false,
    { headings: groups.map((group) => group.heading) },
  );
}

async function playbackEvents(page, check, dataDir) {
  await fixtureCall(page, "reset");
  await home(page);
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  await waitFor(page, `Boolean(document.querySelector(${q(SEEK)}))`, 8000);

  await fixtureCall(page, "emitPlaybackTime", [0, 0]);
  const late = await waitFor(
    page,
    `document.querySelector(${q(SEEK)})?.disabled === true`,
    4000,
  );
  await fixtureCall(page, "emitPlaybackDuration", [240]);
  const enabled = await waitFor(
    page,
    `Boolean(document.querySelector(${q(SEEK)})) && document.querySelector(${q(SEEK)}).disabled === false`,
    4000,
  );
  const seekText = await page.evaluate(
    `return document.querySelector(${q(SEEK)})?.getAttribute("aria-valuetext") ?? null;`,
  );
  check(
    "a late duration enables seek and shows the total",
    late && enabled && String(seekText).includes("4:00"),
    { late, enabled, seekText },
  );

  const before = (await snapshot(page)).transitions.filter(
    (item) => item.type === "volume",
  ).length;
  await fixtureCall(page, "emitPlaybackVolume", [0.4]);
  const shown = await waitFor(
    page,
    `document.querySelector(${q(VOLUME)})?.getAttribute("aria-valuetext") === "40%"`,
    4000,
  );
  const saved = await waitForSavedVolume(
    path.join(dataDir, "settings.json"),
    0.4,
    4000,
  );
  await sleep(600);
  const writes =
    (await snapshot(page)).transitions.filter((item) => item.type === "volume")
      .length - before;
  check(
    "an external volume change shows, saves to settings, and does not loop",
    shown && saved.saved && writes === 1,
    { shown, saved, writes },
  );
}

const SIGNED_IN_BUTTON = `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign out")`;
const SIGN_IN_BUTTON_READY = `[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in" && !node.disabled)`;

/**
 * Restores the fixture's authorization, then signs the app back in through
 * Settings as a user would. Skips the click when already signed in. Never
 * throws: a failure is returned in `error` for the check in `finally`.
 */
async function restoreSignedIn(page) {
  const detail = {
    alreadySignedIn: false,
    signInClicked: false,
    signedIn: false,
    authorized: null,
    error: null,
  };
  try {
    await fixtureCall(page, "emitAuthorizationStatus", [true]);
    await fixtureCall(page, "reset");
    await openHash(
      page,
      "#/settings",
      `${SIGN_IN_BUTTON_READY} || ${SIGNED_IN_BUTTON}`,
      10_000,
    );
    detail.alreadySignedIn = await page.evaluate(`return ${SIGNED_IN_BUTTON};`);
    if (!detail.alreadySignedIn) {
      detail.signInClicked = await page.evaluate(`
        const button = [...document.querySelectorAll("button")]
          .find((node) => node.textContent.trim() === "Sign in" && !node.disabled);
        if (!button) return false;
        button.click();
        return true;`);
      detail.signedIn =
        detail.signInClicked && (await waitFor(page, SIGNED_IN_BUTTON, 15_000));
    } else {
      detail.signedIn = true;
    }
    detail.authorized = (await snapshot(page)).authorized === true;
  } catch (error) {
    detail.error = String(error?.message ?? error);
  }
  return detail;
}

/** What the page shows as a whole-page state: its headings and buttons. */
const PAGE_STATE = `(() => {
  const root = document.querySelector(".content-scroll");
  const headings = [...(root?.querySelectorAll("h1") ?? [])];
  return {
    h1: headings.map((node) => node.textContent.trim()),
    focused: headings.includes(document.activeElement),
    buttons: [...(root?.querySelectorAll("button") ?? [])].map((node) => node.textContent.trim()),
  };
})()`;

async function openState(page, hash, title) {
  await openHash(
    page,
    hash,
    `[...document.querySelectorAll(".content-scroll h1")].some((node) => node.textContent.trim() === ${q(title)})`,
    12_000,
  );
  await waitFor(page, `${PAGE_STATE}.focused`, 3000);
  return page.evaluate(`return ${PAGE_STATE};`);
}

/**
 * Signed-out and offline pages. Failure modes: the state has no h1, so route
 * focus has no heading; offline asks for a sign-in; "Sign in" stays enabled and
 * keeps its label while a sign-in is pending.
 */
async function signedOutPages(page, check) {
  const routes = [
    ["#/browse", "Sign in to browse Apple Music"],
    ["#/radio", "Sign in to listen to Radio"],
    [
      "#/curator/cur.discovery-fixture?kind=curator",
      "Sign in to open this curator",
    ],
    ["#/label/rl-fixture-1", "Sign in to open this record label"],
    ["#/activity/act-fixture-1", "Sign in to open this activity"],
  ];
  const signedOut = [];
  for (const [hash, title] of routes) {
    await home(page);
    signedOut.push({ title, ...(await openState(page, hash, title)) });
  }
  check(
    "each signed-out page has one h1, which takes focus on arrival",
    signedOut.every(
      (item) =>
        sameList(item.h1, [item.title]) &&
        item.focused &&
        item.buttons.includes("Sign in"),
    ),
    { signedOut },
  );

  const offline = [];
  try {
    await page.evaluate(
      `Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false }); window.dispatchEvent(new Event("offline")); return true;`,
    );
    for (const [hash] of routes) {
      await home(page);
      offline.push({
        hash,
        ...(await openState(page, hash, "You're offline")),
      });
    }
  } finally {
    await page.evaluate(
      `delete navigator.onLine; window.dispatchEvent(new Event("online")); return true;`,
    );
  }
  check(
    "offline pages say so and do not ask for a sign-in",
    offline.every(
      (item) =>
        sameList(item.h1, ["You're offline"]) &&
        !item.buttons.includes("Sign in"),
    ),
    { offline },
  );

  await home(page);
  await waitFor(page, `Boolean(document.querySelector(".welcome-card"))`, 8000);
  const welcome = await page.evaluate(
    `return [...document.querySelectorAll(".welcome-actions button")].map((node) => node.textContent.trim());`,
  );
  check(
    "the welcome offers only sign-in, not a page that asks for it",
    sameList(welcome, ["Sign in to Apple Music"]),
    { welcome },
  );

  const signInButton = `(() => { const button = document.querySelector(".content-scroll .empty-action .primary-button"); return button ? { text: button.textContent.trim(), disabled: button.disabled } : null; })()`;
  const pending = {};
  try {
    await fixtureCall(page, "configure", [{ hangAuthorize: true }]);
    await home(page);
    await openState(page, "#/browse", "Sign in to browse Apple Music");
    await page.evaluate(
      `document.querySelector(".content-scroll .empty-action .primary-button")?.click(); return true;`,
    );
    await waitFor(page, `${signInButton}?.disabled`, 5000);
    pending.browse = await page.evaluate(`return ${signInButton};`);
    await home(page);
    await openState(page, "#/radio", "Sign in to listen to Radio");
    pending.radio = await page.evaluate(`return ${signInButton};`);
  } finally {
    await fixtureCall(page, "releaseAuthorize");
    await fixtureCall(page, "configure", [{ hangAuthorize: false }]);
  }
  check(
    "Browse and Radio Sign in is off and says Signing in… while pending",
    [pending.browse, pending.radio].every(
      (button) => button?.disabled === true && button.text === "Signing in…",
    ),
    pending,
  );
}

/**
 * Refresh while busy. Failure modes: the button is disabled, so focus drops to
 * the page body; a second press reads again; the button never leaves busy.
 */
async function busyRefresh(page, check) {
  const cases = [
    ["#/home", "Refresh Home", "/v1/me/recommendations"],
    ["#/browse", "Refresh Browse", "/v1/catalog/us/charts"],
    ["#/radio", "Refresh Radio", "/v1/me/recent/radio-stations"],
  ];
  const results = [];
  for (const [hash, label, held] of cases) {
    await fixtureCall(page, "reset");
    const selector = `button[aria-label="${label}"]`;
    const button = `document.querySelector(${q(selector)})`;
    const ready = await openHash(page, hash, idleRefresh(selector), 15_000);
    await fixtureCall(page, "configure", [
      { delayPaths: [held], delayMs: 2000 },
    ]);
    const since = await requestCount(page);
    await page.evaluate(`${button}.focus(); ${button}.click(); return true;`);
    const busy = await waitFor(
      page,
      `${button}?.getAttribute("aria-disabled") === "true"`,
      3000,
    );
    const during = await page.evaluate(
      `return { focused: document.activeElement === ${button}, disabled: ${button}.disabled };`,
    );
    await page.evaluate(`${button}.click(); return true;`);
    // Nothing to wait for: a second read would have started by now.
    await sleep(300);
    const reads = sinceOf(await snapshot(page), since).filter(
      (item) => pathOnly(item) === held,
    ).length;
    await fixtureCall(page, "configure", [{ delayPaths: [] }]);
    const settled = await waitFor(page, idleRefresh(selector), 10_000);
    const kept = await page.evaluate(
      `return document.activeElement === ${button};`,
    );
    results.push({ label, ready, busy, ...during, reads, settled, kept });
  }
  await fixtureCall(page, "reset");
  check(
    "Refresh on Home, Browse and Radio keeps focus while busy and reads once",
    results.every(
      (item) =>
        item.ready &&
        item.busy &&
        item.focused &&
        item.disabled === false &&
        item.reads === 1 &&
        item.settled &&
        item.kept,
    ),
    { results },
  );
}

/** Rewrites MusicKit responses; `body` changes `response` for `path`. */
function patchMusic(page, body) {
  return page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const real = api.music;
    window.__ARLET_E2E_UNPATCH__ = () => { api.music = real; };
    api.music = async (path, query, options) => {
      let response = await real.call(api, path, query, options);
      ${body}
      return response;
    };
    return true;`);
}

/** As patchMusic, but `body` answers or refuses before the fixture is asked. */
function answerMusic(page, body) {
  return page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const real = api.music;
    window.__ARLET_E2E_UNPATCH__ = () => { api.music = real; };
    api.music = async (path, query, options) => {
      ${body}
      return real.call(api, path, query, options);
    };
    return true;`);
}

const unpatchMusic = (page) =>
  page.evaluate(
    `window.__ARLET_E2E_UNPATCH__?.(); delete window.__ARLET_E2E_UNPATCH__; return true;`,
  );

/**
 * A genre whose charts fail, and See all. Failure modes: the error replaces the
 * genre picker, so no other genre can be chosen; "Try again" or "Back to
 * Browse" leaves focus on the page body; one item reads "All 1 songs are shown."
 */
async function browseGenreFailure(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const rows = `document.querySelectorAll(${q(`${BROWSE_SONGS} .library-track-row`)})`;
  const onHeading = `document.activeElement === document.querySelector(".content-scroll h1")`;
  const songsInclude = (text) =>
    `[...${rows}].some((node) => node.textContent.includes(${q(text)}))`;
  const ready = await openHash(
    page,
    "#/browse",
    `Boolean(document.querySelector("#browse-genre option[value='14']")) && ${rows}.length > 0 && ${REFRESH_IDLE}`,
    15_000,
  );
  try {
    const style = await page.evaluate(
      `const style = getComputedStyle(document.querySelector("#browse-genre")); return { border: style.borderTopWidth, height: style.minHeight };`,
    );
    check(
      "the Browse genre picker is styled like the Library selects",
      ready && style.border === "1px" && style.height === "34px",
      style,
    );
    await fixtureCall(page, "configure", [
      { rejectPaths: ["/v1/catalog/us/charts"] },
    ]);
    await setSelect(page, "#browse-genre", "14");
    const failed = await waitFor(
      page,
      `document.querySelector(".content-scroll .empty-state h2")?.textContent === "Browse could not be loaded"`,
      10_000,
    );
    const kept = await page.evaluate(`return {
      h1: document.querySelector(".content-scroll h1")?.textContent.trim() ?? null,
      genre: document.querySelector("#browse-genre")?.value ?? null,
      options: document.querySelectorAll("#browse-genre option").length,
      note: Boolean(document.querySelector(".content-scroll .library-stale-note")),
    };`);
    await fixtureCall(page, "configure", [{ rejectPaths: [] }]);
    await page.evaluate(
      `const button = document.querySelector(".content-scroll .empty-action button"); button?.focus(); button?.click(); return true;`,
    );
    const retried = await waitFor(
      page,
      songsInclude("Pop Chart Song 1"),
      10_000,
    );
    const retryFocus = await page.evaluate(`return ${onHeading};`);
    check(
      "a failed genre keeps the heading and picker, and Try again focuses the heading",
      failed &&
        kept.h1 === "Browse" &&
        kept.genre === "14" &&
        kept.options > 1 &&
        !kept.note &&
        retried &&
        retryFocus,
      { failed, kept, retried, retryFocus },
    );

    await patchMusic(
      page,
      `if (String(path).endsWith("/charts")) {
        const data = JSON.parse(JSON.stringify(response.data));
        const songs = data.results.songs[0];
        songs.data = songs.data.slice(0, 1);
        delete songs.next;
        response = { ...response, data };
      }`,
    );
    await clickSelector(page, REFRESH_BUTTON);
    const single = await waitFor(
      page,
      `${rows}.length === 1 && ${REFRESH_IDLE}`,
      10_000,
    );
    await page.evaluate(
      `const button = document.querySelector(${q(TOP_SONGS_SEE_ALL)}); button?.focus(); button?.click(); return true;`,
    );
    await waitFor(
      page,
      `Boolean(document.querySelector(".browse-see-all-end"))`,
      8000,
    );
    const end = await page.evaluate(
      `return document.querySelector(".browse-see-all-end")?.textContent.trim() ?? null;`,
    );
    await page.evaluate(
      `const button = document.querySelector(".browse-see-all-view .secondary-button"); button?.focus(); button?.click(); return true;`,
    );
    const closed = await waitFor(
      page,
      `!document.querySelector(".browse-see-all-view")`,
      8000,
    );
    const backFocus = await waitFor(
      page,
      `document.activeElement === document.querySelector(${q(TOP_SONGS_SEE_ALL)})`,
      3000,
    );
    check(
      "See all with one song says so, and Back to Browse returns to See all",
      single && end === "The only top song is shown." && closed && backFocus,
      { single, end, closed, backFocus },
    );
  } finally {
    await unpatchMusic(page);
    await fixtureCall(page, "reset");
    await setSelect(page, "#browse-genre", "");
    await waitFor(page, songsInclude("Chart Song 1"), 10_000);
  }
}

/**
 * Radio shelves. Failure modes: one failed shelf is reported twice; a total
 * failure says only some stations failed; a station that is not personal is
 * not called "Station"; card grids are not lists; the genre chips touch
 * the heading below.
 */
async function radioShelves(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const refreshButton = 'button[aria-label="Refresh Radio"]';
  const recentPath = "/v1/me/recent/radio-stations";
  const notes = () => textOf(page, ".content-scroll .library-stale-note");
  const refresh = async (ready) => {
    await waitFor(page, idleRefresh(refreshButton), 10_000);
    await clickSelector(page, refreshButton);
    return waitFor(page, `(${ready}) && ${idleRefresh(refreshButton)}`, 10_000);
  };
  const noteStarts = (text) =>
    `[...document.querySelectorAll(".content-scroll .library-stale-note")].some((node) => node.textContent.startsWith(${q(text)}))`;
  const noNotes = `!document.querySelector(".content-scroll .library-stale-note")`;
  await openHash(page, "#/radio", idleRefresh(refreshButton), 15_000);
  try {
    // The fixture account has no stations in these shelves.
    await refresh(noNotes);
    await fixtureCall(page, "configure", [{ rejectPaths: [recentPath] }]);
    const unavailable = await refresh(
      noteStarts("Recently Played Stations unavailable"),
    );
    const once = await notes();
    check(
      "a failed Radio shelf with nothing to show is reported once",
      unavailable && once.length === 1,
      { unavailable, notes: once },
    );

    await fixtureCall(page, "configure", [{ rejectPaths: [] }]);
    await patchMusic(
      page,
      `const station = (id, name) => ({ id, type: "stations", attributes: { name, url: "https://music.apple.com/us/station/e2e/" + id } });
      if (String(path) === "/v1/catalog/us/stations") {
        response = { data: { data: [query?.["filter[identity]"]
          ? station("ra.e2e-personal", "E2E Personal")
          : station("ra.e2e-live", "E2E Live")] } };
      }
      if (String(path) === ${q(recentPath)}) {
        const described = station("ra.e2e-described", "E2E Described");
        described.attributes.editorialNotes = { short: "<b>Night</b> shows<br>&amp; more" };
        const broadcast = station("ra.e2e-broadcast", "E2E Broadcast");
        broadcast.attributes.streamingRadioSubType = "Shoutcast";
        broadcast.attributes.stationProviderName = "E2E Radio Co";
        response = { data: { data: [station("ra.e2e-recent", "E2E Recent"), described, broadcast] } };
      }`,
    );
    const filled = await refresh(
      `document.querySelector(".content-scroll")?.textContent.includes("E2E Recent")`,
    );
    const shelves = await page.evaluate(`
      const chips = document.querySelector('section[aria-labelledby="radio-genres-heading"]');
      const grids = [...document.querySelectorAll(".content-scroll .home-discovery-grid")];
      return {
        subtitles: Object.fromEntries([...document.querySelectorAll(".content-scroll .home-discovery-card")].map((card) => [card.querySelector("strong")?.textContent, card.querySelector("small")?.textContent])),
        lists: grids.length > 0 && grids.every((grid) => grid.getAttribute("role") === "list" && [...grid.children].every((child) => child.getAttribute("role") === "listitem")),
        gap: chips?.nextElementSibling ? Math.round(chips.nextElementSibling.getBoundingClientRect().top - chips.getBoundingClientRect().bottom) : null,
      };`);
    check(
      "a station that is not live is called Station, personal or not",
      filled &&
        shelves.subtitles["E2E Personal"] === "Station" &&
        shelves.subtitles["E2E Live"] === "Live radio" &&
        shelves.subtitles["E2E Recent"] === "Station",
      { filled, subtitles: shelves.subtitles },
    );
    check(
      "a station card shows Apple's editorial text as one plain line",
      filled && shelves.subtitles["E2E Described"] === "Night shows & more",
      { filled, subtitles: shelves.subtitles },
    );
    check(
      "a broadcast station from another provider is not offered",
      filled &&
        "E2E Described" in shelves.subtitles &&
        !("E2E Broadcast" in shelves.subtitles),
      { filled, subtitles: shelves.subtitles },
    );
    check(
      "Radio card grids are lists, and the genre chips keep space below",
      shelves.lists && shelves.gap >= 16,
      { lists: shelves.lists, gap: shelves.gap },
    );

    await fixtureCall(page, "configure", [{ rejectPaths: [recentPath] }]);
    const some = await refresh(
      noteStarts("Refresh failed. Some stations show saved data."),
    );
    const someNotes = await notes();
    await fixtureCall(page, "configure", [
      { rejectPaths: [recentPath, "/v1/catalog/us/stations"] },
    ]);
    const all = await refresh(
      noteStarts("Refresh failed. Showing saved stations."),
    );
    const allNotes = await notes();
    check(
      "saved Radio shelves get one note that says whether some or all failed",
      some && someNotes.length === 1 && all && allNotes.length === 1,
      { some, someNotes, all, allNotes },
    );
  } finally {
    await unpatchMusic(page);
    await fixtureCall(page, "reset");
    await refresh(noNotes);
  }
}

const OFFLINE_START_KEY = "arlet-e2e-offline-start";

/**
 * A start with MusicKit out of reach and a saved library. Failure modes: Home
 * shows the sign-in welcome under the cached-library banner; Browse, Radio and
 * the catalog pages ask for a sign-in.
 */
async function offlineStart(page, check) {
  await fixtureCall(page, "reset");
  // A library read, so the saved copy that offline mode needs exists.
  await openHash(
    page,
    "#/library/songs",
    `Boolean(document.querySelector(".library-track-row"))`,
    15_000,
  );
  await home(page);
  let injection;
  try {
    injection = await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `if (window.MusicKit && sessionStorage.getItem(${q(OFFLINE_START_KEY)})) window.MusicKit.configure = () => { throw new Error("Offline start (E2E)."); };`,
    });
    await page.evaluate(
      `sessionStorage.setItem(${q(OFFLINE_START_KEY)}, "1"); return true;`,
    );
    await page.send("Page.reload", { ignoreCache: true });
    await sleep(1000);
    const banner = await waitFor(
      page,
      `Boolean(document.querySelector(".offline-banner"))`,
      30_000,
    );
    const title = "Arlet can't connect to Apple Music right now";
    const onHome = await page.evaluate(`return {
      welcome: Boolean(document.querySelector(".welcome-card")),
      state: document.querySelector(".content-scroll .empty-state h2")?.textContent ?? null,
    };`);
    const pages = [];
    for (const hash of [
      "#/browse",
      "#/radio",
      "#/curator/cur.discovery-fixture?kind=curator",
      "#/label/rl-fixture-1",
    ]) {
      pages.push({ hash, ...(await openState(page, hash, title)) });
    }
    check(
      "an offline start shows the offline state, not a welcome or sign-in",
      banner &&
        !onHome.welcome &&
        onHome.state === title &&
        pages.every(
          (item) =>
            sameList(item.h1, [title]) && !item.buttons.includes("Sign in"),
        ),
      { banner, onHome, pages },
    );
  } finally {
    await page.evaluate(
      `sessionStorage.removeItem(${q(OFFLINE_START_KEY)}); sessionStorage.removeItem("arlet-musickit-recovery-attempt"); location.hash = "#/home"; return true;`,
    );
    if (injection) {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", {
        identifier: injection.identifier,
      });
    }
    await page.send("Page.reload", { ignoreCache: true });
    await sleep(1000);
    await waitFor(
      page,
      `Boolean(window.__ARLET_E2E_MUSIC__) && document.querySelector(".titlebar-status")?.textContent.includes("Connected") === true`,
      30_000,
    );
    await leaveNoParkedQueue(page);
  }
}

async function externalSignOut(page, check) {
  try {
    await fixtureCall(page, "reset");
    // Recent-search suggestions require authorization and the catalog source.
    // Establish both explicitly because earlier scenarios change auth state.
    await fixtureCall(page, "emitAuthorizationStatus", [true]);
    await home(page);
    const searchReady = await openHash(
      page,
      "#/search",
      "Boolean(document.querySelector(" +
        q(SEARCH_INPUT) +
        ")) && Boolean(document.querySelector('#search-source-tab-catalog'))",
    );
    let catalogSelected = await page.evaluate(
      "return document.querySelector('#search-source-tab-catalog')?.getAttribute('aria-selected') === 'true';",
    );
    if (searchReady && !catalogSelected) {
      await page.evaluate(
        "document.querySelector('#search-source-tab-catalog')?.click(); return true;",
      );
      catalogSelected = await waitFor(
        page,
        "document.querySelector('#search-source-tab-catalog')?.getAttribute('aria-selected') === 'true'",
        5000,
      );
    }
    const authorizationReady = await waitFor(
      page,
      FIXTURE +
        ".snapshot().authorized === true && Boolean(document.querySelector('#search-source-tab-catalog'))",
      5000,
    );
    await typeInto(page, SEARCH_INPUT, "discovery");
    await page.evaluate(
      "window.__ARLET_E2E_DISCOVERY_SUBMITTED__ = false;" +
        "const form = document.querySelector('.search-form');" +
        "form?.addEventListener('submit', () => { window.__ARLET_E2E_DISCOVERY_SUBMITTED__ = true; }, { once: true });" +
        "form?.requestSubmit(); return true;",
    );
    const searchSettled = await waitFor(
      page,
      "window.__ARLET_E2E_DISCOVERY_SUBMITTED__ === true && " +
        "location.hash.includes('q=discovery') && " +
        "document.querySelector(" +
        q(SEARCH_INPUT) +
        ")?.value === 'discovery' && " +
        "(() => { try { return JSON.parse(localStorage.getItem(" +
        q(RECENT_KEY) +
        ") ?? '[]').includes('discovery'); } catch { return false; } })() && " +
        "document.querySelector('#search-source-tab-catalog')?.getAttribute('aria-selected') === 'true' && " +
        "document.querySelector('#search-source-panel')?.getAttribute('aria-busy') !== 'true' && " +
        "Boolean(document.querySelector('.search-top-section .search-tile-featured'))",
      15_000,
    );
    const settledSearch = await page.evaluate(
      "let recents = []; try { recents = JSON.parse(localStorage.getItem(" +
        q(RECENT_KEY) +
        ") ?? '[]'); } catch {} return {" +
        " submitted: window.__ARLET_E2E_DISCOVERY_SUBMITTED__ === true," +
        " route: location.hash," +
        " input: document.querySelector(" +
        q(SEARCH_INPUT) +
        ")?.value ?? null," +
        " storedTerm: recents.includes('discovery')," +
        " authorization: " +
        FIXTURE +
        ".snapshot().authorized === true," +
        " catalogSelected: document.querySelector('#search-source-tab-catalog')?.getAttribute('aria-selected') === 'true'," +
        " resultReady: Boolean(document.querySelector('.search-top-section .search-tile-featured')) };",
    );
    const recentBefore = await page.evaluate(
      "return localStorage.getItem(" + q(RECENT_KEY) + ");",
    );
    // Clear through SearchView and verify its route and input are both empty
    // before reopening recent searches through the focus path.
    const clearClicked = await page.evaluate(
      "const button = document.querySelector('.search-form .clear-search[aria-label=\"Clear search\"]'); " +
        "if (!button || button.disabled) return false; button.click(); return true;",
    );
    const clearSettled = await waitFor(
      page,
      "location.hash === '#/search' && " +
        "document.querySelector(" +
        q(SEARCH_INPUT) +
        ")?.value === '' && " +
        FIXTURE +
        ".snapshot().authorized === true && " +
        "document.querySelector('#search-source-tab-catalog')?.getAttribute('aria-selected') === 'true' && " +
        "(() => { try { return JSON.parse(localStorage.getItem(" +
        q(RECENT_KEY) +
        ") ?? '[]').includes('discovery'); } catch { return false; } })()",
      10_000,
    );
    const clearState = await page.evaluate(
      "let recents = []; try { recents = JSON.parse(localStorage.getItem(" +
        q(RECENT_KEY) +
        ") ?? '[]'); } catch {} const input = document.querySelector(" +
        q(SEARCH_INPUT) +
        "); return { route: location.hash, input: input?.value ?? null, " +
        "authorized: " +
        FIXTURE +
        ".snapshot().authorized === true, catalogSelected: document.querySelector('#search-source-tab-catalog')?.getAttribute('aria-selected') === 'true', storedTerm: recents.includes('discovery') };",
    );
    const focusReopened = await page.evaluate(
      "const input = document.querySelector(" +
        q(SEARCH_INPUT) +
        "); if (!input || input.value !== '') return false; " +
        "input.blur(); input.focus(); return document.activeElement === input;",
    );
    const recentShown = await waitFor(
      page,
      "document.activeElement === document.querySelector(" +
        q(SEARCH_INPUT) +
        ") && document.querySelector(" +
        q(SEARCH_INPUT) +
        ")?.value === '' && document.querySelector(" +
        q(SEARCH_INPUT) +
        ")?.getAttribute('aria-expanded') === 'true' && " +
        "[...document.querySelectorAll(" +
        q(SUGGESTION_OPTIONS) +
        ")].some((node) => node.querySelector('.search-suggestion-copy > span')?.textContent === 'discovery' && node.querySelector('.search-suggestion-remove'))",
      6000,
    );
    const recentRows = await page.evaluate(
      "return [...document.querySelectorAll(" +
        q(SUGGESTION_OPTIONS) +
        ")].map((node) => ({ " +
        "label: node.querySelector('.search-suggestion-copy > span')?.textContent ?? null, " +
        "art: Boolean(node.querySelector('.search-suggestion-art')), " +
        "removable: Boolean(node.querySelector('.search-suggestion-remove')) }));",
    );
    check(
      "recent searches stay text-only with no thumbnail",
      searchReady &&
        authorizationReady &&
        catalogSelected &&
        searchSettled &&
        clearClicked &&
        clearSettled &&
        focusReopened &&
        recentShown &&
        recentRows.some((row) => row.label === "discovery") &&
        recentRows.every((row) => row.art === false && row.removable),
      {
        searchReady,
        authorizationReady,
        catalogSelected,
        searchSettled,
        settledSearch,
        clearClicked,
        clearSettled,
        clearState,
        focusReopened,
        recentShown,
        recentRows,
      },
    );
    await home(page);
    await fixtureCall(page, "emitAuthorizationStatus", [false]);
    // MusicKit no longer authorizes the session: the banner asks for a new
    // sign-in and nothing local is deleted yet.
    const banner = await waitFor(
      page,
      `Boolean(document.querySelector(".session-expired-notice"))`,
      10_000,
    );
    const recentKept = await page.evaluate(
      `return localStorage.getItem(${q(RECENT_KEY)});`,
    );
    // Signing out through the banner is what runs the local cleanup.
    const clicked =
      (await clickByText(page, ".session-expired-notice button", "Sign out")) &&
      (await confirmSignOut(page));
    // "#/library" alone is Home; a library section is the real route.
    const signedOut = await openHash(
      page,
      "#/library/recent",
      `document.body.innerText.includes("Sign in to view your library")`,
      10_000,
    );
    const recentAfter = await page.evaluate(
      `return localStorage.getItem(${q(RECENT_KEY)});`,
    );
    const authorized = (await snapshot(page)).authorized;
    const recentCleared =
      recentAfter === null || JSON.parse(recentAfter).length === 0;
    check(
      "external sign-out shows the sign-in banner, keeps data, then Sign out runs local cleanup",
      String(recentBefore).includes("discovery") &&
        banner &&
        recentKept === recentBefore &&
        clicked &&
        signedOut &&
        recentCleared &&
        authorized === false,
      {
        recentBefore,
        recentKept,
        banner,
        clicked,
        recentAfter,
        signedOut,
        authorized,
      },
    );
    await signedOutPages(page, check);
  } finally {
    // Fixture first, then the app's own sign-in, so the next scenario starts signed in.
    const restored = await restoreSignedIn(page);
    check(
      "discovery ends signed in for the next scenario",
      restored.signedIn && restored.authorized && restored.error === null,
      restored,
    );
  }
}

const LINK_TOAST = ".action-toast-message";
const CANT_OPEN = "Arlet can't open this link.";
const PLAYLIST_LINK =
  "music.apple.com/us/playlist/polish-fixture-playlist/pl.polish-fixture";

/** Puts text in the Search box in one step, as a paste, a drop, or Arlet's Paste does. */
async function putInSearch(page, text, inputType) {
  if (inputType === undefined) return typeInto(page, SEARCH_INPUT, text);
  // An empty type is the bare input event of Arlet's own Paste fallback.
  return page.evaluate(
    `const input = document.querySelector(${q(SEARCH_INPUT)}); if (!input) return false; input.focus(); input.value = ${q(text)}; input.dispatchEvent(${inputType ? `new InputEvent("input", { bubbles: true, inputType: ${q(inputType)} })` : `new Event("input", { bubbles: true })`}); return true;`,
  );
}

const searchValue = (page) =>
  page.evaluate(
    `return document.querySelector(${q(SEARCH_INPUT)})?.value ?? null;`,
  );

const toastShown = (text) =>
  `[...document.querySelectorAll(${q(LINK_TOAST)})].some((node) => node.textContent.startsWith(${q(text)}))`;

const dismissToasts = (page) =>
  page.evaluate(
    `for (const button of document.querySelectorAll('.action-toast button[aria-label="Dismiss"]')) button.click(); return true;`,
  );

/** Opens Search on the "discovery" results, the earlier search Back returns to. */
async function openEarlierSearch(page) {
  // From Home, so a box still holding a link starts again.
  await home(page);
  return openHash(
    page,
    "#/search?q=discovery",
    `document.querySelector(${q(SEARCH_INPUT)})?.value === "discovery" && ${SEARCH_IDLE} && Boolean(document.querySelector(".search-top-section"))`,
    15_000,
  );
}

const BACK_ON_EARLIER = `location.hash === "#/search?q=discovery" && document.querySelector(${q(SEARCH_INPUT)})?.value === "discovery" && ${SEARCH_IDLE}`;

async function goBack(page) {
  await page.evaluate("history.back(); return true;");
  return waitFor(page, BACK_ON_EARLIER, 8000);
}

/**
 * An Apple Music link put in Search. Failure modes: it is searched or saved as
 * a recent search; the item does not open; Back returns to the link; a typed
 * link opens before Enter; a slow lookup navigates after the user moved on.
 */
async function appleLinks(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  try {
    // The digit ids below are not in the fixture, so their reads are refused.
    await fixtureCall(page, "configure", [
      {
        rejectPaths: [
          "/albums/1440857781",
          "/albums/1440857782",
          "/artists/1440857783",
          "/playlists/p.e2eLinkPlaylist",
          "/albums/l.e2eLinkAlbum",
        ],
      },
    ]);
    const routes = [
      {
        name: "album",
        link: "https://music.apple.com/us/album/fixture-album/1440857781",
        hash: "#/album/1440857781?source=catalog",
        read: "/v1/catalog/us/albums/1440857781",
      },
      {
        name: "album with a song",
        link: "https://music.apple.com/us/album/fixture-album/1440857782?i=1440857790&l=en-GB#top",
        inputType: "insertFromPaste",
        hash: "#/album/1440857782?source=catalog&song=1440857790",
        read: "/v1/catalog/us/albums/1440857782",
      },
      {
        name: "artist",
        link: "  music.apple.com/us/artist/fixture-artist/1440857783",
        inputType: "",
        hash: "#/artist/1440857783?source=catalog",
        read: "/v1/catalog/us/artists/1440857783",
      },
      {
        name: "playlist",
        link: `https://${PLAYLIST_LINK}`,
        inputType: "insertFromDrop",
        hash: "#/playlist/pl.polish-fixture?source=catalog",
        title: "Polish Fixture Playlist",
      },
      {
        name: "library playlist",
        link: "https://music.apple.com/library/playlist/p.e2eLinkPlaylist",
        hash: "#/playlist/p.e2eLinkPlaylist",
        read: "/v1/me/library/playlists/p.e2eLinkPlaylist",
      },
      {
        name: "library album",
        link: "https://music.apple.com/library/albums/l.e2eLinkAlbum",
        inputType: "insertFromPaste",
        hash: "#/album/l.e2eLinkAlbum",
        read: "/v1/me/library/albums/l.e2eLinkAlbum",
      },
    ];
    const results = [];
    for (const item of routes) {
      const ready = await openEarlierSearch(page);
      const since = await requestCount(page);
      await putInSearch(page, item.link, item.inputType);
      const opened = await waitFor(page, at(item.hash), 8000);
      const loaded = await waitFor(
        page,
        item.title
          ? heroIs(item.title)
          : `${FIXTURE}.snapshot().requests.slice(${since}).some((entry) => entry.path.includes(${q(item.read)}))`,
        10_000,
      );
      const back = await goBack(page);
      results.push({ name: item.name, ready, opened, loaded, back });
    }
    check(
      "a pasted album, artist, playlist, or library link opens at once, and Back returns to the earlier search",
      results.every(
        (item) => item.ready && item.opened && item.loaded && item.back,
      ),
      results,
    );

    const albumHash = (id) => `#/album/${id}?source=catalog`;
    const forms = [
      {
        name: "geo host",
        link: "https://geo.music.apple.com/us/album/fixture-album/1440857781?app=music",
        id: "1440857781",
      },
      {
        name: "old iTunes link",
        link: "https://itunes.apple.com/us/album/fixture-album/id1440857782?uo=4",
        id: "1440857782",
      },
      {
        name: "plain http",
        link: "http://music.apple.com/us/album/fixture-album/1440857781",
        id: "1440857781",
      },
      {
        name: "embed host",
        link: "https://embed.music.apple.com/us/album/fixture-album/1440857782",
        id: "1440857782",
      },
      {
        name: "shared words around it",
        link: "Listen: https://music.apple.com/us/album/fixture-album/1440857781 (Apple Music)",
        id: "1440857781",
      },
    ];
    const formResults = [];
    for (const item of forms) {
      await openEarlierSearch(page);
      await putInSearch(page, item.link, "insertFromPaste");
      const opened = await waitFor(page, at(albumHash(item.id)), 5000);
      const back = opened && (await goBack(page));
      formResults.push({ name: item.name, opened, back });
    }
    check(
      "the other forms of an Apple Music link that Apple shares open like any other",
      formResults.every((item) => item.opened && item.back),
      formResults,
    );

    await openEarlierSearch(page);
    const beforePaste = await requestCount(page);
    await page.evaluate(
      `const input = document.querySelector(${q(SEARCH_INPUT)}); input.focus(); input.setSelectionRange(input.value.length, input.value.length); return true;`,
    );
    await page.send("Input.insertText", {
      text: "https://music.apple.com/us/album/fixture-album/1440857781",
    });
    const besideOpened = await waitFor(page, at(albumHash("1440857781")), 5000);
    await sleep(700);
    const besideSearches = sinceOf(await snapshot(page), beforePaste)
      .filter((item) => pathOnly(item).includes("/search"))
      .map((item) => item.path);
    const besideBack = besideOpened && (await goBack(page));
    check(
      "a link pasted after other text in the box opens, and nothing is searched",
      besideOpened && besideSearches.length === 0 && besideBack,
      { besideOpened, besideSearches, besideBack },
    );

    await dismissToasts(page);
    await openEarlierSearch(page);
    await fixtureCall(page, "configure", [
      {
        failPaths: [{ path: "/songs/1700000099", status: 503, times: 2 }],
      },
    ]);
    await putInSearch(
      page,
      "https://music.apple.com/us/song/fixture-song/1700000099",
    );
    const outage = await waitFor(
      page,
      toastShown("Apple Music is having a problem"),
      8000,
    );
    const toasts = await textOf(page, LINK_TOAST);
    check(
      "a link that Apple Music could not look up says why, not that it is missing",
      outage &&
        !toasts.some((text) => text.includes("couldn't find the album")),
      { outage, toasts },
    );
    await dismissToasts(page);

    // Held first: once resolved, the song's album is remembered.
    await openEarlierSearch(page);
    await fixtureCall(page, "configure", [
      { delayPaths: ["/songs/1700000001"], delayMs: 2000 },
    ]);
    const songLink = "https://music.apple.com/us/song/info-track/1700000001";
    await putInSearch(page, songLink);
    const busy = await waitFor(
      page,
      `document.querySelector(".search-feedback")?.textContent.includes("Opening link") === true`,
      3000,
    );
    await home(page);
    await sleep(2500);
    const hashAfterLeaving = await page.evaluate("return location.hash;");
    check(
      "a song link still being looked up does not navigate after Search is left",
      busy && hashAfterLeaving === "#/home",
      { busy, hashAfterLeaving },
    );
    await fixtureCall(page, "configure", [{ delayPaths: [] }]);

    await openEarlierSearch(page);
    await putInSearch(page, songLink);
    const songHash = "#/album/cat-album-1?source=catalog&song=1700000001";
    const songOpened = await waitFor(
      page,
      `${at(songHash)} && ${heroIs("Fixture Album")}`,
      10_000,
    );
    const songBack = await goBack(page);
    check(
      "a pasted song link opens the song's album with its song, and Back returns to the earlier search",
      songOpened && songBack,
      { songOpened, songBack, songHash },
    );

    await dismissToasts(page);
    await putInSearch(
      page,
      "https://music.apple.com/us/song/missing/999999999",
    );
    const songMissing = await waitFor(
      page,
      toastShown("Arlet couldn't find the album"),
      8000,
    );
    const missingState = {
      hash: await page.evaluate("return location.hash;"),
      value: await searchValue(page),
    };
    check(
      "a song link with no album says so and keeps the typed link",
      songMissing &&
        missingState.hash === "#/search?q=discovery" &&
        String(missingState.value).endsWith("/999999999"),
      { songMissing, ...missingState },
    );

    // Apple answers 404 for another country's ID and names its own.
    await answerMusic(
      page,
      `const route = String(path).split("?")[0];
      const equivalent = query?.["filter[equivalents]"];
      if (route === "/v1/catalog/us/albums/1440857791" || route === "/v1/catalog/us/songs/1700000098") {
        throw Object.assign(new Error("404"), { status: 404 });
      }
      if (equivalent === "1440857791") return { data: { data: [{ id: "cat-album-1", type: "albums" }] } };
      if (equivalent === "1700000098") return { data: { data: [{ id: "1700000001", type: "songs" }] } };`,
    );
    const foreign = [];
    for (const [name, link, hash] of [
      [
        "album",
        "https://music.apple.com/jp/album/fixture-album/1440857791",
        albumHash("cat-album-1"),
      ],
      [
        "song",
        "https://music.apple.com/jp/song/fixture-song/1700000098",
        `${albumHash("cat-album-1")}&song=1700000098`,
      ],
    ]) {
      await dismissToasts(page);
      await openEarlierSearch(page);
      await putInSearch(page, link, "insertFromPaste");
      const opened = await waitFor(page, at(hash), 8000);
      foreign.push({
        name,
        opened,
        expected: hash,
        hash: await page.evaluate("return location.hash;"),
      });
    }
    await unpatchMusic(page);
    check(
      "a link from another country's store opens the matching album in this one",
      foreign.every((item) => item.opened),
      foreign,
    );

    await dismissToasts(page);
    await openEarlierSearch(page);
    await answerMusic(
      page,
      `const route = String(path).split("?")[0];
      if (route === "/v1/catalog/us/albums/1440857790" || route === "/v1/catalog/us/albums/1440857790/tracks") {
        const tracks = route.endsWith("/tracks");
        const response = await real.call(
          api,
          tracks
            ? "/v1/catalog/us/albums/album-polish/tracks"
            : "/v1/catalog/us/albums/album-polish",
          query,
          options,
        );
        const data = JSON.parse(JSON.stringify(response.data));
        if (tracks) {
          const track = data.data?.[3];
          if (track) {
            track.id = "1440857791";
            track.attributes.playParams = {
              id: "1440857791",
              kind: "song",
              catalogId: "1440857791",
            };
          }
        } else if (data.data?.[0]) {
          data.data[0].id = "1440857790";
          if (data.data[0].relationships) {
            delete data.data[0].relationships.tracks;
          }
        }
        return { ...response, data };
      }`,
    );
    const revealMark = (await snapshot(page)).transitions.length;
    try {
      await putInSearch(
        page,
        "https://music.apple.com/us/album/fixture-album/1440857790?i=1440857791",
      );
      const linkHash = "#/album/1440857790?source=catalog&song=1440857791";
      const opened = await waitFor(page, at(linkHash), 8000);
      const revealed = await waitFor(
        page,
        `document.querySelector('.library-track-list [data-context-id="1440857791"]')
          ?.closest(".song-row-shell")?.getAttribute("data-revealed") === "true"`,
        12_000,
      );
      const revealedState = await page.evaluate(`
        const shell = document.querySelector('.library-track-list [data-context-id="1440857791"]')?.closest(".song-row-shell");
        const row = shell?.closest("li");
        const view = document.querySelector(".content-scroll")?.getBoundingClientRect();
        const box = row?.getBoundingClientRect();
        return {
          marked: shell?.classList.contains("is-revealed") ?? false,
          inView: Boolean(box && view && box.top < view.bottom && box.bottom > view.top),
          activeTag: document.activeElement?.tagName ?? null,
        };`);
      const playing = (await snapshot(page)).transitions
        .slice(revealMark)
        .some((item) => ["play", "selectIndex"].includes(item.type));
      check(
        "a pasted album link names its song, and the album reveals and marks that row without playing",
        opened &&
          revealed &&
          revealedState.marked &&
          revealedState.inView &&
          revealedState.activeTag === "H1" &&
          !playing,
        { opened, revealed, revealedState, playing },
      );
    } finally {
      await unpatchMusic(page);
    }

    await dismissToasts(page);
    await openEarlierSearch(page);
    await fixtureCall(page, "configure", [
      { delayPaths: ["curators/976439526"], delayMs: 1500 },
    ]);
    await fixtureCall(page, "configure", [
      {
        failPaths: [{ path: "curators/976439526", status: 404, times: 20 }],
      },
    ]);
    const curatorLink =
      "https://music.apple.com/us/curator/fixture-curator/976439526";
    await putInSearch(page, curatorLink);
    await sleep(300);
    await typeInto(page, SEARCH_INPUT, "discovery");
    // Each read is held 1.5 s; a stale failure would report by now.
    await sleep(5500);
    const staleReported = await page.evaluate(
      `return ${toastShown(CANT_OPEN)};`,
    );
    await fixtureCall(page, "configure", [{ delayPaths: [] }]);
    const sinceCurator = await requestCount(page);
    await putInSearch(page, curatorLink);
    const curatorRefused = await waitFor(page, toastShown(CANT_OPEN), 8000);
    const curatorReads = pathsOf(
      sinceOf(await snapshot(page), sinceCurator),
    ).filter((item) => item.includes("curators/976439526"));
    check(
      "a curator link tries both kinds of curator, says when neither opens, and stays quiet once the text changed",
      !staleReported &&
        curatorRefused &&
        curatorReads.some((item) => item.includes("/apple-curators/")) &&
        curatorReads.some((item) => item.includes("/us/curators/")),
      { staleReported, curatorRefused, curatorReads },
    );

    await dismissToasts(page);
    await openEarlierSearch(page);
    const otherPage = "https://music.apple.com/us/room/1440857781";
    await putInSearch(page, otherPage);
    const refused = await waitFor(page, toastShown(CANT_OPEN), 8000);
    await page.evaluate(
      `document.querySelector("#search-source-tab-library")?.click(); return true;`,
    );
    await pressKey(page, "Enter", "Enter", 13, "\r");
    await sleep(700);
    await page.evaluate(
      `document.querySelector("#search-source-tab-catalog")?.click(); return true;`,
    );
    const refusedState = {
      hash: await page.evaluate("return location.hash;"),
      value: await searchValue(page),
    };
    check(
      "a link Arlet cannot open says so and stays in the box",
      refused &&
        refusedState.hash === "#/search?q=discovery" &&
        refusedState.value === otherPage,
      { refused, ...refusedState },
    );

    await dismissToasts(page);
    await openEarlierSearch(page);
    await putInSearch(page, POP_STATION_URL);
    const stationQueued = await waitFor(
      page,
      `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueue" && item.options?.url === ${q(POP_STATION_URL)})`,
      8000,
    );
    const stationStayed = await waitFor(page, BACK_ON_EARLIER, 5000);
    check(
      "a pasted station link plays it and puts the earlier search back",
      stationQueued && stationStayed,
      { stationQueued, stationStayed, value: await searchValue(page) },
    );

    await openEarlierSearch(page);
    const typed = `https://${PLAYLIST_LINK}`;
    await typeInto(page, SEARCH_INPUT, typed[0]);
    for (const char of typed.slice(1)) {
      await page.send("Input.insertText", { text: char });
    }
    await sleep(700);
    const beforeEnter = await page.evaluate("return location.hash;");
    const typedValue = await searchValue(page);
    await pressKey(page, "Enter", "Enter", 13, "\r");
    const typedOpened = await waitFor(
      page,
      at("#/playlist/pl.polish-fixture?source=catalog"),
      8000,
    );
    const typedBack = await goBack(page);
    check(
      "a typed link waits for Enter, and Back returns to the earlier search",
      beforeEnter.startsWith("#/search") &&
        typedValue === typed &&
        typedOpened &&
        typedBack,
      { beforeEnter, typedValue, typedOpened, typedBack },
    );

    // The sidebar field and a typed address put the link in the route.
    await openEarlierSearch(page);
    await page.evaluate(
      `location.hash = "#/search?q=" + encodeURIComponent(${q(typed)}); return true;`,
    );
    const routeOpened = await waitFor(
      page,
      at("#/playlist/pl.polish-fixture?source=catalog"),
      8000,
    );
    const routeBack = await goBack(page);
    check(
      "a link that arrives in the Search address opens and is not kept there",
      routeOpened && routeBack,
      { routeOpened, routeBack },
    );

    const elsewhere = "https://example.com/us/album/fixture/1440857781";
    await putInSearch(page, elsewhere);
    const searchedElsewhere = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === "/v1/catalog/us/search" && item.query?.term === ${q(elsewhere)})`,
      8000,
    );
    const linkTerms = (await snapshot(page)).requests
      .filter((item) => pathOnly(item).includes("/search"))
      .map((item) =>
        String(
          item.query?.term ??
            new URLSearchParams(item.path.split("?")[1]).get("term"),
        ),
      )
      .filter((term) => term.toLowerCase().includes("music.apple"));
    const recents = await page.evaluate(
      `return localStorage.getItem(${q(RECENT_KEY)}) ?? "[]";`,
    );
    check(
      "no Apple Music link is searched, suggested, or saved; a link on another host is searched",
      searchedElsewhere &&
        linkTerms.length === 0 &&
        !recents.includes("music.apple"),
      { searchedElsewhere, linkTerms, recents },
    );
  } finally {
    await dismissToasts(page);
    await fixtureCall(page, "reset");
    await home(page);
  }
}

/** Moves the page's clock ahead of the real one; 0 puts the real clock back. */
const setClockAhead = (page, minutes) =>
  page.evaluate(
    `window.__ARLET_E2E_NOW__ ??= Date.now;
     const real = window.__ARLET_E2E_NOW__;
     Date.now = ${minutes} ? () => real.call(Date) + ${minutes * 60_000} : real;
     return true;`,
  );

const readsOf = async (page, since, path) =>
  sinceOf(await snapshot(page), since).filter(
    (item) => pathOnly(item) === path,
  );

/**
 * Browse opened again. Failure modes: it never reloads; it reloads within 15
 * minutes; a reload clears the shelves or the genre; a failed one is repeated.
 */
async function staleBrowse(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const charts = "/v1/catalog/us/charts";
  const rows = `document.querySelectorAll(${q(`${BROWSE_SONGS} .library-track-row`)}).length > 0`;
  const popRows = `document.querySelector(${q(BROWSE_SONGS)})?.textContent.includes("Pop Chart Song 1") === true`;
  const shelves = () =>
    page.evaluate(
      `return { rows: ${popRows}, genre: document.querySelector("#browse-genre")?.value ?? null, errorPage: document.body.textContent.includes("Browse could not be loaded") };`,
    );
  try {
    await openHash(page, "#/browse", `${rows} && ${REFRESH_IDLE}`, 15_000);
    await setSelect(page, "#browse-genre", "14");
    await waitFor(page, `${popRows} && ${REFRESH_IDLE}`, 10_000);
    await home(page);

    await setClockAhead(page, 5);
    let since = await requestCount(page);
    await openHash(page, "#/browse", popRows, 10_000);
    await sleep(500);
    const fresh = (await readsOf(page, since, charts)).length;
    await home(page);

    await setClockAhead(page, 16);
    await fixtureCall(page, "configure", [
      { delayPaths: [charts], delayMs: 2000 },
    ]);
    since = await requestCount(page);
    await openHash(page, "#/browse", `${popRows} && ${REFRESH_SPINNING}`, 5000);
    const held = await shelves();
    const spinning = await page.evaluate(`return ${REFRESH_SPINNING};`);
    await fixtureCall(page, "configure", [{ delayPaths: [] }]);
    const settled = await waitFor(page, REFRESH_IDLE, 10_000);
    const stale = await readsOf(page, since, charts);
    check(
      "Browse reloads on a visit after 16 minutes and not after 5, keeping its shelves and genre",
      fresh === 0 &&
        spinning &&
        held.rows &&
        held.genre === "14" &&
        settled &&
        stale.length === 1 &&
        String(stale[0].query?.genre) === "14",
      { fresh, spinning, held, settled, reads: pathsOf(stale) },
    );
    await home(page);

    await fixtureCall(page, "configure", [{ rejectPaths: [charts] }]);
    since = await requestCount(page);
    await openHash(
      page,
      "#/browse",
      `Boolean(document.querySelector(".library-stale-note")) && ${REFRESH_IDLE}`,
      8000,
    );
    await sleep(500);
    const failedReads = (await readsOf(page, since, charts)).length;
    const failed = await shelves();
    await home(page);
    await fixtureCall(page, "configure", [{ rejectPaths: [] }]);
    since = await requestCount(page);
    await openHash(
      page,
      "#/browse",
      `${popRows} && ${REFRESH_IDLE} && !document.querySelector(".library-stale-note")`,
      8000,
    );
    const retried = (await readsOf(page, since, charts)).length;
    check(
      "a failed Browse reload keeps the shelves, is not repeated, and is tried again on the next visit",
      failedReads === 1 && failed.rows && !failed.errorPage && retried === 1,
      { failedReads, failed, retried },
    );
  } finally {
    await setClockAhead(page, 0);
    await fixtureCall(page, "reset");
    await openHash(page, "#/browse", REFRESH_IDLE, 8000);
    await setSelect(page, "#browse-genre", "");
    await waitFor(page, REFRESH_IDLE, 8000);
    await home(page);
  }
}

/** Radio opened again, with a genre shelf open; failure modes as for Browse. */
async function staleRadio(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const recent = "/v1/me/recent/radio-stations";
  const genre = "/v1/catalog/us/station-genres/sg-pop/stations";
  const button = 'button[aria-label="Refresh Radio"]';
  const idle = idleRefresh(button);
  const shelf = `${sectionFor("Pop Stations")}?.textContent.includes("Pop Station One") === true`;
  const shown = () => page.evaluate(`return ${shelf};`);
  try {
    await openHash(page, "#/radio", idle, 15_000);
    await clickSelector(page, button);
    await waitFor(page, idle, 10_000);
    await page.evaluate(
      `const chip = [...document.querySelectorAll(".browse-chip")].find((node) => node.textContent.trim() === "Pop"); if (chip && chip.getAttribute("aria-pressed") !== "true") chip.click(); return true;`,
    );
    await waitFor(page, shelf, 8000);
    await home(page);

    await setClockAhead(page, 5);
    let since = await requestCount(page);
    await openHash(page, "#/radio", shelf, 8000);
    await sleep(500);
    const fresh = (await readsOf(page, since, recent)).length;
    await home(page);

    await setClockAhead(page, 16);
    await fixtureCall(page, "configure", [
      { delayPaths: [recent, genre], delayMs: 2000 },
    ]);
    since = await requestCount(page);
    await openHash(page, "#/radio", `${shelf} && !(${idle})`, 5000);
    const heldFirst = await shown();
    const genreStarted = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === ${q(genre)})`,
      8000,
    );
    const heldSecond = await shown();
    await fixtureCall(page, "configure", [{ delayPaths: [] }]);
    await sleep(2500);
    const reads = (await readsOf(page, since, recent)).length;
    check(
      "Radio reloads on a visit after 16 minutes and not after 5, keeping the open genre shelf",
      fresh === 0 && heldFirst && genreStarted && heldSecond && reads === 1,
      { fresh, heldFirst, genreStarted, heldSecond, reads },
    );
    await home(page);

    // First every station shelf fails, then only the open genre.
    const visits = [];
    for (const rejectPaths of [[recent, "/v1/catalog/us/stations"], [genre]]) {
      await fixtureCall(page, "configure", [{ rejectPaths }]);
      since = await requestCount(page);
      await openHash(page, "#/radio", shelf, 8000);
      const noted = await waitFor(
        page,
        `Boolean(document.querySelector(".content-scroll .library-stale-note")) && ${idle}`,
        8000,
      );
      await sleep(500);
      visits.push({
        noted,
        reads: (await readsOf(page, since, recent)).length,
        kept: await shown(),
        errorPage: await page.evaluate(
          `return document.body.textContent.includes("Radio could not be loaded");`,
        ),
      });
      await home(page);
    }
    check(
      "a failed Radio reload keeps the stations on screen, is not repeated, and is tried again on the next visit",
      visits.every(
        (visit) =>
          visit.noted && visit.reads === 1 && visit.kept && !visit.errorPage,
      ),
      visits,
    );
  } finally {
    await setClockAhead(page, 0);
    await fixtureCall(page, "reset");
    await openHash(page, "#/radio", idle, 8000);
    await clickSelector(page, button);
    await waitFor(page, idle, 10_000);
    await page.evaluate(
      `document.querySelector('.browse-chip[aria-pressed="true"]')?.click(); return true;`,
    );
    await home(page);
  }
}

const GENRE_CHIPS =
  '[role="group"][aria-labelledby="radio-genres-heading"] .browse-chip';

const waitForConnected = (page) =>
  waitFor(
    page,
    `document.querySelector(".titlebar-status")?.textContent.includes("Connected") === true`,
    30_000,
  );

/**
 * Lists that fail or answer late during a fresh start. Failure modes: a failed
 * genre or station read is never asked for again, or everything is read again
 * with it; a refused language lookup is repeated before every read; Browse or
 * Radio waits for the genre list before showing anything.
 */
async function optionalLists(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const rows = `document.querySelectorAll(${q(`${BROWSE_SONGS} .library-track-row`)}).length > 0`;
  const options = `document.querySelectorAll("#browse-genre option").length`;
  const chips = `document.querySelectorAll(${q(GENRE_CHIPS)}).length`;
  const radioIdle = idleRefresh('button[aria-label="Refresh Radio"]');
  const note = `Boolean(document.querySelector(".content-scroll .library-stale-note"))`;
  const lookup = "/v1/storefronts/us";
  const genres = "/v1/catalog/us/genres";
  const stationGenres = "/v1/catalog/us/station-genres";
  const recent = "/v1/me/recent/radio-stations";
  const catalogStations = "/v1/catalog/us/stations";
  const refusedLookup = { path: lookup, status: 429, times: 20 };
  try {
    await reloadWithFixtureOptions(page, { failPaths: [refusedLookup] });
    await waitForConnected(page);
    await fixtureCall(page, "configure", [
      {
        failPaths: [
          refusedLookup,
          { path: genres, status: 404, times: 1 },
          { path: stationGenres, status: 404, times: 1 },
          { path: recent, status: 404, times: 1 },
        ],
      },
    ]);

    const browseShown = await openHash(
      page,
      "#/browse",
      `${rows} && ${REFRESH_IDLE}`,
      20_000,
    );
    await sleep(500);
    const optionsFirst = await page.evaluate(`return ${options};`);
    await home(page);
    let since = await requestCount(page);
    await openHash(page, "#/browse", rows, 8000);
    const optionsAgain = await waitFor(page, `${options} > 1`, 8000);
    const genreReads = (await readsOf(page, since, genres)).length;

    const radioShown = await openHash(
      page,
      "#/radio",
      `${note} && ${radioIdle}`,
      20_000,
    );
    const chipsFirst = await page.evaluate(`return ${chips};`);
    await home(page);
    since = await requestCount(page);
    await openHash(page, "#/radio", radioIdle, 8000);
    const filled = await waitFor(page, `${chips} > 0 && !${note}`, 8000);
    const again = {
      recent: (await readsOf(page, since, recent)).length,
      genres: (await readsOf(page, since, stationGenres)).length,
      stations: (await readsOf(page, since, catalogStations)).length,
    };
    check(
      "a genre list or station shelf that failed is asked for again on the next visit, and only that",
      browseShown &&
        optionsFirst === 1 &&
        optionsAgain &&
        genreReads === 1 &&
        radioShown &&
        chipsFirst === 0 &&
        filled &&
        again.recent === 1 &&
        again.genres === 1 &&
        again.stations === 0,
      {
        browseShown,
        optionsFirst,
        optionsAgain,
        genreReads,
        radioShown,
        chipsFirst,
        filled,
        again,
      },
    );
    const lookups = (await snapshot(page)).requests.filter(
      (item) => pathOnly(item) === lookup,
    ).length;
    check(
      "a refused language lookup is left alone instead of holding up every read",
      lookups === 1,
      { lookups },
    );

    await reloadWithFixtureOptions(page, {
      delayPaths: [genres, stationGenres],
      delayMs: 8000,
    });
    await waitForConnected(page);
    const browseEarly = await openHash(page, "#/browse", rows, 4000);
    await page.evaluate(`location.hash = "#/radio"; return true;`);
    // Time for the page to start its reads.
    await sleep(300);
    const radioEarly = await waitFor(
      page,
      `${radioIdle} && !document.querySelector(".content-scroll .skeleton-status")`,
      3700,
    );
    check(
      "Browse and Radio show their lists without waiting for the genre names",
      browseEarly && radioEarly,
      { browseEarly, radioEarly },
    );
  } finally {
    await fixtureCall(page, "reset");
    await home(page);
    await leaveNoParkedQueue(page);
  }
}

const termOf = (item) =>
  String(
    item.query?.term ??
      new URLSearchParams(String(item.path).split("?")[1]).get("term"),
  );

/**
 * Searches Apple refuses or that a newer term replaced. Failure modes: the old
 * term is still retried; a refusal shows a bare status; a term of any length
 * is sent.
 */
async function searchReads(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const search = "/v1/catalog/us/search";
  const panel = `document.querySelector("#search-source-panel")?.textContent`;
  try {
    await openHash(
      page,
      "#/search",
      `Boolean(document.querySelector("#search-source-tab-catalog"))`,
      15_000,
    );
    await page.evaluate(
      `document.querySelector("#search-source-tab-catalog")?.click(); return true;`,
    );

    await fixtureCall(page, "configure", [
      { failPaths: [{ path: search, status: 429, retryAfter: 3, times: 10 }] },
    ]);
    let since = await requestCount(page);
    await typeInto(page, SEARCH_INPUT, "abortfirst");
    const asked = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === ${q(search)} && item.status === 429)`,
      8000,
    );
    await fixtureCall(page, "configure", [{ failPaths: [] }]);
    await typeInto(page, SEARCH_INPUT, "discovery");
    const second = await waitFor(
      page,
      `${SEARCH_IDLE} && ${panel}?.includes("Discovery Search Song 1") === true`,
      10_000,
    );
    // Past the pause before the old term's retry.
    await sleep(3500);
    const oldReads = (await readsOf(page, since, search)).filter(
      (item) => termOf(item) === "abortfirst",
    ).length;
    check(
      "a search replaced by a newer term is not retried",
      asked && second && oldReads === 1,
      { asked, second, oldReads },
    );

    await fixtureCall(page, "configure", [
      { failPaths: [{ path: search, status: 400, times: 10 }] },
    ]);
    since = await requestCount(page);
    await typeInto(page, SEARCH_INPUT, "refused term");
    const worded = await waitFor(
      page,
      `${panel}?.includes("Apple Music couldn't answer this request.") === true`,
      10_000,
    );
    const limit = await page.evaluate(
      `return document.querySelector(${q(SEARCH_INPUT)})?.maxLength ?? null;`,
    );
    check(
      "a refused search says so in words, and the box limits the length of a term",
      worded && limit === 1000,
      {
        worded,
        limit,
        panel: await page.evaluate(`return ${panel} ?? null;`),
      },
    );
  } finally {
    await fixtureCall(page, "reset");
    await home(page);
  }
}

/**
 * What Apple sends that a card must not offer. Failure modes: an album with
 * nothing to stream offers Play; a second Recently Played shelf shows up.
 */
async function withheldContent(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  const cards = `document.querySelectorAll('section[aria-labelledby="browse-albums-heading"] .card-shell')`;
  try {
    await openHash(page, "#/browse", `${cards}.length > 1`, 15_000);
    await waitFor(page, REFRESH_IDLE, 10_000);
    await patchMusic(
      page,
      `if (String(path).endsWith("/charts")) {
        const data = JSON.parse(JSON.stringify(response.data));
        const album = data.results.albums[0].data[0];
        delete album.attributes.playParams;
        delete album.attributes.playable;
        album.attributes.name = "E2E Unreleased Album";
        response = { ...response, data };
      }`,
    );
    await clickSelector(page, REFRESH_BUTTON);
    const patched = await waitFor(
      page,
      `${cards}[0]?.textContent.includes("E2E Unreleased Album") === true && ${REFRESH_IDLE}`,
      10_000,
    );
    const offered = await page.evaluate(`
      const [first, second] = ${cards};
      return {
        first: Boolean(first?.querySelector(".card-action-play")),
        second: Boolean(second?.querySelector(".card-action-play")),
      };`);
    await page.evaluate(
      `${cards}[0]?.querySelector(".card-action-more")?.click(); return true;`,
    );
    await waitFor(
      page,
      `Boolean(document.querySelector(".context-menu [data-menu-item]"))`,
      5000,
    );
    const menu = await page.evaluate(
      `return [...document.querySelectorAll(".context-menu [data-menu-item]")].map((node) => node.getAttribute("data-menu-item"));`,
    );
    await page.evaluate(
      `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;`,
    );
    check(
      "an album with nothing to stream offers no Play or Shuffle",
      patched &&
        offered.first === false &&
        offered.second === true &&
        menu.length > 0 &&
        !menu.includes("play-now") &&
        !menu.includes("shuffle-collection"),
      { patched, offered, menu },
    );
    await unpatchMusic(page);
    await clickSelector(page, REFRESH_BUTTON);
    await waitFor(page, REFRESH_IDLE, 10_000);

    await openHash(page, "#/home", `Boolean(${sectionFor("Recently Played")})`);
    const refresh = 'button[aria-label="Refresh Home"]';
    await waitFor(page, idleRefresh(refresh), 15_000);
    await fixtureCall(page, "configure", [
      { recentlyPlayedRecommendation: true },
    ]);
    const since = await requestCount(page);
    await clickSelector(page, refresh);
    const read = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === "/v1/me/recommendations" && item.completedAt !== undefined)`,
      15_000,
    );
    await waitFor(page, idleRefresh(refresh), 15_000);
    await sleep(500);
    const groups = await textOf(page, ".home-recommendation-group h3");
    check(
      "a recently played recommendation group does not add a second shelf",
      read &&
        groups.includes("Discovery Albums") &&
        !groups.includes("Recently Played"),
      { read, groups },
    );
  } finally {
    await unpatchMusic(page);
    await fixtureCall(page, "reset");
    await home(page);
  }
}

/**
 * A search sent while Apple Music is starting. Failure modes: the page shows
 * an error and never searches once it can.
 */
async function searchBeforeStart(page, check) {
  await fixtureCall(page, "reset");
  try {
    // The address is kept over the reload, so the search is sent at launch.
    await openHash(page, "#/search?q=discovery", "true");
    await reloadWithFixtureOptions(page, { startDelayMs: 5000 });
    const starting = await page.evaluate(
      "return !window.MusicKit.getInstance();",
    );
    const results = await waitFor(
      page,
      `${SEARCH_IDLE} && document.querySelector("#search-source-panel")?.textContent.includes("Discovery Search Song 1") === true`,
      20_000,
    );
    check(
      "a search sent while Apple Music is starting runs once it is ready",
      starting && results,
      {
        starting,
        results,
        page: await page.evaluate(
          `return document.querySelector(".content-scroll")?.textContent.slice(0, 200) ?? null;`,
        ),
      },
    );
  } finally {
    await waitForConnected(page);
    await fixtureCall(page, "reset");
    await home(page);
    await leaveNoParkedQueue(page);
  }
}

/**
 * A search typed before sign-in. Failure modes: after sign-in the term stays
 * in the box over a page with no results.
 */
async function searchThenSignIn(page, check) {
  await fixtureCall(page, "reset");
  await home(page);
  try {
    const signedOut = await clickSignOut(page);
    const asks = `[...document.querySelectorAll(".content-scroll h2")].some((node) => node.textContent === "Sign in to search Apple Music")`;
    await openHash(page, "#/search", asks, 15_000);
    await typeInto(page, SEARCH_INPUT, "discovery");
    // Past the typing delay, so the search has already been sent once.
    await sleep(1000);
    const clicked = await clickByText(
      page,
      ".content-scroll .empty-action button",
      "Sign in",
    );
    const results = await waitFor(
      page,
      `${SEARCH_IDLE} && document.querySelector("#search-source-panel")?.textContent.includes("Discovery Search Song 1") === true`,
      15_000,
    );
    check(
      "a term typed before sign-in is searched once Apple Music can be asked",
      signedOut && clicked && results,
      {
        signedOut,
        clicked,
        results,
        value: await searchValue(page),
      },
    );
  } finally {
    const restored = await restoreSignedIn(page);
    if (!restored.signedIn) {
      check("search sign-in ends signed in", false, restored);
    }
    await home(page);
  }
}

/**
 * Browse: menus, "See all" and its cards. Failure modes: a song queued from a
 * row's menu arrives without album, artwork or length; the shelves touch; a
 * playlist card hides its curator and says "Apple Music" twice; an explicit
 * album looks like its clean edition; a card is read twice; Back from something
 * opened in "See all" loses the list or the card; Back from the list leaves
 * Browse; a genre change or a reload keeps or loses the list wrongly.
 */
async function browseViews(page, check) {
  await fixtureCall(page, "reset");
  // A song stays playing, so "Play next" adds to a queue.
  await leaveNoParkedQueue(page, { reset: false });
  await home(page);
  const seeAllAlbums = `document.querySelector('button[aria-label="See all top albums"]')`;
  const listCard = `document.querySelector(".browse-see-all-view .home-discovery-card")`;
  const listOpen = `location.hash === "#/browse?all=albums" && Boolean(${listCard})`;
  const front = `location.hash === "#/browse" && !document.querySelector(".browse-see-all-view") && Boolean(${seeAllAlbums})`;
  try {
    await patchMusic(
      page,
      `if (String(path).endsWith("/charts") && response.data?.results) {
        const data = JSON.parse(JSON.stringify(response.data));
        for (const song of data.results.songs?.[0]?.data ?? []) {
          song.attributes.artwork = { url: "https://is1-ssl.mzstatic.com/image/thumb/Music/e2e/chart/{w}x{h}bb.jpg", width: 300, height: 300 };
        }
        const album = data.results.albums?.[0]?.data?.[0];
        if (album) album.attributes.contentRating = "explicit";
        const playlist = data.results.playlists?.[0]?.data?.[0];
        if (playlist) playlist.attributes.curatorName = "E2E Curator";
        response = { ...response, data };
      }`,
    );
    await openHash(page, "#/browse", `Boolean(${seeAllAlbums})`, 15_000);
    await waitFor(page, REFRESH_IDLE, 10_000);
    await clickSelector(page, REFRESH_BUTTON);
    const patched = await waitFor(
      page,
      `${REFRESH_IDLE} && document.body.textContent.includes("E2E Curator")`,
      10_000,
    );

    const gaps = await page.evaluate(`
      const sections = [...document.querySelectorAll(".content-scroll .home-feed-section")];
      return sections.slice(1).map((section, index) => Math.round(section.getBoundingClientRect().top - sections[index].getBoundingClientRect().bottom));`);
    check(
      "Browse leaves space between its shelves",
      patched && gaps.length >= 4 && gaps.every((gap) => gap >= 20),
      { patched, gaps },
    );

    const cards = await page.evaluate(`
      const inShelf = (id) => [...document.querySelectorAll('section[aria-labelledby="' + id + '"] .home-discovery-card')];
      return {
        playlists: inShelf("browse-playlists-heading").map((card) => ({
          byline: card.querySelector("small")?.textContent ?? null,
          source: card.textContent.split("Apple Music").length - 1,
        })),
        explicit: inShelf("browse-albums-heading").map((card) => card.querySelectorAll('.explicit-badge[aria-label="Explicit"]').length),
        readTwice: [...document.querySelectorAll(".content-scroll .home-discovery-card")].filter((card) => card.querySelector('img:not([alt=""]), [role="img"][aria-label$=" artwork"]')).length,
      };`);
    check(
      "a Browse playlist card names its curator, and Apple Music at most once",
      cards.playlists.length > 0 &&
        cards.playlists[0].byline === "E2E Curator" &&
        cards.playlists.every((card) => card.source <= 1),
      cards.playlists,
    );
    check(
      "an explicit album card is marked, and only that one",
      cards.explicit.length === 3 && cards.explicit.join() === "1,0,0",
      cards.explicit,
    );
    check(
      "the artwork in a Browse card is not read beside its title",
      cards.playlists.length > 0 && cards.readTwice === 0,
      { readTwice: cards.readTwice },
    );

    const mark = (await snapshot(page)).transitions.length;
    await page.evaluate(
      `window.__ARLET_E2E_CAPTURE_CONTEXT_PLAY_NEXT__ = true;
       document.querySelectorAll(${q(`${BROWSE_SONGS} .song-row-more`)})[2]?.click(); return true;`,
    );
    const playNext = `document.querySelector('.context-menu [data-menu-item="play-next"]:not(:disabled)')`;
    await waitFor(page, playNext, 5000);
    await page.evaluate(`${playNext}?.click(); return true;`);
    await waitFor(
      page,
      `${FIXTURE}.snapshot().transitions.slice(${mark}).some((item) => item.type === "playNext")`,
      8000,
    );
    const queued = (await snapshot(page)).transitions
      .slice(mark)
      .find((item) => item.type === "playNext");
    const attributes = queued?.options?.items?.[0]?.attributes ?? {};
    check(
      "a Browse song queued from its menu keeps its album, artwork and length",
      attributes.albumName === "Chart Song Album" &&
        attributes.durationInMillis === 200_000 &&
        String(attributes.artwork?.url).includes("/e2e/chart/"),
      { queued: queued?.ids, attributes },
    );

    await page.evaluate(
      `const button = ${seeAllAlbums}; button?.focus(); button?.click(); return true;`,
    );
    const listed = await waitFor(page, listOpen, 8000);
    await page.evaluate(
      `const card = ${listCard}; card?.focus(); card?.click(); return true;`,
    );
    const opened = await waitFor(
      page,
      `location.hash.startsWith("#/album/chart-album-1") && Boolean(document.querySelector('.content-area[data-route="album"]'))`,
      8000,
    );
    await page.evaluate("history.back(); return true;");
    const listBack = await waitFor(
      page,
      `${listOpen} && document.activeElement === ${listCard}`,
      8000,
    );
    await page.evaluate("history.back(); return true;");
    const frontBack = await waitFor(
      page,
      `${front} && document.activeElement === ${seeAllAlbums}`,
      8000,
    );
    check(
      "Back returns from an album to the See all list, and from the list to Browse",
      listed && opened && listBack && frontBack,
      { listed, opened, listBack, frontBack },
    );

    await clickSelector(page, 'button[aria-label="See all top albums"]');
    const again = await waitFor(page, listOpen, 8000);
    await setSelect(page, "#browse-genre", "14");
    const dropped = await waitFor(
      page,
      `${front} && document.body.textContent.includes("Pop Album 1")`,
      10_000,
    );
    check("choosing a genre closes See all", again && dropped, {
      again,
      dropped,
      hash: await page.evaluate("return location.hash;"),
    });
    await setSelect(page, "#browse-genre", "");
    await waitFor(page, REFRESH_IDLE, 10_000);
  } finally {
    await unpatchMusic(page);
  }

  await openHash(page, "#/browse?all=albums", listOpen, 8000);
  await reloadWithFixtureOptions(page, {});
  const kept = await waitFor(page, listOpen, 20_000);
  check("a reload under See all stays there", kept, {
    hash: await page.evaluate("return location.hash;"),
  });
  await fixtureCall(page, "reset");
  await home(page);
}

/**
 * Home as it arrives and as it ages. Failure modes: nothing shows until the
 * slowest read answers; a first load with one failed shelf claims saved data;
 * a failed shelf is not asked for again; a window left open keeps old lists.
 */
async function homeArrival(page, check) {
  const recentPath = "/v1/me/recent/played";
  const heavyPath = "/v1/me/history/heavy-rotation";
  const replayPath = "/v1/me/music-summaries";
  const cardsIn = (title) =>
    `Boolean(${sectionFor(title)}?.querySelector(".home-discovery-card"))`;
  const answered = (path) =>
    `${FIXTURE}.snapshot().requests.some((item) => item.path.split("?")[0] === ${q(path)} && item.completedAt !== undefined)`;
  await home(page);
  try {
    await reloadWithFixtureOptions(page, {
      delayPaths: [heavyPath, replayPath],
      delayMs: 8000,
    });
    const early = await waitFor(
      page,
      `${cardsIn("Recently Played")} && !(${answered(heavyPath)}) && !(${answered(replayPath)}) && Boolean(${sectionFor("Heavy Rotation")}?.querySelector(".skeleton-status"))`,
      15_000,
    );
    const late = await waitFor(
      page,
      `${cardsIn("Heavy Rotation")} && Boolean(document.querySelector('[data-shelf="replay-songs"]'))`,
      20_000,
    );
    check(
      "each Home shelf shows when its own read ends, without waiting for Replay",
      early && late,
      { early, late },
    );

    await reloadWithFixtureOptions(page, { rejectPaths: [recentPath] });
    const failed = await waitFor(
      page,
      `Boolean(${sectionFor("Recently Played")}?.querySelector(".home-section-error")) && ${cardsIn("Heavy Rotation")}`,
      15_000,
    );
    await sleep(500);
    const claims = await page.evaluate(
      `return [...document.querySelectorAll(".home-section-stale")].map((node) => node.textContent.trim());`,
    );
    check(
      "a first load with one failed shelf shows its error and claims no saved data",
      failed && claims.length === 0,
      { failed, claims },
    );

    await fixtureCall(page, "configure", [{ rejectPaths: [] }]);
    let since = await requestCount(page);
    await openHash(page, "#/radio", `location.hash === "#/radio"`, 5000);
    await sleep(300);
    await home(page);
    const retried = await waitFor(page, cardsIn("Recently Played"), 10_000);
    const reads = (await readsOf(page, since, recentPath)).length;
    check(
      "a failed Home shelf is asked for again on the next visit",
      retried && reads > 0,
      { retried, reads },
    );

    // A shelf that keeps failing is not read again on every return.
    await reloadWithFixtureOptions(page, { rejectPaths: [heavyPath] });
    const broken = await waitFor(
      page,
      `Boolean(${sectionFor("Heavy Rotation")}?.querySelector(".home-section-error")) && ${cardsIn("Recently Played")}`,
      15_000,
    );
    await sleep(500);
    since = await requestCount(page);
    await page.evaluate(
      `window.dispatchEvent(new Event("focus")); return true;`,
    );
    await sleep(500);
    const soon = (await readsOf(page, since, heavyPath)).length;
    await setClockAhead(page, 2);
    await page.evaluate(
      `window.dispatchEvent(new Event("focus")); return true;`,
    );
    const later = await waitFor(
      page,
      `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === ${q(heavyPath)})`,
      8000,
    );
    check(
      "a failing Home shelf is not read again within a minute of a window return",
      broken && soon === 0 && later,
      { broken, soon, later },
    );
    await setClockAhead(page, 0);
    await reloadWithFixtureOptions(page, {});

    // The window comes back after 16 minutes on each page.
    const returns = {};
    const focusWindow = `window.dispatchEvent(new Event("focus")); return true;`;
    for (const [name, hash, path, ready] of [
      ["home", "#/home", "/v1/me/recommendations", cardsIn("Recently Played")],
      [
        "browse",
        "#/browse",
        "/v1/catalog/us/charts",
        `document.querySelectorAll(${q(`${BROWSE_SONGS} .library-track-row`)}).length > 0 && ${REFRESH_IDLE}`,
      ],
      [
        "radio",
        "#/radio",
        "/v1/me/recent/radio-stations",
        `Boolean(document.querySelector(".radio-feed")) && ${idleRefresh('button[aria-label="Refresh Radio"]')}`,
      ],
    ]) {
      const opened = await openHash(page, hash, ready, 15_000);
      await sleep(500);
      await setClockAhead(page, 16);
      since = await requestCount(page);
      await page.evaluate(focusWindow);
      await sleep(50);
      const kept = await page.evaluate(
        `return !document.querySelector(".content-scroll .skeleton-status");`,
      );
      await waitFor(
        page,
        `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.split("?")[0] === ${q(path)} && item.completedAt !== undefined)`,
        8000,
      );
      // A second return finds the page fresh.
      await page.evaluate(focusWindow);
      await sleep(500);
      returns[name] = {
        opened,
        kept,
        reads: (await readsOf(page, since, path)).length,
      };
      await setClockAhead(page, 0);
    }
    check(
      "Home, Browse and Radio read again when an old window gets focus",
      Object.values(returns).every(
        (item) => item.opened && item.kept && item.reads === 1,
      ),
      returns,
    );
  } finally {
    await setClockAhead(page, 0);
    await fixtureCall(page, "reset");
    await home(page);
  }
}

/**
 * Cards in Library and Search. Failure modes: no mark, so an explicit and a
 * clean edition look the same; a live station's tile hides its description.
 */
async function markedCards(page, check) {
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [{ librarySize: 6 }]);
  await home(page);
  // The titles carrying a mark, and the one the patch made explicit.
  const marksIn = (scope, list) =>
    page.evaluate(
      `return {
        explicit: window.__ARLET_E2E_MARKED__?.[${q(list)}] ?? null,
        marked: [...document.querySelectorAll(${q(scope)})]
          .filter((card) => card.querySelector('.explicit-badge[aria-label="Explicit"]'))
          .map((card) => card.querySelector("strong")?.textContent ?? null),
      };`,
    );
  try {
    await patchMusic(
      page,
      `const route = String(path).split("?")[0];
      const list = route === "/v1/me/library/albums"
        ? "library"
        : route.endsWith("/search") && response.data?.results?.albums
          ? "search"
          : null;
      if (list) {
        const data = JSON.parse(JSON.stringify(response.data));
        const albums = list === "library" ? data.data : data.results.albums.data;
        albums.forEach((album, index) => {
          if (index === 0) album.attributes.contentRating = "explicit";
          else delete album.attributes.contentRating;
        });
        const marked = (window.__ARLET_E2E_MARKED__ ??= {});
        marked[list] = albums[0]?.attributes.name;
        const station = data.results?.stations?.data[0];
        if (station) {
          station.attributes.isLive = true;
          station.attributes.editorialNotes = { short: "Marked station text" };
          marked.station = station.attributes.name;
        }
        response = { ...response, data };
      }`,
    );
    const libraryCards =
      '.content-scroll section[aria-label="Albums"] .library-card';
    const refresh = `document.querySelector('button[aria-label="Refresh library"]:not(:disabled):not([aria-disabled="true"])')`;
    await openHash(page, "#/library/albums", `Boolean(${refresh})`, 15_000);
    await page.evaluate(`${refresh}?.click(); return true;`);
    await waitFor(
      page,
      `Boolean(document.querySelector(${q(`${libraryCards} .explicit-badge`)}))`,
      10_000,
    );
    const library = await marksIn(libraryCards, "library");
    const searchCards =
      'section[aria-labelledby="search-albums-heading"] .home-discovery-card';
    await openHash(
      page,
      "#/search?q=discovery%20explicit",
      `location.hash === "#/search?q=discovery%20explicit" && ${SEARCH_IDLE} && Boolean(window.__ARLET_E2E_MARKED__?.search) && Boolean(document.querySelector(${q(searchCards)}))`,
      15_000,
    );
    const search = await marksIn(searchCards, "search");
    const station = await page.evaluate(`
      const name = window.__ARLET_E2E_MARKED__?.station;
      const tile = [...document.querySelectorAll('section[aria-labelledby="search-stations-heading"] .search-tile')]
        .find((node) => node.querySelector("strong")?.textContent === name);
      const line = tile?.querySelector("small:not(.search-tile-kind)");
      return {
        name: name ?? null,
        kind: tile?.querySelector(".search-tile-kind")?.textContent ?? null,
        text: line?.textContent ?? null,
        oneLine: line ? getComputedStyle(line).whiteSpace === "nowrap" : false,
      };
    `);
    check(
      "a live station's search tile shows its description on one line",
      station.kind === "Live radio" &&
        station.text === "Marked station text" &&
        station.oneLine,
      station,
    );
    const onlyThat = ({ explicit, marked }) =>
      explicit !== null && sameList(marked, [explicit]);
    check(
      "explicit albums are marked in Library and Search too",
      onlyThat(library) && onlyThat(search),
      { library, search },
    );
  } finally {
    await unpatchMusic(page);
    await fixtureCall(page, "reset");
    // The patched list is replaced by the fixture's own.
    await openHash(page, "#/library/albums", "true", 2000);
    await page.evaluate(
      `delete window.__ARLET_E2E_MARKED__; document.querySelector('button[aria-label="Refresh library"]')?.click(); return true;`,
    );
    await sleep(1000);
    await home(page);
  }
}

/**
 * Cards of the saved library while MusicKit starts. Failure modes: their Play
 * buttons are offered and can only answer "still starting".
 */
async function savedCards(page, check) {
  const options = { librarySize: 6 };
  const cards = `document.querySelectorAll('.content-scroll section[aria-label="Albums"] .library-card')`;
  const plays = `document.querySelectorAll('.content-scroll section[aria-label="Albums"] .card-action-play')`;
  const connected = `document.querySelector(".titlebar-status")?.textContent.includes("Connected")`;
  try {
    await fixtureCall(page, "configure", [options]);
    const refresh = `document.querySelector('button[aria-label="Refresh library"]:not(:disabled):not([aria-disabled="true"])')`;
    await openHash(page, "#/library/albums", `Boolean(${refresh})`, 15_000);
    await page.evaluate(`${refresh}?.click(); return true;`);
    const filled = await waitFor(page, `${cards}.length === 6`, 15_000);
    await sleep(1000);
    await home(page);
    const held = await reloadHeld(page, options);
    await page.evaluate(`location.hash = "#/library/albums"; return true;`);
    const shown = await waitFor(page, `${cards}.length === 6`, 8000);
    const offered = await page.evaluate(`return ${plays}.length;`);
    await page.evaluate("window.__ARLET_E2E_START__?.run(); return true;");
    const unlocked = await waitFor(
      page,
      `${connected} && ${plays}.length === 6`,
      20_000,
    );
    check(
      "saved library cards offer Play only once MusicKit is ready",
      filled && held && shown && offered === 0 && unlocked,
      { filled, held, shown, offered, unlocked },
    );
  } finally {
    await reloadWithFixtureOptions(page, {});
    await home(page);
  }
}

/** Runs the Apple Music discovery checks. Called with `{ page, check, dataDir }`. */
export async function runDiscovery({ page, check, dataDir }) {
  await leaveNoParkedQueue(page);
  await group(check, "artist page", () => artistPage(page, check));
  await group(check, "artist fallback", () => artistFallback(page, check));
  await group(check, "sparse artist", () => sparseArtist(page, check));
  await group(check, "library artist", () => libraryArtist(page, check));
  await group(check, "album shelves", () => albumShelves(page, check));
  await group(check, "search suggestions", () =>
    searchSuggestions(page, check),
  );
  await group(check, "suggestion order", () =>
    searchSuggestionOrder(page, check),
  );
  await group(check, "suggestion pick", () =>
    searchSuggestionPick(page, check),
  );
  await group(check, "song suggestion pick", () =>
    searchSongSuggestionPick(page, check),
  );
  await group(check, "library search paging", () =>
    librarySearchPaging(page, check),
  );
  await group(check, "recent search saves", () =>
    recentSearchOpens(page, check),
  );
  await group(check, "recent search scroll", () =>
    recentSearchScroll(page, check),
  );
  await group(check, "search history back", () =>
    searchHistoryBack(page, check),
  );
  await group(check, "search stale results", () =>
    searchStaleResults(page, check),
  );
  await group(check, "search sign in again", () =>
    searchSignInAgain(page, check),
  );
  // Before the search results check, which opens a curator: the app keeps
  // loaded pages for Back, and these checks count the first reads.
  await group(check, "curator pages", () => curatorPages(page, check));
  await group(check, "search results", () => searchResults(page, check));
  await group(check, "failed search", () => failedSearch(page, check));
  await group(check, "browse charts", () => browseCharts(page, check));
  await group(check, "browse refresh failure", () =>
    browseRefreshFailure(page, check),
  );
  await group(check, "browse refresh race", () =>
    browseRefreshRace(page, check),
  );
  await group(check, "see all load more", () => seeAllMoreFocus(page, check));
  await group(check, "search load more", () => searchMoreFocus(page, check));
  await group(check, "catalog language", () => catalogLanguage(page, check));
  await group(check, "radio stations", () => radioStations(page, check));
  await group(check, "station pages", () => stationPages(page, check));
  await group(check, "live radio text", () => liveText(page, check));
  await group(check, "home lists", () => homeLists(page, check));
  await group(check, "playback events", () =>
    playbackEvents(page, check, dataDir),
  );
  await group(check, "busy refresh", () => busyRefresh(page, check));
  await group(check, "browse genre failure", () =>
    browseGenreFailure(page, check),
  );
  await group(check, "browse views", () => browseViews(page, check));
  await group(check, "marked cards", () => markedCards(page, check));
  await group(check, "radio shelves", () => radioShelves(page, check));
  await group(check, "apple music links", () => appleLinks(page, check));
  await group(check, "stale browse", () => staleBrowse(page, check));
  await group(check, "stale radio", () => staleRadio(page, check));
  await group(check, "offline start", () => offlineStart(page, check));
  await group(check, "search reads", () => searchReads(page, check));
  await group(check, "withheld content", () => withheldContent(page, check));
  // Reloads the app, so no list is kept from an earlier check.
  await group(check, "optional lists", () => optionalLists(page, check));
  await group(check, "home arrival", () => homeArrival(page, check));
  await group(check, "saved library cards", () => savedCards(page, check));
  await group(check, "search before start", () =>
    searchBeforeStart(page, check),
  );
  await group(check, "search then sign in", () =>
    searchThenSignIn(page, check),
  );
  // Last: it signs out, and restores the account in its finally block.
  await group(check, "external sign-out", () => externalSignOut(page, check));
  await restoreVolume(page, dataDir);
}
