/* Failure modes live in docs/TESTING.md ("Rendering performance"), plus: a
 * window that measured nothing, or never reached its state, passes. The numbers
 * in each check detail are the deliverable: a limit set to null only records
 * them, and a number makes its check fail above it. */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  fixtureCall,
  leaveNoParkedQueue,
  openQueueDrawer,
  sleep,
  waitFor,
} from "./e2e-helpers.js";

const STEADY_EVENTS = 50; // alternating playback-state and queue events
const STEADY_TICKS = 100; // playbackTime ticks
const VOLUME_STEPS = 40; // input events in one volume drag
// The app's VOLUME_SAVE_DELAY_MS in src/app/controller-settings.ts: a save
// waits this long after the last volume event.
const VOLUME_DEBOUNCE_MS = 300;
const SAVE_FLUSH_MS = 1500; // wait past the debounce before reading the file
const VOLUME_TOLERANCE = 0.001; // persisted volume against the slider's value
const LIBRARY_SIZE = 5000;
// 5000 items at the 100-item page the app requests is 50 pages; the rest is slack.
const LIBRARY_MAX_STEPS = 120;
const LIBRARY_PATHS = {
  Albums: "/v1/me/library/albums",
  Artists: "/v1/me/library/artists",
};
const UP_NEXT_SEED = 499; // upcoming rows are this minus the current song
const SETTLE_MS = 500;
const BARS_WINDOW_MS = 3_000;
// Height animations lay out once a frame, so about 180 in the window.
const BARS_LAYOUT_MAX = 10;
// Apple-shaped URL so the app's size rewrite runs; `{id}` is the resource ID.
const ARTWORK_TEMPLATE =
  "https://is1-ssl.mzstatic.com/image/thumb/Music/e2e/{id}/{w}x{h}bb.jpg";
// The Artwork size buckets in src/musickit/normalize.ts.
const ARTWORK_BUCKETS = [96, 300, 640];
const METRICS = [
  "ScriptDuration",
  "LayoutCount",
  "RecalcStyleCount",
  "Nodes",
  "JSHeapUsedSize",
  "Timestamp",
];
const WINDOW_MS = 5_000;
const TICK_MS = 250; // one playbackTime event per tick, as playback sends them
// ShowWindow commands that neither activate the window nor tell tao.
const SW_SHOWMINNOACTIVE = 7;
const SW_SHOWNOACTIVATE = 4;

// Ceilings. null records only; a number makes its check fail above it.
// Earlier runs recorded 75 to 97 layouts and recalcs and 0.005 to 0.008 s of
// script for steady playback, and 40, 41 and 0.016 s for the volume drag.
const STEADY_LIMITS = {
  layouts: 130,
  styleRecalcs: 130,
  scriptSeconds: 0.03,
};
const VOLUME_DRAG_LIMITS = {
  layouts: 80,
  styleRecalcs: 82,
  scriptSeconds: 0.05,
};
const unset = () => ({
  layouts: null,
  styleRecalcs: null,
  scriptSeconds: null,
});
// Not recorded before, so these are to be set from a run's numbers.
const WINDOW_LIMITS = {
  rowVisible: unset(),
  nowPlaying: unset(),
  paused: unset(),
  minimized: unset(),
  tray: unset(),
  miniPlayer: unset(),
};
const QUEUE_DRAG_LIMITS = { nowPlaying: unset(), drawer: unset() };
const SORTED_SONGS_LIMITS = unset();
const LIBRARY_CARD_MAX = 600; // mounted cards in one library grid
const UP_NEXT_ROW_MAX = 120; // mounted Playing Next rows
// Live elements (document.getElementsByTagName("*")) while a grid is scrolled.
// One card is 16 elements: the shell, the open button, the artwork box with
// its img (or initials), the copy block (3), the actions box, the Play button
// with its icon (2), and the "..." button with its icon (4). Measured native
// run: album grid max 3,452 elements (top 1,852, back to top 645); artist grid
// max 2,852. 5,000 is about 1.45x the album max, so a regrowth of the kind that
// stayed unseen before (CDP Nodes 9,154 with uncollected detached nodes) fails.
const GRID_NODES_MAX = 5000;
// Elements a grid may keep after scrolling to the end and back to the top.
const GRID_LEAK_MARGIN = 50;

// Records the img src of 42 px thumbnails and the hero as they are set.
// Artwork removes the img when its host fails to load, so reading the DOM
// after the fact would miss the size. Library cards are not recorded, so
// a large library cannot push these out of the log.
const IMAGE_LOG = `
  if (!window.__ARLET_E2E_IMAGES__) {
    window.__ARLET_E2E_IMAGES__ = [];
    const record = (node) => {
      if (!(node instanceof HTMLImageElement)) return;
      const src = node.getAttribute("src");
      const owner = node.closest('[class*="artwork-"]');
      const kind = owner
        ? [...owner.classList].find((name) => name.startsWith("artwork-"))
        : "";
      if (!src || (kind !== "artwork-sm" && kind !== "artwork-xl")) return;
      if (window.__ARLET_E2E_IMAGES__.length >= 5000) return;
      window.__ARLET_E2E_IMAGES__.push({ owner: kind, src });
    };
    new MutationObserver((changes) => {
      for (const change of changes) {
        if (change.type === "attributes") record(change.target);
        for (const node of change.addedNodes) {
          if (node instanceof HTMLImageElement) record(node);
          else if (node instanceof Element) node.querySelectorAll("img").forEach(record);
        }
      }
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["src"],
    });
  }
  return true;
`;

async function readMetrics(page) {
  const { metrics } = await page.send("Performance.getMetrics");
  const values = Object.fromEntries(
    metrics.map(({ name, value }) => [name, value]),
  );
  return Object.fromEntries(METRICS.map((name) => [name, values[name] ?? 0]));
}

const round = (value) => Math.round(value * 10_000) / 10_000;

/** The names of the recorded numbers that are above their limit. */
const overLimits = (metrics, limits) =>
  Object.entries(limits)
    .filter(([name, limit]) => limit !== null && metrics[name] > limit)
    .map(([name]) => name);

