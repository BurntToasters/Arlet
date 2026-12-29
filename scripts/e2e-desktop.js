/* Desktop controls: sleep timer, system-media routing, and autoplay. Failure
 * modes live in docs/TESTING.md ("Desktop controls"). Native SMTC and tray
 * items cannot be driven from DevTools, so the system-media checks inject the
 * same Tauri events the Rust side emits, through the listeners the app has
 * registered. The tray and the SMTC flyout are release-only evidence. */

import { spawnSync } from "node:child_process";
import {
  sleep,
  waitFor as pollFor,
  leaveNoParkedQueue,
} from "./e2e-helpers.js";

const FIFTEEN_MINUTES_MS = 15 * 60_000;
// The 15-minute timer is shortened only while the scenario runs, so the
// fire path is exercised without waiting a quarter of an hour.
const FAST_TIMER_MS = 1500;

/**
 * Injected before the app loads. Records the Tauri listen registrations
 * (event name and handler id) from the IPC request, so the scenario can emit
 * events to the same callbacks Rust would reach. Tauri's `invoke` is not
 * writable, so the transport is observed instead: the custom-protocol fetch,
 * or the WebView2 postMessage fallback.
 */
export function recordTauriEvents() {
  if (window.__ARLET_E2E_TAURI_EVENTS__) return;
  const handlers = new Map();
  const seen = [];
  // Totals per command; `seen` keeps only the latest 50 for debugging.
  const counts = new Map();
  let mediaSession;
  const record = (command, args) => {
    seen.push(command);
    counts.set(command, (counts.get(command) ?? 0) + 1);
    if (seen.length > 50) seen.shift();
    if (command === "update_windows_media_session") {
      mediaSession = args?.payload;
    }
    if (
      command === "plugin:event|listen" &&
      typeof args?.event === "string" &&
      typeof args.handler === "number"
    ) {
      handlers.set(args.event, [
        ...(handlers.get(args.event) ?? []),
        args.handler,
      ]);
    }
  };
  const parse = (body) => {
    try {
      return typeof body === "string" ? JSON.parse(body) : undefined;
    } catch {
      return undefined;
    }
  };
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    try {
      const url = new URL(String(input?.url ?? input));
      if (url.hostname === "ipc.localhost") {
        record(decodeURIComponent(url.pathname.slice(1)), parse(init?.body));
      }
    } catch {
      // Recording must never break the app's own IPC.
    }
    return nativeFetch(input, init);
  };
  const webview = window.chrome?.webview;
  if (webview && typeof webview.postMessage === "function") {
    const nativePost = webview.postMessage.bind(webview);
    try {
      webview.postMessage = (message) => {
        try {
          const parsed = parse(message);
          if (parsed?.cmd) record(parsed.cmd, parsed.payload);
        } catch {
          // Recording must never break the app's own IPC.
        }
        return nativePost(message);
      };
    } catch {
      // A read-only postMessage leaves only the fetch path recorded.
    }
  }
  window.__ARLET_E2E_TAURI_EVENTS__ = {
    emit(event, payload) {
      const ids = handlers.get(event) ?? [];
      for (const id of ids) {
        window.__TAURI_INTERNALS__.runCallback(id, { event, id: 0, payload });
      }
      return ids.length;
    },
    debug() {
      return { events: [...handlers.keys()], commands: [...seen] };
    },
    /** How many times the page sent a command since it loaded. */
    count(command) {
      return counts.get(command) ?? 0;
    },
    /** The last payload sent to the Windows media session. */
    mediaSession() {
      return mediaSession;
    },
  };
}

export const desktopEventRecorderSource = `(${recordTauriEvents.toString()})();`;

const waitFor = (page, expression, timeoutMs = 5000) =>
  pollFor(page, expression, timeoutMs);

const transitionTypes = (page) =>
  page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot().transitions.map((t) => t.type);",
  );

async function pauseCount(page) {
  return (await transitionTypes(page)).filter((type) => type === "pause")
    .length;
}

async function startPlayback(page, songs) {
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    await music.setQueue({ songs: ${JSON.stringify(songs)} });
    const wait = Math.max(0, (window.__ARLET_E2E_LAST_RAW_PLAY__ ?? -Infinity) + 300 - Date.now());
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    window.__ARLET_E2E_LAST_RAW_PLAY__ = Date.now();
    await music.play();
    return true;`);
  return waitFor(
    page,
    "window.MusicKit.getInstance().playbackState === window.MusicKit.PlaybackStates.playing",
  );
}

async function resumePlayback(page) {
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    const wait = Math.max(0, (window.__ARLET_E2E_LAST_RAW_PLAY__ ?? -Infinity) + 300 - Date.now());
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    window.__ARLET_E2E_LAST_RAW_PLAY__ = Date.now();
    await music.play();
    return true;`);
  return waitFor(
    page,
    "window.MusicKit.getInstance().playbackState === window.MusicKit.PlaybackStates.playing",
  );
}

/** Opens the sleep menu if needed and clicks the item with this label. */
async function chooseSleepOption(page, label) {
  await page.evaluate(`
    if (!document.querySelector('.sleep-timer-menu')) {
      document.querySelector('.sleep-timer-button')?.click();
    }
    return true;`);
  const menuShown = await waitFor(
    page,
    "document.querySelector('.sleep-timer-menu')",
  );
  const clicked = await page.evaluate(`
    const item = [...document.querySelectorAll('.sleep-timer-menu [role=menuitemradio]')]
      .find((node) => node.textContent.trim() === ${JSON.stringify(label)});
    item?.click();
    return Boolean(item);`);
  return menuShown && clicked;
}

const sleepLabelShown = (page, text) =>
  waitFor(
    page,
    `[...document.querySelectorAll('.sleep-timer-label')].some((node) => node.textContent.trim() === ${JSON.stringify(text)})`,
    2000,
  );

const sleepLabelCleared = (page) =>
  waitFor(page, "!document.querySelector('.sleep-timer-label')", 3000);

async function openSettings(page) {
  await page.evaluate(
    "document.querySelector('button[aria-label=Settings]')?.click(); return true;",
  );
  return waitFor(page, "document.querySelector('.settings-layout')", 5000);
}

