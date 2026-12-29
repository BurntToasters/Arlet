//! Library metadata cache in SQLite, behind fixed commands. The webview gets
//! no generic SQL access, and the schema carries its own version.
//!
//! Failure modes: a failed section replacement must leave the previous cache
//! exactly as it was; a page write must not re-scan the whole section; an
//! interrupted schema upgrade must roll back and be safe to retry; damage past
//! the header must not survive a restart or block sign-out; signed-out data
//! must not stay readable in free pages or the write-ahead log.

use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use serde_json::Value;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedPage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub items: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    pub updated_at: i64,
}

/// What reads return: stored payloads go to the webview as they were written,
/// so a read does not parse and re-serialize every item.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedPageView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub items: Vec<Box<RawValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<String>,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheMeta {
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storefront: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_refresh_at: Option<i64>,
}

pub const SCHEMA_VERSION: i64 = 3;
/// Apple pages hold a few hundred items; this bounds a hostile write.
pub const MAX_PAGE_ITEMS: usize = 10_000;
pub const MAX_KEY_LENGTH: usize = 2048;
/// Serialized item data for one page; a hostile write cannot fill the disk.
pub const MAX_PAGE_BYTES: usize = 16 * 1024 * 1024;
/// A whole library is many sections of about 100 items per page. 512 pages
/// covers a 50k-item section (and the frontend's 500-page full load), while
/// 64 MiB leaves about 128 KiB per page for ordinary metadata. A write past
/// either cap evicts the section's oldest pages, so a cursor per write cannot
/// grow the file or a `read_section` response without bound.
pub const MAX_SECTION_PAGES: i64 = 512;
pub const MAX_SECTION_BYTES: i64 = 64 * 1024 * 1024;
/// The section caps do not bound how many sections or scopes exist, so the
/// whole database is capped too. Past it, a write evicts the oldest pages in
/// any section or scope (never the page just written).
pub const MAX_DATABASE_BYTES: i64 = 512 * 1024 * 1024;
/// One scope is in use; this bounds rows that page eviction never removes.
pub const MAX_META_ROWS: i64 = 64;
pub const DATABASE_FILE: &str = "arlet-library.db";

/// The shape of cached rows, kept in the header's `application_id`. Raise it
/// when stored items change shape, and the cached library is fetched again.
/// A file that records none was written before the number existed, as 1.
const ROW_FORMAT: i64 = 1;

/// Version 1 matches the tables the former SQL plugin created, so an
/// existing cache migrates in place. Add later versions as new steps.
const SCHEMA_V1: &str = "
CREATE TABLE IF NOT EXISTS music_resources (
  scope TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
  payload TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, resource_type, resource_id));
CREATE TABLE IF NOT EXISTS music_pages (
  scope TEXT NOT NULL, section TEXT NOT NULL, cursor TEXT NOT NULL,
  next_cursor TEXT, updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope, section, cursor));
CREATE TABLE IF NOT EXISTS music_page_items (
  scope TEXT NOT NULL, section TEXT NOT NULL, cursor TEXT NOT NULL,
  position INTEGER NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
  PRIMARY KEY (scope, section, cursor, position));
CREATE TABLE IF NOT EXISTS cache_meta (
  scope TEXT PRIMARY KEY, storefront TEXT, last_refresh_at INTEGER);
";

/// Version 2 indexes item links by resource so unreferenced resources can be
/// found cheaply, and drops the orphans earlier builds left behind.
const SCHEMA_V2: &str = "
CREATE INDEX IF NOT EXISTS music_page_items_resource
  ON music_page_items(scope, resource_type, resource_id);
DELETE FROM music_resources WHERE NOT EXISTS (
  SELECT 1 FROM music_page_items i WHERE i.scope = music_resources.scope
    AND i.resource_type = music_resources.resource_type
    AND i.resource_id = music_resources.resource_id);
";

/// Version 3 keeps each page's item byte total, so writing a page does not
/// re-sum the whole section, and backfills existing pages once.
const SCHEMA_V3: &str = "
ALTER TABLE music_pages ADD COLUMN item_bytes INTEGER NOT NULL DEFAULT 0;
UPDATE music_pages SET item_bytes = COALESCE((
  SELECT SUM(LENGTH(CAST(r.payload AS BLOB)))
  FROM music_page_items i
  JOIN music_resources r ON r.scope = i.scope
    AND r.resource_type = i.resource_type AND r.resource_id = i.resource_id
  WHERE i.scope = music_pages.scope AND i.section = music_pages.section
    AND i.cursor = music_pages.cursor), 0);
";

const CACHE_TABLES: [&str; 4] = [
    "music_page_items",
    "music_pages",
    "music_resources",
    "cache_meta",
];

/// Deletes a resource once no page links to it.
const DELETE_IF_ORPHAN: &str = "DELETE FROM music_resources
  WHERE scope = ?1 AND resource_type = ?2 AND resource_id = ?3
    AND NOT EXISTS (SELECT 1 FROM music_page_items
      WHERE scope = ?1 AND resource_type = ?2 AND resource_id = ?3)";

const OWN_ROW_SECTIONS: [&str; 4] = ["album:", "artist:", "playlist:", "playlist-folder:"];

/// A write-ahead log past this is truncated when SQLite next restarts it.
const WAL_SIZE_LIMIT: i64 = 4 * 1024 * 1024;

/// Free pages above this share of the file trigger a VACUUM on open.
const VACUUM_FREE_RATIO: f64 = 0.25;

