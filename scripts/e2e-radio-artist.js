/* Failure modes live in docs/TESTING.md ("Radio and artist pages"). */

import { fixtureCall, waitFor, leaveNoParkedQueue } from "./e2e-helpers.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const SONG_STATION_URL =
  "https://music.apple.com/us/station/navigation-song-station/ra.song-one";
const TOP_IDS = ["top-1", "top-2", "top-3"];
// Key and label pairs, in the order Settings shows them (shortcuts.ts).
const EXPECTED_SHORTCUTS = [
  ["Space", "Play or pause"],
  ["Ctrl+→", "Next song"],
  ["Ctrl+←", "Previous song"],
  ["Ctrl+↑", "Volume up"],
  ["Ctrl+↓", "Volume down"],
  ["Shift+→", "Skip forward 10 seconds"],
  ["Shift+←", "Skip back 10 seconds"],
  ["M", "Mute or unmute"],
  ["Esc", "Close Now Playing"],
  ["F11", "Toggle full screen"],
  ["Ctrl+K", "Search Apple Music"],
  ["Ctrl+R", "Refresh this page"],
  ["Alt+←", "Back"],
  ["Alt+→", "Forward"],
  ["Ctrl+/", "Show keyboard shortcuts"],
  ["Ctrl+Shift+M", "Mini player"],
  ["Ctrl+Click / Shift+Click", "Select songs"],
  ["Ctrl+A", "Select all loaded songs in list"],
  ["Esc", "Clear selection"],
];

const snapshot = (page) => fixtureCall(page, "snapshot");
const transitionsOf = async (page) => (await snapshot(page)).transitions;
const queuesOf = (transitions) =>
  transitions.filter((item) => item.type === "setQueue");

/**
 * Waits until the fixture has answered (or rejected) a request whose path
 * contains `pathPart`, so "late response is dropped" checks run after the
 * late response really arrived instead of after a guessed delay. Only
 * requests after index `since` count.
 */
function waitForRequestSettled(page, pathPart, since = 0, timeoutMs = 8000) {
  return waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.includes(${JSON.stringify(pathPart)}) && (item.completedAt || item.error))`,
    timeoutMs,
  );
}

function waitForRequestStarted(page, pathPart, since = 0, timeoutMs = 8000) {
  return waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${since}).some((item) => item.path.includes(${JSON.stringify(pathPart)}))`,
    timeoutMs,
  );
}

async function openMenuAndClick(page, target, itemId) {
  await fixtureCall(page, "selectContext", [target]);
  const ready = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="${itemId}"]:not(:disabled)')`,
  );
  if (!ready) return false;
  await page.evaluate(
    `document.querySelector('.context-menu [data-menu-item="${itemId}"]').click(); return true;`,
  );
  return true;
}

async function clickHeroButton(page, label) {
  return page.evaluate(`
    const button = [...document.querySelectorAll('.library-detail-actions button')]
      .find((node) => node.textContent.trim() === ${JSON.stringify(label)});
    if (!button) return false;
    button.click();
    return true;
  `);
}

const topSongTitles = (page) =>
  page.evaluate(`
    return [...document.querySelectorAll('.artist-top-songs .library-row-copy strong')]
      .map((node) => node.textContent.trim());
  `);

const SHUFFLE_BUTTON = `document.querySelector('button[aria-label="Toggle shuffle"]')`;
const LONG_IDS = [1, 2, 3, 4, 5, 6].map((number) => `long-${number}`);

const shufflePressed = (page) =>
  page.evaluate(
    `return ${SHUFFLE_BUTTON}?.getAttribute("aria-pressed") ?? null;`,
  );

async function setShuffle(page, on) {
  await waitFor(page, `${SHUFFLE_BUTTON} && !${SHUFFLE_BUTTON}.disabled`);
  await page.evaluate(`
    const button = ${SHUFFLE_BUTTON};
    if (button && (button.getAttribute("aria-pressed") === "true") !== ${on}) button.click();
    return true;
  `);
  return waitFor(
    page,
    `${SHUFFLE_BUTTON}?.getAttribute("aria-pressed") === "${on}"`,
  );
}

