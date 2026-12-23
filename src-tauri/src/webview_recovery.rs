//! Recovers the main window when a WebView2 process dies. Without this a
//! renderer crash leaves a blank frameless window with no way back.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recovery {
    Reload,
    ReloadIfStuck,
    Restart,
    Ignore,
}

/// Renderer crashes within this window count toward the loop guard.
pub const CRASH_WINDOW: Duration = Duration::from_secs(60);
pub const MAX_RELOADS_PER_WINDOW: usize = 3;

/// Maps `COREWEBVIEW2_PROCESS_FAILED_KIND` values to an action. Frame,
/// GPU, and utility process failures are recovered by WebView2 itself.
pub fn recovery_for_kind(kind: i32) -> Recovery {
    match kind {
        // BROWSER_PROCESS_EXITED: the webview is gone; only a restart helps.
        0 => Recovery::Restart,
        // RENDER_PROCESS_EXITED.
        1 => Recovery::Reload,
        // RENDER_PROCESS_UNRESPONSIVE: a busy system raises it too.
        2 => Recovery::ReloadIfStuck,
        _ => Recovery::Ignore,
    }
}

/// Browser-process restarts allowed in a row before Arlet gives up.
pub const MAX_RESTARTS: u32 = 3;
/// Carries the restart count into the relaunched process.
pub const RESTART_COUNT_ENV: &str = "ARLET_WEBVIEW_RESTARTS";

/// Next restart count, or `None` once WebView2 keeps dying soon after
/// launch. A process that ran longer than `CRASH_WINDOW` starts over at 1.
pub fn next_restart_count(previous: u32, uptime: Duration) -> Option<u32> {
    let count = if uptime < CRASH_WINDOW {
        previous + 1
    } else {
        1
    };
    (count <= MAX_RESTARTS).then_some(count)
}

/// Unresponsive reports that must follow one another before a reload.
pub const HANG_REPORTS: u32 = 3;
/// WebView2 repeats the report while the page stays stuck, so a longer quiet
/// means it recovered.
pub const HANG_REPORT_GAP: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct HangWatch {
    reports: u32,
    last: Option<Instant>,
}

impl HangWatch {
    /// True once the page has stayed stuck long enough to reload it.
    pub fn report(&mut self, now: Instant) -> bool {
        if self
            .last
            .is_some_and(|last| now.duration_since(last) > HANG_REPORT_GAP)
        {
            self.reports = 0;
        }
        self.last = Some(now);
        self.reports += 1;
        if self.reports < HANG_REPORTS {
            return false;
        }
        *self = Self::default();
        true
    }
}

/// How the main window comes up.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StartWindow {
    Shown,
    Minimized,
    Hidden,
}

/// Carries the window's visibility into a crash restart.
pub const RESTART_WINDOW_ENV: &str = "ARLET_RESTART_WINDOW";

impl StartWindow {
    pub fn from_env_value(value: &str) -> Option<Self> {
        match value {
            "shown" => Some(Self::Shown),
            "minimized" => Some(Self::Minimized),
            "hidden" => Some(Self::Hidden),
            _ => None,
        }
    }

    fn env_value(self) -> &'static str {
        match self {
            Self::Shown => "shown",
            Self::Minimized => "minimized",
            Self::Hidden => "hidden",
        }
    }

    #[cfg(windows)]
    fn of(window: &tauri::WebviewWindow) -> Self {
        if !window.is_visible().unwrap_or(true) {
            Self::Hidden
        } else if window.is_minimized().unwrap_or(false) {
            Self::Minimized
        } else {
            Self::Shown
        }
    }
}

/// Restarts Arlet, or gives up once WebView2 keeps dying soon after launch.
#[cfg(windows)]
fn restart_after_failure(window: &tauri::WebviewWindow, previous_restarts: u32, started: Instant) {
    use tauri::Manager;
    let app = window.app_handle();
    match next_restart_count(previous_restarts, started.elapsed()) {
        Some(count) => {
            // The relaunched process inherits these.
            std::env::set_var(RESTART_COUNT_ENV, count.to_string());
            std::env::set_var(RESTART_WINDOW_ENV, StartWindow::of(window).env_value());
            app.request_restart();
        }
        None => {
            crate::commands::show_error_dialog(
                "Arlet's web view keeps closing right after it starts. \
                 Try reinstalling the Microsoft Edge WebView2 Runtime.",
            );
            app.exit(1);
        }
    }
}

#[cfg(windows)]
fn reload_after_renderer_failure(window: tauri::WebviewWindow) {
    let recovery_window = window.clone();
    if let Err(error) = window.run_on_main_thread(move || {
        if let Err(error) = crate::mini_player::restore_after_renderer_failure(&recovery_window) {
            let message = format!("Unable to restore mini player before renderer reload: {error}");
            eprintln!("{message}");
            crate::logging::write_native_log(&message);
        }

        if let Err(error) = recovery_window.with_webview(|webview| unsafe {
            match webview.controller().CoreWebView2() {
                Ok(core) => {
                    if let Err(error) = core.Reload() {
                        let message = format!("Unable to reload the recovered WebView2: {error}");
                        eprintln!("{message}");
                        crate::logging::write_native_log(&message);
                    }
                }
                Err(error) => {
                    let message = format!("Unable to access WebView2 for recovery reload: {error}");
                    eprintln!("{message}");
                    crate::logging::write_native_log(&message);
                }
            }
        }) {
            let message = format!("Unable to queue the renderer recovery reload: {error}");
            eprintln!("{message}");
            crate::logging::write_native_log(&message);
        }
    }) {
        let message = format!("Unable to schedule renderer recovery: {error}");
        eprintln!("{message}");
        crate::logging::write_native_log(&message);
    }
}

