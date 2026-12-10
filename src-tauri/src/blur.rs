//! Frosted-glass background on KDE Plasma (Wayland).
//!
//! A transparent window only shows what's behind it; the blur comes from KWin, which applies it
//! to surfaces that ask through the `org_kde_kwin_blur` protocol. GTK doesn't speak it, so we
//! borrow GTK's own Wayland connection and surface and make the request ourselves. The window has
//! rounded corners drawn in CSS, so the blur region is a rounded rectangle too, or the corners
//! would show a blurred square behind them.

use gtk::prelude::*;
use wayland_backend::client::{Backend, ObjectId};
use wayland_client::{
    globals::{registry_queue_init, GlobalListContents},
    protocol::{wl_compositor::WlCompositor, wl_region::WlRegion, wl_registry, wl_surface::WlSurface},
    Connection, Dispatch, Proxy, QueueHandle,
};
use wayland_protocols_plasma::blur::client::{
    org_kde_kwin_blur::OrgKdeKwinBlur, org_kde_kwin_blur_manager::OrgKdeKwinBlurManager,
};

/// Corner radius of the window in logical pixels; must match `--window-radius` in styles.css.
pub const CORNER_RADIUS: i32 = 12;

pub struct Blur {
    conn: Connection,
    compositor: WlCompositor,
    blur: OrgKdeKwinBlur,
    _surface: WlSurface,
    /// The GTK surface this blur belongs to. GTK destroys a window's surface when it's hidden (to
    /// the tray) and makes a new one when it's shown, which loses the blur.
    surface_ptr: usize,
    _queue: wayland_client::EventQueue<State>,
}

struct State;

impl Dispatch<wl_registry::WlRegistry, GlobalListContents> for State {
    fn event(_: &mut Self, _: &wl_registry::WlRegistry, _: wl_registry::Event, _: &GlobalListContents, _: &Connection, _: &QueueHandle<Self>) {}
}

macro_rules! no_events {
    ($($t:ty),*) => {$(
        impl Dispatch<$t, ()> for State {
            fn event(_: &mut Self, _: &$t, _: <$t as Proxy>::Event, _: &(), _: &Connection, _: &QueueHandle<Self>) {}
        }
    )*};
}
no_events!(WlCompositor, WlRegion, OrgKdeKwinBlurManager, OrgKdeKwinBlur);

impl Blur {
    /// Ask KWin to blur behind `window`. Returns `None` (plain transparency) when not on Wayland
    /// or when the compositor doesn't offer the blur protocol.
    pub fn attach(window: &gtk::ApplicationWindow) -> Option<Self> {
        let gdk_window = window.window()?;
        let display = gdk_window.display();
        // SAFETY: both pointers come from live GDK Wayland objects owned by GTK for the lifetime
        // of the window; wayland-rs treats a foreign display as borrowed and never closes it.
        unsafe {
            let gdk_display = display.as_ptr() as *mut gdk_wayland_sys::GdkWaylandDisplay;
            let wl_display = gdk_wayland_sys::gdk_wayland_display_get_wl_display(gdk_display);
            if wl_display.is_null() {
                return None;
            }
            let backend = Backend::from_foreign_display(wl_display.cast());
            let conn = Connection::from_backend(backend);

            let gdk_win = gdk_window.as_ptr() as *mut gdk_wayland_sys::GdkWaylandWindow;
            let wl_surface = gdk_wayland_sys::gdk_wayland_window_get_wl_surface(gdk_win);
            if wl_surface.is_null() {
                return None;
            }
            let surface_ptr = wl_surface as usize;
            let id = ObjectId::from_ptr(WlSurface::interface(), wl_surface.cast()).ok()?;
            let surface = WlSurface::from_id(&conn, id).ok()?;

            let (globals, queue) = registry_queue_init::<State>(&conn).ok()?;
            let qh = queue.handle();
            let manager: OrgKdeKwinBlurManager = globals.bind(&qh, 1..=1, ()).ok()?;
            let compositor: WlCompositor = globals.bind(&qh, 1..=4, ()).ok()?;
            let blur = manager.create(&surface, &qh, ());

            Some(Self { conn, compositor, blur, _surface: surface, surface_ptr, _queue: queue })
        }
    }

    /// Whether `window` still has the surface this blur was made for.
    pub fn is_for(&self, window: &gtk::ApplicationWindow) -> bool {
        window.window().is_some_and(|w| {
            // SAFETY: as in `attach`; only the pointer value is compared
            let ptr = unsafe { gdk_wayland_sys::gdk_wayland_window_get_wl_surface(w.as_ptr() as *mut gdk_wayland_sys::GdkWaylandWindow) };
            ptr as usize == self.surface_ptr
        })
    }

    /// Set the blurred area to the window's rounded rectangle (`width`×`height` logical pixels).
    /// Square corners when maximized, so the blur reaches the screen edges.
    pub fn set_size(&self, width: i32, height: i32, rounded: bool) {
        let qh = self._queue.handle();
        let region = self.compositor.create_region(&qh, ());
        let r = if rounded { CORNER_RADIUS.min(width / 2).min(height / 2) } else { 0 };
        // Middle band at full width, then one row per pixel of the corner arcs (top and bottom),
        // inset by how far the circle curves in at that row.
        region.add(0, r, width, height - 2 * r);
        for y in 0..r {
            let dy = (r - y) as f64 - 0.5;
            let inset = r - ((r as f64).powi(2) - dy * dy).max(0.0).sqrt().round() as i32;
            region.add(inset, y, width - 2 * inset, 1);
            region.add(inset, height - 1 - y, width - 2 * inset, 1);
        }
        self.blur.set_region(Some(&region));
        self.blur.commit();
        region.destroy();
        let _ = self.conn.flush();
        // Blur state is double-buffered and applies on the surface's next commit. The caller
        // queues a GTK redraw for that; committing here ourselves could race GTK's buffers.
    }
}
