#!/usr/bin/env node

// Keyboard and transport over the injected MusicKit fixture. Keys go through
// CDP Input events so the real window keydown listener and focus rules run.
import { spawnSync } from "node:child_process";
import { fixtureCall, sleep, waitFor as pollFor } from "./e2e-helpers.js";

const ALBUM_ID = "album-1";
const ALBUM_TRACK_IDS = ["album-a", "album-b", "album-c", "album-d"];
const CTRL = 2;
const SHIFT = 8;
// Two play or pause calls closer than this are one to MusicKit.
const TOGGLE_GAP_MS = 350;

const KEY = {
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  m: { key: "m", code: "KeyM", keyCode: 77, text: "m" },
  k: { key: "k", code: "KeyK", keyCode: 75 },
  arrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  arrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
};

const waitFor = (page, expression, timeoutMs = 10_000) =>
  pollFor(page, expression, timeoutMs, 100);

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

async function clickButton(page, label) {
  return page.evaluate(`
    const button = [...document.querySelectorAll("button")].find(
      (item) => item.textContent?.trim() === ${JSON.stringify(label)},
    );
    button?.click();
    return Boolean(button);
  `);
}

async function snapshot(page) {
  return page.evaluate("return window.__ARLET_E2E_MUSIC__.snapshot();");
}

function since(before, after) {
  return after.transitions.slice(before.transitions.length);
}

const TITLE = `document.querySelector(".player-bar .player-track-copy strong")?.textContent`;
const PLAY_LABEL = `document.querySelector(".play-button")?.getAttribute("aria-label")`;
const VOLUME_VALUE = `document.querySelector('input[aria-label="Volume"]')?.value`;
const MUTE_PRESSED = `String(document.querySelector(".volume-mute-button")?.classList.contains("is-active"))`;

// What Windows shows for Arlet's media session. Ways it fails:
// - a buffering or seeking song reads as paused with Pause disabled, so a media
//   key, the tray and the taskbar button send Play during a stall;
// - a seek in a paused song claims to play;
// - Play on a paused song that has to buffer still reads as paused;
// - a live stream keeps the previous song's timeline;
// - a paused song gets no timeline, because it never ticks again: after a clear
//   here, and for a restored queue before its first Play.
// The session is read back through Windows, not only from what the page sent.
const WINDOWS_SESSION_SCRIPT = `
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$asTask = @([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq "AsTask" -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like "IAsyncOperation?1" })[0]
function Wait-Operation($operation, [type] $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  if (-not $task.Wait(5000)) { throw "Windows media session query timed out" }
  $task.Result
}
$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]
$manager = Wait-Operation ($managerType::RequestAsync()) $managerType
$answer = @{ found = $false }
foreach ($session in $manager.GetSessions()) {
  try { $media = Wait-Operation ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties]) } catch { continue }
  if ($media.Title -cne $env:ARLET_E2E_MEDIA_TITLE) { continue }
  $playback = $session.GetPlaybackInfo()
  $timeline = $session.GetTimelineProperties()
  $answer = @{
    found = $true
    status = [string] $playback.PlaybackStatus
    playEnabled = $playback.Controls.IsPlayEnabled
    pauseEnabled = $playback.Controls.IsPauseEnabled
    endSeconds = $timeline.EndTime.TotalSeconds
    positionSeconds = $timeline.Position.TotalSeconds
  }
  break
}
$answer | ConvertTo-Json -Compress
`;

function readWindowsSession(title) {
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SESSION_SCRIPT],
    {
      env: { ...process.env, ARLET_E2E_MEDIA_TITLE: title },
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
    },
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

/** Polls Windows until `matches` accepts the session; returns the last read. */
async function windowsSession(matches, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let session = readWindowsSession("Album Track A");
  while (!matches(session) && Date.now() < deadline) {
    await sleep(250);
    session = readWindowsSession("Album Track A");
  }
  return session;
}

