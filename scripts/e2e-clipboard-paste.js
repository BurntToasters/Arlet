#!/usr/bin/env node

/*
 * Context-menu Paste. Failure modes guarded:
 *  - Paste is missing or disabled on an editable field, or the text never
 *    reaches the input.
 *  - A synthetic click reads the clipboard; only a trusted user gesture may.
 *  - The generic clipboard-manager read permission survived the hardening, so
 *    any script in the window can read silently again.
 *  - The bundle still imports the plugin read, or the capability lacks ours.
 *  - Paste leaves the input, menu, focus, or the tester's clipboard dirty.
 *  - A clipboard that cannot be borrowed leaves Arlet's half unproven, or the
 *    stand-in lets a real read through.
 */

// In a dialog's field the menu must show above the dialog, focus an item that
// can be seen and offer no page navigation; Escape and Tab must leave the
// dialog open. Paste must also work with Enter and Space on the item, whose
// click is only trusted when the menu lets the button handle the key.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { borrowClipboard, restoreClipboard } from "./e2e-clipboard.js";
import { fixtureCall, sleep, waitFor as pollFor } from "./e2e-helpers.js";

const ASSET_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "dist",
  "assets",
);
const KNOWN_TEXT = "Arlet E2E paste 7f3c";
const INPUT = ".sidebar-search input";
const PASTE_ITEM = `.context-menu [data-menu-item="paste"]:not(:disabled)`;
const PASTE_ITEM_READY = `document.querySelector(${JSON.stringify(PASTE_ITEM)})`;
const NAME_FIELD = ".playlist-dialog-form input[type='text']";
const NAME_FIELD_NODE = `document.querySelector(${JSON.stringify(NAME_FIELD)})`;
const MENU_GONE = `!document.querySelector(".context-menu")`;
// None of these belong over a dialog.
const PAGE_ITEMS = [
  "back",
  "forward",
  "refresh",
  "search",
  "settings",
  "new-playlist",
  "new-folder",
];

const waitFor = (page, expression, timeoutMs = 4000) =>
  pollFor(page, expression, timeoutMs, 50);

/** Adds the failing step to a DevTools error so the report names it. */
async function step(label, work) {
  try {
    return await work;
  } catch (error) {
    throw new Error(`${label}: ${error?.message ?? error}`);
  }
}

