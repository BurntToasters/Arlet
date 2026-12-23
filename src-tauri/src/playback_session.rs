//! Local-only playback queue snapshot, restored paused after restart. The song
//! list is one file; the place in it, saved far more often, is a second one.

use serde_json::Value;

static SESSION_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

const MAX_SESSION_BYTES: usize = 4 * 1024 * 1024;
const MAX_SESSION_ITEMS: usize = 5_000;
const MAX_POSITION_BYTES: usize = 1024;
pub const PLAYBACK_SESSION_SCHEMA_VERSION: u64 = 1;

fn lock_session() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    SESSION_LOCK
        .lock()
        .map_err(|_| "Playback session lock poisoned".to_string())
}

fn session_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = crate::app_paths::data_dir(app)?;
    Ok(dir.join("playback-session.json"))
}

fn position_path(session: &std::path::Path) -> std::path::PathBuf {
    session.with_file_name("playback-position.json")
}

fn backup_path(path: &std::path::Path) -> std::path::PathBuf {
    path.with_extension("json.bak")
}

fn validate_session_json(json: &str) -> Result<(), String> {
    if json.len() > MAX_SESSION_BYTES {
        return Err(format!(
            "Playback session too large ({} bytes, max {MAX_SESSION_BYTES})",
            json.len()
        ));
    }
    let value: Value =
        serde_json::from_str(json).map_err(|e| format!("Invalid playback session JSON: {e}"))?;
    let object = value
        .as_object()
        .ok_or_else(|| "Invalid playback session JSON: expected an object".to_string())?;
    if object.get("schemaVersion").and_then(Value::as_u64) != Some(PLAYBACK_SESSION_SCHEMA_VERSION)
    {
        return Err("Invalid playback session JSON: unsupported schemaVersion".to_string());
    }
    let items = object
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "Invalid playback session JSON: \"items\" must be an array".to_string())?;
    if items.len() > MAX_SESSION_ITEMS {
        return Err(format!(
            "Too many playback items ({} entries, max {MAX_SESSION_ITEMS})",
            items.len()
        ));
    }
    Ok(())
}

/// The place in one saved list, named by that list's `savedAt`.
struct Position {
    saved_at: u64,
    index: u64,
    seconds: f64,
}

fn parse_position(json: &str) -> Result<Position, String> {
    if json.len() > MAX_POSITION_BYTES {
        return Err(format!(
            "Playback position too large ({} bytes, max {MAX_POSITION_BYTES})",
            json.len()
        ));
    }
    let value: Value =
        serde_json::from_str(json).map_err(|e| format!("Invalid playback position JSON: {e}"))?;
    if value.get("schemaVersion").and_then(Value::as_u64) != Some(PLAYBACK_SESSION_SCHEMA_VERSION) {
        return Err("Invalid playback position JSON: unsupported schemaVersion".to_string());
    }
    let saved_at = value.get("savedAt").and_then(Value::as_u64);
    let index = value
        .get("index")
        .and_then(Value::as_u64)
        .filter(|index| *index < MAX_SESSION_ITEMS as u64);
    let seconds = value
        .get("positionSeconds")
        .and_then(Value::as_f64)
        .filter(|seconds| *seconds >= 0.0);
    match (saved_at, index, seconds) {
        (Some(saved_at), Some(index), Some(seconds)) => Ok(Position {
            saved_at,
            index,
            seconds,
        }),
        _ => Err("Invalid playback position JSON: missing or invalid field".to_string()),
    }
}

/// The list with the newer place, or unchanged when the position file is
/// missing, damaged or belongs to another list.
fn apply_position(session: String, position: Option<&str>) -> String {
    let Some(position) = position.and_then(|text| parse_position(text).ok()) else {
        return session;
    };
    let Ok(mut value) = serde_json::from_str::<Value>(&session) else {
        return session;
    };
    if value.get("savedAt").and_then(Value::as_u64) != Some(position.saved_at) {
        return session;
    }
    value["index"] = position.index.into();
    value["positionSeconds"] = position.seconds.into();
    value.to_string()
}

/// Returns the first copy that validates: the main file, then the backup.
fn select_session(main: Option<&str>, backup: Option<&str>) -> Option<String> {
    [main, backup]
        .into_iter()
        .flatten()
        .find(|text| validate_session_json(text).is_ok())
        .map(str::to_string)
}

