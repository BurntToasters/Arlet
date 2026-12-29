//! System tray: playback commands, Show, and Quit. Shown while the `trayIcon`
//! setting is on, which also makes closing the window hide to the tray. The
//! playback items reuse the SMTC `windows-media-control` event so the
//! frontend has one path for both.

use crate::{
    app_paths, auth_popup, mini_player, settings, window_proc, window_state, windows_media,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

const TRAY_ID: &str = "arlet-tray";
const ID_PLAY_PAUSE: &str = "tray-play-pause";
const ID_NEXT: &str = "tray-next";
const ID_PREVIOUS: &str = "tray-previous";
const ID_SHOW: &str = "tray-show";
const ID_QUIT: &str = "tray-quit";
const APP_NAME: &str = "Arlet";
/// Windows keeps tray tooltips to 128 units including the terminating NUL.
const TOOLTIP_MAX_UNITS: usize = 127;
/// Last tooltip set, so a rebuilt tray keeps showing the current song.
static TOOLTIP: Mutex<String> = Mutex::new(String::new());

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrayAction {
    PlayPause,
    Next,
    Previous,
    Show,
    Quit,
}

pub fn menu_action(id: &str) -> Option<TrayAction> {
    match id {
        ID_PLAY_PAUSE => Some(TrayAction::PlayPause),
        ID_NEXT => Some(TrayAction::Next),
        ID_PREVIOUS => Some(TrayAction::Previous),
        ID_SHOW => Some(TrayAction::Show),
        ID_QUIT => Some(TrayAction::Quit),
        _ => None,
    }
}

/// The SMTC control a Play/Pause toggle sends: pause while playing, else play.
pub fn play_pause_control(playing: bool) -> &'static str {
    if playing {
        "pause"
    } else {
        "play"
    }
}

/// Set before a tray Quit so the close handler lets the window close.
static QUITTING: AtomicBool = AtomicBool::new(false);
/// Set while the tray icon exists; without it a hidden window cannot return.
static INSTALLED: AtomicBool = AtomicBool::new(false);

/// Closing hides to the tray only while the tray is on and its icon exists,
/// and never during a tray Quit or a settings reset, which must really close.
pub fn hides_on_close(
    tray_icon: bool,
    tray_installed: bool,
    quitting: bool,
    reset_pending: bool,
) -> bool {
    tray_icon && tray_installed && !quitting && !reset_pending
}

pub fn should_hide_on_close() -> bool {
    hides_on_close(
        settings::tray_icon(),
        INSTALLED.load(Ordering::SeqCst),
        QUITTING.load(Ordering::SeqCst),
        settings::reset_pending(),
    )
}

/// True once Arlet is quitting.
pub fn is_quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

/// True while the tray icon exists.
pub fn is_installed() -> bool {
    INSTALLED.load(Ordering::SeqCst)
}

/// Handles another launch handed over by the single-instance plugin.
pub fn on_second_launch(app: &AppHandle) {
    // This process is about to exit and the new one already has, so a window
    // shown now would leave nothing running. Start again after the save.
    if QUIT_REQUESTED.load(Ordering::SeqCst) {
        RELAUNCH.store(true, Ordering::SeqCst);
    } else {
        show_main_window(app);
    }
}

/// Restores a hidden or minimized main window and brings it forward.
pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(auth_popup::MAIN_WINDOW_LABEL) {
        let was_hidden = !window.is_visible().unwrap_or(true);
        let _ = window.unminimize();
        // A hidden window keeps its place when its monitor goes away.
        if was_hidden
            && !window.is_maximized().unwrap_or(false)
            && !window.is_fullscreen().unwrap_or(false)
            && !mini_player::is_active()
        {
            window_state::keep_reachable(&window);
        }
        let _ = window.show();
        // An E2E background launch shows the window without taking focus.
        if !crate::background_launch::enabled() {
            let _ = window.set_focus();
        }
    }
}

/// Left-click hides a shown window and shows a hidden or minimized one.
pub fn toggle_hides(visible: bool, minimized: bool) -> bool {
    visible && !minimized
}

