//! Rolling local diagnostics log.

use std::io::Write;
use std::sync::Mutex;
use tauri::Manager;

pub struct LogFileLock(pub Mutex<()>);

const MAX_LOG_FILE_BYTES: u64 = 5 * 1024 * 1024;
const MAX_LOG_ENTRY_BYTES: usize = 8 * 1024;
const LOG_FILE_NAME: &str = "arlet.log";

fn log_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    crate::app_paths::log_dir(app)
}

fn log_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(log_dir(app)?.join(LOG_FILE_NAME))
}

fn truncate_entry(entry: &str) -> String {
    if entry.len() <= MAX_LOG_ENTRY_BYTES {
        return entry.to_string();
    }
    // Slicing inside a multibyte char panics, and release builds abort.
    let mut boundary = MAX_LOG_ENTRY_BYTES;
    while !entry.is_char_boundary(boundary) {
        boundary -= 1;
    }
    format!("{}… [truncated]", &entry[..boundary])
}

/// Keys that label opaque (non-JWT) tokens, matched case-insensitively.
const TOKEN_KEYS: [&str; 9] = [
    "music-user-token",
    "music_user_token",
    "musicusertoken",
    "media-user-token",
    "media_user_token",
    "mediausertoken",
    "developer-token",
    "developer_token",
    "developertoken",
];

fn is_value_end(c: char) -> bool {
    c.is_whitespace() || matches!(c, '"' | '\'' | '&' | ',' | ';' | '}')
}

fn redact_keyed_tokens(text: &str) -> String {
    let mut result = text.to_string();
    for key in TOKEN_KEYS {
        let mut search_from = 0;
        // ASCII lowercasing keeps byte offsets aligned with `result`.
        while let Some(found) = result.to_ascii_lowercase()[search_from..].find(key) {
            let key_end = search_from + found + key.len();
            let rest = &result[key_end..];
            let separator = rest
                .char_indices()
                .find(|(_, c)| !matches!(c, '"' | '\'' | ':' | '=') && !c.is_whitespace())
                .map(|(i, _)| i)
                .unwrap_or(rest.len());
            let has_assignment = rest[..separator].contains([':', '=']);
            let value_start = key_end + separator;
            let value_end = result[value_start..]
                .find(is_value_end)
                .map(|i| value_start + i)
                .unwrap_or(result.len());
            if has_assignment && value_end > value_start {
                result.replace_range(value_start..value_end, "[REDACTED]");
                search_from = value_start + "[REDACTED]".len();
            } else {
                search_from = key_end;
            }
        }
    }
    result
}

fn starts_with_ascii_ignore_case(text: &str, start: usize, needle: &str) -> bool {
    text.get(start..start + needle.len())
        .is_some_and(|slice| slice.eq_ignore_ascii_case(needle))
}

fn is_profile_name_char(c: char) -> bool {
    !matches!(
        c,
        '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\r' | '\n'
    )
}

/// Replaces `C:\Users\<name>` with `%USERPROFILE%`, spaces in the name included.
fn redact_windows_profile_paths(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut result = String::with_capacity(text.len());
    let mut copied = 0;
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index].is_ascii_alphabetic() && index + 1 < bytes.len() && bytes[index + 1] == b':'
        {
            let mut users_start = index + 2;
            while users_start < bytes.len() && matches!(bytes[users_start], b'\\' | b'/') {
                users_start += 1;
            }
            if users_start > index + 2 && starts_with_ascii_ignore_case(text, users_start, "Users")
            {
                let mut name_start = users_start + 5;
                while name_start < bytes.len() && matches!(bytes[name_start], b'\\' | b'/') {
                    name_start += 1;
                }
                if name_start > users_start + 5 {
                    let mut name_end = name_start;
                    while name_end < bytes.len() {
                        let Some(ch) = text[name_end..].chars().next() else {
                            break;
                        };
                        if !is_profile_name_char(ch) {
                            break;
                        }
                        name_end += ch.len_utf8();
                    }
                    if name_end > name_start {
                        result.push_str(&text[copied..index]);
                        result.push_str("%USERPROFILE%");
                        copied = name_end;
                        index = name_end;
                        continue;
                    }
                }
            }
        }
        let Some(ch) = text[index..].chars().next() else {
            break;
        };
        index += ch.len_utf8();
    }
    result.push_str(&text[copied..]);
    result
}