const labelExists = (text) =>
  `[...document.querySelectorAll('label')].some((node) => node.textContent.includes(${JSON.stringify(text)}))`;

function clickToggle(text) {
  return `
    const input = [...document.querySelectorAll('label')]
      .find((node) => node.textContent.includes(${JSON.stringify(text)}))
      ?.querySelector('input[type=checkbox]');
    input?.click();
    return Boolean(input);`;
}

const savedSettings = (page) =>
  page.evaluate(
    'return JSON.parse(await window.__TAURI_INTERNALS__.invoke("load_settings"));',
  );

/** Saves are asynchronous; poll the file until the key reads as expected. */
async function waitForSetting(page, key, value, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await savedSettings(page))[key] === value) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

const LAUNCH_LABEL = "Launch Arlet when Windows starts";
// Set by e2e-app.js (ARLET_E2E_RUN_KEY); the real Run key is only compared.
const E2E_RUN_KEY = "HKCU\\Software\\ArletE2E\\Run";
const REAL_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const LAUNCH_DATA_RE = /"[^"]+\\arlet\.exe" --autostart/iu;

/** `reg query` exits 1 when the value is absent; that reads as not present. */
function readRunValue(key) {
  const out = spawnSync("reg", ["query", key, "/v", "Arlet"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (out.error || out.status !== 0) return { present: false, data: "" };
  return { present: true, data: out.stdout };
}

async function waitForRunValue(key, present, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let value = readRunValue(key);
  while (value.present !== present && Date.now() < deadline) {
    await sleep(250);
    value = readRunValue(key);
  }
  return value;
}

/** Emits a system-media event the way the Rust side does. */
const emitNative = (page, event, payload) =>
  page.evaluate(
    `return window.__ARLET_E2E_TAURI_EVENTS__.emit(${JSON.stringify(event)}, ${JSON.stringify(payload)}) > 0;`,
  );

const THEME_SELECT =
  '.settings-section[aria-labelledby="appearance-heading"] select';
const EXPLICIT_SELECT = 'select[aria-label="Explicit content"]';
const QUALITY_SELECT = 'select[aria-label="Audio quality"]';
const PERSONALIZE_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize";
const SAVE_REFUSED = "E2E settings save refused";

/** Windows' own app theme; a missing value means light. */
function windowsUsesDarkApps() {
  const out = spawnSync(
    "reg",
    ["query", PERSONALIZE_KEY, "/v", "AppsUseLightTheme"],
    { encoding: "utf8", windowsHide: true },
  );
  return out.status === 0 && /REG_DWORD\s+0x0\b/u.test(out.stdout);
}

const schemeIs = (dark) =>
  `window.matchMedia("(prefers-color-scheme: dark)").matches === ${dark}`;

const selectValue = (selector) =>
  `document.querySelector(${JSON.stringify(selector)})?.value`;

/** Picks a settings option the way a user would. */
const chooseSetting = (page, selector, value) =>
  page.evaluate(`
    const select = document.querySelector(${JSON.stringify(selector)});
    if (!select) return false;
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event("change", { bubbles: true }));
    return true;`);

const toggleChecked = (text) =>
  `[...document.querySelectorAll('label')].find((node) => node.textContent.includes(${JSON.stringify(text)}))?.querySelector('input[type=checkbox]')?.checked`;

const toastIncludes = (text) =>
  `[...document.querySelectorAll('.action-toast-message')].some((node) => node.textContent.includes(${JSON.stringify(text)}))`;

const dismissToasts = (page) =>
  page.evaluate(`
    for (const button of document.querySelectorAll('.action-toast button[aria-label="Dismiss"]')) button.click();
    return true;`);

/**
 * While on, every save_settings call is refused the way the native command
 * refuses one, so nothing reaches the file.
 */
const refuseSaves = (page, on) =>
  page.evaluate(`
    if (!${on}) {
      if (window.__ARLET_E2E_SAVE_FETCH__) window.fetch = window.__ARLET_E2E_SAVE_FETCH__;
      delete window.__ARLET_E2E_SAVE_FETCH__;
      return true;
    }
    const real = (window.__ARLET_E2E_SAVE_FETCH__ ??= window.fetch);
    window.fetch = (input, init) => {
      const url = String(input?.url ?? input);
      if (url.includes("ipc.localhost") && url.endsWith("/save_settings")) {
        return Promise.resolve(new Response(${JSON.stringify(SAVE_REFUSED)}, {
          headers: { "Content-Type": "text/plain", "Tauri-Response": "error" },
        }));
      }
      return real.call(window, input, init);
    };
    return true;`);

/** A real browser key press, sent through DevTools rather than the DOM. */
async function pressBrowserKey(page, key, code, keyCode, modifiers = 0) {
  const base = { key, code, windowsVirtualKeyCode: keyCode, modifiers };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
}

/* "Use system setting" failure modes: the theme chosen before it stays on the
 * window and the page; the page keeps its data-theme; the colour scheme comes
 * from Arlet's own last theme instead of Windows. Read from the registry,
 * with no media emulation. */
async function checkSystemTheme(page, check) {
  const systemDark = windowsUsesDarkApps();
  const original = (await savedSettings(page)).theme ?? "system";
  const results = {};
  try {
    for (const pinned of ["dark", "light"]) {
      await chooseSetting(page, THEME_SELECT, pinned);
      const applied = await waitFor(page, schemeIs(pinned === "dark"));
      await chooseSetting(page, THEME_SELECT, "system");
      const followed = await waitFor(
        page,
        `!document.documentElement.dataset.theme && ${schemeIs(systemDark)}`,
      );
      results[pinned] = { applied, followed };
    }
  } finally {
    await chooseSetting(page, THEME_SELECT, original);
  }
  check(
    "Use system setting follows the Windows theme again after Dark or Light",
    Object.values(results).every((item) => item.applied && item.followed),
    { systemDark, ...results },
  );
}

/* Rejected save failure modes: the control keeps the refused value; the
 * refused value takes effect anyway (theme, autoplay, audio quality); no error
 * is shown; a later save writes the refused value or fails too. */
async function checkRefusedSaves(page, check) {
  await chooseSetting(page, THEME_SELECT, "system");
  await waitForSetting(page, "theme", "system");
  const before = await savedSettings(page);
  const quality = before.audioQuality === "standard" ? "high" : "standard";
  const bitrate = await page.evaluate(
    "return window.MusicKit.getInstance().bitrate;",
  );
  const systemDark = windowsUsesDarkApps();
  // Each control must go back to what the saved file holds.
  const launch = before.launchAtStartup === true;
  const tray = before.trayIcon !== false;
  const autoplay = before.autoplay !== false;
  const singleKey = before.singleKeyShortcuts !== false;
  const results = {};
  const refused = async (name, change, restored) => {
    await dismissToasts(page);
    await change();
    const errorShown = await waitFor(page, toastIncludes(SAVE_REFUSED));
    const putBack = await waitFor(page, restored);
    results[name] = { errorShown, putBack };
  };
  try {
    await refuseSaves(page, true);
    await refused(
      "launchAtStartup",
      () => page.evaluate(clickToggle(LAUNCH_LABEL)),
      `${toggleChecked(LAUNCH_LABEL)} === ${launch}`,
    );
    await refused(
      "singleKeyShortcuts",
      () => page.evaluate(clickToggle("Single-key shortcuts")),
      `${toggleChecked("Single-key shortcuts")} === ${singleKey}`,
    );
    await refused(
      "trayIcon",
      () => page.evaluate(clickToggle("Show tray icon")),
      `${toggleChecked("Show tray icon")} === ${tray}`,
    );
    await refused(
      "theme",
      () => chooseSetting(page, THEME_SELECT, systemDark ? "light" : "dark"),
      `${selectValue(THEME_SELECT)} === "system" && !document.documentElement.dataset.theme && ${schemeIs(systemDark)}`,
    );
    await refused(
      "autoplay",
      () => page.evaluate(clickToggle("Autoplay")),
      `${toggleChecked("Autoplay")} === ${autoplay} && window.MusicKit.getInstance().autoplayEnabled === ${autoplay}`,
    );
    await refused(
      "audioQuality",
      () => chooseSetting(page, QUALITY_SELECT, quality),
      `${selectValue(QUALITY_SELECT)} === ${JSON.stringify(before.audioQuality ?? "high")} && window.MusicKit.getInstance().bitrate === ${JSON.stringify(bitrate)}`,
    );
  } finally {
    await refuseSaves(page, false);
    await dismissToasts(page);
  }
  const after = await savedSettings(page);
  check(
    "a refused settings save puts the previous value back and shows the error",
    Object.values(results).length === 6 &&
      Object.values(results).every((item) => item.errorShown && item.putBack) &&
      JSON.stringify(after) === JSON.stringify(before),
    { results, before, after },
  );
  await page.evaluate(clickToggle("Show tray icon"));
  const laterSaved = await waitForSetting(page, "trayIcon", !tray);
  await page.evaluate(clickToggle("Show tray icon"));
  const laterRestored = await waitForSetting(page, "trayIcon", tray);
  const later = await savedSettings(page);
  check(
    "a save after a refused one writes only the new change",
    laterSaved &&
      laterRestored &&
      later.launchAtStartup === before.launchAtStartup &&
      later.theme === before.theme &&
      later.autoplay === before.autoplay,
    { laterSaved, laterRestored, later },
  );
}

const settingsControl = (name) =>
  `[...document.querySelectorAll(".settings-layout label.settings-field")].find((node) => node.querySelector("span")?.textContent.trim() === ${JSON.stringify(name)})?.querySelector("input, select")`;

const settingsHelp = (name) =>
  `(document.getElementById(${settingsControl(name)}?.getAttribute("aria-describedby"))?.textContent.replace(/\\s+/g, " ").trim() ?? "")`;

/* Clean keeps Autoplay off. Failure modes: the switch shows on or can be used
 * under Clean; nothing says why; the saved choice is overwritten, or does not
 * come back with Auto. */
async function checkAutoplayUnderClean(page, check) {
  const input = settingsControl("Autoplay");
  const before = (await savedSettings(page)).autoplay !== false;
  let result = {};
  try {
    if (!before) {
      await page.evaluate(clickToggle("Autoplay"));
      await waitForSetting(page, "autoplay", true);
    }
    await chooseSetting(page, EXPLICIT_SELECT, "clean");
    const clean = await waitForSetting(page, "explicitContent", "clean");
    const off = await waitFor(
      page,
      `${input}?.checked === false && ${input}.disabled === true`,
    );
    const explained = await waitFor(
      page,
      `${settingsHelp("Autoplay")}.includes("Clean")`,
    );
    await page.evaluate(clickToggle("Autoplay"));
    const inert = await page.evaluate(`return ${input}?.checked === false;`);
    const kept = (await savedSettings(page)).autoplay;
    await chooseSetting(page, EXPLICIT_SELECT, "auto");
    const back = await waitFor(
      page,
      `${input}?.checked === true && ${input}.disabled === false && window.MusicKit.getInstance().autoplayEnabled === true`,
    );
    result = { clean, off, explained, inert, kept, back };
  } finally {
    await chooseSetting(page, EXPLICIT_SELECT, "auto");
    await waitForSetting(page, "explicitContent", "auto");
    if (((await savedSettings(page)).autoplay !== false) !== before) {
      await page.evaluate(clickToggle("Autoplay"));
      await waitForSetting(page, "autoplay", before);
    }
  }
  check(
    "Clean shows Autoplay off and disabled with a reason, and keeps the saved choice",
    result.clean &&
      result.off &&
      result.explained &&
      result.inert &&
      result.kept === true &&
      result.back,
    result,
  );
}

/* Settings help failure modes: a control has no name; it has no help, or its
 * description points at another control's; the help sits inside the label and
 * becomes part of the name; a text is said twice; the diagnostics report claims
 * that account data is removed. */
async function checkSettingsHelp(page, check) {
  const described = [
    "Release channel",
    "Resume where I left off",
    "Autoplay",
    "Audio quality",
    "Explicit content",
    "Show tray icon",
    "Launch Arlet when Windows starts",
    "Single-key shortcuts",
    "Debug mode",
  ];
  const result = await page.evaluate(`
    const layout = document.querySelector(".settings-layout");
    const text = (node) => node?.textContent.replace(/\\s+/g, " ").trim() ?? "";
    const controls = [...layout.querySelectorAll("input, select")].map((node) => {
      const help = document.getElementById(node.getAttribute("aria-describedby"));
      const item = node.closest(".settings-item, .settings-advanced-group");
      return {
        name: node.getAttribute("aria-label") ?? text(node.closest("label")?.querySelector("span")),
        help: text(help),
        beside: Boolean(help && item?.contains(help) && !node.closest("label")?.contains(help)),
      };
    });
    const texts = [...layout.querySelectorAll(".settings-field-help")].map(text);
    const report = [...layout.querySelectorAll("button")].find((node) => node.textContent.includes("Copy diagnostics report"));
    return {
      controls,
      repeated: texts.filter((value, index) => texts.indexOf(value) !== index),
      report: text(document.getElementById(report?.getAttribute("aria-describedby"))),
    };`);
  check(
    "each Settings control has a name and its own help beside it, said once",
    result.controls.every((control) => control.name) &&
      described.every((name) =>
        result.controls.some(
          (control) =>
            control.name === name && control.help && control.beside === true,
        ),
      ) &&
      result.repeated.length === 0,
    result,
  );
  check(
    "the diagnostics report text says tokens are removed, not account data",
    result.report.includes(
      "Tokens are removed. The report lists recent app events and errors.",
    ) && !/account data/iu.test(result.report),
    { report: result.report },
  );
}

/* Single-key switch failure modes: it is not saved; it does not show the saved
 * value; its help does not say that Ctrl+/ still opens the list. */
async function checkSingleKeySwitch(page, check) {
  const input = settingsControl("Single-key shortcuts");
  const before = (await savedSettings(page)).singleKeyShortcuts !== false;
  let result = {};
  try {
    const help = await page.evaluate(
      `return ${settingsHelp("Single-key shortcuts")};`,
    );
    await page.evaluate(clickToggle("Single-key shortcuts"));
    const saved = await waitForSetting(page, "singleKeyShortcuts", !before);
    const shown = await waitFor(page, `${input}?.checked === ${!before}`);
    result = { help, saved, shown };
  } finally {
    if (((await savedSettings(page)).singleKeyShortcuts !== false) !== before) {
      await page.evaluate(clickToggle("Single-key shortcuts"));
      await waitForSetting(page, "singleKeyShortcuts", before);
    }
  }
  check(
    "the single-key shortcuts switch saves and says Ctrl+/ still opens the list",
    result.help?.includes("Ctrl+/") && result.saved && result.shown,
    result,
  );
}

const CHANNEL_SELECT =
  '.settings-section[aria-labelledby="updates-heading"] select';
const CHANNEL_IN_USE = `[...document.querySelectorAll('.settings-section[aria-labelledby="about-heading"] .settings-field')].find((node) => node.querySelector("span")?.textContent.trim() === "Update channel in use")?.querySelector("strong")?.textContent.trim()`;

const playbackControls = (page) =>
  page.evaluate(`
    return Object.fromEntries([
      ["autoplay", ${settingsControl("Autoplay")}, ${settingsHelp("Autoplay")}],
      ["quality", ${settingsControl("Audio quality")}, ${settingsHelp("Audio quality")}],
    ].map(([key, node, help]) => [key, { disabled: node?.disabled ?? null, help }]));`);

const bothOff = (reason) =>
  `[${settingsControl("Autoplay")}, ${settingsControl("Audio quality")}].every((node) => node?.disabled === true) && [${settingsHelp("Autoplay")}, ${settingsHelp("Audio quality")}].every((help) => help.includes(${JSON.stringify(reason)}))`;

const BOTH_ON = `[${settingsControl("Autoplay")}, ${settingsControl("Audio quality")}].every((node) => node?.disabled === false)`;

/** Loads a fresh document and waits until its shell is up. */
async function reloadPage(page) {
  await page.evaluate("window.__ARLET_E2E_OLD_PAGE__ = true; return true;");
  await page.send("Page.reload", { ignoreCache: true });
  return waitFor(
    page,
    `!window.__ARLET_E2E_OLD_PAGE__ && document.querySelector(".app-shell .player-bar")`,
    30_000,
  );
}

/* Unavailable playback settings failure modes: Autoplay or Audio quality can be
 * used while the PC is offline or MusicKit is not ready, and fails after the
 * click; no reason is shown; they stay off once both are back. Channel in use:
 * it names Stable or Beta before any check has resolved one. */
async function checkUnavailableSettings(page, check) {
  let offline = {};
  try {
    await page.evaluate(`
      Object.defineProperty(navigator, "onLine", { configurable: true, get: () => false });
      window.dispatchEvent(new Event("offline"));
      return true;`);
    offline.off = await waitFor(page, bothOff("offline"));
    offline.controls = await playbackControls(page);
  } finally {
    await page.evaluate(`
      delete navigator.onLine;
      window.dispatchEvent(new Event("online"));
      return true;`);
  }
  offline.back = await waitFor(page, BOTH_ON);
  check(
    "Audio quality and Autoplay are off with a reason while the PC is offline",
    offline.off && offline.back,
    offline,
  );

  await leaveNoParkedQueue(page);
  // MusicKit never finishes starting in the next document.
  const held = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source:
      "if (window.MusicKit) window.MusicKit.configure = () => new Promise(() => {});",
  });
  let starting = {};
  try {
    starting.reloaded = await reloadPage(page);
    await page.evaluate("location.hash = '#/settings'; return true;");
    starting.off = await waitFor(
      page,
      bothOff("connects to Apple Music"),
      10_000,
    );
    starting.controls = await playbackControls(page);
    starting.unchecked = await waitFor(
      page,
      `${CHANNEL_IN_USE} === "Not checked yet"`,
    );
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: held.identifier,
    });
    starting.restored =
      (await reloadPage(page)) &&
      (await waitFor(
        page,
        `document.querySelector(".titlebar-status")?.textContent.includes("Connected")`,
        15_000,
      ));
    await leaveNoParkedQueue(page);
    await openSettings(page);
  }
  starting.back = await waitFor(page, BOTH_ON);
  check(
    "Audio quality and Autoplay are off with a reason until MusicKit is ready",
    starting.reloaded && starting.off && starting.restored && starting.back,
    starting,
  );
  check(
    "the update channel in use says Not checked yet before any check",
    starting.unchecked,
    starting,
  );
}