std::thread_local! {
    /// Set when a statement on this thread reports a damaged file. Errors are
    /// plain strings from here on, so the result code would otherwise be lost.
    static CORRUPTION_SEEN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn sql_error(error: rusqlite::Error) -> String {
    if is_corruption(&error) {
        CORRUPTION_SEEN.set(true);
    }
    format!("Library cache error: {error}")
}

/// Release builds have no console, so failures go to arlet.log. Messages carry
/// error codes only: SQLite error text can hold a profile path.
fn log_failure(message: &str) {
    // Unit tests damage files on purpose; they must not write to the real log.
    if !cfg!(test) {
        crate::logging::write_native_log(message);
    }
}

fn error_code(error: &rusqlite::Error) -> String {
    error
        .sqlite_error_code()
        .map_or_else(|| "unknown error".to_string(), |code| format!("{code:?}"))
}

fn check_key(name: &str, value: &str) -> Result<(), String> {
    if value.len() > MAX_KEY_LENGTH {
        return Err(format!("Library cache {name} is too long"));
    }
    Ok(())
}

pub fn migrate(conn: &mut Connection) -> Result<(), String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(sql_error)?;
    if version > SCHEMA_VERSION {
        return Err(format!(
            "Library cache schema {version} is newer than this build ({SCHEMA_VERSION})"
        ));
    }
    let recorded: i64 = conn
        .query_row("PRAGMA application_id", [], |row| row.get(0))
        .map_err(sql_error)?;
    let same_rows = recorded == ROW_FORMAT || (recorded == 0 && ROW_FORMAT == 1);
    // An up-to-date cache must stay readable on a full or read-only disk.
    if version == SCHEMA_VERSION && same_rows {
        return Ok(());
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    if version < 1 {
        tx.execute_batch(SCHEMA_V1).map_err(sql_error)?;
    }
    if version < 2 {
        tx.execute_batch(SCHEMA_V2).map_err(sql_error)?;
    }
    if version < 3 {
        tx.execute_batch(SCHEMA_V3).map_err(sql_error)?;
    }
    if !same_rows {
        for table in CACHE_TABLES {
            tx.execute(&format!("DELETE FROM {table}"), [])
                .map_err(sql_error)?;
        }
    }
    tx.pragma_update(None, "user_version", SCHEMA_VERSION)
        .map_err(sql_error)?;
    tx.pragma_update(None, "application_id", ROW_FORMAT)
        .map_err(sql_error)?;
    tx.commit().map_err(sql_error)
}

struct OpenError {
    message: String,
    /// Only a corrupt file or one from a newer build may be deleted. A
    /// transient error (busy, disk full) keeps the cache for the next try.
    disposable: bool,
}

fn is_corruption(error: &rusqlite::Error) -> bool {
    matches!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}

/// How long a cache write waits for the deferred VACUUM, which holds the write
/// lock for its whole run. Waiting is preferred over holding the app's
/// connection mutex: that would also block reads and the first command, while
/// a busy timeout leaves the lock free for readers and only delays writers.
/// Cache commands are async and off the UI thread, so the wait is harmless.
const WRITE_BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

/// Reads have their own connection, so a short wait is enough for the rare
/// WAL recovery or checkpoint race; a longer one would only stall a page.
const READ_BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

fn open_and_migrate(path: &std::path::Path) -> Result<Connection, OpenError> {
    let sqlite = |error: rusqlite::Error| OpenError {
        disposable: is_corruption(&error),
        message: sql_error(error),
    };
    let mut conn = Connection::open(path).map_err(sqlite)?;
    conn.busy_timeout(WRITE_BUSY_TIMEOUT).map_err(sqlite)?;
    tune_journal(&conn);
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(sqlite)?;
    if version > SCHEMA_VERSION {
        return Err(OpenError {
            message: format!(
                "Library cache schema {version} is newer than this build ({SCHEMA_VERSION})"
            ),
            disposable: true,
        });
    }
    migrate(&mut conn).map_err(|message| OpenError {
        disposable: message.contains("malformed") || message.contains("not a database"),
        message,
    })?;
    Ok(conn)
}

/// WAL keeps readers from waiting on the writer, and NORMAL sync cannot corrupt
/// a WAL database (a power loss may drop the last commits). If WAL cannot be
/// enabled the rollback journal still works, so this logs and continues.
/// Synchronous and secure_delete are per connection, so they are set on every
/// open. secure_delete zeroes removed rows, which hold account library data.
fn tune_journal(conn: &Connection) {
    match conn.query_row("PRAGMA journal_mode = WAL", [], |row| {
        row.get::<_, String>(0)
    }) {
        Ok(mode) if mode.eq_ignore_ascii_case("wal") => {}
        Ok(mode) => log_failure(&format!(
            "Library cache WAL unavailable, journal mode is {mode}"
        )),
        Err(error) => log_failure(&format!(
            "Library cache WAL unavailable: {}",
            error_code(&error)
        )),
    }
    if let Err(error) = conn.pragma_update(None, "synchronous", "NORMAL") {
        log_failure(&format!(
            "Library cache synchronous setting failed: {}",
            error_code(&error)
        ));
    }
    if let Err(error) = conn.query_row("PRAGMA secure_delete = ON", [], |_| Ok(())) {
        log_failure(&format!(
            "Library cache secure delete setting failed: {}",
            error_code(&error)
        ));
    }
    let limit = format!("PRAGMA journal_size_limit = {WAL_SIZE_LIMIT}");
    if let Err(error) = conn.query_row(&limit, [], |_| Ok(())) {
        log_failure(&format!(
            "Library cache log size limit failed: {}",
            error_code(&error)
        ));
    }
}

/// Removed rows stay readable in the write-ahead log until it is truncated.
fn truncate_wal(conn: &Connection) {
    match conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        row.get::<_, i64>(0)
    }) {
        Ok(0) => {}
        Ok(_) => log_failure("Library cache checkpoint was blocked"),
        Err(error) => log_failure(&format!(
            "Library cache checkpoint failed: {}",
            error_code(&error)
        )),
    }
}

/// Deleted rows leave free pages behind; reclaim them once they make up a
/// large share of the file. Runs on its own connection after the first
/// command, so the shared connection is not held while it works. VACUUM is
/// transactional, so an exit mid-run leaves the file intact.
fn compact_if_sparse(path: &std::path::Path) {
    let Ok(conn) = Connection::open(path) else {
        return;
    };
    let _ = conn.busy_timeout(std::time::Duration::from_secs(5));
    let pragma =
        |name: &str| conn.query_row(&format!("PRAGMA {name}"), [], |row| row.get::<_, i64>(0));
    if let (Ok(pages), Ok(free)) = (pragma("page_count"), pragma("freelist_count")) {
        if pages > 0 && free as f64 / pages as f64 > VACUUM_FREE_RATIO {
            match conn.execute_batch("VACUUM") {
                // The compacted database went through the log, which would
                // otherwise keep that size.
                Ok(()) => truncate_wal(&conn),
                Err(error) => log_failure(&format!(
                    "Library cache VACUUM failed: {}",
                    error_code(&error)
                )),
            }
        }
    }
}

fn database_files(path: &std::path::Path) -> Vec<std::path::PathBuf> {
    ["", "-journal", "-wal", "-shm"]
        .iter()
        .map(|suffix| {
            let mut file = path.as_os_str().to_owned();
            file.push(suffix);
            std::path::PathBuf::from(file)
        })
        .collect()
}

