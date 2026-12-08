//! Files the user has put in the composer: picked, dropped or pasted. The UI only ever sees an id
//! for each, so it can upload just what the user chose (never an arbitrary path) and preview it
//! through `bbmedia://localhost/local/<id>`.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[derive(Clone)]
pub struct Staged {
    pub path: PathBuf,
    pub mime: String,
}

fn registry() -> &'static Mutex<HashMap<String, Staged>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, Staged>>> = OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}

pub fn get(id: &str) -> Option<Staged> {
    registry().lock().unwrap().get(id).cloned()
}

/// Register a file and describe it for the composer.
pub fn stage(path: PathBuf) -> Result<Value, String> {
    let meta = std::fs::metadata(&path).map_err(|e| format!("Can't read {}: {e}", path.display()))?;
    if !meta.is_file() {
        return Err(format!("{} isn't a file", path.display()));
    }
    let name = path.file_name().and_then(|n| n.to_str()).ok_or("Invalid file name")?.to_string();
    let mime = mime_guess::from_path(&path).first_or_octet_stream().to_string();
    let id = uuid::Uuid::new_v4().to_string();
    registry().lock().unwrap().insert(id.clone(), Staged { path, mime: mime.clone() });
    Ok(json!({ "id": id, "name": name, "mime": mime, "size": meta.len(), "url": format!("bbmedia://localhost/local/{id}") }))
}

pub fn stage_all(paths: impl IntoIterator<Item = PathBuf>) -> Vec<Value> {
    paths
        .into_iter()
        .filter_map(|p| stage(p).map_err(|e| log::warn!("stage: {e}")).ok())
        .collect()
}

/// Pasted and dropped files are written here; emptied at startup, by which time they've been sent
/// or discarded.
fn paste_dir() -> Option<PathBuf> {
    crate::media::cache_root().map(|d| d.join("paste"))
}

pub fn clear_pastes() {
    if let Some(dir) = paste_dir() {
        let _ = std::fs::remove_dir_all(dir);
    }
}

pub fn save_paste(bytes: &[u8], file_name: &str) -> Result<Value, String> {
    let dir = paste_dir().ok_or("No cache directory")?.join(uuid::Uuid::new_v4().to_string());
    crate::media::ensure_private_dir(&dir);
    let path = dir.join(Path::new(file_name).file_name().ok_or("Bad file name")?);
    std::fs::write(&path, bytes).map_err(|e| e.to_string())?;
    stage(path)
}

/// Paths of the files in the drag that was last dropped on the window, caught from GTK (see
/// `lib.rs`); the page sees only their contents. Taken by the UI's drop handler.
fn dropped() -> &'static Mutex<Vec<PathBuf>> {
    static DROPPED: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();
    DROPPED.get_or_init(Default::default)
}

pub fn set_dropped(paths: Vec<PathBuf>) {
    *dropped().lock().unwrap() = paths;
}

pub fn take_dropped() -> Vec<Value> {
    stage_all(std::mem::take(&mut *dropped().lock().unwrap()))
}