/** While on, the updater plugin answers "no update" without a network request. */
const stubUpdateCheck = (page, on) =>
  page.evaluate(`
    if (!${on}) {
      if (window.__ARLET_E2E_UPDATE_FETCH__) window.fetch = window.__ARLET_E2E_UPDATE_FETCH__;
      delete window.__ARLET_E2E_UPDATE_FETCH__;
      return true;
    }
    const real = (window.__ARLET_E2E_UPDATE_FETCH__ ??= window.fetch);
    window.fetch = (input, init) => {
      const url = String(input?.url ?? input);
      if (url.includes("ipc.localhost") && decodeURIComponent(url).endsWith("/plugin:updater|check")) {
        return Promise.resolve(new Response("null", {
          headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
        }));
      }
      return real.call(window, input, init);
    };
    return true;`);

/* Channel in use failure modes: a check does not fill it in; a channel change
 * keeps the old feed's name; the next check does not name the new feed. */
async function checkChannelInUse(page, check) {
  const original = (await savedSettings(page)).updateChannel ?? "auto";
  const other = original === "stable" ? "beta" : "stable";
  const checkNow = `[...document.querySelectorAll(".update-actions button")].find((node) => node.textContent.trim() === "Check now" && !node.disabled)`;
  const runCheck = async () => {
    if (!(await waitFor(page, checkNow, 45_000))) return false;
    await page.evaluate(`${checkNow}?.click(); return true;`);
    return waitFor(
      page,
      `document.querySelector(".update-status-up-to-date")`,
      15_000,
    );
  };
  const inUse = () => page.evaluate(`return ${CHANNEL_IN_USE};`);
  const result = {};
  try {
    await stubUpdateCheck(page, true);
    result.checked = await runCheck();
    result.first = await inUse();
    await chooseSetting(page, CHANNEL_SELECT, other);
    result.cleared = await waitFor(
      page,
      `${CHANNEL_IN_USE} === "Not checked yet"`,
    );
    result.rechecked = await runCheck();
    result.second = await inUse();
  } finally {
    await chooseSetting(page, CHANNEL_SELECT, original);
    await waitForSetting(page, "updateChannel", original);
    await stubUpdateCheck(page, false);
  }
  check(
    "the update channel in use follows checks and resets on a channel change",
    result.checked &&
      /^(Stable|Beta)( \(auto\))?$/u.test(result.first ?? "") &&
      result.cleared &&
      result.rechecked &&
      result.second === (other === "stable" ? "Stable" : "Beta"),
    { original, other, ...result },
  );
}

