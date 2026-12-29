// Synthetic end-to-end coverage for legacy setting normalization, Clean filtering, and restricted-account Auto Play.
import fs from "node:fs";
import path from "node:path";
import {
  fixtureCall,
  sleep,
  waitFor as pollFor,
  leaveNoParkedQueue,
} from "./e2e-helpers.js";
import { PLAYLIST_CATALOG_IDS } from "./e2e-music-fixture.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const EXPLICIT_ID = "song-c";
const DUPLICATE_ID = "song-duplicate";
const CLEAN_ID = "song-clean-c";
// Playlist-1's cleanPlaylistTrack and its last song (the fixture's playlistItems).
const PLAYLIST_CLEAN_ID = "song-e";
const PLAYLIST_LAST_ID = "song-f";
// Every song row in playlist-1, in library order (song-duplicate appears twice).
const PLAYLIST_TRACK_IDS = [
  "song-a",
  DUPLICATE_ID,
  EXPLICIT_ID,
  DUPLICATE_ID,
  PLAYLIST_CLEAN_ID,
  PLAYLIST_LAST_ID,
];
const PLAYLIST_TITLES = {
  "song-a": "Track A",
  "song-duplicate": "Duplicate Occurrence",
  "song-c": "Track C",
  "song-e": "Track E",
  "song-f": "Track F",
};
const PLAYLIST_NAME = "Fixture Playlist";
const NOTICE_EVENT = "arlet:action-notice";
const ERROR_EVENT = "arlet:action-error";
const RESTRICTED_ERROR =
  "Apple Music restricted this song. Check your Apple Music content settings.";
const SELECT =
  'document.querySelector("select[aria-label=\\\"Explicit content\\\"]")';
const PLAYLIST_HASH = "#/playlist/playlist-1";
const q = (value) => JSON.stringify(value);

const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 100);
const snapshot = (page) => fixtureCall(page, "snapshot");
const MUSIC_KIT_READY = `(() => {
  const instance = window.MusicKit?.getInstance?.();
  return Boolean(
    instance?.isAuthorized === true &&
    typeof instance.api?.music === "function" &&
    document.querySelector(".titlebar-status")?.textContent.includes("Connected"),
  );
})()`;
const savedSettings = (page) =>
  page.evaluate(
    'return JSON.parse(await window.__TAURI_INTERNALS__.invoke("load_settings"));',
  );

async function openSettings(page) {
  await page.evaluate('location.hash = "#/settings"; return true;');
  return waitFor(page, SELECT);
}

async function chooseExplicit(page, value) {
  const previousRoute = await page.evaluate("return location.hash;");
  const shown = await openSettings(page);
  const changed = shown
    ? await page.evaluate(`
        const select = ${SELECT};
        if (!select) return false;
        select.value = ${q(value)};
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return select.value === ${q(value)};
      `)
    : false;
  if (previousRoute !== "#/settings") {
    await page.evaluate(`location.hash = ${q(previousRoute)}; return true;`);
  }
  return changed;
}

async function reloadApp(page) {
  await page.send("Page.reload", { ignoreCache: true });
  return waitFor(
    page,
    FIXTURE +
      ' && document.querySelector(".app-shell .player-bar") && ' +
      MUSIC_KIT_READY,
    30_000,
  );
}

async function saveLegacyPreference(page) {
  return page.evaluate(`
    const command = window.__TAURI_INTERNALS__.invoke;
    const raw = await command("load_settings");
    const settings = typeof raw === "string" ? JSON.parse(raw) : raw;
    settings.explicitContent = "allow";
    settings.explicitFix = true;
    settings.autoplay = true;
    await command("save_settings", { json: JSON.stringify(settings) });
    const saved = await command("load_settings");
    return typeof saved === "string" ? JSON.parse(saved) : saved;
  `);
}

async function deleteSavedQueue(page) {
  return page.evaluate(`
    await window.__TAURI_INTERNALS__.invoke("delete_playback_session");
    return true;
  `);
}

async function setAutoplayPreference(page, enabled) {
  const previousRoute = await page.evaluate("return location.hash;");
  const shown = await openSettings(page);
  const changed = shown
    ? await page.evaluate(`
        const label = [...document.querySelectorAll("label.settings-toggle-field")]
          .find((node) => node.textContent.includes("Autoplay"));
        const input = label?.querySelector('input[type="checkbox"]');
        if (!input) return false;
        if (input.checked !== ${Boolean(enabled)}) input.click();
        return true;
      `)
    : false;
  const applied = await waitFor(
    page,
    `[...document.querySelectorAll("label.settings-toggle-field")].find((node) => node.textContent.includes("Autoplay"))?.querySelector('input[type="checkbox"]')?.checked === ${Boolean(enabled)}`,
  );
  if (previousRoute !== "#/settings") {
    await page.evaluate(`location.hash = ${q(previousRoute)}; return true;`);
  }
  return changed && applied;
}

async function installEquivalent(page, { clean }) {
  const ready = await waitFor(
    page,
    'typeof window.MusicKit?.getInstance?.()?.api?.music === "function"',
  );
  if (!ready) return false;
  return page.evaluate(`
    const instance = window.MusicKit?.getInstance?.();
    const api = instance?.api;
    if (!api || typeof api.music !== "function") return false;
    window.__ARLET_CLEAN_MODE__ = ${q(clean)};
    window.__ARLET_CLEAN_EQUIVALENCE_CALLS__ = [];
    if (api.__arletCleanOriginal) return true;
    api.__arletCleanOriginal = api.music;
    api.music = function(path, query, options) {
      if (
        String(path) === "/v1/catalog/us/songs" &&
        query?.["filter[equivalents]"] === ${q(EXPLICIT_ID)}
      ) {
        window.__ARLET_CLEAN_EQUIVALENCE_CALLS__.push({
          path: String(path),
          query: structuredClone(query),
        });
        const clean = window.__ARLET_CLEAN_MODE__ === true;
        const id = clean ? ${q(CLEAN_ID)} : ${q(EXPLICIT_ID)};
        return Promise.resolve({
          data: [{
            id,
            type: "songs",
            attributes: {
              name: clean ? "Track C (Clean)" : "Track C",
              artistName: "Fixture Artist",
              albumName: "Fixture Album",
              durationInMillis: 180000,
              contentRating: clean ? "clean" : "explicit",
              playParams: { id, kind: "song" },
            },
          }],
        });
      }
      return api.__arletCleanOriginal.call(this, path, query, options);
    };
    return true;
  `);
}

async function clickTrackRow(page, id) {
  await page.evaluate("location.hash = " + q(PLAYLIST_HASH) + "; return true;");
  const rowSelector = `.song-row-shell[data-context-id=${q(id)}]`;
  const ready = await waitFor(
    page,
    `document.querySelector("h1")?.textContent.trim() === ${q(PLAYLIST_NAME)} && Boolean(document.querySelector(${q(rowSelector)}))`,
  );
  if (!ready) return false;
  return page.evaluate(`
    const row = document.querySelector(${q(rowSelector)});
    const button = row?.closest("li")?.querySelector("button.library-track-row");
    button?.click();
    return Boolean(button && !button.disabled);
  `);
}

/**
 * Reloads playlist-1's tracks from the fixture with the app's Refresh current
 * data (Ctrl+R), then waits until the rows for the given IDs show
 * data-context-explicit="true" and no other row does. Rows keep the rating
 * they were loaded with, and the app's restriction handling depends on it.
 */
async function refreshPlaylistRatings(page, explicitIds) {
  await page.evaluate("location.hash = " + q(PLAYLIST_HASH) + "; return true;");
  const onPlaylist = await waitFor(
    page,
    `document.querySelector("h1")?.textContent.trim() === ${q(PLAYLIST_NAME)}`,
  );
  if (!onPlaylist) return false;
  await page.evaluate(`
    window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "r",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }));
    return true;
  `);
  return waitFor(
    page,
    `(() => {
      const explicit = ${q(explicitIds)};
      const known = ${q(PLAYLIST_TRACK_IDS)};
      const rows = [...document.querySelectorAll(".song-row-shell[data-context-id]")]
        .filter((row) => known.includes(row.dataset.contextId));
      return rows.length >= known.length && rows.every((row) =>
        explicit.includes(row.dataset.contextId)
          ? row.dataset.contextExplicit === "true"
          : row.dataset.contextExplicit !== "true");
    })()`,
  );
}

