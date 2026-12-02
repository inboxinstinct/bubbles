//! `bbmedia://` serves attachments and group photos to the web UI.
//!
//! The webview can't (and shouldn't) fetch from the server itself: that would need the password
//! in an `<img src>`. Instead the UI asks for `bbmedia://localhost/att/<guid>?thumb=<px>` or
//! `bbmedia://localhost/icon/<chatGuid>`, and Rust fetches it with the password and keeps a copy
//! in a private cache directory, so scrolling back doesn't refetch over the tailnet.

use std::path::PathBuf;
use tauri::{http, Manager, Runtime, UriSchemeContext, UriSchemeResponder};

/// Media the server couldn't provide (e.g. photos offloaded to iCloud on the Mac, which only the
/// Private API can re-download). Remembered for this session so redraws don't refetch them.
fn missing() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static MISSING: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> = std::sync::OnceLock::new();
    MISSING.get_or_init(Default::default)
}

fn cache_dir() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))?;
    Some(base.join("bubbles").join("media"))
}

fn ensure_private_dir(dir: &PathBuf) {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir);
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
}

/// File-name-safe cache key (GUIDs contain `;`, `+`, `/` in places).
fn key(parts: &[&str]) -> String {
    parts
        .join("_")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '.' { c } else { '_' })
        .collect()
}

fn respond(responder: UriSchemeResponder, status: u16, ctype: &str, body: Vec<u8>) {
    let resp = http::Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, ctype)
        .header("Cache-Control", "max-age=31536000, immutable")
        .body(body)
        .unwrap();
    responder.respond(resp);
}

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: http::Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    let uri = request.uri().clone();
    tauri::async_runtime::spawn(async move {
        let path = uri.path().trim_start_matches('/').to_string();
        let thumb: Option<u32> = uri
            .query()
            .and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == "thumb"))
            .and_then(|(_, v)| v.parse().ok());
        let (kind, id) = match path.split_once('/') {
            Some((k, id)) => (k.to_string(), percent_decode(id)),
            None => return respond(responder, 404, "text/plain", vec![]),
        };

        let cache_key = key(&[&kind, &id, &thumb.map(|t| t.to_string()).unwrap_or_default()]);
        let cached = cache_dir().map(|d| (d.join(&cache_key), d.join(format!("{cache_key}.type"))));
        if missing().lock().unwrap().contains(&cache_key) {
            return respond(responder, 404, "text/plain", vec![]);
        }
        if let Some((file, typefile)) = &cached {
            if let (Ok(body), Ok(ctype)) = (tokio::fs::read(file).await, tokio::fs::read_to_string(typefile).await) {
                return respond(responder, 200, &ctype, body);
            }
        }

        let client = app.state::<crate::AppState>().client.read().await.clone();
        let Some(client) = client else { return respond(responder, 503, "text/plain", vec![]) };
        let result = match kind.as_str() {
            "att" => client.download(&id, thumb).await,
            "icon" => client.chat_icon(&id).await,
            _ => Err("unknown".into()),
        };
        match result {
            Ok((body, ctype)) => {
                if let (Some((file, typefile)), Some(dir)) = (&cached, cache_dir()) {
                    ensure_private_dir(&dir);
                    let _ = tokio::fs::write(file, &body).await;
                    let _ = tokio::fs::write(typefile, &ctype).await;
                }
                respond(responder, 200, &ctype, body)
            }
            Err(e) => {
                missing().lock().unwrap().insert(cache_key);
                log::warn!("media {kind}: {e}");
                respond(responder, 404, "text/plain", vec![])
            }
        }
    });
}

/// Plain percent-decoding: chat GUIDs contain `+`, which form decoding would turn into a space.
fn percent_decode(s: &str) -> String {
    percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned()
}
