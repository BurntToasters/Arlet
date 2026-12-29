import fs from "node:fs";
import path from "node:path";
import {
  openQueueDrawer,
  fixtureCall,
  sleep,
  waitFor as pollFor,
} from "./e2e-helpers.js";

const FIXTURE = "window.__ARLET_E2E_MUSIC__";
const TITLE =
  'document.querySelector(".player-bar .player-track-copy strong")?.textContent';
const ALBUM_IDS = ["album-a", "album-b", "album-c", "album-d"];
// Playlist rows in queue order; the repeated song is queued from the rest too.
const PLAYLIST_IDS = [
  "song-a",
  "song-duplicate",
  "song-c",
  "song-duplicate",
  "song-e",
  "song-f",
];
const q = (value) => JSON.stringify(value);
const sameIds = (actual, expected) =>
  JSON.stringify(actual ?? []) === JSON.stringify(expected);
/** The same songs in any order: a shuffled queue holds the same IDs. */
const sameSet = (actual, expected) =>
  sameIds([...(actual ?? [])].sort(), [...expected].sort());
const waitFor = (page, expression, timeoutMs = 15000) =>
  pollFor(page, expression, timeoutMs, 50);

async function required(page, expression, message, timeoutMs = 15000) {
  if (!(await waitFor(page, expression, timeoutMs))) throw new Error(message);
}

function gatedCheck(check, name, preconditions, passed, observation) {
  const names = Object.keys(preconditions);
  const met = names.filter((key) => preconditions[key] === true).length;
  const gatesPassed = met === names.length;
  check(name, gatesPassed && passed, {
    preconditions,
    preconditionsMet: met,
    expectedPreconditions: names.length,
    observation,
  });
}

async function fresh(page) {
  await fixtureCall(page, "reset");
  await page.send("Page.reload", { ignoreCache: true });
  await required(
    page,
    FIXTURE + " && document.querySelector('.app-shell .player-bar')",
    "Fixture reload failed",
    30000,
  );
  await required(
    page,
    'document.querySelector(".titlebar-status")?.textContent.includes("Connected")',
    "Fixture did not start connected",
  );
}

async function route(page, hash, heading, rowTitle) {
  await page.evaluate("location.hash = " + q(hash) + "; return true;");
  let ready =
    'document.querySelector(".library-detail-hero h1")?.textContent.trim() === ' +
    q(heading);
  if (rowTitle) {
    ready +=
      ' && [...document.querySelectorAll(".library-track-row")].some((row) => row.textContent.includes(' +
      q(rowTitle) +
      "))";
  }
  await required(page, ready, "Route not ready: " + hash);
}

async function state(page) {
  return page.evaluate(
    [
      "const snapshot = " + FIXTURE + ".snapshot();",
      "const music = window.MusicKit.getInstance();",
      "const queue = snapshot.queue;",
      "return {",
      "  title: " + TITLE + " ?? null,",
      "  queueIds: queue.items.map((item) => item.id),",
      "  queueIndex: queue.index,",
      "  activeId: queue.activeId,",
      "  shuffle: snapshot.modes.shuffle,",
      "  queueEdit: snapshot.queueEdit,",
      "  playing: music.playbackState === window.MusicKit.PlaybackStates.playing,",
      "  providerState: music.playbackState,",
      '  playButton: document.querySelector(".player-bar .play-button")?.getAttribute("aria-label"),',
      "  transitions: snapshot.transitions,",
      "};",
    ].join("\n"),
  );
}

async function startRow(page, index, title) {
  const accepted = await page.evaluate(
    [
      "const row = document.querySelectorAll('.library-track-row')[" +
        index +
        "];",
      "if (!row) return false;",
      "row.click();",
      "return true;",
    ].join("\n"),
  );
  await required(
    page,
    TITLE + " === " + q(title),
    "Track did not start: " + title,
  );
  return { accepted, state: await state(page) };
}

async function clickPlayerToggle(page) {
  const accepted = await page.evaluate(
    [
      'const button = document.querySelector(".player-bar .play-button");',
      "if (!button || button.disabled) return false;",
      "button.click();",
      "return true;",
    ].join("\n"),
  );
  if (!accepted) throw new Error("Player toggle was unavailable");
  return accepted;
}

async function saveScreenshot(page, artifactDir, name) {
  const result = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(
    path.join(artifactDir, name),
    Buffer.from(result.data, "base64"),
  );
}