async function contextPlayNext(page, id) {
  const drawer = await page.evaluate(`
    const button = document.querySelector('[aria-label="Toggle Playing Next"]');
    button?.click();
    return Boolean(button);
  `);
  if (!drawer) return { drawer: false };
  const rowReady = await waitFor(
    page,
    `document.querySelector('.queue-row-shell[data-context-id=${q(id)}]')`,
  );
  if (!rowReady) return { drawer: true, rowReady: false };
  const target = await page.evaluate(`
    const row = document.querySelector('.queue-row-shell[data-context-id=${q(id)}]');
    if (!row) return null;
    row.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: 120,
      clientY: 120,
    }));
    return { explicit: row.dataset.contextExplicit ?? null };
  `);
  const menuReady = await waitFor(
    page,
    'document.querySelector("[role=menu]")',
  );
  const before = await snapshot(page);
  const observed = await page.evaluate(`
    window.__ARLET_E2E_CAPTURE_CONTEXT_PLAY_NEXT__ = true;
    return true;
  `);
  const clicked = menuReady
    ? await page.evaluate(`
        const button = document.querySelector('[role="menu"] [data-menu-item="play-next"]');
        button?.click();
        return Boolean(button);
      `)
    : false;
  const inserted = clicked
    ? await waitFor(
        page,
        FIXTURE +
          `.snapshot().transitions.some((item) => item.type === "playNext" && item.ids.includes(${q(id)}))`,
      )
    : false;
  const playNextCall = (await snapshot(page)).transitions
    .filter((item) => item.type === "playNext" && item.ids.includes(id))
    .at(-1);
  await page.evaluate(`
    window.__ARLET_E2E_CAPTURE_CONTEXT_PLAY_NEXT__ = false;
    return true;
  `);
  return {
    drawer,
    rowReady,
    observed,
    target,
    menuReady,
    clicked,
    inserted,
    before,
    descriptor: playNextCall?.options ?? null,
  };
}

async function latestSetQueue(page) {
  const trace = await snapshot(page);
  return trace.transitions.filter((item) => item.type === "setQueue").at(-1);
}

async function countTransitions(page, type, reason) {
  const trace = await snapshot(page);
  return trace.transitions.filter(
    (item) =>
      item.type === type && (reason === undefined || item.reason === reason),
  ).length;
}

/** Re-reads playlist-1 (Ctrl+R) and waits for its second page, song-e and -f. */
async function reloadPlaylist(page) {
  await page.evaluate("location.hash = " + q(PLAYLIST_HASH) + "; return true;");
  const onPlaylist = await waitFor(
    page,
    `document.querySelector("h1")?.textContent.trim() === ${q(PLAYLIST_NAME)}`,
  );
  if (!onPlaylist) return false;
  const since = (await snapshot(page)).requests.length;
  await page.evaluate(`
    window.dispatchEvent(new KeyboardEvent("keydown", {
      key: "r",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }));
    return true;
  `);
  const answered = await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.includes("/playlists/playlist-1/tracks?offset=4") && item.completedAt)`,
  );
  // The rows take the new ratings on the next render.
  await sleep(500);
  return answered;
}

// A song Apple gives no rating is not known to be clean, so Clean skips it.
// song-e is rated "clean" above; here it loses that rating, while song-f gains
// one to show the playlist was read again. The click is on song-a, so the queue
// covers both.
async function checkCleanSkipsUnrated(page, check) {
  await chooseExplicit(page, "auto");
  await fixtureCall(page, "configure", [
    {
      cleanSongIds: ["song-a", PLAYLIST_LAST_ID],
      unratedIds: [PLAYLIST_CLEAN_ID],
    },
  ]);
  const reloaded = await reloadPlaylist(page);
  const chosen = await chooseExplicit(page, "clean");
  const before = await countTransitions(page, "setQueue");
  const clicked = await clickTrackRow(page, "song-a");
  const queued = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.filter((item) => item.type === "setQueue").length > ${before}`,
  );
  const queue = await latestSetQueue(page);
  check(
    "Clean skips a song with no content rating",
    reloaded &&
      chosen &&
      clicked &&
      queued &&
      queue?.ids?.includes("song-a") &&
      queue?.ids?.includes(PLAYLIST_LAST_ID) &&
      !queue?.ids?.includes(PLAYLIST_CLEAN_ID) &&
      !queue?.ids?.includes(DUPLICATE_ID),
    { reloaded, chosen, clicked, queued, queue },
  );
  await chooseExplicit(page, "auto");
  await fixtureCall(page, "configure", [
    { cleanSongIds: ["song-a"], unratedIds: [] },
  ]);
  await reloadPlaylist(page);
  await chooseExplicit(page, "clean");
}

/** Records arlet:action-notice and arlet:action-error details until stopActionWatch. */
function startActionWatch(page) {
  return page.evaluate(`
    const notices = [];
    const errors = [];
    const onNotice = (event) => notices.push(event.detail);
    const onError = (event) => errors.push(event.detail);
    window.addEventListener(${q(NOTICE_EVENT)}, onNotice);
    window.addEventListener(${q(ERROR_EVENT)}, onError);
    window.__ARLET_EXPLICIT_ACTIONS__ = { notices, errors, onNotice, onError };
    return true;
  `);
}

/** Removes both listeners and returns what the app reported (empty if not started). */
function stopActionWatch(page) {
  return page.evaluate(`
    const watch = window.__ARLET_EXPLICIT_ACTIONS__;
    if (!watch) return { notices: [], errors: [] };
    window.removeEventListener(${q(NOTICE_EVENT)}, watch.onNotice);
    window.removeEventListener(${q(ERROR_EVENT)}, watch.onError);
    delete window.__ARLET_EXPLICIT_ACTIONS__;
    return { notices: watch.notices, errors: watch.errors };
  `);
}

const BIG_PLAYLIST_HASH = "#/playlist/playlist-big";
const BIG_FIRST_ID = "big-0000";
// The last song of the first 100-song refill chunk (big-0016 to big-0115).
const BIG_REFILL_LAST_ID = "big-0115";
const SKIPPED_ONE_NOTICE =
  "Skipped 1 explicit song because Apple Music restricted explicit content.";
const INSERT_DROP_LOG =
  "MusicKit removed 1 explicit song from the added songs as restricted.";
const REPLACED_QUEUE_LOG =
  "Queue was replaced; dropping the rest of the previous playlist.";

/** Turns shuffle on or off through the player bar. */
async function setShuffle(page, on) {
  await page.evaluate(`
    const button = document.querySelector('button[aria-label="Toggle shuffle"]');
    if (button && (button.getAttribute("aria-pressed") === "true") !== ${Boolean(on)}) button.click();
    return true;`);
  return waitFor(
    page,
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === ${q(String(Boolean(on)))}`,
  );
}

/** Opens Settings' Advanced panel (same control the Debug mode checks use). */
async function openAdvancedPanel(page) {
  const toggle =
    'document.querySelector(\'.settings-section[aria-labelledby="advanced-heading"] button[aria-controls="advanced-details"]\')';
  const found = await waitFor(page, toggle, 10_000);
  if (!found) return false;
  await page.evaluate(`
    const button = ${toggle};
    if (button?.getAttribute("aria-expanded") !== "true") button?.click();
    return true;`);
  return waitFor(
    page,
    `${toggle}?.getAttribute("aria-expanded") === "true" && document.getElementById("advanced-details")`,
    3000,
  );
}

/**
 * Sets Debug mode through Settings and waits until it is saved. Debug mode is
 * off in a fresh profile, and the app writes its log (arlet.log) only with it
 * on, so the log checks need it on.
 */
async function setDebugMode(page, enabled) {
  const previousRoute = await page.evaluate("return location.hash;");
  await page.evaluate('location.hash = "#/settings"; return true;');
  const opened = await openAdvancedPanel(page);
  const changed = opened
    ? await page.evaluate(`
        const input = [...document.querySelectorAll("label.settings-toggle-field")]
          .find((label) => label.textContent.includes("Debug mode"))
          ?.querySelector('input[type="checkbox"]');
        if (!input) return false;
        if (input.checked !== ${Boolean(enabled)}) input.click();
        return true;
      `)
    : false;
  let saved = false;
  for (let attempt = 0; attempt < 40 && !saved; attempt += 1) {
    saved = (await savedSettings(page)).debugMode === Boolean(enabled);
    if (!saved) await sleep(200);
  }
  if (previousRoute !== "#/settings") {
    await page.evaluate(`location.hash = ${q(previousRoute)}; return true;`);
  }
  return changed && saved;
}

/** The isolated profile's arlet.log, or "" when there is none yet. */
async function readAppLog(page) {
  const dir = await page.evaluate(`
    try {
      return await window.__TAURI_INTERNALS__.invoke("get_log_dir");
    } catch (error) {
      return null;
    }`);
  if (!dir) return "";
  try {
    return fs.readFileSync(path.join(dir, "arlet.log"), "utf8");
  } catch {
    return "";
  }
}

/** Plays big-0000 from the big playlist's first row. */
async function playBigPlaylistFromFirstRow(page) {
  await page.evaluate(`location.hash = ${q(BIG_PLAYLIST_HASH)}; return true;`);
  const rowSelector = `.song-row-shell[data-context-id=${q(BIG_FIRST_ID)}]`;
  const ready = await waitFor(
    page,
    `(document.querySelector(".library-detail-hero h1")?.textContent ?? "").startsWith("Big Playlist") && Boolean(document.querySelector(${q(rowSelector)}))`,
    15_000,
  );
  if (!ready) return false;
  return page.evaluate(`
    const row = document.querySelector(${q(rowSelector)});
    const button = row?.closest("li")?.querySelector("button.library-track-row");
    button?.click();
    return Boolean(button && !button.disabled);
  `);
}

/** Opens the Playing Next drawer if it is closed; its rest note lists the unqueued songs. */
async function openUpNext(page) {
  return page.evaluate(`
    if (!document.querySelector(".queue-drawer")) {
      document.querySelector('button[aria-label="Toggle Playing Next"]')?.click();
    }
    return true;
  `);
}

/** Songs still to be queued, read from the Playing Next rest note (0 when none). */
function remainingSongs(page) {
  return page.evaluate(`
    const text = document.querySelector(".queue-rest-note")?.textContent ?? "";
    const match = text.match(/([\\d,]+) more songs?/);
    return match ? Number(match[1].replace(/,/g, "")) : 0;
  `);
}

const BIG_SIZE = 1200;
const bigIds = Array.from(
  { length: BIG_SIZE },
  (_, index) => `big-${String(index).padStart(4, "0")}`,
);
const restNoteIncludes = (text) =>
  `(document.querySelector(".queue-rest-note")?.textContent ?? "").includes(${q(text)})`;

/** Every big-playlist song rated clean except `explicitId`, with Clean off. */
async function prepareBigRatings(page, explicitId) {
  await chooseExplicit(page, "auto");
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [
    {
      explicitSongIds: [explicitId],
      cleanSongIds: [...bigIds.filter((id) => id !== explicitId), "song-e"],
    },
  ]);
}

const QUEUED = "window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length";

/**
 * Plays the big playlist from its menu, which reads it page by page. A visited
 * detail page would hand Play every song at once, with no later pages.
 */
async function playBigPlaylistFromMenu(page) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await fixtureCall(page, "selectContext", [
    { id: "playlist-big", kind: "playlist", source: "library" },
  ]);
  const ready = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`,
  );
  if (!ready) return false;
  return page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="play-now"]')?.click(); return true;`,
  );
}

