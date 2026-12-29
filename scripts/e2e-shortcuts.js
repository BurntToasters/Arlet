#!/usr/bin/env node

/*
 * Shortcut overlay (Ctrl+/ and `?`). Failure modes guarded:
 *  - Ctrl+/ or `?` does nothing, or opens while the search field has focus.
 *  - Overlay rows differ from SHORTCUT_HELP / Settings (count or labels).
 *  - Groups missing or out of order; Escape or a backdrop click does not close.
 *  - Focus not moved in on open, Tab escapes the dialog, or focus not restored.
 *  - Space leaks through the open dialog to playback.
 *  - Playback dead after close (dialog state stuck), or the scenario ends dirty.
 *  - Letters or Ctrl+/ dead on other layouts, hidden or stale key hints, and
 *    a failed F5 that says nothing or says it twice.
 * Keys go through CDP Input events so real keydown listeners and focus rules run.
 */

import {
  fixtureCall,
  sleep,
  waitFor as pollFor,
  leaveNoParkedQueue,
} from "./e2e-helpers.js";

const ALT = 1;
const CTRL = 2;
const SHIFT = 8;

const KEY = {
  slash: { key: "/", code: "Slash", keyCode: 191, text: "/" },
  question: { key: "?", code: "Slash", keyCode: 191, text: "?" },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  k: { key: "k", code: "KeyK", keyCode: 75 },
  r: { key: "r", code: "KeyR", keyCode: 82 },
  p: { key: "p", code: "KeyP", keyCode: 80 },
  f: { key: "f", code: "KeyF", keyCode: 70 },
  m: { key: "m", code: "KeyM", keyCode: 77, text: "m" },
  f5: { key: "F5", code: "F5", keyCode: 116 },
  f11: { key: "F11", code: "F11", keyCode: 122 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  // A Russian layout on the K and M keys.
  cyrillicK: { key: "л", code: "KeyK", keyCode: 75 },
  cyrillicM: { key: "ь", code: "KeyM", keyCode: 77, text: "ь" },
  // AZERTY types a comma on the key US layouts call M.
  azertyComma: { key: ",", code: "KeyM", keyCode: 188, text: "," },
  // German and others type the slash with Shift+7.
  shiftedSlash: { key: "/", code: "Digit7", keyCode: 55, text: "/" },
};

// Key and label pairs, the same set SHORTCUT_HELP holds (shortcuts.ts).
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
const GROUP_HEADINGS = ["Playback", "Navigation", "Window"];

const OVERLAY = `document.querySelector("section.shortcut-overlay[role='dialog'][aria-modal='true']")`;
const OVERLAY_OPEN = `Boolean(${OVERLAY})`;
const ACTIVE_INSIDE = `Boolean(${OVERLAY}?.contains(document.activeElement))`;
const PLAY_BUTTON_FOCUSED = `document.activeElement === document.querySelector(".play-button")`;
const OVERLAY_ROWS = `[...document.querySelectorAll(".shortcut-overlay .shortcut-overlay-row")].map((row) => [row.querySelector("dt kbd")?.textContent.trim() ?? null, row.querySelector("dd")?.textContent.trim() ?? null])`;
const OVERLAY_GROUPS = `[...document.querySelectorAll(".shortcut-overlay-group h3")].map((node) => node.textContent.trim())`;
const SETTINGS_ROWS = `[...document.querySelectorAll(".shortcut-list .shortcut-row")].map((row) => [row.querySelector("dt kbd")?.textContent.trim() ?? null, row.querySelector("dd")?.textContent.trim() ?? null])`;
const SEARCH_VALUE = `document.querySelector(".search-form input")?.value ?? null`;
const PLAYBACK_TYPES = ["play", "pause"];
const NOW_PLAYING = `document.querySelector(".now-playing")`;
const SEARCH_FOCUSED = `document.activeElement === document.querySelector(".search-form input")`;
const SINGLE_KEYS = `document.querySelector('input[aria-describedby="single-key-help"]')`;
const IS_FULLSCREEN = `await window.__TAURI_INTERNALS__.invoke("plugin:window|is_fullscreen", { label: "main" })`;
const SONGS_PATH = "/v1/me/library/songs";

const waitFor = (page, expression, timeoutMs = 3000) =>
  pollFor(page, expression, timeoutMs, 50);

const pairKey = (rows) => rows.map((row) => row.join("\t")).sort();

/** Sends one key through CDP. Ctrl suppresses text, as the browser does. */
async function press(page, key, modifiers = 0) {
  const base = {
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    modifiers,
  };
  const text = modifiers & CTRL ? undefined : key.text;
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    ...base,
    ...(text ? { text, unmodifiedText: text } : {}),
  });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(150);
}

/** Clicks the centre of an element; mousedown moves focus like a real click. */
async function clickCenterOf(page, element) {
  const point = await page.evaluate(`
    const node = ${element};
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  `);
  if (!point) return false;
  await clickAt(page, point.x, point.y);
  return true;
}