async function pauseDuringPendingResume(page, check) {
  await fresh(page);
  await route(page, "#/album/album-1", "Fixture Album", "Album Track A");
  const initial = await startRow(page, 0, "Album Track A");
  await fixtureCall(page, "emitPlaybackTime", [42]);
  const positionSaved = await waitFor(
    page,
    'document.querySelector(\'input[aria-label="Playback position"]\')?.getAttribute("aria-valuetext") === "0:42 of 3:00"',
  );
  const installHold = await page.evaluate(
    [
      "const music = window.MusicKit.getInstance();",
      "const nativeTimeout = window.setTimeout;",
      "const originalStop = music.stop.bind(music);",
      "const audit = window.__HANDOFF_STOP__ = { held: false, released: false, stopCalls: 0 };",
      "window.__HANDOFF_TIMEOUT__ = nativeTimeout;",
      "window.setTimeout = (callback, delay, ...args) =>",
      "  nativeTimeout(callback, delay === 60000 ? 100 : delay, ...args);",
      "music.stop = (...args) => {",
      "  audit.stopCalls += 1;",
      "  originalStop(...args);",
      "  audit.held = true;",
      "  return new Promise((resolve) => {",
      "    audit.release = () => { audit.released = true; resolve(); };",
      "  });",
      "};",
      "audit.originalStop = originalStop;",
      'const button = document.querySelector(".player-bar .play-button");',
      'if (!button || button.getAttribute("aria-label") !== "Pause" || button.disabled) return false;',
      "button.click();",
      "return true;",
    ].join("\n"),
  );
  try {
    await required(
      page,
      "window.__HANDOFF_STOP__?.held === true",
      "Real provider stop was not held after the queue was parked",
    );
    const stopHeld = await page.evaluate(
      [
        "const audit = window.__HANDOFF_STOP__;",
        "return {",
        "  held: audit?.held === true,",
        "  released: audit?.released === true,",
        "  stopCalls: audit?.stopCalls ?? 0,",
        "  providerStopped: window.MusicKit.getInstance().playbackState === window.MusicKit.PlaybackStates.stopped,",
        "};",
      ].join("\n"),
    );
    await page.evaluate(
      "window.setTimeout = window.__HANDOFF_TIMEOUT__; return true;",
    );
    const beforeFirstPlay = await state(page);
    const firstPlayAccepted = await clickPlayerToggle(page);
    await sleep(150);
    const firstPlayPending = await page.evaluate(
      [
        "const audit = window.__HANDOFF_STOP__;",
        "const snapshot = " + FIXTURE + ".snapshot();",
        "const music = window.MusicKit.getInstance();",
        "return {",
        "  stopStillHeld: audit?.held === true && audit?.released === false,",
        "  providerStillStopped: music.playbackState === window.MusicKit.PlaybackStates.stopped,",
        "  noAudioStart: !snapshot.transitions.slice(" +
          beforeFirstPlay.transitions.length +
          ').some((item) => item.type === "play"),',
        "};",
      ].join("\n"),
    );
    const beforeSecondToggle = await state(page);
    const secondToggleAccepted = await clickPlayerToggle(page);
    // Live pause() does nothing while the player is stopped; either record
    // shows the second press was taken as Pause.
    const secondPauseRecorded = await waitFor(
      page,
      FIXTURE +
        ".snapshot().transitions.slice(" +
        beforeSecondToggle.transitions.length +
        ').some((item) => item.type === "pause" || item.type === "pauseIgnored")',
    );
    const afterSecondPause = await state(page);
    const transitionStart = afterSecondPause.transitions.length;
    await page.evaluate("window.__HANDOFF_STOP__?.release?.(); return true;");
    await sleep(1000);
    const afterStopRelease = await state(page);
    const releaseTransitions =
      afterStopRelease.transitions.slice(transitionStart);
    const staleResumeActions = releaseTransitions.filter((item) =>
      ["setQueue", "selectIndex", "seekToTime", "play"].includes(item.type),
    );
    const noPlayAfterRelease = !releaseTransitions.some(
      (item) => item.type === "play",
    );
    const beforeFreshPlay = await state(page);
    const freshPlayAccepted = await clickPlayerToggle(page);
    const freshPlayCondition = [
      FIXTURE + ".snapshot().queue.activeId === " + q("album-a"),
      FIXTURE + ".snapshot().queue.index === 0",
      "JSON.stringify(" +
        FIXTURE +
        ".snapshot().queue.items.map((item) => item.id)) === " +
        q(JSON.stringify(ALBUM_IDS)),
      "window.MusicKit.getInstance().playbackState === window.MusicKit.PlaybackStates.playing",
      'document.querySelector(\'input[aria-label="Playback position"]\')?.getAttribute("aria-valuetext") === "0:42 of 3:00"',
    ].join(" && ");
    const freshPlayReady = await waitFor(page, freshPlayCondition, 15000);
    const afterFreshPlay = await state(page);
    const freshPlayTransitions = afterFreshPlay.transitions.slice(
      beforeFreshPlay.transitions.length,
    );
    const savedPositionApplied = freshPlayTransitions.some(
      (item) => item.type === "seekToTime" && Number(item.seconds) === 42,
    );
    const observation = {
      initial: initial.state,
      positionSaved,
      installHold,
      stopHeld,
      beforeFirstPlay,
      firstPlayAccepted,
      firstPlayPending,
      beforeSecondToggle,
      secondToggleAccepted,
      secondPauseRecorded,
      afterSecondPause,
      afterStopRelease,
      releaseTransitions,
      staleResumeActions,
      noPlayAfterRelease,
      beforeFreshPlay,
      freshPlayAccepted,
      freshPlayReady,
      afterFreshPlay,
      freshPlayTransitions,
      savedPositionApplied,
    };
    gatedCheck(
      check,
      "a second Pause during a parked resume wait blocks audio and a later Play resumes the saved queue",
      {
        albumTrackStarted:
          initial.accepted &&
          initial.state.activeId === "album-a" &&
          JSON.stringify(initial.state.queueIds) === JSON.stringify(ALBUM_IDS),
        savedPositionWas42Seconds: positionSaved,
        handoffPauseAccepted: installHold,
        realStopHeldAfterParking:
          stopHeld.held &&
          !stopHeld.released &&
          stopHeld.stopCalls === 1 &&
          stopHeld.providerStopped,
        firstPlayAccepted: firstPlayAccepted,
        firstPlayRemainedPending:
          firstPlayPending.stopStillHeld &&
          firstPlayPending.providerStillStopped &&
          firstPlayPending.noAudioStart,
        secondToggleAccepted: secondToggleAccepted,
        secondToggleWasPause: secondPauseRecorded,
      },
      noPlayAfterRelease &&
        staleResumeActions.length === 0 &&
        !afterStopRelease.playing &&
        freshPlayAccepted &&
        freshPlayReady &&
        afterFreshPlay.playing &&
        afterFreshPlay.title === "Album Track A" &&
        afterFreshPlay.activeId === "album-a" &&
        afterFreshPlay.queueIndex === 0 &&
        JSON.stringify(afterFreshPlay.queueIds) === JSON.stringify(ALBUM_IDS) &&
        savedPositionApplied,
      observation,
    );
    return observation;
  } finally {
    try {
      await page.evaluate(
        [
          "const audit = window.__HANDOFF_STOP__;",
          "if (audit?.release && !audit.released) audit.release();",
          "const music = window.MusicKit?.getInstance?.();",
          "if (music && audit?.originalStop) music.stop = audit.originalStop;",
          "if (window.__HANDOFF_TIMEOUT__) window.setTimeout = window.__HANDOFF_TIMEOUT__;",
          "return true;",
        ].join("\n"),
      );
    } catch {}
  }
}

const bigId = (number) => "big-" + String(number).padStart(4, "0");

/** Playlist order after `id`; MusicKit drops big-0001, which cannot stream. */
function bigIdsAfter(id, count) {
  const after = [];
  for (let n = Number(id.slice(4)) + 1; n < 1200 && after.length < count; n++) {
    if (n !== 1) after.push(bigId(n));
  }
  return after;
}

const clickLabelled = (page, label) =>
  page.evaluate(
    "document.querySelector('button[aria-label=\"" +
      label +
      "\"]')?.click(); return true;",
  );

const PROVIDER_PLAYING =
  "window.MusicKit.getInstance().playbackState === window.MusicKit.PlaybackStates.playing";

/** Pauses and lets the one-minute handoff run at once. */
async function handOff(page) {
  const mark = (await state(page)).transitions.length;
  await page.evaluate(
    [
      "const nativeTimeout = window.setTimeout;",
      "window.__HANDOFF_TIMEOUT__ = nativeTimeout;",
      "window.setTimeout = (callback, delay, ...args) =>",
      "  nativeTimeout(callback, delay === 60000 ? 100 : delay, ...args);",
      "return true;",
    ].join("\n"),
  );
  try {
    await clickPlayerToggle(page);
    await required(
      page,
      FIXTURE +
        ".snapshot().transitions.slice(" +
        mark +
        ').some((item) => item.type === "stop")',
      "The paused stream was not handed back",
    );
  } finally {
    await page.evaluate(
      "window.setTimeout = window.__HANDOFF_TIMEOUT__; return true;",
    );
  }
}

async function playBigFromFirstRow(page) {
  await fresh(page);
  await page.evaluate(
    'location.hash = "#/playlist/playlist-big"; return true;',
  );
  await required(
    page,
    'document.querySelector(".library-track-row")?.textContent.includes("Big Track 0")',
    "The big playlist did not open",
  );
  await startRow(page, 0, "Big Track 0");
  await required(
    page,
    FIXTURE + ".snapshot().queue.items.length === 115",
    "The big playlist did not fill its queue",
  );
}

const REST_NOTE =
  'return document.querySelector(".queue-rest-note")?.textContent ?? "";';

