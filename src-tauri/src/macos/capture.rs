//! Minimap capture on macOS: the counterpart of the Win32 BitBlt in
//! `capture.rs`, producing the same top-down BGRA pixels.
//!
//! Two ways to read the screen, tried in this order and remembered once one
//! works:
//!
//! 1. `CGDisplayCreateImageForRect` — synchronous and cheap, which matters at
//!    30 captures a second. Apple has deprecated it in favour of
//!    ScreenCaptureKit and may stop serving it on a future macOS.
//! 2. `SCScreenshotManager captureImageInRect:` (ScreenCaptureKit, macOS 15.2+)
//!    — the supported replacement, asynchronous, so a capture waits on its
//!    completion handler.
//!
//! Both need the Screen Recording permission. Without it macOS does not fail
//! the call: it returns the desktop with every other app's windows left out,
//! which to the tracker looks like a minimap with no icons on it.

use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use objc2::runtime::AnyClass;
use objc2::{msg_send, sel};
use objc2_core_foundation::{CFRetained, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    CGBitmapContextCreate, CGColorSpace, CGColorSpaceModel, CGContext, CGImage, CGImageAlphaInfo,
    CGImageByteOrderInfo, CGInterpolationQuality, CGPreflightScreenCaptureAccess,
    CGRequestScreenCaptureAccess,
};
use objc2_foundation::NSError;
use objc2_screen_capture_kit::SCScreenshotManager;

use super::display;

const METHOD_UNKNOWN: u8 = 0;
const METHOD_CG: u8 = 1;
const METHOD_SCK: u8 = 2;

/// The method that last worked, tried first next time.
static PREFERRED: AtomicU8 = AtomicU8::new(METHOD_UNKNOWN);

/// What one capture did, for the log (which only records changes).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureNote {
    pub method: &'static str,
    /// Size of the image the OS returned, before it is fitted to the
    /// requested pixel size. Equal to it when the points->pixels mapping is
    /// right; a mismatch here is the first thing to look at in a bug report.
    pub image_width: usize,
    pub image_height: usize,
}

pub fn screen_capture_allowed() -> bool {
    CGPreflightScreenCaptureAccess()
}

/// Shows the system prompt (or adds the app, unticked, to System Settings ->
/// Privacy & Security -> Screen Recording). macOS applies a grant only after
/// the app is restarted.
pub fn request_screen_capture() -> bool {
    CGRequestScreenCaptureAccess()
}

/// Capture `width` x `height` physical pixels at (`x`, `y`) into `dst`
/// (exactly width * height * 4 bytes) as top-down BGRA.
pub fn capture_bgra(x: i32, y: i32, width: i32, height: i32, dst: &mut [u8]) -> Result<CaptureNote, String> {
    let (w, h) = (width as usize, height as usize);
    if width <= 0 || height <= 0 || dst.len() != w * h * 4 {
        return Err("invalid capture size".into());
    }
    let rect = display::to_points(x, y, width, height, display::active_scale());

    let order = match PREFERRED.load(Ordering::Relaxed) {
        METHOD_SCK => [METHOD_SCK, METHOD_CG],
        _ => [METHOD_CG, METHOD_SCK],
    };
    let mut errors = Vec::new();
    for method in order {
        let image = match method {
            METHOD_CG => via_core_graphics(rect),
            _ => via_screencapturekit(rect),
        };
        match image {
            Ok(image) => {
                draw_bgra(&image, w, h, dst)?;
                PREFERRED.store(method, Ordering::Relaxed);
                return Ok(CaptureNote {
                    method: if method == METHOD_CG { "CGDisplayCreateImageForRect" } else { "ScreenCaptureKit" },
                    image_width: CGImage::width(Some(&image)),
                    image_height: CGImage::height(Some(&image)),
                });
            }
            Err(e) => errors.push(e),
        }
    }
    Err(errors.join("; "))
}

#[allow(deprecated)]
fn via_core_graphics(rect: CGRect) -> Result<CFRetained<CGImage>, String> {
    let d = display::display_for(rect).ok_or("capture rect is on no display")?;
    // Display-local points: CGDisplayCreateImageForRect takes the rect relative
    // to that display's origin and returns it at the display's pixel density.
    let local = CGRect::new(
        CGPoint::new(rect.origin.x - d.bounds.origin.x, rect.origin.y - d.bounds.origin.y),
        rect.size,
    );
    objc2_core_graphics::CGDisplayCreateImageForRect(d.id, local)
        .ok_or_else(|| "CGDisplayCreateImageForRect returned nothing".to_string())
}

fn via_screencapturekit(rect: CGRect) -> Result<CFRetained<CGImage>, String> {
    let class = AnyClass::get(c"SCScreenshotManager").ok_or("ScreenCaptureKit unavailable")?;
    let available: bool = unsafe { msg_send![class, respondsToSelector: sel!(captureImageInRect:completionHandler:)] };
    if !available {
        return Err("captureImageInRect needs macOS 15.2".into());
    }

    let (tx, rx) = mpsc::channel::<Result<CFRetained<CGImage>, String>>();
    let handler = RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
        let result = match NonNull::new(image) {
            // The handler only borrows the image; keep it past the call.
            Some(image) => Ok(unsafe { CFRetained::retain(image) }),
            None => Err(if error.is_null() {
                "ScreenCaptureKit returned no image".to_string()
            } else {
                format!("ScreenCaptureKit: {}", unsafe { &*error }.localizedDescription())
            }),
        };
        let _ = tx.send(result);
    });
    unsafe { SCScreenshotManager::captureImageInRect_completionHandler(rect, Some(&handler)) };
    rx.recv_timeout(Duration::from_millis(1000))
        .map_err(|_| "ScreenCaptureKit timed out".to_string())?
}

/// Draw `image` into `dst` as `w` x `h` top-down BGRA (scaled if the OS handed
/// back another size). Drawn in the image's own color space when it is RGB, so
/// the pixel values are the display's, as GDI's are on Windows, rather than
/// colour-converted ones.
fn draw_bgra(image: &CGImage, w: usize, h: usize, dst: &mut [u8]) -> Result<(), String> {
    let space = CGImage::color_space(Some(image))
        .filter(|cs| CGColorSpace::model(Some(cs)) == CGColorSpaceModel::RGB)
        .or_else(CGColorSpace::new_device_rgb)
        .ok_or("no RGB color space")?;
    // 32-bit little-endian with the alpha byte skipped = B, G, R, X in memory.
    let info = CGImageAlphaInfo::NoneSkipFirst.0 | CGImageByteOrderInfo::Order32Little.0;
    let ctx = unsafe {
        CGBitmapContextCreate(dst.as_mut_ptr() as *mut c_void, w, h, 8, w * 4, Some(&space), info)
    }
    .ok_or("CGBitmapContextCreate failed")?;
    CGContext::set_interpolation_quality(Some(&ctx), CGInterpolationQuality::None);
    CGContext::draw_image(
        Some(&ctx),
        CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w as f64, h as f64)),
        Some(image),
    );
    Ok(())
}
