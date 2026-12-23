# MusicKit Network Surface

> **Status:** no observed host list was ever exported from the diagnostics
> drawer. The tables below are what the code and the CSP allow, not a record of
> observed traffic.

## Script Sources

| Domain                   | Purpose         |
| ------------------------ | --------------- |
| `js-cdn.music.apple.com` | MusicKit JS CDN |

### Startup Probe and Recovery Probe

Before MusicKit has loaded, `probeMusicKitScript` (`src/musickit/bootstrap.ts`)
sends one request to `https://js-cdn.music.apple.com/musickit/v3/musickit.js`
with `method: "HEAD"`, `mode: "no-cors"`, and `cache: "no-store"`. It runs in
the startup wait (`waitForMusicKit`) when `window.MusicKit` is not present yet,
so a refused connection fails the wait early instead of at the 10-second
timeout. The probe does not download the script body. A no-cors response is
opaque, so any response, including a 404, counts as reachable; only a network
failure counts as unreachable. The request is allowed by the `connect-src`
`https://*.apple.com` entry in `src-tauri/tauri.conf.json`.

The recovery timer in `src/app/controller-musickit.ts` sends the same probe
(see Recovery After a Failed Start below).

### Recovery After a Failed Start

After a failed MusicKit start, `src/app/controller-musickit.ts` schedules
recovery ticks 30 s, 60 s, 2 min, and 5 min later, then every 10 min. The
attempt count is kept in `sessionStorage` under `arlet-musickit-recovery-attempt`,
so the back-off continues across the reload a tick can trigger. A successful
start stops the timer and resets the count to 0.

Each tick asks the token provider for a developer token (`get_developer_token`).
If MusicKit is not present, it also sends the probe above, bounded by a 10 s
abort. The window reloads only when the token request succeeds and either
MusicKit is present or the probe reports the script reachable. Otherwise the
next tick is scheduled. A token failure with `UPDATE_REQUIRED` stops the timer,
because a reload cannot clear an update gate.

## Connect/API Endpoints

| Domain                | Purpose         |
| --------------------- | --------------- |
| `api.music.apple.com` | Apple Music API |

### Library and Ratings Endpoints

All calls go through MusicKit's `api.music` to `api.music.apple.com`. Mutations
(PUT, POST, DELETE) are sent once per user action and are never retried.

| Method | Path                                                 | Purpose                                                          |
| ------ | ---------------------------------------------------- | ---------------------------------------------------------------- |
| GET    | `/v1/me/ratings/{type}?ids=a,b`                      | Load ratings for song, album, playlist IDs                       |
| GET    | `/v1/me/library/{kind}?ids=a,b&extend=inFavorites`   | `inFavorites` for library songs, albums, playlists               |
| GET    | `/v1/catalog/{sf}/{kind}?ids=a,b&extend=inFavorites` | The same for catalog items (100 IDs a request, 25 for playlists) |
| PUT    | `/v1/me/ratings/{type}/{id}`                         | Set Dislike (`value: -1`)                                        |
| DELETE | `/v1/me/ratings/{type}/{id}`                         | Clear a rating                                                   |
| POST   | `/v1/me/favorites?ids[<type>]=…`                     | Favorite, up to 100 IDs a request                                |
| DELETE | `/v1/me/favorites?ids[<type>]=…`                     | Undo favorite (undocumented by Apple)                            |
| POST   | `/v1/me/library?ids[songs]=…`                        | Add a catalog song, album, or playlist                           |