async function clickAt(page, x, y) {
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x,
    y,
    button: "left",
    clickCount: 1,
  });
  await sleep(150);
}

const snapshot = (page) =>
  fixtureCall(page, "snapshot").then((snap) => snap.transitions);

const playbackSince = (transitions, mark) =>
  transitions.slice(mark).filter((item) => PLAYBACK_TYPES.includes(item.type));

/*
 * App keys. Failure modes: F5, Ctrl+R, Ctrl+P or Ctrl+F reach the browser
 * (also behind a dialog or in the mini player), F5 does not refresh, Alt+Left
 * goes back behind a dialog, or a toast is lost around the mini player.
 */

/** Records whether the app had prevented each key; registered after it. */
const watchKeys = (page) =>
  page.evaluate(`
    window.__ARLET_E2E_NO_RELOAD__ = true;
    window.__ARLET_E2E_KEYS__ = [];
    window.__ARLET_E2E_KEY_SPY__ = (event) => {
      window.__ARLET_E2E_KEYS__.push(event.defaultPrevented);
    };
    window.addEventListener("keydown", window.__ARLET_E2E_KEY_SPY__);
    return true;`);

const readKeys = (page) =>
  page.evaluate(`
    return {
      prevented: window.__ARLET_E2E_KEYS__ ?? [],
      survived: window.__ARLET_E2E_NO_RELOAD__ === true,
    };`);

const stopWatchingKeys = (page) =>
  page.evaluate(`
    window.removeEventListener("keydown", window.__ARLET_E2E_KEY_SPY__);
    delete window.__ARLET_E2E_KEY_SPY__;
    delete window.__ARLET_E2E_KEYS__;
    delete window.__ARLET_E2E_NO_RELOAD__;
    return true;`);

const songRequestAfter = (mark) =>
  `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${mark}).some((item) => String(item.path).startsWith("${SONGS_PATH}"))`;

const requestsSettled = `window.__ARLET_E2E_MUSIC__.snapshot().requests.every((item) => item.completedAt || item.error)`;

async function checkBrowserKeys(page, check) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await page.evaluate(`location.hash = "#/library/songs"; return true;`);
  await waitFor(page, `document.querySelector(".library-track-row")`, 12_000);
  await waitFor(page, requestsSettled, 12_000);
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await watchKeys(page);
  try {
    let mark = (await fixtureCall(page, "snapshot")).requests.length;
    await press(page, KEY.f5);
    const f5Refreshed = await waitFor(page, songRequestAfter(mark), 8000);
    await waitFor(page, requestsSettled, 12_000);
    await press(page, KEY.r, CTRL);
    await press(page, KEY.r, CTRL | SHIFT);
    await press(page, KEY.p, CTRL);
    await press(page, KEY.f, CTRL);
    const open = await readKeys(page);
    check(
      "F5 refreshes the page, and F5, Ctrl+R, Ctrl+P and Ctrl+F stay out of the browser",
      f5Refreshed &&
        open.survived &&
        open.prevented.length === 5 &&
        open.prevented.every(Boolean),
      { f5Refreshed, ...open },
    );

    await waitFor(page, requestsSettled, 12_000);
    await press(page, KEY.slash, CTRL);
    const dialogOpen = await waitFor(page, OVERLAY_OPEN);
    await page.evaluate(`window.__ARLET_E2E_KEYS__.length = 0; return true;`);
    mark = (await fixtureCall(page, "snapshot")).requests.length;
    await press(page, KEY.f5);
    await press(page, KEY.r, CTRL);
    await press(page, KEY.p, CTRL);
    await press(page, KEY.f, CTRL);
    await press(page, KEY.left, ALT);
    await sleep(500);
    const behind = await readKeys(page);
    const still = await page.evaluate(
      `return { hash: location.hash, refreshed: ${songRequestAfter(mark)}, open: ${OVERLAY_OPEN} };`,
    );
    check(
      "behind a dialog the browser keys and Alt+Left do nothing",
      dialogOpen &&
        behind.survived &&
        behind.prevented.length === 5 &&
        behind.prevented.every(Boolean) &&
        still.hash === "#/library/songs" &&
        !still.refreshed &&
        still.open,
      { dialogOpen, ...behind, ...still },
    );
    await press(page, KEY.escape);
    await waitFor(page, `!${OVERLAY_OPEN}`);

    // The mini player: a visible toast must be the same node on both sides.
    await page.evaluate(`
      document.activeElement?.blur();
      window.dispatchEvent(new CustomEvent("arlet:action-notice", { detail: "E2E toast" }));
      return true;`);
    const toast = `[...document.querySelectorAll(".action-toast")].find((node) => node.textContent.includes("E2E toast"))`;
    const toastShown = await waitFor(page, toast);
    await page.evaluate(`${toast}.__arletE2e = true; return true;`);
    await press(page, KEY.m, CTRL | SHIFT);
    const mini = await waitFor(page, `document.querySelector(".mini-player")`);
    const keptInMini = await page.evaluate(
      `return ${toast}?.__arletE2e === true;`,
    );
    await page.evaluate(`window.__ARLET_E2E_KEYS__.length = 0; return true;`);
    await press(page, KEY.f5);
    await press(page, KEY.f, CTRL);
    const inMini = await readKeys(page);
    await press(page, KEY.m, CTRL | SHIFT);
    const back = await waitFor(
      page,
      `document.querySelector(".app-shell .player-bar")`,
    );
    const keptAfter = await page.evaluate(
      `return ${toast}?.__arletE2e === true;`,
    );
    check(
      "the mini player keeps F5 and Ctrl+F from the browser",
      mini &&
        inMini.survived &&
        inMini.prevented.length === 2 &&
        inMini.prevented.every(Boolean),
      { mini, ...inMini },
    );
    check(
      "a visible toast survives entering and leaving the mini player",
      toastShown && mini && keptInMini && back && keptAfter,
      { toastShown, keptInMini, back, keptAfter },
    );
  } finally {
    if (
      await page.evaluate(
        `return Boolean(document.querySelector(".mini-player"));`,
      )
    ) {
      await press(page, KEY.m, CTRL | SHIFT);
    }
    await stopWatchingKeys(page);
  }
}

