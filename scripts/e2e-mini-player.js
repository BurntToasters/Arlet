#!/usr/bin/env node

/*
 * Mini player failure modes: the button or Ctrl+Shift+M leaves the shell up or
 * the window never shrinks (3 s); wrong song or dead transport buttons;
 * keep-on-top not flipping or not calling the native command; leaving mini
 * mode not restoring the start size (40 px); Escape or Ctrl+Shift+M not
 * toggling both ways; full screen not left on entering or not restored on
 * leaving; a layout switch pausing playback; the scenario ending in
 * mini mode; leaving it after its monitor is gone restoring off-screen, by
 * the button or by the recovery from a renderer crash (docs/TESTING.md). Mini
 * geometry is never persisted (window_state.rs owns that). Keys go through CDP
 * Input events so the real keydown listener runs.
 */

import { spawnSync } from "node:child_process";
import { fixtureCall, sleep, waitFor as pollFor } from "./e2e-helpers.js";

const ALBUM_ID = "album-1";
const CTRL = 2;
const SHIFT = 8;
const CTRL_SHIFT = CTRL | SHIFT;
const SIZE_TOLERANCE_PX = 40;
const RESIZE_TIMEOUT_MS = 3000;
const RECOVERY_TIMEOUT_MS = 30000;

const KEY = {
  m: { key: "M", code: "KeyM", keyCode: 77 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  f11: { key: "F11", code: "F11", keyCode: 122 },
};
// Window full screen, read from the window size against the screen.
const FULLSCREEN =
  "window.outerWidth >= screen.width - 2 && window.outerHeight >= screen.height - 2";

const MINI = `document.querySelector(".mini-player")`;
const SHELL = `document.querySelector(".app-shell")`;
const MINI_TITLE = `document.querySelector(".mini-player .mini-player-copy strong")?.textContent?.trim()`;
const MINI_PLAY_LABEL = `document.querySelector(".mini-player .mini-player-play")?.getAttribute("aria-label")`;
const MINI_PIN_PRESSED = `document.querySelector(".mini-player [data-mini-pin]")?.getAttribute("aria-pressed")`;
const BAR_PLAY_LABEL = `document.querySelector(".play-button")?.getAttribute("aria-label")`;
const BAR_TITLE = `document.querySelector(".player-bar .player-track-copy strong")?.textContent`;
const PLAYING = `${BAR_PLAY_LABEL} === "Pause"`;
const PAUSED = `${BAR_PLAY_LABEL} === "Play"`;

const waitFor = (page, expression, timeoutMs = 8000) =>
  pollFor(page, expression, timeoutMs, 50);

const snapshot = (page) => fixtureCall(page, "snapshot");
const since = (before, after) =>
  after.transitions.slice(before.transitions.length);

async function press(page, key, modifiers = 0) {
  const base = {
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    modifiers,
  };
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...base });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(150);
}

