#!/usr/bin/env node

/* Failure modes live in docs/TESTING.md ("Seeking"). The player-bar slider is
 * driven with CDP mouse input so Chromium's own range handling decides when
 * `change` fires; the fixture's emitPlaybackTime stands in for MusicKit ticks. */

import { fixtureCall, sleep, waitFor as pollFor } from "./e2e-helpers.js";

const ALBUM_ID = "album-1";
const SLIDER = `.player-bar input[aria-label="Playback position"]`;
const TITLE = `document.querySelector(".player-bar .player-track-copy strong")?.textContent`;
const PLAY_LABEL = `document.querySelector(".play-button")?.getAttribute("aria-label")`;
const VALUE = `document.querySelector(${JSON.stringify(SLIDER)})?.value`;
const SLIDER_FOCUSED = `document.activeElement === document.querySelector(${JSON.stringify(SLIDER)})`;
const SPOKEN = `document.querySelector(${JSON.stringify(SLIDER)})?.getAttribute("aria-valuetext")`;
const SEEK_HELD = `window.__ARLET_E2E_MUSIC__.snapshot().seekHeld`;
const CTRL = 2;
const KEY = {
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
};

const waitFor = (page, expression, timeoutMs = 5_000) =>
  pollFor(page, expression, timeoutMs, 50);

