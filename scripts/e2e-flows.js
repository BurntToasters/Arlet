/* Failure modes live in docs/TESTING.md ("Search, playlist dialogs, and
 * support report"): search results that cannot be played, playlist dialogs
 * that drop the song or the name, and a support report that leaks tokens.
 * The title bar's connection menu, how it can fail: an expired sign-in keeps a
 * green dot, the banner does not warn that signing in again clears data, a
 * failed Sign in again says nothing, or focus drops to the page. */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { borrowClipboard, restoreClipboard } from "./e2e-clipboard.js";
import {
  fixtureCall,
  leaveNoParkedQueue,
  openQueueDrawer,
  sleep,
  waitFor,
} from "./e2e-helpers.js";
import { reloadWithFixtureOptions } from "./e2e-account-session.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUPPORT_REPORT_PREFIX = "# Arlet diagnostics report";
const VERSION = JSON.parse(
  fs.readFileSync(path.join(root, "package.json"), "utf8"),
).version;
async function clickMenuItem(page, target, itemId) {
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

/** Types into a Preact-controlled field the way a user would. */
function typeInto(page, selector, value) {
  return page.evaluate(`
    const field = document.querySelector(${JSON.stringify(selector)});
    if (!field) return false;
    field.focus();
    const setter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(field),
      "value",
    ).set;
    setter.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  `);
}

function requestsSince(page, since) {
  return page.evaluate(
    `return ${FIXTURE}.snapshot().requests.slice(${since});`,
  );
}

async function searchAndPlay({ page, check }) {
  await fixtureCall(page, "reset");
  // Same route the sidebar search box opens; the view searches its query.
  await page.evaluate(
    `location.hash = "#/search?q=fixture%20top"; return true;`,
  );
  const typed = await waitFor(
    page,
    `document.querySelector('.search-form input[type="search"]')?.value === "fixture top"`,
  );
  const listed = await waitFor(
    page,
    `document.querySelector('#search-source-panel')?.getAttribute("aria-busy") !== "true" && document.querySelectorAll(".search-results-list .search-row").length >= 3`,
  );
  const titles = await page.evaluate(
    `return [...document.querySelectorAll(".search-results-list .search-row")].map((row) => row.textContent);`,
  );
  await page.evaluate(
    `document.querySelectorAll(".search-results-list .search-row")[1]?.click(); return true;`,
  );
  const queued = await waitFor(
    page,
    `${FIXTURE}.snapshot().transitions.some((item) => item.type === "setQueue" && item.ids?.[0] === "top-2")`,
  );
  // Slow starts are diagnosed from this line in support reports.
  let timingLine;
  const timingDeadline = Date.now() + 8000;
  while (!timingLine && Date.now() < timingDeadline) {
    timingLine = (await readAppLog(page))
      .split(/\r?\n/u)
      .find(
        (line) =>
          line.includes("Play timing: audible after") &&
          line.includes("setQueue"),
      );
    if (!timingLine) await sleep(250);
  }
  check("a Play logs how long it took to become audible", Boolean(timingLine), {
    timingLine: timingLine ?? null,
  });
  check(
    "a search result plays that song first",
    typed &&
      listed &&
      titles.some((title) => title.includes("Top Song 2")) &&
      queued,
    {
      typed,
      listed,
      titles,
      feedback: await page.evaluate(
        `return document.querySelector(".search-feedback")?.textContent ?? null;`,
      ),
      searchRequests: (await fixtureCall(page, "snapshot")).requests
        .filter((request) => request.path.includes("search"))
        .map((request) => ({ path: request.path, error: request.error })),
    },
  );
}

async function addToPlaylist({ page, check }) {
  await fixtureCall(page, "reset");
  await page.evaluate(`location.hash = "#/home"; return true;`);
  const opened = await clickMenuItem(page, "song-a", "add-to-playlist");
  // The picker lists playlists only after its library load answers (the
  // fixture delays it 800 ms, and a refresh left by an earlier scenario can
  // run alongside it), so wait for the rendered option, not a fixed pause.
  const pickerTimeoutMs = 20000;
  const dialogShown = await waitFor(
    page,
    `document.querySelector(".playlist-dialog-backdrop")`,
    pickerTimeoutMs,
  );
  const listed = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-option")].some((node) => node.textContent.includes("Fixture Playlist"))`,
    pickerTimeoutMs,
  );
  const picker = await page.evaluate(`
    return {
      options: [...document.querySelectorAll(".playlist-dialog-option")].map((node) => node.textContent),
      feedback: document.querySelector(".playlist-dialog-feedback")?.textContent ?? null,
      playlistRequests: ${FIXTURE}.snapshot().requests
        .filter((request) => request.path.includes("/v1/me/library/playlists"))
        .map((request) => ({ method: request.method, path: request.path, error: request.error })),
    };`);
  const since = (await fixtureCall(page, "snapshot")).requests.length;
  await page.evaluate(`
    [...document.querySelectorAll(".playlist-dialog-option")]
      .find((node) => node.textContent.includes("Fixture Playlist"))
      ?.click();
    return true;`);
  const closed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
  );
  const notice = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Added 1 song to") && node.textContent.includes("Fixture Playlist"))`,
  );
  const added = (await requestsSince(page, since)).find(
    (request) =>
      request.method === "POST" &&
      request.path.includes("/v1/me/library/playlists/playlist-1/tracks"),
  );
  check(
    "Add to playlist posts the song to the chosen playlist, closes and confirms",
    opened &&
      listed &&
      closed &&
      notice &&
      JSON.stringify(added?.body ?? "").includes("song-a"),
    { opened, dialogShown, listed, closed, notice, added, picker },
  );
}

