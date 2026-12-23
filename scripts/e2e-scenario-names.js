// Ordered names of the native E2E scenarios. The runner's SCENARIO_REGISTRY
// must match this list exactly (names and order), and the release verifier
// requires every name here. Kept free of imports so release tooling can load it
// without the native E2E harness.
const SCENARIO_NAMES = Object.freeze([
  "playlist-playback",
  "song-navigation",
  "transport",
  "seek",
  "queue-edit",
  "clipboard-paste",
  "library-actions",
  "now-playing",
  "radio-artist",
  "unavailable",
  "layout",
  "pin-artwork",
  "desktop",
  "flows",
  "library-view",
  "shortcuts",
  "multi-select",
  "mini-player",
  "performance",
  "polish",
  "discovery",
  "artwork",
  "audit-fixes",
  "audit-regressions",
  "deep-regressions",
  "handoff-settings-regressions",
  "loader-robustness",
  "save-queue",
  "account-session",
  "catalog-extras",
  "musickit-parity",
  "ui-audit",
  "explicit-content",
  "cloud-resilience",
  "mandatory-update",
  "session-restore",
]);

export { SCENARIO_NAMES };
