//! Small JSON files kept with a backup: settings, pins and the saved queue.
//!
//! Damaged content (wrong shape, not UTF-8, over the size limit) falls back to
//! the backup, then to empty with the damaged file set aside. A file that stays
//! unreadable is an error, so a lock never brings back an older copy.

use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Backup and security tools hold files briefly: about 250 ms in all.
const LOCK_RETRIES: u32 = 5;
const LOCK_RETRY_WAIT: Duration = Duration::from_millis(50);

/// What a file and its backup hold.
pub(crate) enum Saved {
    Found(String),
    /// No file, and no usable backup.
    Missing,
    /// The file is damaged, and no valid backup covers it.
    Damaged,
}

pub(crate) fn backup_path(path: &Path) -> PathBuf {
    path.with_extension("json.bak")
}

fn temporary_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".tmp");
    PathBuf::from(name)
}

fn damaged_path(path: &Path) -> PathBuf {
    path.with_extension("json.damaged")
}

fn retried<T, E>(
    mut run: impl FnMut() -> Result<T, E>,
    retry: impl Fn(&E) -> bool,
) -> Result<T, E> {
    let mut result = run();
    for _ in 0..LOCK_RETRIES {
        if !result.as_ref().is_err_and(&retry) {
            break;
        }
        std::thread::sleep(LOCK_RETRY_WAIT);
        result = run();
    }
    result
}

/// Reads at most `max_bytes + 1` bytes, so an oversized local file is rejected
/// before its full contents are allocated. `None` means oversized.
pub(crate) fn read_bounded_text(path: &Path, max_bytes: usize) -> io::Result<Option<String>> {
    retried(
        || {
            let mut content = String::new();
            std::fs::File::open(path)?
                .take((max_bytes as u64).saturating_add(1))
                .read_to_string(&mut content)?;
            Ok((content.len() <= max_bytes).then_some(content))
        },
        |error: &io::Error| !matches!(error.kind(), ErrorKind::NotFound | ErrorKind::InvalidData),
    )
}

fn read_one(path: &Path, max_bytes: usize, is_valid: &impl Fn(&str) -> bool) -> io::Result<Saved> {
    match read_bounded_text(path, max_bytes) {
        Ok(Some(content)) if is_valid(&content) => Ok(Saved::Found(content)),
        Ok(_) => Ok(Saved::Damaged),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Saved::Missing),
        // Bytes that are not UTF-8 are a damaged file, not an unreadable one.
        Err(error) if error.kind() == ErrorKind::InvalidData => Ok(Saved::Damaged),
        Err(error) => Err(error),
    }
}

/// The file, or else its backup. Changes nothing on disk.
pub(crate) fn read(
    path: &Path,
    max_bytes: usize,
    is_valid: impl Fn(&str) -> bool,
) -> io::Result<Saved> {
    let main = read_one(path, max_bytes, &is_valid)?;
    if let Saved::Found(_) = main {
        return Ok(main);
    }
    // A failed swap can leave only the backup behind.
    Ok(match read_one(&backup_path(path), max_bytes, &is_valid)? {
        Saved::Found(content) => Saved::Found(content),
        _ => main,
    })
}

/// Like `read`, and moves a damaged file aside so the next save starts clean.
pub(crate) fn load(
    path: &Path,
    max_bytes: usize,
    is_valid: impl Fn(&str) -> bool,
) -> io::Result<Option<String>> {
    Ok(match read(path, max_bytes, is_valid)? {
        Saved::Found(content) => Some(content),
        Saved::Missing => None,
        Saved::Damaged => {
            // If the move fails, the next save overwrites the damaged file.
            let _ = std::fs::rename(path, damaged_path(path));
            None
        }
    })
}