/* Browser shortcut failure modes: F5, or Ctrl+R while a dialog is open,
 * reloads the page, which stops the music and drops the queue. A marker on
 * window only survives when the document does. */
async function checkBrowserKeys(page, check) {
  await page.evaluate(`
    window.__ARLET_E2E_NO_RELOAD__ = true;
    document.activeElement?.blur();
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
    return true;`);
  const dialogOpen = await waitFor(
    page,
    "document.querySelector('[role=dialog]')",
  );
  await pressBrowserKey(page, "r", "KeyR", 82, 2);
  await pressBrowserKey(page, "F5", "F5", 116);
  // A reload would start within this; the old document is then gone.
  await sleep(1500);
  let survived = false;
  try {
    survived = await page.evaluate(
      "return window.__ARLET_E2E_NO_RELOAD__ === true;",
    );
  } catch {
    // Torn down by a reload.
  }
  await pressBrowserKey(page, "Escape", "Escape", 27);
  check("F5 and Ctrl+R do not reload the page", dialogOpen && survived, {
    dialogOpen,
    survived,
  });
}

const BAR_TITLE = `document.querySelector(".player-bar .player-track-copy strong")?.textContent`;
const BAR_BUTTON = `document.querySelector(".player-bar .play-button")?.getAttribute("aria-label")`;
const transitionsFrom = (page, mark) =>
  page.evaluate(
    `return window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${mark}).map((t) => t.type);`,
  );