async function createPlaylist({ page, check }) {
  await fixtureCall(page, "reset");
  const opened = await clickMenuItem(page, "song-b", "add-to-playlist");
  await waitFor(page, `document.querySelector(".playlist-dialog-footer")`);
  await page.evaluate(`
    [...document.querySelectorAll(".playlist-dialog-footer button")]
      .find((node) => node.textContent.includes("New playlist"))
      ?.click();
    return true;`);
  const formShown = await waitFor(
    page,
    `document.querySelector(".playlist-dialog-form input[type='text']")`,
  );
  await page.evaluate(`
    [...document.querySelectorAll(".playlist-dialog-footer button")]
      .find((node) => node.textContent.includes("Back to playlists"))
      ?.click();
    return true;`);
  const backFocused = await waitFor(
    page,
    `document.activeElement === document.querySelector(".playlist-dialog-search input")`,
  );
  await page.evaluate(`
    [...document.querySelectorAll(".playlist-dialog-footer button")]
      .find((node) => node.textContent.includes("New playlist"))
      ?.click();
    return true;`);
  const formShownAgain = await waitFor(
    page,
    `document.querySelector(".playlist-dialog-form input[type='text']")`,
  );
  const typed = await typeInto(
    page,
    ".playlist-dialog-form input[type='text']",
    "E2E Mix",
  );
  const since = (await fixtureCall(page, "snapshot")).requests.length;
  await page.evaluate(
    `document.querySelector(".playlist-dialog-form").requestSubmit(); return true;`,
  );
  const closed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
  );
  const notice = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Created") && node.textContent.includes("E2E Mix"))`,
  );
  const created = (await requestsSince(page, since)).find(
    (request) =>
      request.method === "POST" &&
      request.path.split("?", 1)[0] === "/v1/me/library/playlists",
  );
  const body = JSON.stringify(created?.body ?? "");
  check(
    "New playlist sends the typed name with the selected song and confirms",
    opened &&
      formShown &&
      backFocused &&
      formShownAgain &&
      typed &&
      closed &&
      notice &&
      body.includes("E2E Mix") &&
      body.includes("song-b"),
    {
      opened,
      formShown,
      backFocused,
      formShownAgain,
      typed,
      closed,
      notice,
      created,
    },
  );
}

/** Reads an actual clipboard provider through the bounded DevTools transport. */
async function readClipboardProvider(page, provider, timeoutMs = 1000) {
  const expression =
    provider === "tauri"
      ? "try { const text = await window.__TAURI_INTERNALS__.invoke('plugin:clipboard-manager|read_text'); return { ok: true, text: typeof text === 'string' ? text : null }; } catch (error) { return { ok: false, error: String(error?.message ?? error) }; }"
      : "try { if (!navigator.clipboard?.readText) return { ok: false, error: 'browser clipboard read unavailable' }; const text = await navigator.clipboard.readText(); return { ok: true, text: typeof text === 'string' ? text : null }; } catch (error) { return { ok: false, error: String(error?.message ?? error) }; }";
  try {
    return {
      provider,
      ...(await page.evaluate(expression, { timeoutMs })),
    };
  } catch (error) {
    return {
      provider,
      ok: false,
      error: String(error?.message ?? error),
    };
  }
}

function clipboardErrorKind(error) {
  const message = String(error ?? "").toLowerCase();
  if (message.includes("busy") || message.includes("locked")) return "busy";
  if (message.includes("timeout") || message.includes("timed out"))
    return "timeout";
  if (
    message.includes("denied") ||
    message.includes("permission") ||
    message.includes("access")
  ) {
    return "access-denied";
  }
  if (message.includes("unavailable") || message.includes("not a function"))
    return "unavailable";
  return error ? "read-error" : null;
}

async function grantBrowserClipboardPermission(page, permissionState) {
  if (permissionState.granted) return true;
  try {
    const origin = await page.evaluate("return location.origin;");
    if (origin !== "http://tauri.localhost") {
      permissionState.errorKind = "unexpected-origin";
      return false;
    }
    await page.send(
      "Browser.grantPermissions",
      {
        origin,
        permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
      },
      { timeoutMs: 2000 },
    );
    permissionState.granted = true;
    permissionState.everGranted = true;
    return true;
  } catch (error) {
    permissionState.errorKind = clipboardErrorKind(error?.message ?? error);
    return false;
  }
}

