#!/usr/bin/env node

/*
 * Native window, tray and title bar. Failure modes: the window material is
 * cleared and applied again when the page loads; a minimized or hidden window
 * keeps animating, or loses the queue position; WebView2 is not resized after
 * a restore or a display change; full screen is left maximized or restored
 * under itself; the mini player lands off screen, can be maximized by Snap, or
 * stays small after a reload; a tray double-click hides what it showed; a
 * click hides a covered window; Arlet comes back from the tray off screen; a
 * saved window on a missing monitor loses its size; a first launch is not
 * centred; taskkill leaves a process that blocks every later launch.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fixtureCall, sleep, waitFor } from "./e2e-helpers.js";
import { insideArea, nativeWindow } from "./e2e-mini-player.js";

const ALBUM_ID = "album-1";
const F11 = { key: "F11", code: "F11", windowsVirtualKeyCode: 122 };
// ShowWindow commands that neither activate the window nor tell tao.
const SW_SHOWMINNOACTIVE = 7;
const SW_SHOWNOACTIVATE = 4;
const WM_CLOSE = 0x10;
const WM_DISPLAYCHANGE = 0x7e;
const WS_MAXIMIZEBOX = 0x10000;
const CLICK = [0x201, 0x202];
const DOUBLE_CLICK = [0x201, 0x202, 0x203, 0x202];
const NUDGED = "WebView2 rasterization scale nudged";
const MATERIAL = "Window material applied:";

const SHELL = `document.querySelector(".app-shell")`;
const MINI = `document.querySelector(".mini-player")`;
const HIDDEN = `document.documentElement.hasAttribute("data-window-hidden")`;
const MAXIMIZE_BUTTON = `document.querySelector(".window-controls .window-control:nth-child(2)")`;

const NATIVE = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class ArletE2eNative {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hwnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hwnd, int index);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hwnd, uint command);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateWindowEx(uint exStyle, string className, string title, uint style, int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr hwnd);
  public static string ClassOf(IntPtr hwnd) {
    var name = new StringBuilder(128);
    GetClassName(hwnd, name, name.Capacity);
    return name.ToString();
  }
  public static IntPtr[] TopLevel(uint processId) {
    var found = new List<IntPtr>();
    EnumWindows((hwnd, lParam) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner == processId) found.Add(hwnd);
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
  // The main window, also while it is hidden in the tray.
  public static IntPtr FindMain(uint processId) {
    foreach (var hwnd in TopLevel(processId)) {
      var title = new StringBuilder(64);
      GetWindowText(hwnd, title, title.Capacity);
      if (title.ToString() == "Arlet" && ClassOf(hwnd) != "tray_icon_app") return hwnd;
    }
    return IntPtr.Zero;
  }
  public static IntPtr Tray(uint processId) {
    foreach (var hwnd in TopLevel(processId)) if (ClassOf(hwnd) == "tray_icon_app") return hwnd;
    return IntPtr.Zero;
  }
  public static IntPtr Child(IntPtr parent, string className) {
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(parent, (hwnd, lParam) => {
      if (ClassOf(hwnd) != className) return true;
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
"@
[void][ArletE2eNative]::SetThreadDpiAwarenessContext([IntPtr]-4)
`;

/** Runs `body` with the process's main window in `$main`; it prints JSON. */
function native(pid, body) {
  if (!Number.isInteger(pid) || pid <= 0) return { error: "no process" };
  const script = `${NATIVE}
$main = [ArletE2eNative]::FindMain(${pid})
${body}`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 },
  );
  try {
    return JSON.parse(result.stdout.trim());
  } catch {
    return {
      error: result.error?.message ?? result.stderr?.trim() ?? result.stdout,
    };
  }
}

const windowState = (pid) =>
  native(
    pid,
    `@{ found = $main -ne [IntPtr]::Zero; visible = [ArletE2eNative]::IsWindowVisible($main); style = [int64][ArletE2eNative]::GetWindowLongPtr($main, -16) } | ConvertTo-Json -Compress`,
  );