const queuedAndRest = (page) =>
  page.evaluate(
    `return { queued: ${QUEUED}, note: document.querySelector(".queue-rest-note")?.textContent ?? "" };`,
  );

/**
 * Failure modes: Clean adds a later page unfiltered, so the next queue change
 * rebuilds the queue and restarts the current song.
 */
async function checkCleanLaterPages(page, check) {
  const explicitId = "big-0350";
  await prepareBigRatings(page, explicitId);
  const clean = await chooseExplicit(page, "clean");
  const started = await playBigPlaylistFromMenu(page);
  await openUpNext(page);
  // 1,200 songs less the explicit one, big-0001 (it cannot stream), and 115 queued.
  const pagesIn = await waitFor(
    page,
    restNoteIncludes("1,083 more songs"),
    20_000,
  );
  await fixtureCall(page, "emitPlaybackTime", [95]);
  const mark = (await snapshot(page)).transitions.length;
  await page.evaluate(
    `document.querySelector('button[aria-label="Next song"]')?.click(); return true;`,
  );
  await sleep(1500);
  const after = await snapshot(page);
  const since = after.transitions.slice(mark);
  check(
    "Clean filters later playlist pages as they arrive, without rebuilding the queue",
    clean &&
      started &&
      pagesIn &&
      after.queue.index === 1 &&
      !since.some((item) => item.type === "setQueue") &&
      (await remainingSongs(page)) === 1083,
    {
      pagesIn,
      ...(await queuedAndRest(page)),
      since: since.map((item) => item.type),
    },
  );
}

/**
 * Failure modes: turning Clean on restarts the current song at 0:00, and the
 * pages still loading are dropped by the rebuild.
 */
async function checkCleanWhileLoading(page, check) {
  await prepareBigRatings(page, "big-0050");
  await fixtureCall(page, "configure", [
    { delayPaths: ["playlist-big/tracks?offset="], delayMs: 2500 },
  ]);
  const started = await playBigPlaylistFromMenu(page);
  await openUpNext(page);
  const queued = await waitFor(page, `${QUEUED} === 115`, 15_000);
  await fixtureCall(page, "emitPlaybackTime", [95]);
  const mark = (await snapshot(page)).transitions.length;
  await chooseExplicit(page, "clean");
  const resumed = await waitFor(
    page,
    FIXTURE +
      `.snapshot().transitions.slice(${mark}).some((item) => item.type === "seekToTime" && item.seconds === 95)`,
  );
  const atRebuild = await queuedAndRest(page);
  // As above, but the rebuild queues 116: big-0001 is already gone from it.
  const pagesIn = await waitFor(
    page,
    restNoteIncludes("1,082 more songs"),
    25_000,
  );
  const after = await snapshot(page);
  const since = after.transitions.slice(mark);
  check(
    "turning Clean on resumes the current song at its position and keeps loading pages",
    started &&
      queued &&
      resumed &&
      // Pages must still be loading at the rebuild, or nothing is at risk.
      !atRebuild.note.includes("1,082 more songs") &&
      pagesIn &&
      since.filter((item) => item.type === "setQueue").length === 1 &&
      after.queue.activeId === "big-0000" &&
      !after.queue.items.some((item) => item.id === "big-0050"),
    {
      queued,
      resumed,
      pagesIn,
      atRebuild,
      ...(await queuedAndRest(page)),
      since: since.map((item) => item.type),
    },
  );
  await fixtureCall(page, "configure", [{ delayPaths: [], delayMs: 800 }]);
}

/** Answers the catalog lookup with clean ratings for the late-clean songs. */
async function installLateCleanRatings(page, cleanIds) {
  const ready = await waitFor(
    page,
    'typeof window.MusicKit?.getInstance?.()?.api?.music === "function"',
  );
  if (!ready) return false;
  const cleanTitles = Object.fromEntries(
    cleanIds.map((id) => [
      PLAYLIST_CATALOG_IDS[id] ?? id,
      PLAYLIST_TITLES[id] ?? id,
    ]),
  );
  return page.evaluate(`
    const api = window.MusicKit?.getInstance?.()?.api;
    if (!api || typeof api.music !== "function") return false;
    if (api.__arletLateCleanOriginal) return true;
    const original = (api.__arletLateCleanOriginal = api.music);
    const clean = ${q(cleanTitles)};
    api.music = function (path, query, options) {
      if (String(path) === "/v1/catalog/us/songs" && query?.ids !== undefined) {
        const raw = Array.isArray(query.ids) ? query.ids : String(query.ids).split(",");
        const wanted = [
          ...new Set(raw.map(String).filter((id) => Object.hasOwn(clean, id))),
        ];
        if (wanted.length > 0) {
          return Promise.resolve({
            data: wanted.map((id) => ({
              id,
              type: "songs",
              attributes: {
                name: clean[id],
                artistName: "Fixture Artist",
                albumName: "Fixture Album",
                durationInMillis: 180000,
                contentRating: "clean",
                playParams: { id, kind: "song", catalogId: id },
              },
            })),
          });
        }
      }
      return original.call(this, path, query, options);
    };
    return true;
  `);
}

async function restoreLateCleanRatings(page) {
  return page.evaluate(`
    const api = window.MusicKit?.getInstance?.()?.api;
    if (api?.__arletLateCleanOriginal) {
      api.music = api.__arletLateCleanOriginal;
      delete api.__arletLateCleanOriginal;
    }
    return true;
  `);
}

/**
 * Clean turned on during a shuffled playlist keeps the collection order, so
 * Shuffle off returns to playlist order. The second run starts from unrated
 * songs that Clean proves clean, so it takes the verified-queue path.
 */