/** Nodes and heap are gauges, so both readings are kept. */
function diffMetrics(before, after) {
  return {
    scriptSeconds: round(after.ScriptDuration - before.ScriptDuration),
    layouts: after.LayoutCount - before.LayoutCount,
    styleRecalcs: after.RecalcStyleCount - before.RecalcStyleCount,
    nodesBefore: before.Nodes,
    nodesAfter: after.Nodes,
    jsHeapBeforeBytes: before.JSHeapUsedSize,
    jsHeapAfterBytes: after.JSHeapUsedSize,
  };
}

/** Runs `step`, lets renders settle, and returns the metric deltas. */
async function measure(page, step) {
  const before = await readMetrics(page);
  const result = await step();
  await sleep(SETTLE_MS);
  const after = await readMetrics(page);
  return { ...diffMetrics(before, after), ...(result ?? {}) };
}

/**
 * The persisted volume and the file's mtime. The mtime is read before the
 * file so a save that lands between the two reads shows as a change, not a
 * miss. Both are null while settings.json does not exist.
 */
function readPersistedVolume(file) {
  if (!fs.existsSync(file)) return { volume: null, mtimeMs: null };
  const mtimeMs = fs.statSync(file).mtimeMs;
  const { volume } = JSON.parse(fs.readFileSync(file, "utf8"));
  return { volume: typeof volume === "number" ? volume : null, mtimeMs };
}

const imageCount = (page) =>
  page.evaluate("return window.__ARLET_E2E_IMAGES__.length;");

/** The size segment of a templated artwork URL, such as "96x96". */
const sizeOf = (src) => src?.match(/\/(\d+x\d+)[a-z]*\.jpg/u)?.[1] ?? null;

const distinct = (values) => [...new Set(values)];

const hostOf = (src) => {
  try {
    return new URL(src).hostname;
  } catch {
    return null;
  }
};

/** Only Apple's artwork hosts get the size rewrite that is being checked. */
const isMzstatic = (src) => hostOf(src)?.endsWith(".mzstatic.com") === true;

/**
 * The size segment Artwork requests for a rendered CSS width: the smallest
 * bucket that covers width x devicePixelRatio, or the largest if none does.
 * Mirrors artworkBucketFor in src/musickit/normalize.ts.
 */
function expectedArtworkSize(cssPixels, devicePixelRatio) {
  const needed = cssPixels * devicePixelRatio;
  const bucket =
    !Number.isFinite(needed) || needed <= 0
      ? 300
      : (ARTWORK_BUCKETS.find((value) => value >= needed) ?? 640);
  return `${bucket}x${bucket}`;
}

/** Runs one scenario step; a thrown error fails only that check. */
async function runCheck(check, name, body) {
  try {
    const { passed, detail } = await body();
    check(name, passed, detail);
  } catch (error) {
    check(name, false, { error: String(error?.message ?? error) });
  }
}

/**
 * Live elements, which the grid's own markup decides. CDP's Nodes also counts
 * text nodes and detached nodes, so it is read only after a collection.
 */
const liveElements = (page) =>
  page.evaluate("return document.getElementsByTagName('*').length;");

/** Collects garbage so detached nodes do not inflate the Nodes metric. */
async function collectGarbage(page) {
  await page.send("HeapProfiler.collectGarbage").catch(() => undefined);
}

const sectionCards = (label) =>
  `document.querySelectorAll('section[aria-label="${label}"] .library-card').length`;

/**
 * Items the fixture has answered for one library path, counted in the page.
 * Ids are deduplicated, so a refreshed first page is not counted twice.
 */
const libraryLoaded = (path) => `(() => {
  const { requests } = window.__ARLET_E2E_MUSIC__.snapshot();
  const ids = new Set();
  let pages = 0;
  for (const request of requests) {
    if (request.path.split("?")[0] !== ${JSON.stringify(path)} || !request.response) continue;
    pages += 1;
    for (const item of request.response.data ?? []) ids.add(item.id);
  }
  return { loaded: ids.size, pages };
})()`;

/**
 * Opens a library section and pages it to the end. Each step scrolls the
 * content pane to its bottom, which brings the load-more trigger into view.
 * The grid is virtualized, so the mounted card count is sampled every step.
 */
async function scrollLibrary(page, section, label) {
  await page.evaluate(
    `location.hash = ${JSON.stringify(`#/library/${section}`)}; return true;`,
  );
  const loaded = await waitFor(page, `${sectionCards(label)} > 0`, 15_000);
  if (!loaded) throw new Error(`no ${label} cards loaded`);
  const path = LIBRARY_PATHS[label];
  const sampleCards = () => page.evaluate(`return ${sectionCards(label)};`);
  const loadedNow = () => page.evaluate(`return ${libraryLoaded(path)};`);
  let maxCards = await sampleCards();
  let { loaded: items } = await loadedNow();
  // The top of the grid is the baseline for the leak check below.
  await sleep(SETTLE_MS);
  await collectGarbage(page);
  const topElements = await liveElements(page);
  let maxElements = topElements;
  let steps = 0;
  let reachedEnd = false;
  while (steps < LIBRARY_MAX_STEPS) {
    const hasMore = await page.evaluate(`
      if (!document.querySelector('.library-load-more')) return false;
      const scroller = document.querySelector('.content-scroll');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
      return true;`);
    if (!hasMore) {
      reachedEnd = true;
      break;
    }
    steps += 1;
    // A step advances when the fixture answers more items or the trigger goes.
    const advanced = await waitFor(
      page,
      `(${libraryLoaded(path)}).loaded > ${items} || !document.querySelector('.library-load-more')`,
      3000,
    );
    // Give the virtual window a frame to re-render before sampling.
    await sleep(100);
    ({ loaded: items } = await loadedNow());
    maxCards = Math.max(maxCards, await sampleCards());
    maxElements = Math.max(maxElements, await liveElements(page));
    if (!advanced) break;
  }
  const finalCards = await sampleCards();
  const totals = await loadedNow();
  maxElements = Math.max(maxElements, await liveElements(page));
  // Back at the top the window is the one the first sample saw, so any
  // element left behind by the rows that scrolled out shows up here.
  await page.evaluate(`
    const scroller = document.querySelector('.content-scroll');
    if (scroller) scroller.scrollTop = 0;
    return true;`);
  await sleep(SETTLE_MS);
  await collectGarbage(page);
  const backToTopElements = await liveElements(page);
  return {
    maxCards: Math.max(maxCards, finalCards),
    finalCards,
    maxElements,
    topElements,
    backToTopElements,
    steps,
    reachedEnd,
    loaded: totals.loaded,
    pages: totals.pages,
  };
}