const showWindow = (pid, command) =>
  native(
    pid,
    `[void][ArletE2eNative]::ShowWindow($main, ${command}); '{"sent":true}'`,
  );

const sendDisplayChange = (pid) =>
  native(
    pid,
    `[void][ArletE2eNative]::SendMessage($main, ${WM_DISPLAYCHANGE}, [IntPtr]32, [IntPtr]0x04380780); '{"sent":true}'`,
  );

/** Presses and releases the invisible Snap button over Maximize. */
const clickSnapOverlay = (pid) =>
  native(
    pid,
    `$overlay = [ArletE2eNative]::Child($main, "ArletSnapMaximizeOverlay")
if ($overlay -ne [IntPtr]::Zero) {
  [void][ArletE2eNative]::SendMessage($overlay, 0x201, [IntPtr]1, [IntPtr]0)
  [void][ArletE2eNative]::SendMessage($overlay, 0x202, [IntPtr]0, [IntPtr]0)
}
@{ sent = $overlay -ne [IntPtr]::Zero } | ConvertTo-Json -Compress`,
  );

const trayPosts = (messages) =>
  `$tray = [ArletE2eNative]::Tray($processId)
foreach ($message in @(${messages.join(",")})) { [void][ArletE2eNative]::PostMessage($tray, 6002, [IntPtr]0, [IntPtr]$message) }`;

/** Posts the tray icon's own callback messages, as Explorer does. */
const clickTray = (pid, messages) =>
  native(
    pid,
    `$processId = ${pid}
${trayPosts(messages)}
@{ sent = $tray -ne [IntPtr]::Zero } | ConvertTo-Json -Compress`,
  );

/**
 * Puts a window of another process directly over Arlet, clicks the tray icon,
 * and reports whether Arlet is still on screen. Nothing else is covered.
 */
const clickTrayWhileCovered = (pid) =>
  native(
    pid,
    `$processId = ${pid}
$frame = New-Object ArletE2eNative+RECT
[void][ArletE2eNative]::GetWindowRect($main, [ref]$frame)
$above = [ArletE2eNative]::GetWindow($main, 3)
if ($above -ne [IntPtr]::Zero -and ([int64][ArletE2eNative]::GetWindowLongPtr($above, -20) -band 8)) { $above = [IntPtr]::Zero }
$cover = [ArletE2eNative]::CreateWindowEx(0x08000000, "STATIC", "arlet-e2e-cover", 0x90000004L, $frame.Left, $frame.Top, $frame.Right - $frame.Left, $frame.Bottom - $frame.Top, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero)
try {
  [void][ArletE2eNative]::SetWindowPos($cover, $above, 0, 0, 0, 0, 0x13)
  ${trayPosts(CLICK)}
  Start-Sleep -Milliseconds 1500
  @{ covered = $cover -ne [IntPtr]::Zero; visible = [ArletE2eNative]::IsWindowVisible($main) } | ConvertTo-Json -Compress
} finally {
  [void][ArletE2eNative]::DestroyWindow($cover)
}`,
  );

/** What `taskkill` without /F does: WM_CLOSE to every top-level window. */
const closeEveryWindow = (pid) =>
  native(
    pid,
    `$all = [ArletE2eNative]::TopLevel(${pid})
foreach ($hwnd in $all) { [void][ArletE2eNative]::PostMessage($hwnd, ${WM_CLOSE}, [IntPtr]0, [IntPtr]0) }
@{ windows = $all.Count } | ConvertTo-Json -Compress`,
  );

const invoke = (page, command, args = {}) =>
  page.evaluate(`
    try {
      return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)}) };
    } catch (error) {
      return { ok: false, error: String(error) };
    }`);

const main = (page, command, args = {}) =>
  invoke(page, `plugin:window|${command}`, { label: "main", ...args });

async function until(condition, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await sleep(150);
  }
  return Boolean(await condition());
}

