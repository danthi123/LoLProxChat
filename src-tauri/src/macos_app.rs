//! macOS app setup: the parts of `main.rs` that differ on a Mac.

use std::time::Duration;

use tauri::Manager;

use crate::macos;
use crate::{open_log_folder, rust_log, PANEL_HIT_RECT};

/// Platform setup, run from Tauri's `setup` on the main thread.
pub fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::TrayIconBuilder;

    // No Dock icon and no menu bar of our own: an "accessory" app. Besides
    // keeping the overlay out of the way, it is what lets its windows show
    // over a game in macOS full screen.
    app.set_activation_policy(tauri::ActivationPolicy::Accessory);

    // With no Dock icon, the menu-bar icon is how the app is quit.
    let show = MenuItem::with_id(app, "show", "Show panel", true, None::<&str>)?;
    let logs = MenuItem::with_id(app, "logs", "Open log folder", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit LoLProxChat", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &logs, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("LoLProxChat")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                if let Some(panel) = app.get_webview_window("overlay") {
                    let _ = panel.show();
                    let _ = panel.set_focus();
                }
            }
            "logs" => {
                let _ = open_log_folder(app.clone());
            }
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;

    for window in app.webview_windows().values() {
        if let Ok(ns_window) = window.ns_window() {
            unsafe { macos::overlay::float_above_games(ns_window) };
        }
    }

    // Reading the minimap is a screen capture. Without the permission macOS
    // hands back the desktop with League left out, so ask up front; a grant
    // takes effect after a restart.
    if macos::capture::screen_capture_allowed() {
        rust_log(app.handle(), "macos: Screen Recording permission: allowed");
    } else {
        macos::capture::request_screen_capture();
        rust_log(
            app.handle(),
            "macos: Screen Recording permission missing — asked for it; allow LoLProxChat in \
             System Settings -> Privacy & Security -> Screen Recording, then restart the app",
        );
    }
    Ok(())
}

/// The panel's click-through, as on Windows: it takes clicks only while the
/// cursor is over its hit-rect, and lets them through to the game elsewhere.
/// Positions come from Tauri, so cursor and window share one coordinate space.
pub fn spawn_click_through_loop(app: tauri::AppHandle, window: tauri::WebviewWindow) {
    tauri::async_runtime::spawn(async move {
        let mut last_ignore = true;
        loop {
            // Never flip mid-drag or mid-click (see the Windows loop).
            if macos::overlay::left_mouse_down() {
                tokio::time::sleep(Duration::from_millis(33)).await;
                continue;
            }
            if let (Ok(cursor), Ok(origin)) = (app.cursor_position(), window.outer_position()) {
                let (pw, ph) = *PANEL_HIT_RECT.lock().unwrap();
                let over_panel = cursor.x >= origin.x as f64
                    && cursor.x < (origin.x + pw) as f64
                    && cursor.y >= origin.y as f64
                    && cursor.y < (origin.y + ph) as f64;
                let should_ignore = !over_panel;
                if should_ignore != last_ignore {
                    let _ = window.set_ignore_cursor_events(should_ignore);
                    last_ignore = should_ignore;
                }
            }
            tokio::time::sleep(Duration::from_millis(33)).await;
        }
    });
}