/** Reads both real providers until the copied report is observed or the deadline expires. */
async function readClipboardReport(page, permissionState, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  const outcomes = [];
  let attempts = 0;
  let last = { ok: false, error: "no read attempted" };
  do {
    attempts += 1;
    const remaining = Math.max(1, deadline - Date.now());
    const native = await readClipboardProvider(
      page,
      "tauri",
      Math.min(1000, remaining),
    );
    last = native;
    outcomes.push({
      provider: "tauri",
      status:
        native.ok && typeof native.text === "string" ? "read" : "read-error",
      errorKind: clipboardErrorKind(native.error),
      matched:
        native.ok && native.text?.startsWith(SUPPORT_REPORT_PREFIX) === true,
    });
    if (
      native.ok &&
      typeof native.text === "string" &&
      native.text.startsWith(SUPPORT_REPORT_PREFIX)
    ) {
      return {
        ...native,
        attempts,
        status: "report",
        outcomes,
      };
    }

    const browserPermission = await grantBrowserClipboardPermission(
      page,
      permissionState,
    );
    if (browserPermission && Date.now() < deadline) {
      const browser = await readClipboardProvider(
        page,
        "browser",
        Math.max(1, Math.min(1000, deadline - Date.now())),
      );
      last = browser;
      outcomes.push({
        provider: "browser",
        status:
          browser.ok && typeof browser.text === "string"
            ? "read"
            : "read-error",
        errorKind: clipboardErrorKind(browser.error),
        matched:
          browser.ok &&
          browser.text?.startsWith(SUPPORT_REPORT_PREFIX) === true,
      });
      if (
        browser.ok &&
        typeof browser.text === "string" &&
        browser.text.startsWith(SUPPORT_REPORT_PREFIX)
      ) {
        return {
          ...browser,
          attempts,
          status: "report",
          outcomes,
        };
      }
    } else if (!browserPermission) {
      outcomes.push({
        provider: "browser-permission",
        status: "permission-error",
        errorKind: permissionState.errorKind,
        matched: false,
      });
    }

    const remainingAfterRead = deadline - Date.now();
    if (remainingAfterRead > 0) {
      await sleep(Math.min(150, remainingAfterRead));
    }
  } while (Date.now() < deadline);

  return {
    ...last,
    attempts,
    status: !last.ok
      ? "read-error"
      : last.text === null || last.text === ""
        ? "empty"
        : "different-text",
    errorKind: clipboardErrorKind(last.error),
    outcomes,
  };
}

async function clickDiagnosticsCopyButton(page) {
  let attempted = false;
  try {
    const box = await page.evaluate(
      "const button = [...document.querySelectorAll('button')].find((node) => node.textContent.includes('Copy diagnostics report')); " +
        "if (!button) return null; button.scrollIntoView({ block: 'center' }); " +
        "const rect = button.getBoundingClientRect(); " +
        "return rect.width > 0 && rect.height > 0 ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 } : null;",
    );
    if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y)) {
      return { attempted, dispatched: false, errorKind: null };
    }
    attempted = true;
    await page.send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: box.x, y: box.y },
      { timeoutMs: 2000 },
    );
    await page.send(
      "Input.dispatchMouseEvent",
      {
        type: "mousePressed",
        x: box.x,
        y: box.y,
        button: "left",
        clickCount: 1,
      },
      { timeoutMs: 2000 },
    );
    await page.send(
      "Input.dispatchMouseEvent",
      {
        type: "mouseReleased",
        x: box.x,
        y: box.y,
        button: "left",
        clickCount: 1,
      },
      { timeoutMs: 2000 },
    );
    return { attempted, dispatched: true, errorKind: null };
  } catch (error) {
    return {
      attempted,
      dispatched: false,
      errorKind: clipboardErrorKind(error?.message ?? error),
    };
  }
}

async function resetBrowserClipboardPermission(page, permissionState) {
  if (!permissionState.granted) return "not-granted";
  try {
    await page.send("Browser.resetPermissions", {}, { timeoutMs: 2000 });
    permissionState.granted = false;
    return "reset";
  } catch (error) {
    return (
      "reset-error:" +
      (clipboardErrorKind(error?.message ?? error) ?? "unknown")
    );
  }
}