const waitShown = (pid, visible) =>
  until(() => windowState(pid).visible === visible);

const waitWindow = (page, command, value) =>
  until(async () => (await main(page, command)).value === value, 5000);

const waitShell = (page) =>
  waitFor(page, `window.__ARLET_E2E_MUSIC__ && ${SHELL}`, 30_000);

async function reload(page) {
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  return waitShell(page);
}

async function pressF11(page) {
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...F11 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...F11 });
}

const clickNode = (page, expression) =>
  page.evaluate(`
    const node = ${expression};
    node?.click();
    return Boolean(node);`);

/** Out of full screen and not maximized, whatever a failed check left. */
async function ensureNormal(page) {
  if ((await main(page, "is_fullscreen")).value) {
    await main(page, "set_fullscreen", { value: false });
    await waitWindow(page, "is_fullscreen", false);
  }
  if ((await main(page, "is_maximized")).value) {
    await main(page, "toggle_maximize");
    await waitWindow(page, "is_maximized", false);
  }
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
};

/** The queue position as `load_playback_session` reads it. */
function savedPosition(dataDir) {
  try {
    const list = JSON.parse(
      readText(path.join(dataDir, "playback-session.json")),
    );
    let place = null;
    try {
      place = JSON.parse(
        readText(path.join(dataDir, "playback-position.json")),
      );
    } catch {
      // Missing or damaged, so the list's own position counts.
    }
    const current = place?.savedAt === list.savedAt ? place : list;
    return Number(current.positionSeconds);
  } catch {
    return null;
  }
}

async function checkOutOfSight(page, check, { appPid, dataDir, logFile }) {
  const nudges = () => readText(logFile).split(NUDGED).length - 1;
  const look = () =>
    page.evaluate(`
      return {
        hidden: ${HIDDEN},
        animations: getComputedStyle(${SHELL} ?? document.body).animationPlayState,
        visibility: document.visibilityState,
      };`);

  await page.evaluate(`location.hash = "#/album/${ALBUM_ID}"; return true;`);
  await waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
  );
  await page.evaluate(`
    [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === "Play")?.click();
    return true;`);
  const playing = await waitFor(
    page,
    `document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
  );
  // Past the debounced save, and then inside the 30-second position throttle.
  await sleep(2500);
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.emitPlaybackTime(100);
    window.__ARLET_E2E_MUSIC__.emitPlaybackTime(123);
    return true;`);
  await sleep(300);

  const before = await look();
  const nudgesBefore = nudges();
  showWindow(appPid, SW_SHOWMINNOACTIVE);
  const marked = await waitFor(page, HIDDEN, 5000);
  const minimized = await look();
  check(
    "a minimized window is marked hidden and its animations pause",
    before.hidden === false &&
      before.animations === "running" &&
      marked &&
      minimized.animations === "paused",
    { before, minimized },
  );
  const saved = await until(
    () => Math.abs(savedPosition(dataDir) - 123) < 1,
    5000,
  );
  check("minimizing saves the queue's latest position", playing && saved, {
    playing,
    position: savedPosition(dataDir),
  });

  const reloaded = await reload(page);
  const reloadedMarked = await waitFor(page, HIDDEN, 5000);
  check(
    "a page loaded while minimized knows the window is out of sight",
    reloaded && reloadedMarked,
    { reloaded, reloadedMarked },
  );

  showWindow(appPid, SW_SHOWNOACTIVATE);
  const unmarked = await waitFor(page, `!${HIDDEN}`, 5000);
  const restored = await look();
  check(
    "a restored window animates again",
    marked && unmarked && restored.animations === "running",
    { restored },
  );
  const nudged = await until(() => nudges() > nudgesBefore, 5000);
  check("a restore from minimized nudges WebView2's scale", nudged, {
    before: nudgesBefore,
    after: nudges(),
  });
  const afterRestore = nudges();
  sendDisplayChange(appPid);
  const displayNudged = await until(() => nudges() > afterRestore, 5000);
  check("a display change nudges WebView2's scale", displayNudged, {
    before: afterRestore,
    after: nudges(),
  });
}

