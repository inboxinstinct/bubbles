//! Where the server is, and how we prove we're allowed to use it.
//!
//! The URL lives in a plain config file. The password goes in the desktop keyring (KWallet,
//! through the Secret Service API), never on disk and never handed to the web UI.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

const KEYRING_SERVICE: &str = "app.bubbles.Bubbles";
const KEYRING_USER: &str = "bluebubbles-server";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Config {
    /// e.g. `http://100.x.y.z:1234`
    pub server_url: String,
}

fn config_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
    Some(base.join("bubbles").join("config.json"))
}

pub fn load_config() -> Option<Config> {
    let text = std::fs::read_to_string(config_path()?).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn save_config(config: &Config) -> Result<(), String> {
    let path = config_path().ok_or("no config directory")?;
    std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let text = serde_json::to_string_pretty(config).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

fn entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(|e| e.to_string())
}

// keyring runs its own small async runtime for D-Bus; calling it from inside tokio would nest
// runtimes, so these always run on a blocking thread.
pub async fn load_password() -> Option<String> {
    tokio::task::spawn_blocking(|| entry().ok()?.get_password().ok())
        .await
        .ok()
        .flatten()
}

pub async fn save_password(password: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || entry()?.set_password(&password).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

pub async fn forget_password() {
    let _ = tokio::task::spawn_blocking(|| entry().map(|e| e.delete_credential())).await;
}