/**
 * Failure modes: a resume after the handoff takes the parked order for the
 * collection's, so Shuffle off keeps it; Previous then shuffles again; Shuffle
 * turned on while parked is ignored; the parked queue still says songs are
 * waiting to be added.
 */
async function parkedShuffle(page, check) {
  try {
    await playBigFromFirstRow(page);
    await clickLabelled(page, "Toggle shuffle");
    await required(
      page,
      "JSON.stringify(" +
        FIXTURE +
        ".snapshot().queue.items.slice(1, 5).map((item) => item.id)) !== " +
        q(JSON.stringify(bigIdsAfter(bigId(0), 4))),
      "Shuffle did not reorder the queue",
    );
    await sleep(1500);
    for (let step = 0; step < 2; step += 1) {
      const from = (await state(page)).queueIndex;
      await clickLabelled(page, "Next song");
      await required(
        page,
        FIXTURE + ".snapshot().queue.index !== " + from,
        "Next did not move",
      );
    }
    const before = await state(page);
    const previousId = before.queueIds[before.queueIndex - 1];
    const following = before.queueIds.slice(
      before.queueIndex,
      before.queueIndex + 10,
    );
    await openQueueDrawer(page);
    const noteBefore = await page.evaluate(REST_NOTE);
    await handOff(page);
    const noteParked = await page.evaluate(REST_NOTE);
    gatedCheck(
      check,
      "a handed-off queue does not say more songs are still to be added",
      { restSongsBeforeHandoff: noteBefore.includes("more songs") },
      noteParked === "",
      { noteBefore, noteParked },
    );

    await clickPlayerToggle(page);
    await required(
      page,
      PROVIDER_PLAYING +
        " && " +
        FIXTURE +
        ".snapshot().queue.activeId === " +
        q(before.activeId),
      "The parked queue did not resume",
    );
    await sleep(1000);
    await fixtureCall(page, "emitPlaybackTime", [0]);
    await clickLabelled(page, "Previous song");
    await required(
      page,
      FIXTURE + ".snapshot().queue.activeId === " + q(previousId),
      "Previous did not return to the song before",
    );
    await sleep(1000);
    const back = await state(page);
    const backOrder = back.queueIds.slice(
      back.queueIndex,
      back.queueIndex + 11,
    );
    gatedCheck(
      check,
      "Previous after a parked resume keeps the shuffled order",
      { wentBack: back.activeId === previousId },
      sameIds(backOrder, [previousId, ...following]),
      { expected: [previousId, ...following], backOrder },
    );

    const inOrder = bigIdsAfter(previousId, 4);
    await clickLabelled(page, "Toggle shuffle");
    const restored = await waitFor(
      page,
      "(() => { const queue = " +
        FIXTURE +
        ".snapshot().queue; return JSON.stringify(queue.items.slice(queue.index + 1, queue.index + 5).map((item) => item.id)) === " +
        q(JSON.stringify(inOrder)) +
        "; })()",
    );
    const off = await state(page);
    check(
      "Shuffle off after a parked resume returns to the playlist's order",
      restored && off.activeId === previousId,
      { inOrder, queueIds: off.queueIds.slice(0, 10), index: off.queueIndex },
    );

    await playBigFromFirstRow(page);
    await handOff(page);
    // The handoff minute is shortened here, and live MusicKit ignores a play()
    // within 250 ms of the one before.
    await sleep(400);
    await clickLabelled(page, "Toggle shuffle");
    const pressed = await waitFor(
      page,
      'Boolean(document.querySelector(\'button[aria-label="Toggle shuffle"][aria-pressed="true"]\'))',
    );
    await clickPlayerToggle(page);
    await required(page, PROVIDER_PLAYING, "The shuffled queue did not resume");
    await sleep(1000);
    const shuffled = await state(page);
    const upcoming = shuffled.queueIds.slice(
      shuffled.queueIndex + 1,
      shuffled.queueIndex + 11,
    );
    check(
      "Shuffle turned on while parked resumes in a shuffled order",
      pressed &&
        shuffled.activeId === bigId(0) &&
        upcoming.length === 10 &&
        !sameIds(upcoming, bigIdsAfter(bigId(0), 10)),
      { pressed, activeId: shuffled.activeId, upcoming },
    );
  } finally {
    await page.evaluate(
      'document.querySelector(\'button[aria-label="Toggle shuffle"][aria-pressed="true"]\')?.click(); return true;',
    );
  }
}

async function installHeldQueueEdit(page, key) {
  const source = [
    "return (() => {",
    "  const music = window.MusicKit.getInstance();",
    "  const original = music.setQueue.bind(music);",
    "  const idsFromOptions = (options) => {",
    "    const ids = [];",
    "    if (Array.isArray(options?.items)) ids.push(...options.items.map((item) => String(item?.id)));",
    '    for (const key of ["songs", "musicVideos"]) {',
    "      if (Array.isArray(options?.[key])) ids.push(...options[key].map(String));",
    "    }",
    "    return ids;",
    "  };",
    "  const audit = window[" +
      q(key) +
      "] = { held: false, rejected: false, heldOptions: null, replacements: [], postReject: [], originalSetQueue: original };",
    "  music.setQueue = async (options) => {",
    "    const call = { ids: idsFromOptions(options), startWith: options?.startWith, shuffle: music.shuffleMode === window.MusicKit.PlayerShuffleMode.songs };",
    "    if (!audit.held) {",
    "      audit.held = true;",
    "      audit.heldOptions = call;",
    "      await new Promise((_resolve, reject) => { audit.reject = reject; });",
    "    } else if (audit.rejected) {",
    "      audit.postReject.push(call);",
    "    } else {",
    "      audit.replacements.push(call);",
    "    }",
    "    return original(options);",
    "  };",
    '  const remove = document.querySelectorAll(".queue-drawer .queue-list > li")[3]?.querySelector(\'[data-queue-action="remove"]\');',
    "  if (!remove || remove.disabled) return false;",
    "  remove.click();",
    "  return true;",
    "})()",
  ].join("\n");
  return page.evaluate(source);
}

async function heldQueueEditObservation(page, key) {
  return page.evaluate(
    [
      "const audit = window[" + q(key) + "];",
      "return {",
      "  held: audit?.held === true,",
      "  heldOptions: audit?.heldOptions ?? null,",
      "  replacements: audit?.replacements ?? [],",
      "  postReject: audit?.postReject ?? [],",
      "};",
    ].join("\n"),
  );
}

async function rejectQueueEdit(page, key) {
  const released = await page.evaluate(
    [
      "const audit = window[" + q(key) + "];",
      "if (!audit?.reject) return false;",
      "const error = new Error('One or more items could not be resolved: song-duplicate');",
      'error.errorCode = "NOT_FOUND";',
      'error.data = [{ id: "song-duplicate" }];',
      "audit.rejected = true;",
      "audit.reject(error);",
      "return true;",
    ].join("\n"),
  );
  if (!released) throw new Error("Held queue edit could not be rejected");
}