const commandCount = (page, command) =>
  page.evaluate(
    `return window.__ARLET_E2E_TAURI_EVENTS__.count(${JSON.stringify(command)});`,
  );

/** Runs `act` and returns the media payload the page sent because of it. */
async function mediaAfter(page, act) {
  const before = await commandCount(page, "update_windows_media_session");
  await act();
  await waitFor(
    page,
    `window.__ARLET_E2E_TAURI_EVENTS__.count("update_windows_media_session") > ${before}`,
  );
  return page.evaluate(
    "return window.__ARLET_E2E_TAURI_EVENTS__.mediaSession() ?? null;",
  );
}

const readsAsPlaying = (media, session) =>
  media?.playbackStatus === "playing" &&
  media.pauseEnabled === true &&
  media.playEnabled === false &&
  session.status === "Playing" &&
  session.pauseEnabled === true;

const readsAsPaused = (media, session) =>
  media?.playbackStatus === "paused" &&
  media.playEnabled === true &&
  media.pauseEnabled === false &&
  session.status === "Paused" &&
  session.playEnabled === true;

async function runSystemMedia(page, check) {
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/album/${ALBUM_ID}";
    return true;
  `);
  await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 2 && document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
  );
  await clickButton(page, "Play");
  await waitFor(
    page,
    `${TITLE} === "Album Track A" && ${PLAY_LABEL} === "Pause"`,
  );
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  const playing = await windowsSession(
    (item) => item.status === "Playing" && item.endSeconds === 180,
  );
  check(
    "Windows shows the playing song with its timeline",
    playing.status === "Playing" && playing.endSeconds === 180,
    { playing },
  );
  if (!playing.found) return;

  const state = (value) => () =>
    fixtureCall(page, "emitPlaybackState", [value]);
  const stalledMedia = await mediaAfter(page, state(8));
  const stalled = await windowsSession((item) => item.status === "Playing");
  check(
    "a buffering song still reads as playing, with Pause enabled",
    readsAsPlaying(stalledMedia, stalled),
    { media: stalledMedia, session: stalled },
  );

  const beforeSystemPause = await snapshot(page);
  const heldMedia = await mediaAfter(page, () =>
    page.evaluate(
      `return window.__ARLET_E2E_TAURI_EVENTS__.emit("windows-media-control", "pause");`,
    ),
  );
  const held = await windowsSession((item) => item.status === "Paused");
  // Live pause() does nothing in a stall, so it must be sent once sound returns.
  await state(2)();
  const silenced = await waitFor(
    page,
    `window.__ARLET_E2E_MUSIC__.snapshot().transitions.slice(${beforeSystemPause.transitions.length}).some((item) => item.type === "pause")`,
  );
  check(
    "a system Pause during a stall pauses, and Windows offers Play",
    readsAsPaused(heldMedia, held) && silenced,
    { media: heldMedia, session: held, silenced },
  );

  const seekingMedia = await mediaAfter(page, state(6));
  const seeking = await windowsSession((item) => item.status === "Paused");
  check(
    "a seek in a paused song does not claim to play",
    readsAsPaused(seekingMedia, seeking),
    { media: seekingMedia, session: seeking },
  );
  // The paused update must be out, or it could be read as the press's answer.
  await mediaAfter(page, state(3));

  // Play() that only gets as far as buffering.
  await page.evaluate(`
    const music = window.MusicKit.getInstance();
    window.__ARLET_E2E_PLAY__ = music.play;
    music.play = async () => window.__ARLET_E2E_MUSIC__.emitPlaybackState(1);
    return true;
  `);
  try {
    const startingMedia = await mediaAfter(page, () => press(page, KEY.space));
    const starting = await windowsSession((item) => item.status === "Playing");
    check(
      "Play on a paused song that has to buffer reads as playing",
      readsAsPlaying(startingMedia, starting),
      { media: startingMedia, session: starting },
    );
    const cancelledMedia = await mediaAfter(page, () => press(page, KEY.space));
    const cancelled = await windowsSession((item) => item.status === "Paused");
    check(
      "a second press while it buffers pauses it",
      readsAsPaused(cancelledMedia, cancelled),
      { media: cancelledMedia, session: cancelled },
    );
  } finally {
    await page.evaluate(`
      window.MusicKit.getInstance().play = window.__ARLET_E2E_PLAY__;
      delete window.__ARLET_E2E_PLAY__;
      return true;
    `);
  }

  await press(page, KEY.space);
  await waitFor(page, `${PLAY_LABEL} === "Pause"`);
  await fixtureCall(page, "emitPlaybackDuration", [0]);
  const live = await windowsSession((item) => item.endSeconds === 0);
  check(
    "a stream with no duration clears the previous song's timeline",
    live.found && live.endSeconds === 0 && live.positionSeconds === 0,
    { session: live },
  );
  await fixtureCall(page, "emitPlaybackDuration", [180]);
  await windowsSession((item) => item.endSeconds === 180);

  await press(page, KEY.space);
  await waitFor(page, `${PLAY_LABEL} === "Play"`);
  await state(4)();
  const cleared = await windowsSession((item) => !item.found);
  const timelines = await commandCount(page, "update_windows_media_timeline");
  await state(3)();
  const restored = await windowsSession((item) => item.endSeconds === 180);
  const sent = await commandCount(page, "update_windows_media_timeline");
  check(
    "a paused song gets its timeline with the session, without a new tick",
    !cleared.found &&
      restored.status === "Paused" &&
      restored.endSeconds === 180 &&
      sent > timelines,
    { cleared, restored, timelines: [timelines, sent] },
  );
}

/**
 * Holds a key as Windows does: one keydown, then `repeats` more marked as
 * autorepeat, `gapMs` apart. Returns how long the repeats took.
 */
async function hold(page, key, modifiers, repeats, gapMs) {
  const base = {
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    modifiers,
  };
  const text = modifiers & CTRL ? undefined : key.text;
  const down = {
    type: "keyDown",
    ...base,
    ...(text ? { text, unmodifiedText: text } : {}),
  };
  const started = Date.now();
  await page.send("Input.dispatchKeyEvent", down);
  for (let index = 0; index < repeats; index += 1) {
    await sleep(gapMs);
    await page.send("Input.dispatchKeyEvent", { ...down, autoRepeat: true });
  }
  const elapsed = Date.now() - started;
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(TOGGLE_GAP_MS);
  return elapsed;
}

const centreOf = (page, selector) =>
  page.evaluate(`
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node || node.disabled) return null;
    node.scrollIntoView({ block: "nearest" });
    const rect = node.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, left: rect.left, width: rect.width };`);

const mouse = (page, type, x, y) =>
  page.send("Input.dispatchMouseEvent", {
    type,
    x,
    y,
    button: "left",
    buttons: type === "mouseReleased" ? 0 : 1,
    clickCount: 1,
  });

/** A real click, which moves focus as a user's would. */
async function click(page, selector, fraction = 0.5) {
  const box = await centreOf(page, selector);
  if (!box) return false;
  const x = box.left + box.width * fraction;
  await mouse(page, "mousePressed", x, box.y);
  await mouse(page, "mouseReleased", x, box.y);
  await sleep(150);
  return true;
}

/** Focuses `from`, then moves on with a real Tab. */
async function tabFrom(page, from) {
  await page.evaluate(
    `document.querySelector(${JSON.stringify(from)})?.focus(); return true;`,
  );
  await press(page, KEY.tab);
}

const ofType = (items, ...types) =>
  items.filter((item) => types.includes(item.type)).length;

const PLAY_BUTTON = ".player-bar .play-button";
const PREVIOUS_BUTTON = '.player-bar button[aria-label="Previous song"]';
const NEXT_BUTTON = '.player-bar button[aria-label="Next song"]';
const SHUFFLE_BUTTON = '.player-bar button[aria-label="Toggle shuffle"]';
const SHUFFLE_PRESSED = `document.querySelector('${SHUFFLE_BUTTON}')?.getAttribute("aria-pressed")`;
const VOLUME_SLIDER = '.player-bar input[aria-label="Volume"]';
const MUTE_BUTTON = ".player-bar .volume-mute-button";
const MUTE_LABEL = `document.querySelector('${MUTE_BUTTON}')?.getAttribute("aria-label")`;

async function playAlbum(page) {
  await page.evaluate(`location.hash = "#/album/${ALBUM_ID}"; return true;`);
  await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 3 && document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
  );
  await clickButton(page, "Play");
  const playing = await waitFor(
    page,
    `${TITLE} === "Album Track A" && ${PLAY_LABEL} === "Pause"`,
  );
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await sleep(TOGGLE_GAP_MS);
  return playing;
}

/*
 * Space after a click. Failure modes: the clicked song starts over, Next skips
 * again or Shuffle switches back instead of pausing; or a button reached with
 * the keyboard no longer takes Space.
 */
async function checkSpaceAfterClicks(page, check) {
  await playAlbum(page);
  const space = async () => {
    const before = await snapshot(page);
    await press(page, KEY.space);
    await sleep(TOGGLE_GAP_MS);
    return since(before, await snapshot(page));
  };

  // The second row, whatever wraps the rows.
  await page.evaluate(
    `document.querySelectorAll(".library-track-row")[1].id = "arlet-e2e-row"; return true;`,
  );
  await click(page, "#arlet-e2e-row");
  await waitFor(
    page,
    `${TITLE} === "Album Track B" && ${PLAY_LABEL} === "Pause"`,
  );
  await sleep(TOGGLE_GAP_MS);
  const onRow = await space();
  check(
    "after a click on a song row, Space pauses instead of starting the song again",
    ofType(onRow, "pause") === 1 && ofType(onRow, "setQueue", "play") === 0,
    { transitions: onRow },
  );
  await space();

  await click(page, NEXT_BUTTON);
  await waitFor(page, `${TITLE} === "Album Track C"`);
  await sleep(TOGGLE_GAP_MS);
  const onNext = await space();
  check(
    "after a click on Next, Space pauses instead of skipping again",
    ofType(onNext, "pause") === 1 && ofType(onNext, "next") === 0,
    { transitions: onNext },
  );
  await space();

  await click(page, SHUFFLE_BUTTON);
  await waitFor(page, `${SHUFFLE_PRESSED} === "true"`);
  await sleep(600);
  const onShuffle = await space();
  const kept = await page.evaluate(`return ${SHUFFLE_PRESSED};`);
  check(
    "after a click on Shuffle, Space pauses instead of switching shuffle back",
    ofType(onShuffle, "pause") === 1 && kept === "true",
    { transitions: onShuffle, shuffle: kept },
  );
  await space();
  await page.evaluate(
    `if (${SHUFFLE_PRESSED} === "true") document.querySelector('${SHUFFLE_BUTTON}').click(); return true;`,
  );
  await waitFor(page, `${SHUFFLE_PRESSED} === "false"`);

  await playAlbum(page);
  await tabFrom(page, PLAY_BUTTON);
  const onTabbed = await space();
  check(
    "a button reached with Tab still takes Space itself",
    ofType(onTabbed, "next") === 1 && ofType(onTabbed, "pause") === 0,
    { transitions: onTabbed },
  );
  await page.evaluate(`document.activeElement?.blur(); return true;`);
}

/*
 * Volume slider and speaker button. Failure modes: M and Ctrl+Shift+M die on
 * the focused slider; after a drag to 0 the speaker only mutes silence.
 */
async function checkSpeaker(page, check) {
  await click(page, VOLUME_SLIDER, 0.6);
  let before = await snapshot(page);
  await press(page, KEY.m);
  const muted = await waitFor(page, `${MUTE_PRESSED} === "true"`, 2_000);
  await press(page, KEY.m);
  const unmuted = await waitFor(page, `${MUTE_PRESSED} === "false"`, 2_000);
  check(
    "after a click on the volume slider, M mutes and unmutes",
    muted && unmuted,
    { transitions: since(before, await snapshot(page)) },
  );

  await click(page, VOLUME_SLIDER, 0.6);
  await press(page, KEY.m, CTRL | SHIFT);
  const mini = await waitFor(
    page,
    `document.querySelector(".mini-player")`,
    4_000,
  );
  if (mini) {
    await press(page, KEY.m, CTRL | SHIFT);
    await waitFor(page, `document.querySelector(".player-bar")`);
  }
  check("Ctrl+Shift+M works from the focused volume slider", mini, { mini });

  await click(page, VOLUME_SLIDER, 0.6);
  // Longer than the save debounce, so this level has settled.
  await sleep(700);
  const level = Number(await page.evaluate(`return ${VOLUME_VALUE};`));
  const box = await centreOf(page, VOLUME_SLIDER);
  await mouse(page, "mousePressed", box.left + box.width * 0.6, box.y);
  await mouse(page, "mouseMoved", box.left - 20, box.y);
  await mouse(page, "mouseReleased", box.left - 20, box.y);
  const silent = await waitFor(page, `${VOLUME_VALUE} === "0"`, 2_000);
  const label = await page.evaluate(`return ${MUTE_LABEL};`);
  check(
    "the speaker button reads Unmute once the slider is dragged to 0",
    silent && label === "Unmute",
    { silent, label },
  );
  await sleep(700);
  await click(page, MUTE_BUTTON);
  await sleep(300);
  const restored = await snapshot(page);
  const shown = Number(await page.evaluate(`return ${VOLUME_VALUE};`));
  check(
    "the speaker button restores the last settled volume after a drag to 0",
    silent &&
      level > 0 &&
      Math.abs(shown - level) < 1e-6 &&
      Math.abs(restored.volume - level) < 1e-6,
    { level, shown, volume: restored.volume },
  );
  await page.evaluate(`
    const input = document.querySelector('${VOLUME_SLIDER}');
    input.value = "1";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    document.activeElement?.blur();
    return true;`);
  await waitFor(page, `${VOLUME_VALUE} === "1"`);
}

/*
 * Held keys. Failure modes: a toggle or skip runs once per autorepeat; a held
 * seek key races to the end of the song; held volume keys stop repeating.
 */
async function checkHeldKeys(page, check) {
  await playAlbum(page);
  let before = await snapshot(page);
  // Repeats spaced past the gap, so each toggle would reach MusicKit.
  await hold(page, KEY.space, 0, 4, TOGGLE_GAP_MS);
  let items = since(before, await snapshot(page));
  check(
    "a held Space toggles playback once",
    ofType(items, "play", "pause") === 1,
    { transitions: items },
  );
  if ((await page.evaluate(`return ${PLAY_LABEL};`)) === "Play") {
    await press(page, KEY.space);
    await sleep(TOGGLE_GAP_MS);
  }

  before = await snapshot(page);
  await hold(page, KEY.m, 0, 3, 100);
  items = since(before, await snapshot(page));
  check("a held M mutes once", ofType(items, "volume") === 1, {
    transitions: items,
  });
  if ((await page.evaluate(`return ${MUTE_PRESSED};`)) === "true") {
    await press(page, KEY.m);
  }

  await playAlbum(page);
  before = await snapshot(page);
  await hold(page, KEY.arrowRight, CTRL, 3, 250);
  items = since(before, await snapshot(page));
  check("a held Ctrl+Right skips one song", ofType(items, "next") === 1, {
    transitions: items,
  });

  await playAlbum(page);
  await fixtureCall(page, "emitPlaybackTime", [5, 180]);
  before = await snapshot(page);
  const elapsed = await hold(page, KEY.arrowRight, SHIFT, 24, 33);
  const seeks = ofType(since(before, await snapshot(page)), "seekToTime");
  // One on the press, then at most one each 200ms.
  check(
    "a held Shift+Right seeks about five times a second",
    seeks >= 3 && seeks <= Math.floor(elapsed / 200) + 2,
    { seeks, elapsed },
  );

  before = await snapshot(page);
  await hold(page, KEY.arrowDown, CTRL, 3, 100);
  items = since(before, await snapshot(page));
  check(
    "a held Ctrl+Down keeps lowering the volume",
    ofType(items, "volume") === 4,
    { transitions: items },
  );
  for (let step = 0; step < 4; step += 1) {
    await press(page, KEY.arrowUp, CTRL);
  }
  await waitFor(page, `${VOLUME_VALUE} === "1"`);

  await hold(page, KEY.m, CTRL | SHIFT, 3, 250);
  await sleep(1_000);
  const mini = await page.evaluate(
    `return Boolean(document.querySelector(".mini-player"));`,
  );
  check("a held Ctrl+Shift+M switches to the mini player once", mini, { mini });
  if (mini) {
    await press(page, KEY.m, CTRL | SHIFT);
    await waitFor(page, `document.querySelector(".player-bar")`);
  }
}

/*
 * A busy Play button. Failure mode: it is disabled while a song loads, so the
 * keyboard focus drops to the page.
 */
async function checkBusyPlayFocus(page, check) {
  const state = (value) => fixtureCall(page, "emitPlaybackState", [value]);
  const read = (selector) =>
    page.evaluate(`
      const node = document.querySelector('${selector}');
      return {
        focused: Boolean(node) && document.activeElement === node,
        disabled: node?.disabled ?? null,
        busy: node?.getAttribute("aria-disabled") ?? null,
      };`);
  const run = async (selector) => {
    await state(1);
    await waitFor(page, `document.querySelector('${selector} .spin')`);
    const loading = await read(selector);
    const before = await snapshot(page);
    await page.evaluate(
      `document.querySelector('${selector}').click(); return true;`,
    );
    await sleep(200);
    const pressed = since(before, await snapshot(page));
    await state(2);
    await waitFor(page, `!document.querySelector('${selector} .spin')`);
    const after = await read(selector);
    return {
      passed:
        loading.focused &&
        loading.busy === "true" &&
        loading.disabled === false &&
        ofType(pressed, "play", "pause") === 0 &&
        after.focused,
      detail: { loading, pressed, after },
    };
  };

  await playAlbum(page);
  await tabFrom(page, PREVIOUS_BUTTON);
  const bar = await run(PLAY_BUTTON);
  check(
    "Play keeps keyboard focus and does nothing while a song loads",
    bar.passed,
    bar.detail,
  );

  await page.evaluate(`document.activeElement?.blur(); return true;`);
  await press(page, KEY.m, CTRL | SHIFT);
  if (await waitFor(page, `document.querySelector(".mini-player-play")`)) {
    await page.evaluate(
      `document.querySelector(".mini-player-play").focus(); return true;`,
    );
    const mini = await run(".mini-player-play");
    check(
      "the mini player's Play keeps focus while a song loads",
      mini.passed,
      mini.detail,
    );
    await press(page, KEY.m, CTRL | SHIFT);
    await waitFor(page, `document.querySelector(".player-bar")`);
  } else {
    check("the mini player's Play keeps focus while a song loads", false, {});
  }
  await page.evaluate(`document.activeElement?.blur(); return true;`);
}

/** Exercises shortcut routing, transport, mute, and shuffle play end to end. */
export async function runTransport({ page, check }) {
  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/album/${ALBUM_ID}";
    return true;
  `);
  const albumReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 2 && document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
  );
  check("transport scenario renders the album detail", albumReady);
  if (!albumReady) return;

  await clickButton(page, "Play");
  const started = await waitFor(
    page,
    `${TITLE} === "Album Track A" && ${PLAY_LABEL} === "Pause"`,
  );
  await page.evaluate(`document.activeElement?.blur(); return true;`);
  check("Play starts the album and shows Pause", started);
  if (!started) return;

  const beforeSearch = await snapshot(page);
  await press(page, KEY.k, CTRL);
  const searchFocused = await waitFor(
    page,
    `document.activeElement === document.querySelector(".search-form input")`,
  );
  await press(page, KEY.space);
  const searchValue = await page.evaluate(
    `return document.querySelector(".search-form input")?.value ?? null;`,
  );
  const afterSearch = await snapshot(page);
  const searchTransitions = since(beforeSearch, afterSearch);
  check(
    "typing a space in the search box does not toggle playback",
    searchFocused &&
      searchValue === " " &&
      searchTransitions.every(
        (item) => item.type !== "pause" && item.type !== "play",
      ) &&
      (await page.evaluate(`return ${PLAY_LABEL} === "Pause";`)),
    { searchValue, transitions: searchTransitions },
  );
  await page.evaluate(`
    const input = document.querySelector(".search-form input");
    if (input) input.value = "";
    document.activeElement?.blur();
    return true;
  `);

  const beforePause = await snapshot(page);
  await press(page, KEY.space);
  const paused = await waitFor(page, `${PLAY_LABEL} === "Play"`);
  const afterPause = await snapshot(page);
  check(
    "Space pauses playback once",
    paused &&
      since(beforePause, afterPause).filter((item) => item.type === "pause")
        .length === 1,
    { transitions: since(beforePause, afterPause) },
  );
  await sleep(TOGGLE_GAP_MS);
  await press(page, KEY.space);
  const resumed = await waitFor(page, `${PLAY_LABEL} === "Pause"`);
  const afterResume = await snapshot(page);
  check(
    "Space resumes playback once",
    resumed &&
      since(afterPause, afterResume).filter((item) => item.type === "play")
        .length === 1,
    { transitions: since(afterPause, afterResume) },
  );

  const beforeNext = await snapshot(page);
  await press(page, KEY.arrowRight, CTRL);
  const nextShown = await waitFor(page, `${TITLE} === "Album Track B"`);
  const afterNext = await snapshot(page);
  check(
    "Ctrl+ArrowRight advances to the next queue item",
    nextShown &&
      since(beforeNext, afterNext).some(
        (item) => item.type === "next" && item.index === 1,
      ),
    { transitions: since(beforeNext, afterNext) },
  );
  await press(page, KEY.arrowLeft, CTRL);
  const previousShown = await waitFor(page, `${TITLE} === "Album Track A"`);
  const afterPrevious = await snapshot(page);
  check(
    "Ctrl+ArrowLeft returns to the previous queue item",
    previousShown &&
      since(afterNext, afterPrevious).some(
        (item) => item.type === "previous" && item.index === 0,
      ),
    { transitions: since(afterNext, afterPrevious) },
  );

  const beforeSeek = await snapshot(page);
  await press(page, KEY.arrowRight, SHIFT);
  const seekForward = await waitFor(
    page,
    `document.querySelector('[aria-label="Playback position"]')?.value === "10"`,
  );
  await press(page, KEY.arrowLeft, SHIFT);
  const seekBack = await waitFor(
    page,
    `document.querySelector('[aria-label="Playback position"]')?.value === "0"`,
  );
  const seeks = since(beforeSeek, await snapshot(page))
    .filter((item) => item.type === "seekToTime")
    .map((item) => item.seconds);
  check(
    "Shift+ArrowRight and Shift+ArrowLeft seek by 10 seconds",
    seekForward && seekBack && JSON.stringify(seeks) === "[10,0]",
    { seeks },
  );

  const savesAtStart = await page.evaluate(
    `return window.__ARLET_E2E_TAURI_EVENTS__.count("save_settings");`,
  );
  const beforeVolume = await snapshot(page);
  await press(page, KEY.arrowDown, CTRL);
  const lowered = await waitFor(page, `${VOLUME_VALUE} === "0.95"`);
  const afterVolume = await snapshot(page);
  check(
    "Ctrl+ArrowDown lowers the volume by 0.05",
    lowered &&
      Math.abs(afterVolume.volume - 0.95) < 1e-6 &&
      since(beforeVolume, afterVolume).some(
        (item) => item.type === "volume" && Math.abs(item.value - 0.95) < 1e-6,
      ),
    { transitions: since(beforeVolume, afterVolume) },
  );

  // Let the debounced settings write from the volume change settle first.
  await sleep(600);
  const savesBeforeMute = await page.evaluate(
    `return window.__ARLET_E2E_TAURI_EVENTS__.count("save_settings");`,
  );
  // The volume change must be saved, or the count below could not see a rewrite.
  check(
    "the settings save is observed: a volume change writes settings",
    savesBeforeMute > savesAtStart,
    { saves: [savesAtStart, savesBeforeMute] },
  );
  await press(page, KEY.m);
  const muted = await waitFor(
    page,
    `${MUTE_PRESSED} === "true" && ${VOLUME_VALUE} === "0"`,
  );
  const mutedSnapshot = await snapshot(page);
  await press(page, KEY.m);
  const unmuted = await waitFor(
    page,
    `${MUTE_PRESSED} === "false" && ${VOLUME_VALUE} === "0.95"`,
  );
  await sleep(600);
  const afterUnmute = await snapshot(page);
  const savesAfterUnmute = await page.evaluate(
    `return window.__ARLET_E2E_TAURI_EVENTS__.count("save_settings");`,
  );
  check(
    "mute silences output, unmute restores the level, and settings are not rewritten",
    muted &&
      unmuted &&
      mutedSnapshot.volume === 0 &&
      Math.abs(afterUnmute.volume - 0.95) < 1e-6 &&
      savesAfterUnmute === savesBeforeMute,
    {
      muted: mutedSnapshot.volume,
      restored: afterUnmute.volume,
      saves: [savesBeforeMute, savesAfterUnmute],
    },
  );
  await press(page, KEY.arrowUp, CTRL);
  await waitFor(page, `${VOLUME_VALUE} === "1"`);

  await page.evaluate(`
    location.hash = "#/album/${ALBUM_ID}";
    return true;
  `);
  const albumAgain = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 2 && [...document.querySelectorAll(".library-detail-actions button")].some((item) => item.textContent?.trim() === "Shuffle")`,
  );
  const beforeShuffle = await snapshot(page);
  await clickButton(page, "Shuffle");
  const shuffleStarted = await waitFor(
    page,
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "true" && ${PLAY_LABEL} === "Pause"`,
  );
  const afterShuffle = await snapshot(page);
  const shuffleSet = since(beforeShuffle, afterShuffle)
    .filter((item) => item.type === "setQueue")
    .at(-1);
  check(
    "Shuffle play keeps shuffle on and queues the full album",
    albumAgain &&
      shuffleStarted &&
      afterShuffle.modes.shuffle === true &&
      JSON.stringify([...(shuffleSet?.ids ?? [])].sort()) ===
        JSON.stringify([...ALBUM_TRACK_IDS].sort()),
    {
      modes: afterShuffle.modes,
      setQueue: shuffleSet,
      queue: afterShuffle.queue,
    },
  );
  await page.evaluate(`
    document.querySelector('button[aria-label="Toggle shuffle"]')?.click();
    return true;
  `);
  await waitFor(
    page,
    `document.querySelector('button[aria-label="Toggle shuffle"]')?.getAttribute("aria-pressed") === "false"`,
  );

  for (const step of [
    checkSpaceAfterClicks,
    checkSpeaker,
    checkHeldKeys,
    checkBusyPlayFocus,
  ]) {
    try {
      await step(page, check);
    } catch (error) {
      check(`${step.name} completes`, false, String(error?.message ?? error));
    }
  }

  await runSystemMedia(page, check);
}