// Failure mode: Ctrl+K on Search clears the results or leaves text unselected.
async function checkSearchKeepsResults(page, check) {
  const hash = "#/search?q=fixture%20top";
  const rows = `document.querySelectorAll(".search-results-list .search-row").length`;
  await page.evaluate(`location.hash = "${hash}"; return true;`);
  const listed = await waitFor(page, `${rows} >= 3`, 12_000);
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await press(page, KEY.k, CTRL);
  const focused = await waitFor(page, SEARCH_FOCUSED);
  const after = await page.evaluate(`
    const input = document.querySelector(".search-form input");
    return {
      hash: location.hash,
      rows: ${rows},
      value: input.value,
      selected: input.selectionStart === 0 && input.selectionEnd === input.value.length,
    };`);
  check(
    "Ctrl+K on Search selects the query and keeps the results",
    listed &&
      focused &&
      after.hash === hash &&
      after.rows >= 3 &&
      after.value === "fixture top" &&
      after.selected,
    { listed, focused, ...after },
  );
  await page.evaluate(
    `document.querySelector(".clear-search")?.click(); document.activeElement?.blur(); return true;`,
  );
}

async function openNowPlaying(page) {
  await page.evaluate(
    `document.querySelector("button.player-artwork-button")?.click(); return true;`,
  );
  return waitFor(page, NOW_PLAYING);
}

// Failure modes: a new page or the popover stays hidden under Now Playing, the
// window stays full screen, or one Escape closes two layers.
async function checkNowPlayingLayers(page, check) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await waitFor(page, `document.querySelector("button.player-artwork-button")`);
  try {
    const opened = await openNowPlaying(page);
    await press(page, KEY.k, CTRL);
    const closedBySearch = await waitFor(page, `!${NOW_PLAYING}`);
    const searchFocused = await waitFor(page, SEARCH_FOCUSED);
    check(
      "Ctrl+K leaves Now Playing and focuses the search field",
      opened && closedBySearch && searchFocused,
      { opened, closedBySearch, searchFocused },
    );

    const reopened = await openNowPlaying(page);
    await press(page, KEY.f11);
    const fullscreen = await waitFor(page, IS_FULLSCREEN);
    await press(page, KEY.left, ALT);
    const wentBack = await waitFor(page, `location.hash === "#/home"`);
    const closedByRoute = await waitFor(page, `!${NOW_PLAYING}`);
    const windowed = await waitFor(page, `!(${IS_FULLSCREEN})`);
    check(
      "a page change closes Now Playing and leaves full screen",
      reopened && fullscreen && wentBack && closedByRoute && windowed,
      { reopened, fullscreen, wentBack, closedByRoute, windowed },
    );

    const again = await openNowPlaying(page);
    await page.evaluate(
      `document.querySelector(".titlebar-status")?.click(); return true;`,
    );
    const popover = `document.querySelector(".connection-popover")`;
    const popoverShown = await waitFor(page, popover);
    const onTop = await page.evaluate(`
      const node = ${popover};
      const rect = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));`);
    await press(page, KEY.escape);
    const popoverClosed = await waitFor(page, `!${popover}`);
    // Longer than the exit fade, so a closing overlay would be gone by now.
    await sleep(400);
    const keptAfterPopover = await page.evaluate(
      `return Boolean(${NOW_PLAYING});`,
    );
    check(
      "the connection popover shows above Now Playing and Escape closes only it",
      again && popoverShown && onTop && popoverClosed && keptAfterPopover,
      { again, popoverShown, onTop, popoverClosed, keptAfterPopover },
    );

    await page.evaluate(`
      const node = ${NOW_PLAYING};
      const rect = node.getBoundingClientRect();
      node.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 20, clientY: rect.top + 80 }));
      return true;`);
    const menu = `document.querySelector(".context-menu")`;
    const menuShown = await waitFor(page, menu);
    await press(page, KEY.escape);
    const menuClosed = await waitFor(page, `!${menu}`);
    await sleep(400);
    const keptAfterMenu = await page.evaluate(
      `return Boolean(${NOW_PLAYING});`,
    );
    await press(page, KEY.escape);
    const closedLast = await waitFor(page, `!${NOW_PLAYING}`);
    check(
      "Escape closes a menu over Now Playing first and Now Playing next",
      menuShown && menuClosed && keptAfterMenu && closedLast,
      { menuShown, menuClosed, keptAfterMenu, closedLast },
    );
  } finally {
    if (await page.evaluate(`return ${IS_FULLSCREEN};`)) {
      await press(page, KEY.f11);
    }
    if (await page.evaluate(`return Boolean(${NOW_PLAYING});`)) {
      await press(page, KEY.escape);
    }
    await page.evaluate(`document.activeElement?.blur(); return true;`);
  }
}