async function clickShuffle(page, expectedPressed) {
  const source = [
    "const button = document.querySelector('button[aria-label=\"Toggle shuffle\"]');",
    "if (!button || button.getAttribute('aria-pressed') !== " +
      q(expectedPressed ? "true" : "false") +
      ") return false;",
    "button.click();",
    "return true;",
  ].join("\n");
  return page.evaluate(source);
}

async function shuffleRebuild(page, check, turnOff) {
  const key = turnOff ? "__HANDOFF_SHUFFLE_OFF__" : "__HANDOFF_SHUFFLE_ON__";
  await fresh(page);
  await route(page, "#/playlist/playlist-1", "Fixture Playlist", "Track A");
  const initial = await startRow(page, 0, "Track A");
  await fixtureCall(page, "configure", [{ hideQueueSplice: true }]);
  const beforeShuffle = await state(page);
  const shuffleTurnedOn =
    beforeShuffle.shuffle || (await clickShuffle(page, false));
  await required(
    page,
    FIXTURE + ".snapshot().modes.shuffle === true",
    "Shuffle did not turn on",
  );
  const beforeEdit = await state(page);
  await openQueueDrawer(page);
  // Six rows: turning Shuffle on queues the repeated song's other copy again.
  const queueDrawerReady = await waitFor(
    page,
    'document.querySelectorAll(".queue-drawer .queue-list > li").length === 6',
  );
  if (!queueDrawerReady)
    throw new Error("Six-song queue drawer did not render");
  const installed = await installHeldQueueEdit(page, key);
  await required(
    page,
    "window[" + q(key) + "]?.held === true",
    "Queue edit was not held at the provider boundary",
  );
  const duringEdit = await state(page);
  const heldEdit = await heldQueueEditObservation(page, key);
  await route(page, "#/album/album-1", "Fixture Album", "Album Track C");
  const newerPlay = await startRow(page, 2, "Album Track C");
  const beforeReject = await state(page);
  const replacementBeforeReject = await heldQueueEditObservation(page, key);
  let explicitOffAccepted = true;
  let modeOffBeforeReject = false;
  let pressedBeforeOff = null;
  if (turnOff) {
    pressedBeforeOff = await page.evaluate(
      'return document.querySelector(\'button[aria-label="Toggle shuffle"]\')?.getAttribute("aria-pressed") ?? null;',
    );
    explicitOffAccepted =
      pressedBeforeOff === "true" && (await clickShuffle(page, true));
    if (explicitOffAccepted) {
      modeOffBeforeReject = await waitFor(
        page,
        FIXTURE + ".snapshot().modes.shuffle === false",
      );
    }
  }
  const beforeFailure = await state(page);
  await rejectQueueEdit(page, key);
  await sleep(700);
  const afterReject = await state(page);
  const heldAfterReject = await heldQueueEditObservation(page, key);
  const replacementOptionsContainWholeAlbum =
    replacementBeforeReject.replacements.some(
      (call) => JSON.stringify(call.ids) === JSON.stringify(ALBUM_IDS),
    );
  const replacementQueueIsWholeAlbum = sameSet(
    beforeReject.queueIds,
    ALBUM_IDS,
  );
  const observation = {
    initial: initial.state,
    installed,
    beforeEdit,
    queueDrawerReady,
    duringEdit,
    heldEdit,
    newerPlay: newerPlay.state,
    replacementBeforeReject,
    beforeReject,
    pressedBeforeOff,
    explicitOffAccepted,
    modeOffBeforeReject,
    beforeFailure,
    afterReject,
    heldAfterReject,
    replacementOptionsContainWholeAlbum,
    replacementQueueIsWholeAlbum,
  };
  const replacementOwnsQueue =
    newerPlay.accepted &&
    beforeReject.title === "Album Track C" &&
    beforeReject.activeId === "album-c" &&
    beforeReject.queueIds[beforeReject.queueIndex] === "album-c" &&
    replacementQueueIsWholeAlbum &&
    replacementOptionsContainWholeAlbum;
  const finalMode = turnOff ? !afterReject.shuffle : afterReject.shuffle;
  gatedCheck(
    check,
    turnOff
      ? "an explicit Shuffle off after a newer Play survives an older rejected queue edit"
      : "a rejected queue rebuild retains Shuffle and a newer Play's whole small album",
    {
      playlistStarted:
        initial.accepted &&
        initial.state.activeId === "song-a" &&
        sameIds(initial.state.queueIds, PLAYLIST_IDS),
      shuffleWasOnBeforeEdit: shuffleTurnedOn && beforeEdit.shuffle,
      rebuildTierEnabled:
        beforeEdit.queueEdit?.native === false ||
        beforeEdit.queueEdit?.spliceHidden === true,
      editWasHeld: installed && heldEdit.held,
      editTemporarilyDisabledShuffle: duringEdit.shuffle === false,
      // With shuffle on, the edit writes the order the drawer shows, so the
      // expected edit is that displayed order without the row-3 song.
      oldEditHadExpectedRemoval:
        JSON.stringify(heldEdit.heldOptions?.ids) ===
        JSON.stringify(beforeEdit.queueIds.filter((_id, index) => index !== 3)),
      newerAlbumTrackCPlayOwnsWholeQueue: replacementOwnsQueue,
      explicitUserOffWasAccepted: explicitOffAccepted,
      explicitUserOffReachedProvider: !turnOff || modeOffBeforeReject,
    },
    replacementOwnsQueue &&
      finalMode &&
      heldAfterReject.postReject.length === 0 &&
      afterReject.title === "Album Track C" &&
      afterReject.activeId === "album-c" &&
      afterReject.queueIds[afterReject.queueIndex] === "album-c" &&
      // The older rejected edit leaves the newer Play's queue as it was.
      sameIds(afterReject.queueIds, beforeFailure.queueIds) &&
      afterReject.queueIndex === beforeFailure.queueIndex &&
      sameSet(afterReject.queueIds, ALBUM_IDS) &&
      // An explicit Shuffle off returns the album to its own order.
      (!turnOff ||
        (sameIds(afterReject.queueIds, ALBUM_IDS) &&
          afterReject.queueIndex === 2)),
    observation,
  );
  return observation;
}

function lstatOwnedFile(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

function snapshotOwnedFile(file) {
  const stat = lstatOwnedFile(file);
  if (!stat) return { exists: false, base64: null, bytes: 0 };
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("Settings path is not an owned regular file: " + file);
  }
  const contents = fs.readFileSync(file);
  return {
    exists: true,
    base64: contents.toString("base64"),
    bytes: contents.length,
  };
}

function restoreOwnedFile(file, snapshot) {
  const current = lstatOwnedFile(file);
  if (current && (!current.isFile() || current.isSymbolicLink())) {
    throw new Error("Settings path changed during fault: " + file);
  }
  if (snapshot.exists) {
    fs.writeFileSync(file, Buffer.from(snapshot.base64, "base64"));
    return;
  }
  if (!current) return;
  fs.unlinkSync(file);
}

function removeOwnedFile(file) {
  const current = lstatOwnedFile(file);
  if (!current) return;
  if (!current.isFile() || current.isSymbolicLink()) {
    throw new Error("Settings fault path is not a regular owned file: " + file);
  }
  fs.unlinkSync(file);
}