async function checkFullscreen(page, check, { appPid }) {
  const enter = async () => {
    await pressF11(page);
    return waitWindow(page, "is_fullscreen", true);
  };
  const left = () => waitWindow(page, "is_fullscreen", false);
  const read = async () => ({
    fullscreen: (await main(page, "is_fullscreen")).value,
    maximized: (await main(page, "is_maximized")).value,
  });
  try {
    await ensureNormal(page);
    let entered = await enter();
    await sleep(500);
    const spacer = await page.evaluate(`
      const rect = document.querySelector(".titlebar-spacer").getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };`);
    for (const clickCount of [1, 2]) {
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", {
          type,
          ...spacer,
          button: "left",
          clickCount,
        });
      }
    }
    const doubleLeft = await left();
    check(
      "double-clicking the title bar in full screen leaves full screen",
      entered && doubleLeft,
      await read(),
    );
    await ensureNormal(page);

    await clickNode(page, MAXIMIZE_BUTTON);
    const maximized = await waitWindow(page, "is_maximized", true);
    entered = await enter();
    await clickNode(page, MAXIMIZE_BUTTON);
    const buttonLeft = await left();
    await sleep(300);
    const afterButton = await read();
    check(
      "the maximize button in full screen returns to the maximized window",
      maximized && entered && buttonLeft && afterButton.maximized === true,
      { maximized, entered, ...afterButton },
    );
    await ensureNormal(page);

    entered = await enter();
    await sleep(500);
    const overlay = clickSnapOverlay(appPid);
    const overlayLeft = await left();
    await sleep(300);
    const afterOverlay = await read();
    check(
      "the Snap button in full screen leaves full screen",
      entered &&
        overlay.sent === true &&
        overlayLeft &&
        afterOverlay.maximized === false,
      { entered, overlay, ...afterOverlay },
    );
  } finally {
    await ensureNormal(page);
  }
}

async function enterMini(page) {
  await clickNode(page, `document.querySelector("[data-mini-player-toggle]")`);
  return waitFor(
    page,
    `${MINI} && !${SHELL} && window.innerWidth <= 400`,
    5000,
  );
}

async function leaveMini(page) {
  await clickNode(page, `document.querySelector("[data-mini-expand]")`);
  return waitFor(page, `${SHELL} && !${MINI} && window.innerWidth > 400`, 5000);
}

const maximizable = (pid) => Boolean(windowState(pid).style & WS_MAXIMIZEBOX);

async function checkMiniPlayer(page, check, { appPid }) {
  const home = nativeWindow(appPid);
  if (!home.found) {
    check("the mini player checks find the window", false, { appPid, home });
    return;
  }
  const leftmost = home.monitors.reduce((a, b) => (b.x < a.x ? b : a));
  try {
    nativeWindow(appPid, { x: leftmost.x - 500, y: leftmost.y + 100 });
    const entered = await enterMini(page);
    await sleep(500);
    const mini = nativeWindow(appPid);
    check(
      "a mini player opened from a window off the left edge stays on screen",
      entered && mini.found && insideArea(mini.rect, leftmost),
      { entered, mini, leftmost },
    );
    const inMini = maximizable(appPid);
    const exited = await leaveMini(page);
    const after = maximizable(appPid);
    check(
      "the mini player cannot be maximized, and the normal window can",
      entered && !inMini && exited && after,
      { inMini, after },
    );

    nativeWindow(appPid, { x: home.rect.x, y: home.rect.y });
    const start = await page.evaluate(`return window.innerWidth;`);
    const again = await enterMini(page);
    await page.evaluate(`location.reload(); return true;`);
    await sleep(1500);
    const shell = await waitShell(page);
    const sized = await waitFor(
      page,
      `Math.abs(window.innerWidth - ${start}) <= 40`,
      5000,
    );
    check(
      "a reload in the mini player returns to the normal window",
      again && shell && sized && maximizable(appPid),
      {
        again,
        shell,
        start,
        width: await page.evaluate(`return window.innerWidth;`),
      },
    );
    // A window left in mini mode is taken out through the native side.
    if (!sized) {
      await invoke(page, "set_mini_player", { enabled: false });
    }
  } finally {
    if (await page.evaluate(`return Boolean(${MINI});`)) await leaveMini(page);
    nativeWindow(appPid, { x: home.rect.x, y: home.rect.y });
  }
}

