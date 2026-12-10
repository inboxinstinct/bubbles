//! Everything the UI can ask Rust to do. Commands return the server's JSON as-is; the UI owns
//! presentation, Rust owns the password, the network and the filesystem.

use crate::{api::Client, settings, socket, staged, AppState};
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

    stop_socket(&state).await;
    *state.client.write().await = Some(client.clone());
    *state.socket_task.lock().await = Some(socket::spawn(app, client));

    let private_api = info["private_api"].as_bool().unwrap_or(false) && info["helper_connected"].as_bool().unwrap_or(false);
    Ok(json!({ "privateApi": private_api, "serverVersion": info["server_version"] }))
}

async fn stop_socket(state: &State<'_, AppState>) {
    if let Some(task) = state.socket_task.lock().await.take() {
        task.abort();
    }
    if let Some(s) = state.socket.lock().await.take() {
        s.close().await;
    }
}

#[tauri::command]
pub async fn disconnect(state: State<'_, AppState>) -> R<()> {
    stop_socket(&state).await;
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

/// `id` is a file the user staged in the composer; the UI can't name arbitrary paths.
#[tauri::command]
pub async fn send_attachment(state: State<'_, AppState>, chat_guid: String, id: String, temp_guid: String) -> R<Value> {
    let file = staged::get(&id).ok_or("That attachment is no longer available")?;
    client(&state).await?.send_attachment(&chat_guid, &file.path, &file.mime, &temp_guid).await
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

/// Async so the D-Bus call runs off the main thread; sync commands block the UI while they run.
/// Skipped while the chat is open in a focused pop-out window, where the message is already in view.
#[tauri::command]
pub async fn notify(app: AppHandle, chat_guid: String, title: String, body: String) -> R<()> {
    if app.get_webview_window(&chat_window_label(&chat_guid)).is_some_and(|w| w.is_focused().unwrap_or(false)) {
        return Ok(());
    }
    app.notification().builder().title(title).body(body).show().map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn pick_files(app: AppHandle) -> R<Vec<Value>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Add Attachment")
        .add_filter("Photos & Videos", &["jpg", "jpeg", "png", "gif", "heic", "heif", "webp", "mov", "mp4", "m4v", "webm"])
        .add_filter("All Files", &["*"])
        .pick_files(move |files| {
            let _ = tx.send(files);
        });
    let files = rx.await.map_err(|e| e.to_string())?.unwrap_or_default();
    Ok(staged::stage_all(files.into_iter().filter_map(|f| f.into_path().ok())))
}

/// What a paste should add to the composer: copied files (e.g. from Dolphin) or a copied image.
/// `None` when the clipboard holds text, which the UI pastes itself. Read through GTK, since
/// WebKit doesn't hand pasted files or images to the page.
#[tauri::command]
pub async fn paste_clipboard(app: AppHandle) -> R<Option<Vec<Value>>> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<Result<Value, String>>>();
    #[cfg(target_os = "linux")]
    app.run_on_main_thread(move || {
        let clipboard = gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD);
        clipboard.request_uris(move |clipboard, uris| {
            let paths: Vec<_> = uris
                .iter()
                .filter_map(|u| url::Url::parse(u).ok())
                .filter(|u| u.scheme() == "file")
                .filter_map(|u| u.to_file_path().ok())
                .collect();
            if !paths.is_empty() {
                let _ = tx.send(Some(Ok(Value::Array(staged::stage_all(paths)))));
                return;
            }
            // Text wins over an image: apps like office suites offer a picture of copied text too
            clipboard.request_text(move |clipboard, text| {
                if text.is_some_and(|t| !t.is_empty()) {
                    let _ = tx.send(None);
                    return;
                }
                clipboard.request_image(move |_, image| {
                    let result = image.map(|img| {
                        let png = img.save_to_bufferv("png", &[]).map_err(|e| e.to_string())?;
                        staged::save_paste(&png, "Pasted Image.png").map(|v| Value::Array(vec![v]))
                    });
                    let _ = tx.send(result);
                });
            });
        });
    })
    .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "linux"))]
    let _ = (app, tx.send(None));
    match rx.await.map_err(|e| e.to_string())? {
        Some(Ok(Value::Array(files))) => Ok(Some(files)),
        Some(Err(e)) => Err(e),
        _ => Ok(None),
    }
}