/**
 * Failure modes: Repeat One's stop and replay eats the pause, so End of song
 * never stops the music; choosing another song pauses that song at once.
 */
async function checkSleepTimerFollowsTheUser(page, check) {
  const repeatStarted = await startPlayback(page, ["song-a", "song-c"]);
  await page.evaluate(`
    window.MusicKit.getInstance().repeatMode = window.MusicKit.PlayerRepeatMode.one;
    window.__ARLET_E2E_MUSIC__.configure({ replayDelayMs: 300 });
    return true;`);
  await waitFor(
    page,
    `document.querySelector('.player-bar button[aria-label="Repeat one"]')`,
  );
  await chooseSleepOption(page, "End of song");
  await sleepLabelShown(page, "End of song");
  let mark = (await transitionTypes(page)).length;
  await page.evaluate(
    "window.__ARLET_E2E_MUSIC__.finishCurrentTrack(); return true;",
  );
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const repeatPaused = await waitFor(page, `${BAR_BUTTON} === "Play"`, 3000);
  const repeatTypes = await transitionsFrom(page, mark);
  check(
    "end of song stops a Repeat One song instead of its replay",
    repeatStarted && repeatPaused && repeatTypes.includes("pause"),
    { repeatStarted, repeatPaused, repeatTypes },
  );
  await page.evaluate(`
    window.MusicKit.getInstance().repeatMode = window.MusicKit.PlayerRepeatMode.none;
    window.__ARLET_E2E_MUSIC__.configure({ replayDelayMs: 0 });
    return true;`);

  await startPlayback(page, ["song-a", "song-c", "song-e"]);
  await chooseSleepOption(page, "End of song");
  await sleepLabelShown(page, "End of song");
  const first = await page.evaluate(`return ${BAR_TITLE};`);
  await new Promise((resolve) => setTimeout(resolve, 400));
  await page.evaluate(
    `document.querySelector('.player-bar button[aria-label="Next song"]')?.click(); return true;`,
  );
  const moved = await waitFor(
    page,
    `${BAR_TITLE} !== ${JSON.stringify(first)}`,
  );
  await new Promise((resolve) => setTimeout(resolve, 800));
  const stillPlaying = await page.evaluate(`return ${BAR_BUTTON};`);
  const stillArmed = await sleepLabelShown(page, "End of song");
  mark = (await transitionTypes(page)).length;
  await page.evaluate(
    "window.__ARLET_E2E_MUSIC__.finishCurrentTrack(); return true;",
  );
  const pausedAfter = await waitFor(page, `${BAR_BUTTON} === "Play"`, 3000);
  check(
    "end of song moves to the song the user skips to",
    moved && stillPlaying === "Pause" && stillArmed && pausedAfter,
    {
      moved,
      stillPlaying,
      stillArmed,
      pausedAfter,
      types: await transitionsFrom(page, mark),
    },
  );
}

