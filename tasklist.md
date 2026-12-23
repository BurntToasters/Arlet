# Arlet Project Tasklist & Context

This document tracks our progress through the Arlet `docs/history/plan.md` architecture brief to easily pick up where we left off.

## 📌 Status (2026-12-22 — read first)

`v0.5.0` is the latest stable release. `0.5.1-beta.1` is in progress on
`next-0.5.1` (`package.json` and `src-tauri/tauri.conf.json`): the fixes from
the 2026-12-22 audit of `v0.5.0`. It is planned as the only beta before
`0.5.1`. As of 2026-12-01,
`music-api.arlet.rosiecdn.win` resolves (CNAME to the DigitalOcean Spaces
CDN), and `musickit/arlet-token.json` is live (HTTP 200, keys `version`,
`token`, `signature`). `musickit/min-version.json` is live as of 2026-12-06: the stable minimum is
`0.0.0`, the beta minimum is `0.5.0-beta.1`, and its signature is verified.
The hosted token had 164 days left as of 2026-12-06.
Run `npm run sync-version` when the version changes.
0.3.0, 0.4.0, and 0.5.0 shipped; their items below are kept for history.

- [x] **0.3.0 performance:** virtualized library grid and Up Next, store
      subscriptions split by slice, sized artwork, batched ratings, WAL
      library cache with deferred compaction, and a smaller startup bundle.
- [x] **0.3.0 UI polish and accessibility:** detail headers and disc groups,
      card actions, skeletons, Now Playing controls, tint and fullscreen,
      copy link, success toasts, About section, keyboard and screen-reader
      fixes.
- [x] **0.3.0 discovery:** artist and album shelves, search suggestions,
      recent searches, top result, `See all`, Browse genres and city/daily
      charts, Radio genres and live text, Home additions, curator pages.
- [x] **0.3.0 audit round:** shared response parsing, next-page validation,
      safer cache writes, async link opening, test artifact pruning.
- [x] **0.2.5: update dialog readability.** `09-update-modal.css` makes the
      dialog 94% solid and darkens the scrim behind it (42% with blur), so
      the release notes read clearly under every window material. Check
      light and dark themes once more during the beta.3 manual pass.

Next, in order:

- [x] **Wave D:** library sort/filter, multi-select, drag to playlist,
      shortcut overlay, taskbar thumbnail buttons, tray tooltip, launch at
      startup, mini player. Done: shipped in beta.6.
- [ ] **Wave E:** Phase 0 matrix and CSP narrowing (see the Phase 0 item
      below), DPI and high-contrast checks.

Before beta.3 ships:

- [ ] **Real-account check of discovery:** artist and album shelves, search
      suggestions, Browse charts and genres, Radio genres, and curator pages
      on a real Apple Music account. The E2E fixture does not cover live
      Apple data.
- [ ] **Release VM `.env`:** set `GPG_RELEASE_FINGERPRINT` (full release key
      fingerprint, or a long `GPG_KEY_ID`). `release:draft` checks it before
      the build and stops the release if it is missing or too short. Also
      confirm `MUSICKIT_DEVELOPER_TOKEN`, updater key and password,
      `AZURE_*`, `GPG_KEY_ID`, and `AFTER_PACK_LOC` are set.
- [ ] **Hosted token setup (0.5.0-beta.1):** create the Space and the CDN
      endpoint for `music-api.arlet.rosiecdn.win` (7-day edge TTL), a Spaces
      key limited to that bucket, and the `ARLET_TOKEN_*` keys in `.env`.
      Install doctl on the release VM and run `doctl auth init` with a
      CDN-only token. Then `npm run token:publish` and `npm run token:check`.
- [ ] **Token expiry calendar:** the weekly canary's `hosted-token` job fails
      below 45 days left. Put the hosted token's expiry on the calendar too,
      and run `npm run token:publish` before it lapses.

Before beta.6 ships:

- [ ] **Manual desktop checks:** taskbar thumbnail buttons (hover,
      Prev/Play/Next), tray tooltip text, and launch at startup through
      the real Run key after a Windows sign-in, on a signed release build.

The Preact shell, library, search, browse, radio, playlists, queue, SMTC, and
window materials are implemented; the 2026-09-11 notes below are history.