// Failure mode: the close button, or a link to a page (also the one already
// open), closes Now Playing and leaves the window full screen.
async function checkNowPlayingExits(page, check) {
  const close = `document.querySelector('.now-playing button[aria-label="Close Now Playing"]')`;
  const artist = `document.querySelector('.now-playing-artists button[aria-label^="Go to artist"]')`;
  await fixtureCall(page, "setCurrentTrack", ["nav-multi"]);
  const results = {};
  try {
    for (const [name, control] of [
      ["close button", close],
      ["artist link", artist],
      ["link to the open page", artist],
    ]) {
      await openNowPlaying(page);
      await press(page, KEY.f11);
      const full = await waitFor(page, IS_FULLSCREEN);
      const shown = await waitFor(page, control);
      await page.evaluate(`${control}?.click(); return true;`);
      const closed = await waitFor(page, `!${NOW_PLAYING}`);
      const windowed = await waitFor(page, `!(${IS_FULLSCREEN})`);
      results[name] = { full, shown, closed, windowed };
    }
    check(
      "Now Playing's close button and links leave full screen",
      Object.values(results).every((result) =>
        Object.values(result).every(Boolean),
      ),
      results,
    );
  } finally {
    if (await page.evaluate(`return ${IS_FULLSCREEN};`)) {
      await press(page, KEY.f11);
    }
    await fixtureCall(page, "setCurrentTrack", ["song-a"]);
    await page.evaluate(`location.hash = "#/home"; return true;`);
  }
}

const SPOKEN = `document.querySelector('[data-spoken-status][role="status"]')?.textContent`;

// Failure modes: the user's Next, mute, volume or seek is not spoken, or a song
// change nobody asked for is.
async function checkSpokenStatus(page, check) {
  await page.evaluate(`
    location.hash = "#/home";
    const music = window.MusicKit.getInstance();
    await music.setQueue({ songs: ["song-a", "song-c", "song-e"] });
    await music.play();
    return true;`);
  const title = `document.querySelector(".player-bar .player-track-copy strong")?.textContent`;
  await waitFor(page, `${title} === "Track A"`);
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  const says = async (pattern) => {
    await waitFor(page, `${pattern}.test(${SPOKEN} ?? "")`);
    return page.evaluate(`return ${SPOKEN} ?? null;`);
  };

  await press(page, KEY.right, CTRL);
  const next = await says("/^Track C, Fixture Artist$/");
  // Past the time the app watches for the song its command brings.
  await sleep(2000);
  await fixtureCall(page, "finishCurrentTrack");
  await waitFor(page, `${title} === "Track E"`);
  await sleep(600);
  const afterAdvance = await page.evaluate(`return ${SPOKEN} ?? null;`);
  check(
    "a screen reader hears the song after Next, not after an automatic change",
    next === "Track C, Fixture Artist" && afterAdvance === next,
    { next, afterAdvance },
  );

  await press(page, KEY.m);
  const muted = await says("/^Muted$/");
  await press(page, KEY.m);
  const unmuted = await says("/^Volume \\d+%$/");
  await press(page, KEY.down, CTRL);
  const lowered = await says("/^Volume \\d+%$/");
  await press(page, KEY.up, CTRL);
  const raised = await says("/^Volume \\d+%$/");
  await fixtureCall(page, "emitPlaybackTime", [30]);
  await sleep(200);
  await press(page, KEY.right, SHIFT);
  const sought = await says("/^0:40$/");
  check(
    "a screen reader hears mute, volume and seek",
    muted === "Muted" &&
      /^Volume \d+%$/u.test(unmuted ?? "") &&
      lowered !== unmuted &&
      raised === unmuted &&
      sought === "0:40",
    { muted, unmuted, lowered, raised, sought },
  );
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
}