/** Failure modes: Arlet ignores the song Autoplay adds, or plays on when off. */
async function checkAutoplayContinues(page, check) {
  const read = () =>
    page.evaluate(`
      const snapshot = window.__ARLET_E2E_MUSIC__.snapshot();
      return {
        added: snapshot.queue.items[snapshot.queue.index]?.title ?? null,
        shown: ${BAR_TITLE} ?? null,
        button: ${BAR_BUTTON} ?? null,
        types: snapshot.transitions.slice(-6).map((t) => t.type),
      };`);
  const finish = () =>
    page.evaluate(
      "window.__ARLET_E2E_MUSIC__.finishWithAutoplay(); return true;",
    );
  await startPlayback(page, ["song-c"]);
  const before = await page.evaluate(`return ${BAR_TITLE};`);
  await finish();
  const continued = await waitFor(
    page,
    `${BAR_TITLE} !== ${JSON.stringify(before)} && ${BAR_BUTTON} === "Pause"`,
    3000,
  );
  const on = await read();
  check(
    "autoplay continues past the queue end when enabled",
    continued && on.shown === on.added && on.types.includes("finishAutoplay"),
    on,
  );

  const setAutoplay = async (wanted) => {
    await openSettings(page);
    await page.evaluate(`
      const input = [...document.querySelectorAll("label")]
        .find((node) => node.textContent.includes("Autoplay"))
        ?.querySelector("input[type=checkbox]");
      if (input && input.checked !== ${wanted}) input.click();
      return true;`);
    return waitFor(
      page,
      `window.MusicKit.getInstance().autoplayEnabled === ${wanted}`,
    );
  };
  const turnedOff = await setAutoplay(false);
  const lastStarted = await startPlayback(page, ["song-c"]);
  const mark = (await transitionTypes(page)).length;
  await finish();
  const ended = await waitFor(page, `${BAR_BUTTON} === "Play"`, 3000);
  const types = await transitionsFrom(page, mark);
  check(
    "with autoplay off, playback ends at the end of the queue",
    turnedOff && lastStarted && ended && !types.includes("finishAutoplay"),
    { turnedOff, lastStarted, ended, types },
  );
  await setAutoplay(true);
  await page.evaluate(`location.hash = "#/home"; return true;`);
}