// Failure modes: cards of a virtual grid do not say their place in the whole
// list; the focused card unmounts when scrolled out of view, dropping focus to
// the page; or it stays mounted after focus leaves it.
async function checkGridFocus(page) {
  const cells = 'section[aria-label="Albums"] [role="listitem"]';
  const read = () =>
    page.evaluate(`
      const cells = [...document.querySelectorAll(${JSON.stringify(cells)})];
      const place = (cell) => cell && [
        Number(cell.getAttribute("aria-posinset")),
        Number(cell.getAttribute("aria-setsize")),
      ];
      const held = window.__ARLET_E2E_CARD__;
      return {
        first: place(cells[0]),
        last: place(cells.at(-1)),
        mounted: cells.length,
        heldConnected: held?.isConnected ?? null,
        heldFocused: held ? document.activeElement === held : null,
      };`);
  const scrollTo = (end) =>
    page.evaluate(`
      const scroller = document.querySelector('.content-scroll');
      if (scroller) scroller.scrollTop = ${end ? "scroller.scrollHeight" : "0"};
      return true;`);
  const atEnd = `Number([...document.querySelectorAll(${JSON.stringify(cells)})].at(-1)?.getAttribute("aria-posinset")) === ${LIBRARY_SIZE}`;
  // Without this, an unfocused window sends no focus events.
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await page.evaluate(`location.hash = "#/library/albums"; return true;`);
  await waitFor(page, `${sectionCards("Albums")} > 0`, 15_000);
  try {
    await scrollTo(false);
    await sleep(SETTLE_MS);
    const top = await read();
    await page.evaluate(`
      window.__ARLET_E2E_CARD__ = document.querySelector(${JSON.stringify(`${cells} .library-card`)});
      window.__ARLET_E2E_CARD__.focus();
      return true;`);
    await scrollTo(true);
    await waitFor(page, atEnd, 5000);
    await sleep(SETTLE_MS);
    const away = await read();
    await page.evaluate(`window.__ARLET_E2E_CARD__.blur(); return true;`);
    await waitFor(page, `!window.__ARLET_E2E_CARD__.isConnected`, 5000);
    const blurred = await read();
    return {
      passed:
        top.first?.[0] === 1 &&
        top.first[1] === LIBRARY_SIZE &&
        away.heldConnected === true &&
        away.heldFocused === true &&
        away.first?.[0] === 1 &&
        away.last?.[0] === LIBRARY_SIZE &&
        away.mounted <= LIBRARY_CARD_MAX &&
        blurred.heldConnected === false,
      detail: { top, away, blurred },
    };
  } finally {
    await scrollTo(false);
    await page.evaluate(`delete window.__ARLET_E2E_CARD__; return true;`);
  }
}

// Failure mode: the playing row's bars lay the page out on every frame.
// Moving focus by width change: the spacer stride matches the real row stride
// after the column count changes, and the focused card keeps focus.
async function checkGridResize(page) {
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const read = () =>
    page.evaluate(`
      const root = document.querySelector('section[aria-label="Albums"] [role="list"]');
      const rows = [...(root?.querySelectorAll(":scope > .virtual-grid-row") ?? [])];
      const firstRow = rows[0];
      const firstCard = firstRow?.querySelector("[aria-posinset]");
      const columns = firstRow ? firstRow.children.length : 0;
      const posinset = Number(firstCard?.getAttribute("aria-posinset") ?? 0);
      const rowIndex = columns > 0 ? Math.floor((posinset - 1) / columns) : 0;
      const top = root?.firstElementChild;
      const spacer = top && !top.classList.contains("virtual-grid-row") ? top : null;
      const spacerHeight = Number.parseFloat(spacer?.style.height ?? "0");
      const rowHeight = firstRow?.getBoundingClientRect().height ?? 0;
      const active = document.activeElement;
      const owner = active?.closest("[data-context-id]");
      return {
        columns,
        posinset,
        rowIndex,
        spacerStride: rowIndex > 0 ? spacerHeight / rowIndex : null,
        realStride: rowHeight > 0 ? rowHeight + 12 : null,
        activeId: owner?.getAttribute("data-context-id") ?? null,
        activeCard: active?.classList.contains("library-card") ?? false,
      };`);
  try {
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 844,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFor(page, "window.innerWidth === 844", 3000);
    await sleep(250);
    await page.evaluate(`
      const scroller = document.querySelector(".content-scroll");
      if (scroller) scroller.scrollTop = scroller.scrollHeight / 2;
      return true;`);
    await sleep(500);
    const focused = await page.evaluate(`
      const card = document.querySelector('section[aria-label="Albums"] .virtual-grid-row .library-card');
      card?.focus();
      const owner = card?.closest("[data-context-id]");
      return {
        id: owner?.getAttribute("data-context-id") ?? null,
        focused: document.activeElement === card,
      };`);
    const before = await read();
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 1180,
      height: 700,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await waitFor(page, "window.innerWidth === 1180", 3000);
    await sleep(600);
    const after = await read();
    const changed = after.columns !== before.columns;
    const strideOk =
      after.spacerStride !== null &&
      after.realStride !== null &&
      Math.abs(after.spacerStride - after.realStride) <= 1;
    const focusOk =
      Boolean(focused.focused) &&
      after.activeId === focused.id &&
      after.activeCard;
    return {
      passed: changed && strideOk && focusOk,
      detail: { focused, before, after, changed, strideOk, focusOk },
    };
  } finally {
    await page
      .send("Emulation.clearDeviceMetricsOverride", {})
      .catch(() => undefined);
    await page
      .evaluate(
        `
        const scroller = document.querySelector(".content-scroll");
        if (scroller) scroller.scrollTop = 0;
        return true;`,
      )
      .catch(() => undefined);
    await sleep(300);
  }
}