/** Plays a song, sets Shuffle, starts a station, and opens the six-song album. */
async function stationThenAlbum(page, shuffle) {
  await fixtureCall(page, "reset");
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await openMenuAndClick(page, "song-e", "play-now");
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "play")`,
  );
  const set = await setShuffle(page, shuffle);
  await openMenuAndClick(page, "nav-multi", "start-station");
  const station = await waitFor(page, `${FIXTURE}.snapshot().queue.isStation`);
  await page.evaluate(`location.hash = "#/album/album-long"; return true;`);
  const rows = await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent === "Long Album" && document.querySelectorAll(".library-track-row").length === 6`,
  );
  await page.evaluate(`
    for (const button of document.querySelectorAll('.action-toast button[aria-label="Dismiss"]')) {
      button.click();
    }
    return true;
  `);
  return set && station && rows;
}

const albumPlaying = (page) =>
  waitFor(
    page,
    `!${FIXTURE}.snapshot().queue.isStation && String(${FIXTURE}.snapshot().queue.activeId).startsWith("long-") && ${FIXTURE}.snapshot().transitions.at(-1)?.type === "play"`,
  );

/**
 * Failure modes: Shuffle on an album during a station reports that shuffle is
 * unavailable and the station plays on; an album played in order after a
 * station, with Shuffle on before it, plays shuffled with Shuffle shown off.
 */
async function checkShuffleAcrossStations(page, check) {
  let ready = await stationThenAlbum(page, false);
  await clickHeroButton(page, "Shuffle");
  let playing = await albumPlaying(page);
  let snap = await snapshot(page);
  let ids = snap.queue.items.map((item) => item.id);
  const toasts = await page.evaluate(
    `return [...document.querySelectorAll('.action-toast-message')].map((node) => node.textContent);`,
  );
  check(
    "album Shuffle during a station starts the album shuffled, with Shuffle on",
    ready &&
      playing &&
      snap.modes.shuffle === true &&
      (await shufflePressed(page)) === "true" &&
      JSON.stringify([...ids].sort()) === JSON.stringify(LONG_IDS) &&
      !toasts.some((text) => text.includes("Shuffle")),
    { ready, playing, ids, modes: snap.modes, toasts },
  );

  ready = await stationThenAlbum(page, true);
  await page.evaluate(
    `document.querySelectorAll(".library-track-row")[3]?.click(); return true;`,
  );
  playing = await albumPlaying(page);
  snap = await snapshot(page);
  ids = snap.queue.items.map((item) => item.id);
  const pressed = await shufflePressed(page);
  check(
    "Shuffle stays on across a station: the next album shows it and shuffles every song",
    ready &&
      playing &&
      snap.modes.shuffle === true &&
      pressed === "true" &&
      snap.queue.activeId === "long-4" &&
      JSON.stringify([...ids].sort()) === JSON.stringify(LONG_IDS),
    { ready, playing, ids, active: snap.queue.activeId, pressed },
  );
  await setShuffle(page, false);
  await fixtureCall(page, "reset");
}

/** Run radio, whole-item queueing, artist page, and shortcut-list checks. */
/**
 * Failure mode: a station that never started stays recorded as playing after
 * MusicKit dropped the old queue, so Play next refuses and Shuffle hides.
 */
