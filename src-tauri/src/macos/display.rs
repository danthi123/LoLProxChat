//! Display geometry: which displays exist, where they are (in points), and
//! how many pixels each point holds.

use std::sync::atomic::{AtomicU64, Ordering};

use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    CGDirectDisplayID, CGDisplayBounds, CGDisplayCopyDisplayMode, CGDisplayMode, CGError,
    CGGetActiveDisplayList, CGMainDisplayID,
};

#[derive(Clone, Copy, Debug)]
pub struct Display {
    pub id: CGDirectDisplayID,
    /// Global points, origin at the main display's top-left corner.
    pub bounds: CGRect,
    /// Pixels per point (2.0 on Retina).
    pub scale: f64,
}

/// Pixels per point of one display, from its current mode: a scaled
/// ("More Space") Retina mode reports e.g. 1710 points over 3420 pixels.
pub fn backing_scale(id: CGDirectDisplayID) -> f64 {
    let Some(mode) = CGDisplayCopyDisplayMode(id) else { return 1.0 };
    let points = CGDisplayMode::width(Some(&mode));
    let pixels = CGDisplayMode::pixel_width(Some(&mode));
    if points == 0 || pixels == 0 {
        return 1.0;
    }
    pixels as f64 / points as f64
}

fn describe(id: CGDirectDisplayID) -> Display {
    Display { id, bounds: CGDisplayBounds(id), scale: backing_scale(id) }
}

pub fn main_display() -> Display {
    describe(CGMainDisplayID())
}

pub fn active_displays() -> Vec<Display> {
    let mut ids = [0 as CGDirectDisplayID; 16];
    let mut count: u32 = 0;
    let err = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    if err != CGError::Success || count == 0 {
        return vec![main_display()];
    }
    ids[..count as usize].iter().map(|&id| describe(id)).collect()
}

fn overlap_area(a: CGRect, b: CGRect) -> f64 {
    let w = (a.origin.x + a.size.width).min(b.origin.x + b.size.width) - a.origin.x.max(b.origin.x);
    let h = (a.origin.y + a.size.height).min(b.origin.y + b.size.height) - a.origin.y.max(b.origin.y);
    if w <= 0.0 || h <= 0.0 { 0.0 } else { w * h }
}

/// The display holding most of `rect` (global points), if any holds part of it.
pub fn display_for(rect: CGRect) -> Option<Display> {
    active_displays()
        .into_iter()
        .map(|d| (overlap_area(d.bounds, rect), d))
        .filter(|(area, _)| *area > 0.0)
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .map(|(_, d)| d)
}

/// 0 = never set; otherwise the f64 bits of the factor in use.
static ACTIVE_SCALE: AtomicU64 = AtomicU64::new(0);

/// The pixels-per-point factor every physical<->points conversion uses: that
/// of the display the game window was last found on, else the main display's.
///
/// One factor for everything, rather than one per display, because Tauri also
/// converts the frontend's physical window positions with a single factor (the
/// window's own display's). With the game on the main display, or on displays
/// of equal scale, the two always agree.
pub fn active_scale() -> f64 {
    let v = f64::from_bits(ACTIVE_SCALE.load(Ordering::Relaxed));
    if v > 0.0 { v } else { main_display().scale }
}

pub fn set_active_scale(scale: f64) {
    if scale.is_finite() && scale > 0.0 {
        ACTIVE_SCALE.store(scale.to_bits(), Ordering::Relaxed);
    }
}

/// Global points -> physical pixels `(x, y, width, height)`.
pub fn to_physical(r: CGRect, scale: f64) -> (i32, i32, i32, i32) {
    (
        (r.origin.x * scale).round() as i32,
        (r.origin.y * scale).round() as i32,
        (r.size.width * scale).round() as i32,
        (r.size.height * scale).round() as i32,
    )
}

/// Physical pixels -> global points.
pub fn to_points(x: i32, y: i32, width: i32, height: i32, scale: f64) -> CGRect {
    CGRect::new(
        CGPoint::new(x as f64 / scale, y as f64 / scale),
        CGSize::new(width as f64 / scale, height as f64 / scale),
    )
}

/// Union of every display, in global points.
pub fn virtual_bounds() -> CGRect {
    let displays = active_displays();
    let mut min_x = f64::MAX;
    let mut min_y = f64::MAX;
    let mut max_x = f64::MIN;
    let mut max_y = f64::MIN;
    for d in &displays {
        min_x = min_x.min(d.bounds.origin.x);
        min_y = min_y.min(d.bounds.origin.y);
        max_x = max_x.max(d.bounds.origin.x + d.bounds.size.width);
        max_y = max_y.max(d.bounds.origin.y + d.bounds.size.height);
    }
    if displays.is_empty() {
        return main_display().bounds;
    }
    CGRect::new(CGPoint::new(min_x, min_y), CGSize::new(max_x - min_x, max_y - min_y))
}