async function supportReport({ page, check }) {
  const permissionState = {
    granted: false,
    everGranted: false,
    errorKind: null,
  };
  // Failure modes: the report is written over an image or a file list, or over
  // text that cannot be read back and restored.
  const clipboard = await borrowClipboard(page);
  if (!clipboard.writable) {
    check("the support report copy is skipped to keep the clipboard", true, {
      skipped: clipboard.reason,
      kind: clipboard.kind,
    });
    return;
  }
  let shown = false;
  let copyInputAttempted = false;
  let copyInputDispatched = false;
  let copied = false;
  let report = {
    ok: false,
    status: "not-copied",
    attempts: 0,
    outcomes: [],
  };
  let clipboardRestore = "not-written";
  let interactionErrorKind = null;
  let browserPermissionReset = true;
  let text = "";
  let toastTexts = [];

  try {
    await page.evaluate("location.hash = '#/settings'; return true;");
    shown = await waitFor(
      page,
      "[...document.querySelectorAll('button')].some((node) => node.textContent.includes('Copy diagnostics report'))",
    );

    if (shown) {
      const input = await clickDiagnosticsCopyButton(page);
      copyInputAttempted = input.attempted;
      copyInputDispatched = input.dispatched;
      interactionErrorKind = input.errorKind;
      copied = await waitFor(
        page,
        "[...document.querySelectorAll('button')].some((node) => node.textContent.trim() === 'Copied')",
        6000,
      );
      report = await readClipboardReport(page, permissionState, 5000);
      text = report.ok && typeof report.text === "string" ? report.text : "";
    }
  } catch (error) {
    interactionErrorKind = clipboardErrorKind(error?.message ?? error);
    report = {
      ...report,
      status: "interaction-error",
    };
  } finally {
    if (copyInputAttempted) {
      const expectedReport =
        report.ok &&
        typeof report.text === "string" &&
        report.text.startsWith(SUPPORT_REPORT_PREFIX) &&
        report.text.includes("Arlet " + VERSION)
          ? report.text
          : undefined;
      clipboardRestore = restoreClipboard(clipboard.previous, expectedReport);
    }
    const permissionReset = await resetBrowserClipboardPermission(
      page,
      permissionState,
    );
    browserPermissionReset =
      permissionReset === "reset" || permissionReset === "not-granted";
    if (permissionReset !== "reset" && permissionReset !== "not-granted") {
      permissionState.errorKind = permissionReset;
    }
    try {
      toastTexts = await page.evaluate(
        "return [...document.querySelectorAll('.action-toast-message')].map((node) => node.textContent);",
      );
    } catch {
      toastTexts = [];
    }
  }

  const reportStartsWithPrefix = text.startsWith(SUPPORT_REPORT_PREFIX);
  const reportIncludesVersion =
    reportStartsWithPrefix && text.includes("Arlet " + VERSION);
  const reportContainsToken = reportStartsWithPrefix
    ? /eyJ[\w-]{8,}\.[\w-]+/u.test(text)
    : null;
  const clipboardRestored = ["restored", "cleared"].includes(clipboardRestore);
  const clipboardChangedSafely = clipboardRestore === "changed";
  const clipboardDispositionSafe = clipboardRestored || clipboardChangedSafely;
  check(
    "the support report names the version and carries no tokens",
    shown &&
      copyInputDispatched &&
      copied &&
      reportStartsWithPrefix &&
      reportIncludesVersion &&
      !reportContainsToken &&
      clipboardDispositionSafe &&
      browserPermissionReset,
    {
      shown,
      copyInputAttempted,
      copyInputDispatched,
      copied,
      clipboardBefore: { kind: clipboard.kind },
      clipboardRead: {
        status: report.status,
        attempts: report.attempts,
        outcomes: report.outcomes,
        errorKind: report.errorKind ?? clipboardErrorKind(report.error),
      },
      browserPermission: {
        granted: permissionState.everGranted,
        errorKind: permissionState.errorKind,
        reset: browserPermissionReset,
      },
      reportStartsWithPrefix,
      reportIncludesVersion,
      reportContainsToken,
      length: reportStartsWithPrefix ? text.length : null,
      clipboardRestore,
      clipboardRestored,
      clipboardChangedSafely,
      clipboardDispositionSafe,
      interactionErrorKind,
      toasts: toastTexts,
    },
  );
}
/** Reads the app's own log file through the native log-dir command. */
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

async function errorRecovery({ page, check }) {
  // Load songs first so the list has an "Updated …" line to format.
  await page.evaluate(`location.hash = "#/library/songs"; return true;`);
  await waitFor(page, `document.querySelector(".library-track-row")`);
  await page.evaluate(`location.hash = "#/settings"; return true;`);
  await waitFor(page, `document.querySelector(".settings-section")`);
  // A real render failure in one view. The Library view formats its "Updated"
  // time with a formatter made once at import, so the `format` getter throws
  // only for formatters that predate this injection. Formatters made since
  // (the Titlebar and Home views make theirs per render) still work, so only
  // the Library view fails to render. Both are restored exactly in `finally`.
  await page.evaluate(`
    const proto = Intl.DateTimeFormat.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "format");
    const Original = Intl.DateTimeFormat;
    const created = new WeakSet();
    const Tracked = function DateTimeFormat(locales, options) {
      const formatter = new Original(locales, options);
      created.add(formatter);
      return formatter;
    };
    Tracked.prototype = Original.prototype;
    Tracked.supportedLocalesOf = Original.supportedLocalesOf;
    window.__ARLET_E2E_INTL__ = { descriptor, Original };
    Object.defineProperty(proto, "format", {
      configurable: true,
      get() {
        if (!created.has(this)) throw new Error("e2e-render-marker");
        return descriptor.get.call(this);
      },
    });
    Intl.DateTimeFormat = Tracked;
    location.hash = "#/library/songs";
    return true;`);
  let contained = false;
  let shellKept = false;
  let recovered = false;
  try {
    contained = await waitFor(
      page,
      `[...document.querySelectorAll(".content-area h2")].some((node) => node.textContent.includes("couldn't be shown"))`,
    );
    shellKept = await page.evaluate(
      `return Boolean(document.querySelector(".player-bar") && document.querySelector(".sidebar-link") && document.querySelector('[aria-label="Sleep timer"]'));`,
    );
  } finally {
    await page.evaluate(`
      const saved = window.__ARLET_E2E_INTL__;
      if (saved) {
        Object.defineProperty(Intl.DateTimeFormat.prototype, "format", saved.descriptor);
        Intl.DateTimeFormat = saved.Original;
        delete window.__ARLET_E2E_INTL__;
      }
      return true;`);
  }
  await page.evaluate(`
    [...document.querySelectorAll(".content-area button")]
      .find((node) => node.textContent.trim() === "Try again")
      ?.click();
    return true;`);
  recovered = await waitFor(
    page,
    `document.querySelector(".library-track-row")`,
  );
  check(
    "a page that fails to render is contained, and Try again recovers it",
    contained && shellKept && recovered,
    { contained, shellKept, recovered },
  );

  // Errors nothing catches still reach the log for support reports.
  await page.evaluate(`
    setTimeout(() => {
      throw new Error("e2e-uncaught-marker");
    }, 0);
    Promise.reject(new Error("e2e-rejection-marker"));
    return true;`);
  let log = "";
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    log = await readAppLog(page);
    if (
      log.includes("e2e-uncaught-marker") &&
      log.includes("e2e-rejection-marker")
    ) {
      break;
    }
    await sleep(250);
  }
  check(
    "render failures and uncaught errors are written to arlet.log",
    log.includes("Page failed to render (library): e2e-render-marker") &&
      log.includes("Uncaught error: e2e-uncaught-marker") &&
      log.includes("Unhandled promise rejection: e2e-rejection-marker"),
    {
      render: log.includes("e2e-render-marker"),
      uncaught: log.includes("e2e-uncaught-marker"),
      rejection: log.includes("e2e-rejection-marker"),
    },
  );
}