export async function runDesktop({ page, check }) {
  try {
    await leaveNoParkedQueue(page);
    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.reset();
      window.__ARLET_E2E_NATIVE_SET_TIMEOUT__ ??= window.setTimeout;
      const native = window.__ARLET_E2E_NATIVE_SET_TIMEOUT__;
      window.setTimeout = (callback, delay, ...rest) =>
        native(callback, delay === ${FIFTEEN_MINUTES_MS} ? ${FAST_TIMER_MS} : delay, ...rest);
      return true;`);

    // Minutes timer: fires and pauses.
    await startPlayback(page, ["song-a", "song-c"]);
    const beforeFire = await pauseCount(page);
    // Inline styles need explicit units since Preact 11; a bare number is
    // dropped and the menu opens away from its button.
    const placement = await page.evaluate(`
      document.querySelector('.sleep-timer-button')?.click();
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const button = document.querySelector('.sleep-timer-button')?.getBoundingClientRect();
      const menu = document.querySelector('.sleep-timer-menu')?.getBoundingClientRect();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return button && menu
        ? { buttonLeft: button.left, buttonTop: button.top, menuLeft: menu.left, menuBottom: menu.bottom }
        : null;`);
    check(
      "sleep timer menu opens just above its button",
      placement !== null &&
        Math.abs(placement.menuLeft - placement.buttonLeft) <= 2 &&
        placement.menuBottom <= placement.buttonTop &&
        placement.buttonTop - placement.menuBottom <= 16,
      placement,
    );
    await waitFor(page, "!document.querySelector('.sleep-timer-menu')");
    const picked = await chooseSleepOption(page, "15 minutes");
    const armed = await sleepLabelShown(page, "15 min");
    const paused = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().transitions.filter((t) => t.type === "pause").length > ${beforeFire}`,
      5000,
    );
    const cleared = await sleepLabelCleared(page);
    check(
      "sleep timer pauses when its minutes elapse",
      picked && armed && paused && cleared,
      { picked, armed, paused, cleared },
    );

    // Cancel: the armed timer must never pause playback.
    await resumePlayback(page);
    const beforeCancel = await pauseCount(page);
    await chooseSleepOption(page, "15 minutes");
    const armedAgain = await sleepLabelShown(page, "15 min");
    const cancelled = await chooseSleepOption(page, "Off");
    await new Promise((resolve) => setTimeout(resolve, FAST_TIMER_MS + 700));
    const pausedAfterCancel = (await pauseCount(page)) > beforeCancel;
    const stillPlaying = await page.evaluate(
      `return window.MusicKit.getInstance().playbackState === window.MusicKit.PlaybackStates.playing;`,
    );
    check(
      "cancelling the sleep timer prevents the pause",
      armedAgain && cancelled && !pausedAfterCancel && stillPlaying,
      { armedAgain, cancelled, pausedAfterCancel, stillPlaying },
    );

    // End of song: pauses at the next item change, before the next song's start.
    await startPlayback(page, ["song-a", "song-c"]);
    const armedEnd = await chooseSleepOption(page, "End of song");
    const endLabel = await sleepLabelShown(page, "End of song");
    await page.evaluate(
      "window.__ARLET_E2E_MUSIC__.finishCurrentTrack(); return true;",
    );
    const pausedAtNext = await waitFor(
      page,
      `(() => {
        const t = window.__ARLET_E2E_MUSIC__.snapshot().transitions;
        const next = t.findIndex((x) => x.type === "finishNext");
        return next >= 0 && t.slice(next + 1).some((x) => x.type === "pause");
      })()`,
      3000,
    );
    const pausedState = await page.evaluate(
      `return window.MusicKit.getInstance().playbackState === window.MusicKit.PlaybackStates.paused;`,
    );
    const endCleared = await sleepLabelCleared(page);
    check(
      "end of song pauses at the next track change",
      armedEnd && endLabel && pausedAtNext && pausedState && endCleared,
      { armedEnd, endLabel, pausedAtNext, pausedState, endCleared },
    );

    // End of song at queue end: the timer ends with playback and clears.
    await startPlayback(page, ["song-c"]);
    await chooseSleepOption(page, "End of song");
    await sleepLabelShown(page, "End of song");
    await page.evaluate(
      "window.__ARLET_E2E_MUSIC__.finishCurrentTrack(); return true;",
    );
    const queueEndCleared = await sleepLabelCleared(page);
    check(
      "end of song clears the timer when the queue runs out",
      queueEndCleared,
      { queueEndCleared },
    );

    await checkSleepTimerFollowsTheUser(page, check);
    await checkAutoplayContinues(page, check);

    // System-media requests route to the controller; invalid seeks are dropped.
    await startPlayback(page, ["song-a", "song-c"]);
    await page.evaluate(
      "window.MusicKit.getInstance().seekToTime(10); return true;",
    );
    await waitFor(
      page,
      "window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((t) => t.type === 'seekToTime' && t.seconds === 10)",
      3000,
    );
    const seeksBefore = await page.evaluate(
      "return window.__ARLET_E2E_MUSIC__.snapshot().transitions.filter((t) => t.type === 'seekToTime').length;",
    );
    const emitted = await page.evaluate(`
      const events = window.__ARLET_E2E_TAURI_EVENTS__;
      if (!events) return false;
      events.emit("windows-media-seek", 999);
      events.emit("windows-media-seek", NaN);
      events.emit("windows-media-seek", -5);
      // Sentinel: handled after the bad requests, so once it lands any
      // seek they caused would already be recorded.
      events.emit("windows-media-seek", 10);
      return true;`);
    const seekApplied = await waitFor(
      page,
      "window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((t) => t.type === 'seekToTime' && t.seconds === 10)",
      3000,
    );
    const seeks = await page.evaluate(
      "return window.__ARLET_E2E_MUSIC__.snapshot().transitions.filter((t) => t.type === 'seekToTime').map((t) => t.seconds);",
    );
    check(
      "system seek clamps to the duration and drops NaN or negative requests",
      emitted &&
        seekApplied &&
        seeks.length === seeksBefore + 2 &&
        seeks.at(-2) === 180 &&
        seeks.at(-1) === 10,
      {
        emitted,
        seekApplied,
        seeksBefore,
        seeks,
        recorder: await page.evaluate(
          "return window.__ARLET_E2E_TAURI_EVENTS__?.debug?.();",
        ),
      },
    );

    // A Play always starts at queue index 0. Windows must still offer
    // Previous there (the in-app button restarts the song or steps back).
    const firstSongPlaying = await startPlayback(page, ["song-a", "song-c"]);
    const previousOffered = await waitFor(
      page,
      `(() => {
        const media = window.__ARLET_E2E_TAURI_EVENTS__?.mediaSession?.();
        return media?.playbackStatus === "playing" &&
          window.__ARLET_E2E_MUSIC__.snapshot().queue.index === 0 &&
          media.previousEnabled === true;
      })()`,
      5000,
    );
    check(
      "Windows media controls offer Previous on the first song of a Play",
      firstSongPlaying && previousOffered,
      {
        firstSongPlaying,
        media: await page.evaluate(
          "return window.__ARLET_E2E_TAURI_EVENTS__?.mediaSession?.() ?? null;",
        ),
      },
    );

    const shuffleOn = await emitNative(page, "windows-media-shuffle", true);
    const shuffleOnApplied = await waitFor(
      page,
      "window.__ARLET_E2E_MUSIC__.snapshot().modes.shuffle === true",
      3000,
    );
    const repeatAll = await emitNative(page, "windows-media-repeat", "all");
    const repeatAllApplied = await waitFor(
      page,
      "window.__ARLET_E2E_MUSIC__.snapshot().modes.repeat === window.MusicKit.PlayerRepeatMode.all",
      3000,
    );
    const repeatOne = await emitNative(page, "windows-media-repeat", "one");
    const repeatOneApplied = await waitFor(
      page,
      "window.__ARLET_E2E_MUSIC__.snapshot().modes.repeat === window.MusicKit.PlayerRepeatMode.one",
      3000,
    );
    await emitNative(page, "windows-media-repeat", "loop");
    // Sentinel: the shuffle event is handled after "loop", so once it lands
    // the unknown repeat value has been processed too.
    await emitNative(page, "windows-media-shuffle", false);
    await waitFor(
      page,
      "window.__ARLET_E2E_MUSIC__.snapshot().modes.shuffle === false",
      3000,
    );
    const unknownRepeatIgnored = await page.evaluate(
      "return window.__ARLET_E2E_MUSIC__.snapshot().modes.repeat === window.MusicKit.PlayerRepeatMode.one;",
    );
    await emitNative(page, "windows-media-repeat", "off");
    check(
      "system shuffle and repeat requests reach MusicKit",
      shuffleOn &&
        shuffleOnApplied &&
        repeatAll &&
        repeatAllApplied &&
        repeatOne &&
        repeatOneApplied &&
        unknownRepeatIgnored,
      {
        shuffleOnApplied,
        repeatAllApplied,
        repeatOneApplied,
        unknownRepeatIgnored,
      },
    );

    // Settings: autoplay is applied, saved on success, and hidden when the
    // runtime has no writable autoplay.
    const settingsOpen = await openSettings(page);
    const autoplayShown = await waitFor(page, labelExists("Autoplay"), 5000);
    const trayToggleShown = await waitFor(
      page,
      labelExists("Show tray icon"),
      3000,
    );
    await page.evaluate(clickToggle("Autoplay"));
    const autoplayOff = await waitFor(
      page,
      "window.MusicKit.getInstance().autoplayEnabled === false",
      3000,
    );
    const savedOff = await waitForSetting(page, "autoplay", false);
    await page.evaluate(clickToggle("Autoplay"));
    const autoplayOn = await waitFor(
      page,
      "window.MusicKit.getInstance().autoplayEnabled === true",
      3000,
    );
    const savedOn = await waitForSetting(page, "autoplay", true);
    check(
      "autoplay toggle applies and saves the runtime setting",
      settingsOpen &&
        autoplayShown &&
        autoplayOff &&
        savedOff &&
        autoplayOn &&
        savedOn,
      {
        settingsOpen,
        autoplayShown,
        autoplayOff,
        savedOff,
        autoplayOn,
        savedOn,
      },
    );

    await page.evaluate(
      "window.__ARLET_E2E_MUSIC__.setAutoplayAvailable(false); return true;",
    );
    const hiddenWhenUnsupported = await waitFor(
      page,
      `!(${labelExists("Autoplay")})`,
      3000,
    );
    await page.evaluate(
      "window.__ARLET_E2E_MUSIC__.setAutoplayAvailable(true); return true;",
    );
    const shownAgain = await waitFor(page, labelExists("Autoplay"), 3000);
    check(
      "autoplay toggle is hidden when the runtime lacks autoplay",
      hiddenWhenUnsupported && shownAgain,
      { hiddenWhenUnsupported, shownAgain },
    );

    // The tray is on by default; turning it off and on again exercises the
    // runtime icon removal and reinstall.
    await page.evaluate(clickToggle("Show tray icon"));
    const trayOff = await waitForSetting(page, "trayIcon", false);
    await page.evaluate(clickToggle("Show tray icon"));
    const trayOn = await waitForSetting(page, "trayIcon", true);
    check(
      "tray icon toggle saves its setting",
      trayToggleShown && trayOff && trayOn,
      { trayToggleShown, trayOff, trayOn },
    );

    // Failure modes guarded by the launch-at-startup checks below:
    // - the setting is not saved, or the toggle does nothing;
    // - the Run value is not written while the setting is on;
    // - the value has wrong data: no quotes around the exe path, the wrong
    //   exe, or no --autostart argument;
    // - the value is not removed when the setting is turned off;
    // - the real HKCU Run key is changed instead of ARLET_E2E_RUN_KEY.
    const launchToggleShown = await waitFor(
      page,
      labelExists(LAUNCH_LABEL),
      3000,
    );
    const realRunBefore = readRunValue(REAL_RUN_KEY);
    let launchOn = false;
    let launchOff = false;
    let launchValueOn = { present: false, data: "" };
    let launchValueOff = { present: true, data: "" };
    let realRunWhileOn = realRunBefore;
    try {
      await page.evaluate(clickToggle(LAUNCH_LABEL));
      launchOn = await waitForSetting(page, "launchAtStartup", true);
      launchValueOn = await waitForRunValue(E2E_RUN_KEY, true);
      realRunWhileOn = readRunValue(REAL_RUN_KEY);
      await page.evaluate(clickToggle(LAUNCH_LABEL));
      launchOff = await waitForSetting(page, "launchAtStartup", false);
      launchValueOff = await waitForRunValue(E2E_RUN_KEY, false);
    } finally {
      // Leave the setting off even when a step above failed.
      if ((await savedSettings(page)).launchAtStartup === true) {
        await page.evaluate(clickToggle(LAUNCH_LABEL));
        await waitForSetting(page, "launchAtStartup", false);
      }
    }
    const realRunAfter = readRunValue(REAL_RUN_KEY);
    const sameRunValue = (a, b) => a.present === b.present && a.data === b.data;
    check(
      "launch at startup toggle saves its setting",
      launchToggleShown && launchOn && launchOff,
      { launchToggleShown, launchOn, launchOff },
    );
    check(
      "launch at startup writes the exe with --autostart to the E2E Run key",
      launchValueOn.present && LAUNCH_DATA_RE.test(launchValueOn.data),
      {
        present: launchValueOn.present,
        data: launchValueOn.data.slice(0, 300),
      },
    );
    check(
      "launch at startup removes the E2E Run value when turned off",
      !launchValueOff.present,
      {
        present: launchValueOff.present,
        data: launchValueOff.data.slice(0, 300),
      },
    );
    check(
      "launch at startup leaves the real Run key untouched",
      sameRunValue(realRunBefore, realRunWhileOn) &&
        sameRunValue(realRunBefore, realRunAfter),
      {
        before: realRunBefore.data.slice(0, 300),
        whileOn: realRunWhileOn.data.slice(0, 300),
        after: realRunAfter.data.slice(0, 300),
      },
    );

    await checkSystemTheme(page, check);
    await checkRefusedSaves(page, check);
    await checkAutoplayUnderClean(page, check);
    await checkSettingsHelp(page, check);
    await checkSingleKeySwitch(page, check);
    await checkChannelInUse(page, check);
    await checkUnavailableSettings(page, check);
    await page.evaluate("location.hash = '#/home'; return true;");
    // Last: a reload, if one happened, takes the page's state with it.
    await checkBrowserKeys(page, check);
  } finally {
    await page.evaluate(`
      if (window.__ARLET_E2E_NATIVE_SET_TIMEOUT__) {
        window.setTimeout = window.__ARLET_E2E_NATIVE_SET_TIMEOUT__;
      }
      window.__ARLET_E2E_MUSIC__?.setAutoplayAvailable(true);
      return true;`);
  }
}
