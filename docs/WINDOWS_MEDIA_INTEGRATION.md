# Windows Media Integration

Arlet uses Windows System Media Transport Controls (SMTC) on Windows 10
22H2 (build 19045) and newer, including Windows 11.

## Target design (from `docs/history/plan.md` sections 11.2 and 12)

A narrow Rust adapter (`src-tauri/src/windows_media.rs`) bridges the
frontend and Windows SMTC. The frontend stays the source of truth for
MusicKit playback; Rust never owns a second playback state machine.

```text
frontend normalized state ──command/event──▶ Rust WindowsMediaSession ──WinRT──▶ SMTC
hardware key / system command ──▶ Rust ──event──▶ PlaybackController ──▶ MusicKit player
```

## Required behaviors (acceptance for Milestone 4)

- System Play resumes MusicKit; Pause pauses; Next/Previous follow the app queue.
- Now-playing metadata (title, artist, album, artwork) updates quickly on
  track transition; stale artwork is cleared on logout/stop.
- Hardware media keys work while the app is unfocused.
- App volume and system media state do not fight each other.
- Repeat and shuffle remain MusicKit-owned. Native requests are sent to
  MusicKit, and SMTC shows the state MusicKit reports back.

Supported system actions:

- Play and Pause
- Next and Previous
- Seek from the timeline (`PlaybackPositionChangeRequested`)
- Shuffle and repeat requests (`ShuffleEnabledChangeRequested`,
  `AutoRepeatModeChangeRequested`)
- Track title, artist, album, and HTTPS artwork
- Playing, paused, and stopped status

Event contract (Rust emits, `src/app/App.tsx` routes):

| Event                   | Payload                             | Frontend action                               |
| ----------------------- | ----------------------------------- | --------------------------------------------- |
| `windows-media-control` | `play`, `pause`, `next`, `previous` | play, pause, next, previous                   |
| `windows-media-seek`    | seconds                             | `controller.seek`, clamped to `[0, duration]` |
| `windows-media-shuffle` | boolean                             | `controller.setShuffleMode`                   |
| `windows-media-repeat`  | `off`, `all`, `one`                 | `controller.setRepeatMode`                    |

Rust drops seek requests that are negative, non-finite, or arrive before a
timeline has published a duration. The frontend drops them again, and ignores
seek, shuffle, and repeat requests until MusicKit is ready.
`windows-media-control` has no such check: it calls the controller, and a
failure is logged. Shuffle and repeat go out through the payload (`shuffle`,
`repeat`), read from MusicKit state.

## Playback status

MusicKit reports loading, buffering, and seeking as one `loading` state. It is
shown as playing, with Pause enabled, while a play is under way: the song was
playing before it, the latest transport press since it stopped was Play, or a
song or restored queue was started. A media key, the tray, and the taskbar
button then pause it. A seek in a paused song stays paused, and a failed or
stopped player clears the session. From pause, picking the current song again
or starting a station reads as paused until it plays or the song or queue
changes.

## Timeline

A zero duration (a live stream) removes the timeline, and so does clearing the
session. Windows drops a timeline sent before the session exists, and a paused
song never ticks, so the page also sends the current timeline after each
session update. That is how a restored queue shows its position before Play.

Seek availability comes from the timeline's min and max seek range, which
Arlet publishes with each timeline update. The `windows` 0.62 bindings expose
no separate "playback position enabled" or repeat/shuffle capability setter,
so none is set. Whether Windows shows the scrubber and shuffle/repeat buttons
on a given build is verified only on hardware (see `docs/TESTING.md`).

## System events

`src-tauri/src/system_events.rs` pauses through the same
`windows-media-control` event when:

- the system suspends;
- closing the lid turns the display off. A display-off more than 5 seconds
  after the lid shut does not count, so a docked laptop keeps playing when its
  monitor times out;
- the output device in use is unplugged or deactivated while playing. Windows
  may name the new default before it deactivates the old device, so a device
  that goes away within 3 seconds of being left counts too. Switching the
  default by hand leaves the old device active and does not pause.

A screen lock never pauses. The audio callbacks only forward each event to a
watcher thread, because Windows forbids blocking work inside them.

## Tray and window

The tray's Play/Pause item emits the same `windows-media-control` event, with
`pause` while playing and `play` otherwise, so one frontend path handles both.

The `trayIcon` setting (on by default) shows the tray icon and makes closing
the main window hide it instead of quitting. Left-clicking the icon shows or
hides the window, right-click opens the menu, and a second launch shows the
window too. Tray Quit saves the window geometry before exiting. With the
setting off there is no icon and closing the window quits.

Arlet clears SMTC metadata, artwork, and timeline when playback stops, the
current track is removed, the user signs out, or the native window is
destroyed. Artwork is best effort; text metadata remains visible when artwork
cannot load. If registering one of the four SMTC handlers fails, the ones
already added are removed, so the retry on the next update cannot make one key
press act twice.

The NSIS installer rejects Windows builds below 19045. Direct executable
launches use the same native build guard before WebView2 creation.

## Test surfaces

The transport E2E scenario reads the session back through Windows'
`GlobalSystemMediaTransportControlsSessionManager` and checks status, the
Play and Pause buttons, and the timeline. The lid and audio-device decisions
have Rust tests.

By hand: standard keyboard media keys, Bluetooth headset controls, the Windows
volume flyout/system media surface, lock/unlock, minimized-app playback,
unplugging headphones, and closing the lid with and without an external
display.
