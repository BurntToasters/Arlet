/** Seed used by the native E2E report to make runs repeatable. */
export const MUSIC_FIXTURE_SEED = "arlet-playlist-continuation-2026-10-08";

// Playlist-1 songs' numeric catalog IDs, the form Apple sends. Only responses
// opt into them with configure({ numericPlaylistCatalogIds: true }).
export const PLAYLIST_CATALOG_IDS = Object.freeze({
  "song-a": "1700000201",
  "song-duplicate": "1700000202",
  "song-c": "1700000203",
  "song-e": "1700000204",
  "song-f": "1700000205",
});

/**
 * Every request control with the value reset() leaves it at. snapshot().controls has the same keys, and the runner
 * compares the two whole objects after each scenario, so add each new control to both.
 */
export const FIXTURE_CONTROL_DEFAULTS = Object.freeze({
  albumCatalogTwin: false,
  artworkGrid: false,
  artworkTemplate: "",
  authorizeUntilClosed: false,
  autoplayStation: "refused",
  autoplayStationDelayMs: 0,
  bigPlaylistDuplicate: null,
  broadcastStation: false,
  cleanSongIds: [],
  delayMs: 800,
  delayPaths: [],
  delayTerms: {},
  detailsSkipLookup: false,
  emptyTracks404: false,
  explicitSongIds: [],
  failAutoplayTracks: 0,
  failFavoriteReads: false,
  failNextLibraryPage: null,
  failNextPlaylistAdd: null,
  failPaths: [],
  failingStarts: {},
  favorites: {},
  genreStationPageSize: 0,
  hangAuthorize: false,
  hidePlaylistChanges: false,
  hideQueueSplice: false,
  holdPlaylistAdd: false,
  holdSeek: false,
  holdSetQueue: false,
  librarySize: 0,
  libraryView: false,
  longLabelDescription: false,
  manyPlaylists: false,
  nativeQueueEdit: true,
  numericPlaylistCatalogIds: false,
  omitInFavorites: false,
  otherAccount: false,
  pinArtListExpired: false,
  playlistPrepended: false,
  queueEditDelayMs: 0,
  ratings: {},
  recentlyPlayedRecommendation: false,
  rejectAuthorize: false,
  rejectMeStatus: 0,
  rejectPaths: [],
  rejectPlay: false,
  rejectPlayLater: 0,
  rejectPlayTimes: 0,
  rejectQueryKeys: [],
  rejectSetQueue: false,
  rejectSetQueueAfterStop: false,
  rejectWithoutText: false,
  replayDelayMs: 0,
  prepareDelayMs: 0,
  rejectSkip: false,
  repeatLibraryCursor: false,
  repeatPlaylistCursor: false,
  repeatViewCursor: false,
  replay: "data",
  restricted: false,
  setQueueDelayMs: 0,
  startDelayMs: 0,
  startUnauthorized: false,
  subscription: true,
  subscriptionDelayMs: 0,
  tenThousandPlaylist: false,
  unauthorizeDelayMs: 0,
  unplayableAlbums: false,
  unplayableIds: [],
  unratedIds: [],
  unresolvedIds: [],
});

/**
 * Live MusicKit surface (MusicKit JS v3 3.2646.0 for queue removal, shuffle,
 *   transport, failed starts, setQueue, stations, autoplay, timed metadata and
 *   sign-in; 3.2526.0 for bitrate and subscription; docs/TESTING.md "MusicKit
 *   parity").
 *   window.MusicKit.PlayerRepeatMode is { none: 0, one: 1, all: 2 }
 *   with the reverse names too. PlayerShuffleMode is { off: 0, songs: 1 } with
 *   reverse names, and PlaybackBitrate is { STANDARD: 64, HIGH: 256 } with
 *   reverse names. PlaybackStates holds live numbers: none 0, loading 1,
 *   playing 2, paused 3, stopped 4, ended 5, seeking 6, waiting 8, stalled 9,
 *   completed 10.
 * There is no instance.player. shuffle, shuffleMode, repeatMode, volume,
 *   nowPlayingItem, nowPlayingItemIndex, changeToMediaAtIndex,
 *   changeToMediaItem and queue all sit on the instance. queue is always there
 *   as a live Queue record: by default it has splice; configure({
 *   nativeQueueEdit: false }) gives the base record (no splice, so the app
 *   rebuilds), and the autoplay getters (header, Autoplay) read on it either
 *   way.
 * Repeat (repeatMode 0 none, 1 one, 2 all): the setter accepts only 0, 1 and 2,
 *   and a change emits repeatModeDidChange with the bare new mode.
 *   Repeat One: Next and Previous restart the playing song ("restartRepeatOne",
 *   index unchanged, time 0), and a song that ends replays ("finishRepeatOne").
 *   Repeat All: Next and a song that ends go to index 0 at the end of the
 *   queue ("finishWrap"), and Previous on index 0 goes to the last song.
 *   Repeat none: Previous on index 0 restarts the song ("restartFirst").
 * Shuffle (MusicKit v3 Shuffler; docs/TESTING.md "MusicKit parity"): shuffleMode
 *   is 0 off or 1 songs, and only those two values are accepted. setQueue
 *   with shuffle on shuffles the queue around startWith and leaves the
 *   position where it was, so the position then points at a random song.
 *   Setting shuffleMode to a new value records the add order in
 *   queue.unshuffledIds, shuffles or unshuffles the queue, moves the position
 *   to the playing song, then emits queueItemsDidChange, queuePositionDidChange
 *   (only when the position moved) and shuffleModeDidChange. Turning shuffle on
 *   with 0 or 1 user songs reorders nothing and emits only shuffleModeDidChange
 *   (live shuffleQueue returns early). shuffle = true or false is a write-only
 *   alias for shuffleMode 1 or 0. Native splice, playNext and playLater keep
 *   unshuffledIds in step. A splice that removes a song drops every copy of its
 *   ID from unshuffledIds, then inserts the added IDs at start (live
 *   queueModifiedHandler). A splice does not move the queue index or refuse the
 *   playing song, as live spliceQueueItems does.
 *   While shuffle is on, Next, Previous and a finished song walk the queue in
 *   order (honouring repeat). Shuffles draw from a PRNG seeded with
 *   MUSIC_FIXTURE_SEED and re-seeded by reset(). Duplicate IDs follow
 *   unshuffleQueue's quirk: a repeated ID maps to its last add-order index,
 *   so one copy is lost when shuffle turns off.
 * Payloads as live: queueItemsDidChange is the bare item array;
 *   nowPlayingItemDidChange is { item } (item undefined on a clear);
 *   playbackStateDidChange is { oldState, state, nowPlayingItem } and is sent
 *   only on a change; mediaItemStateDidChange is the item itself;
 *   shuffleModeDidChange and repeatModeDidChange are bare numbers;
 *   queuePositionDidChange is { oldPosition, position }; playbackVolumeDidChange
 *   is { type: "volumechange" } with no level, so readers use instance.volume.
 *   Queue.position is writable: its setter moves the index and emits
 *   queuePositionDidChange only when it changes. Queued songs read type "song"
 *   (MediaItem.type is playParams.kind first), stations "radioStation". A
 *   queue item has `artwork`, which live MediaItem reads from its attributes.
 *   "i.now-playing", "i.flag-only" and "i.rating-only" are library songs as
 *   Apple names them (i. ID, playParams.isLibrary); the first has a catalog ID.
 * Transport states (read in 3.2646.0). instance.nowPlayingItem is the item the
 *   player holds, not the item at queue.position.
 *   setQueue stops the player (nowPlayingItem undefined, then state stopped;
 *   nothing before the first playback), sets a position only for a startWith
 *   (else -1), emits queueItemsDidChange and loads no item. A repeated ID
 *   keeps one copy, at its last copy's position. An empty resolved queue
 *   rejects CONTENT_UNAVAILABLE "No playable items for queue". startTime
 *   applies to the song after the position (the first with no position).
 *   Starting a song: queuePositionDidChange, item loading, state loading,
 *   nowPlayingItemDidChange, state playing, playbackTimeDidChange.
 *   play() resumes the held item, else starts at the position. pause() does
 *   nothing unless playing. A repeat of play() or of pause() within 250 ms is
 *   ignored ({ type: "playDebounced" } or "pauseDebounced"). seekToTime() waits
 *   250 ms, and a newer call cancels the waiting one.
 *   stop() records "stop", clears nowPlayingItem, then reports stopped.
 *   changeToMediaAtIndex and changeToMediaItem record { type: "selectStop" },
 *   stop, then start the song. Next and Previous start the song with no stop;
 *   Next past the last song (repeat none) stops and reports completed
 *   (transition "next" with ended: true). A finished song clears
 *   nowPlayingItem, reports ended, then loads the next one; at the end of the
 *   queue it stops and reports completed ("finishEnd").
 * Failed starts (read in 3.2646.0). MusicKit rejects play() and the skips only
 *   for CONTENT_EQUIVALENT, CONTENT_RESTRICTED, CONTENT_UNAVAILABLE,
 *   CONTENT_UNSUPPORTED, SERVER_ERROR, SUBSCRIPTION_ERROR, UNSUPPORTED_ERROR
 *   and USER_INTERACTION_REQUIRED; for any other reason they resolve.
 *   changeToMediaAtIndex always rejects with the real reason.
 *   configure({ failingStarts: { "song-c": "MEDIA_LICENSE" } }) makes those
 *   songs queue but fail to start ({ type: "startFailed" }). A start by a
 *   caller publishes no mediaPlaybackError: the item goes loading, then
 *   unavailable (5), restricted (6) or error (7), and the player is destroyed,
 *   keeping the item and state it had. A start the player makes on its own (a
 *   finished song, or failCurrentItem(reason)) records playbackError; for a
 *   listed reason the app gets no mediaPlaybackError, only the item state; for
 *   any other it gets mediaPlaybackError, the player stops and the item stays
 *   loading.
 *   rejectPlay takes true or a reason; rejectPlayTimes a number or { times,
 *   reason }; rejectSkip true or a reason. true and a number mean SERVER_ERROR,
 *   which is listed, so those calls still reject.
 *   Live asks Apple for the song before any start can fail (546151), so a
 *   failed play() answers 300 ms later, outside the play and pause debounce.
 * Station queues (live ContinuousPlaybackController and BaseShuffler or
 *   BaseRepeatable): setQueue({ station }), or setQueue({ url }) with a
 *   /station/ URL, starts one, and snapshot().queue.isStation reads true.
 *   A tracks station holds the songs station-song-1 to -3, gets one more when
 *   its last song is reached and ends after -5. A live station (ra.live-fixture,
 *   ra.broadcast-fixture, or setLive) holds the station item alone; pause(),
 *   seekToTime() and both skips only warn ({ type: "stationIgnored" }).
 *   instance.capabilities reads as live's getters: a station has no queue
 *   editing, shuffle, repeat, autoplay or skip-to-item, and a live one also no
 *   pause, seek or skips.
 *   Shuffle and repeat read 0 and their writes do nothing, with no event.
 *   playNext, playLater and clearQueue reject with an MKError whose errorCode
 *   is "UNSUPPORTED_ERROR" and live's text for that method (Prepending, Appending
 *   or Clearing the Queue), and record { type: "stationRejected", method }.
 *   Stored shuffle and repeat values return when the station is left. A
 *   non-station setQueue, setCurrentTrack, seedQueue or reset() leaves it.
 *   clearQueue on a songs queue empties it and sets position -1 (live
 *   Queue.clear); the player keeps its song. Recorded as { type: "clearQueue" }.
 * Autoplay (live SerialPlaybackController and PlaybackController, MusicKit
 *   3.2646.0; configure({ autoplayStation }) picks the station answer, default
 *   "refused"; reset() restores it). A songs setQueue with autoplayEnabled on
 *   and repeat none POSTs /v1/me/stations/continuous and awaits it. "refused"
 *   records that call as status 403 and adds no autoplay songs, so
 *   snapshot().queue.autoplay.hasStation stays false. "ok" records 200, then
 *   POST /v1/me/stations/next-tracks/{id} for each top-up, and keeps up to 10
 *   upcoming autoplay songs after the user songs: ids autoplay-1, autoplay-2,
 *   ..., titles "Autoplay Song N", with isAutoplay true on the item.
 *   A songs setQueue while a station exists asks that old station first; its
 *   songs land in the new queue and the new station then asks for none.
 *   Top-up runs only while the station exists, autoplay is on, repeat is none,
 *   the queue is not a station, and 50 or fewer unplayed user songs remain
 *   (live maxQueueSizeForAutoplay). It runs after a setQueue, after the current
 *   song advances (queue position), after a native splice or remove, and after
 *   autoplayEnabled turns on. It records { type: "autoplayTopUp", ids }; a
 *   removal records { type: "autoplayRemoved", ids }.
 *   configure({ failAutoplayTracks: 1 }) answers the next next-tracks POST with
 *   500. Live clears its loading flag only after a success, so no later one is
 *   sent until reset(). When a new station's first songs fail, setQueue rejects.
 *   Queue getters on instance.queue (live Queue): autoplayItems, userAddedItems,
 *   unplayedAutoplayItems and unplayedUserItems (both from the position on,
 *   the current song included, as live slice(position)), appendTargetIndex
 *   (the first autoplay index while the position is before it, else length) and
 *   hasAutoplayStation. snapshot().queue.autoplay is { ids, appendTargetIndex,
 *   hasStation }. playLater inserts at appendTargetIndex; playNext does not.
 *   Setting autoplayEnabled emits autoplayEnabledDidChange with the bare
 *   boolean. false removes the upcoming autoplay songs and drops the station;
 *   true starts one again, as live startAutoplay does (same POST).
 *   Setting repeatMode to one or all removes the upcoming autoplay songs; none
 *   tops up. The shuffleMode and repeatMode setters apply even while the
 *   current song is an autoplay song, as live does: live gates them through
 *   canSetShuffleMode and canSetRepeatMode, which read false there (fixture
 *   getters match). The shuffle order leaves autoplay songs at the end, as live
 *   userAddedItems does. setCurrentTrack and seedQueue end any station without
 *   starting one. finishWithAutoplay keeps its refused-mode result (it appends an
 *   "autoplay-N" song, as scripts/e2e-desktop.js expects); under "ok" it moves to
 *   the next autoplay song instead.
 *
 * Bitrate (live BitrateCalculator, MusicKit 3.2526.0; docs/TESTING.md "MusicKit
 *   parity"): instance.bitrate reads and writes 64 or 256. A change emits
 *   playbackBitrateDidChange with { bitrate } (live's payload; no previous
 *   value and no bare number) and records { type: "bitrate", value }. Setting
 *   the current value does nothing, as live does. Live's startup is STANDARD
 *   (64) unless configure({ bitrate }) passes one; the fixture starts at 256
 *   instead, so the scenarios keep the high setting, and reset() goes back to
 *   256 without recording a transition. emitBitrateChange(value) changes the
 *   bitrate the way live's downlink calculator does on a network change (only
 *   64 or 256) and emits the same event. snapshot().bitrate is { current }.
 * Subscription (live storekit, MusicKit 3.2526.0): configure({ subscription:
 *   false }) makes instance.hasMusicSubscription() resolve false (a Promise,
 *   as live) and instance.previewOnly true. The default is subscription true,
 *   and reset() restores it. Like live, the answer needs an authorized user.
 *   Preview-only playback reports a 30-second duration in playbackTimeDidChange,
 *   since live takes the duration from the audio element, which plays the
 *   preview clip. Item durationInMillis is not rewritten, as live does not.
 *   configure({ subscriptionDelayMs }) delays that promise (default 0).
 *   instance.subscribeURL is live's storekit deeplink for subscribe:
 *   https://finance-app.itunes.apple.com/deeplink?p=subscribe.
 *   instance.storefrontCountryCode is "us". snapshot().subscription is { has,
 *   previewOnly }, where has is the value hasMusicSubscription() resolves.
 * Explicit content (scripts/e2e-explicit-content.js): configure({ restricted:
 *   true }) records Apple's sign-in report (state.restricted). Live MusicKit
 *   applies that report only at sign-in, so authorize() applies it, and
 *   configure() applies it only while authorized and not latched. The effective
 *   value is instance.restrictedEnabled: the in-memory value once one is set,
 *   otherwise the stored itre while authorized (itre !== "0"), otherwise false.
 *   The instance setter always applies its value in memory and then latches:
 *   while latched, configure() and authorize() reports are ignored and not
 *   stored. The latch clears only on a fresh page load and on reset(). Setting
 *   the restriction while authorized and playing stops playback only on the
 *   first change to restricted (status moves to RESTRICTED); a Clean write
 *   (true) stops, an Allow write (false) does not. While it is true,
 *   setQueue, playNext and playLater drop songs whose contentRating is
 *   "explicit", as live does; a song with no rating stays. A setQueue removes
 *   them from the end, one queueItemsDidChange each, and keeps its start item
 *   by ID, or starts at 0 when that item was dropped. When the removal empties
 *   the queue, setQueue rejects CONTENT_RESTRICTED "Content restricted", the
 *   old queue stays, and the app gets no mediaPlaybackError: MusicKit's own
 *   subscriber throws first (3.2646.0). The fixture still records a
 *   playbackError transition (id null).
 *   configure({ explicitSongIds: [...] }) marks those songs explicit in queues
 *   and in library playlist tracks. MusicKit's
 *   stored report is localStorage music.arlet-e2e.itre ("1" or "0"), written
 *   only while authorized. unauthorize() removes it and clears the in-memory
 *   value but keeps the latch. reset() removes it. snapshot().storedRestriction
 *   reads it, and snapshot().restrictionLatched reports the latch.
 *   configure({ numericPlaylistCatalogIds: true }) serves playlist-1's songs
 *   with faithful numeric playParams.catalogId values (PLAYLIST_CATALOG_IDS),
 *   while queue items and library IDs keep their raw fixture IDs. reset()
 *   restores the raw fixture IDs.
 * UI polish ids (scripts/e2e-polish.js; docs/TESTING.md "UI polish"). Served
 * only at their own catalog paths, and the search term "polish" finds them.
 * album-polish: 2 discs, 4 tracks (703 s), editorial notes with HTML and a
 * script that sets window.__ARLET_POLISH_XSS__, label, copyright, genres.
 * Its tracks carry artwork with bgColor, so Now Playing tints when they play.
 * polish-bloom-blue, -orange, -dark and -pale carry deterministic artwork
 * colors for the Now Playing bloom screenshots.
 * album-polish-sparse: no release date, genres, label, notes or durations.
 * pl.polish-fixture: 2 songs and a description with HTML-looking text.
 *
 * Discovery ids (scripts/e2e-discovery.js; docs/TESTING.md "Apple Music
 * discovery features"). Search finds them with a term containing "discovery";
 * suggestions answer terms starting "pol" or "fix"; other terms get none.
 * artist-views: every view populated; editorialNotes with HTML and a script
 *   that sets window.__ARLET_DISCOVERY_XSS__; editorialArtwork.bannerUber.
 *   top-songs (8) and full-albums (30) page at 5 and 25 for the inline view.
 *   library-artist-views links it; GET /v1/me/library/artists/
 *   library-artist-views/albums answers 404, as seen on a real account.
 * artist-views-sparse: only top-songs and full-albums; no notes or artwork.
 *   Other requested views come back as { data: [] }.
 * album-discover: 4 tracks; other-versions (1), related-albums (3) and
 *   more-by-artist (0, so its shelf must stay hidden).
 * Search "discovery": top results; 60 albums (25 a page); station
 *   ra.discover-station-1; curator cur.discovery-fixture.
 * Genres 14 Pop, 20 Alternative, 21 Rock, 7 Electronic. Charts give songs
 *   per genre: no genre gets chart-song (30), genre 14 pop-chart (12) and
 *   genre 21 rock-chart (3). Only the no-genre and 14 charts carry the
 *   cityCharts and dailyGlobalTopCharts shelves; 21 never does.
 * configure({ genreStationPageSize: n }) pages a genre's stations n at a time
 * with `next`; 0 (the default) sends them all at once.
 * Station genres sg-pop (ra.genre-pop-1 with url, ra.genre-pop-2 without)
 *   and sg-rock (ra.genre-rock-1).
 * cur.discovery-fixture (curators) and apple.discovery-fixture
 *   (apple-curators): grouped-playlists view and include=playlists.
 * pl.discovery-curated-1, -curated-2, pl.discovery-apple-1, and the
 *   featured playlists: 2 songs each, with a curator relationship.
 * Request controls: configure({ delayTerms: { pol: 1200 } }) delays a
 *   suggestions term; configure({ rejectQueryKeys: ["views"] }) refuses any
 *   request carrying that query key as Apple refuses a query: an MKError with
 *   status 400, the shape failPaths throws; configure({ repeatViewCursor:
 *   true }) makes every page after the first point at itself. configure({
 *   failNextLibraryPage: { path: "playlist-big/tracks?offset=300" } }) fails
 *   the next GET whose path contains `path` (once unless once is false).
 *   configure({ rejectSkip }) fails every skipToNextItem() call until cleared,
 *   as a failed Windows media "next" would; recorded as { type:
 *   "skipRejected" } (header, Failed starts). reset() clears it.
 *   configure({ holdSetQueue: true }) holds queue rebuilds until releaseSetQueue() resolves
 *   them. configure({ rejectSetQueue: true }) rejects every setQueue() call
 *   (after any hold) until cleared, for a failed Play. configure({
 *   rejectSetQueueAfterStop: true }) stops, installs an empty queue and then
 *   rejects, as live does when nothing in the new queue is playable.
 *   configure({ rejectWithoutText: true }) gives refused starts the reason as
 *   their text. configure({ replayDelayMs }) delays the replay after Repeat
 *   One's or first-song Previous's stop, as preparing the song again does.
 *   configure({ prepareDelayMs }) delays a start from a stopped player, by
 *   selection or play(), as preparing the song does.
 *   configure({ autoplayStationDelayMs }) makes a songs setQueue with Autoplay
 *   on wait that long for the station before it resolves. configure({
 *   holdSeek: true }) records each seekToTime() call but
 *   holds its completion tick until releaseSeek(count) resolves the oldest.
 *   configure({ hideQueueSplice: true }) keeps native queue methods hidden
 *   while nativeQueueEdit is on, forcing the rebuild tier; configure({
 *   setQueueDelayMs: 150 }) slows every setQueue() so a queue edit races a
 *   second click in tests. snapshot().queueEdit.setQueueStarts counts entries,
 *   so a test can click while one is still delayed. configure({
 *   bigPlaylistDuplicate: { from: 3, to: 550 } }) serves playlist-big row `to`
 *   under row `from`'s ID, so a later page can repeat an earlier song.
 * Event controls (payloads as MusicKit sends them):
 *   emitAuthorizationStatus(false) sets isAuthorized = false, then emits
 *     authorizationStatusDidChange {}; true sets it back the same way.
 *   emitPlaybackDuration(240) emits playbackDurationDidChange
 *     { currentPlaybackDuration: 240 }.
 *   emitPlaybackVolume(0.4) sets the level (recorded as a "volume" transition),
 *     then emits playbackVolumeDidChange { type: "volumechange" }. The volume
 *     setter emits the same event only when the level changes.
 *   emitPlaybackState(1) sets the instance's playbackState to 1 (loading, per
 *     PlaybackStates), then emits playbackStateDidChange { state: 1 }. A test
 *     control to hold the status at a state the fixture passes through at once.
 *     It is not a claim about live MusicKit timing.
 *   setLive(true) turns the current item into live radio: a station queue
 *     (header, Station queues) with type "radioStation" and attributes.isLive.
 *     setLive(false) puts back what it replaced. The app clears live metadata
 *     when nowPlayingItemDidChange carries a non-live item.
 *   emitTimedMetadata({ title, artist }) emits timedMetadataDidChange with the
 *     bare TimedMetadata object, { title, performer: artist, album, links }
 *     (3.2646.0). It emits whether or not the item is live, so a test sets live
 *     first. snapshot().liveMetadata keeps { event, title, artist }.
 * Stream handoff and sign-in expiry (scripts/e2e-account-session.js;
 * docs/TESTING.md "Stream handoff and sign-in expiry"):
 *   MusicKit.configure(options) records the option names and
 *     suppressErrorDialog (never a token) in snapshot().configure.
 *   configure({ rejectMeStatus: 403 }) makes every /v1/me request reject
 *     with an MKError-shaped error (errorCode "ACCESS_DENIED", status and
 *     data.status); the request is still recorded. 0 or null clears it.
 *   hasMusicSubscription() while rejectMeStatus is set rejects
 *     "Account error.". On 401 or 403 it first sets isAuthorized false with no
 *     event (live me()), recorded as { type: "authorizationCleared" }. Live
 *     also caches a good answer for 900 s, which the fixture does not.
 *   authorize() while isAuthorized returns the stale token without a popup,
 *     as MusicKit does, and records { type: "authorize", popup: false }.
 *     Otherwise it records popup: true and clears rejectMeStatus. A refused
 *     sign-in (configure({ rejectAuthorize: true }), or a closed window) signs
 *     out and then rejects AUTHORIZATION_ERROR "Unauthorized".
 *   unauthorize() waits configure({ unauthorizeDelayMs }) (default 0), records
 *     "unauthorize", stops playback, sets isAuthorized = false and emits
 *     authorizationStatusDidChange. Live stops before every sign-in status
 *     change, so a sign-in and emitAuthorizationStatus() stop it too.
 *   reset() clears rejectMeStatus, rejectAuthorize and unauthorizeDelayMs.
 *   configure({ startUnauthorized: true }) makes MusicKit.configure() leave
 *     isAuthorized false, as after a restart once the sign-in expired. It is
 *     read at configure, so inject it before the page loads.
 *   configure({ otherAccount: true }) makes the library answer as another Apple
 *     ID: playlist-1 is missing from the library list, its detail and ?ids=.
 *   reset() clears both.
 *
 * Audit fixes (scripts/e2e-audit-fixes.js; docs/TESTING.md "Audit fixes"):
 *   configure({ hangAuthorize: true }) makes authorize() record
 *     { type: "authorize", popup: true, hung: true } and wait, like a sign-in
 *     window whose closed-window poll never fires. Each held call is counted
 *     in snapshot().authorizeHeld until releaseAuthorize(count) (default all;
 *     returns how many it released) lets the oldest calls finish through the
 *     normal path. reset() releases any held call too.
 *   configure({ authorizeUntilClosed: "first" }) holds the first authorize()
 *     after the call, "always" holds every one, until closeSignInWindow(). The
 *     held calls then reject "Unauthorized" one 500 ms poll later, as live
 *     does. They count in snapshot().authorizeHeld. Default false.
 *
 * API object (docs/TESTING.md "Audit fixes"): like MusicKit, every sign-in,
 *   sign-out and authorizationStatusDidChange replaces instance.api with a
 *   new object and records { type: "apiReset", generation }. A replaced
 *   object still answers catalog paths, but rejects /v1/me with a bare "403"
 *   MKError (ACCESS_DENIED), as the old token it carries would; those
 *   requests are recorded with staleApi: true. snapshot().apiGeneration is
 *   the current generation.
 *
 * Library view (scripts/e2e-library-view.js): configure({ librarySize }) also
 *   gives each album a dateAdded cycling through 37 days, with none on every
 *   7th item. Every 5th album is contentRating "explicit". Album titles
 *   "Écho" (i % 50 = 4) and "echo" (i % 50 = 9) tie under base collation.
 *   configure({ libraryView: true }) pages 120 library songs (titles, album
 *   and artist names, dateAdded, contentRating on some), serves six playlists
 *   (two named "Sunday Drive") and a "Road Trip" folder holding two of them.
 *   Each of the six opens with two songs, so the app can re-read one it changed.
 *   configure({ ratings: { "library-albums:<id>": 1 } }) replaces the rating
 *   map; reset() clears it and libraryView.
 *   configure({ repeatLibraryCursor: true }) makes every library list page
 *   after the first carry its own offset as `next`, so following it loops.
 *   configure({ tenThousandPlaylist: true }) serves detail-only playlist
 *   playlist-10000 with 10,000 songs paged 100 at a time; off by default so
 *   no other scenario's lists or counts include it. reset() clears both.
 *
 * Favorites (scripts/e2e-library-actions.js): POST and DELETE
 *   /v1/me/favorites read ids[<type>] from the query. A library song and its
 *   catalog twin (playParams.catalogId) are one favorite. GET
 *   /v1/me/library/{songs,albums,playlists}?ids= and
 *   /v1/catalog/us/{songs,albums,playlists}?ids= with extend=inFavorites answer
 *   one resource per id. inFavorites is true for a favorite and false once
 *   removed. An item the favorites store never held has no inFavorites when
 *   the ratings map rates it, so a configured rating decides, and false when it
 *   does not. configure({ favorites: { "library-songs:<id>": true } }) replaces
 *   the store (false means removed); configure({ omitInFavorites: true }) leaves
 *   the attribute off every answer. reset() clears both. Favorite reads never
 *   consume failNextLibraryPage.
 *
 * Pinned playlist artwork (scripts/e2e-pin-artwork.js; docs/TESTING.md
 *   "Pinned playlist artwork"): playlist-pin-art has an uploaded cover signed
 *   when answered; playlist-pin-nocover has no artwork. Neither is in the plain
 *   library list unless configure({ pinArtListExpired: true }) adds
 *   playlist-pin-art there with its cover signed 2026-01-01, so the link has
 *   expired. Unknown library ids answer 404 on detail and are left out of
 *   ?ids=.
 *
 * Shuffle across the collection (scripts/e2e-musickit-parity.js): album-long
 *   is a library album of six songs, long-1 to long-6, and playlist-big is
 *   1200 songs, past the 500-song shuffle limit.
 *
 * Saving a queue as a playlist (scripts/e2e-save-queue.js): POST
 *   /v1/me/library/playlists creates "saved-playlist-N" with the first track
 *   batch, and POST /v1/me/library/playlists/{id}/tracks appends the rest.
 *   Created playlists answer detail, ?ids= and paged /tracks reads like Apple.
 *   snapshot().playlistMutations has { creates, adds, created } in request
 *   order, each add carrying its IDs and a failed flag. configure({
 *   failNextPlaylistAdd: { nth: 3 } }) rejects the nth add POST once (set
 *   once: false to repeat every nth); reset() clears all playlists and counts.
 *   configure({ holdPlaylistAdd: true }) holds every add POST until
 *   releasePlaylistAdd() resolves them (returns how many); held calls are
 *   counted in snapshot().playlistAddHeld. reset() releases them too.
 *
 * Catalog extras (scripts/e2e-catalog-extras.js; docs/TESTING.md "Catalog
 *   extras"). Replay: GET /v1/me/music-summaries with filter[year]=latest
 *   returns one music-summaries resource (year 2026) with the requested views
 *   (top-songs, top-albums, top-artists; five items each), in Apple's
 *   documented shape: each item is a song-, album- or artist-period-summaries
 *   resource, with the song, album or artist in relationships.<kind>.data[0].
 *   That inner resource has attributes only when the request sends
 *   include[<kind>-period-summaries]=<kind>. Any other
 *   filter[year] is recorded and answered 400. configure({ replay }) takes
 *   "data" (default), "empty" ({ data: [] }, as Apple sends with no Replay) or
 *   "error" (404); reset() restores "data". snapshot().controls.replay.
 *   Record labels: GET /v1/catalog/us/record-labels/{id}?views=latest-releases,
 *   top-releases. rl-fixture-1 "Fixture Records" and rl-fixture-2 "Second
 *   Label" have three albums in each view, all distinct, and an HTML
 *   description. configure({ longLabelDescription: true }) gives rl-fixture-1
 *   a description over 160 characters, so its page collapses it behind More;
 *   reset() restores the short one. Library albums never carry a record-labels relationship, as on
 *   Apple. configure({ albumCatalogTwin: true }) makes album-1 link its catalog
 *   twin cat-album-1 under relationships.catalog when the request has
 *   include=catalog; reset() turns it off, so album-1 stays library-only.
 *   Activities: GET /v1/catalog/us/activities/{id}?include=playlists.
 *   act-fixture-1 "Workout" has 14 playlists in relationships.playlists.data
 *   and a next link (/v1/catalog/us/activities/act-fixture-1/playlists?offset=14),
 *   which answers { data: [] }. act-fixture-2 "Recovery" has 3 playlists, no next.
 *   Search: a types list naming record-labels or activities adds that group,
 *   with two results, for any term. Other search responses are unchanged.
 *   Songs: GET /v1/catalog/us/songs/{id} and ?ids= answer song-a and song-c
 *   with composerName, isrc, discNumber, trackNumber, releaseDate and genreNames.
 *   song-a has contentRating "explicit" and composerName "<b>Composer</b> A",
 *   so the app must render it as text. Apple sends no copyright or recordLabel
 *   on songs; albums carry both. include=albums on a song links the catalog
 *   album cat-album-1 (GET /v1/catalog/us/albums/cat-album-1: recordLabel,
 *   copyright, genreNames, releaseDate). Its include=record-labels links
 *   rl-fixture-1.
 *   Playlist folders: POST /v1/me/library/playlist-folders creates
 *   "saved-folder-N" under relationships.parent (or at the root) and records
 *   { id, name, parentId } in snapshot().playlistMutations.folders, with
 *   parentId null at the root. POST /v1/me/library/playlists with
 *   relationships.parent adds parentId to its playlistMutations.creates entry;
 *   with no parent the entry is unchanged. GET
 *   /v1/me/library/playlist-folders/{id}/children lists the items created under
 *   that parent in this session, after the seed children.
 *
 * Failures and holds (all cleared by reset()):
 *   configure({ failPaths: [{ path, status, retryAfter, times, method }] })
 *   replaces the list. A request whose path contains path (and whose method
 *   matches, when given) rejects with an MKError: errorCode, data.status and
 *   data.headers.get("Retry-After") (retryAfter in seconds). It fails times
 *   times (default 1), then answers as usual. The song lookup inside setQueue,
 *   playNext and playLater matches as GET /v1/catalog/us/songs?ids=a,b, which
 *   the app's own catalog reads never send (they pass ids as a query object).
 *   snapshot().failPathHits lists each hit as { path, method, status, at }.
 *   configure({ rejectPlayLater: n }) rejects the next n playLater() calls
 *   (transition playLaterRejected).
 *   configure({ emptyTracks404: true }) answers GET .../playlists/{id}/tracks
 *   of a playlist with no songs with Apple's 404 (error code 40403). The
 *   include=tracks detail read still answers an empty page.
 *   A rejected sign-in (configure({ rejectAuthorize: true })) puts up
 *   #musickit-dialog unless MusicKit was configured with suppressErrorDialog,
 *   as live does; reset() removes it.
 *   configure({ unratedIds }) removes contentRating from those songs in every
 *   response and queue item, and GET /v1/catalog/us/songs?ids= returns them.
 *
 * Missing resources: GET of one album, playlist, artist, song, record label or
 *   activity the fixture does not have rejects with Apple's 404 MKError (code
 *   40400), not an empty list. That covers playlist-1 under otherAccount and
 *   playlist-10000 while it is off.
 *
 * More catalog data: a song's include=albums album carries its attributes,
 *   and include[albums]=record-labels adds its label. filter[equivalents] on
 *   /v1/catalog/us/albums answers album-discover for 1500000001, and on /songs
 *   the song 1700000001 for 1500000002; both IDs 404 by themselves.
 *   pl.discovery-activity-1 names an activity as its curator. Station genre
 *   sg-rock also lists the live station ra.live-fixture (editorialNotes.short
 *   and tagline).
 *   Data controls, all off by default: broadcastStation adds
 *   ra.broadcast-fixture (streamingRadioSubType "Shoutcast") to sg-rock;
 *   recentlyPlayedRecommendation puts a group with attributes.kind
 *   "recently-played" first in /v1/me/recommendations; unplayableAlbums adds a
 *   search album and a chart album with attributes but no playParams.
 *   configure({ startDelayMs }) makes MusicKit.configure() resolve late, and
 *   getInstance() answers undefined until then; inject it before the page
 *   loads.
 *
 * Storefront: GET /v1/storefronts/us lists supportedLanguageTags and
 *   defaultLanguageTag, so the app adds l= to catalog reads.
 *
 * Unhandled requests: a request no route answers gets { data: [] } and is
 *   recorded in snapshot().unhandledRequests as "METHOD path". The list is kept
 *   in localStorage across reset() and reloads, and the runner fails the run on
 *   any entry. EMPTY_ROUTES names the routes allowed to answer empty, and why.
 */