// Arrow Down moves through the sorted 5,000-row virtual list, row by row.
async function checkSongRowArrows(page) {
  await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  const focusFirst = await page.evaluate(`
    const button = document.querySelector('.library-track-list li[aria-posinset="1"] [data-row-control="play"]');
    button?.focus();
    return document.activeElement === button;`);
  const posinset = `Number(document.activeElement?.closest("li[aria-posinset]")?.getAttribute("aria-posinset") ?? 0)`;
  let moved = focusFirst;
  for (let step = 0; step < 30 && moved; step += 1) {
    const before = await page.evaluate(`return ${posinset};`);
    await page.evaluate(`
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", {
        key: "ArrowDown",
        bubbles: true,
        cancelable: true,
      }));
      return true;`);
    const advanced = await waitFor(page, `${posinset} > ${before}`, 1000);
    const after = await page.evaluate(`return ${posinset};`);
    if (!advanced || after !== before + 1) moved = false;
  }
  const info = await page.evaluate(`
    const active = document.activeElement;
    const row = active?.closest("li[aria-posinset]");
    const scroller = document.querySelector(".content-scroll");
    const view = scroller?.getBoundingClientRect();
    const box = row?.getBoundingClientRect();
    return {
      posinset: Number(row?.getAttribute("aria-posinset") ?? 0),
      role: active?.getAttribute("data-row-control") ?? null,
      inView: Boolean(box && view && box.top < view.bottom && box.bottom > view.top),
    };`);
  return {
    passed:
      focusFirst &&
      moved &&
      info.posinset === 31 &&
      info.role === "play" &&
      info.inView,
    detail: { focusFirst, moved, ...info },
  };
}

async function checkPlayingBars(page) {
  // The machine may have animations turned off.
  await page.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  await page.evaluate(`location.hash = "#/album/album-1"; return true;`);
  await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
    10_000,
  );
  await page.evaluate(`
    [...document.querySelectorAll(".library-detail-actions button")]
      .find((item) => item.textContent?.trim() === "Play")?.click();
    document.activeElement?.blur();
    return true;`);
  const bar = `document.querySelector(".library-track-row .now-playing-bars.is-playing span")`;
  const moving = await waitFor(page, bar, 10_000);
  await sleep(1_500);
  const animated = await page.evaluate(`
    const frames = ${bar}?.getAnimations()[0]?.effect.getKeyframes() ?? [];
    const own = ["offset", "computedOffset", "easing", "composite"];
    return [...new Set(frames.flatMap((frame) => Object.keys(frame)))].filter((name) => !own.includes(name));`);
  const before = await readMetrics(page);
  await sleep(BARS_WINDOW_MS);
  const after = await readMetrics(page);
  const layouts = after.LayoutCount - before.LayoutCount;
  await page.send("Emulation.setEmulatedMedia", { features: [] });
  return {
    passed:
      moving &&
      JSON.stringify(animated) === JSON.stringify(["transform"]) &&
      layouts <= BARS_LAYOUT_MAX,
    detail: {
      moving,
      animated,
      layouts,
      windowMs: BARS_WINDOW_MS,
      ceiling: BARS_LAYOUT_MAX,
    },
  };
}

/**
 * ShowWindow on the app's main window, also while hidden, then what it says.
 * Without a command it only reads.
 */
function nativeShow(pid, command) {
  if (!Number.isInteger(pid) || pid <= 0) return { found: false };
  const script = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ArletE2ePerfWindow {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  public static IntPtr Find(uint processId) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, lParam) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner != processId) return true;
      var title = new StringBuilder(64);
      GetWindowText(hwnd, title, title.Capacity);
      var name = new StringBuilder(64);
      GetClassName(hwnd, name, name.Capacity);
      // The tray icon's own window can carry the app's title.
      if (title.ToString() != "Arlet" || name.ToString() == "tray_icon_app") return true;
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$main = [ArletE2ePerfWindow]::Find(${pid})
${command === undefined ? "" : `[void][ArletE2ePerfWindow]::ShowWindow($main, ${command}); Start-Sleep -Milliseconds 300`}
@{ found = $main -ne [IntPtr]::Zero; visible = [ArletE2ePerfWindow]::IsWindowVisible($main); iconic = [ArletE2ePerfWindow]::IsIconic($main) } | ConvertTo-Json -Compress`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 },
  );
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    return {
      found: false,
      error: result.stderr?.trim() ?? String(result.error),
    };
  }
}

async function windowBecomes(pid, wanted, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let state = nativeShow(pid);
  while (Date.now() < deadline) {
    if (state.found && wanted(state)) return true;
    await sleep(200);
    state = nativeShow(pid);
  }
  return false;
}

const clock = (seconds) =>
  `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

const positionIn = (scope) =>
  `document.querySelector("${scope} .player-progress span")?.textContent`;
const MINI_PROGRESS = `document.querySelector(".mini-player-progress span")?.style.transform`;

/**
 * The metric deltas of one quiet window. With `from`, playback time events
 * arrive from that second on, as they do while a song plays.
 */
async function measureWindow(page, from) {
  await sleep(SETTLE_MS);
  const before = await readMetrics(page);
  const end = Date.now() + WINDOW_MS;
  let ticks = 0;
  let lastTick = null;
  while (Date.now() < end) {
    if (from !== undefined) {
      lastTick = from + (ticks * TICK_MS) / 1000;
      await fixtureCall(page, "emitPlaybackTime", [lastTick]);
      ticks += 1;
    }
    await sleep(TICK_MS);
  }
  const after = await readMetrics(page);
  const state = await page.evaluate(`return {
    visibility: document.visibilityState,
    markedHidden: document.documentElement.hasAttribute("data-window-hidden"),
  };`);
  return {
    ...diffMetrics(before, after),
    windowSeconds: round(after.Timestamp - before.Timestamp),
    lifetimeScriptSeconds: round(after.ScriptDuration),
    lifetimeLayouts: after.LayoutCount,
    ticks,
    lastTick,
    ...state,
  };
}

/** A window passes only if it reached its state and the metrics were live. */
function windowResult(limits, metrics, reached) {
  const over = overLimits(metrics, limits);
  const measured =
    metrics.windowSeconds >= WINDOW_MS / 1000 - 0.5 &&
    metrics.lifetimeScriptSeconds > 0 &&
    metrics.lifetimeLayouts > 0;
  return {
    passed:
      measured && Object.values(reached).every(Boolean) && over.length === 0,
    detail: { ...reached, measured, limits, over, ...metrics },
  };
}

/** Whether the shown position follows one more playback time event. */
async function followsTick(page, seconds) {
  await fixtureCall(page, "emitPlaybackTime", [seconds]);
  return waitFor(
    page,
    `${positionIn(".player-bar")} === "${clock(seconds)}"`,
    5000,
  );
}

