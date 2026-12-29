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
  await checkKeyboardOpen(page, check);
  await checkShortWindow(page, check);
  await checkNoticePlacement(page, check);
  await checkRowsHoldStill(page, check);
  await checkSongActions(page, check);
  await checkAutoplayList(page, check);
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
  return waitFor(
    page,
    `${NP} && ${NP}.contains(document.activeElement) && ${NP}.getAnimations().every((item) => item.playState === "finished")`,
  );
}

async function closeOverlay(page) {
  await click(page, CLOSE_NP);
  return waitFor(page, `!${NP}`);
}

/** Runs `body` with the viewport overridden, then restores the window. */
async function atWidth(page, width, body, height = 640) {
  const before = await page.evaluate("return window.innerWidth;");
  await page.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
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

const PLAY_LABEL = `document.querySelector(".player-bar .play-button")?.getAttribute("aria-label")`;

async function playSongs(page, songs) {
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    await music.setQueue({ songs: ${JSON.stringify(songs)} });
    await music.play();
    return true;`);
  return waitFor(
    page,
    `${PLAY_LABEL} === "Pause" && document.querySelector(".player-bar .player-track")?.dataset.contextId === ${JSON.stringify(songs[0])}`,
  );
}

/* Failure modes: opening by keyboard leaves focus on the close button, so the
 * next Space closes Now Playing and does not pause; the close button has no
 * tooltip. */
async function checkKeyboardOpen(page, check) {
  await playSongs(page, ["song-a", "song-c", "song-e"]);
  await page.evaluate("document.activeElement?.blur(); return true;");
  // A Tab press, so the app knows that focus is moved by keyboard.
  await pressKey(page, "Tab", "Tab", 9);
  await page.evaluate(`${OPEN_NP}?.focus(); return true;`);
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    text: "\r",
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
  });
  const opened = await waitFor(
    page,
    `${NP} && ${NP}.contains(document.activeElement)`,
  );
  const title = await page.evaluate(`return ${CLOSE_NP}?.title ?? null;`);
  check(
    "the Now Playing close button has a tooltip",
    title === "Close Now Playing",
    { title },
  );
  const before = (await transitions(page)).length;
  for (const type of ["keyDown", "keyUp"]) {
    await page.send("Input.dispatchKeyEvent", {
      type,
      key: " ",
      code: "Space",
      windowsVirtualKeyCode: 32,
      ...(type === "keyDown" ? { text: " " } : {}),
    });
  }
  const paused = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${before}).some((item) => item.type === "pause")`,
  );
  // Longer than the exit fade, so a closed overlay would be gone by now.
  await sleep(400);
  const stayed = await page.evaluate(`return Boolean(${NP});`);
  check(
    "Space right after opening Now Playing by keyboard pauses and keeps it open",
    opened && paused && stayed,
    { opened, paused, stayed },
  );
  await closeOverlay(page);
  await page.evaluate("document.activeElement?.blur(); return true;");
}

/** Every control of the open view must lie inside the window and be hittable. */
const WINDOW_FIT = `
  const dialog = document.querySelector(".now-playing");
  const nodes = [...dialog.querySelectorAll(".now-playing-header button, .now-playing-controls button, .now-playing-controls input")];
  const problems = nodes.flatMap((node) => {
    const box = node.getBoundingClientRect();
    const name = node.getAttribute("aria-label") ?? node.textContent.trim();
    if (box.top < 0 || box.bottom > innerHeight + 0.5 || box.left < 0 || box.right > innerWidth + 0.5) return ["outside " + name];
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return node.contains(hit) ? [] : ["covered " + name];
  });
  const cover = dialog.querySelector(".now-playing-artwork-stage").getBoundingClientRect();
  return { problems, count: nodes.length, cover: Math.round(cover.width), height: innerHeight };`;

/* Failure modes: a short window pushes the transport, seek or volume off the
 * bottom; the cover grows past its old size; the side panel blurs what is
 * behind it again, or the drift repaints on every frame. */
