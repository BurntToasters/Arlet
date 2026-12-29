fn main() {
    if let Ok(output) = std::process::Command::new("rustc").arg("-V").output() {
        if output.status.success() {
            let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
            println!("cargo:rustc-env=ARLET_RUSTC_VERSION={version}");
        }
    }

    const COMMANDS: &[&str] = &[
        "get_app_info",
        "get_developer_token",
        "min_version_status",
        "get_beta_updater_target",
        "open_support_page",
        "open_about_link",
        "open_subscribe_link",
        "paste_clipboard_text",
        "open_music_diagnostic",
        "load_settings",
        "save_settings",
        "reset_settings",
        "load_pins",
        "save_pins",
        "delete_pins",
        "load_playback_session",
        "save_playback_session",
        "save_playback_position",
        "delete_playback_session",
        "append_local_log",
        "get_log_dir",
        "clear_logs",
        "library_cache_read_page",
        "library_cache_read_section",
        "library_cache_write_page",
        "library_cache_replace_section",
        "library_cache_clear_section",
        "library_cache_set_meta",
        "library_cache_get_meta",
        "library_cache_clear",
        "start_window_drag",
        "is_window_shown",
        "set_window_fx",
        "set_snap_overlay_bounds",
        "update_windows_media_session",
        "update_windows_media_timeline",
        "clear_windows_media_session",
        "set_mini_player",
        "set_mini_player_on_top",
        "quit_ready",
        "quit_app",
        "set_playlist_save_active",
        "note_playlist_save_cutoff",
        "take_playlist_save_notice",
        "check_update",
        "download_update",
        "install_update",
        "restore_after_failed_update",
    ];
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .windows_attributes(
                tauri_build::WindowsAttributes::new()
                    .app_manifest(include_str!("windows-app.manifest")),
            )
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to build Tauri application metadata");
}