/// Side files go first: a leftover WAL would be replayed onto the next
/// database and bring the deleted rows back.
fn delete_database_files(path: &std::path::Path) -> Result<(), String> {
    let mut failures = Vec::new();
    for file in database_files(path).into_iter().rev() {
        if let Err(error) = std::fs::remove_file(file) {
            if error.kind() != std::io::ErrorKind::NotFound {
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

/// The cache is disposable: a corrupt file or one from a newer build is
/// deleted and recreated instead of blocking the library.
pub fn open_at(path: &std::path::Path) -> Result<Connection, String> {
    match open_and_migrate(path) {
        Ok(conn) => Ok(conn),
        Err(first) if first.disposable => {
            // A file that could not be deleted fails the reopen below.
            match delete_database_files(path) {
                Ok(()) => log_failure(
                    "Library cache was damaged or from a newer Arlet and was deleted; it is rebuilt.",
                ),
                // std::io error text carries no path.
                Err(error) => log_failure(&format!(
                    "Unable to delete the unusable library cache: {error}"
                )),
            }
            open_and_migrate(path).map_err(|second| {
                log_failure("Library cache could not be rebuilt.");
                format!("{}; reset failed: {}", first.message, second.message)
            })
        }
        Err(first) => Err(first.message),
    }
}

/// Moves a cache from the roaming config dir (where the former SQL plugin
/// kept it) to the local data dir, so a large disposable file does not roam
/// with domain profiles. A failed move just starts a fresh cache.
fn move_legacy_cache(legacy: &std::path::Path, target: &std::path::Path) {
    // Side files without their database would be replayed onto the next one.
    if !target.exists() {
        for file in database_files(target).into_iter().skip(1) {
            let _ = std::fs::remove_file(file);
        }
    }
    if !legacy.exists() {
        return;
    }
    // A target from an earlier upgrade wins; leftover legacy files would
    // otherwise linger forever after a downgrade and re-upgrade.
    let target_exists = target.exists();
    for (from, to) in database_files(legacy)
        .into_iter()
        .zip(database_files(target))
    {
        if !from.exists() {
            continue;
        }
        if target_exists || std::fs::rename(&from, &to).is_err() {
            let _ = std::fs::remove_file(&from);
        }
    }
}

fn resource_type(item: &Value) -> String {
    ["resourceType", "type"]
        .iter()
        .find_map(|key| item.get(*key)?.as_str().filter(|value| !value.is_empty()))
        .unwrap_or("resource")
        .to_string()
}

fn resource_id(item: &Value) -> Option<String> {
    item.get("id")?
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

#[derive(Clone)]
struct PageRow {
    cursor: String,
    next: Option<String>,
    updated_at: i64,
}

fn page_rows(
    conn: &Connection,
    scope: &str,
    section: &str,
    cursor: Option<&str>,
) -> Result<Vec<PageRow>, String> {
    let map = |row: &rusqlite::Row<'_>| {
        Ok(PageRow {
            cursor: row.get(0)?,
            next: row
                .get::<_, Option<String>>(1)?
                .filter(|value| !value.is_empty()),
            updated_at: row.get(2)?,
        })
    };
    let rows = match cursor {
        Some(cursor) => conn
            .prepare_cached(
                "SELECT cursor, next_cursor, updated_at FROM music_pages
                 WHERE scope = ?1 AND section = ?2 AND cursor = ?3",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([scope, section, cursor], map)?
                    .collect::<rusqlite::Result<Vec<_>>>()
            }),
        None => conn
            .prepare_cached(
                "SELECT cursor, next_cursor, updated_at FROM music_pages
                 WHERE scope = ?1 AND section = ?2 ORDER BY updated_at ASC",
            )
            .and_then(|mut statement| {
                statement
                    .query_map([scope, section], map)?
                    .collect::<rusqlite::Result<Vec<_>>>()
            }),
    };
    rows.map_err(sql_error)
}

/// One joined query per read, ordered by page then position.
fn read_items(
    conn: &Connection,
    scope: &str,
    section: &str,
    pages: &[PageRow],
) -> Result<Vec<Box<RawValue>>, String> {
    if pages.is_empty() {
        return Ok(Vec::new());
    }
    let map = |row: &rusqlite::Row<'_>| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?));
    let base = "SELECT i.cursor, r.payload FROM music_page_items i
         JOIN music_resources r ON r.scope = i.scope
           AND r.resource_type = i.resource_type AND r.resource_id = i.resource_id
         WHERE i.scope = ?1 AND i.section = ?2";
    let rows = if pages.len() == 1 {
        conn.prepare_cached(&format!("{base} AND i.cursor = ?3 ORDER BY i.position"))
            .and_then(|mut statement| {
                statement
                    .query_map([scope, section, pages[0].cursor.as_str()], map)?
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
    } else {
        conn.prepare_cached(&format!("{base} ORDER BY i.cursor, i.position"))
            .and_then(|mut statement| {
                statement
                    .query_map([scope, section], map)?
                    .collect::<rusqlite::Result<Vec<_>>>()
            })
    }
    .map_err(sql_error)?;
    let mut by_cursor: std::collections::HashMap<String, Vec<Box<RawValue>>> = Default::default();
    for (cursor, payload) in rows {
        // Validates the stored JSON without building a Value tree; bad rows
        // are skipped as before.
        if let Ok(value) = RawValue::from_string(payload) {
            by_cursor.entry(cursor).or_default().push(value);
        }
    }
    Ok(pages
        .iter()
        .flat_map(|page| by_cursor.remove(&page.cursor).unwrap_or_default())
        .collect())
}

pub fn read_page(
    conn: &Connection,
    scope: &str,
    section: &str,
    cursor: Option<&str>,
) -> Result<Option<CachedPageView>, String> {
    check_key("scope", scope)?;
    check_key("section", section)?;
    let key = cursor.unwrap_or("");
    let pages = page_rows(conn, scope, section, Some(key))?;
    let Some(page) = pages.first() else {
        return Ok(None);
    };
    Ok(Some(CachedPageView {
        cursor: (!key.is_empty()).then(|| key.to_string()),
        items: read_items(conn, scope, section, &pages)?,
        next: page.next.clone(),
        updated_at: page.updated_at,
    }))
}

/// All pages of a section in chain order from the first page; falls back to
/// update order when the chain is broken.
pub fn read_section(
    conn: &Connection,
    scope: &str,
    section: &str,
) -> Result<Option<CachedPageView>, String> {
    check_key("scope", scope)?;
    check_key("section", section)?;
    let pages = page_rows(conn, scope, section, None)?;
    if pages.is_empty() {
        return Ok(None);
    }
    let by_cursor: std::collections::HashMap<&str, &PageRow> = pages
        .iter()
        .map(|page| (page.cursor.as_str(), page))
        .collect();
    let mut chain: Vec<PageRow> = Vec::new();
    let mut visited = std::collections::HashSet::new();
    let mut cursor = "";
    while visited.insert(cursor) {
        let Some(page) = by_cursor.get(cursor) else {
            break;
        };
        chain.push((*page).clone());
        match page.next.as_deref() {
            Some(next) => cursor = next,
            None => break,
        }
    }
    let ordered = if chain.len() == pages.len() {
        chain
    } else {
        pages
    };
    let newest = ordered.last().cloned().expect("non-empty pages");
    Ok(Some(CachedPageView {
        cursor: None,
        items: read_items(conn, scope, section, &ordered)?,
        next: newest.next,
        updated_at: newest.updated_at,
    }))
}

/// Item bytes and page count currently stored for one section. The byte total
/// comes from each page's stored `item_bytes`, so a page write does not scan
/// the section. A resource later updated through another section can make a
/// page's total slightly stale; that drift is acceptable for a soft cap.
fn section_usage(conn: &Connection, scope: &str, section: &str) -> Result<(i64, i64), String> {
    conn.prepare_cached(
        "SELECT COUNT(*), COALESCE(SUM(item_bytes), 0) FROM music_pages
         WHERE scope = ?1 AND section = ?2",
    )
    .and_then(|mut statement| {
        statement.query_row([scope, section], |row| Ok((row.get(0)?, row.get(1)?)))
    })
    .map_err(sql_error)
}

/// Evicts the oldest pages until a section is inside both caps. The page just
/// written is kept, so one legitimate large detail page still lands and the
/// loop terminates (a single page is already under the per-page caps).
fn evict_section_overflow(
    tx: &rusqlite::Transaction<'_>,
    scope: &str,
    section: &str,
    keep_cursor: &str,
) -> Result<(), String> {
    let (mut pages, mut bytes) = section_usage(tx, scope, section)?;
    while pages > MAX_SECTION_PAGES || bytes > MAX_SECTION_BYTES {
        let oldest: Option<(String, i64)> = tx
            .prepare_cached(
                "SELECT cursor, item_bytes FROM music_pages
                 WHERE scope = ?1 AND section = ?2 AND cursor <> ?3
                 ORDER BY updated_at ASC, cursor ASC LIMIT 1",
            )
            .map_err(sql_error)?
            .query_row([scope, section, keep_cursor], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()
            .map_err(sql_error)?;
        let Some((oldest, removed_bytes)) = oldest else {
            break;
        };
        let previous = linked_resources(
            tx,
            "SELECT resource_type, resource_id FROM music_page_items
             WHERE scope = ?1 AND section = ?2 AND cursor = ?3",
            &[scope, section, &oldest],
        )?;
        tx.prepare_cached(
            "DELETE FROM music_page_items WHERE scope = ?1 AND section = ?2 AND cursor = ?3",
        )
        .map_err(sql_error)?
        .execute([scope, section, oldest.as_str()])
        .map_err(sql_error)?;
        tx.prepare_cached(
            "DELETE FROM music_pages WHERE scope = ?1 AND section = ?2 AND cursor = ?3",
        )
        .map_err(sql_error)?
        .execute([scope, section, oldest.as_str()])
        .map_err(sql_error)?;
        delete_orphans(tx, scope, &previous)?;
        pages -= 1;
        bytes -= removed_bytes;
    }
    Ok(())
}

/// Bytes in pages that hold data: the file size minus its free pages. Cheap:
/// both values come from the database header.
fn database_used_bytes(conn: &Connection) -> Result<i64, String> {
    let pragma = |name: &str| {
        conn.query_row(&format!("PRAGMA {name}"), [], |row| row.get::<_, i64>(0))
            .map_err(sql_error)
    };
    let used_pages = pragma("page_count")? - pragma("freelist_count")?;
    Ok(used_pages.saturating_mul(pragma("page_size")?))
}

/// Eviction cannot shrink what it has to keep, so a write that is still over
/// the cap afterwards is refused and rolled back.
fn check_database_cap(conn: &Connection, cap: i64) -> Result<(), String> {
    if database_used_bytes(conn)? > cap {
        return Err(format!("Library cache would exceed {cap} bytes"));
    }
    Ok(())
}

/// Evicts the oldest pages in any scope or section until the database is
/// inside `cap`. The page just written, or the whole section a replacement
/// wrote when `keep_cursor` is none, is kept; if those pages alone exceed the
/// cap, the loop stops once nothing else is left. Every page in the chosen
/// scope and section with the same updated_at leaves in that step: pages from
/// one replacement share a timestamp and form a chain, so evicting only its
/// first page would leave a broken chain.
fn evict_database_overflow(
    tx: &rusqlite::Transaction<'_>,
    keep_scope: &str,
    keep_section: &str,
    keep_cursor: Option<&str>,
    cap: i64,
) -> Result<(), String> {
    while database_used_bytes(tx)? > cap {
        let oldest: Option<(String, String, i64)> = tx
            .prepare_cached(
                "SELECT scope, section, updated_at FROM music_pages
                 WHERE NOT (scope = ?1 AND section = ?2 AND (?3 IS NULL OR cursor = ?3))
                 ORDER BY updated_at ASC, scope ASC, section ASC, cursor ASC LIMIT 1",
            )
            .map_err(sql_error)?
            .query_row(
                rusqlite::params![keep_scope, keep_section, keep_cursor],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(sql_error)?;
        let Some((scope, section, updated_at)) = oldest else {
            break;
        };
        let previous = {
            let mut statement = tx
                .prepare_cached(
                    "SELECT resource_type, resource_id FROM music_page_items
                     WHERE scope = ?1 AND section = ?2 AND cursor IN (
                       SELECT cursor FROM music_pages
                       WHERE scope = ?1 AND section = ?2 AND updated_at = ?3
                         AND NOT (scope = ?4 AND section = ?5
                           AND (?6 IS NULL OR cursor = ?6)))",
                )
                .map_err(sql_error)?;
            let rows = statement
                .query_map(
                    rusqlite::params![
                        scope.as_str(),
                        section.as_str(),
                        updated_at,
                        keep_scope,
                        keep_section,
                        keep_cursor
                    ],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(sql_error)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(sql_error)?;
            rows
        };
        tx.prepare_cached(
            "DELETE FROM music_page_items
             WHERE scope = ?1 AND section = ?2 AND cursor IN (
               SELECT cursor FROM music_pages
               WHERE scope = ?1 AND section = ?2 AND updated_at = ?3
                 AND NOT (scope = ?4 AND section = ?5
                   AND (?6 IS NULL OR cursor = ?6)))",
        )
        .map_err(sql_error)?
        .execute(rusqlite::params![
            scope.as_str(),
            section.as_str(),
            updated_at,
            keep_scope,
            keep_section,
            keep_cursor
        ])
        .map_err(sql_error)?;
        tx.prepare_cached(
            "DELETE FROM music_pages
             WHERE scope = ?1 AND section = ?2 AND updated_at = ?3
               AND NOT (scope = ?4 AND section = ?5
                 AND (?6 IS NULL OR cursor = ?6))",
        )
        .map_err(sql_error)?
        .execute(rusqlite::params![
            scope.as_str(),
            section.as_str(),
            updated_at,
            keep_scope,
            keep_section,
            keep_cursor
        ])
        .map_err(sql_error)?;
        delete_orphans(tx, &scope, &previous)?;
    }
    Ok(())
}

fn validate_page(scope: &str, section: &str, page: &CachedPage) -> Result<(), String> {
    check_key("scope", scope)?;
    check_key("section", section)?;
    let cursor = page.cursor.as_deref().unwrap_or("");
    check_key("cursor", cursor)?;
    if let Some(next) = page.next.as_deref() {
        check_key("next cursor", next)?;
    }
    if page.items.len() > MAX_PAGE_ITEMS {
        return Err(format!(
            "Library cache page has {} items (max {MAX_PAGE_ITEMS})",
            page.items.len()
        ));
    }
    Ok(())
}

/// Writes one page inside the caller's transaction, replacing its items and
/// dropping resources that lost their last link. Shared by `write_page` and
/// atomic section replacement so both store the same rows.
fn write_page_rows(
    tx: &rusqlite::Transaction<'_>,
    scope: &str,
    section: &str,
    page: &CachedPage,
) -> Result<(), String> {
    validate_page(scope, section, page)?;
    let cursor = page.cursor.as_deref().unwrap_or("");
    let previous = linked_resources(
        tx,
        "SELECT resource_type, resource_id FROM music_page_items
         WHERE scope = ?1 AND section = ?2 AND cursor = ?3",
        &[scope, section, cursor],
    )?;
    tx.prepare_cached(
        "DELETE FROM music_page_items WHERE scope = ?1 AND section = ?2 AND cursor = ?3",
    )
    .map_err(sql_error)?
    .execute([scope, section, cursor])
    .map_err(sql_error)?;
    // Detail and folder lists save less of an item than the library lists do,
    // so their rows are not shared.
    let own_rows = OWN_ROW_SECTIONS
        .iter()
        .any(|prefix| section.starts_with(prefix));
    let mut payload_bytes = 0usize;
    // Keys take space in the rows and indexes too, so the section cap counts them.
    let key_bytes = scope.len() + section.len() + cursor.len();
    let mut stored_bytes = key_bytes + page.next.as_deref().map_or(0, str::len);
    {
        let mut upsert = tx
            .prepare_cached(
                "INSERT INTO music_resources(scope, resource_type, resource_id, payload, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(scope, resource_type, resource_id) DO UPDATE SET
                   payload = excluded.payload, updated_at = excluded.updated_at
                 WHERE payload <> excluded.payload",
            )
            .map_err(sql_error)?;
        let mut link = tx
            .prepare_cached(
                "INSERT INTO music_page_items(scope, section, cursor, position, resource_type, resource_id)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )
            .map_err(sql_error)?;
        for (position, item) in page.items.iter().enumerate() {
            let kind = resource_type(item);
            check_key("item type", &kind)?;
            // Id-less items get a slot-scoped key so they cannot collide.
            let id = match resource_id(item) {
                Some(id) => {
                    check_key("item id", &id)?;
                    if own_rows {
                        format!("{section}:{id}")
                    } else {
                        id
                    }
                }
                None => format!("slot:{section}:{cursor}:{position}"),
            };
            let payload = item.to_string();
            payload_bytes = payload_bytes.saturating_add(payload.len());
            if payload_bytes > MAX_PAGE_BYTES {
                return Err(format!(
                    "Library cache page exceeds {MAX_PAGE_BYTES} bytes of item data"
                ));
            }
            stored_bytes =
                stored_bytes.saturating_add(key_bytes + kind.len() + id.len() + payload.len());
            if stored_bytes as i64 > MAX_SECTION_BYTES {
                return Err(format!(
                    "Library cache page exceeds the section cap of {MAX_SECTION_BYTES} bytes"
                ));
            }
            upsert
                .execute(rusqlite::params![scope, kind, id, payload, page.updated_at])
                .map_err(sql_error)?;
            link.execute(rusqlite::params![
                scope,
                section,
                cursor,
                position as i64,
                kind,
                id
            ])
            .map_err(sql_error)?;
        }
    }
    tx.prepare_cached(
        "INSERT INTO music_pages(scope, section, cursor, next_cursor, updated_at, item_bytes)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(scope, section, cursor) DO UPDATE SET
           next_cursor = excluded.next_cursor, updated_at = excluded.updated_at,
           item_bytes = excluded.item_bytes",
    )
    .map_err(sql_error)?
    .execute(rusqlite::params![
        scope,
        section,
        cursor,
        page.next,
        page.updated_at,
        stored_bytes as i64
    ])
    .map_err(sql_error)?;
    delete_orphans(tx, scope, &previous)
}

pub fn write_page(
    conn: &mut Connection,
    scope: &str,
    section: &str,
    page: &CachedPage,
) -> Result<(), String> {
    write_page_capped(conn, scope, section, page, MAX_DATABASE_BYTES)
}

fn write_page_capped(
    conn: &mut Connection,
    scope: &str,
    section: &str,
    page: &CachedPage,
    database_cap: i64,
) -> Result<(), String> {
    let cursor = page.cursor.as_deref().unwrap_or("");
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    write_page_rows(&tx, scope, section, page)?;
    evict_section_overflow(&tx, scope, section, cursor)?;
    evict_database_overflow(&tx, scope, section, Some(cursor), database_cap)?;
    check_database_cap(&tx, database_cap)?;
    tx.commit().map_err(sql_error)
}

/// Replaces every page of a section in one transaction. The section is
/// cleared and the new pages are written together, so any validation, cap,
/// or disk error rolls back and leaves the previous cache intact. Section
/// caps are checked against the replacement itself: an oversized section
/// fails instead of evicting its first chunk.
pub fn replace_section(
    conn: &mut Connection,
    scope: &str,
    section: &str,
    pages: &[CachedPage],
) -> Result<(), String> {
    check_key("scope", scope)?;
    check_key("section", section)?;
    if pages.len() as i64 > MAX_SECTION_PAGES {
        return Err(format!(
            "Library cache section replacement has {} pages (max {MAX_SECTION_PAGES})",
            pages.len()
        ));
    }
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    // Orphans are dropped last, so an item the new list keeps is not rewritten.
    let mut previous = unlink_section_rows(&tx, scope, section)?;
    // Both caps are checked after every page, so a refused replacement never
    // grows the write-ahead log far past them.
    for page in pages {
        write_page_rows(&tx, scope, section, page)?;
        let (page_count, bytes) = section_usage(&tx, scope, section)?;
        if page_count > MAX_SECTION_PAGES || bytes > MAX_SECTION_BYTES {
            return Err(format!(
                "Library cache section exceeds its caps ({page_count} pages, {bytes} bytes)"
            ));
        }
        // The old items must not count against the cap when it is nearly full.
        if database_used_bytes(&tx)? > MAX_DATABASE_BYTES {
            delete_orphans(&tx, scope, &std::mem::take(&mut previous))?;
        }
        evict_database_overflow(&tx, scope, section, None, MAX_DATABASE_BYTES)?;
        check_database_cap(&tx, MAX_DATABASE_BYTES)?;
    }
    delete_orphans(&tx, scope, &previous)?;
    tx.commit().map_err(sql_error)
}

fn linked_resources(
    conn: &Connection,
    query: &str,
    params: &[&str],
) -> Result<Vec<(String, String)>, String> {
    conn.prepare_cached(query)
        .and_then(|mut statement| {
            statement
                .query_map(rusqlite::params_from_iter(params), |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .map_err(sql_error)
}

/// Drops resources that lost their last page link, or the table grows
/// with every refresh that removes items.
fn delete_orphans(
    conn: &Connection,
    scope: &str,
    candidates: &[(String, String)],
) -> Result<(), String> {
    let mut statement = conn.prepare_cached(DELETE_IF_ORPHAN).map_err(sql_error)?;
    for (kind, id) in candidates {
        statement
            .execute(rusqlite::params![scope, kind, id])
            .map_err(sql_error)?;
    }
    Ok(())
}

/// Removes a section's pages inside an open transaction and returns what they
/// linked to. The caller drops the resources that stay without a link.
fn unlink_section_rows(
    tx: &rusqlite::Transaction<'_>,
    scope: &str,
    section: &str,
) -> Result<Vec<(String, String)>, String> {
    // No DISTINCT: it makes SQLite walk every cached item of the account. A
    // repeated id only repeats a delete that does nothing.
    let previous = linked_resources(
        tx,
        "SELECT resource_type, resource_id FROM music_page_items
         WHERE scope = ?1 AND section = ?2",
        &[scope, section],
    )?;
    for table in ["music_page_items", "music_pages"] {
        tx.prepare_cached(&format!(
            "DELETE FROM {table} WHERE scope = ?1 AND section = ?2"
        ))
        .map_err(sql_error)?
        .execute([scope, section])
        .map_err(sql_error)?;
    }
    Ok(previous)
}

pub fn clear_section(conn: &mut Connection, scope: &str, section: &str) -> Result<(), String> {
    check_key("scope", scope)?;
    check_key("section", section)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    let previous = unlink_section_rows(&tx, scope, section)?;
    delete_orphans(&tx, scope, &previous)?;
    tx.commit().map_err(sql_error)
}

pub fn set_meta(conn: &Connection, meta: &CacheMeta) -> Result<(), String> {
    check_key("scope", &meta.scope)?;
    if let Some(storefront) = meta.storefront.as_deref() {
        check_key("storefront", storefront)?;
    }
    let tx = conn.unchecked_transaction().map_err(sql_error)?;
    tx.prepare_cached(
        "INSERT INTO cache_meta(scope, storefront, last_refresh_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(scope) DO UPDATE SET
           storefront = excluded.storefront, last_refresh_at = excluded.last_refresh_at",
    )
    .and_then(|mut statement| {
        statement.execute(rusqlite::params![
            meta.scope,
            meta.storefront,
            meta.last_refresh_at
        ])
    })
    .map_err(sql_error)?;
    // The row just written stays; of the others, the newest ones do.
    tx.prepare_cached(
        "DELETE FROM cache_meta WHERE scope <> ?1 AND rowid NOT IN (
           SELECT rowid FROM cache_meta WHERE scope <> ?1 ORDER BY rowid DESC LIMIT ?2)",
    )
    .and_then(|mut statement| statement.execute(rusqlite::params![meta.scope, MAX_META_ROWS - 1]))
    .map_err(sql_error)?;
    tx.commit().map_err(sql_error)
}

pub fn get_meta(conn: &Connection, scope: &str) -> Result<Option<CacheMeta>, String> {
    check_key("scope", scope)?;
    conn.prepare_cached(
        "SELECT scope, storefront, last_refresh_at FROM cache_meta WHERE scope = ?1",
    )
    .and_then(|mut statement| {
        statement
            .query_map([scope], |row| {
                Ok(CacheMeta {
                    scope: row.get(0)?,
                    storefront: row
                        .get::<_, Option<String>>(1)?
                        .filter(|value| !value.is_empty()),
                    last_refresh_at: row.get(2)?,
                })
            })?
            .next()
            .transpose()
    })
    .map_err(sql_error)
}

pub fn clear(conn: &mut Connection, scope: &str) -> Result<(), String> {
    check_key("scope", scope)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(sql_error)?;
    for table in CACHE_TABLES {
        tx.prepare_cached(&format!("DELETE FROM {table} WHERE scope = ?1"))
            .map_err(sql_error)?
            .execute([scope])
            .map_err(sql_error)?;
    }
    tx.commit().map_err(sql_error)?;
    truncate_wal(conn);
    Ok(())
}

/// Lazily opened connection in the local app data dir; a cache in the former
/// roaming location is moved there on first open. Writes use `connection`;
/// reads use `reader`, so a write waiting on the busy timeout does not block them.
#[derive(Default)]
pub struct LibraryCacheState {
    connection: std::sync::Mutex<Option<Connection>>,
    reader: std::sync::Mutex<Option<Connection>>,
    /// Set once `connection` has opened and migrated, so reads can skip the
    /// write mutex until then.
    ready: std::sync::atomic::AtomicBool,
    /// Set once the deferred VACUUM check is queued, so it runs once per launch.
    compaction_queued: std::sync::atomic::AtomicBool,
    /// Held while the VACUUM connection is open, which would block a delete.
    compaction: std::sync::Arc<std::sync::Mutex<()>>,
    /// Counts discards, so commands failing on one damaged file delete it once.
    generation: std::sync::atomic::AtomicU64,
}

fn lock<T>(mutex: &std::sync::Mutex<T>) -> Result<std::sync::MutexGuard<'_, T>, String> {
    mutex
        .lock()
        .map_err(|_| "Library cache lock poisoned".to_string())
}

fn database_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = crate::app_paths::local_data_dir(app)?;
    Ok(dir.join(DATABASE_FILE))
}

/// Closes both connections and deletes the database; the next command creates
/// a new one. With `damaged` set, nothing happens if that file is already gone.
fn discard_database(app: &tauri::AppHandle, damaged: Option<u64>) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    use tauri::Manager;
    let state = app.state::<LibraryCacheState>();
    let mut connection = lock(&state.connection)?;
    if damaged.is_some_and(|generation| generation != state.generation.load(Ordering::Acquire)) {
        return Ok(());
    }
    let mut reader = lock(&state.reader)?;
    let _compaction = lock(&state.compaction)?;
    state.ready.store(false, Ordering::Release);
    *reader = None;
    *connection = None;
    let path = database_path(app)?;
    delete_database_files(&path).inspect_err(|error| {
        log_failure(&format!("Unable to delete the library cache: {error}"));
    })?;
    log_failure(if damaged.is_some() {
        "Library cache was damaged and was deleted; it is rebuilt."
    } else {
        "Library cache could not be cleared, so its file was deleted."
    });
    state.generation.fetch_add(1, Ordering::AcqRel);
    Ok(())
}

/// Runs a command, and once more on a new file when it reports a damaged one.
/// Opening only catches damage in the header.
fn recovering<T>(app: &tauri::AppHandle, run: impl Fn() -> Result<T, String>) -> Result<T, String> {
    use tauri::Manager;
    let generation = app
        .state::<LibraryCacheState>()
        .generation
        .load(std::sync::atomic::Ordering::Acquire);
    CORRUPTION_SEEN.set(false);
    let result = run();
    if result.is_ok() || !CORRUPTION_SEEN.replace(false) {
        return result;
    }
    match discard_database(app, Some(generation)) {
        Ok(()) => run(),
        // discard_database logged it.
        Err(_) => result,
    }
}

fn with_conn<T>(
    app: &tauri::AppHandle,
    run: impl Fn(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    recovering(app, || with_conn_once(app, &run))
}

fn with_conn_once<T>(
    app: &tauri::AppHandle,
    run: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    use tauri::Manager;
    let state = app.state::<LibraryCacheState>();
    let mut guard = lock(&state.connection)?;
    if guard.is_none() {
        let dir = crate::app_paths::local_data_dir(app)?;
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let path = dir.join(DATABASE_FILE);
        let legacy_path: Result<Option<std::path::PathBuf>, String> =
            match crate::app_paths::config_dir(app) {
                Ok(legacy_dir) => Ok(Some(legacy_dir.join(DATABASE_FILE))),
                Err(error) => {
                    #[cfg(feature = "e2e")]
                    {
                        Err(error)
                    }
                    #[cfg(not(feature = "e2e"))]
                    {
                        let _ = error;
                        Ok(None)
                    }
                }
            };
        let legacy_path = legacy_path?;
        if let Some(legacy_path) = legacy_path {
            move_legacy_cache(&legacy_path, &path);
        }
        // A reader must never outlive the file it was opened on.
        *lock(&state.reader)? = None;
        *guard = Some(open_at(&path)?);
        state
            .ready
            .store(true, std::sync::atomic::Ordering::Release);
    }
    let result = run(guard.as_mut().expect("connection opened above"));
    if result.is_ok()
        && !state
            .compaction_queued
            .swap(true, std::sync::atomic::Ordering::AcqRel)
    {
        if let Ok(path) = database_path(app) {
            let compaction = state.compaction.clone();
            std::thread::spawn(move || {
                if let Ok(_held) = compaction.lock() {
                    compact_if_sparse(&path);
                }
            });
        }
    }
    result
}

/// Read-only connection that starts after the writer has migrated the file.
/// WAL lets it read the last commit while a writer waits or holds the lock.
fn open_read_only(path: &std::path::Path) -> Result<Connection, String> {
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(sql_error)?;
    conn.busy_timeout(READ_BUSY_TIMEOUT).map_err(sql_error)?;
    conn.pragma_update(None, "query_only", true)
        .map_err(sql_error)?;
    Ok(conn)
}

/// Runs a read on the reader connection inside one transaction, so a section
/// read cannot mix pages from before and after a concurrent write.
fn with_read_conn<T>(
    app: &tauri::AppHandle,
    run: impl Fn(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    recovering(app, || with_read_conn_once(app, &run))
}

fn with_read_conn_once<T>(
    app: &tauri::AppHandle,
    run: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    use tauri::Manager;
    let state = app.state::<LibraryCacheState>();
    let ready = || state.ready.load(std::sync::atomic::Ordering::Acquire);
    let mut guard = loop {
        if !ready() {
            // The first command opens and migrates the file on the write path.
            with_conn_once(app, |_| Ok(()))?;
        }
        let guard = lock(&state.reader)?;
        // A discard may have removed the file in between.
        if ready() {
            break guard;
        }
    };
    if guard.is_none() {
        *guard = Some(open_read_only(&database_path(app)?)?);
    }
    let conn = guard.as_ref().expect("reader opened above");
    let tx = conn.unchecked_transaction().map_err(sql_error)?;
    run(&tx)
}

/// The bodies block on SQLite, up to the whole busy wait, so they stay off the
/// async runtime threads. Each command still resolves only once its work is done.
async fn off_runtime<T: Send + 'static>(
    run: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(run)
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn library_cache_read_page(
    app: tauri::AppHandle,
    scope: String,
    section: String,
    cursor: Option<String>,
) -> Result<Option<CachedPageView>, String> {
    off_runtime(move || {
        with_read_conn(&app, |conn| {
            read_page(conn, &scope, &section, cursor.as_deref())
        })
    })
    .await
}

#[tauri::command]
pub async fn library_cache_read_section(
    app: tauri::AppHandle,
    scope: String,
    section: String,
) -> Result<Option<CachedPageView>, String> {
    off_runtime(move || with_read_conn(&app, |conn| read_section(conn, &scope, &section))).await
}

#[tauri::command]
pub async fn library_cache_write_page(
    app: tauri::AppHandle,
    scope: String,
    section: String,
    page: CachedPage,
) -> Result<(), String> {
    off_runtime(move || with_conn(&app, |conn| write_page(conn, &scope, &section, &page))).await
}

#[tauri::command]
pub async fn library_cache_replace_section(
    app: tauri::AppHandle,
    scope: String,
    section: String,
    pages: Vec<CachedPage>,
) -> Result<(), String> {
    off_runtime(move || with_conn(&app, |conn| replace_section(conn, &scope, &section, &pages)))
        .await
}

#[tauri::command]
pub async fn library_cache_clear_section(
    app: tauri::AppHandle,
    scope: String,
    section: String,
) -> Result<(), String> {
    off_runtime(move || with_conn(&app, |conn| clear_section(conn, &scope, &section))).await
}

#[tauri::command]
pub async fn library_cache_set_meta(app: tauri::AppHandle, meta: CacheMeta) -> Result<(), String> {
    off_runtime(move || with_conn(&app, |conn| set_meta(conn, &meta))).await
}

#[tauri::command]
pub async fn library_cache_get_meta(
    app: tauri::AppHandle,
    scope: String,
) -> Result<Option<CacheMeta>, String> {
    off_runtime(move || with_read_conn(&app, |conn| get_meta(conn, &scope))).await
}

#[tauri::command]
pub async fn library_cache_clear(app: tauri::AppHandle, scope: String) -> Result<(), String> {
    off_runtime(move || {
        crate::app_paths::run_account_data_clear(&app, "library_cache_clear", || {
            check_key("scope", &scope)?;
            // Sign-out must not stay stuck on a cache that cannot be cleared,
            // and the whole file is disposable.
            with_conn(&app, |conn| clear(conn, &scope)).or_else(|error| {
                discard_database(&app, None)
                    .map_err(|delete| format!("{error}; delete failed: {delete}"))
            })
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn memory() -> Connection {
        let mut conn = Connection::open_in_memory().unwrap();
        migrate(&mut conn).unwrap();
        conn
    }

    fn songs(prefix: &str, count: usize) -> Vec<Value> {
        (0..count)
            .map(|i| json!({ "id": format!("{prefix}-{i}"), "type": "library-songs", "title": i }))
            .collect()
    }

    fn page(cursor: Option<&str>, items: Vec<Value>, next: Option<&str>, at: i64) -> CachedPage {
        CachedPage {
            cursor: cursor.map(str::to_string),
            items,
            next: next.map(str::to_string),
            updated_at: at,
        }
    }

    fn ids(page: &CachedPage) -> Vec<String> {
        page.items
            .iter()
            .map(|item| item["id"].as_str().unwrap_or("").to_string())
            .collect()
    }

    fn parsed(item: &RawValue) -> Value {
        serde_json::from_str(item.get()).unwrap()
    }

    fn read_ids(items: &[Box<RawValue>]) -> Vec<String> {
        items
            .iter()
            .map(|item| parsed(item)["id"].as_str().unwrap_or("").to_string())
            .collect()
    }

    fn scoped_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("arlet-cache-{name}-{}", std::process::id()))
    }

    // Failure modes: section reads lose page or position order; id-less
    // items collapse onto one row; duplicate ids break the write; pages over
    // SQLite's parameter limits fail; rewriting leaves stale items; one scope
    // clears another; reading an unknown page errors instead of missing.
    #[test]
    fn section_reads_follow_page_chain_and_positions() {
        let mut conn = memory();
        write_page(
            &mut conn,
            "s",
            "songs",
            &page(None, songs("a", 300), Some("p2"), 1),
        )
        .unwrap();
        write_page(
            &mut conn,
            "s",
            "songs",
            &page(Some("p2"), songs("b", 300), None, 2),
        )
        .unwrap();
        let section = read_section(&conn, "s", "songs").unwrap().unwrap();
        let all = read_ids(&section.items);
        assert_eq!(all.len(), 600);
        assert_eq!(all[0], "a-0");
        assert_eq!(all[299], "a-299");
        assert_eq!(all[300], "b-0");
        assert_eq!(all[599], "b-299");
        assert_eq!(section.updated_at, 2);
        let second = read_page(&conn, "s", "songs", Some("p2")).unwrap().unwrap();
        assert_eq!(second.cursor.as_deref(), Some("p2"));
        assert_eq!(
            read_ids(&second.items),
            ids(&page(None, songs("b", 300), None, 0))
        );
        assert!(read_page(&conn, "s", "songs", Some("missing"))
            .unwrap()
            .is_none());
        assert!(read_section(&conn, "s", "albums").unwrap().is_none());
    }

    #[test]
    fn id_less_items_stay_distinct_and_duplicates_last_win() {
        let mut conn = memory();
        let items = vec![
            json!({ "title": "No id one" }),
            json!({ "id": "dup", "type": "songs", "title": "First" }),
            json!({ "title": "No id two" }),
            json!({ "id": "dup", "type": "songs", "title": "Second" }),
        ];
        write_page(&mut conn, "s", "mixed", &page(None, items, None, 1)).unwrap();
        let read = read_page(&conn, "s", "mixed", None).unwrap().unwrap();
        let titles: Vec<String> = read
            .items
            .iter()
            .map(|item| parsed(item)["title"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(titles, ["No id one", "Second", "No id two", "Second"]);
    }

    #[test]
    fn large_pages_round_trip() {
        let mut conn = memory();
        write_page(
            &mut conn,
            "s",
            "songs",
            &page(None, songs("big", 7000), None, 1),
        )
        .unwrap();
        let read = read_page(&conn, "s", "songs", None).unwrap().unwrap();
        assert_eq!(read.items.len(), 7000);
        assert_eq!(read_ids(&read.items)[6999], "big-6999");
    }

    #[test]
    fn rewrite_replaces_and_scopes_are_isolated() {
        let mut conn = memory();
        write_page(
            &mut conn,
            "a",
            "songs",
            &page(None, songs("old", 5), None, 1),
        )
        .unwrap();
        write_page(
            &mut conn,
            "b",
            "songs",
            &page(None, songs("other", 2), None, 1),
        )
        .unwrap();
        write_page(
            &mut conn,
            "a",
            "songs",
            &page(None, songs("new", 2), None, 2),
        )
        .unwrap();
        assert_eq!(
            read_ids(&read_page(&conn, "a", "songs", None).unwrap().unwrap().items),
            ["new-0", "new-1"]
        );
        clear_section(&mut conn, "b", "albums").unwrap();
        clear(&mut conn, "a").unwrap();
        assert!(read_section(&conn, "a", "songs").unwrap().is_none());
        assert_eq!(
            read_ids(&read_section(&conn, "b", "songs").unwrap().unwrap().items),
            ["other-0", "other-1"]
        );
    }

    #[test]
    fn meta_round_trips_and_clears() {
        let mut conn = memory();
        assert!(get_meta(&conn, "s").unwrap().is_none());
        let meta = CacheMeta {
            scope: "s".into(),
            storefront: Some("us".into()),
            last_refresh_at: Some(42),
        };
        set_meta(&conn, &meta).unwrap();
        assert_eq!(get_meta(&conn, "s").unwrap(), Some(meta));
        clear(&mut conn, "s").unwrap();
        assert!(get_meta(&conn, "s").unwrap().is_none());
    }

    // Failure modes: a database written by the old SQL plugin (same tables,
    // user_version 0) loses its data or fails to open; a newer or corrupt
    // database (downgrade, disk damage) blocks startup instead of resetting
    // the disposable cache.
    #[test]
    fn migrates_plugin_era_database_in_place() {
        let dir = scoped_dir("legacy");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("arlet-library.db");
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE music_resources (scope TEXT NOT NULL, resource_type TEXT NOT NULL,
                   resource_id TEXT NOT NULL, payload TEXT NOT NULL, updated_at INTEGER NOT NULL,
                   PRIMARY KEY (scope, resource_type, resource_id));
                 CREATE TABLE music_pages (scope TEXT NOT NULL, section TEXT NOT NULL,
                   cursor TEXT NOT NULL, next_cursor TEXT, updated_at INTEGER NOT NULL,
                   PRIMARY KEY (scope, section, cursor));
                 CREATE TABLE music_page_items (scope TEXT NOT NULL, section TEXT NOT NULL,
                   cursor TEXT NOT NULL, position INTEGER NOT NULL, resource_type TEXT NOT NULL,
                   resource_id TEXT NOT NULL, PRIMARY KEY (scope, section, cursor, position));
                 CREATE TABLE cache_meta (scope TEXT PRIMARY KEY, storefront TEXT, last_refresh_at INTEGER);
                 INSERT INTO music_resources VALUES ('s','songs','x','{\"id\":\"x\"}',1);
                 INSERT INTO music_pages VALUES ('s','songs','',NULL,1);
                 INSERT INTO music_page_items VALUES ('s','songs','',0,'songs','x');",
            )
            .unwrap();
        }
        let conn = open_at(&path).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert_eq!(
            read_ids(&read_section(&conn, "s", "songs").unwrap().unwrap().items),
            ["x"]
        );
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn newer_or_corrupt_database_is_reset() {
        let dir = scoped_dir("reset");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let newer = dir.join("newer.db");
        {
            let conn = Connection::open(&newer).unwrap();
            conn.execute_batch("CREATE TABLE future (x); PRAGMA user_version = 99;")
                .unwrap();
        }
        let conn = open_at(&newer).unwrap();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        assert!(read_section(&conn, "s", "songs").unwrap().is_none());
        drop(conn);

        let corrupt = dir.join("corrupt.db");
        std::fs::write(
            &corrupt,
            b"this is not a sqlite database at all, not even close",
        )
        .unwrap();
        let conn = open_at(&corrupt).unwrap();
        assert!(read_section(&conn, "s", "songs").unwrap().is_none());
        drop(conn);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Failure modes: a read on the reader connection waits for or fails
    // behind an open write transaction; the reader shows uncommitted rows;
    // the reader connection can write.
    #[test]
    fn read_succeeds_while_write_transaction_is_open() {
        let dir = scoped_dir("reader");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("arlet-library.db");
        let mut writer = open_at(&path).unwrap();
        write_page(
            &mut writer,
            "s",
            "songs",
            &page(None, songs("a", 3), None, 1),
        )
        .unwrap();
        let open = writer
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        open.execute("DELETE FROM music_pages", []).unwrap();
        let reader = open_read_only(&path).unwrap();
        let read = read_section(&reader, "s", "songs").unwrap().unwrap();
        assert_eq!(read_ids(&read.items), ["a-0", "a-1", "a-2"]);
        assert!(reader.execute("DELETE FROM music_pages", []).is_err());
        drop(open);
        drop(reader);
        drop(writer);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // Failure modes: the webview writes unbounded pages or keys and grows
    // the database without limit.
    #[test]
    fn rejects_oversized_inputs() {
        let mut conn = memory();
        let too_many = page(None, songs("x", MAX_PAGE_ITEMS + 1), None, 1);
        assert!(write_page(&mut conn, "s", "songs", &too_many).is_err());
        let long = "k".repeat(MAX_KEY_LENGTH + 1);
        assert!(write_page(&mut conn, &long, "songs", &page(None, vec![], None, 1)).is_err());
        assert!(read_section(&conn, "s", &long).is_err());
        let long_next = page(None, vec![], Some(long.as_str()), 1);
        assert!(write_page(&mut conn, "s", "songs", &long_next).is_err());
        let long_storefront = CacheMeta {
            scope: "s".into(),
            storefront: Some(long.clone()),
            last_refresh_at: None,
        };
        assert!(set_meta(&conn, &long_storefront).is_err());
    }

    // Failure mode: an item id or type of unbounded length is stored and
    // indexed, or a page of large items is written past the byte cap.
    #[test]
    fn rejects_oversized_item_fields_and_bytes() {
        let mut conn = memory();
        let long_id = json!({ "id": "i".repeat(MAX_KEY_LENGTH + 1), "type": "songs" });
        let long_id_page = page(None, vec![long_id], None, 1);
        assert!(write_page(&mut conn, "s", "songs", &long_id_page).is_err());
        let long_type = json!({ "id": "a", "type": "t".repeat(MAX_KEY_LENGTH + 1) });
        let long_type_page = page(None, vec![long_type], None, 1);
        assert!(write_page(&mut conn, "s", "songs", &long_type_page).is_err());
        let blob = "b".repeat(MAX_PAGE_BYTES / 2 + 1);
        let heavy = vec![
            json!({ "id": "a", "type": "songs", "blob": blob.clone() }),
            json!({ "id": "b", "type": "songs", "blob": blob }),
        ];
        assert!(write_page(&mut conn, "s", "songs", &page(None, heavy, None, 1)).is_err());
        // A failed write leaves nothing behind.
        assert!(read_section(&conn, "s", "songs").unwrap().is_none());
    }

    // Failure modes: the section caps are per section, so a page written into
    // a new section or scope each time grows the file without bound; the
    // database cap evicts the page just written; eviction picks a newer page
    // over an older one; evicted pages leave orphaned resources behind; a
    // database under the cap loses pages; pages written together by one
    // replacement share updated_at, and evicting only the first chunk breaks
    // the chain so a song reads as the section's first item.
    #[test]
    fn database_cap_evicts_oldest_pages_across_sections_and_scopes() {
        const CAP: i64 = 1024 * 1024;
        let mut conn = memory();
        let blob = "b".repeat(48 * 1024);
        let heavy = |prefix: &str| {
            vec![json!({ "id": format!("{prefix}-item"), "type": "songs", "blob": blob })]
        };
        for index in 0..60_i64 {
            let scope = format!("scope-{}", index % 3);
            let section = format!("section-{index}");
            write_page_capped(
                &mut conn,
                &scope,
                &section,
                &page(None, heavy(&section), None, index),
                CAP,
            )
            .unwrap();
            assert!(database_used_bytes(&conn).unwrap() <= CAP);
            assert!(
                read_page(&conn, &scope, &section, None).unwrap().is_some(),
                "the page just written was evicted"
            );
        }
        assert!(read_page(&conn, "scope-0", "section-0", None)
            .unwrap()
            .is_none());
        assert!(read_page(&conn, "scope-2", "section-59", None)
            .unwrap()
            .is_some());
        let orphans: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM music_resources r WHERE NOT EXISTS (
                   SELECT 1 FROM music_page_items i WHERE i.scope = r.scope
                     AND i.resource_type = r.resource_type AND i.resource_id = r.resource_id)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(orphans, 0);

        let mut small = memory();
        for index in 0..5_i64 {
            let section = format!("section-{index}");
            write_page_capped(
                &mut small,
                "s",
                &section,
                &page(None, songs(&section, 3), None, index),
                CAP,
            )
            .unwrap();
        }
        for index in 0..5_i64 {
            let section = format!("section-{index}");
            assert!(read_page(&small, "s", &section, None).unwrap().is_some());
        }

        let mut chained = memory();
        let chunk_blob = "c".repeat(300 * 1024);
        let chunk = |id: &str| vec![json!({ "id": id, "type": "songs", "blob": chunk_blob })];
        write_page_capped(
            &mut chained,
            "s",
            "detail",
            &page(None, chunk("chunk-first"), Some("page-2"), 10),
            CAP,
        )
        .unwrap();
        write_page_capped(
            &mut chained,
            "s",
            "detail",
            &page(Some("page-2"), chunk("chunk-second"), None, 10),
            CAP,
        )
        .unwrap();
        for index in 0..40_i64 {
            write_page_capped(
                &mut chained,
                "s",
                &format!("later-{index}"),
                &page(None, heavy(&format!("later-{index}")), None, 100 + index),
                CAP,
            )
            .unwrap();
            if read_page(&chained, "s", "detail", None).unwrap().is_none() {
                break;
            }
        }
        assert!(read_page(&chained, "s", "detail", None).unwrap().is_none());
        assert!(read_page(&chained, "s", "detail", Some("page-2"))
            .unwrap()
            .is_none());
        assert!(read_section(&chained, "s", "detail").unwrap().is_none());
        let orphans: i64 = chained
            .query_row(
                "SELECT COUNT(*) FROM music_resources r WHERE NOT EXISTS (
                   SELECT 1 FROM music_page_items i WHERE i.scope = r.scope
                     AND i.resource_type = r.resource_type AND i.resource_id = r.resource_id)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(orphans, 0);
    }

    // Failure modes of replacing a section: a page the new list no longer has
    // stays and its items come back; a dropped item stays stored; an item moved
    // to another page is lost; a changed item or order is not saved; an item
    // another section holds is deleted; an unchanged list rewrites its rows.
    #[test]
    fn replacement_writes_only_what_changed() {
        let mut conn = memory();
        let pages = |first: Vec<Value>, second: Vec<Value>, at: i64| {
            vec![
                page(None, first, Some("p2"), at),
                page(Some("p2"), second, None, at),
            ]
        };
        let stored = |conn: &Connection| -> i64 {
            conn.query_row("SELECT COUNT(*) FROM music_resources", [], |row| row.get(0))
                .unwrap()
        };
        let written = |conn: &Connection| -> i64 {
            conn.query_row("SELECT n FROM written", [], |row| row.get(0))
                .unwrap()
        };
        let list = pages(songs("a", 50), songs("b", 50), 1);
        replace_section(&mut conn, "s", "songs", &list).unwrap();
        write_page(&mut conn, "s", "other", &page(None, songs("b", 1), None, 1)).unwrap();

        conn.execute_batch(
            "CREATE TEMP TABLE written(n INTEGER); INSERT INTO written VALUES (0);
             CREATE TEMP TRIGGER added AFTER INSERT ON main.music_resources
               BEGIN UPDATE written SET n = n + 1; END;
             CREATE TEMP TRIGGER changed AFTER UPDATE ON main.music_resources
               BEGIN UPDATE written SET n = n + 1; END;
             CREATE TEMP TRIGGER removed AFTER DELETE ON main.music_resources
               BEGIN UPDATE written SET n = n + 1; END;",
        )
        .unwrap();
        replace_section(
            &mut conn,
            "s",
            "songs",
            &pages(songs("a", 50), songs("b", 50), 2),
        )
        .unwrap();
        assert_eq!(written(&conn), 0);

        // Reversed, one song renamed, and one moved from the second page.
        let mut first = songs("a", 50);
        first.reverse();
        first[0]["title"] = json!("renamed");
        first.push(songs("b", 50).remove(10));
        replace_section(&mut conn, "s", "songs", &pages(first, songs("b", 10), 3)).unwrap();
        let section = read_section(&conn, "s", "songs").unwrap().unwrap();
        let ids = read_ids(&section.items);
        assert_eq!(ids.len(), 61);
        assert_eq!(ids[0], "a-49");
        assert_eq!(ids[50], "b-10");
        assert_eq!(parsed(&section.items[0])["title"], "renamed");
        assert_eq!(stored(&conn), 61);

        replace_section(
            &mut conn,
            "s",
            "songs",
            &[page(None, songs("a", 2), None, 4)],
        )
        .unwrap();
        let section = read_section(&conn, "s", "songs").unwrap().unwrap();
        assert_eq!(read_ids(&section.items), ["a-0", "a-1"]);
        assert!(read_page(&conn, "s", "songs", Some("p2"))
            .unwrap()
            .is_none());
        // Two songs here and one the other section holds.
        assert_eq!(stored(&conn), 3);
        assert_eq!(
            read_ids(&read_section(&conn, "s", "other").unwrap().unwrap().items),
            ["b-0"]
        );
    }

    // Failure modes of detail and folder rows: a detail header or a folder's
    // playlist replaces the fuller item the library list saved, or the list
    // replaces theirs; a replaced detail list leaves its own rows behind.
    #[test]
    fn detail_and_folder_lists_keep_their_own_rows() {
        let mut conn = memory();
        let item = |mark: &str| vec![json!({"type": "library-playlists", "id": "p.1", "m": mark})];
        let sections = ["playlists", "playlist:p.1", "playlist-folder:root"];
        for section in sections {
            write_page(&mut conn, "s", section, &page(None, item(section), None, 1)).unwrap();
        }
        for section in sections {
            let stored = read_section(&conn, "s", section).unwrap().unwrap();
            assert_eq!(parsed(&stored.items[0])["m"], section);
            assert_eq!(parsed(&stored.items[0])["id"], "p.1");
        }
        for section in sections {
            clear_section(&mut conn, "s", section).unwrap();
        }
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM music_resources", [], |row| row.get(0))
            .unwrap();
        assert_eq!(left, 0);
    }
}