function fileMatchesSnapshot(file, snapshot) {
  const current = snapshotOwnedFile(file);
  return (
    current.exists === snapshot.exists &&
    current.base64 === snapshot.base64 &&
    current.bytes === snapshot.bytes
  );
}

function parseSettingsResult(raw) {
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}

async function settingsRenderer(page, theme, volume) {
  await page.evaluate('location.hash = "#/settings"; return true;');
  await required(
    page,
    [
      "document.querySelector('.settings-section[aria-labelledby=\"appearance-heading\"] select')?.value === " +
        q(theme),
      "Math.abs(Number(document.querySelector('.player-bar input[aria-label=\"Volume\"]')?.value) - " +
        volume +
        ") < 0.005",
      "Math.abs(Number(" +
        FIXTURE +
        ".snapshot().volume) - " +
        volume +
        ") < 0.005",
      "document.documentElement.getAttribute('data-theme') === " +
        q(theme === "system" ? null : theme),
    ].join(" && "),
    "Renderer did not apply the loaded theme and volume",
  );
  return page
    .evaluate(
      [
        "const theme = document.querySelector('.settings-section[aria-labelledby=\"appearance-heading\"] select');",
        "const volumeInput = document.querySelector('.player-bar input[aria-label=\"Volume\"]');",
        "return {",
        "  theme: theme?.value ?? null,",
        "  rootTheme: document.documentElement.getAttribute('data-theme'),",
        "  colorScheme: getComputedStyle(document.documentElement).colorScheme,",
        "  volume: Number(volumeInput?.value),",
        "  volumeText: volumeInput?.getAttribute('aria-valuetext') ?? null,",
        "  providerVolume: window.__ARLET_E2E_MUSIC__.snapshot().volume,",
        "};",
      ].join("\n"),
    )
    .then((displayed) => ({
      ...displayed,
      matchesExpected:
        displayed.theme === theme &&
        Math.abs(displayed.volume - volume) < 0.005 &&
        Math.abs(displayed.providerVolume - volume) < 0.005 &&
        displayed.rootTheme === (theme === "system" ? null : theme),
    }));
}

async function nativeSettingsFallback(
  page,
  check,
  dataDir,
  artifactDir,
  name,
  fault,
) {
  await fresh(page);
  const ownedRoot = path.resolve(dataDir);
  const primary = path.join(ownedRoot, "settings.json");
  const backup = path.join(ownedRoot, "settings.json.bak");
  if (
    path.dirname(path.resolve(primary)) !== ownedRoot ||
    path.dirname(path.resolve(backup)) !== ownedRoot
  ) {
    throw new Error("Settings fault path escaped the owned data directory");
  }
  const original = {
    primary: snapshotOwnedFile(primary),
    backup: snapshotOwnedFile(backup),
  };
  const setup = {
    ownedDataDirectory: path.resolve(path.dirname(primary)) === ownedRoot,
    originalMainAndBackupCaptured: true,
  };
  if (Object.values(setup).some((value) => value !== true)) {
    gatedCheck(check, "handoff settings " + name + " setup", setup, false, {
      original,
    });
    throw new Error("Settings fault preconditions were not met");
  }

  let loaded;
  let native;
  let displayed;
  let bytesPreservedDuringLoad = false;
  let bytesPreservedAfterReload = false;
  let originalRestored = false;
  let restoreReloadError;
  let screenshotSaved = false;
  let faultBytes;
  try {
    if (fault === "valid-backup") {
      faultBytes = Buffer.from(
        JSON.stringify({
          theme: "dark",
          volume: 0.42,
          _audit3_backup_marker: "valid-backup",
        }),
        "utf8",
      );
      fs.writeFileSync(backup, faultBytes);
      removeOwnedFile(primary);
    } else if (fault === "missing-both") {
      removeOwnedFile(primary);
      removeOwnedFile(backup);
    } else if (fault === "invalid-backup") {
      faultBytes = Buffer.from("{ invalid backup json", "utf8");
      fs.writeFileSync(backup, faultBytes);
      removeOwnedFile(primary);
    } else {
      throw new Error("Unknown settings fault: " + fault);
    }
    const raw = await page.evaluate(
      "return await window.__TAURI_INTERNALS__.invoke('load_settings');",
    );
    loaded = raw;
    native = parseSettingsResult(raw);
    bytesPreservedDuringLoad =
      fault === "valid-backup" || fault === "invalid-backup"
        ? !lstatOwnedFile(primary) &&
          snapshotOwnedFile(backup).base64 === faultBytes.toString("base64")
        : !lstatOwnedFile(primary) && !lstatOwnedFile(backup);
    await fresh(page);
    displayed =
      fault === "valid-backup"
        ? await settingsRenderer(page, "dark", 0.42)
        : await settingsRenderer(page, "system", 1);
    bytesPreservedAfterReload =
      fault === "valid-backup" || fault === "invalid-backup"
        ? !lstatOwnedFile(primary) &&
          snapshotOwnedFile(backup).base64 === faultBytes.toString("base64")
        : !lstatOwnedFile(primary) && !lstatOwnedFile(backup);
    await saveScreenshot(
      page,
      artifactDir,
      "screenshot-handoff-settings-regressions-" + name + ".png",
    );
    screenshotSaved = true;
  } finally {
    try {
      restoreOwnedFile(primary, original.primary);
    } finally {
      restoreOwnedFile(backup, original.backup);
    }
    originalRestored =
      fileMatchesSnapshot(primary, original.primary) &&
      fileMatchesSnapshot(backup, original.backup);
    try {
      await fresh(page);
    } catch (error) {
      restoreReloadError = String(error?.message ?? error);
    }
  }

  const validBackup = fault === "valid-backup";
  const nativeExpected = validBackup
    ? native?.theme === "dark" &&
      native?.volume === 0.42 &&
      native?._audit3_backup_marker === "valid-backup"
    : Object.keys(native ?? {}).length === 0;
  const observation = {
    name,
    fault,
    original,
    faultBytes: faultBytes?.toString("base64") ?? null,
    loaded,
    native,
    displayed,
    bytesPreservedDuringLoad,
    bytesPreservedAfterReload,
    originalRestored,
    restoreReloadError: restoreReloadError ?? null,
    screenshotSaved,
  };
  gatedCheck(
    check,
    "handoff settings " +
      name +
      " uses the native loader and preserves owned files",
    setup,
    nativeExpected &&
      displayed?.matchesExpected === true &&
      bytesPreservedDuringLoad &&
      bytesPreservedAfterReload &&
      originalRestored &&
      !restoreReloadError &&
      screenshotSaved,
    observation,
  );
  return observation;
}

const READ_FAULT_FLAG = "__ARLET_E2E_FAIL_LOAD_SETTINGS__";
const READ_FAULT_MESSAGE =
  "Settings could not be read, so this change was not saved.";
const EXPLICIT_SELECT = 'select[aria-label="Explicit content"]';
const THEME_SELECT =
  '.settings-section[aria-labelledby="appearance-heading"] select';