/** Reads a numeric point from an on-page element, or null when absent. */
function centerOf(page, selector) {
  return page.evaluate(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  `);
}

/** Built entrypoints that still import the generic plugin clipboard read. */
function pluginReadAssets() {
  return fs
    .readdirSync(ASSET_DIR)
    .filter((file) => file.endsWith(".js"))
    .filter((file) =>
      fs
        .readFileSync(path.join(ASSET_DIR, file), "utf8")
        .includes("plugin:clipboard-manager|read_text"),
    );
}

async function clickAt(page, point, button = "left") {
  const buttons = button === "right" ? 2 : 1;
  await page.send("Input.dispatchMouseEvent", {
    type: "mousePressed",
    x: point.x,
    y: point.y,
    button,
    buttons,
    clickCount: 1,
  });
  await page.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: point.x,
    y: point.y,
    button,
    buttons: 0,
    clickCount: 1,
  });
  await sleep(150);
}

/** Reads the clipboard through the same command the Paste action uses. */
function readPasteClipboard(page) {
  return page.evaluate(
    `try {
      return {
        ok: true,
        text: await window.__TAURI_INTERNALS__.invoke("paste_clipboard_text"),
      };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
    }`,
    { timeoutMs: 3000 },
  );
}

/** Seeds the fixture text through the still-allowed native write command. */
function seedClipboard(page) {
  return page.evaluate(
    `let lastError = null;
    for (let attempt = 1; attempt <= 10; attempt += 1) {
      try {
        await window.__TAURI_INTERNALS__.invoke(
          "plugin:clipboard-manager|write_text",
          { text: ${JSON.stringify(KNOWN_TEXT)} },
        );
        return { ok: true, attempts: attempt };
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 300);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    return { ok: false, error: lastError };`,
    { timeoutMs: 5000 },
  );
}

/** Focuses and clears a text field, returning whether it owns focus. */
function focusInput(page, selector = INPUT) {
  return page.evaluate(`
    const input = document.querySelector(${JSON.stringify(selector)});
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    setter.call(input, "");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    return document.activeElement === input;
  `);
}

/** A real key press through DevTools; `typed` is what the key types. */
async function pressKey(page, key, keyCode, { code = key, typed } = {}) {
  const common = { key, code, windowsVirtualKeyCode: keyCode };
  await page.send("Input.dispatchKeyEvent", {
    type: typed ? "keyDown" : "rawKeyDown",
    text: typed,
    ...common,
  });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
}

async function openNameDialog(page) {
  await page.evaluate(`
    window.dispatchEvent(new CustomEvent("arlet:playlist-dialog", { detail: { mode: "create", tracks: [] } }));
    return true;`);
  return waitFor(page, `document.activeElement === ${NAME_FIELD_NODE}`);
}

async function closeNameDialog(page) {
  await page.evaluate(`
    document.querySelector('[aria-label="Close playlist dialog"]')?.click();
    return true;`);
  return waitFor(page, `!document.querySelector(".playlist-dialog-backdrop")`);
}

async function rightClickField(page, selector) {
  const point = await centerOf(page, selector);
  if (!point) return false;
  await clickAt(page, point, "right");
  return waitFor(page, `document.querySelector(".context-menu")`);
}

async function menuOverDialog(page, check) {
  const opened = await openNameDialog(page);
  try {
    const shown = opened && (await rightClickField(page, NAME_FIELD));
    const menu = await page.evaluate(`
      const onTop = (node) => {
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      };
      const active = document.activeElement;
      return {
        items: [...document.querySelectorAll(".context-menu [data-menu-item]")].map((node) => node.dataset.menuItem),
        focusedInMenu: Boolean(active?.closest(".context-menu")),
        focusedOnTop: onTop(active),
        pasteOnTop: onTop(document.querySelector(${JSON.stringify(PASTE_ITEM)})),
      };`);
    await pressKey(page, "Escape", 27);
    const escaped = await waitFor(
      page,
      `${MENU_GONE} && document.activeElement === ${NAME_FIELD_NODE}`,
    );
    await rightClickField(page, NAME_FIELD);
    await pressKey(page, "Tab", 9);
    const tabbed = await waitFor(
      page,
      `${MENU_GONE} && document.activeElement === ${NAME_FIELD_NODE}`,
    );
    check(
      "the menu of a dialog's field shows above the dialog without page items",
      shown &&
        menu.focusedInMenu &&
        menu.focusedOnTop &&
        menu.pasteOnTop &&
        !menu.items.some((item) => PAGE_ITEMS.includes(item)),
      { opened, shown, ...menu },
    );
    check(
      "Escape and Tab close that menu and leave focus in the dialog",
      escaped && tabbed,
      { escaped, tabbed },
    );
  } finally {
    await closeNameDialog(page);
  }
}

/** Opens the field's menu, arrows to Paste and activates it with one key. */
async function pasteByKey(page, selector, key, keyCode, options) {
  const focused = await focusInput(page, selector);
  const shown = await rightClickField(page, selector);
  const onPaste = `document.activeElement?.matches(${JSON.stringify(PASTE_ITEM)})`;
  for (let press = 0; press < 12; press += 1) {
    if (await page.evaluate(`return Boolean(${onPaste});`)) break;
    await pressKey(page, "ArrowDown", 40);
  }
  const reached = await page.evaluate(`return Boolean(${onPaste});`);
  if (reached) await pressKey(page, key, keyCode, options);
  const inserted = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(selector)})?.value === ${JSON.stringify(KNOWN_TEXT)}`,
    5000,
  );
  await focusInput(page, selector);
  return { focused, shown, reached, inserted };
}

async function keyboardPaste(page, check) {
  const enter = await pasteByKey(page, INPUT, "Enter", 13, { typed: "\r" });
  let space;
  try {
    const opened = await openNameDialog(page);
    space = {
      opened,
      ...(await pasteByKey(page, NAME_FIELD, " ", 32, {
        code: "Space",
        typed: " ",
      })),
    };
  } finally {
    await closeNameDialog(page);
  }
  check("Enter on the Paste item inserts the clipboard text", enter.inserted, {
    ...enter,
  });
  check(
    "Space on the Paste item inserts the clipboard text in a dialog's field",
    space.opened && space.inserted,
    { ...space },
  );
  return { enter, space };
}

const PREVIOUS_EMPTY = /contents were not available|clipboard is empty/i;

/** What may be recorded about a clipboard read: never what it returned. */
const readSummary = (read) => ({
  ok: read.ok === true,
  error: read.error ?? null,
  hadText: read.ok === true && typeof read.text === "string",
  previousEmpty: PREVIOUS_EMPTY.test(read.error ?? ""),
});

const hasTextKey = (value) =>
  value !== null &&
  typeof value === "object" &&
  (Object.hasOwn(value, "text") || Object.values(value).some(hasTextKey));

/** Seeds the fixture text and drives Paste; returns what the artifact records. */
async function seedAndPaste(page, check) {
  const seeded = await seedClipboard(page);
  check("the clipboard write permission seeds the fixture text", seeded.ok, {
    seeded,
  });
  if (!seeded.ok) return { seeded };

  const seededRead = await readPasteClipboard(page);
  const seedMatches = seededRead.ok === true && seededRead.text === KNOWN_TEXT;
  check(
    "the paste command returns the seeded clipboard text",
    seedMatches,
    readSummary(seededRead),
  );
  const seedVerified = readSummary(seededRead);
  if (!seedMatches) return { seeded, seedVerified };

  return { seeded, seedVerified, ...(await drivePaste(page, check)) };
}

/**
 * Answers the paste command in the page with the fixture text, so the clipboard
 * is neither read nor written. A probe command shows the answer is in place
 * before the paste command is ever sent.
 */
function standInForClipboard(page) {
  return page.evaluate(`
    const saved = window.fetch;
    window.__ARLET_E2E_PASTE_FETCH__ = saved;
    window.fetch = (input, init) => {
      const url = new URL(String(input?.url ?? input), location.href);
      const command = decodeURIComponent(url.pathname.slice(1));
      if (url.hostname !== "ipc.localhost" || !["paste_clipboard_text", "e2e_probe"].includes(command)) {
        return saved.call(window, input, init);
      }
      return Promise.resolve(new Response(${JSON.stringify(JSON.stringify(KNOWN_TEXT))}, {
        headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
      }));
    };
    try {
      return (await window.__TAURI_INTERNALS__.invoke("e2e_probe")) === ${JSON.stringify(KNOWN_TEXT)};
    } catch {
      return false;
    }`);
}

const endStandIn = (page) =>
  page.evaluate(`
    if (window.__ARLET_E2E_PASTE_FETCH__) window.fetch = window.__ARLET_E2E_PASTE_FETCH__;
    delete window.__ARLET_E2E_PASTE_FETCH__;
    return true;`);

/** The Paste clicks and keys, with a read that will return the fixture text. */
async function drivePaste(page, check) {
  const focused = await step("focus input", focusInput(page));
  const inputPoint = await step("input point", centerOf(page, INPUT));
  if (!focused || !inputPoint) {
    check("clipboard paste can focus the text field", false, {
      focused,
      inputPoint,
    });
    return {};
  }

  // 1. A synthetic click closes the menu but must not read or insert anything.
  await step("right click input", clickAt(page, inputPoint, "right"));
  const untrustedMenu = await step(
    "wait for paste item",
    waitFor(page, PASTE_ITEM_READY),
  );
  const untrustedClicked = untrustedMenu
    ? await step(
        "synthetic paste click",
        page.evaluate(`
        const item = document.querySelector(${JSON.stringify(PASTE_ITEM)});
        if (!item) return false;
        item.click();
        return true;
      `),
      )
    : false;
  await sleep(300);
  const untrustedLength = await step(
    "read input after synthetic click",
    page.evaluate(
      `return document.querySelector(${JSON.stringify(INPUT)})?.value.length ?? null;`,
    ),
  );
  const untrusted = { untrustedMenu, untrustedClicked, untrustedLength };
  check(
    "a synthetic Paste click does not read the clipboard",
    untrustedMenu && untrustedClicked && untrustedLength === 0,
    untrusted,
  );
  await waitFor(page, `!document.querySelector(".context-menu")`, 2000);

  // 2. A real click pastes the seeded text into the focused field.
  await focusInput(page);
  await clickAt(page, inputPoint, "right");
  const pasteMenu = await waitFor(page, PASTE_ITEM_READY);
  const pastePoint = await centerOf(page, PASTE_ITEM);
  if (pasteMenu && pastePoint) await clickAt(page, pastePoint);
  const pasted = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(INPUT)})?.value === ${JSON.stringify(KNOWN_TEXT)}`,
    5000,
  );
  // Only compared in the page: a wrong value could be the owner's clipboard.
  const inputMatches = await page.evaluate(
    `return document.querySelector(${JSON.stringify(INPUT)})?.value === ${JSON.stringify(KNOWN_TEXT)};`,
  );
  const focusAfterPaste = await page.evaluate(
    `return document.activeElement === document.querySelector(${JSON.stringify(INPUT)});`,
  );
  check(
    "a trusted Paste click inserts the clipboard text",
    pasteMenu && pasted && inputMatches,
    { pasteMenu, pasted, inputMatches },
  );
  check("Paste returns focus to the text field", focusAfterPaste, {
    focusAfterPaste,
  });

  // 3. The same from the keyboard.
  const keyboard = await step("keyboard paste", keyboardPaste(page, check));

  // 4. Leave the next scenario a clean field and menu.
  await page.evaluate(`
    const input = document.querySelector(${JSON.stringify(INPUT)});
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      ).set;
      setter.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.blur();
    }
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    return true;
  `);
  return {
    untrusted,
    paste: { pasteMenu, pasted, inputMatches, focusAfterPaste },
    keyboard,
  };
}

async function pasteChecks(page, check, artifactDir, recorded) {
  await fixtureCall(page, "reset");
  await page.evaluate(`location.hash = "#/home"; return true;`);
  const shellReady = await waitFor(
    page,
    `document.querySelector(".app-shell .player-bar")`,
    12_000,
  );
  const inputReady = await waitFor(
    page,
    `document.querySelector(${JSON.stringify(INPUT)})`,
    8000,
  );
  check(
    "clipboard paste has a ready shell and text field",
    shellReady && inputReady,
    {
      shellReady,
      inputReady,
    },
  );
  if (!shellReady || !inputReady) return;

  // The generic plugin read must be gone: any script in the main window could
  // otherwise read the clipboard without a gesture.
  const pluginRead = await page.evaluate(`
    try {
      await window.__TAURI_INTERNALS__.invoke("plugin:clipboard-manager|read_text");
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
    }
  `);
  check(
    "the clipboard-manager read permission is not granted",
    pluginRead.ok === false,
    { pluginRead },
  );
  const readImports = pluginReadAssets();
  check(
    "the built bundle has no clipboard-manager read import",
    readImports.length === 0,
    { readImports },
  );

  // Needs no clipboard, so it runs even when the machine refuses reads.
  await menuOverDialog(page, check);

  // An image-only or empty clipboard has no text to preserve. That is not a
  // permission failure; anything else is.
  const previousRead = readSummary(await readPasteClipboard(page));
  check(
    "the paste command can read the clipboard or finds it empty",
    previousRead.ok || previousRead.previousEmpty,
    previousRead,
  );
  if (!previousRead.ok && !previousRead.previousEmpty) return;

  const clipboard = await borrowClipboard(page);
  if (!clipboard.writable) {
    check("the paste checks are skipped to keep what the owner copied", true, {
      skipped: clipboard.reason,
      kind: clipboard.kind,
    });
    // Arlet's half needs no clipboard: the same clicks with a stand-in read.
    try {
      const standingIn = await standInForClipboard(page);
      check(
        "the paste command can be answered without the clipboard",
        standingIn,
        {
          standingIn,
        },
      );
      if (!standingIn) return;
      const outcome = await drivePaste(page, check);
      recorded.push(outcome);
      fs.writeFileSync(
        path.join(artifactDir, "clipboard-paste.json"),
        `${JSON.stringify({ standIn: true, pluginRead, readImports, previousRead, ...outcome }, null, 2)}\n`,
      );
    } finally {
      await endStandIn(page);
    }
    return;
  }

  let outcome;
  let clipboardRestore;
  try {
    outcome = await seedAndPaste(page, check);
  } finally {
    // Restores only while the clipboard still holds this check's text, and
    // keeps the restored text out of clipboard history and cloud sync.
    clipboardRestore = restoreClipboard(clipboard.previous, KNOWN_TEXT);
    check(
      "the clipboard is restored or left safe after Paste",
      ["restored", "cleared", "changed"].includes(clipboardRestore),
      { clipboardRestore, hadPreviousText: clipboard.previous !== null },
    );
  }

  const artifact = {
    knownText: KNOWN_TEXT,
    pluginRead,
    readImports,
    previousRead,
    ...outcome,
    clipboardRestore,
  };
  recorded.push(artifact);
  fs.writeFileSync(
    path.join(artifactDir, "clipboard-paste.json"),
    `${JSON.stringify(artifact, null, 2)}\n`,
  );
}

export async function runClipboardPaste({ page, check, artifactDir }) {
  // Failure modes: a clipboard read, which carries what the owner copied, goes
  // to a check or the artifact as it is, on any path through the scenario.
  const recorded = [];
  const record = (name, passed, detail) => {
    recorded.push(detail);
    check(name, passed, detail);
  };
  try {
    await pasteChecks(page, record, artifactDir, recorded);
  } finally {
    check(
      "clipboard-paste records no clipboard text",
      !recorded.some(hasTextKey),
      { details: recorded.length },
    );
  }
}