/** The tooltip and announced keys of the player bar's buttons. */
const PLAYER_HINTS = `(() => {
  const read = (selector) => {
    const node = document.querySelector(".player-bar " + selector);
    return node
      ? [node.getAttribute("aria-label"), node.getAttribute("title"), node.getAttribute("aria-keyshortcuts")]
      : null;
  };
  return {
    play: read(".play-button"),
    previous: read('button[aria-label="Previous song"]'),
    next: read('button[aria-label="Next song"]'),
    mute: read(".volume-mute-button"),
    mini: read('button[aria-label="Mini player"]'),
  };
})()`;

async function checkShortcutHints(page, check) {
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await waitFor(page, `document.querySelector(".player-bar .play-button")`);
  const hints = await page.evaluate(`return ${PLAYER_HINTS};`);
  const shows = (hint, keys, aria) =>
    Boolean(hint) && hint[1] === `${hint[0]} (${keys})` && hint[2] === aria;
  check(
    "player buttons show their shortcut in the tooltip and to screen readers",
    shows(hints.play, "Space", "Space") &&
      shows(hints.previous, "Ctrl+←", "Control+ArrowLeft") &&
      shows(hints.next, "Ctrl+→", "Control+ArrowRight") &&
      shows(hints.mute, "M", "M") &&
      shows(hints.mini, "Ctrl+Shift+M", "Control+Shift+M"),
    hints,
  );
}

async function checkOtherLayouts(page, check) {
  const volumeSince = async (mark) =>
    (await snapshot(page)).slice(mark).filter((item) => item.type === "volume")
      .length;
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await waitFor(page, `document.querySelector(".play-button")`);
  await page.evaluate(`document.activeElement?.blur(); return true;`);

  let mark = (await snapshot(page)).length;
  await press(page, KEY.azertyComma);
  const comma = await volumeSince(mark);
  check(
    "a Latin layout keeps its own letters: AZERTY's comma does not mute",
    comma === 0,
    { comma },
  );
  mark = (await snapshot(page)).length;
  await press(page, KEY.cyrillicM);
  await press(page, KEY.cyrillicM);
  const muted = await volumeSince(mark);
  check("M mutes and unmutes on a Russian layout", muted === 2, { muted });

  await press(page, KEY.cyrillicM, CTRL | SHIFT);
  const mini = await waitFor(page, `document.querySelector(".mini-player")`);
  if (mini) {
    await press(page, KEY.cyrillicM, CTRL | SHIFT);
    await waitFor(page, `document.querySelector(".app-shell .player-bar")`);
  }
  check("Ctrl+Shift+M works on a Russian layout", mini, { mini });

  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await press(page, KEY.cyrillicK, CTRL);
  const searching = await waitFor(page, SEARCH_FOCUSED);
  check("Ctrl+K opens Search on a Russian layout", searching, { searching });
  await page.evaluate(`document.activeElement?.blur(); return true;`);

  await press(page, KEY.shiftedSlash, CTRL | SHIFT);
  const opened = await waitFor(page, OVERLAY_OPEN, 1500);
  check("Ctrl+/ opens the overlay where the slash needs Shift", opened, {
    opened,
  });
  if (opened) {
    await press(page, KEY.escape);
    await waitFor(page, `!${OVERLAY_OPEN}`);
  }
}

const OFFLINE_TEXT = "You're offline. Reconnect to load the latest";
const OFFLINE_START_KEY = "arlet-e2e-offline-start";
const errorToasts = (text) =>
  `[...document.querySelectorAll(".action-toast:not(.action-toast-success)")].filter((node) => node.textContent.includes(${JSON.stringify(text)})).length`;
const dismissToasts = (page) =>
  page.evaluate(
    `document.querySelectorAll(".action-toast button").forEach((node) => node.click()); return true;`,
  );

// Failure modes: F5 fails without a word, or repeats the page's own note.
async function checkRefreshFailures(page, check) {
  await page.evaluate(`location.hash = "#/browse"; return true;`);
  const charts = await waitFor(
    page,
    `document.querySelector(".content-scroll .library-track-row")`,
    12_000,
  );
  await waitFor(page, requestsSettled, 12_000);
  await dismissToasts(page);
  try {
    // More than once: a read that hits a 5xx is tried again.
    await fixtureCall(page, "configure", [
      {
        failPaths: [{ path: "/v1/catalog/us/charts", status: 503, times: 10 }],
      },
    ]);
    await page.evaluate(`document.activeElement?.blur(); return true;`);
    await press(page, KEY.f5);
    const noted = await waitFor(
      page,
      `document.querySelector(".content-scroll .library-stale-note")`,
      8_000,
    );
    await sleep(700);
    const toasts = await page.evaluate(
      `return document.querySelectorAll(".action-toast:not(.action-toast-success)").length;`,
    );
    check(
      "a failed refresh the page already reports adds no toast",
      charts && noted && toasts === 0,
      { charts, noted, toasts },
    );
  } finally {
    await fixtureCall(page, "configure", [{ failPaths: [] }]);
    await press(page, KEY.f5);
    await waitFor(page, requestsSettled, 12_000);
    await page.evaluate(`location.hash = "#/home"; return true;`);
    await waitFor(page, `document.querySelector(".play-button")`);
  }
  await checkOfflineRefresh(page, check);
}