// Runs before the app. Tauri's window.__TAURI_INTERNALS__ and its invoke are
// read-only, so the fault sits on the transport instead: while the flag is
// true, the custom-protocol request for load_settings gets an error response,
// which Tauri turns into a rejected invoke.
const READ_FAULT_SCRIPT = `(() => {
  window.${READ_FAULT_FLAG} = true;
  const nativeFetch = window.fetch.bind(window);
  const faultFetch = (input, init) => {
    try {
      const url = new URL(String(input?.url ?? input));
      const command = decodeURIComponent(url.pathname.slice(1));
      if (
        window.${READ_FAULT_FLAG} === true &&
        url.hostname === "ipc.localhost" &&
        command === "load_settings"
      ) {
        window.__ARLET_E2E_LOAD_FAULT_HITS__ =
          (window.__ARLET_E2E_LOAD_FAULT_HITS__ ?? 0) + 1;
        return Promise.resolve(
          new Response("E2E settings file is unreadable", {
            status: 500,
            headers: {
              "Content-Type": "text/plain",
              "Tauri-Response": "error",
            },
          }),
        );
      }
    } catch {
      // Not an IPC request; pass it through unchanged.
    }
    return nativeFetch(input, init);
  };
  faultFetch.__arletLoadFault = true;
  window.fetch = faultFetch;
  // Tauri falls back to the WebView2 postMessage transport when the custom
  // protocol fails, so the same load_settings fault is applied there too.
  const webview = window.chrome?.webview;
  if (webview && typeof webview.postMessage === "function") {
    const nativePost = webview.postMessage.bind(webview);
    webview.postMessage = (message) => {
      try {
        const parsed =
          typeof message === "string" ? JSON.parse(message) : message;
        if (
          window.${READ_FAULT_FLAG} === true &&
          parsed?.cmd === "load_settings" &&
          parsed.error !== undefined
        ) {
          window.__ARLET_E2E_LOAD_FAULT_HITS__ =
            (window.__ARLET_E2E_LOAD_FAULT_HITS__ ?? 0) + 1;
          setTimeout(
            () =>
              window.__TAURI_INTERNALS__.runCallback(
                parsed.error,
                "E2E settings file is unreadable",
              ),
            0,
          );
          return undefined;
        }
      } catch {
        // Not an IPC message; pass it through unchanged.
      }
      return nativePost(message);
    };
  }
  window.__ARLET_E2E_LOAD_FAULT_WRAPPED__ = true;
})();`;

/** Sets a settings select through the UI, as a user would. */
async function setSettingsSelect(page, selector, value) {
  const previousRoute = await page.evaluate("return location.hash;");
  await page.evaluate('location.hash = "#/settings"; return true;');
  const shown = await waitFor(page, `document.querySelector(${q(selector)})`);
  const changed = shown
    ? await page.evaluate(`
        const select = document.querySelector(${q(selector)});
        if (!select) return false;
        select.value = ${q(value)};
        select.dispatchEvent(new Event("change", { bubbles: true }));
        return select.value === ${q(value)};
      `)
    : false;
  if (previousRoute !== "#/settings") {
    await page.evaluate(`location.hash = ${q(previousRoute)}; return true;`);
  }
  return changed;
}

async function settingsSelectValue(page, selector) {
  await page.evaluate('location.hash = "#/settings"; return true;');
  const shown = await waitFor(page, `document.querySelector(${q(selector)})`);
  return shown
    ? page.evaluate(`return document.querySelector(${q(selector)}).value;`)
    : null;
}

/** Reads the settings file through the native loader (no fault may be active). */
function savedSettingsRaw(page) {
  return page.evaluate(`
    const raw = await window.__TAURI_INTERNALS__.invoke("load_settings");
    return typeof raw === "string" ? JSON.parse(raw) : raw;
  `);
}

async function waitForSavedSetting(page, key, value, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let saved = await savedSettingsRaw(page);
  while (saved?.[key] !== value && Date.now() < deadline) {
    await sleep(100);
    saved = await savedSettingsRaw(page);
  }
  return saved;
}

/**
 * A settings read that fails must not let defaults overwrite the saved file.
 * Saves Clean, makes the read fail, changes a setting (which must be refused),
 * then lifts the fault and checks the file kept Clean and a later save works.
 */
async function unreadableSettingsKeepsSavedFile(page, check, artifactDir) {
  await fresh(page);
  const original = await savedSettingsRaw(page);
  const observation = { original: original ?? null };
  let identifier;
  let restoreError = null;
  let reloadError = null;
  try {
    const cleanSet = await setSettingsSelect(page, EXPLICIT_SELECT, "clean");
    const cleanSaved = await waitForSavedSetting(
      page,
      "explicitContent",
      "clean",
    );
    const setup = {
      cleanSavedThroughUi:
        cleanSet === true && cleanSaved?.explicitContent === "clean",
    };
    observation.setup = setup;
    if (!setup.cleanSavedThroughUi) {
      check("unreadable settings scenario saves Clean through the UI", false, {
        preconditions: setup,
      });
      return observation;
    }

    const injection = await page.send("Page.addScriptToEvaluateOnNewDocument", {
      source: READ_FAULT_SCRIPT,
    });
    identifier = injection.identifier;
    await page.send("Page.reload", { ignoreCache: true });
    // The wrap marker exists only in the reloaded document, so this cannot
    // match the old page that is still showing while the reload starts.
    const reloaded = await waitFor(
      page,
      `window.__ARLET_E2E_LOAD_FAULT_WRAPPED__ === true && window.__ARLET_E2E_MUSIC__ && document.querySelector(".app-shell .player-bar") && document.querySelector(".titlebar-status")?.textContent.includes("Connected")`,
      30000,
    );
    if (!reloaded) throw new Error("Faulted reload did not finish");
    const faultWrapped = await page.evaluate(
      `return window.__ARLET_E2E_LOAD_FAULT_WRAPPED__ === true && window.${READ_FAULT_FLAG} === true;`,
    );
    const directRead = await page.evaluate(`
      try {
        await window.__TAURI_INTERNALS__.invoke("load_settings");
        return { rejected: false };
      } catch (error) {
        return { rejected: true, message: String(error?.message ?? error) };
      }
    `);
    observation.directRead = directRead;
    observation.faultFetchAtProbe = await page.evaluate(
      "return window.fetch.__arletLoadFault === true;",
    );
    observation.hitsAtProbe = await page.evaluate(
      "return window.__ARLET_E2E_LOAD_FAULT_HITS__ ?? 0;",
    );
    const initialExplicit = await settingsSelectValue(page, EXPLICIT_SELECT);
    const autoShown = initialExplicit === "auto";
    check(
      "an unreadable settings file shows the default Auto setting",
      autoShown,
      {
        faultWrapped,
        directRead,
        explicitShown: initialExplicit,
      },
    );

    const themeChanged = await setSettingsSelect(page, THEME_SELECT, "dark");
    const toastShown = await waitFor(
      page,
      `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent === ${q(READ_FAULT_MESSAGE)})`,
      8000,
    );
    await saveScreenshot(
      page,
      artifactDir,
      "screenshot-handoff-settings-regressions-unreadable-settings.png",
    );
    await page.evaluate(`window.${READ_FAULT_FLAG} = false; return true;`);
    observation.hitsAfterToast = await page.evaluate(
      "return window.__ARLET_E2E_LOAD_FAULT_HITS__ ?? 0;",
    );
    observation.faultFetchAfterToast = await page.evaluate(
      "return window.fetch.__arletLoadFault === true;",
    );
    const afterFault = await savedSettingsRaw(page);
    observation.afterFault = afterFault;
    check(
      "an unreadable settings file is not overwritten by defaults",
      afterFault?.explicitContent === "clean",
      { explicitContentOnDisk: afterFault?.explicitContent ?? null },
    );
    check(
      "a change made while settings are unreadable reports that it was not saved",
      themeChanged === true && toastShown === true,
      { themeChanged, toastShown },
    );

    const laterChanged = await setSettingsSelect(page, THEME_SELECT, "light");
    const laterSaved = await waitForSavedSetting(page, "theme", "light");
    const explicitShown = await settingsSelectValue(page, EXPLICIT_SELECT);
    observation.laterSaved = laterSaved;
    check(
      "settings saved after the file is readable keep the saved values",
      laterChanged === true &&
        laterSaved?.explicitContent === "clean" &&
        laterSaved?.theme === "light" &&
        explicitShown === "clean",
      {
        laterChanged,
        explicitContentOnDisk: laterSaved?.explicitContent ?? null,
        themeOnDisk: laterSaved?.theme ?? null,
        explicitShown,
      },
    );
  } finally {
    try {
      await page.evaluate(`window.${READ_FAULT_FLAG} = false; return true;`);
      if (original !== undefined) {
        await page.evaluate(
          `await window.__TAURI_INTERNALS__.invoke("save_settings", { json: ${q(JSON.stringify(original))} }); return true;`,
        );
      }
      if (identifier) {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", {
          identifier,
        });
      }
    } catch (error) {
      restoreError = String(error?.message ?? error);
    }
    try {
      await fresh(page);
    } catch (error) {
      reloadError = String(error?.message ?? error);
    }
    observation.restoreError = restoreError;
    observation.reloadError = reloadError;
  }
  return observation;
}

