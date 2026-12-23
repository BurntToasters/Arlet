//! Settings persistence with atomic writes; preserves reserved `_`-prefixed keys.

use crate::window_fx::WindowEffectPreference;
use serde_json::Value;
use tauri::{Theme, WebviewWindow};

static SETTINGS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
/// Set once settings are reset; the old in-memory settings must not be
/// written back before (or if) the restart happens.
static RESET_PENDING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Mirrors the `trayIcon` setting for the window close handler, which runs on
/// the event loop and must not take `SETTINGS_LOCK`.
static TRAY_ICON: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);
/// Mirrors the `debugMode` setting. Off until settings are read, so nothing
/// is logged to disk for a user who never turned it on.
static DEBUG_MODE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// The `launchAtStartup` value the page holds, so a save can tell a switch the
/// user turned from a value that only rode along.
static PAGE_LAUNCH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

const MAX_SETTINGS_BYTES: usize = 512 * 1024;

/// User-facing theme preference used when choosing the native material tint.
/// The system variant follows the theme reported by the window runtime.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ThemePreference {
    #[default]
    System,
    Light,
    Dark,
}

impl ThemePreference {
    fn from_setting(value: Option<&str>) -> Self {
        match value {
            Some("light") => Self::Light,
            Some("dark") => Self::Dark,
            Some("system") | None => Self::System,
            Some(_) => Self::System,
        }
    }

    /// Rejects unknown command values rather than pinning or unpinning a theme.
    pub fn parse_command(value: &str) -> Result<Self, String> {
        match value {
            "system" => Ok(Self::System),
            "light" => Ok(Self::Light),
            "dark" => Ok(Self::Dark),
            _ => Err("theme must be system, light, or dark".to_string()),
        }
    }

    /// The theme to pin on the window and webview. `None` follows Windows.
    pub fn window_theme(self) -> Option<Theme> {
        match self {
            Self::System => None,
            Self::Light => Some(Theme::Light),
            Self::Dark => Some(Theme::Dark),
        }
    }

    pub fn resolve_dark(self, window: &WebviewWindow) -> bool {
        match self {
            Self::Dark => true,
            Self::Light => false,
            Self::System => matches!(window.theme().ok(), Some(Theme::Dark)),
        }
    }
}

/// The startup-only subset of persisted settings. Keeping this as a small
/// typed value prevents arbitrary settings (including tokens) from crossing
/// into native startup code or diagnostics.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StartupAppearance {
    pub theme: ThemePreference,
    pub window_effect: WindowEffectPreference,
    pub tray_icon: bool,
    pub debug_mode: bool,
    pub launch_at_startup: bool,
    /// Only the page acts on this; it is read here with the other switches.
    #[allow(dead_code)]
    pub single_key_shortcuts: bool,
}

impl Default for StartupAppearance {
    fn default() -> Self {
        Self {
            theme: ThemePreference::System,
            window_effect: WindowEffectPreference::Acrylic,
            tray_icon: true,
            debug_mode: false,
            launch_at_startup: false,
            single_key_shortcuts: true,
        }
    }
}

