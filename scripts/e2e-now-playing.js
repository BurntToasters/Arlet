/* Failure modes live in docs/TESTING.md ("Now Playing"). */

import {
  waitFor as pollFor,
  leaveNoParkedQueue,
  sleep,
} from "./e2e-helpers.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
function fixtureCall(page, method, args = []) {
  return page.evaluate(`
    const fixture = ${FIXTURE};
    if (!fixture || typeof fixture[${JSON.stringify(method)}] !== "function") {
      throw new Error("Music E2E fixture does not expose ${method}()");
    }
    return await fixture[${JSON.stringify(method)}](...${JSON.stringify(args)});
  `);
}

const waitFor = (page, expression, timeoutMs = 5000) =>
  pollFor(page, expression, timeoutMs);

/** Real pointer click, so the browser moves focus like a user click would. */
async function clickSelector(page, selector) {
  const point = await page.evaluate(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  `);
  if (!point) return false;
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await page.send("Input.dispatchMouseEvent", {
      type,
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    });
  }
  return true;
}

async function pressKey(page, key, code, windowsVirtualKeyCode) {
  for (const type of ["keyDown", "keyUp"]) {
    await page.send("Input.dispatchKeyEvent", {
      type,
      key,
      code,
      windowsVirtualKeyCode,
    });
  }
}

async function transitions(page) {
  const snapshot = await fixtureCall(page, "snapshot");
  return snapshot?.transitions ?? [];
}

/** Run Now Playing checks against the native WebView2 fixture. */
export async function runNowPlaying({ page, check }) {
  await leaveNoParkedQueue(page);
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

  // Artwork click opens the overlay, and focus moves inside it.
  await clickSelector(page, ".player-artwork-button");
  const opened = await waitFor(
    page,
    `document.querySelector('.now-playing[role="dialog"][aria-modal="true"][aria-label="Now Playing"]')`,
  );
  // Focus moves in an effect after paint, so poll rather than read once.
  const focusInside = await waitFor(
    page,
    `document.querySelector('.now-playing') && document.querySelector('.now-playing').contains(document.activeElement)`,
    5_000,
  );
  check(
    "artwork click opens Now Playing with focus inside the dialog",
    opened && focusInside,
    { opened, focusInside },
  );

  // Playing Next lists only the songs after the current one.
  const upNext = await page.evaluate(`
    return [...document.querySelectorAll('.now-playing-queue strong')].map((node) => node.textContent);
  `);
  check(
    "Playing Next lists only upcoming songs",
    JSON.stringify(upNext) === JSON.stringify(["Track C", "Track E"]),
    { upNext },
  );

  // Seeking through the overlay slider reaches MusicKit.
  await fixtureCall(page, "emitPlaybackTime", [0]);
  await waitFor(
    page,
    `document.querySelector('.now-playing input[aria-label="Playback position"]:not(:disabled)')`,
    5_000,
  );
  await page.evaluate(`
    const input = document.querySelector('.now-playing input[aria-label="Playback position"]');
    input.value = "42";
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  `);
  const seeked = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((item) => item.type === "seekToTime" && item.seconds === 42)`,
    5_000,
  );
  check("seeking in Now Playing reaches MusicKit", seeked);

  // Space still toggles playback while the overlay is open.
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  const beforeSpace = (await transitions(page)).length;
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: " ",
    code: "Space",
    windowsVirtualKeyCode: 32,
    text: " ",
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: " ",
    code: "Space",
    windowsVirtualKeyCode: 32,
  });
  const paused = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${beforeSpace}).some((item) => item.type === "pause")`,
    5_000,
  );
  check("Space pauses playback while Now Playing is open", paused);

  // Choosing a Playing Next row selects it in place and keeps earlier songs.
  const beforeRow = (await transitions(page)).length;
  await page.evaluate(`
    document.querySelectorAll('.now-playing-queue button')[1]?.click();
    return true;
  `);
  const selected = await waitFor(
    page,
    `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track E"`,
    5_000,
  );
  const rowTransitions = (await transitions(page)).slice(beforeRow);
  check(
    "choosing a Playing Next row selects it without rebuilding the queue",
    selected &&
      rowTransitions.some(
        (item) => item.type === "selectIndex" && item.index === 2,
      ) &&
      !rowTransitions.some((item) => item.type === "setQueue"),
    { rowTransitions },
  );

  // Return focus to the dialog so Esc reaches it.
  await page.evaluate(
    `document.querySelector('.now-playing button[aria-label="Close Now Playing"]')?.focus(); return true;`,
  );
  // Esc closes the overlay and returns focus to the artwork button.
  await pressKey(page, "Escape", "Escape", 27);
  const closed = await waitFor(
    page,
    `!document.querySelector('.now-playing')`,
    5_000,
  );
  const restored = await waitFor(
    page,
    `document.activeElement && document.activeElement.getAttribute('aria-label') === 'Open Now Playing'`,
    5_000,
  );
  check(
    "Esc closes Now Playing and focus returns to the artwork button",
    closed && restored,
    { closed, restored },
  );

  await checkSliderFocus(page, check);
  await checkNowPlayingDetails(page, check);
  await checkPlayerLayout(page, check);
  await checkToasts(page, check);
  await checkParkedStation(page, check);
}

