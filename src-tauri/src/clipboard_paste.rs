//! Clipboard text for the context-menu Paste action.
//!
//! The page is not granted the generic clipboard-manager read permission. This
//! single command is the only read path; the Paste menu invokes it after
//! checking that the click was trusted and the focused element is editable.
//! Those checks live in the page, so the native side also requires that the
//! user is in Arlet: a script cannot read the clipboard from the background.

use tauri_plugin_clipboard_manager::ClipboardExt;

#[cfg(windows)]
fn main_window_in_foreground(app: &tauri::AppHandle) -> bool {
    use tauri::Manager;
    use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    // E2E background windows never take focus.
    if crate::background_launch::enabled() {
        return true;
    }
    app.get_webview_window(crate::auth_popup::MAIN_WINDOW_LABEL)
        .and_then(|window| window.hwnd().ok())
        // SAFETY: takes no arguments and only returns a handle.
        .is_some_and(|hwnd| unsafe { GetForegroundWindow() } == hwnd)
}

#[cfg(not(windows))]
fn main_window_in_foreground(_app: &tauri::AppHandle) -> bool {
    true
}

#[tauri::command(async)]
pub fn paste_clipboard_text(app: tauri::AppHandle) -> Result<String, String> {
    if !main_window_in_foreground(&app) {
        return Err("Paste works only while Arlet is the active window.".to_string());
    }
    app.clipboard()
        .read_text()
        .map_err(|error| error.to_string())
}
