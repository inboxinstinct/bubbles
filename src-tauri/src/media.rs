//! `bbmedia://` serves attachments and group photos to the web UI.
//!
//! The webview can't (and shouldn't) fetch from the server itself: that would need the password
//! in an `<img src>`. Instead the UI asks for `bbmedia://localhost/att/<guid>?thumb=<px>` or
//! `bbmedia://localhost/icon/<chatGuid>`, and Rust fetches it with the password and keeps a copy
//! in a private cache directory, so scrolling back doesn't refetch over the tailnet.
//! `bbmedia://localhost/local/<id>` previews a file staged in the composer (see `staged.rs`).
//!
//! Range requests are honoured: WebKit's media player needs them to play and seek video.

use std::path::{Path, PathBuf};
use tauri::{http, Manager, Runtime, UriSchemeContext, UriSchemeResponder};

/// Media the server couldn't provide (e.g. photos offloaded to iCloud on the Mac, which only the
/// Private API can re-download). Remembered for this session so redraws don't refetch them.
fn missing() -> &'static std::sync::Mutex<std::collections::HashSet<String>> {
    static MISSING: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> = std::sync::OnceLock::new();
    MISSING.get_or_init(Default::default)
}

/// `~/.cache/bubbles`
pub fn cache_root() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".cache")))?;
    Some(base.join("bubbles"))
}

/// One download per item at a time: WebKit opens several range requests at once for a video,
/// and the first should fill the cache for the rest.
fn download_lock(key: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    static LOCKS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>> =
        std::sync::OnceLock::new();
    let mut locks = LOCKS.get_or_init(Default::default).lock().unwrap();
    locks.retain(|_, l| std::sync::Arc::strong_count(l) > 1);
    locks.entry(key.to_string()).or_default().clone()
}

fn cache_dir() -> Option<PathBuf> {
    cache_root().map(|d| d.join("media"))
}

pub fn ensure_private_dir(dir: &Path) {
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

fn builder(status: u16, ctype: &str) -> http::response::Builder {
    http::Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, ctype)
        .header(http::header::ACCEPT_RANGES, "bytes")
        .header("Cache-Control", "max-age=31536000, immutable")
}

fn respond(responder: UriSchemeResponder, status: u16, ctype: &str, body: Vec<u8>) {
    responder.respond(builder(status, ctype).body(body).unwrap());
}

/// `bytes=a-b`, `bytes=a-` or `bytes=-n` → inclusive (start, end) within `len`.
fn parse_range(header: &str, len: u64) -> Option<(u64, u64)> {
    let spec = header.strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let last = len.checked_sub(1)?;
    let (start, end) = match (a.trim(), b.trim()) {
        ("", n) => (len.saturating_sub(n.parse().ok()?), last),
        (a, "") => (a.parse().ok()?, last),
        (a, b) => (a.parse().ok()?, b.parse::<u64>().ok()?.min(last)),
    };
    (start <= end).then_some((start, end))
}

fn respond_partial(responder: UriSchemeResponder, ctype: &str, (start, end): (u64, u64), len: u64, body: Vec<u8>) {
    responder.respond(
        builder(206, ctype)
            .header(http::header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
            .body(body)
            .unwrap(),
    );
}

fn respond_unsatisfiable(responder: UriSchemeResponder, ctype: &str, len: u64) {
    responder.respond(builder(416, ctype).header(http::header::CONTENT_RANGE, format!("bytes */{len}")).body(vec![]).unwrap());
}

/// Serve a whole body, or the requested slice of it.
fn respond_ranged(responder: UriSchemeResponder, range: Option<&str>, ctype: &str, body: Vec<u8>) {
    let len = body.len() as u64;
    match range.map(|r| parse_range(r, len)) {
        None => respond(responder, 200, ctype, body),
        Some(Some((start, end))) => {
            let slice = body[start as usize..=end as usize].to_vec();
            respond_partial(responder, ctype, (start, end), len, slice)
        }
        Some(None) => respond_unsatisfiable(responder, ctype, len),
    }
}

/// Like `respond_ranged`, but reads only the requested slice from disk (videos can be large).
async fn respond_file(responder: UriSchemeResponder, range: Option<&str>, ctype: &str, path: &Path) {
    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let read = async {
        let mut file = tokio::fs::File::open(path).await?;
        let len = file.metadata().await?.len();
        let span = range.map(|r| parse_range(r, len));
        let body = match span {
            Some(Some((start, end))) => {
                let mut body = vec![0; (end - start + 1) as usize];
                file.seek(std::io::SeekFrom::Start(start)).await?;
                file.read_exact(&mut body).await?;
                body
            }
            Some(None) => vec![],
            None => {
                let mut body = Vec::with_capacity(len as usize);
                file.read_to_end(&mut body).await?;
                body
            }
        };
        std::io::Result::Ok((len, span, body))
    };
    match read.await {
        Ok((len, Some(Some(span)), body)) => respond_partial(responder, ctype, span, len, body),
        Ok((len, Some(None), _)) => respond_unsatisfiable(responder, ctype, len),
        Ok((_, None, body)) => respond(responder, 200, ctype, body),
        Err(e) => {
            log::warn!("media {}: {e}", path.display());
            respond(responder, 404, "text/plain", vec![])
        }
    }
}

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: http::Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    let uri = request.uri().clone();
    let range = request.headers().get(http::header::RANGE).and_then(|v| v.to_str().ok()).map(str::to_string);
    tauri::async_runtime::spawn(async move {
        let range = range.as_deref();
        let path = uri.path().trim_start_matches('/').to_string();
        let thumb: Option<u32> = uri
            .query()
            .and_then(|q| url::form_urlencoded::parse(q.as_bytes()).find(|(k, _)| k == "thumb"))
            .and_then(|(_, v)| v.parse().ok());
        let (kind, id) = match path.split_once('/') {
            Some((k, id)) => (k.to_string(), percent_decode(id)),
            None => return respond(responder, 404, "text/plain", vec![]),
        };

        if kind == "local" {
            return match crate::staged::get(&id) {
                Some(staged) => respond_file(responder, range, &staged.mime, &staged.path).await,
                None => respond(responder, 404, "text/plain", vec![]),
            };
        }

        let cache_key = key(&[&kind, &id, &thumb.map(|t| t.to_string()).unwrap_or_default()]);
        let lock = download_lock(&cache_key);
        let _guard = lock.lock().await;
        let cached = cache_dir().map(|d| (d.join(&cache_key), d.join(format!("{cache_key}.type"))));
        if missing().lock().unwrap().contains(&cache_key) {
            return respond(responder, 404, "text/plain", vec![]);
        }
        if let Some((file, typefile)) = &cached {
            // The type file is written last, so its presence means the body is complete
            if let Ok(ctype) = tokio::fs::read_to_string(typefile).await {
                return respond_file(responder, range, &ctype, file).await;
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
                    if tokio::fs::write(file, &body).await.is_ok() {
                        let _ = tokio::fs::write(typefile, &ctype).await;
                    }
                }
                respond_ranged(responder, range, &ctype, body)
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

#[cfg(test)]
mod tests {
    use super::parse_range;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-", 100), Some((0, 99)));
        assert_eq!(parse_range("bytes=10-19", 100), Some((10, 19)));
        assert_eq!(parse_range("bytes=90-200", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=100-", 100), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
        assert_eq!(parse_range("items=0-1", 100), None);
    }
}