const NP = `document.querySelector(".now-playing")`;
const NP_STATION = `document.querySelector(".now-playing-header .secondary-button")`;
const OPEN_NP = `document.querySelector(".player-artwork-button")`;
const CLOSE_NP = `document.querySelector('.now-playing button[aria-label="Close Now Playing"]')`;

const click = (page, expression) =>
  page.evaluate(
    `const node = ${expression}; node?.click(); return Boolean(node);`,
  );

async function openNowPlaying(page) {
  await click(page, OPEN_NP);
  return waitFor(page, `${NP} && ${NP}.contains(document.activeElement)`);
}

async function closeOverlay(page) {
  await click(page, CLOSE_NP);
  return waitFor(page, `!${NP}`);
}

/** Runs `body` with the viewport overridden, then restores the window. */
async function atWidth(page, width, body) {
  const before = await page.evaluate("return window.innerWidth;");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height: 640,
    deviceScaleFactor: 1,
    mobile: false,
  });
  try {
    await waitFor(page, `window.innerWidth === ${width}`);
    return await body();
  } finally {
    await page.send("Emulation.clearDeviceMetricsOverride", {});
    await waitFor(page, `window.innerWidth === ${before}`);
  }
}

/* Failure modes: the slider rule removes the outline again, so a keyboard user
 * cannot tell which of the two sliders has focus. */
async function checkSliderFocus(page, check) {
  await fixtureCall(page, "emitPlaybackTime", [10]);
  await waitFor(
    page,
    `document.querySelector('.player-bar input[aria-label="Playback position"]:not(:disabled)')`,
  );
  const rings = {};
  for (const [name, from] of [
    ["position", 'button[aria-label="Next song"]'],
    ["volume", ".volume-mute-button"],
  ]) {
    await page.evaluate(
      `document.querySelector('.player-bar ${from}')?.focus(); return true;`,
    );
    await pressKey(page, "Tab", "Tab", 9);
    rings[name] = await page.evaluate(`
      const node = document.activeElement;
      const style = getComputedStyle(node);
      return { type: node.type ?? null, style: style.outlineStyle, width: parseFloat(style.outlineWidth) };`);
  }
  await page.evaluate("document.activeElement?.blur(); return true;");
  check(
    "keyboard focus shows a ring on the position and volume sliders",
    Object.values(rings).every(
      (ring) =>
        ring.type === "range" && ring.style === "solid" && ring.width >= 2,
    ),
    rings,
  );
}

/* Failure modes: Start station stays enabled for a song with no catalog id;
 * Playing Next artwork spills over the song text; the bar and Now Playing both
 * announce the radio text. */