fn toggle_main_window(app: &AppHandle) {
    let Some(window) = app.get_webview_window(auth_popup::MAIN_WINDOW_LABEL) else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    let minimized = window.is_minimized().unwrap_or(false);
    // A window behind another is brought forward, not hidden.
    if toggle_hides(visible, minimized) && !window_proc::is_covered(&window) {
        let _ = window.hide();
    } else {
        show_main_window(app);
    }
}

/// Set between the two releases of a double-click.
static DOUBLE_CLICKED: AtomicBool = AtomicBool::new(false);

/// A double-click reports a release, a double-click and a second release. The
/// second one shows the window, so it cannot hide what the first brought up.
fn on_icon_event(app: &AppHandle, event: TrayIconEvent) {
    match event {
        TrayIconEvent::DoubleClick {
            button: MouseButton::Left,
            ..
        } => DOUBLE_CLICKED.store(true, Ordering::SeqCst),
        TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state,
            ..
        } => match button_state {
            MouseButtonState::Down => DOUBLE_CLICKED.store(false, Ordering::SeqCst),
            MouseButtonState::Up => {
                if DOUBLE_CLICKED.swap(false, Ordering::SeqCst) {
                    show_main_window(app);
                } else {
                    toggle_main_window(app);
                }
            }
        },
        _ => {}
    }
}

/// Sent to the page before Arlet exits, so it can save the queue position.
pub const BEFORE_QUIT_EVENT: &str = "arlet-before-quit";
/// Longest wait for the page to confirm it saved; a dead page never answers.
const QUIT_SAVE_TIMEOUT: Duration = Duration::from_millis(1500);
/// Longer limit while the page says a playlist save is running.
const QUIT_SAVE_EXTENDED_TIMEOUT: Duration = Duration::from_millis(10_000);
/// Records that a playlist save was cut off, for the next start to report.
const PLAYLIST_SAVE_CUTOFF_FILE: &str = "playlist-save-cutoff";
static QUIT_REQUESTED: AtomicBool = AtomicBool::new(false);
static QUIT_READY: AtomicBool = AtomicBool::new(false);
/// Set when Arlet is opened again while it quits.
static RELAUNCH: AtomicBool = AtomicBool::new(false);
/// True while the page reports a playlist save in progress.
static PLAYLIST_SAVE_ACTIVE: AtomicBool = AtomicBool::new(false);

/// The page reports when a playlist save starts and ends.
#[tauri::command]
pub fn set_playlist_save_active(app: AppHandle, active: bool) {
    PLAYLIST_SAVE_ACTIVE.store(active, Ordering::SeqCst);
    if !active {
        clear_playlist_save_cutoff(&app);
    }
}

/// Clears a stale save flag when a fresh page loads.
pub fn reset_playlist_save_active() {
    PLAYLIST_SAVE_ACTIVE.store(false, Ordering::SeqCst);
}

fn playlist_save_cutoff_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app_paths::data_dir(app)?.join(PLAYLIST_SAVE_CUTOFF_FILE))
}

fn clear_playlist_save_cutoff(app: &AppHandle) {
    let Ok(path) = playlist_save_cutoff_path(app) else {
        return;
    };
    match std::fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => crate::logging::write_native_log(&format!(
            "Unable to clear the playlist save notice: {error}"
        )),
    }
}

fn mark_playlist_save_cutoff(app: &AppHandle) {
    let Ok(directory) = app_paths::data_dir(app) else {
        crate::logging::write_native_log("Playlist save notice path is unavailable");
        return;
    };
    if let Err(error) = std::fs::create_dir_all(&directory) {
        crate::logging::write_native_log(&format!(
            "Unable to create the playlist save notice folder: {error}"
        ));
        return;
    }
    if let Err(error) = std::fs::write(directory.join(PLAYLIST_SAVE_CUTOFF_FILE), b"1") {
        crate::logging::write_native_log(&format!(
            "Unable to record the interrupted playlist save: {error}"
        ));
    }
}

/// Records a cutoff reported by the page, such as a reset while saving.
#[tauri::command]
pub fn note_playlist_save_cutoff(app: AppHandle) {
    mark_playlist_save_cutoff(&app);
}

