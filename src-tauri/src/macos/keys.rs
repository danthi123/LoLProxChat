//! Global key watching on macOS: the counterpart of the WH_KEYBOARD_LL hook.
//!
//! A listen-only Quartz event tap sees every key press in the login session,
//! whichever app is in front, the same technique Discord and OBS use on a Mac.
//! It needs the Input Monitoring permission (System Settings -> Privacy &
//! Security -> Input Monitoring); without it the tap cannot be created.
//! Listen-only means it can never swallow or alter a key: League still gets
//! every press.
//!
//! The frontend stores and sends Win32 virtual-key codes (`core/keymap.ts`),
//! so key codes are translated to those here and nothing above this module
//! changes.

use std::ffi::c_void;
use std::ptr::{null_mut, NonNull};
use std::sync::atomic::{AtomicPtr, Ordering};
use std::sync::OnceLock;

use objc2_core_foundation::{kCFRunLoopCommonModes, CFMachPort, CFRetained, CFRunLoop};
use objc2_core_graphics::{
    CGEvent, CGEventField, CGEventFlags, CGEventMask, CGEventTapLocation, CGEventTapOptions,
    CGEventTapPlacement, CGEventTapProxy, CGEventType, CGPreflightListenEventAccess,
    CGRequestListenEventAccess,
};

/// Win32 VK codes the frontend can bind (see `core/keymap.ts`).
pub const VK_CAPITAL: u32 = 0x14;
pub const VK_OEM_3: u32 = 0xC0;

/// macOS virtual key code (`kVK_*`, which name *physical* key positions)
/// -> the Win32 VK the frontend uses for the same key. Covers exactly the keys
/// `core/keymap.ts` allows as binds.
pub fn mac_keycode_to_vk(code: u16) -> Option<u32> {
    let vk = match code {
        // Letters (kVK_ANSI_*).
        0x00 => 0x41, // A
        0x0B => 0x42, // B
        0x08 => 0x43, // C
        0x02 => 0x44, // D
        0x0E => 0x45, // E
        0x03 => 0x46, // F
        0x05 => 0x47, // G
        0x04 => 0x48, // H
        0x22 => 0x49, // I
        0x26 => 0x4A, // J
        0x28 => 0x4B, // K
        0x25 => 0x4C, // L
        0x2E => 0x4D, // M
        0x2D => 0x4E, // N
        0x1F => 0x4F, // O
        0x23 => 0x50, // P
        0x0C => 0x51, // Q
        0x0F => 0x52, // R
        0x01 => 0x53, // S
        0x11 => 0x54, // T
        0x20 => 0x55, // U
        0x09 => 0x56, // V
        0x0D => 0x57, // W
        0x07 => 0x58, // X
        0x10 => 0x59, // Y
        0x06 => 0x5A, // Z
        // Digits row.
        0x1D => 0x30, // 0
        0x12 => 0x31, // 1
        0x13 => 0x32, // 2
        0x14 => 0x33, // 3
        0x15 => 0x34, // 4
        0x17 => 0x35, // 5
        0x16 => 0x36, // 6
        0x1A => 0x37, // 7
        0x1C => 0x38, // 8
        0x19 => 0x39, // 9
        // Function keys.
        0x7A => 0x70, // F1
        0x78 => 0x71, // F2
        0x63 => 0x72, // F3
        0x76 => 0x73, // F4
        0x60 => 0x74, // F5
        0x61 => 0x75, // F6
        0x62 => 0x76, // F7
        0x64 => 0x77, // F8
        0x65 => 0x78, // F9
        0x6D => 0x79, // F10
        0x67 => 0x7A, // F11
        0x6F => 0x7B, // F12
        // Navigation block. The Mac "Help" key sits where Insert is on a PC
        // keyboard, and browsers report it as "Insert".
        0x72 => 0x2D, // Help -> Insert
        0x75 => 0x2E, // Forward Delete -> Delete
        0x73 => 0x24, // Home
        0x77 => 0x23, // End
        0x74 => 0x21, // Page Up
        0x79 => 0x22, // Page Down
        0x31 => 0x20, // Space
        0x39 => VK_CAPITAL,
        // The key left of 1. ANSI keyboards report it as Grave; ISO ones as
        // Section, and browsers disagree about which `code` that is, so both
        // count as the "`" bind (the default push-to-talk key).
        0x32 => VK_OEM_3,
        0x0A => VK_OEM_3,
        0x2A => 0xDC, // Backslash
        _ => return None,
    };
    Some(vk)
}

/// What a tap event means for one key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyEdge {
    Down,
    Up,
}

type Handler = Box<dyn Fn(u32, KeyEdge) + Send + Sync>;
static HANDLER: OnceLock<Handler> = OnceLock::new();
/// The tap, so the callback can re-enable it after macOS disables it.
static TAP: AtomicPtr<CFMachPort> = AtomicPtr::new(null_mut());

const KVK_CAPS_LOCK: u16 = 0x39;

