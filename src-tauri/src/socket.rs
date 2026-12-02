//! Live updates from BlueBubbles Server over Socket.IO.
//!
//! The server pushes raw objects (no envelope, no encryption) for new and updated messages, read
//! status and group changes. We forward the ones the UI uses as a single `bb` event, so the web
//! side never talks to the server and never sees the password.

use futures_util::FutureExt;
use rust_socketio::{
    asynchronous::{Client as SocketClient, ClientBuilder},
    Event, Payload, TransportType,
};
use serde_json::{json, Value};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// Events the UI cares about; everything else (FaceTime, Find My, backups…) is ignored.
const FORWARDED: &[&str] = &[
    "new-message",
    "updated-message",
    "message-send-error",
    "typing-indicator",
    "chat-read-status-changed",
    "group-name-change",
    "participant-added",
    "participant-removed",
    "participant-left",
    "group-icon-changed",
    "group-icon-removed",
];

pub struct Handle(SocketClient);

impl Handle {
    pub async fn close(self) {
        let _ = self.0.disconnect().await;
    }
}

/// Keep trying to open the live connection until it works (the Mac may be asleep or Tailscale
/// down at startup); once open, the library handles reconnects itself.
pub fn spawn(app: AppHandle, client: crate::api::Client) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        let mut delay = Duration::from_secs(2);
        loop {
            match connect(app.clone(), &client).await {
                Ok(handle) => {
                    *app.state::<crate::AppState>().socket.lock().await = Some(handle);
                    return;
                }
                Err(e) => {
                    log::warn!("socket: {e}; retrying in {}s", delay.as_secs());
                    emit(&app, "disconnected", Value::Null);
                    tokio::time::sleep(delay).await;
                    delay = (delay * 2).min(Duration::from_secs(60));
                }
            }
        }
    })
}

async fn connect(app: AppHandle, client: &crate::api::Client) -> Result<Handle, String> {
    let mut url = client.base().clone();
    // Socket.IO accepts the password as `guid` or `password` in the handshake query
    url.query_pairs_mut().append_pair("guid", client.password());

    let socket = ClientBuilder::new(url.as_str())
        .transport_type(TransportType::Websocket)
        .reconnect(true)
        .reconnect_on_disconnect(true)
        .reconnect_delay(1_000, 30_000)
        .max_reconnect_attempts(u8::MAX)
        .on_any(move |event, payload, _| {
            let app = app.clone();
            async move { forward(&app, event, payload) }.boxed()
        })
        .connect()
        .await
        // The library's errors can include the URL, which has the password in it
        .map_err(|e| e.to_string().replace(client.password(), "***"))?;
    Ok(Handle(socket))
}

fn forward(app: &AppHandle, event: Event, payload: Payload) {
    let (kind, data) = match event {
        Event::Connect => ("connected", Value::Null),
        Event::Close | Event::Error => ("disconnected", Value::Null),
        Event::Custom(name) if FORWARDED.contains(&name.as_str()) => {
            let data = match payload {
                Payload::Text(mut values) if !values.is_empty() => values.swap_remove(0),
                _ => Value::Null,
            };
            log::debug!(
                "socket {name}: guid={} delivered={} read={}",
                data["guid"], data["dateDelivered"], data["dateRead"]
            );
            return emit(app, &name, data);
        }
        _ => return,
    };
    log::info!("socket {kind}");
    emit(app, kind, data)
}

fn emit(app: &AppHandle, kind: &str, data: Value) {
    let _ = app.emit("bb", json!({ "type": kind, "data": data }));
}
