//! Keeping the app's windows above the game on macOS.
//!
//! Tauri's `alwaysOnTop` gives a window the floating level, which is above a
//! windowed or borderless game but not above one in macOS full screen, which
//! runs in a Space of its own. These windows are put on a higher level and
//! allowed into every Space, full-screen ones included. That only works for an
//! app with no Dock icon (an "accessory" app), which `main.rs` sets up.

use std::ffi::c_void;

use objc2::msg_send;
use objc2::runtime::AnyObject;
use objc2_core_graphics::{CGEventSource, CGEventSourceStateID, CGMouseButton};

/// `NSPopUpMenuWindowLevel`: above the menu bar and the Dock, below the screen
/// saver and system alerts.
const OVERLAY_LEVEL: isize = 101;

// NSWindowCollectionBehavior bits.
const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
const STATIONARY: usize = 1 << 4;
const IGNORES_CYCLE: usize = 1 << 6;
const FULL_SCREEN_AUXILIARY: usize = 1 << 8;

/// Put an `NSWindow` above the game in every Space. Must run on the main
/// thread (Tauri's `setup` does).
///
/// # Safety
/// `ns_window` must be a live `NSWindow` pointer (Tauri's `ns_window()`).
pub unsafe fn float_above_games(ns_window: *mut c_void) {
    let Some(window) = (unsafe { (ns_window as *mut AnyObject).as_ref() }) else { return };
    unsafe {
        let _: () = msg_send![window, setLevel: OVERLAY_LEVEL];
        let behavior = CAN_JOIN_ALL_SPACES | STATIONARY | IGNORES_CYCLE | FULL_SCREEN_AUXILIARY;
        let _: () = msg_send![window, setCollectionBehavior: behavior];
        // An accessory app's windows hide when it loses focus unless told not to.
        let _: () = msg_send![window, setHidesOnDeactivate: false];
    }
}

/// Whether the left mouse button is down right now, wherever the cursor is.
/// Core Graphics rather than AppKit, so it is safe off the main thread.
pub fn left_mouse_down() -> bool {
    CGEventSource::button_state(CGEventSourceStateID::CombinedSessionState, CGMouseButton::Left)
}
