//! Everything the UI can ask Rust to do. Commands return the server's JSON as-is; the UI owns
//! presentation, Rust owns the password, the network and the filesystem.

use crate::{api::Client, settings, socket, AppState};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_opener::OpenerExt;

type R<T> = Result<T, String>;

async fn client(state: &State<'_, AppState>) -> R<Client> {
    state.client.read().await.clone().ok_or_else(|| "Not connected".to_string())
}

#[tauri::command]
pub async fn get_setup() -> R<Value> {
    let config = settings::load_config().unwrap_or_default();
    let has_password = settings::load_password().await.is_some();
    Ok(json!({ "serverUrl": config.server_url, "hasPassword": has_password }))
}

/// Connect with a new password, or with the saved one when `password` is `None`. Only saves the
/// server and password once the server has accepted them.
#[tauri::command]
pub async fn connect(app: AppHandle, state: State<'_, AppState>, server_url: String, password: Option<String>) -> R<Value> {
    let password = match password {
        Some(p) if !p.is_empty() => p,
        _ => settings::load_password().await.ok_or("No saved password")?,
    };
    let client = Client::new(&server_url, password.clone())?;
    let info = client.server_info().await?;

    settings::save_config(&settings::Config { server_url: client.base().to_string() })?;
    settings::save_password(password).await?;

    if let Some(old) = state.socket.lock().await.take() {
        old.close().await;
    }
    *state.client.write().await = Some(client.clone());
    let sock = socket::connect(app, &client).await;
    let live = sock.is_ok();
    if let Ok(s) = sock {
        *state.socket.lock().await = Some(s);
    }

    let private_api = info["private_api"].as_bool().unwrap_or(false) && info["helper_connected"].as_bool().unwrap_or(false);
    Ok(json!({
        "privateApi": private_api,
        "serverVersion": info["server_version"],
        "live": live,
    }))
}

#[tauri::command]
pub async fn disconnect(state: State<'_, AppState>) -> R<()> {
    if let Some(s) = state.socket.lock().await.take() {
        s.close().await;
    }
    *state.client.write().await = None;
    settings::forget_password().await;
    Ok(())
}

#[tauri::command]
pub async fn list_chats(state: State<'_, AppState>) -> R<Value> {
    client(&state).await?.chats().await
}

#[tauri::command]
pub async fn get_messages(state: State<'_, AppState>, chat_guid: String, before: Option<i64>) -> R<Value> {
    client(&state).await?.messages(&chat_guid, before, 60).await
}

#[tauri::command]
pub async fn send_text(state: State<'_, AppState>, chat_guid: String, text: String, temp_guid: String) -> R<Value> {
    client(&state).await?.send_text(&chat_guid, &text, &temp_guid).await
}

#[tauri::command]
pub async fn send_attachment(state: State<'_, AppState>, chat_guid: String, path: String, temp_guid: String) -> R<Value> {
    client(&state).await?.send_attachment(&chat_guid, std::path::Path::new(&path), &temp_guid).await
}

/// `true` if the Mac marked it read (needs the Private API); the UI tracks read state locally either way.
#[tauri::command]
pub async fn mark_read(state: State<'_, AppState>, chat_guid: String) -> R<bool> {
    Ok(client(&state).await?.mark_read(&chat_guid).await.is_ok())
}

#[tauri::command]
pub async fn get_contacts(state: State<'_, AppState>) -> R<Value> {
    client(&state).await?.contacts().await
}

#[tauri::command]
pub fn notify(app: AppHandle, title: String, body: String) -> R<()> {
    app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pick_files(app: AppHandle) -> R<Vec<String>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_title("Add Attachment").pick_files(move |files| {
        let _ = tx.send(files);
    });
    let files = rx.await.map_err(|e| e.to_string())?.unwrap_or_default();
    Ok(files
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned())
        .collect())
}

/// Links in messages open in the default browser; only web, mail and phone links.
#[tauri::command]
pub fn open_url(app: AppHandle, url: String) -> R<()> {
    let parsed = url::Url::parse(&url).map_err(|e| e.to_string())?;
    if !matches!(parsed.scheme(), "http" | "https" | "mailto" | "tel") {
        return Err("Unsupported link".into());
    }
    app.opener().open_url(parsed.as_str(), None::<&str>).map_err(|e| e.to_string())
}

/// Download an attachment in its original format and open it with the default app.
#[tauri::command]
pub async fn open_attachment(app: AppHandle, state: State<'_, AppState>, guid: String, name: String) -> R<()> {
    let (bytes, _) = client(&state).await?.download(&guid, None).await?;
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("open").join(
        guid.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect::<String>(),
    );
    tokio::fs::create_dir_all(&dir).await.map_err(|e| e.to_string())?;
    // Keep only the final path component of the server-supplied name
    let file_name = std::path::Path::new(&name).file_name().ok_or("Bad file name")?.to_owned();
    let path = dir.join(file_name);
    tokio::fs::write(&path, bytes).await.map_err(|e| e.to_string())?;
    app.opener().open_path(path.to_string_lossy(), None::<&str>).map_err(|e| e.to_string())
}