async function checkCleanDuringShuffleOrder(page, check) {
  const playlistIds = [
    "song-a",
    "song-duplicate",
    "song-c",
    "song-duplicate",
    "song-e",
    "song-f",
  ];
  const deduped = ["song-a", "song-c", "song-duplicate", "song-e", "song-f"];
  const run = async ({ explicitIds, cleanIds, lateCleanIds }) => {
    await fixtureCall(page, "reset");
    await fixtureCall(page, "configure", [
      {
        explicitSongIds: explicitIds,
        cleanSongIds: cleanIds,
        numericPlaylistCatalogIds: Boolean(lateCleanIds),
      },
    ]);
    const ratings = await refreshPlaylistRatings(page, explicitIds);
    const auto = await chooseExplicit(page, "auto");
    await setShuffle(page, false);
    const clicked = await clickTrackRow(page, "song-a");
    const playing = await waitFor(
      page,
      `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track A" && document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
      10_000,
    );
    const queuedAll = await waitFor(
      page,
      `JSON.stringify(${FIXTURE}.snapshot().queue.items.map((item) => item.id)) === ${q(JSON.stringify(playlistIds))}`,
      10_000,
    );
    const shuffled = await setShuffle(page, true);
    await sleep(500);
    let lateCleanLookup = true;
    if (lateCleanIds) {
      await fixtureCall(page, "configure", [
        { explicitSongIds: explicitIds, cleanSongIds: lateCleanIds },
      ]);
      lateCleanLookup = await installLateCleanRatings(page, lateCleanIds);
    }
    try {
      const cleaned = await chooseExplicit(page, "clean");
      const filtered = await waitFor(
        page,
        `(() => {
          const ids = ${FIXTURE}.snapshot().queue.items.map((item) => item.id);
          return ids.length > 0 && ids.every((id) => !${q(explicitIds)}.includes(id));
        })()`,
        10_000,
      );
      await sleep(500);
      const shuffledOff = await setShuffle(page, false);
      const order = deduped.filter((id) => !explicitIds.includes(id));
      const ordered = await waitFor(
        page,
        `(() => {
          const s = ${FIXTURE}.snapshot();
          return JSON.stringify(s.queue.items.map((item) => item.id)) === ${q(JSON.stringify(order))} && s.queue.activeId === "song-a";
        })()`,
        10_000,
      );
      const after = await snapshot(page);
      const ids = after.queue.items.map((item) => item.id);
      const title = await page.evaluate(
        `return document.querySelector(".player-bar .player-track-copy strong")?.textContent ?? null;`,
      );
      const pressed = await page.evaluate(
        `return document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed");`,
      );
      return {
        ratings,
        auto,
        clicked,
        playing,
        queuedAll,
        shuffled,
        lateCleanLookup,
        cleaned,
        filtered,
        shuffledOff,
        title: typeof title === "string" ? title : `missing(${String(title)})`,
        pressed:
          typeof pressed === "string" ? pressed : `missing(${String(pressed)})`,
        ids,
        ordered,
        sameOrder:
          ordered &&
          JSON.stringify(ids) === JSON.stringify(order) &&
          after.queue.activeId === "song-a",
        order,
      };
    } finally {
      if (lateCleanIds) {
        await restoreLateCleanRatings(page);
        await fixtureCall(page, "configure", [
          { numericPlaylistCatalogIds: false },
        ]);
      }
    }
  };
  const skipped = await run({
    explicitIds: ["song-duplicate"],
    cleanIds: ["song-a", "song-c", "song-e", "song-f"],
    lateCleanIds: null,
  });
  const allClean = await run({
    explicitIds: [],
    cleanIds: [],
    lateCleanIds: ["song-a", "song-duplicate", "song-c", "song-e", "song-f"],
  });
  check(
    "Clean during shuffled playback keeps playlist order when Shuffle turns off",
    skipped.ratings &&
      skipped.playing &&
      skipped.queuedAll &&
      skipped.shuffled &&
      skipped.cleaned &&
      skipped.filtered &&
      skipped.shuffledOff &&
      skipped.title === "Track A" &&
      skipped.pressed === "false" &&
      skipped.sameOrder &&
      allClean.ratings &&
      allClean.playing &&
      allClean.queuedAll &&
      allClean.shuffled &&
      allClean.lateCleanLookup &&
      allClean.cleaned &&
      allClean.filtered &&
      allClean.shuffledOff &&
      allClean.title === "Track A" &&
      allClean.pressed === "false" &&
      allClean.sameOrder,
    { skipped, allClean },
  );
  await setShuffle(page, false);
  await chooseExplicit(page, "auto");
}
export async function runExplicitContent({ page, check }) {
  await fixtureCall(page, "reset");
  await deleteSavedQueue(page);

  const originalSettings = await savedSettings(page);
  const legacy = await saveLegacyPreference(page);
  const reloaded = await reloadApp(page);
  // Reload creates a fresh fixture. Clear any prior scenario's parked queue
  // before configuring ratings for this scenario.
  await leaveNoParkedQueue(page);
  await deleteSavedQueue(page);
  await fixtureCall(page, "configure", [
    {
      restricted: false,
      explicitSongIds: [EXPLICIT_ID],
      cleanSongIds: ["song-a"],
      autoplayStation: "ok",
    },
  ]);
  const saved = await savedSettings(page);
  const initialProvider = await snapshot(page);
  const shown = await openSettings(page);
  const options = shown
    ? await page.evaluate(
        `return [...${SELECT}.options].map((option) => option.value);`,
      )
    : [];
  const advanced = await page.evaluate(`
    const heading = document.querySelector('[aria-labelledby="advanced-heading"]');
    return heading ? heading.innerText : "";
  `);
  check(
    "legacy Allow and explicitFix settings are forced to Auto and disabled",
    reloaded &&
      legacy.explicitContent === "auto" &&
      legacy.explicitFix !== true &&
      saved.explicitContent === "auto" &&
      saved.explicitFix !== true,
    { reloaded, legacy, saved },
  );
  check(
    "the UI offers only Auto and Clean and contains no bypass control",
    shown &&
      options.join(",") === "auto,clean" &&
      !advanced.includes("Fix explicit songs not playing"),
    { shown, options, advanced },
  );
  check(
    "Auto applies the saved provider autoplay preference",
    saved.autoplay === true && initialProvider.autoplayEnabled === true,
    {
      savedAutoplay: saved.autoplay,
      providerAutoplay: initialProvider.autoplayEnabled,
    },
  );

  const cleanApiReady = await installEquivalent(page, { clean: true });
  await chooseExplicit(page, "auto");
  const started = await clickTrackRow(page, "song-a");
  const firstQueueReady = await waitFor(
    page,
    FIXTURE +
      '.snapshot().transitions.some((item) => item.type === "setQueue")',
  );
  const beforeCleanFilter = await latestSetQueue(page);
  const contextInsertion = await contextPlayNext(page, EXPLICIT_ID);
  const contextDescriptorRating =
    contextInsertion.descriptor?.items?.[0]?.attributes?.contentRating;
  check(
    "queue context actions retain the known explicit rating in MusicKit song details",
    contextInsertion.rowReady &&
      contextInsertion.target?.explicit === "true" &&
      contextInsertion.clicked &&
      contextInsertion.inserted &&
      contextDescriptorRating === "explicit",
    {
      contextInsertion,
      contextDescriptorRating,
    },
  );
  const beforeCleanCount = (await snapshot(page)).transitions.filter(
    (item) => item.type === "setQueue",
  ).length;
  const cleanSelected = await chooseExplicit(page, "clean");
  const cleanQueueReady = await waitFor(
    page,
    FIXTURE +
      '.snapshot().transitions.filter((item) => item.type === "setQueue").length > ' +
      beforeCleanCount,
  );
  const cleanQueue = await latestSetQueue(page);
  const cleanCalls = await page.evaluate(
    "return window.__ARLET_CLEAN_EQUIVALENCE_CALLS__ ?? [];",
  );
  const cleanAutoplayDisabled = await waitFor(
    page,
    FIXTURE + ".snapshot().autoplayEnabled === false",
  );
  const cleanSnapshot = await snapshot(page);
  const explicitWrites = cleanSnapshot.transitions.filter(
    (item) => item.type === "restrictedEnabled",
  ).length;
  const explicitReads = cleanSnapshot.restrictedEnabledReads;
  check(
    "Clean filters a live queue to verified clean originals without switching recordings",
    cleanApiReady &&
      cleanSelected &&
      started &&
      firstQueueReady &&
      cleanQueueReady &&
      beforeCleanFilter?.ids?.includes(EXPLICIT_ID) &&
      cleanQueue?.ids?.includes("song-e") &&
      !cleanQueue?.ids?.includes(EXPLICIT_ID) &&
      !cleanQueue?.ids?.includes(CLEAN_ID) &&
      cleanCalls.length === 0 &&
      cleanAutoplayDisabled &&
      cleanSnapshot.autoplayEnabled === false &&
      cleanSnapshot.queue.autoplay.ids.length === 0,
    {
      cleanApiReady,
      cleanSelected,
      started,
      firstQueueReady,
      beforeCleanFilter,
      cleanQueueReady,
      cleanQueue,
      cleanCalls,
      cleanAutoplayDisabled,
      cleanSnapshotAutoplay: cleanSnapshot.autoplayEnabled,
      cleanQueueAutoplay: cleanSnapshot.queue.autoplay.ids,
    },
  );
  check(
    "Clean never reads or writes MusicKit's account policy",
    explicitWrites === 0 && explicitReads === 0,
    { explicitReads, explicitWrites },
  );

  await fixtureCall(page, "finishCurrentTrack");
  const automaticallyAdvanced = await waitFor(
    page,
    FIXTURE + '.snapshot().queue.activeId === "song-e"',
  );
  check(
    "automatic queue advances stay on the verified clean queue",
    automaticallyAdvanced &&
      (await snapshot(page)).queue.items.every(
        (item) => !item.id.startsWith("autoplay-") && item.id !== EXPLICIT_ID,
      ),
    { automaticallyAdvanced, queue: (await snapshot(page)).queue },
  );

  await page.evaluate(`
    const instance = window.MusicKit?.getInstance?.();
    if (!instance) return false;
    instance.autoplayEnabled = true;
    return true;
  `);
  const delayedAutoplayRejected = await waitFor(
    page,
    FIXTURE +
      ".snapshot().autoplayEnabled === false && window.__ARLET_E2E_MUSIC__.snapshot().queue.autoplay.ids.length === 0",
  );
  const afterDelayedAutoplay = await snapshot(page);
  check(
    "provider autoplay events during Clean cannot leave unverified suggestions queued",
    delayedAutoplayRejected &&
      afterDelayedAutoplay.autoplayEnabled === false &&
      afterDelayedAutoplay.queue.autoplay.ids.length === 0 &&
      afterDelayedAutoplay.queue.items.every(
        (item) => !item.id.startsWith("autoplay-") && item.id !== EXPLICIT_ID,
      ),
    {
      delayedAutoplayRejected,
      autoplayEnabled: afterDelayedAutoplay.autoplayEnabled,
      queue: afterDelayedAutoplay.queue,
    },
  );

  await chooseExplicit(page, "auto");
  const autoRestored = await waitFor(
    page,
    FIXTURE + ".snapshot().autoplayEnabled === true",
  );
  const cleanEquivalentAvailable = await installEquivalent(page, {
    clean: true,
  });
  const beforeUnavailable = (await snapshot(page)).transitions.filter(
    (item) => item.type === "setQueue",
  ).length;
  const restartedAutoPlay = await clickTrackRow(page, "song-a");
  const autoQueueReady = await waitFor(
    page,
    FIXTURE +
      '.snapshot().transitions.filter((item) => item.type === "setQueue").length > ' +
      beforeUnavailable,
  );
  const beforeRejected = (await snapshot(page)).transitions.filter(
    (item) => item.type === "setQueue",
  ).length;
  await chooseExplicit(page, "clean");
  const rejectedEquivalentReady = await waitFor(
    page,
    FIXTURE +
      '.snapshot().transitions.filter((item) => item.type === "setQueue").length > ' +
      beforeRejected,
  );
  const afterUnavailable = await latestSetQueue(page);
  const rejectedEquivalents = await page.evaluate(
    "return window.__ARLET_CLEAN_EQUIVALENCE_CALLS__ ?? [];",
  );
  check(
    "Clean never switches to a different recording, even when Apple has a clean equivalent",
    cleanEquivalentAvailable &&
      restartedAutoPlay &&
      autoQueueReady &&
      autoRestored &&
      rejectedEquivalentReady &&
      !afterUnavailable?.ids?.includes(EXPLICIT_ID) &&
      !afterUnavailable?.ids?.includes(CLEAN_ID) &&
      afterUnavailable?.ids?.includes("song-e") &&
      rejectedEquivalents.length === 0,
    {
      cleanEquivalentAvailable,
      restartedAutoPlay,
      autoQueueReady,
      autoRestored,
      rejectedEquivalentReady,
      afterUnavailable,
      rejectedEquivalents,
    },
  );

  await checkCleanSkipsUnrated(page, check);

  const final = await snapshot(page);
  check(
    "explicit content cleanup leaves provider policy untouched",
    final.transitions.every((item) => item.type !== "restrictedEnabled") &&
      final.restrictedEnabledReads === 0,
    {
      policyReads: final.restrictedEnabledReads,
      policyWrites: final.transitions.filter(
        (item) => item.type === "restrictedEnabled",
      ).length,
    },
  );

  await fixtureCall(page, "seedQueue", [3]);
  const unverifiedProviderQueueCleared = await waitFor(
    page,
    FIXTURE + ".snapshot().queue.items.length === 0",
  );
  const afterUnverifiedProviderQueue = await snapshot(page);
  check(
    "delayed provider queue changes fail closed while Clean is active",
    unverifiedProviderQueueCleared &&
      afterUnverifiedProviderQueue.autoplayEnabled === false &&
      afterUnverifiedProviderQueue.queue.items.length === 0 &&
      afterUnverifiedProviderQueue.transitions.some(
        (item) => item.type === "stop",
      ),
    {
      unverifiedProviderQueueCleared,
      queue: afterUnverifiedProviderQueue.queue,
      autoplayEnabled: afterUnverifiedProviderQueue.autoplayEnabled,
    },
  );

  const autoCleanup = await chooseExplicit(page, "auto");
  const autoplayCleanup = await setAutoplayPreference(
    page,
    originalSettings.autoplay === true,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  const cleanupSettings = await savedSettings(page);
  const cleanupProvider = await snapshot(page);
  check(
    "explicit-content leaves Auto and the original autoplay preference for the next scenario",
    autoCleanup &&
      autoplayCleanup &&
      cleanupSettings.explicitContent === "auto" &&
      cleanupSettings.autoplay === (originalSettings.autoplay === true) &&
      cleanupProvider.autoplayEnabled === (originalSettings.autoplay === true),
    {
      autoCleanup,
      autoplayCleanup,
      explicitContent: cleanupSettings.explicitContent,
      savedAutoplay: cleanupSettings.autoplay,
      providerAutoplay: cleanupProvider.autoplayEnabled,
    },
  );

  // Restricted account: Apple's report makes live setQueue drop explicit songs
  // silently. The section runs after every restrictedEnabled write above, so
  // those checks still see none; reads are measured across it.
  const restrictedReadsBefore = (await snapshot(page)).restrictedEnabledReads;
  await fixtureCall(page, "configure", [
    { restricted: true, explicitSongIds: [DUPLICATE_ID, EXPLICIT_ID] },
  ]);
  const mixedRatings = await refreshPlaylistRatings(page, [
    DUPLICATE_ID,
    EXPLICIT_ID,
  ]);
  const mixedSetQueuesBefore = await countTransitions(page, "setQueue");
  const mixedPlaysBefore = await countTransitions(page, "play");
  const mixedRun = {
    ratingsReady: mixedRatings,
    clicked: false,
    queued: false,
    played: false,
  };
  let mixedActions = { notices: [], errors: [] };
  await startActionWatch(page);
  try {
    mixedRun.clicked = mixedRatings && (await clickTrackRow(page, EXPLICIT_ID));
    mixedRun.queued = await waitFor(
      page,
      FIXTURE +
        `.snapshot().transitions.filter((item) => item.type === "setQueue").length > ${mixedSetQueuesBefore}`,
    );
    mixedRun.played = await waitFor(
      page,
      FIXTURE +
        `.snapshot().transitions.filter((item) => item.type === "play").length > ${mixedPlaysBefore}`,
    );
  } finally {
    mixedActions = await stopActionWatch(page);
  }
  const mixedSnapshot = await snapshot(page);
  const mixedPlay = mixedSnapshot.transitions
    .filter((item) => item.type === "play")
    .at(-1);
  const mixedSetQueue = mixedSnapshot.transitions
    .filter((item) => item.type === "setQueue")
    .at(-1);
  const mixedProviderIds = mixedSnapshot.queue.items.map((item) => item.id);
  check(
    "restricted Auto Play starts the first song MusicKit kept after the clicked explicit song",
    mixedRun.ratingsReady &&
      mixedRun.clicked &&
      mixedRun.queued &&
      mixedRun.played &&
      mixedPlay?.id === PLAYLIST_CLEAN_ID &&
      mixedSnapshot.queue.activeId === PLAYLIST_CLEAN_ID &&
      !mixedProviderIds.includes(EXPLICIT_ID) &&
      !mixedProviderIds.includes(DUPLICATE_ID) &&
      !mixedSetQueue?.ids?.includes(EXPLICIT_ID) &&
      !mixedSetQueue?.ids?.includes(DUPLICATE_ID),
    {
      mixedRun,
      mixedRatingsExplicit: [DUPLICATE_ID, EXPLICIT_ID],
      mixedPlay,
      activeId: mixedSnapshot.queue.activeId,
      providerIds: mixedProviderIds,
      setQueueIds: mixedSetQueue?.ids ?? null,
    },
  );
  check(
    "restricted Auto Play reports the removed explicit songs without an auto-skip notice",
    mixedActions.notices.some(
      (notice) =>
        notice.includes("explicit song") &&
        notice.includes("because Apple Music restricted explicit content."),
    ) && !mixedActions.notices.some((notice) => notice.includes("Skipped “")),
    { notices: mixedActions.notices, errors: mixedActions.errors },
  );

  // Failure mode: a song the restriction removed stays in Previous's history,
  // so going back sends it to MusicKit again.
  const restrictedMark = await countTransitions(page, "setQueue");
  const restrictedPlaysBefore = await countTransitions(page, "play");
  await page.evaluate(
    `document.querySelector('button[aria-label="Previous song"]')?.click(); return true;`,
  );
  const wentBack = await waitFor(
    page,
    FIXTURE +
      `.snapshot().transitions.filter((item) => item.type === "play").length > ${restrictedPlaysBefore}`,
  );
  const backSnapshot = await snapshot(page);
  const backIds = backSnapshot.transitions
    .filter((item) => item.type === "setQueue")
    .slice(restrictedMark)
    .flatMap((item) => item.ids ?? []);
  check(
    "Previous after a restricted Play does not send the removed songs again",
    wentBack &&
      backSnapshot.queue.activeId === "song-a" &&
      backIds.length > 0 &&
      !backIds.includes(EXPLICIT_ID) &&
      !backIds.includes(DUPLICATE_ID),
    { wentBack, activeId: backSnapshot.queue.activeId, backIds },
  );

  // Nothing playable: every playlist-1 song is explicit, so the restriction
  // empties the queue and the fixture records CONTENT_RESTRICTED. The Play from
  // the last song then has nothing to start, so it must fail without a retry
  // by ID, and without the auto-skip notice.
  await fixtureCall(page, "configure", [
    {
      restricted: true,
      explicitSongIds: [
        "song-a",
        DUPLICATE_ID,
        EXPLICIT_ID,
        PLAYLIST_CLEAN_ID,
        PLAYLIST_LAST_ID,
      ],
    },
  ]);
  const emptySetQueuesBefore = await countTransitions(page, "setQueue");
  const emptyFailuresBefore = await countTransitions(
    page,
    "playbackError",
    "CONTENT_RESTRICTED",
  );
  const emptyRatings = await refreshPlaylistRatings(page, PLAYLIST_TRACK_IDS);
  const emptyRun = {
    ratingsReady: emptyRatings,
    clicked: false,
    failed: false,
    errored: false,
  };
  let emptyActions = { notices: [], errors: [] };
  await startActionWatch(page);
  try {
    emptyRun.clicked =
      emptyRatings && (await clickTrackRow(page, PLAYLIST_LAST_ID));
    emptyRun.failed = await waitFor(
      page,
      FIXTURE +
        `.snapshot().transitions.filter((item) => item.type === "playbackError" && item.reason === "CONTENT_RESTRICTED").length > ${emptyFailuresBefore}`,
    );
    emptyRun.errored = await waitFor(
      page,
      `(window.__ARLET_EXPLICIT_ACTIONS__?.errors ?? []).some((message) => message.includes(${q(RESTRICTED_ERROR)}))`,
    );
    // Give a retry by ID time to reach the fixture before counting setQueues.
    await new Promise((resolve) => setTimeout(resolve, 500));
  } finally {
    emptyActions = await stopActionWatch(page);
  }
  const emptySetQueues =
    (await countTransitions(page, "setQueue")) - emptySetQueuesBefore;
  const emptyFailures =
    (await countTransitions(page, "playbackError", "CONTENT_RESTRICTED")) -
    emptyFailuresBefore;
  check(
    "a Play with nothing playable from the clicked song fails once, without a retry by ID",
    emptyRun.ratingsReady &&
      emptyRun.clicked &&
      emptyRun.failed &&
      emptyRun.errored &&
      emptySetQueues === 1 &&
      emptyFailures >= 1 &&
      !emptyActions.notices.some((notice) => notice.includes("Skipped “")),
    {
      emptyRun,
      emptyRatingsExplicit: PLAYLIST_TRACK_IDS,
      newSetQueues: emptySetQueues,
      restrictedFailures: emptyFailures,
      notices: emptyActions.notices,
      errors: emptyActions.errors,
    },
  );

  // Shuffle on: the playlist is short, so Arlet sends it in order with the
  // clicked song (the last row) first, and only that song is explicit. MusicKit
  // shuffles the queue itself, so the clicked song's position means nothing
  // afterwards; a kept song must still start, with the skip notice shown.
  const shuffleKept = PLAYLIST_TRACK_IDS.slice(0, -1);
  await fixtureCall(page, "configure", [
    { restricted: true, explicitSongIds: [PLAYLIST_LAST_ID] },
  ]);
  const shuffleRatings = await refreshPlaylistRatings(page, [PLAYLIST_LAST_ID]);
  const shuffleOn = await setShuffle(page, true);
  const shuffleSetQueuesBefore = await countTransitions(page, "setQueue");
  const shufflePlaysBefore = await countTransitions(page, "play");
  const shuffleErrorsBefore = await countTransitions(page, "playbackError");
  const shuffleRun = {
    ratingsReady: shuffleRatings,
    shuffleOn,
    clicked: false,
    queued: false,
    played: false,
  };
  let shuffleActions = { notices: [], errors: [] };
  await startActionWatch(page);
  try {
    shuffleRun.clicked =
      shuffleRatings &&
      shuffleOn &&
      (await clickTrackRow(page, PLAYLIST_LAST_ID));
    shuffleRun.queued = await waitFor(
      page,
      FIXTURE +
        `.snapshot().transitions.filter((item) => item.type === "setQueue").length > ${shuffleSetQueuesBefore}`,
    );
    shuffleRun.played = await waitFor(
      page,
      FIXTURE +
        `.snapshot().transitions.filter((item) => item.type === "play").length > ${shufflePlaysBefore}`,
    );
    await sleep(800);
  } finally {
    shuffleActions = await stopActionWatch(page);
  }
  const shuffleSnapshot = await snapshot(page);
  const shuffleErrors = await countTransitions(page, "playbackError");
  check(
    "shuffled restricted Play starts a kept song when the clicked explicit song is dropped",
    shuffleRun.ratingsReady &&
      shuffleRun.clicked &&
      shuffleRun.queued &&
      shuffleRun.played &&
      shuffleKept.includes(shuffleSnapshot.queue.activeId) &&
      !shuffleActions.errors.some((message) =>
        message.includes(RESTRICTED_ERROR),
      ) &&
      shuffleErrors === shuffleErrorsBefore,
    {
      shuffleRun,
      activeId: shuffleSnapshot.queue.activeId,
      keptIds: shuffleKept,
      errors: shuffleActions.errors,
      playbackErrors: shuffleErrors - shuffleErrorsBefore,
    },
  );
  check(
    "shuffled restricted Play shows the one-song skip notice",
    shuffleActions.notices.includes(SKIPPED_ONE_NOTICE),
    { notices: shuffleActions.notices },
  );
  await setShuffle(page, false);

  // Long playlist: the first refill's last song (big-0115) is explicit, so
  // MusicKit drops it from playLater. The next refill is anchored on the last
  // song the provider kept; the rest of the playlist must survive a skip.
  await fixtureCall(page, "configure", [
    { restricted: true, explicitSongIds: [BIG_REFILL_LAST_ID] },
  ]);
  const bigDebugOn = await setDebugMode(page, true);
  const bigLogBefore = (await readAppLog(page)).length;
  const bigStarted = await playBigPlaylistFromFirstRow(page);
  await openUpNext(page);
  const bigRefilled = await waitFor(
    page,
    FIXTURE +
      '.snapshot().transitions.some((item) => item.type === "playLater")',
    20_000,
  );
  const bigRestShown = await waitFor(
    page,
    `document.querySelector(".queue-rest-note")?.textContent?.includes("1,084 more songs")`,
    20_000,
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Next song"]')?.click();
    return true;
  `);
  const bigSkipped = await waitFor(
    page,
    FIXTURE + `.snapshot().queue.activeId !== ${q(BIG_FIRST_ID)}`,
    10_000,
  );
  await sleep(1000);
  const bigSnapshot = await snapshot(page);
  const bigRemaining = await remainingSongs(page);
  const bigRestNoted = await page.evaluate(
    `return Boolean(document.querySelector(".queue-rest-note"));`,
  );
  const bigQueueIds = bigSnapshot.queue.items.map((item) => item.id);
  const bigLog = (await readAppLog(page)).slice(bigLogBefore);
  check(
    "a long playlist keeps its unqueued songs after a restricted refill drops its last song",
    bigStarted &&
      bigRefilled &&
      bigRestShown &&
      bigSkipped &&
      bigRestNoted &&
      bigRemaining > 0 &&
      !bigQueueIds.includes(BIG_REFILL_LAST_ID),
    {
      bigStarted,
      bigRefilled,
      bigRestShown,
      bigSkipped,
      bigRemaining,
      bigRestNoted,
      activeId: bigSnapshot.queue.activeId,
      queueLength: bigQueueIds.length,
      refillLastInQueue: bigQueueIds.includes(BIG_REFILL_LAST_ID),
    },
  );
  check(
    "the refill logs the removed song and does not replace the playlist's queue",
    bigDebugOn &&
      bigLog.includes(INSERT_DROP_LOG) &&
      !bigLog.includes(REPLACED_QUEUE_LOG),
    {
      bigDebugOn,
      logged: bigLog.includes(INSERT_DROP_LOG),
      replaced: bigLog.includes(REPLACED_QUEUE_LOG),
    },
  );
  await setDebugMode(page, originalSettings.debugMode === true);

  const restrictedReadsAfter = (await snapshot(page)).restrictedEnabledReads;
  check(
    "restricted-account checks never read MusicKit's restrictedEnabled",
    restrictedReadsAfter <= restrictedReadsBefore,
    { before: restrictedReadsBefore, after: restrictedReadsAfter },
  );

  await setShuffle(page, false);
  await fixtureCall(page, "configure", [
    {
      autoplayStation: "refused",
      explicitSongIds: [],
      cleanSongIds: [],
      restricted: false,
    },
  ]);
  await page.evaluate(`
    window.__ARLET_CLEAN_MODE__ = undefined;
    window.__ARLET_CLEAN_EQUIVALENCE_CALLS__ = [];
    return true;
  `);

  // Start these checks from a clean app: earlier restricted cases leave a
  // queue behind whose Clean enforcement could race a new Play.
  await fixtureCall(page, "reset");
  await sleep(2500);
  await deleteSavedQueue(page);
  await reloadApp(page);
  await fixtureCall(page, "reset");

  // Failure modes: Clean stops after the first all-explicit page and reports
  // no clean songs instead of loading page 2 and playing its clean song; or
  // it keeps loading pages after a clean song at the chosen position is in.
  const firstBigPageIds = Array.from(
    { length: 300 },
    (_, index) => `big-${String(index).padStart(4, "0")}`,
  );
  const BIG_PAGE_TWO_FIRST_ID = "big-0300";
  await fixtureCall(page, "configure", [
    {
      explicitSongIds: firstBigPageIds,
      cleanSongIds: [BIG_PAGE_TWO_FIRST_ID],
    },
  ]);
  const cleanPagesMode = await chooseExplicit(page, "clean");
  const cleanPagesMark = await snapshot(page);
  await fixtureCall(page, "selectContext", [
    { id: "playlist-big", kind: "playlist", source: "library" },
  ]);
  const cleanPagesMenu = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`,
  );
  await page.evaluate(`
    document.querySelector('.context-menu [data-menu-item="play-now"]')?.click();
    return true;
  `);
  const cleanPagesPlayed = await waitFor(
    page,
    FIXTURE +
      `.snapshot().transitions.slice(${cleanPagesMark.transitions.length})
        .some((item) => item.type === "play") && ` +
      `window.__ARLET_E2E_MUSIC__.snapshot().queue.activeId === ${q(BIG_PAGE_TWO_FIRST_ID)}`,
    15_000,
  );
  const cleanPagesAfter = await snapshot(page);
  const cleanPagesRequests = cleanPagesAfter.requests
    .slice(cleanPagesMark.requests.length)
    .map((request) => String(request.path));
  const cleanPagesQueue = await page.evaluate(`
    return {
      title: document.querySelector(".player-bar .player-track-copy strong")?.textContent ?? null,
      error: Boolean(document.querySelector(".player-error")),
    };
  `);
  check(
    "Clean loads past an all-explicit first page to play the clean song after it",
    cleanPagesMode &&
      cleanPagesMenu &&
      cleanPagesPlayed &&
      cleanPagesRequests.some((path) =>
        path.includes("playlists/playlist-big/tracks?offset=300"),
      ) &&
      cleanPagesAfter.queue.activeId === BIG_PAGE_TWO_FIRST_ID &&
      cleanPagesQueue.title === "Big Track 300" &&
      !cleanPagesQueue.error,
    {
      cleanPagesMode,
      cleanPagesMenu,
      cleanPagesPlayed,
      cleanPagesQueue,
      requests: cleanPagesRequests,
      activeId: cleanPagesAfter.queue.activeId,
    },
  );

  // Failure modes: Clean removes the parked current song but leaves the old
  // position and duration, so the replacement shows 72 s of 240 s and Play
  // seeks to the old position instead of starting the new song at zero.
  const RELEASE_DELAY_MS = 60_000;
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [
    {
      explicitSongIds: ["song-a", "song-duplicate", "song-c"],
      cleanSongIds: ["song-e", "song-f"],
      restricted: false,
    },
  ]);
  await chooseExplicit(page, "auto");
  await clickTrackRow(page, "song-a");
  const parkedQueuePlaying = await waitFor(
    page,
    `document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
  );
  await fixtureCall(page, "emitPlaybackTime", [72, 240]);
  const parkMark = await snapshot(page);
  await page.evaluate(`
    window.__ARLET_EXPLICIT_NATIVE_SET_TIMEOUT__ ??= window.setTimeout;
    const native = window.__ARLET_EXPLICIT_NATIVE_SET_TIMEOUT__;
    window.setTimeout = (callback, delay, ...rest) =>
      native(callback, delay === ${RELEASE_DELAY_MS} ? 50 : delay, ...rest);
    return true;
  `);
  await page.evaluate(`
    document.querySelector(".play-button")?.click();
    return true;
  `);
  const parkedHandoff = await waitFor(
    page,
    FIXTURE +
      `.snapshot().transitions.slice(${parkMark.transitions.length})
        .some((item) => item.type === "stop")`,
  );
  await page.evaluate(`
    if (window.__ARLET_EXPLICIT_NATIVE_SET_TIMEOUT__) {
      window.setTimeout = window.__ARLET_EXPLICIT_NATIVE_SET_TIMEOUT__;
      delete window.__ARLET_EXPLICIT_NATIVE_SET_TIMEOUT__;
    }
    return true;
  `);
  const parkedBeforeClean = await page.evaluate(`
    const input = document.querySelector('.player-progress input');
    return {
      title: document.querySelector(".player-bar .player-track-copy strong")?.textContent ?? null,
      position: input?.getAttribute("aria-valuetext") ?? null,
    };
  `);
  await chooseExplicit(page, "clean");
  const parkedCleanShown = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track E" &&
      document.querySelector(".player-progress input")?.getAttribute("aria-valuetext") === "0:00 of 3:00"`,
    10_000,
  );
  const parkedAfterClean = await page.evaluate(`
    const input = document.querySelector('.player-progress input');
    return {
      title: document.querySelector(".player-bar .player-track-copy strong")?.textContent ?? null,
      position: input?.getAttribute("aria-valuetext") ?? null,
    };
  `);
  const parkedPlayMark = await snapshot(page);
  await page.evaluate(`
    document.querySelector(".play-button")?.click();
    return true;
  `);
  const parkedPlayed = await waitFor(
    page,
    FIXTURE +
      `.snapshot().transitions.slice(${parkedPlayMark.transitions.length})
        .some((item) => item.type === "play")`,
    10_000,
  );
  await sleep(500);
  const parkedAfterPlay = await snapshot(page);
  const parkedPlayTransitions = parkedAfterPlay.transitions.slice(
    parkedPlayMark.transitions.length,
  );
  check(
    "Clean removing a parked current song resets the replacement to position zero",
    parkedQueuePlaying &&
      parkedHandoff &&
      parkedBeforeClean.title === "Track A" &&
      parkedBeforeClean.position === "1:12 of 4:00" &&
      parkedCleanShown &&
      parkedAfterClean.title === "Track E" &&
      parkedAfterClean.position === "0:00 of 3:00" &&
      parkedPlayed &&
      parkedAfterPlay.queue.activeId === "song-e" &&
      parkedAfterPlay.queue.items.map((item) => item.id).join(",") ===
        "song-e,song-f" &&
      !parkedPlayTransitions.some((item) => item.type === "seekToTime"),
    {
      parkedQueuePlaying,
      parkedHandoff,
      beforeClean: parkedBeforeClean,
      cleanShown: parkedCleanShown,
      afterClean: parkedAfterClean,
      parkedPlayed,
      queue: parkedAfterPlay.queue,
      transitions: parkedPlayTransitions,
    },
  );

  // Failure modes: a Play started while a Clean clear is in flight has its
  // queue or state wiped by the stale clear, its empty setQueue lands after the
  // new Play's setQueue, or the superseded clear still shows its notice.
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [
    {
      explicitSongIds: [
        "song-a",
        "song-duplicate",
        "song-c",
        "song-e",
        "song-f",
      ],
      cleanSongIds: [],
    },
  ]);
  await chooseExplicit(page, "auto");
  await clickTrackRow(page, "song-a");
  const clearRacePlaying = await waitFor(
    page,
    `document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
  );
  await fixtureCall(page, "configure", [{ holdSetQueue: true }]);
  const clearRaceMode = await chooseExplicit(page, "clean");
  const clearRaceHeld = await waitFor(
    page,
    FIXTURE + ".snapshot().queueEdit.setQueueHeld === 1",
    10_000,
  );
  await fixtureCall(page, "configure", [
    { explicitSongIds: [], cleanSongIds: ["song-e", "song-f"] },
  ]);
  await startActionWatch(page);
  const clearRaceMark = await snapshot(page);
  const clearRaceStartsBefore = clearRaceMark.queueEdit.setQueueStarts;
  await fixtureCall(page, "selectContext", [
    { id: "playlist-1", kind: "playlist", source: "library" },
  ]);
  const clearRaceMenu = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-now"]:not(:disabled)')`,
  );
  await page.evaluate(`
    document.querySelector('.context-menu [data-menu-item="play-now"]')?.click();
    return true;
  `);
  const clearRaceRequested = await waitFor(
    page,
    FIXTURE +
      `.snapshot().requests.slice(${clearRaceMark.requests.length})
        .some((request) => String(request.path).includes("playlists/playlist-1/tracks?offset=4"))`,
    10_000,
  );
  await sleep(500);
  const clearRaceWaiting = await snapshot(page);
  const heldWhileWaiting = {
    starts: clearRaceWaiting.queueEdit.setQueueStarts - clearRaceStartsBefore,
    held: clearRaceWaiting.queueEdit.setQueueHeld,
  };
  await fixtureCall(page, "configure", [{ holdSetQueue: false }]);
  await fixtureCall(page, "releaseSetQueue");
  const clearRacePlayed = await waitFor(
    page,
    FIXTURE +
      `.snapshot().transitions.slice(${clearRaceMark.transitions.length})
        .some((item) => item.type === "play") &&
      window.__ARLET_E2E_MUSIC__.snapshot().queue.activeId === "song-e"`,
    15_000,
  );
  await sleep(500);
  const clearRaceActions = await stopActionWatch(page);
  const clearRaceAfter = await snapshot(page);
  const clearRaceQueue = await page.evaluate(`
    return {
      title: document.querySelector(".player-bar .player-track-copy strong")?.textContent ?? null,
      label: document.querySelector(".play-button")?.getAttribute("aria-label") ?? null,
    };
  `);
  const clearRaceSetQueues = clearRaceAfter.transitions
    .slice(clearRaceMark.transitions.length)
    .filter((item) => item.type === "setQueue");
  check(
    "a Play started while a Clean clear is in flight keeps its queue and plays",
    clearRacePlaying &&
      clearRaceMode &&
      clearRaceHeld &&
      clearRaceMenu &&
      clearRaceRequested &&
      heldWhileWaiting.starts === 0 &&
      heldWhileWaiting.held === 1 &&
      clearRacePlayed &&
      clearRaceQueue.title === "Track E" &&
      clearRaceQueue.label === "Pause" &&
      clearRaceAfter.queue.activeId === "song-e" &&
      clearRaceAfter.queue.items.map((item) => item.id).join(",") ===
        "song-e,song-f" &&
      clearRaceSetQueues.length >= 1 &&
      clearRaceSetQueues.at(-1)?.ids?.join(",") === "song-e,song-f" &&
      !clearRaceActions.notices.some((notice) =>
        notice.includes("Clean stopped playback"),
      ),
    {
      clearRacePlaying,
      clearRaceMode,
      clearRaceHeld,
      clearRaceMenu,
      clearRaceRequested,
      heldWhileWaiting,
      clearRacePlayed,
      queue: clearRaceAfter.queue,
      ui: clearRaceQueue,
      setQueues: clearRaceSetQueues,
      notices: clearRaceActions.notices,
      errors: clearRaceActions.errors,
    },
  );

  // Shuffle Play on a list whose only clean song is the first one. A random
  // start after it must fall back to that first clean song.
  // Failure modes: a shuffled Play whose random start lands after the only
  // clean song fails with "No verified clean songs are available from this
  // selection." instead of playing the clean song; repeated attempts make a
  // start after row 1 overwhelmingly likely.
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [
    {
      explicitSongIds: ["song-duplicate", "song-c", "song-e", "song-f"],
      cleanSongIds: ["song-a"],
    },
  ]);
  const shuffleCleanRatings = await refreshPlaylistRatings(page, [
    "song-duplicate",
    "song-c",
    "song-e",
    "song-f",
  ]);
  const shuffleCleanMode = await chooseExplicit(page, "clean");
  await page.evaluate('location.hash = "#/playlist/playlist-1"; return true;');
  const shuffleCleanReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 6 &&
      [...document.querySelectorAll("button")].some(
        (button) => button.textContent.trim() === "Shuffle" && !button.disabled,
      )`,
  );
  const SHUFFLE_CLEAN_ATTEMPTS = 20;
  let shuffleCleanSuccesses = 0;
  let shuffleCleanFailures = 0;
  if (shuffleCleanReady) {
    await startActionWatch(page);
    for (let attempt = 0; attempt < SHUFFLE_CLEAN_ATTEMPTS; attempt += 1) {
      const attemptMark = await snapshot(page);
      const errorsBefore = await page.evaluate(
        "return window.__ARLET_EXPLICIT_ACTIONS__?.errors?.length ?? 0;",
      );
      const clicked = await page.evaluate(`
        const button = [...document.querySelectorAll("button")]
          .find((node) => node.textContent.trim() === "Shuffle");
        if (!button || button.disabled) return false;
        button.click();
        return true;
      `);
      const settled =
        clicked &&
        (await waitFor(
          page,
          `(() => {
            const trace = window.__ARLET_E2E_MUSIC__.snapshot();
            const played = trace.transitions
              .slice(${attemptMark.transitions.length})
              .some((item) => item.type === "play");
            const errored =
              (window.__ARLET_EXPLICIT_ACTIONS__?.errors?.length ?? 0) >
              ${errorsBefore};
            return played || errored;
          })()`,
          8_000,
        ));
      const afterAttempt = await snapshot(page);
      const played = afterAttempt.transitions
        .slice(attemptMark.transitions.length)
        .some((item) => item.type === "play");
      const errored =
        (await page.evaluate(
          "return window.__ARLET_EXPLICIT_ACTIONS__?.errors?.length ?? 0;",
        )) > errorsBefore;
      if (played && !errored) shuffleCleanSuccesses += 1;
      if (errored || !settled) shuffleCleanFailures += 1;
      await waitFor(
        page,
        `[...document.querySelectorAll("button")].some(
          (button) => button.textContent.trim() === "Shuffle" && !button.disabled,
        )`,
        5_000,
      );
      await sleep(100);
    }
    const shuffleCleanActions = await stopActionWatch(page);
    const shuffleCleanFinal = await snapshot(page);
    check(
      "Clean Shuffle Play falls back to the first clean song when the random start passes it",
      shuffleCleanRatings &&
        shuffleCleanSuccesses === SHUFFLE_CLEAN_ATTEMPTS &&
        shuffleCleanFailures === 0 &&
        shuffleCleanActions.errors.length === 0 &&
        shuffleCleanFinal.queue.activeId === "song-a" &&
        shuffleCleanFinal.queue.items.map((item) => item.id).join(",") ===
          "song-a",
      {
        shuffleCleanRatings,
        shuffleCleanMode,
        shuffleCleanReady,
        attempts: SHUFFLE_CLEAN_ATTEMPTS,
        successes: shuffleCleanSuccesses,
        failures: shuffleCleanFailures,
        errors: shuffleCleanActions.errors,
        queue: shuffleCleanFinal.queue,
      },
    );
  } else {
    check(
      "Clean Shuffle Play falls back to the first clean song when the random start passes it",
      false,
      { shuffleCleanMode, shuffleCleanReady, attempts: SHUFFLE_CLEAN_ATTEMPTS },
    );
  }
  await setShuffle(page, false);

  await checkCleanDuringShuffleOrder(page, check);
  await checkCleanLaterPages(page, check);
  await checkCleanWhileLoading(page, check);

  await chooseExplicit(page, "auto");
  await fixtureCall(page, "configure", [
    {
      explicitSongIds: [],
      cleanSongIds: [],
      holdSetQueue: false,
    },
  ]);
  await fixtureCall(page, "releaseSetQueue");
}
