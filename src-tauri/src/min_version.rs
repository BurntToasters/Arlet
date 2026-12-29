//! Signed minimum-version policy for release builds.
//!
//! Failure cases handled here: missing, unreachable, redirected, non-200,
//! oversized, invalid UTF-8/JSON, unknown or duplicate fields, invalid
//! timestamps, non-canonical versions, prerelease stable floors, malformed or
//! wrong-key signatures, edited cache files, older signed policies, interrupted
//! cache writes, and debug builds accidentally reaching the network. Only a
//! valid minisign signature over the domain-separated policy can enforce an
//! update. Failed refreshes retain the last authenticated policy and are
//! retried after five minutes.

use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use minisign_verify::PublicKey;
use semver::Version;
use serde::Deserialize;
use tauri::{AppHandle, Manager};

use crate::{app_paths, hosted_token};

const CACHE_FILE_NAME: &str = "minimum-version.json";
const POLICY_FILE_NAME: &str = "min-version.json";
const SIGNED_PREFIX: &str = "arlet-minimum-version-v1\n";
const REFRESH_INTERVAL_SECS: u64 = 5 * 60;

/// Shortens refreshes only for isolated loopback E2E runs. Packaged builds do
/// not compile the environment override and always retain the five-minute rate.
fn refresh_interval_secs(allow_loopback_http: bool) -> u64 {
    #[cfg(feature = "e2e")]
    if allow_loopback_http {
        if let Some(seconds) = std::env::var("ARLET_E2E_MIN_VERSION_REFRESH_SECS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|seconds| (1..=REFRESH_INTERVAL_SECS).contains(seconds))
        {
            return seconds;
        }
    }
    let _ = allow_loopback_http;
    REFRESH_INTERVAL_SECS
}

/// Shared by the release token gate and the main-window status command.
#[derive(Default)]
pub struct MinVersionState {
    inner: tokio::sync::Mutex<PolicyState>,
}

#[derive(Default)]
struct PolicyState {
    latest: Option<VerifiedPolicy>,
    last_attempt_at: Option<u64>,
}

#[derive(Clone)]
struct VerifiedPolicy {
    issued_at: u64,
    stable: Version,
    beta: Version,
    bytes: Vec<u8>,
}

/// The frontend reads this from the main window to show the required floor.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct MinVersionStatus {
    pub current: String,
    pub minimum: Option<String>,
    pub required: bool,
}

/// Exact hosted policy schema. Unknown and duplicate fields are rejected.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PolicyFile {
    #[serde(rename = "issuedAt")]
    issued_at: u64,
    stable: String,
    beta: String,
    signature: String,
}

fn parse_canonical_version(text: &str) -> Option<Version> {
    let version = Version::parse(text).ok()?;
    (version.to_string() == text).then_some(version)
}

/// Parses the exact shape, verifies its domain-separated message, then returns
/// a policy whose floors are safe to compare with the installed version.
fn verify_policy(bytes: &[u8], public_key: &PublicKey) -> Option<VerifiedPolicy> {
    if bytes.len() > hosted_token::MAX_FILE_BYTES {
        return None;
    }
    let file: PolicyFile = serde_json::from_slice(bytes).ok()?;
    let stable = parse_canonical_version(&file.stable)?;
    let beta = parse_canonical_version(&file.beta)?;
    if !stable.pre.is_empty() {
        return None;
    }
    let signature = hosted_token::decode_signature(&file.signature)?;
    let message = format!(
        "{SIGNED_PREFIX}{}\n{}\n{}",
        file.issued_at, file.stable, file.beta
    );
    public_key
        .verify(message.as_bytes(), &signature, false)
        .ok()?;
    Some(VerifiedPolicy {
        issued_at: file.issued_at,
        stable,
        beta,
        bytes: bytes.to_vec(),
    })
}

/// A disk cache is untrusted input and must pass the signature check each time
/// it is loaded. Symlinks and files over the network cap are refused.
fn read_cache(path: &Path, public_key: &PublicKey) -> Option<VerifiedPolicy> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return None;
    }
    let file = File::open(path).ok()?;
    let mut bytes = Vec::new();
    file.take(hosted_token::MAX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    verify_policy(&bytes, public_key)
}

fn minimum_url(token_url: &str) -> Option<String> {
    let mut url = url::Url::parse(token_url).ok()?;
    let directory = url.path().rsplit_once('/')?.0;
    url.set_path(&format!("{directory}/{POLICY_FILE_NAME}"));
    url.set_query(None);
    url.set_fragment(None);
    Some(url.into())
}

fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or(0)
}

fn refresh_due(last_attempt_at: Option<u64>, now: u64, interval_secs: u64) -> bool {
    match last_attempt_at {
        Some(last) if now >= last => now - last >= interval_secs,
        _ => true,
    }
}

fn accept_if_newer(state: &mut PolicyState, policy: VerifiedPolicy) {
    if state
        .latest
        .as_ref()
        .is_none_or(|latest| policy.issued_at > latest.issued_at)
    {
        state.latest = Some(policy);
    }
}

fn cache_path(app: &AppHandle) -> Option<PathBuf> {
    app_paths::local_data_dir(app)
        .ok()
        .map(|directory| directory.join(CACHE_FILE_NAME))
}

fn repair_cache(path: Option<&Path>, cached: Option<&VerifiedPolicy>, latest: &VerifiedPolicy) {
    let Some(path) = path else { return };
    if cached.is_none_or(|cached| cached.issued_at < latest.issued_at) {
        let _ = hosted_token::write_cache(path, &latest.bytes);
    }
}

fn status_for(current: &Version, latest: Option<&VerifiedPolicy>) -> MinVersionStatus {
    let floor = latest.map(|policy| {
        if current.pre.is_empty() {
            &policy.stable
        } else {
            &policy.beta
        }
    });
    let enabled_floor = floor.filter(|version| {
        !(version.major == 0 && version.minor == 0 && version.patch == 0 && version.pre.is_empty())
    });
    let required = enabled_floor.is_some_and(|minimum| current < minimum);
    MinVersionStatus {
        current: current.to_string(),
        minimum: enabled_floor.map(ToString::to_string),
        required,
    }
}

/// Reads and verifies cache state on every status load, then refreshes at most
/// once per five minutes. A fetch or cache failure never clears a last-good
/// authenticated policy.
pub async fn status(app: &AppHandle) -> MinVersionStatus {
    let current = app.package_info().version.clone();
    if cfg!(debug_assertions) {
        return status_for(&current, None);
    }

    let state = app.state::<MinVersionState>();
    let mut state = state.inner.lock().await;
    let now = unix_now();
    let source = hosted_token::source_for_app(app);
    let path = cache_path(app);
    let mut cached = None;

    if let Ok(source) = source {
        if let Some(path) = path.as_deref() {
            cached = read_cache(path, &source.public_key);
            if let Some(policy) = cached.clone() {
                accept_if_newer(&mut state, policy);
            }
        }

        if refresh_due(
            state.last_attempt_at,
            now,
            refresh_interval_secs(source.allow_loopback_http),
        ) {
            state.last_attempt_at = Some(now);
            let fetched = minimum_url(&source.url)
                .ok_or(hosted_token::SourceError::InsecureUrl)
                .and_then(|url| {
                    hosted_token::validate_url(&url, source.allow_loopback_http).map(|()| url)
                });
            if let Ok(url) = fetched {
                if let Ok(bytes) =
                    hosted_token::fetch_signed_file(&url, source.allow_loopback_http).await
                {
                    if let Some(policy) = verify_policy(&bytes, &source.public_key) {
                        accept_if_newer(&mut state, policy);
                    }
                }
            }
        }

        if let Some(latest) = state.latest.as_ref() {
            repair_cache(path.as_deref(), cached.as_ref(), latest);
        }
    } else if refresh_due(state.last_attempt_at, now, REFRESH_INTERVAL_SECS) {
        // Invalid source configuration is also throttled, but never disables
        // a previously verified in-memory policy.
        state.last_attempt_at = Some(now);
    }

    status_for(&current, state.latest.as_ref())
}

/// The floor from the last verified policy, without waiting for a download.
/// `None` without one.
pub fn cached_status(app: &AppHandle) -> Option<MinVersionStatus> {
    let source = hosted_token::source_for_app(app).ok()?;
    let disk = cache_path(app).and_then(|path| read_cache(&path, &source.public_key));
    // A download in flight holds the lock; the disk copy is current then.
    let held = app
        .state::<MinVersionState>()
        .inner
        .try_lock()
        .ok()
        .and_then(|state| state.latest.clone());
    let newest = [disk, held]
        .into_iter()
        .flatten()
        .max_by_key(|policy| policy.issued_at)?;
    Some(status_for(&app.package_info().version, Some(&newest)))
}

#[tauri::command]
pub async fn min_version_status(app: AppHandle) -> MinVersionStatus {
    status(&app).await
}
