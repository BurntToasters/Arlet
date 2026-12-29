#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Arlet ships only on Windows. Linux CI checks that the crate builds and the
// portable unit tests pass, but helpers whose callers are `#[cfg(windows)]`
// (WebView2 recovery, SMTC timeline, the build check) are unused there.
// Windows clippy, where they are used, still reports real dead code.
#![cfg_attr(not(windows), allow(dead_code))]

mod app_paths;
mod auth_popup;
mod autostart;
mod background_launch;
mod clipboard_paste;
mod commands;
mod hosted_token;
mod json_store;
mod library_cache;
mod logging;
mod min_version;
mod mini_player;
// Development builds only; release builds have no diagnostic command.
#[cfg(debug_assertions)]
mod music_diagnostic;
mod pins;
mod playback_session;
mod settings;
mod system_events;
mod thumbbar;
mod token_policy;
mod tray;
mod updates;
mod webview_recovery;
mod window_fx;
mod window_proc;
mod window_snap;
mod window_state;
mod windows_media;

use std::sync::Mutex;

use logging::LogFileLock;
use tauri::Manager;
use webview_recovery::StartWindow;

/// Tauri panics when the setup hook returns an error, so a WebView2 failure
/// would end the process silently. WebView2 asks hosts to retry controller
/// creation once; a second failure is explained to the user and logged.
fn create_main_window_or_exit(app: &tauri::App) -> tauri::WebviewWindow {
    let error = match auth_popup::create_main_window(app) {
        Ok(window) => return window,
        Err(first) => {
            logging::write_native_log(&format!(
                "Main window creation failed; retrying once: {first}"
            ));
            match auth_popup::create_main_window(app) {
                Ok(window) => return window,
                Err(second) => second,
            }
        }
    };
    logging::write_native_log(&format!("Main window creation failed: {error}"));
    commands::show_error_dialog(&format!(
        "Arlet could not open its window because Microsoft Edge WebView2 failed to start.\n\n\
         {error}\n\n\
         Restart Windows and try again. If this keeps happening, reinstall the \
         WebView2 Runtime from Microsoft."
    ));
    std::process::exit(1);
}