const playButton = `document.querySelector(".player-bar .play-button")`;

async function setPlaying(page, playing) {
  const label = playing ? "Pause" : "Play";
  await page.evaluate(`
    const button = ${playButton};
    if (button?.getAttribute("aria-label") !== "${label}") button?.click();
    return true;`);
  return waitFor(
    page,
    `${playButton}?.getAttribute("aria-label") === "${label}"`,
    10_000,
  );
}

async function playAlbum(page) {
  await page.evaluate(`location.hash = "#/album/album-1"; return true;`);
  await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
    10_000,
  );
  await page.evaluate(`
    [...document.querySelectorAll(".library-detail-actions button")]
      .find((item) => item.textContent?.trim() === "Play")?.click();
    document.activeElement?.blur();
    return true;`);
  return waitFor(
    page,
    `document.querySelector(".library-track-row .now-playing-bars.is-playing")`,
    10_000,
  );
}

const pressEscape = (page) =>
  page.evaluate(
    `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;`,
  );

/**
 * Five seconds of each way Arlet sits while a song is loaded: the playing row
 * on screen, Now Playing, paused, minimized, in the tray and the mini player.
 */
async function checkWindows(page, check, { appPid, showAgain }) {
  // The machine may have animations turned off.
  await page.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }],
  });
  const playing = await playAlbum(page);
  try {
    await runCheck(
      check,
      "playback window: the playing row on screen",
      async () => {
        const metrics = await measureWindow(page, 10);
        const followed = await waitFor(
          page,
          `${positionIn(".player-bar")} === "${clock(metrics.lastTick)}"`,
          3000,
        );
        return windowResult(WINDOW_LIMITS.rowVisible, metrics, {
          playing,
          followed,
        });
      },
    );

    await runCheck(check, "playback window: Now Playing open", async () => {
      await page.evaluate(
        `document.querySelector(".player-artwork-button")?.click(); return true;`,
      );
      const opened = await waitFor(
        page,
        `document.querySelector(".now-playing")`,
        10_000,
      );
      try {
        const metrics = await measureWindow(page, 20);
        const followed = await waitFor(
          page,
          `${positionIn(".now-playing")} === "${clock(metrics.lastTick)}"`,
          3000,
        );
        return windowResult(WINDOW_LIMITS.nowPlaying, metrics, {
          playing,
          opened,
          followed,
        });
      } finally {
        await pressEscape(page);
        await waitFor(page, `!document.querySelector(".now-playing")`, 5000);
      }
    });

    await runCheck(check, "playback window: paused", async () => {
      const paused = await setPlaying(page, false);
      try {
        return windowResult(WINDOW_LIMITS.paused, await measureWindow(page), {
          paused,
        });
      } finally {
        await setPlaying(page, true);
      }
    });

    await runCheck(check, "playback window: minimized", async () => {
      let metrics;
      let minimized;
      try {
        nativeShow(appPid, SW_SHOWMINNOACTIVE);
        minimized = await windowBecomes(appPid, (state) => state.iconic);
        metrics = await measureWindow(page, 30);
      } finally {
        nativeShow(appPid, SW_SHOWNOACTIVATE);
      }
      const restored = await windowBecomes(appPid, (state) => !state.iconic);
      const followsAfter = await followsTick(page, 36);
      return windowResult(WINDOW_LIMITS.minimized, metrics, {
        playing,
        minimized,
        restored,
        followsAfter,
      });
    });

    await runCheck(check, "playback window: hidden in the tray", async () => {
      const trayOn = await page.evaluate(`
        const saved = await window.__TAURI_INTERNALS__.invoke("load_settings");
        return JSON.parse(saved).trayIcon === true;`);
      // With the tray off, closing would quit the app.
      if (!trayOn) return { passed: false, detail: { trayOn } };
      let metrics;
      let hidden;
      try {
        await page.evaluate(`
          void window.__TAURI_INTERNALS__.invoke("plugin:window|close", { label: "main" });
          return true;`);
        hidden = await windowBecomes(appPid, (state) => !state.visible);
        metrics = await measureWindow(page, 40);
      } finally {
        await showAgain();
      }
      const shown = await windowBecomes(appPid, (state) => state.visible);
      const followsAfter = await followsTick(page, 46);
      return windowResult(WINDOW_LIMITS.tray, metrics, {
        playing,
        hidden,
        shown,
        followsAfter,
      });
    });

    await runCheck(check, "playback window: mini player progress", async () => {
      await page.evaluate(
        `document.querySelector("[data-mini-player-toggle]")?.click(); return true;`,
      );
      const mini = await waitFor(
        page,
        `document.querySelector(".mini-player") && window.innerWidth <= 400`,
        10_000,
      );
      try {
        const start = await page.evaluate(`return ${MINI_PROGRESS} ?? null;`);
        const metrics = await measureWindow(page, 50);
        const end = await page.evaluate(`return ${MINI_PROGRESS} ?? null;`);
        return windowResult(WINDOW_LIMITS.miniPlayer, metrics, {
          playing,
          mini,
          progressMoved: end !== null && end !== start,
        });
      } finally {
        await page.evaluate(
          `document.querySelector("[data-mini-expand]")?.click(); return true;`,
        );
        await waitFor(page, `document.querySelector(".app-shell")`, 10_000);
      }
    });
  } finally {
    await page.send("Emulation.setEmulatedMedia", { features: [] });
  }
}