/*
 * The app is offline only after MusicKit fails to start with a saved library,
 * so this starts it that way; `navigator.onLine` alone does not.
 */
async function checkOfflineRefresh(page, check) {
  // A library read, so the saved copy that offline mode needs exists.
  await page.evaluate(`location.hash = "#/library/songs"; return true;`);
  const listed = await waitFor(
    page,
    `document.querySelector(".library-track-row")`,
    12_000,
  );
  await waitFor(page, requestsSettled, 12_000);
  let injection;
  try {
    injection = await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `if (window.MusicKit && sessionStorage.getItem("${OFFLINE_START_KEY}")) window.MusicKit.configure = () => { throw new Error("Offline start (E2E)."); };`,
    });
    await page.evaluate(
      `sessionStorage.setItem("${OFFLINE_START_KEY}", "1"); return true;`,
    );
    await page.send("Page.reload", { ignoreCache: true });
    await sleep(1000);
    const offline = await waitFor(
      page,
      `document.querySelector(".offline-banner")`,
      30_000,
    );
    await page.evaluate(`location.hash = "#/library/songs"; return true;`);
    const saved = await waitFor(
      page,
      `document.querySelector(".offline-banner") && document.querySelector(".library-track-row")`,
      12_000,
    );
    await dismissToasts(page);
    await page.evaluate(`document.activeElement?.blur(); return true;`);
    await press(page, KEY.f5);
    await sleep(700);
    const toasts = await page.evaluate(`return ${errorToasts(OFFLINE_TEXT)};`);
    check(
      "F5 on an offline Songs list says why, in one message",
      listed && offline && saved && toasts === 1,
      { listed, offline, saved, toasts },
    );
  } finally {
    await page.evaluate(
      `sessionStorage.removeItem("${OFFLINE_START_KEY}"); sessionStorage.removeItem("arlet-musickit-recovery-attempt"); location.hash = "#/home"; return true;`,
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
      `window.__ARLET_E2E_MUSIC__ && document.querySelector(".titlebar-status")?.textContent.includes("Connected")`,
      30_000,
    );
    await leaveNoParkedQueue(page);
  }
}