/** Clicks the first element matching the selector; false when absent. */
function clickSelector(page, selector) {
  return page.evaluate(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return false;
    node.click();
    return true;
  `);
}

function clickButtonByText(page, label) {
  return page.evaluate(`
    const button = [...document.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === ${JSON.stringify(label)},
    );
    button?.click();
    return Boolean(button);
  `);
}

const windowSize = (page) =>
  page.evaluate(
    `return { width: window.innerWidth, height: window.innerHeight };`,
  );

/** Waits until the window is within the tolerance of the starting size. */
function waitForSizeNear(page, start, timeoutMs = RESIZE_TIMEOUT_MS) {
  return waitFor(
    page,
    `Math.abs(window.innerWidth - ${start.width}) <= ${SIZE_TOLERANCE_PX} && Math.abs(window.innerHeight - ${start.height}) <= ${SIZE_TOLERANCE_PX}`,
    timeoutMs,
  );
}

/** Allows Runtime.evaluate to fail briefly while WebView2 replaces a renderer. */
async function waitForRecoveredShell(page, timeoutMs = RECOVERY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        await page.evaluate(
          `return Boolean(${SHELL}) && !${MINI} && Boolean(window.__ARLET_E2E_MUSIC__);`,
        )
      ) {
        return true;
      }
    } catch {
      // Runtime.evaluate has no execution context while WebView2 reloads.
    }
    await sleep(100);
  }
  return false;
}

/**
 * Counts IPC commands the desktop recorder saw. Tauri's invoke is not
 * writable, so wrapping it records nothing; the recorder counts every call.
 */
async function ipcCount(page, command) {
  return page.evaluate(
    `return window.__ARLET_E2E_TAURI_EVENTS__?.count(${JSON.stringify(command)}) ?? 0;`,
  );
}

/* More failure modes: WebView2's own menu opens; focus is lost on entering
 * or leaving; progress is read in seconds; a toast covers a control or is lost
 * on the switch; a click without a move starts a window drag. */
/** The newest toast, and every mini player control it covers. */
const TOAST_COVER = `
  const toasts = [...document.querySelectorAll(".action-toast")].filter((node) => node.getClientRects().length);
  const boxes = toasts.map((node) => node.getBoundingClientRect());
  const controls = [...document.querySelectorAll(".mini-player button, .mini-player-progress")];
  const covered = controls.filter((node) => {
    const box = node.getBoundingClientRect();
    return boxes.some((toast) => toast.left < box.right && box.left < toast.right && toast.top < box.bottom && box.top < toast.bottom);
  }).map((node) => node.getAttribute("aria-label"));
  const inside = boxes.every((box) => box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight);
  return { shown: toasts.length, covered, inside, controls: controls.length };`;

const LONG_TOAST =
  "Toast cover check: a long message that needs more than two lines in the small window, so that it has to be cut short there.";

/** Raises toasts in the mini player and measures them at both sizes. */
async function checkMiniToasts(page, check) {
  await page.evaluate(`
    for (const detail of ["Toast cover check one", ${JSON.stringify(LONG_TOAST)}]) {
      window.dispatchEvent(new CustomEvent("arlet:action-error", { detail }));
    }
    return true;`);
  await waitFor(
    page,
    `document.querySelector(".action-toast") && document.getAnimations().every((item) => item.effect?.target?.classList?.contains("action-toast") !== true || item.playState === "finished")`,
  );
  const compact = await page.evaluate(TOAST_COVER);
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 300,
    height: 120,
    deviceScaleFactor: 1,
    mobile: false,
  });
  let smallest;
  try {
    await waitFor(page, `window.innerWidth === 300`);
    smallest = await page.evaluate(TOAST_COVER);
  } finally {
    await page.send("Emulation.clearDeviceMetricsOverride", {});
    await waitFor(page, `window.innerWidth > 300`);
  }
  check(
    "a toast covers no mini player control",
    [compact, smallest].every(
      (at) =>
        at.shown === 1 &&
        at.inside &&
        at.controls >= 6 &&
        at.covered.length === 0,
    ),
    { compact, smallest },
  );
}

const dismissToasts = (page) =>
  page.evaluate(`
    for (const button of document.querySelectorAll(".action-toast button")) button.click();
    return true;
  `);

/** Ends in the normal shell so later scenarios start from a clean window. */
async function leaveMiniIfActive(page) {
  if (await page.evaluate(`return Boolean(${MINI});`)) {
    await clickSelector(page, "[data-mini-expand]");
    await waitFor(page, `Boolean(${SHELL}) && !${MINI}`, RESIZE_TIMEOUT_MS);
  }
}

/* Failure mode: the progress line is sized by width, so it lays the window out
 * on nearly every frame while a song plays. */
async function checkMiniProgress(page, check) {
  // A quarter of the fixture's three-minute song.
  await fixtureCall(page, "emitPlaybackTime", [45]);
  const read = `(() => {
    const track = document.querySelector(".mini-player-progress");
    const bar = track.querySelector("span");
    return {
      drawn: bar.getBoundingClientRect().width / track.getBoundingClientRect().width,
      laidOut: bar.offsetWidth - track.clientWidth,
      transition: getComputedStyle(bar).transitionProperty,
    };
  })()`;
  await waitFor(page, `Math.abs(${read}.drawn - 0.25) < 0.03`);
  const found = await page.evaluate(`return ${read};`);
  check(
    "the mini player progress moves by transform, not by width",
    Math.abs(found.drawn - 0.25) < 0.03 &&
      Math.abs(found.laidOut) <= 1 &&
      found.transition === "transform",
    found,
  );
}

/** The worst cover for each theme, over a stand-in for the native backdrop. */
const MINI_COVERS = [
  { theme: "dark", cover: "white", backdrop: 60 },
  { theme: "light", cover: "black", backdrop: 230 },
];

/** Each text line's colour and the pixels drawn behind it. */
async function miniTextPixels(page, { theme, cover, backdrop }) {
  const box = await page.evaluate(`
    document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)});
    const mini = document.querySelector(".mini-player");
    mini.style.background = "rgb(${backdrop}, ${backdrop}, ${backdrop})";
    const image = mini.querySelector(".mini-player-backdrop");
    image.src = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${cover}"/></svg>');
    await image.decode();
    const copy = mini.querySelector(".mini-player-copy");
    copy.style.visibility = "hidden";
    await new Promise((resolve) => setTimeout(resolve, 600));
    const rect = copy.getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };`);
  const { data } = await page.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...box, scale: 1 },
  });
  return page.evaluate(`
    const image = new Image();
    image.src = "data:image/png;base64,${data}";
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    const probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    const pixel = (from, x, y) => [...from.getImageData(x, y, 1, 1).data].slice(0, 3);
    const copy = document.querySelector(".mini-player-copy");
    const origin = copy.getBoundingClientRect();
    const scale = image.width / origin.width;
    return [...copy.querySelectorAll(":scope > strong, :scope > span")].map((line) => {
      const rect = line.getBoundingClientRect();
      const y = Math.floor((rect.top + rect.height / 2 - origin.top) * scale);
      probe.fillStyle = getComputedStyle(line).color;
      probe.fillRect(0, 0, 1, 1);
      return {
        text: pixel(probe, 0, 0),
        behind: [0.02, 0.25, 0.5, 0.75, 0.98].map((at) => pixel(context, Math.floor(at * (image.width - 1)), y)),
      };
    });`);
}

function contrast(a, b) {
  const luminance = (rgb) => {
    const [red, green, blue] = rgb.map((value) => {
      const channel = value / 255;
      return channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return Math.round(((high + 0.05) / (low + 0.05)) * 100) / 100;
}

/* Failure mode: the artwork bloom washes out the song and artist text. */
async function checkMiniContrast(page, check) {
  const before = await page.evaluate(`
    return {
      theme: document.documentElement.getAttribute("data-theme"),
      src: document.querySelector(".mini-player-backdrop")?.getAttribute("src") ?? null,
    };`);
  const worst = {};
  try {
    for (const at of MINI_COVERS) {
      const lines = before.src ? await miniTextPixels(page, at) : [];
      worst[`${at.cover} cover, ${at.theme}`] = lines.map((line) =>
        Math.min(...line.behind.map((pixel) => contrast(line.text, pixel))),
      );
    }
  } finally {
    await page.evaluate(`
      const theme = ${JSON.stringify(before.theme)};
      if (theme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", theme);
      const mini = document.querySelector(".mini-player");
      mini?.style.removeProperty("background");
      mini?.querySelector(".mini-player-copy")?.style.removeProperty("visibility");
      mini?.querySelector(".mini-player-backdrop")?.setAttribute("src", ${JSON.stringify(before.src ?? "")});
      return true;`);
  }
  check(
    "mini player text stays at 4.5:1 over a white or black cover",
    Object.values(worst).every(
      (ratios) => ratios.length === 2 && ratios.every((ratio) => ratio >= 4.5),
    ),
    worst,
  );
}

/**
 * The E2E app's window frame and every monitor's work area, in physical
 * pixels, after moving the frame to `move` when given. Only the visible
 * "Arlet" window owned by `pid` is read or moved.
 */
export function nativeWindow(pid, move) {
  if (!Number.isInteger(pid) || pid <= 0) return { found: false };
  if (move && !(Number.isInteger(move.x) && Number.isInteger(move.y))) {
    return { found: false };
  }
  const moveLine = move
    ? `[void][ArletE2eMiniWindow]::SetWindowPos($handle, [IntPtr]::Zero, ${move.x}, ${move.y}, 0, 0, 0x15)`
    : "";
  const script = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class ArletE2eMiniWindow {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  public delegate bool MonitorProc(IntPtr monitor, IntPtr hdc, ref RECT clip, IntPtr data);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorProc callback, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
  public static IntPtr Find(uint processId) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, lParam) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner != processId || !IsWindowVisible(hwnd)) return true;
      var title = new StringBuilder(64);
      GetWindowText(hwnd, title, title.Capacity);
      if (title.ToString() != "Arlet") return true;
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }
  public static string Monitors() {
    var parts = new List<string>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr monitor, IntPtr hdc, ref RECT clip, IntPtr data) => {
      var info = new MONITORINFO();
      info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
      if (GetMonitorInfo(monitor, ref info)) {
        var work = info.rcWork;
        parts.Add(String.Format("{{\\"x\\":{0},\\"y\\":{1},\\"width\\":{2},\\"height\\":{3},\\"primary\\":{4}}}", work.Left, work.Top, work.Right - work.Left, work.Bottom - work.Top, (info.dwFlags & 1) == 1 ? "true" : "false"));
      }
      return true;
    }, IntPtr.Zero);
    return "[" + String.Join(",", parts) + "]";
  }
}
"@
# Per-monitor aware, so coordinates are the physical pixels Arlet saves.
[void][ArletE2eMiniWindow]::SetThreadDpiAwarenessContext([IntPtr]-4)
$handle = [ArletE2eMiniWindow]::Find(${pid})
if ($handle -eq [IntPtr]::Zero) { '{"found":false}'; exit }
${moveLine}
Start-Sleep -Milliseconds 300
$frame = New-Object ArletE2eMiniWindow+RECT
[void][ArletE2eMiniWindow]::GetWindowRect($handle, [ref]$frame)
'{{"found":true,"rect":{{"x":{0},"y":{1},"width":{2},"height":{3}}},"monitors":{4}}}' -f $frame.Left, $frame.Top, ($frame.Right - $frame.Left), ($frame.Bottom - $frame.Top), [ArletE2eMiniWindow]::Monitors()`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 20_000 },
  );
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    return {
      found: false,
      error: result.error?.message ?? result.stderr?.trim() ?? result.stdout,
    };
  }
}