/** A volume drag with a long queue listed, in Now Playing and in the drawer. */
async function checkQueueDrags(page, check) {
  const places = [
    [
      "Now Playing",
      QUEUE_DRAG_LIMITS.nowPlaying,
      ".now-playing",
      ".now-playing-queue",
      () =>
        page.evaluate(
          `document.querySelector(".player-artwork-button")?.click(); return true;`,
        ),
    ],
    [
      "the drawer",
      QUEUE_DRAG_LIMITS.drawer,
      ".player-bar",
      ".queue-list",
      () => openQueueDrawer(page),
    ],
  ];
  for (const [place, limits, scope, list, open] of places) {
    const name = `volume drag: 40 input events with 499 queued songs in ${place}`;
    const slider = `document.querySelector('${scope} input[aria-label="Volume"]')`;
    await runCheck(check, name, async () => {
      await pressEscape(page);
      await fixtureCall(page, "seedQueue", [UP_NEXT_SEED]);
      await open();
      const listed = await waitFor(
        page,
        `document.querySelector("${list} > li") && ${slider}`,
        10_000,
      );
      try {
        let sliderValue;
        const metrics = await measure(page, async () => {
          sliderValue = await page.evaluate(`
            const input = ${slider};
            if (!input) throw new Error("Volume slider not found");
            for (let index = 0; index < ${VOLUME_STEPS}; index += 1) {
              input.value = String(Math.round((1 - (0.4 * (index + 1)) / ${VOLUME_STEPS}) * 100) / 100);
              input.dispatchEvent(new Event("input", { bubbles: true }));
              await new Promise((resolve) => setTimeout(resolve, 16));
            }
            return Number(input.value);`);
          return {};
        });
        const { volume } = await fixtureCall(page, "snapshot");
        const reached = Math.abs(volume - 0.6) <= VOLUME_TOLERANCE;
        const over = overLimits(metrics, limits);
        return {
          passed:
            listed && reached && metrics.scriptSeconds > 0 && over.length === 0,
          detail: {
            listed,
            sliderValue,
            playerVolume: volume,
            limits,
            over,
            ...metrics,
          },
        };
      } finally {
        await page.evaluate(`
          const input = ${slider};
          if (input) {
            input.value = "1";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
          return true;`);
        await sleep(SAVE_FLUSH_MS);
        await pressEscape(page);
        await page.evaluate(
          `document.querySelector('button[aria-label="Close Playing Next"]')?.click(); return true;`,
        );
      }
    });
  }
}

const SONG_ROWS = `document.querySelectorAll('section[aria-label="Songs"] .library-track-list > li[aria-posinset]')`;
const WHOLE_LIST = `document.querySelector('.library-track-list > li[aria-setsize="${LIBRARY_SIZE}"]')`;

