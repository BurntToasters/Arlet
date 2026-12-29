//! Clipboard access, for Paste and for Arlet's copy actions.
//!
//! The page is not granted the generic clipboard-manager read permission. This
//! single command is the only read path; the Paste menu invokes it after
//! checking that the click was trusted and the focused element is editable.
//! Those checks live in the page, so the native side also requires that the
//! user is in Arlet: a script cannot read the clipboard from the background.
//! Writes go through the plugin's `write_text`, held to the same rule and to a
//! size limit, so a script cannot swap the clipboard behind another program.

use tauri::ipc::{Invoke, InvokeBody};
use tauri::plugin::{Plugin, TauriPlugin};
use tauri::{Manager, RunEvent, Wry};
use tauri_plugin_clipboard_manager::ClipboardExt;

/// Far above a link or a support report.
const MAX_COPY_BYTES: usize = 256 * 1024;

#[cfg(windows)]
fn main_window_in_foreground(app: &tauri::AppHandle) -> bool {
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

/// Wraps the clipboard plugin so every call from the page is checked first. The
/// plugin uses only the hooks forwarded here.
struct GuardedClipboard(TauriPlugin<Wry>);

pub fn plugin() -> impl Plugin<Wry> {
    GuardedClipboard(tauri_plugin_clipboard_manager::init())
}

fn copy_refusal(app: &tauri::AppHandle, payload: &InvokeBody) -> Option<&'static str> {
    if !main_window_in_foreground(app) {
        return Some("Copy works only while Arlet is the active window.");
    }
    let too_large = match payload {
        InvokeBody::Json(value) => value
            .get("text")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|text| text.len() > MAX_COPY_BYTES),
        InvokeBody::Raw(bytes) => bytes.len() > MAX_COPY_BYTES,
    };
    too_large.then_some("That is too much text to copy.")
}

impl Plugin<Wry> for GuardedClipboard {
    fn name(&self) -> &'static str {
        self.0.name()
    }

    fn initialize(
        &mut self,
        app: &tauri::AppHandle,
        config: serde_json::Value,
    ) -> Result<(), Box<dyn std::error::Error>> {
        self.0.initialize(app, config)
    }

    fn on_event(&mut self, app: &tauri::AppHandle, event: &RunEvent) {
        self.0.on_event(app, event);
    }

    fn extend_api(&mut self, invoke: Invoke<Wry>) -> bool {
        let app = invoke.message.webview_ref().app_handle();
        if let Some(reason) = copy_refusal(app, invoke.message.payload()) {
            invoke.resolver.reject(reason);
            return true;
        }
        self.0.extend_api(invoke)
    }
}