const STATUS = `document.querySelector(".titlebar-status")`;
const EXPIRED = `document.querySelector(".session-expired-notice")`;
const ERROR_TOAST = `document.querySelector(".action-toast:not(.action-toast-success)")`;

/** Opens the connection menu and picks the item with this text. */
async function chooseConnectionAction(page, label) {
  await page.evaluate(`${STATUS}?.click(); return true;`);
  const item = `[...document.querySelectorAll(".connection-popover [role=menuitem]")].find((node) => node.textContent.trim() === ${JSON.stringify(label)} && !node.disabled)`;
  if (!(await waitFor(page, item))) return false;
  await page.evaluate(`${item}.click(); return true;`);
  return true;
}

const clickNoticeSignIn = (page) =>
  page.evaluate(`
    [...document.querySelectorAll(".session-expired-notice button")]
      .find((node) => node.textContent.trim() === "Sign in again")?.click();
    return true;`);

const statusFocused = (page) =>
  page.evaluate(`return document.activeElement === ${STATUS};`);

async function connectionMenu({ page, check }) {
  await fixtureCall(page, "reset");
  await page.evaluate(`location.hash = "#/home"; return true;`);
  await waitFor(page, `${STATUS}?.textContent.includes("Connected")`);
  try {
    // A dropped token expires the session without waiting for a probe.
    await fixtureCall(page, "configure", [{ rejectMeStatus: 403 }]);
    await page.evaluate(
      `window.MusicKit.getInstance().isAuthorized = false; return true;`,
    );
    const refreshed = await chooseConnectionAction(page, "Refresh this page");
    const focusAfterRefresh = await statusFocused(page);
    const expired = await waitFor(page, EXPIRED, 10_000);
    const shown = await page.evaluate(`
      const dot = document.querySelector(".titlebar-status .status-dot");
      return {
        status: ${STATUS}?.textContent.trim() ?? null,
        green: dot?.classList.contains("status-ready") ?? null,
        notice: ${EXPIRED}?.textContent ?? "",
      };`);
    check(
      "an expired sign-in shows no green dot and warns what signing in clears",
      expired &&
        shown.status === "Sign in needed" &&
        shown.green === false &&
        shown.notice.includes("clears saved library data, pins, and queue"),
      { expired, ...shown },
    );

    await fixtureCall(page, "configure", [{ rejectAuthorize: true }]);
    await page.evaluate(`
      for (const button of document.querySelectorAll('.action-toast button[aria-label="Dismiss"]')) button.click();
      return true;`);
    await waitFor(page, `!${ERROR_TOAST}`);
    const chosen = await chooseConnectionAction(page, "Sign in again");
    const focusAfterSignIn = await statusFocused(page);
    const toast = await waitFor(page, ERROR_TOAST, 10_000);
    check(
      "a failed Sign in again from the connection menu shows an error toast",
      chosen && toast,
      { chosen, toast },
    );
    check(
      "focus returns to the connection button after a menu action",
      refreshed && focusAfterRefresh && chosen && focusAfterSignIn,
      { refreshed, focusAfterRefresh, chosen, focusAfterSignIn },
    );
  } finally {
    await fixtureCall(page, "configure", [
      { rejectMeStatus: 0, rejectAuthorize: false },
    ]);
    if (await page.evaluate(`return Boolean(${EXPIRED});`)) {
      await waitFor(
        page,
        `[...document.querySelectorAll(".session-expired-notice button")].some((node) => node.textContent.trim() === "Sign in again" && !node.disabled)`,
      );
      await clickNoticeSignIn(page);
    }
    const restored = await waitFor(
      page,
      `!${EXPIRED} && ${STATUS}?.textContent.includes("Connected")`,
      15_000,
    );
    check("the connection menu checks leave Arlet signed in", restored, {
      restored,
    });
    // Signing in again parks or clears the queue.
    await leaveNoParkedQueue(page);
  }
}

