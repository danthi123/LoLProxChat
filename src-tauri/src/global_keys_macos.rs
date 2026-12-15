//! Push-to-talk and the mute hotkey on macOS: the same commands and the same
//! `global_shortcut` event as `global_keys.rs`, built on the Quartz event tap
//! in `macos/keys.rs` instead of WH_KEYBOARD_LL.
//!
//! The tap needs the Input Monitoring permission, so it is only started once
//! something needs it (push-to-talk selected, or a mute key bound): a player
//! on the default open mic is never asked for it.
//!
//! No Caps Lock cancelling here: on a Mac Caps Lock only reports its lock
//! state, so bound as push-to-talk it works press-on / press-off, and it is
//! not the default bind (the key left of 1 is).

use crate::key_decision::{self, Decision, Edge, Emit};
use crate::macos::keys::{self, KeyEdge, VK_OEM_3};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::OnceLock;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::mpsc;

static PTT_VK: AtomicU32 = AtomicU32::new(VK_OEM_3);
static PTT_ACTIVE: AtomicBool = AtomicBool::new(false);
static TOGGLE_VK: AtomicU32 = AtomicU32::new(0);
static TAP_STARTED: AtomicBool = AtomicBool::new(false);
static EVENT_TX: OnceLock<mpsc::UnboundedSender<&'static str>> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();

fn on_key(vk: u32, edge: KeyEdge) {
    let edge = match edge {
        KeyEdge::Down => Edge::Down,
        KeyEdge::Up => Edge::Up,
    };
    let ptt = if PTT_ACTIVE.load(Ordering::Relaxed) { PTT_VK.load(Ordering::Relaxed) } else { 0 };
    let Decision { emit, .. } =
        key_decision::decide(vk, edge, ptt, TOGGLE_VK.load(Ordering::Relaxed), false, false);
    let payload = match emit {
        Emit::PttDown => "pttDown",
        Emit::PttUp => "pttUp",
        Emit::ToggleMute => "toggleMute",
        Emit::None => return,
    };
    if let Some(tx) = EVENT_TX.get() {
        let _ = tx.send(payload);
    }
}

/// Wire up event emission to the JS side. Called once during Tauri `setup`;
/// the tap itself starts later, on first need (see the module docs).
pub fn setup_hook(app: AppHandle) {
    let (tx, mut rx) = mpsc::unbounded_channel::<&'static str>();
    let _ = EVENT_TX.set(tx);
    let _ = APP.set(app.clone());
    tauri::async_runtime::spawn(async move {
        while let Some(payload) = rx.recv().await {
            let _ = app.emit("global_shortcut", payload);
        }
    });
}

/// Start the event tap if a key needs watching and it is not running yet.
fn ensure_tap() {
    let needed = PTT_ACTIVE.load(Ordering::Relaxed) || TOGGLE_VK.load(Ordering::Relaxed) != 0;
    if !needed || TAP_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    let Some(app) = APP.get().cloned() else {
        TAP_STARTED.store(false, Ordering::SeqCst);
        return;
    };
    std::thread::spawn(move || {
        if !keys::input_monitoring_allowed() {
            keys::request_input_monitoring();
            crate::rust_log(
                &app,
                "global_keys: asked for Input Monitoring (System Settings -> Privacy & Security); \
                 push-to-talk and the mute key work once it is allowed",
            );
        }
        let mut reported = false;
        loop {
            // Returns only on failure; on success it runs for the process lifetime.
            if let Err(e) = keys::run_tap(Box::new(on_key)) {
                if !reported {
                    crate::rust_log(&app, format!("global_keys: event tap not running: {e}; retrying every 5 s"));
                    reported = true;
                }
            }
            std::thread::sleep(Duration::from_secs(5));
        }
    });
    crate::rust_log(APP.get().unwrap(), "global_keys: starting the key event tap");
}

#[tauri::command]
pub fn set_ptt_key(app: tauri::AppHandle, vk: u32) {
    PTT_VK.store(vk, Ordering::Relaxed);
    crate::rust_log(&app, format!("global_keys: PTT rebound to VK 0x{vk:02X}"));
}

#[tauri::command]
pub fn set_ptt_active(app: tauri::AppHandle, active: bool) {
    let was = PTT_ACTIVE.swap(active, Ordering::Relaxed);
    if was != active {
        crate::rust_log(&app, format!("global_keys: push-to-talk {}", if active { "on" } else { "off" }));
    }
    ensure_tap();
}

/// The key left of 1, as on Windows.
#[tauri::command]
pub fn default_ptt_key() -> u32 {
    VK_OEM_3
}

/// The frontend's own key labels are used on macOS.
#[tauri::command]
pub fn key_name(_vk: u32) -> Option<String> {
    None
}

#[tauri::command]
pub fn set_toggle_key(app: tauri::AppHandle, vk: u32) {
    TOGGLE_VK.store(vk, Ordering::Relaxed);
    crate::rust_log(&app, format!("global_keys: toggle-mute rebound to VK 0x{vk:02X}"));
    ensure_tap();
}
