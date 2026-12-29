/* Failure modes live in docs/TESTING.md ("Layout" and "Playback
 * correctness"): shuffle relabelling the playing song, long pinned names,
 * and stray horizontal scrollbars. */

import { fixtureCall, sleep, waitFor } from "./e2e-helpers.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const TITLE = `document.querySelector(".player-bar .player-track-copy strong")?.textContent`;
const BIG_PLAYLIST = "playlist-big";
const EDITABLE_PIN = "playlist-1";
// canEdit false; in the library list only with the artworkGrid control.
const READ_ONLY_PIN = "lib-pl-art-1";
const SHELL_PINS = [EDITABLE_PIN, READ_ONLY_PIN, BIG_PLAYLIST];
const SIDEBAR_PIN = (id) =>
  `document.querySelector('.sidebar-pins button[data-context-id="${id}"]')`;
const LIBRARY_LABELS = [
  "Recently Added",
  "Recently Played",
  "Artists",
  "Albums",
  "Songs",
  "Playlists",
];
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

/** Elements that would show a horizontal scrollbar, with their boxes. */
const OVERFLOW_PROBE = `
  const offenders = [];
  for (const node of document.querySelectorAll("*")) {
    const style = getComputedStyle(node);
    if (!["auto", "scroll"].includes(style.overflowX)) continue;
    if (node.scrollWidth <= node.clientWidth + 1) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    offenders.push({
      tag: node.tagName.toLowerCase(),
      className: String(node.className).slice(0, 80),
      scrollWidth: node.scrollWidth,
      clientWidth: node.clientWidth,
      rect: [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)],
    });
  }
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth + 1) {
    offenders.push({ tag: "html", scrollWidth: root.scrollWidth, clientWidth: root.clientWidth });
  }
  return offenders;
`;

/*
 * Window chrome and sidebar. Failure modes: the rail search icon is dead; at
 * 500px title bar controls are gone or overlap; a press without movement
 * starts a native drag; a drag starts with the button already up, after which
 * Windows ignores every later one; the maximize button looks the same when the
 * window is maximized; the connection popover stays open after Tab; the snap
 * overlay keeps an old scale.
 */

async function withViewport(page, width, height, body, scale = 1) {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: false,
  });
  try {
    await waitFor(page, `window.innerWidth === ${width}`, 3000);
    return await body();
  } finally {
    await page.send("Emulation.clearDeviceMetricsOverride", {});
    await waitFor(page, `window.innerWidth !== ${width}`, 1000);
  }
}

function mouse(page, type, x, y, extra = {}) {
  return page.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
}

const press = (page, x, y, clickCount = 1) =>
  mouse(page, "mousePressed", x, y, { button: "left", clickCount });
const release = (page, x, y, clickCount = 1) =>
  mouse(page, "mouseReleased", x, y, { button: "left", clickCount });
const holdMove = (page, x, y) =>
  mouse(page, "mouseMoved", x, y, { button: "left", buttons: 1 });

/**
 * Answers the listed native commands inside the page and records them, so no
 * real window drag, maximize, or overlay move happens. Always release it.
 */
const holdCommands = (page, commands) =>
  page.evaluate(`
    const held = ${JSON.stringify([...commands, "e2e_probe"])};
    const saved = window.fetch;
    const calls = [];
    window.__ARLET_E2E_IPC__ = { saved, calls };
    window.fetch = (input, init) => {
      const url = new URL(String(input?.url ?? input), location.href);
      const command = decodeURIComponent(url.pathname.slice(1));
      if (url.hostname !== "ipc.localhost" || !held.includes(command)) {
        return saved.call(window, input, init);
      }
      calls.push({ command, body: typeof init?.body === "string" ? init.body : null });
      return Promise.resolve(new Response("null", {
        headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
      }));
    };
    try {
      await window.__TAURI_INTERNALS__.invoke("e2e_probe");
      return calls.some((call) => call.command === "e2e_probe");
    } catch {
      return false;
    }`);

const releaseCommands = (page) =>
  page.evaluate(`
    if (window.__ARLET_E2E_IPC__) window.fetch = window.__ARLET_E2E_IPC__.saved;
    delete window.__ARLET_E2E_IPC__;
    return true;`);

const heldCount = (command) =>
  `window.__ARLET_E2E_IPC__.calls.filter((call) => call.command === "${command}").length`;

async function checkRailSearch(page, check) {
  await page.evaluate(
    `location.hash = "#/home"; document.activeElement?.blur(); return true;`,
  );
  await withViewport(page, 960, 700, async () => {
    const button = await page.evaluate(`
      const node = document.querySelector(".sidebar-search-open");
      const rect = node?.getBoundingClientRect();
      const x = rect ? rect.left + rect.width / 2 : 0;
      const y = rect ? rect.top + rect.height / 2 : 0;
      return {
        x,
        y,
        label: node?.getAttribute("aria-label") ?? null,
        width: rect?.width ?? 0,
        hit: Boolean(node?.contains(document.elementFromPoint(x, y))),
        fieldHidden: document.querySelector(".sidebar-search input")?.getClientRects().length === 0,
      };`);
    await press(page, button.x, button.y);
    await release(page, button.x, button.y);
    const opened = await waitFor(
      page,
      `location.hash.startsWith("#/search") && document.activeElement === document.querySelector(".search-form input")`,
    );
    check(
      "in the icon rail the search icon is a button that opens Search",
      button.fieldHidden &&
        button.hit &&
        button.width >= 24 &&
        Boolean(button.label) &&
        opened,
      { button, opened },
    );
  });
  await page.evaluate(
    `document.activeElement?.blur(); location.hash = "#/home"; return true;`,
  );
}

async function checkNarrowTitlebar(page, check) {
  await withViewport(page, 500, 700, async () => {
    const layout = await page.evaluate(`
      const selectors = [
        ".mobile-menu-button",
        ".titlebar-brand",
        '.titlebar [aria-label="Go back"]',
        '.titlebar [aria-label="Go forward"]',
        ".titlebar-status",
        ".titlebar-spacer",
        ".window-controls",
      ];
      const boxes = selectors.map((selector) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return { selector, left: rect?.left ?? 0, right: rect?.right ?? 0, width: rect?.width ?? 0 };
      });
      const bar = document.querySelector(".titlebar");
      return { boxes, inner: window.innerWidth, overflow: bar.scrollWidth - bar.clientWidth };`);
    const fits =
      layout.boxes.every((box) => box.width > 0) &&
      layout.boxes.every(
        (box, index) =>
          index === 0 || layout.boxes[index - 1].right <= box.left + 1,
      ) &&
      layout.boxes.at(-1).right <= layout.inner + 1 &&
      layout.boxes.at(-2).width >= 24 &&
      layout.overflow <= 1;
    check(
      "at 500px the title bar keeps Back, Forward, the connection button and drag space",
      fits,
      layout,
    );

    await page.evaluate(
      `document.querySelector(".titlebar-status")?.click(); return true;`,
    );
    await waitFor(page, `document.querySelector(".connection-popover")`);
    const popover = await page.evaluate(`
      const rect = document.querySelector(".connection-popover")?.getBoundingClientRect();
      return rect ? { left: rect.left, right: rect.right, inner: window.innerWidth } : null;`);
    check(
      "at 500px the connection popover stays inside the window",
      Boolean(popover) &&
        popover.left >= 0 &&
        popover.right <= popover.inner + 1,
      popover,
    );
    await page.evaluate(
      `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;`,
    );
  });
}

