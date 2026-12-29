//! What tao and wry leave undone on the main window: a window procedure of our
//! own, the shown/hidden signal for the page, and the title bar drag.

use tauri::{AppHandle, WebviewWindow};

/// Sent to the page with `false` while the window is hidden or minimized and
/// `true` once it is back. Mirrors `SHOWN_EVENT` in src/platform/window.ts.
#[cfg(windows)]
const SHOWN_EVENT: &str = "arlet-window-shown";

/// Adds the window procedure. Call before the window is first shown.
pub fn install(window: &WebviewWindow) -> Result<(), String> {
    #[cfg(windows)]
    {
        win::install(window)
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Ok(())
    }
}

/// Keeps a WM_CLOSE from outside (taskkill) from destroying the hidden windows
/// that quitting, the tray and a second launch depend on. Main thread only.
pub fn keep_helper_windows_open(app: &AppHandle) {
    #[cfg(windows)]
    win::keep_helper_windows_open(app);
    #[cfg(not(windows))]
    let _ = app;
}

/// True when another app's window lies over part of this one.
pub fn is_covered(window: &WebviewWindow) -> bool {
    #[cfg(windows)]
    {
        win::is_covered(window)
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        false
    }
}

/// Starts the native window drag, or does nothing in full screen or once the
/// button is up: tao ignores every later drag if this one never begins.
/// https://github.com/tauri-apps/tao/issues/1470
#[tauri::command]
pub fn start_window_drag(window: WebviewWindow) -> Result<bool, String> {
    let full_screen = window.is_fullscreen().map_err(|error| error.to_string())?;
    if full_screen || !primary_button_down() {
        return Ok(false);
    }
    window.start_dragging().map_err(|error| error.to_string())?;
    Ok(true)
}

#[cfg(windows)]
fn primary_button_down() -> bool {
    win::primary_button_down()
}

#[cfg(not(windows))]
fn primary_button_down() -> bool {
    true
}

/// For a page that loads while the window is already out of sight.
#[tauri::command]
pub fn is_window_shown(window: WebviewWindow) -> bool {
    window.is_visible().unwrap_or(true) && !window.is_minimized().unwrap_or(false)
}

