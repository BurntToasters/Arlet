# Security Model

## Webview privileges

Tauri capabilities are a real boundary, not documentation. Permissions are
granted per window label in `src-tauri/capabilities/`; the default set covers
only event listening, version and app information, the developer token, window
management and quit, updater (and `core:resources:allow-close`, which
releases a downloaded update, and the beta updater target), the signed
minimum-version status
(`min_version_status`), clipboard text (read only through `paste_clipboard_text`,
written through `clipboard-manager:allow-write-text`), the library cache (fixed Rust commands, no SQL), settings, pins, the saved
playback session (fixed load, save, position-save, and delete commands, with
size and item caps),
logging, window effects, the Windows media session, and full-screen toggling for Now Playing (`core:window:allow-set-fullscreen`
and `core:window:allow-is-fullscreen`), and the mini player on/off and
always-on-top commands. Browser opening is limited to one fixed
command and two validated links: `open_support_page` (no arguments,
`https://rosie.run/support`), `open_about_link`, which accepts only
`project`, `release_notes`, `license`, or `releases` and builds its GitHub URL in
Rust, so web content cannot choose a URL, and `open_subscribe_link`. The
`releases` link opens the fixed index `https://github.com/BurntToasters/Arlet/releases`,
not a tag page. All three
go through `open_in_default_browser`. `open_subscribe_link` takes one URL, the
MusicKit subscription deeplink, and is the only command that opens a page
chosen by the webview; its rules are below. It is also used for "Edit in Apple
Music", which opens `https://music.apple.com/library/playlist/<id>` for a
library playlist, where the ID is limited to letters, digits, `.`, `_`, and
`-`. In builds with the `e2e` feature, `open_in_default_browser`
appends each link to `opened-links.jsonl` in the isolated profile root instead
of opening the browser. There is no `shell`, `dialog`,
`notification`, `process`, or `global-shortcut` plugin, no arbitrary command
execution, and remote Apple origins get no filesystem/shell/updater access.

Release builds grant the main window nothing else. Two grants are added in Rust
at startup (`src-tauri/src/main.rs`) and are not part of the release capability:
`core:window:allow-set-size`, in debug builds and builds with the `e2e` feature,
and `allow-open-music-diagnostic`, in debug builds only.

The tray icon is Tauri's core `tray-icon` feature, built in Rust. Its menu
emits the same `windows-media-control` event as the Windows media buttons and
grants the webview no additional permissions.

The Phase 0 `music-diagnostic` window exists in development builds only; release
builds neither register nor grant `open_music_diagnostic`. It loads
`https://music.apple.com/` with an empty permission list, `local: false`, and remote URL scope limited to that
origin. It has zero Tauri commands, and its navigation is limited to
`https://*.apple.com` because it shares the app's cookies. Do not scrape
Apple's DOM, inject scripts into that page, or add privileges to that
capability unless a later gate failure documents a narrowly scoped need.

The main window refuses top-level navigation to anything but the bundled app
(`tauri.localhost`, or the dev server in debug builds). A popup or a stray link
can therefore never turn the privileged window into a remote page.

MusicKit `authorize()` uses `window.open` to `authorize.music.apple.com`. Tauri
2 denies webview popups unless `on_new_window` allows them. The main window is
created from Rust (`create: false`) so that handler can allow only Apple auth
hosts and `about:blank`. Allowed popups use WebView2's default window (no Tauri
IPC). Never log the authorize URL; the query string is the developer JWT.

Known gap, not fixed: the host list covers only the first address a popup
opens. WebView2 creates that window itself and Arlet attaches no navigation
handler to it. A script in the main window that opens `about:blank` or an
allowed Apple address can afterwards send the popup to any URL. Windows the popup
itself opens are not checked either.

- What limits it: it takes a hostile script or a bug in the main window, where
  the CSP allows scripts only from `'self'` and the MusicKit CDN host. The popup
  has no Tauri IPC, so it cannot call Arlet's commands. The main window itself
  cannot be navigated away.
- What does not: the host list, `connect-src`, and the rest of the CSP do not
  govern where the popup goes. A script can carry out what it can already read,
  such as the Music User Token or library data, in the address, and the popup
  can show a page that imitates an Apple sign-in.

Closing it means Arlet creating the popup window itself and filtering its
navigation, which needs a check against a real Apple sign-in.