/// The event-tap callback. Runs on the tap thread; does a table lookup and
/// hands off, nothing more.
unsafe extern "C-unwind" fn tap_callback(
    _proxy: CGEventTapProxy,
    event_type: CGEventType,
    event: NonNull<CGEvent>,
    _user_info: *mut c_void,
) -> *mut CGEvent {
    // macOS turns a tap off when a callback is slow or on some user input;
    // turn it straight back on.
    if event_type == CGEventType::TapDisabledByTimeout || event_type == CGEventType::TapDisabledByUserInput {
        let tap = TAP.load(Ordering::Acquire);
        if !tap.is_null() {
            CGEvent::tap_enable(unsafe { &*tap }, true);
        }
        return event.as_ptr();
    }

    let ev = unsafe { event.as_ref() };
    let code = CGEvent::integer_value_field(Some(ev), CGEventField::KeyboardEventKeycode) as u16;
    let edge = if event_type == CGEventType::KeyDown {
        // Typematic repeats carry no new information for a held key.
        if CGEvent::integer_value_field(Some(ev), CGEventField::KeyboardEventAutorepeat) != 0 {
            return event.as_ptr();
        }
        Some(KeyEdge::Down)
    } else if event_type == CGEventType::KeyUp {
        Some(KeyEdge::Up)
    } else if event_type == CGEventType::FlagsChanged && code == KVK_CAPS_LOCK {
        // Caps Lock reports no key-up, only its lock state flipping on each
        // press, so as a push-to-talk key it works as press-on / press-off.
        let locked = CGEvent::flags(Some(ev)).contains(CGEventFlags::MaskAlphaShift);
        Some(if locked { KeyEdge::Down } else { KeyEdge::Up })
    } else {
        None
    };

    if let (Some(edge), Some(vk), Some(handler)) = (edge, mac_keycode_to_vk(code), HANDLER.get()) {
        handler(vk, edge);
    }
    event.as_ptr()
}

pub fn input_monitoring_allowed() -> bool {
    CGPreflightListenEventAccess()
}

/// Shows the system prompt, or adds the app (unticked) to Input Monitoring.
pub fn request_input_monitoring() -> bool {
    CGRequestListenEventAccess()
}

/// Create the tap and run its run loop on the calling thread. Returns only on
/// failure (normally: the Input Monitoring permission is missing), so the
/// caller can retry later. `handler` is installed on the first call only.
pub fn run_tap(handler: Handler) -> Result<(), String> {
    let _ = HANDLER.set(handler);

    let mask: CGEventMask = (1 << CGEventType::KeyDown.0)
        | (1 << CGEventType::KeyUp.0)
        | (1 << CGEventType::FlagsChanged.0);
    let tap = unsafe {
        CGEvent::tap_create(
            CGEventTapLocation::SessionEventTap,
            CGEventTapPlacement::HeadInsertEventTap,
            CGEventTapOptions::ListenOnly,
            mask,
            Some(tap_callback),
            null_mut(),
        )
    }
    .ok_or("CGEventTapCreate failed (Input Monitoring permission missing?)")?;

    let source = CFMachPort::new_run_loop_source(None, Some(&tap), 0)
        .ok_or("CFMachPortCreateRunLoopSource failed")?;
    let run_loop = CFRunLoop::current().ok_or("no run loop on this thread")?;
    run_loop.add_source(Some(&source), unsafe { kCFRunLoopCommonModes });

    // The tap lives as long as this thread's run loop, i.e. the process.
    TAP.store(CFRetained::as_ptr(&tap).as_ptr(), Ordering::Release);
    CGEvent::tap_enable(&tap, true);
    CFRunLoop::run();

    TAP.store(null_mut(), Ordering::Release);
    Err("event tap run loop exited".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn letters_digits_and_function_keys_map_to_win32() {
        assert_eq!(mac_keycode_to_vk(0x00), Some(0x41)); // A
        assert_eq!(mac_keycode_to_vk(0x06), Some(0x5A)); // Z
        assert_eq!(mac_keycode_to_vk(0x1D), Some(0x30)); // 0
        assert_eq!(mac_keycode_to_vk(0x64), Some(0x77)); // F8
        assert_eq!(mac_keycode_to_vk(0x31), Some(0x20)); // Space
    }

    #[test]
    fn the_key_left_of_1_is_the_default_bind_on_both_keyboard_kinds() {
        assert_eq!(mac_keycode_to_vk(0x32), Some(VK_OEM_3));
        assert_eq!(mac_keycode_to_vk(0x0A), Some(VK_OEM_3));
    }

    #[test]
    fn every_letter_maps_to_a_distinct_vk() {
        let mut seen = std::collections::HashSet::new();
        for code in 0u16..0x80 {
            if let Some(vk) = mac_keycode_to_vk(code) {
                if (0x41..=0x5A).contains(&vk) {
                    assert!(seen.insert(vk), "VK {vk:#x} mapped twice");
                }
            }
        }
        assert_eq!(seen.len(), 26);
    }

    #[test]
    fn unbindable_keys_are_ignored() {
        assert_eq!(mac_keycode_to_vk(0x35), None); // Escape
        assert_eq!(mac_keycode_to_vk(0x38), None); // Shift
        assert_eq!(mac_keycode_to_vk(0x30), None); // Tab
    }
}