function writeObservations(artifactDir, results) {
  fs.writeFileSync(
    path.join(artifactDir, "handoff-settings-regressions-observations.json"),
    JSON.stringify(results, null, 2) + "\n",
  );
}

/** MusicKit never finishes starting; update checks are counted, not sent. */
const STALLED_START_SCRIPT = `(() => {
  const musicKit = window.MusicKit;
  if (musicKit) musicKit.configure = () => new Promise(() => {});
  window.__ARLET_E2E_UPDATE_CHECKS__ = 0;
  const native = window.fetch.bind(window);
  window.fetch = (input, init) => {
    let command = "";
    try {
      const url = new URL(String(input?.url ?? input));
      if (url.hostname === "ipc.localhost") command = decodeURIComponent(url.pathname.slice(1));
    } catch {}
    if (command !== "check_update") return native(input, init);
    window.__ARLET_E2E_UPDATE_CHECKS__ += 1;
    return Promise.resolve(new Response("null", {
      headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
    }));
  };
})();`;

const STARTUP_CHECK_BOX = `[...document.querySelectorAll("label.settings-toggle-field")].find((node) => node.textContent.includes("Check for updates on startup"))?.querySelector("input")`;

/** Reloads into a stalled start and opens Settings. */
async function openStalledSettings(page) {
  await page.send("Page.reload", { ignoreCache: true });
  await sleep(1000);
  const stalled = await waitFor(
    page,
    `typeof window.__ARLET_E2E_UPDATE_CHECKS__ === "number" && document.querySelector(".app-shell .player-bar")`,
    30_000,
  );
  await page.evaluate('location.hash = "#/settings"; return true;');
  const ready = await waitFor(page, STARTUP_CHECK_BOX, 10_000);
  return stalled && ready;
}

/** Sets the startup check; a run starts with it off to stay off the feed. */
async function setStartupCheck(page, on) {
  await page.evaluate(`
    const box = ${STARTUP_CHECK_BOX};
    if (box && box.checked !== ${on}) box.click();
    return true;`);
  await sleep(1500);
}

const FAKE_UPDATE_VERSION = "999.0.0";
const UPDATE_MODAL = `document.querySelector(".update-modal")`;
const UPDATE_NOTES = "## Fixture notes\n\n- Fixture update note";

/** Answers the updater's commands in the page: nothing is fetched or installed. */
async function fakeUpdateFeed(page) {
  await page.evaluate(`
    const native = window.fetch.bind(window);
    window.__ARLET_E2E_UPDATE_PROMPT__ = { native, checks: 0, installs: 0 };
    const answer = (body, status) => Promise.resolve(new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json", "Tauri-Response": status },
    }));
    window.fetch = (input, init) => {
      let command = "";
      try {
        const url = new URL(String(input?.url ?? input));
        if (url.hostname === "ipc.localhost") command = decodeURIComponent(url.pathname.slice(1));
      } catch {}
      if (command === "check_update") {
        window.__ARLET_E2E_UPDATE_PROMPT__.checks += 1;
        return answer({ rid: 999000001, currentVersion: "0.0.0", version: ${q(FAKE_UPDATE_VERSION)}, body: ${q(UPDATE_NOTES)}, rawJson: {} }, "ok");
      }
      if (command === "download_update") return answer(999000002, "ok");
      if (command === "install_update") {
        window.__ARLET_E2E_UPDATE_PROMPT__.installs += 1;
        return answer("Fixture install refused", "error");
      }
      return native(input, init);
    };
    return true;`);
}

