# Architecture

Arlet is a [Tauri 2](https://tauri.app) app: a Preact + TypeScript + CSS
frontend backed by a Rust native layer. The application is a Windows-first
Apple Music client using MusicKit on the Web for subscription playback.

The current implementation decisions were approved by the owner on
2026-09-13: the Preact shell, Acrylic default with Mica/Solid fallback and a
user-selectable material, the persistent bottom player, the custom frameless
titlebar with native Snap Layout support, and the development-only diagnostics
drawer are intentional. Protected playback ships in the stable releases; some
Phase 0 matrix rows were never recorded (see
`docs/MUSICKIT_TAURI_FEASIBILITY.md`). Release builds download a signed
MusicKit developer token at launch (see `docs/SECURITY.md`).

```
frontend (src/, TS)  ──invoke()──▶  Rust commands (src-tauri/src/)
        ▲                                   │
        └────────── events ────────────────┘
```

## Backend (`src-tauri/src/`)

`main.rs` is glue only (state registration, builder, command registry). Logic is
split into focused modules:

| Module                 | Responsibility                                                                                                                                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commands.rs`          | App information, token serving, the Windows build check, the startup error dialog, and the async `open_support_page` / `open_about_link` / `open_subscribe_link` commands                                        |
| `hosted_token.rs`      | Release developer token: launch download from a fixed HTTPS URL, signature check, and the verified cache (`musickit-token.json`)                                                                                 |
| `token_policy.rs`      | Developer-token policy: ES256 JWT, integer `exp` not yet passed, no `origin` claim (hosted and debug tokens)                                                                                                     |
| `min_version.rs`       | Signed minimum-version policy: floors verified with the updater key, a cached copy, and the `UPDATE_REQUIRED` gate in release builds                                                                             |
| `library_cache.rs`     | SQLite library cache behind fixed, size-capped commands: WAL, a separate read-only connection for reads, immediate write transactions, schema migrations, rebuild of a damaged file, deferred VACUUM when sparse |
| `playback_session.rs`  | Local-only queue snapshot in two size-capped files (the song list, and the place in it), restored paused after restart                                                                                           |
| `webview_recovery.rs`  | Reloads/restarts after WebView2 process failures                                                                                                                                                                 |
| `pins.rs`              | Validated local playlist pins next to settings                                                                                                                                                                   |
| `clipboard_paste.rs`   | The single fixed command that reads clipboard text for the context-menu Paste action, only while Arlet is the foreground window                                                                                  |
| `windows_media.rs`     | System Media Transport Controls session and timeline                                                                                                                                                             |
| `system_events.rs`     | Pauses on suspend, on a lid close that turns the display off, and when the output device in use goes away; emitted as the media "pause" command                                                                  |
| `music_diagnostic.rs`  | Unprivileged `music.apple.com` webview (Phase 0 DRM probe), in development builds only                                                                                                                           |
| `auth_popup.rs`        | Main-window creation and Apple auth popup allowlist                                                                                                                                                              |
| `settings.rs`          | Settings load/save/reset with backup and startup parsing                                                                                                                                                         |
| `app_paths.rs`         | App data, config, log, and WebView2 folders, with the isolated profile root for native E2E builds                                                                                                                |
| `window_state.rs`      | Main window size, position, and maximized state                                                                                                                                                                  |
| `tray.rs`              | System tray (playback commands, Show, Quit), close-to-tray, and the quit and Windows shutdown paths that let the page save its queue                                                                             |
| `autostart.rs`         | Launch at startup through the per-user `Run` key, started with `--autostart`                                                                                                                                     |
| `background_launch.rs` | E2E background launch (`ARLET_E2E_BACKGROUND=1`): the window never activates and stays behind other windows                                                                                                      |
| `logging.rs`           | Opt-in (Debug Mode) rolling log with redaction; crash lines                                                                                                                                                      |
| `window_fx.rs`         | Windows Acrylic/Mica effects with Solid fallback                                                                                                                                                                 |
| `window_snap.rs`       | Native Windows Snap Layout maximize-button overlay                                                                                                                                                               |
| `mini_player.rs`       | Compact mini player: a size and always-on-top mode of the main window; the geometry is not saved                                                                                                                 |
| `thumbbar.rs`          | Taskbar thumbnail toolbar with Previous, Play/Pause, and Next, drawn at runtime                                                                                                                                  |

## Frontend (`src/`)

The shell uses Preact for component composition and hooks. `state.ts` remains a
small explicit application store; the controller owns MusicKit and persistence,
while diagnostics is a separate bounded store containing only sanitized values.
Views and components call the controller through the Preact context rather than
invoking native commands directly. Components that stay mounted subscribe with
`useAppSlices(...)`, which re-renders only when a named top-level slice changes
and types the result as a `Pick` of the state, so a slice that was not
requested cannot be read. A single field is read with
`useAppSelector(selector, equal?)`, which re-renders only when the selected value
changes under `equal` (default `Object.is`; `shallowEqual` is provided for
objects and arrays). Views select only the slices or fields they read, and no
component subscribes to the whole store. Playback position ticks replace
`state.playback` but are not a `playback` slice change: `useAppSlices` compares
that slice without `positionSeconds` and `durationSeconds`, and readers of
position use `usePlaybackPosition()`. Keep the playback slice out of shell-level
subscriptions, and keep the volume drag's per-input change to `playback.volume`
with settings persisted once the drag settles.

Views are route-level code split: `views/RouteView.tsx` loads Settings, Curator,
record label, activity, Browse, and Radio pages on demand through
`components/lazy.tsx` (`lazyView`). Each shows its skeleton while the chunk
loads and an EmptyState with retry if it fails. `UpdateReadyModal` loads
`ReleaseNotes` the same way. Routes are hash based; a curator page is
`#/curator/{id}?kind=apple|curator`, where `apple` reads an Apple editorial
curator and `curator` reads a curator.

### Module layout

| Path                                                                                           | Responsibility                                                                                                                                  |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.tsx`                                                                                     | Preact mount, router/store/controller creation, boot                                                                                            |
| `state.ts`                                                                                     | Explicit renderable application state, subscriptions, and reset helpers                                                                         |
| `state-types.ts`                                                                               | State types, including Browse, Radio, and Search paging (`SearchPagingState`); re-exported by `state.ts`                                        |
| `app/App.tsx`                                                                                  | Shell composition and development diagnostics wiring                                                                                            |
| `app/MediaSessionSync.tsx`                                                                     | Mirrors playback into the Windows media session                                                                                                 |
| `app/DevDiagnostics.tsx`                                                                       | Development diagnostics drawer; subscribes only while it is open                                                                                |
| `app/context.tsx`                                                                              | Preact contexts and application-state subscription                                                                                              |
| `app-init.ts`                                                                                  | Native environment, settings, and diagnostics startup                                                                                           |
| `app/controller.ts`                                                                            | Composition root: state wiring, the public `AppController` commands, and the `controller-*` modules                                             |
| `app/controller-support.ts`                                                                    | Shared response normalizers and error helpers, and the reload that waits for an update download                                                 |
| `app/controller-settings.ts`                                                                   | Settings persistence, the debounced volume save, and settings setters                                                                           |
| `app/controller-musickit.ts`                                                                   | MusicKit startup, recovery after a failed start, and the reload when the connection returns                                                     |
| `app/controller-playback.ts`                                                                   | Playback command wrappers that count as user activity for the unattended cap                                                                    |
| `app/controller-catalog.ts`                                                                    | Record label, activity, and curator loads, and the kept pages that Back shows at once                                                           |
| `app/controller-diagnostics.ts`                                                                | Diagnostics log and report clipboard writes                                                                                                     |
| `app/controller-pins.ts`                                                                       | Pinned playlists: local persistence, name/artwork resolution, and toggling                                                                      |
| `app/controller-account.ts`                                                                    | Sign-in, re-auth, sign-out, session expiry, and MusicKit authorization changes                                                                  |
| `app/pins.ts`, `app/settings.ts`                                                               | Parse and serialize pinned playlists; migrate persisted settings                                                                                |
| `app/library-cache-coordinator.ts`                                                             | Account-scoped library cache reads and writes for the controller                                                                                |
| `app/library-loader.ts`                                                                        | Composition root for Library, Home, and detail loading: cache-first, offline read-only mode                                                     |
| `app/library-loader-sections.ts`, `app/library-loader-home.ts`, `app/library-loader-detail.ts` | Library section lists and paging, Home shelves, and album, playlist, and artist details                                                         |
| `app/library-loader-folders.ts`, `app/library-loader-helpers.ts`                               | The playlist folder tree, and helpers the loaders share                                                                                         |
| `app/discovery.ts`                                                                             | Browse and radio loads (again after 15 minutes), shelf paging, radio stations, search, suggestions, and "See all" paging                        |
| `app/ratings.ts`                                                                               | Favorite, Dislike, and rating requests and their state, batched for the rows on screen                                                          |
| `app/playback.ts`                                                                              | Queue and transport commands over MusicKit; transport and playback modes                                                                        |
| `app/playback-play.ts`                                                                         | Play requests and `playTracks`, with the Play timing log                                                                                        |
| `app/queue-setup.ts`                                                                           | Provider queue setup shared by Play and Play next / Play later, so an insert waits for a Play                                                   |
| `app/restricted-drops.ts`                                                                      | Finds the songs MusicKit removed from the queue under a content restriction                                                                     |
| `app/playback-insert.ts`                                                                       | Play next and Play later: inserting tracks into the queue                                                                                       |
| `app/queue-continuation.ts`                                                                    | Refills the queue with the rest of a capped playlist as it plays, and brings it back after a failed Play                                        |
| `app/queue-memory.ts`                                                                          | Unplayed Play next and Play later songs, and the Keep, Clear, or Cancel question before a Play drops them                                       |
| `app/play-history.ts`                                                                          | History in Playing Next: songs heard in earlier queues of this session                                                                          |
| `app/playback-session.ts`                                                                      | Saves and restores the queue snapshot and the place in it through the Rust session commands                                                     |
| `app/stream-release.ts`                                                                        | Parks the queue and stops MusicKit after 1 minute paused, so the Apple Music stream lease is handed back to other devices                       |
| `app/idle-guard.ts`                                                                            | Pauses playback after 4 hours of playing with no pointer, key, wheel or playback command                                                        |
| `app/session-health.ts`                                                                        | Verifies a suspected Apple sign-in expiry with one rate-limited `/v1/me/storefront` probe; only a 401 or 403 marks the session expired          |
| `app/mini-player.ts`                                                                           | Entering and leaving the mini player, one transition at a time                                                                                  |
| `app/open-search.ts`, `app/use-online.ts`                                                      | Show Search with its field focused; the online-state hook                                                                                       |
| `app/collection-playback.ts`                                                                   | Shared start rules for albums, playlists, and song lists (start index, shuffle, Play timing)                                                    |
| `app/playlist-editing.ts`                                                                      | Search, create, and add to library playlists                                                                                                    |
| `app/sleep-timer.ts`, `app/shortcuts.ts`, `app/auto-skip.ts`, `app/queue-window.ts`            | Sleep timer, keyboard shortcut actions, skipping songs that fail on their own, and the first-batch queue window used by Play                    |
| `library/cache.ts`                                                                             | Client for the Rust library-cache commands (in memory outside the app); scope is the current account                                            |
| `components/`                                                                                  | Titlebar, sidebar, player, queue, artwork, and diagnostics UI                                                                                   |
| `components/QueueChoiceDialog.tsx`                                                             | The dialog for the queued songs question                                                                                                        |
| `components/lazy.tsx`                                                                          | `lazyView`: loads a route surface on demand, with loading and failed states                                                                     |
| `components/VirtualGrid.tsx`                                                                   | Virtualized card grid for the Library view                                                                                                      |
| `components/VirtualList.tsx`                                                                   | Virtualized song lists; lists at or below a small size render in full                                                                           |
| `components/CardActions.tsx`                                                                   | Card shell with the card's "..." action button and context-menu attributes                                                                      |
| `components/Skeleton.tsx`                                                                      | Labelled loading regions and shape placeholders                                                                                                 |
| `components/SearchSuggestions.tsx`, `components/SearchCards.tsx`                               | Search suggestion listbox and result tiles                                                                                                      |
| `components/VolumeControl.tsx`                                                                 | Volume slider with spoken values                                                                                                                |
| `components/context-target.ts`, `components/context-menu-items.ts`                             | Context-menu targets and the menu item model (items, separators, keyboard skipping)                                                             |
| `components/use-visible-ratings.ts`                                                            | Collects rating ids of mounted rows and requests them in one batch                                                                              |
| `components/window-fullscreen.ts`                                                              | Reads the main window's fullscreen state; reports false when unknown                                                                            |
| `views/`                                                                                       | Home, Library, detail, Search, Browse, Radio, Settings, record label, activity, and curator pages; `views/RouteView.tsx` picks one by route     |
| `views/CuratorView.tsx`                                                                        | Curator and Apple curator pages, with playlist groups and paged playlists                                                                       |
| `views/ArtistShelves.tsx`, `views/AlbumShelves.tsx`                                            | Artist pages (Top Songs, albums) and album shelves                                                                                              |
| `views/CatalogPage.tsx`                                                                        | Offline, signed-out, error, and loading states shared by the Apple Music catalog pages                                                          |
| `views/page-scroll.ts`                                                                         | Restores the scroll position on Back and Forward                                                                                                |
| `views/detail-meta.ts`, `views/detail-context.ts`                                              | Detail header facts (runtime, year, disc groups) and library or catalog origin                                                                  |
| `routing/router.ts`                                                                            | Hash routes (including `#/curator/{id}?kind=`) and browser-history navigation                                                                   |
| `musickit/`                                                                                    | All Apple SDK access, behind normalized types                                                                                                   |
| `musickit/bootstrap.ts`                                                                        | Script wait, reachability probe, and MusicKit configuration                                                                                     |
| `musickit/auth.ts`                                                                             | Authorize, unauthorize, and the signed-in check                                                                                                 |
| `musickit/events.ts`                                                                           | MusicKit event wiring and removal                                                                                                               |
| `musickit/player.ts`                                                                           | Transport, queue setup and reads, shuffle, repeat, autoplay, and bitrate                                                                        |
| `musickit/queue-edit.ts`                                                                       | Removing, reordering, and clearing queued songs                                                                                                 |
| `musickit/unresolved.ts`                                                                       | Retries a queue without the songs Apple cannot resolve                                                                                          |
| `musickit/normalize.ts`                                                                        | Apple resources to domain tracks, albums, and playlists                                                                                         |
| `musickit/catalog.ts`                                                                          | The request layer (language, retries, expiry), and catalog reads including Clean resolution                                                     |
| `musickit/search.ts`                                                                           | Catalog search: result groups in display order, page sizes, suggestions                                                                         |
| `musickit/browse.ts`                                                                           | Charts, shelves, and genres for Browse and Radio (page size `BROWSE_PAGE_LIMIT`)                                                                |
| `musickit/curators.ts`                                                                         | Curator and Apple curator pages, titled playlist groups, and playlist curator references                                                        |
| `musickit/activities.ts`                                                                       | Activity pages and their playlists                                                                                                              |
| `musickit/record-labels.ts`                                                                    | Record label pages                                                                                                                              |
| `musickit/replay.ts`                                                                           | The latest Replay summary for Home                                                                                                              |
| `musickit/stations.ts`                                                                         | Song and artist stations, and artist top songs                                                                                                  |
| `musickit/song-info.ts`                                                                        | The data behind Get info                                                                                                                        |
| `musickit/song-navigation.ts`                                                                  | A song's album and artist links, with shared lookups                                                                                            |
| `musickit/apple-link.ts`                                                                       | Checks an Apple Music link and says which page or station it names                                                                              |
| `musickit/live-metadata.ts`                                                                    | Live radio text and metadata, length-capped so a stream cannot fill the UI                                                                      |
| `musickit/response.ts`                                                                         | Shared readers for Apple response bodies (`findResourceArray`, `findNextValue`, `findTotal`), and `safeNextPath` for validating next-page paths |
| `musickit/library.ts`                                                                          | Library composition root: re-exports the `library-*` modules for the rest of the app                                                            |
| `musickit/library-pages.ts`                                                                    | Paged library reads, `LIBRARY_PAGE_LIMIT`, and batch-id limits                                                                                  |
| `musickit/library-detail.ts`                                                                   | Album, playlist, and artist detail reads                                                                                                        |
| `musickit/library-home.ts`                                                                     | Home recommendation groups and their normalization                                                                                              |
| `musickit/library-ratings.ts`                                                                  | Reads and writes ratings, favorites, and the `inFavorites` flag for songs, albums, and playlists                                                |
| `musickit/library-folders.ts`                                                                  | Playlist and playlist folder creation                                                                                                           |
| `musickit/library-mutations.ts`                                                                | Adding songs to a playlist and adding items to the library                                                                                      |
| `musickit/token.ts`                                                                            | Native token provider (env in debug, hosted token in release)                                                                                   |
| `musickit/preview.ts`                                                                          | Preview/full-track classification helper                                                                                                        |
| `musickit/errors.ts`                                                                           | Map failures to typed `AppErrorCode` values                                                                                                     |
| `library/view-options.ts`                                                                      | Library sort and filter options                                                                                                                 |
| `domain/`                                                                                      | Track, album, playlist, and error types                                                                                                         |
| `updater.ts`                                                                                   | Update checks, silent download, and install                                                                                                     |
| `diagnostics/`                                                                                 | Sanitized bounded store, native adapter, lifecycle/network hooks, and the support report                                                        |
| `platform/window.ts`                                                                           | Window controls, title bar drag, and Snap Layout bounds                                                                                         |
| `platform/mini-player.ts`                                                                      | Native mini player commands                                                                                                                     |
| `platform/windows-media.ts`                                                                    | Windows media session and timeline updates                                                                                                      |
| `platform/settings.ts`                                                                         | Settings commands, theme, and window material                                                                                                   |
| `platform/pins.ts`                                                                             | Pinned playlist commands                                                                                                                        |
| `platform/playback-session.ts`                                                                 | Saved queue commands                                                                                                                            |
| `platform/serial.ts`                                                                           | Runs file saves one at a time, in call order                                                                                                    |
| `platform/account-data.ts`                                                                     | Fences account data across a change of Apple ID                                                                                                 |
| `platform/min-version.ts`                                                                      | Minimum-version policy poll                                                                                                                     |
| `platform/support.ts`                                                                          | Support, About, and Subscribe links                                                                                                             |
| `platform/quit.ts`                                                                             | Quit, after the page saves its queue                                                                                                            |
| `platform/redact.ts`                                                                           | Sensitive-value redaction                                                                                                                       |
| `phase0/`                                                                                      | Feasibility checklist, network capture, lifecycle probes, reports                                                                               |
| `styles/`                                                                                      | `tokens.css` plus `base.css`, an ordered index of `styles/base/*`                                                                               |

### Apple Music Integration

MusicKit on the Web is the playback authority. The app uses:

- MusicKit JS CDN for the player runtime
- Apple Music API for catalog/library queries
- Apple's authorization flow for subscriber access

The `musickit/` directory wraps all Apple SDK interactions behind normalized
interfaces so the rest of the app never handles raw MusicKit objects. The
developer token always comes from Rust: debug builds read `.env` at runtime,
release builds serve the signed token that `hosted_token.rs` downloads and
verifies at launch.

## Testing

- Frontend: end to end only, through the native E2E below. There is no
  frontend unit suite; lint and typecheck cover the rest.
- Release tooling: `npm run test:scripts` (Node's test runner) covers the
  changelog parser, updater manifests, signer pinning, and release rules.
- Backend: `cargo test`; unit tests live beside each module, including command
  validation and Windows-targeted code paths where practical.
- Native E2E artifacts: each run writes to its own folder under `e2e-artifacts/`,
  and `scripts/e2e-app.js` keeps only the newest run folders.
- Full gate: `node scripts/test-all.js` (version sync, the `webview2-com`
  version check, typecheck, lint, format, script tests, cargo fmt, Clippy
  `-D warnings`, cargo test, and the offline build smoke). With
  `--require-clean-proof`, which release preparation passes, it also runs the
  native E2E.
- Native E2E: `npm run test:e2e:app` (Windows) builds a release binary and
  drives the real app over WebView2's DevTools Protocol; see
  `docs/TESTING.md`. Titlebar, material, DPI, protected playback, and
  lifecycle behavior still need manual Windows validation.

## Release automation (`scripts/`)

Node.js is the build/release control plane; the shipped app never requires
Node. Arlet-native scripts inspired by Zinnia's architecture (Windows-only):

| Area               | Scripts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Licenses           | `generate-npm-licenses.js`, `generate-cargo-licenses.js`, `license-texts.js` → `public/` (gitignored)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Quality/session    | `test-all.js`, `test-e2e.js` (offline smoke), `release-session.js`, `dist-tools.js`, `lint-comments.mjs`, `check-webview2-com.cjs`, `check-tauri-alignment.mjs`, `check-changelog.cjs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Native E2E         | `e2e-app.js` (runner), one `e2e-*.js` file per scenario group, `release-e2e-report.js` (`release:verify:e2e`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Windows build/sign | `tauri-windows-build.js`, `launch-vs-devshell.ps1`, `setup-windows-artifact-signing.ps1`, `windows-artifact-sign.ps1`, `artifact-signing-tools.ps1`, `verify-windows-authenticode.ps1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Release flow       | `release-policy.cjs` + `release-preflight.js` (stable override, `.p8`/dev-token leak gates, and the live hosted token), `publish-musickit-token.js` (`token:publish`, `token:check`), `release-warning.js`, `ensure-draft-release.cjs`, `release-draft-metadata.cjs`, `release-assets.cjs`, `changelog.cjs`, `publish-release.cjs`, `gpg-sign.js`, `release-signer.cjs`, `updater-signature-verifier.js` + `src-tauri/examples/verify_updater_signatures.rs`, `generate-updater-manifests.js` (`latest-windows-*.json`), `validate-updater-manifest.js`, `verify-release-draft.js`, `verify-release-published.js`, `post-release-assets.js` + `finalize-release-assets.js` (`AFTER_PACK_LOC` archive mirror), `run-release.js`, `finalize-reset.js` (guarded post-release reset), `github-cli.cjs`, `safe-child-env.cjs` (keeps release secrets from child processes) |
| Minimum version    | `min-version-policy.js` (`min-version:sign`, `validate`, `check`), `publish-min-version.js` (`min-version:publish`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Maintenance        | `vi.js`, `branch-setup.js`, `rust-toolchain.mjs`, `npm-safe-update.mjs`, `cargo-safe-update.mjs`, `npm-cli.cjs`, `npm-dev-audit.cjs`, `deps-majors.mjs`, `sync-version.js`, `sync-version-helpers.js`, `install-git-hooks.js`, `strip-coauthor-trailers.js`, `direct-execution.mjs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Phase 0 gate       | `phase0-preflight.js` (`phase0:preflight`, `phase0:gate`; token check without printing secrets), `mint-musickit-token.js` (`phase0:mint-token`; ES256 JWT from a `.p8` outside the repo)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Icons              | `normalize-icons.js` (`icons:normalize`, tested by `normalize-icons.test.js` via `test:scripts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

In-build Authenticode signing runs via `bundle.windows.signCommand` in
`src-tauri/tauri.conf.json` (no-op under `SKIP_WIN_CODESIGN=1`); the build
driver then signs installer artifacts and verifies all signatures.

## CI (`.github/workflows/ci.yml`)

Routine CI runs on pushes and pull requests to `main` and `beta`, and holds no
signing keys or Apple material:

- the commit-message policy (pull requests);
- the full quality gate on Ubuntu, after a version-sync check, plus the
  release-notes check on pull requests to `main`;
- unsigned `--no-bundle` smoke builds and Windows Clippy on x64 and ARM64
  (never published);
- on x64 only: the Windows Rust tests, the native E2E, the E2E report check,
  and the report upload;
- npm and cargo audits.

A `ci-gate` job requires them all. Two scheduled workflows run weekly:
`.github/workflows/musickit-canary.yml` (native E2E against live MusicKit, the
hosted token's remaining life, and the signatures of the hosted token and the
minimum-version policy) and `.github/workflows/weekly-checks.yml` (the live
updater feed, and npm and cargo audits).

## Security

- Tauri capabilities grant narrow permissions per window label.
- CSP uses an exact MusicKit CDN/auth allowlist plus the current provisional
  Apple subdomain wildcards for image/connect/media traffic. The observed
  network surface is still pending; see `docs/MUSICKIT_NETWORK_SURFACE.md`.
- No `shell` plugin. No filesystem access for remote content.
- The `.p8` key is never shipped. Release builds download only a signed,
  expiring developer JWT; republish the hosted token before it expires.