async function checkWindowDrag(page, check) {
  // The command checks the button natively; the plugin's one does not.
  const DRAG = "start_window_drag";
  const UNCHECKED_DRAG = "plugin:window|start_dragging";
  const MAXIMIZE = "plugin:window|toggle_maximize";
  try {
    const held = await holdCommands(page, [DRAG, UNCHECKED_DRAG, MAXIMIZE]);
    if (!held) {
      // Without the stub a mouse drag would move the real window.
      check("the title bar drag check can hold native commands", false, {});
      return;
    }
    const { x, y } = await page.evaluate(`
      const rect = document.querySelector(".titlebar-spacer").getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };`);
    const read = () =>
      page.evaluate(
        `return { drags: ${heldCount(DRAG)}, unchecked: ${heldCount(UNCHECKED_DRAG)}, maximizes: ${heldCount(MAXIMIZE)} };`,
      );

    await mouse(page, "mouseMoved", x, y);
    await press(page, x, y);
    await release(page, x, y);
    await mouse(page, "mouseMoved", x + 40, y);
    await sleep(300);
    const clicked = await read();

    await press(page, x, y);
    await holdMove(page, x + 2, y);
    await sleep(200);
    const nudged = await read();
    await holdMove(page, x + 20, y);
    const dragged = await waitFor(page, `${heldCount(DRAG)} === 1`, 3000);
    await holdMove(page, x + 40, y);
    await release(page, x + 40, y);
    await sleep(200);
    const after = await read();
    check(
      "the window drag starts only once the pressed pointer moves",
      clicked.drags === 0 &&
        nudged.drags === 0 &&
        dragged &&
        after.drags === 1 &&
        after.unchecked === 0,
      { clicked, nudged, dragged, after },
    );

    await press(page, x, y);
    await release(page, x, y);
    await press(page, x, y, 2);
    await release(page, x, y, 2);
    const maximized = await waitFor(page, `${heldCount(MAXIMIZE)} >= 1`, 3000);
    await sleep(300);
    const double = await read();
    check(
      "double-clicking the title bar toggles maximize once and drags nothing",
      maximized && double.maximizes === 1 && double.drags === 1,
      double,
    );
  } finally {
    await releaseCommands(page);
  }
  // Nothing is held now, so this asks the real window with no button down.
  const refused = await page.evaluate(`
    try {
      return { started: await window.__TAURI_INTERNALS__.invoke("start_window_drag") };
    } catch (error) {
      return { error: String(error) };
    }`);
  check(
    "a drag asked for with the button up is refused natively",
    refused.started === false,
    refused,
  );
}

const WINDOW_BUTTON = `document.querySelector(".window-controls .window-control:nth-child(2)")`;

// Uses the real window, and leaves it as it was.
async function checkMaximizeIcon(page, check) {
  const read = () =>
    page.evaluate(`
      const button = ${WINDOW_BUTTON};
      return {
        label: button?.getAttribute("aria-label") ?? null,
        icon: button?.querySelector("svg")?.innerHTML ?? null,
        same: button === window.__ARLET_E2E_MAXIMIZE__,
      };`);
  const press = async (label) => {
    await page.evaluate(`${WINDOW_BUTTON}?.click(); return true;`);
    return waitFor(
      page,
      `${WINDOW_BUTTON}?.getAttribute("aria-label") === "${label}"`,
    );
  };
  await page.evaluate(
    `window.__ARLET_E2E_MAXIMIZE__ = ${WINDOW_BUTTON}; return true;`,
  );
  const before = await read();
  const maximized = await press("Restore window");
  const during = await read();
  const restored = maximized && (await press("Maximize window"));
  const after = await read();
  await page.evaluate(`delete window.__ARLET_E2E_MAXIMIZE__; return true;`);
  check(
    "a maximized window shows a restore icon on the same button",
    maximized &&
      restored &&
      Boolean(before.icon) &&
      during.icon !== before.icon &&
      after.icon === before.icon &&
      during.same &&
      after.same,
    { before, during, after, maximized, restored },
  );
}

async function checkConnectionTab(page, check) {
  await page.evaluate(
    `document.querySelector(".titlebar-status")?.focus(); document.querySelector(".titlebar-status")?.click(); return true;`,
  );
  const opened = await waitFor(
    page,
    `document.activeElement?.closest(".connection-popover")`,
  );
  await pressTab(page);
  const closed = await waitFor(
    page,
    `!document.querySelector(".connection-popover")`,
    3000,
  );
  check("Tab closes the connection popover", opened && closed, {
    opened,
    closed,
  });
  if (!closed) {
    await page.evaluate(
      `document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); return true;`,
    );
  }
  await page.evaluate(`document.activeElement?.blur(); return true;`);
}

async function checkSnapScale(page, check) {
  const SNAP = "set_snap_overlay_bounds";
  const size = await page.evaluate(
    `return { width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio };`,
  );
  // Both differ from the start and from each other: the listener must re-arm.
  const first = size.scale === 1.5 ? 2 : 1.5;
  const second = size.scale === 1.25 ? 1.75 : 1.25;
  const reported = (scale) =>
    waitFor(
      page,
      `window.devicePixelRatio === ${scale} && (() => {
        const rect = document.querySelector(".window-controls .window-control:nth-child(2)").getBoundingClientRect();
        return window.__ARLET_E2E_IPC__.calls.some((call) => {
          if (call.command !== "${SNAP}") return false;
          const bounds = JSON.parse(call.body);
          return bounds.x === Math.round(rect.left * ${scale}) && bounds.width === Math.round(rect.width * ${scale});
        });
      })()`,
      3000,
    );
  const change = async (scale) => {
    await page.evaluate(
      `window.__ARLET_E2E_IPC__.calls.length = 0; return true;`,
    );
    // An emulated change of scale alone tells no media query, so the view is
    // resized with it, as a move to another monitor would.
    for (const height of [size.height - 1, size.height]) {
      await page.send("Emulation.setDeviceMetricsOverride", {
        width: size.width,
        height,
        deviceScaleFactor: scale,
        mobile: false,
      });
      await waitFor(
        page,
        `window.innerHeight === ${height} && window.devicePixelRatio === ${scale}`,
        3000,
      );
    }
    return reported(scale);
  };
  try {
    const held = await holdCommands(page, [SNAP]);
    const atFirst = held && (await change(first));
    const atSecond = held && (await change(second));
    await page.evaluate(
      `if (window.__ARLET_E2E_IPC__) window.__ARLET_E2E_IPC__.calls.length = 0; return true;`,
    );
    await page.send("Emulation.clearDeviceMetricsOverride", {});
    const restored = held && (await reported(size.scale));
    check(
      "the snap overlay is reported again, at the new scale, when the scale changes",
      held && atFirst && atSecond && restored,
      { held, atFirst, atSecond, restored, ...size },
    );
  } finally {
    await page.send("Emulation.clearDeviceMetricsOverride", {});
    await releaseCommands(page);
  }
}