/// Returns true once when a previous exit cut off a playlist save.
#[tauri::command]
pub fn take_playlist_save_notice(app: AppHandle) -> Result<bool, String> {
    let path = playlist_save_cutoff_path(&app)?;
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

/// Quits after the page has saved. The page's own unload save is fire and
/// forget and is lost when the process exits first, so a quit while playing
/// used to drop up to 30 seconds of position.
pub fn request_quit(app: &AppHandle) {
    if QUIT_REQUESTED.swap(true, Ordering::SeqCst) {
        return;
    }
    QUITTING.store(true, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window(auth_popup::MAIN_WINDOW_LABEL) {
        window_state::persist(&window.as_ref().window());
        // Quitting looks immediate while the page saves in the background.
        let _ = window.hide();
    }
    let asked = ask_page_to_save(app);
    let handle = app.clone();
    std::thread::spawn(move || {
        let started = Instant::now();
        let base_deadline = started + QUIT_SAVE_TIMEOUT;
        let extended_deadline = started + QUIT_SAVE_EXTENDED_TIMEOUT;
        let mut extended = false;
        while asked && !QUIT_READY.load(Ordering::SeqCst) {
            if PLAYLIST_SAVE_ACTIVE.load(Ordering::SeqCst) {
                extended = true;
            }
            let deadline = if extended {
                extended_deadline
            } else {
                base_deadline
            };
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        // Only a save the page said was running can reach this limit.
        if asked
            && !QUIT_READY.load(Ordering::SeqCst)
            && extended
            && PLAYLIST_SAVE_ACTIVE.load(Ordering::SeqCst)
        {
            mark_playlist_save_cutoff(&handle);
        }
        // Decided on the main thread, where second launches are handled, so
        // none can slip in between the check and the exit.
        let finishing = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if RELAUNCH.load(Ordering::SeqCst) {
                finishing.request_restart();
            } else {
                finishing.exit(0);
            }
        });
    });
}

/// Emits the save request; false when no page can receive it.
fn ask_page_to_save(app: &AppHandle) -> bool {
    QUIT_READY.store(false, Ordering::SeqCst);
    app.emit_to(auth_popup::MAIN_WINDOW_LABEL, BEFORE_QUIT_EVENT, ())
        .is_ok()
}

/// Identifies the shutdown subclass on the main window.
#[cfg(windows)]
const SESSION_SUBCLASS_ID: usize = 0x4152_4c53;
#[cfg(windows)]
static SESSION_APP: std::sync::OnceLock<AppHandle> = std::sync::OnceLock::new();

/// Has the page save when Windows shuts down or signs out. The event loop ends
/// the process on WM_ENDSESSION without the quit path, so the question Windows
/// asks first is the only chance.
pub fn watch_session_end(window: &WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Shell::SetWindowSubclass;
        let hwnd = window.hwnd().map_err(|error| error.to_string())?;
        let _ = SESSION_APP.set(window.app_handle().clone());
        // SAFETY: setup runs on the UI thread that owns `hwnd`, and the proc
        // matches the subclass signature.
        let attached =
            unsafe { SetWindowSubclass(hwnd, Some(session_end_proc), SESSION_SUBCLASS_ID, 0) };
        if !attached.as_bool() {
            return Err("Unable to subclass the main window".to_string());
        }
    }
    #[cfg(not(windows))]
    let _ = window;
    Ok(())
}