async function checkNowPlayingDetails(page, check) {
  await openNowPlaying(page);
  const withoutId = await page.evaluate(`return ${NP_STATION}?.disabled;`);
  await fixtureCall(page, "setCurrentTrack", ["get-info-song"]);
  const withId = await waitFor(page, `${NP_STATION}?.disabled === false`);
  check(
    "Now Playing offers Start station only for a song with a catalog id",
    withoutId === true && withId,
    { withoutId, withId },
  );

  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    await music.setQueue({ songs: ["song-a", "song-c", "song-e"] });
    await music.play();
    return true;`);
  await waitFor(page, `document.querySelector('.now-playing-queue button')`);
  const row = await page.evaluate(`
    const button = document.querySelector(".now-playing-queue button");
    const art = button.querySelector(".artwork").getBoundingClientRect();
    const copy = button.querySelector(".now-playing-queue-copy").getBoundingClientRect();
    const box = button.getBoundingClientRect();
    return { left: box.left, artLeft: art.left, artRight: art.right, copyLeft: copy.left };`);
  check(
    "Playing Next artwork has its own column",
    row.artLeft >= row.left && row.artRight < row.copyLeft,
    row,
  );

  await fixtureCall(page, "setLive", [true]);
  await fixtureCall(page, "emitTimedMetadata", [
    { title: "Live Show", artist: "DJ Live" },
  ]);
  await waitFor(
    page,
    `document.querySelector('.now-playing .live-metadata-text')?.textContent.includes("Live Show")`,
  );
  const announced = `return [...document.querySelectorAll('.live-metadata-text[aria-live="polite"]')]
    .map((node) => (node.closest(".now-playing") ? "now-playing" : "bar"));`;
  const open = await page.evaluate(announced);
  await closeOverlay(page);
  await waitFor(
    page,
    `document.querySelector('.player-bar .live-metadata-text')?.getAttribute("aria-live") === "polite"`,
  );
  const shut = await page.evaluate(announced);
  check(
    "live radio text is announced by one place at a time",
    JSON.stringify(open) === '["now-playing"]' &&
      JSON.stringify(shut) === '["bar"]',
    { open, shut },
  );
  await fixtureCall(page, "setLive", [false]);
}

/* Every player control: on screen, big enough, uncovered and apart from the
 * others, with nothing scrolling sideways. */
const PLAYER_LAYOUT = `
  const bar = document.querySelector(".player-bar");
  const rect = (node) => node.getBoundingClientRect();
  const controls = [...bar.querySelectorAll(".player-artwork-button, .player-track > .icon-button, .transport-controls button, .player-actions button, input[type=range]")];
  const names = controls.map((node) => node.getAttribute("aria-label"));
  const problems = [];
  for (const [index, node] of controls.entries()) {
    const box = rect(node);
    const name = names[index];
    const slider = node.type === "range";
    if (box.width < (slider ? 40 : 23.5) || box.height < (slider ? 4 : 23.5)) problems.push("small " + name);
    if (box.left < 0 || box.right > innerWidth + 0.5 || box.top < rect(bar).top - 0.5 || box.bottom > innerHeight + 0.5) problems.push("outside " + name);
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    if (!node.contains(hit)) problems.push("covered " + name);
    for (const [other, next] of controls.entries()) {
      if (other <= index) continue;
      const b = rect(next);
      if (box.left < b.right - 0.5 && b.left < box.right - 0.5 && box.top < b.bottom - 0.5 && b.top < box.bottom - 0.5) problems.push(name + " overlaps " + names[other]);
    }
  }
  for (const label of ["Open Now Playing", "Previous song", "Next song", "Toggle shuffle", "Sleep timer", "Mini player", "Toggle Playing Next", "Playback position", "Volume"]) {
    // An armed sleep timer adds what is left to its button's name.
    const found = names.some((name) => name === label || (label === "Sleep timer" && name.startsWith("Sleep timer, ")));
    if (!found) problems.push("missing " + label);
  }
  if (!names.some((name) => name.startsWith("Repeat "))) problems.push("missing Repeat");
  if (bar.scrollWidth > bar.clientWidth + 1) problems.push("player bar scrolls sideways");
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) problems.push("page scrolls sideways");
  return { problems, width: innerWidth };`;

/** Picks a sleep timer option from the menu, as a click would. */
async function chooseSleepTimer(page, label) {
  await click(page, `document.querySelector('.sleep-timer-button')`);
  // The menu takes focus one frame after it opens.
  await waitFor(
    page,
    `document.querySelector('.sleep-timer-menu')?.contains(document.activeElement)`,
  );
  await click(
    page,
    `[...document.querySelectorAll('.sleep-timer-menu button')].find((item) => item.textContent.trim() === ${JSON.stringify(label)})`,
  );
  return waitFor(
    page,
    `!document.querySelector('.sleep-timer-menu') && document.activeElement === document.querySelector('.sleep-timer-button')`,
  );
}

/* Failure modes: a narrow window hides or squeezes player buttons, controls
 * overlap or scroll sideways, the long sleep timer label pushes a row off the
 * bar, the title bar buttons vanish, or focus drops to the page after a sleep
 * timer choice. */
async function checkPlayerLayout(page, check) {
  try {
    await dismissToasts(page);
    const layouts = {};
    for (const timer of ["Off", "End of song"]) {
      const focused = await chooseSleepTimer(page, timer);
      check(`focus returns to the sleep timer button after ${timer}`, focused);
      await page.evaluate("document.activeElement?.blur(); return true;");
      for (const width of [500, 700, 740, 1000]) {
        layouts[`${width} ${timer}`] = await atWidth(page, width, () =>
          page.evaluate(PLAYER_LAYOUT),
        );
      }
    }
    check(
      "every player control stays usable at 500, 700, 740 and 1000 px",
      Object.values(layouts).every((layout) => layout.problems.length === 0),
      layouts,
    );

    const narrow = await atWidth(page, 500, async () => {
      await openNowPlaying(page);
      const found = await page.evaluate(`
        const dialog = ${NP};
        const body = dialog.querySelector(".now-playing-body");
        const wanted = ['button[aria-label="Toggle shuffle"]', 'button[aria-label^="Repeat "]', 'input[aria-label="Volume"]'];
        return {
          missing: wanted.filter((selector) => !dialog.querySelector(selector)?.getClientRects().length),
          sideways: body.scrollWidth - body.clientWidth,
        };`);
      await closeOverlay(page);
      return found;
    });
    check(
      "Now Playing opened from the bar holds the playback modes and volume at 500 px",
      narrow.missing.length === 0 && narrow.sideways <= 1,
      narrow,
    );

    const navigation = await atWidth(page, 700, () =>
      page.evaluate(
        `return Boolean(document.querySelector(".titlebar-navigation")?.getClientRects().length);`,
      ),
    );
    check("the title bar keeps Back and Forward at 700 px", navigation);
  } finally {
    await closeOverlay(page);
    await chooseSleepTimer(page, "Off");
    await page.evaluate("document.activeElement?.blur(); return true;");
  }
}

const TOAST = (text) =>
  `[...document.querySelectorAll(".action-toast")].find((node) => node.textContent.includes(${JSON.stringify(text)}))`;

const raiseToast = (page, kind, message) =>
  page.evaluate(`
    window.dispatchEvent(new CustomEvent("arlet:action-${kind}", { detail: ${JSON.stringify(message)} }));
    return true;`);

const dismissToasts = (page) =>
  page.evaluate(`
    for (const button of document.querySelectorAll(".action-toast button")) button.click();
    return true;`);

/* Failure modes: an error is only announced politely, a notice interrupts, a
 * toast leaves while the pointer or focus is on it, never leaves afterwards,
 * or covers a notice at the bottom left. */
async function checkToasts(page, check) {
  try {
    await dismissToasts(page);
    await raiseToast(page, "notice", "Toast check notice");
    await raiseToast(page, "error", "Toast check focused");
    await raiseToast(page, "error", "Toast check hovered");
    await waitFor(page, TOAST("Toast check hovered"));
    const roles = await page.evaluate(`
      return {
        error: ${TOAST("Toast check hovered")}.getAttribute("role"),
        notice: ${TOAST("Toast check notice")}.getAttribute("role"),
        polite: document.querySelector('.action-toasts [role="status"]')?.textContent,
        container: document.querySelector(".action-toasts").getAttribute("aria-live"),
      };`);
    check(
      "an error toast is announced assertively and a notice politely",
      roles.error === "alert" &&
        roles.notice === null &&
        roles.polite === "Toast check notice" &&
        roles.container === null,
      roles,
    );

    const point = await page.evaluate(`
      const box = ${TOAST("Toast check hovered")}.querySelector(".action-toast-message").getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };`);
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      ...point,
    });
    await page.evaluate(
      `${TOAST("Toast check focused")}.querySelector("button").focus(); return true;`,
    );
    // The untouched notice is the clock: its full timeout has passed.
    const expired = await waitFor(
      page,
      `!(${TOAST("Toast check notice")})`,
      12_000,
    );
    const held = await page.evaluate(
      `return Boolean(${TOAST("Toast check hovered")}) && Boolean(${TOAST("Toast check focused")});`,
    );
    await page.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: 2,
      y: 2,
    });
    await page.evaluate("document.activeElement?.blur(); return true;");
    const released = await waitFor(
      page,
      `!document.querySelector(".action-toast")`,
      12_000,
    );
    check(
      "a toast stays while the pointer or focus is on it, then leaves",
      expired && held && released,
      { expired, held, released },
    );

    // Stands in for the widest notice.
    await page.evaluate(`
      const stand = document.createElement("div");
      stand.dataset.e2eNotice = "true";
      stand.style.cssText = "width:460px;max-width:100%;height:96px";
      document.querySelector(".notice-stack").append(stand);
      return true;`);
    const places = {};
    for (const width of [500, 700, 1000]) {
      places[width] = await atWidth(page, width, async () => {
        await raiseToast(page, "error", "Toast check beside a notice");
        await waitFor(page, `document.querySelector(".action-toast")`);
        await sleepForEntry(page);
        return page.evaluate(`
          const toast = document.querySelector(".action-toast").getBoundingClientRect();
          const notice = document.querySelector("[data-e2e-notice]").getBoundingClientRect();
          return {
            overlap: toast.left < notice.right && notice.left < toast.right && toast.top < notice.bottom && notice.top < toast.bottom,
            inside: toast.left >= 0 && toast.right <= innerWidth && toast.top >= 0 && toast.bottom <= innerHeight,
            width: toast.width,
          };`);
      });
    }
    check(
      "toasts and notices do not overlap at 500, 700 and 1000 px",
      Object.values(places).every(
        (place) => !place.overlap && place.inside && place.width >= 200,
      ),
      places,
    );
  } finally {
    await page.evaluate(
      `document.querySelector("[data-e2e-notice]")?.remove(); return true;`,
    );
    await dismissToasts(page);
  }
}

/** Waits for the toast entry animation, which moves the box. */
const sleepForEntry = (page) =>
  waitFor(
    page,
    `document.querySelector(".action-toast").getAnimations().every((item) => item.playState === "finished")`,
  );

/**
 * The app keeps a station lookup for the session, and e2e-radio-artist expects
 * to see its own. A reload drops it.
 */
async function forgetStationLookups(page) {
  await page.evaluate(
    "window.__ARLET_E2E_BEFORE_RELOAD__ = true; return true;",
  );
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  const ready = await waitFor(
    page,
    `!window.__ARLET_E2E_BEFORE_RELOAD__ && window.__ARLET_E2E_MUSIC__ && window.MusicKit?.getInstance?.()?.isAuthorized === true && document.querySelector(".app-shell .player-bar")`,
    30_000,
  );
  if (!ready) throw new Error("The app did not come back after a reload");
}

/* Failure mode: Now Playing lets a parked station be scrubbed. */
async function checkParkedStation(page, check) {
  try {
    await fixtureCall(page, "selectContext", ["nav-multi"]);
    const item = `document.querySelector('.context-menu [data-menu-item="start-station"]:not(:disabled)')`;
    await waitFor(page, item);
    await click(page, item);
    await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((entry) => entry.type === "setQueue" && entry.options?.url)`,
    );
    // The fixture queues no songs for a station URL; a playing song stands in.
    await fixtureCall(page, "setCurrentTrack", ["song-e"]);
    await waitFor(
      page,
      `document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track E"`,
    );
    await fixtureCall(page, "emitPlaybackTime", [42]);
    await page.evaluate(`
      const native = window.setTimeout;
      window.__ARLET_E2E_NP_SET_TIMEOUT__ = native;
      window.setTimeout = (callback, delay, ...rest) =>
        native(callback, delay === 60000 ? 50 : delay, ...rest);
      document.querySelector(".play-button")?.click();
      return true;`);
    const parked = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().transitions.some((entry) => entry.type === "stop")`,
      10_000,
    );
    await openNowPlaying(page);
    const locked = await waitFor(
      page,
      `${NP}.querySelector('input[aria-label="Playback position"]')?.disabled === true`,
    );
    check(
      "a parked station cannot be scrubbed in Now Playing",
      parked && locked,
      {
        parked,
        locked,
      },
    );
  } finally {
    await page.evaluate(`
      if (window.__ARLET_E2E_NP_SET_TIMEOUT__) {
        window.setTimeout = window.__ARLET_E2E_NP_SET_TIMEOUT__;
        delete window.__ARLET_E2E_NP_SET_TIMEOUT__;
      }
      return true;`);
    await closeOverlay(page);
    await forgetStationLookups(page);
    await leaveNoParkedQueue(page);
  }
}