// Failure modes: a raw storefront code, or an icon button with no tooltip.
async function checkLabels(page, check) {
  const account = await page.evaluate(
    `return document.querySelector(".account-copy small")?.textContent ?? null;`,
  );
  check(
    "the account line names the country, not the storefront code",
    account === "United States · Connected",
    { account },
  );
  const tooltips = await page.evaluate(`
    return ['.titlebar .mobile-menu-button', ...document.querySelectorAll(".window-controls button"), '.player-bar [aria-label="Toggle shuffle"]'].map((target) => {
      const node = typeof target === "string" ? document.querySelector(target) : target;
      return { label: node?.getAttribute("aria-label") ?? null, title: node?.getAttribute("title") ?? null };
    });`);
  check(
    "icon buttons show their label as a tooltip",
    tooltips.length === 5 &&
      tooltips.every((item) => item.label && item.title === item.label),
    { tooltips },
  );
  const history = await page.evaluate(`
    return ['.titlebar [aria-label="Go back"]', '.titlebar [aria-label="Go forward"]'].map((selector) => {
      const node = document.querySelector(selector);
      return { title: node?.getAttribute("title") ?? null, keys: node?.getAttribute("aria-keyshortcuts") ?? null };
    });`);
  check(
    "Back and Forward show their keys in the tooltip",
    history[0].title === "Go back (Alt+←)" &&
      history[0].keys === "Alt+ArrowLeft" &&
      history[1].title === "Go forward (Alt+→)" &&
      history[1].keys === "Alt+ArrowRight",
    { history },
  );
  // Every player bar button drawn as an icon alone. The tooltip is the name,
  // with its keys after it where it has some.
  const bar = await page.evaluate(`
    return [...document.querySelectorAll(".player-bar button")]
      .filter((node) => !node.matches(".player-artwork-button") && (node.matches(".sleep-timer-button") || !node.textContent.trim()))
      .map((node) => ({ label: node.getAttribute("aria-label") ?? "", title: node.getAttribute("title") }));`);
  const named = ({ label, title }) =>
    label.startsWith("Sleep timer")
      ? title === "Sleep timer"
      : title === label || Boolean(title?.startsWith(`${label} (`));
  check(
    "every icon button in the player bar shows its name as a tooltip",
    bar.length >= 5 && bar.every(named),
    { unnamed: bar.filter((item) => !named(item)), count: bar.length },
  );
}

const refreshPage = (page) =>
  page.evaluate(
    `document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true })); return true;`,
  );

async function dragOverPin(page, id) {
  return page.evaluate(`
    const pin = ${SIDEBAR_PIN(id)};
    if (!pin) return null;
    const data = new DataTransfer();
    data.setData("application/x-arlet-tracks", "[]");
    const notCanceled = pin.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: data }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const highlighted = pin.classList.contains("is-drop-target");
    pin.dispatchEvent(new DragEvent("dragleave", { bubbles: true, dataTransfer: data }));
    return { notCanceled, highlighted };`);
}

const SHIFT = 8;
async function pressTab(page, modifiers = 0) {
  const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers };
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
}

// Failure modes: a clipped focus ring, a read-only pin taking a drop, or a
// long pin list pushing the library links out of view.
async function checkPins(page, check) {
  const readOnlyCard = `document.querySelector('.content-scroll [data-context-kind="playlist"][data-context-id="${READ_ONLY_PIN}"]')`;
  const pinned = (id) => ({ id, kind: "playlist", source: "library" });
  // A pin has its name once the list or a lookup has described it.
  const named = (id) =>
    `!["Playlist", "Pinned playlist", "Unknown playlist", undefined].includes(${SIDEBAR_PIN(id)}?.getAttribute("aria-label") ?? undefined)`;
  const pin = async (id) => {
    await clickMenuItem(page, pinned(id), "pin-playlist");
    return waitFor(page, named(id), 15_000);
  };
  try {
    await fixtureCall(page, "reset");
    await page.evaluate(`location.hash = "#/library/playlists"; return true;`);
    // The editable pins first: the artwork grid list does not hold them.
    const editableNamed = await pin(EDITABLE_PIN);
    const bigNamed = await pin(BIG_PLAYLIST);
    await fixtureCall(page, "configure", [{ artworkGrid: true }]);
    await refreshPage(page);
    const listed = await waitFor(page, readOnlyCard, 15_000);
    const readOnlyNamed = await pin(READ_ONLY_PIN);

    const editable = await dragOverPin(page, EDITABLE_PIN);
    const readOnly = await dragOverPin(page, READ_ONLY_PIN);
    check(
      "a read-only pin neither highlights for nor accepts a song drag",
      editableNamed &&
        bigNamed &&
        readOnlyNamed &&
        listed &&
        editable?.notCanceled === false &&
        editable.highlighted &&
        readOnly?.notCanceled === true &&
        !readOnly.highlighted,
      { editableNamed, bigNamed, readOnlyNamed, listed, editable, readOnly },
    );

    await withViewport(page, 1000, 700, async () => {
      await sleep(200);
      // Tab away and back, so the pin has a keyboard focus ring.
      await page.evaluate(
        `document.querySelector(".sidebar-pins .sidebar-link").focus(); return true;`,
      );
      await pressTab(page);
      await pressTab(page, SHIFT);
      const ring = await page.evaluate(`
        const link = document.activeElement;
        const style = getComputedStyle(link);
        const rect = link.getBoundingClientRect();
        const box = link.closest(".sidebar-pins")?.getBoundingClientRect();
        const reach = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
        return {
          style: style.outlineStyle,
          reach,
          inside: Boolean(box) && rect.left - reach >= box.left - 0.5 && rect.right + reach <= box.right + 0.5,
        };`);
      check(
        "a focused pin shows its whole focus ring",
        ring.style !== "none" && ring.inside,
        ring,
      );
      const sidebar = await page.evaluate(`
        const nav = document.querySelector(".sidebar-nav");
        const pins = document.querySelector(".sidebar-pins");
        const box = nav.getBoundingClientRect();
        const hidden = ${JSON.stringify(LIBRARY_LABELS)}.filter((label) => {
          const rect = nav.querySelector('[aria-label="' + label + '"]')?.getBoundingClientRect();
          return !rect || rect.height === 0 || rect.top < box.top - 1 || rect.bottom > box.bottom + 1;
        });
        return {
          hidden,
          navOverflow: nav.scrollHeight - nav.clientHeight,
          pinsHeight: pins.clientHeight,
          pinsContent: pins.scrollHeight,
        };`);
      check(
        "with pins at 1000x700 the library links stay visible and the pins scroll",
        sidebar.hidden.length === 0 &&
          sidebar.navOverflow <= 1 &&
          sidebar.pinsHeight >= 30 &&
          sidebar.pinsContent > sidebar.pinsHeight + 1,
        sidebar,
      );
    });
  } finally {
    for (const id of SHELL_PINS) {
      await clickMenuItem(page, pinned(id), "unpin-playlist").catch(
        () => false,
      );
      await waitFor(page, `!${SIDEBAR_PIN(id)}`, 3000);
    }
    await fixtureCall(page, "configure", [{ artworkGrid: false }]);
    await refreshPage(page);
    await waitFor(page, `!${readOnlyCard}`, 15_000);
    await fixtureCall(page, "reset");
    await page.evaluate(`location.hash = "#/home"; return true;`);
  }
}

async function checkShell(page, check) {
  for (const step of [
    checkLabels,
    checkRailSearch,
    checkNarrowTitlebar,
    checkWindowDrag,
    checkMaximizeIcon,
    checkConnectionTab,
    checkSnapScale,
    checkPins,
  ]) {
    try {
      await step(page, check);
    } catch (error) {
      check(`${step.name} completes`, false, String(error?.message ?? error));
    }
  }
}

/*
 * Readability and targets (WCAG 2.2 AA). Failure modes, in either theme: a
 * text colour under 4.5:1 on a surface; text drawn in the pale accent; a focus
 * ring under 3:1, in another colour, or missing on a slider or on a field with
 * no outline; text under 12px; text cut off or wrapped by the larger size; a
 * control under 24x24 with no clear space around it; the theme or view left
 * changed.
 */
const THEMES = ["light", "dark"];
const VIEWPORTS = [
  [1280, 800],
  [860, 700],
  [740, 700],
  [500, 700],
];
const TEXT_TOKENS = [
  "--text",
  "--text-muted",
  "--text-faint",
  "--accent-text",
  "--danger",
  "--success",
  "--warning",
];
const SURFACES = [
  "--surface-solid",
  "--surface-raised",
  "--surface-popover",
  "--surface-modal",
  "--surface-subtle",
  "--surface-hover",
  "--surface-active",
];
const QUEUE_TOGGLE = `document.querySelector(".player-actions > .icon-button:last-child")`;

