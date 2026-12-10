//! Files dragged onto the window, handled on the GTK widget itself so they're attached by path,
//! exactly like picked files.
//!
//! Neither Tauri's drop handler (wry) nor the page's own drop event reliably saw drops from
//! Dolphin with current WebKitGTK, so file drags never reach WebKit: we accept them, ask for the
//! `text/uri-list` on drop, stage those paths and tell the UI. Tauri's handler is off in
//! tauri.conf.json. Other drags (text, links) still go to WebKit as usual.

use gtk::prelude::*;
use serde_json::json;
use std::{cell::Cell, rc::Rc};
use tauri::{AppHandle, Emitter};

/// `label` is the window, so only its UI gets the dropped files.
pub fn connect(app: AppHandle, label: String, webview: webkit2gtk::WebView) {
    let uri_list = gtk::gdk::Atom::intern("text/uri-list");
    let has_files = move |ctx: &gtk::gdk::DragContext| ctx.list_targets().contains(&uri_list);
    let over = Rc::new(Cell::new(false)); // the drag is over the window (UI shows "Drop to attach")
    let awaiting = Rc::new(Cell::new(false)); // dropped; waiting for its file list

    // Returning true from these keeps WebKit out of file drags entirely
    {
        let (app, label, over) = (app.clone(), label.clone(), over.clone());
        webview.connect_drag_motion(move |_, ctx, _, _, time| {
            if !has_files(ctx) {
                return false;
            }
            ctx.drag_status(gtk::gdk::DragAction::COPY, time);
            if !over.replace(true) {
                let _ = app.emit_to(label.as_str(), "drop", json!({ "over": true }));
            }
            true
        });
    }
    {
        let (app, label, over) = (app.clone(), label.clone(), over.clone());
        // GTK sends this before drag-drop too, so it always clears the overlay
        webview.connect_drag_leave(move |_, _, _| {
            if over.replace(false) {
                let _ = app.emit_to(label.as_str(), "drop", json!({ "over": false }));
            }
        });
    }
    {
        let awaiting = awaiting.clone();
        webview.connect_drag_drop(move |widget, ctx, _, _, time| {
            if !has_files(ctx) {
                return false;
            }
            awaiting.set(true);
            widget.drag_get_data(ctx, &uri_list, time);
            true
        });
    }
    webview.connect_drag_data_received(move |widget, ctx, _, _, data, _, time| {
        if !awaiting.replace(false) {
            return; // data WebKit asked for, for some other drag
        }
        widget.stop_signal_emission_by_name("drag-data-received");
        let paths: Vec<_> = data
            .uris()
            .iter()
            .filter_map(|u| url::Url::parse(u).ok())
            .filter(|u| u.scheme() == "file")
            .filter_map(|u| u.to_file_path().ok())
            .collect();
        log::info!("dropped {} file(s)", paths.len());
        ctx.drag_finish(!paths.is_empty(), false, time);
        let _ = app.emit_to(label.as_str(), "drop", json!({ "over": false, "files": crate::staged::stage_all(paths) }));
    });
}
