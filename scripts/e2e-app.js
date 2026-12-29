#!/usr/bin/env node
// Native end-to-end gate (Windows, opt-in). Builds a release binary with
// --features e2e, serves token files signed with a throwaway key, drives the
// app over WebView2's DevTools Protocol, and writes e2e-artifacts/<timestamp>/.
// Failure modes are listed in docs/TESTING.md.
//
// Usage: node scripts/e2e-app.js [--skip-build] [--real-token] [--foreground]
//          [--scenarios name1,name2] [--launch-checks]
// --real-token serves MUSICKIT_DEVELOPER_TOKEN through the same fixture (never
// printed) and checks that Apple accepts it from the release origin.
// Arlet launches in the background so a run does not take the keyboard;
// --foreground opts out.

import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  FIXTURE_CONTROL_DEFAULTS,
  MUSIC_FIXTURE_SEED,
  musicFixtureSource,
} from "./e2e-music-fixture.js";
import { runLibraryActions } from "./e2e-library-actions.js";
import { runPlaylistPlayback } from "./e2e-playlist-playback.js";
import { runFlows } from "./e2e-flows.js";
import { runLibraryView } from "./e2e-library-view.js";
import {
  runDamagedCache,
  runLoaderRobustness,
} from "./e2e-loader-robustness.js";
import { runShortcuts } from "./e2e-shortcuts.js";
import { runMultiSelect } from "./e2e-multi-select.js";
import { runMiniPlayer } from "./e2e-mini-player.js";
import {
  runTrayChecks,
  runWindow,
  runWindowRelaunchChecks,
} from "./e2e-window.js";
import { runSongNavigation } from "./e2e-song-navigation.js";
import { runTransport } from "./e2e-transport.js";
import { runMusicKitParity } from "./e2e-musickit-parity.js";
import { runSeek } from "./e2e-seek.js";
import { runPinArtwork } from "./e2e-pin-artwork.js";
import { runQueueEdit } from "./e2e-queue-edit.js";
import { runSaveQueue } from "./e2e-save-queue.js";
import { runClipboardPaste } from "./e2e-clipboard-paste.js";
import { runNowPlaying } from "./e2e-now-playing.js";
import { runRadioArtist } from "./e2e-radio-artist.js";
import { runUnavailable } from "./e2e-unavailable.js";
import { runLayout } from "./e2e-layout.js";
import { desktopEventRecorderSource, runDesktop } from "./e2e-desktop.js";
import { runPerformance } from "./e2e-performance.js";
import { runPolish } from "./e2e-polish.js";
import { runDiscovery } from "./e2e-discovery.js";
import { runArtwork } from "./e2e-artwork.js";
import {
  FIXTURE_PIN_ID,
  pinFixturePlaylist,
  runAccountSession,
  storedPinIds,
} from "./e2e-account-session.js";
import { runCloudResilience } from "./e2e-cloud-resilience.js";
import { runCatalogExtras } from "./e2e-catalog-extras.js";
import { runAuditFixes } from "./e2e-audit-fixes.js";
import { runAuditRegressions } from "./e2e-audit-regressions.js";
import { runDeepRegressions } from "./e2e-deep-regressions.js";
import { runHandoffSettingsRegressions } from "./e2e-handoff-settings-regressions.js";
import { runUiAudit } from "./e2e-ui-audit.js";
import { runExplicitContent } from "./e2e-explicit-content.js";
import { runSessionRestore } from "./e2e-session-restore.js";
import {
  blockFixtureUrls,
  fixtureCall,
  leaveNoParkedQueue,
  newestReleaseProof,
  openQueueDrawer,
  reloadPage,
  settingsDrift,
  sleep,
} from "./e2e-helpers.js";
import { safeChildEnv } from "./safe-child-env.cjs";
import { connectCdp, findPageTarget } from "./e2e-cdp.js";
import { removeStaleE2eFolders, withE2eProfileSetup } from "./e2e-profile.js";
import {
  keepDisplayAwake,
  sessionLocked,
  startForegroundMonitor,
} from "./e2e-foreground.js";
import { startHostedTokenFixture } from "./e2e-hosted-token.js";
import {
  isIgnorableReleaseDirtyPath,
  porcelainPaths,
} from "./release-session.js";
import { SCENARIO_NAMES } from "./e2e-scenario-names.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TARGET_DIR = path.join(root, "src-tauri", "target", "e2e");
const EXE = path.join(TARGET_DIR, "release", "arlet.exe");
const E2E_BUILD_PROOF = path.join(TARGET_DIR, "e2e-feature-build.json");
let DEBUG_PORT;
let e2eProfileRoot;
let e2eProfileOwnership;
let processVerificationFailed = false;
// Set by Ctrl+C. Nothing new is launched once it is.
let interrupted = false;
const ownedAppPids = new Set();

function throwIfInterrupted() {
  if (interrupted) throw new Error("[e2e-app] run interrupted by the user");
}
// Launch-at-startup writes its Run value here, never to the real Run key:
// the app reads ARLET_E2E_RUN_KEY (Rust side) and the whole key is removed
// before and after each run.
const E2E_RUN_KEY = "Software\\ArletE2E\\Run";
const E2E_REG_ROOT = "HKCU\\Software\\ArletE2E";
// Minimum-version floors for signed policies. The app reads the stable floor on
// a release build and the beta floor on a beta build, so every policy sets both:
// DENIED raises both above the build, ALLOWED leaves both off (0.0.0 is off).
const DENIED_FLOORS = { stable: "99.0.0", beta: "99.0.0-beta.1" };
const ALLOWED_FLOORS = { stable: "0.0.0", beta: "0.0.0-beta.1" };
// TEMP_WEBVIEW2_LOCKOUT_WORKAROUND: TEMPORARY UPSTREAM WORKAROUND, REMOVE when fixed.
// Cause: a fresh WebView2 environment can generate a failed Windows interactive
// logon (Event 4625); repeated launches increment the bad-password counter and
// can lock the account. The app is not trying passwords. Disabling the Chromium
// feature below is the workaround (Windows only).
// Tracking: MicrosoftEdge/WebView2Feedback #5722, Chromium #562403601.
// REMOVE only after the fixed stable WebView2 runtime is installed and several
// fresh-profile launches log no matching Event 4625 (Logon Type 2, Advapi,
// 0xC000006D/0xC000006A, msedgewebview2.exe) and the E2E passes without it.
// Chromium runs the probe when either feature is enabled
// (chrome_autofill_client.cc).
// Cleanup: delete this const and its use in buildWebView2Args only.
const TEMP_WEBVIEW2_LOCKOUT_WORKAROUND = [
  "AutofillAiWalletPrivatePasses",
  "AutofillAmbientAutofill",
];
const RUNTIME_ENV_TOKEN = "runtime-env-token-must-be-ignored";
// Mirrors RELEASE_ORIGIN in src-tauri/src/token_policy.rs.
const RELEASE_ORIGIN = "http://tauri.localhost";
// Apple's live MusicKit script. Each marker group lists alternatives; one must
// appear in the script text (docs/TESTING.md "Audit fixes", item 3).
const MUSICKIT_LIVE_SCRIPT_URL =
  "https://js-cdn.music.apple.com/musickit/v3/musickit.js";
// The LIVE_SCRIPT_MARKERS and LIVE_QUEUE_MODEL_MARKERS checks are the canary
// for Apple's script text; the enum constant below is the same canary for the
// values. See docs/TESTING.md "MusicKit parity" (Canary) before editing them.
const LIVE_SCRIPT_MARKERS = [
  ["suppressErrorDialog"],
  ["MKDialog"],
  ['"lease-action"'],
  ["stopLicenseSession", "_license.stop"],
  ["userTokenIsValid"],
];
// Enum and state values the E2E fixture copies from live MusicKit v3
// (docs/TESTING.md "MusicKit parity"). Compared numbers only.
const LIVE_MUSICKIT_ENUMS = {
  repeat: { none: 0, one: 1, all: 2 },
  shuffle: { off: 0, songs: 1 },
  bitrate: { STANDARD: 64, HIGH: 256 },
  states: {
    none: 0,
    loading: 1,
    playing: 2,
    paused: 3,
    stopped: 4,
    ended: 5,
    seeking: 6,
    waiting: 8,
    stalled: 9,
    completed: 10,
  },
};
// Queue-model internals the fixture copies (autoplay, the shuffler, stop()
// before a change, station queues). Each group lists alternatives, as in
// LIVE_SCRIPT_MARKERS. See docs/TESTING.md "MusicKit parity" (Canary).
const LIVE_QUEUE_MODEL_MARKERS = [
  ["isAutoplay"],
  ["appendTargetIndex"],
  ["_unshuffledIDs"],
  ["checkAndReshuffle"],
  ["hasAutoplayStation"],
  ["stopMediaAndCleanup"],
  ["stations/continuous"],
  ["Prepending to the Queue is not supported"],
];
// What the fixture copies about errors, playback calls and queue items, each
// with what would differ. One of these names is minified and can move.
const LIVE_BEHAVIOUR_MARKERS = [
  ["Do=[MKError.Reason", "the eight reasons playback errors are rethrown for"],
  [
    "AsyncDebounce(250,{isImmediate:!0})",
    "play and pause use a 250 ms immediate debounce",
  ],
  ["No playable items for queue", "an empty queue is CONTENT_UNAVAILABLE"],
  [
    '"Content restricted"',
    "an emptied restricted queue publishes CONTENT_RESTRICTED",
  ],
  [
    "loadingAutoplayTracks",
    "the autoplay loading flag is cleared only on success",
  ],
  ["stations/next-tracks", "the Autoplay next-tracks request"],
  [
    'this.playParams.kind:this.type||"song"',
    "how a queue item's type is chosen",
  ],
  ["Account error.", "a 401 or 403 from me() signs out with no event"],
  ['"Unauthorized"', "a failed authorize() signs out"],
  ["streamingRadioSubType", "how live stations are told apart"],
];
// Same key set and same numeric values. Extra keys count as drift.
function enumsEqual(actual, expected) {
  if (!actual || typeof actual !== "object") return false;
  const keys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  return (
    keys.length === actualKeys.length &&
    keys.every(
      (key, index) =>
        key === actualKeys[index] && actual[key] === expected[key],
    )
  );
}
const USER_TOKEN = "AqmL0f7xY2/Zp+Q9wR3kT8vN1bC4dE6gH5jK7mP0sU2yW==";
const SCENARIO_REGISTRY = [
  ["playlist-playback", runPlaylistPlayback],
  ["song-navigation", runSongNavigation],
  ["transport", runTransport],
  ["seek", runSeek],
  ["queue-edit", runQueueEdit],
  ["clipboard-paste", runClipboardPaste],
  ["library-actions", runLibraryActions],
  ["now-playing", runNowPlaying],
  ["radio-artist", runRadioArtist],
  ["unavailable", runUnavailable],
  ["layout", runLayout],
  ["pin-artwork", runPinArtwork],
  ["desktop", runDesktop],
  ["flows", runFlows],
  ["library-view", runLibraryView],
  ["shortcuts", runShortcuts],
  ["multi-select", runMultiSelect],
  ["mini-player", runMiniPlayer],
  ["window", runWindow],
  ["performance", runPerformance],
  ["polish", runPolish],
  ["discovery", runDiscovery],
  ["artwork", runArtwork],
  ["audit-fixes", runAuditFixes],
  ["audit-regressions", runAuditRegressions],
  ["deep-regressions", runDeepRegressions],
  ["handoff-settings-regressions", runHandoffSettingsRegressions],
  ["loader-robustness", runLoaderRobustness],
  ["save-queue", runSaveQueue],
  ["account-session", runAccountSession],
  ["catalog-extras", runCatalogExtras],
  // After radio-artist and discovery: its station checks fill the station and
  // genre caches those scenarios assert on.
  ["musickit-parity", runMusicKitParity],
  ["ui-audit", runUiAudit],
  ["explicit-content", runExplicitContent],
  ["cloud-resilience", runCloudResilience],
  ["mandatory-update", runMandatoryUpdatePlayback],
  // Last in the full suite because it signs out at the end.
  ["session-restore", runSessionRestore],
];

// Fail fast if the registry drifts from the shared release-verifier list.
const registeredScenarioNames = SCENARIO_REGISTRY.map(([name]) => name);
if (registeredScenarioNames.join() !== SCENARIO_NAMES.join()) {
  throw new Error(
    `[e2e-app] SCENARIO_REGISTRY must match scripts/e2e-scenario-names.js in names and order. Registry: ${registeredScenarioNames.join(", ")}. Shared: ${SCENARIO_NAMES.join(", ")}.`,
  );
}

// Scenarios that intentionally end signed out. The isolation guard skips the
// signed-in invariant for these only.
const SCENARIOS_ENDING_SIGNED_OUT = new Set(["session-restore"]);

// Anything mounted over the shell that would take the next scenario's clicks.
const OVERLAYS = [
  ".now-playing",
  ".playlist-dialog-backdrop",
  ".update-modal-scrim",
  ".queue-drawer",
  ".context-menu",
  ".sidebar-scrim",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  "dialog[open]",
  "#musickit-dialog",
];

// The app state every scenario starts from: the runner turns Debug mode on, and
// the other three are the app's defaults.
const EXPECTED_MODES = {
  explicitContent: "auto",
  debugMode: true,
  shuffle: false,
  repeat: 0,
};

/**
 * Presses Escape until no overlay is mounted, waiting out close animations.
 * Returns the selectors of the overlays that stayed.
 */
async function closeOverlays(page) {
  const mounted = () =>
    page.evaluate(
      `return ${JSON.stringify(OVERLAYS)}.filter((selector) => document.querySelector(selector));`,
    );
  let open = [];
  // One press closes one layer; a dialog only listens while focus is inside.
  for (const target of [
    "document",
    "(document.activeElement ?? document.body)",
    "(document.activeElement ?? document.body)",
    "(document.activeElement ?? document.body)",
  ]) {
    await page.evaluate(
      `${target}.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); return true;`,
    );
    const deadline = Date.now() + 1000;
    open = await mounted();
    while (open.length && Date.now() < deadline) {
      await sleep(50);
      open = await mounted();
    }
    if (!open.length) break;
  }
  return open;
}

// Settings a finished scenario may still leave changed. Each entry is a
// restore that script lacks, and only these keys are excused.
const KNOWN_LEFTOVERS = {};

/** The saved settings and the player values a scenario must put back. */
function scenarioState(page) {
  return page.evaluate(`
    const snapshot = window.__ARLET_E2E_MUSIC__.snapshot();
    const saved = await window.__TAURI_INTERNALS__.invoke("load_settings");
    return {
      settings: typeof saved === "string" ? JSON.parse(saved) : saved,
      volume: snapshot.volume,
      autoplayEnabled: snapshot.autoplayEnabled,
    };`);
}

/** What the scenario changed and did not put back, after time to save it. */
async function leftChanged(page, name, before, completed) {
  const expected = {
    ...DEFAULT_SETTINGS_FOR_E2E,
    debugMode: true,
    audioQuality: "high",
    explicitContent: "auto",
  };
  const deadline = Date.now() + 2000;
  for (;;) {
    const after = await scenarioState(page);
    const settings = settingsDrift(expected, before.settings, after.settings);
    if (completed) {
      for (const key of KNOWN_LEFTOVERS[name] ?? []) delete settings[key];
    }
    const player = {};
    if (after.autoplayEnabled === false && before.autoplayEnabled !== false) {
      player.autoplayEnabled = false;
    }
    if (
      after.volume !== 1 &&
      after.volume !== after.settings.volume &&
      after.volume !== before.volume
    ) {
      player.volume = after.volume;
    }
    const clean = !Object.keys({ ...settings, ...player }).length;
    if (clean || Date.now() >= deadline) return { settings, player };
    await sleep(100);
  }
}

/**
 * Post-scenario isolation guard. One check per scenario: signed in (unless in
 * SCENARIOS_ENDING_SIGNED_OUT), on the shell, no stuck overlay, EXPECTED_MODES,
 * no held call or changed control, and no setting, volume or autoplay left
 * changed. It then resets the fixture controls but not the app, so the failing
 * check names the scenario that leaked. Never throws.
 */
async function checkScenarioIsolation(page, name, check, before, completed) {
  const checkName = `${name} leaves the app ready for the next scenario`;
  const signedOutAllowed = SCENARIOS_ENDING_SIGNED_OUT.has(name);
  let detail;
  let passed = false;
  try {
    const openOverlays = await closeOverlays(page);
    const observed = await page.evaluate(`
      const snapshot = window.__ARLET_E2E_MUSIC__.snapshot();
      const saved = await window.__TAURI_INTERNALS__.invoke("load_settings");
      const settings = typeof saved === "string" ? JSON.parse(saved) : saved;
      return {
        signedInUi: document.querySelector(".titlebar-status")?.textContent.trim() ?? null,
        fixtureAuthorized: snapshot.authorized === true,
        shellVisible: Boolean(document.querySelector(".app-shell")),
        miniPlayerVisible: Boolean(document.querySelector(".mini-player")),
        heldCalls: {
          setQueue: snapshot.queueEdit.setQueueHeld,
          seek: snapshot.seekHeld,
          authorize: snapshot.authorizeHeld,
          playlistAdd: snapshot.playlistAddHeld,
        },
        modes: {
          explicitContent: settings.explicitContent,
          debugMode: settings.debugMode,
          shuffle: snapshot.modes.shuffle,
          repeat: snapshot.modes.repeat,
        },
        controls: snapshot.controls,
      };`);
    const { controls = {}, ...state } = observed;
    // delayMs only matters while delayPaths is set, so it is not judged alone.
    const leftoverControls = Object.fromEntries(
      Object.keys({ ...FIXTURE_CONTROL_DEFAULTS, ...controls })
        .filter(
          (key) =>
            key !== "delayMs" &&
            JSON.stringify(controls[key]) !==
              JSON.stringify(FIXTURE_CONTROL_DEFAULTS[key]),
        )
        // An undefined value would vanish from the report's JSON.
        .map((key) => [
          key,
          controls[key] === undefined ? "undefined" : controls[key],
        ]),
    );
    const signedIn =
      state.signedInUi?.includes("Connected") === true &&
      state.fixtureAuthorized;
    const changed = await leftChanged(page, name, before, completed);
    passed =
      (signedOutAllowed || signedIn) &&
      state.shellVisible &&
      !state.miniPlayerVisible &&
      openOverlays.length === 0 &&
      Object.values(state.heldCalls).every((count) => count === 0) &&
      Object.entries(EXPECTED_MODES).every(
        ([key, value]) => state.modes[key] === value,
      ) &&
      Object.keys(leftoverControls).length === 0 &&
      Object.keys(changed.settings).length === 0 &&
      Object.keys(changed.player).length === 0;
    detail = {
      signedOutAllowed,
      ...state,
      openOverlays,
      leftoverControls,
      changed,
    };
  } catch (error) {
    detail = { error: String(error?.message ?? error) };
  }
  let restoreError;
  try {
    await page.evaluate(`
      const fixture = window.__ARLET_E2E_MUSIC__;
      fixture.configure(${JSON.stringify(FIXTURE_CONTROL_DEFAULTS)});
      fixture.releaseSetQueue();
      fixture.releaseSeek();
      fixture.releaseAuthorize();
      fixture.releasePlaylistAdd();
      return true;`);
  } catch (error) {
    restoreError = String(error?.message ?? error);
  }
  // The mark lets the release verifier tell this check from a scenario's own.
  check(
    checkName,
    passed && restoreError === undefined,
    {
      ...detail,
      ...(restoreError === undefined ? {} : { restoreError }),
    },
    { runnerIsolation: true },
  );
}

function selectScenarios(argv) {
  const selectedValues = [];
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--scenarios") {
      if (selectedValues.length) {
        return {
          selectedScenarios: [],
          fullSuite: false,
          error: "use --scenarios once",
        };
      }
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        return {
          selectedScenarios: [],
          fullSuite: false,
          error: "--scenarios needs a comma-separated scenario list",
        };
      }
      selectedValues.push(value);
      index += 1;
    } else if (argument.startsWith("--scenarios=")) {
      if (selectedValues.length) {
        return {
          selectedScenarios: [],
          fullSuite: false,
          error: "use --scenarios once",
        };
      }
      selectedValues.push(argument.slice("--scenarios=".length));
    }
  }

  if (!selectedValues.length) {
    return {
      selectedScenarios: SCENARIO_REGISTRY.map(([name]) => name),
      fullSuite: true,
      error: null,
    };
  }

  const names = selectedValues[0].split(",").map((name) => name.trim());
  if (names.some((name) => !name)) {
    return {
      selectedScenarios: [],
      fullSuite: false,
      error: "scenario names must not be empty",
    };
  }
  if (new Set(names).size !== names.length) {
    return {
      selectedScenarios: [],
      fullSuite: false,
      error: "scenario names must be unique",
    };
  }
  const available = new Set(SCENARIO_REGISTRY.map(([name]) => name));
  const unknown = names.filter((name) => !available.has(name));
  if (unknown.length) {
    return {
      selectedScenarios: [],
      fullSuite: false,
      error:
        "unknown scenario(s): " +
        unknown.join(", ") +
        "; available: " +
        [...available].join(", "),
    };
  }
  // Registry order, whatever order was asked for: some scenarios rely on what
  // earlier ones did, and session-restore signs out so it must run last.
  return {
    selectedScenarios: SCENARIO_REGISTRY.map(([name]) => name).filter((name) =>
      names.includes(name),
    ),
    fullSuite: false,
    error: null,
  };
}

function fail(message) {
  throw new Error(`[e2e-app] ${message}`);
}

// Builds the WebView2 switches from the developer's
// WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS plus extra switches. Feature lists are
// merged into one switch each so no list silently replaces another; other
// switches are kept once, first-seen order.
function buildWebView2Args(...extraSwitches) {
  const inherited = (
    process.env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS ?? ""
  ).split(/\s+/u);
  const safeInherited = [];
  for (let index = 0; index < inherited.length; index += 1) {
    const token = inherited[index];
    if (
      /^--(?:remote-debugging-port|remote-debugging-address|user-data-dir)(?:=|$)/iu.test(
        token,
      )
    ) {
      if (!token.includes("=")) index += 1;
    } else if (
      /^--(?:no-sandbox|disable-web-security|allow-running-insecure-content)(?:=|$)/iu.test(
        token,
      )
    ) {
      continue;
    } else if (token) {
      safeInherited.push(token);
    }
  }
  const tokens = [...safeInherited, ...extraSwitches];
  const ordered = [];
  const featureLists = new Map();
  const addFeatures = (prefix, names) => {
    if (!featureLists.has(prefix)) {
      featureLists.set(prefix, []);
      ordered.push(prefix);
    }
    const list = featureLists.get(prefix);
    for (const name of names) {
      const feature = name.trim();
      if (feature && !list.includes(feature)) list.push(feature);
    }
  };
  for (const token of tokens) {
    if (!token) continue;
    const match = /^(--(?:disable|enable)-features=)(.*)$/.exec(token);
    if (match) {
      addFeatures(match[1], match[2].split(","));
    } else if (!ordered.includes(token)) {
      ordered.push(token);
    }
  }
  if (process.platform === "win32") {
    addFeatures("--disable-features=", TEMP_WEBVIEW2_LOCKOUT_WORKAROUND);
  }
  return ordered
    .filter((item) => !featureLists.has(item) || featureLists.get(item).length)
    .map((item) =>
      featureLists.has(item)
        ? `${item}${featureLists.get(item).join(",")}`
        : item,
    )
    .join(" ");
}

// Logged in check details instead of token values: a hash identifies which
// token was served without revealing it.
function tokenFingerprint(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function fileSha256(file) {
  try {
    return crypto
      .createHash("sha256")
      .update(fs.readFileSync(file))
      .digest("hex");
  } catch {
    return null;
  }
}

function releaseCheckoutState() {
  const commit = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  });
  const status = spawnSync(
    "git",
    ["status", "--porcelain=v1", "--untracked-files=all"],
    { cwd: root, encoding: "utf8" },
  );
  const changedPaths = porcelainPaths(status.stdout ?? "").filter(
    (filePath) => !isIgnorableReleaseDirtyPath(filePath),
  );
  return {
    commit: commit.status === 0 ? (commit.stdout ?? "").trim() : "",
    dirtyWorktree:
      Boolean(commit.error) ||
      commit.status !== 0 ||
      Boolean(status.error) ||
      status.status !== 0 ||
      changedPaths.length > 0,
  };
}

function isSshSession() {
  return Boolean(
    process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY,
  );
}