Content Security Policy in `src-tauri/tauri.conf.json` limits scripts to the
exact `js-cdn.music.apple.com` host and uses an exact host for the
authorization frame, plus provisional `https://*.apple.com` and
`https://*.mzstatic.com` subdomain wildcards for image, connect, and media
traffic. `connect-src` also allows `ipc:` and `http://ipc.localhost`, which is
Tauri's own channel between the page and Rust and never reaches the network. Narrowing scripts to the `/musickit/` path waits on a signed-in
playback check, because MusicKit may load further code from that host during
playback. The observed host list is still pending;
`docs/MUSICKIT_NETWORK_SURFACE.md` records that status and the provisional
surface. Reconcile those entries after a fresh Phase 0 export. Never broaden
CSP or capabilities to make a bug disappear; document the required origin
first.

## Apple Music credentials

- There are two token classes: the **developer token** (signed from your
  Media Services private key) and the **Music User Token** (the subscriber's,
  managed by MusicKit). Keep them conceptually separate everywhere.
- **Never ship the `.p8` private key** in the app, installer, repo, bundle,
  binary, or CI log. Only the signed developer JWT leaves the signing machine,
  in the hosted token file described below.
- `MUSICKIT_DEVELOPER_TOKEN` lives in `.env` (gitignored; copy
  `.env.example` → `.env`). `npm run phase0:mint-token` mints it from
  `MUSICKIT_TEAM_ID`, `MUSICKIT_KEY_ID`, and an absolute `MUSICKIT_P8_PATH`
  **outside** the repo; it never prints the JWT or `.p8`.
- **Debug builds** read the token from the process environment at runtime
  (`dotenv -e .env -- tauri dev`).
- **Release builds** embed no token. At launch, the app starts downloading a
  signed token file from one fixed HTTPS URL, before the main window exists,
  `https://music-api.arlet.rosiecdn.win/musickit/arlet-token.json`, in
  `src-tauri/src/hosted_token.rs`. The request is made in Rust, not by the
  webview, so it needs no CSP or capability entry. `get_developer_token`
  serves only the verified token, never the user's environment.
- A release launch makes other requests too. Rust fetches the signed
  minimum-version policy from the same host (see "Minimum-version policy"
  below). Unless automatic checks are off, the updater checks GitHub, and again
  every six hours, and downloads an update it finds. The page loads MusicKit JS
  from Apple and then, as its pages need them, Apple Music API data and artwork.
- The download is HTTPS only, follows no redirects, sends no cookies, uses the
  system proxy settings, and is capped at 5 seconds and 16 KiB. The file is
  `{ "version": 1, "token", "signature" }`. The signature is made with the
  Tauri updater key over `arlet-musickit-developer-token-v1`, a newline, and
  the JWT, and is checked against `plugins.updater.pubkey` in
  `src-tauri/tauri.conf.json`. The token must then pass
  `src-tauri/src/token_policy.rs`: a bare ES256 JWT with an integer `exp` that
  has not passed and no `origin` claim. The prefix keeps an updater artifact
  signature, or a signature over the bare JWT, from verifying as a token
  signature.
- The verified file is cached as `musickit-token.json` in the local app data
  folder. The cache is verified again on every read, so an edited or truncated
  copy is never served. Files are ordered by the token's `iat`, then its
  `exp`: a replayed older file never replaces a newer one, and a renewed
  token with a shorter lifetime still does. With no network, a valid cache is
  served. A process downloads once, and again on a reload once its token is
  within 14 days of expiry, so a long-running app picks up a renewed file. A
  failed download is tried again by a later call, at least 10 seconds later.
- `get_developer_token` takes an optional `refresh` flag, for a key that was
  replaced before the token neared expiry. It downloads the hosted file even
  though the token held is current, at most once a minute and never within 10
  seconds of a failed download. The result passes the same checks, and an older
  file replaces neither the cache nor the token held. The page sets it when
  Apple answers its sign-in check with 401, at most once every five minutes,
  and reloads if the token changed.
- `get_developer_token` rejects with `{ code, message }`, where `code` is
  `TOKEN_EXPIRED`, `TOKEN_UNAVAILABLE`, or `UPDATE_REQUIRED`. The frontend
  shows `message`, and treats `TOKEN_EXPIRED` and `UPDATE_REQUIRED` differently
  from any other failure. An expired token shows "Arlet's Apple Music access
  has expired. Restart Arlet to refresh it." If no usable token exists, the
  cached library shows offline with Reconnect.