A favorite is sent with the catalog type and ID when the catalog ID is known,
otherwise with the library type and ID. Apple
[documents the `POST`](https://developer.apple.com/documentation/applemusicapi/add-resource-to-favorites)
but not the `DELETE`; Apple's own web player uses it. It is undocumented and
can stop working. When Apple then answers 404 or 405, Arlet keeps the star and
says "Arlet couldn't remove this favorite. Remove it in Apple Music."
Favoriting a disliked item clears the rating first, and disliking a favorite
removes the favorite first. Undoing a favorite also clears a rating of 1 that
an older Arlet may have left. The star follows `inFavorites`, and the rating
when Apple leaves the attribute out or the read fails.

### Radio and Artist Endpoints

| Method | Path                                            | Purpose                                |
| ------ | ----------------------------------------------- | -------------------------------------- |
| GET    | `/v1/catalog/{sf}/songs/{id}?include=station`   | Song station for `Start station`       |
| GET    | `/v1/catalog/{sf}/artists/{id}?include=station` | Artist station for `Start station`     |
| GET    | `/v1/catalog/{sf}/artists/{id}/view/top-songs`  | Artist Top Songs                       |
| GET    | `/v1/me/library/artists/{id}?include=catalog`   | Catalog artist behind a library artist |

A 404 from these lookups means "none available" and is not reported as an
error.

`{type}` is `library-songs`, `library-albums`, or `library-playlists` for
library IDs (`i.`, `l.`, `p.` prefixes), and `songs`, `albums`, or `playlists`
for catalog IDs. Apple's public API has no endpoint to rename, delete, reorder,
or remove tracks from playlists, so Arlet does not offer those actions. The
playlist right-click menu's "Edit in Apple Music" instead opens the playlist on
music.apple.com in the default browser, through `open_subscribe_link`.

### Beta.5 Catalog and Library Endpoints

| Method | Path                                                                                | Purpose                                                                                                                                    |
| ------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| GET    | `/v1/me/music-summaries?filter[year]=latest&views=top-artists,top-albums,top-songs` | Replay shelves on Home. A 404, an empty `data` list, or three empty shelves shows nothing and no error.                                    |
| GET    | `/v1/catalog/{sf}/record-labels/{id}?views=latest-releases,top-releases`            | Record label page                                                                                                                          |
| GET    | `/v1/catalog/{sf}/albums/{id}?include=record-labels`                                | Catalog album: the record label link and copyright, with its views. A library album reads its label from this request on its catalog twin. |
| GET    | `/v1/catalog/{sf}/songs/{id}?include=albums`                                        | Get info: the song, then its album                                                                                                         |
| GET    | `/v1/catalog/{sf}/activities/{id}?include=playlists`                                | Activity page. At most 10 playlists are read.                                                                                              |
| GET    | `/v1/catalog/{sf}/playlists?ids=…`                                                  | Activity playlists that Apple sends as bare references, in one batch                                                                       |
| GET    | `/v1/catalog/{sf}/search?with=topResults&limit=10&types=…`                          | Overview search. Its `types` list includes `record-labels` and `activities`, which have no See all page.                                   |
| POST   | `/v1/me/library/playlists`                                                          | Create a playlist. A chosen folder is sent as a `parent` relationship.                                                                     |
| POST   | `/v1/me/library/playlist-folders`                                                   | Create a folder. A chosen parent folder is sent as a `parent` relationship.                                                                |

### MusicKit-Initiated Requests

MusicKit JS sends these itself, and Arlet's code does not call them. They are
undocumented by Apple.

| Method | Path                               | Purpose                                                                             |
| ------ | ---------------------------------- | ----------------------------------------------------------------------------------- |
| POST   | `/v1/me/stations/continuous`       | Autoplay station. A refusal is logged once per Play, and no Autoplay heading shows. |
| POST   | `/v1/me/stations/next-tracks/{id}` | Autoplay top-up for the station                                                     |

## Authorization

| Domain                      | Purpose                               |
| --------------------------- | ------------------------------------- |
| `authorize.music.apple.com` | MusicKit `window.open` auth sheet     |
| `appleid.apple.com`         | Apple ID sign-in (if a further popup) |
| `idmsa.apple.com`           | Apple ID auth (if a further popup)    |

## Media/Artwork CDN

| Domain           | Purpose       |
| ---------------- | ------------- |
| `*.mzstatic.com` | Artwork/media |
| `*.apple.com`    | Artwork/media |

## Native Token Download (Rust, Release Builds)

Rust makes this request, not the webview, so it needs no CSP entry and the
webview gets no access to it. Release builds start it at launch. A later
`get_developer_token` call tries a failed download again, at least 10 s after
the failure. A downloaded token is fetched again once it is within 14 days of
expiry. After Apple answers 401 the page can ask for a new download early, at
most once a minute in Rust (once every five minutes from the page). Debug builds
make no request.

| Domain                         | Purpose                                                           |
| ------------------------------ | ----------------------------------------------------------------- |
| `music-api.arlet.rosiecdn.win` | Hosted MusicKit developer token, `GET /musickit/arlet-token.json` |

The request is HTTPS only, with no redirects, no cookies, a 5 s total timeout,
and a 16 KiB body cap. A verified copy is cached locally, so the app can serve
the token offline until it expires. E2E builds can point this at a loopback
HTTP fixture; ordinary builds cannot.

## Native Minimum-Version Policy (Rust, Release Builds)

Rust also makes this request, from `src-tauri/src/min_version.rs`. It runs at
launch (the frontend starts its policy check from `src/platform/min-version.ts`
when the controller initializes), on each five-minute poll after that, and
before each release `get_developer_token` call. Rust refreshes at most once per
five minutes, and a failed fetch is retried on the next check. Debug builds
make no request.

| Domain                         | Purpose                                                         |
| ------------------------------ | --------------------------------------------------------------- |
| `music-api.arlet.rosiecdn.win` | Signed minimum-version policy, `GET /musickit/min-version.json` |

It uses the same client as the token download: HTTPS only, no redirects, a 5 s
total timeout, the system proxy settings, and a 16 KiB body cap. The file is
verified against the updater public key before it is used, and the last
verified copy is cached locally and kept through outages.

## Updater (Rust)

The Tauri updater plugin makes these requests, so they need no CSP entry. A
check runs after startup and every six hours unless automatic checks are off,
and when the user selects `Check now` in Settings. Development builds make none.

| Domain       | Purpose                                                                            |
| ------------ | ---------------------------------------------------------------------------------- |
| `github.com` | Update manifest, `releases/latest/download/latest-{target}-{arch}.json`            |
| `github.com` | Installer download from the release assets. GitHub redirects it to its asset host. |

If the first address fails, the plugin tries `latest-{target}.json`, then the
same two names under `releases/download/v{current version}/`
(`plugins.updater.endpoints` in `tauri.conf.json`).

## Notes

- CSP in `tauri.conf.json` must be updated to match the actual observed domains.
- Do not use broad wildcards like `https:` as a shortcut.
- The Phase 0 diagnostic webview loads `https://music.apple.com/` in a separate
  unprivileged window. That origin is not granted Tauri IPC. MusicKit JS in the
  main window still uses the table above.
- Sign-in expiry probe: when a request or playback error suggests the user
  token was rejected, Arlet sends one `GET /v1/me/storefront` (cooldown 30 s,
  one at a time). On a 401 the developer token is downloaded again first, and
  if it changed, the page reloads instead. Otherwise a 401, a 403, or
  MusicKit's `UNAUTHORIZED_ERROR` or `ACCESS_DENIED` marks the sign-in expired;
  `/v1/me` requests then stop until the user signs in again.
- The 1-minute stream handoff sends the DRM lease `stop` through MusicKit's
  own `stop()`. Arlet makes no separate lease request.
- Subscribe: MusicKit's `subscribeURL` opens in the default browser through
  `open_subscribe_link`, not in the webview, so it needs no CSP entry. The Rust
  command accepts only https links on `apple.com` or its subdomains.
