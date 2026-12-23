> [!NOTE]
> 🅱️ This is a Beta build.

# ⬇️ Downloads

| <img height="20" src="https://raw.githubusercontent.com/BurntToasters/bcls/main/media/windows.png" /> Windows                                                                                                          | <img height="20" src="https://raw.githubusercontent.com/BurntToasters/bcls/main/media/mac.png" /> macOS | <img height="20" src="https://raw.githubusercontent.com/BurntToasters/bcls/main/media/linux.png" /> Linux |
| :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------------------------- |
| **EXE:** [x64](https://github.com/BurntToasters/Arlet/releases/download/v0.5.1-beta.1/Arlet-Windows-x64.exe) / [arm64](https://github.com/BurntToasters/Arlet/releases/download/v0.5.1-beta.1/Arlet-Windows-arm64.exe) |                                                                                                         |                                                                                                           |

> Arlet requires Windows 10 version 22H2 (build 19045) or newer.

> [!IMPORTANT]
> The `.sig` files in this repo are NOT normal gpg signatures — they are for Tauri V2's
> updater to verify the integrity of updates before downloading and installing.
>
> The `.asc` files are my normal GPG signatures which you can verify using my GPG Public
> Key: https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc.
>
> Arlet is currently in beta. Bugs, issues, and rough edges are expected.
> `v1.0.0` will be the first stable release.

### ℹ️ Enjoying Arlet? Consider [❤️ Supporting Me! ❤️](https://rosie.run/support)

Arlet! An Apple Music client for Windows built on Tauri V2!

## Changes in `v0.5.1-beta.1:`

- **NEW - Single-key shortcuts switch:** Settings can now turn off the M and ? shortcuts.
- **NEW - Apple Music links:** Paste a link to a song, album, artist, playlist, station, or curator into Search to open it. A song link opens its album, a station plays, and a link you type opens when you press Enter. These links are not searched or kept in recent searches, and other Apple Music links show a short message.
- **NEW - Keep your queued songs:** When songs added with Play next or Play later have not played yet, starting something else now asks whether to keep them, clear them, or cancel. Keep puts them right after the first song of your new choice. For a station you can only clear them or cancel.
- **NEW - History in Playing Next:** Up to 50 songs from earlier queues are listed above the queue. Select one to play it and keep your queue. History is emptied when you quit Arlet or sign out.
- **Fix:** Favorite now adds to your Apple Music favorites, so a favorite reaches Favorite Songs in Apple Music. An item that an older Arlet only rated, and that is not in your favorites, shows no star until you favorite it again. Undoing a favorite uses a request Apple has not documented; if it stops working, Arlet tells you to remove the favorite in Apple Music.
- **Fix:** Saved library lists are no longer cut to their first 100 items, so your whole library is there offline. Playlists with 10,000 songs or more are no longer cut off at 9,999, and saving large libraries is faster.
- **Fix:** An album, artist, or playlist that fails to load now says so and offers Try again, and an empty playlist reads as empty.
- **Fix:** Choosing a song far down a long queue no longer cuts off the rest of the playlist, and a network error no longer drops songs that are still waiting before Arlet has tried them again. Playing a song that appears more than once starts the copy you picked.
- **Fix:** Clear Playing Next now works, including on a restored queue, instead of showing an error.
- **Fix:** Starting something else while music is still loading now plays your latest choice, Next, Remove, and row clicks made meanwhile act on the new queue, and a Play that fails shows what is really playing. A Play or station that fails brings your old queue back with the songs still waiting to be added. If Apple Music takes the new list but does not start it, the whole list stays for your next Play.
- **Fix:** A restored queue is no longer emptied by changing Shuffle, Autoplay, or Explicit content before pressing Play, and Shuffle and Previous behave correctly after a long pause. Turning off Resume where I left off keeps the queue on screen playable.
- **Fix:** Shuffle on an album or playlist now works while a station is playing.
- **Fix:** Play later adds songs at the very end of a long playlist that is still loading, Move down no longer puts a song behind the Autoplay songs, and uploaded songs added to the queue can be saved to a playlist. Play later adds every song of a very large album or playlist, and Play next adds the first 500 and says so.
- **Fix:** With Repeat All on, starting the last song of a list of more than 100 songs now repeats the whole list, not just its first 100 songs.
- **Fix:** The saved queue now holds up to 5,000 songs instead of 500.
- **Fix:** Browse and Radio load again when you open them after 15 minutes. What is on screen stays while they load, also if loading fails.
- **Fix:** With Explicit content set to Clean, long playlists keep looking for a clean song past the first 100 songs, Shuffle finds a clean song wherever it is in the list, a restored queue no longer starts the next clean song partway through, and pressing Play while the queue is being filtered keeps the new queue. Turning Clean on no longer restarts the current song, later songs are no longer lost, and checking songs is faster.
- **Fix:** Saving a long queue or adding many songs to a playlist stops if the Apple Music account changes partway, and tells you how many songs were saved. The remaining songs are no longer sent with the new account. A save that fails after you close its window is still reported.
- **Fix:** Cancelling Sign in again and retrying no longer clears your cached library, pinned playlists, and saved queue at the next start when every attempt fails. Quitting while the Apple sign-in window is open no longer clears them either.
- **Fix:** Pinned playlists that could not be read are no longer overwritten, and a damaged library cache is rebuilt.
- **Fix:** When Apple Music refuses Arlet's access, Arlet now fetches renewed access before asking you to sign in again.
- **Fix:** Back keeps your search, your place on the page, and your library filters and open folders.
- **Fix:** F5 and Ctrl+R refresh the current page instead of reloading the app and stopping the music, Ctrl+K keeps your search results, and the sidebar search works in narrow windows.
- **Fix:** Use system setting keeps following the Windows light or dark theme while Arlet is open.
- **Fix:** The title bar no longer stops dragging the window after a quick click.
- **Fix:** Unplugging headphones pauses more reliably, and a docked laptop with its lid closed no longer pauses when the external monitor turns off.
- **Fix:** The taskbar buttons are set up again when Windows recreates them, and the Windows media controls show the right position for paused and restored songs.
- **Fix:** Window size and position are kept after quitting in full screen or moving a maximized window to another monitor, and Snap layouts appear in the right place after a change of display scaling.
- **Fix:** An update installed after Arlet started in the tray now reopens with its window showing, opening Arlet again while it is quitting no longer leaves it closed, and turning off startup in Windows now shows in Settings.
- **Fix:** A brief stall no longer reloads Arlet and stops the music, repeated crashes restart the app, and shutting down Windows saves your place in the queue.
- **Fix:** Updates can finish downloading on slow connections, installing waits for a playlist save, and the update window can no longer be confirmed by an accidental Space or Enter.
- **Fix:** The 4-hour inactivity pause still happens when the limit is reached between two songs. A seek made while a queue loads is kept, moving back from the end of a song no longer sets off the End of song sleep timer, and long times show hours.
- **Fix:** A failed library refresh or cache write keeps the last saved list, and a page that Apple Music repeats stops loading with a message instead of requesting it over and over.
- **Fix:** One folder that fails to load no longer hides your other playlist folders, and Add to playlist search lists every match instead of only five.
- **Fix:** Arlet retries when Apple Music is busy, shows a sentence instead of a bare error number, and no longer sends every Favorite request at once.
- **Fix:** Settings saved by a newer Arlet are read the same way at startup and in Settings, and a setting that cannot be saved goes back with an error.
- **UI:** Apple Music names and descriptions follow your Windows language where your storefront offers it, and library filters find letters such as ø and ł and curly apostrophes.
- **UI:** Easier to read and click, with stronger text and focus contrast, no text under 12 px, and larger small buttons.
- **UI:** Better keyboard and screen reader support: focus stays in place after actions, menus open above dialogs, long license text and release notes scroll by keyboard, counts and errors are announced, and buttons are named by the text you see.
- **UI:** Narrow windows keep playback errors, volume, shuffle, repeat, the sleep timer, and the other player controls. The mini player has clearer notifications and shows when an update is ready.
- **UI:** One wording throughout, such as Playing Next, Next song, and End of song. Release dates are written out, the reset window lists what it resets, and offline pages say you are offline instead of asking you to sign in.
- **Security:** Signing out erases your account data from the cache file, pasting works only while Arlet is in front, and an update installs only when its signed version matches the version offered.
- **Codebase:** The beta update feed changes only after GitHub confirms the beta release is public, so beta users are no longer offered an update that cannot be downloaded yet.
- **Codebase:** Publishing now requires proof that every registered E2E scenario ran, finished, and left the app ready for the next one. A new weekly check watches the update feed and dependency advisories.
- **Testing:** Extended the E2E scenarios for account changes during saves, overlapping sign-ins, duplicate songs, Clean playback, long queues, restored queues, library paging and caching, errors from Apple Music, Windows behavior, accessibility, favorites, Apple Music links, queued songs, History, and reopening Browse and Radio. E2E runs no longer record or replace your clipboard.
- **PKG:** Updated to Tauri 2.13.1 and other packages.

## Changes in `v0.5.0:`

- **NEW - Apple Music access refresh:** Arlet now downloads its Apple Music developer token at launch instead of including it in the app. I can renew it without shipping an app update! The last valid copy is kept locally if the download fails. This applies to `v0.5.0` and newer; `v0.4.0` and older still use the token they shipped with.
- **NEW - Required updates:** Arlet can now require an update when a release has a serious issue, and shows an Update required prompt with a Check for updates button.
- **Fix:** On accounts that restrict explicit content, Play starts the next playable song and shows how many explicit songs were skipped, including with Shuffle on.
- **Fix:** Long playlists keep their remaining songs on accounts that restrict explicit content.
- **Fix:** Recent searches are shown again after a restart.
- **Fix:** The 4-hour inactivity pause now counts across song changes.
- **Fix:** An unreadable settings file is no longer replaced by default settings; changes are not saved until it can be read.
- **UI:** Added an Explicit content setting (Auto or Clean) in Playback. Clean skips explicit and unverified songs without substituting another song.
- **UI:** Updated the Apple Music access notice to ask you to restart Arlet when access is close to expiring or has expired. Reconnect can also pick up renewed access while Arlet is running.
- **UI:** Updated connection errors so you can still browse your cached library when Apple Music access cannot be downloaded or has expired. Without a cached library, the welcome screen shows the error and a Try again button.
- **Security:** Added a Tauri-key-signed minimum-version policy. Release builds retain the last verified policy when offline; update installs still verify signed Tauri metadata and artifacts.
- **Security:** Bounded local settings and pinned-playlist reads.
- **Security:** Signing in again clears account data from the previous session.
- **Security:** Updated URL parsing for a RustSec advisory and removed origin formatting from rejected navigation logs.
- **Security:** Added signature verification for downloaded and cached Apple Music tokens. Modified, expired, or incorrectly signed tokens are rejected, and older tokens cannot replace a newer cached copy.
- **Security:** Added a size limit across the library cache and log rotation for native crash logs so they cannot keep growing indefinitely.
- **Security:** Updated SQLite to address a security advisory.
- **Codebase:** Added signed token publishing through DigitalOcean Spaces and CDN cache clearing. Release preparation checks whether the hosted token needs renewing, and the weekly check now verifies the live token instead of the age of the latest release.
- **Codebase:** Pull requests into `main` now check that `CHANGELOG.md` has a valid release-notes section for the version being released.
- **Testing:** Added E2E coverage for hosted token downloads, offline startup, invalid tokens, and reconnecting after access is renewed.
- **PKG:** Updated packages.

## Changes in `v0.4.0:`

- **NEW - Edit in Apple Music:** Open a playlist you can edit on music.apple.com to rename it, reorder or remove songs, or delete it.
- **NEW - Autoplay:** Autoplay songs have their own heading and toggle. Play Later queues before them, Clear keeps them, and enabling Repeat turns them off. Autoplay is not saved into queues, playlists, or handoffs.
- **NEW - Audio quality:** Choose High (256 kbps, the default), Standard (64 kbps), or Automatic. The setting applies from the next song, and Settings shows the current bitrate.
- **NEW - Replay:** Replay shelves are available on Home.
- **NEW - Record labels:** Browse record label pages linked from albums and find them in Search.
- **NEW - Activities:** Browse activity pages and find activities in Search.
- **NEW - Get Info:** View song details in a Get Info dialog.
- **NEW - Folder choice:** Choose a folder when creating a playlist or folder.
- **Fix:** Repeat One and Repeat All now work and display correctly. Repeat One moves between songs with Next and Previous; Repeat All loops the full album or playlist, including restored queues.
- **Fix:** Shuffle covers the entire album or playlist, including songs before the starting track. Turning it off restores the original order after the current song, including duplicate tracks. Restored queues and queue edits are not reshuffled.
- **Fix:** Seeking in the player bar and Now Playing holds the released position through playback updates, slow seeks, and overlapping seeks.
- **Fix:** Previous restarts the current song after three seconds; from the starting song, it moves back through the full album or playlist instead of stopping at a fixed look-back limit.
- **Fix:** Queue edits apply in order, and a stalled edit is abandoned and reloaded instead of leaving the queue stuck.
- **Fix:** Play Next and Play Later during queue setup apply to the incoming queue. A failed setup preserves a restored queue, and choosing a song in Playing Next no longer flashes the player or Windows media controls.
- **Fix:** Save as playlist handles queues over 100 songs in batches and reports partial failures without losing songs that were already saved.
- **Fix:** Cached album and playlist pages keep their last complete results after a failed refresh. Browse shelves recover after refresh failures, and Load more no longer adds results from a shelf being replaced.
- **Fix:** Artist pages keep albums that already loaded and fall back to catalog albums when Apple cannot load library albums.
- **Fix:** Late search results no longer replace songs playing from Library, and a queue rebuild no longer undoes a newer Pause.
- **Fix:** Pinned playlists keep custom covers after a restart and show the playlist icon when a cover cannot load. The mini player also recovers on a connected display after its monitor is disconnected.
- **Fix:** Failed favorites lookups settle into a recoverable error state, and the Open Source Licenses dialog reports loading errors instead of showing an empty list.
- **Security:** Signing out blocks retained library data, pinned playlists, and saved queues until cleanup succeeds. Cleanup failures are reported, and a parked queue is retained only when signing back into the same account.
- **Security:** Context-menu Paste uses a trusted-gesture and editable-target check; the main window no longer has a generic clipboard-read permission.
- **Security:** Updater dependencies were updated to address archive-extraction vulnerabilities while retaining system proxy support.
- **UI:** Artwork blooms appear behind Now Playing, the mini player, and album, playlist, and curator headers. They move with playback, respect reduced-motion preferences, and are hidden in high-contrast mode.
- **UI:** Popovers, dialogs, drawers, notifications, and the song selection bar use consistent frosted surfaces in light and dark themes; high-contrast mode uses solid surfaces.
- **UI:** Media search suggestions show artwork and item types alongside titles; text suggestions and recent searches remain text-only.
- **UI:** Settings > About keeps the installed version and update channel visible, with runtime details and project links behind Show More. Debug Mode and Reset are grouped under Advanced, and the layout fits narrow windows.
- **UI:** Dialogs keep Tab inside, close with Escape, and return focus to the control that opened them. Keyboard shortcuts stay inactive behind dialogs.
- **UI:** Layouts work better at both sizes: wide windows use a page column up to 1180 px, text in main views stays at least 11 px, and narrow player controls no longer overlap. Up Next spacing, header buttons, and small shelves and grids are also more consistent.
- **UI:** Stations hide Shuffle and Repeat, and Play Next, Play Later, and Clear explain when they are unavailable.
- **UI:** Home refresh errors include a Try again button and a concise screen-reader status; long record label descriptions are folded behind More.
- **Codebase:** With Debug Mode on, failed Windows media control commands and media session updates are written to the log.
- **Docs:** Added MusicKit feature coverage and documented why MusicKit JS loads from Apple's servers without a pinned version, along with how Arlet limits that risk.

## ℹ️ Release Info

- **GPG Signed:** My public key is attached to every release to ensure authenticity.
- **GPG Key:** You can get my public GPG key here: https://tuxedo.rosie.run/GPG/BurntToasters_0xF2FBC20F_public.asc.
- **Code Signing:** Windows releases are fully signed using Azure Artifact Signing.
- **Windows installers:** Separate x64 and Arm64 installers are provided for their respective architectures.