/// Links in messages open in the default browser; only web, mail and phone links.
#[tauri::command]
pub async fn open_url(app: AppHandle, url: String) -> R<()> {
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

/// Download an attachment in its original format and save it where the user picks.
#[tauri::command]
pub async fn save_attachment(app: AppHandle, state: State<'_, AppState>, guid: String, name: String) -> R<bool> {
    let file_name = std::path::Path::new(&name)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("attachment")
        .to_string();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file().set_title("Save Attachment").set_file_name(&file_name);
    if let Ok(dir) = app.path().download_dir() {
        dialog = dialog.set_directory(dir);
    }
    dialog.save_file(move |path| {
        let _ = tx.send(path);
    });
    let Some(path) = rx.await.map_err(|e| e.to_string())?.and_then(|p| p.into_path().ok()) else {
        return Ok(false); // cancelled
    };
    let (bytes, _) = client(&state).await?.download(&guid, None).await?;
    tokio::fs::write(&path, bytes).await.map_err(|e| e.to_string())?;
    Ok(true)
}

/// Put an image attachment on the clipboard, for pasting into other apps.
#[tauri::command]
pub async fn copy_image(app: AppHandle, state: State<'_, AppState>, guid: String) -> R<()> {
    // Downloads come back as JPEG/PNG even for HEIC originals, so GdkPixbuf can read them
    let (bytes, _) = client(&state).await?.download(&guid, None).await?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    #[cfg(target_os = "linux")]
    app.run_on_main_thread(move || {
        use gtk::gdk_pixbuf::prelude::*;
        let result = (|| {
            let loader = gtk::gdk_pixbuf::PixbufLoader::new();
            loader.write(&bytes).map_err(|e| e.to_string())?;
            loader.close().map_err(|e| e.to_string())?;
            let pixbuf = loader.pixbuf().ok_or("Not an image")?;
            gtk::Clipboard::get(&gtk::gdk::SELECTION_CLIPBOARD).set_image(&pixbuf);
            Ok::<_, String>(())
        })();
        let _ = tx.send(result);
    })
    .map_err(|e| e.to_string())?;
    #[cfg(not(target_os = "linux"))]
    let _ = (app, bytes, tx.send(Err("Not supported".to_string())));
    rx.await.map_err(|e| e.to_string())?
}


/// Window label for a popped-out chat (labels allow only a few characters; GUIDs have `;` and `+`).
fn chat_window_label(chat_guid: &str) -> String {
    let id: String = chat_guid.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).collect();
    format!("chat-{id}")
}

/// Open a conversation in its own window, or bring its existing one forward. The window runs the
/// same UI, which sees `window.__POPOUT__` and shows just that chat.
#[tauri::command]
pub async fn open_chat_window(app: AppHandle, chat_guid: String, title: String) -> R<()> {
    let label = chat_window_label(&chat_guid);
    if let Some(w) = app.get_webview_window(&label) {
        let _ = w.unminimize();
        let _ = w.show();
        return w.set_focus().map_err(|e| e.to_string());
    }
    let guid = serde_json::to_string(&chat_guid).map_err(|e| e.to_string())?;
    let window = tauri::WebviewWindowBuilder::new(&app, &label, tauri::WebviewUrl::App("index.html".into()))
        .title(&title)
        .inner_size(440.0, 640.0)
        .min_inner_size(360.0, 420.0)
        .decorations(false)
        .transparent(true)
        .visible(false)
        .disable_drag_drop_handler() // drops are handled in drop.rs
        .initialization_script(format!("window.__POPOUT__ = {guid};"))
        .build()
        .map_err(|e| e.to_string())?;
    crate::prepare_window(&window).map_err(|e| e.to_string())
}