async function checkMaterial(page, check, { logFile }) {
  const lines = () => readText(logFile).split(MATERIAL).length - 1;
  const loaded = await invoke(page, "load_settings");
  const settings = loaded.ok ? JSON.parse(loaded.value) : {};
  const theme = settings.theme ?? "system";
  const saved = settings.windowEffect ?? "acrylic";
  // Another material with the same theme, so the page is told of no change.
  const other = saved === "solid" ? "mica" : "solid";
  const apply = async (preference) => {
    const result = await invoke(page, "set_window_fx", { preference, theme });
    await sleep(300);
    return { ok: result.ok, lines: lines() };
  };
  const start = lines();
  const changed = await apply(other);
  const repeated = await apply(other);
  const back = await apply(saved);
  const reloaded = await reload(page);
  await sleep(1500);
  const afterReload = lines();
  check(
    "a material is applied when it changes, and not again for a reload",
    changed.lines === start + 1 &&
      repeated.ok &&
      repeated.lines === changed.lines &&
      back.lines === repeated.lines + 1 &&
      reloaded &&
      afterReload === back.lines,
    { start, changed, repeated, back, afterReload, reloaded },
  );
}

/** A scenario: native window behaviour of the signed-in app. */
export async function runWindow({ page, check, appPid, dataDir, logDir }) {
  const context = { appPid, dataDir, logFile: path.join(logDir, "arlet.log") };
  await fixtureCall(page, "reset");
  try {
    for (const step of [
      checkOutOfSight,
      checkFullscreen,
      checkMiniPlayer,
      checkMaterial,
    ]) {
      try {
        await step(page, check, context);
      } catch (error) {
        check(`${step.name} completes`, false, String(error?.message ?? error));
      }
    }
  } finally {
    showWindow(appPid, SW_SHOWNOACTIVATE);
    await ensureNormal(page);
    await fixtureCall(page, "reset");
    await page.evaluate(`location.hash = "#/home"; return true;`);
  }
}

/**
 * Tray icon and hidden window checks. Needs the tray on and the window shown,
 * and leaves it so.
 */
export async function runTrayChecks({ page, check, appPid }) {
  const home = nativeWindow(appPid);
  if (!home.found) {
    check("the tray checks find the window", false, { appPid, home });
    return;
  }
  const right = Math.max(...home.monitors.map((area) => area.x + area.width));
  const offScreen = { x: right + 4000, y: home.rect.y };
  const close = () => void main(page, "close").catch(() => undefined);
  try {
    // Off every monitor, so no window can be over it.
    nativeWindow(appPid, offScreen);
    const sent = clickTray(appPid, CLICK);
    const hidden = await waitShown(appPid, false);
    check("a tray click hides a window nothing covers", hidden, sent);
    check(
      "a window in the tray is marked hidden in the page",
      await waitFor(page, HIDDEN, 5000),
      { hidden },
    );

    clickTray(appPid, CLICK);
    const shown = await waitShown(appPid, true);
    await sleep(500);
    const back = nativeWindow(appPid);
    check(
      "a window whose monitor is gone comes back from the tray on screen",
      shown &&
        back.found &&
        back.monitors.some((area) => insideArea(back.rect, area)),
      { shown, back },
    );
    check(
      "a window shown from the tray is no longer marked hidden",
      shown && (await waitFor(page, `!${HIDDEN}`, 5000)),
      { shown },
    );

    const covered = clickTrayWhileCovered(appPid);
    check(
      "a tray click brings a covered window forward instead of hiding it",
      covered.covered === true && covered.visible === true,
      covered,
    );
    if (!covered.visible) clickTray(appPid, CLICK);
    await waitShown(appPid, true);

    close();
    const closed = await waitShown(appPid, false);
    clickTray(appPid, DOUBLE_CLICK);
    await sleep(1500);
    const after = windowState(appPid);
    check(
      "double-clicking the tray icon ends with the window shown",
      closed && after.visible === true,
      { closed, after },
    );
  } finally {
    if (!windowState(appPid).visible) clickTray(appPid, CLICK);
    await waitShown(appPid, true);
    nativeWindow(appPid, { x: home.rect.x, y: home.rect.y });
  }
}