/// Oversized or unreadable files count as missing, so a bad file never blocks startup.
fn read_capped(path: &std::path::Path, max_bytes: usize) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    if metadata.len() > max_bytes as u64 {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

fn read_session_text(path: &std::path::Path) -> Option<String> {
    let main = read_capped(path, MAX_SESSION_BYTES);
    let backup = read_capped(&backup_path(path), MAX_SESSION_BYTES);
    let session = select_session(main.as_deref(), backup.as_deref())?;
    let position = read_capped(&position_path(path), MAX_POSITION_BYTES);
    Some(apply_position(session, position.as_deref()))
}

fn write_session_text(path: &std::path::Path, json: &str) -> Result<(), String> {
    validate_session_json(json)?;
    // Only a valid current file may replace the backup, so a corrupt save
    // never erases the last good copy.
    if read_capped(path, MAX_SESSION_BYTES)
        .is_some_and(|content| validate_session_json(&content).is_ok())
    {
        let _ = std::fs::copy(path, backup_path(path));
    }
    crate::settings::atomic_write_text(path, json)
}

fn write_position_text(path: &std::path::Path, json: &str) -> Result<(), String> {
    parse_position(json)?;
    crate::settings::atomic_write_text(path, json)
}

fn remove_session_files(path: &std::path::Path) -> Result<(), String> {
    let mut failures = Vec::new();
    for saved in [path.to_path_buf(), position_path(path)] {
        // An interrupted save leaves its temp file, which holds account data too.
        let temporary = saved.with_extension("json.tmp");
        for file in [backup_path(&saved), temporary, saved] {
            if let Err(error) = std::fs::remove_file(file) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    failures.push(error.to_string());
                }
            }
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

#[tauri::command(async)]
pub fn load_playback_session(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let _guard = lock_session()?;
    Ok(read_session_text(&session_path(&app)?))
}

#[tauri::command(async)]
pub fn save_playback_session(app: tauri::AppHandle, json: String) -> Result<(), String> {
    let _guard = lock_session()?;
    write_session_text(&session_path(&app)?, &json)
}

#[tauri::command(async)]
pub fn save_playback_position(app: tauri::AppHandle, json: String) -> Result<(), String> {
    let _guard = lock_session()?;
    write_position_text(&position_path(&session_path(&app)?), &json)
}

#[tauri::command(async)]
pub fn delete_playback_session(app: tauri::AppHandle) -> Result<(), String> {
    crate::app_paths::run_account_data_clear(&app, "delete_playback_session", || {
        let _guard = lock_session()?;
        remove_session_files(&session_path(&app)?)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session_doc(items: usize) -> String {
        let entries = (0..items)
            .map(|index| format!(r#"{{"id":"song-{index}","title":"T","artistName":"A"}}"#))
            .collect::<Vec<_>>()
            .join(",");
        format!(
            r#"{{"schemaVersion":{PLAYBACK_SESSION_SCHEMA_VERSION},"items":[{entries}],"index":0,"positionSeconds":0,"savedAt":1}}"#
        )
    }

    #[test]
    fn valid_session_passes_validation() {
        assert!(validate_session_json(&session_doc(0)).is_ok());
        assert!(validate_session_json(&session_doc(3)).is_ok());
    }

    #[test]
    fn invalid_shapes_are_rejected() {
        for bad in [
            "not json",
            "[]",
            "42",
            r#"{"items":[]}"#,
            r#"{"schemaVersion":2,"items":[]}"#,
            r#"{"schemaVersion":1}"#,
            r#"{"schemaVersion":1,"items":{}}"#,
            r#"{"schemaVersion":1,"items":"oops"}"#,
        ] {
            assert!(validate_session_json(bad).is_err(), "accepted: {bad}");
        }
    }

    #[test]
    fn oversize_payload_is_rejected() {
        let padding = "x".repeat(MAX_SESSION_BYTES);
        let payload = format!(r#"{{"schemaVersion":1,"items":[],"pad":"{padding}"}}"#);
        assert!(validate_session_json(&payload).is_err());
    }

    #[test]
    fn more_than_max_items_is_rejected() {
        assert!(validate_session_json(&session_doc(MAX_SESSION_ITEMS)).is_ok());
        assert!(validate_session_json(&session_doc(MAX_SESSION_ITEMS + 1)).is_err());
    }

    #[test]
    fn corrupt_main_falls_back_to_valid_backup() {
        let good = session_doc(2);
        assert_eq!(
            select_session(Some("{broken"), Some(&good)).as_deref(),
            Some(good.as_str())
        );
    }

    #[test]
    fn valid_main_wins_over_backup() {
        let main = session_doc(1);
        let backup = session_doc(2);
        assert_eq!(
            select_session(Some(&main), Some(&backup)).as_deref(),
            Some(main.as_str())
        );
    }

    #[test]
    fn corrupt_main_and_backup_load_nothing() {
        assert_eq!(select_session(Some("nope"), Some("[1,2]")), None);
        assert_eq!(select_session(None, None), None);
    }
}