- The JWT is public by design, as with any MusicKit web app: a browser receives
  it too. The signature protects what installs accept, not the token's
  secrecy. Its lifetime is the exposure window. Apple caps it at 6 months, so
  republish the hosted token (`npm run token:publish`) before it expires.
  Installed copies stop playing once it does.
- Release tokens carry no `origin` claim. Apple accepts an origin-restricted
  token for catalog requests but refuses library (`/v1/me`) requests, even
  from `http://tauri.localhost`, so 0.1.0 cannot load anyone's library.
  `hosted_token.rs` and the release scripts reject one, and the native E2E
  checks that the hosted token has none. The claim only limited browsers
  anyway: a native client can send any `Origin` header.
- Mint on a machine that holds the `.p8`, and copy only the JWT to the machine
  that runs `npm run token:publish`.

## Minimum-version policy

Release builds fetch the signed minimum-version policy from the token host,
`https://music-api.arlet.rosiecdn.win/musickit/min-version.json`, in Rust
(`src-tauri/src/min_version.rs`). A refresh runs at launch, from the
five-minute frontend poll in `src/platform/min-version.ts`, and before each
`get_developer_token` call; Rust refreshes at most once per five minutes, and
a failed fetch keeps the last verified policy. The policy and the token are
requested at the same time, and a required update wins over a token. Debug builds make no request.
The download uses the token's limits: HTTPS only, no redirects, a 5-second
timeout, the system proxy settings, and a 16 KiB cap.

The file is `{ "issuedAt", "stable", "beta", "signature" }`. The signature is
made with the Tauri updater key over the prefix `arlet-minimum-version-v1`, a
newline, and the issued time and the two floors, and is checked against the
pinned updater public key. A cached copy in local app data is verified again
on every read. Only a newer `issuedAt` replaces the policy in use. A stable
install is held to the stable floor; a beta install is held to the beta
floor. A floor of `0.0.0` disables enforcement for that family. When the
installed version is below its floor, `get_developer_token` returns
`UPDATE_REQUIRED`.

## Apple Music links in Search

Text typed or pasted into Search that is a `music.apple.com` link is not
searched. It is parsed in the page (`src/musickit/apple-link.ts`) and opened
only when it passes all of these: `https` (a link written without a scheme
counts as `https`); the exact host `music.apple.com`; no user name, password,
or other port; a known path (album, artist, playlist, song, curator, station,
library playlist, or library album, with an optional two-letter storefront and
name); and an ID of the strict form for that kind. Anything else shows a
message. Nothing is sent to the link itself: Arlet takes the ID and reads it
through its usual Apple Music requests. A station is handed to MusicKit as a
URL with the query and fragment removed.

## Logging

Auth data is toxic: Apple passwords, Music User Tokens, developer private
keys, cookies, full `Authorization` headers, the updater private key, and
token-service bearer values are never logged. Both the Rust logger
(`src-tauri/src/logging.rs`) and the frontend (`src/platform/redact.ts`)
redact JWT-shaped values and values labelled by a token key
(`Music-User-Token`, `media-user-token`, `musicUserToken`, `developerToken`).
The frontend also redacts the exact developer and Music User Token values
once MusicKit has produced them. There is no request log; the network
diagnostics record host names only. The Rust redactor has unit tests; the native E2E checks that a
Music User Token never reaches the log file.

The log file (`arlet.log` in the local app data folder) is opt-in: it is
written only while Settings › Debug Mode is on, which is off by default. The
in-memory recent log that `Copy diagnostics report` uses works either way and
never leaves the machine unless the user pastes it.

Some native failures are written regardless of Debug Mode, each as a redacted
`[native]` line, because nothing else would record them:

- a crash, or a suppressed panic in a Windows callback;
- the main window failing to open, or its frame or material failing to apply;
- a WebView2 process dying so that Arlet must reload or restart, and failures
  to watch for that or to recover from it;
- failures of the tray icon and its tooltip, the taskbar buttons, the Windows
  shutdown watcher, saving the window position, and applying or resetting
  launch at startup;
- failures of the suspend, lid, display, or audio-output watchers, and a pause
  from them that could not be delivered.

## Third-party script