/** Search, playlist dialogs, and the support report, through the real UI. */
const PLAY_STATE = "window.MusicKit.getInstance().playbackState";
const BAR_PLAY = `document.querySelector(".player-bar .play-button")`;

async function openAlbumRows(page) {
  await page.evaluate(`location.hash = "#/album/album-1"; return true;`);
  return waitFor(
    page,
    `document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album" && document.querySelectorAll(".library-track-row").length >= 3`,
  );
}

/**
 * Failure modes: MusicKit ignores the second play() of a double-click, so
 * nothing sounds; a loading song reads as stopped, so Space starts it.
 */
async function startingSongs({ page, check }) {
  await fixtureCall(page, "reset");
  const rows = await openAlbumRows(page);
  await page.evaluate(`
    document.querySelector(".library-track-row")?.click();
    await new Promise((resolve) => setTimeout(resolve, 120));
    document.querySelector(".library-track-row")?.click();
    return true;
  `);
  await sleep(1500);
  const state = await page.evaluate(`return ${PLAY_STATE};`);
  const label = await page.evaluate(
    `return ${BAR_PLAY}?.getAttribute("aria-label") ?? null;`,
  );
  check(
    "a double-click on a song leaves it playing",
    rows && state === 2 && label === "Pause",
    {
      state,
      label,
      transitions: (await fixtureCall(page, "snapshot")).transitions.map(
        (item) => item.type,
      ),
    },
  );

  await fixtureCall(page, "configure", [{ prepareDelayMs: 1500 }]);
  await page.evaluate(`
    document.querySelectorAll(".library-track-row")[2]?.click();
    return true;
  `);
  await sleep(500);
  const spinning = await page.evaluate(
    `return Boolean(${BAR_PLAY}?.querySelector(".spin"));`,
  );
  await page.evaluate(`
    document.activeElement?.blur();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
    );
    return true;
  `);
  await sleep(2000);
  const paused = await page.evaluate(`return {
    state: ${PLAY_STATE},
    label: ${BAR_PLAY}?.getAttribute("aria-label") ?? null,
  };`);
  check(
    "a loading song shows loading, and Space keeps it from sounding",
    spinning && paused.state !== 2 && paused.label === "Play",
    { spinning, paused },
  );
  await fixtureCall(page, "reset");
}

/** Failure mode: a refresh that fails over a complete list says nothing. */
async function failedRefresh({ page, check }) {
  await fixtureCall(page, "reset");
  await page.evaluate(`location.hash = "#/library/songs"; return true;`);
  const listed = await waitFor(
    page,
    `document.querySelector(".library-track-row, .song-row-shell")`,
  );
  await sleep(500);
  await page.evaluate(`
    for (const button of document.querySelectorAll(".action-toast button")) button.click();
    return true;`);
  await fixtureCall(page, "configure", [
    { rejectPaths: ["/v1/me/library/songs"] },
  ]);
  await page.evaluate(`
    document.activeElement?.blur();
    document.body.dispatchEvent(
      new KeyboardEvent("keydown", { key: "F5", bubbles: true, cancelable: true }),
    );
    return true;`);
  // A toast, or the page's own error text: either says what happened.
  const said = await waitFor(
    page,
    `document.querySelector(".action-toast:not(.action-toast-success)") || document.body.innerText.includes("Fixture request rejected")`,
    8000,
  );
  await fixtureCall(page, "configure", [{ rejectPaths: [] }]);
  check(
    "a failed refresh of a loaded library list is reported",
    listed && said,
    { listed, said },
  );
  await fixtureCall(page, "reset");
}