// The page receives this function as text, so the seed is passed in as an
// argument (see musicFixtureSource) rather than read from module scope.
function installMusicKitFixture(fixtureSeed, controlNames, playlistCatalogIds) {
  if (window.__ARLET_E2E_MUSIC__) return;

  // Live PlaybackStates and MediaItem states.
  const LOADING = 1;
  const PLAYING = 2;
  const PAUSED = 3;
  const STOPPED = 4;
  const ENDED = 5;
  const COMPLETED = 10;
  const ITEM_LOADING = 1;
  const ITEM_PLAYING = 3;
  const ITEM_ENDED = 4;
  const ITEM_UNAVAILABLE = 5;
  const ITEM_RESTRICTED = 6;
  const ITEM_ERROR = 7;
  // Live MKInstance._handlePlaybackError rethrows only these reasons.
  const RETHROWN_REASONS = new Set([
    "CONTENT_EQUIVALENT",
    "CONTENT_RESTRICTED",
    "CONTENT_UNAVAILABLE",
    "CONTENT_UNSUPPORTED",
    "SERVER_ERROR",
    "SUBSCRIPTION_ERROR",
    "UNSUPPORTED_ERROR",
    "USER_INTERACTION_REQUIRED",
  ]);
  // The reason behind the boolean and number forms of the reject controls.
  const DEFAULT_REJECT_REASON = "SERVER_ERROR";
  // Live AsyncDebounce on play, pause and the players' seekToTime.
  const DEBOUNCE_MS = 250;
  // The request a failing start waits on; longer than the debounce.
  const START_REQUEST_MS = 300;
  // Live SKRealm polls for a closed sign-in window at this interval.
  const SIGN_IN_POLL_MS = 500;
  // Live MusicKit v3 enums. Each has its names and the reverse numbers, as
  // a TypeScript numeric enum does.
  const PlayerRepeatMode = {
    none: 0,
    one: 1,
    all: 2,
    0: "none",
    1: "one",
    2: "all",
  };
  const PlayerShuffleMode = { off: 0, songs: 1, 0: "off", 1: "songs" };
  const PlaybackBitrate = {
    STANDARD: 64,
    HIGH: 256,
    64: "STANDARD",
    256: "HIGH",
  };
  const REPEAT_MODES = [
    PlayerRepeatMode.none,
    PlayerRepeatMode.one,
    PlayerRepeatMode.all,
  ];
  const events = {
    playbackStateDidChange: "playbackStateDidChange",
    nowPlayingItemDidChange: "nowPlayingItemDidChange",
    playbackTimeDidChange: "playbackTimeDidChange",
    mediaPlaybackError: "mediaPlaybackError",
    queueItemsDidChange: "queueItemsDidChange",
    queuePositionDidChange: "queuePositionDidChange",
    shuffleModeDidChange: "shuffleModeDidChange",
    repeatModeDidChange: "repeatModeDidChange",
    autoplayEnabledDidChange: "autoplayEnabledDidChange",
    mediaItemStateDidChange: "mediaItemStateDidChange",
    // The app's events reader (src/musickit/events.ts) listens to these; the
    // event controls in the header emit them.
    authorizationStatusDidChange: "authorizationStatusDidChange",
    playbackDurationDidChange: "playbackDurationDidChange",
    // Live bitrate event; the harness's optional-API check reads it.
    playbackBitrateDidChange: "playbackBitrateDidChange",
    playbackVolumeDidChange: "playbackVolumeDidChange",
    timedMetadataDidChange: "timedMetadataDidChange",
    metadataDidChange: "metadataDidChange",
  };

  const track = (id, name, albumName = "Fixture Album") => ({
    id,
    type: "library-songs",
    attributes: {
      name,
      artistName: "Fixture Artist",
      albumName,
      durationInMillis: 180_000,
      playParams: { id, kind: "song", catalogId: id },
      artwork: {
        url: "https://example.invalid/{w}x{h}bb.jpg",
        width: 300,
        height: 300,
      },
    },
  });

  const cleanPlaylistTrack = track("song-e", "Track E");
  cleanPlaylistTrack.attributes.contentRating = "clean";
  const playlistItems = [
    track("song-a", "Track A"),
    track("song-duplicate", "Duplicate Occurrence"),
    track("song-c", "Track C"),
    track("song-duplicate", "Duplicate Occurrence"),
    cleanPlaylistTrack,
    track("song-f", "Track F"),
  ];
  const playlistIdByCatalogId = new Map(
    Object.entries(playlistCatalogIds).map(([id, catalogId]) => [
      catalogId,
      id,
    ]),
  );
  const playlistSourceId = (id) => {
    const value = String(id);
    return state.numericPlaylistCatalogIds && playlistIdByCatalogId.has(value)
      ? playlistIdByCatalogId.get(value)
      : value;
  };
  const albumItems = [
    track("album-a", "Album Track A", "Fixture Album"),
    track("album-b", "Album Track B", "Fixture Album"),
    track("album-c", "Album Track C", "Fixture Album"),
    track("album-d", "Album Track D", "Fixture Album"),
  ];

  // Catalog (not library) song: its rating and library add use the plain `songs` kind.
  const catalogSong = {
    id: "catalog-song",
    type: "songs",
    attributes: {
      name: "Catalog Song",
      artistName: "Fixture Artist",
      albumName: "Fixture Album",
      durationInMillis: 180_000,
      playParams: {
        id: "catalog-song",
        kind: "song",
        catalogId: "catalog-song",
      },
    },
  };
  const libraryDiscoverySong = track(
    "library-discovery-song",
    "Discovery Library Song",
  );
  libraryDiscoverySong.attributes.playParams = {
    id: libraryDiscoverySong.id,
    kind: "song",
  };
  const navTrack = (id, name, relationships) => {
    const resource = track(id, name, "Navigation Album");
    resource.attributes.playParams = { id, kind: "song", catalogId: id };
    if (relationships) resource.relationships = relationships;
    return resource;
  };
  const navResources = {
    // Two unnamed artist links whose names the artist text supplies.
    "nav-multi": (() => {
      const item = navTrack("nav-multi", "Navigation Multi Artist Song", {
        albums: { data: [{ id: "nav-album", type: "albums" }] },
        artists: {
          data: [
            { id: "nav-artist-one", type: "library-artists" },
            { id: "nav-artist-two", type: "artists" },
          ],
        },
      });
      item.attributes.artistName = "Artist One & Artist Two";
      return item;
    })(),
    "nav-missing": navTrack("nav-missing", "Navigation Without Relationships"),
    "nav-delayed": navTrack("nav-delayed", "Navigation Delayed Song"),
    "nav-race": navTrack("nav-race", "Navigation Race Song"),
    "nav-error": navTrack("nav-error", "Navigation Error Song"),
    // Artist links without names, as Apple sometimes returns them.
    "nav-unnamed": navTrack("nav-unnamed", "Navigation Unnamed Artists", {
      artists: {
        data: [
          { id: "nav-artist-one", type: "library-artists" },
          { id: "nav-artist-two", type: "artists" },
        ],
      },
    }),
  };

  // A library-only song: no catalog ID in playParams or relationships.
  const libraryOnlyItem = track("i.library-only", "Library Only Song");
  libraryOnlyItem.attributes.playParams = {
    id: "i.library-only",
    kind: "song",
  };
  navResources[libraryOnlyItem.id] = libraryOnlyItem;

  const stationResource = (id, name, url) => ({
    id,
    type: "stations",
    attributes: { name, ...(url ? { url } : {}) },
  });
  // A live radio station, and one a third party broadcasts.
  const liveStation = {
    id: "ra.live-fixture",
    type: "stations",
    attributes: {
      name: "Fixture Live Radio",
      isLive: true,
      url: "https://music.apple.com/us/station/fixture-live-radio/ra.live-fixture",
      playParams: {
        id: "ra.live-fixture",
        kind: "radioStation",
        format: "stream",
      },
      editorialNotes: {
        short: "Live around the clock",
        tagline: "Fixture radio, always on",
      },
    },
  };
  const broadcastStation = {
    id: "ra.broadcast-fixture",
    type: "stations",
    attributes: {
      name: "Fixture Broadcast Radio",
      isLive: true,
      streamingRadioSubType: "Shoutcast",
      stationProviderName: "Fixture Radio Network",
      url: "https://music.apple.com/us/station/fixture-broadcast-radio/ra.broadcast-fixture",
      playParams: {
        id: "ra.broadcast-fixture",
        kind: "radioStation",
        format: "stream",
      },
    },
  };
  // A tracks station starts with STATION_FIRST songs, gets one more each time
  // its last song is reached, and runs out at STATION_TOTAL.
  const STATION_FIRST = 3;
  const STATION_TOTAL = 5;
  const stationSongs = Array.from({ length: STATION_TOTAL }, (_, index) =>
    track(`station-song-${index + 1}`, `Station Song ${index + 1}`, "Station"),
  );
  const songStation = stationResource(
    "ra.song-one",
    "Navigation Song Station",
    "https://music.apple.com/us/station/navigation-song-station/ra.song-one",
  );
  // No url: playback must fall back to the station ID.
  const artistStation = stationResource("ra.artist-two", "Artist Two Station");
  const topSongItems = ["top-1", "top-2", "top-3"].map((id, index) => ({
    id,
    type: "songs",
    attributes: {
      name: `Top Song ${index + 1}`,
      artistName: "Artist Two",
      albumName: "Top Album",
      durationInMillis: 180_000,
      playParams: { id, kind: "song", catalogId: id },
    },
  }));

  // Apple can serve a song without artwork; the bloom must then render nothing.
  const trackWithoutArtwork = track("song-no-art", "Track Without Artwork");
  delete trackWithoutArtwork.attributes.artwork;

  // Library song for Get info. Its catalog twin is numeric, so the app reads it
  // through the catalog route; it is served by id only, not in any list.
  const getInfoSong = track("get-info-song", "Info Track", "Fixture Album");
  getInfoSong.attributes.playParams = {
    id: "get-info-song",
    kind: "song",
    catalogId: "1700000001",
  };
  // Library songs with IDs as Apple gives them, so the ID alone says library:
  // one with a catalog twin, and two without.
  const liveLibrarySong = (id, name, catalogId) => {
    const song = track(id, name);
    song.attributes.playParams = {
      id,
      kind: "song",
      isLibrary: true,
      ...(catalogId ? { catalogId } : {}),
    };
    return song;
  };
  const liveLibrarySongs = [
    liveLibrarySong("i.now-playing", "Now Playing Library", "1700000010"),
    liveLibrarySong("i.flag-only", "Flag Only Song"),
    liveLibrarySong("i.rating-only", "Rating Only Song"),
  ];
  // A song the fixture holds, or undefined.
  const seedItem = (id) => {
    const lookupId = playlistSourceId(id);
    return (
      liveLibrarySongs.find((song) => song.id === lookupId) ??
      (lookupId === "song-no-art" ? trackWithoutArtwork : undefined) ??
      (lookupId === "get-info-song" ? getInfoSong : undefined) ??
      (lookupId === "song-new"
        ? track(lookupId, "Newly Added Song")
        : undefined) ??
      // Songs the Autoplay and queue hooks make up.
      (/^(?:autoplay|bulk)-\d+$/u.test(lookupId)
        ? track(lookupId, lookupId)
        : undefined) ??
      stationSongs.find((item) => item.id === lookupId) ??
      playlistItems.find((item) => item.id === lookupId) ??
      topSongItems.find((item) => item.id === lookupId) ??
      bigItems.find((item) => item.id === lookupId) ??
      catalogPlaylistItems.find((item) => item.id === lookupId) ??
      albumItems.find((item) => item.id === lookupId) ??
      longAlbumItems.find((item) => item.id === lookupId) ??
      [
        ...polishAlbumTracks,
        ...polishSparseTracks,
        ...polishPlaylistTracks,
        ...polishBloomTracks,
      ].find((item) => item.id === lookupId) ??
      navResources[lookupId] ??
      discoveryTrackItems.find((item) => item.id === lookupId) ??
      (lookupId === catalogSong.id ? catalogSong : undefined) ??
      [
        ...SEARCH_RESULTS.songs,
        ...Object.values(CHARTS).flatMap((chart) => chart.songs ?? []),
        ...REPLAY_VIEWS["top-songs"],
      ].find((item) => item.id === lookupId)
    );
  };
  // Queue hooks name songs freely, so an unknown ID still queues as a song.
  const resource = (id) => seedItem(id) ?? track(id, id);
  const playlist = {
    id: "playlist-1",
    type: "library-playlists",
    attributes: {
      name: "Fixture Playlist",
      artistName: "Arlet E2E",
      trackCount: playlistItems.length,
      canEdit: true,
    },
  };
  const album = {
    id: "album-1",
    type: "library-albums",
    attributes: {
      name: "Fixture Album",
      artistName: "Fixture Artist",
      trackCount: albumItems.length,
    },
  };
  // Six songs, long-1 to long-6 in album order, for the shuffle group that
  // starts an album from its third song.
  const longAlbumItems = Array.from({ length: 6 }, (_, index) =>
    track(`long-${index + 1}`, `Long Track ${index + 1}`, "Long Album"),
  );
  const longAlbum = {
    id: "album-long",
    type: "library-albums",
    attributes: {
      name: "Long Album",
      artistName: "Fixture Artist",
      trackCount: longAlbumItems.length,
    },
  };

  // Seeded PRNG (mulberry32 over an FNV-1a hash of the seed), so a given seed
  // always produces the same shuffles.
  const createRandom = (seedText) => {
    let hash = 2166136261;
    for (const char of seedText) {
      hash ^= char.charCodeAt(0);
      hash = Math.imul(hash, 16777619);
    }
    return () => {
      hash = (hash + 0x6d2b79f5) | 0;
      let mixed = Math.imul(hash ^ (hash >>> 15), 1 | hash);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  };

  // MusicKit stores the restriction it is given under music.<team>.itre ("1" or
  // "0"), and a fresh page reads it back. The fixture uses one team name.
  const ITRE_KEY = "music.arlet-e2e.itre";
  const readStoredItre = () => {
    try {
      return localStorage.getItem(ITRE_KEY);
    } catch {
      // Storage is unavailable, so the fixture has no stored value.
      return null;
    }
  };
  const writeStoredItre = (value) => {
    try {
      if (value === undefined) localStorage.removeItem(ITRE_KEY);
      else localStorage.setItem(ITRE_KEY, value ? "1" : "0");
    } catch {
      // Storage is unavailable; nothing is kept.
    }
  };
  // Effective restriction (header comment): the in-memory value once set, else
  // the stored report while authorized, else false.
  const restrictionValue = () => {
    if (typeof state.restrictedValue === "boolean")
      return state.restrictedValue;
    if (instance.isAuthorized === true) {
      const stored = readStoredItre();
      if (stored !== null) return stored !== "0";
    }
    return false;
  };
  // Live status is RESTRICTED while authorized with the restriction on.
  const restrictionStatusRestricted = () =>
    instance.isAuthorized === true && restrictionValue();
  // MusicKit's internal restriction setter (non-latched path): applies the
  // value in memory, writes itre only while authorized, and stops playback when
  // the status moves to RESTRICTED. record adds the public setter's transition.
  const applyRestriction = (value, record = false) => {
    const wasRestricted = restrictionStatusRestricted();
    state.restrictedValue = value === true;
    if (instance.isAuthorized === true) writeStoredItre(state.restrictedValue);
    if (record) {
      state.transitions.push({
        type: "restrictedEnabled",
        value: state.restrictedValue,
      });
    }
    if (
      !wasRestricted &&
      restrictionStatusRestricted() &&
      instance.playbackState === PLAYING
    ) {
      instance.stop();
    }
  };
  const state = {
    configured: false,
    listeners: new Map(),
    requests: [],
    transitions: [],
    queue: [],
    // Live Queue.position: -1 until a song is chosen.
    queueIndex: -1,
    // The item the live player holds (instance.nowPlayingItem). Before the first
    // playback the player is a stub; a failed start by a caller destroys it.
    playerItem: undefined,
    playerUsed: false,
    playerDestroyed: false,
    // Live playOptions: startTime by item ID, used when that item starts.
    playOptions: new Map(),
    // End of each debounce window, and the seek still waiting out its delay.
    debounceUntil: { play: 0, pause: 0 },
    pendingSeek: undefined,
    // Songs that queue but fail when started: { id: reason }.
    failingStarts: {},
    // Station queues: live radio, and how many songs a tracks station has sent.
    stationLive: false,
    stationSupply: 0,
    stationId: null,
    // What setLive(true) replaced, so setLive(false) can put it back.
    beforeLive: undefined,
    // Autoplay requests left to fail, and live loadingAutoplayTracks.
    failAutoplayTracks: 0,
    failFavoriteReads: false,
    autoplayLoading: false,
    // Account controls (header). Held calls wait for the window to close.
    unauthorizeDelayMs: 0,
    authorizeUntilClosed: false,
    authorizeAttempts: 0,
    windowReleases: [],
    // Data controls (header); all off by default.
    recentlyPlayedRecommendation: false,
    unplayableAlbums: false,
    broadcastStation: false,
    startDelayMs: 0,
    // Live shuffle: shuffleMode 0 off or 1 songs, and the add-order song IDs
    // that unshuffleQueue restores (header comment).
    shuffleMode: PlayerShuffleMode.off,
    unshuffledIds: [],
    random: createRandom(fixtureSeed),
    // Live modes and volume, read and written through the instance.
    repeatMode: PlayerRepeatMode.none,
    volume: 1,
    // Bitrate (header comment).
    bitrate: PlaybackBitrate.HIGH,
    // Subscription (header comment). The delay applies to hasMusicSubscription().
    subscription: true,
    subscriptionDelayMs: 0,
    // Explicit content (header): Apple's report, the effective restriction, and
    // the song IDs marked explicit.
    restricted: false,
    // In-memory restriction (undefined until set) and the latch (header).
    restrictedValue: undefined,
    restrictionLatched: false,
    restrictedEnabledReads: 0,
    explicitSongIds: [],
    cleanSongIds: [],
    // Station queue (header); cleared by a songs queue, reset() and clearing.
    isStation: false,
    // Autoplay (header): the station answer, the station ID while one exists
    // (null otherwise), the last autoplay song number and autoplayEnabled.
    autoplayStation: "refused",
    autoplayStationId: null,
    autoplaySerial: 0,
    autoplayEnabled: true,
    contextTarget: undefined,
    delayPaths: [],
    rejectPaths: [],
    // Fails one matching GET before any response is served; see header.
    failNextLibraryPage: null,
    delayMs: 800,
    repeatPlaylistCursor: false,
    rejectPlay: false,
    rejectPlayTimes: 0,
    rejectPlayTimesReason: DEFAULT_REJECT_REASON,
    // Test-only: every skipToNextItem() fails until cleared.
    rejectSkip: false,
    // Test-only: rl-fixture-1 gets a description over 160 characters.
    longLabelDescription: false,
    // Test-only: every setQueue() rejects until cleared, so a Play's queue
    // setup can fail deterministically.
    rejectSetQueue: false,
    // Test-only: live replaceQueue stops before it finds nothing to play.
    rejectSetQueueAfterStop: false,
    // Test-only: a refused start carries only its reason, as MKError without text.
    rejectWithoutText: false,
    // Test-only: live prepares a song again after its own stop-and-replay.
    replayDelayMs: 0,
    // Test-only: live prepares a song after it stopped the player for it.
    prepareDelayMs: 0,
    // Test-only: how long setQueue waits for the Autoplay station.
    autoplayStationDelayMs: 0,
    // What MusicKit.configure was given to log to.
    logHandler: undefined,
    // Catalog IDs the item loader cannot resolve, and IDs that resolve but
    // are not playable (MusicKit drops those silently).
    unresolvedIds: [],
    // Real MusicKit does not look up songs queued as details, so an
    // unresolvable song is only found when it plays. Off by default.
    detailsSkipLookup: false,
    unplayableIds: [],
    nativeQueueEdit: true,
    numericPlaylistCatalogIds: false,
    hidePlaylistChanges: false,
    manyPlaylists: false,
    // Test-only: keep `queue` exposed but without splice, as some runtimes do.
    hideQueueSplice: false,
    queueEditDelayMs: 0,
    // Test-only: widens the window between two queue edits.
    setQueueDelayMs: 0,
    // Test-only: serves playlist-big row `to` under row `from`'s ID.
    bigPlaylistDuplicate: null,
    // Failure and hold controls (header comment).
    failPaths: [],
    failPathHits: [],
    rejectPlayLater: 0,
    // Bumped by reset(), so a held call released by it leaves the new state alone.
    generation: 0,
    emptyTracks404: false,
    genreStationPageSize: 0,
    unratedIds: [],
    unhandled: [],
    holdSetQueue: false,
    setQueueReleases: [],
    // Cumulative setQueue() entries; a delayed call is observable from here.
    setQueueStarts: 0,
    holdSeek: false,
    seekReleases: [],
    // Keyed `${type}:${id}`, e.g. `library-songs:song-a`; values are 1 or -1.
    ratings: {},
    // Favorites, and the ones removed since; keyed by favoriteKey().
    favorites: {},
    unfavorited: [],
    omitInFavorites: false,
    libraryAdds: [],
    // The playlist changed on another device; see its tracks route.
    playlistPrepended: false,
    // Library playlists created through the fixture, with their saved tracks.
    createdPlaylists: [],
    nextCreatedPlaylistId: 1,
    // Create/add playlist POSTs, in request order (header comment).
    playlistCreates: [],
    playlistAdds: [],
    playlistAddAttempts: 0,
    // Test-only: fail the nth add-to-playlist POST once.
    failNextPlaylistAdd: null,
    // Test-only: hold every add-to-playlist POST until releasePlaylistAdd().
    holdPlaylistAdd: false,
    playlistAddReleases: [],
    // Generated library albums and artists; 0 keeps the seed data only.
    librarySize: 0,
    // Library songs, playlists and the playlist folder (header comment).
    libraryView: false,
    // Detail-only 10,000-song playlist (header comment); off by default.
    tenThousandPlaylist: false,
    // album-1 links its catalog twin cat-album-1 (header comment); off, so
    // other suites keep a library-only album-1.
    albumCatalogTwin: false,
    // Artwork URL template for responses and queue items; "" keeps seed URLs.
    artworkTemplate: "",
    // Artwork sizing data (ARTWORK_* below); off, so other suites never see it.
    artworkGrid: false,
    // Pinned playlist artwork (header comment); off by default.
    pinArtListExpired: false,
    // Replay answer (header comment): "data", "empty" or "error".
    replay: "data",
    // Playlist folders created in this session (header comment).
    createdFolders: [],
    nextCreatedFolderId: 1,
    playlistFolderCreates: [],
    // Discovery controls (header comment); all off by default.
    delayTerms: {},
    rejectQueryKeys: [],
    repeatViewCursor: false,
    // Library list pages after the first repeat themselves (header comment).
    repeatLibraryCursor: false,
    liveMetadata: null,
    // Sign-in expiry controls (header comment).
    rejectMeStatus: 0,
    rejectAuthorize: false,
    // Fresh sign-in checks (header comment): no token at configure, and a
    // library without the pinned playlist.
    startUnauthorized: false,
    otherAccount: false,
    // Sign-in window that never reports back (audit fixes, cancel a stuck
    // sign-in). Held calls wait in authorizeReleases until releaseAuthorize().
    hangAuthorize: false,
    authorizeReleases: [],
    configureOptions: null,
  };
  // Failure mode: a control with a default but no initial value reads as
  // undefined after a page reload, so it looks changed by the last scenario.
  for (const name of controlNames) {
    if (state[name] === undefined) {
      throw new Error(`Fixture control has no initial value: ${name}`);
    }
  }
  // Lets the oldest held authorize() calls finish through the normal path.
  const releaseHeldAuthorize = (count = Infinity) => {
    const releases = state.authorizeReleases.splice(0, count);
    for (const release of releases) release();
    return releases.length;
  };
  // Lets every held playlist add POST finish through the normal path.
  const releaseHeldPlaylistAdd = () => {
    const releases = state.playlistAddReleases.splice(0);
    for (const release of releases) release();
    return releases.length;
  };
  const releaseSignInWindow = () => {
    const releases = state.windowReleases.splice(0);
    for (const release of releases) release();
    return releases.length;
  };
  const releaseHeldSetQueue = () => {
    const releases = state.setQueueReleases.splice(0);
    for (const release of releases) release();
    return releases.length;
  };
  const releaseHeldSeeks = (count = Infinity) => {
    const releases = state.seekReleases.splice(0, count);
    for (const release of releases) release();
    return releases.length;
  };
  let instance;

  const clone = (value) => JSON.parse(JSON.stringify(value));
  // Passed to emit for an event live publishes with no value at all.
  const NO_VALUE = Symbol("no value");
  const emit = (name, event = {}) => {
    for (const callback of [...(state.listeners.get(name) ?? [])]) {
      try {
        callback(event === NO_VALUE ? undefined : event);
      } catch (error) {
        state.transitions.push({
          type: "listenerError",
          event: name,
          error: String(error?.message ?? error),
        });
      }
    }
  };
  const currentItem = () => state.queue[state.queueIndex] ?? null;
  const musicKitFailure = (reason, message) => {
    const error = new Error(message);
    error.errorCode = reason;
    error.reason = reason;
    return error;
  };
  // Live MediaItem publishes each state change with the item itself.
  const setItemState = (item, itemState) => {
    item.state = itemState;
    emit(events.mediaItemStateDidChange, item);
  };
  // Live nowPlayingItem setter: a clear always publishes, and a new item ends
  // the previous one.
  const setPlayerItem = (item) => {
    if (item !== undefined) {
      if (item === state.playerItem) return;
      if (state.playerItem) setItemState(state.playerItem, ITEM_ENDED);
      state.playerItem = item;
      setItemState(item, ITEM_PLAYING);
    } else {
      state.playerItem = undefined;
    }
    emit(events.nowPlayingItemDidChange, { item });
  };
  // Live setPlaybackState publishes only a change.
  const setPlaybackState = (next) => {
    const oldState = instance.playbackState;
    if (oldState === next) return;
    instance.playbackState = next;
    emit(events.playbackStateDidChange, {
      oldState,
      state: next,
      nowPlayingItem: state.playerItem,
    });
  };
  // Live player stop(). The stub used before any playback does nothing.
  const stopPlayer = () => {
    if (!state.playerUsed) return;
    setPlayerItem(undefined);
    setPlaybackState(STOPPED);
  };
  // For the hooks that put a song straight into a MusicKit that is playing it.
  const holdCurrentItem = () => {
    state.playerItem = currentItem() ?? undefined;
    state.playerUsed = true;
    state.playerDestroyed = false;
  };
  const isLivePlayback = () => state.isStation && state.stationLive;
  // A live station only logs a warning for these calls.
  const ignoredOnLiveStation = (method, message) => {
    state.transitions.push({ type: "stationIgnored", method });
    console.warn(message);
  };
  // Live AsyncDebounce(250, immediate): a repeat inside the sliding window does
  // nothing, even when the first call failed.
  const debounced = (name) => {
    const now = Date.now();
    const ignored = now < state.debounceUntil[name];
    state.debounceUntil[name] = now + DEBOUNCE_MS;
    if (ignored) state.transitions.push({ type: `${name}Debounced` });
    return ignored;
  };
  // Live MKInstance swallows a playback failure unless its reason is listed.
  const rethrowListed = (error) => {
    logPlaybackError(error);
    if (error.reason && !RETHROWN_REASONS.has(error.reason)) return;
    throw error;
  };
  // Records a volume level and reports whether it changed. Callers decide
  // whether to emit playbackVolumeDidChange.
  const applyVolume = (value) => {
    const changed = state.volume !== value;
    state.volume = value;
    state.transitions.push({ type: "volume", value });
    return changed;
  };
  // Records a bitrate and emits playbackBitrateDidChange { bitrate } when it
  // changes, as live BitrateCalculator's setter does. reset() passes record
  // false, because it clears the transitions before it restores the bitrate.
  const setBitrate = (value, record = true) => {
    if (value === state.bitrate) return false;
    state.bitrate = value;
    if (record) state.transitions.push({ type: "bitrate", value });
    emit(events.playbackBitrateDidChange, { bitrate: value });
    return true;
  };
  // Live hasMusicSubscription needs an authorized user with a subscription.
  const hasSubscription = () =>
    state.subscription && instance.isAuthorized === true;
  // Preview-only playback reports the 30-second clip's duration (header).
  const playbackDurationNow = () => (instance.previewOnly ? 30 : 180);
  // Station queues read shuffle and repeat as 0 (live BaseShuffler and
  // BaseRepeatable). The stored values are kept and return after the station.
  const shuffleModeOf = () =>
    state.isStation ? PlayerShuffleMode.off : state.shuffleMode;
  const repeatModeOf = () =>
    state.isStation ? PlayerRepeatMode.none : state.repeatMode;
  // setQueue({ station }) or a station URL starts a station queue.
  const isStationOptions = (options) =>
    (options?.station !== undefined && options?.station !== null) ||
    (typeof options?.url === "string" && /\/station\//u.test(options.url));
  // Live ContinuousPlaybackController rejects with UNSUPPORTED_ERROR.
  const stationRejected = (method, message) => {
    state.transitions.push({ type: "stationRejected", method });
    const error = new Error(message);
    error.errorCode = "UNSUPPORTED_ERROR";
    error.reason = "UNSUPPORTED_ERROR";
    return error;
  };
  const queueRecord = {
    get items() {
      return state.queue;
    },
    get position() {
      return state.queue.length ? state.queueIndex : -1;
    },
    // Live Queue.position is writable: the setter moves the index and emits
    // queuePositionDidChange only when the position changes. Out-of-range
    // values are ignored, and nothing else (playback, the item) changes.
    set position(value) {
      if (
        !Number.isInteger(value) ||
        value < 0 ||
        value >= state.queue.length ||
        value === state.queueIndex
      ) {
        return;
      }
      const oldPosition = queueRecord.position;
      state.queueIndex = value;
      emit(events.queuePositionDidChange, { oldPosition, position: value });
      queueStationTrack();
      topUpAutoplay();
    },
    get length() {
      return state.queue.length;
    },
    get isEmpty() {
      return state.queue.length === 0;
    },
    item(index) {
      return state.queue[index] ?? null;
    },
    // Live Queue getters (header, Autoplay). Unplayed songs start at the
    // position, as live slice(position) does, so the current song counts.
    get autoplayItems() {
      return state.queue.filter((item) => item.isAutoplay === true);
    },
    get userAddedItems() {
      return state.queue.filter((item) => item.isAutoplay !== true);
    },
    get unplayedAutoplayItems() {
      return state.queue
        .slice(Math.max(0, queueRecord.position))
        .filter((item) => item.isAutoplay === true);
    },
    get unplayedUserItems() {
      return state.queue
        .slice(Math.max(0, queueRecord.position))
        .filter((item) => item.isAutoplay !== true);
    },
    get appendTargetIndex() {
      let end = state.queue.length;
      const first = state.queue.findIndex((item) => item.isAutoplay === true);
      if (first !== -1 && queueRecord.position < first) end = first;
      return end;
    },
    get hasAutoplayStation() {
      return state.autoplayStationId !== null;
    },
  };

  const syncProviderQueue = (emitQueue = true, emitCurrent = true) => {
    if (!state.queue.length) state.queueIndex = -1;
    else
      state.queueIndex = Math.max(
        -1,
        Math.min(state.queueIndex, state.queue.length - 1),
      );
    if (emitQueue) emit(events.queueItemsDidChange, [...state.queue]);
    if (emitCurrent) {
      emit(events.nowPlayingItemDidChange, { item: state.playerItem });
      // A new item starts at zero with a known duration, as MusicKit reports it.
      emit(events.playbackTimeDidChange, {
        currentPlaybackTime: 0,
        currentPlaybackDuration: playbackDurationNow(),
      });
    }
  };

  const idsFromOptions = (options) => {
    if (Array.isArray(options?.items)) {
      return options.items.map((item) => playlistSourceId(item?.id));
    }
    const list = options?.songs ?? options?.musicVideos ?? [];
    return Array.isArray(list) ? list.map(playlistSourceId) : [];
  };
  // With an artwork template set, each artwork URL is replaced by it, with
  // `{id}` standing for the resource ID. Without one, the copy is unchanged.
  const templateArtwork = (value, owner) => {
    if (!state.artworkTemplate || value === undefined) return value;
    const copy = clone(value);
    const visit = (node, inherited) => {
      if (Array.isArray(node)) {
        for (const entry of node) visit(entry, inherited);
        return;
      }
      if (!node || typeof node !== "object") return;
      const id = typeof node.id === "string" ? node.id : inherited;
      if (typeof node.artwork?.url === "string") {
        node.artwork.url = state.artworkTemplate.replace(
          "{id}",
          encodeURIComponent(id ?? "artwork"),
        );
      }
      for (const child of Object.values(node)) visit(child, id);
    };
    visit(copy, owner);
    return copy;
  };
  const withFixtureRating = (item) => {
    if (!item.attributes) return item;
    let rated = item;
    if (state.unratedIds.includes(item.id)) {
      const unrated = { ...item.attributes };
      delete unrated.contentRating;
      rated = { ...item, attributes: unrated };
    } else {
      const contentRating = state.explicitSongIds.includes(item.id)
        ? "explicit"
        : state.cleanSongIds.includes(item.id)
          ? "clean"
          : undefined;
      if (contentRating) {
        rated = { ...item, attributes: { ...item.attributes, contentRating } };
      }
    }
    const catalogId =
      state.numericPlaylistCatalogIds &&
      Object.prototype.hasOwnProperty.call(playlistCatalogIds, item.id)
        ? playlistCatalogIds[item.id]
        : undefined;
    if (!catalogId) return rated;
    return {
      ...rated,
      attributes: {
        ...rated.attributes,
        playParams: { ...rated.attributes.playParams, catalogId },
      },
    };
  };
  const isExplicitId = (id) =>
    mediaItem(id).attributes?.contentRating === "explicit";
  // Live MediaItem has an `artwork` getter over its attributes, and the app
  // reads a queue item's artwork only from there.
  const withItemArtwork = (item, owner) => {
    if (!item.attributes?.artwork) return item;
    const templated = templateArtwork(item, owner);
    return { ...templated, artwork: clone(templated.attributes.artwork) };
  };
  // Live MediaItem.type is playParams.kind first: a queued song reads "song".
  const mediaItem = (id) => {
    const item = clone(withFixtureRating(resource(String(id))));
    item.type = item.attributes?.playParams?.kind ?? item.type ?? "song";
    return withItemArtwork(item, String(id));
  };
  const captureQueue = () => ({
    items: state.queue.map((item) => ({
      id: item.id,
      title: item.attributes?.name ?? item.title ?? item.id,
      artistName: item.attributes?.artistName ?? item.artistName,
      resourceType: item.type,
    })),
    index: state.queue.length ? state.queueIndex : -1,
    activeId: currentItem()?.id ?? null,
    isStation: state.isStation,
    unshuffledIds: [...state.unshuffledIds],
    autoplay: {
      ids: queueRecord.autoplayItems.map((item) => item.id),
      appendTargetIndex: queueRecord.appendTargetIndex,
      hasStation: queueRecord.hasAutoplayStation,
    },
  });

  // Mirrors MusicKit's Shuffler. Each helper only rewrites state; the caller
  // emits the events.
  const shuffledCopy = (items) => {
    const copy = [...items];
    for (let index = copy.length - 1; index > 0; index -= 1) {
      const pick = Math.floor(state.random() * (index + 1));
      [copy[index], copy[pick]] = [copy[pick], copy[index]];
    }
    return copy;
  };
  const sameOrder = (a, b) =>
    a.length === b.length && a.every((item, index) => item === b[index]);
  // The item at the current position is set aside and leads the queue; the
  // rest are shuffled, and redrawn while the order comes out unchanged. The
  // position itself is not moved.
  const shuffleQueue = () => {
    const position = state.queue.length ? state.queueIndex : -1;
    const rest = [...state.queue];
    const current =
      position > -1 &&
      position < rest.length &&
      rest[position].isAutoplay !== true
        ? rest.splice(position, 1)
        : [];
    // Live Shuffler shuffles userAddedItems only, so autoplay songs keep the end.
    const autoplay = rest.filter((item) => item.isAutoplay === true);
    const userRest = rest.filter((item) => item.isAutoplay !== true);
    let shuffled = shuffledCopy(userRest);
    while (shuffled.length > 1 && sameOrder(shuffled, userRest)) {
      shuffled = shuffledCopy(userRest);
    }
    state.queue = [...current, ...shuffled, ...autoplay];
  };
  // Restores add order from unshuffledIds. A repeated ID maps to its last
  // index, so its copies overwrite one another in the sparse array and one
  // copy is lost (the live quirk). Items not in the list follow in queue order.
  const unshuffleQueue = () => {
    const position = state.queue.length ? state.queueIndex : -1;
    const playing = position > -1 ? state.queue[position] : undefined;
    const indexById = new Map();
    state.unshuffledIds.forEach((id, index) => indexById.set(id, index));
    const sparse = [];
    const extras = [];
    let remembered;
    state.queue.forEach((item, index) => {
      const target = indexById.get(item.id);
      if (target === undefined) {
        extras.push(item);
        return;
      }
      sparse[target] = item;
      if (index === position) remembered = target;
    });
    // filter() skips the holes that the sparse array leaves.
    const compacted = sparse.filter(() => true);
    state.queue = [...compacted, ...extras];
    if (playing !== undefined) {
      // The remembered slot is filled (by the surviving copy when one was
      // lost), so its position among the compacted items is always in range.
      // A playing extra has no add-order slot, so it sits after the compacted
      // items. Live quirk, on purpose (docs/TESTING.md "Shuffle model"): the
      // remembered value is the UNcompacted slot from the id-to-index map, so
      // it can be past the end, or point at another copy, once a repeated copy
      // is lost. Readers tolerate that: currentItem() is null-safe and
      // shuffleQueue ignores a position outside the queue.
      state.queueIndex =
        remembered ?? compacted.length + extras.indexOf(playing);
    }
  };
  // Replaces the queue as setQueue does: add order is recorded, then with
  // shuffle on the queue is shuffled around `index`.
  const replaceQueue = (items, index) => {
    state.queue = items;
    state.queueIndex = index;
    state.unshuffledIds = items.map((item) => item.id);
    if (shuffleModeOf() === PlayerShuffleMode.songs) shuffleQueue();
  };

  // Autoplay (header comment). Live bag defaults: maxQueueSizeForAutoplay 50
  // and maxUpcomingTracksToMaintain 10.
  const AUTOPLAY_STATION_ID = "ra.autoplay-fixture";
  const AUTOPLAY_QUEUE_LIMIT = 50;
  const AUTOPLAY_UPCOMING_LIMIT = 10;
  const recordAutoplayRequest = (method, path, status) => {
    state.requests.push({ method, path, status, startedAt: Date.now() });
  };
  const autoplayMediaItem = (id, number) => {
    const item = track(id, `Autoplay Song ${number}`);
    item.type = "song";
    item.isAutoplay = true;
    return withItemArtwork(item, id);
  };
  // Live Queue.splice per song, so each removal emits queueItemsDidChange.
  // Only songs after the position go, as live stopAutoplay and repeat do.
  // Autoplay runs inside playback calls (setQueue, selectIndex, splice, the
  // repeat and autoplay setters). A fixture bug there must not throw into the
  // app, so a failure is recorded as an autoplayError transition instead.
  const guardAutoplay = (step, work) => {
    try {
      work();
    } catch (error) {
      state.transitions.push({
        type: "autoplayError",
        step,
        message: String(error?.message ?? error),
      });
    }
  };
  const removeUpcomingAutoplay = () =>
    guardAutoplay("remove", () => {
      const removed = [];
      for (
        let index = state.queue.length - 1;
        index > queueRecord.position;
        index -= 1
      ) {
        if (state.queue[index].isAutoplay !== true) continue;
        removed.unshift(state.queue[index].id);
        state.queue.splice(index, 1);
        emit(events.queueItemsDidChange, [...state.queue]);
      }
      if (removed.length > 0) {
        state.transitions.push({ type: "autoplayRemoved", ids: removed });
      }
    });
  // Live SerialPlaybackController.queueAutoplayTracks: the limit counts the
  // upcoming autoplay songs after the position. It returns how many to ask for.
  const autoplayNeed = () => {
    if (
      state.autoplayStationId === null ||
      state.isStation ||
      !state.autoplayEnabled ||
      state.repeatMode !== PlayerRepeatMode.none ||
      queueRecord.length === 0 ||
      queueRecord.unplayedUserItems.length > AUTOPLAY_QUEUE_LIMIT ||
      state.autoplayLoading
    ) {
      return 0;
    }
    const playingAutoplay = currentItem()?.isAutoplay === true ? 1 : 0;
    return Math.max(
      0,
      AUTOPLAY_UPCOMING_LIMIT -
        queueRecord.unplayedAutoplayItems.length +
        playingAutoplay,
    );
  };
  // Live clears loadingAutoplayTracks only after a success (no `finally`), so a
  // failed request leaves it set and Autoplay stays off for the session.
  const requestAutoplayTracks = (need) => {
    state.autoplayLoading = true;
    const failed = state.failAutoplayTracks > 0;
    if (failed) state.failAutoplayTracks -= 1;
    recordAutoplayRequest(
      "POST",
      `/v1/me/stations/next-tracks/${AUTOPLAY_STATION_ID}`,
      failed ? 500 : 200,
    );
    if (failed) throw musicKitError(500);
    return Array.from({ length: need }, () => {
      state.autoplaySerial += 1;
      return autoplayMediaItem(
        `autoplay-${state.autoplaySerial}`,
        state.autoplaySerial,
      );
    });
  };
  // Appended at appendTargetIndex (one queueItemsDidChange, as one splice).
  const appendAutoplayTracks = (items) => {
    state.queue.splice(queueRecord.appendTargetIndex, 0, ...items);
    state.transitions.push({
      type: "autoplayTopUp",
      ids: items.map((item) => item.id),
    });
    emit(events.queueItemsDidChange, [...state.queue]);
    state.autoplayLoading = false;
  };
  const topUpAutoplay = () =>
    guardAutoplay("topUp", () => {
      const need = autoplayNeed();
      if (need) appendAutoplayTracks(requestAutoplayTracks(need));
    });
  // Live startAutoplay: a songs queue with autoplay on, repeat none and no
  // station yet asks for one. "refused" answers 403 and the queue gets none.
  const openAutoplayStation = () => {
    if (
      state.autoplayStationId !== null ||
      state.isStation ||
      !state.autoplayEnabled ||
      state.repeatMode !== PlayerRepeatMode.none ||
      queueRecord.length === 0
    ) {
      return;
    }
    const ok = state.autoplayStation === "ok";
    recordAutoplayRequest("POST", "/v1/me/stations/continuous", ok ? 200 : 403);
    if (!ok) return;
    state.autoplayStationId = AUTOPLAY_STATION_ID;
    const need = autoplayNeed();
    if (need) appendAutoplayTracks(requestAutoplayTracks(need));
  };
  const startAutoplayStation = () =>
    guardAutoplay("start", openAutoplayStation);
  // Live stopAutoplay: the station goes, and unplayed autoplay songs with it.
  const stopAutoplayStation = () => {
    state.autoplayStationId = null;
    removeUpcomingAutoplay();
  };
  // Live autoplayEnabled setter: it publishes the bare boolean only on a
  // change, and the controller then starts or stops autoplay.
  const setAutoplayEnabled = (value) => {
    const next = Boolean(value);
    if (next === state.autoplayEnabled) return;
    state.autoplayEnabled = next;
    emit(events.autoplayEnabledDidChange, next);
    if (next) startAutoplayStation();
    else stopAutoplayStation();
  };
  const readAutoplayEnabled = () => state.autoplayEnabled;

  // A playlist past the queue cap. "big-0001" is a catalog song Apple marks
  // unstreamable (no playParams), as removed songs appear in the API.
  const BIG_PLAYLIST_SIZE = 1200;
  const BIG_PAGE_SIZE = 300;
  const bigItems = Array.from({ length: BIG_PLAYLIST_SIZE }, (_, index) => {
    const id = `big-${String(index).padStart(4, "0")}`;
    const item = track(id, `Big Track ${index}`, "Big Album");
    if (index === 1) {
      item.type = "songs";
      delete item.attributes.playParams;
    }
    // Long text must truncate instead of widening rows.
    if (index === 2) {
      item.attributes.name = `${"A Very Long Song Title ".repeat(8)}(Remastered)`;
      item.attributes.albumName = `${"An Extremely Long Album Name ".repeat(8)}(Deluxe)`;
    }
    return item;
  });
  const bigPlaylist = {
    id: "playlist-big",
    type: "library-playlists",
    attributes: {
      name: "Big Playlist With A Very Long Name That Keeps Going To Test Truncation",
      artistName: "Arlet E2E",
      trackCount: BIG_PLAYLIST_SIZE,
      canEdit: true,
    },
  };
  const bigPlaylistPage = (path) => {
    const offset = Number(
      new URLSearchParams(String(path).split("?")[1] ?? "").get("offset") ?? 0,
    );
    const next = offset + BIG_PAGE_SIZE;
    const duplicate = state.bigPlaylistDuplicate;
    const copySource =
      duplicate &&
      Number.isInteger(duplicate.from) &&
      Number.isInteger(duplicate.to) &&
      offset <= duplicate.to &&
      duplicate.to < next
        ? bigItems[duplicate.from]
        : undefined;
    return {
      data: bigItems.slice(offset, next).map((item, index) => {
        const copy =
          copySource && offset + index === duplicate.to
            ? {
                ...item,
                id: copySource.id,
                attributes: {
                  ...item.attributes,
                  playParams: clone(copySource.attributes.playParams),
                },
              }
            : item;
        return clone(withFixtureRating(copy));
      }),
      ...(next < BIG_PLAYLIST_SIZE
        ? {
            next: `/v1/me/library/playlists/playlist-big/tracks?offset=${next}`,
          }
        : {}),
    };
  };
  // Detail-only 10,000-song playlist (header comment); pages build tracks on
  // demand so the fixture pays nothing unless the control is enabled.
  const TEN_THOUSAND_PLAYLIST_SIZE = 10_000;
  const tenThousandPlaylist = {
    id: "playlist-10000",
    type: "library-playlists",
    attributes: {
      name: "Ten Thousand Playlist",
      artistName: "Arlet E2E",
      trackCount: TEN_THOUSAND_PLAYLIST_SIZE,
      canEdit: false,
    },
  };
  const tenThousandPlaylistPage = (path) => {
    const params = new URLSearchParams(String(path).split("?")[1] ?? "");
    const offset =
      Math.max(0, Math.floor(Number(params.get("offset") ?? 0))) || 0;
    const requested = Math.floor(Number(params.get("limit") ?? 100));
    const limit =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, 100)
        : 100;
    const end = Math.min(TEN_THOUSAND_PLAYLIST_SIZE, offset + limit);
    return {
      data: Array.from({ length: Math.max(0, end - offset) }, (_, index) => {
        const number = offset + index;
        return track(
          `tenk-${String(number).padStart(5, "0")}`,
          `Ten Thousand Track ${number + 1}`,
          "Ten Thousand Album",
        );
      }),
      ...(end < TEN_THOUSAND_PLAYLIST_SIZE
        ? {
            next: `/v1/me/library/playlists/playlist-10000/tracks?offset=${end}&limit=${limit}`,
          }
        : {}),
    };
  };

  // A catalog playlist of 30 songs, paged 25 at a time like Apple. Its ID is
  // used only here, so the seed lookups for other IDs are unchanged.
  const catalogPlaylistItems = Array.from({ length: 30 }, (_, index) => ({
    ...track(
      `pl-catalog-${String(index + 1).padStart(2, "0")}`,
      `Catalog Playlist Track ${index + 1}`,
      "Catalog Playlist Album",
    ),
    type: "songs",
  }));
  const catalogPlaylist = {
    id: "pl.catalog-fixture",
    type: "playlists",
    attributes: {
      name: "Catalog Fixture Playlist",
      curatorName: "Apple Music",
      trackCount: catalogPlaylistItems.length,
      playParams: { id: "pl.catalog-fixture", kind: "playlist" },
    },
  };
  // `next` names the following page with the same path and a new offset.
  const catalogTrackPage = (path) => {
    const [pathname, search = ""] = String(path).split("?");
    const offset = Number(new URLSearchParams(search).get("offset") ?? 0);
    const next = offset + 25;
    return {
      data: catalogPlaylistItems.slice(offset, next).map(clone),
      ...(next < catalogPlaylistItems.length
        ? { next: `${pathname}?offset=${next}` }
        : {}),
    };
  };
  // UI polish data (ids in the header comment). Shaped as Apple returns
  // catalog resources: notes and descriptions are `{ standard, short }` text.
  const polishTrack = (id, name, { disc, number, ms, url, album }) => ({
    id,
    type: "songs",
    attributes: {
      name,
      artistName: "Fixture Artist",
      albumName: album,
      ...(ms === undefined ? {} : { durationInMillis: ms }),
      ...(disc === undefined ? {} : { discNumber: disc }),
      trackNumber: number,
      ...(url ? { url } : {}),
      artwork: polishArtwork(id),
      playParams: { id, kind: "song", catalogId: id },
    },
  });
  const polishArtwork = (id) => ({
    url: `https://is1-ssl.mzstatic.com/image/thumb/Music/e2e/${id}/{w}x{h}bb.jpg`,
    width: 1200,
    height: 1200,
    bgColor: "1c2b3a",
    textColor1: "f2f2f7",
    textColor2: "d1d1d6",
    textColor3: "aeaeb2",
    textColor4: "8e8e93",
  });
  const polishBloomTracks = [
    { id: "polish-bloom-blue", name: "Bloom Blue", bgColor: "0756d8" },
    { id: "polish-bloom-orange", name: "Bloom Orange", bgColor: "e84b08" },
    { id: "polish-bloom-dark", name: "Bloom Dark", bgColor: "17191e" },
    { id: "polish-bloom-pale", name: "Bloom Pale", bgColor: "f4ead7" },
  ].map(({ id, name, bgColor }, index) => {
    const item = polishTrack(id, name, {
      number: index + 1,
      album: "Now Playing Bloom Fixtures",
    });
    item.attributes.artwork = { ...polishArtwork(id), bgColor };
    return item;
  });
  const POLISH_ALBUM_SLUG = "polish-fixture-album";
  const polishAlbumTracks = [
    polishTrack("polish-d1-t1", "Polish Disc One Track One", {
      disc: 1,
      number: 1,
      ms: 215_000,
      album: "Polish Fixture Album",
      url: `https://music.apple.com/us/album/${POLISH_ALBUM_SLUG}/album-polish?i=polish-d1-t1`,
    }),
    polishTrack("polish-d1-t2", "Polish Disc One Track Two", {
      disc: 1,
      number: 2,
      ms: 187_000,
      album: "Polish Fixture Album",
      url: `https://music.apple.com/us/album/${POLISH_ALBUM_SLUG}/album-polish?i=polish-d1-t2`,
    }),
    polishTrack("polish-d2-t1", "Polish Disc Two Track One", {
      disc: 2,
      number: 1,
      ms: 240_000,
      album: "Polish Fixture Album",
      url: `https://music.apple.com/us/album/${POLISH_ALBUM_SLUG}/album-polish?i=polish-d2-t1`,
    }),
    polishTrack("polish-d2-t2", "Polish Disc Two Track Two", {
      disc: 2,
      number: 2,
      ms: 61_000,
      album: "Polish Fixture Album",
      url: `https://music.apple.com/us/album/${POLISH_ALBUM_SLUG}/album-polish?i=polish-d2-t2`,
    }),
  ];
  const polishAlbum = {
    id: "album-polish",
    type: "albums",
    attributes: {
      name: "Polish Fixture Album",
      artistName: "Fixture Artist",
      releaseDate: "2019-05-17",
      trackCount: polishAlbumTracks.length,
      genreNames: ["Alternative", "Rock"],
      recordLabel: "Fixture Records",
      copyright: "℗ 2019 Fixture Records",
      url: `https://music.apple.com/us/album/${POLISH_ALBUM_SLUG}/album-polish`,
      editorialNotes: {
        standard:
          "<i>Bold</i> & notes<br>line 2 <script>window.__ARLET_POLISH_XSS__ = true</script>",
        short: "Short <b>notes</b> & more",
      },
      artwork: polishArtwork("album-polish"),
      playParams: { id: "album-polish", kind: "album" },
    },
  };
  // No release date, genres, label, notes or durations: nothing may be invented.
  const polishSparseAlbum = {
    id: "album-polish-sparse",
    type: "albums",
    attributes: {
      name: "Polish Sparse Album",
      artistName: "Fixture Artist",
      trackCount: 1,
      playParams: { id: "album-polish-sparse", kind: "album" },
    },
  };
  const polishSparseTracks = [
    polishTrack("polish-sparse-t1", "Polish Sparse Track", {
      number: 1,
      album: "Polish Sparse Album",
    }),
  ];
  const polishAlbums = {
    "album-polish": { album: polishAlbum, tracks: polishAlbumTracks },
    "album-polish-sparse": {
      album: polishSparseAlbum,
      tracks: polishSparseTracks,
    },
  };
  const polishPlaylistTracks = [
    polishTrack("polish-pl-01", "Polish Playlist Track One", {
      number: 1,
      ms: 200_000,
      album: "Polish Playlist Album",
      url: "https://music.apple.com/us/album/polish-playlist-album/polish-pl-01",
    }),
    polishTrack("polish-pl-02", "Polish Playlist Track Two", {
      number: 1,
      ms: 185_000,
      album: "Polish Playlist Album",
      url: "https://music.apple.com/us/album/polish-playlist-album/polish-pl-02",
    }),
  ];
  const polishPlaylist = {
    id: "pl.polish-fixture",
    type: "playlists",
    attributes: {
      name: "Polish Fixture Playlist",
      curatorName: "Apple Music",
      trackCount: polishPlaylistTracks.length,
      description: {
        standard:
          'Plain <em>text</em> & a <img src="x" onerror="window.__ARLET_POLISH_XSS__ = true">',
        short: "Short note",
      },
      url: "https://music.apple.com/us/playlist/polish-fixture-playlist/pl.polish-fixture",
      artwork: polishArtwork("pl.polish-fixture"),
      playParams: { id: "pl.polish-fixture", kind: "playlist" },
    },
  };

  // Discovery data (ids in the header comment). Shaped as Apple returns
  // catalog resources; the routes below read only what the request asks for.
  const nonNegativeInt = (value) => {
    const number = Math.floor(Number(value));
    return Number.isFinite(number) && number > 0 ? number : 0;
  };
  const pagingOf = (params, fallbackLimit, cap) => {
    const requested = Math.floor(Number(params.limit));
    return {
      offset: nonNegativeInt(params.offset),
      limit:
        Number.isFinite(requested) && requested > 0
          ? Math.min(requested, cap)
          : fallbackLimit,
    };
  };
  const listParam = (value) =>
    String(value ?? "")
      .split(",")
      .filter(Boolean);
  // Query parameters from the path's own `?` and from the call. Extra keys
  // such as `l=` or `limit` are simply ignored by the routes that do not use
  // them.
  const requestParams = (path, call = {}) => ({
    ...Object.fromEntries(
      new URLSearchParams(String(path).split("?")[1] ?? ""),
    ),
    ...Object.fromEntries(
      Object.entries(call?.query ?? {}).map(([key, value]) => [
        key,
        String(value),
      ]),
    ),
  });
  // Pages a list the way Apple does: `next` repeats the path with the next
  // offset. With repeatViewCursor set, each page after the first points back
  // at itself, so following `next` never reaches the end.
  const pageResponse = (items, base, params, offset, limit) => {
    const following = offset + limit;
    const more = state.repeatViewCursor ? offset > 0 : following < items.length;
    const target = state.repeatViewCursor && offset > 0 ? offset : following;
    const query = new URLSearchParams({
      ...params,
      offset: String(target),
      limit: String(limit),
    });
    return {
      data: items.slice(offset, following).map(clone),
      ...(more ? { next: `${base}?${query}` } : {}),
    };
  };

  const discoveryTrack = (id, name, album, number) => ({
    id,
    type: "songs",
    attributes: {
      name,
      artistName: "Discovery Artist",
      albumName: album,
      durationInMillis: 200_000,
      trackNumber: number,
      playParams: { id, kind: "song", catalogId: id },
    },
  });
  const discoveryAlbum = (id, name, attributes = {}) => ({
    id,
    type: "albums",
    attributes: {
      name,
      artistName: "Discovery Artist",
      releaseDate: "2020-01-01",
      trackCount: 1,
      playParams: { id, kind: "album" },
      ...attributes,
    },
  });
  const discoveryArtistResource = (id, name) => ({
    id,
    type: "artists",
    attributes: { name },
  });

  const discoverAlbumTracks = [1, 2, 3, 4].map((number) =>
    discoveryTrack(
      `discover-album-t${number}`,
      `Discovery Album Track ${number}`,
      "Fixture Discovery Album",
      number,
    ),
  );
  const discoverAlbum = discoveryAlbum(
    "album-discover",
    "Fixture Discovery Album",
    {
      releaseDate: "2021-03-05",
      trackCount: 4,
      url: "https://music.apple.com/us/album/fixture-discovery-album/album-discover",
    },
  );
  // Shelves on the album page. more-by-artist is empty on purpose.
  const DISCOVERY_ALBUM_VIEWS = {
    "other-versions": [
      discoveryAlbum(
        "album-discover-deluxe",
        "Fixture Discovery Album (Deluxe)",
      ),
    ],
    "related-albums": [1, 2, 3].map((number) =>
      discoveryAlbum(
        `album-discover-related-${number}`,
        `Related Discovery Album ${number}`,
      ),
    ),
    "more-by-artist": [],
  };

  const artistAlbums = Array.from({ length: 30 }, (_, index) =>
    discoveryAlbum(
      `artist-views-album-${String(index + 1).padStart(2, "0")}`,
      `Artist Views Album ${index + 1}`,
      { releaseDate: `${1995 + index}-06-01` },
    ),
  );
  const artistTopSongs = Array.from({ length: 8 }, (_, index) =>
    discoveryTrack(
      `artist-views-song-${index + 1}`,
      `Artist Views Song ${index + 1}`,
      "Artist Views Top Songs",
      index + 1,
    ),
  );
  const sparseTopSongs = [
    discoveryTrack("sparse-song-1", "Sparse Song One", "Sparse Album", 1),
    discoveryTrack("sparse-song-2", "Sparse Song Two", "Sparse Album", 2),
  ];
  const sparseAlbums = [
    discoveryAlbum("sparse-album-1", "Sparse Album One"),
    discoveryAlbum("sparse-album-2", "Sparse Album Two"),
  ];

  // Playlists that catalog curators and the featured shelves point at.
  const discoveryPlaylists = {
    "pl.discovery-curated-1": {
      name: "Discovery Mix One",
      curator: { id: "cur.discovery-fixture", type: "curators" },
    },
    "pl.discovery-curated-2": {
      name: "Discovery Mix Two",
      curator: { id: "cur.discovery-fixture", type: "curators" },
    },
    "pl.discovery-apple-1": {
      name: "Discovery Editors Pick",
      curator: { id: "apple.discovery-fixture", type: "apple-curators" },
      curatorName: "Apple Discovery Editors",
    },
    "pl.discovery-featured-1": {
      name: "Discovery Featured One",
      curator: { id: "cur.discovery-fixture", type: "curators" },
    },
    "pl.discovery-featured-2": {
      name: "Discovery Featured Two",
      curator: { id: "apple.discovery-fixture", type: "apple-curators" },
      curatorName: "Apple Discovery Editors",
    },
    // Apple also names an activity as a playlist's curator.
    "pl.discovery-activity-1": {
      name: "Discovery Workout",
      curator: { id: "act-fixture-1", type: "activities" },
      curatorName: "Workout",
    },
  };
  const discoveryPlaylistTracks = (id) =>
    [1, 2].map((number) =>
      discoveryTrack(
        `${id}-t${number}`,
        `${discoveryPlaylists[id].name} Track ${number}`,
        discoveryPlaylists[id].name,
        number,
      ),
    );
  const discoveryPlaylistResource = (id) => ({
    id,
    type: "playlists",
    attributes: {
      name: discoveryPlaylists[id].name,
      curatorName: discoveryPlaylists[id].curatorName ?? "Discovery Curator",
      trackCount: 2,
      playParams: { id, kind: "playlist" },
    },
  });
  const playlistRef = (id) => ({ id, type: "playlists" });
  // Albums Apple lists but cannot play: attributes and no playParams
  // (configure({ unplayableAlbums })).
  const unplayableAlbum = (id, name) => {
    const resource = discoveryAlbum(id, name);
    delete resource.attributes.playParams;
    return resource;
  };
  const UNPLAYABLE_ALBUMS = [
    unplayableAlbum("unplayable-search-album", "Unplayable Search Album"),
    unplayableAlbum("unplayable-chart-album", "Unplayable Chart Album"),
  ];

  // Artwork sizing data (scripts/e2e-artwork.js; docs/TESTING.md "Artwork
  // sizing"). Served only after configure({ artworkGrid: true }), so no other
  // suite sees it. Titles run from one letter to very long, so a card that
  // sized to its title would show it. Artwork URLs carry `{id}` and load only
  // with configure({ artworkTemplate }).
  const ARTWORK_LONG_TITLE =
    "An Extraordinarily Long Title That Keeps Going Well Past Any Card Width";
  const artworkAt = (id) => ({
    url: `https://is1-ssl.mzstatic.com/image/thumb/Music/e2e/${id}/{w}x{h}bb.jpg`,
    width: 300,
    height: 300,
  });
  const artworkAlbum = (
    id,
    name,
    { artwork = true, type = "library-albums" } = {},
  ) => ({
    id,
    type,
    attributes: {
      name,
      artistName: "Artwork Fixture",
      trackCount: 10,
      playParams: { id, kind: "album" },
      ...(artwork ? { artwork: artworkAt(id) } : {}),
    },
  });
  const artworkPlaylist = (
    id,
    name,
    { artwork = true, type = "library-playlists" } = {},
  ) => ({
    id,
    type,
    attributes: {
      name,
      artistName: "Artwork Fixture",
      canEdit: false,
      playParams: { id, kind: "playlist" },
      ...(artwork ? { artwork: artworkAt(id) } : {}),
    },
  });
  // Library albums and playlists; the bare album has no artwork at all.
  const ARTWORK_ALBUMS = [
    artworkAlbum("lib-album-art-1", "Hi"),
    artworkAlbum("lib-album-art-2", "Second Album Title"),
    artworkAlbum("lib-album-art-3", ARTWORK_LONG_TITLE),
    artworkAlbum("lib-album-art-4", "X"),
    artworkAlbum("lib-album-bare", "Quiet Sleeve", { artwork: false }),
  ];
  const ARTWORK_PLAYLISTS = [
    artworkPlaylist("lib-pl-art-1", "Mix"),
    artworkPlaylist("lib-pl-art-2", "Playlist Of Medium Length"),
    artworkPlaylist("lib-pl-art-3", ARTWORK_LONG_TITLE),
    artworkPlaylist("lib-pl-art-4", "Q"),
  ];
  // Library artists have no artwork of their own. Their catalog artist does,
  // under relationships.catalog, and only when the request asks include=catalog.
  // catalogId null: no catalog artist, so the tile has no picture at all.
  const ARTWORK_ARTISTS = [
    {
      id: "lib-artist-art-1",
      name: "Art Artist",
      catalogId: "cat-artist-art-1",
    },
    { id: "lib-artist-art-2", name: "Al", catalogId: "cat-artist-art-2" },
    {
      id: "lib-artist-art-3",
      name: ARTWORK_LONG_TITLE,
      catalogId: "cat-artist-art-3",
    },
    { id: "lib-artist-bare", name: "Quiet Artist", catalogId: null },
  ];
  const artworkLibraryArtist = (entry, include) => ({
    id: entry.id,
    type: "library-artists",
    attributes: { name: entry.name },
    ...(entry.catalogId && include.includes("catalog")
      ? {
          relationships: {
            catalog: {
              data: [
                {
                  id: entry.catalogId,
                  type: "artists",
                  attributes: {
                    name: entry.name,
                    artwork: artworkAt(entry.catalogId),
                  },
                },
              ],
            },
          },
        }
      : {}),
  });
  // Home's heavy rotation: catalog albums and playlists, short and long titles.
  const ARTWORK_HOME = [
    artworkAlbum("home-art-1", "Hi", { type: "albums" }),
    artworkAlbum("home-art-2", ARTWORK_LONG_TITLE, { type: "albums" }),
    artworkPlaylist("home-art-3", "Mix", { type: "playlists" }),
    artworkPlaylist("home-art-4", "Playlist Of Medium Length", {
      type: "playlists",
    }),
  ];
  // Radio's personal stations; the last has no URL on purpose, so its Play is disabled.
  const ARTWORK_STATIONS = [
    {
      id: "ra.art-1",
      type: "stations",
      attributes: {
        name: "FM",
        url: "https://music.apple.com/us/station/art-fm/ra.art-1",
        artwork: artworkAt("ra.art-1"),
      },
    },
    {
      id: "ra.art-2",
      type: "stations",
      attributes: {
        name: ARTWORK_LONG_TITLE,
        url: "https://music.apple.com/us/station/art-long/ra.art-2",
        artwork: artworkAt("ra.art-2"),
      },
    },
    {
      id: "ra.art-3",
      type: "stations",
      attributes: { name: "Pop", artwork: artworkAt("ra.art-3") },
    },
  ];
  // Search for a term containing "artwork": top result, albums, playlists, stations.
  const ARTWORK_SEARCH = {
    albums: ARTWORK_ALBUMS.map((item) => ({ ...item, type: "albums" })),
    playlists: ARTWORK_PLAYLISTS.map((item) => ({
      ...item,
      type: "playlists",
    })),
    stations: ARTWORK_STATIONS,
  };
  // The library artist lib-artist-art-1 reads its catalog artist, cat-artist-art-1.
  const ARTIST_ARTWORK = { "cat-artist-art-1": artworkAt("cat-artist-art-1") };
  const ARTIST_ARTWORK_VIEWS = {
    "full-albums": [
      artworkAlbum("cat-album-art-1", "Hi", { type: "albums" }),
      artworkAlbum("cat-album-art-2", ARTWORK_LONG_TITLE, { type: "albums" }),
      artworkAlbum("cat-album-art-3", "Ok", { type: "albums" }),
    ],
    "similar-artists": [
      {
        id: "cat-similar-art-1",
        type: "artists",
        attributes: { name: "Al", artwork: artworkAt("cat-similar-art-1") },
      },
      {
        id: "cat-similar-art-2",
        type: "artists",
        attributes: {
          name: ARTWORK_LONG_TITLE,
          artwork: artworkAt("cat-similar-art-2"),
        },
      },
      {
        id: "cat-similar-art-3",
        type: "artists",
        attributes: { name: "Quiet Artist" },
      },
    ],
    "featured-playlists": [
      artworkPlaylist("cat-pl-art-1", "Mix", { type: "playlists" }),
      artworkPlaylist("cat-pl-art-2", ARTWORK_LONG_TITLE, {
        type: "playlists",
      }),
    ],
  };

  // Artist views by artist ID. Requested views that are absent from an
  // artist's entry answer as { data: [] }.
  const ARTIST_VIEWS = {
    "cat-artist-art-1": ARTIST_ARTWORK_VIEWS,
    "artist-views": {
      "latest-release": [artistAlbums[29]],
      "top-songs": artistTopSongs,
      "full-albums": artistAlbums,
      singles: [1, 2, 3].map((number) =>
        discoveryAlbum(
          `artist-views-single-${number}`,
          `Artist Views Single ${number}`,
          {
            isSingle: true,
            trackCount: 1,
          },
        ),
      ),
      "live-albums": [
        discoveryAlbum("artist-views-live-1", "Artist Views Live Album"),
      ],
      "compilation-albums": [1, 2].map((number) =>
        discoveryAlbum(
          `artist-views-comp-${number}`,
          `Artist Views Compilation ${number}`,
        ),
      ),
      "appears-on-albums": [
        discoveryAlbum("artist-views-appears-1", "Artist Views Appears On"),
      ],
      "similar-artists": [1, 2, 3].map((number) =>
        discoveryArtistResource(
          `artist-views-similar-${number}`,
          `Similar Artist ${number}`,
        ),
      ),
      "featured-playlists": [
        discoveryPlaylistResource("pl.discovery-featured-1"),
        discoveryPlaylistResource("pl.discovery-featured-2"),
      ],
    },
    "artist-views-sparse": {
      "top-songs": sparseTopSongs,
      "full-albums": sparseAlbums,
    },
  };
  const DISCOVERY_ARTIST_NAMES = {
    "cat-artist-art-1": "Art Artist",
    "artist-views": "Discovery Artist",
    "artist-views-sparse": "Sparse Discovery Artist",
  };
  const ARTIST_NOTES = {
    "artist-views": {
      standard:
        'Bio with <b>markup</b> and <a href="https://example.invalid">a link</a><script>window.__ARLET_DISCOVERY_XSS__ = true</script>',
      short: "Short <i>bio</i>",
    },
  };
  const ARTIST_BANNERS = {
    "artist-views": {
      bannerUber: {
        url: "https://is1-ssl.mzstatic.com/image/thumb/Music/e2e/artist-views/{w}x{h}bb.jpg",
        width: 3000,
        height: 1000,
      },
    },
  };
  // Views sent inline with the artist; the rest of a view comes by `next`.
  const INLINE_VIEW_LIMIT = { "top-songs": 5, "full-albums": 25 };

  // Curators by ID; the type must match the route (curators or apple-curators).
  const discoveryCurators = {
    "cur.discovery-fixture": {
      type: "curators",
      name: "Discovery Curator",
      playlists: [
        "pl.discovery-curated-1",
        "pl.discovery-curated-2",
        "pl.discovery-featured-1",
      ],
      groups: [
        {
          id: "discovery-group-new",
          name: "New Mixes",
          playlists: ["pl.discovery-curated-1", "pl.discovery-curated-2"],
        },
        {
          id: "discovery-group-featured",
          name: "Featured",
          playlists: ["pl.discovery-featured-1"],
        },
      ],
    },
    "apple.discovery-fixture": {
      type: "apple-curators",
      name: "Apple Discovery Editors",
      playlists: ["pl.discovery-apple-1", "pl.discovery-featured-2"],
      groups: [
        {
          id: "discovery-group-editors",
          name: "Editors' Picks",
          playlists: ["pl.discovery-apple-1"],
        },
      ],
    },
  };

  const DISCOVERY_STATION_URL = (slug, id) =>
    `https://music.apple.com/us/station/${slug}/${id}`;
  const discoveryStation = (id, name, url) => ({
    id,
    type: "stations",
    attributes: { name, ...(url ? { url } : {}) },
  });
  const STATION_GENRES = [
    { id: "sg-pop", type: "station-genres", attributes: { name: "Pop" } },
    { id: "sg-rock", type: "station-genres", attributes: { name: "Rock" } },
  ];
  const DISCOVERY_STATIONS = {
    "sg-pop": [
      discoveryStation(
        "ra.genre-pop-1",
        "Pop Station One",
        DISCOVERY_STATION_URL("pop-station-one", "ra.genre-pop-1"),
      ),
      discoveryStation("ra.genre-pop-2", "Pop Station Two"),
    ],
    "sg-rock": [
      discoveryStation(
        "ra.genre-rock-1",
        "Rock Station One",
        DISCOVERY_STATION_URL("rock-station-one", "ra.genre-rock-1"),
      ),
    ],
  };
  const SEARCH_STATIONS = [
    discoveryStation(
      "ra.discover-station-1",
      "Discovery Station One",
      DISCOVERY_STATION_URL("discovery-station-one", "ra.discover-station-1"),
    ),
  ];

  const GENRES = [
    { id: "14", type: "genres", attributes: { name: "Pop" } },
    { id: "20", type: "genres", attributes: { name: "Alternative" } },
    { id: "21", type: "genres", attributes: { name: "Rock" } },
    { id: "7", type: "genres", attributes: { name: "Electronic" } },
  ];
  const chartSongs = (prefix, label, count) =>
    Array.from({ length: count }, (_, index) =>
      discoveryTrack(
        `${prefix}-${String(index + 1).padStart(2, "0")}`,
        `${label} ${index + 1}`,
        `${label} Album`,
        index + 1,
      ),
    );
  // Charts by genre ID ("" = no genre). A missing key is a shelf Apple left
  // out of the response. City and daily charts hold playlists, as Apple sends.
  const CHARTS = {
    "": {
      songs: chartSongs("chart-song", "Chart Song", 30),
      albums: [1, 2, 3].map((number) =>
        discoveryAlbum(`chart-album-${number}`, `Chart Album ${number}`),
      ),
      playlists: [
        "pl.discovery-curated-1",
        "pl.discovery-curated-2",
        "pl.discovery-apple-1",
        "pl.discovery-featured-1",
        "pl.discovery-featured-2",
      ],
      cityCharts: ["pl.discovery-curated-1", "pl.discovery-featured-1"],
      dailyGlobalTopCharts: ["pl.discovery-apple-1", "pl.discovery-featured-2"],
    },
    14: {
      songs: chartSongs("pop-chart", "Pop Chart Song", 12),
      albums: [1, 2].map((number) =>
        discoveryAlbum(`pop-album-${number}`, `Pop Album ${number}`),
      ),
      cityCharts: ["pl.discovery-curated-2"],
      dailyGlobalTopCharts: ["pl.discovery-curated-1"],
    },
    21: {
      songs: chartSongs("rock-chart", "Rock Chart Song", 3),
    },
  };

  // Search results by Apple type. Each list pages at the request's offset.
  const SEARCH_RESULTS = {
    songs: Array.from({ length: 12 }, (_, index) =>
      discoveryTrack(
        `search-song-${String(index + 1).padStart(2, "0")}`,
        `Discovery Search Song ${index + 1}`,
        "Discovery Search Album",
        index + 1,
      ),
    ),
    albums: Array.from({ length: 60 }, (_, index) =>
      discoveryAlbum(
        `discovery-album-${String(index + 1).padStart(2, "0")}`,
        `Discovery Search Album ${index + 1}`,
      ),
    ),
    artists: [1, 2, 3].map((number) =>
      discoveryArtistResource(
        `discovery-artist-${number}`,
        `Discovery Artist ${number}`,
      ),
    ),
    playlists: [
      "pl.discovery-curated-1",
      "pl.discovery-curated-2",
      "pl.discovery-apple-1",
      "pl.discovery-featured-1",
      "pl.discovery-featured-2",
    ].map((id) => discoveryPlaylistResource(id)),
    stations: SEARCH_STATIONS,
    "apple-curators": [
      {
        id: "apple.discovery-fixture",
        type: "apple-curators",
        attributes: { name: "Apple Discovery Editors" },
      },
    ],
  };
  // Library search matches for the "library paging" term: more than one page
  // of each type, with more than 50 songs so the See all list needs Load more.
  const LIBRARY_SEARCH_PAGING = {
    "library-songs": Array.from({ length: 60 }, (_, index) =>
      track(
        `library-page-song-${String(index + 1).padStart(2, "0")}`,
        `Library Page Song ${index + 1}`,
        "Library Page Album",
      ),
    ),
    "library-albums": Array.from({ length: 32 }, (_, index) => {
      const id = `library-page-album-${String(index + 1).padStart(2, "0")}`;
      return {
        id,
        type: "library-albums",
        attributes: {
          name: `Library Page Album ${index + 1}`,
          artistName: "Fixture Artist",
          trackCount: 1,
          playParams: { id, kind: "album" },
        },
      };
    }),
    "library-artists": Array.from({ length: 32 }, (_, index) => ({
      id: `library-page-artist-${String(index + 1).padStart(2, "0")}`,
      type: "library-artists",
      attributes: { name: `Library Page Artist ${index + 1}` },
    })),
    "library-playlists": Array.from({ length: 32 }, (_, index) => {
      const id = `library-page-playlist-${String(index + 1).padStart(2, "0")}`;
      return {
        id,
        type: "library-playlists",
        attributes: {
          name: `Library Page Playlist ${index + 1}`,
          canEdit: false,
          playParams: { id, kind: "playlist" },
        },
      };
    }),
  };

  // Home lists. Recent played pages 4 at a time, so `next` is followed once.
  const RECENT_PLAYED = [
    discoverAlbum,
    discoveryStation(
      "ra.discover-station-1",
      "Discovery Station One",
      DISCOVERY_STATION_URL("discovery-station-one", "ra.discover-station-1"),
    ),
    discoveryPlaylistResource("pl.discovery-curated-1"),
    discoveryAlbum("recent-album-1", "Recent Album One"),
    discoveryStation(
      "ra.genre-rock-1",
      "Rock Station One",
      DISCOVERY_STATION_URL("rock-station-one", "ra.genre-rock-1"),
    ),
    discoveryAlbum("recent-album-2", "Recent Album Two"),
  ];
  // Heavy rotation is unfiltered: albums, stations and playlists together.
  const HEAVY_ROTATION = [
    clone(discoverAlbum),
    discoveryStation(
      "ra.genre-pop-1",
      "Pop Station One",
      DISCOVERY_STATION_URL("pop-station-one", "ra.genre-pop-1"),
    ),
    discoveryPlaylistResource("pl.discovery-featured-1"),
    discoveryAlbum("heavy-album-2", "Heavy Rotation Album"),
  ];
  // Groups carry their contents inline. The nested group becomes its own shelf.
  const RECOMMENDATIONS = [
    {
      id: "rec-discover-albums",
      type: "personal-recommendation",
      attributes: { title: { stringForDisplay: "Discovery Albums" } },
      relationships: {
        contents: {
          data: [
            clone(discoverAlbum),
            discoveryAlbum("rec-album-2", "Recommended Album Two"),
          ],
        },
      },
    },
    {
      id: "rec-discover-mixed",
      type: "personal-recommendation",
      attributes: { title: { stringForDisplay: "Mixed Picks" } },
      relationships: {
        contents: {
          data: [
            discoveryStation(
              "ra.discover-station-1",
              "Discovery Station One",
              DISCOVERY_STATION_URL(
                "discovery-station-one",
                "ra.discover-station-1",
              ),
            ),
            discoveryPlaylistResource("pl.discovery-curated-1"),
            {
              id: "rec-discover-nested",
              type: "personal-recommendation",
              attributes: { title: { stringForDisplay: "Nested Picks" } },
              relationships: {
                contents: {
                  data: [discoveryAlbum("rec-album-3", "Nested Album Three")],
                },
              },
            },
          ],
        },
      },
    },
  ];

  // Suggestion terms and top results by prefix; each term is [search, display].
  const SUGGESTIONS = {
    pol: {
      terms: [
        ["polish fixture", "Polish Fixture"],
        ["polka", "Polka"],
      ],
      topResults: [polishAlbum],
    },
    fix: {
      terms: [
        ["fixture discovery", "Fixture Discovery"],
        ["fixture", "Fixture"],
      ],
      topResults: [discoverAlbum],
    },
  };

  // Every discovery track, so queued items get their names.
  const discoveryTrackItems = [
    libraryDiscoverySong,
    ...discoverAlbumTracks,
    ...artistTopSongs,
    ...sparseTopSongs,
    ...Object.keys(discoveryPlaylists).flatMap(discoveryPlaylistTracks),
  ];

  // Catalog extras (header comment). Built once here; the routes pick from
  // these lists. Replay first.
  const REPLAY_MODES = ["data", "empty", "error"];
  const REPLAY_TOP_SONGS = [
    ["Glass Harbor", "Mira Vale", "Harbor Lights"],
    ["Paper Moons Rising", "Kenji Holt", "Paper Moons"],
    ["Lantern Road", "Ada Ruiz", "Lantern Road"],
    ["Quiet Engine Hum", "Tom Ostrander", "Quiet Engine"],
    ["Night Cargo Blues", "The Lantern Choir", "Night Cargo"],
  ];
  const REPLAY_TOP_ALBUMS = [
    ["Harbor Lights", "Mira Vale"],
    ["Paper Moons", "Kenji Holt"],
    ["Lantern Road", "Ada Ruiz"],
    ["Quiet Engine", "Tom Ostrander"],
    ["Night Cargo", "The Lantern Choir"],
  ];
  const REPLAY_TOP_ARTISTS = [
    "Mira Vale",
    "Kenji Holt",
    "Ada Ruiz",
    "Tom Ostrander",
    "The Lantern Choir",
  ];
  const replaySong = (index) => {
    const [name, artistName, albumName] = REPLAY_TOP_SONGS[index];
    const id = `replay-song-${index + 1}`;
    return {
      id,
      type: "songs",
      attributes: {
        name,
        artistName,
        albumName,
        durationInMillis: 200_000 + index * 7_000,
        trackNumber: index + 1,
        genreNames: ["Pop"],
        url: `https://music.apple.com/us/song/${id}/${id}`,
        artwork: polishArtwork(id),
        playParams: { id, kind: "song", catalogId: id },
      },
    };
  };
  const replayAlbum = (index) => {
    const [name, artistName] = REPLAY_TOP_ALBUMS[index];
    const id = `replay-album-${index + 1}`;
    return {
      id,
      type: "albums",
      attributes: {
        name,
        artistName,
        releaseDate: `${2019 + index}-06-01`,
        trackCount: 10,
        genreNames: ["Pop"],
        url: `https://music.apple.com/us/album/${id}/${id}`,
        artwork: polishArtwork(id),
        playParams: { id, kind: "album" },
      },
    };
  };
  const replayArtist = (index) => {
    const id = `replay-artist-${index + 1}`;
    return {
      id,
      type: "artists",
      attributes: {
        name: REPLAY_TOP_ARTISTS[index],
        genreNames: ["Pop"],
        url: `https://music.apple.com/us/artist/${id}/${id}`,
        artwork: polishArtwork(id),
      },
    };
  };
  const REPLAY_VIEWS = {
    "top-songs": [0, 1, 2, 3, 4].map(replaySong),
    "top-albums": [0, 1, 2, 3, 4].map(replayAlbum),
    "top-artists": [0, 1, 2, 3, 4].map(replayArtist),
  };
  const REPLAY_SUMMARY_KINDS = {
    "top-songs": "song",
    "top-albums": "album",
    "top-artists": "artist",
  };
  // Apple's view data are period summaries. The song, album or artist sits in a
  // relationship, with attributes only when the request includes it.
  const replaySummary = (view, resource, params) => {
    const kind = REPLAY_SUMMARY_KINDS[view];
    const type = `${kind}-period-summaries`;
    const id = `year-2026-${resource.id}`;
    const included = listParam(params[`include[${type}]`]).includes(kind);
    return {
      id,
      type,
      href: `/v1/me/music-summaries/search/${type}/${id}`,
      relationships: {
        [kind]: {
          data: [
            included
              ? clone(resource)
              : {
                  id: resource.id,
                  type: resource.type,
                  href: `/v1/catalog/us/${resource.type}/${resource.id}`,
                },
          ],
        },
      },
    };
  };
  // Requested views only; a view the fixture lacks answers { data: [] }.
  const replayResponse = (params) => {
    const requested = listParam(params.views);
    const names = requested.length ? requested : Object.keys(REPLAY_VIEWS);
    return {
      data: [
        {
          id: "music-summary-2026",
          type: "music-summaries",
          attributes: { year: 2026 },
          views: Object.fromEntries(
            names.map((name) => [
              name,
              {
                data: Object.hasOwn(REPLAY_VIEWS, name)
                  ? REPLAY_VIEWS[name].map((resource) =>
                      replaySummary(name, resource, params),
                    )
                  : [],
              },
            ]),
          ),
        },
      ],
    };
  };
  // The shape of a live MKError for a refused request: the status is on data,
  // and data carries the Response headers.
  const musicKitError = (status, retryAfter, errors) => {
    const code =
      {
        401: "UNAUTHORIZED_ERROR",
        403: "ACCESS_DENIED",
        404: "NOT_FOUND",
        429: "QUOTA_EXCEEDED",
        503: "SERVICE_UNAVAILABLE",
      }[status] ?? (status >= 500 ? "SERVER_ERROR" : "UNKNOWN_ERROR");
    const error = new Error(String(status));
    error.name = code;
    error.errorCode = code;
    error.data = {
      status,
      headers: {
        get: (name) =>
          String(name).toLowerCase() === "retry-after" &&
          retryAfter !== undefined
            ? String(retryAfter)
            : null,
      },
      ...(errors ? { errors } : {}),
    };
    return error;
  };
  // Apple's answer for one resource it does not have.
  const notFound = (detail) =>
    musicKitError(404, undefined, [
      {
        status: "404",
        code: "40400",
        title: "Resource Not Found",
        ...(detail ? { detail } : {}),
      },
    ]);
  // The MKError for a request a failPaths entry matches, or undefined. A used-up
  // entry leaves the list, so snapshot().controls shows only pending failures.
  const takeFailure = (method, pathText) => {
    const index = state.failPaths.findIndex(
      (entry) =>
        pathText.includes(entry.path) &&
        (entry.method === undefined || entry.method === method),
    );
    if (index === -1) return undefined;
    const entry = state.failPaths[index];
    entry.times -= 1;
    if (entry.times <= 0) state.failPaths.splice(index, 1);
    state.failPathHits.push({
      path: pathText,
      method,
      status: entry.status,
      at: Date.now(),
    });
    return musicKitError(entry.status, entry.retryAfter);
  };
  // A wrong filter[year] is refused whatever configure({ replay }) says.
  const fixtureHttpError = (status, code) => {
    const error = new Error(String(status));
    error.errorCode = code;
    error.reason = code;
    error.status = status;
    error.data = { status, errors: [{ status: String(status), code }] };
    return error;
  };
  const replayFailureFor = (pathname, params) => {
    if (pathname !== "/v1/me/music-summaries") return undefined;
    if (params["filter[year]"] !== "latest") {
      return { status: 400, code: "INVALID_ARGUMENT" };
    }
    if (state.replay === "error") return { status: 404, code: "NOT_FOUND" };
    return undefined;
  };

  // Record labels: three distinct albums per view, for each label.
  const RECORD_LABELS = {
    "rl-fixture-1": {
      name: "Fixture Records",
      artistName: "Fixture Artist",
      description: {
        standard: "Independent <b>fixture</b> releases & reissues.",
        short: "Fixture releases",
      },
    },
    "rl-fixture-2": {
      name: "Second Label",
      artistName: "Second Artist",
      description: {
        standard: "A <i>second</i> label, for the label views.",
        short: "Second label",
      },
    },
  };
  const LABEL_VIEWS = {
    "latest-releases": { title: "Latest", year: 2026 },
    "top-releases": { title: "Top", year: 2020 },
  };
  const recordLabelAlbum = (labelId, view, number) => {
    const label = RECORD_LABELS[labelId];
    const { title, year } = LABEL_VIEWS[view];
    const id = `${labelId}-${view}-${number}`;
    return {
      id,
      type: "albums",
      attributes: {
        name: `${label.name} ${title} ${number}`,
        artistName: label.artistName,
        releaseDate: `${year}-0${number}-01`,
        trackCount: 10,
        recordLabel: label.name,
        copyright: `℗ ${year} ${label.name}`,
        url: `https://music.apple.com/us/album/${id}/${id}`,
        artwork: polishArtwork(id),
        playParams: { id, kind: "album" },
      },
    };
  };
  const RECORD_LABEL_ALBUMS = Object.fromEntries(
    Object.keys(RECORD_LABELS).map((labelId) => [
      labelId,
      Object.fromEntries(
        Object.keys(LABEL_VIEWS).map((view) => [
          view,
          [1, 2, 3].map((number) => recordLabelAlbum(labelId, view, number)),
        ]),
      ),
    ]),
  );
  const LONG_LABEL_DESCRIPTION =
    "Independent <b>fixture</b> releases, reissues, and archival collections from working artists across several decades, curated for listeners who want the complete catalogue of one small imprint.";
  const recordLabelResource = (id) => ({
    id,
    type: "record-labels",
    attributes: {
      name: RECORD_LABELS[id].name,
      description:
        id === "rl-fixture-1" && state.longLabelDescription
          ? { standard: LONG_LABEL_DESCRIPTION, short: "Fixture releases" }
          : clone(RECORD_LABELS[id].description),
      url: `https://music.apple.com/us/record-label/${id}/${id}`,
      artwork: polishArtwork(id),
    },
  });
  // The relationship form, as album detail links a label.
  const recordLabelRef = (id) => ({
    id,
    type: "record-labels",
    href: `/v1/catalog/us/record-labels/${id}`,
    attributes: { name: RECORD_LABELS[id].name },
  });
  const recordLabelResponse = (id, params) => {
    const resource = recordLabelResource(id);
    const views = listParam(params.views);
    if (views.length) {
      resource.views = Object.fromEntries(
        views.map((name) => [
          name,
          {
            data: Object.hasOwn(RECORD_LABEL_ALBUMS[id], name)
              ? RECORD_LABEL_ALBUMS[id][name].map(clone)
              : [],
          },
        ]),
      );
    }
    return { data: [resource] };
  };

  // Activities: act-fixture-1 pages 14 playlists in one response, so a client
  // that caps at 10, or follows `next`, is detectable.
  const ACTIVITIES = {
    "act-fixture-1": {
      name: "Workout",
      description: {
        standard: "Playlists for <b>training</b> days.",
        short: "Training",
      },
      playlistCount: 14,
      paged: true,
    },
    "act-fixture-2": {
      name: "Recovery",
      description: { standard: "Slow songs for rest days.", short: "Rest" },
      playlistCount: 3,
      paged: false,
    },
  };
  const activityResource = (id) => ({
    id,
    type: "activities",
    attributes: {
      name: ACTIVITIES[id].name,
      description: clone(ACTIVITIES[id].description),
      url: `https://music.apple.com/us/activity/${id}/${id}`,
      artwork: polishArtwork(id),
      playParams: { id, kind: "activity" },
    },
  });
  const activityPlaylist = (activityId, number) => {
    const id = `${activityId}-pl-${String(number).padStart(2, "0")}`;
    return {
      id,
      type: "playlists",
      attributes: {
        name: `${ACTIVITIES[activityId].name} Mix ${number}`,
        curatorName: "Apple Music",
        trackCount: 10,
        artwork: polishArtwork(id),
        playParams: { id, kind: "playlist" },
      },
    };
  };
  const activityResponse = (id, params) => {
    const resource = activityResource(id);
    if (listParam(params.include).includes("playlists")) {
      const { playlistCount, paged } = ACTIVITIES[id];
      const playlists = {
        data: Array.from({ length: playlistCount }, (_, index) =>
          activityPlaylist(id, index + 1),
        ),
      };
      if (paged) {
        playlists.next = `/v1/catalog/us/activities/${id}/playlists?offset=${playlistCount}`;
      }
      resource.relationships = { playlists };
    }
    return { data: [resource] };
  };

  // Search groups for record labels and activities: two results each, and only
  // for the types the request names.
  const catalogExtraSearchGroups = (params) => {
    const types = listParam(params.types);
    const groups = {};
    if (types.includes("record-labels")) {
      groups["record-labels"] = {
        data: Object.keys(RECORD_LABELS).map((id) => recordLabelResource(id)),
      };
    }
    if (types.includes("activities")) {
      groups.activities = {
        data: Object.keys(ACTIVITIES).map((id) => activityResource(id)),
      };
    }
    return groups;
  };

  // Catalog song details. song-a is the library song "Track A" in its catalog
  // form; songs carry no copyright or recordLabel from Apple.
  const CATALOG_SONGS = {
    "song-a": {
      name: "Track A",
      trackNumber: 1,
      discNumber: 1,
      isrc: "USFIX2600001",
      composerName: "<b>Composer</b> A",
      genreNames: ["Pop", "Alternative"],
      releaseDate: "2026-03-01",
      contentRating: "explicit",
    },
    "song-c": {
      name: "Track C",
      trackNumber: 3,
      discNumber: 1,
      isrc: "USFIX2600003",
      composerName: "Composer C",
      genreNames: ["Alternative"],
      releaseDate: "2026-03-01",
      contentRating: "explicit",
    },
    // Get info's catalog twin for get-info-song: a numeric ID, as Apple sends.
    1700000001: {
      name: "Info Track",
      trackNumber: 1,
      discNumber: 1,
      isrc: "USFIX2600009",
      composerName: "<b>Composer</b> A",
      genreNames: ["Pop", "Alternative"],
      releaseDate: "2026-03-01",
      contentRating: "explicit",
    },
  };
  const catalogSongResource = (id) => {
    const { name, ...details } = CATALOG_SONGS[id];
    return {
      id,
      type: "songs",
      attributes: {
        name,
        artistName: "Fixture Artist",
        albumName: "Fixture Album",
        durationInMillis: 180_000,
        ...details,
        artwork: polishArtwork(id),
        playParams: { id, kind: "song", catalogId: id },
      },
    };
  };

  // The catalog album that song-a and song-c belong to (include=albums).
  const catalogAlbumRef = () => ({
    id: "cat-album-1",
    type: "albums",
    href: "/v1/catalog/us/albums/cat-album-1",
    attributes: { name: "Fixture Album" },
  });
  const catalogAlbumResource = (params) => {
    const resource = {
      id: "cat-album-1",
      type: "albums",
      attributes: {
        name: "Fixture Album",
        artistName: "Fixture Artist",
        releaseDate: "2026-03-01",
        trackCount: albumItems.length,
        genreNames: ["Pop", "Alternative"],
        recordLabel: RECORD_LABELS["rl-fixture-1"].name,
        copyright: "℗ 2026 Fixture Records",
        url: "https://music.apple.com/us/album/fixture-album/cat-album-1",
        artwork: polishArtwork("cat-album-1"),
        playParams: { id: "cat-album-1", kind: "album" },
      },
    };
    const include = listParam(params.include);
    if (include.includes("record-labels")) {
      resource.relationships = {
        "record-labels": { data: [recordLabelRef("rl-fixture-1")] },
      };
    }
    if (include.includes("artists")) {
      resource.relationships = {
        ...resource.relationships,
        artists: {
          data: [
            {
              id: "nav-artist-two",
              type: "artists",
              attributes: { name: "Fixture Artist" },
            },
          ],
        },
      };
    }
    return resource;
  };
  // include=albums links the song's catalog album; Get info reads it.
  // include[albums]=record-labels adds that album's label, as Apple does.
  const catalogSongWithIncludes = (id, params) => {
    const resource = catalogSongResource(id);
    if (listParam(params.include).includes("albums")) {
      const linked = catalogAlbumResource({
        include: params["include[albums]"],
      });
      resource.relationships = {
        albums: { data: [{ ...catalogAlbumRef(), ...linked }] },
      };
    }
    return resource;
  };
  // Storefront-equivalent lookups: these two IDs answer 404 by themselves.
  const EQUIVALENTS = {
    albums: { 1500000001: () => clone(discoverAlbum) },
    songs: { 1500000002: () => catalogSongResource("1700000001") },
  };

  // Library albums have no record-labels relationship on Apple. With
  // configure({ albumCatalogTwin: true }), album-1 links its catalog twin when
  // the request asks include=catalog; the label is read from that twin.
  const albumRelationships = (pathname, path, call) => {
    const relationships = {};
    const include = listParam(requestParams(path, call).include);
    if (
      include.includes("artists") &&
      pathname === "/v1/me/library/albums/album-1"
    ) {
      relationships.artists = {
        data: [
          {
            id: "nav-artist-one",
            type: "library-artists",
            attributes: { name: "Fixture Artist" },
          },
        ],
      };
    }
    if (
      include.includes("artists") &&
      pathname === "/v1/catalog/us/albums/album-polish"
    ) {
      relationships.artists = {
        data: [
          {
            id: "nav-artist-two",
            type: "artists",
            attributes: { name: "Fixture Artist" },
          },
        ],
      };
    }
    if (
      state.albumCatalogTwin &&
      pathname === "/v1/me/library/albums/album-1" &&
      include.includes("catalog")
    ) {
      const twin = catalogAlbumRef();
      twin.attributes.url =
        "https://music.apple.com/us/album/fixture-album/cat-album-1";
      relationships.catalog = { data: [twin] };
    }
    return relationships;
  };
  const albumDetailResponse = (pathname, path, call) => {
    const resource = clone(album);
    const relationships = albumRelationships(pathname, path, call);
    if (Object.keys(relationships).length) {
      resource.relationships = relationships;
    }
    return { data: [resource] };
  };
  // include=tracks carries the track page; record-labels and relationships may ride along.
  const includesTrackPage = (call) => {
    const include = listParam(call.query?.include);
    return (
      include.includes("tracks") &&
      include.every((name) =>
        ["tracks", "record-labels", "artists", "curator"].includes(name),
      )
    );
  };

  // Playlist folders and the playlists created under them (header comment).
  const parentIdOf = (payload) => {
    const ref = payload.relationships?.parent?.data?.[0];
    return ref && typeof ref.id === "string" && ref.id.length > 0
      ? ref.id
      : undefined;
  };
  const createLibraryFolder = (body) => {
    const payload = body && typeof body === "object" ? body : {};
    const attributes =
      payload.attributes && typeof payload.attributes === "object"
        ? payload.attributes
        : {};
    const name =
      typeof attributes.name === "string" && attributes.name.trim()
        ? attributes.name.trim()
        : "Untitled Folder";
    const parentId = parentIdOf(payload) ?? null;
    const id = `saved-folder-${state.nextCreatedFolderId}`;
    state.nextCreatedFolderId += 1;
    const folder = {
      id,
      parentId,
      resource: {
        id,
        type: "library-playlist-folders",
        attributes: { name },
      },
    };
    state.createdFolders.push(folder);
    state.playlistFolderCreates.push({ id, name, parentId });
    return folder;
  };
  const createdChildrenFor = (pathname) => {
    const match = pathname.match(/\/playlist-folders\/([^/]+)\/children$/u);
    if (!match) return [];
    const parentId = decodeURIComponent(match[1]);
    return [
      ...state.createdFolders
        .filter((entry) => entry.parentId === parentId)
        .map((entry) => clone(entry.resource)),
      ...state.createdPlaylists
        .filter((entry) => entry.parentId === parentId)
        .map((entry) => clone(entry.resource)),
    ];
  };

  // Routes for the catalog extras; undefined means "not one of these".
  const catalogExtrasResponse = (pathname, path, call) => {
    const params = requestParams(path, call);
    if (pathname === "/v1/me/music-summaries") {
      return state.replay === "empty" ? { data: [] } : replayResponse(params);
    }
    const labelRoute = pathname.match(
      /^\/v1\/catalog\/us\/record-labels\/([^/]+)$/u,
    );
    if (labelRoute) {
      const id = decodeURIComponent(labelRoute[1]);
      if (!Object.hasOwn(RECORD_LABELS, id)) throw notFound();
      return recordLabelResponse(id, params);
    }
    const activityRoute = pathname.match(
      /^\/v1\/catalog\/us\/activities\/([^/]+)$/u,
    );
    if (activityRoute) {
      const id = decodeURIComponent(activityRoute[1]);
      if (!Object.hasOwn(ACTIVITIES, id)) throw notFound();
      return activityResponse(id, params);
    }
    // filter[equivalents] answers the storefront's copy of another ID.
    const equivalentRoute = pathname.match(
      /^\/v1\/catalog\/us\/(albums|songs)$/u,
    );
    const equivalentOf = params["filter[equivalents]"];
    if (equivalentRoute && equivalentOf !== undefined) {
      const known = EQUIVALENTS[equivalentRoute[1]];
      return {
        data: listParam(equivalentOf).flatMap((id) =>
          Object.hasOwn(known, id) ? [known[id]()] : [],
        ),
      };
    }
    // Unknown ids are left out, as Apple does.
    if (pathname === "/v1/catalog/us/songs" && params.ids !== undefined) {
      return {
        data: listParam(params.ids).flatMap((id) => {
          if (Object.hasOwn(CATALOG_SONGS, id)) {
            return [catalogSongWithIncludes(id, params)];
          }
          return state.unratedIds.includes(id)
            ? [{ ...clone(resource(id)), type: "songs" }]
            : [];
        }),
      };
    }
    if (pathname === "/v1/catalog/us/albums/cat-album-1") {
      return { data: [catalogAlbumResource(params)] };
    }
    const songRoute = pathname.match(/^\/v1\/catalog\/us\/songs\/([^/]+)$/u);
    if (songRoute) {
      const id = decodeURIComponent(songRoute[1]);
      if (Object.hasOwn(CATALOG_SONGS, id)) {
        return { data: [catalogSongWithIncludes(id, params)] };
      }
    }
    return undefined;
  };

  const artistResponse = (id, params) => {
    const attributes = { name: DISCOVERY_ARTIST_NAMES[id] };
    if (ARTIST_ARTWORK[id]) attributes.artwork = clone(ARTIST_ARTWORK[id]);
    const extend = listParam(params.extend);
    if (extend.includes("editorialNotes") && ARTIST_NOTES[id]) {
      attributes.editorialNotes = clone(ARTIST_NOTES[id]);
    }
    if (extend.includes("editorialArtwork") && ARTIST_BANNERS[id]) {
      attributes.editorialArtwork = clone(ARTIST_BANNERS[id]);
    }
    const resource = { id, type: "artists", attributes };
    const views = listParam(params.views);
    if (views.length) {
      resource.views = Object.fromEntries(
        views.map((name) => [
          name,
          pageResponse(
            ARTIST_VIEWS[id][name] ?? [],
            `/v1/catalog/us/artists/${id}/view/${name}`,
            {},
            0,
            INLINE_VIEW_LIMIT[name] ?? 25,
          ),
        ]),
      );
    }
    return { data: [resource] };
  };
  const albumResponse = (params) => {
    const resource = clone(discoverAlbum);
    if (listParam(params.include).includes("tracks")) {
      resource.relationships = {
        tracks: { data: discoverAlbumTracks.map(clone) },
      };
    }
    const views = listParam(params.views);
    if (views.length) {
      resource.views = Object.fromEntries(
        views.map((name) => [
          name,
          pageResponse(
            DISCOVERY_ALBUM_VIEWS[name] ?? [],
            `/v1/catalog/us/albums/album-discover/view/${name}`,
            {},
            0,
            25,
          ),
        ]),
      );
    }
    return { data: [resource] };
  };
  const playlistResponse = (id, params) => {
    const resource = discoveryPlaylistResource(id);
    const include = listParam(params.include);
    const relationships = {};
    if (include.includes("curator") || include.includes("curators")) {
      relationships.curator = {
        data: [clone(discoveryPlaylists[id].curator)],
      };
    }
    if (include.includes("tracks")) {
      relationships.tracks = { data: discoveryPlaylistTracks(id).map(clone) };
    }
    if (Object.keys(relationships).length)
      resource.relationships = relationships;
    return { data: [resource] };
  };
  const curatorResponse = (curator, id, params) => {
    const resource = {
      id,
      type: curator.type,
      attributes: { name: curator.name, artwork: polishArtwork(id) },
    };
    const include = listParam(params.include);
    if (include.includes("playlists")) {
      resource.relationships = {
        playlists: { data: curator.playlists.map(playlistRef) },
      };
    }
    const views = listParam(params.views);
    if (views.length) {
      resource.views = Object.fromEntries(
        views.map((name) => [
          name,
          {
            data:
              name === "grouped-playlists"
                ? curator.groups.map((group) => ({
                    id: group.id,
                    type: "playlist-groups",
                    attributes: { name: group.name },
                    relationships: {
                      playlists: { data: group.playlists.map(playlistRef) },
                    },
                  }))
                : [],
          },
        ]),
      );
    }
    return { data: [resource] };
  };
  const chartsResponse = (params) => {
    const genre = CHARTS[params.genre ?? ""] ?? {};
    const withList = listParam(params.with);
    const types = listParam(params.types);
    const wanted = (type) => types.length === 0 || types.includes(type);
    const { offset, limit } = pagingOf(params, 25, 100);
    const results = {};
    // Only the most-played songs page; each shelf follows its own `next`.
    if (genre.songs && wanted("songs")) {
      results.songs = [
        {
          chart: "most-played",
          name: "Top Songs",
          ...pageResponse(
            genre.songs,
            "/v1/catalog/us/charts",
            params,
            offset,
            limit,
          ),
        },
      ];
    }
    if (genre.albums && wanted("albums")) {
      results.albums = [
        {
          chart: "most-played",
          name: "Top Albums",
          data: [
            ...genre.albums,
            ...(state.unplayableAlbums ? [UNPLAYABLE_ALBUMS[1]] : []),
          ].map(clone),
        },
      ];
    }
    if (genre.playlists && wanted("playlists")) {
      results.playlists = [
        {
          chart: "most-played",
          name: "Top Playlists",
          data: genre.playlists.map((id) => discoveryPlaylistResource(id)),
        },
      ];
    }
    // Playlist charts sit beside the songs, and only when the request asks.
    if (genre.cityCharts && withList.includes("cityCharts")) {
      results.cityCharts = [
        {
          chart: "city-charts",
          name: "City Charts",
          data: genre.cityCharts.map((id) => discoveryPlaylistResource(id)),
        },
      ];
    }
    if (
      genre.dailyGlobalTopCharts &&
      withList.includes("dailyGlobalTopCharts")
    ) {
      results.dailyGlobalTopCharts = [
        {
          chart: "daily-global-top-charts",
          name: "Daily Top 100",
          data: genre.dailyGlobalTopCharts.map((id) =>
            discoveryPlaylistResource(id),
          ),
        },
      ];
    }
    return { results };
  };
  const searchResponse = (params) => {
    const { offset, limit } = pagingOf(params, 10, 25);
    const results = {};
    if (listParam(params.with).includes("topResults")) {
      results.top = {
        data: [
          clone(discoverAlbum),
          discoveryArtistResource("artist-views", "Discovery Artist"),
          discoveryPlaylistResource("pl.discovery-featured-1"),
        ],
      };
    }
    const types = listParam(params.types);
    for (const type of types.length ? types : ["albums"]) {
      if (!Object.hasOwn(SEARCH_RESULTS, type)) continue;
      results[type] = pageResponse(
        type === "albums" && state.unplayableAlbums
          ? [UNPLAYABLE_ALBUMS[0], ...SEARCH_RESULTS[type]]
          : SEARCH_RESULTS[type],
        "/v1/catalog/us/search",
        params,
        offset,
        limit,
      );
    }
    Object.assign(results, catalogExtraSearchGroups(params));
    return { results };
  };
  const suggestionsResponse = (params) => {
    const term = String(params.term ?? "")
      .trim()
      .toLowerCase();
    const prefix = Object.keys(SUGGESTIONS).find((key) => term.startsWith(key));
    const entry = prefix ? SUGGESTIONS[prefix] : undefined;
    const { limit } = pagingOf({ limit: params.limit }, 10, 25);
    const suggestions = entry
      ? [
          ...entry.terms.map(([searchTerm, displayTerm]) => ({
            kind: "terms",
            searchTerm,
            displayTerm,
          })),
          ...entry.topResults.map((content) => ({
            kind: "topResults",
            // Search suggestion art is templated by the desktop E2E to the
            // app's own icon, so its load check never depends on Apple's CDN.
            content: state.artworkTemplate
              ? templateArtwork(content, content.id)
              : clone(content),
          })),
        ]
      : [];
    return { results: { suggestions: suggestions.slice(0, limit) } };
  };

  // Routes for the discovery ids. Undefined means "not a discovery route", so
  // the existing handlers answer it as before.
  const discoveryResponse = (pathname, path, call) => {
    const params = requestParams(path, call);
    if (pathname === "/v1/catalog/us/genres") {
      return { data: GENRES.map(clone) };
    }
    if (pathname === "/v1/catalog/us/station-genres") {
      return { data: STATION_GENRES.map(clone) };
    }
    const stationRoute = pathname.match(
      /^\/v1\/catalog\/us\/station-genres\/([^/]+)\/stations$/u,
    );
    if (stationRoute) {
      const stations = [...(DISCOVERY_STATIONS[stationRoute[1]] ?? [])];
      if (stationRoute[1] === "sg-rock") {
        stations.push(liveStation);
        if (state.broadcastStation) stations.push(broadcastStation);
      }
      if (!state.genreStationPageSize) return { data: stations.map(clone) };
      // Paged by `next`, as Apple pages a genre's stations.
      return pageResponse(
        stations,
        pathname,
        {},
        pagingOf(params, 0, 100).offset,
        state.genreStationPageSize,
      );
    }
    if (pathname === "/v1/catalog/us/playlists" && params.ids !== undefined) {
      const ids = listParam(params.ids);
      // Discovery ids resolve here; the catalog and polish playlists resolve
      // as before. Ids nothing answers are skipped, in request order.
      if (ids.some((id) => Object.hasOwn(discoveryPlaylists, id))) {
        const known = [catalogPlaylist, polishPlaylist];
        return {
          data: ids.flatMap((id) => {
            if (Object.hasOwn(discoveryPlaylists, id)) {
              return [discoveryPlaylistResource(id)];
            }
            const match = known.find((entry) => entry.id === id);
            return match ? [clone(match)] : [];
          }),
        };
      }
    }
    if (pathname === "/v1/me/library/artists/library-artist-views") {
      return {
        data: [
          {
            id: "library-artist-views",
            type: "library-artists",
            attributes: { name: "Discovery Artist" },
            relationships: {
              catalog: {
                data: [
                  discoveryArtistResource("artist-views", "Discovery Artist"),
                ],
              },
            },
          },
        ],
      };
    }
    if (pathname === "/v1/me/library/albums/library-album-discover") {
      return {
        data: [
          {
            id: "library-album-discover",
            type: "library-albums",
            attributes: {
              name: "Fixture Discovery Album",
              artistName: "Discovery Artist",
              trackCount: 4,
            },
            relationships: {
              tracks: { data: discoverAlbumTracks.map(clone) },
              catalog: { data: [{ id: "album-discover", type: "albums" }] },
            },
          },
        ],
      };
    }
    if (
      pathname === "/v1/me/library/search" &&
      /library paging/iu.test(String(params.term ?? "").trim())
    ) {
      const { offset, limit } = pagingOf(params, 10, 25);
      const types = listParam(params.types);
      const wanted = types.length ? types : Object.keys(LIBRARY_SEARCH_PAGING);
      const results = {};
      for (const type of wanted) {
        const items = LIBRARY_SEARCH_PAGING[type];
        if (!items) continue;
        results[type] = pageResponse(
          items,
          "/v1/me/library/search",
          params,
          offset,
          limit,
        );
      }
      return { results };
    }
    if (
      pathname === "/v1/me/library/search" &&
      /discovery/iu.test(String(params.term ?? ""))
    ) {
      return {
        results: {
          "library-songs": { data: [clone(libraryDiscoverySong)] },
        },
      };
    }
    if (pathname === "/v1/me/recent/played") {
      const { offset } = pagingOf(params, 10, 10);
      return pageResponse(
        RECENT_PLAYED,
        "/v1/me/recent/played",
        {
          types: params.types ?? "albums,playlists,library-playlists,stations",
          limit: params.limit ?? "10",
        },
        offset,
        4,
      );
    }
    if (pathname === "/v1/me/history/heavy-rotation") {
      return { data: HEAVY_ROTATION.map(clone) };
    }
    if (pathname === "/v1/me/recommendations") {
      const recentlyPlayed = {
        id: "rec-discover-recent",
        type: "personal-recommendation",
        attributes: {
          kind: "recently-played",
          title: { stringForDisplay: "Recently Played" },
        },
        relationships: { contents: { data: [clone(discoverAlbum)] } },
      };
      return {
        data: [
          ...(state.recentlyPlayedRecommendation ? [recentlyPlayed] : []),
          ...RECOMMENDATIONS,
        ].map(clone),
      };
    }
    const unplayable = UNPLAYABLE_ALBUMS.find(
      (entry) => pathname === `/v1/catalog/us/albums/${entry.id}`,
    );
    if (unplayable && state.unplayableAlbums) {
      return { data: [clone(unplayable)] };
    }
    if (pathname === "/v1/catalog/us/charts") return chartsResponse(params);
    if (pathname === "/v1/catalog/us/search/suggestions") {
      return suggestionsResponse(params);
    }
    if (
      pathname === "/v1/catalog/us/search" &&
      /discovery/iu.test(String(params.term ?? ""))
    ) {
      return searchResponse(params);
    }
    const artistRoute = pathname.match(
      /^\/v1\/catalog\/us\/artists\/([^/]+)(?:\/(albums)|\/view\/([^/]+))?$/u,
    );
    if (artistRoute && Object.hasOwn(ARTIST_VIEWS, artistRoute[1])) {
      const [, id, albums, view] = artistRoute;
      const paging = pagingOf(params, 25, 100);
      if (albums) {
        return pageResponse(
          ARTIST_VIEWS[id]["full-albums"] ?? [],
          `/v1/catalog/us/artists/${id}/albums`,
          {},
          paging.offset,
          paging.limit,
        );
      }
      if (view) {
        return pageResponse(
          ARTIST_VIEWS[id][view] ?? [],
          `/v1/catalog/us/artists/${id}/view/${view}`,
          {},
          paging.offset,
          paging.limit,
        );
      }
      return artistResponse(id, params);
    }
    if (pathname === "/v1/catalog/us/albums/album-discover") {
      return albumResponse(params);
    }
    if (pathname === "/v1/catalog/us/albums/album-discover/tracks") {
      return { data: discoverAlbumTracks.map(clone) };
    }
    const playlistRoute = pathname.match(
      /^\/v1\/catalog\/us\/playlists\/([^/]+)(\/tracks)?$/u,
    );
    if (playlistRoute && Object.hasOwn(discoveryPlaylists, playlistRoute[1])) {
      return playlistRoute[2]
        ? { data: discoveryPlaylistTracks(playlistRoute[1]).map(clone) }
        : playlistResponse(playlistRoute[1], params);
    }
    const curatorRoute = pathname.match(
      /^\/v1\/catalog\/us\/(curators|apple-curators)\/([^/]+)$/u,
    );
    if (curatorRoute && Object.hasOwn(discoveryCurators, curatorRoute[2])) {
      const curator = discoveryCurators[curatorRoute[2]];
      if (curator.type !== curatorRoute[1]) throw notFound();
      return curatorResponse(curator, curatorRoute[2], params);
    }
    return undefined;
  };

  // Detail paths whose `include=tracks` form carries the first track page.
  const TRACK_DETAIL_PATHS = new Set([
    "/v1/me/library/albums/album-1",
    "/v1/me/library/albums/album-long",
    "/v1/me/library/playlists/playlist-1",
    "/v1/me/library/playlists/playlist-big",
    "/v1/catalog/us/playlists/pl.catalog-fixture",
    "/v1/catalog/us/albums/album-polish",
    "/v1/catalog/us/albums/album-polish-sparse",
    "/v1/catalog/us/playlists/pl.polish-fixture",
  ]);
  // Batched `?ids=` lookups; the library and catalog roots are separate.
  const BATCH_PLAYLIST_PATHS = new Set([
    "/v1/me/library/playlists",
    "/v1/catalog/us/playlists",
  ]);

  const itemResponse = (item) => ({ data: [clone(item)] });

  // Generated library for the large-library scenario. Names and IDs depend
  // only on the index, so a run is repeatable. Artwork uses the mzstatic
  // template; the URLs never load in the test, only their src is read.
  const LIBRARY_PAGE_SIZE = 25;
  // Apple caps a library page at 100 items.
  const LIBRARY_MAX_PAGE_SIZE = 100;
  const DAY_MS = 86_400_000;
  // Cycles through 37 days, so many items tie; every 7th item has no dateAdded.
  const dateAddedFor = (index) =>
    index % 7 === 6
      ? undefined
      : new Date(
          Date.UTC(2024, 0, 1) + ((index * 17) % 37) * DAY_MS,
        ).toISOString();
  // "Écho" and "echo" tie under base collation; their order is Apple order.
  const libraryAlbumName = (index) => {
    if (index % 50 === 4) return "Écho";
    if (index % 50 === 9) return "echo";
    return `Library Album ${index + 1}`;
  };
  const libraryItem = (type, index) => {
    const id = `lib-${type}-${String(index).padStart(5, "0")}`;
    const album = type === "library-albums";
    const dateAdded = dateAddedFor(index);
    return {
      id,
      type,
      attributes: {
        name: album ? libraryAlbumName(index) : `Library Artist ${index + 1}`,
        artistName: `Library Artist ${(index % 50) + 1}`,
        ...(album ? { trackCount: 10 } : {}),
        ...(album && index % 5 === 0 ? { contentRating: "explicit" } : {}),
        ...(dateAdded ? { dateAdded } : {}),
        artwork: {
          url: `https://is1-ssl.mzstatic.com/image/thumb/Music/e2e/${id}/{w}x{h}bb.jpg`,
          width: 300,
          height: 300,
        },
      },
    };
  };
  // configure({ libraryView: true }) data. Songs page 100 then 20; Apple's
  // flat playlist list is in this order, and the folder holds lv-pl-01 and -06.
  const LIBRARY_SONG_COUNT = 120;
  const LIBRARY_SONG_ALBUMS = [
    "Harbor Lights",
    "Night Cargo",
    "Paper Moons",
    "Quiet Engine",
    "Glass Orchard",
    "Lantern Road",
  ];
  const LIBRARY_SONG_ARTISTS = [
    "Mira Vale",
    "Kenji Holt",
    "Ada Ruiz",
    "Tom Ostrander",
  ];
  const librarySong = (index) => {
    const item = track(
      `lv-song-${String(index).padStart(5, "0")}`,
      index % 40 === 7 ? `Écho Song ${index + 1}` : `Song ${index + 1}`,
      LIBRARY_SONG_ALBUMS[index % LIBRARY_SONG_ALBUMS.length],
    );
    item.attributes.artistName =
      LIBRARY_SONG_ARTISTS[index % LIBRARY_SONG_ARTISTS.length];
    const dateAdded = dateAddedFor(index);
    if (dateAdded) item.attributes.dateAdded = dateAdded;
    if (index % 4 === 0) item.attributes.contentRating = "explicit";
    if (index % 4 === 1) item.attributes.contentRating = "clean";
    return item;
  };
  const LIBRARY_VIEW_FOLDER_ID = "lv-folder-road";
  const libraryViewFolder = {
    id: LIBRARY_VIEW_FOLDER_ID,
    type: "library-playlist-folders",
    attributes: { name: "Road Trip" },
  };
  const libraryViewPlaylists = [
    ["lv-pl-01", "Sunday Drive", "2024-02-10T00:00:00.000Z"],
    ["lv-pl-02", "Afterglow", "2024-05-01T00:00:00.000Z"],
    ["lv-pl-03", "Sunday Drive", undefined],
    ["lv-pl-04", "Sunday Drive", "2024-03-01T00:00:00.000Z"],
    ["lv-pl-05", "Études Mix", "2024-04-01T00:00:00.000Z"],
    ["lv-pl-06", "Bravo Hits", "2024-06-01T00:00:00.000Z"],
  ].map(([id, name, dateAdded]) => ({
    id,
    type: "library-playlists",
    attributes: {
      name,
      artistName: "Arlet E2E",
      trackCount: 2,
      canEdit: true,
      ...(dateAdded ? { dateAdded } : {}),
    },
  }));
  const libraryViewFolderMembers = ["lv-pl-01", "lv-pl-06"];
  const manyPlaylists = Array.from({ length: 120 }, (_, index) => {
    const number = String(index + 1).padStart(3, "0");
    return {
      id: `many-pl-${number}`,
      type: "library-playlists",
      attributes: {
        name: `Many Playlist ${number}`,
        artistName: "Arlet E2E",
        trackCount: 1,
        canEdit: true,
      },
    };
  });
  // Pages a generated list the way Apple does: `next` carries the offset.
  const pagedLibraryItems = (path, call, total, makeItem) => {
    const [pathname] = String(path).split("?");
    const params = requestParams(path, call);
    const offset = Math.max(0, Math.floor(Number(params.offset ?? 0))) || 0;
    const requested = Math.floor(Number(params.limit ?? LIBRARY_MAX_PAGE_SIZE));
    const limit =
      Number.isFinite(requested) && requested > 0
        ? Math.min(requested, LIBRARY_MAX_PAGE_SIZE)
        : LIBRARY_MAX_PAGE_SIZE;
    const end = Math.min(total, offset + limit);
    const repeating = state.repeatLibraryCursor && offset > 0;
    return {
      data: Array.from({ length: Math.max(0, end - offset) }, (_, index) =>
        makeItem(offset + index),
      ),
      ...(repeating || end < total
        ? {
            next: `${pathname}?offset=${repeating ? offset : end}&limit=${limit}`,
          }
        : {}),
    };
  };
  const secondPlaylistPage =
    "/v1/me/library/playlists/playlist-1/tracks?offset=4";
  const secondAlbumPage = "/v1/me/library/albums/album-1/tracks?offset=2";

  // Ratings honor the method: GET reads `query.ids`, PUT/DELETE edit state.
  const ratingResponse = (pathname, call) => {
    const match = pathname.match(/^\/v1\/me\/ratings\/([^/]+)(?:\/([^/]+))?$/u);
    if (!match) return undefined;
    const type = match[1];
    const id =
      match[2] === undefined ? undefined : decodeURIComponent(match[2]);
    if (call.method === "GET") {
      const ids = String(call.query?.ids ?? "")
        .split(",")
        .filter(Boolean);
      return {
        data: ids
          .filter((itemId) => state.ratings[`${type}:${itemId}`] !== undefined)
          .map((itemId) => ({
            id: itemId,
            type: "ratings",
            attributes: { value: state.ratings[`${type}:${itemId}`] },
          })),
      };
    }
    if (id === undefined) return undefined;
    if (call.method === "PUT") {
      state.ratings[`${type}:${id}`] = call.body?.attributes?.value;
      return {};
    }
    if (call.method === "DELETE") {
      delete state.ratings[`${type}:${id}`];
      return {};
    }
    return undefined;
  };

  // A library song and its catalog twin are one favorite, as on Apple.
  const favoriteKey = (type, id) => {
    const catalogId =
      type === "library-songs"
        ? resource(id).attributes?.playParams?.catalogId
        : undefined;
    return catalogId ? `songs:${catalogId}` : `${type}:${id}`;
  };
  const setFavorite = (key, on) => {
    state.unfavorited = state.unfavorited.filter((entry) => entry !== key);
    if (on) {
      state.favorites[key] = true;
    } else {
      delete state.favorites[key];
      state.unfavorited.push(key);
    }
  };
  // The favorites service: POST and DELETE read `ids[<type>]` from the query.
  const favoritesResponse = (pathname, call) => {
    if (pathname !== "/v1/me/favorites") return undefined;
    if (call.method !== "POST" && call.method !== "DELETE") return undefined;
    for (const [name, value] of Object.entries(call.query ?? {})) {
      const type = name.match(/^ids\[([\w-]+)\]$/u)?.[1];
      if (!type) continue;
      for (const id of String(value).split(",").filter(Boolean)) {
        setFavorite(favoriteKey(type, id), call.method === "POST");
      }
    }
    return {};
  };
  const favoriteFlag = (type, id) => {
    if (state.omitInFavorites) return undefined;
    const key = favoriteKey(type, id);
    if (state.favorites[key] === true) return true;
    if (state.unfavorited.includes(key)) return false;
    return state.ratings[`${type}:${id}`] === undefined ? false : undefined;
  };
  // Multi-ID reads that ask for the inFavorites attribute, for every type.
  const favoriteFlagsResponse = (pathname, path, call) => {
    const match = pathname.match(
      /^\/v1\/(me\/library|catalog\/us)\/(songs|albums|playlists)$/u,
    );
    if (!match || (call.method ?? "GET") !== "GET") return undefined;
    const params = requestParams(path, call);
    if (
      params.ids === undefined ||
      !listParam(params.extend).includes("inFavorites")
    ) {
      return undefined;
    }
    const type = match[1] === "me/library" ? `library-${match[2]}` : match[2];
    return {
      data: listParam(params.ids).map((id) => {
        const flag = favoriteFlag(type, id);
        return {
          id,
          type,
          attributes: flag === undefined ? {} : { inFavorites: flag },
        };
      }),
    };
  };

  const libraryResponse = (pathname, call) => {
    if (pathname !== "/v1/me/library" || call.method !== "POST")
      return undefined;
    for (const [key, value] of Object.entries(call.query ?? {})) {
      const type = key.match(/^ids\[(\w+)\]$/u)?.[1];
      if (!type) continue;
      for (const id of String(value).split(",").filter(Boolean)) {
        state.libraryAdds.push({ type, id });
      }
    }
    return {};
  };

  // Playlist creates and track adds are recorded so save-as-playlist can prove
  // its batching. Created playlists answer detail and track reads below.
  const PLAYLIST_MUTATION_PAGE_SIZE = 100;
  const playlistAddRequest = (pathname, body) => {
    const match = pathname.match(
      /^\/v1\/me\/library\/playlists\/([^/]+)\/tracks$/u,
    );
    if (!match) return undefined;
    const payload = body && typeof body === "object" ? body : {};
    const data = Array.isArray(payload.data) ? payload.data : [];
    const refs = data.filter(
      (ref) => ref && typeof ref.id === "string" && ref.id.length > 0,
    );
    return {
      playlistId: decodeURIComponent(match[1]),
      refs,
      ids: refs.map((ref) => ref.id),
    };
  };
  const savedPlaylistTrack = (ref, index) => {
    const item = track(ref.id, ref.id, "Saved Playlist Album");
    if (typeof ref.type === "string" && ref.type) item.type = ref.type;
    item.attributes.trackNumber = index + 1;
    return item;
  };
  const createLibraryPlaylist = (body) => {
    const payload = body && typeof body === "object" ? body : {};
    const attributes =
      payload.attributes && typeof payload.attributes === "object"
        ? payload.attributes
        : {};
    const name =
      typeof attributes.name === "string" && attributes.name.trim()
        ? attributes.name.trim()
        : "Untitled Playlist";
    const description =
      typeof attributes.description === "string" && attributes.description
        ? attributes.description
        : undefined;
    const relationship = payload.relationships?.tracks;
    const data = Array.isArray(relationship?.data) ? relationship.data : [];
    const refs = data.filter(
      (ref) => ref && typeof ref.id === "string" && ref.id.length > 0,
    );
    const parentId = parentIdOf(payload);
    const id = `saved-playlist-${state.nextCreatedPlaylistId}`;
    state.nextCreatedPlaylistId += 1;
    const createdAt = Date.now();
    const playlist = {
      id,
      resource: {
        id,
        type: "library-playlists",
        attributes: {
          name,
          artistName: "Arlet E2E",
          trackCount: refs.length,
          canEdit: true,
          ...(description ? { description } : {}),
        },
      },
      tracks: refs.map(savedPlaylistTrack),
      trackTimes: refs.map(() => createdAt),
      createdAt,
      parentId,
    };
    state.createdPlaylists.push(playlist);
    state.playlistCreates.push({
      id,
      name,
      trackIds: playlist.tracks.map((item) => item.id),
      ...(parentId ? { parentId } : {}),
    });
    return playlist;
  };
  // Apple may show a newly created playlist or added track a little later.
  const HIDE_PLAYLIST_CHANGE_MS = 2_000;
  const createdPlaylistVisible = (entry, now = Date.now()) =>
    !state.hidePlaylistChanges ||
    now - entry.createdAt >= HIDE_PLAYLIST_CHANGE_MS;
  const visibleCreatedTracks = (entry, now = Date.now()) =>
    entry.tracks.filter(
      (_, index) =>
        !state.hidePlaylistChanges ||
        now - (entry.trackTimes?.[index] ?? entry.createdAt) >=
          HIDE_PLAYLIST_CHANGE_MS,
    );
  const createdPlaylistFor = (pathname) => {
    const match = pathname.match(
      /^\/v1\/me\/library\/playlists\/([^/]+)(\/tracks)?$/u,
    );
    if (!match) return undefined;
    const playlist = state.createdPlaylists.find(
      (entry) => entry.id === decodeURIComponent(match[1]),
    );
    return playlist && createdPlaylistVisible(playlist)
      ? { playlist, tracks: Boolean(match[2]) }
      : undefined;
  };
  const createdPlaylistTracksPage = (playlist, path) => {
    const pathname = String(path).split("?", 1)[0];
    const offset =
      Math.max(
        0,
        Math.floor(
          Number(
            new URLSearchParams(String(path).split("?")[1] ?? "").get(
              "offset",
            ) ?? 0,
          ),
        ),
      ) || 0;
    const tracks = visibleCreatedTracks(playlist);
    const end = Math.min(tracks.length, offset + PLAYLIST_MUTATION_PAGE_SIZE);
    return {
      data: tracks.slice(offset, end).map(clone),
      ...(end < tracks.length ? { next: `${pathname}?offset=${end}` } : {}),
    };
  };
  const playlistMutationResponse = (pathname, call) => {
    if (call.method !== "POST") return undefined;
    if (pathname === "/v1/me/library/playlists") {
      return { data: [clone(createLibraryPlaylist(call.body).resource)] };
    }
    if (pathname === "/v1/me/library/playlist-folders") {
      return { data: [clone(createLibraryFolder(call.body).resource)] };
    }
    const add = playlistAddRequest(pathname, call.body);
    if (!add) return undefined;
    state.playlistAdds.push({
      playlistId: add.playlistId,
      ids: add.ids,
      failed: false,
    });
    const playlist = state.createdPlaylists.find(
      (entry) => entry.id === add.playlistId,
    );
    if (playlist) {
      const start = playlist.tracks.length;
      const addedAt = Date.now();
      playlist.tracks.push(
        ...add.refs.map((ref, index) => savedPlaylistTrack(ref, start + index)),
      );
      playlist.trackTimes ??= playlist.tracks
        .slice(0, start)
        .map(() => playlist.createdAt ?? 0);
      playlist.trackTimes.push(...add.refs.map(() => addedAt));
      playlist.resource.attributes.trackCount = playlist.tracks.length;
    }
    return {};
  };

  // Artwork sizing routes; undefined unless configure({ artworkGrid: true }).
  const artworkSearchResponse = (params) => {
    const { offset, limit } = pagingOf(params, 10, 25);
    const results = {};
    if (listParam(params.with).includes("topResults")) {
      results.top = { data: [clone(ARTWORK_SEARCH.albums[0])] };
    }
    const types = listParam(params.types);
    for (const type of types.length ? types : ["albums"]) {
      if (!Object.hasOwn(ARTWORK_SEARCH, type)) continue;
      results[type] = pageResponse(
        ARTWORK_SEARCH[type],
        "/v1/catalog/us/search",
        params,
        offset,
        limit,
      );
    }
    return { results };
  };
  const artworkGridResponse = (pathname, path, call) => {
    if (!state.artworkGrid || (call?.method ?? "GET") !== "GET") {
      return undefined;
    }
    const params = requestParams(path, call);
    // Batched `?ids=` lookups keep their own answers, as they do without the flag.
    if (params.ids !== undefined) return undefined;
    if (pathname === "/v1/me/library/albums") {
      return { data: ARTWORK_ALBUMS.map(clone) };
    }
    if (pathname === "/v1/me/library/playlists") {
      return { data: ARTWORK_PLAYLISTS.map(clone) };
    }
    if (pathname === "/v1/me/library/recently-added") {
      return {
        data: [
          ...ARTWORK_ALBUMS.slice(0, 4),
          ...ARTWORK_PLAYLISTS.slice(0, 2),
        ].map(clone),
      };
    }
    if (pathname === "/v1/me/library/artists") {
      const include = listParam(params.include);
      return {
        data: ARTWORK_ARTISTS.map((entry) =>
          artworkLibraryArtist(entry, include),
        ),
      };
    }
    const libraryArtist = pathname.match(
      /^\/v1\/me\/library\/artists\/([^/]+)$/u,
    );
    if (libraryArtist) {
      const id = decodeURIComponent(libraryArtist[1]);
      const entry = ARTWORK_ARTISTS.find((item) => item.id === id);
      if (!entry) return undefined;
      return {
        data: [artworkLibraryArtist(entry, listParam(params.include))],
      };
    }
    if (pathname === "/v1/catalog/us/stations") {
      return { data: ARTWORK_STATIONS.map(clone) };
    }
    if (pathname === "/v1/me/history/heavy-rotation") {
      return { data: ARTWORK_HOME.map(clone) };
    }
    if (
      pathname === "/v1/catalog/us/search" &&
      /artwork/iu.test(String(params.term ?? ""))
    ) {
      return artworkSearchResponse(params);
    }
    return undefined;
  };

  // A library playlist with an uploaded cover. Apple serves such covers from
  // signed links that expire after 24 hours, so each answer is signed now.
  // The host never resolves, so the image always fails to load.
  const PIN_ART_PLAYLIST_ID = "playlist-pin-art";
  // A library playlist whose custom cover was removed: no artwork at all.
  const PIN_NOCOVER_PLAYLIST_ID = "playlist-pin-nocover";
  const PIN_EXPIRED_SIGNED_AT = Date.UTC(2026, 0, 1);
  const pinArtPlaylist = (id, signedAtMs = Date.now()) => {
    if (id === PIN_NOCOVER_PLAYLIST_ID) {
      return {
        id,
        type: "library-playlists",
        attributes: { name: "Pinned Without Cover", canEdit: true },
      };
    }
    const signedAt = new Date(signedAtMs)
      .toISOString()
      .replace(/[-:]/gu, "")
      .replace(/\.\d{3}/u, "");
    return {
      id,
      type: "library-playlists",
      attributes: {
        name: "Pinned Cover Art",
        canEdit: true,
        artwork: {
          url: `https://e2e-blobstore.invalid/${id}.jpg?X-Amz-Date=${signedAt}&X-Amz-Expires=86400&X-Amz-Signature=e2e`,
        },
      },
    };
  };
  const pinArtResponse = (pathname, path, call) => {
    const detail = pathname.match(
      /^\/v1\/me\/library\/playlists\/(playlist-pin-(?:art|nocover))$/u,
    );
    if (detail) return { data: [pinArtPlaylist(detail[1])] };
    if (pathname !== "/v1/me/library/playlists") return undefined;
    const ids = String(requestParams(path, call).ids ?? "").split(",");
    const known = [PIN_ART_PLAYLIST_ID, PIN_NOCOVER_PLAYLIST_ID].filter((id) =>
      ids.includes(id),
    );
    return known.length
      ? { data: known.map((id) => pinArtPlaylist(id)) }
      : undefined;
  };

  const US_STOREFRONT = {
    id: "us",
    type: "storefronts",
    attributes: {
      name: "United States",
      defaultLanguageTag: "en-US",
      supportedLanguageTags: [
        "en-US",
        "es-MX",
        "zh-Hans-CN",
        "zh-Hant-TW",
        "fr-FR",
        "ko",
        "pt-BR",
        "vi",
        "ar",
        "ru",
        "uk",
      ],
    },
  };

  // Routes scenarios reach that have nothing to serve, each with the reason.
  const EMPTY_ROUTES = [
    [
      /^\/v1\/me\/library\/(albums|artists|recently-added)$/u,
      "the seed library has none",
    ],
    [/^\/v1\/me\/library\/search$/u, "no library match for other terms"],
    [
      /^\/v1\/me\/recent\/(radio-stations|played\/tracks)$/u,
      "nothing was played on the fixture account",
    ],
    [/^\/v1\/catalog\/us\/stations$/u, "no stations without artworkGrid"],
    [
      /^\/v1\/catalog\/us\/albums\/nav-album\/tracks$/u,
      "song navigation only checks that the album route opens",
    ],
    [
      /^\/v1\/catalog\/us\/albums\/cat-album-1\/tracks$/u,
      "Get info reads this album, not its songs",
    ],
    [
      /^\/v1\/me\/library\/albums\/library-album-discover\/tracks$/u,
      "discovery checks the album header only",
    ],
    [
      /^\/v1\/me\/library\/artists\/nav-(artist-one|empty)\/albums$/u,
      "these library artists have no library albums",
    ],
    [
      /^\/v1\/me\/library\/playlists\/playlist-pin-(art|nocover)\/tracks$/u,
      "the pinned playlists have no songs",
    ],
  ];
  // One resource by ID. Apple answers 404 for one it does not have.
  const SINGLE_ITEM_ROUTE =
    /^\/v1\/(?:me\/library|catalog\/[a-z]{2})\/(?:albums|playlists|artists|songs|record-labels|activities)\/[^/]+$/u;

  // Kept in localStorage so reloads and reset() cannot lose an unhandled request.
  const UNHANDLED_KEY = "arlet-e2e-unhandled";
  const unhandledRequests = () => {
    let stored = [];
    try {
      stored = JSON.parse(localStorage.getItem(UNHANDLED_KEY) ?? "[]");
    } catch {
      // Storage is unavailable or unreadable; this page's list still counts.
    }
    return [...new Set([...stored, ...state.unhandled])];
  };
  const noteUnhandled = (method, pathname) => {
    state.unhandled.push(`${method} ${pathname}`);
    try {
      localStorage.setItem(
        UNHANDLED_KEY,
        JSON.stringify(unhandledRequests().slice(0, 200)),
      );
    } catch {
      // Storage is unavailable; snapshot() still reports this page's list.
    }
  };

  const responseFor = (path, call = { method: "GET" }) => {
    const pathname = String(path).split("?", 1)[0];
    const mutation =
      ratingResponse(pathname, call) ??
      libraryResponse(pathname, call) ??
      favoritesResponse(pathname, call) ??
      playlistMutationResponse(pathname, call);
    if (mutation) return mutation;
    const flags = favoriteFlagsResponse(pathname, path, call);
    if (flags !== undefined) return flags;
    const pinArt = pinArtResponse(pathname, path, call);
    if (pinArt !== undefined) return pinArt;
    const artwork = artworkGridResponse(pathname, path, call);
    if (artwork !== undefined) return artwork;
    const discovered = discoveryResponse(pathname, path, call);
    if (discovered !== undefined) return discovered;
    const extras = catalogExtrasResponse(pathname, path, call);
    if (extras !== undefined) return extras;
    if (pathname === "/v1/me/storefront") {
      return { data: [{ id: "us", type: "storefronts" }] };
    }
    if (pathname === "/v1/storefronts/us") {
      return { data: [clone(US_STOREFRONT)] };
    }
    // `include=tracks` carries the first track page in `relationships.tracks`,
    // with the same `next` as the tracks endpoint, so callers page on as before.
    if (
      includesTrackPage(call) &&
      (TRACK_DETAIL_PATHS.has(pathname) || createdPlaylistFor(pathname))
    ) {
      const detail = responseFor(pathname, { method: "GET" });
      const page = responseFor(`${pathname}/tracks`, { method: "GET" });
      const [resource] = detail.data ?? [];
      if (resource) {
        resource.relationships = {
          ...albumRelationships(pathname, pathname, call),
          tracks: {
            data: page.data,
            ...(page.next ? { next: page.next } : {}),
          },
        };
      }
      return detail;
    }
    if (BATCH_PLAYLIST_PATHS.has(pathname) && call.query?.ids !== undefined) {
      const visibleCreated = state.createdPlaylists
        .filter((entry) => createdPlaylistVisible(entry))
        .map((entry) => entry.resource);
      const playlists = pathname.startsWith("/v1/catalog/")
        ? [catalogPlaylist, polishPlaylist]
        : state.manyPlaylists
          ? [...manyPlaylists, ...visibleCreated]
          : state.libraryView
            ? [...libraryViewPlaylists, ...visibleCreated]
            : [
                ...(state.otherAccount ? [] : [playlist]),
                bigPlaylist,
                ...visibleCreated,
              ];
      const ids = String(call.query.ids).split(",").filter(Boolean);
      // Ids come back in the order asked for; unknown ids are skipped.
      return {
        data: ids.flatMap((id) => {
          const match = playlists.find((entry) => entry.id === id);
          return match ? [clone(match)] : [];
        }),
      };
    }
    const createdPlaylist = createdPlaylistFor(pathname);
    if (createdPlaylist) {
      return createdPlaylist.tracks
        ? createdPlaylistTracksPage(createdPlaylist.playlist, path)
        : itemResponse(createdPlaylist.playlist.resource);
    }
    // The app re-reads a playlist after adding songs to it.
    const [, viewId, viewTracks] =
      pathname.match(
        /^\/v1\/me\/library\/playlists\/(lv-pl-\d+)(\/tracks)?$/u,
      ) ?? [];
    const viewPlaylist =
      state.libraryView &&
      libraryViewPlaylists.find((entry) => entry.id === viewId);
    if (viewPlaylist) {
      return viewTracks
        ? { data: [librarySong(0), librarySong(1)].map(clone) }
        : itemResponse(viewPlaylist);
    }
    if (pathname === "/v1/me/library/playlists/playlist-1") {
      if (state.otherAccount) throw notFound();
      return itemResponse(playlist);
    }
    if (pathname === "/v1/me/library/playlists/playlist-big") {
      return itemResponse(bigPlaylist);
    }
    if (pathname === "/v1/me/library/playlists/playlist-big/tracks") {
      return bigPlaylistPage(path);
    }
    if (pathname === "/v1/me/library/playlists/playlist-10000") {
      if (!state.tenThousandPlaylist) throw notFound();
      return itemResponse(tenThousandPlaylist);
    }
    if (pathname === "/v1/me/library/playlists/playlist-10000/tracks") {
      return state.tenThousandPlaylist
        ? tenThousandPlaylistPage(path)
        : { data: [] };
    }
    if (pathname === "/v1/catalog/us/playlists/pl.catalog-fixture") {
      return itemResponse(catalogPlaylist);
    }
    if (pathname === "/v1/catalog/us/playlists/pl.catalog-fixture/tracks") {
      return catalogTrackPage(path);
    }
    // Catalog album detail, with or without `/tracks`; the tracks endpoint
    // returns every track in one page (no `next`).
    const polishAlbumRoute = pathname.match(
      /^\/v1\/catalog\/us\/albums\/(album-polish(?:-sparse)?)(\/tracks)?$/u,
    );
    if (polishAlbumRoute) {
      const entry = polishAlbums[polishAlbumRoute[1]];
      return polishAlbumRoute[2]
        ? { data: entry.tracks.map(clone) }
        : itemResponse(entry.album);
    }
    if (pathname === "/v1/catalog/us/playlists/pl.polish-fixture") {
      return itemResponse(polishPlaylist);
    }
    if (pathname === "/v1/catalog/us/playlists/pl.polish-fixture/tracks") {
      return { data: polishPlaylistTracks.map(clone) };
    }
    if (String(path).includes(secondPlaylistPage)) {
      return {
        data: playlistItems
          .slice(4)
          .map((item) => clone(withFixtureRating(item))),
        ...(state.repeatPlaylistCursor ? { next: secondPlaylistPage } : {}),
      };
    }
    if (pathname === "/v1/me/library/playlists/playlist-1/tracks") {
      // `playlistPrepended` models the playlist changing on another device
      // after its page was shown: one new song now comes first.
      return {
        data: [
          ...(state.playlistPrepended
            ? [track("song-new", "Newly Added Song")]
            : []),
          ...playlistItems.slice(0, 4).map(withFixtureRating),
        ].map(clone),
        next: secondPlaylistPage,
      };
    }
    if (pathname === "/v1/me/library/albums/album-1") {
      return albumDetailResponse(pathname, path, call);
    }
    if (String(path).includes(secondAlbumPage)) {
      return { data: albumItems.slice(2).map(clone) };
    }
    if (pathname === "/v1/me/library/albums/album-1/tracks") {
      return {
        data: albumItems.slice(0, 2).map(clone),
        next: secondAlbumPage,
      };
    }
    if (pathname === "/v1/me/library/albums/album-long") {
      return itemResponse(longAlbum);
    }
    if (pathname === "/v1/me/library/albums/album-long/tracks") {
      return { data: longAlbumItems.map(clone) };
    }
    const songMatch = pathname.match(
      /^\/v1\/(?:me\/library|catalog\/us)\/songs\/([^/]+)$/u,
    );
    if (songMatch) {
      const id = decodeURIComponent(songMatch[1]);
      const nav = navResources[id];
      if (!nav) {
        const viewSong = state.libraryView && /^lv-song-(\d{5})$/u.exec(id);
        const song = viewSong ? librarySong(Number(viewSong[1])) : seedItem(id);
        if (!song) throw notFound();
        const catalog = pathname.startsWith("/v1/catalog/");
        return itemResponse(
          withFixtureRating(catalog ? { ...song, type: "songs" } : song),
        );
      }
      const relation = {
        "nav-multi": {
          albums: { data: [{ id: "nav-album", type: "albums" }] },
          artists: {
            data: [
              { id: "nav-artist-one", type: "library-artists" },
              { id: "nav-artist-two", type: "artists" },
            ],
          },
          station: { data: [songStation] },
        },
        "nav-delayed": {
          albums: { data: [{ id: "nav-delayed-album", type: "albums" }] },
          artists: { data: [] },
          station: { data: [songStation] },
        },
        "nav-race": {
          albums: { data: [{ id: "nav-race-album", type: "albums" }] },
          artists: { data: [] },
        },
      }[id];
      return itemResponse({
        ...clone(nav),
        ...(relation ? { relationships: clone(relation) } : {}),
      });
    }
    // A catalog artist's albums: 30, paged 25 at a time like Apple, with
    // release dates (newest is Album 30).
    if (pathname === "/v1/catalog/us/artists/nav-artist-two/albums") {
      const offset = Number(
        new URLSearchParams(String(path).split("?")[1] ?? "").get("offset") ??
          0,
      );
      const albums = Array.from({ length: 30 }, (_, index) => ({
        id: `artist-two-album-${index + 1}`,
        type: "albums",
        attributes: {
          name: `Artist Two Album ${index + 1}`,
          artistName: "Artist Two",
          releaseDate: `${1995 + index}-06-01`,
          playParams: { id: `artist-two-album-${index + 1}`, kind: "album" },
        },
      }));
      return {
        data: albums.slice(offset, offset + 25),
        ...(offset + 25 < albums.length
          ? {
              next: `/v1/catalog/us/artists/nav-artist-two/albums?offset=${offset + 25}`,
            }
          : {}),
      };
    }
    const artistMatch = pathname.match(
      /^\/v1\/(me\/library|catalog\/us)\/artists\/([^/]+)(\/view\/top-songs)?$/u,
    );
    if (artistMatch) {
      const library = artistMatch[1] === "me/library";
      const id = decodeURIComponent(artistMatch[2]);
      if (artistMatch[3]) {
        return { data: id === "nav-artist-two" ? clone(topSongItems) : [] };
      }
      // Artists that search and Replay list.
      const listed =
        !library &&
        [...SEARCH_RESULTS.artists, ...REPLAY_VIEWS["top-artists"]].find(
          (entry) => entry.id === id,
        );
      if (listed) return itemResponse(listed);
      const known = library ? id === "nav-artist-one" : id === "nav-artist-two";
      if (!known) throw notFound();
      const relationships = library
        ? call.query?.include === "catalog"
          ? { catalog: { data: [{ id: "nav-artist-two", type: "artists" }] } }
          : undefined
        : call.query?.include === "station"
          ? { station: { data: [clone(artistStation)] } }
          : undefined;
      return itemResponse({
        id,
        type: library ? "library-artists" : "artists",
        attributes: { name: library ? "Artist One" : "Artist Two" },
        ...(relationships ? { relationships } : {}),
      });
    }
    if (/\/playlist-folders(?:\/[^/]+)?\/children$/u.test(pathname)) {
      // Items created under this folder in the session follow the seed items.
      const created = createdChildrenFor(pathname);
      if (state.libraryView) {
        if (pathname.includes("/fixture-playlists-root/")) {
          return { data: [clone(libraryViewFolder), ...created] };
        }
        if (pathname.includes(`/${LIBRARY_VIEW_FOLDER_ID}/`)) {
          return {
            data: [
              ...libraryViewPlaylists
                .filter((item) => libraryViewFolderMembers.includes(item.id))
                .map(clone),
              ...created,
            ],
          };
        }
      }
      return { data: created };
    }
    if (pathname === "/v1/me/library/playlist-folders") {
      return {
        data: [
          {
            id: "fixture-playlists-root",
            type: "library-playlist-folders",
            attributes: { name: "Playlists" },
          },
        ],
      };
    }
    if (pathname === "/v1/me/library/playlists") {
      if (state.manyPlaylists) {
        const page = pagedLibraryItems(
          path,
          call,
          manyPlaylists.length,
          (index) => clone(manyPlaylists[index]),
        );
        return page.next
          ? page
          : {
              ...page,
              data: [
                ...page.data,
                ...state.createdPlaylists
                  .filter((entry) => createdPlaylistVisible(entry))
                  .map((entry) => clone(entry.resource)),
              ],
            };
      }
      const listed = state.libraryView
        ? libraryViewPlaylists.map(clone)
        : state.otherAccount
          ? []
          : [clone(playlist)];
      listed.push(
        ...state.createdPlaylists
          .filter((entry) => createdPlaylistVisible(entry))
          .map((entry) => clone(entry.resource)),
      );
      // configure({ pinArtListExpired: true }) lists the pin-art playlist with
      // its cover link already expired.
      if (state.pinArtListExpired) {
        listed.push(pinArtPlaylist(PIN_ART_PLAYLIST_ID, PIN_EXPIRED_SIGNED_AT));
      }
      return { data: listed };
    }
    if (state.manyPlaylists) {
      const manyMatch = pathname.match(
        /^\/v1\/me\/library\/playlists\/(many-pl-\d+)(\/tracks)?$/u,
      );
      if (manyMatch) {
        const item = manyPlaylists.find((entry) => entry.id === manyMatch[1]);
        if (item) {
          return manyMatch[2]
            ? { data: [clone(track(`${manyMatch[1]}-track`, "Playlist Song"))] }
            : itemResponse(clone(item));
        }
      }
    }
    // Paged like Apple: `next` carries the offset and limit for the next call.
    const libraryKind = {
      "/v1/me/library/albums": "library-albums",
      "/v1/me/library/artists": "library-artists",
    }[pathname];
    if (libraryKind && state.librarySize > 0) {
      const params = new URLSearchParams(String(path).split("?")[1] ?? "");
      const offset =
        Math.max(
          0,
          Math.floor(Number(params.get("offset") ?? call.query?.offset ?? 0)),
        ) || 0;
      // A missing or unusable limit keeps the default; larger ones are capped.
      const requested = Math.floor(
        Number(params.get("limit") ?? call.query?.limit ?? LIBRARY_PAGE_SIZE),
      );
      const limit =
        Number.isFinite(requested) && requested > 0
          ? Math.min(requested, LIBRARY_MAX_PAGE_SIZE)
          : LIBRARY_PAGE_SIZE;
      const end = Math.min(state.librarySize, offset + limit);
      const repeating = state.repeatLibraryCursor && offset > 0;
      return {
        data: Array.from({ length: Math.max(0, end - offset) }, (_, index) =>
          libraryItem(libraryKind, offset + index),
        ),
        ...(repeating || end < state.librarySize
          ? {
              next: `${pathname}?offset=${repeating ? offset : end}&limit=${limit}`,
            }
          : {}),
      };
    }
    if (pathname === "/v1/me/library/songs") {
      if (state.libraryView) {
        return pagedLibraryItems(path, call, LIBRARY_SONG_COUNT, (index) =>
          clone(librarySong(index)),
        );
      }
      return { data: Object.values(navResources).map(clone) };
    }
    if (pathname === "/v1/catalog/us/search") {
      const extras = catalogExtraSearchGroups(requestParams(path, call));
      // Only a term containing "polish" reaches the polish ids.
      if (/polish/iu.test(String(call.query?.term ?? ""))) {
        return {
          results: {
            albums: { data: [clone(polishAlbum), clone(polishSparseAlbum)] },
            playlists: { data: [clone(polishPlaylist)] },
            songs: { data: polishAlbumTracks.map(clone) },
            ...extras,
          },
        };
      }
      return {
        results: { songs: { data: topSongItems.map(clone) }, ...extras },
      };
    }
    if ((call.method ?? "GET") === "GET" && SINGLE_ITEM_ROUTE.test(pathname)) {
      throw notFound();
    }
    if (!EMPTY_ROUTES.some(([route]) => route.test(pathname))) {
      noteUnhandled(call.method ?? "GET", pathname);
    }
    return { data: [] };
  };

  // configure({ unratedIds }): those songs carry no rating in any response.
  const withoutRatings = (value) => {
    if (!state.unratedIds.length || value === undefined) return value;
    const copy = clone(value);
    const visit = (node) => {
      if (!node || typeof node !== "object") return;
      if (state.unratedIds.includes(node.id)) {
        delete node.attributes?.contentRating;
      }
      for (const child of Object.values(node)) visit(child);
    };
    visit(copy);
    return copy;
  };

  // MusicKit v3 callers pass the method and body under `fetchOptions`.
  const requestBody = (raw) => {
    if (raw === undefined) return undefined;
    try {
      return JSON.parse(String(raw));
    } catch {
      return String(raw);
    }
  };

  const musicRequest = async (path, query, options) => {
    const request = {
      path: String(path),
      method: String(
        options?.method ?? options?.fetchOptions?.method ?? "GET",
      ).toUpperCase(),
      query: query ? clone(query) : undefined,
      body: requestBody(options?.body ?? options?.fetchOptions?.body),
      options: options ? clone(options) : undefined,
      startedAt: Date.now(),
    };
    state.requests.push(request);
    const pathText = String(path);
    const params = requestParams(pathText, request);
    const shouldReject = state.rejectPaths.some((entry) =>
      pathText.includes(String(entry)),
    );
    const refusedQuery = state.rejectQueryKeys.some((key) =>
      Object.prototype.hasOwnProperty.call(params, key),
    );
    const delay = state.delayPaths.some((entry) =>
      pathText.includes(String(entry)),
    );
    if (delay)
      await new Promise((resolve) => setTimeout(resolve, state.delayMs));
    // Suggestions for a term listed in delayTerms answer late.
    const termDelay = pathText.includes("/search/suggestions")
      ? state.delayTerms[
          String(params.term ?? "")
            .trim()
            .toLowerCase()
        ]
      : undefined;
    if (typeof termDelay === "number" && termDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, termDelay));
    }
    if (shouldReject) {
      request.error = `Fixture request rejected: ${pathText}`;
      throw new Error(request.error);
    }
    if (refusedQuery) {
      const refusal = musicKitError(400);
      request.error = refusal.message;
      request.status = 400;
      throw refusal;
    }
    const failure = takeFailure(request.method, pathText);
    if (failure) {
      request.error = failure.message;
      request.status = failure.data.status;
      throw failure;
    }
    if (
      state.failFavoriteReads &&
      request.method === "GET" &&
      listParam(params.extend).includes("inFavorites")
    ) {
      const error = fixtureHttpError(500, "SERVER_ERROR");
      request.error = error.message;
      request.status = 500;
      throw error;
    }
    const failingPage = state.failNextLibraryPage;
    if (
      failingPage &&
      request.method === "GET" &&
      // A favorites read is a lookup, not a library page.
      params.extend !== "inFavorites" &&
      pathText.includes(failingPage.path)
    ) {
      if (failingPage.once) state.failNextLibraryPage = null;
      request.failedPage = true;
      request.error = `Fixture page rejected: ${pathText}`;
      throw new Error(request.error);
    }
    const playlistAdd =
      request.method === "POST"
        ? playlistAddRequest(pathText.split("?", 1)[0], request.body)
        : undefined;
    if (playlistAdd && state.holdPlaylistAdd) {
      await new Promise((resolve) => state.playlistAddReleases.push(resolve));
    }
    if (playlistAdd) {
      state.playlistAddAttempts += 1;
      const fail = state.failNextPlaylistAdd;
      if (fail && state.playlistAddAttempts === fail.nth) {
        if (fail.once !== false) state.failNextPlaylistAdd = null;
        state.playlistAdds.push({
          playlistId: playlistAdd.playlistId,
          ids: playlistAdd.ids,
          failed: true,
        });
        request.failedPlaylistAdd = true;
        request.error = `Fixture playlist add rejected: ${pathText}`;
        throw new Error(request.error);
      }
    }
    if (
      state.rejectMeStatus &&
      String(path).split("?", 1)[0].startsWith("/v1/me")
    ) {
      const status = state.rejectMeStatus;
      // MusicKit's message for a refused request is the bare status.
      const error = new Error(String(status));
      error.errorCode = "ACCESS_DENIED";
      error.reason = "ACCESS_DENIED";
      error.status = status;
      error.data = { status };
      request.error = error.message;
      request.status = status;
      throw error;
    }
    // On a real account, a library artist's albums relationship answered 404.
    if (
      pathText.split("?", 1)[0] ===
      "/v1/me/library/artists/library-artist-views/albums"
    ) {
      const error = fixtureHttpError(404, "NOT_FOUND");
      request.error = error.message;
      request.status = 404;
      throw error;
    }
    const replayFailure = replayFailureFor(pathText.split("?", 1)[0], params);
    if (replayFailure) {
      const error = fixtureHttpError(replayFailure.status, replayFailure.code);
      request.error = error.message;
      request.status = replayFailure.status;
      throw error;
    }
    let response;
    try {
      response = withoutRatings(
        templateArtwork(responseFor(pathText, request)),
      );
    } catch (error) {
      request.error = error.message;
      request.status = error.data?.status;
      throw error;
    }
    // Apple answers 404, not an empty page, for the tracks of an empty playlist.
    if (
      state.emptyTracks404 &&
      request.method === "GET" &&
      /\/playlists\/[^/]+\/tracks$/u.test(pathText.split("?", 1)[0]) &&
      !response?.data?.length
    ) {
      const error = musicKitError(404, undefined, [
        {
          status: "404",
          code: "40403",
          title: "Resource Not Found",
          detail: "No related resources found for tracks",
        },
      ]);
      request.error = error.message;
      request.status = 404;
      throw error;
    }
    request.completedAt = Date.now();
    request.response = clone(response);
    // MusicKit v3 `api.music` resolves to an envelope around the JSON body.
    return {
      request: { path: pathText },
      response: { ok: true, status: response === undefined ? 204 : 200 },
      data: clone(response),
    };
  };

  // MusicKit rebuilds its API object, and the user token in its headers, on
  // every authorization change; a caller holding the old one sends that token.
  let apiGeneration = 0;
  const createApi = (generation) => {
    const music = async (path, query, options) => {
      const pathText = String(path);
      if (
        generation !== apiGeneration &&
        pathText.split("?", 1)[0].startsWith("/v1/me")
      ) {
        state.requests.push({
          path: pathText,
          method: String(options?.method ?? "GET").toUpperCase(),
          query: query ? clone(query) : undefined,
          staleApi: true,
          status: 403,
          error: "403",
          startedAt: Date.now(),
        });
        const error = new Error("403");
        error.errorCode = "ACCESS_DENIED";
        error.reason = "ACCESS_DENIED";
        error.status = 403;
        error.data = { status: 403 };
        throw error;
      }
      return musicRequest(path, query, options);
    };
    return { music, v3: { music } };
  };
  const resetApi = () => {
    apiGeneration += 1;
    instance.api = createApi(apiGeneration);
    state.transitions.push({ type: "apiReset", generation: apiGeneration });
  };

  const assertSelectable = (index) => {
    if (!Number.isInteger(index) || index < 0 || index >= state.queue.length) {
      throw new Error(`Fixture queue index unavailable: ${index}`);
    }
  };
  const recordMove = (type, index = state.queueIndex, extra = {}) => {
    state.transitions.push({
      type,
      index,
      id: state.queue[index]?.id ?? null,
      total: state.queue.length,
      ...extra,
    });
  };
  // Live _handlePlaybackError logs each error before it rethrows or drops it.
  const logPlaybackError = (error) => {
    state.logHandler?.({
      namespace: "mk",
      level: "error",
      message: "mediaPlaybackError",
      args: [error],
    });
  };
  // The reject controls, taken by the next start: [reason, message].
  const refusalFor = (reason, message) => [
    reason,
    state.rejectWithoutText ? reason : message,
  ];
  // Waits while a stopped player prepares the song it is about to start.
  const prepareStart = () =>
    state.prepareDelayMs > 0
      ? new Promise((resolve) => setTimeout(resolve, state.prepareDelayMs))
      : undefined;
  const takeRefusal = () => {
    // `rejectPlayTimes` rejects only the next N starts, as a song MusicKit
    // queued but could not start.
    if (state.rejectPlayTimes > 0) {
      state.rejectPlayTimes -= 1;
      return refusalFor(
        state.rejectPlayTimesReason,
        "Fixture play rejected once",
      );
    }
    if (!state.rejectPlay) return undefined;
    return refusalFor(
      state.rejectPlay === true ? DEFAULT_REJECT_REASON : state.rejectPlay,
      "Fixture play rejected",
    );
  };
  // A start that fails (header, Failed starts). Only a start the player makes on
  // its own publishes mediaPlaybackError.
  const failStart = (item, reason, userInitiated, message) => {
    const error = musicKitFailure(reason, message);
    // Live destroys the player, which keeps the item and state it had. A listed
    // reason on the player's own start throws before the destroy.
    state.playerDestroyed = userInitiated || !RETHROWN_REASONS.has(reason);
    if (!userInitiated) {
      state.transitions.push({
        type: "playbackError",
        reason,
        id: item.id ?? null,
      });
      logPlaybackError(error);
      // MusicKit's own subscriber throws first for the listed reasons, so the
      // app's listener never runs. For the rest the player stops and the item
      // stays loading.
      if (!RETHROWN_REASONS.has(reason)) {
        emit(events.mediaPlaybackError, error);
        // A listener may already have started another song on a new player.
        if (state.playerDestroyed) stopPlayer();
        return;
      }
    }
    setItemState(
      item,
      reason === "CONTENT_UNAVAILABLE"
        ? ITEM_UNAVAILABLE
        : reason === "CONTENT_RESTRICTED"
          ? ITEM_RESTRICTED
          : ITEM_ERROR,
    );
    throw error;
  };
  // A new player replaces a destroyed one, which is stopped first.
  const replaceDestroyedPlayer = () => {
    if (!state.playerDestroyed) return;
    state.playerDestroyed = false;
    stopPlayer();
  };
  // Live startMediaItemPlayback for the queue item at `index`.
  const startItem = (index, userInitiated = true) => {
    queueRecord.position = index;
    const item = currentItem();
    if (!item) return;
    replaceDestroyedPlayer();
    state.playerUsed = true;
    const startTime = state.playOptions.get(item.id) ?? 0;
    state.playOptions.delete(item.id);
    setItemState(item, ITEM_LOADING);
    const reason = state.failingStarts[item.id];
    if (reason) {
      state.transitions.push({ type: "startFailed", reason, id: item.id });
      failStart(
        item,
        reason,
        userInitiated,
        `Fixture start failed (${reason})`,
      );
      return;
    }
    setPlaybackState(LOADING);
    setPlayerItem(item);
    setPlaybackState(PLAYING);
    emit(events.playbackTimeDidChange, {
      currentPlaybackTime: startTime,
      currentPlaybackDuration: playbackDurationNow(),
    });
  };
  // A start nobody awaits, so its rejection reaches no caller.
  const startUnattended = (run) => {
    try {
      run();
    } catch (error) {
      if (!error.reason) throw error;
    }
  };
  const selectIndex = (index, transitionType = "selectIndex") => {
    assertSelectable(index);
    recordMove(transitionType, index);
    startItem(index);
    return index;
  };
  // Live PlaybackController.changeToMediaAtIndex stops before the new item.
  const changeToIndex = (index) => {
    assertSelectable(index);
    stopPlayer();
    startItem(index);
  };
  // Live PlaybackController.play: resume the player's item, else start the queue.
  const resumePlayback = () => {
    if (state.playerItem) setPlaybackState(PLAYING);
    else if (state.queue.length) {
      changeToIndex(Math.max(0, queueRecord.position));
    }
  };
  // A caller's start of the item at `index` that the reject controls fail.
  const startAndFail = (index, reason, message) => {
    queueRecord.position = index;
    replaceDestroyedPlayer();
    state.playerUsed = true;
    const item = currentItem();
    setItemState(item, ITEM_LOADING);
    failStart(item, reason, true, message);
  };
  // A play() refused by the reject controls. With nothing in the player it is a
  // failed start, as live's is.
  const rejectStart = (reason, message) => {
    const index = Math.max(0, queueRecord.position);
    if (state.playerItem || !state.queue[index]) {
      throw musicKitFailure(reason, message);
    }
    stopPlayer();
    startAndFail(index, reason, message);
  };
  // Live nextPlayableItemIndex and previousPlayableItemIndex; -1 for none.
  const nextIndex = () => {
    if (state.queueIndex + 1 < state.queue.length) return state.queueIndex + 1;
    return repeatModeOf() === PlayerRepeatMode.all && state.queue.length
      ? 0
      : -1;
  };
  const previousIndex = () => {
    if (state.queueIndex > 0) return state.queueIndex - 1;
    return repeatModeOf() === PlayerRepeatMode.all
      ? state.queue.length - 1
      : -1;
  };
  // Repeat One (Next, Previous) and Previous on the first song: stop, then play.
  const afterReplayDelay = (run) => {
    if (state.replayDelayMs <= 0) return run();
    return new Promise((resolve) =>
      setTimeout(() => resolve(run()), state.replayDelayMs),
    );
  };
  const restartCurrent = (type) => {
    recordMove(type);
    stopPlayer();
    return afterReplayDelay(resumePlayback);
  };
  // Live PlaybackController._next and _previous.
  const skipNext = () => {
    if (!state.queue.length) return;
    if (repeatModeOf() === PlayerRepeatMode.one && currentItem()) {
      return restartCurrent("restartRepeatOne");
    }
    const next = nextIndex();
    if (next < 0) {
      recordMove("next", state.queueIndex, { ended: true });
      stopPlayer();
      setPlaybackState(COMPLETED);
      return;
    }
    selectIndex(next, "next");
  };
  const skipPrevious = () => {
    if (!state.queue.length) return;
    if (repeatModeOf() === PlayerRepeatMode.one && currentItem()) {
      return restartCurrent("restartRepeatOne");
    }
    const previous = previousIndex();
    if (previous >= 0) selectIndex(previous, "previous");
    else if (state.playerItem) return restartCurrent("restartFirst");
  };
  // The media element's "ended": the item is cleared and the state is ended.
  const endPlayback = () => {
    state.playerUsed = true;
    setPlayerItem(undefined);
    setPlaybackState(ENDED);
  };
  // The player then starts the next song on its own. Repeat One stops first.
  const finishTo = (index, transitionType) => {
    recordMove(transitionType, index);
    endPlayback();
    if (transitionType !== "finishRepeatOne") {
      startUnattended(() => startItem(index, false));
      return;
    }
    stopPlayer();
    afterReplayDelay(() => startUnattended(() => startItem(index, false)));
  };

  // Station queues (header). A station is found by ID or URL.
  const stationFor = (options) => {
    const key = String(options.station?.id ?? options.station ?? options.url);
    const known = [
      songStation,
      artistStation,
      liveStation,
      broadcastStation,
      ...Object.values(DISCOVERY_STATIONS).flat(),
      ...SEARCH_STATIONS,
      ...ARTWORK_STATIONS,
    ].find((entry) => entry.id === key || entry.attributes.url === key);
    return known ?? stationResource(key.split("/").pop(), "Fixture Station");
  };
  const stationItem = (station) =>
    withItemArtwork(
      {
        ...clone(station),
        type: "radioStation",
        attributes: {
          ...station.attributes,
          playParams: station.attributes.playParams ?? {
            id: station.id,
            kind: "radioStation",
            format: "tracks",
          },
        },
      },
      station.id,
    );
  // Live loadStationNextTracks for a tracks station.
  const loadStationSongs = (stationId, count) => {
    const ids = stationSongs
      .slice(state.stationSupply, state.stationSupply + count)
      .map((item) => item.id);
    state.stationSupply += ids.length;
    recordAutoplayRequest(
      "POST",
      `/v1/me/stations/next-tracks/${stationId}`,
      200,
    );
    return ids.map(mediaItem);
  };
  // Live ContinuousPlaybackController.queueNextTracks: one more song when a
  // tracks station has none after the position.
  const queueStationTrack = () => {
    if (
      !state.isStation ||
      state.stationLive ||
      state.stationSupply === 0 ||
      state.stationSupply >= STATION_TOTAL ||
      state.queueIndex + 1 < state.queue.length
    ) {
      return;
    }
    const added = loadStationSongs(state.stationId, 1);
    state.queue.push(...added);
    state.unshuffledIds.push(...added.map((item) => item.id));
    emit(events.queueItemsDidChange, [...state.queue]);
  };
  // Live setQueue publishes the new items while the old station is still set,
  // so that station is asked first; its songs then land in the new queue.
  const restartAutoplay = () => {
    let old;
    guardAutoplay("oldStation", () => {
      const need = autoplayNeed();
      if (need) old = requestAutoplayTracks(need);
    });
    stopAutoplayStation();
    if (old) appendAutoplayTracks(old);
    // Not guarded: live setQueue rejects when the new station's songs fail.
    openAutoplayStation();
  };

  // Native queue edits are on by default; nativeQueueEdit: false or
  // hideQueueSplice gives the base record, so both tiers run on this fixture.
  const queueEditDelay = async () => {
    if (state.queueEditDelayMs > 0) {
      await new Promise((resolve) =>
        setTimeout(resolve, state.queueEditDelayMs),
      );
    }
  };
  // Mirrors MusicKit v3 `Queue.splice(start, deleteCount, mediaItems)`,
  // which is synchronous and returns the removed MediaItems. Like the live
  // spliceQueueItems, it leaves the queue index alone and does not refuse to
  // remove the playing item; the app decides what plays next. A configured
  // delay makes it async so a provider change can land mid-edit.
  const spliceNative = (start, deleteCount, items) => {
    if (
      !Number.isInteger(start) ||
      start < 0 ||
      start > state.queue.length ||
      !Number.isInteger(deleteCount) ||
      deleteCount < 0
    ) {
      throw new Error(`Fixture queue splice unavailable: ${start}`);
    }
    const removed = state.queue.splice(start, deleteCount, ...items);
    // Live drops every copy of a removed ID from the add-order list, then
    // inserts the added IDs at `start`.
    if (removed.length > 0) {
      const gone = new Set(removed.map((item) => item.id));
      state.unshuffledIds = state.unshuffledIds.filter((id) => !gone.has(id));
    }
    if (items.length > 0) {
      state.unshuffledIds.splice(start, 0, ...items.map((item) => item.id));
    }
    if (removed.length > 0) {
      state.transitions.push({
        type: "nativeRemove",
        index: start,
        ids: removed.map((item) => item.id),
      });
    }
    if (items.length > 0) {
      state.transitions.push({
        type: "nativeSplice",
        index: start,
        ids: items.map((item) => item.id),
      });
    }
    syncProviderQueue(true, false);
    topUpAutoplay();
    return removed;
  };
  const nativeQueue = Object.create(queueRecord);
  Object.assign(nativeQueue, {
    splice(start, deleteCount, items = []) {
      if (state.queueEditDelayMs > 0) {
        return queueEditDelay().then(() =>
          spliceNative(start, deleteCount, items),
        );
      }
      return spliceNative(start, deleteCount, items);
    },
  });

  // Mirrors MusicKit's item loader: any unresolved ID rejects the whole call
  // with NOT_FOUND, and unplayable items are dropped without an error. A repeated
  // ID keeps one copy, at its last copy's position (live keys a Map by ID).
  // Returns the loaded count, the playable IDs and those the restriction keeps.
  const loadQueueItems = (type, itemIds, options) => {
    const lookedUp = !(
      state.detailsSkipLookup && Array.isArray(options?.items)
    );
    // MusicKit's own lookup can be refused too (configure({ failPaths })).
    if (lookedUp && itemIds.length > 0) {
      const failure = takeFailure(
        "GET",
        `/v1/catalog/us/songs?ids=${itemIds.join(",")}`,
      );
      if (failure) throw failure;
    }
    const missing = lookedUp
      ? itemIds.filter((id) => state.unresolvedIds.includes(id))
      : [];
    if (missing.length) {
      state.transitions.push({ type: `${type}Unresolved`, ids: missing });
      const error = new Error(
        `One or more items could not be resolved: ${missing.join(", ")}`,
      );
      error.errorCode = "NOT_FOUND";
      error.reason = "NOT_FOUND";
      error.data = missing.map((id) => ({ id, kind: "song" }));
      throw error;
    }
    const last = new Map(itemIds.map((id, index) => [id, index]));
    const unique = itemIds.filter((id, index) => last.get(id) === index);
    const playable = unique.filter((id) => !state.unplayableIds.includes(id));
    // Live MusicKit drops explicit songs silently while its restriction is on.
    return {
      loaded: unique.length,
      playable,
      kept: restrictionValue()
        ? playable.filter((id) => !isExplicitId(id))
        : playable,
    };
  };
  // Live Queue removes restricted items from the end, one event each.
  const publishRestrictedRemovals = (playable, kept) => {
    const keptIds = new Set(kept);
    const partial = playable.map(mediaItem);
    for (let index = partial.length - 1; index >= 0; index -= 1) {
      if (keptIds.has(partial[index].id)) continue;
      partial.splice(index, 1);
      emit(events.queueItemsDidChange, [...partial]);
    }
  };

  instance = {
    developerToken: "fixture-developer-token",
    // The songs controller's flag, which live clears only after a success.
    playbackControllers: {
      serial: {
        get loadingAutoplayTracks() {
          return state.autoplayLoading;
        },
        set loadingAutoplayTracks(value) {
          state.autoplayLoading = value === true;
        },
      },
    },
    musicUserToken: "fixture-music-user-token",
    isAuthorized: true,
    storefrontId: "us",
    storefrontCountryCode: "us",
    // Live instance.bitrate: 64 or 256 (header comment). Setting it emits only
    // on a change.
    get bitrate() {
      return state.bitrate;
    },
    set bitrate(value) {
      setBitrate(value);
    },
    // Live hasMusicSubscription: a Promise that resolves after subscriptionDelayMs.
    async hasMusicSubscription() {
      if (state.subscriptionDelayMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, state.subscriptionDelayMs),
        );
      }
      // Live me(): a 401 or 403 clears the sign-in and publishes nothing.
      const status = state.rejectMeStatus;
      if (this.isAuthorized && status) {
        if (status === 401 || status === 403) {
          this.isAuthorized = false;
          state.transitions.push({ type: "authorizationCleared", status });
        }
        throw new Error("Account error.");
      }
      return hasSubscription();
    },
    // Live Capabilities getters (header, Station queues).
    get capabilities() {
      const station = state.isStation;
      const live = isLivePlayback();
      const settable = !station && currentItem()?.isAutoplay !== true;
      return {
        canAutoplay: !station,
        canEditPlaybackQueue: !station,
        canPause: !live,
        canSeek: !live,
        canSetRepeatMode: settable,
        canSetShuffleMode: settable,
        canSetVolume: true,
        canSkipToMediaItem: !station,
        canSkipToNextItem: !live,
        canSkipToPreviousItem: !live,
      };
    },
    // Live preview-only mode is the no-subscription mode (header comment).
    get previewOnly() {
      return !state.subscription;
    },
    // The live storekit deeplink for subscribe, with no extra parameters.
    get subscribeURL() {
      return "https://finance-app.itunes.apple.com/deeplink?p=subscribe";
    },
    // Live restrictedEnabled: the setter applies its value and then latches
    // Apple's report out until a fresh page load or reset() (header comment).
    get restrictedEnabled() {
      state.restrictedEnabledReads += 1;
      return restrictionValue();
    },
    set restrictedEnabled(value) {
      applyRestriction(value === true, true);
      state.restrictionLatched = true;
    },
    // Removing this property simulates a runtime without autoplay support.
    get autoplayEnabled() {
      return readAutoplayEnabled();
    },
    set autoplayEnabled(value) {
      setAutoplayEnabled(value);
    },
    // Live Capabilities: Shuffle and Repeat are not settable while the current
    // song is an autoplay song (header comment).
    get canSetShuffleMode() {
      return instance.capabilities.canSetShuffleMode;
    },
    get canSetRepeatMode() {
      return instance.capabilities.canSetRepeatMode;
    },
    playbackState: STOPPED,
    // Live v3 keeps these on the instance; there is no `player` object.
    // `shuffle` is write-only in live v3: it is an alias for shuffleMode.
    set shuffle(value) {
      instance.shuffleMode =
        value === true ? PlayerShuffleMode.songs : PlayerShuffleMode.off;
    },
    // MusicKit v3 reads shuffle through `shuffleMode` (0 off, 1 songs).
    get shuffleMode() {
      return shuffleModeOf();
    },
    set shuffleMode(value) {
      // Live BaseShuffler ignores the write on a station: no change, no event.
      if (
        state.isStation ||
        value === state.shuffleMode ||
        (value !== PlayerShuffleMode.off && value !== PlayerShuffleMode.songs)
      ) {
        return;
      }
      const playingId = currentItem()?.id;
      const oldPosition = queueRecord.position;
      state.shuffleMode = value;
      // Live shuffleQueue returns early with 0 or 1 user songs, so nothing is
      // spliced and only the mode event fires.
      const reorders =
        value !== PlayerShuffleMode.songs ||
        queueRecord.userAddedItems.length > 1;
      if (!reorders) {
        state.transitions.push({
          type: "shuffleMode",
          mode: value,
          index: queueRecord.position,
          id: currentItem()?.id ?? null,
        });
        emit(events.shuffleModeDidChange, value);
        return;
      }
      if (value === PlayerShuffleMode.songs) shuffleQueue();
      else unshuffleQueue();
      // Live quirk, on purpose (docs/TESTING.md "Shuffle model"): live sets the
      // position to queue.indexForItem(nowPlayingItem.id), which is the FIRST
      // copy of a repeated song, so the playing copy can change here.
      // The position moves to the playing song before any event fires.
      if (playingId !== undefined) {
        const index = state.queue.findIndex((item) => item.id === playingId);
        if (index > -1) state.queueIndex = index;
      }
      state.transitions.push({
        type: "shuffleMode",
        mode: value,
        index: queueRecord.position,
        id: currentItem()?.id ?? null,
      });
      emit(events.queueItemsDidChange, [...state.queue]);
      if (queueRecord.position !== oldPosition) {
        emit(events.queuePositionDidChange, {
          oldPosition,
          position: queueRecord.position,
        });
      }
      emit(events.shuffleModeDidChange, value);
    },
    get repeatMode() {
      return repeatModeOf();
    },
    // Only the live values 0, 1 and 2 are accepted. A change emits the new mode.
    // On a station the write is ignored (live BaseRepeatable), with no event.
    set repeatMode(value) {
      if (
        state.isStation ||
        !REPEAT_MODES.includes(value) ||
        value === state.repeatMode
      ) {
        return;
      }
      state.repeatMode = value;
      emit(events.repeatModeDidChange, value);
      // Live onRepeatModeChange: none tops up, one and all drop upcoming autoplay.
      if (value === PlayerRepeatMode.none) topUpAutoplay();
      else removeUpcomingAutoplay();
    },
    get nowPlayingItemIndex() {
      return state.queue.length ? state.queueIndex : -1;
    },
    async changeToMediaItem(descriptor) {
      const id = typeof descriptor === "string" ? descriptor : descriptor?.id;
      const index = state.queue.findIndex((item) => item.id === id);
      return instance.changeToMediaAtIndex(index);
    },
    api: createApi(0),
    get queueItems() {
      return state.queue;
    },
    get queue() {
      // Live always has instance.queue, and Arlet reads the autoplay flags
      // from it (hasAutoplayStation, autoplayItems). Without nativeQueueEdit
      // it is the base record, which has no splice, so the app rebuilds.
      // Test-only: hideQueueSplice does the same with the flags present.
      if (!state.nativeQueueEdit || state.hideQueueSplice) return queueRecord;
      return nativeQueue;
    },
    get currentPlaybackQueueItemIndex() {
      return state.queue.length ? state.queueIndex : -1;
    },
    get currentPlaybackQueueItem() {
      return currentItem();
    },
    get nowPlayingItem() {
      return state.playerItem;
    },
    get volume() {
      return state.volume;
    },
    // The event carries no level, so readers take it from instance.volume.
    set volume(value) {
      if (applyVolume(value)) {
        emit(events.playbackVolumeDidChange, { type: "volumechange" });
      }
    },
    addEventListener(name, callback) {
      const callbacks = state.listeners.get(name) ?? new Set();
      callbacks.add(callback);
      state.listeners.set(name, callbacks);
    },
    removeEventListener(name, callback) {
      if (callback) state.listeners.get(name)?.delete(callback);
      else state.listeners.delete(name);
    },
    async authorize() {
      // MusicKit returns the stale token with no popup while it looks valid.
      if (this.isAuthorized) {
        state.transitions.push({ type: "authorize", popup: false });
        return this.musicUserToken;
      }
      state.authorizeAttempts += 1;
      // Live finds a closed sign-in window by polling; closeSignInWindow() is
      // the close.
      if (
        state.authorizeUntilClosed === "always" ||
        (state.authorizeUntilClosed === "first" &&
          state.authorizeAttempts === 1)
      ) {
        state.transitions.push({ type: "authorize", popup: true, hung: true });
        const generation = state.generation;
        await new Promise((resolve) => state.windowReleases.push(resolve));
        // Released by reset(): the new state must not be signed out.
        if (generation === state.generation) signOut();
        throw musicKitFailure("AUTHORIZATION_ERROR", "Unauthorized");
      }
      const held = state.hangAuthorize;
      if (held) {
        state.transitions.push({ type: "authorize", popup: true, hung: true });
        await new Promise((resolve) => state.authorizeReleases.push(resolve));
      }
      if (state.rejectAuthorize) {
        state.transitions.push({
          type: "authorize",
          popup: true,
          rejected: true,
        });
        if (state.configureOptions?.suppressErrorDialog !== true) {
          const dialog = document.createElement("div");
          dialog.id = "musickit-dialog";
          document.body.append(dialog);
        }
        signOut();
        throw musicKitFailure("AUTHORIZATION_ERROR", "Unauthorized");
      }
      // A held call already recorded its popup when it started.
      if (!held) state.transitions.push({ type: "authorize", popup: true });
      state.rejectMeStatus = 0;
      // Live stops playback before any authorization status change.
      stopPlayer();
      this.isAuthorized = true;
      resetApi();
      // Sign-in assigns Apple's report through MusicKit's internal setter, which
      // a latch ignores (header comment).
      if (!state.restrictionLatched) applyRestriction(state.restricted);
      return this.musicUserToken;
    },
    async unauthorize() {
      // Live waits for the web player logout before anything changes.
      if (state.unauthorizeDelayMs > 0) {
        const generation = state.generation;
        await new Promise((resolve) =>
          setTimeout(resolve, state.unauthorizeDelayMs),
        );
        // reset() ran meanwhile: the new state must not be signed out.
        if (generation !== state.generation) return;
      }
      state.transitions.push({ type: "unauthorize" });
      signOut();
    },
    async setQueue(options) {
      state.setQueueStarts += 1;
      if (state.setQueueDelayMs > 0) {
        await new Promise((resolve) =>
          setTimeout(resolve, state.setQueueDelayMs),
        );
      }
      if (state.holdSetQueue) {
        await new Promise((resolve) => state.setQueueReleases.push(resolve));
      }
      if (state.rejectSetQueue) {
        state.transitions.push({ type: "setQueueRejected" });
        const error = new Error("Fixture queue setup failed");
        error.errorCode = "UNKNOWN_ERROR";
        error.reason = "UNKNOWN_ERROR";
        throw error;
      }
      const station = isStationOptions(options)
        ? stationFor(options)
        : undefined;
      const stationLive = station?.attributes.isLive === true;
      if (state.rejectSetQueueAfterStop) {
        state.transitions.push({ type: "setQueueRejected" });
        stopPlayer();
        state.isStation = false;
        state.stationLive = false;
        state.autoplayStationId = null;
        replaceQueue([], -1);
        syncProviderQueue(true, false);
        throw musicKitFailure(
          "CONTENT_UNAVAILABLE",
          "No playable items for queue",
        );
      }
      const queued = station
        ? undefined
        : loadQueueItems("setQueue", idsFromOptions(options), options);
      // Live replaceQueue stops the old song before the new queue exists. A
      // station takes over from the songs controller, which drops Autoplay.
      if (station) state.autoplayStationId = null;
      stopPlayer();
      let items;
      if (station) {
        state.stationSupply = 0;
        state.stationId = station.id;
        items = stationLive
          ? [stationItem(station)]
          : loadStationSongs(station.id, STATION_FIRST);
      }
      const playable = queued?.playable ?? items.map((item) => item.id);
      const kept = queued?.kept ?? playable;
      // Live Queue sets a position only for a startWith (index or item ID).
      const startWith = options?.startWith;
      let startIndex =
        typeof startWith === "string"
          ? playable.indexOf(playlistSourceId(startWith))
          : Number.isInteger(startWith) &&
              startWith >= 0 &&
              startWith < playable.length
            ? startWith
            : -1;
      const publishPosition = (oldPosition, position) => {
        if (position !== oldPosition) {
          emit(events.queuePositionDidChange, { oldPosition, position });
        }
      };
      publishPosition(-1, startIndex);
      const record = (ids) => {
        state.transitions.push({
          type: "setQueue",
          ids: [...ids],
          index: state.queueIndex,
          options: clone(options),
          shape: Object.keys(options ?? {}),
          shuffle: shuffleModeOf() === PlayerShuffleMode.songs,
        });
      };
      if (kept.length < playable.length) {
        publishRestrictedRemovals(playable, kept);
        if (!kept.length) {
          // The queue is never assigned, so the old one stays. MusicKit's own
          // subscriber throws first, so the app gets no mediaPlaybackError.
          record([]);
          state.transitions.push({
            type: "playbackError",
            reason: "CONTENT_RESTRICTED",
            id: null,
          });
          throw musicKitFailure("CONTENT_RESTRICTED", "Content restricted");
        }
        if (startIndex >= 0) {
          const moved = Math.max(0, kept.indexOf(playable[startIndex]));
          publishPosition(startIndex, moved);
          startIndex = moved;
        }
      }
      state.isStation = station !== undefined;
      state.stationLive = stationLive;
      replaceQueue(items ?? kept.map(mediaItem), startIndex);
      record(station ? state.queue.map((item) => item.id) : kept);
      syncProviderQueue(true, false);
      if (queued && !queued.loaded) {
        throw musicKitFailure(
          "CONTENT_UNAVAILABLE",
          "No playable items for queue",
        );
      }
      // Live startTime goes to the song after the position (the first one with
      // no position), not to the startWith song.
      if (typeof options?.startTime === "number") {
        const next = state.queue[nextIndex()];
        if (next) state.playOptions.set(next.id, options.startTime);
      }
      // Live setQueue awaits the station requests before it resolves.
      if (!station) {
        if (state.autoplayEnabled && state.autoplayStationDelayMs > 0) {
          await new Promise((resolve) =>
            setTimeout(resolve, state.autoplayStationDelayMs),
          );
        }
        restartAutoplay();
      }
      return queueRecord;
    },
    async changeToMediaAtIndex(index) {
      if (isLivePlayback()) {
        return ignoredOnLiveStation(
          "changeToMediaItem",
          "changeToMediaItem is not supported for this type of playback",
        );
      }
      assertSelectable(index);
      state.transitions.push({ type: "selectStop", index });
      stopPlayer();
      await prepareStart();
      // The reject controls fail a selection's start too. Live has no catch
      // here, so every reason rejects, and nothing is debounced.
      const refusal = takeRefusal();
      try {
        if (!refusal) return selectIndex(index);
        state.transitions.push({ type: "playRejected", reason: refusal[0] });
        startAndFail(index, ...refusal);
      } catch (error) {
        await new Promise((resolve) => setTimeout(resolve, START_REQUEST_MS));
        throw error;
      }
      return undefined;
    },
    async play() {
      if (debounced("play")) return undefined;
      const refusal = takeRefusal();
      try {
        if (refusal) {
          state.transitions.push({ type: "playRejected", reason: refusal[0] });
          rejectStart(...refusal);
        } else {
          if (!state.playerItem) await prepareStart();
          resumePlayback();
          state.transitions.push({
            type: "play",
            index: state.queue.length ? state.queueIndex : -1,
            id: currentItem()?.id ?? null,
          });
        }
      } catch (error) {
        await new Promise((resolve) => setTimeout(resolve, START_REQUEST_MS));
        rethrowListed(error);
      }
      return undefined;
    },
    async pause() {
      if (debounced("pause")) return;
      if (isLivePlayback()) {
        ignoredOnLiveStation(
          "pause",
          "pause is not supported for this type of playback",
        );
      } else if (instance.playbackState !== PLAYING) {
        // Live pause() does nothing unless something is playing.
        state.transitions.push({ type: "pauseIgnored" });
      } else {
        state.transitions.push({ type: "pause" });
        setPlaybackState(PAUSED);
      }
    },
    async stop() {
      state.transitions.push({ type: "stop" });
      stopPlayer();
    },
    async skipToNextItem() {
      if (isLivePlayback()) {
        ignoredOnLiveStation(
          "skipToNextItem",
          "Method skipToNextItem is not supported for this type of playback",
        );
        return undefined;
      }
      try {
        if (state.rejectSkip) {
          const reason =
            state.rejectSkip === true
              ? DEFAULT_REJECT_REASON
              : state.rejectSkip;
          state.transitions.push({ type: "skipRejected", reason });
          // Live moves to the next song and then fails to start it.
          const next = nextIndex();
          if (next < 0) {
            throw musicKitFailure(reason, "Fixture skip rejected");
          }
          startAndFail(next, reason, "Fixture skip rejected");
        } else {
          await skipNext();
        }
      } catch (error) {
        rethrowListed(error);
      }
      return state.queueIndex;
    },
    async skipToPreviousItem() {
      if (isLivePlayback()) {
        ignoredOnLiveStation(
          "skipToPreviousItem",
          "skipToPreviousItem is not supported for this type of playback",
        );
        return undefined;
      }
      try {
        await skipPrevious();
      } catch (error) {
        rethrowListed(error);
      }
      return state.queueIndex;
    },
    // Live AsyncDebounce(250): a newer call settles a waiting one, which then
    // never seeks.
    async seekToTime(time) {
      state.transitions.push({ type: "seekToTime", seconds: time });
      if (isLivePlayback()) {
        ignoredOnLiveStation("seekToTime", "Seek is not supported on live");
        return;
      }
      state.pendingSeek?.(false);
      const due = await new Promise((resolve) => {
        const timer = setTimeout(() => state.pendingSeek?.(true), DEBOUNCE_MS);
        state.pendingSeek = (go) => {
          clearTimeout(timer);
          state.pendingSeek = undefined;
          resolve(go);
        };
      });
      if (!due) return;
      if (state.holdSeek) {
        await new Promise((resolve) => state.seekReleases.push(resolve));
      }
      emit(events.playbackTimeDidChange, {
        currentPlaybackTime: time,
        currentPlaybackDuration: playbackDurationNow(),
      });
    },
    async playNext(options) {
      const { kept: itemIds } = loadQueueItems(
        "playNext",
        idsFromOptions(options),
        options,
      );
      if (state.isStation) {
        throw stationRejected(
          "playNext",
          "Prepending to the Queue is not supported for this type of playback",
        );
      }
      const start = Math.min(state.queue.length, state.queueIndex + 1);
      const added = itemIds.map(mediaItem);
      state.queue.splice(start, 0, ...added);
      state.unshuffledIds.splice(start, 0, ...added.map((item) => item.id));
      state.transitions.push({
        type: "playNext",
        ids: [...itemIds],
        index: start,
        ...(window.__ARLET_E2E_CAPTURE_CONTEXT_PLAY_NEXT__ === true
          ? { options: options === undefined ? undefined : clone(options) }
          : {}),
      });
      syncProviderQueue(true, false);
    },
    async playLater(options) {
      const { kept: itemIds } = loadQueueItems(
        "playLater",
        idsFromOptions(options),
        options,
      );
      if (state.isStation) {
        throw stationRejected(
          "playLater",
          "Appending to the Queue is not supported for this type of playback",
        );
      }
      if (state.rejectPlayLater > 0) {
        state.rejectPlayLater -= 1;
        state.transitions.push({
          type: "playLaterRejected",
          ids: [...itemIds],
        });
        throw new Error("Fixture playLater rejected");
      }
      // Live appendToQueue splices at appendTargetIndex, before autoplay songs.
      // Add order only tracks user songs, so the IDs go on the end of it.
      const start = queueRecord.appendTargetIndex;
      const added = itemIds.map(mediaItem);
      state.queue.splice(start, 0, ...added);
      state.unshuffledIds.push(...added.map((item) => item.id));
      state.transitions.push({
        type: "playLater",
        ids: [...itemIds],
        shape: Object.keys(options ?? {}),
      });
      syncProviderQueue(true, false);
    },
    // Live Queue.clear empties the queue. A station rejects it instead.
    async clearQueue() {
      if (state.isStation) {
        throw stationRejected(
          "clearQueue",
          "Clearing the Queue is not supported for this type of playback",
        );
      }
      // Live Queue.clear resets the position and leaves the player alone.
      const oldPosition = queueRecord.position;
      state.queue = [];
      state.unshuffledIds = [];
      state.queueIndex = -1;
      state.transitions.push({ type: "clearQueue" });
      syncProviderQueue(true, false);
      if (oldPosition >= 0) {
        emit(events.queuePositionDidChange, { oldPosition, position: -1 });
      }
      return queueRecord;
    },
  };

  // Live storekit._reset behind unauthorize() and a failed sign-in. Playback
  // stops on authorizationStatusWillChange, before the sign-in goes.
  const signOut = () => {
    stopPlayer();
    instance.isAuthorized = false;
    // Sign-out clears the in-memory value and itre; the latch stays.
    state.restrictedValue = undefined;
    writeStoredItre(undefined);
    resetApi();
    emit(events.authorizationStatusDidChange, {});
  };

  // Live publishes the TimedMetadata object itself, with the artist in
  // `performer`. The last values are kept in snapshot.
  const emitLiveMetadata = (name, metadata) => {
    // Live publishes nothing when the song's metadata ends.
    if (metadata === null || metadata === undefined) {
      state.liveMetadata = null;
      state.transitions.push({ type: "liveMetadata", event: name });
      emit(name, NO_VALUE);
      return true;
    }
    if (typeof metadata.title !== "string") {
      throw new Error("Fixture live metadata needs a string title");
    }
    const fields = {
      title: metadata.title,
      ...(metadata.artist === undefined
        ? {}
        : { artist: String(metadata.artist) }),
    };
    state.liveMetadata = { event: name, ...clone(fields) };
    state.transitions.push({ type: "liveMetadata", event: name, ...fields });
    emit(name, {
      title: fields.title,
      performer: fields.artist,
      album: metadata.album,
      links: [],
    });
    return true;
  };

  const fixture = {
    seed: fixtureSeed,
    /** Lets the oldest held authorize() calls finish; count defaults to all. */
    releaseAuthorize(count = Infinity) {
      return releaseHeldAuthorize(count);
    },
    /** Lets every held playlist add POST finish; returns how many it released. */
    releasePlaylistAdd() {
      return releaseHeldPlaylistAdd();
    },
    /** Lets every held setQueue() call finish; returns how many it released. */
    releaseSetQueue() {
      return releaseHeldSetQueue();
    },
    /** Finishes the oldest held seekToTime() calls; returns how many. */
    releaseSeek(count = Infinity) {
      return releaseHeldSeeks(count);
    },
    /**
     * Closes the sign-in window held by authorizeUntilClosed. The calls reject
     * one poll later; returns how many were held.
     */
    closeSignInWindow() {
      const releases = state.windowReleases.splice(0);
      setTimeout(() => {
        for (const release of releases) release();
      }, SIGN_IN_POLL_MS);
      return releases.length;
    },
    configure(options = {}) {
      if (Object.prototype.hasOwnProperty.call(options, "delayPaths")) {
        state.delayPaths = [...(options.delayPaths ?? [])];
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectPaths")) {
        state.rejectPaths = [...(options.rejectPaths ?? [])];
      }
      if (Object.prototype.hasOwnProperty.call(options, "failPaths")) {
        state.failPaths = (options.failPaths ?? []).map((entry) => {
          const status = Number(entry?.status);
          if (!entry?.path || !Number.isInteger(status) || status < 400) {
            throw new Error(
              "Fixture failPaths needs a path and an error status",
            );
          }
          return {
            path: String(entry.path),
            status,
            times: Math.max(1, Math.floor(Number(entry.times ?? 1)) || 1),
            ...(entry.retryAfter === undefined
              ? {}
              : { retryAfter: Number(entry.retryAfter) }),
            ...(entry.method
              ? { method: String(entry.method).toUpperCase() }
              : {}),
          };
        });
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectPlayLater")) {
        state.rejectPlayLater = Math.max(
          0,
          Math.floor(Number(options.rejectPlayLater)) || 0,
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "failingStarts")) {
        state.failingStarts = Object.fromEntries(
          Object.entries(options.failingStarts ?? {}).map(([id, reason]) => [
            id,
            String(reason),
          ]),
        );
      }
      for (const key of [
        "failAutoplayTracks",
        "startDelayMs",
        "unauthorizeDelayMs",
      ]) {
        if (Object.prototype.hasOwnProperty.call(options, key)) {
          state[key] = Math.max(0, Number(options[key]) || 0);
        }
      }
      for (const key of [
        "broadcastStation",
        "failFavoriteReads",
        "hidePlaylistChanges",
        "manyPlaylists",
        "recentlyPlayedRecommendation",
        "unplayableAlbums",
      ]) {
        if (Object.prototype.hasOwnProperty.call(options, key)) {
          state[key] = options[key] === true;
        }
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "authorizeUntilClosed")
      ) {
        const value = options.authorizeUntilClosed;
        if (value !== false && value !== "first" && value !== "always") {
          throw new Error(
            `Fixture authorizeUntilClosed must be false, "first" or "always": ${value}`,
          );
        }
        state.authorizeUntilClosed = value;
        state.authorizeAttempts = 0;
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "genreStationPageSize")
      ) {
        state.genreStationPageSize = Math.max(
          0,
          Math.floor(Number(options.genreStationPageSize) || 0),
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "emptyTracks404")) {
        state.emptyTracks404 = options.emptyTracks404 === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "unratedIds")) {
        state.unratedIds = [...(options.unratedIds ?? [])].map(String);
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "failNextLibraryPage")
      ) {
        const value = options.failNextLibraryPage;
        state.failNextLibraryPage = value
          ? {
              path: String(value.path ?? value.endpoint ?? value),
              once: value.once !== false,
            }
          : null;
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "failNextPlaylistAdd")
      ) {
        const value = options.failNextPlaylistAdd;
        state.failNextPlaylistAdd = value
          ? {
              nth: Math.max(1, Math.floor(Number(value.nth ?? value)) || 1),
              once: value.once !== false,
            }
          : null;
        state.playlistAddAttempts = 0;
      }
      if (Object.prototype.hasOwnProperty.call(options, "holdPlaylistAdd")) {
        state.holdPlaylistAdd = options.holdPlaylistAdd === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "delayMs")) {
        state.delayMs = Math.max(0, Number(options.delayMs) || 0);
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "repeatPlaylistCursor")
      ) {
        state.repeatPlaylistCursor = options.repeatPlaylistCursor === true;
      }
      for (const key of ["unresolvedIds", "unplayableIds"]) {
        if (Object.prototype.hasOwnProperty.call(options, key)) {
          state[key] = [...(options[key] ?? [])].map(String);
        }
      }
      if (Object.prototype.hasOwnProperty.call(options, "playlistPrepended")) {
        state.playlistPrepended = options.playlistPrepended === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectPlayTimes")) {
        // A number, or { times, reason }.
        const value = options.rejectPlayTimes;
        state.rejectPlayTimes = Math.max(0, Number(value?.times ?? value) || 0);
        state.rejectPlayTimesReason = String(
          value?.reason ?? DEFAULT_REJECT_REASON,
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "detailsSkipLookup")) {
        state.detailsSkipLookup = options.detailsSkipLookup === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectPlay")) {
        // true, or the MKError reason.
        state.rejectPlay =
          typeof options.rejectPlay === "string"
            ? options.rejectPlay
            : options.rejectPlay === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectSetQueue")) {
        state.rejectSetQueue = options.rejectSetQueue === true;
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "rejectSetQueueAfterStop")
      ) {
        state.rejectSetQueueAfterStop =
          options.rejectSetQueueAfterStop === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectWithoutText")) {
        state.rejectWithoutText = options.rejectWithoutText === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "prepareDelayMs")) {
        state.prepareDelayMs = Math.max(0, Number(options.prepareDelayMs) || 0);
      }
      if (Object.prototype.hasOwnProperty.call(options, "replayDelayMs")) {
        state.replayDelayMs = Math.max(0, Number(options.replayDelayMs) || 0);
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "autoplayStationDelayMs")
      ) {
        state.autoplayStationDelayMs = Math.max(
          0,
          Number(options.autoplayStationDelayMs) || 0,
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectSkip")) {
        state.rejectSkip =
          typeof options.rejectSkip === "string"
            ? options.rejectSkip
            : options.rejectSkip === true;
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "longLabelDescription")
      ) {
        state.longLabelDescription = options.longLabelDescription === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "nativeQueueEdit")) {
        state.nativeQueueEdit = options.nativeQueueEdit === true;
      }
      if (
        Object.prototype.hasOwnProperty.call(
          options,
          "numericPlaylistCatalogIds",
        )
      ) {
        state.numericPlaylistCatalogIds =
          options.numericPlaylistCatalogIds === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "librarySize")) {
        state.librarySize = Math.max(
          0,
          Math.floor(Number(options.librarySize)) || 0,
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "libraryView")) {
        state.libraryView = options.libraryView === true;
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "tenThousandPlaylist")
      ) {
        state.tenThousandPlaylist = options.tenThousandPlaylist === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "albumCatalogTwin")) {
        state.albumCatalogTwin = options.albumCatalogTwin === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "ratings")) {
        // Replaces the whole map; keys are `${type}:${id}`, values 1 or -1.
        state.ratings = Object.fromEntries(
          Object.entries(options.ratings ?? {}).map(([key, value]) => [
            String(key),
            Number(value),
          ]),
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "favorites")) {
        // Replaces the store; keys are `${type}:${id}`, false means removed.
        state.favorites = {};
        state.unfavorited = [];
        for (const [key, on] of Object.entries(options.favorites ?? {})) {
          const [type, ...id] = String(key).split(":");
          setFavorite(favoriteKey(type, id.join(":")), on === true);
        }
      }
      if (Object.prototype.hasOwnProperty.call(options, "omitInFavorites")) {
        state.omitInFavorites = options.omitInFavorites === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "artworkTemplate")) {
        state.artworkTemplate = String(options.artworkTemplate ?? "");
      }
      if (Object.prototype.hasOwnProperty.call(options, "artworkGrid")) {
        state.artworkGrid = options.artworkGrid === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "replay")) {
        if (!REPLAY_MODES.includes(options.replay)) {
          throw new Error(
            `Fixture replay mode unknown: ${String(options.replay)}`,
          );
        }
        state.replay = options.replay;
      }
      if (Object.prototype.hasOwnProperty.call(options, "pinArtListExpired")) {
        state.pinArtListExpired = options.pinArtListExpired === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "queueEditDelayMs")) {
        state.queueEditDelayMs = Math.max(
          0,
          Number(options.queueEditDelayMs) || 0,
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "hideQueueSplice")) {
        state.hideQueueSplice = options.hideQueueSplice === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "setQueueDelayMs")) {
        state.setQueueDelayMs = Math.max(
          0,
          Number(options.setQueueDelayMs) || 0,
        );
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "bigPlaylistDuplicate")
      ) {
        const value = options.bigPlaylistDuplicate;
        state.bigPlaylistDuplicate =
          value && typeof value === "object"
            ? {
                from: Number(value.from),
                to: Number(value.to),
              }
            : null;
      }
      if (Object.prototype.hasOwnProperty.call(options, "holdSetQueue")) {
        state.holdSetQueue = options.holdSetQueue === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "holdSeek")) {
        state.holdSeek = options.holdSeek === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "delayTerms")) {
        state.delayTerms = Object.fromEntries(
          Object.entries(options.delayTerms ?? {}).map(([term, ms]) => [
            String(term).trim().toLowerCase(),
            Math.max(0, Number(ms) || 0),
          ]),
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectQueryKeys")) {
        state.rejectQueryKeys = [...(options.rejectQueryKeys ?? [])].map(
          String,
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "repeatViewCursor")) {
        state.repeatViewCursor = options.repeatViewCursor === true;
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "repeatLibraryCursor")
      ) {
        state.repeatLibraryCursor = options.repeatLibraryCursor === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectMeStatus")) {
        state.rejectMeStatus = Math.max(0, Number(options.rejectMeStatus) || 0);
      }
      if (Object.prototype.hasOwnProperty.call(options, "rejectAuthorize")) {
        state.rejectAuthorize = options.rejectAuthorize === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "hangAuthorize")) {
        state.hangAuthorize = options.hangAuthorize === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "startUnauthorized")) {
        state.startUnauthorized = options.startUnauthorized === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "otherAccount")) {
        state.otherAccount = options.otherAccount === true;
      }
      if (Object.prototype.hasOwnProperty.call(options, "autoplayStation")) {
        const value = options.autoplayStation;
        if (value !== "refused" && value !== "ok") {
          throw new Error(
            `Fixture autoplayStation must be "refused" or "ok": ${value}`,
          );
        }
        state.autoplayStation = value;
      }
      if (Object.prototype.hasOwnProperty.call(options, "restricted")) {
        // Apple's report is always recorded; it takes effect only while
        // authorized and not latched (header comment).
        state.restricted = options.restricted === true;
        if (instance.isAuthorized === true && !state.restrictionLatched) {
          applyRestriction(state.restricted);
        }
      }
      if (Object.prototype.hasOwnProperty.call(options, "explicitSongIds")) {
        state.explicitSongIds = [...(options.explicitSongIds ?? [])].map(
          String,
        );
      }
      if (Object.prototype.hasOwnProperty.call(options, "cleanSongIds")) {
        state.cleanSongIds = [...(options.cleanSongIds ?? [])].map(String);
      }
      if (Object.prototype.hasOwnProperty.call(options, "subscription")) {
        state.subscription = options.subscription !== false;
      }
      if (
        Object.prototype.hasOwnProperty.call(options, "subscriptionDelayMs")
      ) {
        state.subscriptionDelayMs = Math.max(
          0,
          Number(options.subscriptionDelayMs) || 0,
        );
      }
      return this.snapshot();
    },
    reset() {
      state.requests.length = 0;
      state.transitions.length = 0;
      state.generation += 1;
      state.failPaths = [];
      state.failPathHits = [];
      state.failFavoriteReads = false;
      state.hidePlaylistChanges = false;
      state.manyPlaylists = false;
      state.rejectPlayLater = 0;
      state.failingStarts = {};
      state.failAutoplayTracks = 0;
      state.autoplayLoading = false;
      state.unauthorizeDelayMs = 0;
      state.authorizeUntilClosed = false;
      state.authorizeAttempts = 0;
      releaseSignInWindow();
      state.recentlyPlayedRecommendation = false;
      state.unplayableAlbums = false;
      state.broadcastStation = false;
      state.startDelayMs = 0;
      state.playerItem = undefined;
      state.playerUsed = false;
      state.playerDestroyed = false;
      state.playOptions.clear();
      state.debounceUntil = { play: 0, pause: 0 };
      state.pendingSeek?.(false);
      state.stationLive = false;
      state.stationSupply = 0;
      state.stationId = null;
      state.beforeLive = undefined;
      state.emptyTracks404 = false;
      state.genreStationPageSize = 0;
      state.unratedIds = [];
      document.getElementById?.("musickit-dialog")?.remove();
      state.contextTarget = undefined;
      state.delayPaths = [];
      state.rejectPaths = [];
      state.failNextLibraryPage = null;
      state.failNextPlaylistAdd = null;
      state.holdPlaylistAdd = false;
      releaseHeldPlaylistAdd();
      state.playlistAddAttempts = 0;
      state.playlistCreates = [];
      state.playlistAdds = [];
      state.createdPlaylists = [];
      state.nextCreatedPlaylistId = 1;
      state.createdFolders = [];
      state.nextCreatedFolderId = 1;
      state.playlistFolderCreates = [];
      state.delayMs = 800;
      state.repeatPlaylistCursor = false;
      state.rejectPlay = false;
      state.rejectPlayTimes = 0;
      state.rejectPlayTimesReason = DEFAULT_REJECT_REASON;
      state.rejectSetQueue = false;
      state.rejectSetQueueAfterStop = false;
      state.rejectWithoutText = false;
      state.replayDelayMs = 0;
      state.prepareDelayMs = 0;
      state.autoplayStationDelayMs = 0;
      // Through the variable, so no events or station requests follow.
      state.autoplayEnabled = true;
      if (!("autoplayEnabled" in instance)) {
        Object.defineProperty(instance, "autoplayEnabled", {
          configurable: true,
          enumerable: true,
          get: readAutoplayEnabled,
          set: setAutoplayEnabled,
        });
      }
      state.rejectSkip = false;
      state.longLabelDescription = false;
      state.playlistPrepended = false;
      state.unresolvedIds = [];
      state.detailsSkipLookup = false;
      state.unplayableIds = [];
      state.nativeQueueEdit = true;
      state.numericPlaylistCatalogIds = false;
      state.hideQueueSplice = false;
      state.queueEditDelayMs = 0;
      state.setQueueDelayMs = 0;
      state.bigPlaylistDuplicate = null;
      state.holdSetQueue = false;
      releaseHeldSetQueue();
      state.setQueueStarts = 0;
      state.holdSeek = false;
      releaseHeldSeeks();
      state.ratings = {};
      state.favorites = {};
      state.unfavorited = [];
      state.omitInFavorites = false;
      state.libraryAdds = [];
      state.librarySize = 0;
      state.libraryView = false;
      state.tenThousandPlaylist = false;
      state.albumCatalogTwin = false;
      state.artworkTemplate = "";
      state.artworkGrid = false;
      state.pinArtListExpired = false;
      state.replay = "data";
      state.delayTerms = {};
      state.rejectQueryKeys = [];
      state.repeatViewCursor = false;
      state.repeatLibraryCursor = false;
      state.liveMetadata = null;
      state.rejectMeStatus = 0;
      state.rejectAuthorize = false;
      state.hangAuthorize = false;
      releaseHeldAuthorize();
      state.startUnauthorized = false;
      state.otherAccount = false;
      state.subscription = true;
      state.subscriptionDelayMs = 0;
      state.restricted = false;
      state.restrictedValue = undefined;
      state.restrictionLatched = false;
      state.restrictedEnabledReads = 0;
      writeStoredItre(undefined);
      state.explicitSongIds = [];
      state.cleanSongIds = [];
      setBitrate(PlaybackBitrate.HIGH, false);
      state.isStation = false;
      state.autoplayStation = "refused";
      state.autoplayStationId = null;
      state.autoplaySerial = 0;
      state.queue = [];
      state.queueIndex = -1;
      const shuffleChanged = state.shuffleMode !== PlayerShuffleMode.off;
      state.shuffleMode = PlayerShuffleMode.off;
      state.unshuffledIds = [];
      state.random = createRandom(fixtureSeed);
      // The setter emits only when the mode actually changes.
      instance.repeatMode = PlayerRepeatMode.none;
      state.volume = 1;
      instance.playbackState = STOPPED;
      syncProviderQueue(true, true);
      if (shuffleChanged) {
        emit(events.shuffleModeDidChange, PlayerShuffleMode.off);
      }
      return true;
    },
    setCurrentTrack(id) {
      const item = mediaItem(String(id));
      // A single song replaces any station queue, as a songs queue does. It
      // ends the autoplay station too, but starts none (header comment).
      state.isStation = false;
      state.stationLive = false;
      state.autoplayStationId = null;
      replaceQueue([item], 0);
      holdCurrentItem();
      instance.playbackState = PLAYING;
      state.transitions.push({ type: "seedCurrent", id: item.id });
      syncProviderQueue(true, true);
      emit(events.playbackStateDidChange, { state: PLAYING });
      return true;
    },
    stripCurrentRelationships() {
      const item = currentItem();
      if (!item) return false;
      const bare = clone(item);
      delete bare.relationships;
      delete bare.albumRef;
      delete bare.artistRefs;
      state.queue[state.queueIndex] = bare;
      holdCurrentItem();
      state.transitions.push({ type: "providerBareMedia", id: bare.id });
      syncProviderQueue(true, true);
      return true;
    },
    // Turning shuffle on mid-song, as the app does it: the playing song keeps
    // its place as the position moves to it (shuffleMode setter). Returns
    // false with nothing playing.
    shuffleLikeMusicKit() {
      if (!currentItem()) return false;
      instance.shuffleMode = PlayerShuffleMode.songs;
      return true;
    },
    // The current song fails as the player starts it on its own (header, Failed
    // starts): for a listed reason the app gets no mediaPlaybackError.
    failCurrentItem(reason) {
      const item = currentItem();
      if (!item) return false;
      endPlayback();
      setItemState(item, ITEM_LOADING);
      startUnattended(() =>
        failStart(item, reason, false, `Fixture playback failure (${reason})`),
      );
      return true;
    },
    // The playing song ends (header, Transport states).
    finishCurrentTrack() {
      if (!state.queue.length) return false;
      if (repeatModeOf() === PlayerRepeatMode.one) {
        finishTo(state.queueIndex, "finishRepeatOne");
      } else if (state.queueIndex + 1 < state.queue.length) {
        finishTo(state.queueIndex + 1, "finishNext");
      } else if (repeatModeOf() === PlayerRepeatMode.all) {
        finishTo(0, "finishWrap");
      } else {
        recordMove("finishEnd");
        endPlayback();
        stopPlayer();
        setPlaybackState(COMPLETED);
      }
      return true;
    },
    /**
     * Ends the current track; at queue end with autoplay on, MusicKit appends
     * an item and keeps playing, as the real runtime does.
     */
    finishWithAutoplay() {
      if (!state.queue.length) return false;
      if (state.autoplayStation === "ok") {
        // With a station the autoplay songs are already queued (header comment).
        const next = state.queueIndex + 1;
        if (
          next < state.queue.length &&
          state.queue[next].isAutoplay === true &&
          state.repeatMode === PlayerRepeatMode.none
        ) {
          finishTo(next, "finishAutoplay");
          return true;
        }
        return this.finishCurrentTrack();
      }
      // Refused mode keeps the old result the desktop check relies on.
      if (
        state.queueIndex + 1 >= state.queue.length &&
        state.repeatMode === PlayerRepeatMode.none &&
        instance.autoplayEnabled === true
      ) {
        state.queue.push(mediaItem(`autoplay-${state.queue.length + 1}`));
        emit(events.queueItemsDidChange, [...state.queue]);
        finishTo(state.queue.length - 1, "finishAutoplay");
        return true;
      }
      return this.finishCurrentTrack();
    },
    /** Adds or removes `autoplayEnabled` and emits a mode change so the app re-reads it. */
    setAutoplayAvailable(available) {
      if (available) {
        if (!("autoplayEnabled" in instance)) {
          // Puts back the accessor that delete removed, and keeps the old
          // result of true (no event, as a plain assignment had none).
          Object.defineProperty(instance, "autoplayEnabled", {
            configurable: true,
            enumerable: true,
            get: readAutoplayEnabled,
            set: setAutoplayEnabled,
          });
          state.autoplayEnabled = true;
        }
      } else {
        delete instance.autoplayEnabled;
      }
      emit(events.shuffleModeDidChange, shuffleModeOf());
      return "autoplayEnabled" in instance;
    },
    selectContext(idOrTarget) {
      const id = typeof idOrTarget === "string" ? idOrTarget : idOrTarget?.id;
      const kind = idOrTarget?.kind ?? "track";
      const item = resource(String(id ?? ""));
      const title = item.attributes?.name ?? String(id ?? "");
      const target = document.createElement("div");
      target.dataset.contextKind = kind;
      target.dataset.contextId = String(id ?? "");
      if (idOrTarget?.source) target.dataset.contextSource = idOrTarget.source;
      target.dataset.contextTitle = title;
      target.dataset.contextArtist =
        item.attributes?.artistName ?? "Fixture Artist";
      target.dataset.contextAlbum = item.attributes?.albumName ?? "";
      target.dataset.contextResourceType = item.type ?? "library-songs";
      // Only numeric catalog IDs, the form Apple sends; other fixture IDs keep
      // the target they had, so their menus are unchanged.
      const catalogId = String(item.attributes?.playParams?.catalogId ?? "");
      if (/^\d+$/u.test(catalogId)) {
        target.dataset.contextCatalogId = catalogId;
      }
      if (id === "nav-multi") {
        target.dataset.contextAlbumRef = JSON.stringify({
          id: "nav-album",
          name: "Navigation Album",
          source: "catalog",
        });
        target.dataset.contextArtistRefs = JSON.stringify([
          { id: "nav-artist-one", name: "Artist One", source: "library" },
          { id: "nav-artist-two", name: "Artist Two", source: "catalog" },
        ]);
      }
      target.style.cssText =
        "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none";
      document.body.append(target);
      state.contextTarget = {
        kind,
        id: String(id ?? ""),
        title,
        albumRef:
          id === "nav-multi"
            ? { id: "nav-album", source: "catalog" }
            : undefined,
      };
      window.dispatchEvent(
        new CustomEvent("arlet:open-context-menu", {
          detail: {
            target,
            x: 8,
            y: 8,
            restoreFocus: target,
          },
        }),
      );
      return true;
    },
    emitPlaybackTime(seconds, duration = 180) {
      emit(events.playbackTimeDidChange, {
        currentPlaybackTime: seconds,
        currentPlaybackDuration: duration,
      });
      return true;
    },
    // A late duration: the app learns it after the first time events.
    emitPlaybackDuration(seconds = 240) {
      const duration = Number(seconds);
      if (!Number.isFinite(duration) || duration < 0) {
        throw new Error(`Fixture duration out of range: ${seconds}`);
      }
      state.transitions.push({ type: "playbackDuration", seconds: duration });
      emit(events.playbackDurationDidChange, {
        currentPlaybackDuration: duration,
      });
      return true;
    },
    // A bitrate change as live's downlink calculator makes it (header comment).
    // Returns whether the value changed.
    emitBitrateChange(value) {
      const bitrate = Number(value);
      if (
        bitrate !== PlaybackBitrate.STANDARD &&
        bitrate !== PlaybackBitrate.HIGH
      ) {
        throw new Error(`Fixture bitrate change must be 64 or 256: ${value}`);
      }
      return setBitrate(bitrate);
    },
    // An external sign-in change: isAuthorized flips, then the event fires.
    emitAuthorizationStatus(authorized) {
      if (instance.isAuthorized !== (authorized === true)) stopPlayer();
      instance.isAuthorized = authorized === true;
      state.transitions.push({
        type: "authorizationStatus",
        authorized: instance.isAuthorized,
      });
      resetApi();
      emit(events.authorizationStatusDidChange, {});
      return instance.isAuthorized;
    },
    // An external volume change: instance.volume is set first (recorded as a
    // "volume" transition), then the event carries the same value.
    emitPlaybackVolume(volume) {
      const value = Number(volume);
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        throw new Error(`Fixture volume out of range: ${volume}`);
      }
      applyVolume(value);
      emit(events.playbackVolumeDidChange, { type: "volumechange" });
      return true;
    },
    // Sets the playback state as MusicKit reports it, then emits the same
    // { state } event play() and pause() emit. Numbers are PlaybackStates.
    emitPlaybackState(playbackState) {
      instance.playbackState = playbackState;
      emit(events.playbackStateDidChange, { state: playbackState });
      return true;
    },
    // Turns the current item into live radio, or back. Live radio is a station
    // queue with a radioStation item marked attributes.isLive. The item is
    // re-announced so the app picks up the change.
    setLive(isLive) {
      const item = currentItem();
      if (!item) return false;
      const live = isLive === true;
      if (live && !state.stationLive) {
        state.beforeLive = { isStation: state.isStation, type: item.type };
      }
      const before = state.beforeLive;
      state.queue[state.queueIndex] = {
        ...item,
        type: live ? "radioStation" : (before?.type ?? item.type),
        attributes: { ...item.attributes, isLive: live },
      };
      state.isStation = live || (before ? before.isStation : state.isStation);
      state.stationLive = live;
      if (!live) state.beforeLive = undefined;
      holdCurrentItem();
      state.transitions.push({ type: "setLive", id: item.id, isLive: live });
      syncProviderQueue(true, true);
      return true;
    },
    emitTimedMetadata(metadata) {
      return emitLiveMetadata(events.timedMetadataDidChange, metadata);
    },
    seedQueue(count) {
      state.isStation = false;
      state.stationLive = false;
      state.autoplayStationId = null;
      replaceQueue(
        Array.from({ length: count }, (_, index) => mediaItem(`bulk-${index}`)),
        0,
      );
      state.transitions.push({ type: "seedQueue", total: count });
      holdCurrentItem();
      syncProviderQueue(true, true);
      return true;
    },
    snapshot() {
      return {
        seed: this.seed,
        requests: clone(state.requests),
        transitions: clone(state.transitions),
        queueEdit: {
          native: state.nativeQueueEdit,
          spliceHidden: state.hideQueueSplice,
          delayMs: state.queueEditDelayMs,
          setQueueDelayMs: state.setQueueDelayMs,
          setQueueStarts: state.setQueueStarts,
          setQueueHeld: state.setQueueReleases.length,
        },
        seekHeld: state.seekReleases.length,
        queue: captureQueue(),
        playlistMutations: {
          creates: clone(state.playlistCreates),
          adds: clone(state.playlistAdds),
          folders: clone(state.playlistFolderCreates),
          created: state.createdPlaylists.map((entry) => ({
            id: entry.id,
            trackIds: entry.tracks.map((item) => item.id),
            trackCount: entry.resource.attributes.trackCount,
          })),
        },
        modes: {
          shuffle: shuffleModeOf() === PlayerShuffleMode.songs,
          repeat: repeatModeOf(),
        },
        autoplayEnabled: instance.autoplayEnabled,
        volume: state.volume,
        bitrate: { current: state.bitrate },
        subscription: {
          has: hasSubscription(),
          previewOnly: instance.previewOnly,
        },
        authorized: instance.isAuthorized === true,
        restrictedEnabled: restrictionValue(),
        restrictionLatched: state.restrictionLatched === true,
        restrictedEnabledReads: state.restrictedEnabledReads,
        storedRestriction: readStoredItre(),
        apiGeneration,
        authorizeHeld:
          state.authorizeReleases.length + state.windowReleases.length,
        playlistAddHeld: state.playlistAddReleases.length,
        failPathHits: clone(state.failPathHits),
        unhandledRequests: unhandledRequests(),
        // Request controls a scenario can leave set; the runner's isolation
        // guard compares them with FIXTURE_CONTROL_DEFAULTS after each one.
        controls: {
          albumCatalogTwin: state.albumCatalogTwin,
          artworkGrid: state.artworkGrid,
          artworkTemplate: state.artworkTemplate,
          detailsSkipLookup: state.detailsSkipLookup,
          emptyTracks404: state.emptyTracks404,
          genreStationPageSize: state.genreStationPageSize,
          failPaths: clone(state.failPaths),
          failingStarts: clone(state.failingStarts),
          failAutoplayTracks: state.failAutoplayTracks,
          failFavoriteReads: state.failFavoriteReads,
          hidePlaylistChanges: state.hidePlaylistChanges,
          manyPlaylists: state.manyPlaylists,
          unauthorizeDelayMs: state.unauthorizeDelayMs,
          authorizeUntilClosed: state.authorizeUntilClosed,
          recentlyPlayedRecommendation: state.recentlyPlayedRecommendation,
          unplayableAlbums: state.unplayableAlbums,
          broadcastStation: state.broadcastStation,
          startDelayMs: state.startDelayMs,
          hideQueueSplice: state.hideQueueSplice,
          librarySize: state.librarySize,
          libraryView: state.libraryView,
          nativeQueueEdit: state.nativeQueueEdit,
          numericPlaylistCatalogIds: state.numericPlaylistCatalogIds,
          playlistPrepended: state.playlistPrepended,
          ratings: clone(state.ratings),
          favorites: clone(state.favorites),
          omitInFavorites: state.omitInFavorites,
          rejectPlayLater: state.rejectPlayLater,
          setQueueDelayMs: state.setQueueDelayMs,
          unplayableIds: clone(state.unplayableIds),
          unratedIds: clone(state.unratedIds),
          unresolvedIds: clone(state.unresolvedIds),
          holdSetQueue: state.holdSetQueue,
          holdSeek: state.holdSeek,
          hangAuthorize: state.hangAuthorize,
          holdPlaylistAdd: state.holdPlaylistAdd,
          startUnauthorized: state.startUnauthorized,
          otherAccount: state.otherAccount,
          delayPaths: clone(state.delayPaths),
          delayMs: state.delayMs,
          bigPlaylistDuplicate: state.bigPlaylistDuplicate
            ? clone(state.bigPlaylistDuplicate)
            : null,
          delayTerms: clone(state.delayTerms),
          queueEditDelayMs: state.queueEditDelayMs,
          rejectPaths: clone(state.rejectPaths),
          failNextLibraryPage: state.failNextLibraryPage
            ? clone(state.failNextLibraryPage)
            : null,
          failNextPlaylistAdd: state.failNextPlaylistAdd
            ? clone(state.failNextPlaylistAdd)
            : null,
          rejectQueryKeys: clone(state.rejectQueryKeys),
          rejectMeStatus: state.rejectMeStatus,
          rejectAuthorize: state.rejectAuthorize,
          rejectPlay: state.rejectPlay,
          rejectPlayTimes: state.rejectPlayTimes,
          rejectSetQueue: state.rejectSetQueue,
          rejectSetQueueAfterStop: state.rejectSetQueueAfterStop,
          rejectWithoutText: state.rejectWithoutText,
          replayDelayMs: state.replayDelayMs,
          prepareDelayMs: state.prepareDelayMs,
          autoplayStationDelayMs: state.autoplayStationDelayMs,
          rejectSkip: state.rejectSkip,
          longLabelDescription: state.longLabelDescription,
          repeatPlaylistCursor: state.repeatPlaylistCursor,
          repeatViewCursor: state.repeatViewCursor,
          repeatLibraryCursor: state.repeatLibraryCursor,
          tenThousandPlaylist: state.tenThousandPlaylist,
          pinArtListExpired: state.pinArtListExpired,
          replay: state.replay,
          autoplayStation: state.autoplayStation,
          subscription: state.subscription,
          subscriptionDelayMs: state.subscriptionDelayMs,
          restricted: state.restricted,
          explicitSongIds: clone(state.explicitSongIds),
          cleanSongIds: clone(state.cleanSongIds),
        },
        configure: state.configureOptions
          ? clone(state.configureOptions)
          : null,
        liveMetadata: state.liveMetadata ? clone(state.liveMetadata) : null,
        contextTarget: state.contextTarget ? clone(state.contextTarget) : null,
      };
    },
  };

  const musicKit = {
    Events: events,
    PlayerRepeatMode,
    PlayerShuffleMode,
    PlaybackBitrate,
    PlaybackStates: {
      none: 0,
      loading: LOADING,
      playing: PLAYING,
      paused: PAUSED,
      stopped: STOPPED,
      ended: ENDED,
      seeking: 6,
      waiting: 8,
      stalled: 9,
      completed: COMPLETED,
    },
    // With startDelayMs, live's promise: no instance until it resolves.
    configure(options) {
      state.logHandler = options?.logHandler;
      if (typeof options?.developerToken === "string") {
        instance.developerToken = options.developerToken;
      }
      // Option names and the dialog flag only; the tokens never get recorded.
      state.configureOptions = {
        keys: Object.keys(options ?? {}),
        suppressErrorDialog: options?.suppressErrorDialog === true,
      };
      const ready = () => {
        state.configured = true;
        if (state.startUnauthorized) instance.isAuthorized = false;
        return instance;
      };
      if (!state.startDelayMs) return ready();
      return new Promise((resolve) =>
        setTimeout(() => resolve(ready()), state.startDelayMs),
      );
    },
    getInstance() {
      return state.configured ? instance : undefined;
    },
  };

  window.__ARLET_E2E_MUSIC__ = fixture;
  window.MusicKit = musicKit;
  const initialOptions = window.__ARLET_E2E_MUSIC_OPTIONS__;
  if (initialOptions && typeof initialOptions === "object") {
    fixture.configure(initialOptions);
    delete window.__ARLET_E2E_MUSIC_OPTIONS__;
  }
}

export const musicFixtureSource = `(${installMusicKitFixture.toString()})(${JSON.stringify(MUSIC_FIXTURE_SEED)}, ${JSON.stringify(Object.keys(FIXTURE_CONTROL_DEFAULTS))}, ${JSON.stringify(PLAYLIST_CATALOG_IDS)});`;