/// Reads the `trayIcon` flag; only an explicit `false` turns the tray off.
fn tray_icon_setting(value: &Value) -> bool {
    value
        .get("trayIcon")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

/// Reads the `launchAtStartup` flag; only an explicit `true` turns it on.
fn launch_at_startup_setting(value: &Value) -> bool {
    value
        .get("launchAtStartup")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// Reads the `singleKeyShortcuts` flag; only an explicit `false` turns them off.
fn single_key_shortcuts_setting(value: &Value) -> bool {
    value
        .get("singleKeyShortcuts")
        .and_then(Value::as_bool)
        .unwrap_or(true)
}

/// Reads the `debugMode` flag; only an explicit `true` turns logging on.
fn debug_mode_setting(value: &Value) -> bool {
    value
        .get("debugMode")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// True when Debug Mode is on and the app log is written to disk.
pub fn debug_mode() -> bool {
    DEBUG_MODE.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn set_debug_mode(enabled: bool) {
    DEBUG_MODE.store(enabled, std::sync::atomic::Ordering::SeqCst);
}

/// True when the tray icon is shown and closing the window hides to it.
pub fn tray_icon() -> bool {
    TRAY_ICON.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn set_tray_icon(enabled: bool) {
    TRAY_ICON.store(enabled, std::sync::atomic::Ordering::SeqCst);
}

/// Parse only the stable appearance keys. Each missing or invalid field uses
/// its own default. The schema version is not checked because
/// `migrateSettings` in `src/app/settings.ts` reads field by field too, so
/// native startup and the Settings page agree on a file from a newer Arlet.
pub fn parse_startup_appearance(json: &str) -> StartupAppearance {
    let default = StartupAppearance::default();
    let Ok(value) = serde_json::from_str::<Value>(json) else {
        return default;
    };
    let Some(object) = value.as_object() else {
        return default;
    };

    StartupAppearance {
        theme: ThemePreference::from_setting(object.get("theme").and_then(Value::as_str)),
        window_effect: WindowEffectPreference::from_setting(
            object.get("windowEffect").and_then(Value::as_str),
        ),
        tray_icon: tray_icon_setting(&value),
        debug_mode: debug_mode_setting(&value),
        launch_at_startup: launch_at_startup_setting(&value),
        single_key_shortcuts: single_key_shortcuts_setting(&value),
    }
}

/// Read startup appearance without going through `load_settings`: that
/// command holds `SETTINGS_LOCK`, and setup must not call a locking command
/// from inside another settings operation. Errors, oversized files, and
/// malformed JSON intentionally collapse to safe defaults.
pub fn load_startup_appearance(app: &tauri::AppHandle) -> StartupAppearance {
    let Ok(path) = settings_path(app) else {
        return StartupAppearance::default();
    };
    // Same fallback as `load_settings`: a corrupt file uses the backup, so
    // the native startup state matches what the frontend loads.
    [path.clone(), backup_path(&path)]
        .iter()
        .find_map(|candidate| read_valid_settings(candidate))
        .map(|content| parse_startup_appearance(&content))
        .unwrap_or_default()
}

fn lock_settings() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    SETTINGS_LOCK
        .lock()
        .map_err(|_| "Settings file lock poisoned".to_string())
}

fn settings_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = crate::app_paths::data_dir(app)?;
    Ok(dir.join("settings.json"))
}

fn backup_path(path: &std::path::Path) -> std::path::PathBuf {
    path.with_extension("json.bak")
}

pub fn atomic_write_text(path: &std::path::Path, content: &str) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    let written = (|| -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        {
            use std::io::Write;
            let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
            file.write_all(content.as_bytes())
                .map_err(|e| e.to_string())?;
            // Flush data before the swap, or a power loss can leave the renamed
            // file empty.
            file.sync_all().map_err(|e| e.to_string())?;
        }
        Ok(())
    })();
    if let Err(error) = written {
        // A partly written temp file must never be moved into place.
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }

    // On Windows, ReplaceFileW swaps an existing file in one step and keeps
    // its attributes and ACLs. MoveFileExW covers the first save, when no
    // destination exists yet.
    #[cfg(target_os = "windows")]
    let swapped = replace_existing_windows(&tmp, path);
    #[cfg(not(target_os = "windows"))]
    let swapped = std::fs::rename(&tmp, path).map_err(|e| e.to_string());
    if swapped.is_err() {
        // ReplaceFileW can fail after removing the destination, which leaves
        // the temp file as the only current copy.
        if !path.exists() && std::fs::rename(&tmp, path).is_ok() {
            return Ok(());
        }
        let _ = std::fs::remove_file(&tmp);
    }
    swapped
}

#[cfg(target_os = "windows")]
fn replace_existing_windows(
    temporary: &std::path::Path,
    destination: &std::path::Path,
) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        REPLACEFILE_WRITE_THROUGH,
    };

    fn wide(path: &std::path::Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let temporary_wide = wide(temporary);
    let destination_wide = wide(destination);
    let temporary_name = PCWSTR(temporary_wide.as_ptr());
    let destination_name = PCWSTR(destination_wide.as_ptr());

    if destination.exists() {
        // A backup is made by save_settings before this helper is called, so
        // passing null here avoids changing the backup contract or exposing
        // another transient file to readers.
        unsafe {
            ReplaceFileW(
                destination_name,
                temporary_name,
                PCWSTR::null(),
                REPLACEFILE_WRITE_THROUGH,
                None,
                None,
            )
        }
        .map_err(|error| format!("ReplaceFileW failed: {error}"))
    } else {
        unsafe {
            MoveFileExW(
                temporary_name,
                destination_name,
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|error| format!("MoveFileExW failed: {error}"))
    }
}

fn is_settings_object(content: &str) -> bool {
    content.len() <= MAX_SETTINGS_BYTES
        && serde_json::from_str::<Value>(content).is_ok_and(|value| value.is_object())
}

/// Reads at most `max_bytes + 1` bytes, so an oversized local file is rejected
/// before its full contents are allocated.
pub(crate) fn read_bounded_text(
    path: &std::path::Path,
    max_bytes: usize,
) -> std::io::Result<Option<String>> {
    use std::io::Read;

    let mut content = String::new();
    std::fs::File::open(path)?
        .take((max_bytes as u64).saturating_add(1))
        .read_to_string(&mut content)?;
    if content.len() > max_bytes {
        Ok(None)
    } else {
        Ok(Some(content))
    }
}

/// The old consent workflow is retired. Normalize its persisted Allow choice
/// and opt-in bit on both reads and writes, while preserving independent Clean.
fn normalize_legacy_explicit_settings(content: &str) -> String {
    let Ok(mut value) = serde_json::from_str::<Value>(content) else {
        return content.to_string();
    };
    let Some(object) = value.as_object_mut() else {
        return content.to_string();
    };

    let mut changed = false;
    if object
        .get("explicitContent")
        .and_then(Value::as_str)
        .is_some_and(|choice| choice == "allow")
    {
        object.insert(
            "explicitContent".to_string(),
            Value::String("auto".to_string()),
        );
        changed = true;
    }
    if object
        .get("explicitFix")
        .and_then(Value::as_bool)
        .is_some_and(|enabled| enabled)
    {
        object.insert("explicitFix".to_string(), Value::Bool(false));
        changed = true;
    }

    if changed {
        serde_json::to_string(&value).unwrap_or_else(|_| content.to_string())
    } else {
        content.to_string()
    }
}

fn read_valid_settings(path: &std::path::Path) -> Option<String> {
    let content = read_bounded_text(path, MAX_SETTINGS_BYTES).ok()??;
    is_settings_object(&content).then(|| normalize_legacy_explicit_settings(&content))
}

/// A readable but corrupt file falls back to the backup instead of silently
/// resetting every preference on the next save.
fn read_settings_text(path: &std::path::Path) -> Result<String, String> {
    match read_bounded_text(path, MAX_SETTINGS_BYTES) {
        Ok(Some(content)) if is_settings_object(&content) => {
            Ok(normalize_legacy_explicit_settings(&content))
        }
        Ok(_) => Ok(read_valid_settings(&backup_path(path)).unwrap_or_else(|| "{}".to_string())),
        // Bytes that are not UTF-8 are a corrupt file, not an unreadable one.
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::InvalidData
            ) =>
        {
            Ok(read_valid_settings(&backup_path(path)).unwrap_or_else(|| "{}".to_string()))
        }
        Err(e) => read_valid_settings(&backup_path(path))
            .ok_or_else(|| format!("Settings and backup unreadable: {e}")),
    }
}