// The release binary embeds no token (the hosted token is downloaded at
// launch), so the build needs none and its proof does not record one.
function build() {
  const source = releaseCheckoutState();
  const env = { ...safeChildEnv(), CARGO_TARGET_DIR: TARGET_DIR };
  const result = spawnSync(
    "cmd.exe",
    ["/d", "/s", "/c", "npx tauri build --no-bundle --features e2e"],
    { cwd: root, env, stdio: "inherit", windowsHide: true },
  );
  if (result.error || result.status !== 0) {
    fail(
      `E2E release build failed (${result.error?.message ?? result.status})`,
    );
  }
  if (!fs.existsSync(EXE)) fail(`E2E build did not produce ${EXE}`);
  const sha256 = crypto
    .createHash("sha256")
    .update(fs.readFileSync(EXE))
    .digest("hex");
  const afterBuild = releaseCheckoutState();
  fs.writeFileSync(
    E2E_BUILD_PROOF,
    `${JSON.stringify(
      {
        feature: "e2e",
        builtAt: new Date().toISOString(),
        sha256,
        commit: source.commit,
        dirtyWorktree:
          source.dirtyWorktree ||
          afterBuild.dirtyWorktree ||
          source.commit !== afterBuild.commit,
      },
      null,
      2,
    )}\n`,
  );
}

function verifyE2eBuildProof() {
  if (!fs.existsSync(EXE)) fail(`missing ${EXE}`);
  let proof;
  try {
    proof = JSON.parse(fs.readFileSync(E2E_BUILD_PROOF, "utf8"));
  } catch {
    fail(
      "--skip-build requires a prior E2E-feature build recorded by this harness",
    );
  }
  const sha256 = crypto
    .createHash("sha256")
    .update(fs.readFileSync(EXE))
    .digest("hex");
  if (proof?.feature !== "e2e" || proof.sha256 !== sha256) {
    fail("--skip-build binary does not match the verified E2E-feature build");
  }
  return proof;
}

function dataDirs() {
  if (!e2eProfileRoot || !path.isAbsolute(e2eProfileRoot)) {
    fail("the isolated E2E profile root has not been initialized");
  }
  return {
    root: e2eProfileRoot,
    data: path.join(e2eProfileRoot, "data"),
    local: path.join(e2eProfileRoot, "local"),
    logs: path.join(e2eProfileRoot, "logs"),
    webview: path.join(e2eProfileRoot, "webview"),
  };
}

/**
 * Injected for the expired-token check only: answers `get_developer_token`
 * with the release build's expiry error (hosted_token.rs, TokenError from
 * ServeError::Expired), as Tauri's IPC protocol does.
 */
const EXPIRED_TOKEN_SOURCE = `(() => {
  if (sessionStorage.getItem("arlet-e2e-expired-token") !== "1") return;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    try {
      const url = new URL(String(input?.url ?? input));
      if (
        url.hostname === "ipc.localhost" &&
        decodeURIComponent(url.pathname.slice(1)) === "get_developer_token"
      ) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              code: "TOKEN_EXPIRED",
              message: "Arlet's Apple Music access has expired. Restart Arlet to refresh it.",
            }),
            { headers: { "Content-Type": "application/json", "Tauri-Response": "error" } },
          ),
        );
      }
    } catch {}
    return nativeFetch(input, init);
  };
})();`;

// All files seeded by the harness stay below its fresh marked profile root.

/** The isolated profile's arlet.log (Tauri's app log dir), or "" when absent. */
function readTestLog() {
  try {
    return fs.readFileSync(path.join(dataDirs().logs, "arlet.log"), "utf8");
  } catch {
    return "";
  }
}

function seedCorruptSettings() {
  const roaming = dataDirs().data;
  fs.mkdirSync(roaming, { recursive: true });
  fs.writeFileSync(path.join(roaming, "settings.json"), '{"theme":');
  fs.writeFileSync(
    path.join(roaming, "settings.json.bak"),
    JSON.stringify({
      schemaVersion: 1,
      theme: "light",
      windowEffect: "solid",
      volume: 0.37,
      autoCheckUpdates: false,
      explicitContent: "allow",
      explicitFix: true,
    }),
  );
}

const CACHE_SCOPE = "current-account";

/**
 * Marks the cached library as signed-in (a storefront and a refresh time). The
 * app shows its offline banner only from that state (enterOfflineMode), and a
 * sign-out clears it. The suite signs out before the hosted-token cases run.
 */
function seedSignedInLibraryMeta() {
  const db = new DatabaseSync(path.join(dataDirs().local, "arlet-library.db"));
  try {
    db.prepare(
      "INSERT OR REPLACE INTO cache_meta (scope, storefront, last_refresh_at) VALUES (?, 'us', ?)",
    ).run(CACHE_SCOPE, Date.now());
  } finally {
    db.close();
  }
}

/** Removes the signed-in marker, so the next launch has no signed-in cache. */
function clearSignedInLibraryMeta() {
  const dbPath = path.join(dataDirs().local, "arlet-library.db");
  if (!fs.existsSync(dbPath)) return;
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare("DELETE FROM cache_meta WHERE scope = ?").run(CACHE_SCOPE);
  } finally {
    db.close();
  }
}

/** A cache written by the former SQL plugin: same tables, user_version 0. */
function seedLegacyCache() {
  const db = new DatabaseSync(path.join(dataDirs().data, "arlet-library.db"));
  try {
    db.exec(`
      CREATE TABLE music_resources (scope TEXT NOT NULL, resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, resource_type, resource_id));
      CREATE TABLE music_pages (scope TEXT NOT NULL, section TEXT NOT NULL,
        cursor TEXT NOT NULL, next_cursor TEXT, updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, section, cursor));
      CREATE TABLE music_page_items (scope TEXT NOT NULL, section TEXT NOT NULL,
        cursor TEXT NOT NULL, position INTEGER NOT NULL, resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL, PRIMARY KEY (scope, section, cursor, position));
      CREATE TABLE cache_meta (scope TEXT PRIMARY KEY, storefront TEXT, last_refresh_at INTEGER);
    `);
    const item = {
      id: "cached-1",
      type: "library-songs",
      resourceType: "library-songs",
      title: "Cached Song",
      artistName: "Cache Artist",
    };
    db.prepare("INSERT INTO music_resources VALUES (?, ?, ?, ?, ?)").run(
      CACHE_SCOPE,
      "library-songs",
      item.id,
      JSON.stringify(item),
      1,
    );
    db.prepare("INSERT INTO music_pages VALUES (?, 'songs', '', NULL, 1)").run(
      CACHE_SCOPE,
    );
    db.prepare(
      "INSERT INTO music_page_items VALUES (?, 'songs', '', 0, 'library-songs', ?)",
    ).run(CACHE_SCOPE, item.id);
    db.prepare("INSERT INTO cache_meta VALUES (?, 'us', 1)").run(CACHE_SCOPE);
  } finally {
    db.close();
  }
}

async function waitFor(page, expression, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await page.evaluate(`return Boolean(${expression});`)) return true;
    await sleep(250);
  }
  return false;
}

/** Clicks the update-gate action after a startup updater check releases it. */
async function clickRequiredUpdateCheck(page, timeoutMs = 45_000) {
  const enabled = await waitFor(
    page,
    `[...document.querySelectorAll(".update-modal button")].some((node) => node.textContent.trim() === "Check for updates" && !node.disabled && node.getAttribute("aria-disabled") !== "true")`,
    timeoutMs,
  );
  if (!enabled) return false;
  return page.evaluate(`
    const button = [...document.querySelectorAll(".update-modal button")]
      .find((node) => node.textContent.trim() === "Check for updates");
    button?.click();
    return Boolean(button);`);
}

async function openAdvancedSettings(page) {
  const toggle =
    'document.querySelector(\'.settings-section[aria-labelledby="advanced-heading"] button[aria-controls="advanced-details"]\')';
  const found = await waitFor(page, toggle, 10_000);
  if (!found) return false;
  await page.evaluate(`
    const button = ${toggle};
    if (button?.getAttribute("aria-expanded") !== "true") button?.click();
    return true;`);
  return waitFor(
    page,
    `${toggle}?.getAttribute("aria-expanded") === "true" && document.getElementById("advanced-details")`,
    3000,
  );
}

// Mirrors DEFAULT_SETTINGS in src/state.ts, except that startup update checks
// stay off so a run does not contact the live feed.
const DEFAULT_SETTINGS_FOR_E2E = {
  schemaVersion: 1,
  theme: "system",
  windowEffect: "acrylic",
  autoCheckUpdates: false,
  updateChannel: "auto",
  volume: 1,
  autoplay: true,
  restoreSession: true,
  trayIcon: true,
  launchAtStartup: false,
  debugMode: false,
  singleKeyShortcuts: true,
};

/** Polls a condition instead of guessing how long the app needs. */
async function waitUntil(condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await sleep(250);
  }
  return condition();
}

/** Waits until this run's isolated app process has exited. */
function waitForArletExit(timeoutMs = 15_000) {
  return waitUntil(
    () => ownedProcessPids().every((pid) => !processAlive(pid)),
    timeoutMs,
  );
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const result = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  if (
    result.error ||
    result.status !== 0 ||
    typeof result.stdout !== "string" ||
    !result.stdout.trim()
  ) {
    processVerificationFailed = true;
    throw new Error(
      `could not verify process ${pid}: ${result.error?.message ?? result.stderr?.trim() ?? result.status ?? "missing tasklist output"}`,
    );
  }
  return new RegExp(`\\b${pid}\\b`, "u").test(result.stdout);
}

function readAppProcessRecord() {
  if (!e2eProfileRoot) return undefined;
  try {
    const value = JSON.parse(
      fs.readFileSync(path.join(e2eProfileRoot, "app.pid"), "utf8"),
    );
    if (
      !Number.isInteger(value.pid) ||
      value.pid <= 0 ||
      !Number.isFinite(value.startedAtUnixMs) ||
      !e2eProfileOwnership ||
      value.runId !== e2eProfileOwnership.runId ||
      value.ownerToken !== e2eProfileOwnership.ownerToken
    ) {
      return undefined;
    }
    return value;
  } catch {
    return undefined;
  }
}

// PID and start time recorded by the isolated app for safe restart tracking.
function runningArletInfo() {
  const value = readAppProcessRecord();
  return value && processAlive(value.pid) ? value : undefined;
}

function runningArletPid() {
  return runningArletInfo()?.pid;
}

function ownedProcessPids() {
  const candidates = new Set(ownedAppPids);
  const profileProcess = readAppProcessRecord();
  if (profileProcess?.pid) candidates.add(profileProcess.pid);
  return [...candidates];
}

// The settings reset restarts Arlet as a new process outside the original
// child's tree; run() refuses to start while any other Arlet is open.
const FOREGROUND = process.argv.includes("--foreground");
// Read by background_launch.rs. The switches keep a window that sits behind
// others rendering at full speed, since Chromium throttles occluded windows.
const BACKGROUND_ENV = FOREGROUND ? {} : { ARLET_E2E_BACKGROUND: "1" };
const BACKGROUND_SWITCHES = FOREGROUND
  ? []
  : [
      "--disable-features=CalculateNativeWinOcclusion",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
    ];

/**
 * Removes the test-only Run key if it exists. The key is queried first because
 * reg's "not found" message is translated on a non-English Windows.
 */
function clearE2eRunKey() {
  const reg = (args) => {
    const result = spawnSync("reg", args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (result.error) throw result.error;
    return result;
  };
  if (reg(["query", E2E_REG_ROOT]).status !== 0) return;
  const result = reg(["delete", E2E_REG_ROOT, "/f"]);
  if (result.status !== 0) {
    throw new Error(
      `registry cleanup failed (${result.status}): ${(result.stdout ?? result.stderr ?? "").trim()}`,
    );
  }
}

function isE2eExecutable(pid, startedAtUnixMs) {
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      '$ErrorActionPreference = "Stop"; try { $p = Get-CimInstance Win32_Process -Filter "ProcessId = $env:ARLET_E2E_PID" -ErrorAction Stop } catch { exit 2 }; if (-not $p -or -not $p.ExecutablePath -or -not [String]::Equals($p.ExecutablePath, $env:ARLET_E2E_EXE, [StringComparison]::OrdinalIgnoreCase)) { exit 1 }; if ($env:ARLET_E2E_STARTED_AT) { if (-not $p.CreationDate) { exit 1 }; $actual = ([DateTime]$p.CreationDate).ToUniversalTime(); $expected = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:ARLET_E2E_STARTED_AT).UtcDateTime; if ([Math]::Abs(($actual - $expected).TotalSeconds) -gt 30) { exit 1 } }; exit 0',
    ],
    {
      env: {
        ...process.env,
        ARLET_E2E_PID: String(pid),
        ARLET_E2E_EXE: EXE,
        ARLET_E2E_STARTED_AT: startedAtUnixMs ? String(startedAtUnixMs) : "",
      },
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    },
  );
  if (result.error || result.status === null || result.status === undefined) {
    processVerificationFailed = true;
    throw new Error(
      `could not verify E2E process identity for ${pid}: ${result.error?.message ?? result.stderr?.trim() ?? "PowerShell did not return a status"}`,
    );
  }
  if (result.status === 2 || (result.status !== 0 && result.status !== 1)) {
    processVerificationFailed = true;
    throw new Error(
      `could not verify E2E process identity for ${pid}: PowerShell exited with status ${result.status}`,
    );
  }
  return result.status === 0;
}

function killOwnedArlet() {
  const candidates = new Set(ownedAppPids);
  const profileProcess = runningArletInfo();
  if (profileProcess?.pid) candidates.add(profileProcess.pid);
  const failures = [];
  for (const pid of candidates) {
    let alive;
    try {
      alive = processAlive(pid);
    } catch (error) {
      failures.push({ pid, error: error.message });
      continue;
    }
    if (!alive) continue;
    const profileStart =
      profileProcess?.pid === pid ? profileProcess.startedAtUnixMs : undefined;
    let isOwned;
    try {
      isOwned = isE2eExecutable(pid, profileStart);
    } catch (error) {
      failures.push({ pid, error: error.message });
      continue;
    }
    if (!isOwned) continue;
    const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
      timeout: 10_000,
    });
    let stillAlive;
    try {
      stillAlive = processAlive(pid);
    } catch (error) {
      failures.push({
        pid,
        error: `could not verify taskkill result: ${error.message}`,
      });
      continue;
    }
    if ((result.error || result.status !== 0) && stillAlive) {
      failures.push({
        pid,
        error: result.error?.message ?? `taskkill ${result.status}`,
      });
    }
  }
  return { candidates: [...candidates], failures };
}

// Physical pixels; deliberately not the 1000x700 default window.
const SEEDED_WINDOW_STATE = {
  x: 150,
  y: 110,
  width: 1100,
  height: 760,
  maximized: false,
};

/**
 * The main window's geometry as Arlet stores it: frame position
 * (GetWindowRect, which Tauri's outer_position reads) and client size
 * (GetClientRect, Tauri's inner_size). The page's screenX/innerHeight measure
 * the webview instead and differ by the invisible resize border.
 */
function nativeWindowGeometry() {
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class ArletE2eWindow {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder text, int maxCount);
  // The visible top-level window titled Arlet; MainWindowHandle can miss a
  // window that never became active (an E2E background launch).
  public static IntPtr Find(uint[] processIds) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, lParam) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (Array.IndexOf(processIds, owner) < 0 || !IsWindowVisible(hwnd)) return true;
      var title = new System.Text.StringBuilder(64);
      GetWindowText(hwnd, title, title.Capacity);
      if (title.ToString() != "Arlet") return true;
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$ids = [uint32[]]@(Get-Process -Name arlet | ForEach-Object { $_.Id })
$handle = [ArletE2eWindow]::Find($ids)
$frame = New-Object ArletE2eWindow+RECT
$client = New-Object ArletE2eWindow+RECT
[void][ArletE2eWindow]::GetWindowRect($handle, [ref]$frame)
[void][ArletE2eWindow]::GetClientRect($handle, [ref]$client)
"{0} {1} {2} {3}" -f $frame.Left, $frame.Top, $client.Right, $client.Bottom`;
  const out = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8" },
  ).stdout.trim();
  const [x, y, width, height] = out.split(/\s+/u).map(Number);
  return { x, y, width, height };
}

/** Visible top-level windows titled "Arlet" that belong to the process. */
function visibleArletWindows(pid) {
  const script = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ArletE2eVisibility {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int maxCount);
  public static int Count(uint processId) {
    int count = 0;
    EnumWindows((hwnd, lParam) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner != processId || !IsWindowVisible(hwnd)) return true;
      StringBuilder title = new StringBuilder(64);
      GetWindowText(hwnd, title, title.Capacity);
      if (title.ToString() == "Arlet") count++;
      return true;
    }, IntPtr.Zero);
    return count;
  }
}
"@
[ArletE2eVisibility]::Count(${pid})`;
  const out = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8" },
  ).stdout.trim();
  return Number(out);
}

const near = (actual, expected) => Math.abs(actual - expected) <= 2;

const invoke = (command, args = {}) =>
  `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`;

async function settle(page, command, args) {
  return page.evaluate(
    `try { return { ok: true, value: await ${invoke(command, args)} }; } catch (error) { return { ok: false, error: String(error?.message ?? error) }; }`,
  );
}

/** Like settle, with the structured error code used by native token gates. */
async function settleWithCode(page, command, args) {
  return page.evaluate(
    `try { return { ok: true, value: await ${invoke(command, args)} }; } catch (error) { return { ok: false, code: error?.code ?? null, error: String(error?.message ?? error) }; }`,
  );
}

// Run folders are named by the stamp written in run() (ISO time with ':' and
// '.' replaced by '-'), so only names of that exact shape are ever pruned.
const RUN_STAMP_PATTERN = /^\d{4}(?:-\d{2}){2}T(?:\d{2}-){2}\d{2}-\d{3}Z$/u;
const DEFAULT_KEEP_RUNS = 20;

function keepRunCount() {
  const raw = String(process.env.ARLET_E2E_KEEP_RUNS ?? "").trim();
  if (raw === "") return DEFAULT_KEEP_RUNS;
  if (!/^\d+$/u.test(raw)) {
    console.warn(
      `[e2e-app] ignoring ARLET_E2E_KEEP_RUNS=${raw}; using ${DEFAULT_KEEP_RUNS}`,
    );
    return DEFAULT_KEEP_RUNS;
  }
  return Number(raw);
}

// Deletes old run folders directly under e2e-artifacts/, keeping the newest
// `keep` (the current run included). Symlinks, junctions, files, and folders
// with other names are never touched. Failures are logged, never thrown.
function pruneOldRuns(artifactsRoot, currentStamp, keep) {
  if (keep === 0) return;
  try {
    const runs = [];
    for (const name of fs.readdirSync(artifactsRoot)) {
      if (!RUN_STAMP_PATTERN.test(name) || name === currentStamp) continue;
      const entry = path.join(artifactsRoot, name);
      const info = fs.lstatSync(entry);
      if (info.isSymbolicLink() || !info.isDirectory()) continue;
      runs.push(name);
    }
    // Fixed-width ISO stamps sort chronologically, so newest comes last.
    runs.sort();
    // The current run already occupies one of the `keep` slots. The newest
    // release proof stays however many focused runs follow it.
    const proof = newestReleaseProof(artifactsRoot, runs);
    const stale = runs
      .slice(0, Math.max(0, runs.length - (keep - 1)))
      .filter((name) => name !== proof);
    let pruned = 0;
    for (const name of stale) {
      try {
        fs.rmSync(path.join(artifactsRoot, name), {
          recursive: true,
          force: true,
        });
        pruned += 1;
      } catch (error) {
        console.warn(
          `[e2e-app] could not prune ${name}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    console.log(
      `[e2e-app] pruned ${pruned} old run folder(s), keeping ${keep}`,
    );
  } catch (error) {
    console.warn(
      `[e2e-app] run pruning skipped: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function allocateDebugPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

function retainTail(previous, chunk, maxBytes = 256 * 1024) {
  const next = previous + chunk;
  const bytes = Buffer.from(next, "utf8");
  return bytes.length <= maxBytes
    ? next
    : bytes.subarray(bytes.length - maxBytes).toString("utf8");
}

function captureChildOutput(child, output, onSpawnError) {
  for (const [stream, key] of [
    [child.stdout, "stdout"],
    [child.stderr, "stderr"],
  ]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk) => {
      output[key] = retainTail(output[key], chunk);
    });
  }
  child.on("error", (error) => {
    child.spawnError = error;
    onSpawnError(error);
  });
  child.on("exit", (code, signal) => {
    child.exitInfo = { code, signal, at: new Date().toISOString() };
    if (child.pid) ownedAppPids.delete(child.pid);
  });
}

function collectWebViewDiagnostics(startedAt) {
  const script = String.raw`
$ErrorActionPreference = "SilentlyContinue"
$start = [DateTimeOffset]::Parse($env:ARLET_E2E_STARTED_AT).LocalDateTime
$programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
$roots = @(
  (Join-Path $programFilesX86 "Microsoft\EdgeWebView\Application"),
  (Join-Path $env:ProgramFiles "Microsoft\EdgeWebView\Application")
)
$runtimes = @()
foreach ($root in $roots) {
  foreach ($directory in (Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)) {
    $exe = Join-Path $directory.FullName "msedgewebview2.exe"
    if (Test-Path -LiteralPath $exe) {
      $file = Get-Item -LiteralPath $exe
      $runtimes += [pscustomobject]@{ path = $exe; fileVersion = $file.VersionInfo.FileVersion; productVersion = $file.VersionInfo.ProductVersion }
    }
  }
}
$processCandidates = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($env:ARLET_E2E_DATA_ROOT, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
foreach ($process in $processCandidates) {
  if ($process.ExecutablePath -and (Test-Path -LiteralPath $process.ExecutablePath) -and -not ($runtimes | Where-Object { $_.path -eq $process.ExecutablePath })) {
    $file = Get-Item -LiteralPath $process.ExecutablePath
    $runtimes += [pscustomobject]@{ path = $process.ExecutablePath; fileVersion = $file.VersionInfo.FileVersion; productVersion = $file.VersionInfo.ProductVersion }
  }
}
$processes = @($processCandidates | Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine)
$webViewLogs = @(Get-WinEvent -ListLog '*WebView*' -ErrorAction SilentlyContinue | Where-Object { $_.IsEnabled } | Select-Object -ExpandProperty LogName)
$events = @()
foreach ($logName in $webViewLogs) {
  $events += Get-WinEvent -FilterHashtable @{ LogName = $logName; StartTime = $start } -MaxEvents 40 -ErrorAction SilentlyContinue | ForEach-Object {
    [pscustomobject]@{ time = $_.TimeCreated; id = $_.Id; level = $_.LevelDisplayName; provider = $_.ProviderName; log = $logName; message = $_.Message }
  }
}
$applicationEvents = @(Get-WinEvent -FilterHashtable @{ LogName = 'Application'; StartTime = $start } -MaxEvents 200 -ErrorAction SilentlyContinue | Where-Object { $_.ProviderName -match 'WebView|Edge|Application Error|Windows Error Reporting' } | Select-Object -First 40 | ForEach-Object {
  [pscustomobject]@{ time = $_.TimeCreated; id = $_.Id; level = $_.LevelDisplayName; provider = $_.ProviderName; log = 'Application'; message = $_.Message }
})
[pscustomobject]@{ runtimes = $runtimes; processes = $processes; eventLogs = $webViewLogs; events = @($events) + $applicationEvents } | ConvertTo-Json -Depth 6 -Compress
`;
  const result = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 20_000,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        ARLET_E2E_STARTED_AT: startedAt,
        ARLET_E2E_DATA_ROOT: e2eProfileRoot ?? "",
      },
    },
  );
  let collected;
  try {
    collected = JSON.parse(result.stdout ?? "{}");
  } catch {
    collected = undefined;
  }
  return {
    collectedAt: new Date().toISOString(),
    startedAt,
    status: result.status,
    error: result.error?.message ?? result.stderr?.trim() ?? null,
    runtimes: collected?.runtimes ?? [],
    processes: collected?.processes ?? [],
    eventLogs: collected?.eventLogs ?? [],
    events: collected?.events ?? [],
    rawOutput: collected
      ? undefined
      : String(result.stdout ?? "").slice(-32_000),
  };
}

function saveJson(artifactDir, name, value) {
  fs.writeFileSync(
    path.join(artifactDir, name),
    `${JSON.stringify(value, null, 2)}\n`,
  );
}

/** The hosted token cache in the app's local data directory (app_paths.rs). */
const HOSTED_TOKEN_CACHE_FILE = "musickit-token.json";
// Mirrors FAILED_FETCH_RETRY_SECS in hosted_token.rs.
const HOSTED_RETRY_WINDOW_MS = 10_000;

/**
 * Environment for every isolated launch. The token URL and key are this run's
 * fixture. The WebView2 switches go through ARLET_E2E_BROWSER_ARGS, which E2E
 * builds pass to the WebView2 API: an elevated process (CI) ignores WebView2's
 * own variable, which is removed so the switches are never applied twice.
 */