/**
 * Window placement at launch and closing from outside, each on a fresh app.
 * `launch` starts an isolated app, `secondLaunch` a second instance of it.
 */
export async function runWindowRelaunchChecks({
  check,
  launch,
  waitForShell,
  secondLaunch,
  processAlive,
  dataDir,
  defaultSettings,
}) {
  const settingsFile = path.join(dataDir, "settings.json");
  const stateFile = path.join(dataDir, "window-state.json");
  const writeSettings = (patch) => {
    fs.rmSync(`${settingsFile}.bak`, { force: true });
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({ ...defaultSettings, ...patch }),
    );
  };
  const withApp = async (patch, body) => {
    writeSettings(patch);
    const app = await launch();
    try {
      await waitForShell(app.page);
      await sleep(500);
      await body(app);
    } finally {
      await app.stop();
    }
  };

  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      x: 100_000,
      y: 100,
      width: 1200,
      height: 760,
      maximized: true,
    }),
  );
  await withApp({ trayIcon: true }, async (app) => {
    const maximized = await waitWindow(app.page, "is_maximized", true);
    await main(app.page, "toggle_maximize");
    await waitWindow(app.page, "is_maximized", false);
    await sleep(500);
    const normal = nativeWindow(app.pid);
    const primary = normal.monitors?.find((area) => area.primary);
    check(
      "a window saved on a missing monitor keeps its size and stays maximized",
      maximized &&
        Boolean(primary) &&
        insideArea(normal.rect, primary) &&
        Math.abs(normal.rect.width - Math.min(1200, primary.width)) <= 40 &&
        Math.abs(normal.rect.height - Math.min(760, primary.height)) <= 40,
      { maximized, normal },
    );
  });

  fs.rmSync(stateFile, { force: true });
  await withApp({ trayIcon: true }, async (app) => {
    const first = nativeWindow(app.pid);
    const area = first.monitors?.find((monitor) => monitor.primary);
    const middle = (box) => ({
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
    });
    check(
      "a first launch opens centred inside the work area",
      first.found &&
        Boolean(area) &&
        insideArea(first.rect, area) &&
        Math.abs(middle(first.rect).x - middle(area).x) <= 40 &&
        Math.abs(middle(first.rect).y - middle(area).y) <= 40,
      { first },
    );
  });

  await withApp({ trayIcon: false }, async (app) => {
    const sent = closeEveryWindow(app.pid);
    const exited = await until(() => !processAlive(app.pid), 15_000);
    check("closing every window, as taskkill does, ends Arlet", exited, {
      sent,
      exited,
    });
  });

  await withApp({ trayIcon: true }, async (app) => {
    const sent = closeEveryWindow(app.pid);
    const hidden = await waitShown(app.pid, false);
    await sleep(500);
    const handedOver = await secondLaunch();
    const shown = await waitShown(app.pid, true);
    check(
      "with the tray on, after taskkill a second launch still shows Arlet",
      hidden && processAlive(app.pid) && handedOver && shown,
      { sent, hidden, handedOver, shown },
    );
  });
}