/** Answers the library songs path with a long list; the rest is the fixture's. */
const standInForSongs = (page) =>
  page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const real = api.music;
    const total = ${LIBRARY_SIZE};
    window.__ARLET_E2E_SONGS__ = { api, real, served: 0 };
    api.music = async (path, query, options) => {
      const url = new URL(String(path), "https://api.music.apple.com");
      if (url.pathname !== "/v1/me/library/songs") return real(path, query, options);
      const offset = Number(url.searchParams.get("offset") ?? query?.offset ?? 0);
      const data = Array.from({ length: Math.max(0, Math.min(100, total - offset)) }, (_, step) => {
        const index = offset + step;
        const id = "i.perf" + String(index).padStart(5, "0");
        return {
          id,
          type: "library-songs",
          attributes: {
            name: "Perf Song " + index,
            artistName: "Fixture Artist",
            albumName: "Perf Album",
            durationInMillis: 180000,
            dateAdded: new Date(Date.UTC(2020, 0, 1) + index * 60000).toISOString(),
            playParams: { id, kind: "song", isLibrary: true },
          },
        };
      });
      window.__ARLET_E2E_SONGS__.served += data.length;
      const next = offset + data.length;
      return { data: { data, meta: { total }, ...(next < total && { next: "/v1/me/library/songs?offset=" + next }) } };
    };
    return true;`);

const chooseSort = (page, sort) =>
  page.evaluate(`
    const select = document.querySelector("select[data-library-sort]");
    if (!select) return false;
    select.value = "${sort}";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return select.value === "${sort}";`);

async function refreshLibrary(page) {
  const button = `document.querySelector('button[aria-label="Refresh library"]:not(:disabled):not([aria-disabled="true"])')`;
  if (!(await waitFor(page, button, 15_000))) return false;
  await page.evaluate(`${button}?.click(); return true;`);
  return true;
}

/** A 5,000-song list sorted by date added, read to the end. */
async function checkSortedSongs(page, check) {
  await page.evaluate(`
    localStorage.removeItem("arlet.library.view.v1");
    location.hash = "#/library/songs";
    return true;`);
  await waitFor(page, `${SONG_ROWS}.length > 0`, 15_000);
  await standInForSongs(page);
  try {
    const refreshed = await refreshLibrary(page);
    const dated = await waitFor(
      page,
      `Boolean(document.querySelector('select[data-library-sort] option[value="added-desc"]'))`,
      15_000,
    );
    let sorted = false;
    let loaded = false;
    const metrics = await measure(page, async () => {
      sorted = refreshed && dated && (await chooseSort(page, "added-desc"));
      loaded = sorted && (await waitFor(page, WHOLE_LIST, 60_000, 200));
      return {};
    });
    const view = await page.evaluate(`
      return {
        rows: ${SONG_ROWS}.length,
        first: document.querySelector('.library-track-list > li[aria-posinset="1"]')?.textContent ?? null,
        count: document.querySelector(".library-result-count")?.textContent ?? null,
        served: window.__ARLET_E2E_SONGS__.served,
      };`);
    const elements = await liveElements(page);
    const newestFirst =
      view.first?.includes(`Perf Song ${LIBRARY_SIZE - 1}`) === true;
    const arrows = await checkSongRowArrows(page);
    check(
      "large library: arrow keys move down the song rows and keep the row in view",
      arrows.passed,
      arrows.detail,
    );
    const over = overLimits(metrics, SORTED_SONGS_LIMITS);
    return {
      passed:
        sorted &&
        loaded &&
        newestFirst &&
        view.served >= LIBRARY_SIZE &&
        view.rows > 0 &&
        view.rows <= UP_NEXT_ROW_MAX &&
        elements <= GRID_NODES_MAX &&
        over.length === 0,
      detail: {
        sorted,
        loaded,
        newestFirst,
        ...view,
        elements,
        rowCeiling: UP_NEXT_ROW_MAX,
        nodeCeiling: GRID_NODES_MAX,
        limits: SORTED_SONGS_LIMITS,
        over,
        ...metrics,
      },
    };
  } finally {
    await page.evaluate(`
      const held = window.__ARLET_E2E_SONGS__;
      if (held) held.api.music = held.real;
      delete window.__ARLET_E2E_SONGS__;
      return true;`);
    // Reads the fixture's own list again, so the long one is not kept.
    await refreshLibrary(page);
    await waitFor(page, `!${WHOLE_LIST}`, 15_000);
    await chooseSort(page, "default");
  }
}

/** Steady playback, a volume drag, the large library, Playing Next, and artwork. */
export async function runPerformance({
  page,
  check,
  dataDir,
  appPid,
  showAgain,
}) {
  await page.send("Performance.enable");
  // Before the image log, so it records nothing from the restored queue.
  await leaveNoParkedQueue(page);
  await page.evaluate(IMAGE_LOG);
  try {
    await fixtureCall(page, "reset");
    await fixtureCall(page, "configure", [
      { artworkTemplate: ARTWORK_TEMPLATE },
    ]);
    await page.evaluate(`
      const music = window.MusicKit.getInstance();
      await music.setQueue({ songs: ["song-a", "song-c", "song-e"] });
      await music.play();
      return true;
    `);
    await waitFor(
      page,
      `document.querySelector('.player-artwork-button:not(:disabled)')`,
      10_000,
    );
    await sleep(1000);

    await runCheck(
      check,
      "steady playback: 50 playback and queue events with an unchanged queue",
      async () => {
        const metrics = await measure(page, async () => {
          await page.evaluate(`
            const music = window.MusicKit.getInstance();
            const fixture = window.__ARLET_E2E_MUSIC__;
            for (let index = 0; index < ${STEADY_EVENTS}; index += 1) {
              // Even: playback state. Odd: queue event, with no items added.
              if (index % 2 === 0) await music.play();
              else await music.playLater({ items: [] });
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            for (let tick = 0; tick < ${STEADY_TICKS}; tick += 1) {
              fixture.emitPlaybackTime(tick * 0.5);
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            return true;
          `);
          return {};
        });
        const over = overLimits(metrics, STEADY_LIMITS);
        return {
          // No layout at all means the app never reacted to the events.
          passed: metrics.layouts >= 1 && over.length === 0,
          detail: {
            events: STEADY_EVENTS,
            ticks: STEADY_TICKS,
            limits: STEADY_LIMITS,
            over,
            ...metrics,
          },
        };
      },
    );

    await runCheck(
      check,
      "volume drag: 40 input events persist once, after the debounce",
      async () => {
        const settingsFile = path.join(dataDir, "settings.json");
        const before = readPersistedVolume(settingsFile);
        const start = before.volume ?? 1;
        // Ends 0.4 away from the start, so the drag changes the saved value.
        const target =
          Math.round((start >= 0.5 ? start - 0.4 : start + 0.4) * 100) / 100;
        let during;
        let after;
        let sliderFinal;
        const metrics = await measure(page, async () => {
          const drag = await page.evaluate(`
            const input = document.querySelector('input[aria-label="Volume"]');
            if (!input) throw new Error("Volume slider not found");
            let lastEventAt = Date.now();
            for (let index = 0; index < ${VOLUME_STEPS}; index += 1) {
              const value = ${start} + ((${target} - ${start}) * (index + 1)) / ${VOLUME_STEPS};
              input.value = String(Math.round(value * 100) / 100);
              input.dispatchEvent(new Event("input", { bubbles: true }));
              lastEventAt = Date.now();
              await new Promise((resolve) => setTimeout(resolve, 16));
            }
            return { value: Number(input.value), lastEventAt };
          `);
          // Read straight after the drag, while the debounce is still pending.
          const readAt = Date.now();
          during = {
            ...readPersistedVolume(settingsFile),
            sinceLastEventMs: readAt - drag.lastEventAt,
          };
          sliderFinal = drag.value;
          await sleep(SAVE_FLUSH_MS);
          after = readPersistedVolume(settingsFile);
          return {};
        });
        await page.evaluate(`
          const input = document.querySelector('input[aria-label="Volume"]');
          if (input) {
            input.value = "1";
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
          return true;
        `);
        // No write while the drag is in progress, and the debounce has not
        // fired when the file is read; then the final value is on disk.
        const unchangedDuringDrag =
          during.volume === before.volume && during.mtimeMs === before.mtimeMs;
        const readBeforeDebounce = during.sinceLastEventMs < VOLUME_DEBOUNCE_MS;
        const persisted =
          after.volume !== null &&
          Math.abs(after.volume - sliderFinal) <= VOLUME_TOLERANCE &&
          after.mtimeMs !== before.mtimeMs;
        const over = overLimits(metrics, VOLUME_DRAG_LIMITS);
        return {
          passed:
            unchangedDuringDrag &&
            readBeforeDebounce &&
            persisted &&
            metrics.scriptSeconds > 0 &&
            over.length === 0,
          detail: {
            limits: VOLUME_DRAG_LIMITS,
            over,
            events: VOLUME_STEPS,
            debounceMs: VOLUME_DEBOUNCE_MS,
            flushMs: SAVE_FLUSH_MS,
            startVolume: start,
            targetVolume: target,
            sliderFinal,
            before,
            during,
            after,
            ...metrics,
          },
        };
      },
    );

    await checkWindows(page, check, { appPid, showAgain });

    await fixtureCall(page, "configure", [{ librarySize: LIBRARY_SIZE }]);
    for (const [section, label, name] of [
      ["albums", "Albums", "large library: album grid cards in the DOM"],
      ["artists", "Artists", "large library: artist grid cards in the DOM"],
    ]) {
      await runCheck(check, name, async () => {
        const scroll = await measure(page, () =>
          scrollLibrary(page, section, label),
        );
        const within =
          LIBRARY_CARD_MAX === null || scroll.maxCards <= LIBRARY_CARD_MAX;
        const nodesWithin =
          GRID_NODES_MAX === null || scroll.maxElements <= GRID_NODES_MAX;
        // Growth only: an end state smaller than the top is not a leak.
        const leakFree =
          scroll.backToTopElements - scroll.topElements <= GRID_LEAK_MARGIN;
        return {
          passed:
            within &&
            nodesWithin &&
            leakFree &&
            scroll.maxCards > 0 &&
            scroll.reachedEnd &&
            scroll.loaded === LIBRARY_SIZE,
          detail: {
            librarySize: LIBRARY_SIZE,
            expectedLoaded: LIBRARY_SIZE,
            ceiling: LIBRARY_CARD_MAX,
            nodeCeiling: GRID_NODES_MAX,
            leakMargin: GRID_LEAK_MARGIN,
            leakGrowth: scroll.backToTopElements - scroll.topElements,
            ...scroll,
          },
        };
      });
    }

    await runCheck(
      check,
      "large library: a focused card stays mounted and cards say their place",
      () => checkGridFocus(page),
    );

    await runCheck(
      check,
      "large library: a width change measures the new row height and keeps card focus",
      () => checkGridResize(page),
    );

    await runCheck(
      check,
      "Playing Next: a 499-song queue mounts only its visible rows",
      async () => {
        await fixtureCall(page, "seedQueue", [UP_NEXT_SEED]);
        const metrics = await measure(page, async () => {
          await page.evaluate(
            `document.querySelector('.player-artwork-button')?.click(); return true;`,
          );
          await waitFor(
            page,
            `document.querySelector('.now-playing-queue')`,
            10_000,
          );
          return {};
        });
        // Virtual spacer rows are aria-hidden, so they are not counted.
        const rows = await page.evaluate(
          `return document.querySelectorAll('.now-playing-queue > li:not([aria-hidden="true"])').length;`,
        );
        const spacerRows = await page.evaluate(
          `return document.querySelectorAll('.now-playing-queue > li[aria-hidden="true"]').length;`,
        );
        // Each row says its place in the whole list, not in the mounted part.
        const firstRow = await page.evaluate(`
          const row = document.querySelector('.now-playing-queue > li:not([aria-hidden="true"])');
          return {
            posinset: Number(row?.getAttribute('aria-posinset')),
            setsize: Number(row?.getAttribute('aria-setsize')),
          };`);
        const within = UP_NEXT_ROW_MAX === null || rows <= UP_NEXT_ROW_MAX;
        return {
          passed:
            within &&
            rows > 0 &&
            firstRow.posinset === 1 &&
            firstRow.setsize > rows,
          detail: {
            queueSeed: UP_NEXT_SEED,
            upcomingTotal: UP_NEXT_SEED - 1,
            rows,
            spacerRows,
            firstRow,
            ceiling: UP_NEXT_ROW_MAX,
            ...metrics,
          },
        };
      },
    );

    await runCheck(
      check,
      "artwork: 42 px queue thumbnails and the Now Playing hero",
      async () => {
        // Closing and reopening Now Playing remounts the hero and the Playing Next
        // rows, so every image logged after `mark` comes from this step.
        const mark = await imageCount(page);
        await page.evaluate(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;`,
        );
        await waitFor(
          page,
          `!document.querySelector('.now-playing-hero')`,
          5_000,
        );
        await page.evaluate(
          `document.querySelector('.player-artwork-button')?.click(); return true;`,
        );
        const opened = await waitFor(
          page,
          `document.querySelector('.now-playing-hero .artwork') && document.querySelector('.now-playing-queue .artwork-sm')`,
          10_000,
        );
        await sleep(500);
        const reading = await page.evaluate(`
          const hero = document.querySelector('.now-playing-hero .artwork');
          const thumb = document.querySelector('.now-playing-queue .artwork-sm');
          return {
            heroCssWidth: hero ? hero.clientWidth : null,
            thumbCssWidth: thumb ? thumb.clientWidth : null,
            devicePixelRatio: window.devicePixelRatio,
          };
        `);
        const logged = await page.evaluate(
          `return window.__ARLET_E2E_IMAGES__.slice(${mark});`,
        );
        await page.evaluate(
          `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;`,
        );

        const dpr = reading.devicePixelRatio;
        const heroExpected = expectedArtworkSize(
          reading.heroCssWidth ?? 0,
          dpr,
        );
        const thumbExpected = expectedArtworkSize(
          reading.thumbCssWidth ?? 0,
          dpr,
        );
        const heroLog = logged.filter((entry) => entry.owner === "artwork-xl");
        const thumbLog = logged.filter((entry) => entry.owner === "artwork-sm");
        // Only mzstatic-shaped URLs go through the size rewrite being checked.
        const thumbMzstatic = thumbLog.filter((entry) => isMzstatic(entry.src));
        const heroSizes = distinct(heroLog.map((entry) => sizeOf(entry.src)));
        const thumbSizes = distinct(
          thumbMzstatic.map((entry) => sizeOf(entry.src)),
        );
        const lastThumb = thumbMzstatic.at(-1)?.src ?? null;
        const lastHero = heroLog.at(-1)?.src ?? null;
        const passed =
          opened &&
          reading.heroCssWidth !== null &&
          reading.thumbCssWidth !== null &&
          heroSizes.length > 0 &&
          heroSizes.every((size) => size === heroExpected) &&
          thumbSizes.length > 0 &&
          thumbSizes.every((size) => size === thumbExpected);
        return {
          passed,
          detail: {
            devicePixelRatio: dpr,
            thumbnailCssWidth: reading.thumbCssWidth,
            thumbnailExpectedSize: thumbExpected,
            thumbnailLogged: thumbLog.length,
            thumbnailMzstatic: thumbMzstatic.length,
            thumbnailHosts: distinct(
              thumbLog.map((entry) => hostOf(entry.src)),
            ),
            thumbnailSizes: thumbSizes,
            thumbnailSize: sizeOf(lastThumb),
            thumbnailSrc: lastThumb,
            heroCssWidth: reading.heroCssWidth,
            heroExpectedSize: heroExpected,
            heroLogged: heroLog.length,
            heroSizes,
            heroSize: sizeOf(lastHero),
            heroSrc: lastHero,
            ...(thumbMzstatic.length === 0
              ? {
                  error:
                    "no 42 px queue thumbnail with an mzstatic URL was logged",
                }
              : {}),
          },
        };
      },
    );
    await runCheck(
      check,
      "playing bars: the current row animates without page layouts",
      () => checkPlayingBars(page),
    );
    await checkQueueDrags(page, check);
    await runCheck(
      check,
      "large library: 5,000 songs sorted by date added load in full",
      () => checkSortedSongs(page, check),
    );
  } finally {
    await fixtureCall(page, "configure", [
      { librarySize: 0, artworkTemplate: "" },
    ]).catch(() => undefined);
    await page
      .evaluate(
        `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); location.hash = "#/home"; return true;`,
      )
      .catch(() => undefined);
    await page.send("Performance.disable").catch(() => undefined);
  }
}
