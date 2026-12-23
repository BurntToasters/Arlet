# Security Model

## Webview privileges

Tauri capabilities are a real boundary, not documentation. Permissions are
granted per window label in `src-tauri/capabilities/`; the default set covers
only version, window management, updater, the signed minimum-version status
(`min_version_status`), clipboard text (read only through `paste_clipboard_text`,
written through `clipboard-manager:allow-write-text`), the library cache (fixed Rust commands, no SQL), settings, pins, the saved
playback session (fixed load/save/delete commands, size- and item-capped),
logging, window effects, the Windows media session, opening the diagnostic
window, and full-screen toggling for Now Playing (`core:window:allow-set-fullscreen`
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

The tray icon is Tauri's core `tray-icon` feature, built in Rust. Its menu
emits the same `windows-media-control` event as the Windows media buttons and
grants the webview no additional permissions.

The Phase 0 `music-diagnostic` window loads `https://music.apple.com/` with an
empty permission list, `local: false`, and remote URL scope limited to that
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

Content Security Policy in `src-tauri/tauri.conf.json` limits scripts to the
exact `js-cdn.music.apple.com` host and uses an exact host for the
authorization frame, plus provisional `https://*.apple.com` and
`https://*.mzstatic.com` subdomain wildcards for image, connect, and media
traffic. Narrowing scripts to the `/musickit/` path waits on a signed-in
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
  binary, or CI log. Only the signed developer JWT is shipped.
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
  webview, so it needs no CSP or capability entry. It is the one outbound
  request a release build makes on every launch. The signed minimum-version
  policy is fetched from the same host; see "Minimum-version policy" below.
  `get_developer_token` serves
  only the verified token, never the user's environment.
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
  within 14 days of expiry, so a long-running app picks up a renewed file.
- `get_developer_token` rejects with `{ code, message }`. The frontend reads
  only `code` (`TOKEN_EXPIRED` or `TOKEN_UNAVAILABLE`). An expired token shows
  "Arlet's Apple Music access has expired. Restart Arlet to refresh it." If
  no usable token exists, the cached library shows offline with Reconnect.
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
a failed fetch keeps the last verified policy. Debug builds make no request.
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

## Logging

Auth data is toxic: Apple passwords, Music User Tokens, developer private
keys, cookies, full `Authorization` headers, the updater private key, and
token-service bearer values are never logged. Both the Rust logger
(`src-tauri/src/logging.rs`) and the frontend (`src/platform/redact.ts`)
redact JWT-shaped values and values labelled by a token key
(`Music-User-Token`, `media-user-token`, `musicUserToken`, `developerToken`).
The frontend also redacts the exact developer and Music User Token values
once MusicKit has produced them. Request logs record method/path/status/
duration only. The Rust redactor has unit tests; the native E2E checks that a
Music User Token never reaches the log file.

The log file (`arlet.log` in the local app data folder) is opt-in: it is
written only while Settings › Debug Mode is on, which is off by default. The
in-memory recent log that `Copy diagnostics report` uses works either way and
never leaves the machine unless the user pastes it. One exception is written
regardless of Debug Mode: a native crash, the main window failing to open,
or a WebView2 process dying appends a single redacted `[native]` line,
because nothing else would record it.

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
the ones the custom title bar uses, the full-screen pair Now Playing uses
(`set-fullscreen`, `is-fullscreen`), and `set-size` for the native E2E.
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

Why no isolation yet: Tauri's isolation pattern would route every IPC call
through a sandboxed iframe, which means rewiring the whole controller and
retesting every native path. That is too invasive for this release, so the
mitigation is input validation at each command. Revisit it if the grant grows.

Each command treats its arguments as hostile. Caps are checked in Rust before
any disk or OS call:

- `save_settings`: 512 KiB, must be a JSON object.
- `save_pins`: 64 KiB, at most 100 entries, each with a non-empty id.
- `save_playback_session`: 256 KiB, at most 500 items, `schemaVersion` 1.
- `library_cache_*`: scope, section, cursor, next cursor, and storefront at
  most 2048 bytes; item id and type at most 2048 bytes; 10,000 items and
  16 MiB of item data per page. A section keeps at most 512 pages and
  64 MiB, and the whole database at most 512 MiB; past either cap, a write
  evicts the oldest pages (never the one just written), so new sections or
  scopes cannot fill the disk. `library_cache_replace_section` replaces a
  section in one transaction and fails without evicting a chunk when the
  replacement itself exceeds the section cap. A rejected write is rolled
  back. There is no SQL.
- `append_local_log`: 8 KiB per entry, line breaks escaped; the file rotates
  at 5 MiB. Native crash lines rotate at the same cap.
- `update_windows_media_session`: title, artist, and album are cut to 1024
  characters; artwork URLs over 2048 bytes are dropped; only `*.mzstatic.com`
  and `*.apple.com` HTTPS artwork is passed to Windows.
- `update_windows_media_timeline`: non-finite or non-positive durations are
  rejected; positions are clamped to the duration.
- `set_snap_overlay_bounds`: integers within ±1,000,000, dimensions up to 16,384.
- `set_window_fx`: exactly `acrylic`, `mica`, or `solid`.
- `open_about_link`: exactly `project`, `release_notes`, `license`, or
  `releases`; the URL is built in Rust.
- `set_mini_player(enabled)` and `set_mini_player_on_top(on_top)`: one boolean
  each. They change only the main window's geometry and always-on-top state,
  and the on-top call does nothing outside mini mode
  (`src-tauri/src/mini_player.rs`).
- `paste_clipboard_text()`: no arguments. It returns the clipboard's text to
  the context-menu Paste action, which calls it only after a trusted click in
  an editable field (`src-tauri/src/clipboard_paste.rs`).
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
- No argument from the page: `open_support_page`, `open_music_diagnostic`,
  `get_app_info`, `get_developer_token`, `min_version_status`,
  `get_beta_updater_target`,
  `get_log_dir`, `clear_logs`, `supports_window_fx`, `reset_settings`,
  `clear_windows_media_session`, `quit_ready`, `quit_app`, `restart_app`.
  Each command returns fixed data or acts on fixed paths.
  `get_developer_token` returns the verified hosted token and, in a release
  build, downloads only the fixed hosted-token URL. The release mandatory-
  update check separately fetches the adjacent `min-version.json`; it enforces
  only a policy whose exact domain-separated payload verifies against the
  updater public key pinned in `tauri.conf.json`.

Native events are not commands. Suspend and default-output-change pauses
(`src-tauri/src/system_events.rs`) are triggered by Windows, not by the page,
and screen lock is deliberately not a trigger.

## Sign-out

Signing out stops playback, revokes MusicKit authorization, clears the SQLite
library cache, and deletes the local pinned-playlist file and the saved
playback queue, so the next Apple ID on the same Windows account starts
clean.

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