- [x] **Pre-release audit fixes (2026-10-02):** release token embedding
      (`build.rs` + `token_policy.rs`), log-truncation crash, registry Windows
      build lookup (no PowerShell), SMTC dispose scoped to the main window +
      timeline, corrupt-settings backup fallback, SQLite cache joins/batching,
      playback-tick render channel, Music User Token redaction, controller
      split, unused dialog/notification plugins removed, periodic update
      checks, guarded `release:finalize`, Windows Clippy in CI, native E2E
      (`npm run test:e2e:app`).
- [x] **Long-term audit fixes (2026-10-03):** SQL plugin replaced by fixed Rust
      cache commands with schema migrations; Rust toolchain pinned (1.98.1);
      offline cached library; Settings → Support (diagnostics report,
      open-source licenses); fail-closed license gate; native E2E in CI; 429
      retry and catalog language; token-expiry notice; `base.css` split;
      list virtualization; WebView2 crash recovery.
- [x] **Test policy (2026-10-12):** app behaviour is tested end to end only.
      The Vitest suite is removed; lint, typecheck, release-tooling script
      tests, and Rust tests remain.
- [ ] **Phase 0 matrix still open:** full protected track, seek, skip,
      20 consecutive tracks, 2-hour session, logout/relogin
      (`docs/MUSICKIT_TAURI_FEASIBILITY.md`). Run it on a signed release
      build before publishing. Export the observed network surface in the
      same run, then narrow the provisional CSP from it: the `*.apple.com`
      connect wildcard, `style-src 'unsafe-inline'`, and scripts to the
      `/musickit/` path (`docs/SECURITY.md`).
- [ ] **Release VM `.env`:** MusicKit mint inputs (or a pasted
      `MUSICKIT_DEVELOPER_TOKEN`), `ARLET_TOKEN_*` publish keys, updater key +
      password, `AZURE_*`, `GPG_KEY_ID`, `AFTER_PACK_LOC`.
      Back up the updater key offline.

- [x] **Final app icon:** `src-tauri/icons` holds the production icons.
- [ ] **Token expiry calendar:** the hosted token caps at 6 months;
      republish it with `npm run token:publish` before it expires (see above).

## 0.5.1 backlog

Confirmed, deferred:

- [x] A reload does not refetch the hosted token outside the 14-day expiry window (needed for key rotation). Done: `get_developer_token` takes `refresh`, used by `src/app/session-health.ts`.
- [x] `hosted_token::token` awaits the minimum-version policy, then the token, in sequence; fetch both at once. Done in `src-tauri/src/hosted_token.rs`.
- [x] `library_cache` commands are synchronous bodies under `#[tauri::command(async)]`. Done: they run on blocking threads (`off_runtime`).
- [x] `OnDefaultDeviceChanged` takes a lock and releases a device inside the callback. Done: the callbacks only forward to a watcher thread (`system_events.rs`).
- [x] Ctrl+K while already on Search navigates to an empty query and clears results. Done in `src/app/open-search.ts`.
- [x] Playback errors are hidden at narrow window widths. Done in `src/styles/base/13-responsive.css`.
- [x] `src/musickit/errors.ts` maps any message containing "token" and "invalid" to `TOKEN_EXPIRED`. Done: `APPLE_TOKEN_PATTERN`.
- [x] Copy case drift: "Play Next" in `SelectionBar.tsx`, "Play next" in menus. Done: both say "Play next".

Unverified (reported by the audit, not re-read):

- [x] Offline states on Browse, Radio, Search and Curator. Done: `OfflineState` in `src/views/CatalogPage.tsx`.
- [x] Two focus traps when an update dialog opens over another dialog. Done: key layers in `src/components/use-modal-dialog.ts`.
- [x] `LibraryView` re-renders on a rating change. Done: it reads ratings only with the Favorites filter.
- [x] Refresh buttons lose focus. Done: page Refresh buttons use `aria-disabled`.
- [x] One failed id chunk fails a whole catalog lookup. Done: `library-detail.ts`, `curators.ts`, and `activities.ts` keep the rest.
- [x] Cache rows have no schema version. Done: `ROW_FORMAT` in `library_cache.rs`.
- [x] Stable-forbidden environment switches without a consumer. Done in `scripts/release-policy.cjs`.
- [x] `lint-comments.mjs` on a missing path. Done: it fails.
- [x] Release preflight trims the hosted token before checking it. Done: `release-preflight.js` rejects whitespace.

Added in the 2026-12-06 pre-stable audit:

**Rust**

- [x] Library cache corruption is handled only at open (`library_cache.rs`); later read errors are not recovered. Done: `recovering`.
- [x] Each page write rescans its section.
- [x] Sign-out leaves rows in free pages of the cache file. Done: `secure_delete` and a WAL truncate.
- [x] A partial media-session setup leaks handlers (`windows_media.rs`). Done: `Session` removes them on drop.