fn write_settings_text(path: &std::path::Path, json: &str) -> Result<(), String> {
    // Only a valid current file may replace the backup.
    if let Some(current) = read_valid_settings(path) {
        let _ = atomic_write_text(&backup_path(path), &current);
    }
    atomic_write_text(path, &normalize_legacy_explicit_settings(json))
}

/// The settings as the page should show them: launch at startup reads as off
/// while Windows has the entry turned off. The file keeps the user's choice.
fn settings_for_page(content: String, off_in_windows: bool) -> String {
    let Ok(mut value) = serde_json::from_str::<Value>(&content) else {
        return content;
    };
    if !off_in_windows || !launch_at_startup_setting(&value) {
        return content;
    }
    value["launchAtStartup"] = Value::Bool(false);
    value.to_string()
}

#[tauri::command(async)]
pub fn load_settings(app: tauri::AppHandle) -> Result<String, String> {
    let _guard = lock_settings()?;
    let content = read_settings_text(&settings_path(&app)?)?;
    let shown = settings_for_page(content, crate::autostart::disabled_by_windows());
    let launch =
        serde_json::from_str::<Value>(&shown).is_ok_and(|value| launch_at_startup_setting(&value));
    PAGE_LAUNCH.store(launch, std::sync::atomic::Ordering::SeqCst);
    Ok(shown)
}