fn main() {
    logging::install_panic_hook();
    #[cfg(feature = "e2e")]
    if let Err(error) = app_paths::e2e_profile_root() {
        logging::write_native_log(&format!("E2E profile validation failed: {error}"));
        eprintln!("E2E profile validation failed: {error}");
        std::process::exit(1);
    }
    if let Err(error) = commands::ensure_supported_windows() {
        commands::show_error_dialog(&error);
        return;
    }
    // Read once and cleared, so only this crash restart sees it.
    let restarted_window = std::env::var(webview_recovery::RESTART_WINDOW_ENV)
        .ok()
        .and_then(|value| StartWindow::from_env_value(&value));
    std::env::remove_var(webview_recovery::RESTART_WINDOW_ENV);

    let mut builder = tauri::Builder::default();

    // Single-instance must be the first plugin, so a second launch exits
    // before any other plugin initializes.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            // A second launch brings the existing window back even when it
            // is minimized or hidden to the tray; focus alone leaves it on the taskbar.
            tray::on_second_launch(app);
        }));
    }
    builder = builder.plugin(clipboard_paste::plugin());
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    #[cfg_attr(not(any(feature = "e2e", debug_assertions)), allow(unused_mut))]
    let mut context: tauri::Context = tauri::generate_context!();
    // The config turns the browser shortcuts (reload, print, find) off. Debug
    // builds keep them: the app has its own context menu, so they are the way
    // into dev tools.
    #[cfg(debug_assertions)]
    for window in &mut context.config_mut().app.windows {
        window.browser_accelerator_keys = true;
    }
    #[cfg(feature = "e2e")]
    if let Some(args) = app_paths::e2e_browser_args() {
        for window in &mut context.config_mut().app.windows {
            if window.label == auth_popup::MAIN_WINDOW_LABEL {
                window.additional_browser_args = Some(args.clone());
            }
        }
    }
    #[cfg(feature = "e2e")]
    if let Err(error) = updates::apply_e2e_updater_config(context.config_mut()) {
        logging::write_native_log(&format!("E2E updater configuration failed: {error}"));
        eprintln!("E2E updater configuration failed: {error}");
        std::process::exit(1);
    }

    builder
        // Tauri and the updater restart Arlet with these arguments; managed
        // first, this replaces Tauri's own copy of the launch arguments.
        .manage(autostart::relaunch_env())
        .manage(LogFileLock(Mutex::new(())))
        .manage(library_cache::LibraryCacheState::default())
        .manage(window_state::WindowStateCache::default())
        .manage(hosted_token::HostedTokenState::default())
        .manage(min_version::MinVersionState::default())
        .setup(move |app| {
            // After the single-instance gate, so a rejected second launch
            // cannot replace the running app's recorded process.
            #[cfg(feature = "e2e")]
            if let Err(error) = app_paths::record_e2e_process_id() {
                logging::write_native_log(&format!("E2E process recording failed: {error}"));
                eprintln!("E2E process recording failed: {error}");
                std::process::exit(1);
            }
            // Release pages get neither grant. E2E builds are release builds
            // whose tests resize the window and read logs and cache sections.
            #[cfg(any(debug_assertions, feature = "e2e"))]
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("main-resize")
                    .window(auth_popup::MAIN_WINDOW_LABEL)
                    .permission("core:window:allow-set-size")
                    .permission("allow-get-log-dir")
                    .permission("allow-clear-logs")
                    .permission("allow-library-cache-read-page")
                    .permission("allow-library-cache-clear-section"),
            )?;
            #[cfg(debug_assertions)]
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("main-diagnostic")
                    .window(auth_popup::MAIN_WINDOW_LABEL)
                    .permission("allow-open-music-diagnostic"),
            )?;
            // Read before the webview exists: its first log lines must
            // already follow Debug Mode.
            let appearance = settings::load_startup_appearance(app.handle());
            settings::set_debug_mode(appearance.debug_mode);
            // Checks the signed minimum version before fetching the hosted
            // MusicKit token. This overlaps webview loading; command calls wait
            // on it. Debug builds retain the .env token and make no network call.
            tauri::async_runtime::spawn(hosted_token::prefetch(app.handle().clone()));
            // Rewrites the Run entry when the exe path has changed since it was written.
            if appearance.launch_at_startup {
                if let Err(error) = autostart::apply(true) {
                    logging::write_native_log(&format!(
                        "Launch at startup was not applied: {error}"
                    ));
                }
            }
            let window = create_main_window_or_exit(app);
            // The config is declaratively frameless; repeat the setting while
            // hidden for runtimes that cache an older generated config. A
            // failure is logged but is not allowed to reintroduce a native
            // frame because the builder already requested decorations=false.
            if let Err(error) = window.set_decorations(false) {
                logging::write_native_log(&format!("Unable to confirm frameless window: {error}"));
            }

            if let Err(error) =
                window_fx::apply_preference(&window, appearance.window_effect, appearance.theme)
            {
                // A failed material must not prevent the app from becoming
                // usable. apply_preference already attempts solid, and this
                // final retry protects the setup/show path if that attempt
                // itself returned an error.
                logging::write_native_log(&format!(
                    "Unable to apply startup window effect: {error}"
                ));
                let dark = appearance.theme.resolve_dark(&window);
                if let Err(solid_error) = window_fx::apply_solid(&window, dark) {
                    logging::write_native_log(&format!(
                        "Unable to apply solid startup fallback: {solid_error}"
                    ));
                }
            }
            if let Err(error) = webview_recovery::install(&window) {
                logging::write_native_log(&format!(
                    "Unable to install WebView2 crash recovery: {error}"
                ));
            }
            if let Err(error) = thumbbar::install(&window) {
                logging::write_native_log(&format!(
                    "Unable to install the taskbar toolbar: {error}"
                ));
            }
            if let Err(error) = window_proc::install(&window) {
                logging::write_native_log(&format!("Unable to watch the main window: {error}"));
            }
            window_proc::keep_helper_windows_open(app.handle());
            if let Err(error) = tray::watch_session_end(&window) {
                logging::write_native_log(&format!(
                    "Unable to watch for Windows shutdown: {error}"
                ));
            }
            system_events::install(app.handle());
            settings::set_tray_icon(appearance.tray_icon);
            if appearance.tray_icon {
                if let Err(error) = tray::install(app.handle()) {
                    logging::write_native_log(&format!("Unable to create the tray icon: {error}"));
                }
            }
            // Positioned while still hidden, so there is no visible jump.
            let restored = window_state::restore(&window);
            let background = background_launch::enabled();
            if background {
                if let Err(error) = background_launch::install(&window) {
                    logging::write_native_log(&format!(
                        "Unable to launch in the background: {error}"
                    ));
                }
                // Behind every window before the first show, so it never appears on top.
                background_launch::send_to_back(&window);
            }
            // A sign-in launch stays in the tray when the tray is up, else it
            // starts minimized. Without a tray a hidden window could not return.
            // A crash restart keeps what the window showed before it.
            let wanted = restarted_window.unwrap_or(if autostart::launched_at_startup() {
                StartWindow::Hidden
            } else {
                StartWindow::Shown
            });
            let stay_hidden = wanted == StartWindow::Hidden && tray::is_installed();
            if !stay_hidden {
                window.show()?;
            }
            match restored {
                Some(state) => window_state::settle_after_show(&window, state),
                None if !stay_hidden => window_state::fit_work_area(&window),
                None => {}
            }
            if background && !stay_hidden {
                background_launch::send_to_back(&window);
            }
            if wanted != StartWindow::Shown && !stay_hidden {
                window.minimize()?;
            }
            #[cfg(debug_assertions)]
            if music_diagnostic::should_auto_open_music_diagnostic(
                std::env::var(music_diagnostic::AUTO_OPEN_ENV)
                    .ok()
                    .as_deref(),
            ) {
                // Webview creation deadlocks on the setup thread; the command
                // itself is async, and this direct call runs on a worker.
                let diagnostic_app = app.handle().clone();
                std::thread::spawn(move || {
                    let _ = music_diagnostic::open_music_diagnostic_window(&diagnostic_app);
                });
            }
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if webview.label() != auth_popup::MAIN_WINDOW_LABEL
                || payload.event() != tauri::webview::PageLoadEvent::Started
            {
                return;
            }
            tray::reset_playlist_save_active();
            if let Some(window) = webview.get_webview_window(auth_popup::MAIN_WINDOW_LABEL) {
                if let Err(error) = mini_player::restore_for_new_page(&window) {
                    logging::write_native_log(&format!(
                        "Unable to leave the mini player for the new page: {error}"
                    ));
                }
            }
        })
        .on_window_event(|window, event| {
            if window.label() == auth_popup::MAIN_WINDOW_LABEL
                && matches!(
                    event,
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)
                )
            {
                window_state::record(window);
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == auth_popup::MAIN_WINDOW_LABEL {
                    if tray::should_hide_on_close() {
                        api.prevent_close();
                        let _ = window.hide();
                    } else {
                        // A shown-again window may move without a final Moved
                        // event; capture the geometry it closes at.
                        window_state::record(window);
                        // A settings reset closes for its restart; any other
                        // close quits once the page has saved its queue.
                        if !settings::reset_pending() {
                            api.prevent_close();
                            tray::request_quit(window.app_handle());
                        }
                    }
                }
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                if window.label() == auth_popup::MAIN_WINDOW_LABEL {
                    window_state::persist(window);
                }
                window_snap::on_window_destroyed(window);
                // Auth popups and the diagnostic window must not tear down
                // the main window's media session.
                if window.label() == auth_popup::MAIN_WINDOW_LABEL {
                    thumbbar::remove();
                    windows_media::dispose();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_app_info,
            commands::get_developer_token,
            min_version::min_version_status,
            commands::get_beta_updater_target,
            commands::open_support_page,
            commands::open_about_link,
            commands::open_subscribe_link,
            clipboard_paste::paste_clipboard_text,
            tray::quit_ready,
            tray::quit_app,
            tray::set_playlist_save_active,
            tray::note_playlist_save_cutoff,
            tray::take_playlist_save_notice,
            updates::check_update,
            updates::download_update,
            updates::install_update,
            updates::restore_after_failed_update,
            #[cfg(debug_assertions)]
            music_diagnostic::open_music_diagnostic,
            settings::load_settings,
            settings::save_settings,
            settings::reset_settings,
            pins::load_pins,
            pins::save_pins,
            pins::delete_pins,
            playback_session::load_playback_session,
            playback_session::save_playback_session,
            playback_session::save_playback_position,
            playback_session::delete_playback_session,
            logging::append_local_log,
            logging::get_log_dir,
            logging::clear_logs,
            library_cache::library_cache_read_page,
            library_cache::library_cache_read_section,
            library_cache::library_cache_write_page,
            library_cache::library_cache_replace_section,
            library_cache::library_cache_clear_section,
            library_cache::library_cache_set_meta,
            library_cache::library_cache_get_meta,
            library_cache::library_cache_clear,
            window_proc::start_window_drag,
            window_proc::is_window_shown,
            window_fx::set_window_fx,
            window_snap::set_snap_overlay_bounds,
            windows_media::update_windows_media_session,
            windows_media::update_windows_media_timeline,
            windows_media::clear_windows_media_session,
            mini_player::set_mini_player,
            mini_player::set_mini_player_on_top,
        ])
        .run(context)
        .unwrap_or_else(|error| {
            commands::show_error_dialog(&format!("Arlet could not start: {error}"));
            std::process::exit(1);
        });
}