/// Window proc for the shutdown subclass. Windows calls it on the UI thread.
#[cfg(windows)]
unsafe extern "system" fn session_end_proc(
    hwnd: windows::Win32::Foundation::HWND,
    message: u32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
    _subclass_id: usize,
    _ref_data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{WM_NCDESTROY, WM_QUERYENDSESSION};
    if message == WM_QUERYENDSESSION {
        if let Some(app) = SESSION_APP.get() {
            save_before_session_end(app);
        }
    } else if message == WM_NCDESTROY {
        // SAFETY: removes this proc from the window that is being destroyed.
        unsafe {
            let _ = RemoveWindowSubclass(hwnd, Some(session_end_proc), SESSION_SUBCLASS_ID);
        }
    }
    // SAFETY: forwards to the rest of the chain, which agrees to the shutdown.
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

/// Saves the window geometry and waits briefly for the page. It always
/// returns, so a dead page never holds up the shutdown.
#[cfg(windows)]
fn save_before_session_end(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(auth_popup::MAIN_WINDOW_LABEL) {
        window_state::persist(&window.as_ref().window());
    }
    // A quit already under way has asked the page; only wait for its answer.
    if !QUIT_REQUESTED.load(Ordering::SeqCst) && !ask_page_to_save(app) {
        return;
    }
    pump_messages_until(QUIT_SAVE_TIMEOUT, || QUIT_READY.load(Ordering::SeqCst));
    if !QUIT_READY.load(Ordering::SeqCst) && PLAYLIST_SAVE_ACTIVE.load(Ordering::SeqCst) {
        mark_playlist_save_cutoff(app);
    }
}

/// Runs the UI thread's messages until `done` or the timeout. The page's save
/// reaches Arlet as messages to this thread, so a plain wait would block it.
#[cfg(windows)]
fn pump_messages_until(timeout: Duration, done: impl Fn() -> bool) {
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, PeekMessageW, PostQuitMessage, TranslateMessage, MSG, PM_REMOVE, WM_QUIT,
    };
    let deadline = Instant::now() + timeout;
    let mut message = MSG::default();
    while !done() && Instant::now() < deadline {
        // SAFETY: `message` is a valid out pointer for this thread's queue.
        if !unsafe { PeekMessageW(&mut message, None, 0, 0, PM_REMOVE) }.as_bool() {
            std::thread::sleep(Duration::from_millis(5));
            continue;
        }
        if message.message == WM_QUIT {
            // SAFETY: puts the quit request back for the outer loop.
            unsafe { PostQuitMessage(message.wParam.0 as i32) };
            return;
        }
        // SAFETY: `message` was just filled by PeekMessageW on this thread.
        unsafe {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
}

/// The page saved and Arlet may exit now.
#[tauri::command]
pub fn quit_ready() {
    QUIT_READY.store(true, Ordering::SeqCst);
}

/// Quits Arlet once the page has saved its queue.
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    request_quit(&app);
}

fn quit(app: &AppHandle) {
    request_quit(app);
}

fn handle_menu(app: &AppHandle, id: &str) {
    match menu_action(id) {
        Some(TrayAction::PlayPause) => {
            let control = play_pause_control(windows_media::is_playing());
            let _ = app.emit_to(
                auth_popup::MAIN_WINDOW_LABEL,
                "windows-media-control",
                control,
            );
        }
        Some(TrayAction::Next) => {
            let _ = app.emit_to(
                auth_popup::MAIN_WINDOW_LABEL,
                "windows-media-control",
                "next",
            );
        }
        Some(TrayAction::Previous) => {
            let _ = app.emit_to(
                auth_popup::MAIN_WINDOW_LABEL,
                "windows-media-control",
                "previous",
            );
        }
        Some(TrayAction::Show) => show_main_window(app),
        Some(TrayAction::Quit) => quit(app),
        None => {}
    }
}

/// Tooltip for the current song. Cut to the Windows limit on a character
/// boundary, so a long title never reaches the OS overlong.
pub fn now_playing_tooltip(title: &str, artist: &str) -> String {
    let title = title.trim();
    let artist = artist.trim();
    let text = if title.is_empty() {
        APP_NAME.to_string()
    } else if artist.is_empty() {
        title.to_string()
    } else {
        format!("{title} — {artist}")
    };
    truncate_utf16(&text, TOOLTIP_MAX_UNITS)
}

/// Keeps the longest prefix of `text` that fits in `max_units` UTF-16 units.
fn truncate_utf16(text: &str, max_units: usize) -> String {
    let mut units = 0;
    let mut end = 0;
    for (index, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > max_units {
            break;
        }
        end = index + ch.len_utf8();
    }
    text[..end].to_string()
}

fn current_tooltip() -> String {
    TOOLTIP
        .lock()
        .ok()
        .map(|text| text.clone())
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| APP_NAME.to_string())
}

/// Shows the current song in the tray tooltip. Does nothing without a tray.
pub fn set_now_playing(app: &AppHandle, title: &str, artist: &str) {
    set_tooltip(app, now_playing_tooltip(title, artist));
}