function appLaunchEnv({ profileRoot, tokenFixture, webview2Args }) {
  // Windows variable names ignore case, and the spread keeps the typed one.
  const inherited = Object.entries(process.env).filter(
    ([name]) =>
      ![
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "ARLET_E2E_BROWSER_ARGS",
      ].includes(name.toUpperCase()),
  );
  return {
    ...Object.fromEntries(inherited),
    MUSICKIT_DEVELOPER_TOKEN: RUNTIME_ENV_TOKEN,
    ARLET_E2E_RUN_KEY: E2E_RUN_KEY,
    ARLET_E2E_DATA_ROOT: profileRoot,
    WEBVIEW2_USER_DATA_FOLDER: path.join(profileRoot, "webview"),
    ARLET_E2E_TOKEN_URL: tokenFixture.url,
    ARLET_E2E_TOKEN_PUBKEY: tokenFixture.publicKey,
    ARLET_E2E_UPDATER_URL: tokenFixture.updaterUrl,
    ARLET_E2E_MIN_VERSION_REFRESH_SECS: "1",
    ...BACKGROUND_ENV,
    ...(webview2Args && { ARLET_E2E_BROWSER_ARGS: webview2Args }),
  };
}

/**
 * Starts one more isolated Arlet on the same profile. The app downloads its
 * token once per process, so each hosted-token case needs its own launch.
 */
async function launchIsolatedApp({ profileRoot, tokenFixture, args = [] }) {
  throwIfInterrupted();
  const debugPort = await allocateDebugPort();
  const webview2Args = buildWebView2Args(
    `--remote-debugging-port=${debugPort}`,
    "--remote-debugging-address=127.0.0.1",
    ...BACKGROUND_SWITCHES,
  );
  const child = spawn(EXE, args, {
    env: appLaunchEnv({ profileRoot, tokenFixture, webview2Args }),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (child.pid) ownedAppPids.add(child.pid);
  captureChildOutput(child, { stdout: "", stderr: "" }, () => undefined);
  let page;
  const stop = async () => {
    try {
      page?.close();
    } catch {
      // The page may already be closed.
    }
    killOwnedArlet();
    return { exited: await waitForArletExit() };
  };
  try {
    const target = await findPageTarget({
      port: debugPort,
      timeoutMs: 60_000,
      launched: child,
    });
    page = connectCdp(target.webSocketDebuggerUrl);
    await page.opened;
    if (!FOREGROUND) {
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    }
    throwIfInterrupted();
  } catch (error) {
    await stop();
    throwIfInterrupted();
    throw error;
  }
  return { page, stop, pid: child.pid, port: debugPort };
}

/** Runs `body` against a fresh isolated launch and stops that app afterwards. */
async function withIsolatedApp({ profileRoot, tokenFixture }, body) {
  const app = await launchIsolatedApp({ profileRoot, tokenFixture });
  let result;
  let failure;
  try {
    result = await body(app);
  } catch (error) {
    failure = { error };
  }
  const stopped = await app.stop();
  if (!stopped.exited) {
    const after = failure
      ? `; the check had failed: ${failure.error?.message ?? failure.error}`
      : "";
    throw new Error(`the isolated app did not exit after its check${after}`, {
      cause: failure?.error,
    });
  }
  if (failure) throw failure.error;
  return result;
}

/**
 * Closes the page, waits for the old process to exit, and connects to the
 * restarted process on the same debugging port. A restart is a new process, so
 * the page's DevTools injections are gone until injectMusicFixture runs again.
 */
async function reconnectAfterRestart({
  page: oldPage,
  pid,
  port = DEBUG_PORT,
}) {
  oldPage?.close();
  throwIfInterrupted();
  const exitDeadline = Date.now() + 30_000;
  while (Date.now() < exitDeadline && processAlive(pid)) {
    await sleep(250);
  }
  const exited = !processAlive(pid);
  await sleep(1000);
  const restarted = await findPageTarget({ port, timeoutMs: 30_000 });
  const page = connectCdp(restarted.webSocketDebuggerUrl);
  await page.opened;
  if (!FOREGROUND) {
    await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  }
  return { page, exited };
}

/** Blocks Apple's MusicKit script and injects the fixture for the page's next load. */
async function injectMusicFixture(page) {
  await page.send("Network.enable");
  await blockFixtureUrls(page);
  await page.send("Page.enable");
  const fixtureScript = await page.send(
    "Page.addScriptToEvaluateOnNewDocument",
    {
      source: musicFixtureSource,
    },
  );
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: desktopEventRecorderSource,
  });
  return fixtureScript;
}

/** Records one check. A thrown error fails that check only; the others still run. */
async function hostedTokenCheck(check, name, body) {
  try {
    throwIfInterrupted();
    const outcome = await body();
    throwIfInterrupted();
    check(name, outcome.passed, outcome.detail);
  } catch (error) {
    throwIfInterrupted();
    check(name, false, String(error?.message ?? error));
  }
}

const waitForShell = (page) =>
  waitFor(page, `document.querySelector(".app-shell .player-bar")`, 30_000);

/**
 * Polls across Reconnect's reload: the marker set before the click is gone in
 * the new document, and MusicKit has configured with a token.
 */
async function waitForReconnectedApp(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(250);
    try {
      const ready = await page.evaluate(
        "return typeof window.__ARLET_E2E_RECONNECT__ === 'undefined' && Boolean(window.MusicKit?.getInstance?.());",
      );
      if (ready) return true;
    } catch {
      // The old document is going away; poll the new one.
    }
  }
  return false;
}

// The welcome card's buttons, read from the page (Home, signed out).
const WELCOME_TRY_AGAIN_SHOWN = `[...document.querySelectorAll(".welcome-actions button")].some((node) => node.textContent.trim() === "Try again")`;
const WELCOME_SIGN_IN_ENABLED = `[...document.querySelectorAll(".welcome-actions button")].some((node) => node.textContent.trim() === "Sign in to Apple Music" && !node.disabled)`;
const WELCOME_TRY_AGAIN_CLICK = `const button = [...document.querySelectorAll(".welcome-actions button")].find((node) => node.textContent.trim() === "Try again");
  if (!button) return false;
  window.__ARLET_E2E_RECONNECT__ = 1;
  button.click();
  return true;`;

/* Mandatory-update E2E failure expectations, recorded before implementation:
 * - Signed deny blocks tokens/playback; Escape and ordinary controls cannot resume.
 * - Unsigned, malformed, tampered, wrong-key, or cross-purpose policy cannot block; signed allow permits startup.
 * - A cached deny survives refresh outage; a newer signed allow recovers it.
 * - Gate pauses playback and blocks app, keyboard, Windows media, and queue-start controls.
 * - An update during transport waits cannot start playback or advance tracks; restore stays paused.
 * - Startup denial recovers through Try again after the signed policy relaxes.
 * - Normal updater check stays available; its ready dialog takes over; Quit exits.
 * - Artifacts record cases, request counts, screenshots, and key cleanup without secrets.
 */

/** Exercises signed minimum-policy startup, denial, outage, recovery, and quit. */
async function runMinimumVersionChecks({
  check,
  tokenFixture,
  profileRoot,
  artifactDir,
}) {
  const { tokens } = tokenFixture;
  const appVersion = JSON.parse(
    fs.readFileSync(path.join(root, "package.json"), "utf8"),
  ).version;
  const launch = (body) => withIsolatedApp({ profileRoot, tokenFixture }, body);
  const dialogShown = `Boolean(document.getElementById("update-required-title"))`;
  const fetchesSince = (before) => tokenFixture.minimumRequests - before;
  // The running build's own version on its channel: a floor equal to the build
  // must still leave the token available.
  const AT_BUILD_FLOORS = appVersion.includes("-")
    ? { stable: "0.0.0", beta: appVersion }
    : { stable: appVersion, beta: "0.0.0-beta.1" };
  let issuedAt = Math.floor(Date.now() / 1000) - 60;
  const signedPolicy = (floors, options) =>
    tokenFixture.signMinimumPolicy(
      { issuedAt: ++issuedAt, ...floors },
      options,
    );
  const allowedPolicy = () => signedPolicy(ALLOWED_FLOORS);
  const atBuildPolicy = () => signedPolicy(AT_BUILD_FLOORS);
  const deniedPolicy = () => signedPolicy(DENIED_FLOORS);
  const capture = async (page, name) => {
    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
      path.join(artifactDir, name),
      Buffer.from(shot.data, "base64"),
    );
  };

  try {
    tokenFixture.setMode("valid");
    tokenFixture.setMinimumUnavailable(false);

    const invalidPolicies = [
      ["unsigned legacy text cannot block startup", "99.0.0"],
      [
        "tampered signed policy cannot block startup",
        (() => {
          const policy = signedPolicy(DENIED_FLOORS);
          return { ...policy, stable: "99.0.1", beta: "99.0.0-beta.2" };
        })(),
      ],
      [
        "a wrong-key signed policy cannot block startup",
        signedPolicy(DENIED_FLOORS, { signer: "impostor" }),
      ],
      [
        "a token-purpose signature cannot authorize a minimum policy",
        signedPolicy(DENIED_FLOORS, { purpose: "token" }),
      ],
    ];
    for (const [name, policy] of invalidPolicies) {
      tokenFixture.setMinimumPolicy(policy);
      await hostedTokenCheck(check, name, async () => {
        const before = tokenFixture.minimumRequests;
        return launch(async (app) => {
          const shell = await waitForShell(app.page);
          await sleep(500);
          const shown = await app.page.evaluate(`return ${dialogShown};`);
          const status = await settle(app.page, "min_version_status");
          const result = await settleWithCode(app.page, "get_developer_token");
          const minimumFetches = fetchesSince(before);
          await capture(app.page, `screenshot-minimum-${before}.png`);
          return {
            passed:
              shell &&
              !shown &&
              status.ok &&
              status.value.required === false &&
              result.ok &&
              result.value === tokens.valid &&
              minimumFetches > 0,
            detail: {
              shell,
              blockingDialogShown: shown,
              status: status.ok ? status.value : status.error,
              token: result.ok
                ? { servedFingerprint: tokenFingerprint(result.value) }
                : { code: result.code, error: result.error },
              expectedFingerprint: tokenFingerprint(tokens.valid),
              minimumFetches,
              appVersion,
            },
          };
        });
      });
    }

    tokenFixture.setMinimumPolicy(atBuildPolicy());
    await hostedTokenCheck(
      check,
      "a valid signed policy at or below this build leaves the token available",
      async () =>
        launch(async (app) => {
          const shell = await waitForShell(app.page);
          const status = await settle(app.page, "min_version_status");
          const result = await settleWithCode(app.page, "get_developer_token");
          await sleep(500);
          const shown = await app.page.evaluate(`return ${dialogShown};`);
          return {
            passed:
              shell &&
              status.ok &&
              status.value.required === false &&
              result.ok &&
              result.value === tokens.valid &&
              !shown,
            detail: {
              shell,
              status: status.ok ? status.value : status.error,
              token: result.ok
                ? { servedFingerprint: tokenFingerprint(result.value) }
                : { code: result.code, error: result.error },
              blockingDialogShown: shown,
              appVersion,
            },
          };
        }),
    );

    tokenFixture.setMinimumPolicy(deniedPolicy());
    await hostedTokenCheck(
      check,
      "a valid signed minimum blocks the hosted token and opens a non-dismissible gate",
      async () => {
        const before = tokenFixture.minimumRequests;
        return launch(async (app) => {
          const shell = await waitForShell(app.page);
          const shown = await waitFor(app.page, dialogShown, 30_000);
          const checkVisible = await app.page.evaluate(
            `return [...document.querySelectorAll(".update-modal button")].some((node) => node.textContent.trim() === "Check for updates");`,
          );
          await app.page.send("Input.dispatchKeyEvent", {
            type: "keyDown",
            key: "Escape",
            code: "Escape",
            windowsVirtualKeyCode: 27,
          });
          await app.page.send("Input.dispatchKeyEvent", {
            type: "keyUp",
            key: "Escape",
            code: "Escape",
            windowsVirtualKeyCode: 27,
          });
          await sleep(300);
          const escapeIgnored = await app.page.evaluate(
            `return ${dialogShown};`,
          );
          // The connection returning must not reload under the gate. A reload
          // drops the marker, and tears the context down, which reads as reloaded.
          await app.page.evaluate(
            "window.__ARLET_E2E_ONLINE_MARK__ = 1; window.dispatchEvent(new Event('online')); return true;",
          );
          await sleep(1500);
          let onlineNoReload = false;
          let dialogAfterOnline = false;
          try {
            const afterOnline = await app.page.evaluate(
              `return { mark: window.__ARLET_E2E_ONLINE_MARK__ === 1, dialog: ${dialogShown} };`,
            );
            onlineNoReload = afterOnline.mark === true;
            dialogAfterOnline = afterOnline.dialog === true;
          } catch {
            // The page was torn down by a reload.
          }
          const status = await settle(app.page, "min_version_status");
          const token = await settleWithCode(app.page, "get_developer_token");
          const minimumFetches = fetchesSince(before);
          await capture(app.page, "screenshot-update-required.png");
          return {
            passed:
              shell &&
              shown &&
              checkVisible &&
              escapeIgnored &&
              onlineNoReload &&
              dialogAfterOnline &&
              status.ok &&
              status.value.required === true &&
              !token.ok &&
              token.code === "UPDATE_REQUIRED" &&
              minimumFetches > 0,
            detail: {
              shell,
              dialogShown: shown,
              checkForUpdatesShown: checkVisible,
              escapeIgnored,
              onlineNoReload,
              dialogAfterOnline,
              status: status.ok ? status.value : status.error,
              tokenErrorCode: token.code ?? null,
              tokenError: token.error,
              minimumFetches,
              appVersion,
            },
          };
        });
      },
    );

    await hostedTokenCheck(
      check,
      "an unavailable refresh keeps the newest cached signed deny active",
      async () => {
        const denied = deniedPolicy();
        tokenFixture.setMinimumPolicy(denied);
        return launch(async (app) => {
          const shown = await waitFor(app.page, dialogShown, 30_000);
          const beforeOutage = tokenFixture.minimumRequests;
          tokenFixture.setMinimumUnavailable(true);
          await sleep(1_100);
          const refreshClicked = await clickRequiredUpdateCheck(app.page);
          await sleep(500);
          const stillShown = await app.page.evaluate(`return ${dialogShown};`);
          const status = await settle(app.page, "min_version_status");
          const minimumFetches = fetchesSince(beforeOutage);
          return {
            passed:
              shown &&
              refreshClicked &&
              stillShown &&
              status.ok &&
              status.value.required === true &&
              minimumFetches > 0,
            detail: {
              shown,
              refreshClicked,
              stillShown,
              status: status.ok ? status.value : status.error,
              minimumFetches,
            },
          };
        });
      },
    );
    tokenFixture.setMinimumUnavailable(false);

    tokenFixture.setMinimumPolicy(deniedPolicy());
    await hostedTokenCheck(
      check,
      "a newer signed allow recovers the gate through the normal updater action",
      async () =>
        launch(async (app) => {
          const shown = await waitFor(app.page, dialogShown, 30_000);
          const deniedToken = await settleWithCode(
            app.page,
            "get_developer_token",
          );
          const before = tokenFixture.minimumRequests;
          tokenFixture.setMinimumPolicy(allowedPolicy());
          await sleep(1_100);
          const clickStarted = await clickRequiredUpdateCheck(app.page);
          const recovered = await waitFor(app.page, `!${dialogShown}`, 20_000);
          const status = await settle(app.page, "min_version_status");
          const token = await settleWithCode(app.page, "get_developer_token");
          const minimumFetches = fetchesSince(before);
          const retryShown = await waitFor(
            app.page,
            WELCOME_TRY_AGAIN_SHOWN,
            10_000,
          );
          const retryClicked = retryShown
            ? await app.page.evaluate(WELCOME_TRY_AGAIN_CLICK)
            : false;
          const musicKitRecovered =
            retryClicked && (await waitForReconnectedApp(app.page, 90_000));
          const signInEnabled = musicKitRecovered
            ? await waitFor(app.page, WELCOME_SIGN_IN_ENABLED, 60_000)
            : false;
          return {
            passed:
              shown &&
              !deniedToken.ok &&
              deniedToken.code === "UPDATE_REQUIRED" &&
              clickStarted &&
              recovered &&
              status.ok &&
              status.value.required === false &&
              minimumFetches > 0 &&
              token.ok &&
              token.value === tokens.valid &&
              retryShown &&
              retryClicked &&
              musicKitRecovered &&
              signInEnabled,
            detail: {
              shown,
              startupTokenErrorCode: deniedToken.code ?? null,
              updaterActionStarted: clickStarted,
              recovered,
              minimumFetches,
              status: status.ok ? status.value : status.error,
              token: token.ok
                ? { servedFingerprint: tokenFingerprint(token.value) }
                : { code: token.code, error: token.error },
              retryShown,
              retryClicked,
              musicKitRecovered,
              signInEnabled,
            },
          };
        }),
    );

    tokenFixture.setMinimumPolicy(deniedPolicy());
    await hostedTokenCheck(
      check,
      "Quit Arlet on Update required exits the isolated process",
      async () =>
        launch(async (app) => {
          const shell = await waitForShell(app.page);
          const shown = await waitFor(app.page, dialogShown, 30_000);
          const quitButton = `[...document.querySelectorAll(".update-modal button")].find((node) => node.textContent.trim() === "Quit Arlet")`;
          const quitShown = await app.page.evaluate(
            `return Boolean(${quitButton});`,
          );
          await app.page.evaluate(`${quitButton}?.click(); return true;`);
          const exited = await waitUntil(() => !processAlive(app.pid), 15_000);
          return {
            passed: shell && shown && quitShown && exited,
            detail: { shell, dialogShown: shown, quitShown, exited },
          };
        }),
    );
  } finally {
    tokenFixture.setMinimumUnavailable(false);
    tokenFixture.setMinimumPolicy(allowedPolicy());
    tokenFixture.setMode("valid");
  }

  await hostedTokenCheck(
    check,
    "minimum-policy fixture restores the allowed cached state for token checks",
    async () =>
      launch(async (app) => {
        const shell = await waitForShell(app.page);
        const status = await settle(app.page, "min_version_status");
        const token = await settleWithCode(app.page, "get_developer_token");
        return {
          passed:
            shell &&
            status.ok &&
            status.value.required === false &&
            token.ok &&
            token.value === tokens.valid,
          detail: {
            shell,
            status: status.ok ? status.value : status.error,
            token: token.ok
              ? { servedFingerprint: tokenFingerprint(token.value) }
              : { code: token.code, error: token.error },
          },
        };
      }),
  );
}

/** Pauses an active queue and blocks all app and Windows transport paths. */
async function runMandatoryUpdatePlayback({
  page,
  check,
  tokenFixture,
  artifactDir,
}) {
  let issuedAt = Math.floor(Date.now() / 1000) - 60;
  const makePolicy = (floors) =>
    tokenFixture.signMinimumPolicy({ issuedAt: ++issuedAt, ...floors });

  await page.evaluate(`
    window.__ARLET_E2E_MUSIC__.reset();
    location.hash = "#/album/album-1";
    return true;`);
  const albumReady = await waitFor(
    page,
    `document.querySelectorAll(".library-track-row").length >= 2 && document.querySelector(".library-detail-hero h1")?.textContent === "Fixture Album"`,
    15_000,
  );
  if (!albumReady) {
    check("mandatory-update scenario loads its playback fixture", false);
    return;
  }
  await page.evaluate(`
    const button = [...document.querySelectorAll("button")]
      .find((node) => node.textContent?.trim() === "Play");
    button?.click();
    return Boolean(button);`);
  const playing = await waitFor(
    page,
    `document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause"`,
    10_000,
  );
  check("mandatory-update scenario starts active playback", playing);
  if (!playing) return;

  const beforeGate = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const policyRequestsBefore = tokenFixture.minimumRequests;
  tokenFixture.setMinimumPolicy(makePolicy(DENIED_FLOORS));
  await sleep(1_100);
  await page.evaluate('location.hash = "#/settings"; return true;');
  const updaterButton = `[...document.querySelectorAll(".update-actions button")].find((node) => node.textContent.trim() === "Check now" && !node.disabled && node.getAttribute("aria-disabled") !== "true")`;
  const updaterReady = await waitFor(page, `Boolean(${updaterButton})`, 45_000);
  const refreshStarted = updaterReady
    ? await page.evaluate(`${updaterButton}?.click(); return true;`)
    : false;
  const gateShown = await waitFor(
    page,
    `Boolean(document.getElementById("update-required-title"))`,
    15_000,
  );
  const paused = await waitFor(
    page,
    `document.querySelector(".play-button")?.getAttribute("aria-label") === "Play"`,
    10_000,
  );
  const mediaDisabled = await waitFor(
    page,
    `(() => { const media = window.__ARLET_E2E_TAURI_EVENTS__?.mediaSession?.(); return media?.playEnabled === false && media?.nextEnabled === false && media?.previousEnabled === false; })()`,
    5_000,
  );

  await page.send("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "ArrowRight",
    code: "ArrowRight",
    windowsVirtualKeyCode: 39,
    modifiers: 2,
  });
  await page.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "ArrowRight",
    code: "ArrowRight",
    windowsVirtualKeyCode: 39,
    modifiers: 2,
  });
  const recorderPresent = await page.evaluate(`
    const events = window.__ARLET_E2E_TAURI_EVENTS__;
    return Boolean(events?.emit("windows-media-control", "play")) &&
      Boolean(events.emit("windows-media-control", "next"));`);
  // Programmatic activation tests the controller behind the scrim; the
  // Escape and keyboard route exercise the actual blocking modal.
  const hiddenTransportActivated = await page.evaluate(`
    const play = document.querySelector(".play-button");
    const next = document.querySelector('[aria-label="Next song"]');
    play?.click();
    next?.click();
    return Boolean(play && next);`);
  await sleep(500);
  const afterBlockedControls = await page.evaluate(
    "return window.__ARLET_E2E_MUSIC__.snapshot();",
  );
  const escape = {
    type: "keyDown",
    key: "Escape",
    code: "Escape",
    windowsVirtualKeyCode: 27,
  };
  await page.send("Input.dispatchKeyEvent", escape);
  await page.send("Input.dispatchKeyEvent", { ...escape, type: "keyUp" });
  const stillBlocked = await page.evaluate(
    "return Boolean(document.getElementById('update-required-title'));",
  );
  const blockedTransitions = afterBlockedControls.transitions.slice(
    beforeGate.transitions.length,
  );
  const blocked =
    gateShown &&
    paused &&
    mediaDisabled &&
    recorderPresent &&
    hiddenTransportActivated &&
    stillBlocked &&
    tokenFixture.minimumRequests > policyRequestsBefore &&
    blockedTransitions.every(
      (transition) => transition.type !== "play" && transition.type !== "next",
    );
  await captureMinimumScreenshot(page, artifactDir);
  check(
    "required policy pauses playback and blocks keyboard, app, and Windows media controls",
    refreshStarted && blocked,
    {
      refreshStarted,
      gateShown,
      paused,
      mediaDisabled,
      mediaSession: await page.evaluate(
        "return window.__ARLET_E2E_TAURI_EVENTS__?.mediaSession?.() ?? null;",
      ),
      recorderPresent,
      hiddenTransportActivated,
      stillBlocked,
      minimumPolicyRequests:
        tokenFixture.minimumRequests - policyRequestsBefore,
      transitions: blockedTransitions,
      beforeTransitionCount: beforeGate.transitions.length,
    },
  );

  const recoveryRequestsBefore = tokenFixture.minimumRequests;
  tokenFixture.setMinimumPolicy(makePolicy(ALLOWED_FLOORS));
  await sleep(1_100);
  const recovered = await clickRequiredUpdateCheck(page);
  const gateCleared = await waitFor(
    page,
    `!document.getElementById("update-required-title")`,
    15_000,
  );
  const recoveryPolicyRequests =
    tokenFixture.minimumRequests - recoveryRequestsBefore;
  check(
    "a newer signed policy clears the live listening gate",
    recovered && gateCleared && recoveryPolicyRequests > 0,
    {
      recovered,
      gateCleared,
      policyRequests: recoveryPolicyRequests,
    },
  );

  tokenFixture.setMinimumPolicy(null);
}

async function captureMinimumScreenshot(page, artifactDir) {
  const shot = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(
    path.join(artifactDir, "screenshot-mandatory-update-paused.png"),
    Buffer.from(shot.data, "base64"),
  );
}

/** Stamps each policy later than the one the app cached before it. */
function newerPolicySigner(tokenFixture) {
  let issuedAt = Math.floor(Date.now() / 1000);
  return (floors) =>
    tokenFixture.signMinimumPolicy({ issuedAt: ++issuedAt, ...floors });
}

/** waitFor that keeps polling while the old document is being replaced. */
async function waitAcrossReload(page, expression, timeoutMs, pollMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    throwIfInterrupted();
    try {
      if (await page.evaluate(`return Boolean(${expression});`)) return true;
    } catch {
      // The document is going away; poll the new one.
    }
    await sleep(pollMs);
  }
  return false;
}