**Security**

- [x] `paste_clipboard_text` has no Rust-side gate. Done: foreground check in `clipboard_paste.rs`.
- [x] The Phase 0 diagnostic command and `allow-set-size` ship in the release capability. Done: added at runtime in `main.rs` for development and E2E builds only.
- [x] The logging list in `docs/SECURITY.md` is out of date. Done there.

**Playback**

- [x] A queue-row click writes back a stale queue snapshot (`playback.ts`). Done: `playQueueItem` reads MusicKit's queue again.
- [x] A failed queue refill still consumes its chunk. Done: `queue-continuation.ts` retries first.
- [x] `session.refilling` has four writers. Done: replaced by `holds` in `queue-continuation.ts`.
- [x] The restricted-content Play error carries no `reason`. Done: `CONTENT_RESTRICTED` in `playback-play.ts`.
- [x] Songs dropped by a content restriction stay in `session.collection` and `startHistory`. Done in `playback-play.ts`.

**UI**

- [x] "Update channel in use" shows Stable before the first update check. Done: it shows "Not checked yet".
- [x] The update-ready prompt is hidden in the mini player. Done: `MiniPlayer.tsx` shows a hint; the dialog waits for the full window.
- [x] The reset dialog copy understates what a reset clears. Done in `ResetSettingsDialog.tsx`.
- [x] The support report copy overstates how much is redacted. Done in `SettingsView.tsx`.

**Tooling**

- [x] `session-restore` is not enforced as the last scenario in custom E2E scenario lists. Done: `e2e-app.js` runs them in registry order.
- [x] `release-policy.cjs` has five dead override names. Done.
- [x] `docs/RELEASE.md` and `docs/TESTING.md` have drifted from the scripts. Done.
- [x] Per-file `.asc` signatures are checked for presence only, not verified. Done in `verify-release-draft.js`.
- [x] Nothing checks the live updater feed on a schedule. Done: `.github/workflows/weekly-checks.yml`.
- [x] `sync-version` leaves the CHANGELOG downloads table mis-padded; `prettier` must re-pad it. Done: `padTable` in `sync-version-helpers.js`.

**Other**

- [x] Pins have the same failed-read overwrite as settings had (`src/app/pins.ts`: a failed read becomes an empty list that is then saved). Done: `controller-pins.ts` refuses to save after a failed read.
- [x] Defer app reloads while an update is downloading. Done: `reloadAfterDownload`.

Hand checks, on a signed build:

- [ ] Taskbar thumbnail buttons after a tray hide and show, and after an Explorer restart.
- [ ] A maximized window moved to a second monitor.
- [ ] A closed lid on a docked laptop.
- [ ] Unplugging headphones.
- [ ] Arlet's and WebView2's media entries in the Windows media flyout.
- [ ] Title bar drag after a quick click.
- [ ] Whether a favorited song shows up in Apple's Favorite Songs playlist.

## 0.6.0

- [ ] Keyboard pane switching and more shortcuts.
- [ ] Add songs to several playlists at once.
- [ ] Pins for albums and artists.
- [ ] Split `src/app/playback.ts` (no behaviour change).
- [ ] A sign-in window made by Arlet (the popup gap in `docs/SECURITY.md`).
      Needs a recorded session with a real account.
- [ ] Tighter network rules: the CSP narrowing in the Phase 0 matrix item
      above. Needs a recorded session with a real account.

## ✅ Phase 0 Scaffolding (Completed)

- [x] **Project Scaffolding:** Initialized Tauri v2 project with vanilla TypeScript and Vite.
- [x] **Zinnia Script Porting:** Replicated Zinnia's script architecture, `package.json` configurations, and Git hooks (e.g., `pre-commit`, `commit-msg`, `sync-version`).
- [x] **Rust Backend Scaffolding:** Implemented core backend modules (`logging.rs`, `settings.rs`, `window_fx.rs` for Mica/Acrylic), matching Zinnia's best practices.
- [x] **MusicKit Frontend Integration:** Created a minimal, isolated test UI.
  - Implemented strong domain typing (`Track`, `Album`, `PlaybackState`).
  - Created strict wrappers around MusicKit JS (`auth.ts`, `player.ts`, `events.ts`, `normalize.ts`).
  - Unit tested MusicKit normalizers and application state machine (Vitest).