fn redact_sensitive(text: &str) -> String {
    let patterns = [
        "eyJ", // JWT prefix (base64 of `{"` )
    ];
    let mut result = redact_keyed_tokens(text);
    for pattern in patterns {
        // Loop: one entry can carry several tokens (dev token + user token).
        while let Some(start) = result.find(pattern) {
            let end = result[start..]
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'' || c == ',')
                .map(|i| start + i)
                .unwrap_or(result.len());
            result.replace_range(start..end, "[REDACTED]");
        }
    }
    redact_windows_profile_paths(&result)
}

/// Appends one line, first rotating a file past the cap to `arlet.log.1`, so
/// one rotated file keeps the history before a crash.
fn append_line(path: &std::path::Path, line: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if std::fs::metadata(path).is_ok_and(|metadata| metadata.len() > MAX_LOG_FILE_BYTES) {
        let rotated = path.with_extension("log.1");
        let _ = std::fs::remove_file(&rotated);
        if std::fs::rename(path, &rotated).is_err() {
            let _ = std::fs::remove_file(path);
        }
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    writeln!(file, "{line}")
}

/// Appends a `[native]` line to `arlet.log` without an `AppHandle`, for
/// failures before or outside Tauri (startup, panics). Written even with
/// Debug Mode off: these are the only record of a crash. Best effort: it
/// never fails or panics, because its callers are already failing. It takes
/// no lock (the panic hook may run while one is held), so a rotation racing
/// `append_local_log` can lose the rotated file; the size cap still holds.
pub fn write_native_log(message: &str) {
    let Some(dir) = crate::app_paths::native_log_dir() else {
        return;
    };
    let entry = format!("[{}] [native] {}", iso_timestamp_now(), message);
    let safe_entry = redact_sensitive(&truncate_entry(&entry))
        .replace('\r', "\\r")
        .replace('\n', "\\n");
    let _ = append_line(&dir.join(LOG_FILE_NAME), &safe_entry);
}

/// Release builds abort on panic with no console, which leaves only exit
/// code 0xC0000409. The hook writes the message and source location to
/// `arlet.log` first.
pub fn install_panic_hook() {
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}", l.file(), l.line()))
            .unwrap_or_else(|| "unknown location".to_string());
        let payload = info.payload();
        let message = payload
            .downcast_ref::<&str>()
            .map(|s| (*s).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-text panic".to_string());
        let thread = std::thread::current();
        write_native_log(&format!(
            "Arlet crashed (thread {}): {} at {}",
            thread.name().unwrap_or("unnamed"),
            message,
            location
        ));
        default_hook(info);
    }));
}

/// UTC time in the same `2026-01-31T12:00:00.000Z` form the app logs use.
fn iso_timestamp_now() -> String {
    let since_epoch = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = since_epoch.as_secs();
    let millis = since_epoch.subsec_millis();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Howard Hinnant's days-to-civil conversion.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60
    )
}