const setTheme = async (page, theme) => {
  await page.evaluate(
    `document.documentElement.dataset.theme = ${JSON.stringify(theme)}; return true;`,
  );
  // Colour transitions have to finish before computed colours are read.
  await sleep(300);
};

/**
 * Each token's worst contrast, over the window's surfaces and inside a dialog.
 * A dialog's panel repaints the scrim behind itself (its backdrop-filter sits
 * inside the scrim's), so the scrim counts twice.
 */
const CONTRAST_PROBE = `
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const probe = document.body.appendChild(document.createElement("span"));
  const resolve = (value) => {
    probe.style.color = value;
    return getComputedStyle(probe).color;
  };
  const colorOf = (token) => {
    if (!getComputedStyle(document.documentElement).getPropertyValue(token).trim()) {
      throw new Error("missing token " + token);
    }
    return resolve("var(" + token + ")");
  };
  const paint = (colors) => {
    for (const color of colors) {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
    }
    return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
  };
  const luminance = (rgb) => {
    const [r, g, b] = rgb.map((value) => {
      const channel = value / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => {
    const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return Math.round(((high + 0.05) / (low + 0.05)) * 100) / 100;
  };
  try {
    const base = colorOf("--surface-base");
    const surfaces = [["--surface-base", [base]]].concat(
      ${JSON.stringify(SURFACES)}.map((name) => [name, [base, colorOf(name)]]),
    );
    const scrim = colorOf("--surface-scrim");
    const panel = [base, scrim, scrim, colorOf("--surface-modal")];
    // A highlighted option holds only names, and the error box only its error.
    surfaces.push(
      ["dialog", panel],
      ["dialog field", [...panel, colorOf("--surface-subtle")]],
      ["dialog button", [...panel, colorOf("--surface-hover")]],
      ["dialog option", [...panel, colorOf("--surface-active")], ["--text", "--text-muted", "--focus-ring"]],
      ["dialog error", [...panel, resolve("color-mix(in srgb, var(--danger) 10%, transparent)")], ["--danger", "--focus-ring"]],
    );
    return ${JSON.stringify([...TEXT_TOKENS, "--focus-ring"])}.map((token) => {
      let worst = null;
      for (const [surface, layers, tokens] of surfaces) {
        if (tokens && !tokens.includes(token)) continue;
        const value = ratio(paint([...layers, colorOf(token)]), paint(layers));
        if (!worst || value < worst.ratio) worst = { token, surface, ratio: value };
      }
      return worst;
    });
  } finally {
    probe.remove();
  }`;

/** Style rules that draw text or focus rings in a colour not meant for it. */
const RULE_PROBE = `
  const paleText = [];
  const otherRings = [];
  const visit = (rules) => {
    for (const rule of rules) {
      if (rule.cssRules?.length) visit(rule.cssRules);
      const selector = rule.selectorText;
      if (!selector) continue;
      const color = rule.style.getPropertyValue("color");
      if (/var\\(--accent(-strong)?\\)\\s*\\)?$/.test(color)) paleText.push(selector);
      if (!selector.includes(":focus")) continue;
      const ring = rule.style.getPropertyValue("outline") || rule.style.getPropertyValue("outline-color");
      if (!ring || /^(none|0|0px)\\b|none|--focus-ring|highlight|#fff|rgb\\(255, 255, 255\\)/i.test(ring)) continue;
      otherRings.push(selector + " { " + ring + " }");
    }
  };
  for (const sheet of document.styleSheets) visit(sheet.cssRules);
  return { paleText, otherRings };`;

async function checkColors(page, check) {
  const low = { text: [], ring: [] };
  const lowest = {};
  for (const theme of THEMES) {
    await setTheme(page, theme);
    for (const worst of await page.evaluate(CONTRAST_PROBE)) {
      const ring = worst.token === "--focus-ring";
      lowest[`${theme} ${worst.token}`] = `${worst.ratio} on ${worst.surface}`;
      if (worst.ratio >= (ring ? 3 : 4.5)) continue;
      low[ring ? "ring" : "text"].push({ theme, ...worst });
    }
  }
  const rules = await page.evaluate(RULE_PROBE);
  check(
    "text colours reach 4.5:1 on every surface in light and dark",
    low.text.length === 0,
    { failures: low.text, lowest },
  );
  check(
    "no style rule draws text in the pale accent",
    rules.paleText.length === 0,
    { failures: rules.paleText },
  );
  check(
    "every focus ring uses one colour that reaches 3:1 in light and dark",
    low.ring.length === 0 && rules.otherRings.length === 0,
    { failures: [...low.ring, ...rules.otherRings] },
  );
}

