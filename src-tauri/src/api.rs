//! REST client for BlueBubbles Server (`/api/v1`).
//!
//! The server authenticates with the password as a `guid` query parameter (it has no header
//! auth), so every request carries it. That's only acceptable because the transport is
//! Tailscale's WireGuard tunnel; this client deliberately has no TLS and is meant for tailnet
//! addresses only.

use serde_json::{json, Value};
use std::time::Duration;
use url::Url;

#[derive(Clone)]
pub struct Client {
    base: Url,
    password: String,
    http: reqwest::Client,
}

/// Sends block until the message shows up in Messages on the Mac: up to 2 min for text and
/// 20 min for attachments on the server side. Time out a little after the server would.
const SEND_TIMEOUT: Duration = Duration::from_secs(5 * 60 + 15);
const ATTACHMENT_TIMEOUT: Duration = Duration::from_secs(21 * 60);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);

impl Client {
    pub fn new(server_url: &str, password: String) -> Result<Self, String> {
        let mut base = Url::parse(server_url.trim()).map_err(|e| format!("Invalid server address: {e}"))?;
        if base.scheme() != "http" {
            return Err("Use the server's http:// Tailscale address".into());
        }
        base.set_path("/");
        base.set_query(None);
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Self { base, password, http })
    }

    pub fn base(&self) -> &Url {
        &self.base
    }

    pub fn password(&self) -> &str {
        &self.password
    }

    /// `/api/v1/<segments…>` with each segment percent-encoded (chat GUIDs contain `;` and `+`).
    fn url(&self, segments: &[&str]) -> Url {
        let mut url = self.base.clone();
        url.path_segments_mut().unwrap().pop_if_empty().extend(["api", "v1"]).extend(segments);
        url.query_pairs_mut().append_pair("guid", &self.password);
        url
    }

    async fn unwrap(resp: reqwest::Response) -> Result<Value, String> {
        let status = resp.status();
        let body: Value = resp.json().await.map_err(|e| format!("Bad response from server: {}", e.without_url()))?;
        if status.is_success() {
            Ok(body.get("data").cloned().unwrap_or(Value::Null))
        } else {
            let msg = body["error"]["message"]
                .as_str()
                .or(body["message"].as_str())
                .unwrap_or("Request failed");
            Err(match status.as_u16() {
                401 => "Wrong server password".into(),
                429 => "Too many wrong passwords; the server is blocking this device for a while".into(),
                _ => msg.to_string(),
            })
        }
    }

    /// reqwest puts the request URL in its errors, and ours contains the password.
    fn net_err(e: reqwest::Error) -> String {
        if e.is_connect() || e.is_timeout() {
            "Can't reach the server. Is Tailscale up on both machines?".into()
        } else {
            e.without_url().to_string()
        }
    }

    pub async fn get(&self, segments: &[&str], query: &[(&str, String)]) -> Result<Value, String> {
        let mut url = self.url(segments);
        url.query_pairs_mut().extend_pairs(query);
        let resp = self.http.get(url).timeout(DEFAULT_TIMEOUT).send().await.map_err(Self::net_err)?;
        Self::unwrap(resp).await
    }

    pub async fn post(&self, segments: &[&str], body: Value, timeout: Option<Duration>) -> Result<Value, String> {
        let resp = self
            .http
            .post(self.url(segments))
            .json(&body)
            .timeout(timeout.unwrap_or(DEFAULT_TIMEOUT))
            .send()
            .await
            .map_err(Self::net_err)?;
        Self::unwrap(resp).await
    }

    pub async fn server_info(&self) -> Result<Value, String> {
        self.get(&["server", "info"], &[]).await
    }

    /// Every chat with its last message, newest first. The server pages by row id and only sorts
    /// within a page, so fetch them all and sort here.
    pub async fn chats(&self) -> Result<Value, String> {
        let mut all = Vec::new();
        loop {
            let page = self
                .post(&["chat", "query"], json!({ "with": ["lastMessage"], "offset": all.len(), "limit": 1000 }), None)
                .await?;
            let page = page.as_array().cloned().unwrap_or_default();
            let n = page.len();
            all.extend(page);
            if n < 1000 {
                break;
            }
        }
        let ts = |c: &Value| {
            let m = &c["lastMessage"];
            m["dateCreated"].as_i64().or(m["dateDelivered"].as_i64()).unwrap_or(0)
        };
        all.sort_by_key(|c| std::cmp::Reverse(ts(c)));
        Ok(Value::Array(all))
    }

    /// A page of messages, newest first. `before` is inclusive on the server; the UI dedupes by guid.
    pub async fn messages(&self, chat_guid: &str, before: Option<i64>, limit: u32) -> Result<Value, String> {
        let mut query = vec![
            ("with", "attachments,handle".to_string()),
            ("sort", "DESC".to_string()),
            ("limit", limit.to_string()),
        ];
        if let Some(b) = before {
            query.push(("before", b.to_string()));
        }
        self.get(&["chat", chat_guid, "message"], &query).await
    }

    pub async fn send_text(&self, chat_guid: &str, text: &str, temp_guid: &str) -> Result<Value, String> {
        let body = json!({ "chatGuid": chat_guid, "tempGuid": temp_guid, "message": text, "method": "apple-script" });
        self.post(&["message", "text"], body, Some(SEND_TIMEOUT)).await
    }

    pub async fn send_attachment(&self, chat_guid: &str, path: &std::path::Path, mime: &str, temp_guid: &str) -> Result<Value, String> {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("Invalid file name")?
            .to_string();
        // Streamed, so a long video isn't held in memory for the whole upload
        let file = tokio::fs::File::open(path).await.map_err(|e| format!("Can't read {name}: {e}"))?;
        let len = file.metadata().await.map_err(|e| format!("Can't read {name}: {e}"))?.len();
        let part = reqwest::multipart::Part::stream_with_length(reqwest::Body::from(file), len)
            .file_name(name.clone())
            .mime_str(mime)
            .map_err(|e| e.to_string())?;
        let form = reqwest::multipart::Form::new()
            .part("attachment", part)
            .text("chatGuid", chat_guid.to_string())
            .text("name", name)
            .text("tempGuid", temp_guid.to_string())
            .text("method", "apple-script");
        let resp = self
            .http
            .post(self.url(&["message", "attachment"]))
            .multipart(form)
            .timeout(ATTACHMENT_TIMEOUT)
            .send()
            .await
            .map_err(Self::net_err)?;
        Self::unwrap(resp).await
    }

    /// Needs the Private API on the Mac; callers treat failure as "not supported".
    pub async fn mark_read(&self, chat_guid: &str) -> Result<Value, String> {
        self.post(&["chat", chat_guid, "read"], json!({}), None).await
    }

    pub async fn contacts(&self) -> Result<Value, String> {
        self.get(&["contact"], &[("extraProperties", "avatar".to_string())]).await
    }

    /// Attachment bytes and content type. HEIC/TIFF come back as JPEG and CAF audio as MP3, so the
    /// webview can show them; `thumb` asks for a resized PNG for the conversation view.
    pub async fn download(&self, guid: &str, thumb: Option<u32>) -> Result<(Vec<u8>, String), String> {
        let mut url = self.url(&["attachment", guid, "download"]);
        if let Some(w) = thumb {
            url.query_pairs_mut().append_pair("width", &w.to_string()).append_pair("quality", "better");
        }
        let resp = self.http.get(url).timeout(Duration::from_secs(120)).send().await.map_err(Self::net_err)?;
        if !resp.status().is_success() {
            return Err(format!("Download failed ({})", resp.status()));
        }
        let ctype = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();
        let bytes = resp.bytes().await.map_err(Self::net_err)?;
        Ok((bytes.to_vec(), ctype))
    }

    /// Group photo, if the chat has one.
    pub async fn chat_icon(&self, chat_guid: &str) -> Result<(Vec<u8>, String), String> {
        let resp = self
            .http
            .get(self.url(&["chat", chat_guid, "icon"]))
            .timeout(DEFAULT_TIMEOUT)
            .send()
            .await
            .map_err(Self::net_err)?;
        if !resp.status().is_success() {
            return Err("No icon".into());
        }
        let ctype = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("image/jpeg")
            .to_string();
        Ok((resp.bytes().await.map_err(Self::net_err)?.to_vec(), ctype))
    }
}
