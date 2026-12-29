//! MusicKit `authorize()` opens `authorize.music.apple.com` via `window.open`.
//! Tauri 2 denies webview popups unless `on_new_window` allows them.

use tauri::{
    webview::{NewWindowResponse, PermissionKind, PermissionResponse},
    App, Runtime, WebviewWindow, WebviewWindowBuilder,
};
use url::Url;

pub const MAIN_WINDOW_LABEL: &str = "main";

const ALLOWED_AUTH_HOSTS: &[&str] = &[
    "authorize.music.apple.com",
    "appleid.apple.com",
    "idmsa.apple.com",
    "gsa.apple.com",
    "account.apple.com",
];

/// The bundled app's origin on Windows. Scheme, host, and port are all part of
/// an origin, so a different port is a different site.
const APP_ORIGIN: &str = "http://tauri.localhost";

/// Host-only check. Do not inspect query strings; they carry the developer JWT.
pub fn is_allowed_auth_popup_url(url: &Url) -> bool {
    if url.scheme() == "about" {
        return url.path() == "blank" || url.as_str() == "about:blank";
    }
    matches!(url.scheme(), "https")
        && url
            .host_str()
            .is_some_and(|host| ALLOWED_AUTH_HOSTS.contains(&host))
}

pub fn decide_new_window<R: Runtime>(url: Url) -> NewWindowResponse<R> {
    if is_allowed_auth_popup_url(&url) {
        NewWindowResponse::Allow
    } else {
        NewWindowResponse::Deny
    }
}

/// Autoplay and protected media stay at their defaults so playback still works;
/// everything else is denied with no prompt.
pub fn permission_response(kind: PermissionKind) -> PermissionResponse {
    match kind {
        PermissionKind::Autoplay | PermissionKind::MediaKeySystemAccess => {
            PermissionResponse::Default
        }
        _ => PermissionResponse::Deny,
    }
}

/// The privileged main webview may only show the bundled app (or the dev
/// server). Anything else would put a remote page inside the app chrome.
pub fn is_allowed_main_navigation(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "about" => url.as_str() == "about:blank",
        "tauri" => true,
        "http" | "https" => {
            // Compare the whole origin; `tauri.localhost` on another port (or
            // over another scheme) must not replace the privileged window.
            url.origin().ascii_serialization() == APP_ORIGIN
                || dev_url.is_some_and(|dev| dev.origin() == url.origin())
        }
        _ => false,
    }
}

pub fn create_main_window(app: &App) -> Result<WebviewWindow, Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW_LABEL)
        .cloned()
        .ok_or("tauri.conf.json is missing a window with label \"main\"")?;
    let dev_url = if cfg!(debug_assertions) {
        app.config().build.dev_url.clone()
    } else {
        None
    };
    let builder = WebviewWindowBuilder::from_config(app.handle(), &config)?;
    #[cfg(feature = "e2e")]
    let builder = if let Some(directory) =
        crate::app_paths::webview_data_dir().map_err(std::io::Error::other)?
    {
        std::fs::create_dir_all(&directory)?;
        builder.data_directory(directory)
    } else {
        builder
    };

    Ok(builder
        // Keep the window hidden through webview creation. Startup applies the
        // saved native material and custom chrome before the first show.
        .visible(false)
        // An E2E background launch must not take focus. Not focusable keeps
        // WS_EX_NOACTIVATE through every style change tao makes; unfocused
        // stops the webview from pulling keyboard focus when it is created.
        .focused(!crate::background_launch::enabled())
        .focusable(!crate::background_launch::enabled())
        .on_new_window(|url, _features| decide_new_window(url))
        .on_download(|_, _| false)
        .on_permission_request(|_, kind| permission_response(kind))
        .on_navigation(move |url| {
            let allowed = is_allowed_main_navigation(url, dev_url.as_ref());
            if !allowed {
                // Do not call origin formatting on an untrusted rejected URL.
                eprintln!("Blocked main window navigation");
            }
            allowed
        })
        .build()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(url: &str) -> Url {
        Url::parse(url).expect("url")
    }

    #[test]
    fn allows_musickit_authorize_host() {
        assert!(is_allowed_auth_popup_url(&parse(
            "https://authorize.music.apple.com/woa?a=eyJhbGciOiJFUzI1NiJ9.payload"
        )));
    }

    #[test]
    fn allows_apple_id_hosts() {
        assert!(is_allowed_auth_popup_url(&parse(
            "https://appleid.apple.com/auth/authorize"
        )));
        assert!(is_allowed_auth_popup_url(&parse(
            "https://idmsa.apple.com/appleauth/auth/signin"
        )));
        assert!(is_allowed_auth_popup_url(&parse("https://gsa.apple.com/")));
        assert!(is_allowed_auth_popup_url(&parse(
            "https://account.apple.com/"
        )));
    }

    #[test]
    fn allows_about_blank() {
        assert!(is_allowed_auth_popup_url(&parse("about:blank")));
    }

    #[test]
    fn denies_unrelated_https() {
        assert!(!is_allowed_auth_popup_url(&parse("https://example.com/")));
        assert!(!is_allowed_auth_popup_url(&parse(
            "https://music.apple.com/"
        )));
        assert!(!is_allowed_auth_popup_url(&parse("http://localhost:5173/")));
    }

    #[test]
    fn main_window_is_created_from_rust() {
        let raw = include_str!("../tauri.conf.json");
        let value: serde_json::Value = serde_json::from_str(raw).unwrap();
        let window = &value["app"]["windows"][0];
        assert_eq!(window["label"], MAIN_WINDOW_LABEL);
        assert_eq!(window["create"], false);
        assert_eq!(window["visible"], false);
    }
}