async function checkFailedStationForgotten(page, check) {
  await fixtureCall(page, "reset");
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await openMenuAndClick(page, "song-e", "play-now");
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "play")`,
  );
  await fixtureCall(page, "configure", [{ rejectSetQueueAfterStop: true }]);
  await openMenuAndClick(page, "nav-multi", "start-station");
  const rejected = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueueRejected")`,
  );
  await fixtureCall(page, "configure", [{ rejectSetQueueAfterStop: false }]);
  const shuffleShown = await waitFor(page, `${SHUFFLE_BUTTON}`);
  await openMenuAndClick(page, "song-c", "play-next");
  const queued = await waitFor(
    page,
    `${FIXTURE}.snapshot().queue.items.some((item) => item.id === "song-c")`,
  );
  const toasts = await page.evaluate(
    `return [...document.querySelectorAll('.action-toast-message')].map((node) => node.textContent);`,
  );
  check(
    "a station that failed to start is forgotten: Play next works and Shuffle shows",
    rejected &&
      shuffleShown &&
      queued &&
      !toasts.some((text) => text.includes("while a station is playing")),
    { rejected, shuffleShown, queued, toasts },
  );
}

/** Live publishes a bare object with `performer`, and nothing when it ends. */
async function checkLiveTextEnds(page, check) {
  await fixtureCall(page, "reset");
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await openMenuAndClick(page, "nav-multi", "start-station");
  const playing = await waitFor(
    page,
    `${FIXTURE}.snapshot().queue.isStation &&
      ${FIXTURE}.snapshot().queue.index >= 0 &&
      ${FIXTURE}.snapshot().transitions.some((item) => item.type === "play")`,
  );
  await fixtureCall(page, "setLive", [true]);
  await fixtureCall(page, "emitTimedMetadata", [
    { title: "On Air Song", artist: "On Air Performer" },
  ]);
  const text = `(document.querySelector(".player-bar .live-metadata-text")?.textContent ?? "")`;
  const shown = await waitFor(
    page,
    `${text}.includes("On Air Song") && ${text}.includes("On Air Performer")`,
  );
  await fixtureCall(page, "emitTimedMetadata", [null]);
  const cleared = await waitFor(page, `!${text}.includes("On Air")`);
  check(
    "live radio shows the performer and drops the text when the song's data ends",
    playing && shown && cleared,
    { playing, shown, cleared, text: await page.evaluate(`return ${text};`) },
  );
  await fixtureCall(page, "reset");
}