/** Every library playlist page, dialog focus, error text, and fast closing. */
async function playlistDialogChecks({ page, check }) {
  const fresh = async (options = {}) => {
    await page.evaluate(`
      localStorage.removeItem("arlet.library.view.v1");
      for (const section of ["playlists", "playlist-folder:root"]) {
        await window.__TAURI_INTERNALS__.invoke("library_cache_clear_section", {
          scope: "current-account",
          section,
        });
      }
      return true;`);
    await page.evaluate(`location.hash = "#/home"; return true;`);
    const loaded = await reloadWithFixtureOptions(page, options);
    const connected = await waitFor(
      page,
      `document.querySelector(".titlebar-status")?.textContent.includes("Connected")`,
      15_000,
    );
    return loaded && connected;
  };
  const manyLoaded = await fresh({
    manyPlaylists: true,
    delayPaths: ["offset=100"],
    delayMs: 800,
  });
  const opened = await clickMenuItem(page, "song-a", "add-to-playlist");
  const dialog = await waitFor(
    page,
    `document.querySelector(".playlist-dialog-backdrop")`,
    20_000,
  );
  const first = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-option")].some((node) => node.textContent.includes("Many Playlist 001"))`,
    20_000,
  );
  const loadingLine = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-feedback[role='status']")].some((node) => node.textContent.includes("Loading playlists"))`,
    5_000,
  );
  const last = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-option")].some((node) => node.textContent.includes("Many Playlist 120"))`,
    20_000,
  );
  const optionCount = await page.evaluate(
    `return document.querySelectorAll(".playlist-dialog-option").length;`,
  );
  check(
    "Add to playlist lists every library playlist page, with a loading line while more arrive",
    manyLoaded &&
      opened &&
      dialog &&
      first &&
      loadingLine &&
      last &&
      optionCount === 120,
    { manyLoaded, opened, dialog, first, loadingLine, last, optionCount },
  );
  await page.evaluate(`
    document.querySelector('[aria-label="Close playlist dialog"]')?.click();
    return true;`);
  await waitFor(page, `!document.querySelector(".playlist-dialog-backdrop")`);

  const failedLoaded = await fresh({});
  const failedOpened = await clickMenuItem(page, "song-a", "add-to-playlist");
  const failedDialog = await waitFor(
    page,
    `document.querySelector(".playlist-dialog-backdrop")`,
    20_000,
  );
  const optionShown = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-option")].some((node) => node.textContent.includes("Fixture Playlist"))`,
    20_000,
  );
  await page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const native = api.music;
    window.__ARLET_E2E_DIALOG__ = { api, native };
    api.music = async (path, query, options) => {
      if (String(path).includes("/playlists/") && String(path).includes("/tracks")) {
        throw new Error(
          "music-user-token=supersecretvalue123456 " + "eyJ" + "a".repeat(450),
        );
      }
      return native(path, query, options);
    };
    return true;`);
  let failedFocus = false;
  let failedState = null;
  try {
    const focused = await page.evaluate(`
      const option = [...document.querySelectorAll(".playlist-dialog-option")]
        .find((node) => node.textContent.includes("Fixture Playlist"));
      option?.focus();
      return document.activeElement === option;`);
    await page.evaluate(`
      [...document.querySelectorAll(".playlist-dialog-option")]
        .find((node) => node.textContent.includes("Fixture Playlist"))
        ?.click();
      return true;`);
    const errorShown = await waitFor(
      page,
      `document.querySelector(".playlist-dialog-error")?.textContent.length > 0`,
      5_000,
    );
    await sleep(200);
    failedState = await page.evaluate(`
      const option = [...document.querySelectorAll(".playlist-dialog-option")]
        .find((node) => node.textContent.includes("Fixture Playlist"));
      const error = document.querySelector(".playlist-dialog-error");
      const text = error?.textContent ?? "";
      return {
        focused: document.activeElement === option,
        disabled: option?.disabled ?? null,
        ariaDisabled: option?.getAttribute("aria-disabled") ?? null,
        text,
        hasSecret: text.includes("supersecret") || text.includes("eyJ"),
        hasRedacted: text.includes("[REDACTED]"),
        length: text.length,
      };`);
    failedFocus = focused && errorShown;
  } finally {
    await page.evaluate(`
      const patch = window.__ARLET_E2E_DIALOG__;
      if (patch) patch.api.music = patch.native;
      delete window.__ARLET_E2E_DIALOG__;
      document.querySelector('[aria-label="Close playlist dialog"]')?.click();
      return true;`);
    await waitFor(page, `!document.querySelector(".playlist-dialog-backdrop")`);
  }
  check(
    "a failed playlist add keeps focus, stays operable, and shows short redacted text",
    failedLoaded &&
      failedOpened &&
      failedDialog &&
      optionShown &&
      failedFocus &&
      failedState?.focused === true &&
      failedState.disabled === false &&
      failedState.ariaDisabled === null &&
      failedState.hasSecret === false &&
      failedState.hasRedacted === true &&
      failedState.length <= 500,
    {
      failedLoaded,
      failedOpened,
      failedDialog,
      optionShown,
      failedFocus,
      failedState,
    },
  );

  const busyLoaded = await fresh({});
  await clickMenuItem(page, "song-a", "add-to-playlist");
  await waitFor(
    page,
    `document.querySelector(".playlist-dialog-backdrop")`,
    20_000,
  );
  await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-option")].some((node) => node.textContent.includes("Fixture Playlist"))`,
    20_000,
  );
  await fixtureCall(page, "configure", [{ holdPlaylistAdd: true }]);
  await page.evaluate(`
    [...document.querySelectorAll(".playlist-dialog-option")]
      .find((node) => node.textContent.includes("Fixture Playlist"))
      ?.click();
    return true;`);
  const adding = await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-feedback[role='status']")].some((node) => node.textContent.includes("Adding…"))`,
    5_000,
  );
  const stillOpen = await page.evaluate(
    `return Boolean(document.querySelector(".playlist-dialog-backdrop"));`,
  );
  await fixtureCall(page, "configure", [{ holdPlaylistAdd: false }]);
  const released = await fixtureCall(page, "releasePlaylistAdd");
  const closedDuring = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
    10_000,
  );
  const addedNotice = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Added 1 song to") && node.textContent.includes("Fixture Playlist"))`,
    5_000,
  );
  check(
    "Add to playlist shows Adding… while busy, then closes with a notice",
    busyLoaded &&
      adding &&
      stillOpen &&
      released === 1 &&
      closedDuring &&
      addedNotice,
    { busyLoaded, adding, stillOpen, released, closedDuring, addedNotice },
  );

  const fastLoaded = await fresh({});
  await clickMenuItem(page, "song-b", "add-to-playlist");
  await waitFor(
    page,
    `document.querySelector(".playlist-dialog-backdrop")`,
    20_000,
  );
  await waitFor(
    page,
    `[...document.querySelectorAll(".playlist-dialog-option")].some((node) => node.textContent.includes("Fixture Playlist"))`,
    20_000,
  );
  await page.evaluate(`
    [...document.querySelectorAll(".playlist-dialog-footer button")]
      .find((node) => node.textContent.includes("New playlist"))
      ?.click();
    return true;`);
  await waitFor(
    page,
    `document.querySelector(".playlist-dialog-form input[type='text']")`,
  );
  await typeInto(
    page,
    ".playlist-dialog-form input[type='text']",
    "Fast Create",
  );
  await page.evaluate(`
    const api = window.MusicKit.getInstance().api;
    const native = api.music;
    window.__ARLET_E2E_DIALOG__ = { api, native };
    api.music = async (path, query, options) => {
      const method = String(
        options?.method ?? options?.fetchOptions?.method ?? "GET",
      ).toUpperCase();
      if (method === "GET" && String(path).split("?")[0] === "/v1/me/library/playlists") {
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
      return native(path, query, options);
    };
    return true;`);
  const mark = (await fixtureCall(page, "snapshot")).requests.length;
  const submittedAt = Date.now();
  await page.evaluate(
    `document.querySelector(".playlist-dialog-form").requestSubmit(); return true;`,
  );
  const fastClosed = await waitFor(
    page,
    `!document.querySelector(".playlist-dialog-backdrop")`,
    5_000,
  );
  const closedAt = Date.now();
  const createdNotice = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Created") && node.textContent.includes("Fast Create"))`,
    3_000,
  );
  const listDone = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().requests.slice(${mark}).some((request) => request.method === "GET" && request.path.split("?")[0] === "/v1/me/library/playlists" && request.completedAt)`,
    6_000,
  );
  const listRequest = (await requestsSince(page, mark)).find(
    (request) =>
      request.method === "GET" &&
      request.path.split("?")[0] === "/v1/me/library/playlists",
  );
  await page.evaluate(`
    const patch = window.__ARLET_E2E_DIALOG__;
    if (patch) patch.api.music = patch.native;
    delete window.__ARLET_E2E_DIALOG__;
    return true;`);
  check(
    "creating a playlist closes and confirms before its list reload finishes",
    fastLoaded &&
      fastClosed &&
      createdNotice &&
      closedAt - submittedAt < 900 &&
      listDone &&
      listRequest?.completedAt > closedAt,
    {
      fastLoaded,
      fastClosed,
      createdNotice,
      closeMs: closedAt - submittedAt,
      listDone,
      listCompletedAt: listRequest?.completedAt ?? null,
      closedAt,
    },
  );
  await fixtureCall(page, "reset");
}

/** A user's Play next and Play later say so unless Playing Next is open. */
async function queueInsertNotices({ page, check }) {
  await fixtureCall(page, "reset");
  const played = await clickMenuItem(page, "song-a", "play-now");
  const playing = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track A"`,
    10_000,
  );
  const playNext = await clickMenuItem(page, "song-b", "play-next");
  const nextNotice = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Added 1 song to Playing Next."))`,
    8_000,
  );
  await page.evaluate(`
    for (const button of document.querySelectorAll(".action-toast button")) button.click();
    return true;`);
  const playLater = await clickMenuItem(page, "song-c", "play-later");
  const laterNotice = await waitFor(
    page,
    `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Added 1 song to Playing Next."))`,
    8_000,
  );
  check(
    "a user's Play next and Play later say they were added to Playing Next",
    played && playing && playNext && nextNotice && playLater && laterNotice,
    { played, playing, playNext, nextNotice, playLater, laterNotice },
  );
  await page.evaluate(`
    for (const button of document.querySelectorAll(".action-toast button")) button.click();
    return true;`);
  const drawer = await openQueueDrawer(page);
  const before = (await fixtureCall(page, "snapshot")).queue.items.length;
  const quietAdd = await clickMenuItem(page, "song-d", "play-later");
  const queued = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().queue.items.length === ${before + 1}`,
    8_000,
  );
  await sleep(300);
  const named = await page.evaluate(
    `return [...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Playing Next"));`,
  );
  check(
    "no Playing Next notice appears while its panel is open",
    drawer && quietAdd && queued && !named,
    { drawer, quietAdd, queued, named },
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Close Playing Next"]')?.click();
    return true;`);
  await fixtureCall(page, "reset");
}

export async function runFlows({ page, check }) {
  for (const scenario of [
    searchAndPlay,
    startingSongs,
    failedRefresh,
    addToPlaylist,
    createPlaylist,
    playlistDialogChecks,
    queueInsertNotices,
    supportReport,
    errorRecovery,
    connectionMenu,
  ]) {
    try {
      await page.evaluate(
        'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;',
      );
      await scenario({ page, check });
    } catch (error) {
      check(
        `${scenario.name} completes`,
        false,
        String(error?.message ?? error),
      );
    }
  }
  await page.evaluate(`location.hash = "#/home"; return true;`);
}