/** True when `rect` lies inside `area`, allowing for the invisible frame. */
export const insideArea = (rect, area, slack = 16) =>
  rect.x >= area.x - slack &&
  rect.y >= area.y - slack &&
  rect.x + rect.width <= area.x + area.width + slack &&
  rect.y + rect.height <= area.y + area.height + slack;

export async function runMiniPlayer({ page, check, appPid }) {
  await fixtureCall(page, "reset");
  await page.evaluate(`
    location.hash = "#/album/${ALBUM_ID}";
    return true;
  `);
  const albumReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 2 && document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
  );
  check("mini player scenario renders the album detail", albumReady);
  if (!albumReady) return;

  // Set inside the try once playback has started; the final check reads it.
  let start = null;
  try {
    await clickButtonByText(page, "Play");
    const started = await waitFor(
      page,
      `${BAR_TITLE} === "Album Track A" && ${PLAYING}`,
    );
    await page.evaluate(`document.activeElement?.blur(); return true;`);
    check("Play starts the album before the mini player opens", started);
    if (!started) return;

    start = await windowSize(page);
    // Transitions recorded only while a layout switch runs. Transport steps
    // inside the mini player pause on purpose, so they are not in this list.
    const switchTransitions = [];
    const settleSwitch = async (since_) => {
      await sleep(400);
      switchTransitions.push(...since(since_, await snapshot(page)));
    };

    // Enter with the PlayerBar button, with a toast up.
    await page.evaluate(`
      window.dispatchEvent(new CustomEvent("arlet:action-notice", { detail: "Toast switch check" }));
      return true;`);
    await waitFor(page, `document.querySelector(".action-toast")`);
    const beforeInvokes = await ipcCount(page, "set_mini_player");
    const enterMark = await snapshot(page);
    await clickSelector(page, "[data-mini-player-toggle]");
    const entered = await waitFor(page, `Boolean(${MINI}) && !${SHELL}`);
    check(
      "the mini player button swaps the shell for the mini player",
      entered,
    );
    const shrunk = await waitFor(
      page,
      `window.innerWidth <= 400 && window.innerHeight <= 200`,
      RESIZE_TIMEOUT_MS,
    );
    const compact = await windowSize(page);
    check(
      "the mini window shrinks to the compact size within 3 seconds",
      shrunk,
      {
        start,
        compact,
        native: (await ipcCount(page, "set_mini_player")) - beforeInvokes,
      },
    );
    await settleSwitch(enterMark);
    if (!entered) return;

    check(
      "a visible toast survives the switch to the mini player",
      await page.evaluate(
        `return [...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent === "Toast switch check");`,
      ),
    );
    await dismissToasts(page);
    // Play, not Exit: Space after entering then means play or pause.
    check(
      "entering the mini player focuses its play button",
      await waitFor(
        page,
        `document.activeElement?.matches(".mini-player-play")`,
      ),
    );
    const own = await page.evaluate(`
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      document.querySelector(".mini-player").dispatchEvent(event);
      const progress = document.querySelector(".mini-player-progress");
      return { cancelled: event.defaultPrevented, spoken: progress.getAttribute("aria-valuetext") };`);
    check(
      "the mini player cancels the browser's context menu",
      own.cancelled,
      own,
    );
    check(
      "the mini player progress is spoken as times",
      /^\d+:\d{2}(:\d{2})? of \d+:\d{2}(:\d{2})?$/u.test(own.spoken ?? ""),
      own,
    );
    const dragsBefore = await ipcCount(page, "start_window_drag");
    await page.evaluate(`
      const copy = document.querySelector(".mini-player-copy");
      const press = { bubbles: true, cancelable: true, button: 0, buttons: 1 };
      copy.dispatchEvent(new MouseEvent("mousedown", press));
      copy.dispatchEvent(new MouseEvent("mouseup", { ...press, buttons: 0 }));
      return true;`);
    await sleep(200);
    const drags = (await ipcCount(page, "start_window_drag")) - dragsBefore;
    check("a click on the mini player starts no window drag", drags === 0, {
      drags,
    });
    await checkMiniToasts(page, check);
    await dismissToasts(page);

    const titleShown = await waitFor(page, `${MINI_TITLE} === "Album Track A"`);
    check("the mini player shows the playing song", titleShown, {
      title: await page.evaluate(`return ${MINI_TITLE};`),
    });

    // The bloom radiates from the cover and must not add scrollbars, including
    // at the 300x120 minimum size.
    const miniBloomProbe = `
      const mini = document.querySelector(".mini-player");
      const image = mini?.querySelector("img.mini-player-backdrop");
      const style = mini ? getComputedStyle(mini) : null;
      const measure = () => ({
        x: document.documentElement.scrollWidth - window.innerWidth,
        y: document.documentElement.scrollHeight - window.innerHeight,
      });
      const withBloom = measure();
      if (image) image.style.display = "none";
      const withoutBloom = measure();
      if (image) image.style.removeProperty("display");
      return {
        classed: mini?.classList.contains("has-artwork-bloom") ?? null,
        present: Boolean(image),
        alt: image?.getAttribute("alt") ?? null,
        hidden: image?.getAttribute("aria-hidden") ?? null,
        src: image?.getAttribute("src") ?? null,
        overflow: style?.overflow ?? null,
        background: style?.backgroundColor ?? null,
        windowEffect:
          document.documentElement.getAttribute("data-window-effect") ?? null,
        withBloom,
        withoutBloom,
      };
    `;
    const miniBloom = await page.evaluate(miniBloomProbe);
    check(
      "the mini player radiates its artwork over the native window effect",
      miniBloom.classed === true &&
        miniBloom.present &&
        miniBloom.alt === "" &&
        miniBloom.hidden === "true" &&
        miniBloom.src?.startsWith("https://") === true &&
        !/\/\{[wh]\}/u.test(miniBloom.src ?? "") &&
        miniBloom.overflow === "hidden" &&
        (miniBloom.windowEffect !== "acrylic" &&
        miniBloom.windowEffect !== "mica"
          ? true
          : miniBloom.background === "rgba(0, 0, 0, 0)") &&
        miniBloom.withBloom.x <= 0 &&
        miniBloom.withBloom.y <= 0,
      miniBloom,
    );
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: 300,
      height: 120,
      deviceScaleFactor: 1,
      mobile: false,
    });
    try {
      const smallest = await page.evaluate(miniBloomProbe);
      check(
        "the mini player bloom adds no scrollbars at the 300x120 minimum",
        smallest.present &&
          smallest.withBloom.x === smallest.withoutBloom.x &&
          smallest.withBloom.y === smallest.withoutBloom.y,
        smallest,
      );
    } finally {
      await page.send("Emulation.clearDeviceMetricsOverride", {});
    }

    await checkMiniProgress(page, check);
    await checkMiniContrast(page, check);

    // Transport through the compact controls.
    const beforePause = await snapshot(page);
    await clickSelector(page, ".mini-player .mini-player-play");
    const pausedMini = await waitFor(page, `${MINI_PLAY_LABEL} === "Play"`);
    const afterPause = await snapshot(page);
    check(
      "mini Play/Pause pauses the fixture once",
      pausedMini &&
        since(beforePause, afterPause).filter((item) => item.type === "pause")
          .length === 1,
      { transitions: since(beforePause, afterPause) },
    );
    const beforeResume = await snapshot(page);
    await clickSelector(page, ".mini-player .mini-player-play");
    const resumedMini = await waitFor(page, `${MINI_PLAY_LABEL} === "Pause"`);
    const afterResume = await snapshot(page);
    check(
      "mini Play/Pause resumes the fixture once",
      resumedMini &&
        since(beforeResume, afterResume).filter((item) => item.type === "play")
          .length === 1,
      { transitions: since(beforeResume, afterResume) },
    );

    const beforeNext = await snapshot(page);
    await clickSelector(page, '.mini-player button[aria-label="Next song"]');
    const nextShown = await waitFor(page, `${MINI_TITLE} === "Album Track B"`);
    const afterNext = await snapshot(page);
    check(
      "mini Next advances to the next queue item",
      nextShown &&
        since(beforeNext, afterNext).some(
          (item) => item.type === "next" && item.index === 1,
        ),
      { transitions: since(beforeNext, afterNext) },
    );
    const beforePrevious = await snapshot(page);
    await clickSelector(
      page,
      '.mini-player button[aria-label="Previous song"]',
    );
    const previousShown = await waitFor(
      page,
      `${MINI_TITLE} === "Album Track A"`,
    );
    const afterPrevious = await snapshot(page);
    check(
      "mini Previous returns to the previous queue item",
      previousShown &&
        since(beforePrevious, afterPrevious).some(
          (item) => item.type === "previous" && item.index === 0,
        ),
      { transitions: since(beforePrevious, afterPrevious) },
    );

    // Keep on top: aria-pressed flips and the native command is sent.
    const pinStart = await page.evaluate(`return ${MINI_PIN_PRESSED};`);
    const pinBefore = await ipcCount(page, "set_mini_player_on_top");
    await clickSelector(page, ".mini-player [data-mini-pin]");
    const unpinned = await waitFor(page, `${MINI_PIN_PRESSED} === "false"`);
    const pinSent = await waitFor(
      page,
      `(window.__ARLET_E2E_TAURI_EVENTS__?.count("set_mini_player_on_top") ?? 0) > ${pinBefore}`,
    );
    await sleep(200);
    const pinInvokes =
      (await ipcCount(page, "set_mini_player_on_top")) - pinBefore;
    check(
      "keep-on-top starts pressed and toggles off with a native call",
      pinStart === "true" && unpinned && pinSent && pinInvokes === 1,
      {
        pinStart,
        pinInvokes,
        recorder: await page.evaluate(
          `return Boolean(window.__ARLET_E2E_TAURI_EVENTS__);`,
        ),
      },
    );
    await clickSelector(page, ".mini-player [data-mini-pin]");
    await waitFor(page, `${MINI_PIN_PRESSED} === "true"`);

    // Expand button returns to the normal shell at the starting size.
    const expandMark = await snapshot(page);
    await clickSelector(page, "[data-mini-expand]");
    const expanded = await waitFor(page, `Boolean(${SHELL}) && !${MINI}`);
    const expandedSize = await waitForSizeNear(page, start);
    const restored = await windowSize(page);
    await settleSwitch(expandMark);
    check(
      "the expand button returns to the normal shell and starting size",
      expanded && expandedSize,
      { start, restored },
    );
    check(
      "leaving the mini player focuses the play button",
      await waitFor(
        page,
        `document.activeElement?.matches(".player-bar .play-button")`,
      ),
    );
    await page.evaluate(`document.activeElement?.blur(); return true;`);

    // Ctrl+Shift+M enters, Escape exits.
    const keyEnterMark = await snapshot(page);
    await press(page, KEY.m, CTRL_SHIFT);
    const enteredByKey = await waitFor(page, `Boolean(${MINI}) && !${SHELL}`);
    await settleSwitch(keyEnterMark);
    const escapeMark = await snapshot(page);
    await press(page, KEY.escape);
    const exitedByEscape = await waitFor(page, `Boolean(${SHELL}) && !${MINI}`);
    await settleSwitch(escapeMark);
    check(
      "Ctrl+Shift+M enters the mini player and Escape exits it",
      enteredByKey && exitedByEscape,
    );

    // Ctrl+Shift+M twice returns to the normal shell.
    const reEnterMark = await snapshot(page);
    await press(page, KEY.m, CTRL_SHIFT);
    const reEntered = await waitFor(page, `Boolean(${MINI})`);
    await settleSwitch(reEnterMark);
    const reExitMark = await snapshot(page);
    await press(page, KEY.m, CTRL_SHIFT);
    const reExited = await waitFor(page, `Boolean(${SHELL}) && !${MINI}`);
    const toggledBack = await waitForSizeNear(page, start);
    await settleSwitch(reExitMark);
    check(
      "Ctrl+Shift+M twice returns to the normal shell and starting size",
      reEntered && reExited && toggledBack,
      { start, final: await windowSize(page) },
    );

    // Entering from full screen leaves it; leaving the mini player returns to it.
    await press(page, KEY.f11);
    const fullBefore = await waitFor(page, FULLSCREEN, 4000);
    const fullEnterMark = await snapshot(page);
    await press(page, KEY.m, CTRL_SHIFT);
    const fullMini = await waitFor(
      page,
      `Boolean(${MINI}) && !(${FULLSCREEN}) && window.innerWidth <= 400`,
      RESIZE_TIMEOUT_MS,
    );
    await settleSwitch(fullEnterMark);
    const fullExitMark = await snapshot(page);
    await press(page, KEY.m, CTRL_SHIFT);
    const fullAgain = await waitFor(
      page,
      `Boolean(${SHELL}) && !${MINI} && ${FULLSCREEN}`,
      4000,
    );
    await settleSwitch(fullExitMark);
    await press(page, KEY.f11);
    const fullLeft = await waitFor(page, `!(${FULLSCREEN})`, 4000);
    const fullRestored = fullLeft && (await waitForSizeNear(page, start));
    check(
      "from full screen, the mini player leaves full screen and returns to it",
      fullBefore && fullMini && fullAgain && fullRestored,
      {
        fullBefore,
        fullMini,
        fullAgain,
        fullRestored,
        final: await windowSize(page),
      },
    );

    check(
      "switching layouts never pauses playback",
      switchTransitions.every((item) => item.type !== "pause") &&
        (await page.evaluate(`return ${PLAYING};`)),
      { transitions: switchTransitions },
    );

    // A monitor disconnected in mini mode: the normal window was on it, and
    // Windows moved the mini window onto a monitor still connected. Moving
    // the normal window past every monitor stands in for the missing one.
    const home = nativeWindow(appPid);
    const primary = home.monitors?.find((monitor) => monitor.primary);
    if (home.found && primary) {
      try {
        const right = Math.max(
          ...home.monitors.map((monitor) => monitor.x + monitor.width),
        );
        const gone = nativeWindow(appPid, { x: right + 4000, y: home.rect.y });
        await clickSelector(page, "[data-mini-player-toggle]");
        const goneMini = await waitFor(
          page,
          `Boolean(${MINI}) && !${SHELL} && window.innerWidth <= 400`,
          RESIZE_TIMEOUT_MS,
        );
        nativeWindow(appPid, { x: primary.x + 100, y: primary.y + 100 });
        await clickSelector(page, "[data-mini-expand]");
        const goneExpanded = await waitFor(
          page,
          `Boolean(${SHELL}) && !${MINI} && window.innerWidth > 400`,
          RESIZE_TIMEOUT_MS,
        );
        await sleep(300);
        const rescued = nativeWindow(appPid);
        const expected = {
          width: Math.min(gone.rect?.width ?? 0, primary.width),
          height: Math.min(gone.rect?.height ?? 0, primary.height),
        };
        check(
          "leaving the mini player after its monitor is gone opens on a monitor in use",
          goneMini &&
            goneExpanded &&
            rescued.found &&
            insideArea(rescued.rect, primary) &&
            Math.abs(rescued.rect.width - expected.width) <=
              SIZE_TOLERANCE_PX &&
            Math.abs(rescued.rect.height - expected.height) <=
              SIZE_TOLERANCE_PX,
          { home, gone, rescued, expected, goneMini, goneExpanded },
        );
      } finally {
        await leaveMiniIfActive(page);
        nativeWindow(appPid, { x: home.rect.x, y: home.rect.y });
      }
    } else {
      check(
        "leaving the mini player after its monitor is gone opens on a monitor in use",
        false,
        { appPid, home },
      );
    }

    // The same missing monitor, left by renderer recovery instead of the
    // button. The recovery check below does the crash.
    const crashHome = nativeWindow(appPid);
    const crashPrimary = crashHome.monitors?.find((monitor) => monitor.primary);

    // Runs last: a renderer recovery reload resets the frontend mini flag,
    // playback, and the IPC recorder. Enter mini here so the crash happens in
    // native mini mode, and measure the size to restore against at this point.
    const recoveryStart = await windowSize(page);
    if (crashHome.found && crashPrimary) {
      const right = Math.max(
        ...crashHome.monitors.map((monitor) => monitor.x + monitor.width),
      );
      nativeWindow(appPid, { x: right + 4000, y: crashHome.rect.y });
    }
    await clickSelector(page, "[data-mini-player-toggle]");
    const recoveryMini = await waitFor(
      page,
      `Boolean(${MINI}) && !${SHELL} && window.innerWidth <= 400 && window.innerHeight <= 200`,
      RESIZE_TIMEOUT_MS,
    );
    if (crashHome.found && crashPrimary) {
      nativeWindow(appPid, {
        x: crashPrimary.x + 100,
        y: crashPrimary.y + 100,
      });
    }
    void page.send("Page.crash").catch(() => undefined);
    const recoveredShell = await waitForRecoveredShell(page);
    const recoveredNearStart =
      recoveredShell && (await waitForSizeNear(page, recoveryStart));
    const recoveredSize = recoveredShell ? await windowSize(page) : null;
    check(
      "a renderer crash restores the normal shell and window geometry",
      recoveryMini &&
        recoveredShell &&
        recoveredNearStart &&
        recoveredSize.width >= 500 &&
        recoveredSize.height >= 480,
      {
        recoveryMini,
        recoveredShell,
        recoveredNearStart,
        start: recoveryStart,
        recoveredSize,
      },
    );
    const crashRescued = recoveredShell ? nativeWindow(appPid) : null;
    check(
      "a renderer crash after the monitor is gone opens on a monitor in use",
      Boolean(crashPrimary) &&
        recoveryMini &&
        crashRescued?.found === true &&
        insideArea(crashRescued.rect, crashPrimary),
      { crashHome, crashRescued },
    );
    if (crashHome.found) {
      nativeWindow(appPid, { x: crashHome.rect.x, y: crashHome.rect.y });
    }
    if (!recoveredShell) return;

    await clickSelector(page, "[data-mini-player-toggle]");
    const miniWorksAfterRecovery = await waitFor(
      page,
      `Boolean(${MINI}) && !${SHELL} && window.innerWidth <= 400`,
      RESIZE_TIMEOUT_MS,
    );
    await clickSelector(page, "[data-mini-expand]");
    const expandedAfterRecovery = await waitFor(
      page,
      `Boolean(${SHELL}) && !${MINI}`,
      RESIZE_TIMEOUT_MS,
    );
    const restoredAfterRecovery =
      expandedAfterRecovery && (await waitForSizeNear(page, recoveryStart));
    check(
      "the mini player can be toggled again after renderer recovery",
      miniWorksAfterRecovery && restoredAfterRecovery,
      {
        miniWorksAfterRecovery,
        expandedAfterRecovery,
        restoredAfterRecovery,
        final: await windowSize(page),
      },
    );
  } finally {
    await dismissToasts(page);
    await leaveMiniIfActive(page);
    if (await page.evaluate(`return ${FULLSCREEN};`)) {
      await press(page, KEY.f11);
      await waitFor(page, `!(${FULLSCREEN})`, 4000);
    }
    // Leave playback paused and the window normal, as the other scenarios do.
    if (await page.evaluate(`return ${PLAYING};`)) {
      await clickSelector(page, ".play-button");
      await waitFor(page, PAUSED);
    }
    await fixtureCall(page, "reset");
    await page.evaluate(`location.hash = "#/home"; return true;`);
  }

  const endedNormal = await page.evaluate(
    `return Boolean(${SHELL}) && !${MINI} && ${PAUSED};`,
  );
  // A null start means the scenario never reached its starting size, so the
  // geometry half fails visibly instead of throwing.
  const endedAtStart = start ? await waitForSizeNear(page, start) : false;
  check(
    "mini player scenario ends in the normal shell, paused",
    endedNormal && endedAtStart,
    { endedNormal, start, final: await windowSize(page) },
  );
}