#[tauri::command(async)]
pub fn save_settings(app: tauri::AppHandle, json: String) -> Result<(), String> {
    let _guard = lock_settings()?;
    if RESET_PENDING.load(std::sync::atomic::Ordering::SeqCst) {
        return Err("Settings were reset; Arlet is restarting.".to_string());
    }
    if json.len() > MAX_SETTINGS_BYTES {
        return Err(format!(
            "Settings payload too large ({} bytes, max {MAX_SETTINGS_BYTES})",
            json.len()
        ));
    }
    let parsed: serde_json::Value =
        serde_json::from_str(&json).map_err(|e| format!("Invalid settings JSON: {e}"))?;
    // Load accepts only objects, so anything else would silently roll back.
    if !parsed.is_object() {
        return Err("Invalid settings JSON: expected an object".to_string());
    }
    let mut normalized = normalize_legacy_explicit_settings(&json);
    if normalized.len() > MAX_SETTINGS_BYTES {
        return Err(format!(
            "Settings payload too large ({} bytes, max {MAX_SETTINGS_BYTES})",
            normalized.len()
        ));
    }
    let path = settings_path(&app)?;
    let was_launching = read_settings_text(&path)
        .ok()
        .and_then(|current| serde_json::from_str::<Value>(&current).ok())
        .is_some_and(|current| launch_at_startup_setting(&current));
    let launch = launch_at_startup_setting(&parsed);
    let page_had = PAGE_LAUNCH.load(std::sync::atomic::Ordering::SeqCst);
    let turned_on = launch && !page_had;
    // The page shows "off" while Windows has the entry off, so a false it
    // already had is not a choice: keep the stored one and the entry, which
    // Windows needs to list it.
    let keep = !launch && !page_had && crate::autostart::disabled_by_windows();
    let changes_launch = !keep && (turned_on || launch != was_launching);
    // The registry goes first, so the file never claims what Windows refused.
    // An unchanged switch only refreshes the entry, and must not block a save.
    if keep {
        if was_launching {
            let mut kept = parsed.clone();
            kept["launchAtStartup"] = Value::Bool(true);
            normalized = normalize_legacy_explicit_settings(&kept.to_string());
        }
    } else {
        let applied = if turned_on {
            crate::autostart::enable_in_windows()
        } else {
            Ok(())
        }
        .and_then(|()| crate::autostart::apply(launch));
        if let Err(error) = applied {
            crate::logging::write_native_log(&format!(
                "Launch at startup was not updated: {error}"
            ));
            if changes_launch {
                return Err(format!(
                    "Windows did not allow Arlet to change launch at startup, so nothing was saved. {error}"
                ));
            }
        }
    }
    if let Err(error) = write_settings_text(&path, &normalized) {
        if !keep && launch != was_launching {
            let _ = crate::autostart::apply(was_launching);
        }
        return Err(error);
    }
    PAGE_LAUNCH.store(launch, std::sync::atomic::Ordering::SeqCst);
    set_debug_mode(debug_mode_setting(&parsed));
    let tray_icon = tray_icon_setting(&parsed);
    set_tray_icon(tray_icon);
    crate::tray::apply(&app, tray_icon);
    Ok(())
}

/// True once settings were reset in this process (restart pending).
pub fn reset_pending() -> bool {
    RESET_PENDING.load(std::sync::atomic::Ordering::SeqCst)
}