/* Later on the update prompt leaves a ready update that Settings can reopen. */
async function updatePromptAfterLater(page, check) {
  await page.evaluate('location.hash = "#/settings"; return true;');
  await required(
    page,
    `document.querySelector(".update-status")`,
    "Settings updates did not load",
  );
  await fakeUpdateFeed(page);
  try {
    const checkNow = `[...document.querySelectorAll(".update-actions button")].find((node) => node.textContent.trim() === "Check now" && !node.disabled && node.getAttribute("aria-disabled") !== "true")`;
    const ready = await waitFor(page, checkNow, 15_000);
    if (ready) await page.evaluate(`${checkNow}.click(); return true;`);
    const promptShown = await waitFor(
      page,
      `Boolean(${UPDATE_MODAL}?.textContent.includes(${q(FAKE_UPDATE_VERSION)}))`,
      20_000,
    );
    const laterClicked =
      promptShown &&
      (await page.evaluate(`
        [...document.querySelectorAll(".update-modal button")]
          .find((node) => node.textContent.trim() === "Later")?.click();
        return true;`));
    const promptClosed = await waitFor(page, `!${UPDATE_MODAL}`, 5000);
    const statusReady = await waitFor(
      page,
      `Boolean(document.querySelector(".update-status-ready"))`,
      8000,
    );
    const actions = await page.evaluate(`
      return [...document.querySelectorAll(".update-actions button")].map((node) => ({
        text: node.textContent.trim(),
        className: node.className,
        disabled: node.disabled,
        ariaDisabled: node.getAttribute("aria-disabled"),
      }));`);
    const checksBeforeInstall = await page.evaluate(
      "return window.__ARLET_E2E_UPDATE_PROMPT__.checks;",
    );
    const installButton = actions.some(
      (item) =>
        item.text === "Install update" &&
        item.className.includes("primary-button"),
    );
    const installClicked =
      installButton &&
      (await page.evaluate(`
        [...document.querySelectorAll(".update-actions button")]
          .find((node) => node.textContent.trim() === "Install update")?.click();
        return true;`));
    const reopened = await waitFor(
      page,
      `Boolean(${UPDATE_MODAL}?.textContent.includes(${q(FAKE_UPDATE_VERSION)}))`,
      8000,
    );
    const notesShown =
      reopened &&
      (await waitFor(
        page,
        `Boolean(document.querySelector(".update-modal-notes")?.textContent.includes("Fixture notes"))`,
        8000,
      ));
    const checksAfterInstall = await page.evaluate(
      "return window.__ARLET_E2E_UPDATE_PROMPT__.checks;",
    );
    const installs = await page.evaluate(
      "return window.__ARLET_E2E_UPDATE_PROMPT__.installs;",
    );
    check(
      "after Later, Settings offers Install update, which reopens the prompt without a new check",
      ready &&
        promptShown &&
        laterClicked &&
        promptClosed &&
        statusReady &&
        installButton &&
        installClicked &&
        reopened &&
        notesShown &&
        checksAfterInstall === checksBeforeInstall &&
        installs === 0,
      {
        ready,
        promptShown,
        laterClicked,
        promptClosed,
        statusReady,
        actions,
        checksBeforeInstall,
        checksAfterInstall,
        installs,
        reopened,
        notesShown,
      },
    );
    return {
      ready,
      actions,
      checksBeforeInstall,
      checksAfterInstall,
      installs,
      reopened,
      notesShown,
    };
  } finally {
    await page
      .evaluate(
        `
        if (window.__ARLET_E2E_UPDATE_PROMPT__) {
          window.fetch = window.__ARLET_E2E_UPDATE_PROMPT__.native;
        }
        return true;`,
      )
      .catch(() => undefined);
  }
}

/* A start that hangs may be what an update fixes, so updates are still checked. */
async function updateCheckWithStalledStart(page, check) {
  const script = await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: STALLED_START_SCRIPT,
  });
  try {
    const prepared = await openStalledSettings(page);
    await setStartupCheck(page, true);
    const reloaded = await openStalledSettings(page);
    const checked = await waitFor(
      page,
      "window.__ARLET_E2E_UPDATE_CHECKS__ > 0",
      25_000,
    );
    const status = await page.evaluate(
      'return document.querySelector(".titlebar-status")?.textContent.trim() ?? null;',
    );
    gatedCheck(
      check,
      "updates are checked although MusicKit never finishes starting",
      { prepared, reloaded },
      checked,
      { checked, status },
    );
    await setStartupCheck(page, false);
    return { prepared, reloaded, checked, status };
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: script.identifier,
    });
  }
}

export async function runHandoffSettingsRegressions({
  page,
  check,
  artifactDir,
  dataDir,
}) {
  fs.mkdirSync(artifactDir, { recursive: true });
  const results = {};
  const cases = [
    ["pause-during-pending-resume", (p, c) => pauseDuringPendingResume(p, c)],
    ["shuffle-rebuild-retains-mode", (p, c) => shuffleRebuild(p, c, false)],
    ["shuffle-explicit-off-wins", (p, c) => shuffleRebuild(p, c, true)],
    ["parked-shuffle", (p, c) => parkedShuffle(p, c)],
    ["update-check-stalled-start", (p, c) => updateCheckWithStalledStart(p, c)],
    ["update-prompt-after-later", (p, c) => updatePromptAfterLater(p, c)],
    [
      "settings-missing-primary",
      (p, c) =>
        nativeSettingsFallback(
          p,
          c,
          dataDir,
          artifactDir,
          "settings-missing-primary",
          "valid-backup",
        ),
    ],
    [
      "settings-missing-both",
      (p, c) =>
        nativeSettingsFallback(
          p,
          c,
          dataDir,
          artifactDir,
          "settings-missing-both",
          "missing-both",
        ),
    ],
    [
      "settings-invalid-backup",
      (p, c) =>
        nativeSettingsFallback(
          p,
          c,
          dataDir,
          artifactDir,
          "settings-invalid-backup",
          "invalid-backup",
        ),
    ],
    [
      "unreadable-settings-file-kept",
      (p, c) => unreadableSettingsKeepsSavedFile(p, c, artifactDir),
    ],
  ];

  for (const [name, run] of cases) {
    try {
      results[name] = await run(page, check);
    } catch (error) {
      results[name] = { setupError: String(error?.message ?? error) };
      check("handoff settings regressions: " + name + " completes", false, {
        preconditions: { scenarioSetupCompleted: false },
        ...results[name],
      });
    } finally {
      const screenshotName =
        "screenshot-handoff-settings-regressions-" + name + ".png";
      if (!fs.existsSync(path.join(artifactDir, screenshotName))) {
        try {
          await saveScreenshot(page, artifactDir, screenshotName);
        } catch (error) {
          results[name] ??= {};
          results[name].screenshotError = String(error?.message ?? error);
        }
      }
      writeObservations(artifactDir, results);
      if (name.startsWith("shuffle-")) {
        const key =
          name === "shuffle-explicit-off-wins"
            ? "__HANDOFF_SHUFFLE_OFF__"
            : "__HANDOFF_SHUFFLE_ON__";
        try {
          await page.evaluate(
            [
              "const audit = window[" + q(key) + "];",
              "if (audit?.reject && !audit.rejected) {",
              "  audit.rejected = true;",
              "  audit.reject(new Error('E2E cleanup'));",
              "}",
              "if (window.MusicKit?.getInstance) {",
              "  const music = window.MusicKit.getInstance();",
              "  if (audit?.originalSetQueue) music.setQueue = audit.originalSetQueue;",
              "}",
              "return true;",
            ].join("\n"),
          );
        } catch {}
      }
      if (!name.startsWith("settings-")) {
        try {
          await fresh(page);
        } catch (error) {
          results[name].reloadError = String(error?.message ?? error);
          writeObservations(artifactDir, results);
          check(
            "handoff settings regressions: " +
              name +
              " reloads a healthy fixture",
            false,
            {
              preconditions: { scenarioCompleted: true },
              error: results[name].reloadError,
            },
          );
        }
      }
    }
  }

  await fresh(page);
  const finalState = await state(page);
  const finalConnected = await page.evaluate(
    'return window.__ARLET_E2E_MUSIC__.snapshot().authorized && document.querySelector(".titlebar-status")?.textContent.includes("Connected") && !document.querySelector(".session-expired-notice")',
  );
  gatedCheck(
    check,
    "handoff settings regressions end with a healthy connected fixture",
    {
      finalFixtureConnected: finalConnected,
      finalProviderNotPlaying: !finalState.playing,
    },
    true,
    finalState,
  );
  results.final = finalState;
  writeObservations(artifactDir, results);
}