/// Restores the plain app name once playback is cleared.
pub fn clear_now_playing(app: &AppHandle) {
    set_tooltip(app, APP_NAME.to_string());
}

fn set_tooltip(app: &AppHandle, text: String) {
    if let Ok(mut last) = TOOLTIP.lock() {
        *last = text.clone();
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(tray) = handle.tray_by_id(TRAY_ID) {
            if let Err(error) = tray.set_tooltip(Some(text)) {
                crate::logging::write_native_log(&format!(
                    "Unable to update the tray tooltip: {error}"
                ));
            }
        }
    });
}

/// Builds the tray icon unless it already exists, so a WebView2 recovery or
/// a repeated settings save never adds a duplicate.
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    if app.tray_by_id(TRAY_ID).is_some() {
        INSTALLED.store(true, Ordering::SeqCst);
        return Ok(());
    }
    let play_pause = MenuItem::with_id(app, ID_PLAY_PAUSE, "Play/Pause", true, None::<&str>)?;
    let next = MenuItem::with_id(app, ID_NEXT, "Next", true, None::<&str>)?;
    let previous = MenuItem::with_id(app, ID_PREVIOUS, "Previous", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let show = MenuItem::with_id(app, ID_SHOW, "Show Arlet", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, ID_QUIT, "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[&play_pause, &next, &previous, &separator, &show, &quit_item],
    )?;
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip(current_tooltip())
        .menu(&menu)
        // Left-click toggles the window; the menu opens on right-click only.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| on_icon_event(tray.app_handle(), event));
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    window_proc::keep_helper_windows_open(app);
    INSTALLED.store(true, Ordering::SeqCst);
    Ok(())
}

/// Removes the tray icon. A window hidden in the tray is shown first, since
/// nothing could bring it back afterwards.
pub fn remove(app: &AppHandle) {
    INSTALLED.store(false, Ordering::SeqCst);
    show_main_window(app);
    let _ = app.remove_tray_by_id(TRAY_ID);
}

/// Applies the `trayIcon` setting on the main thread, where tray icons live.
pub fn apply(app: &AppHandle, enabled: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if enabled {
            if let Err(error) = install(&handle) {
                crate::logging::write_native_log(&format!(
                    "Unable to create the tray icon: {error}"
                ));
            }
        } else if INSTALLED.load(Ordering::SeqCst) {
            remove(&handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{hides_on_close, menu_action, play_pause_control, toggle_hides, TrayAction};

    fn hides(tray_icon: bool, installed: bool, quitting: bool, reset: bool) -> bool {
        hides_on_close(tray_icon, installed, quitting, reset)
    }

    // Failure mode: tray items route to the wrong command or unknown ids
    // trigger an action.
    #[test]
    fn menu_ids_map_to_actions() {
        assert_eq!(menu_action("tray-play-pause"), Some(TrayAction::PlayPause));
        assert_eq!(menu_action("tray-next"), Some(TrayAction::Next));
        assert_eq!(menu_action("tray-previous"), Some(TrayAction::Previous));
        assert_eq!(menu_action("tray-show"), Some(TrayAction::Show));
        assert_eq!(menu_action("tray-quit"), Some(TrayAction::Quit));
        assert_eq!(menu_action("tray-unknown"), None);
        assert_eq!(menu_action(""), None);
    }

    #[test]
    fn play_pause_item_sends_the_opposite_of_playback_state() {
        assert_eq!(play_pause_control(true), "pause");
        assert_eq!(play_pause_control(false), "play");
    }

    // Failure modes: with the tray on the app cannot be quit or the reset
    // restart hides; with the tray off closing hides with no icon.
    #[test]
    fn close_hides_only_while_enabled_and_not_quitting_or_resetting() {
        assert!(hides(true, true, false, false));
        assert!(!hides(false, true, false, false));
        assert!(!hides(true, false, false, false));
        assert!(!hides(true, true, true, false));
        assert!(!hides(true, true, false, true));
    }

    // Failure mode: left-click does not toggle the window.
    #[test]
    fn left_click_hides_only_a_shown_window() {
        assert!(toggle_hides(true, false));
        assert!(!toggle_hides(true, true));
        assert!(!toggle_hides(false, false));
        assert!(!toggle_hides(false, true));
    }
}