#[tauri::command(async)]
pub fn append_local_log(app: tauri::AppHandle, entry: String) -> Result<(), String> {
    // The log file is opt-in (Settings > Debug Mode). The in-memory recent
    // log that support reports copy is kept either way.
    if !crate::settings::debug_mode() {
        return Ok(());
    }
    let state = app.state::<LogFileLock>();
    let _guard = state
        .0
        .lock()
        .map_err(|_| "Log lock poisoned".to_string())?;
    let path = log_path(&app)?;
    // Embedded line breaks would let one entry forge further log lines.
    let safe_entry = redact_sensitive(&truncate_entry(&entry))
        .replace('\r', "\\r")
        .replace('\n', "\\n");
    append_line(&path, &safe_entry).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_log_dir(app: tauri::AppHandle) -> Result<String, String> {
    log_dir(&app).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command(async)]
pub fn clear_logs(app: tauri::AppHandle) -> Result<(), String> {
    let state = app.state::<LogFileLock>();
    let _guard = state
        .0
        .lock()
        .map_err(|_| "Log lock poisoned".to_string())?;
    let path = log_path(&app)?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    // Rotation keeps the previous history here, so clearing must drop it too.
    let rotated = path.with_extension("log.1");
    if rotated.exists() {
        std::fs::remove_file(&rotated).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truncate_entry_preserves_short() {
        let short = "hello world";
        assert_eq!(truncate_entry(short), short);
    }

    #[test]
    fn truncate_entry_clips_long() {
        let long = "a".repeat(MAX_LOG_ENTRY_BYTES + 100);
        let result = truncate_entry(&long);
        assert!(result.len() < long.len());
        assert!(result.ends_with("… [truncated]"));
    }

    // Failure modes: a multibyte char straddling the byte limit panics (and
    // aborts the release process); an all-multibyte entry never finds a
    // boundary; a clipped body exceeds the limit; an entry exactly at the
    // limit is clipped needlessly.
    #[test]
    fn truncate_entry_never_splits_multibyte_chars() {
        for prefix_len in 0..4 {
            let entry = format!(
                "{}{}",
                "a".repeat(prefix_len),
                "€".repeat(MAX_LOG_ENTRY_BYTES)
            );
            let result = truncate_entry(&entry);
            assert!(result.ends_with("… [truncated]"));
            let body = result.trim_end_matches("… [truncated]");
            assert!(body.len() <= MAX_LOG_ENTRY_BYTES);
        }
    }

    #[test]
    fn truncate_entry_keeps_entry_at_exact_limit() {
        let exact = "a".repeat(MAX_LOG_ENTRY_BYTES);
        assert_eq!(truncate_entry(&exact), exact);
    }

    #[test]
    fn redact_jwt_tokens() {
        let text = "Authorization: Bearer eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.payload";
        let result = redact_sensitive(text);
        assert!(result.contains("[REDACTED]"));
        assert!(!result.contains("eyJ"));
    }

    #[test]
    fn redact_all_jwt_tokens_in_entry() {
        let text = "dev=eyJkZXYtdG9rZW4 user=eyJ1c2VyLXRva2Vu";
        let result = redact_sensitive(text);
        assert!(!result.contains("eyJ"));
        assert_eq!(result.matches("[REDACTED]").count(), 2);
    }

    // Failure mode: Music User Tokens are not JWTs, so header, query, and
    // JSON-keyed values slipped past the eyJ rule.
    #[test]
    fn redact_music_user_token_by_key() {
        let token = "AqmL0f7xY2/Zp+Q9wR3kT8vN1bC4dE6gH5jK7mP0sU2yW==";
        for text in [
            format!("Music-User-Token: {token}"),
            format!("media-user-token={token}&l=en"),
            format!(r#"{{"musicUserToken":"{token}"}}"#),
            format!("developerToken = '{token}'"),
        ] {
            let result = redact_sensitive(&text);
            assert!(!result.contains(token), "leaked in {result}");
            assert!(result.contains("[REDACTED]"));
        }
    }

    // Failure modes: the native log, written regardless of Debug Mode, grows
    // without limit in a crash loop; rotation drops the previous history
    // instead of keeping one file; a file under the cap is rotated; a line is
    // written without its newline.
    #[test]
    fn appends_rotate_a_full_log_and_keep_one_previous_file() {
        let dir = std::env::temp_dir().join(format!("arlet-log-rotate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(LOG_FILE_NAME);
        let full = vec![b'x'; MAX_LOG_FILE_BYTES as usize + 1];
        std::fs::write(&path, &full).unwrap();
        append_line(&path, "after rotation").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "after rotation\n");
        assert_eq!(
            std::fs::read(path.with_extension("log.1")).unwrap().len(),
            full.len()
        );
        append_line(&path, "second").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "after rotation\nsecond\n"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn redact_preserves_normal_text() {
        let text = "GET /v1/catalog/us/songs status=200";
        assert_eq!(redact_sensitive(text), text);
    }

    // Failure modes: a profile path with spaces only hides the user name; a
    // second path on the same line leaks; a lower-case drive or Users leaks;
    // a non-profile path is changed; a Unicode name is cut mid-character;
    // doubled separators after the drive or Users leak.
    #[test]
    fn redact_windows_profile_paths_hides_the_user_name() {
        let text = r"C:\Users\Jane Doe\AppData\Local\arlet-library.db";
        assert_eq!(
            redact_sensitive(text),
            r"%USERPROFILE%\AppData\Local\arlet-library.db"
        );
        let two = r"one c:\users\Jane Doe\a.db two C:\Users\Other User\b.db";
        let result = redact_sensitive(two);
        assert_eq!(result, r"one %USERPROFILE%\a.db two %USERPROFILE%\b.db");
        let unicode = r"C:\Users\Zoë Ångström\AppData\arlet.log";
        assert_eq!(
            redact_sensitive(unicode),
            r"%USERPROFILE%\AppData\arlet.log"
        );
        let other = r"C:\ProgramData\Arlet\arlet.log";
        assert_eq!(redact_sensitive(other), other);
        let doubled = r"C:\\Users\\Jane Doe\\AppData\\Local\\arlet-library.db";
        assert_eq!(
            redact_sensitive(doubled),
            r"%USERPROFILE%\\AppData\\Local\\arlet-library.db"
        );
    }
}