/** Tabs away and back, so the focus comes from the keyboard. */
async function keyboardRing(page, selector, ringOn = selector) {
  const found = await page.evaluate(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node || node.disabled) return false;
    node.focus();
    return true;`);
  if (!found) return { selector, missing: true };
  await pressTab(page, SHIFT);
  await pressTab(page);
  await sleep(250);
  return page.evaluate(`
    const node = document.querySelector(${JSON.stringify(selector)});
    const target = node.closest(${JSON.stringify(ringOn)}) ?? node;
    const style = getComputedStyle(target);
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.color = "var(--focus-ring)";
    const ring = getComputedStyle(probe).color;
    probe.remove();
    const outline = style.outlineStyle !== "none" && parseFloat(style.outlineWidth) >= 2 && style.outlineColor === ring;
    const border = target !== node && style.borderTopColor === ring && style.boxShadow.includes(ring);
    return {
      selector: ${JSON.stringify(selector)},
      focused: document.activeElement === node,
      shown: outline || border,
    };`);
}

async function checkFocus(page, check) {
  const results = [];
  const collect = async (theme, ...target) => {
    results.push({ theme, ...(await keyboardRing(page, ...target)) });
  };
  await withViewport(page, 1280, 800, async () => {
    for (const theme of THEMES) {
      await page.evaluate(`location.hash = "#/search"; return true;`);
      await waitFor(page, `document.querySelector(".search-form input")`);
      await setTheme(page, theme);
      await collect(theme, ".search-form input", ".search-form");
      await collect(theme, ".sidebar-search input", ".sidebar-search");
      await collect(theme, ".player-bar .player-progress input");
      await collect(theme, ".player-bar .volume-control input");
      await page.evaluate(
        `document.querySelector(".player-artwork-button").click(); return true;`,
      );
      await waitFor(page, `document.querySelector(".now-playing")`);
      await sleep(350);
      await collect(theme, ".now-playing .player-progress input");
      await collect(theme, ".now-playing .volume-control input");
      await closeOverlay(page, ".now-playing");
    }
  });
  check(
    "keyboard focus shows the ring on the sliders and the search fields",
    results.every((result) => result.focused && result.shown),
    { failures: results.filter((result) => !result.focused || !result.shown) },
  );
}

async function closeOverlay(page, selector) {
  await page.evaluate(`
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
    return true;`);
  await waitFor(page, `!document.querySelector("${selector}")`, 3000);
}

/**
 * Small text, cut off or wrapped text, and crowded controls inside `roots`.
 * A control under 24px passes when a 24px circle on its centre touches no
 * other control and no other small control's circle (WCAG 2.5.8).
 */
const readabilityProbe = (roots) => `
  const roots = ${JSON.stringify(roots)}.flatMap((selector) => [...document.querySelectorAll(selector)]);
  const all = (selector) => roots.flatMap((root) => [
    ...(root.matches(selector) ? [root] : []),
    ...root.querySelectorAll(selector),
  ]);
  const shown = (node) => {
    if (node.closest('.sr-only, [inert], [hidden]')) return false;
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    return style.visibility === "visible" && box.width > 1 && box.height > 1 &&
      box.right > 0 && box.left < innerWidth;
  };
  const name = (node) => {
    const own = node.getAttribute("class") || node.parentElement?.getAttribute("class") || "";
    const words = (node.textContent || node.getAttribute("type") || "").trim().slice(0, 30);
    return node.tagName.toLowerCase() + "." + own.split(" ").join(".") + " " + words;
  };
  // The part of a box its scroll containers leave on screen.
  const visibleBox = (node, box) => {
    let { left, top, right, bottom } = box;
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowY === "visible") continue;
      const clip = parent.getBoundingClientRect();
      left = Math.max(left, clip.left);
      top = Math.max(top, clip.top);
      right = Math.min(right, clip.right);
      bottom = Math.min(bottom, clip.bottom);
    }
    return { left, top, right, bottom };
  };
  const small = [];
  const cut = [];
  for (const node of all("*")) {
    const text = [...node.childNodes].filter((child) => child.nodeType === 3 && child.textContent.trim());
    const field = node.matches("input:not([type=checkbox]):not([type=range]), select, textarea");
    if ((!text.length && !field) || node.closest('[aria-hidden="true"], option') || !shown(node)) continue;
    const style = getComputedStyle(node);
    if (parseFloat(style.fontSize) < 11.99) small.push(name(node) + " " + style.fontSize);
    const clips = (value) => value === "hidden" || value === "clip";
    if (clips(style.overflowX) && style.textOverflow !== "ellipsis" && node.scrollWidth > node.clientWidth + 1) {
      cut.push("cut sideways: " + name(node));
    }
    if (clips(style.overflowY) && style.webkitLineClamp === "none" && node.scrollHeight > node.clientHeight + 2) {
      cut.push("cut below: " + name(node));
    }
  }
  const oneLine = "button:not(.library-card, .home-discovery-card, .search-tile, .playlist-dialog-option, .queue-row, .settings-field, .sidebar-link), kbd, .player-progress > span, .sidebar-heading, .results-toolbar";
  for (const node of all(oneLine)) {
    if (!shown(node)) continue;
    const tops = [];
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (!walker.currentNode.textContent.trim() || walker.currentNode.parentElement.closest(".sr-only, small")) continue;
      const range = document.createRange();
      range.selectNodeContents(walker.currentNode);
      for (const rect of range.getClientRects()) {
        if (rect.width > 0 && !tops.some((top) => Math.abs(top - rect.top) < rect.height / 2)) tops.push(rect.top);
      }
    }
    if (tops.length > 1 && !node.querySelector("strong")) cut.push("wraps: " + name(node));
    if (node.matches("button") && getComputedStyle(node).overflowX === "visible" && node.scrollWidth > node.clientWidth + 1) {
      cut.push("spills: " + name(node));
    }
  }
  const bar = document.querySelector(".player-bar");
  if (bar && roots.includes(bar)) {
    const box = bar.getBoundingClientRect();
    for (const node of bar.querySelectorAll("strong, span, button, input")) {
      if (!shown(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.top < box.top - 0.5 || rect.bottom > box.bottom + 0.5) cut.push("outside the player bar: " + name(node));
    }
  }
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) cut.push("page scrolls sideways");

  const selector = 'button, input, select, textarea, summary, a[href], [role="button"], [role="menuitem"], [role="option"], [role="tab"]';
  const targets = [...new Set(all(selector))]
    .filter((node) => !node.disabled && shown(node) && getComputedStyle(node).pointerEvents !== "none")
    .map((node) => {
      // A checkbox is clicked through its label.
      const area = node.matches('[type="checkbox"], [type="radio"]') ? (node.closest("label") ?? node) : node;
      const box = area.getBoundingClientRect();
      const undersized = box.width < 23.5 || box.height < 23.5;
      const seen = visibleBox(area, box);
      return { node, box, seen, undersized, x: box.left + box.width / 2, y: box.top + box.height / 2 };
    })
    .filter((item) => item.seen.right > item.seen.left && item.seen.bottom > item.seen.top);
  const crowded = [];
  for (const target of targets.filter((item) => item.undersized)) {
    const near = targets.find((other) => {
      if (other === target || other.node.contains(target.node) || target.node.contains(other.node)) return false;
      if (other.undersized && Math.hypot(other.x - target.x, other.y - target.y) < 24) return true;
      const dx = Math.max(other.seen.left - target.x, 0, target.x - other.seen.right);
      const dy = Math.max(other.seen.top - target.y, 0, target.y - other.seen.bottom);
      return Math.hypot(dx, dy) < 12;
    });
    if (near) {
      crowded.push(name(target.node) + " " + Math.round(target.box.width) + "x" + Math.round(target.box.height) + " beside " + name(near.node));
    }
  }
  return { small, cut, crowded, targets: targets.length };`;

const PAGE_ROOTS = [".titlebar", ".app-body", ".player-bar"];
const READ_VIEWS = [
  ["home", "#/home", `.home-feed, .welcome-card`],
  ["search", "#/search?q=track", `.search-form`],
  ["songs", "#/library/songs", `.library-track-row`],
  ["playlist", `#/playlist/${EDITABLE_PIN}`, `.library-track-row`],
  ["settings", "#/settings", `.settings-section`],
];

async function checkReadability(page, check) {
  const found = { small: new Set(), cut: new Set(), crowded: new Set() };
  const scanned = [];
  const scan = async (where, roots) => {
    const result = await page.evaluate(readabilityProbe(roots));
    scanned.push({ where, targets: result.targets });
    for (const key of Object.keys(found)) {
      for (const item of result[key]) found[key].add(`${where}: ${item}`);
    }
  };
  for (const [width, height] of VIEWPORTS) {
    await withViewport(page, width, height, async () => {
      for (const [view, hash, ready] of READ_VIEWS) {
        await page.evaluate(
          `location.hash = ${JSON.stringify(hash)}; return true;`,
        );
        await waitFor(page, `document.querySelector("${ready}")`);
        await sleep(300);
        await scan(`${width} ${view}`, PAGE_ROOTS);
      }
      await page.evaluate(`${QUEUE_TOGGLE}.click(); return true;`);
      await waitFor(page, `document.querySelector(".queue-drawer")`);
      await sleep(300);
      await scan(`${width} up next`, [".queue-drawer", ".player-bar"]);
      await page.evaluate(`${QUEUE_TOGGLE}.click(); return true;`);
      await waitFor(page, `!document.querySelector(".queue-drawer")`, 3000);
      await page.evaluate(
        `document.querySelector(".player-artwork-button").click(); return true;`,
      );
      await waitFor(page, `document.querySelector(".now-playing")`);
      await sleep(350);
      await scan(`${width} now playing`, [".titlebar", ".now-playing"]);
      await closeOverlay(page, ".now-playing");
    });
  }
  check("readable text is at least 12px", found.small.size === 0, {
    failures: [...found.small],
  });
  check("no text is cut off or wrapped out of shape", found.cut.size === 0, {
    failures: [...found.cut],
  });
  check(
    "every control is 24px or has clear space around it",
    found.crowded.size === 0 && scanned.every((view) => view.targets > 0),
    { failures: [...found.crowded], scanned },
  );
}

const SLIDERS = {
  position: ".player-bar .player-progress input",
  volume: ".player-bar .volume-control input",
};
const ACTIVE_SUGGESTION = ".search-suggestions-list li.is-active";

/**
 * Colours as drawn around a slider, at `points` of its box grown by 6px above
 * and below. Styles cannot say this: a track or thumb is not a readable node.
 */