function formatTime(seconds) {
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** A tick position well away from `seconds` on the 180 s fixture track. */
function farFrom(seconds, offset) {
  return seconds > 90 ? seconds - offset : seconds + offset;
}

async function snapshot(page) {
  return page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();");
}

function seeksSince(before, after) {
  return after.transitions
    .slice(before.transitions.length)
    .filter((item) => item.type === "seekToTime")
    .map((item) => item.seconds);
}

async function slider(page) {
  return page.evaluate(`
    const input = document.querySelector(${JSON.stringify(SLIDER)});
    return {
      value: Number(input?.value),
      label: input?.closest(".player-progress")?.querySelector("span")?.textContent ?? null,
    };`);
}

/** Viewport point at `fraction` of the slider track. */
async function pointAt(page, fraction) {
  return page.evaluate(`
    const rect = document.querySelector(${JSON.stringify(SLIDER)}).getBoundingClientRect();
    const inset = 8;
    return {
      x: rect.left + inset + ${fraction} * (rect.width - inset * 2),
      y: rect.top + rect.height / 2,
    };`);
}

async function mouse(page, type, point) {
  await page.send("Input.dispatchMouseEvent", {
    type,
    x: point.x,
    y: point.y,
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
  });
}

/** Clicks the slider; returns the value the press put on it. */
async function clickAt(page, fraction) {
  const point = await pointAt(page, fraction);
  await mouse(page, "mousePressed", point);
  const pressed = await slider(page);
  await mouse(page, "mouseReleased", point);
  return pressed.value;
}

async function tick(page, seconds) {
  await fixtureCall(page, "emitPlaybackTime", [seconds, 180]);
}

async function seekedTo(page, before, seconds) {
  return waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${before.transitions.length}).some((item) => item.type === "seekToTime" && item.seconds === ${seconds})`,
  );
}

async function press(page, key, modifiers = 0) {
  const base = {
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    modifiers,
  };
  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    ...base,
    ...(key.text ? { text: key.text, unmodifiedText: key.text } : {}),
  });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(150);
}

const countSince = (before, after, type) =>
  after.transitions
    .slice(before.transitions.length)
    .filter((item) => item.type === type).length;

/*
 * Keys and presses on a slider that has focus. Failure modes: Space or Ctrl+
 * arrows die on the slider; its own arrows stop working; a screen reader is
 * given a new time on every tick; a press just off the line misses; a press
 * held across a song change seeks in the next song.
 */
async function checkSliderInput(page, check) {
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await tick(page, 100);
  await waitFor(page, `${VALUE} === "100"`);
  await clickAt(page, 0.5);
  const focused = await page.evaluate(`return ${SLIDER_FOCUSED};`);
  await sleep(350);
  let before = await snapshot(page);
  await press(page, KEY.space);
  const paused = await waitFor(page, `${PLAY_LABEL} === "Play"`, 2_000);
  await sleep(350);
  await press(page, KEY.space);
  const resumed = await waitFor(page, `${PLAY_LABEL} === "Pause"`, 2_000);
  let after = await snapshot(page);
  check(
    "after a click on the position slider, Space pauses and Space again resumes",
    focused &&
      paused &&
      resumed &&
      countSince(before, after, "pause") === 1 &&
      countSince(before, after, "play") === 1,
    { focused, paused, resumed },
  );

  await clickAt(page, 0.5);
  before = await snapshot(page);
  await press(page, KEY.right, CTRL);
  const skipped = await waitFor(page, `${TITLE} === "Album Track B"`, 3_000);
  after = await snapshot(page);
  check(
    "after a click on the position slider, Ctrl+Right plays the next song",
    skipped && countSince(before, after, "next") === 1,
    { skipped, seeks: seeksSince(before, after) },
  );
  if (skipped) {
    await sleep(350);
    await press(page, KEY.left, CTRL);
    await waitFor(page, `${TITLE} === "Album Track A"`, 3_000);
  }

  await tick(page, 60);
  await clickAt(page, 0.5);
  const at = (await slider(page)).value;
  await waitFor(page, `${VALUE} === "${at}"`);
  before = await snapshot(page);
  await press(page, KEY.right);
  check(
    "the focused position slider still takes a bare arrow itself",
    await seekedTo(page, before, at + 1),
    { at, seeks: seeksSince(before, await snapshot(page)) },
  );

  // Refocused, so the spoken text is the one a screen reader hears on arrival.
  await waitFor(page, `${VALUE} === "${at + 1}"`);
  // The fixture seeks after 250 ms, as live MusicKit does, and until then the
  // app holds the target against ticks.
  await sleep(500);
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  // The blur reaches the page first, so the watch starts on settled text.
  await waitFor(page, `${SPOKEN} === "${formatTime(at + 1)} of 3:00"`);
  await page.evaluate(`
    const input = document.querySelector(${JSON.stringify(SLIDER)});
    input.focus();
    window.__ARLET_E2E_SPOKEN__ = [];
    window.__ARLET_E2E_SPOKEN_WATCH__ = new MutationObserver(() => {
      window.__ARLET_E2E_SPOKEN__.push(input.getAttribute("aria-valuetext"));
    });
    window.__ARLET_E2E_SPOKEN_WATCH__.observe(input, {
      attributes: true,
      attributeFilter: ["aria-valuetext"],
    });
    return true;`);
  const spoken = () =>
    page.evaluate(`return window.__ARLET_E2E_SPOKEN__.slice();`);
  try {
    for (const step of [2, 3, 4]) await tick(page, at + step);
    const moved = await waitFor(page, `${VALUE} === "${at + 4}"`, 2_000);
    const onTicks = await spoken();
    check(
      "a focused position slider keeps its spoken time through playback ticks",
      moved && onTicks.length === 0,
      { at, onTicks },
    );
    await press(page, KEY.right);
    await sleep(300);
    const onArrow = (await spoken()).slice(onTicks.length);
    check(
      "an arrow key on the position slider speaks the new time once, without the total",
      JSON.stringify(onArrow) === JSON.stringify([formatTime(at + 5)]),
      { at, onArrow },
    );
  } finally {
    await page.evaluate(`
      window.__ARLET_E2E_SPOKEN_WATCH__?.disconnect();
      delete window.__ARLET_E2E_SPOKEN_WATCH__;
      delete window.__ARLET_E2E_SPOKEN__;
      document.activeElement?.blur();
      return true;`);
  }

  await tick(page, 100);
  await waitFor(page, `${VALUE} === "100"`);
  const line = await pointAt(page, 0.3);
  const above = { x: line.x, y: line.y - 7 };
  before = await snapshot(page);
  await mouse(page, "mousePressed", above);
  await mouse(page, "mouseReleased", above);
  await sleep(300);
  after = await snapshot(page);
  check(
    "a click 7px above the position line still seeks",
    seeksSince(before, after).length === 1,
    { above, seeks: seeksSince(before, after) },
  );

  await tick(page, 50);
  before = await snapshot(page);
  await mouse(page, "mousePressed", await pointAt(page, 0.6));
  await fixtureCall(page, "setCurrentTrack", ["song-a"]);
  const changed = await waitFor(page, `${TITLE} === "Track A"`, 3_000);
  // The new song's length arrives, so the slider stays usable under the press.
  await tick(page, 5);
  const to = await pointAt(page, 0.8);
  await mouse(page, "mouseMoved", to);
  await mouse(page, "mouseReleased", to);
  await sleep(400);
  after = await snapshot(page);
  check(
    "a position slider press held across a song change seeks nothing",
    changed && seeksSince(before, after).length === 0,
    { changed, seeks: seeksSince(before, after) },
  );
  await tick(page, 20);
  await waitFor(page, `${VALUE} === "20"`);
  before = await snapshot(page);
  const next = await clickAt(page, 0.4);
  check(
    "the next press on the position slider after a song change seeks",
    await seekedTo(page, before, next),
    { next, seeks: seeksSince(before, await snapshot(page)) },
  );
  await page.evaluate(`document.activeElement?.blur(); return true;`);
}

/** Clicks, drags, and seeks against playback ticks and slow seeks. */
export async function runSeek({ page, check }) {
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/album/${ALBUM_ID}";
    return true;
  `);
  const albumReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 2 && [...document.querySelectorAll("button")].some((item) => item.textContent?.trim() === "Play")`,
    10_000,
  );
  await page.evaluate(`
    [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Play")?.click();
    return true;
  `);
  const started = await waitFor(
    page,
    `${TITLE} === "Album Track A" && ${PLAY_LABEL} === "Pause"`,
    10_000,
  );
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await tick(page, 120);
  const ready =
    albumReady &&
    started &&
    (await waitFor(page, `${VALUE} === "120"`)) &&
    (await waitFor(
      page,
      `document.querySelector(${JSON.stringify(SLIDER)}) && !document.querySelector(${JSON.stringify(SLIDER)}).disabled`,
    ));
  check("seek scenario plays an album at 2:00 of 3:00", ready);
  if (!ready) return;

  try {
    // Failure mode: an hour or more reads as minutes, such as "62:05". Checked
    // before any seek, because a pending seek ignores ticks away from it.
    const readTimes = `(() => {
      const input = document.querySelector(${JSON.stringify(SLIDER)});
      const labels = [...input.closest(".player-progress").querySelectorAll("span")].map((node) => node.textContent);
      return { labels, spoken: input.getAttribute("aria-valuetext") };
    })()`;
    await fixtureCall(page, "emitPlaybackTime", [3725, 5400]);
    await waitFor(page, `${VALUE} === "3725"`);
    const long = await page.evaluate(`return ${readTimes};`);
    check(
      "times of an hour or more read as h:mm:ss",
      long.labels.join(" ") === "1:02:05 1:30:00" &&
        long.spoken === "1:02:05 of 1:30:00",
      long,
    );
    await tick(page, 120);
    await waitFor(page, `${VALUE} === "120"`);

    // 1. A tick between press and release, on a click behind the playhead.
    let before = await snapshot(page);
    const back = await pointAt(page, 0.25);
    await mouse(page, "mousePressed", back);
    const pressed = await slider(page);
    await tick(page, 121);
    const duringPress = await slider(page);
    await mouse(page, "mouseReleased", back);
    const backSeeked = await seekedTo(page, before, pressed.value);
    check(
      "a click behind the playhead seeks there even when a tick lands mid-press",
      pressed.value < 100 && backSeeked,
      { pressed, seeks: seeksSince(before, await snapshot(page)) },
    );
    check(
      "a tick mid-press leaves the thumb and time label at the pointer",
      duringPress.value === pressed.value &&
        duringPress.label === formatTime(pressed.value),
      { pressed, duringPress },
    );
    await waitFor(page, `${VALUE} === "${pressed.value}"`);

    // 2. A drag with ticks between pointer moves.
    await tick(page, pressed.value + 1);
    before = await snapshot(page);
    const samples = [];
    await mouse(page, "mousePressed", await pointAt(page, 0.2));
    for (const [index, fraction] of [0.35, 0.5, 0.65].entries()) {
      await mouse(page, "mouseMoved", await pointAt(page, fraction));
      const moved = await slider(page);
      await tick(page, pressed.value + 2 + index);
      samples.push({ moved, afterTick: await slider(page) });
    }
    const dragEnd = samples.at(-1).moved.value;
    await mouse(page, "mouseReleased", await pointAt(page, 0.65));
    const dragSeeked = await seekedTo(page, before, dragEnd);
    await sleep(300);
    const dragSeeks = seeksSince(before, await snapshot(page));
    check(
      "a drag follows the pointer through playback ticks",
      samples.every(
        ({ moved, afterTick }) =>
          afterTick.value === moved.value &&
          afterTick.label === formatTime(moved.value),
      ) && new Set(samples.map(({ moved }) => moved.value)).size === 3,
      { samples },
    );
    check(
      "a drag seeks once, to where it was released",
      dragSeeked && JSON.stringify(dragSeeks) === JSON.stringify([dragEnd]),
      { dragEnd, dragSeeks },
    );

    // 3. Stale ticks while seekToTime is in flight.
    await fixtureCall(page, "configure", [{ holdSeek: true }]);
    await tick(page, dragEnd + 1);
    await waitFor(page, `${VALUE} === "${dragEnd + 1}"`);
    before = await snapshot(page);
    const target = await clickAt(page, 0.85);
    const held = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().seekHeld === 1`,
    );
    await tick(page, dragEnd + 2);
    await tick(page, dragEnd + 3);
    const whileHeld = await slider(page);
    check(
      "stale ticks during an in-flight seek do not snap the thumb back",
      held &&
        whileHeld.value === target &&
        whileHeld.label === formatTime(target),
      { target, whileHeld, seeks: seeksSince(before, await snapshot(page)) },
    );
    await fixtureCall(page, "releaseSeek");
    await tick(page, target + 1);
    check(
      "once the seek lands, ticks move the thumb again",
      await waitFor(page, `${VALUE} === "${target + 1}"`),
      { target, after: await slider(page) },
    );

    // 4. Two seeks in flight; the older one finishes first.
    before = await snapshot(page);
    const older = await clickAt(page, 0.3);
    // Live MusicKit drops a seek that another follows within 250 ms.
    await waitFor(page, `${SEEK_HELD} === 1`);
    const newer = await clickAt(page, 0.6);
    const bothHeld = await waitFor(page, `${SEEK_HELD} === 2`);
    await fixtureCall(page, "releaseSeek", [1]);
    await sleep(100);
    const afterOlder = await slider(page);
    await fixtureCall(page, "releaseSeek");
    await sleep(100);
    const afterNewer = await slider(page);
    check(
      "an older seek finishing late does not override a newer one",
      bothHeld &&
        older !== newer &&
        afterOlder.value === newer &&
        afterNewer.value === newer,
      {
        older,
        newer,
        afterOlder,
        afterNewer,
        seeks: seeksSince(before, await snapshot(page)),
      },
    );

    // 5. A seek that lands without a confirming tick, and one that never lands.
    const landing = await clickAt(page, 0.15);
    const landingHeld = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().seekHeld === 1`,
    );
    await sleep(3_500);
    await tick(page, farFrom(landing, 60));
    const inFlight = await slider(page);
    check(
      "a seek still in flight after 3.5 seconds keeps the thumb at its target",
      landingHeld &&
        inFlight.value === landing &&
        inFlight.label === formatTime(landing),
      { landing, inFlight },
    );
    await fixtureCall(page, "releaseSeek");
    await tick(page, farFrom(landing, 60));
    const justLanded = await slider(page);
    check(
      "a stale tick just after a seek lands keeps the thumb at its target",
      justLanded.value === landing && justLanded.label === formatTime(landing),
      { landing, justLanded },
    );
    await sleep(3_500);
    const later = farFrom(landing, 45);
    await tick(page, later);
    check(
      "a landed seek with no confirming tick lets go of the slider after 3 seconds",
      await waitFor(page, `${VALUE} === "${later}"`, 2_000),
      { landing, later, after: await slider(page) },
    );

    const never = await clickAt(page, 0.6);
    const neverHeld = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().seekHeld === 1`,
    );
    await sleep(10_500);
    const expired = farFrom(never, 60);
    await tick(page, expired);
    check(
      "a seek that never finishes lets go of the slider after 10 seconds",
      neverHeld && (await waitFor(page, `${VALUE} === "${expired}"`, 2_000)),
      { never, expired, after: await slider(page) },
    );
    await fixtureCall(page, "releaseSeek");
    const afterLateFinish = farFrom(never, 30);
    await tick(page, afterLateFinish);
    check(
      "a seek that finishes after letting go does not hold the slider again",
      await waitFor(page, `${VALUE} === "${afterLateFinish}"`, 2_000),
      { never, expired, afterLateFinish, after: await slider(page) },
    );

    // 6. A press whose release never reaches the window (focus lost mid-drag).
    await tick(page, 100);
    await waitFor(page, `${VALUE} === "100"`);
    const lost = await pointAt(page, 0.9);
    await mouse(page, "mousePressed", lost);
    const pressedLost = await slider(page);
    check(
      "a press with no release keeps the thumb at the pointer",
      pressedLost.value > 100 &&
        pressedLost.label === formatTime(pressedLost.value),
      { pressedLost },
    );
    // Focus goes straight after the press, before the next frame is painted.
    await page.evaluate(
      `window.dispatchEvent(new Event("blur")); return true;`,
    );
    await tick(page, 130);
    check(
      "losing focus mid-drag lets the slider follow playback again",
      await waitFor(page, `${VALUE} === "130"`, 2_000),
      { pressedLost, after: await slider(page) },
    );
    await mouse(page, "mouseReleased", lost);
    await sleep(300);
    // A landed seek holds stale ticks until one confirms it; this one does.
    const released = await slider(page);
    await tick(page, released.value);
    await waitFor(page, `${VALUE} === "${released.value}"`);
  } finally {
    await fixtureCall(page, "configure", [{ holdSeek: false }]);
    await fixtureCall(page, "releaseSeek");
  }
  await checkSliderInput(page, check);
}