export async function runRadioArtist({ page, check }) {
  await leaveNoParkedQueue(page);
  // Song station: the station URL is queued once, then played.
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  const clicked = await openMenuAndClick(page, "nav-multi", "start-station");
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueue" && item.options?.url)`,
  );
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.at(-1)?.type === "play"`,
  );
  let transitions = await transitionsOf(page);
  let queued = queuesOf(transitions).at(-1);
  check(
    "Start station on a song queues its station URL and plays",
    clicked &&
      queued?.options?.url === SONG_STATION_URL &&
      transitions.at(-1)?.type === "play",
    { clicked, queued, last: transitions.at(-1) },
  );
  let requests = (await snapshot(page)).requests;
  check(
    "song station lookup uses the catalog song with include=station",
    requests.some(
      (item) =>
        item.path === "/v1/catalog/us/songs/nav-multi" &&
        item.query?.include === "station",
    ),
    { paths: requests.map((item) => item.path) },
  );

  // A second request for the same song reuses the cached lookup.
  await openMenuAndClick(page, "nav-multi", "start-station");
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.filter((item) => item.type === "setQueue").length >= 2`,
  );
  requests = (await snapshot(page)).requests;
  check(
    "repeat Start station on the same song reuses the cached lookup",
    requests.filter(
      (item) =>
        item.path === "/v1/catalog/us/songs/nav-multi" &&
        item.query?.include === "station",
    ).length === 1,
    { count: requests.length },
  );

  // A library song without a catalog ID has no station to offer. Failure
  // modes: the menu still has Start station; the menu never opened, so its
  // absence proves nothing; opening it queues or looks a station up.
  await fixtureCall(page, "reset");
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  const sinceMenuClick = (await snapshot(page)).requests.length;
  await fixtureCall(page, "selectContext", ["i.library-only"]);
  const menuOpen = await waitFor(
    page,
    `document.querySelector('.context-menu [data-menu-item="play-now"]')`,
  );
  const items = await page.evaluate(`
    return [...document.querySelectorAll('.context-menu [data-menu-item]')]
      .map((node) => node.getAttribute("data-menu-item"));
  `);
  await page.evaluate(`
    document.querySelector('.context-menu')?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    return true;
  `);
  const menuClosed = await waitFor(
    page,
    `!document.querySelector('.context-menu')`,
  );
  transitions = await transitionsOf(page);
  requests = (await snapshot(page)).requests;
  // Opening the menu on a library song legitimately reads its rating and
  // inFavorites (/v1/me/ratings/library-songs and /v1/me/library/songs with
  // ?ids=i.library-only, the ID is in the query)
  // and its album and artist navigation (/v1/me/library/songs/i.library-only
  // with include=albums,artists, from song-navigation.ts). Neither is a
  // station lookup, and the navigation read can be served from an earlier
  // scenario's cache, so the check forbids only a station or catalog lookup
  // for this ID.
  const stationOrCatalogLookup = (item) =>
    item.path.includes("i.library-only") &&
    (item.path.includes("/v1/catalog/") ||
      String(item.query?.include ?? "").includes("station"));
  check(
    "a library song without a catalog ID is not offered Start station and queues nothing",
    menuOpen &&
      !items.includes("start-station") &&
      menuClosed &&
      queuesOf(transitions).length === 0 &&
      !requests.some(stationOrCatalogLookup),
    {
      menuOpen,
      items,
      menuClosed,
      transitions,
      requestsSinceMenuClick: requests.slice(sinceMenuClick).map((item) => ({
        path: item.path,
        method: item.method,
        query: item.query ?? null,
        error: item.error ?? null,
      })),
    },
  );

  // A lookup that finishes after other playback started is dropped.
  await fixtureCall(page, "reset");
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  await fixtureCall(page, "configure", [
    { delayPaths: ["/v1/catalog/us/songs/nav-delayed"], delayMs: 900 },
  ]);
  await openMenuAndClick(page, "nav-delayed", "start-station");
  await openMenuAndClick(page, "song-e", "play-now");
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueue" && item.ids?.[0] === "song-e")`,
  );
  await waitForRequestSettled(page, "/v1/catalog/us/songs/nav-delayed");
  transitions = await transitionsOf(page);
  const finalQueue = queuesOf(transitions);
  check(
    "a station lookup that resolves after other playback started is dropped",
    finalQueue.length === 1 && finalQueue[0].ids[0] === "song-e",
    { finalQueue },
  );
  await fixtureCall(page, "configure", [{ delayPaths: [] }]);

  // Whole album and playlist queueing never interrupts the current song.
  await fixtureCall(page, "reset");
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  const before = (await transitionsOf(page)).length;
  await openMenuAndClick(
    page,
    { id: "album-1", kind: "album", source: "library" },
    "play-next-collection",
  );
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "playNext")`,
  );
  let snap = await snapshot(page);
  const added = snap.transitions.slice(before);
  check(
    "album Play next inserts every page after the current song without restarting",
    JSON.stringify(snap.queue.items.map((item) => item.id)) ===
      JSON.stringify(["song-a", "album-a", "album-b", "album-c", "album-d"]) &&
      added.every((item) => item.type === "playNext") &&
      snap.queue.activeId === "song-a",
    { queue: snap.queue.items.map((item) => item.id), added },
  );

  await openMenuAndClick(
    page,
    { id: "playlist-1", kind: "playlist", source: "library" },
    "play-later-collection",
  );
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "playLater")`,
  );
  snap = await snapshot(page);
  const queueIds = snap.queue.items.map((item) => item.id);
  check(
    "playlist Play later appends every page in order at the end",
    JSON.stringify(queueIds.slice(5)) ===
      // MusicKit keeps one copy of the repeated ID, at its last place.
      JSON.stringify([
        "song-a",
        "song-c",
        "song-duplicate",
        "song-e",
        "song-f",
      ]) &&
      !snap.transitions.slice(before).some((item) => item.type === "setQueue"),
    { queueIds },
  );

  // Library artist: the catalog artist is resolved before top songs load.
  await fixtureCall(page, "reset");
  await page.evaluate(
    `location.hash = "#/artist/nav-artist-one"; return true;`,
  );
  // Wait for this artist's page, not stale rows from the previous one.
  const listed = await waitFor(
    page,
    `location.hash === "#/artist/nav-artist-one" &&
      document.querySelector(".library-detail-hero h1")?.textContent === "Artist One" &&
      document.querySelectorAll('.artist-top-songs .library-row-copy').length === 3 &&
      [...document.querySelectorAll(".library-detail-actions button")].some((node) => node.textContent.trim() === "Play")`,
    15_000,
  );
  requests = (await snapshot(page)).requests;
  check(
    "library artist top songs load through the catalog artist and list in order",
    listed &&
      JSON.stringify(await topSongTitles(page)) ===
        JSON.stringify(["Top Song 1", "Top Song 2", "Top Song 3"]) &&
      requests.some(
        (item) =>
          item.path === "/v1/catalog/us/artists/nav-artist-two/view/top-songs",
      ) &&
      !requests.some((item) =>
        item.path.startsWith("/v1/catalog/us/artists/nav-artist-one"),
      ),
    { listed, paths: requests.map((item) => item.path) },
  );

  const playClicked = await clickHeroButton(page, "Play");
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueue")`,
  );
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.at(-1)?.type === "play"`,
  );
  transitions = await transitionsOf(page);
  queued = queuesOf(transitions).at(-1);
  check(
    "artist Play queues the top songs in order from the first",
    JSON.stringify(queued?.ids) === JSON.stringify(TOP_IDS) &&
      queued?.index === 0 &&
      transitions.at(-1)?.type === "play",
    {
      queued,
      playClicked,
      toasts: await page.evaluate(
        `return [...document.querySelectorAll('.action-toast-message')].map((node) => node.textContent);`,
      ),
    },
  );

  await fixtureCall(page, "reset");
  await clickHeroButton(page, "Shuffle");
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueue")`,
  );
  snap = await snapshot(page);
  queued = queuesOf(snap.transitions).at(-1);
  check(
    "artist Shuffle turns shuffle on and queues every top song",
    snap.modes.shuffle === true &&
      JSON.stringify([...(queued?.ids ?? [])].sort()) ===
        JSON.stringify([...TOP_IDS].sort()),
    { modes: snap.modes, queued },
  );

  await fixtureCall(page, "reset");
  await clickHeroButton(page, "Station");
  await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueue")`,
  );
  snap = await snapshot(page);
  queued = queuesOf(snap.transitions).at(-1);
  check(
    "artist Station falls back to the station ID when no URL exists",
    JSON.stringify(queued?.options) ===
      JSON.stringify({ station: "ra.artist-two" }) &&
      snap.requests.some(
        (item) =>
          item.path === "/v1/catalog/us/artists/nav-artist-two" &&
          item.query?.include === "station",
      ),
    { queued },
  );

  // Moving to another artist never shows the previous artist's songs.
  await fixtureCall(page, "configure", [
    { delayPaths: ["/view/top-songs"], delayMs: 900 },
  ]);
  const topSongsSince = (await snapshot(page)).requests.length;
  await page.evaluate(
    `location.hash = "#/artist/nav-artist-two?source=catalog"; return true;`,
  );
  await waitFor(page, `location.hash.includes("nav-artist-two")`);
  // Leave only once the top-songs request is in flight, so its response
  // is the late one.
  await waitForRequestStarted(page, "/view/top-songs", topSongsSince);
  await page.evaluate(`location.hash = "#/artist/nav-empty"; return true;`);
  await waitFor(page, `location.hash === "#/artist/nav-empty"`);
  await waitForRequestSettled(page, "/view/top-songs", topSongsSince);
  check(
    "a late top-songs response for a previous artist is dropped",
    (await topSongTitles(page)).length === 0,
    { titles: await topSongTitles(page) },
  );

  // A failing top-songs request hides the section but keeps the page.
  await fixtureCall(page, "configure", [
    { delayPaths: [], rejectPaths: ["/view/top-songs"] },
  ]);
  const failureSince = (await snapshot(page)).requests.length;
  await page.evaluate(
    `location.hash = "#/artist/nav-artist-two?source=catalog"; return true;`,
  );
  await waitFor(
    page,
    `document.querySelector('.library-detail-hero h1')?.textContent === "Artist Two"`,
  );
  await waitFor(
    page,
    `${FIXTURE}.snapshot().requests.slice(${failureSince}).some((item) => item.path.includes("/view/top-songs") && item.error)`,
  );
  check(
    "top songs failure hides the section and keeps the artist page usable",
    (await topSongTitles(page)).length === 0 &&
      (await page.evaluate(
        `return Boolean(document.querySelector('.library-detail-actions .secondary-button'));`,
      )),
  );
  await fixtureCall(page, "configure", [{ rejectPaths: [] }]);

  // A catalog artist lists every album (two pages, through MusicKit's
  // response envelope), newest first with years, under a banner header.
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await page.evaluate(
    `location.hash = "#/artist/nav-artist-two?source=catalog"; return true;`,
  );
  const albumsListed = await waitFor(
    page,
    `document.querySelectorAll('.artist-albums .library-card').length === 30`,
    15_000,
  );
  const artistPage = await page.evaluate(`
    const cards = [...document.querySelectorAll('.artist-albums .library-card')];
    const hero = document.querySelector('.artist-hero');
    const box = (node) => node?.getBoundingClientRect();
    const heroBox = box(hero);
    const inside = (node) => {
      const rect = box(node);
      return Boolean(rect && heroBox && rect.left >= heroBox.left && rect.right <= heroBox.right && rect.top >= heroBox.top && rect.bottom <= heroBox.bottom);
    };
    const portrait = hero?.querySelector('.library-detail-art .artwork-hero, .library-detail-icon');
    const scroller = document.querySelector('.content-scroll');
    return {
      count: cards.length,
      first: cards[0]?.querySelector('strong')?.textContent ?? null,
      firstYear: cards[0]?.querySelector('small')?.textContent ?? null,
      hasHero: Boolean(hero),
      roundPortrait: portrait ? getComputedStyle(portrait).borderRadius === "50%" : false,
      titleInside: inside(hero?.querySelector('h1')),
      actionsInside: inside(hero?.querySelector('.library-detail-actions')),
      sideways: scroller ? scroller.scrollWidth > scroller.clientWidth + 1 : true,
    };
  `);
  check(
    "a catalog artist page lists every album, newest first, with years",
    albumsListed &&
      artistPage.count === 30 &&
      artistPage.first === "Artist Two Album 30" &&
      artistPage.firstYear === "2024",
    artistPage,
  );
  check(
    "an artist page has its own banner with a round portrait and nothing outside it",
    artistPage.hasHero &&
      artistPage.roundPortrait &&
      artistPage.titleInside &&
      artistPage.actionsInside &&
      !artistPage.sideways,
    artistPage,
  );

  // Settings lists every shortcut.
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  await waitFor(page, `document.querySelector('.shortcut-list')`);
  // Each row is a key (kbd in dt) with its label (dd); both are compared.
  const keys = await page.evaluate(`
    return [...document.querySelectorAll('.shortcut-row')].map((row) => [
      row.querySelector('dt kbd')?.textContent.trim() ?? null,
      row.querySelector('dd')?.textContent.trim() ?? null,
    ]);
  `);
  check(
    "Settings lists every keyboard shortcut with its label, including F11",
    JSON.stringify(keys) === JSON.stringify(EXPECTED_SHORTCUTS),
    { keys },
  );
  await checkShuffleAcrossStations(page, check);
  await checkFailedStationForgotten(page, check);
  await checkLiveTextEnds(page, check);
  await page.evaluate(`location.hash = "#/home"; return true;`);
}
