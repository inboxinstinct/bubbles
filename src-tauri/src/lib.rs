mod api;
#[cfg(target_os = "linux")]
mod blur;
mod commands;
#[cfg(target_os = "linux")]
mod drop;
mod media;
mod settings;
mod socket;
mod staged;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, WindowEvent,
};

pub struct AppState {
    pub client: tokio::sync::RwLock<Option<api::Client>>,
    pub socket: tokio::sync::Mutex<Option<socket::Handle>>,
    pub socket_task: tokio::sync::Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    #[cfg(target_os = "linux")]
    blur: std::sync::Mutex<std::collections::HashMap<String, blur::Blur>>,
}

fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        // Showing it again gave it a new surface, which needs its blur back
        #[cfg(target_os = "linux")]
        update_blur(&w.as_ref().window(), None);
    }
}

/// Keep KWin's blur region matching the window's current size and shape.
#[cfg(target_os = "linux")]
fn update_blur(window: &tauri::Window, size: Option<tauri::PhysicalSize<u32>>) {
    use gtk::prelude::*;
    // GTK only works on the main thread, and from any other thread each of Tauri's window getters
    // below blocks on the main thread, which could be waiting on the blur lock (a deadlock when a
    // command opened a pop-out). So always do this on the main thread.
    if !gtk::is_initialized_main_thread() {
        let window = window.clone();
        let _ = window.clone().run_on_main_thread(move || update_blur(&window, size));
        return;
    }
    let Ok(gtk_window) = window.gtk_window() else { return };
    // The resize event carries the new size; GTK's own may still be the old one at this point
    let Some(size) = size.or_else(|| window.inner_size().ok()) else { return };
    let scale = window.scale_factor().unwrap_or(1.0);
    let (w, h) = ((size.width as f64 / scale).round() as i32, (size.height as f64 / scale).round() as i32);
    let state = window.state::<AppState>();
    let mut blurs = state.blur.lock().unwrap();
    // None yet, or the window was hidden and shown again and has a new surface
    if !blurs.get(window.label()).is_some_and(|b| b.is_for(&gtk_window)) {
        blurs.remove(window.label());
        if let Some(b) = blur::Blur::attach(&gtk_window) {
            blurs.insert(window.label().to_string(), b);
        }
    }
    if let Some(b) = blurs.get(window.label()) {
        let rounded = !window.is_maximized().unwrap_or(false);
        b.set_size(w, h, rounded);
        gtk_window.queue_draw();
    }
}

/// Show a new window (main or a popped-out conversation) with its blur, and take file drops on it.
pub(crate) fn prepare_window(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    // Shown only now, so the first frame already has its blur
    window.show()?;
    #[cfg(target_os = "linux")]
    {
        update_blur(&window.as_ref().window(), None);
        // Files dragged onto the window are attached by path; see drop.rs
        let (app, label) = (window.app_handle().clone(), window.label().to_string());
        window.with_webview(move |webview| drop::connect(app, label, webview.inner()))?;
    }
    Ok(())
}

pub fn run() {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("bubbles_lib=info")).init();
    // GTK uses the program name as the Wayland app_id, which Plasma matches to a .desktop file for
    // the taskbar icon. Under the Nix wrapper that name would be `.bubbles-wrapped`. (Tauri's
    // `enableGTKAppId` would also claim a D-Bus name and clash with the single-instance plugin.)
    #[cfg(target_os = "linux")]
    gtk::glib::set_prgname(Some("app.bubbles.Bubbles"));

    staged::clear_pastes();

    tauri::Builder::default()
        // A second launch (e.g. from the app menu while hidden in the tray) brings the window back
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_main(app)))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState {
            client: Default::default(),
            socket: Default::default(),
            socket_task: Default::default(),
            #[cfg(target_os = "linux")]
            blur: Default::default(),
        })
        .register_asynchronous_uri_scheme_protocol("bbmedia", media::handle)
        .invoke_handler(tauri::generate_handler![
            commands::get_setup,
            commands::connect,
            commands::disconnect,
            commands::list_chats,
            commands::get_messages,
            commands::send_text,
            commands::send_attachment,
            commands::mark_read,
            commands::get_contacts,
            commands::notify,
            commands::pick_files,
            commands::paste_clipboard,
            commands::open_url,
            commands::open_attachment,
            commands::save_attachment,
            commands::copy_image,
            commands::open_chat_window,
        ])
        .setup(|app| {
            let open = MenuItem::with_id(app, "open", "Open Bubbles", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            TrayIconBuilder::with_id("tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Bubbles")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        show_main(tray.app_handle());
                    }
                })
                .build(app)?;

            prepare_window(&app.get_webview_window("main").unwrap())?;
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // The main window's close button hides to the tray, so messages keep arriving as
            // notifications; popped-out conversations just close
            WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                api.prevent_close();
                let _ = window.hide();
            }
            #[cfg(target_os = "linux")]
            WindowEvent::Resized(size) => update_blur(window, Some(*size)),
            #[cfg(target_os = "linux")]
            WindowEvent::ScaleFactorChanged { .. } => update_blur(window, None),
            // Cheap when nothing changed; catches a window re-shown some way other than show_main
            #[cfg(target_os = "linux")]
            WindowEvent::Focused(true) => update_blur(window, None),
            #[cfg(target_os = "linux")]
            WindowEvent::Destroyed => {
                window.state::<AppState>().blur.lock().unwrap().remove(window.label());
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running Bubbles");
}