MusicKit JS loads from Apple's CDN at runtime and runs in the main webview, so
it can call every command the main window is granted. It cannot be pinned with
Subresource Integrity because Apple updates it in place. The mitigation is to
keep the grant small: the webview has no generic SQL, filesystem, shell,
dialog, notification, or process access, and the library cache is reachable
only through fixed, size-bounded commands (`src-tauri/src/library_cache.rs`).
Clipboard text is read only through the fixed `paste_clipboard_text` command,
which the context-menu Paste action calls; the generic clipboard read
permission is not granted. Window permissions are
the ones the custom title bar uses and the full-screen pair Now Playing uses
(`set-fullscreen`, `is-fullscreen`); `set-size` exists only for development and
the native E2E.
Tauri's isolation pattern is the next step if the grant ever needs to grow.

Accepted risk: MusicKit JS loads from Apple's CDN at the unpinned URL
`https://js-cdn.music.apple.com/musickit/v3/musickit.js`, as Apple requires.
Because the URL is unpinned, the script cannot carry a Subresource Integrity
hash. It runs in the main window, which can call Arlet's native commands.
Arlet accepts this risk. The CSP allows scripts only from `'self'` and that
CDN host, and each native command validates its own input.

Now-playing artwork is fetched by Windows itself for the media overlay, so
only `*.mzstatic.com` and `*.apple.com` artwork URLs are passed on; any other
host would learn the user's IP address.

## Remote script exposure

Threat: a compromised or misbehaving MusicKit script, or a bug in the page,
calls the Rust commands with hostile input. The script runs in the main
window, so every command that window is granted is reachable from it.

That includes the updater plugin's `check`, `download`, and `install`. `check`
takes a target, proxy, and headers from the page, and the target becomes part of
the manifest URL. A script can therefore start a genuine newer install, or move
a stable user to a beta. It cannot install anything else or go back a version:
the file must be signed with Arlet's updater key, and `requireSignedVersion`
makes the signature name the version the manifest announces. The proxy is also
a host the page chooses for Rust to connect to, which `connect-src` does not
cover.

Why no isolation yet: Tauri's isolation pattern would route every IPC call
through a sandboxed iframe, which means rewiring the whole controller and
retesting every native path. That is too invasive for this release, so the
mitigation is input validation at each command. Revisit it if the grant grows.

Each command treats its arguments as hostile. Caps are checked in Rust before
any disk or OS call:

- `save_settings`: 512 KiB, must be a JSON object. A change to launch at
  startup is applied to Windows first; if Windows refuses, nothing is saved.
- `save_pins`: 256 KiB, at most 100 entries, each with a non-empty id.
- `save_playback_session`: 4 MiB, at most 5,000 items, `schemaVersion` 1.
- `save_playback_position`: 1 KiB, `schemaVersion` 1, a whole-number
  `savedAt`, an `index` below 5,000, and a `positionSeconds` that is not
  negative. It writes only `playback-position.json`. On load the place is
  applied only when its `savedAt` matches the saved song list, so a file left
  from another list, or a damaged one, is ignored.
- `library_cache_*`: scope, section, cursor, next cursor, and storefront at
  most 2048 bytes; item id and type at most 2048 bytes; 10,000 items and
  16 MiB of item data per page. A section keeps at most 512 pages and
  64 MiB, counting item data and keys, the whole database at most 512 MiB, and
  the scope records at most 64 rows. Past a cap, a write evicts the oldest
  pages (never the one just written), so new sections or scopes cannot fill the
  disk. `library_cache_replace_section` replaces a section in one transaction,
  checks both caps after every page, and fails without evicting a chunk when the
  replacement itself exceeds them. A rejected write is rolled back. A database
  that SQLite reports as damaged, or that a newer build wrote, is deleted and
  created again. There is no SQL.
- Reads of the local files are capped too: settings, pins, and both saved
  queue files at the sizes above, the window position at 4 KiB, and the cached
  token and minimum-version policy at 16 KiB.
- `append_local_log`: 8 KiB per entry, line breaks escaped; the file rotates
  at 5 MiB. Native crash lines rotate at the same cap.
- `update_windows_media_session`: title, artist, and album are cut to 1024
  characters; artwork URLs over 2048 bytes are dropped; only `*.mzstatic.com`
  and `*.apple.com` HTTPS artwork is passed to Windows.
- `update_windows_media_timeline`: non-finite or non-positive durations are
  rejected; positions are clamped to the duration.