// Under the 5 s download timeout, so a start that waited for it cannot pass.
const STALLED_START_LIMIT_MS = 4_500;
// Past a second 5 s download, had one followed the first.
const STALLED_SETTLE_MS = 12_000;

/**
 * Milliseconds from the stalled token request to a configured MusicKit, or
 * null when MusicKit was not configured within STALLED_START_LIMIT_MS of it.
 */
async function musicKitStartAfterStall(page, tokenFixture, index) {
  await waitUntil(() => tokenFixture.stalledTokenTimes.length > index, 30_000);
  const askedAt = tokenFixture.stalledTokenTimes[index];
  if (askedAt === undefined) return null;
  const configured = await waitAcrossReload(
    page,
    "window.MusicKit?.getInstance?.()",
    askedAt + STALLED_START_LIMIT_MS - Date.now(),
    100,
  );
  return configured ? Date.now() - askedAt : null;
}

/** Waits until a second download of the stalled file would have started. */
async function sleepPastStalledDownloads(tokenFixture, index) {
  const askedAt = tokenFixture.stalledTokenTimes[index] ?? Date.now();
  await sleep(Math.max(0, askedAt + STALLED_SETTLE_MS - Date.now()));
}

/**
 * A token host that accepts requests and never answers. Failure modes: a launch
 * with a saved token and policy still waits for the downloads; a floor that
 * arrives after that start raises no gate; the page's call downloads again
 * after the prefetch timed out, doubling the wait.
 */
async function runStalledTokenHostChecks({
  check,
  tokenFixture,
  profileRoot,
  seedCache,
  cachePath,
}) {
  const { tokens, requests, stalledTokenTimes } = tokenFixture;
  const launch = (body) => withIsolatedApp({ profileRoot, tokenFixture }, body);
  const policy = newerPolicySigner(tokenFixture);
  // A launch against an answering host leaves an allowed policy saved.
  const saveAllowedPolicy = async () => {
    tokenFixture.releaseMinimum();
    tokenFixture.setMode("valid");
    tokenFixture.setMinimumPolicy(policy(ALLOWED_FLOORS));
    return launch(async (app) => {
      await waitForShell(app.page);
      const status = await settle(app.page, "min_version_status");
      return status.ok && status.value.required === false;
    });
  };

  try {
    let tokenRequests = null;
    await hostedTokenCheck(
      check,
      "a stalled token host does not hold up MusicKit when a token and policy are saved",
      async () => {
        const saved = await saveAllowedPolicy();
        seedCache(tokenFixture.signFile(tokens.valid));
        tokenFixture.setMode("stalled");
        tokenFixture.holdMinimum();
        const index = stalledTokenTimes.length;
        const before = requests.stalled;
        return launch(async (app) => {
          const startedAfterMs = await musicKitStartAfterStall(
            app.page,
            tokenFixture,
            index,
          );
          const result = await settle(app.page, "get_developer_token");
          await sleepPastStalledDownloads(tokenFixture, index);
          tokenRequests = requests.stalled - before;
          return {
            passed:
              saved &&
              startedAfterMs !== null &&
              result.ok &&
              result.value === tokens.valid,
            detail: {
              policySaved: saved,
              startedAfterMs,
              limitMs: STALLED_START_LIMIT_MS,
              servedSavedToken: result.value === tokens.valid,
              error: result.ok ? undefined : result.error,
            },
          };
        });
      },
    );
    await hostedTokenCheck(
      check,
      "a stalled token host is asked for the token only once in a launch",
      async () => ({
        passed: tokenRequests === 1,
        detail: { tokenRequests },
      }),
    );

    await hostedTokenCheck(
      check,
      "a floor that arrives after a start from the saved token raises the required-update gate",
      async () => {
        seedCache(tokenFixture.signFile(tokens.valid));
        tokenFixture.setMode("stalled");
        tokenFixture.setMinimumPolicy(policy(DENIED_FLOORS));
        tokenFixture.holdMinimum();
        const index = stalledTokenTimes.length;
        let outcome;
        let restored = false;
        try {
          outcome = await launch(async (app) => {
            const startedAfterMs = await musicKitStartAfterStall(
              app.page,
              tokenFixture,
              index,
            );
            // Answered only now, after the app has started without it.
            tokenFixture.releaseMinimum();
            const gateShown = await waitAcrossReload(
              app.page,
              `document.getElementById("update-required-title")`,
              15_000,
            );
            const token = await settleWithCode(app.page, "get_developer_token");
            return { startedAfterMs, gateShown, tokenCode: token.code ?? null };
          });
        } finally {
          restored = await saveAllowedPolicy();
        }
        return {
          passed:
            outcome.startedAfterMs !== null &&
            outcome.gateShown &&
            outcome.tokenCode === "UPDATE_REQUIRED" &&
            restored,
          detail: { ...outcome, allowedPolicyRestored: restored },
        };
      },
    );

    await hostedTokenCheck(
      check,
      "a stalled token host without a saved token fails after a single download",
      async () => {
        fs.rmSync(cachePath, { force: true });
        clearSignedInLibraryMeta();
        tokenFixture.setMode("stalled");
        const index = stalledTokenTimes.length;
        const before = requests.stalled;
        return launch(async (app) => {
          await waitUntil(() => stalledTokenTimes.length > index, 30_000);
          const shown = await waitAcrossReload(
            app.page,
            WELCOME_TRY_AGAIN_SHOWN,
            30_000,
          );
          const answeredAfterMs = shown
            ? Date.now() - stalledTokenTimes[index]
            : null;
          await sleepPastStalledDownloads(tokenFixture, index);
          const tokenRequests = requests.stalled - before;
          return {
            passed:
              answeredAfterMs !== null &&
              answeredAfterMs < 8_000 &&
              tokenRequests === 1,
            detail: { answeredAfterMs, tokenRequests },
          };
        });
      },
    );
  } finally {
    tokenFixture.releaseMinimum();
    tokenFixture.setMode("valid");
    tokenFixture.setMinimumPolicy(policy(ALLOWED_FLOORS));
    seedCache(tokenFixture.signFile(tokens.valid));
  }
}

// The fixture reports a fixed developer token; MusicKit reports the configured
// one, which is what the page compares a newly fetched token with.
const FIXTURE_KEEPS_CONFIGURED_TOKEN = `(() => {
  sessionStorage.setItem("arlet-e2e-loads",
    String(Number(sessionStorage.getItem("arlet-e2e-loads") ?? 0) + 1));
  const musicKit = window.MusicKit;
  if (!window.__ARLET_E2E_MUSIC__ || !musicKit) return;
  const configure = musicKit.configure.bind(musicKit);
  musicKit.configure = (options) => {
    const instance = configure(options);
    instance.developerToken = options.developerToken;
    return instance;
  };
})();`;
const PAGE_LOADS = `Number(sessionStorage.getItem("arlet-e2e-loads"))`;
// The debug target can carry the app's address while the page is still the
// blank one it began as. A reload then keeps that page, which has no storage.
const APP_DOCUMENT = `(location.hostname === "tauri.localhost" || location.protocol === "tauri:") && document.querySelector(".app-shell .player-bar")`;

/** A case that could not be set up fails with where the page was left. */
async function notReady(page, failure) {
  const at = await page
    .evaluate(
      `return { href: location.href, status: document.querySelector(".titlebar-status")?.textContent.trim() ?? null };`,
    )
    .catch((error) => ({ unreadable: String(error?.message ?? error) }));
  return { ready: false, failure, ...at };
}

const FIXTURE_CONNECTED = `window.__ARLET_E2E_MUSIC__ && document.querySelector(".app-shell .player-bar") && document.querySelector(".titlebar-status")?.textContent.includes("Connected")`;

/**
 * Apple answers 401 to the sign-in check while the developer token is still in
 * date. Failure modes: a newer hosted token is not fetched or not applied; the
 * reload repeats; an unchanged token is not blamed on the sign-in; a failed
 * download passes for an unchanged token; the pins are lost.
 */
async function runRefusedTokenChecks({
  check,
  tokenFixture,
  profileRoot,
  seedCache,
  artifactDir,
}) {
  const { tokens, requests } = tokenFixture;

  // Starts signed in on the fixture with the valid token, switches the host to
  // `mode`, and has Apple refuse the next library requests with 401.
  const refuse = (mode) => {
    seedCache(tokenFixture.signFile(tokens.valid));
    tokenFixture.setMode("valid");
    return withIsolatedApp({ profileRoot, tokenFixture }, async ({ page }) => {
      if (!(await waitAcrossReload(page, APP_DOCUMENT, 30_000))) {
        return notReady(page, "the app's own document never loaded");
      }
      await injectMusicFixture(page);
      await page.send("Page.addScriptToEvaluateOnNewDocument", {
        source: FIXTURE_KEEPS_CONFIGURED_TOKEN,
      });
      const connected = await reloadPage(page, FIXTURE_CONNECTED);
      if (!connected) {
        return notReady(page, "the app did not connect on the fixture");
      }
      const pinned = await pinFixturePlaylist(page);
      const loadsBefore = await page.evaluate(`return ${PAGE_LOADS};`);
      tokenFixture.setMode(mode);
      const before = requests[mode];
      await fixtureCall(page, "configure", [{ rejectMeStatus: 401 }]);
      await page.evaluate(
        `document.querySelector(".titlebar-status")?.click(); return true;`,
      );
      await waitAcrossReload(
        page,
        `document.querySelector(".connection-popover")`,
        8_000,
      );
      await page.evaluate(`
        [...document.querySelectorAll(".connection-popover [role=menuitem]")]
          .find((node) => node.textContent.trim() === "Refresh this page")?.click();
        return true;`);
      const refetched = await waitUntil(() => requests[mode] > before, 15_000);
      // Long enough for a reload, or for a second one after it.
      await sleep(8_000);
      const back = await waitAcrossReload(
        page,
        `window.__ARLET_E2E_MUSIC__ && window.MusicKit?.getInstance?.() && document.querySelector(".app-shell .player-bar")`,
        30_000,
      );
      if (!back) {
        return notReady(page, "the app did not come back after the refusal");
      }
      const ui = await page.evaluate(`return {
        loads: ${PAGE_LOADS},
        token: window.MusicKit?.getInstance?.()?.developerToken ?? null,
        sessionNotice: Boolean(document.querySelector(".session-expired-notice")),
        status: document.querySelector(".titlebar-status")?.textContent.trim() ?? null,
      };`);
      const savedPins = await storedPinIds(page);
      const shot = await page.send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(
        path.join(artifactDir, `screenshot-refused-token-${mode}.png`),
        Buffer.from(shot.data, "base64"),
      );
      return {
        ready: pinned && refetched,
        reloads: ui.loads - loadsBefore,
        sessionNotice: ui.sessionNotice,
        status: ui.status,
        tokenFingerprint: ui.token ? tokenFingerprint(ui.token) : null,
        pinKept: Array.isArray(savedPins) && savedPins.includes(FIXTURE_PIN_ID),
      };
    });
  };

  try {
    await hostedTokenCheck(
      check,
      "a 401 while the hosted token cannot be downloaded keeps the sign-in",
      async () => {
        const seen = await refuse("missing");
        return {
          passed:
            seen.ready &&
            seen.reloads === 0 &&
            !seen.sessionNotice &&
            seen.pinKept,
          detail: seen,
        };
      },
    );
    await hostedTokenCheck(
      check,
      "a 401 with a newer hosted token reloads once and keeps the sign-in and pins",
      async () => {
        const seen = await refuse("renewed");
        return {
          passed:
            seen.ready &&
            seen.reloads === 1 &&
            !seen.sessionNotice &&
            seen.tokenFingerprint === tokenFingerprint(tokens.renewed) &&
            seen.pinKept,
          detail: seen,
        };
      },
    );
    await hostedTokenCheck(
      check,
      "a 401 with an unchanged hosted token asks to sign in again without a reload loop",
      async () => {
        const seen = await refuse("valid");
        return {
          passed:
            seen.ready &&
            seen.reloads === 0 &&
            seen.sessionNotice &&
            seen.pinKept,
          detail: seen,
        };
      },
    );
  } finally {
    tokenFixture.setMode("valid");
    seedCache(tokenFixture.signFile(tokens.valid));
  }
}

/**
 * Hosted-token checks (release builds). Each case seeds or removes the cache,
 * then runs in a fresh app; the fixture's request counts show the app really
 * downloaded the file under test. Failure modes they catch:
 * - the app ignores ARLET_E2E_TOKEN_URL or the key, or still serves the
 *   runtime env token (the served token is then not the fixture's);
 * - a file with a bad signature is served, or it is refused but the verified
 *   cache is not served in its place;
 * - an older signed file replaces a newer cache (rollback);
 * - a failed download blanks the app instead of serving the cache;
 * - no cache and an unreachable fixture show no offline banner, or Reconnect
 *   never downloads again once the fixture is back (the retry window stalls);
 * - a signed-out launch with no cache shows no Try again on the welcome card,
 *   shows the offline banner, or Try again never reaches the sign-in button;
 * - a renewed file with a newer iat but an earlier exp loses to the cache
 *   (the app orders files by (iat, exp));
 * - the throwaway signing key or the fixture server outlives the run.
 * The stalled-host and refused-token cases list their failure modes above.
 * Minimum-policy checks below cover signed deny/allow, tampering, offline
 * cache behavior, recovery, and the UPDATE_REQUIRED token error.
 * The served-token checks in run() cover the runtime env token and the origin
 * claim.
 */
async function runHostedTokenChecks({
  check,
  tokenFixture,
  profileRoot,
  artifactDir,
}) {
  const cachePath = path.join(dataDirs().local, HOSTED_TOKEN_CACHE_FILE);
  const { tokens, requests } = tokenFixture;
  const seedCache = (bytes) => {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, bytes);
    return fileSha256(cachePath);
  };
  // The token the cache file holds, or null when it is missing or unreadable.
  const cachedToken = () => {
    try {
      return JSON.parse(fs.readFileSync(cachePath, "utf8")).token ?? null;
    } catch {
      return null;
    }
  };
  const served = (result) => ({
    ok: result.ok,
    servedFingerprint:
      typeof result.value === "string" ? tokenFingerprint(result.value) : null,
    error: result.ok ? undefined : result.error,
  });
  const launch = (body) => withIsolatedApp({ profileRoot, tokenFixture }, body);

  await hostedTokenCheck(
    check,
    "a bad signature is refused and the cached token is served",
    async () => {
      const cacheBefore = seedCache(tokenFixture.signFile(tokens.valid));
      tokenFixture.setMode("badSignature");
      const badBefore = requests.badSignature;
      return launch(async (app) => {
        const shell = await waitForShell(app.page);
        const result = await settle(app.page, "get_developer_token");
        const badRequests = requests.badSignature - badBefore;
        const cacheUnchanged = fileSha256(cachePath) === cacheBefore;
        return {
          passed:
            shell &&
            result.ok &&
            result.value === tokens.valid &&
            badRequests > 0 &&
            cacheUnchanged,
          detail: {
            shell,
            ...served(result),
            badFileRequests: badRequests,
            cacheUnchanged,
            expectedFingerprint: tokenFingerprint(tokens.valid),
          },
        };
      });
    },
  );

  await hostedTokenCheck(
    check,
    "an older signed file does not replace a newer cache",
    async () => {
      const cacheBefore = seedCache(tokenFixture.signFile(tokens.newer));
      tokenFixture.setMode("older");
      const olderBefore = requests.older;
      return launch(async (app) => {
        const shell = await waitForShell(app.page);
        const result = await settle(app.page, "get_developer_token");
        const olderRequests = requests.older - olderBefore;
        const cacheUnchanged = fileSha256(cachePath) === cacheBefore;
        return {
          passed:
            shell &&
            result.ok &&
            result.value === tokens.newer &&
            olderRequests > 0 &&
            cacheUnchanged,
          detail: {
            shell,
            ...served(result),
            olderFileRequests: olderRequests,
            cacheUnchanged,
            expectedFingerprint: tokenFingerprint(tokens.newer),
          },
        };
      });
    },
  );

  await hostedTokenCheck(
    check,
    "a renewed file with a newer iat replaces a cache with a later exp",
    async () => {
      // The cache's exp is later than the served file's, but its iat is older.
      const cacheBefore = seedCache(tokenFixture.signFile(tokens.newer));
      tokenFixture.setMode("renewed");
      const renewedBefore = requests.renewed;
      return launch(async (app) => {
        const shell = await waitForShell(app.page);
        const result = await settle(app.page, "get_developer_token");
        const renewedRequests = requests.renewed - renewedBefore;
        const cacheHoldsRenewed = cachedToken() === tokens.renewed;
        return {
          passed:
            shell &&
            result.ok &&
            result.value === tokens.renewed &&
            renewedRequests > 0 &&
            cacheHoldsRenewed &&
            fileSha256(cachePath) !== cacheBefore,
          detail: {
            shell,
            ...served(result),
            renewedFileRequests: renewedRequests,
            cacheHoldsRenewed,
            expectedFingerprint: tokenFingerprint(tokens.renewed),
          },
        };
      });
    },
  );

  await hostedTokenCheck(
    check,
    "fixture down without a cache shows the offline banner, and Reconnect recovers once the fixture is back",
    async () => {
      fs.rmSync(cachePath, { force: true });
      // No banner without a signed-in cached library (see enterOfflineMode).
      seedSignedInLibraryMeta();
      tokenFixture.setMode("missing");
      const missingBefore = requests.missing;
      return launch(async (app) => {
        const shell = await waitForShell(app.page);
        const banner = await waitFor(
          app.page,
          `document.querySelector(".offline-banner")`,
          60_000,
        );
        // Taken at the end of the banner wait: what the page shows when no
        // banner appears.
        const pageAtBannerWait = banner
          ? null
          : await app.page.evaluate(`return {
              text: document.body.innerText.slice(0, 300),
              musicKit: typeof window.MusicKit,
              hash: location.hash,
            };`);
        const outage = await settle(app.page, "get_developer_token");
        // The failed download opened the retry window. Reconnect is tried
        // only after it has passed, so the retry really downloads.
        await sleep(HOSTED_RETRY_WINDOW_MS + 1_000);
        tokenFixture.setMode("valid");
        const clicked = await app.page.evaluate(`
          const button = document.querySelector(".offline-banner button");
          if (!button) return false;
          window.__ARLET_E2E_RECONNECT__ = 1;
          button.click();
          return true;`);
        const reloaded =
          clicked && (await waitForReconnectedApp(app.page, 90_000));
        const bannerAfter = reloaded
          ? await app.page.evaluate(
              "return Boolean(document.querySelector('.offline-banner'));",
            )
          : null;
        const result = await settle(app.page, "get_developer_token");
        const outageMessage = outage.ok ? "" : String(outage.error ?? "");
        return {
          passed:
            shell &&
            banner &&
            !outage.ok &&
            /could not download/u.test(outageMessage) &&
            clicked &&
            reloaded &&
            bannerAfter === false &&
            result.ok &&
            result.value === tokens.valid,
          detail: {
            shell,
            bannerShown: banner,
            outageMessageIsDownloadError: /could not download/u.test(
              outageMessage,
            ),
            fixtureRequestsWhileDown: requests.missing - missingBefore,
            reconnectClicked: clicked,
            reloaded,
            bannerAfterReconnect: bannerAfter,
            pageAtBannerWait,
            ...served(result),
            expectedFingerprint: tokenFingerprint(tokens.valid),
          },
        };
      });
    },
  );

  await hostedTokenCheck(
    check,
    "signed out with no cache shows Try again on the welcome card, and Try again signs in once the fixture is back",
    async () => {
      fs.rmSync(cachePath, { force: true });
      // Signed out: no signed-in cache, so the welcome card is the only retry.
      clearSignedInLibraryMeta();
      tokenFixture.setMode("missing");
      const missingBefore = requests.missing;
      return launch(async (app) => {
        const shell = await waitForShell(app.page);
        const tryAgain = await waitFor(
          app.page,
          WELCOME_TRY_AGAIN_SHOWN,
          60_000,
        );
        const bannerShown = await app.page.evaluate(
          "return Boolean(document.querySelector('.offline-banner'));",
        );
        const messageShown = await app.page.evaluate(
          "return (document.querySelector('.welcome-card [role=\"status\"]')?.textContent ?? '').trim().length > 0;",
        );
        const outage = await settle(app.page, "get_developer_token");
        // The failed download opened the retry window; Try again is tried
        // only after it has passed, so the reload really downloads.
        await sleep(HOSTED_RETRY_WINDOW_MS + 1_000);
        const fixtureRequestsWhileDown = requests.missing - missingBefore;
        tokenFixture.setMode("valid");
        const clicked = await app.page.evaluate(WELCOME_TRY_AGAIN_CLICK);
        const reloaded =
          clicked && (await waitForReconnectedApp(app.page, 90_000));
        const signInEnabled =
          reloaded &&
          (await waitFor(app.page, WELCOME_SIGN_IN_ENABLED, 60_000));
        const result = await settle(app.page, "get_developer_token");
        return {
          passed:
            shell &&
            tryAgain &&
            messageShown &&
            bannerShown === false &&
            fixtureRequestsWhileDown > 0 &&
            clicked &&
            reloaded &&
            signInEnabled &&
            result.ok &&
            result.value === tokens.valid,
          detail: {
            shell,
            tryAgainShown: tryAgain,
            welcomeMessageShown: messageShown,
            bannerShown,
            outageMessageIsDownloadError: /could not download/u.test(
              outage.ok ? "" : String(outage.error ?? ""),
            ),
            fixtureRequestsWhileDown,
            tryAgainClicked: clicked,
            reloaded,
            signInEnabledAfterRetry: signInEnabled,
            ...served(result),
            expectedFingerprint: tokenFingerprint(tokens.valid),
          },
        };
      });
    },
  );

  // Policy checks use fresh processes after the main app shuts down.
  await runMinimumVersionChecks({
    check,
    tokenFixture,
    profileRoot,
    artifactDir,
  });

  await runStalledTokenHostChecks({
    check,
    tokenFixture,
    profileRoot,
    seedCache,
    cachePath,
  });
  await runRefusedTokenChecks({
    check,
    tokenFixture,
    profileRoot,
    seedCache,
    artifactDir,
  });

  await hostedTokenCheck(
    check,
    "fixture down with a cache serves the cached token",
    async () => {
      const cacheBefore = seedCache(tokenFixture.signFile(tokens.valid));
      await tokenFixture.stop();
      return launch(async (app) => {
        const shell = await waitForShell(app.page);
        const result = await settle(app.page, "get_developer_token");
        const configured = await waitFor(
          app.page,
          "window.MusicKit?.getInstance?.()",
          60_000,
        );
        const cacheUnchanged = fileSha256(cachePath) === cacheBefore;
        return {
          passed:
            shell &&
            result.ok &&
            result.value === tokens.valid &&
            configured &&
            cacheUnchanged,
          detail: {
            shell,
            ...served(result),
            musicKitConfigured: configured,
            cacheUnchanged,
            expectedFingerprint: tokenFingerprint(tokens.valid),
          },
        };
      });
    },
  );
}

/**
 * Sends the main window WM_QUERYENDSESSION, the question Windows asks before a
 * shutdown or sign-out. Nothing is ended: no WM_ENDSESSION follows.
 */