- [x] **Security & Tooling:** Configured strict CSP allowing Apple Music domains, configured `vitest`, `eslint`, and `tsc` which are currently fully passing.

## ✅ Release Tooling Port (Completed 2026-09-11)

> Full port per owner decision. Arlet-native reimplementations (not verbatim
> copies — Zinnia is MPL-2.0, Arlet is GPL-3.0-only) of the Zinnia release
> architecture, scoped to Windows-only distribution (no 7-Zip, archive
> fixtures, shell-extension MSIX, macOS/Linux, or flatpak).

- [x] **Licenses:** `generate-npm-licenses.js` (8 entries OK),
      `generate-cargo-licenses.js` (530 entries; 44 unresolved texts = warning,
      `--require-complete` fail-closed gate for releases).
- [x] **Dist/session:** `dist-tools.js` (`clean`, `clean-release-artifacts`,
      `clean-all`, `list`), `release-session.js` (exact commit/toolchain/
      lockfile quality-gate + build-session proofs).
- [x] **Test gate:** `test-all.js` (typecheck → lint → format →
      node `--test scripts` → cargo fmt → clippy `-D warnings` → cargo test →
      offline built frontend smoke) — all green; live account, signing, and
      release-feed checks remain explicit external gates (see
      `docs/TESTING.md`).
- [x] **Windows build/sign:** `tauri-windows-build.js` (NSIS only),
      `launch-vs-devshell.ps1`, `setup-windows-artifact-signing.ps1`,
      `windows-artifact-sign.ps1`, `verify-windows-authenticode.ps1`.
- [x] **Release flow:** `release-warning.js`, `release-preflight.js` (branch +
      version-sync + updater-pubkey + `.p8`/dev-token leak gates),
      `ensure-draft-release.cjs`, `wait-for-draft-release.cjs`,
      `publish-release.cjs`, `gpg-sign.js`, `validate-updater-manifest.js`,
      `verify-release-draft.js`, `verify-release-published.js`,
      `run-release.js` (Windows-only).
- [x] **Maintenance:** `vi.js`, `npm-safe-update.mjs`, `cargo-safe-update.mjs`.
- [x] **Unblocked gate:** `npm run licenses` and therefore `npm run tauri:dev`
      work again (were `MODULE_NOT_FOUND`-broken by dead aliases).
- [x] **Hygiene fixed along the way:** `cargo fmt` normalization,
      3 clippy `needless_return` errors in `window_fx.rs`, repo-wide
      `prettier --write` (format:check was red on 12 pre-existing files).

## ✅ Phase 0 Prototype Hardening (Completed 2026-09-11)

- [x] `src/musickit/errors.ts`: `mapErrorToCode` per plan §19 (8 tests).
- [x] `src/platform/redact.ts`: frontend sensitive-value redaction mirroring
      `logging.rs` (3 tests); wired into `events.ts` error path and the
      Phase 0 diagnostics `log()` in `app-init.ts`.
- [x] `events.ts` no longer hardcodes `PLAYBACK_FAILED`.
- [x] Gates green: typecheck, eslint + comment-lint, prettier, vitest 29/29,
      `cargo test` 10/10 ×2, `cargo fmt --check`, `cargo clippy -D warnings`.

## ✅ Prod-Readiness Pass (Completed 2026-09-11)

> Everything below the manual gate. The Milestone 1 UI shell is deliberately
> held until the Phase 0 gate passes (plan §4: no full UI before proven
> protected playback; escape strategy keeps portable layers first).

- [x] **Signing wired:** `src-tauri/tauri.windows.conf.json` was dead config —
      `signCommand` moved into `tauri.conf.json` (`bundle.windows`), dead file
      removed, plan layout line corrected. Proven by a real
      `tauri build --bundles nsis` invoking the sign script per binary.
- [x] **Updater keypair:** generated; pubkey committed to `tauri.conf.json`,
      private key + password in gitignored `.env` (this machine only — back
      up offline, copy to release VM when cutting a release). Bundle build
      now exits 0 and emits `Arlet_0.1.0_x64-setup.exe` + `.sig`.
- [x] **Token abstraction:** `src/musickit/token.ts` (`DeveloperTokenProvider`;
      env provider for dev, HTTPS-service provider for prod) + 5 tests;
      `bootstrap.ts` takes an optional provider (default: env).
- [x] **Diagnostics for gate evidence:** `get_app_info` now returns
      os/arch/WebView2 version/debug flag (+ Rust test); Phase 0 UI logs the
      environment line at startup for pasting into the feasibility report.