- `set_snap_overlay_bounds`: integers within ±1,000,000, dimensions up to 16,384.
- `set_window_fx(preference, theme)`: `preference` is exactly `acrylic`,
  `mica`, or `solid`; `theme` is exactly `system`, `light`, or `dark`.
- `open_about_link`: exactly `project`, `release_notes`, `license`, or
  `releases`; the URL is built in Rust.
- `set_mini_player(enabled)` and `set_mini_player_on_top(on_top)`: one boolean
  each. They change only the main window's geometry and always-on-top state,
  and the on-top call does nothing outside mini mode
  (`src-tauri/src/mini_player.rs`).
- `paste_clipboard_text()`: no arguments. It returns the clipboard's text to
  the context-menu Paste action, which calls it only after a trusted click in
  an editable field (`src-tauri/src/clipboard_paste.rs`). Rust refuses unless
  the main window is the foreground window, so a script cannot read the
  clipboard while the user is elsewhere. E2E background runs are exempt,
  because their window never takes focus.
- `open_subscribe_link(url)`: `subscribe_link_url` in `src-tauri/src/commands.rs`
  accepts only a URL that passes all of these: at most 2048 bytes; no spaces or
  control characters; an `https` scheme (case-insensitive); no `@` (userinfo);
  no `:` in the authority (so no port, not even `:443`); an ASCII host made of
  letters, digits, `-`, and `.`; and a host equal to `apple.com` or ending in
  `.apple.com` after parsing. Host case is folded to lowercase, so an uppercase
  host is accepted. Trailing-dot hosts (`apple.com.`), non-ASCII
  hosts, and backslash tricks are refused. A punycode (`xn--`) label is plain
  ASCII, so it passes only when the host is `apple.com` or a subdomain of it. It opens the normalized URL that was
  checked, through `open_url_off_ui_thread`. A refusal returns an error string
  and opens nothing. The "Edit in Apple Music" link passes the same checks; its
  playlist ID is validated in the controller before the URL is built.
- `get_developer_token(refresh)`: one optional boolean, rate-limited as above.
- No argument from the page: `open_support_page`, `open_music_diagnostic`
  (debug builds only), `get_app_info`, `min_version_status`,
  `get_beta_updater_target`, `get_log_dir`, `clear_logs`, `supports_window_fx`,
  `load_settings`, `reset_settings`, `load_pins`, `delete_pins`,
  `load_playback_session`, `delete_playback_session`,
  `clear_windows_media_session`, `quit_ready`, `quit_app`.
  Each command returns fixed data or acts on fixed paths.
  `get_developer_token` returns the verified hosted token and, in a release
  build, downloads only the fixed hosted-token URL. The release mandatory-
  update check separately fetches the adjacent `min-version.json`; it enforces
  only a policy whose exact domain-separated payload verifies against the
  updater public key pinned in `tauri.conf.json`.

Native events are not commands. The pauses on suspend, lid close, and loss of
the output device (`src-tauri/src/system_events.rs`) are triggered by Windows,
not by the page, and screen lock is deliberately not a trigger.

## Sign-out

Signing out stops playback, revokes MusicKit authorization, clears the SQLite
library cache, and deletes the local pinned-playlist file and the saved
playback queue (`playback-session.json` and `playback-position.json`),
including backups and leftover temporary files, so the next Apple ID on the
same Windows account starts clean. Turning off Resume where I left off deletes
the same queue files. Removed cache rows are zeroed (`secure_delete`) and the
write-ahead log is truncated. If the cache cannot be cleared, its files are
deleted instead.

## Signing separation

Windows Authenticode (Azure Artifact Signing), Tauri updater signatures, and
GPG detached signatures are three independent mechanisms; one is never
accepted as proof of another. The hosted MusicKit token and minimum-version
policy both use the Tauri updater key, but sign different domain-separated
payloads; neither signature verifies as the other. The Apple Media Services
`.p8` key signs MusicKit JWTs only. Rotating it requires publishing a new
hosted token, while rotating the Tauri key changes the pinned updater trust
root and affects artifact, token-envelope, and policy verification. See
`docs/RELEASE.md` for the release and recovery procedure.

## Reporting

Do not file public issues for suspected vulnerabilities. Open a private
security advisory on the GitHub repository so the issue can be fixed before
disclosure.