async function sliderPixels(page, selector, points) {
  const box = await page.evaluate(`
    const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
    return { x: rect.left, y: rect.top - 6, width: rect.width, height: rect.height + 12 };`);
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
    const box = ${JSON.stringify(box)};
    const scale = image.width / box.width;
    return ${JSON.stringify(points)}.map(([fraction, fromMiddle]) => [
      ...context.getImageData(
        Math.floor(fraction * (image.width - 1)),
        Math.floor(image.height / 2 + fromMiddle * scale),
        1,
        1,
      ).data,
    ].slice(0, 3));`);
}

function contrast(a, b) {
  const luminance = (rgb) => {
    const [r, g, bl] = rgb.map((value) => {
      const channel = value / 255;
      return channel <= 0.04045
        ? channel / 12.92
        : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return Math.round(((high + 0.05) / (low + 0.05)) * 100) / 100;
}

function cssRgb(value) {
  const match = String(value).match(/rgba?\(([^)]+)\)/u);
  if (!match) return null;
  return match[1]
    .split(",")
    .slice(0, 3)
    .map((part) => Math.round(Number(part.trim())));
}

async function pixelAt(page, x, y) {
  const { data } = await page.send("Page.captureScreenshot", {
    format: "png",
    clip: { x, y, width: 1, height: 1, scale: 1 },
  });
  return page.evaluate(`
    const image = new Image();
    image.src = "data:image/png;base64,${data}";
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(image, 0, 0);
    return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);`);
}

const DETAIL_TEXT_SELECTORS = [
  ".library-detail-copy .eyebrow",
  ".library-detail-copy .library-detail-artist .curator-link",
  ".library-detail-copy .library-detail-meta",
];

async function detailHeaderContrast(page, selectors) {
  const results = [];
  for (const theme of THEMES) {
    await setTheme(page, theme);
    for (const cover of ["#ffffff", "#000000"]) {
      const prepared = await page.evaluate(`(async () => {
        const hero = document.querySelector(".library-detail-hero");
        const image = hero?.querySelector(
          "img.detail-hero-backdrop, img.artist-hero-backdrop, img.artist-hero-banner",
        );
        if (!image) return false;
        const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16'><rect width='16' height='16' fill='${cover}'/></svg>";
        image.src = "data:image/svg+xml," + encodeURIComponent(svg);
        if (!image.complete) {
          await new Promise((resolve) =>
            image.addEventListener("load", resolve, { once: true }),
          );
        }
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
        return true;
      })()`);
      if (!prepared) continue;
      await sleep(80);
      const boxes = await page.evaluate(`
        const selectors = ${JSON.stringify(selectors)};
        return selectors.flatMap((selector) =>
          [...document.querySelectorAll(selector)].map((node) => {
            const style = getComputedStyle(node);
            const rect = node.getBoundingClientRect();
            return {
              selector,
              color: style.color,
              x: Math.round(rect.left + Math.min(8, Math.max(1, rect.width / 4))),
              y: Math.round(rect.top + rect.height / 2),
              visible: rect.width > 0 && rect.height > 0,
            };
          }),
        );`);
      for (const box of boxes) {
        if (!box.visible) continue;
        await page.evaluate(`
          const node = document.querySelector(${JSON.stringify(box.selector)});
          if (node) node.style.visibility = "hidden";
          return true;`);
        await sleep(30);
        const background = await pixelAt(page, box.x, box.y);
        await page.evaluate(`
          const node = document.querySelector(${JSON.stringify(box.selector)});
          if (node) node.style.visibility = "";
          return true;`);
        const foreground = cssRgb(box.color);
        results.push({
          theme,
          cover,
          selector: box.selector,
          ratio:
            foreground && background.length === 3
              ? contrast(foreground, background)
              : 0,
          foreground: box.color,
          background,
          point: [box.x, box.y],
        });
      }
    }
  }
  return results;
}

async function checkDetailHeaders(page, check) {
  const theme = await page.evaluate(
    `return document.documentElement.dataset.theme ?? null;`,
  );
  try {
    await fixtureCall(page, "reset");
    await page.evaluate(`location.hash = "#/home"; return true;`);
    await page.evaluate(
      `location.hash = "#/album/album-polish?source=catalog"; return true;`,
    );
    const albumReady = await waitFor(
      page,
      `document.querySelector(".library-detail-hero h1")?.textContent === "Polish Fixture Album" && Boolean(document.querySelector("img.detail-hero-backdrop"))`,
      15_000,
    );
    const album = await detailHeaderContrast(page, DETAIL_TEXT_SELECTORS);
    const albumFailures = album.filter((item) => item.ratio < 4.5);
    check(
      "album header text reaches 4.5:1 over white and black covers in both themes",
      albumReady && album.length >= 8 && albumFailures.length === 0,
      { albumReady, failures: albumFailures, lowest: album },
    );

    await page.evaluate(`location.hash = "#/home"; return true;`);
    await page.evaluate(
      `location.hash = "#/artist/artist-views?source=catalog"; return true;`,
    );
    const artistReady = await waitFor(
      page,
      `document.querySelector(".artist-hero h1")?.textContent === "Discovery Artist" && Boolean(document.querySelector("img.artist-hero-banner, img.artist-hero-backdrop"))`,
      15_000,
    );
    const artist = await detailHeaderContrast(page, [
      ".artist-hero .eyebrow",
      ".artist-hero h1",
    ]);
    const artistFailures = artist.filter((item) => item.ratio < 4.5);
    check(
      "artist header text reaches 4.5:1 over white and black banners in both themes",
      artistReady && artist.length >= 8 && artistFailures.length === 0,
      { artistReady, failures: artistFailures, lowest: artist },
    );

    await withViewport(page, 500, 700, async () => {
      await page.evaluate(`location.hash = "#/home"; return true;`);
      await page.evaluate(
        `location.hash = "#/artist/artist-views?source=catalog"; return true;`,
      );
      await waitFor(
        page,
        `document.querySelector(".artist-hero h1")?.textContent === "Discovery Artist" && document.querySelector(".artist-hero .library-detail-art .artwork-hero")`,
        15_000,
      );
      await sleep(200);
      const layout = await page.evaluate(`
        const art = document.querySelector(".artist-hero .library-detail-art");
        const portrait = art?.querySelector(".artwork-hero");
        const title = document.querySelector(".artist-hero h1");
        const copy = document.querySelector(".artist-hero .library-detail-copy");
        const artRect = art?.getBoundingClientRect();
        const titleRect = title?.getBoundingClientRect();
        const copyRect = copy?.getBoundingClientRect();
        const portraitRect = portrait?.getBoundingClientRect();
        return {
          artLeft: artRect?.left ?? null,
          titleLeft: titleRect?.left ?? null,
          artWidth: artRect?.width ?? null,
          portraitWidth: portraitRect?.width ?? null,
          gap: artRect && copyRect ? copyRect.top - artRect.bottom : null,
        };`);
      check(
        "a narrow artist header aligns the portrait with the title and keeps a gap above the label",
        layout.artLeft !== null &&
          Math.abs(layout.artLeft - layout.titleLeft) <= 1 &&
          layout.artWidth >= 112 &&
          layout.portraitWidth <= layout.artWidth + 1 &&
          layout.gap >= 12,
        layout,
      );
    });
  } finally {
    await page.evaluate(`
      const theme = ${JSON.stringify(theme)};
      if (theme === null) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = theme;
      document.activeElement?.blur();
      location.hash = "#/home";
      return true;`);
    await fixtureCall(page, "reset");
  }
}

const setVolumeSlider = (page, value) =>
  page.evaluate(`
    document.activeElement?.blur();
    const input = document.querySelector(${JSON.stringify(SLIDERS.volume)});
    input.value = ${JSON.stringify(value)};
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return true;`);

/** Puts both sliders half way, so each shows a played and an unplayed part. */
async function halfSliders(page) {
  await setVolumeSlider(page, "0.5");
  await fixtureCall(page, "emitPlaybackTime", [90, 180]);
  await sleep(400);
}

/** Types a term and moves to the first suggestion; reads its outline. */
async function suggestionOutline(page) {
  await page.evaluate(`location.hash = "#/search"; return true;`);
  await waitFor(page, `document.querySelector(".search-form input")`);
  await page.evaluate(`
    const input = document.querySelector(".search-form input");
    input.focus();
    input.select();
    return true;`);
  await page.send("Input.insertText", { text: "pol" });
  await waitFor(
    page,
    `document.querySelector('.search-suggestions-list [role="option"]')`,
    5_000,
  );
  const down = {
    key: "ArrowDown",
    code: "ArrowDown",
    windowsVirtualKeyCode: 40,
  };
  await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...down });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...down });
  await waitFor(page, `document.querySelector("${ACTIVE_SUGGESTION}")`, 2_000);
  const outline = await page.evaluate(`
    const node = document.querySelector("${ACTIVE_SUGGESTION}");
    if (!node) return null;
    const style = getComputedStyle(node);
    return { style: style.outlineStyle, width: parseFloat(style.outlineWidth) };`);
  await page.evaluate(`
    const input = document.querySelector(".search-form input");
    input.select();
    return true;`);
  await page.send("Input.insertText", { text: " " });
  await page.evaluate(
    `document.querySelector(".clear-search")?.click(); document.activeElement?.blur(); location.hash = "#/home"; return true;`,
  );
  return outline;
}

/*
 * The position and volume sliders. Failure modes: a thin click target, a taller
 * player, a pale played part in light theme, and nothing drawn at all in a
 * Windows contrast theme; a highlighted suggestion marked by its fill alone.
 */
async function checkSliders(page, check) {
  const volume = await page.evaluate(
    `return document.querySelector(${JSON.stringify(SLIDERS.volume)}).value;`,
  );
  const sizes = [];
  for (const [width, height] of [
    [1280, 800],
    [700, 700],
  ]) {
    await withViewport(page, width, height, async () => {
      await sleep(200);
      sizes.push(
        await page.evaluate(`
          const bar = document.querySelector(".player-bar");
          const tall = (selector) => document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
          return {
            width: window.innerWidth,
            position: tall(${JSON.stringify(SLIDERS.position)}),
            volume: tall(${JSON.stringify(SLIDERS.volume)}),
            bar: tall(".player-bar"),
            meant: parseFloat(getComputedStyle(bar).flexBasis),
          };`),
      );
    });
  }
  check(
    "the position and volume sliders are 18px tall to click",
    sizes.every((size) => size.position >= 18 && size.volume >= 18),
    { sizes },
  );
  check(
    "the taller sliders leave the player bar its height",
    Math.abs(sizes[0].bar - sizes[0].meant) <= 0.5,
    { sizes },
  );

  // Left of the line is played, right of it is not, and 7px above is bare.
  const parts = [
    [0.2, 0],
    [0.8, 0],
    [0.2, -7],
  ];
  await withViewport(page, 1280, 800, async () => {
    await setTheme(page, "light");
    await halfSliders(page);
    const read = {};
    for (const [name, selector] of Object.entries(SLIDERS)) {
      const [played, unplayed, bare] = await sliderPixels(
        page,
        selector,
        parts,
      );
      read[name] = {
        onBackground: contrast(played, bare),
        onUnplayed: contrast(played, unplayed),
      };
    }
    check(
      "in light theme the played part of a slider reaches 3:1",
      Object.values(read).every(
        (ratio) => ratio.onBackground >= 3 && ratio.onUnplayed >= 3,
      ),
      read,
    );
  });

  const plain = await suggestionOutline(page);
  check(
    "the highlighted search suggestion has an outline",
    plain?.style === "solid" && plain.width >= 2,
    { plain },
  );

  try {
    await page.send("Emulation.setEmulatedMedia", {
      features: [{ name: "forced-colors", value: "active" }],
    });
    await withViewport(page, 1280, 800, async () => {
      await halfSliders(page);
      const read = {};
      for (const [name, selector] of Object.entries(SLIDERS)) {
        // The thumb sits half way; 3px above the line is inside it.
        const [played, unplayed, bare, thumb] = await sliderPixels(
          page,
          selector,
          [...parts, [0.5, -3]],
        );
        read[name] = {
          played: contrast(played, bare),
          unplayed: contrast(unplayed, bare),
          apart: String(played) !== String(unplayed),
          thumb: contrast(thumb, bare),
        };
      }
      check(
        "in a contrast theme the sliders show their thumb and their progress",
        Object.values(read).every(
          (ratio) =>
            ratio.played >= 3 &&
            ratio.unplayed >= 3 &&
            ratio.apart &&
            ratio.thumb >= 3,
        ),
        read,
      );
    });
    const forced = await suggestionOutline(page);
    check(
      "in a contrast theme the highlighted search suggestion has an outline",
      forced?.style === "solid" && forced.width >= 2,
      { forced },
    );
  } finally {
    await page.send("Emulation.setEmulatedMedia", { features: [] });
    // The level is saved, and later scenarios expect the one they started with.
    await setVolumeSlider(page, volume);
    await sleep(500);
  }
}

async function checkAccessibility(page, check) {
  const theme = await page.evaluate(
    `return document.documentElement.dataset.theme ?? null;`,
  );
  try {
    // A playing song, so the player has its controls and Up Next has rows.
    await fixtureCall(page, "reset");
    await page.evaluate(
      `location.hash = "#/playlist/${EDITABLE_PIN}"; return true;`,
    );
    await waitFor(page, `document.querySelector(".library-track-row")`);
    await page.evaluate(
      `document.querySelector(".library-track-row").click(); return true;`,
    );
    await waitFor(page, `${TITLE} === "Track A"`);
    for (const step of [
      checkColors,
      checkFocus,
      checkReadability,
      checkSliders,
    ]) {
      try {
        await step(page, check);
      } catch (error) {
        check(`${step.name} completes`, false, String(error?.message ?? error));
      }
    }
  } finally {
    await page.evaluate(`
      const theme = ${JSON.stringify(theme)};
      if (theme === null) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = theme;
      if (document.querySelector(".queue-drawer")) ${QUEUE_TOGGLE}.click();
      document.activeElement?.blur();
      location.hash = "#/home";
      return true;`);
    await fixtureCall(page, "reset");
  }
}

export async function runLayout({ page, check }) {
  try {
    // Shuffle mid-song keeps the playing song's title and artist.
    await fixtureCall(page, "reset");
    await page.evaluate(
      `location.hash = "#/playlist/playlist-1"; return true;`,
    );
    await waitFor(
      page,
      `document.querySelectorAll(".library-track-row").length >= 4`,
    );
    await page.evaluate(`
      document.querySelectorAll(".library-track-row")[2]?.click();
      return true;
    `);
    const playing = await waitFor(page, `${TITLE} === "Track C"`);
    await fixtureCall(page, "shuffleLikeMusicKit");
    // The fixture announces shuffle last; once the button shows it, the
    // player bar has rendered every queue event before it.
    await waitFor(
      page,
      `document.querySelector('[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "true"`,
    );
    const titleAfter = await page.evaluate(`return ${TITLE};`);
    const snap = await fixtureCall(page, "snapshot");
    check(
      "turning shuffle on mid-song keeps the playing song's title",
      playing &&
        titleAfter === "Track C" &&
        snap.queue.index === 0 &&
        snap.queue.activeId === "song-c",
      { playing, titleAfter, index: snap.queue.index },
    );

    // A long pinned playlist name ends in an ellipsis on one line.
    await page.evaluate(
      `location.hash = "#/playlist/${BIG_PLAYLIST}"; return true;`,
    );
    await waitFor(
      page,
      `document.querySelector(".library-detail-hero h1")?.textContent?.startsWith("Big Playlist")`,
      15_000,
    );
    const pinned = await clickMenuItem(
      page,
      { id: BIG_PLAYLIST, kind: "playlist", source: "library" },
      "pin-playlist",
    );
    const pinShown = await waitFor(
      page,
      `[...document.querySelectorAll('.sidebar-group[aria-label="Pinned playlists"] .sidebar-link')].some((node) => node.textContent.startsWith("Big Playlist"))`,
    );
    const pinBox = await page.evaluate(`
      const link = [...document.querySelectorAll('.sidebar-group[aria-label="Pinned playlists"] .sidebar-link')]
        .find((node) => node.textContent.startsWith("Big Playlist"));
      const label = link?.querySelector("span:last-child");
      return link && label ? {
        height: Math.round(link.getBoundingClientRect().height),
        truncated: label.scrollWidth > label.clientWidth,
        textOverflow: getComputedStyle(label).textOverflow,
        title: link.getAttribute("title"),
      } : null;
    `);
    check(
      "a long pinned playlist name stays on one line with an ellipsis",
      pinned &&
        pinShown &&
        pinBox?.height <= 40 &&
        pinBox.truncated &&
        pinBox.textOverflow === "ellipsis" &&
        pinBox.title?.startsWith("Big Playlist With A Very Long Name"),
      { pinned, pinShown, pinBox },
    );

    const longTitle = await withViewport(page, 1000, 700, async () => {
      await waitFor(
        page,
        `document.querySelector(".library-detail-hero h1")?.textContent?.startsWith("Big Playlist")`,
        5000,
      );
      await sleep(100);
      return page.evaluate(`
        const heading = document.querySelector(".library-detail-hero h1");
        if (!heading) return null;
        const style = getComputedStyle(heading);
        const box = heading.getBoundingClientRect();
        const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2;
        return {
          title: heading.getAttribute("title"),
          text: heading.textContent.trim(),
          whiteSpace: style.whiteSpace,
          overflowWrap: style.overflowWrap,
          lineClamp: style.webkitLineClamp,
          lines: box.height / lineHeight,
        };`);
    });
    check(
      "a long detail title wraps to at most three lines and carries its full title",
      Boolean(longTitle) &&
        longTitle.title === longTitle.text &&
        longTitle.whiteSpace !== "nowrap" &&
        longTitle.overflowWrap === "anywhere" &&
        longTitle.lines > 1.5 &&
        longTitle.lines <= 3.25,
      longTitle,
    );

    // The pin saves its name, so the sidebar can show it before the playlist
    // list loads (it is not in the fixture's list at all).
    const savedPinName = await (async () => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const name = await page.evaluate(`
          const raw = await window.__TAURI_INTERNALS__.invoke("load_pins");
          const pins = JSON.parse(raw || "{}").pins ?? [];
          return pins.find((pin) => pin.id === "${BIG_PLAYLIST}")?.name ?? null;`);
        if (name) return name;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return null;
    })();
    check(
      "a pinned playlist saves its name with the pin",
      String(savedPinName).startsWith("Big Playlist"),
      { savedPinName },
    );

    // A large cover image must not push the title and buttons out of the
    // header. The fixture's artwork never loads, so put a large image in.
    const hero = await page.evaluate(`
      const art = document.querySelector(".library-detail-art .artwork-hero");
      if (!art) return null;
      const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='1200' height='1200'><rect width='1200' height='1200' fill='%23c44'/></svg>";
      art.replaceChildren(Object.assign(document.createElement("img"), { src: "data:image/svg+xml," + svg.replace(/#/g, "%23"), alt: "" }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      const box = (selector) => document.querySelector(selector)?.getBoundingClientRect();
      const heroBox = box(".library-detail-hero");
      const copy = box(".library-detail-copy");
      const actions = box(".library-detail-actions");
      const artBox = box(".library-detail-art");
      return heroBox && copy && actions && artBox ? {
        heroRight: Math.round(heroBox.right),
        copyLeft: Math.round(copy.left),
        copyRight: Math.round(copy.right),
        actionsRight: Math.round(actions.right),
        artWidth: Math.round(artBox.width),
      } : null;
    `);
    check(
      "a large playlist cover keeps the title and buttons inside the header",
      Boolean(hero) &&
        hero.artWidth <= 200 &&
        hero.copyRight <= hero.heroRight &&
        hero.actionsRight <= hero.heroRight,
      hero,
    );

    // The sidebar and the page end above the player bar, not under it.
    const bounds = await page.evaluate(`
      const bar = document.querySelector(".player-bar")?.getBoundingClientRect();
      const account = document.querySelector(".account-link")?.getBoundingClientRect();
      const content = document.querySelector(".content-scroll")?.getBoundingClientRect();
      return bar && account && content ? {
        barTop: Math.round(bar.top),
        accountBottom: Math.round(account.bottom),
        contentBottom: Math.round(content.bottom),
      } : null;
    `);
    check(
      "the sidebar account row and the page end above the player bar",
      Boolean(bounds) &&
        bounds.accountBottom <= bounds.barTop + 1 &&
        bounds.contentBottom <= bounds.barTop + 1,
      bounds,
    );

    // With a song playing, a long pin, and long rows, nothing scrolls sideways.
    await page.evaluate(`
      document.querySelectorAll(".library-track-row")[0]?.click();
      return true;
    `);
    await waitFor(
      page,
      `${FIXTURE}.snapshot().transitions.some((item) => item.type === "play")`,
      15_000,
    );
    const offenders = await page.evaluate(OVERFLOW_PROBE);
    check("no element shows a horizontal scrollbar", offenders.length === 0, {
      offenders,
    });

    // A short window adds a vertical scrollbar to the sidebar, which must not
    // push its links sideways. The pin list hides overflow, so measure it too.
    const short = [];
    for (const width of [740, 500]) {
      await withViewport(page, width, 560, async () => {
        // Below 721px the sidebar is a drawer that has to be opened.
        if (width <= 720) {
          await page.evaluate(
            `document.querySelector(".mobile-menu-button")?.click(); return true;`,
          );
          await sleep(300);
        }
        const pins = await page.evaluate(`
          const list = document.querySelector(".sidebar-pins");
          const left = list?.getBoundingClientRect().left ?? 0;
          const links = [...(list?.querySelectorAll(".sidebar-link") ?? [])];
          return {
            count: links.length,
            cut: links.filter((link) => {
              const rect = link.getBoundingClientRect();
              return rect.left < left - 0.5 || rect.right > left + list.clientWidth + 0.5;
            }).length,
          };`);
        short.push({
          width,
          ...pins,
          offenders: await page.evaluate(OVERFLOW_PROBE),
        });
        await page.evaluate(
          `document.querySelector(".sidebar.is-open ~ .sidebar-scrim")?.click(); return true;`,
        );
      });
    }
    check(
      "a short, narrow window with pins shows no horizontal scrollbar",
      short.every(
        (view) =>
          view.count > 0 && view.cut === 0 && view.offenders.length === 0,
      ),
      { short },
    );
  } finally {
    // Pins persist on disk; later scenarios expect none of this one.
    await clickMenuItem(
      page,
      { id: BIG_PLAYLIST, kind: "playlist", source: "library" },
      "unpin-playlist",
    ).catch(() => false);
    await fixtureCall(page, "reset");
  }
  await checkShell(page, check);
  await checkAccessibility(page, check);
  await checkDetailHeaders(page, check);
}