async function checkShortWindow(page, check) {
  await dismissToasts(page);
  await openNowPlaying(page);
  const sizes = {};
  for (const [width, height] of [
    [960, 480],
    [1000, 540],
    [1280, 900],
  ]) {
    sizes[`${width}x${height}`] = await atWidth(
      page,
      width,
      () => page.evaluate(WINDOW_FIT),
      height,
    );
  }
  check(
    "every Now Playing control stays inside the window from 960x480 up",
    Object.values(sizes).every(
      (size) =>
        size.problems.length === 0 && size.count >= 8 && size.cover <= 320,
    ),
    sizes,
  );
  const paint = await page.evaluate(`
    const side = document.querySelector(".now-playing-side");
    const bloom = document.querySelector(".now-playing-artwork-bloom");
    return {
      backdrop: getComputedStyle(side).backdropFilter,
      timing: bloom ? getComputedStyle(bloom).animationTimingFunction : null,
    };`);
  check(
    "Now Playing blurs nothing behind its panel and drifts in steps",
    paint.backdrop === "none" && /^steps\(/u.test(paint.timing ?? ""),
    paint,
  );
  await closeOverlay(page);
}

const HITS = (selectors) => `
  return Object.fromEntries(${JSON.stringify(selectors)}.map((selector) => {
    const node = document.querySelector(selector);
    const box = node?.getBoundingClientRect();
    const hit = box && document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return [selector, Boolean(node?.contains(hit))];
  }));`;

/* Failure mode: a notice covers the play button of Now Playing, or Settings and
 * Account at the foot of the icon rail. */
async function checkNoticePlacement(page, check) {
  await dismissToasts(page);
  await page.evaluate(`
    const stand = document.createElement("div");
    stand.dataset.e2eNotice = "true";
    stand.style.cssText = "width:460px;max-width:100%;height:96px";
    document.querySelector(".notice-stack").append(stand);
    return true;`);
  try {
    const playing = {};
    await openNowPlaying(page);
    for (const width of [740, 1000]) {
      playing[width] = await atWidth(
        page,
        width,
        () => page.evaluate(HITS([".now-playing-controls .play-button"])),
        700,
      );
    }
    await closeOverlay(page);
    const rail = await atWidth(page, 740, () =>
      page.evaluate(
        HITS([
          '.sidebar-footer button[aria-label="Settings"]',
          ".sidebar-footer .account-link",
        ]),
      ),
    );
    check(
      "a notice covers neither Now Playing's play button nor the icon rail",
      [...Object.values(playing), rail].every((hits) =>
        Object.values(hits).every(Boolean),
      ),
      { playing, rail },
    );
  } finally {
    await page.evaluate(
      `document.querySelector("[data-e2e-notice]")?.remove(); return true;`,
    );
    await closeOverlay(page);
  }
}

/* Preact keeps a row's listener on its button, and every render of the row
 * makes a new one, so the same function means the row was not rendered. */
const ROW_LISTENER = `(() => {
  const node = document.querySelector(".now-playing-queue button");
  for (const value of Object.values(node ?? {})) {
    if (!value || typeof value !== "object") continue;
    const found = Object.entries(value).find(([key, item]) => /click/i.test(key) && typeof item === "function");
    if (found) return found[1];
  }
  return null;
})()`;

const setVolumeSlider = (page, value) =>
  page.evaluate(`
    const input = document.querySelector('.now-playing input[aria-label="Volume"]');
    input.value = String(${value});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;`);

/* Failure mode: each step of a volume drag renders every queue row again. */
async function checkRowsHoldStill(page, check) {
  await playSongs(page, ["song-a", "song-c", "song-e"]);
  await openNowPlaying(page);
  await waitFor(page, `document.querySelector(".now-playing-queue button")`);
  const volume = await page.evaluate(
    `return Number(document.querySelector('.now-playing input[aria-label="Volume"]').value);`,
  );
  const found = await page.evaluate(
    `window.__ARLET_E2E_ROW__ = ${ROW_LISTENER}; return Boolean(window.__ARLET_E2E_ROW__);`,
  );
  for (const value of [0.2, 0.35, 0.5, 0.65]) {
    await setVolumeSlider(page, value);
    await sleep(60);
  }
  // Past the delay before the dragged level is saved.
  await sleep(1500);
  const heldStill = await page.evaluate(
    `return ${ROW_LISTENER} === window.__ARLET_E2E_ROW__;`,
  );
  // The probe does see a render when the rows change.
  await page.evaluate(
    `await window.MusicKit.getInstance().skipToNextItem(); return true;`,
  );
  const rendered = await waitFor(
    page,
    `${ROW_LISTENER} !== window.__ARLET_E2E_ROW__`,
  );
  check(
    "a volume drag does not render Now Playing's queue rows again",
    found && heldStill && rendered,
    { found, heldStill, rendered },
  );
  await setVolumeSlider(page, volume);
  await page.evaluate("delete window.__ARLET_E2E_ROW__; return true;");
  await closeOverlay(page);
}

const MENU = `document.querySelector(".context-menu")`;

/** Opens the menu of an element, as a right-click on it would. */
async function openMenu(page, expression) {
  await page.evaluate(`
    const node = ${expression};
    const box = node?.getBoundingClientRect();
    node?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: box.left + 8, clientY: box.top + 8 }));
    return true;`);
  return readMenu(page);
}

async function readMenu(page) {
  await waitFor(page, MENU);
  return page.evaluate(
    `return [...document.querySelectorAll(".context-menu [data-menu-item]")].map((node) => node.dataset.menuItem);`,
  );
}

async function chooseItem(page, id) {
  const item = `document.querySelector('.context-menu [data-menu-item="${id}"]:not(:disabled)')`;
  // Album and artist items can arrive after the menu opens.
  await waitFor(page, item, 3000);
  const chosen = await click(page, item);
  if (chosen) await waitFor(page, `!${MENU}`);
  return chosen;
}

async function closeMenu(page) {
  const open = await page.evaluate(`return Boolean(${MENU});`);
  if (!open) return true;
  await pressKey(page, "Escape", "Escape", 27);
  return waitFor(page, `!${MENU}`);
}

const HERO = `document.querySelector(".now-playing-artwork-stage")`;
const UP_NEXT_ROW = (index) =>
  `document.querySelectorAll(".now-playing-queue > li")[${index}]`;
const UP_NEXT_TITLES = `[...document.querySelectorAll(".now-playing-queue strong")].map((node) => node.textContent)`;
const has = (ids, wanted) => wanted.every((id) => ids.includes(id));

/* Failure modes: "Play now" on the playing song replaces the queue with that
 * one song; songs in Now Playing have no menu or no keyboard route to it; "Play
 * now" on an upcoming row rebuilds the queue; a page opened from the menu stays
 * behind Now Playing. */
async function checkSongActions(page, check) {
  const since = async (mark) => (await transitions(page)).slice(mark);
  const queueIds = async () =>
    (await fixtureCall(page, "snapshot")).queue.items.map((item) => item.id);
  // get-info-song has a catalog twin, so its menu offers Get info.
  const songs = ["get-info-song", "song-c", "song-e"];
  try {
    await dismissToasts(page);
    await playSongs(page, songs);
    await fixtureCall(page, "emitPlaybackTime", [42]);
    const artwork = await page.evaluate(
      `return document.querySelector(".player-track")?.dataset.contextArtwork ?? null;`,
    );
    let mark = (await transitions(page)).length;
    await openMenu(page, `document.querySelector(".player-track")`);
    await chooseItem(page, "play-now");
    const restarted = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${mark}).some((item) => item.type === "seekToTime" && item.seconds === 0)`,
    );
    const barSteps = await since(mark);
    const barQueue = await queueIds();
    check(
      "Play now on the playing song in the player bar restarts it and keeps the queue",
      Boolean(artwork) &&
        restarted &&
        !barSteps.some((item) => item.type === "setQueue") &&
        JSON.stringify(barQueue) === JSON.stringify(songs),
      { artwork, restarted, barSteps, barQueue },
    );

    const commands = ["setQueue", "seekToTime", "selectIndex", "play", "stop"];
    await fixtureCall(page, "setLive", [true]);
    await fixtureCall(page, "emitTimedMetadata", [
      { title: "Live Show", artist: "DJ Live" },
    ]);
    await waitFor(
      page,
      `document.querySelector('.player-bar .live-metadata-text')?.textContent.includes("Live Show")`,
    );
    mark = (await transitions(page)).length;
    await openMenu(page, `document.querySelector(".player-track")`);
    const liveChosen = await chooseItem(page, "play-now");
    await sleep(500);
    const liveSteps = (await since(mark)).filter((item) =>
      commands.includes(item.type),
    );
    check(
      "Play now on the playing radio station does not start it again",
      liveChosen && liveSteps.length === 0,
      { liveChosen, liveSteps },
    );
    await fixtureCall(page, "setLive", [false]);

    await playSongs(page, songs);
    await openMenu(page, `document.querySelector(".player-track")`);
    await page.evaluate(
      `await window.MusicKit.getInstance().skipToNextItem(); return true;`,
    );
    await waitFor(
      page,
      `document.querySelector(".player-bar .player-track")?.dataset.contextId === "song-c"`,
    );
    mark = (await transitions(page)).length;
    const staleChosen = await chooseItem(page, "play-now");
    await sleep(500);
    const staleSteps = (await since(mark)).filter((item) =>
      commands.includes(item.type),
    );
    const staleQueue = await queueIds();
    check(
      "Play now from a menu whose row now shows another song changes nothing",
      staleChosen &&
        staleSteps.length === 0 &&
        JSON.stringify(staleQueue) === JSON.stringify(songs),
      { staleChosen, staleSteps, staleQueue },
    );
    await playSongs(page, songs);

    // MusicKit ignores a play() within 250 ms of the fixture's own play().
    await sleep(300);
    await openNowPlaying(page);
    await click(page, `document.querySelector(".player-bar .play-button")`);
    await waitFor(page, `${PLAY_LABEL} === "Play"`);
    mark = (await transitions(page)).length;
    const heroItems = await openMenu(page, HERO);
    await chooseItem(page, "play-now");
    const resumed = await waitFor(page, `${PLAY_LABEL} === "Pause"`);
    const heroSteps = await since(mark);
    check(
      "the song in Now Playing has the song menu, and Play now resumes it",
      has(heroItems, ["play-now", "add-to-playlist", "get-info"]) &&
        resumed &&
        !heroSteps.some((item) => item.type === "setQueue"),
      { heroItems, resumed, heroSteps },
    );

    const more = `document.querySelector('.now-playing-controls button[aria-label^="More actions for "]')`;
    await page.evaluate(`${more}?.focus(); return true;`);
    await click(page, more);
    const moreItems = await readMenu(page);
    await closeMenu(page);
    const returned = await waitFor(
      page,
      `document.activeElement === ${more} && Boolean(${NP})`,
    );
    check(
      "More actions in Now Playing opens the song menu and takes focus back",
      has(moreItems, ["add-to-playlist", "get-info"]) && returned,
      { moreItems, returned },
    );

    const nextItems = await openMenu(page, UP_NEXT_ROW(0));
    await closeMenu(page);
    const laterItems = await openMenu(page, UP_NEXT_ROW(1));
    await chooseItem(page, "remove-from-queue");
    const removed = await waitFor(
      page,
      `JSON.stringify(${UP_NEXT_TITLES}) === '["Track C"]'`,
    );
    check(
      "Now Playing's upcoming rows offer Remove from queue and Move to top",
      has(nextItems, ["remove-from-queue", "play-now"]) &&
        !nextItems.includes("move-to-top") &&
        has(laterItems, ["remove-from-queue", "move-to-top"]) &&
        removed,
      { nextItems, laterItems, removed },
    );

    mark = (await transitions(page)).length;
    await openMenu(page, UP_NEXT_ROW(0));
    await chooseItem(page, "play-now");
    const moved = await waitFor(
      page,
      `document.querySelector(".player-bar .player-track")?.dataset.contextId === "song-c"`,
    );
    const rowSteps = await since(mark);
    check(
      "Play now on an upcoming row in Now Playing selects it in the queue",
      moved &&
        rowSteps.some((item) => item.type === "selectIndex") &&
        !rowSteps.some((item) => item.type === "setQueue"),
      { moved, rowSteps },
    );

    await closeOverlay(page);
    await fixtureCall(page, "setCurrentTrack", ["nav-multi"]);
    await waitFor(
      page,
      `document.querySelector(".player-bar .player-track")?.dataset.contextId === "nav-multi"`,
    );
    await openNowPlaying(page);
    await openMenu(page, HERO);
    const went = await chooseItem(page, "go-to-album");
    const left = await waitFor(
      page,
      `!${NP} && location.hash.includes("nav-album")`,
    );
    check(
      "Go to album from a Now Playing menu closes Now Playing",
      went && left,
      {
        went,
        left,
      },
    );
  } finally {
    await page.evaluate(`
      document.querySelector(".context-menu") && document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      location.hash = "#/home";
      return true;`);
    await closeOverlay(page);
    await dismissToasts(page);
  }
}

/* Failure modes: Autoplay songs sit unlabelled among the user's own songs, offer
 * queue edits, or leave Shuffle and Repeat off without saying why. */
async function checkAutoplayList(page, check) {
  await fixtureCall(page, "reset");
  await fixtureCall(page, "configure", [{ autoplayStation: "ok" }]);
  const before = await page.evaluate(`
    const music = window.MusicKit.getInstance();
    const before = music.autoplayEnabled === true;
    music.autoplayEnabled = true;
    return before;`);
  try {
    await playSongs(page, ["song-a", "song-c"]);
    await openNowPlaying(page);
    const shown = await waitFor(
      page,
      `document.querySelector(".now-playing-autoplay-list li")`,
    );
    const lists = await page.evaluate(`
      const titles = (selector) => [...document.querySelectorAll(selector)].map((node) => node.textContent);
      return {
        heading: document.querySelector(".now-playing-autoplay-heading")?.textContent ?? null,
        user: titles(".now-playing-queue:not(.now-playing-autoplay-list) strong"),
        autoplay: titles(".now-playing-autoplay-list strong"),
      };`);
    const items = await openMenu(
      page,
      `document.querySelector(".now-playing-autoplay-list li")`,
    );
    await closeMenu(page);
    check(
      "Now Playing lists Autoplay songs under their own heading without queue edits",
      shown &&
        lists.heading === "Autoplay" &&
        JSON.stringify(lists.user) === '["Track C"]' &&
        lists.autoplay.length > 0 &&
        lists.autoplay.every((title) => title.startsWith("Autoplay Song")) &&
        items.includes("play-now") &&
        !items.includes("remove-from-queue") &&
        !items.includes("move-to-top"),
      { shown, ...lists, items },
    );

    await page.evaluate(
      `await window.MusicKit.getInstance().changeToMediaAtIndex(2); return true;`,
    );
    const locked = await waitFor(
      page,
      `document.querySelector('.now-playing button[aria-label="Toggle shuffle"]')?.disabled === true`,
    );
    const titles = await page.evaluate(`
      return [".now-playing", ".player-bar"].flatMap((root) =>
        ['button[aria-label="Toggle shuffle"]', 'button[aria-label^="Repeat "]']
          .map((selector) => document.querySelector(root + " " + selector)?.title ?? null));`);
    check(
      "Shuffle and Repeat say why they are off during an Autoplay song",
      locked &&
        titles.every((title) => title === "Not available for Autoplay songs"),
      { locked, titles },
    );
  } finally {
    await closeOverlay(page);
    await page.evaluate(
      `window.MusicKit.getInstance().autoplayEnabled = ${before}; return true;`,
    );
    await fixtureCall(page, "configure", [{ autoplayStation: "refused" }]);
    await leaveNoParkedQueue(page);
  }
}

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
    const mark = (await transitions(page)).length;
    await fixtureCall(page, "selectContext", ["nav-multi"]);
    const item = `document.querySelector('.context-menu [data-menu-item="start-station"]:not(:disabled)')`;
    await waitFor(page, item);
    await click(page, item);
    // The station queues its own songs; pressing on sooner would pause
    // nothing.
    const started = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${mark}).some((entry) => entry.type === "play" && entry.id === "station-song-1") && ${PLAY_LABEL} === "Pause"`,
      10_000,
    );
    await fixtureCall(page, "emitPlaybackTime", [42]);
    const pauseMark = (await transitions(page)).length;
    await page.evaluate(`
      const native = window.setTimeout;
      window.__ARLET_E2E_NP_SET_TIMEOUT__ = native;
      window.setTimeout = (callback, delay, ...rest) =>
        native(callback, delay === 60000 ? 50 : delay, ...rest);
      document.querySelector(".play-button")?.click();
      return true;`);
    const parked = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${pauseMark}).some((entry) => entry.type === "stop")`,
      10_000,
    );
    await openNowPlaying(page);
    const locked = await waitFor(
      page,
      `${NP}.querySelector('input[aria-label="Playback position"]')?.disabled === true`,
    );
    check(
      "a parked station cannot be scrubbed in Now Playing",
      started && parked && locked,
      {
        started,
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