function queryEndSession(pid) {
  const script = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ArletE2eSession {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int maxCount);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
  public static string Query(uint processId) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, lParam) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      if (owner != processId) return true;
      var title = new StringBuilder(64);
      GetWindowText(hwnd, title, title.Capacity);
      if (title.ToString() != "Arlet") return true;
      found = hwnd;
      return false;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) return "0 0 0";
    var watch = System.Diagnostics.Stopwatch.StartNew();
    IntPtr result;
    IntPtr sent = SendMessageTimeout(found, 0x0011, IntPtr.Zero, IntPtr.Zero, 0x0002, 10000, out result);
    return (sent != IntPtr.Zero ? "1 " : "0 ") + result.ToInt64() + " " + watch.ElapsedMilliseconds;
  }
}
"@
[ArletE2eSession]::Query(${pid})`;
  const out = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 30_000 },
  ).stdout.trim();
  const [sent, result, elapsedMs] = out.split(/\s+/u).map(Number);
  return { answered: sent === 1 && result === 1, elapsedMs };
}

/** Leaves the page's `quit_ready` unanswered, so native waits its full time. */
const HOLD_QUIT_READY = `
  const real = (window.__ARLET_E2E_QUIT_FETCH__ ??= window.fetch);
  window.fetch = (input, init) =>
    String(input?.url ?? input).endsWith("/quit_ready")
      ? new Promise(() => undefined)
      : real.call(window, input, init);
  return true;`;
const RELEASE_QUIT_READY = `
  if (window.__ARLET_E2E_QUIT_FETCH__) window.fetch = window.__ARLET_E2E_QUIT_FETCH__;
  delete window.__ARLET_E2E_QUIT_FETCH__;
  return true;`;

/** Starts a second Arlet on the profile and waits for it to hand over. */
async function launchSecondInstance({ profileRoot, tokenFixture }) {
  throwIfInterrupted();
  // The first instance owns the debug port; the handoff must not ask for it.
  const second = spawn(EXE, [], {
    env: appLaunchEnv({
      profileRoot,
      tokenFixture,
      webview2Args: buildWebView2Args(...BACKGROUND_SWITCHES),
    }),
    stdio: "ignore",
    windowsHide: true,
  });
  if (second.pid) ownedAppPids.add(second.pid);
  const forget = () => {
    if (second.pid) ownedAppPids.delete(second.pid);
  };
  second.once("exit", forget);
  second.once("error", forget);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), 20_000);
    second.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
    second.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

const APPROVED_KEY = `HKCU\\${E2E_RUN_KEY}\\StartupApproved`;

/** The Arlet value under a test-only key, or null when it is absent. */
function readTestRegistryValue(key) {
  const out = spawnSync("reg", ["query", key, "/v", "Arlet"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5000,
  });
  return out.status === 0 ? out.stdout : null;
}

/** Ends this run's WebView2 browser process, which forces an app restart. */
function killWebViewBrowser(profileRoot) {
  const script = `$found = Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($env:ARLET_E2E_DATA_ROOT, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -notmatch '--type=' }; $found | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }; @($found).Count`;
  const out = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
      env: { ...process.env, ARLET_E2E_DATA_ROOT: profileRoot },
    },
  );
  return Number(out.stdout.trim());
}

/**
 * Relaunch, startup and recovery cases, each on a fresh isolated app. Failure
 * modes:
 * - Windows has the startup entry turned off, but Settings shows it on; an
 *   unrelated save turns it back on; the switch cannot turn it on again.
 * - A second launch while Arlet quits hands over to the closing process, so
 *   nothing is left running.
 * - The fourth renderer crash in a minute leaves a dead page.
 * - A crash restart after a sign-in launch shows the window that was hidden.
 * - A reset after a sign-in launch restarts hidden.
 */
async function runRelaunchChecks({ check, tokenFixture, profileRoot }) {
  tokenFixture.setMode("valid");
  const settingsPath = path.join(dataDirs().data, "settings.json");
  const writeSettings = (patch) => {
    fs.rmSync(`${settingsPath}.bak`, { force: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({ ...DEFAULT_SETTINGS_FOR_E2E, ...patch }),
    );
  };
  const savedLaunch = () => {
    try {
      return JSON.parse(fs.readFileSync(settingsPath, "utf8")).launchAtStartup;
    } catch {
      return null;
    }
  };
  const launchToggle = `[...document.querySelectorAll("label.settings-toggle-field")].find((label) => label.textContent.includes("Launch Arlet when Windows starts"))?.querySelector('input[type="checkbox"]')`;

  // The value Task Manager writes when a startup entry is turned off.
  spawnSync(
    "reg",
    [
      "add",
      APPROVED_KEY,
      "/v",
      "Arlet",
      "/t",
      "REG_BINARY",
      "/d",
      "030000000000000000000000",
      "/f",
    ],
    { windowsHide: true, timeout: 5000 },
  );
  writeSettings({ launchAtStartup: true });
  let app = await launchIsolatedApp({ profileRoot, tokenFixture });
  try {
    await waitForShell(app.page);
    const loaded = await settle(app.page, "load_settings");
    const shownByLoad = loaded.ok
      ? JSON.parse(loaded.value).launchAtStartup
      : null;
    await app.page.evaluate('location.hash = "#/settings"; return true;');
    const toggleShown = await waitFor(app.page, launchToggle, 10_000);
    const uncheckedInUi = await app.page.evaluate(
      `return ${launchToggle}?.checked === false;`,
    );
    check(
      "Settings shows launch at startup off while Windows has it turned off",
      shownByLoad === false && toggleShown && uncheckedInUi,
      { shownByLoad, toggleShown, uncheckedInUi },
    );

    const saved = await settle(app.page, "save_settings", {
      json: JSON.stringify({
        ...DEFAULT_SETTINGS_FOR_E2E,
        theme: "light",
        launchAtStartup: false,
      }),
    });
    const afterSave = readTestRegistryValue(APPROVED_KEY);
    check(
      "an unrelated save leaves the Windows startup choice alone",
      saved.ok && /030000000000000000000000/u.test(afterSave ?? ""),
      { saved: saved.ok, value: afterSave, stored: savedLaunch() },
    );

    await app.page.evaluate(`${launchToggle}?.click(); return true;`);
    const enabled = await waitUntil(
      () =>
        savedLaunch() === true &&
        readTestRegistryValue(APPROVED_KEY) === null &&
        readTestRegistryValue(`HKCU\\${E2E_RUN_KEY}`) !== null,
      10_000,
    );
    check(
      "turning launch at startup on in Arlet clears the Windows off choice",
      enabled,
      {
        stored: savedLaunch(),
        approved: readTestRegistryValue(APPROVED_KEY),
        run: readTestRegistryValue(`HKCU\\${E2E_RUN_KEY}`),
      },
    );
    await app.page.evaluate(`${launchToggle}?.click(); return true;`);
    await waitUntil(
      () =>
        savedLaunch() === false &&
        readTestRegistryValue(`HKCU\\${E2E_RUN_KEY}`) === null,
      10_000,
    );

    // A second launch while the quit still waits for the page.
    const quittingPid = app.pid;
    await app.page.evaluate(HOLD_QUIT_READY);
    void settle(app.page, "quit_app").catch(() => undefined);
    await sleep(100);
    const handedOver = await launchSecondInstance({
      profileRoot,
      tokenFixture,
    });
    const reopened = await reconnectAfterRestart({
      page: app.page,
      pid: quittingPid,
      port: app.port,
    });
    app.page = reopened.page;
    const reopenedShell = await waitForShell(app.page);
    let pid = runningArletPid();
    check(
      "a second launch during quit leaves Arlet running and visible",
      handedOver &&
        reopened.exited &&
        reopenedShell &&
        pid !== undefined &&
        pid !== quittingPid &&
        visibleArletWindows(pid) === 1,
      { handedOver, exited: reopened.exited, reopenedShell, quittingPid, pid },
    );

    // Three crashes reload the page; the fourth restarts the app.
    let reloads = 0;
    for (let crash = 0; crash < 3; crash += 1) {
      void app.page.send("Page.crash").catch(() => undefined);
      app.page.close();
      await sleep(3000);
      const target = await findPageTarget({
        port: app.port,
        timeoutMs: 30_000,
      });
      app.page = connectCdp(target.webSocketDebuggerUrl);
      await app.page.opened;
      if (await waitForShell(app.page)) reloads += 1;
    }
    const beforeFourth = runningArletPid();
    void app.page.send("Page.crash").catch(() => undefined);
    const restarted = await reconnectAfterRestart({
      page: app.page,
      pid: beforeFourth,
      port: app.port,
    });
    app.page = restarted.page;
    const restartedShell = await waitForShell(app.page);
    pid = runningArletPid();
    check(
      "a fourth renderer crash in a minute restarts Arlet",
      reloads === 3 &&
        restarted.exited &&
        restartedShell &&
        pid !== undefined &&
        pid !== beforeFourth,
      { reloads, exited: restarted.exited, restartedShell, beforeFourth, pid },
    );
  } finally {
    await app.stop();
  }

  // Two sign-in launches: a restart drops `--autostart`, so the reset has to
  // start from a process that still has it.
  const signIn = async () => {
    writeSettings({ trayIcon: true });
    const launched = await launchIsolatedApp({
      profileRoot,
      tokenFixture,
      args: ["--autostart"],
    });
    await waitForShell(launched.page);
    await sleep(500);
    return launched;
  };

  app = await signIn();
  try {
    const hiddenAtSignIn = visibleArletWindows(app.pid) === 0;
    const killed = killWebViewBrowser(profileRoot);
    const recovered = await reconnectAfterRestart({
      page: app.page,
      pid: app.pid,
      port: app.port,
    });
    app.page = recovered.page;
    const recoveredShell = await waitForShell(app.page);
    await sleep(500);
    const recoveredPid = runningArletPid();
    check(
      "a WebView2 crash restart keeps a window in the tray hidden",
      hiddenAtSignIn &&
        killed > 0 &&
        recovered.exited &&
        recoveredShell &&
        recoveredPid !== undefined &&
        visibleArletWindows(recoveredPid) === 0,
      {
        hiddenAtSignIn,
        killed,
        exited: recovered.exited,
        recoveredShell,
        recoveredPid,
      },
    );
  } finally {
    await app.stop();
  }

  app = await signIn();
  try {
    const hiddenAtSignIn = visibleArletWindows(app.pid) === 0;
    void settle(app.page, "reset_settings").catch(() => undefined);
    const reset = await reconnectAfterRestart({
      page: app.page,
      pid: app.pid,
      port: app.port,
    });
    app.page = reset.page;
    const resetShell = await waitForShell(app.page);
    await sleep(500);
    const resetPid = runningArletPid();
    check(
      "a settings reset after a sign-in launch restarts with the window shown",
      hiddenAtSignIn &&
        reset.exited &&
        resetShell &&
        resetPid !== undefined &&
        visibleArletWindows(resetPid) === 1,
      { hiddenAtSignIn, exited: reset.exited, resetShell, resetPid },
    );
  } finally {
    await app.stop();
  }

  await runWindowRelaunchChecks({
    check,
    launch: () => launchIsolatedApp({ profileRoot, tokenFixture }),
    waitForShell,
    secondLaunch: () => launchSecondInstance({ profileRoot, tokenFixture }),
    processAlive,
    dataDir: dataDirs().data,
    defaultSettings: DEFAULT_SETTINGS_FOR_E2E,
  });

  try {
    // Not whatever the window checks left in these two files.
    writeSettings({});
    fs.rmSync(path.join(dataDirs().data, "window-state.json"), { force: true });
    tokenFixture.setMode("valid");
    await runDamagedCache({
      check,
      databasePath: path.join(dataDirs().local, "arlet-library.db"),
      launch: (body) =>
        withIsolatedApp({ profileRoot, tokenFixture }, async ({ page }) => {
          if (!(await waitAcrossReload(page, APP_DOCUMENT, 30_000))) {
            throw new Error("the app's own document never loaded");
          }
          await injectMusicFixture(page);
          if (!(await reloadPage(page, FIXTURE_CONNECTED))) {
            throw new Error("the app did not connect on the fixture");
          }
          return body(page);
        }),
    });
  } catch (error) {
    throwIfInterrupted();
    check(
      "the damaged library database check completes",
      false,
      String(error?.message ?? error),
    );
  }
  await runPlaylistSaveQuitChecks({ check, tokenFixture, profileRoot });
}

/** Quitting waits for a held playlist save, and a cut-off save is reported next start. */
async function runPlaylistSaveQuitChecks({ check, tokenFixture, profileRoot }) {
  const launchWithFixture = (body) =>
    withIsolatedApp({ profileRoot, tokenFixture }, async ({ page, pid }) => {
      if (!(await waitAcrossReload(page, APP_DOCUMENT, 30_000))) {
        throw new Error("the app's own document never loaded");
      }
      await injectMusicFixture(page);
      if (!(await reloadPage(page, FIXTURE_CONNECTED))) {
        throw new Error("the app did not connect on the fixture");
      }
      return body({ page, pid });
    });
  const startHeldSave = async (page, name) => {
    // A parked restore ignores the fixture until something plays through the app.
    await leaveNoParkedQueue(page);
    await fixtureCall(page, "reset");
    await fixtureCall(page, "configure", [{ holdPlaylistAdd: true }]);
    await fixtureCall(page, "seedQueue", [300]);
    const toolbar =
      (await openQueueDrawer(page)) &&
      (await waitFor(
        page,
        `document.querySelector(".queue-drawer[data-state='open'] .queue-toolbar")`,
        8000,
      ));
    const seeded = await waitFor(
      page,
      `document.querySelector(".queue-drawer[data-state='open'] .queue-row")?.getAttribute("aria-label")?.includes("bulk-0 by Fixture Artist")`,
      8000,
    );
    await page.evaluate(`
      [...document.querySelectorAll(".queue-row")]
        .find((node) => node.getAttribute("aria-label")?.includes("bulk-0 by Fixture Artist"))?.click();
      return true;`);
    const playing = await waitFor(
      page,
      `document.querySelector(".play-button")?.getAttribute("aria-label") === "Pause" &&
        document.querySelector(".player-bar .player-track-copy strong")?.textContent === "bulk-0"`,
      10_000,
    );
    await page.evaluate(`
      [...document.querySelectorAll(".queue-toolbar button")]
        .find((node) => node.textContent.trim() === "Save as playlist")?.click();
      return true;`);
    const offered = await waitFor(
      page,
      `document.querySelector(".playlist-dialog")?.textContent.includes("300 selected songs")`,
      10_000,
    );
    const typed = await page.evaluate(`
      const field = document.querySelector(".playlist-dialog-form input[type='text']");
      if (!field) return false;
      field.focus();
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set;
      setter.call(field, ${JSON.stringify(name)});
      field.dispatchEvent(new Event("input", { bubbles: true }));
      return true;`);
    const submitted = await page.evaluate(`
      const form = document.querySelector(".playlist-dialog-form");
      if (!form) return false;
      form.requestSubmit();
      return true;`);
    const held = await waitFor(
      page,
      `window.__ARLET_E2E_MUSIC__.snapshot().playlistAddHeld === 1`,
      10_000,
    );
    return { toolbar, seeded, playing, offered, typed, submitted, held };
  };

  try {
    const kept = await launchWithFixture(async ({ page, pid }) => {
      try {
        const started = await startHeldSave(page, "Quit While Saving");
        if (!started.held) return { ...started };
        await page.evaluate(`
          const native = window.fetch;
          window.__ARLET_E2E_QUIT_FETCH__ = native;
          window.fetch = (input, init) => {
            let command = "";
            try {
              const url = new URL(String(input?.url ?? input));
              if (url.hostname === "ipc.localhost") command = decodeURIComponent(url.pathname.slice(1));
            } catch {}
            if (command === "quit_ready") {
              window.__ARLET_E2E_QUIT_SNAPSHOT__ = window.__ARLET_E2E_MUSIC__.snapshot();
              return new Promise((resolve) => setTimeout(() => resolve(native.call(window, input, init)), 2000));
            }
            return native.call(window, input, init);
          };
          return true;`);
        void settle(page, "quit_app").catch(() => undefined);
        const paused = await waitFor(
          page,
          `document.querySelector(".play-button")?.getAttribute("aria-label") === "Play"`,
          5000,
        );
        await sleep(2200);
        const heldStill = await page.evaluate(
          `return window.__ARLET_E2E_MUSIC__.snapshot().playlistAddHeld;`,
        );
        await fixtureCall(page, "configure", [{ holdPlaylistAdd: false }]);
        const released = await fixtureCall(page, "releasePlaylistAdd");
        const savedAll = await waitFor(
          page,
          `window.__ARLET_E2E_QUIT_SNAPSHOT__?.playlistMutations.created[0]?.trackIds?.length === 300 && window.__ARLET_E2E_QUIT_SNAPSHOT__.playlistMutations.adds.length === 2`,
          8000,
        );
        const exited = await waitUntil(() => !processAlive(pid), 15_000);
        return {
          ...started,
          paused,
          heldStill,
          released,
          savedAll,
          exited,
        };
      } catch (error) {
        return { error: String(error?.message ?? error) };
      }
    });
    check(
      "quitting waits for a held playlist save, pauses playback and sends every batch",
      Boolean(kept?.toolbar) &&
        kept.playing &&
        kept.held &&
        kept.paused &&
        kept.heldStill === 1 &&
        kept.released >= 1 &&
        kept.savedAll &&
        kept.exited,
      kept,
    );
  } catch (error) {
    throwIfInterrupted();
    check(
      "quitting waits for a held playlist save, pauses playback and sends every batch",
      false,
      String(error?.message ?? error),
    );
  }

  try {
    const limited = await launchWithFixture(async ({ page, pid }) => {
      try {
        const started = await startHeldSave(page, "Cut Off Save");
        const askedAt = Date.now();
        void settle(page, "quit_app").catch(() => undefined);
        const exited = await waitUntil(() => !processAlive(pid), 18_000);
        return { ...started, exited, elapsedMs: Date.now() - askedAt };
      } catch (error) {
        return { error: String(error?.message ?? error) };
      }
    });
    check(
      "a playlist save still held at the quit limit exits after ten seconds",
      Boolean(limited?.held) &&
        limited.exited &&
        limited.elapsedMs >= 8000 &&
        limited.elapsedMs <= 16000,
      limited,
    );
  } catch (error) {
    throwIfInterrupted();
    check(
      "a playlist save still held at the quit limit exits after ten seconds",
      false,
      String(error?.message ?? error),
    );
  }

  try {
    const noticed = await withIsolatedApp(
      { profileRoot, tokenFixture },
      async ({ page }) => {
        const shell = await waitAcrossReload(page, APP_DOCUMENT, 30_000);
        const toast = await waitFor(
          page,
          `[...document.querySelectorAll(".action-toast-message")].some((node) => node.textContent.includes("Arlet closed before a playlist save finished."))`,
          10_000,
        );
        return { shell, toast };
      },
    );
    check(
      "a save cut off at the quit limit shows a notice at the next start",
      Boolean(noticed?.shell) && noticed.toast,
      noticed,
    );
  } catch (error) {
    throwIfInterrupted();
    check(
      "a save cut off at the quit limit shows a notice at the next start",
      false,
      String(error?.message ?? error),
    );
  }

  try {
    const cancelled = await launchWithFixture(async ({ page, pid }) => {
      try {
        const started = await startHeldSave(page, "Cancelled Shutdown Save");
        const answer = queryEndSession(pid);
        await fixtureCall(page, "configure", [{ holdPlaylistAdd: false }]);
        await fixtureCall(page, "releasePlaylistAdd");
        const savedAll = await waitFor(
          page,
          `window.__ARLET_E2E_MUSIC__.snapshot().playlistMutations.created[0]?.trackIds?.length === 300`,
          8000,
        );
        await sleep(500);
        const notice = await settle(page, "take_playlist_save_notice");
        return {
          ...started,
          answered: answer.answered,
          elapsedMs: answer.elapsedMs,
          savedAll,
          noticeOk: notice.ok,
          noticeValue: notice.value,
          alive: processAlive(pid),
        };
      } catch (error) {
        return { error: String(error?.message ?? error) };
      }
    });
    check(
      "a cancelled Windows shutdown clears its playlist save notice when the save finishes",
      Boolean(cancelled?.held) &&
        cancelled.answered &&
        cancelled.savedAll &&
        cancelled.noticeOk &&
        cancelled.noticeValue === false &&
        cancelled.alive,
      cancelled,
    );
  } catch (error) {
    throwIfInterrupted();
    check(
      "a cancelled Windows shutdown clears its playlist save notice when the save finishes",
      false,
      String(error?.message ?? error),
    );
  }
}

async function run() {
  processVerificationFailed = false;
  const realToken = process.argv.includes("--real-token");
  const realTokenValue = realToken
    ? String(process.env.MUSICKIT_DEVELOPER_TOKEN ?? "").trim()
    : "";
  const tokenMode = realToken ? "real" : "synthetic";
  const stamp = new Date().toISOString().replace(/[:.]/gu, "-");
  const artifactDir = path.join(root, "e2e-artifacts", stamp);
  const checks = [];
  let selectedScenarios = [];
  const completedScenarios = [];
  // Requests no fixture route answered, with where each was first seen.
  const unhandledRequests = new Map();
  const noteUnhandled = (requests, where) => {
    for (const request of requests ?? []) {
      if (!unhandledRequests.has(request)) {
        unhandledRequests.set(request, where);
      }
    }
  };
  let fullSuite = false;
  let scenarioSelectionError = null;
  let launchChecks = false;
  const runStartedAt = Date.now();
  // Milliseconds per phase and scenario, in the order they ran.
  const scenarioDurations = {};
  let phaseStartedAt;
  const endPhase = (phase) => {
    scenarioDurations[phase] = Date.now() - phaseStartedAt;
    phaseStartedAt = Date.now();
  };
  const check = (name, passed, detail, mark) => {
    // A scenario that left something unrun gives the reason in its detail.
    const skipped =
      mark?.skipped === true || typeof detail?.skipped === "string";
    checks.push({
      name,
      passed: Boolean(passed),
      detail,
      ...mark,
      ...(skipped && { skipped: true }),
      atMs: Date.now() - runStartedAt,
    });
    const result = !passed ? "FAIL" : skipped ? "SKIP" : "PASS";
    console.log(`[e2e-app] ${result} ${name}`);
    // test:all shows only an output tail, so the reason must be printed too.
    if (!passed && detail !== undefined) {
      const text = typeof detail === "string" ? detail : JSON.stringify(detail);
      console.log(`[e2e-app]   ${String(text).slice(0, 600)}`);
    }
  };
  let profile;
  let child;
  let page;
  let foreground;
  let releaseDisplay;
  let staleFolders;
  let runKeyMayExist = false;
  let musicRuntimeCapabilities;
  let buildProof;
  let hostedTokenFixture;
  let hostedTokenCleanup = null;
  let childSpawnError;
  let startupArguments = [];
  let webviewBrowserArguments = "";
  interrupted = false;
  let webviewDiagnostics;
  let appProcessRecord;
  let childOutput = { stdout: "", stderr: "" };
  let startedAt = new Date().toISOString();
  const onInterrupt = () => {
    if (interrupted) {
      console.error("[e2e-app] Still cleaning up; please wait.");
      return;
    }
    interrupted = true;
    console.error("[e2e-app] Interrupted; stopping this isolated E2E process.");
    try {
      page?.close();
    } catch {
      // The transport cleanup is retried in finally.
    }
    try {
      const stopped = killOwnedArlet();
      if (stopped.failures.length) {
        console.error(
          `[e2e-app] Process cleanup pending: ${JSON.stringify(stopped)}`,
        );
      }
    } catch (error) {
      console.error(`[e2e-app] Process cleanup failed: ${error.message}`);
    }
  };
  // Stays on through cleanup: a second press must not end it half way.
  process.on("SIGINT", onInterrupt);
  process.on("SIGBREAK", onInterrupt);
  try {
    fs.mkdirSync(artifactDir, { recursive: true });
    const scenarioSelection = selectScenarios(process.argv.slice(2));
    selectedScenarios = scenarioSelection.selectedScenarios;
    fullSuite = scenarioSelection.fullSuite;
    scenarioSelectionError = scenarioSelection.error;
    check("scenario selection is valid", !scenarioSelectionError, {
      selectedScenarios,
      fullSuite,
      error: scenarioSelectionError,
    });
    if (scenarioSelectionError) fail(scenarioSelectionError);
    if (process.platform !== "win32") fail("Windows only");
    // Windows OpenSSH sessions are elevated and have no interactive desktop;
    // WebView2 fails there with "Invalid window handle" after a long wait.
    if (isSshSession()) {
      fail(
        "cannot run in an SSH session (WebView2 has no desktop there); run it from a terminal at the machine's desktop",
      );
    }
    if (realToken && !realTokenValue) {
      fail("--real-token needs MUSICKIT_DEVELOPER_TOKEN (run via dotenv)");
    }
    launchChecks = fullSuite || process.argv.includes("--launch-checks");
    // A locked desktop has no clipboard, which a full run cannot pass without.
    if (sessionLocked()) {
      if (fullSuite) {
        fail(
          "the PC is locked; unlock it, then start the full run again and leave it unlocked",
        );
      }
      console.warn(
        "[e2e-app] warning: the PC is locked, so clipboard checks cannot work",
      );
    }
    releaseDisplay = keepDisplayAwake();
    const skipBuild = process.argv.includes("--skip-build");
    if (!skipBuild) build();
    throwIfInterrupted();
    buildProof = verifyE2eBuildProof();
    // The report's run interval covers scenarios; the separately recorded
    // build proof must precede it to qualify for release publication.
    startedAt = new Date().toISOString();
    // Serves the token files every launch of this run downloads. Closed in
    // the finally block, on every path.
    hostedTokenFixture = await startHostedTokenFixture({
      realToken: realTokenValue,
    });

    const running = spawnSync("tasklist", ["/FI", "IMAGENAME eq arlet.exe"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (running.error || running.status !== 0) {
      fail(
        `could not verify Arlet process state: ${running.error?.message ?? running.status}`,
      );
    }
    if (/arlet\.exe/iu.test(running.stdout ?? "")) {
      fail("close every running Arlet instance first (single-instance app)");
    }
    // Only now, with no Arlet running, is an old test folder surely unused.
    staleFolders = removeStaleE2eFolders();
    if (staleFolders.removed.length || staleFolders.failed.length) {
      console.log(
        `[e2e-app] old test folders: ${JSON.stringify(staleFolders)}`,
      );
    }

    DEBUG_PORT = await allocateDebugPort();
    runKeyMayExist = true;
    clearE2eRunKey();
    profile = await withE2eProfileSetup(
      { runId: crypto.randomUUID() },
      async (created) => {
        profile = created;
        e2eProfileRoot = created.root;
        e2eProfileOwnership = {
          runId: created.runId,
          ownerToken: created.ownerToken,
        };
        for (const directory of Object.values(dataDirs()).slice(1)) {
          fs.mkdirSync(directory, { recursive: true });
        }
        seedCorruptSettings();
        seedLegacyCache();
        fs.writeFileSync(
          path.join(dataDirs().data, "window-state.json"),
          JSON.stringify(SEEDED_WINDOW_STATE),
        );
      },
    );
    foreground = FOREGROUND ? undefined : startForegroundMonitor();
    phaseStartedAt = Date.now();
    startupArguments = [
      `--remote-debugging-port=${DEBUG_PORT}`,
      "--remote-debugging-address=127.0.0.1",
      ...BACKGROUND_SWITCHES,
    ];
    webviewBrowserArguments = buildWebView2Args(...startupArguments);
    child = spawn(EXE, [], {
      env: appLaunchEnv({
        profileRoot: profile.root,
        tokenFixture: hostedTokenFixture,
        webview2Args: webviewBrowserArguments,
      }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    if (child.pid) ownedAppPids.add(child.pid);
    captureChildOutput(child, childOutput, (error) => {
      childSpawnError = error;
    });
    const target = await findPageTarget({
      port: DEBUG_PORT,
      timeoutMs: 60_000,
      launched: child,
    });
    page = connectCdp(target.webSocketDebuggerUrl);
    await page.opened;
    appProcessRecord = readAppProcessRecord();
    if (!FOREGROUND) {
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    }

    // 2. Shell renders.
    let shell = false;
    for (let attempt = 0; attempt < 80 && !shell; attempt += 1) {
      shell = await page.evaluate(
        "return Boolean(document.querySelector('.app-shell .player-bar'));",
      );
      if (!shell) await sleep(250);
    }
    check("shell renders", shell);
    // Not clicked: that would open the tester's browser. The URL is fixed in
    // Rust (commands::SUPPORT_URL) and the command takes no input.
    const support = await page.evaluate(
      `return Boolean(document.querySelector(".sidebar-footer .sidebar-support")?.textContent.includes("Support me"));`,
    );
    check("sidebar shows the Support me link", support);

    // Failure modes: the saved geometry is ignored, or applied after the
    // window is shown (visible jump). The window starts hidden, so reading
    // it after "shell renders" sees only the final geometry.
    const restoredGeometry = nativeWindowGeometry();
    check(
      "window opens at the saved size and position",
      near(restoredGeometry.x, SEEDED_WINDOW_STATE.x) &&
        near(restoredGeometry.y, SEEDED_WINDOW_STATE.y) &&
        near(restoredGeometry.width, SEEDED_WINDOW_STATE.width) &&
        near(restoredGeometry.height, SEEDED_WINDOW_STATE.height),
      { saved: SEEDED_WINDOW_STATE, actual: restoredGeometry },
    );

    // MusicKit sign-in and storage are keyed to the release origin.
    const origin = await page.evaluate("return location.origin;");
    check(`app origin is ${RELEASE_ORIGIN}`, origin === RELEASE_ORIGIN, {
      origin,
    });
    // Generous: a slow CDN must not read as Apple removing MusicKit.
    musicRuntimeCapabilities = await page.evaluate(`
      const numericEntries = (value) => value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === "number"))
        : {};
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        try {
          const music = window.MusicKit?.getInstance?.();
          if (music) return {
            loaded: true,
            playerIndexSelection: typeof music.player?.changeToMediaAtIndex === "function",
            instanceIndexSelection: typeof music.changeToMediaAtIndex === "function",
            queueRemove: typeof music.queue?.remove === "function",
            queueSplice: typeof music.queue?.splice === "function",
            queueAppend: typeof music.queue?.append === "function",
            queuePrepend: typeof music.queue?.prepend === "function",
            autoplayEnabled: "autoplayEnabled" in music,
            // Numbers only, so reverse-mapping keys do not count as values.
            liveEnums: {
              repeat: numericEntries(window.MusicKit?.PlayerRepeatMode),
              shuffle: numericEntries(window.MusicKit?.PlayerShuffleMode),
              bitrate: numericEntries(window.MusicKit?.PlaybackBitrate),
              states: numericEntries(window.MusicKit?.PlaybackStates),
            },
            // Everything Arlet calls without a fallback. MusicKit loads from
            // Apple's CDN unversioned, so this is the early warning when
            // Apple changes it; see .github/workflows/musickit-canary.yml.
            missingRequired: [
              ...[
                "setQueue", "play", "pause", "stop", "seekToTime",
                "skipToNextItem", "skipToPreviousItem", "authorize",
                "unauthorize", "addEventListener", "removeEventListener",
                "playNext", "playLater",
              ].filter((name) => typeof music[name] !== "function"),
              ...(typeof music.api?.music === "function" ? [] : ["api.music"]),
              ...["playbackState", "storefrontId", "isAuthorized", "volume"]
                .filter((name) => !(name in music)),
              ...[
                "playbackStateDidChange", "nowPlayingItemDidChange",
                "playbackTimeDidChange", "queueItemsDidChange",
                "mediaPlaybackError",
              ].filter((name) => typeof window.MusicKit?.Events?.[name] !== "string")
                .map((name) => "Events." + name),
              ...(window.MusicKit?.PlaybackStates?.playing === undefined
                ? ["PlaybackStates.playing"]
                : []),
            ],
            // Optional: Arlet detects these and falls back when absent.
            missingOptional: [
              ...(typeof music.queue?.splice === "function" ? [] : ["queue.splice"]),
              ...["queuePositionDidChange", "shuffleModeDidChange", "repeatModeDidChange",
                "autoplayEnabledDidChange", "playbackBitrateDidChange", "storefrontIdentifierDidChange"]
                .filter((name) => typeof window.MusicKit?.Events?.[name] !== "string")
                .map((name) => "Events." + name),
              ...("shuffleMode" in music ? [] : ["shuffleMode"]),
              ...("repeatMode" in music ? [] : ["repeatMode"]),
              ...("bitrate" in music ? [] : ["bitrate"]),
              ...(typeof music.hasMusicSubscription === "function" ? [] : ["hasMusicSubscription"]),
              ...("subscribeURL" in music ? [] : ["subscribeURL"]),
              ...(music.queue && "autoplayItems" in music.queue ? [] : ["queue.autoplayItems"]),
            ],
          };
        } catch { /* MusicKit can load before its instance is configured. */ }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return { loaded: false };
    `);
    if (musicRuntimeCapabilities.loaded) {
      check(
        "live MusicKit exposes indexed queue selection",
        musicRuntimeCapabilities.playerIndexSelection ||
          musicRuntimeCapabilities.instanceIndexSelection,
        musicRuntimeCapabilities,
      );
      check(
        "live MusicKit keeps every API Arlet relies on",
        musicRuntimeCapabilities.missingRequired.length === 0,
        {
          missingRequired: musicRuntimeCapabilities.missingRequired,
          missingOptional: musicRuntimeCapabilities.missingOptional,
        },
      );
      const liveEnums = musicRuntimeCapabilities.liveEnums;
      check(
        "live MusicKit repeat and shuffle enums match Arlet's mapping",
        enumsEqual(liveEnums.repeat, LIVE_MUSICKIT_ENUMS.repeat) &&
          enumsEqual(liveEnums.shuffle, LIVE_MUSICKIT_ENUMS.shuffle),
        { repeat: liveEnums.repeat, shuffle: liveEnums.shuffle },
      );
      check(
        "live MusicKit playback states and bitrates match the E2E fixture",
        enumsEqual(liveEnums.states, LIVE_MUSICKIT_ENUMS.states) &&
          enumsEqual(liveEnums.bitrate, LIVE_MUSICKIT_ENUMS.bitrate),
        { states: liveEnums.states, bitrate: liveEnums.bitrate },
      );
    } else {
      check(
        "live MusicKit loads from Apple's CDN",
        false,
        musicRuntimeCapabilities,
      );
    }

    // Canary for the internals Arlet's error and sign-in handling read from
    // Apple's script text (docs/TESTING.md "Audit fixes", item 3). Each entry
    // lists alternatives; one must appear in the live script. The weekly
    // musickit-canary workflow runs this.
    const liveScript = await fetch(MUSICKIT_LIVE_SCRIPT_URL, {
      signal: AbortSignal.timeout(30_000),
    })
      .then(async (response) => ({
        ok: response.ok,
        text: response.ok ? await response.text() : "",
        status: response.status,
      }))
      .catch((error) => ({
        ok: false,
        text: "",
        error: String(error?.message ?? error).slice(0, 200),
      }));
    const missingMarkers = LIVE_SCRIPT_MARKERS.filter(
      (alternatives) =>
        !alternatives.some((marker) => liveScript.text.includes(marker)),
    ).map((alternatives) => alternatives.join(" or "));
    check(
      "live MusicKit script keeps the markers Arlet's error and sign-in code reads",
      liveScript.ok && missingMarkers.length === 0,
      {
        url: MUSICKIT_LIVE_SCRIPT_URL,
        bytes: liveScript.text.length,
        status: liveScript.status,
        error: liveScript.error,
        missingMarkers,
      },
    );
    const missingQueueMarkers = LIVE_QUEUE_MODEL_MARKERS.filter(
      (alternatives) =>
        !alternatives.some((marker) => liveScript.text.includes(marker)),
    ).map((alternatives) => alternatives.join(" or "));
    check(
      "live MusicKit script keeps the queue model the E2E fixture copies",
      liveScript.ok && missingQueueMarkers.length === 0,
      {
        url: MUSICKIT_LIVE_SCRIPT_URL,
        bytes: liveScript.text.length,
        status: liveScript.status,
        error: liveScript.error,
        missingMarkers: missingQueueMarkers,
      },
    );
    const changedBehaviour = LIVE_BEHAVIOUR_MARKERS.filter(
      ([marker]) => !liveScript.text.includes(marker),
    ).map(([marker, meaning]) => ({ marker, meaning }));
    check(
      "live MusicKit script keeps the error and playback rules the E2E fixture copies",
      liveScript.ok && changedBehaviour.length === 0,
      {
        url: MUSICKIT_LIVE_SCRIPT_URL,
        bytes: liveScript.text.length,
        status: liveScript.status,
        error: liveScript.error,
        missingMarkers: changedBehaviour,
      },
    );

    if (realToken) {
      const catalog = await page.evaluate(`
        const deadline = Date.now() + 30000;
        while (!window.MusicKit?.getInstance?.() && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        const instance = window.MusicKit?.getInstance?.();
        if (!instance) return { ok: false, error: "MusicKit never configured" };
        try {
          const response = await instance.api.music("/v1/catalog/us/search", {
            term: "hello",
            types: "songs",
            limit: 1,
          });
          return { ok: Array.isArray(response?.data?.results?.songs?.data) };
        } catch (error) {
          return { ok: false, error: String(error?.errorCode ?? error?.message ?? error).slice(0, 200) };
        }`);
      check(
        "Apple accepts the hosted token from the release origin",
        catalog.ok,
        catalog,
      );
      // Probe: does queuing full song details skip MusicKit's per-song
      // lookup (one Apple request per 16 songs) that queuing IDs makes?
      // Informational; it decides whether Arlet queues details. No sign-in
      // or playback: setQueue only.
      const probe = await page.evaluate(`
        const instance = window.MusicKit?.getInstance?.();
        if (!instance) return { ok: false, error: "no MusicKit" };
        const lookups = () => performance.getEntriesByType("resource")
          .filter((entry) => entry.name.includes("/v1/catalog/") &&
            (entry.name.includes("/songs?") || entry.name.includes("/songs/"))).length;
        const measure = async (options) => {
          const before = lookups();
          const startedAt = performance.now();
          try {
            await instance.setQueue(options);
          } catch (error) {
            return { ok: false, error: String(error?.message ?? error).slice(0, 200) };
          }
          const items = instance.queue?.items ?? [];
          return {
            ok: true,
            ms: Math.round(performance.now() - startedAt),
            lookups: lookups() - before,
            length: items.length,
            first: items[0] ? { id: items[0].id, title: items[0].title ?? items[0].attributes?.name } : null,
          };
        };
        try {
          const response = await instance.api.music("/v1/catalog/us/search", {
            term: "daft punk",
            types: "songs",
            limit: 5,
          });
          const songs = response?.data?.results?.songs?.data ?? [];
          if (songs.length === 0) return { ok: false, error: "no search results" };
          performance.clearResourceTimings();
          const byIds = await measure({ songs: songs.map((song) => song.id) });
          const byItems = await measure({ items: songs });
          return { ok: byIds.ok && byItems.ok, byIds, byItems };
        } catch (error) {
          return { ok: false, error: String(error?.message ?? error).slice(0, 200) };
        }`);
      check(
        "probe: setQueue with song details vs IDs (informational)",
        probe.ok,
        probe,
      );
    }

    // 3. Corrupt settings fall back to the backup.
    await sleep(1000);
    const appearance = await page.evaluate(
      "return { theme: document.documentElement.dataset.theme ?? null, volume: document.querySelector('input[aria-label=Volume]')?.value ?? null };",
    );
    check(
      "corrupt settings restore backup (theme light, volume 0.37)",
      appearance.theme === "light" && Number(appearance.volume) === 0.37,
      appearance,
    );
    const legacyPreferences = await page.evaluate(`
      return JSON.parse(await window.__TAURI_INTERNALS__.invoke("load_settings"));`);
    check(
      "native settings normalize legacy Allow and opt-in from the backup",
      legacyPreferences.explicitContent === "auto" &&
        legacyPreferences.explicitFix === false,
      {
        explicitContent: legacyPreferences.explicitContent ?? null,
        explicitFix: legacyPreferences.explicitFix ?? null,
      },
    );
    const legacySave = await page.evaluate(`
      const invoke = window.__TAURI_INTERNALS__.invoke;
      const payload = {
        ...JSON.parse(await invoke("load_settings")),
        explicitContent: "allow",
        explicitFix: true,
      };
      await invoke("save_settings", { json: JSON.stringify(payload) });
      return JSON.parse(await invoke("load_settings"));`);
    let legacyDiskSettings = null;
    try {
      legacyDiskSettings = JSON.parse(
        fs.readFileSync(path.join(dataDirs().data, "settings.json"), "utf8"),
      );
    } catch {
      // Details below show a failed normalization.
    }
    check(
      "native settings do not persist legacy Allow or opt-in writes",
      legacySave.explicitContent === "auto" &&
        legacySave.explicitFix === false &&
        legacyDiskSettings?.explicitContent === "auto" &&
        legacyDiskSettings?.explicitFix === false,
      {
        loaded: {
          explicitContent: legacySave.explicitContent ?? null,
          explicitFix: legacySave.explicitFix ?? null,
        },
        disk: {
          explicitContent: legacyDiskSettings?.explicitContent ?? null,
          explicitFix: legacyDiskSettings?.explicitFix ?? null,
        },
      },
    );

    // Debug mode: off by default, so startup wrote no log file. Turning it
    // on in Settings saves it and starts the log at once; the rest of the
    // run relies on the log.
    const logOffBytes = readTestLog().length;
    check(
      "with Debug mode off nothing is written to arlet.log",
      logOffBytes === 0,
      { logOffBytes },
    );
    await page.evaluate('location.hash = "#/settings"; return true;');
    const debugAdvancedOpen = await openAdvancedSettings(page);
    const debugToggled = await page.evaluate(`
      const deadline = Date.now() + 8000;
      let input;
      while (!input && Date.now() < deadline) {
        input = [...document.querySelectorAll("label.settings-toggle-field")]
          .find((label) => label.textContent.includes("Debug mode"))
          ?.querySelector('input[type="checkbox"]');
        if (!input) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!input || input.checked) return false;
      input.click();
      return true;`);
    const settingsFile = path.join(dataDirs().data, "settings.json");
    let savedDebugMode = false;
    let debugLog = "";
    const debugDeadline = Date.now() + 8000;
    while (Date.now() < debugDeadline) {
      try {
        savedDebugMode =
          JSON.parse(fs.readFileSync(settingsFile, "utf8")).debugMode === true;
      } catch {
        savedDebugMode = false;
      }
      debugLog = readTestLog();
      if (savedDebugMode && debugLog.includes("Debug Mode turned on.")) break;
      await sleep(200);
    }
    check(
      "turning Debug mode on saves it and starts arlet.log without a restart",
      debugAdvancedOpen &&
        debugToggled &&
        savedDebugMode &&
        debugLog.includes("Debug Mode turned on."),
      { debugToggled, savedDebugMode, logBytes: debugLog.length },
    );

    // Off again stops writing at once; then back on for the rest of the run.
    const clickDebugToggle = () =>
      page.evaluate(`
        const input = [...document.querySelectorAll("label.settings-toggle-field")]
          .find((label) => label.textContent.includes("Debug mode"))
          ?.querySelector('input[type="checkbox"]');
        input?.click();
        return input?.checked ?? null;`);
    const waitForSavedDebugMode = async (expected) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        try {
          if (
            JSON.parse(fs.readFileSync(settingsFile, "utf8")).debugMode ===
            expected
          ) {
            return true;
          }
        } catch {
          // Mid-write; read again.
        }
        await sleep(200);
      }
      return false;
    };
    await clickDebugToggle();
    const savedOff = await waitForSavedDebugMode(false);
    await settle(page, "append_local_log", { entry: "e2e-debug-off-marker" });
    await sleep(500);
    const offLog = readTestLog();
    await clickDebugToggle();
    const savedOnAgain = await waitForSavedDebugMode(true);
    check(
      "turning Debug mode off stops writing arlet.log at once",
      savedOff && savedOnAgain && !offLog.includes("e2e-debug-off-marker"),
      {
        savedOff,
        savedOnAgain,
        markerWritten: offLog.includes("e2e-debug-off-marker"),
      },
    );
    await page.evaluate('location.hash = "#/home"; return true;');

    // 1. Release serves the hosted token, never the runtime env token. The
    // fixture answers with the token it signed, so a match shows that
    // ARLET_E2E_TOKEN_URL and the key were honored. Failure modes: the app
    // serves MUSICKIT_DEVELOPER_TOKEN, or a token from another source, or a
    // token carrying an origin claim (checked just below). Refusal and caching
    // cases are in runHostedTokenChecks.
    const served = await settle(page, "get_developer_token");
    const servedMatchesFixture =
      served.ok && served.value === hostedTokenFixture.tokens.valid;
    check(
      "release serves the hosted token, never the runtime env token",
      servedMatchesFixture && served.value !== RUNTIME_ENV_TOKEN,
      {
        ok: served.ok,
        matchesFixture: servedMatchesFixture,
        servedFingerprint:
          typeof served.value === "string"
            ? tokenFingerprint(served.value)
            : null,
        fixtureFingerprint: tokenFingerprint(hostedTokenFixture.tokens.valid),
        fixtureRequests: hostedTokenFixture.requests.valid,
      },
    );
    // Apple refuses library (/v1/me) requests from an origin-restricted
    // token (0.1.0), so the served token must carry none.
    let servedOrigin = "unreadable";
    try {
      servedOrigin =
        JSON.parse(Buffer.from(String(served.value).split(".")[1], "base64url"))
          .origin ?? null;
    } catch {
      // Left as "unreadable" so the check fails.
    }
    check(
      "hosted token has no origin claim",
      served.ok && servedOrigin === null,
      {
        origin: servedOrigin,
      },
    );

    // 6. Windows build via registry, async command.
    const info = await settle(page, "get_app_info");
    check(
      "app info reports Windows build from registry",
      info.ok &&
        /build \d+\.\d+$/u.test(info.value.windows_build ?? "") &&
        info.value.debug === false,
      info.ok ? info.value : info,
    );

    // 4. Multibyte entry straddling the 8 KiB limit must not abort.
    const longEntry = `a${"€".repeat(4000)}`;
    const appended = await settle(page, "append_local_log", {
      entry: longEntry,
    });
    const alive = await settle(page, "get_log_dir");
    check(
      "multibyte log entry over limit is truncated, process alive",
      appended.ok && alive.ok,
      { appended, alive: alive.ok },
    );

    // 5. Music User Token redaction in the persisted log.
    await settle(page, "append_local_log", {
      entry: `Music-User-Token: ${USER_TOKEN} status=403`,
    });
    const logFile = path.join(alive.value ?? "", "arlet.log");
    const logText = fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8")
      : "";
    if (logText) fs.copyFileSync(logFile, path.join(artifactDir, "arlet.log"));
    check(
      "log file truncates and redacts user token",
      logText.includes("… [truncated]") &&
        logText.includes("Music-User-Token: [REDACTED]") &&
        !logText.includes(USER_TOKEN),
      { logBytes: logText.length },
    );

    // 6. Media session + timeline commands.
    const session = await settle(page, "update_windows_media_session", {
      payload: {
        title: "E2E Song",
        artist: "E2E Artist",
        album: "E2E Album",
        playbackStatus: "playing",
        playEnabled: false,
        pauseEnabled: true,
        nextEnabled: true,
        previousEnabled: false,
      },
    });
    const timeline = await settle(page, "update_windows_media_timeline", {
      payload: { positionSeconds: 30, durationSeconds: 200 },
    });
    const cleared = await settle(page, "clear_windows_media_session");
    check(
      "media session, timeline, and clear succeed",
      session.ok && timeline.ok && cleared.ok,
      { session, timeline, cleared },
    );

    // 7. Removed plugins are unreachable.
    const dialog = await settle(page, "plugin:dialog|message", {
      message: "x",
    });
    const notify = await settle(page, "plugin:notification|notify", {
      options: { title: "x" },
    });
    check("dialog and notification plugins removed", !dialog.ok && !notify.ok, {
      dialog: dialog.error,
      notify: notify.error,
    });

    // The updater plugin's page commands are gone; only the fixed Arlet commands remain.
    const pluginUpdaterCheck = await settle(page, "plugin:updater|check");
    const pluginUpdaterDownload = await settle(
      page,
      "plugin:updater|download",
      {
        rid: 1,
        onEvent: 0,
      },
    );
    const pluginUpdaterInstall = await settle(page, "plugin:updater|install", {
      updateRid: 1,
      bytesRid: 1,
    });
    const badUpdateChannel = await settle(page, "check_update", {
      channel: "nightly",
    });
    check(
      "updater plugin commands are refused and check_update takes only stable or beta",
      !pluginUpdaterCheck.ok &&
        !pluginUpdaterDownload.ok &&
        !pluginUpdaterInstall.ok &&
        !badUpdateChannel.ok &&
        /channel/i.test(badUpdateChannel.error ?? ""),
      {
        check: pluginUpdaterCheck.error,
        download: pluginUpdaterDownload.error,
        install: pluginUpdaterInstall.error,
        channel: badUpdateChannel.error,
      },
    );

    // A page download is refused and permission requests are denied without a prompt.
    const downloadsFolder = spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path",
      ],
      { encoding: "utf8", windowsHide: true, timeout: 5000 },
    ).stdout.trim();
    const downloadsDir =
      downloadsFolder || path.join(os.homedir(), "Downloads");
    fs.mkdirSync(downloadsDir, { recursive: true });
    const downloadName = `arlet-e2e-refused-download-${process.pid}-${Date.now()}.txt`;
    const downloadPath = path.join(downloadsDir, downloadName);
    const partialDownloadPath = `${downloadPath}.crdownload`;
    await page.evaluate(`
      const blob = new Blob(["refused"], { type: "text/plain" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = ${JSON.stringify(downloadName)};
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return true;`);
    await sleep(1500);
    const downloadedFile =
      fs.existsSync(downloadPath) || fs.existsSync(partialDownloadPath);
    fs.rmSync(downloadPath, { force: true });
    fs.rmSync(partialDownloadPath, { force: true });
    const permissions = await page.evaluate(`
      const timeout = (ms) => new Promise((resolve) => setTimeout(() => resolve("timeout"), ms));
      const media = await Promise.race([
        navigator.mediaDevices.getUserMedia({ audio: true }).then(() => "allowed", (error) => error?.name ?? "error"),
        timeout(1500),
      ]);
      const geo = await Promise.race([
        new Promise((resolve) => navigator.geolocation.getCurrentPosition(
          () => resolve("allowed"),
          (error) => resolve(error?.code === 1 ? "denied" : String(error?.message ?? "error")),
        )),
        timeout(1500),
      ]);
      const clipboard = await Promise.race([
        navigator.clipboard?.readText
          ? navigator.clipboard.readText().then(() => "allowed", (error) => error?.name ?? "error")
          : Promise.resolve("unavailable"),
        timeout(1500),
      ]);
      return { media, geo, clipboard };`);
    check(
      "main window refuses a page download and denies microphone and location requests",
      !downloadedFile &&
        permissions.media === "NotAllowedError" &&
        permissions.geo === "denied",
      {
        downloadedFile,
        ...permissions,
      },
    );

    // 9. Library cache: legacy database readable, fixed commands work, and
    // the generic SQL plugin is gone from the webview.
    const legacy = await settle(page, "library_cache_read_section", {
      scope: CACHE_SCOPE,
      section: "songs",
    });
    const written = await settle(page, "library_cache_write_page", {
      scope: CACHE_SCOPE,
      section: "e2e",
      page: { items: [{ id: "w1", type: "songs" }], updatedAt: 2 },
    });
    const readBack = await settle(page, "library_cache_read_page", {
      scope: CACHE_SCOPE,
      section: "e2e",
    });
    const sql = await settle(page, "plugin:sql|execute", {
      db: "sqlite:x.db",
      query: "SELECT 1",
      values: [],
    });
    check(
      "library cache migrates legacy data and serves fixed commands only",
      legacy.ok &&
        legacy.value?.items?.[0]?.id === "cached-1" &&
        written.ok &&
        readBack.value?.items?.[0]?.id === "w1" &&
        !sql.ok,
      { legacy: legacy.ok, written: written.ok, sql: sql.error },
    );

    // 10. Licenses dialog lists the bundled inventories.
    await page.evaluate(`location.hash = "#/settings";`);
    await waitFor(
      page,
      `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Open-source licenses"))`,
      10_000,
    );
    await page.evaluate(
      `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("Open-source licenses"))?.click();`,
    );
    await waitFor(
      page,
      `document.querySelectorAll(".licenses-entry").length > 50`,
      10_000,
    );
    const licenses = await page.evaluate(
      `return document.querySelectorAll(".licenses-entry").length;`,
    );
    check("licenses dialog lists bundled packages", licenses > 50, {
      licenses,
    });
    // Failure mode: a dialog rendered inside a page picks up the 960px page
    // column rule and dims only a band of the window (0.1.2).
    const backdrop = await page.evaluate(`
      const rect = document.querySelector(".playlist-dialog-backdrop")?.getBoundingClientRect();
      const titlebar = document.querySelector(".titlebar")?.getBoundingClientRect().height ?? 0;
      return rect ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height, windowWidth: innerWidth, windowHeight: innerHeight, titlebarHeight: titlebar } : null;`);
    check(
      "licenses dialog dims the window below the title bar",
      Boolean(backdrop) &&
        backdrop.left === 0 &&
        backdrop.top === backdrop.titlebarHeight &&
        backdrop.width === backdrop.windowWidth &&
        Math.abs(
          backdrop.height - (backdrop.windowHeight - backdrop.titlebarHeight),
        ) <= 1,
      backdrop,
    );

    // Failure mode: after keyboard input, focusing the page <main> (done on
    // every navigation) drew the accent focus ring around the page (0.1.2).
    await page.evaluate(
      `document.querySelector("[aria-label='Close licenses']")?.click(); return true;`,
    );
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Shift",
      code: "ShiftLeft",
      windowsVirtualKeyCode: 16,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Shift",
      code: "ShiftLeft",
      windowsVirtualKeyCode: 16,
    });
    const mainFocus = await page.evaluate(`
      const main = document.querySelector("main.content-area");
      main.focus();
      const style = getComputedStyle(main);
      return { focused: document.activeElement === main, focusVisible: main.matches(":focus-visible"), outline: style.outlineStyle };`);
    check(
      "page focus after keyboard input draws no focus ring",
      mainFocus.focused && mainFocus.outline === "none",
      mainFocus,
    );

    const shot = await page.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(
      path.join(artifactDir, "screenshot.png"),
      Buffer.from(shot.data, "base64"),
    );

    // 11. Offline: with Apple's CDN unreachable MusicKit cannot start; the
    // cached library must still render, read-only, with a reconnect banner.
    await page.send("Network.enable");
    await page.send("Network.setBlockedURLs", {
      urls: ["*js-cdn.music.apple.com*"],
    });
    // Reload on the library route: Settings has no offline banner.
    await page.evaluate(`location.hash = "#/library/songs";`);
    const banner = await reloadPage(
      page,
      `document.querySelector(".offline-banner")`,
      45_000,
    );
    const cachedRow = await waitFor(
      page,
      `document.body.textContent.includes("Cached Song")`,
      10_000,
    );
    check(
      "offline shows the cached library with a banner",
      banner && cachedRow,
      {
        banner,
        cachedRow,
      },
    );
    const offlineShot = await page.send("Page.captureScreenshot", {
      format: "png",
    });
    fs.writeFileSync(
      path.join(artifactDir, "screenshot-offline.png"),
      Buffer.from(offlineShot.data, "base64"),
    );

    // 11a. Failure mode: the connection returning after a failed start never
    // retries (no listener). e2e-audit-fixes.js checks only that a healthy
    // app does not reload, which passes without a listener too. A reload
    // drops the page marker; polls during it may hit a torn-down context.
    await page.evaluate(
      "window.__ARLET_E2E_ONLINE_MARK__ = 1; window.dispatchEvent(new Event('online')); return true;",
    );
    let onlineReloaded = false;
    const onlineDeadline = Date.now() + 15_000;
    while (!onlineReloaded && Date.now() < onlineDeadline) {
      await sleep(250);
      try {
        onlineReloaded = await page.evaluate(
          "return typeof window.__ARLET_E2E_ONLINE_MARK__ === 'undefined' && document.readyState === 'complete';",
        );
      } catch {
        // The old document is going away; poll the new one.
      }
    }
    const offlineAgain =
      onlineReloaded &&
      (await waitFor(
        page,
        `document.querySelector(".offline-banner")`,
        45_000,
      ));
    check(
      "after a failed start, the connection returning reloads the app to retry",
      onlineReloaded && offlineAgain,
      { onlineReloaded, offlineAgain },
    );

    // 11b. An expired token: the expiry notice shows, and the cached library
    // stays available with the offline banner, whose Reconnect downloads a
    // fresh token. Failure modes: the expiry is read from the message text,
    // not the error code; an expired token blanks the library. The token
    // command is answered with the release build's expiry error through
    // Tauri's IPC transport.
    await page.send("Page.enable");
    const expiredScript = await page.send(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: EXPIRED_TOKEN_SOURCE },
    );
    await page.evaluate(
      "sessionStorage.setItem('arlet-e2e-expired-token', '1'); return true;",
    );
    const expiredNotice = await reloadPage(
      page,
      `document.querySelector(".token-expiry-notice")?.textContent.includes("expired")`,
    );
    const expiredBanner = await waitFor(
      page,
      `document.querySelector(".offline-banner")`,
      30_000,
    );
    const expiredRow = await waitFor(
      page,
      `document.body.textContent.includes("Cached Song")`,
      10_000,
    );
    const expiredView = await page.evaluate(`return {
      offlineBanner: Boolean(document.querySelector(".offline-banner")),
      cachedRow: document.body.textContent.includes("Cached Song"),
      notice: document.querySelector(".token-expiry-notice")?.textContent ?? null,
    };`);
    check(
      "an expired token shows the expiry notice and the cached library offline",
      expiredNotice && expiredBanner && expiredRow && expiredView.cachedRow,
      { ...expiredView, expiredRow },
    );
    await page.evaluate(
      "sessionStorage.removeItem('arlet-e2e-expired-token'); return true;",
    );
    await page.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: expiredScript.identifier,
    });

    await page.send("Network.setBlockedURLs", { urls: [] });

    // 12. Renderer crash: the window reloads instead of staying blank.
    void page.send("Page.crash").catch(() => undefined);
    page.close();
    await sleep(3000);
    const revived = await findPageTarget({
      port: DEBUG_PORT,
      timeoutMs: 30_000,
    });
    page = connectCdp(revived.webSocketDebuggerUrl);
    await page.opened;
    appProcessRecord = readAppProcessRecord();
    if (!FOREGROUND) {
      await page.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    }
    const recovered = await waitFor(
      page,
      `document.querySelector(".app-shell .player-bar")`,
      30_000,
    );
    check("renderer crash reloads the window", recovered);
    // The crash is recorded whatever Debug mode says: nothing else would.
    const crashLogged = await (async () => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (readTestLog().includes("[native] WebView2 process failed (kind")) {
          return true;
        }
        await sleep(200);
      }
      return false;
    })();
    check("a WebView2 crash is written to arlet.log", crashLogged);

    // 13. Reset settings: Cancel changes nothing; confirming restores
    // defaults and restarts, keeping sign-in storage and pins.
    // Failure modes: Cancel resets anyway; the .bak or a pending save brings
    // old settings back; sign-in (WebView2 storage) or pins are wiped; the
    // app never restarts; saves stay blocked in the restarted process.
    const pinsPayload = JSON.stringify({
      schemaVersion: 1,
      pins: [{ id: "p.e2eResetPin", source: "library" }],
    });
    await settle(page, "save_settings", {
      json: JSON.stringify({ ...DEFAULT_SETTINGS_FOR_E2E, theme: "dark" }),
    });
    await settle(page, "save_pins", { json: pinsPayload });
    await page.evaluate(
      "localStorage.setItem('arlet-e2e-signin-marker', 'kept'); return true;",
    );
    await page.evaluate(
      "document.querySelector('button[aria-label=Settings]').click(); return true;",
    );
    const resetAdvancedOpen = await openAdvancedSettings(page);
    const openReset = `
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent.trim() === "Reset settings…",
      );
      button?.click();
      return Boolean(button);`;
    const clickInDialog = (label) => `
      const button = [...document.querySelectorAll("[role=alertdialog] button")].find(
        (candidate) => candidate.textContent.trim() === ${JSON.stringify(label)},
      );
      button?.click();
      return Boolean(button);`;
    const resetButtonFound = await waitFor(
      page,
      `[...document.querySelectorAll("button")].some((b) => b.textContent.trim() === "Reset settings…")`,
      10_000,
    );
    await page.evaluate(openReset);
    const dialogShown = await waitFor(
      page,
      `document.querySelector("[role=alertdialog]")`,
      5_000,
    );
    // Failure modes: a reset clears a setting the dialog leaves out; the Clean
    // filter going off is not said; what is kept is not said; the list is not
    // part of the dialog's description.
    const resetCopy = await page.evaluate(`
      const dialog = document.querySelector("[role=alertdialog]");
      const details = document.getElementById(dialog?.getAttribute("aria-describedby"));
      return details?.textContent.replace(/\\s+/g, " ") ?? "";`);
    const resetMissing = [
      "theme",
      "window material",
      "volume",
      "audio quality",
      "autoplay",
      "resume",
      "explicit content",
      "clean is turned off",
      "tray icon",
      "launch at startup",
      "single-key shortcuts",
      "debug mode",
      "update settings",
      "window size and position",
      "account, library and pins are kept",
    ].filter((item) => !resetCopy.toLowerCase().includes(item));
    check(
      "the reset dialog names everything a reset clears and what it keeps",
      resetMissing.length === 0,
      { resetMissing, resetCopy },
    );
    // Ctrl+Shift+M must not enter mini player: that unmounts Settings and the
    // alertdialog would vanish behind the confirmation.
    const miniChord = {
      key: "M",
      code: "KeyM",
      windowsVirtualKeyCode: 77,
      modifiers: 2 | 8,
    };
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      ...miniChord,
    });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...miniChord });
    await sleep(500);
    const inertWithDialog = await page.evaluate(`
      return {
        dialogStillOpen: Boolean(document.querySelector("[role=alertdialog]")),
        miniActive: Boolean(document.querySelector(".mini-player")),
      };`);
    check(
      "Ctrl+Shift+M is inert while the reset dialog is open",
      inertWithDialog.dialogStillOpen && !inertWithDialog.miniActive,
      inertWithDialog,
    );
    // Ctrl+K must not route to Search behind the confirmation.
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "k",
      code: "KeyK",
      windowsVirtualKeyCode: 75,
      modifiers: 2,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "k",
      code: "KeyK",
      windowsVirtualKeyCode: 75,
      modifiers: 2,
    });
    await sleep(500);
    const searchBlocked = await page.evaluate(`
      return {
        dialogStillOpen: Boolean(document.querySelector("[role=alertdialog]")),
        searchVisible: Boolean(document.querySelector(".search-form")),
      };`);
    check(
      "Ctrl+K does not navigate behind the reset dialog",
      searchBlocked.dialogStillOpen && !searchBlocked.searchVisible,
      searchBlocked,
    );
    await page.evaluate(clickInDialog("Cancel"));
    await sleep(500);
    const afterCancel = {
      dialogClosed: !(await page.evaluate(
        "return Boolean(document.querySelector('[role=alertdialog]'));",
      )),
      settingsKept: fs.existsSync(settingsFile),
    };
    check(
      "reset settings dialog opens and Cancel changes nothing",
      resetAdvancedOpen &&
        resetButtonFound &&
        dialogShown &&
        afterCancel.dialogClosed &&
        afterCancel.settingsKept,
      { resetButtonFound, dialogShown, ...afterCancel },
    );

    // Escape still cancels the confirmation; nothing is reset.
    await page.evaluate(openReset);
    await waitFor(page, `document.querySelector("[role=alertdialog]")`, 5_000);
    await page.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
    await page.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Escape",
      code: "Escape",
      windowsVirtualKeyCode: 27,
    });
    const escapeClosed = await waitFor(
      page,
      `!document.querySelector("[role=alertdialog]")`,
      5_000,
    );
    check(
      "Escape closes the reset dialog without resetting settings",
      escapeClosed && fs.existsSync(settingsFile),
      { escapeClosed, settingsKept: fs.existsSync(settingsFile) },
    );

    await page.evaluate(openReset);
    await waitFor(page, `document.querySelector("[role=alertdialog]")`, 5_000);
    const updaterRequestsBeforeReset = hostedTokenFixture.updaterRequests;
    await page.evaluate(clickInDialog("Reset and restart"));
    // request_restart exits this process and starts a new one with the same
    // environment, so the debugging port comes back on the new webview.
    const resetRestart = await reconnectAfterRestart({ page, pid: child.pid });
    page = resetRestart.page;
    const oldProcessExited = resetRestart.exited;
    appProcessRecord = readAppProcessRecord();
    const restartedShell = await waitFor(
      page,
      `document.querySelector(".app-shell .player-bar")`,
      30_000,
    );
    await sleep(1000);
    const afterReset = await page.evaluate(`
      return {
        theme: document.documentElement.dataset.theme ?? "system",
        volume: document.querySelector("input[aria-label=Volume]")?.value ?? null,
        signInMarker: localStorage.getItem("arlet-e2e-signin-marker"),
      };`);
    const pinsAfter = await settle(page, "load_pins");
    const saveAfter = await settle(page, "save_settings", {
      json: JSON.stringify(DEFAULT_SETTINGS_FOR_E2E),
    });
    check(
      "reset restores defaults, restarts, and keeps sign-in and pins",
      oldProcessExited &&
        restartedShell &&
        afterReset.theme === "system" &&
        Number(afterReset.volume) === 1 &&
        afterReset.signInMarker === "kept" &&
        pinsAfter.ok &&
        String(pinsAfter.value).includes("p.e2eResetPin") &&
        saveAfter.ok,
      {
        oldProcessExited,
        restartedShell,
        ...afterReset,
        pinsKept: String(pinsAfter.value ?? "").includes("p.e2eResetPin"),
        saveAfterRestart: saveAfter.ok,
      },
    );
    const resetShot = await page.send("Page.captureScreenshot", {
      format: "png",
    });
    fs.writeFileSync(
      path.join(artifactDir, "screenshot-after-reset.png"),
      Buffer.from(resetShot.data, "base64"),
    );

    // Reset turned Debug mode off with the other defaults. The scenarios
    // below read arlet.log, so turn it back on the way a user would.
    await page.evaluate('location.hash = "#/settings"; return true;');
    const resetDebugAdvancedOpen = await openAdvancedSettings(page);
    await waitFor(
      page,
      `[...document.querySelectorAll("label.settings-toggle-field")].some((label) => label.textContent.includes("Debug mode"))`,
      10_000,
    );
    const debugOffAfterReset = await page.evaluate(`
      return [...document.querySelectorAll("label.settings-toggle-field")]
        .find((label) => label.textContent.includes("Debug mode"))
        ?.querySelector('input[type="checkbox"]')?.checked === false;`);
    await clickDebugToggle();
    const debugOnAfterReset = await waitForSavedDebugMode(true);
    check(
      "reset turns Debug mode off, and it can be turned on again",
      resetDebugAdvancedOpen && debugOffAfterReset && debugOnAfterReset,
      { resetDebugAdvancedOpen, debugOffAfterReset, debugOnAfterReset },
    );
    // Reset also turned the startup update check back on. Off again, the way a
    // user would, so later launches do not contact the live feed. The box is
    // disabled while the check that just started is still running.
    const updateToggle = `[...document.querySelectorAll("label.settings-toggle-field")].find((label) => label.textContent.includes("Check for updates on startup"))?.querySelector('input[type="checkbox"]')`;
    await waitFor(page, `${updateToggle}?.disabled === false`, 45_000);
    await page.evaluate(`
      const input = ${updateToggle};
      if (input?.checked) input.click();
      return true;`);
    const updateChecksOff = await waitUntil(() => {
      try {
        return (
          JSON.parse(fs.readFileSync(settingsFile, "utf8")).autoCheckUpdates ===
          false
        );
      } catch {
        return false;
      }
    }, 8000);
    check(
      "startup update checks are off for the rest of the run",
      updateChecksOff,
      {
        updateChecksOff,
      },
    );
    const updaterRequestsAfterReset = hostedTokenFixture.updaterRequests;
    check(
      "the startup update check reads the loopback fixture feed",
      updaterRequestsAfterReset > updaterRequestsBeforeReset &&
        hostedTokenFixture.updaterVersion.length > 0,
      {
        before: updaterRequestsBeforeReset,
        after: updaterRequestsAfterReset,
        fixtureVersion: hostedTokenFixture.updaterVersion,
      },
    );

    // Fake updater commands cover the error text and the download retry rules.
    const updateCheckButton = `[...document.querySelectorAll(".update-actions button")].find((node) => node.textContent.trim() === "Check now" && !node.disabled)`;
    const clickUpdateCheckNow = async () => {
      if (!(await waitFor(page, updateCheckButton, 15_000))) return false;
      await page.evaluate(`(${updateCheckButton})?.click(); return true;`);
      return true;
    };
    await page.evaluate(`
      const native = (window.__ARLET_E2E_UPDATER_ERROR_FETCH__ ??= window.fetch);
      window.fetch = (input, init) => {
        let command = "";
        try {
          const url = new URL(String(input?.url ?? input));
          if (url.hostname === "ipc.localhost") command = decodeURIComponent(url.pathname.slice(1));
        } catch {}
        if (command === "check_update") {
          return Promise.resolve(new Response(JSON.stringify("error sending request for url (https://github.com/BurntToasters/Arlet/releases/latest/download/latest-windows-x86_64.json)"), {
            headers: { "Content-Type": "application/json", "Tauri-Response": "error" },
          }));
        }
        return native.call(window, input, init);
      };
      return true;`);
    const updateErrorClicked = await clickUpdateCheckNow();
    const updateErrorShown = await waitFor(
      page,
      `document.querySelector(".update-status-error")`,
      15_000,
    );
    const updateErrorText = await page.evaluate(
      `return document.querySelector(".update-status")?.textContent?.trim() ?? "";`,
    );
    const updateErrorLogged = readTestLog().includes(
      "error sending request for url (https://github.com/",
    );
    check(
      "an update check failure is a short sentence and the address stays in the log",
      updateErrorClicked &&
        updateErrorShown &&
        updateErrorText.includes("Couldn't check for updates.") &&
        !/https?:|github/iu.test(updateErrorText) &&
        updateErrorLogged,
      {
        updateErrorClicked,
        updateErrorShown,
        updateErrorText,
        updateErrorLogged,
      },
    );
    await page.evaluate(`
      if (window.__ARLET_E2E_UPDATER_ERROR_FETCH__) {
        window.fetch = window.__ARLET_E2E_UPDATER_ERROR_FETCH__;
        delete window.__ARLET_E2E_UPDATER_ERROR_FETCH__;
      }
      return true;`);

    await page.evaluate(`
      const native = window.fetch;
      const state = { native, mode: "signature", checks: 0, downloads: 0, installs: 0, restores: 0 };
      window.__ARLET_E2E_UPDATER_FAKE__ = state;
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
          state.checks += 1;
          return answer({ rid: 999000001, currentVersion: "0.0.0", version: "999.0.0", body: "Fixture update", rawJson: {} }, "ok");
        }
        if (command === "download_update") {
          state.downloads += 1;
          if (state.mode === "signature") {
            return answer("The signature verification failed", "error");
          }
          if (state.mode === "network" && state.downloads === 1) {
            return answer("error decoding response body", "error");
          }
          return answer(999000002, "ok");
        }
        if (command === "install_update") {
          state.installs += 1;
          return answer("The resource id 1 is invalid", "error");
        }
        if (command === "restore_after_failed_update") {
          state.restores += 1;
          return native.call(window, input, init);
        }
        return native.call(window, input, init);
      };
      return true;`);
    const updaterStubCounts = () =>
      page.evaluate(`
        const state = window.__ARLET_E2E_UPDATER_FAKE__;
        return { checks: state?.checks ?? 0, downloads: state?.downloads ?? 0, installs: state?.installs ?? 0, restores: state?.restores ?? 0 };`);
    const signatureClicked = await clickUpdateCheckNow();
    const signatureErrorShown = await waitFor(
      page,
      `document.querySelector(".update-status-error")?.textContent.includes("Couldn't download version 999.0.0.")`,
      15_000,
    );
    const afterSignature = await updaterStubCounts();
    check(
      "a signature failure is not retried and is reported without the raw error",
      signatureClicked &&
        signatureErrorShown &&
        afterSignature.downloads === 1 &&
        afterSignature.checks >= 1,
      { signatureClicked, signatureErrorShown, ...afterSignature },
    );

    await page.evaluate(`
      const state = window.__ARLET_E2E_UPDATER_FAKE__;
      state.mode = "network";
      state.checks = 0;
      state.downloads = 0;
      return true;`);
    const retryClicked = await clickUpdateCheckNow();
    const retryShown = await waitFor(
      page,
      `document.querySelector(".update-modal")?.textContent.includes("999.0.0")`,
      20_000,
    );
    const afterRetry = await updaterStubCounts();
    check(
      "a cut-off update download is retried on the same check and becomes ready",
      retryClicked &&
        retryShown &&
        afterRetry.checks >= 1 &&
        afterRetry.downloads === 2,
      { retryClicked, retryShown, ...afterRetry },
    );

    const installRecoveryClicked = await page.evaluate(`
      const button = document.querySelector(".update-modal .primary-button");
      button?.click();
      return Boolean(button);`);
    const recoveryErrorShown = await waitFor(
      page,
      `document.querySelector(".update-modal-error")?.textContent.includes("Failed to install update. The resource id 1 is invalid")`,
      15_000,
    );
    const recoveryReady = await waitFor(
      page,
      `window.__ARLET_E2E_UPDATER_FAKE__?.checks >= 2 && window.__ARLET_E2E_UPDATER_FAKE__?.downloads >= 3 && window.__ARLET_E2E_UPDATER_FAKE__?.restores >= 1`,
      15_000,
    );
    const afterRecovery = await updaterStubCounts();
    check(
      "a refused installer restores the window, keeps the error and downloads the update again",
      installRecoveryClicked &&
        recoveryErrorShown &&
        recoveryReady &&
        afterRecovery.installs === 1 &&
        afterRecovery.checks === 2 &&
        afterRecovery.downloads === 3 &&
        afterRecovery.restores === 1,
      {
        installRecoveryClicked,
        recoveryErrorShown,
        recoveryReady,
        ...afterRecovery,
      },
    );
    await page.evaluate(`
      const button = [...document.querySelectorAll(".update-modal button")]
        .find((node) => node.textContent.trim() === "Later");
      button?.click();
      const state = window.__ARLET_E2E_UPDATER_FAKE__;
      if (state) {
        window.fetch = state.native;
        delete window.__ARLET_E2E_UPDATER_FAKE__;
      }
      return true;`);
    await page.evaluate('location.hash = "#/home"; return true;');

    // Reset deleted the saved geometry, and the closing window (reset
    // pending) must not have written it back.
    const windowStateFile = path.join(dataDirs().data, "window-state.json");
    const resetGeometry = nativeWindowGeometry();
    check(
      "reset forgets the saved window size and position",
      !fs.existsSync(windowStateFile) &&
        !near(resetGeometry.width, SEEDED_WINDOW_STATE.width),
      { stateFileExists: fs.existsSync(windowStateFile), resetGeometry },
    );

    // Exercise application behavior with a deterministic provider. The
    // fixture is injected only by DevTools; production code has no test hook.
    let fixtureScript = await injectMusicFixture(page);
    await page.evaluate('location.hash = "#/home";');
    const fixtureReady = await reloadPage(
      page,
      "window.__ARLET_E2E_MUSIC__ && document.querySelector('.app-shell .player-bar')",
    );
    check("deterministic MusicKit fixture starts", fixtureReady, {
      seed: MUSIC_FIXTURE_SEED,
      state: fixtureReady
        ? undefined
        : await page.evaluate(
            `return JSON.stringify({fixture:!!window.__ARLET_E2E_MUSIC__,mk:typeof window.MusicKit,shell:!!document.querySelector('.app-shell'),bar:!!document.querySelector('.player-bar'),hash:location.hash,text:document.body.innerText.slice(0,300)})`,
          ),
    });
    if (fixtureReady) {
      // The fixture must copy the live enum values, or every other check
      // passes against a model MusicKit does not use.
      const fixtureEnums = await page.evaluate(`
        const numericEntries = (value) => value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).filter(([, item]) => typeof item === "number"))
          : {};
        const mk = window.MusicKit;
        return {
          repeat: numericEntries(mk?.PlayerRepeatMode),
          shuffle: numericEntries(mk?.PlayerShuffleMode),
          bitrate: numericEntries(mk?.PlaybackBitrate),
          states: numericEntries(mk?.PlaybackStates),
        };`);
      check(
        "E2E fixture enums equal live MusicKit's",
        Object.entries(LIVE_MUSICKIT_ENUMS).every(([group, expected]) =>
          enumsEqual(fixtureEnums[group], expected),
        ),
        { fixture: fixtureEnums, live: LIVE_MUSICKIT_ENUMS },
      );
      const scenarioByName = new Map(SCENARIO_REGISTRY);
      endPhase("startup");
      for (const name of selectedScenarios) {
        const scenario = scenarioByName.get(name);
        if (!scenario) continue;
        throwIfInterrupted();
        let before = {};
        try {
          before = await scenarioState(page);
          // A scenario that lifted the CDN block (or a restart that left it
          // off) must not hand the next scenario the real MusicKit.
          await blockFixtureUrls(page);
          // A menu left open by the previous scenario would intercept clicks.
          await closeOverlays(page);
          // The isolated app's own process, so native window helpers never
          // touch another Arlet window open on this desktop.
          let scenarioPid = runningArletPid();
          await scenario({
            page,
            check,
            appPid: scenarioPid,
            dataDir: dataDirs().data,
            logDir: dataDirs().logs,
            profileRoot: dataDirs().root,
            artifactDir,
            tokenFixture: hostedTokenFixture,
            // Shows a hidden or minimized window the way a user would.
            showAgain: () =>
              launchSecondInstance({
                profileRoot: dataDirs().root,
                tokenFixture: hostedTokenFixture,
              }),
            // A real process restart. The fixture is installed again in the
            // new process, which the scenario continues on. The optional
            // fixture options are applied before the app's first script runs.
            restartApp: async (oldPage, fixtureOptions) => {
              const restarted = await reconnectAfterRestart({
                page: oldPage,
                pid: scenarioPid,
              });
              page = restarted.page;
              // A second restart in this scenario waits on the new process.
              scenarioPid = runningArletPid();
              appProcessRecord = readAppProcessRecord();
              fixtureScript = await injectMusicFixture(page);
              let injection;
              if (fixtureOptions) {
                injection = await page.send(
                  "Page.addScriptToEvaluateOnNewDocument",
                  {
                    source: `window.__ARLET_E2E_MUSIC__?.configure(${JSON.stringify(fixtureOptions)});`,
                  },
                );
              }
              let ready;
              try {
                ready = await reloadPage(
                  page,
                  `window.__ARLET_E2E_MUSIC__ && document.querySelector(".app-shell .player-bar")`,
                );
              } finally {
                if (injection) {
                  await page.send("Page.removeScriptToEvaluateOnNewDocument", {
                    identifier: injection.identifier,
                  });
                }
              }
              return { page, exited: restarted.exited, ready };
            },
          });
          completedScenarios.push(name);
        } catch (error) {
          check(`${name} completes`, false, String(error?.message ?? error));
        }
        throwIfInterrupted();
        // Each step is guarded: a dead page must not end the other scenarios.
        const unreadable = [];
        try {
          const screenshot = await page.send("Page.captureScreenshot", {
            format: "png",
          });
          fs.writeFileSync(
            path.join(artifactDir, `screenshot-${name}.png`),
            Buffer.from(screenshot.data, "base64"),
          );
        } catch (error) {
          unreadable.push(`screenshot: ${error?.message ?? error}`);
        }
        try {
          const trace = await page.evaluate(
            "return window.__ARLET_E2E_MUSIC__.snapshot();",
          );
          noteUnhandled(trace.unhandledRequests, name);
          // A scenario that wrote its own group trace keeps that file; the
          // fixture snapshot goes to a separate name instead of overwriting it.
          const traceName = fs.existsSync(
            path.join(artifactDir, `${name}-trace.json`),
          )
            ? `${name}-fixture.json`
            : `${name}-trace.json`;
          fs.writeFileSync(
            path.join(artifactDir, traceName),
            `${JSON.stringify(trace, null, 2)}\n`,
          );
        } catch (error) {
          unreadable.push(`fixture trace: ${error?.message ?? error}`);
        }
        await checkScenarioIsolation(
          page,
          name,
          check,
          before,
          completedScenarios.includes(name),
        );
        const answers = await page
          .evaluate("return true;", { timeoutMs: 10_000 })
          .catch(() => false);
        if (unreadable.length || !answers) {
          check(`${name} leaves a page that answers`, false, {
            answers,
            unreadable,
          });
        }
        if (!answers) {
          page.close();
          killOwnedArlet();
          await waitForArletExit();
          const app = await launchIsolatedApp({
            profileRoot: dataDirs().root,
            tokenFixture: hostedTokenFixture,
          });
          page = app.page;
          DEBUG_PORT = app.port;
          appProcessRecord = readAppProcessRecord();
          await waitAcrossReload(page, APP_DOCUMENT, 30_000);
          fixtureScript = await injectMusicFixture(page);
          check(
            `the app is relaunched after ${name}`,
            await reloadPage(
              page,
              `window.__ARLET_E2E_MUSIC__ && document.querySelector(".app-shell .player-bar")`,
            ),
          );
        }
        endPhase(name);
      }
    }
    await page.send("Page.removeScriptToEvaluateOnNewDocument", {
      identifier: fixtureScript.identifier,
    });
    await page.send("Network.setBlockedURLs", { urls: [] });
    if (fs.existsSync(logFile)) {
      fs.copyFileSync(logFile, path.join(artifactDir, "arlet.log"));
    }

    // Tray on: closing hides the window and keeps the process alive, and a
    // second launch shows the hidden window again (single instance).
    // Failure modes: a second launch does not show a window hidden in the
    // tray; the tray leaves the app impossible to quit (docs/TESTING.md, Tray).
    const trayEnabled = await settle(page, "save_settings", {
      json: JSON.stringify({ ...DEFAULT_SETTINGS_FOR_E2E, trayIcon: true }),
    });
    const appPid = runningArletPid();
    void settle(page, "plugin:window|close", { label: "main" }).catch(
      () => undefined,
    );
    const hiddenInTray = await waitUntil(
      () => visibleArletWindows(appPid) === 0,
      10_000,
    );
    const aliveAfterClose = processAlive(appPid);
    await launchSecondInstance({
      profileRoot: profile.root,
      tokenFixture: hostedTokenFixture,
    });
    const trayDeadline = Date.now() + 15_000;
    let shownAgain = false;
    while (Date.now() < trayDeadline && !shownAgain) {
      shownAgain = visibleArletWindows(appPid) === 1;
      if (!shownAgain) await sleep(250);
    }
    check(
      "with the tray on, closing hides the window and a second launch shows it again",
      trayEnabled.ok &&
        appPid !== undefined &&
        hiddenInTray &&
        aliveAfterClose &&
        shownAgain &&
        processAlive(appPid),
      { appPid, hiddenInTray, aliveAfterClose, shownAgain },
    );
    const recordedPid = runningArletPid();
    check(
      "a second launch leaves the live app as the recorded process",
      appPid !== undefined && recordedPid === appPid && processAlive(appPid),
      { appPid, recordedPid },
    );
    try {
      await runTrayChecks({ page, check, appPid });
    } catch (error) {
      throwIfInterrupted();
      check("the tray checks complete", false, String(error?.message ?? error));
    }
    // Tray off: closing the window quits instead of hiding.
    const trayDisabled = await settle(page, "save_settings", {
      json: JSON.stringify({ ...DEFAULT_SETTINGS_FOR_E2E, trayIcon: false }),
    });

    // Quitting saves the queue position first. Sign back in (the session
    // scenario signed out), play, then report 100s and at once 123s: the
    // second report is inside the 30-second save throttle, so only the save
    // on quit can write it.
    await page.evaluate('location.hash = "#/settings"; return true;');
    await waitFor(
      page,
      '[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign in")',
      10_000,
    );
    await page.evaluate(`
      [...document.querySelectorAll("button")]
        .find((node) => node.textContent.trim() === "Sign in")
        ?.click();
      return true;`);
    await waitFor(
      page,
      '[...document.querySelectorAll("button")].some((node) => node.textContent.trim() === "Sign out")',
      10_000,
    );
    await page.evaluate(
      'location.hash = "#/playlist/playlist-1"; return true;',
    );
    await waitFor(
      page,
      'document.querySelector(".library-track-row")?.textContent.includes("Track A")',
      10_000,
    );
    await page.evaluate(
      'document.querySelectorAll(".library-track-row")[0]?.click(); return true;',
    );
    const playingBeforeQuit = await waitFor(
      page,
      'document.querySelector(".player-bar .player-track-copy strong")?.textContent === "Track A"',
      10_000,
    );
    await sleep(2500);
    // The last use of the fixture, so its list is complete here. A wrong URL
    // would otherwise answer an empty page and pass as an empty result.
    noteUnhandled(
      await page.evaluate(
        "return window.__ARLET_E2E_MUSIC__.snapshot().unhandledRequests;",
      ),
      "after the scenarios",
    );
    check(
      "the fixture serves every request the run makes",
      unhandledRequests.size === 0,
      {
        unhandled: [...unhandledRequests].map(([request, firstSeen]) => ({
          request,
          firstSeen,
        })),
      },
    );
    const sessionFile = path.join(dataDirs().data, "playback-session.json");
    const positionFile = path.join(dataDirs().data, "playback-position.json");
    // Read as load_playback_session does: the position file counts only when
    // it names the saved list.
    const savedPosition = () => {
      try {
        const list = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
        let place = null;
        try {
          place = JSON.parse(fs.readFileSync(positionFile, "utf8"));
        } catch {
          // Missing or damaged, so the list's own position counts.
        }
        const current = place?.savedAt === list.savedAt ? place : list;
        return Number(current.positionSeconds);
      } catch {
        return null;
      }
    };
    // Windows shutdown or sign-out. Failure modes: the position inside the
    // save throttle is lost; an unanswered page holds the shutdown up.
    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.emitPlaybackTime(100);
      window.__ARLET_E2E_MUSIC__.emitPlaybackTime(141);
      return true;`);
    await sleep(300);
    const sessionAnswer = queryEndSession(appPid);
    const positionAtShutdown = savedPosition();
    check(
      "a Windows shutdown question saves the latest queue position",
      sessionAnswer.answered &&
        Math.abs(positionAtShutdown - 141) < 1 &&
        processAlive(appPid),
      { ...sessionAnswer, positionAtShutdown },
    );
    await page.evaluate(HOLD_QUIT_READY);
    const unanswered = queryEndSession(appPid);
    await page.evaluate(RELEASE_QUIT_READY);
    check(
      "a page that does not answer never holds up a Windows shutdown",
      unanswered.answered && unanswered.elapsedMs < 4000,
      unanswered,
    );
    await page.evaluate(`
      window.__ARLET_E2E_MUSIC__.emitPlaybackTime(100);
      window.__ARLET_E2E_MUSIC__.emitPlaybackTime(123);
      return true;`);
    await sleep(300);

    // Resize, then close normally: the new geometry is saved for next launch.
    const resized = await settle(page, "plugin:window|set_size", {
      label: "main",
      value: { Physical: { width: 1060, height: 740 } },
    });
    await sleep(800);
    const beforeClose = nativeWindowGeometry();
    // Closing from full screen must still save the normal size. Failure mode:
    // the monitor rectangle is saved and the next launch fills the screen.
    const f11 = { key: "F11", code: "F11", windowsVirtualKeyCode: 122 };
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...f11 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...f11 });
    await sleep(1500);
    const fullScreen =
      (await settle(page, "plugin:window|is_fullscreen", { label: "main" }))
        .value === true;
    void settle(page, "plugin:window|close", { label: "main" }).catch(
      () => undefined,
    );
    page.close();
    page = undefined;
    const closeDeadline = Date.now() + 15_000;
    while (Date.now() < closeDeadline && processAlive(appPid)) {
      await sleep(250);
    }
    let savedAfterClose = null;
    try {
      savedAfterClose = JSON.parse(fs.readFileSync(windowStateFile, "utf8"));
    } catch {
      // Left null so the check fails with the detail below.
    }
    check(
      "closing the window in full screen saves its normal size and position",
      resized.ok &&
        fullScreen &&
        Boolean(savedAfterClose) &&
        savedAfterClose.width === beforeClose.width &&
        savedAfterClose.height === beforeClose.height &&
        beforeClose.width === 1060 &&
        beforeClose.height === 740 &&
        savedAfterClose.x === beforeClose.x &&
        savedAfterClose.y === beforeClose.y,
      { resized: resized.ok, fullScreen, beforeClose, savedAfterClose },
    );
    const exitDeadline = Date.now() + 15_000;
    while (Date.now() < exitDeadline && processAlive(appPid)) {
      await sleep(250);
    }
    check(
      "with the tray off, closing the window quits Arlet",
      trayDisabled.ok && appPid !== undefined && !processAlive(appPid),
      { trayDisabled: trayDisabled.ok, appPid, alive: processAlive(appPid) },
    );
    let quitSession = null;
    try {
      quitSession = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
    } catch {
      // Left null so the check fails with the detail below.
    }
    const positionAtQuit = savedPosition();
    check(
      "quitting saves the queue's latest position before Arlet exits",
      playingBeforeQuit && Math.abs(positionAtQuit - 123) < 1,
      {
        playingBeforeQuit,
        positionSeconds: positionAtQuit,
        firstId: quitSession?.items?.[0]?.id ?? null,
      },
    );

    // Stop this isolated app, then confirm the seeded legacy cache migrated.
    const stopped = killOwnedArlet();
    const appExited = await waitForArletExit();
    check(
      "isolated app process stops before cache verification",
      appExited && stopped.failures.length === 0,
      { appExited, ...stopped },
    );
    const legacyDb = path.join(dataDirs().data, "arlet-library.db");
    const db = new DatabaseSync(
      path.join(dataDirs().local, "arlet-library.db"),
      {
        readOnly: true,
      },
    );
    const version = db.prepare("PRAGMA user_version").get().user_version;
    // Schema 3 stores each page's item bytes; a page left at 0 was not filled.
    const pagesWithoutSize = db
      .prepare(
        `SELECT COUNT(*) AS count FROM music_pages p
         WHERE p.item_bytes = 0 AND EXISTS (
           SELECT 1 FROM music_page_items i WHERE i.scope = p.scope
             AND i.section = p.section AND i.cursor = p.cursor)`,
      )
      .get().count;
    db.close();
    check(
      "isolated legacy cache moved to local data and migrated to schema 3",
      version === 3 && pagesWithoutSize === 0 && !fs.existsSync(legacyDb),
      {
        version,
        pagesWithoutSize,
        legacyLeft: fs.existsSync(legacyDb),
      },
    );

    endPhase("close and quit");

    // Hosted-token cases start fresh apps, so they run once the main app has
    // stopped (a single-instance app cannot be relaunched while it runs).
    if (launchChecks) {
      await runHostedTokenChecks({
        check,
        tokenFixture: hostedTokenFixture,
        profileRoot: profile.root,
        artifactDir,
      });
      await runRelaunchChecks({
        check,
        tokenFixture: hostedTokenFixture,
        profileRoot: profile.root,
      });
      endPhase("launch checks");
    } else {
      check(
        "the hosted-token, minimum-version and relaunch checks are skipped in a focused run",
        true,
        { skipped: "add --launch-checks to run them" },
      );
    }
  } catch (error) {
    const native = profile
      ? readTestLog()
          .split(/\r?\n/u)
          .filter((line) => line.includes("[native] "))
          .slice(-4)
      : [];
    if (interrupted) {
      check(
        "native E2E was not interrupted",
        false,
        "run interrupted by the user",
      );
    }
    check("native E2E completes", false, {
      error: String(error?.stack ?? error?.message ?? error),
      native,
      spawnError: childSpawnError?.message ?? null,
      childExit: child?.exitInfo ?? null,
    });
  } finally {
    try {
      page?.close();
    } catch (error) {
      check(
        "DevTools connection closes",
        false,
        String(error?.message ?? error),
      );
    }
    if (profile) {
      try {
        webviewDiagnostics = collectWebViewDiagnostics(startedAt);
        saveJson(artifactDir, "webview-diagnostics.json", webviewDiagnostics);
        check(
          "WebView2 runtime and startup diagnostics are collected",
          webviewDiagnostics.status === 0 &&
            webviewDiagnostics.runtimes.length > 0,
          {
            status: webviewDiagnostics.status,
            runtimeCount: webviewDiagnostics.runtimes.length,
            isolatedProcessCount: webviewDiagnostics.processes.length,
            eventLogCount: webviewDiagnostics.eventLogs.length,
            eventCount: webviewDiagnostics.events.length,
            error: webviewDiagnostics.error,
          },
        );
      } catch (error) {
        webviewDiagnostics = {
          error: String(error?.message ?? error),
          collectedAt: new Date().toISOString(),
        };
        check(
          "WebView2 diagnostics collected",
          false,
          webviewDiagnostics.error,
        );
      }
    }
    if (child) {
      try {
        appProcessRecord = readAppProcessRecord() ?? appProcessRecord;
        const stopped = killOwnedArlet();
        const appExited = await waitForArletExit();
        if (!appExited || stopped.failures.length) {
          check("isolated app process stops before profile cleanup", false, {
            appExited,
            ...stopped,
          });
        }
      } catch (error) {
        check("isolated app process stops before profile cleanup", false, {
          error: String(error?.message ?? error),
        });
      }
    }
    // The fixture closes last, after the apps above were stopped.
    if (hostedTokenFixture) {
      try {
        hostedTokenCleanup = await hostedTokenFixture.close();
        check(
          "throwaway signing key and fixture server are removed",
          hostedTokenCleanup.serverStopped && hostedTokenCleanup.keyRemoved,
          hostedTokenCleanup,
        );
      } catch (error) {
        check(
          "throwaway signing key and fixture server are removed",
          false,
          String(error?.message ?? error),
        );
      }
    }
    if (runKeyMayExist) {
      try {
        clearE2eRunKey();
      } catch (error) {
        check(
          "E2E startup registry key is cleared",
          false,
          String(error?.message ?? error),
        );
      }
    }
    if (foreground) {
      try {
        const summary = await foreground.stop();
        saveJson(artifactDir, "foreground.json", summary);
        check(
          "background launch: Arlet never became the active window or covered it",
          summary.samples > 0 &&
            !summary.exitedEarly &&
            summary.maxGapMs <= summary.gapLimitMs &&
            summary.arletSamples === 0 &&
            summary.aboveSamples === 0,
          summary,
        );
      } catch (error) {
        check(
          "foreground monitor stops and reports",
          false,
          String(error?.message ?? error),
        );
      }
    }
    releaseDisplay?.();
    if (profile) {
      try {
        const testLog = readTestLog();
        if (testLog)
          fs.writeFileSync(path.join(artifactDir, "arlet.log"), testLog);
      } catch (error) {
        check(
          "native log is copied to artifacts",
          false,
          String(error?.message ?? error),
        );
      }
    }
    try {
      fs.writeFileSync(
        path.join(artifactDir, "browser-process.log"),
        `STDOUT\n${childOutput.stdout}\nSTDERR\n${childOutput.stderr}\n`,
      );
    } catch (error) {
      check(
        "browser process output is saved",
        false,
        String(error?.message ?? error),
      );
    }
    if (profile) {
      let livePids;
      let processCheckError;
      try {
        livePids = ownedProcessPids().filter((pid) => processAlive(pid));
      } catch (error) {
        processCheckError = String(error?.message ?? error);
      }
      if (processVerificationFailed || processCheckError) {
        check(
          "isolated profile is removed after app exit",
          false,
          `unable to verify app processes; marked profile retained at ${profile.root}: ${processCheckError ?? "a tasklist or CIM identity check failed earlier"}`,
        );
      } else if (livePids.length) {
        check(
          "isolated profile is removed after app exit",
          false,
          `Arlet process(es) ${livePids.join(", ")} are still running; marked profile retained at ${profile.root}`,
        );
      } else {
        try {
          profile.cleanup();
          check("isolated profile is removed after app exit", true);
        } catch (error) {
          check(
            "isolated profile is removed after app exit",
            false,
            `${String(error?.message ?? error)}; marked profile retained at ${profile.root}`,
          );
        }
      }
    }
  }

  if (
    interrupted &&
    !checks.some((entry) => entry.name === "native E2E was not interrupted")
  ) {
    check(
      "native E2E was not interrupted",
      false,
      "run interrupted by the user",
    );
  }

  let binary = { path: path.relative(root, EXE), sha256: null };
  try {
    binary.sha256 = crypto
      .createHash("sha256")
      .update(fs.readFileSync(EXE))
      .digest("hex");
  } catch (error) {
    check(
      "release binary is available for report",
      false,
      String(error?.message ?? error),
    );
  }
  const checkout = releaseCheckoutState();
  const dirty = checkout.dirtyWorktree;
  const report = {
    passed: checks.length > 0 && checks.every((entry) => entry.passed),
    finishedAt: new Date().toISOString(),
    startedAt,
    commit: checkout.commit,
    dirtyWorktree: dirty,
    host: `${os.type()} ${os.release()} ${os.arch()}`,
    platform: process.platform,
    sshSession: isSshSession(),
    binary,
    e2eBuild: buildProof ?? null,
    tokenMode,
    selectedScenarios,
    completedScenarios,
    scenarioCount: selectedScenarios.length,
    fullSuite,
    releaseProofEligible:
      fullSuite &&
      !scenarioSelectionError &&
      process.platform === "win32" &&
      !isSshSession() &&
      !dirty &&
      buildProof?.feature === "e2e" &&
      buildProof?.commit === checkout.commit &&
      buildProof?.dirtyWorktree === false &&
      buildProof?.sha256 === binary.sha256,
    scenarioSelectionError,
    musicFixtureSeed: MUSIC_FIXTURE_SEED,
    musicRuntimeCapabilities,
    launchChecks,
    skippedChecks: checks
      .filter((entry) => entry.skipped)
      .map((entry) => entry.name),
    scenarioDurations,
    staleFolders: staleFolders ?? null,
    startup: {
      debugPort: DEBUG_PORT ?? null,
      browserArguments: startupArguments,
      webviewBrowserArguments,
      webviewDataDirectory: profile ? path.join(profile.root, "webview") : null,
      profileRoot: profile?.root ?? null,
      childPid: child?.pid ?? null,
      appProcessRecord: appProcessRecord ?? null,
      spawnError: childSpawnError?.message ?? null,
      childExit: child?.exitInfo ?? null,
      webviewDiagnostics: webviewDiagnostics
        ? "webview-diagnostics.json"
        : null,
      processOutput: "browser-process.log",
      // Requests the fixture answered, by mode. No token or key is recorded.
      hostedTokenRequests: hostedTokenFixture?.requests ?? null,
      hostedMinimumVersionRequests: hostedTokenFixture?.minimumRequests ?? null,
      minimumPolicyRequestPath:
        hostedTokenFixture?.minimumPolicyRequestPath ?? null,
      hostedTokenCleanup,
    },
    checks,
  };
  saveJson(artifactDir, "report.json", report);
  process.off("SIGINT", onInterrupt);
  process.off("SIGBREAK", onInterrupt);
  const slowest = Object.entries(scenarioDurations)
    .sort(([, left], [, right]) => right - left)
    .slice(0, 10)
    .map(([phase, ms]) => `${phase} ${(ms / 1000).toFixed(1)}s`);
  if (slowest.length) {
    console.log(`[e2e-app] slowest: ${slowest.join(", ")}`);
  }
  if (report.skippedChecks.length) {
    console.log(
      `[e2e-app] ${report.skippedChecks.length} check(s) skipped: ${report.skippedChecks.join(", ")}`,
    );
  }
  console.log(`[e2e-app] artifact: ${path.relative(root, artifactDir)}`);
  if (!scenarioSelectionError) {
    pruneOldRuns(path.join(root, "e2e-artifacts"), stamp, keepRunCount());
  }
  if (!report.passed) fail("one or more checks failed");
}

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