/// Stops reloading once a page crashes repeatedly (a crash loop).
#[derive(Default)]
pub struct CrashGuard {
    reloads: VecDeque<Instant>,
}

impl CrashGuard {
    pub fn allow_reload(&mut self, now: Instant) -> bool {
        while self
            .reloads
            .front()
            .is_some_and(|at| now.duration_since(*at) > CRASH_WINDOW)
        {
            self.reloads.pop_front();
        }
        if self.reloads.len() >= MAX_RELOADS_PER_WINDOW {
            return false;
        }
        self.reloads.push_back(now);
        true
    }
}

/// Registers the ProcessFailed handler on the main window's WebView2.
#[cfg(windows)]
pub fn install(window: &tauri::WebviewWindow) -> Result<(), String> {
    use std::sync::Mutex;
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PROCESS_FAILED_KIND;
    use webview2_com::ProcessFailedEventHandler;

    let started = Instant::now();
    let previous_restarts = std::env::var(RESTART_COUNT_ENV)
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .unwrap_or(0);
    let recovery_window = window.clone();
    window
        .with_webview(move |webview| {
            let guard = Mutex::new(CrashGuard::default());
            let hang = Mutex::new(HangWatch::default());
            let handler = ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                unsafe { args.ProcessFailedKind(&mut kind)? };
                let mut action = recovery_for_kind(kind.0);
                if action == Recovery::ReloadIfStuck
                    && hang
                        .lock()
                        .is_ok_and(|mut hang| hang.report(Instant::now()))
                {
                    action = Recovery::Reload;
                }
                // A page that keeps crashing is not fixed by another reload.
                if action == Recovery::Reload
                    && !guard
                        .lock()
                        .is_ok_and(|mut guard| guard.allow_reload(Instant::now()))
                {
                    action = Recovery::Restart;
                }
                let message = format!("WebView2 process failed (kind {}): {action:?}", kind.0);
                eprintln!("{message}");
                // Written even with Debug Mode off when Arlet must recover:
                // like a native crash, nothing else would record that
                // WebView2 died. Failures WebView2 recovers itself (utility,
                // GPU, frame) are routine and stay behind Debug Mode.
                if matches!(action, Recovery::Reload | Recovery::Restart)
                    || crate::settings::debug_mode()
                {
                    crate::logging::write_native_log(&message);
                }
                match action {
                    Recovery::Reload => {
                        if sender.is_some() {
                            reload_after_renderer_failure(recovery_window.clone());
                        }
                    }
                    Recovery::Restart => {
                        restart_after_failure(&recovery_window, previous_restarts, started);
                    }
                    Recovery::ReloadIfStuck | Recovery::Ignore => {}
                }
                Ok(())
            }));
            unsafe {
                if let Ok(core) = webview.controller().CoreWebView2() {
                    let mut token = Default::default();
                    if let Err(error) = core.add_ProcessFailed(&handler, &mut token) {
                        crate::logging::write_native_log(&format!(
                            "Unable to watch WebView2 process failures: {error}"
                        ));
                    }
                }
            }
        })
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
pub fn install(_window: &tauri::WebviewWindow) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Failure modes: a renderer crash leaves a blank window; a browser
    // process exit is "recovered" by reloading a webview that no longer
    // exists; GPU or iframe failures (which WebView2 recovers itself)
    // reload the whole app; a page that crashes on load reloads forever.
    #[test]
    fn maps_process_failures_to_recovery() {
        assert_eq!(recovery_for_kind(0), Recovery::Restart); // browser exited
        assert_eq!(recovery_for_kind(1), Recovery::Reload); // render exited
        assert_eq!(recovery_for_kind(2), Recovery::ReloadIfStuck); // unresponsive
        assert_eq!(recovery_for_kind(3), Recovery::Ignore); // frame renderer
        assert_eq!(recovery_for_kind(4), Recovery::Ignore); // utility
        assert_eq!(recovery_for_kind(6), Recovery::Ignore); // GPU
        assert_eq!(recovery_for_kind(99), Recovery::Ignore);
    }

    // Failure modes: one report after a sleep or a busy moment reloads the
    // app and stops playback; separate stalls far apart add up to a reload; a
    // page that stays stuck is never reloaded; the first report from the
    // reloaded page reloads it again.
    #[test]
    fn only_a_page_that_stays_stuck_is_reloaded() {
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let mut watch = HangWatch::default();
        assert!(!watch.report(at(0)));
        assert!(!watch.report(at(15)));
        assert!(watch.report(at(30)));
        assert!(!watch.report(at(45)));

        let mut watch = HangWatch::default();
        for minute in 0..10 {
            assert!(!watch.report(at(minute * 60)));
        }
    }

    #[test]
    fn crash_guard_stops_reload_loops_and_recovers_later() {
        let start = Instant::now();
        let mut guard = CrashGuard::default();
        for second in 0..MAX_RELOADS_PER_WINDOW as u64 {
            assert!(guard.allow_reload(start + Duration::from_secs(second)));
        }
        assert!(!guard.allow_reload(start + Duration::from_secs(10)));
        assert!(guard.allow_reload(start + CRASH_WINDOW + Duration::from_secs(5)));
    }
}
