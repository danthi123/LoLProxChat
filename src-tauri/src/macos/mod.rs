//! macOS port of the native layer.
//!
//! Everything here talks to the OS through objc2's bindings (Core Graphics,
//! Core Foundation, ScreenCaptureKit) and deliberately knows nothing about
//! Tauri: the Tauri-facing glue lives next to the Windows code it replaces
//! (`capture.rs`, `game_window.rs`, `global_keys_macos.rs`, `main.rs`), so the
//! command names and payloads the frontend sees are identical on both systems.
//!
//! Coordinates. Every rect the frontend handles is in *physical* pixels, the
//! space the Windows build reads straight from Win32 and the one Tauri's
//! `PhysicalPosition` uses. macOS works in points (a Retina display has two
//! pixels per point each way), with the origin at the top-left of the main
//! display. `display::active_scale` is the one factor used to go between the
//! two, so a rect the frontend derived from the game window maps back to the
//! same points when it comes back as capture bounds.

pub mod capture;
pub mod display;
pub mod keys;
pub mod overlay;
pub mod window;