- [x] **CI:** `.github/workflows/ci.yml` — PR trailer policy, Ubuntu quality
      gate (`test:all` + version-sync check), unsigned Windows
      x64/ARM64 `--no-bundle` smoke builds, npm + cargo audits, `ci-gate`
      aggregator. Holds no secrets/keys by design.
- [x] **Docs:** `docs/RELEASE.md` (operator flow), `docs/SECURITY.md`
      (capabilities/CSP/tokens/logging/signing),
      `docs/WINDOWS_MEDIA_INTEGRATION.md` (Milestone 4 target spec, deferred);
      `ARCHITECTURE.md` updated (scripts, CI, new modules).

## ✅ Icon Workflow (Completed 2026-09-11)

> Ported from postal-snap's `icons:normalize` pattern (Arlet-native
> implementation; postal-snap is MPL-2.0). Current art is Zinnia placeholder
> imagery pending the in-progress Arlet design.

- [x] Sources live in `src-tauri/icons/`: `app-icon.png` (desktop, moved from
      repo root via `git mv`) + optional `app-icon-macos.png` (padded macOS
      source; skipped with a warning until macOS builds exist).
- [x] `scripts/normalize-icons.js` (`icons:normalize`): regenerates derived
      icons via `tauri icon` in place, then copies only `icon.icns` from a
      staging run of the macOS source. No other script may invoke it.
- [x] `scripts/normalize-icons.test.js` (5 tests via `test:scripts`,
      wired into `test:all`): explicit-only wiring, source layout, fail-fast
      on missing source, macOS skip + icns-only-copy paths with cleanup.
- [x] Verified live `tauri icon` to a temp dir (full set generated, exit 0);
      committed art untouched. When the new design lands, drop in the
      source(s) and run `npm run icons:normalize`.

## ✅ Audit + AFTER_PACK_LOC Restore (Completed 2026-09-11)

- [x] **Updater loop closed:** audited the v2 updater source — NSIS updates
      run the `-setup.exe` itself (no `.nsis.zip`), so exe + exe.sig is the
      complete artifact set. Added `generate-updater-manifests.js`
      (`release:updater-manifests`, 6 tests): versioned `latest-windows-*.json`
      from signed installer pairs, fail-closed, proven with the real Tauri
      `.sig`. Wired before signing; draft verification now requires both.
- [x] **AFTER_PACK_LOC restored:** my mistake — it is the archive mirror, not
      a dead var. Ported `post-release-assets.js` + `finalize-release-assets.js`
      (6 tests): boundary-checked (absolute, non-symlink, outside repo, not
      release/), atomic staging + hash verify + rollback, beta skip policy,
      stable-requires-mirror gate. `release:win:continue` ends with
      `release:finalize` (mirror → reset → clean); proven live against a temp
      archive. `.env.example` entry restored.
- [x] **Redaction parity:** Rust `redact_sensitive` only replaced the first
      token per entry — now loops like the frontend helper, with a
      multi-token test on both sides.
- [x] **No dual signatures:** in-build `signCommand` is primary; the
      post-build pass takes `-SkipIfSigned` (verified against a signed
      system binary).
- [x] **Missing styles:** `src/styles/` was empty while `index.html` linked
      both sheets — added minimal Phase 0 `tokens.css` + `base.css` per plan
      §7.3 (tokens, focus visibility, reduced motion); `vite build` bundles
      them.
- [x] **Warts:** RELEASE.md flow no longer double-runs preflight, added
      `validate:updater` script name, ARCHITECTURE.md scripts table current.

## ✅ Phase 0 Gate Session Tooling (Completed 2026-09-11)

- [x] `src/phase0/gate-session.ts`: plan §4.2 checklist (23 items), session
      timer, fetch + PerformanceObserver host capture, feasibility +
      network-surface markdown export, clipboard helper.
- [x] Phase 0 UI wired: matrix checkboxes (sessionStorage), copy buttons,
      session duration + failure capture in diagnostics.
- [x] `scripts/phase0-preflight.js` (`phase0:preflight`, `phase0:gate`):
      token presence check (never prints value), toolchain + Windows/WebView2
      versions for the feasibility report.
- [x] Tests: `gate-session.test.ts`, `lifecycle.test.ts`, `player.test.ts`,
      `phase0-preflight.test.js`; `get_app_info` includes `rustc_version` +
      `windows_build`.