#[cfg(windows)]
mod win {
    use super::SHOWN_EVENT;
    use crate::{auth_popup, tray, window_fx};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::OnceLock;
    use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller3;
    use windows::core::BOOL;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Dwm::{
        DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS,
    };
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumThreadWindows, EnumWindows, GetClassNameW, GetSystemMetrics, GetWindowLongPtrW,
        GetWindowThreadProcessId, IsIconic, IsWindowVisible, PostMessageW, GWL_EXSTYLE,
        SIZE_MINIMIZED, SM_SWAPBUTTON, WM_APP, WM_CLOSE, WM_DISPLAYCHANGE, WM_ENTERSIZEMOVE,
        WM_EXITSIZEMOVE, WM_NCACTIVATE, WM_NCDESTROY, WM_SHOWWINDOW, WM_SIZE, WS_EX_TOOLWINDOW,
        WS_EX_TOPMOST, WS_EX_TRANSPARENT,
    };
    use windows_core::Interface;

    const SUBCLASS_ID: usize = 0x4152_4c57;
    const KEEP_OPEN_SUBCLASS_ID: usize = 0x4152_4c4b;
    // Posted to the window itself, so the work runs from the message loop and
    // never inside the Windows call that caused it.
    const WM_ARLET_SHOWN: u32 = WM_APP + 0x11;
    const WM_ARLET_RESCALE: u32 = WM_APP + 0x12;
    const WM_ARLET_MOVING: u32 = WM_APP + 0x13;
    /// Visible overlap, in pixels, before a window counts as covering.
    const COVER_OVERLAP: i32 = 4;

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static MINIMIZED: AtomicBool = AtomicBool::new(false);
    static SHOWN: AtomicBool = AtomicBool::new(false);

    pub fn install(window: &WebviewWindow) -> Result<(), String> {
        let hwnd = window.hwnd().map_err(|error| error.to_string())?;
        let _ = APP.set(window.app_handle().clone());
        // SAFETY: setup runs on the UI thread that owns `hwnd`, and the proc
        // matches the subclass signature.
        let attached = unsafe { SetWindowSubclass(hwnd, Some(main_proc), SUBCLASS_ID, 0) };
        if attached.as_bool() {
            Ok(())
        } else {
            Err("Unable to subclass the main window".to_string())
        }
    }

    fn post(hwnd: HWND, message: u32, value: usize) {
        // SAFETY: posts a plain number to a window of this thread.
        let _ = unsafe { PostMessageW(Some(hwnd), message, WPARAM(value), LPARAM(0)) };
    }

    unsafe extern "system" fn main_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        match message {
            // Without -1 Windows paints a caption over a full-screen window.
            // Remove with https://github.com/tauri-apps/tao/pull/1424.
            WM_NCACTIVATE => return DefSubclassProc(hwnd, message, wparam, LPARAM(-1)),
            WM_SHOWWINDOW => post(hwnd, WM_ARLET_SHOWN, 0),
            WM_SIZE => {
                let minimized = wparam.0 == SIZE_MINIMIZED as usize;
                if MINIMIZED.swap(minimized, Ordering::SeqCst) != minimized {
                    post(hwnd, WM_ARLET_SHOWN, 0);
                    if !minimized {
                        post(hwnd, WM_ARLET_RESCALE, 0);
                    }
                }
            }
            WM_DISPLAYCHANGE => post(hwnd, WM_ARLET_RESCALE, 0),
            WM_ENTERSIZEMOVE => post(hwnd, WM_ARLET_MOVING, 1),
            WM_EXITSIZEMOVE => post(hwnd, WM_ARLET_MOVING, 0),
            WM_ARLET_SHOWN => {
                report_shown(hwnd);
                return LRESULT(0);
            }
            WM_ARLET_RESCALE => {
                if !IsIconic(hwnd).as_bool() {
                    nudge_rasterization_scale();
                }
                return LRESULT(0);
            }
            WM_ARLET_MOVING => {
                if let Some(window) = main_window() {
                    window_fx::paint_while_moving(&window, wparam.0 != 0);
                }
                return LRESULT(0);
            }
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(main_proc), SUBCLASS_ID);
            }
            _ => {}
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }

    fn main_window() -> Option<WebviewWindow> {
        APP.get()?.get_webview_window(auth_popup::MAIN_WINDOW_LABEL)
    }

    fn report_shown(hwnd: HWND) {
        // SAFETY: state queries on this thread's own window.
        let shown = unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() };
        // A quit hides the window and asks the page to save by itself.
        if SHOWN.swap(shown, Ordering::SeqCst) == shown || tray::is_quitting() {
            return;
        }
        if let Some(app) = APP.get() {
            let _ = app.emit_to(auth_popup::MAIN_WINDOW_LABEL, SHOWN_EVENT, shown);
        }
    }

    /// WebView2 can keep an old size and scale after a restore or a display
    /// change. Remove with https://github.com/tauri-apps/wry/issues/1979.
    fn nudge_rasterization_scale() {
        let Some(window) = main_window() else { return };
        let queued = window.with_webview(|webview| {
            // SAFETY: with_webview runs on the thread that owns the controller.
            let result = unsafe {
                webview
                    .controller()
                    .cast::<ICoreWebView2Controller3>()
                    .and_then(|controller| {
                        let mut scale = 0.0;
                        controller.RasterizationScale(&mut scale)?;
                        controller.SetRasterizationScale(scale + 0.00001)?;
                        controller.SetRasterizationScale(scale)
                    })
            };
            match result {
                Ok(()) if crate::settings::debug_mode() => {
                    crate::logging::write_native_log("WebView2 rasterization scale nudged");
                }
                Ok(()) => {}
                Err(error) => crate::logging::write_native_log(&format!(
                    "Unable to nudge the WebView2 scale: {error}"
                )),
            }
        });
        if let Err(error) = queued {
            crate::logging::write_native_log(&format!("Unable to reach WebView2: {error}"));
        }
    }

    pub fn primary_button_down() -> bool {
        // SAFETY: reads system settings and key state only. The key state is
        // of the physical button, so swapped buttons are looked up.
        unsafe {
            let button = if GetSystemMetrics(SM_SWAPBUTTON) != 0 {
                VK_RBUTTON
            } else {
                VK_LBUTTON
            };
            GetAsyncKeyState(i32::from(button.0)) < 0
        }
    }

    pub fn keep_helper_windows_open(app: &AppHandle) {
        let Some(hwnd) = app
            .get_webview_window(auth_popup::MAIN_WINDOW_LABEL)
            .and_then(|window| window.hwnd().ok())
        else {
            return;
        };
        let single_instance = format!("{}-sic", app.config().identifier);
        // SAFETY: the callback only reads `single_instance` during this call,
        // and every window it subclasses belongs to this thread.
        unsafe {
            let thread = GetWindowThreadProcessId(hwnd, None);
            let _ = EnumThreadWindows(
                thread,
                Some(keep_if_helper),
                LPARAM(&single_instance as *const String as isize),
            );
        }
    }

    unsafe extern "system" fn keep_if_helper(hwnd: HWND, data: LPARAM) -> BOOL {
        let single_instance = &*(data.0 as *const String);
        let mut buffer = [0u16; 128];
        let length = GetClassNameW(hwnd, &mut buffer).max(0) as usize;
        let class = String::from_utf16_lossy(&buffer[..length]);
        if class == "Tao Thread Event Target"
            || class == "tray_icon_app"
            || &class == single_instance
        {
            let _ = SetWindowSubclass(hwnd, Some(keep_open_proc), KEEP_OPEN_SUBCLASS_ID, 0);
        }
        true.into()
    }

    unsafe extern "system" fn keep_open_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        match message {
            WM_CLOSE => return LRESULT(0),
            WM_NCDESTROY => {
                let _ = RemoveWindowSubclass(hwnd, Some(keep_open_proc), KEEP_OPEN_SUBCLASS_ID);
            }
            _ => {}
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }

    /// The part of a window that is drawn, without the invisible resize border.
    fn drawn_bounds(hwnd: HWND) -> Option<RECT> {
        let mut rect = RECT::default();
        // SAFETY: the out pointer matches the attribute's size.
        unsafe {
            DwmGetWindowAttribute(
                hwnd,
                DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut rect as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            )
        }
        .ok()
        .map(|()| rect)
    }

    struct Cover {
        own: HWND,
        bounds: RECT,
        covered: bool,
    }

    pub fn is_covered(window: &WebviewWindow) -> bool {
        let Ok(own) = window.hwnd() else { return false };
        let Some(bounds) = drawn_bounds(own) else {
            return false;
        };
        let mut cover = Cover {
            own,
            bounds,
            covered: false,
        };
        // SAFETY: `cover` outlives the call. Enumeration runs front to back
        // and stops at our window, which reports an error that means nothing.
        let _ = unsafe { EnumWindows(Some(find_cover), LPARAM(&mut cover as *mut Cover as isize)) };
        cover.covered
    }

    unsafe extern "system" fn find_cover(hwnd: HWND, data: LPARAM) -> BOOL {
        let cover = &mut *(data.0 as *mut Cover);
        if hwnd == cover.own {
            return false.into();
        }
        // Topmost windows are the taskbar, flyouts and overlays.
        let skipped = WS_EX_TOPMOST.0 | WS_EX_TOOLWINDOW.0 | WS_EX_TRANSPARENT.0;
        if !IsWindowVisible(hwnd).as_bool()
            || IsIconic(hwnd).as_bool()
            || GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & skipped != 0
        {
            return true.into();
        }
        // Suspended apps and other virtual desktops are visible but cloaked.
        let mut cloaked = 0u32;
        let _ = DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        );
        if cloaked == 0 {
            if let Some(other) = drawn_bounds(hwnd) {
                let width = other.right.min(cover.bounds.right) - other.left.max(cover.bounds.left);
                let height =
                    other.bottom.min(cover.bounds.bottom) - other.top.max(cover.bounds.top);
                if width > COVER_OVERLAP && height > COVER_OVERLAP {
                    cover.covered = true;
                    return false.into();
                }
            }
        }
        true.into()
    }
}
