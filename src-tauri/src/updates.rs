//! Updater commands with fixed inputs, plus the E2E-only loopback feed.

use std::time::Duration;

use serde::Serialize;
use tauri::{ipc::Channel, Manager, Resource, ResourceId, Webview};
use tauri_plugin_updater::{Update, UpdaterExt};

/// Matches UPDATE_CHECK_TIMEOUT_MS in src/updater.ts.
const CHECK_TIMEOUT: Duration = Duration::from_millis(30_000);
/// Matches UPDATE_DOWNLOAD_TIMEOUT_MS in src/updater.ts.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_millis(30 * 60_000);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMetadata {
    rid: ResourceId,
    current_version: String,
    version: String,
    date: Option<String>,
    body: Option<String>,
    raw_json: serde_json::Value,
}

/// Answers the updater's download events in the shape the plugin JS used.
#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        content_length: Option<u64>,
    },
    #[serde(rename_all = "camelCase")]
    Progress {
        chunk_length: usize,
    },
    Finished,
}

struct DownloadedBytes(Vec<u8>);
impl Resource for DownloadedBytes {}

/// Checks one fixed channel; the page cannot pick a target, proxy or headers.
#[tauri::command]
pub async fn check_update(
    webview: Webview,
    channel: String,
) -> Result<Option<UpdateMetadata>, String> {
    let mut builder = webview
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .clear_headers();
    match channel.as_str() {
        "stable" => {}
        "beta" => {
            let target = crate::commands::beta_updater_target_for_arch(std::env::consts::ARCH)?;
            builder = builder.target(target);
        }
        _ => return Err("Unknown update channel.".to_string()),
    }
    let updater = builder.build().map_err(|error| error.to_string())?;
    let Some(update) = updater.check().await.map_err(|error| error.to_string())? else {
        return Ok(None);
    };
    let metadata = UpdateMetadata {
        current_version: update.current_version.clone(),
        version: update.version.clone(),
        date: update.date.map(|date| date.to_string()),
        body: update.body.clone(),
        raw_json: update.raw_json.clone(),
        rid: webview.resources_table().add(update),
    };
    Ok(Some(metadata))
}

/// Downloads a checked update without any page-supplied headers or proxy.
#[tauri::command]
pub async fn download_update(
    webview: Webview,
    rid: ResourceId,
    on_event: Channel<DownloadEvent>,
) -> Result<ResourceId, String> {
    let update = webview
        .resources_table()
        .get::<Update>(rid)
        .map_err(|error| error.to_string())?;
    let mut update = (*update).clone();
    update.timeout = Some(DOWNLOAD_TIMEOUT);
    update.headers.clear();
    let mut first_chunk = true;
    let bytes = update
        .download(
            |chunk_length, content_length| {
                if first_chunk {
                    first_chunk = false;
                    let _ = on_event.send(DownloadEvent::Started { content_length });
                }
                let _ = on_event.send(DownloadEvent::Progress { chunk_length });
            },
            || {
                let _ = on_event.send(DownloadEvent::Finished);
            },
        )
        .await
        .map_err(|error| error.to_string())?;
    Ok(webview.resources_table().add(DownloadedBytes(bytes)))
}

/// Installs the verified bytes. The signature and signed version checks stay in
/// the plugin's install path.
#[tauri::command]
pub async fn install_update(
    webview: Webview,
    update_rid: ResourceId,
    bytes_rid: ResourceId,
    restart_after_install: Option<bool>,
) -> Result<(), String> {
    let update = webview
        .resources_table()
        .get::<Update>(update_rid)
        .map_err(|error| error.to_string())?;
    let bytes = webview
        .resources_table()
        .get::<DownloadedBytes>(bytes_rid)
        .map_err(|error| error.to_string())?;
    if let Some(restart_after_install) = restart_after_install {
        let update = (*update)
            .clone()
            .restart_after_install(restart_after_install);
        update
            .install(&bytes.0)
            .map_err(|error| error.to_string())?;
    } else {
        update
            .install(&bytes.0)
            .map_err(|error| error.to_string())?;
    }
    let _ = webview.resources_table().close(bytes_rid);
    Ok(())
}

/// Brings the window and tray back after the updater's exit hook hid them.
#[tauri::command]
pub fn restore_after_failed_update(app: tauri::AppHandle) {
    crate::tray::show_main_window(&app);
    if crate::settings::tray_icon() {
        crate::tray::apply(&app, true);
    }
}

#[cfg(feature = "e2e")]
const E2E_UPDATER_ENDPOINT_ENV: &str = "ARLET_E2E_UPDATER_URL";

/// E2E builds replace the feed with the loopback fixture. Ordinary builds do
/// not read the environment variable.
#[cfg(any(test, feature = "e2e"))]
pub fn apply_e2e_updater_config(config: &mut tauri::utils::config::Config) -> Result<(), String> {
    #[cfg(feature = "e2e")]
    {
        let endpoint = std::env::var(E2E_UPDATER_ENDPOINT_ENV)
            .map_err(|_| format!("{E2E_UPDATER_ENDPOINT_ENV} is required by this E2E build"))?;
        let url = url::Url::parse(&endpoint)
            .map_err(|error| format!("{E2E_UPDATER_ENDPOINT_ENV} is not a URL: {error}"))?;
        if url.scheme() != "http" || url.host_str() != Some("127.0.0.1") {
            return Err(format!(
                "{E2E_UPDATER_ENDPOINT_ENV} must name a loopback HTTP fixture"
            ));
        }
        let updater = config
            .plugins
            .0
            .get_mut("updater")
            .and_then(serde_json::Value::as_object_mut)
            .ok_or_else(|| "tauri.conf.json is missing plugins.updater".to_string())?;
        updater.insert("endpoints".to_string(), serde_json::json!([url.as_str()]));
        updater.insert(
            "dangerousInsecureTransportProtocol".to_string(),
            serde_json::Value::Bool(true),
        );
        Ok(())
    }
    #[cfg(not(feature = "e2e"))]
    {
        let _ = config;
        Ok(())
    }
}

#[cfg(all(test, not(feature = "e2e")))]
mod tests {
    // Failure modes: a release build reads ARLET_E2E_UPDATER_URL, or
    // replaces the pinned feed while the variable is set.
    #[test]
    fn release_updater_config_ignores_the_e2e_endpoint_variable() {
        std::env::set_var("ARLET_E2E_UPDATER_URL", "http://127.0.0.1:9/updater.json");
        let mut config: tauri::utils::config::Config =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let before = config.plugins.0.get("updater").cloned();
        super::apply_e2e_updater_config(&mut config).unwrap();
        assert_eq!(config.plugins.0.get("updater").cloned(), before);
        std::env::remove_var("ARLET_E2E_UPDATER_URL");
    }
}