- [x] Vite `envDir` is the repo root. MusicKit token is `MUSICKIT_DEVELOPER_TOKEN`
      in `.env`, served by a debug-only Tauri command (not a `VITE_` var).
- [x] Consecutive 20-track queue: search limit 25, **Queue 20 consecutive**,
      skip next/prev over the queued results.
- [x] Lifecycle diagnostics: visibility, focus, online/offline, audio device
      change logged into the Phase 0 console.

## ✅ Phase 0 Diagnostic Webview + Preview Detection (Completed 2026-09-11)

- [x] Unprivileged `music.apple.com` webview (`music_diagnostic.rs`, plan §4.3):
      zero permissions, `local: false`, remote URL scoped to Apple Music.
      Opens from the Phase 0 UI even if MusicKit init fails. No DOM scrape,
      no script injection.
- [x] Preview vs full: `classifyPlaybackKind` + now-playing **Playback kind**
      label. `normalizeTrack` prefers catalog `durationInMillis` over the
      30s preview `playbackDuration`.
- [x] Tests: `preview.test.ts`, extra `normalize.test.ts` case, capability
      JSON asserts in `music_diagnostic.rs`.

## ✅ Phase 0 Token Mint Helper (Completed 2026-09-11)

- [x] `scripts/mint-musickit-token.js` (`phase0:mint-token`): ES256 JWT from
      `MUSICKIT_TEAM_ID` / `MUSICKIT_KEY_ID` / `MUSICKIT_P8_PATH`. `.p8` must
      be outside the repo. Writes `MUSICKIT_DEVELOPER_TOKEN` into `.env`;
      never prints the JWT or private key.

## ⏳ Phase 0 Manual Feasibility Gate (Next Steps — needs owner)

> **Goal:** Prove or disprove reliable full Apple Music subscriber playback in Evergreen WebView2 before investing in the full UI.

- [ ] Copy `.env.example` keys into `.env` and either paste a developer JWT
      as `MUSICKIT_DEVELOPER_TOKEN`, or set `MUSICKIT_TEAM_ID`,
      `MUSICKIT_KEY_ID`, and `MUSICKIT_P8_PATH` (absolute path **outside**
      the repo) then `npm run phase0:mint-token`.
- [ ] Run `npm run phase0:preflight` (or `npm run phase0:gate` to preflight then launch).
- [ ] Launch the app via `npm run tauri:dev` if not using `phase0:gate`.
- [x] Optional without a developer token: **Open music.apple.com diagnostic**
      — verified 2026-09-11: unprivileged window loads Apple Music web UI.
      Still needs owner Apple ID sign-in to test full tracks.
- [x] MusicKit Sign In popup: Tauri 2 was swallowing `window.open`. Main
      window is now created from Rust with `on_new_window` allowing only Apple
      auth hosts. Restart `npm start` and Sign In should show Apple's sheet.
- [ ] Click "Sign In" to authorize your Apple Music account.
- [ ] Search a catalog term with at least 20 songs, then **Queue 20 consecutive**.
      Clicking a result queues from that index so skip next/prev can be tested.
- [ ] Work through the **Feasibility Matrix** checklist in the app UI as you
      verify each case (session timer + track counter help the 20-track / 2-hour
      cases).
- [ ] Verify the following functionality:
  - Full playback (not just 30-second previews).
  - Seeking, volume control, and skipping.
  - 20+ consecutive tracks without DRM/Media errors.
- [ ] Click **Copy feasibility report** and paste into
      `docs/MUSICKIT_TAURI_FEASIBILITY.md` (fill Windows build + Node/Rust
      lines if blank).
- [ ] Click **Copy network surface** and paste into
      `docs/MUSICKIT_NETWORK_SURFACE.md`; tighten CSP in `tauri.conf.json` if
      new hosts appear.

## 🚀 Milestones

_See `docs/history/plan.md` for full milestone details. "Implemented" means code exists;
protected playback still needs the Phase 0 matrix._

- [x] **Milestone 1:** Core structure (navigation, window management, shell) — implemented
- [x] **Milestone 2:** Playback & Queue (state sync, media session) — implemented
- [x] **Milestone 3:** User Library (albums, playlists, paged fetching, cache) — implemented
- [x] **Milestone 4:** OS Integration (SMTC with timeline, Acrylic/Mica/Solid) — implemented
- [x] **Milestone 5:** Polish & Performance (virtualized lists, offline cache, crash recovery)
- [x] **Milestone 6:** Release Engineering — tooling done; stable releases shipping