// Failure modes: M or ? still act when turned off, or other keys stop working.
async function checkSingleKeysOff(page, check) {
  const volumeSince = async (mark) =>
    (await snapshot(page)).slice(mark).filter((item) => item.type === "volume")
      .length;
  const setSingleKeys = async (on) => {
    await page.evaluate(`location.hash = "#/settings"; return true;`);
    if (!(await waitFor(page, SINGLE_KEYS, 8000))) return false;
    await page.evaluate(
      `if (${SINGLE_KEYS}.checked !== ${on}) ${SINGLE_KEYS}.click(); return true;`,
    );
    const set = await waitFor(page, `${SINGLE_KEYS}.checked === ${on}`);
    await page.evaluate(`document.activeElement?.blur(); return true;`);
    return set;
  };
  try {
    const off = await setSingleKeys(false);
    let mark = (await snapshot(page)).length;
    await press(page, KEY.m);
    await press(page, KEY.question, SHIFT);
    await sleep(300);
    const muted = await volumeSince(mark);
    const questionOpened = await page.evaluate(`return ${OVERLAY_OPEN};`);
    await press(page, KEY.slash, CTRL);
    const slashOpened = await waitFor(page, OVERLAY_OPEN);
    const told = await page.evaluate(
      `return ${OVERLAY}?.textContent.includes("M and ? are turned off") === true;`,
    );
    await press(page, KEY.escape);
    await waitFor(page, `!${OVERLAY_OPEN}`);
    await page.evaluate(`document.activeElement?.blur(); return true;`);
    await press(page, KEY.shiftedSlash, CTRL | SHIFT);
    const shifted = await waitFor(page, OVERLAY_OPEN, 1500);
    check(
      "with single-key shortcuts off, Ctrl+Shift+7 still opens the overlay",
      shifted,
      { shifted },
    );
    if (shifted) {
      await press(page, KEY.escape);
      await waitFor(page, `!${OVERLAY_OPEN}`);
      await page.evaluate(`document.activeElement?.blur(); return true;`);
    }
    const hints = await page.evaluate(`return ${PLAYER_HINTS};`);
    check(
      "with single-key shortcuts off, the speaker button names no key",
      Boolean(hints.mute) &&
        hints.mute[1] === hints.mute[0] &&
        hints.mute[2] === null,
      hints,
    );
    mark = (await snapshot(page)).length;
    await press(page, KEY.down, CTRL);
    await press(page, KEY.up, CTRL);
    const arrows = await volumeSince(mark);
    mark = (await snapshot(page)).length;
    await press(page, KEY.space);
    const spaceWorks = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${mark}).some((item) => ${JSON.stringify(PLAYBACK_TYPES)}.includes(item.type))`,
      4000,
    );
    await sleep(500);
    await press(page, KEY.space);
    check(
      "with single-key shortcuts off, M and ? do nothing and the others still work",
      off &&
        muted === 0 &&
        !questionOpened &&
        slashOpened &&
        told &&
        arrows >= 2 &&
        spaceWorks,
      {
        off,
        muted,
        questionOpened,
        slashOpened,
        told,
        arrows,
        spaceWorks,
      },
    );
  } finally {
    const on = await setSingleKeys(true);
    const mark = (await snapshot(page)).length;
    // Twice: mute, then back to the level before.
    await press(page, KEY.m);
    await press(page, KEY.m);
    const changes = await volumeSince(mark);
    check(
      "turning single-key shortcuts back on restores M",
      on && changes >= 2,
      {
        on,
        changes,
      },
    );
    await page.evaluate(`location.hash = "#/home"; return true;`);
    await waitFor(page, `document.querySelector(".play-button")`);
  }
}

export async function runShortcuts({ page, check }) {
  await leaveNoParkedQueue(page);
  await page.evaluate(`location.hash = "#/home"; return true;`);
  const shellReady = await waitFor(
    page,
    `document.querySelector(".player-bar")`,
    12_000,
  );
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  const transportReady = await waitFor(
    page,
    `document.querySelector(".play-button")`,
  );
  check(
    "shortcut scenario has a ready transport",
    shellReady && transportReady,
    {
      shellReady,
      transportReady,
    },
  );
  if (!shellReady || !transportReady) return;

  // The play button is the control focus must return to.
  await page.evaluate(
    `document.querySelector(".play-button").focus(); return true;`,
  );

  // 1. Ctrl+/ opens the overlay and moves focus into it.
  await press(page, KEY.slash, CTRL);
  const slashOpened = await waitFor(page, OVERLAY_OPEN);
  const focusInside = await page.evaluate(`return ${ACTIVE_INSIDE};`);
  check(
    "Ctrl+/ opens the keyboard shortcut overlay with focus inside",
    slashOpened && focusInside,
    {
      slashOpened,
      focusInside,
    },
  );
  if (!slashOpened) return;

  // 2. Groups and rows match SHORTCUT_HELP (the same pairs Settings shows).
  const groups = await page.evaluate(`return ${OVERLAY_GROUPS};`);
  check(
    "overlay groups entries under Playback, Navigation and Window",
    JSON.stringify(groups) === JSON.stringify(GROUP_HEADINGS),
    { groups },
  );
  const overlayRows = await page.evaluate(`return ${OVERLAY_ROWS};`);
  check(
    "overlay lists every keyboard shortcut, including Ctrl+/",
    JSON.stringify(pairKey(overlayRows)) ===
      JSON.stringify(pairKey(EXPECTED_SHORTCUTS)),
    {
      count: overlayRows.length,
      expected: EXPECTED_SHORTCUTS.length,
      overlayRows,
    },
  );

  // 3. Tab and Shift+Tab stay inside the dialog.
  for (let i = 0; i < 3; i += 1) await press(page, KEY.tab);
  const trappedForward = await page.evaluate(`return ${ACTIVE_INSIDE};`);
  await press(page, KEY.tab, SHIFT);
  const trappedBack = await page.evaluate(`return ${ACTIVE_INSIDE};`);
  check(
    "Tab and Shift+Tab stay inside the overlay",
    trappedForward && trappedBack,
    {
      trappedForward,
      trappedBack,
    },
  );

  // 4. A click on dialog text keeps focus in the dialog, so Space cannot
  //    reach the transport while the overlay is open.
  const clicked = await clickCenterOf(
    page,
    `document.querySelector(".shortcut-overlay-note")`,
  );
  const focusOnSection = await page.evaluate(
    `return document.activeElement === ${OVERLAY};`,
  );
  const beforeSpace = await snapshot(page);
  await press(page, KEY.space);
  const stillOpenAfterSpace = await page.evaluate(`return ${OVERLAY_OPEN};`);
  const afterSpace = await snapshot(page);
  check(
    "Space inside the open overlay does not toggle playback",
    clicked &&
      focusOnSection &&
      stillOpenAfterSpace &&
      playbackSince(afterSpace, beforeSpace.length).length === 0,
    { clicked, focusOnSection, stillOpenAfterSpace },
  );

  // 5. Escape closes the overlay and returns focus to the play button.
  await press(page, KEY.escape);
  const escapeClosed = await waitFor(page, `!${OVERLAY_OPEN}`);
  const escapeRestored = await page.evaluate(`return ${PLAY_BUTTON_FOCUSED};`);
  check(
    "Escape closes the overlay and restores focus to the previous control",
    escapeClosed && escapeRestored,
    { escapeClosed, escapeRestored },
  );

  // 6. `?` opens it; a click on the backdrop closes it and restores focus.
  await press(page, KEY.question, SHIFT);
  const questionOpened = await waitFor(page, OVERLAY_OPEN);
  check("? opens the keyboard shortcut overlay", questionOpened, {
    questionOpened,
  });
  const cornerOutside = await page.evaluate(`
    const rect = ${OVERLAY}?.getBoundingClientRect();
    return Boolean(rect) && rect.left > 4 && rect.top > 4;
  `);
  const backdropPoint = await page.evaluate(`
    const rect = document.querySelector(".playlist-dialog-backdrop")?.getBoundingClientRect();
    return rect ? { x: 4, y: Math.round(rect.top + 4) } : null;
  `);
  if (backdropPoint) await clickAt(page, backdropPoint.x, backdropPoint.y);
  const backdropClosed = await waitFor(page, `!${OVERLAY_OPEN}`);
  const backdropRestored = await page.evaluate(
    `return ${PLAY_BUTTON_FOCUSED};`,
  );
  check(
    "a click on the backdrop closes the overlay and restores focus",
    cornerOutside && backdropClosed && backdropRestored,
    { cornerOutside, backdropClosed, backdropRestored },
  );

  // 7. Neither key opens it while the search field has focus.
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await press(page, KEY.k, CTRL);
  const searchFocused = await waitFor(
    page,
    `document.activeElement === document.querySelector(".search-form input")`,
  );
  await press(page, KEY.question, SHIFT);
  const typedValue = await page.evaluate(`return ${SEARCH_VALUE};`);
  const questionInSearch = await page.evaluate(`return ${OVERLAY_OPEN};`);
  await press(page, KEY.slash, CTRL);
  const slashInSearch = await page.evaluate(`return ${OVERLAY_OPEN};`);
  check(
    "? and Ctrl+/ do not open the overlay while the search field has focus",
    searchFocused && typedValue === "?" && !questionInSearch && !slashInSearch,
    { searchFocused, typedValue, questionInSearch, slashInSearch },
  );

  // 8. Settings lists the same shortcuts the overlay shows.
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  const settingsReady = await waitFor(
    page,
    `document.querySelector(".shortcut-list")`,
    8000,
  );
  const settingsRows = settingsReady
    ? await page.evaluate(`return ${SETTINGS_ROWS};`)
    : [];
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await press(page, KEY.slash, CTRL);
  const settingsOverlay = await waitFor(page, OVERLAY_OPEN);
  const fromSettings = settingsOverlay
    ? await page.evaluate(`return ${OVERLAY_ROWS};`)
    : [];
  await press(page, KEY.escape);
  await waitFor(page, `!${OVERLAY_OPEN}`);
  check(
    "overlay rows match the Settings shortcut list",
    settingsReady &&
      settingsOverlay &&
      fromSettings.length === EXPECTED_SHORTCUTS.length &&
      JSON.stringify(pairKey(fromSettings)) ===
        JSON.stringify(pairKey(settingsRows)),
    {
      settingsReady,
      count: fromSettings.length,
      settingsCount: settingsRows.length,
    },
  );

  // 9. Playback works again once the overlay is closed.
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await waitFor(page, `document.querySelector(".play-button")`);
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  const beforeToggle = await snapshot(page);
  await press(page, KEY.space);
  const toggled = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${beforeToggle.length}).some((item) => ${JSON.stringify(PLAYBACK_TYPES)}.includes(item.type))`,
    4000,
  );
  check("Space toggles playback after the overlay closes", toggled, {
    toggled,
  });

  await checkBrowserKeys(page, check);
  await checkSearchKeepsResults(page, check);
  await checkNowPlayingLayers(page, check);
  await checkNowPlayingExits(page, check);
  await checkSpokenStatus(page, check);
  await checkSingleKeysOff(page, check);
  await checkShortcutHints(page, check);
  await checkOtherLayouts(page, check);
  await checkRefreshFailures(page, check);

  // 10. Leave with the overlay closed and focus on the page body.
  const cleanState = await page.evaluate(`
    if (${OVERLAY_OPEN}) return false;
    document.activeElement?.blur();
    return document.activeElement === document.body;
  `);
  check(
    "shortcut scenario ends with the overlay closed and focus on body",
    cleanState,
    {
      cleanState,
    },
  );
}