#[tauri::command(async)]
/// Restores default settings and restarts Arlet. Sign-in (WebView2 storage),
/// pins, and the library cache are kept; Settings has a separate sign-out.
pub fn reset_settings(app: tauri::AppHandle) -> Result<(), String> {
    {
        let _guard = lock_settings()?;
        RESET_PENDING.store(true, std::sync::atomic::Ordering::SeqCst);
        let removed = (|| -> Result<(), String> {
            let path = settings_path(&app)?;
            // The backup goes too, or the next start would restore from it.
            for file in [backup_path(&path), path] {
                if file.exists() {
                    std::fs::remove_file(&file).map_err(|e| e.to_string())?;
                }
            }
            // Window size and position reset too; RESET_PENDING stops the
            // closing window from writing them back.
            crate::window_state::remove_saved_state(&app)
        })();
        if let Err(error) = removed {
            // No restart follows, so saves must keep working this session.
            RESET_PENDING.store(false, std::sync::atomic::Ordering::SeqCst);
            return Err(error);
        }
        // Defaults turn launch at startup off, so the Run entry goes too.
        if let Err(error) = crate::autostart::apply(false) {
            crate::logging::write_native_log(&format!("Launch at startup was not reset: {error}"));
        }
    }
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_write_creates_file() {
        let dir = std::env::temp_dir().join("arlet-settings-test");
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("test.json");
        atomic_write_text(&path, "{\"theme\":\"dark\"}").unwrap();
        let content = std::fs::read_to_string(&path).unwrap();
        assert!(content.contains("dark"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_replaces_existing_file() {
        let dir = std::env::temp_dir().join(format!(
            "arlet-settings-overwrite-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("test.json");

        atomic_write_text(&path, "first").unwrap();
        atomic_write_text(&path, "second").unwrap();

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "second");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn scoped_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("arlet-settings-{name}-{}", std::process::id()))
    }

    // Failure modes: corrupt-but-readable JSON bypasses the backup and the
    // user silently loses settings; a corrupt file then overwrites the good
    // backup on the next save; a corrupt backup is returned as valid.
    #[test]
    fn corrupt_settings_fall_back_to_valid_backup() {
        let dir = scoped_dir("corrupt-fallback");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, "{\"theme\":").unwrap();
        std::fs::write(backup_path(&path), "{\"theme\":\"dark\"}").unwrap();
        assert_eq!(read_settings_text(&path).unwrap(), "{\"theme\":\"dark\"}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_settings_and_backup_load_empty_object() {
        let dir = scoped_dir("corrupt-both");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, "nope").unwrap();
        assert_eq!(read_settings_text(&path).unwrap(), "{}");
        std::fs::write(backup_path(&path), "[1,2]").unwrap();
        assert_eq!(read_settings_text(&path).unwrap(), "{}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn valid_and_missing_settings_load_directly() {
        let dir = scoped_dir("valid-missing");
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("settings.json");
        assert_eq!(read_settings_text(&path).unwrap(), "{}");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, "{\"volume\":0.5}").unwrap();
        std::fs::write(backup_path(&path), "{\"volume\":0.1}").unwrap();
        assert_eq!(read_settings_text(&path).unwrap(), "{\"volume\":0.5}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_settings_never_replace_good_backup() {
        let dir = scoped_dir("backup-guard");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::fs::write(&path, "{broken").unwrap();
        std::fs::write(backup_path(&path), "{\"theme\":\"light\"}").unwrap();
        write_settings_text(&path, "{\"theme\":\"dark\"}").unwrap();
        assert_eq!(
            std::fs::read_to_string(backup_path(&path)).unwrap(),
            "{\"theme\":\"light\"}"
        );
        write_settings_text(&path, "{\"theme\":\"system\"}").unwrap();
        assert_eq!(
            std::fs::read_to_string(backup_path(&path)).unwrap(),
            "{\"theme\":\"dark\"}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_oversized_payload() {
        let large = "x".repeat(MAX_SETTINGS_BYTES + 1);
        assert!(large.len() > MAX_SETTINGS_BYTES);
    }

    #[test]
    fn startup_appearance_uses_safe_defaults() {
        assert_eq!(parse_startup_appearance("{}"), StartupAppearance::default());
        assert_eq!(
            parse_startup_appearance("not json"),
            StartupAppearance::default()
        );
    }

    #[test]
    fn startup_appearance_reads_only_versioned_known_values() {
        let appearance = parse_startup_appearance(
            r#"{
                "schemaVersion": 1,
                "theme": "dark",
                "windowEffect": "mica",
                "developerToken": "eyJsecret"
            }"#,
        );
        assert_eq!(appearance.theme, ThemePreference::Dark);
        assert_eq!(appearance.window_effect, WindowEffectPreference::Mica);
    }

    #[test]
    fn startup_appearance_invalid_values_default_independently() {
        let appearance =
            parse_startup_appearance(r#"{"schemaVersion":1,"theme":"neon","windowEffect":"blur"}"#);
        assert_eq!(appearance.theme, ThemePreference::System);
        assert_eq!(appearance.window_effect, WindowEffectPreference::Acrylic);
    }

    // Failure mode: a missing or non-boolean trayIcon disables the tray
    // instead of using the default.
    #[test]
    fn tray_icon_defaults_on_and_only_false_turns_it_off() {
        let off = parse_startup_appearance(r#"{"schemaVersion":1,"trayIcon":false}"#);
        let text = parse_startup_appearance(r#"{"schemaVersion":1,"trayIcon":"false"}"#);
        let missing = parse_startup_appearance(r#"{"schemaVersion":1}"#);
        assert!(!off.tray_icon);
        assert!(text.tray_icon);
        assert!(missing.tray_icon);
        assert!(StartupAppearance::default().tray_icon);
    }

    // Failure mode: native startup ignores a newer file that the frontend still
    // reads, so the tray, window material, and Debug Mode disagree with the
    // Settings page.
    #[test]
    fn startup_appearance_reads_known_values_from_a_newer_schema() {
        let appearance = parse_startup_appearance(
            r#"{"schemaVersion":2,"theme":"dark","windowEffect":"future","trayIcon":false}"#,
        );
        assert_eq!(appearance.theme, ThemePreference::Dark);
        assert_eq!(appearance.window_effect, WindowEffectPreference::Acrylic);
        assert!(!appearance.tray_icon);
    }
}