/// Writes `content`, first backing up what `backup` returns for the current
/// file. `None` keeps the old backup, so a damaged file never replaces it.
pub(crate) fn save(
    path: &Path,
    content: &str,
    max_bytes: usize,
    backup: impl FnOnce(String) -> Option<String>,
) -> Result<(), String> {
    if let Some(previous) = read_bounded_text(path, max_bytes)
        .ok()
        .flatten()
        .and_then(backup)
    {
        let _ = atomic_write_text(&backup_path(path), &previous);
    }
    atomic_write_text(path, content)
}

/// Deletes the file and every copy of it: they all hold the same data.
pub(crate) fn remove(path: &Path) -> Result<(), String> {
    let backup = backup_path(path);
    let mut failures = Vec::new();
    // The backup goes first, so a partial failure cannot restore from it.
    for file in [
        temporary_path(&backup),
        backup.clone(),
        temporary_path(path),
        damaged_path(path),
        path.to_path_buf(),
    ] {
        if let Err(error) = std::fs::remove_file(file) {
            if error.kind() != ErrorKind::NotFound {
                failures.push(error.to_string());
            }
        }
    }
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("; "))
    }
}

pub(crate) fn atomic_write_text(path: &Path, content: &str) -> Result<(), String> {
    let tmp = temporary_path(path);
    let written = (|| -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        file.write_all(content.as_bytes())
            .map_err(|e| e.to_string())?;
        // Flush data before the swap, or a power loss can leave the renamed
        // file empty.
        file.sync_all().map_err(|e| e.to_string())
    })();
    if let Err(error) = written {
        // A partly written temp file must never be moved into place.
        let _ = std::fs::remove_file(&tmp);
        return Err(error);
    }

    // On Windows, ReplaceFileW swaps an existing file in one step and keeps
    // its attributes and ACLs. MoveFileExW covers the first save, when no
    // destination exists yet.
    let swapped = retried(
        || {
            #[cfg(target_os = "windows")]
            let swapped = replace_existing_windows(&tmp, path);
            #[cfg(not(target_os = "windows"))]
            let swapped = std::fs::rename(&tmp, path).map_err(|e| e.to_string());
            swapped
        },
        |_| true,
    );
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
fn replace_existing_windows(temporary: &Path, destination: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::{
        MoveFileExW, ReplaceFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        REPLACEFILE_WRITE_THROUGH,
    };

    fn wide(path: &Path) -> Vec<u16> {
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
        // The backup is made before this runs, so passing null here avoids
        // exposing another transient file to readers.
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

#[cfg(test)]
mod tests {
    use super::*;

    fn scoped_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("arlet-store-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn valid(content: &str) -> bool {
        content.starts_with('{') && content.ends_with('}')
    }

    fn load_small(path: &Path) -> std::io::Result<Option<String>> {
        load(path, 64, valid)
    }

    // Failure modes: a missing main file ignores the backup a failed swap left;
    // a damaged main file (bad shape, not UTF-8, over the limit) is not
    // replaced by the backup; a valid main file loses to the backup.
    #[test]
    fn backup_covers_a_missing_or_damaged_main_file() {
        let dir = scoped_dir("fallback");
        let path = dir.join("saved.json");
        assert_eq!(load_small(&path).unwrap(), None);
        std::fs::write(backup_path(&path), "{old}").unwrap();
        assert_eq!(load_small(&path).unwrap().as_deref(), Some("{old}"));
        let oversized = format!("{{{}}}", "x".repeat(64));
        for damaged in [&b"{broken"[..], b"\xff\xfe", oversized.as_bytes()] {
            std::fs::write(&path, damaged).unwrap();
            assert_eq!(load_small(&path).unwrap().as_deref(), Some("{old}"));
        }
        std::fs::write(&path, "{new}").unwrap();
        assert_eq!(load_small(&path).unwrap().as_deref(), Some("{new}"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Failure modes: a damaged file with no valid backup returns an error, so
    // the list can never be saved again; it is deleted instead of kept; a
    // damaged backup is returned as content.
    #[test]
    fn damaged_file_without_a_valid_backup_is_set_aside() {
        let dir = scoped_dir("set-aside");
        let path = dir.join("saved.json");
        std::fs::write(&path, "{broken").unwrap();
        std::fs::write(backup_path(&path), "also broken").unwrap();
        assert_eq!(load_small(&path).unwrap(), None);
        assert!(!path.exists());
        assert_eq!(
            std::fs::read_to_string(dir.join("saved.json.damaged")).unwrap(),
            "{broken"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Failure modes: an invalid current file overwrites the good backup; a
    // valid current file is not backed up.
    #[test]
    fn only_a_valid_file_replaces_the_backup() {
        let dir = scoped_dir("backup-guard");
        let path = dir.join("saved.json");
        std::fs::write(&path, "{broken").unwrap();
        std::fs::write(backup_path(&path), "{old}").unwrap();
        let keep = |current: String| valid(&current).then_some(current);
        save(&path, "{one}", 64, keep).unwrap();
        assert_eq!(
            std::fs::read_to_string(backup_path(&path)).unwrap(),
            "{old}"
        );
        save(&path, "{two}", 64, keep).unwrap();
        assert_eq!(
            std::fs::read_to_string(backup_path(&path)).unwrap(),
            "{one}"
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{two}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Failure modes: a sign-out leaves the backup, an interrupted temp file or
    // a set-aside copy on disk, each of which holds account data.
    #[test]
    fn remove_deletes_every_copy() {
        let dir = scoped_dir("remove");
        let path = dir.join("saved.json");
        for name in [
            "saved.json",
            "saved.json.bak",
            "saved.json.tmp",
            "saved.json.bak.tmp",
            "saved.json.damaged",
        ] {
            std::fs::write(dir.join(name), "{}").unwrap();
        }
        remove(&path).unwrap();
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
        remove(&path).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Holds `path` open with the given sharing, then lets go after `hold`.
    #[cfg(windows)]
    fn hold(path: &Path, share: u32, hold: Duration) -> std::thread::JoinHandle<()> {
        use std::os::windows::fs::OpenOptionsExt;
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(share)
            .open(path)
            .unwrap();
        std::thread::spawn(move || {
            std::thread::sleep(hold);
            drop(held);
        })
    }

    // Failure modes: a short lock fails the read or the save instead of being
    // waited out; a short lock makes the older backup load.
    #[cfg(windows)]
    #[test]
    fn short_locks_are_waited_out() {
        const SHARE_NONE: u32 = 0;
        const SHARE_READ: u32 = 1;
        let dir = scoped_dir("short-lock");
        let path = dir.join("saved.json");
        std::fs::write(&path, "{new}").unwrap();
        std::fs::write(backup_path(&path), "{old}").unwrap();
        let lock = hold(&path, SHARE_NONE, Duration::from_millis(100));
        assert_eq!(load_small(&path).unwrap().as_deref(), Some("{new}"));
        lock.join().unwrap();
        // Readable, but the swap is refused until the holder lets go.
        let lock = hold(&path, SHARE_READ, Duration::from_millis(100));
        atomic_write_text(&path, "{next}").unwrap();
        lock.join().unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{next}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Failure modes: a file that stays locked loads the older backup, which a
    // later save then writes over the newer file; a locked file is set aside
    // as damaged; a locked backup behind a damaged main file reads as empty.
    #[cfg(windows)]
    #[test]
    fn lasting_lock_is_an_error() {
        let dir = scoped_dir("lasting-lock");
        let path = dir.join("saved.json");
        std::fs::write(&path, "{new}").unwrap();
        std::fs::write(backup_path(&path), "{old}").unwrap();
        let lock = hold(&path, 0, Duration::from_secs(1));
        assert!(load_small(&path).is_err());
        lock.join().unwrap();
        std::fs::write(&path, "{broken").unwrap();
        let lock = hold(&backup_path(&path), 0, Duration::from_secs(1));
        assert!(load_small(&path).is_err());
        assert!(path.exists());
        lock.join().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
