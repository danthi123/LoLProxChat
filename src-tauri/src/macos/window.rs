//! Finds the League *game* window on macOS.
//!
//! Windows identifies it by its window class (`RiotWindowClass`). macOS has no
//! classes, so the window is identified by the executable that owns it: the
//! game is `.../League of Legends.app/Contents/LoL/Game/LeagueofLegends.app`,
//! while the client (lobby, champion select) runs as `LeagueClient*` from
//! elsewhere in the same bundle and must never match.
//!
//! Like the Windows lookup this only asks the window server for the on-screen
//! window list: no memory read, no injection, and nothing leaves the machine.

use std::ffi::c_void;

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use objc2_core_foundation::{CFDictionary, CFNumber, CFString, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    kCGNullWindowID, kCGWindowAlpha, kCGWindowBounds, kCGWindowLayer, kCGWindowName,
    kCGWindowOwnerName, kCGWindowOwnerPID, CGRectMakeWithDictionaryRepresentation,
    CGWindowListCopyWindowInfo, CGWindowListOption,
};

/// One on-screen window, as the window server describes it.
#[derive(Clone, Debug)]
pub struct WindowInfo {
    pub pid: i32,
    pub layer: i64,
    pub alpha: f64,
    /// Global points, top-left origin. The whole frame: in windowed mode this
    /// includes the title bar, which is why Borderless is the supported mode.
    pub bounds: CGRect,
    pub owner: Option<String>,
    /// Needs the Screen Recording permission; None without it.
    pub title: Option<String>,
}

#[derive(Clone, Debug)]
pub struct GameWindow {
    pub window: WindowInfo,
    /// Executable file name, for the log.
    pub process: Option<String>,
}

unsafe fn dict_value(dict: &CFDictionary, key: &CFString) -> *const c_void {
    unsafe { dict.value(key as *const CFString as *const c_void) }
}

unsafe fn as_number<'a>(p: *const c_void) -> Option<&'a CFNumber> {
    if p.is_null() { None } else { Some(unsafe { &*(p as *const CFNumber) }) }
}

unsafe fn as_string(p: *const c_void) -> Option<String> {
    if p.is_null() {
        return None;
    }
    let s = unsafe { &*(p as *const CFString) }.to_string();
    if s.is_empty() { None } else { Some(s) }
}

/// Every on-screen window, front to back.
pub fn on_screen_windows() -> Vec<WindowInfo> {
    let options = CGWindowListOption::OptionOnScreenOnly | CGWindowListOption::ExcludeDesktopElements;
    let Some(list) = CGWindowListCopyWindowInfo(options, kCGNullWindowID) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for i in 0..list.count() {
        let raw = unsafe { list.value_at_index(i) } as *const CFDictionary;
        if raw.is_null() {
            continue;
        }
        let dict = unsafe { &*raw };
        unsafe {
            let Some(pid) = as_number(dict_value(dict, kCGWindowOwnerPID)).and_then(|n| n.as_i64()) else {
                continue;
            };
            let layer = as_number(dict_value(dict, kCGWindowLayer)).and_then(|n| n.as_i64()).unwrap_or(0);
            let alpha = as_number(dict_value(dict, kCGWindowAlpha)).and_then(|n| n.as_f64()).unwrap_or(1.0);
            let mut bounds = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(0.0, 0.0));
            let bounds_dict = dict_value(dict, kCGWindowBounds) as *const CFDictionary;
            if bounds_dict.is_null()
                || !CGRectMakeWithDictionaryRepresentation(Some(&*bounds_dict), &mut bounds)
            {
                continue;
            }
            out.push(WindowInfo {
                pid: pid as i32,
                layer,
                alpha,
                bounds,
                owner: as_string(dict_value(dict, kCGWindowOwnerName)),
                title: as_string(dict_value(dict, kCGWindowName)),
            });
        }
    }
    out
}

/// Full path of a process's executable.
pub fn exe_path(pid: i32) -> Option<String> {
    let mut buf = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let n = unsafe { libc::proc_pidpath(pid, buf.as_mut_ptr() as *mut c_void, buf.len() as u32) };
    if n <= 0 {
        return None;
    }
    buf.truncate(n as usize);
    String::from_utf8(buf).ok()
}

/// Last path segment.
pub fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// How sure we are that an executable is the League *game* (not its client):
/// 2 = inside the install's `Game/` folder and named like the game,
/// 1 = named like the game only, 0 = not the game.
pub fn game_exe_rank(path: &str) -> u8 {
    let name: String = file_name(path)
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect::<String>()
        .to_ascii_lowercase();
    if !name.starts_with("leagueoflegends") || path.to_ascii_lowercase().contains("client") {
        return 0;
    }
    if path.contains("/Game/") { 2 } else { 1 }
}

/// The game window: the largest visible window of the best-ranked game
/// process. None while League is not in a game (or the game is minimized or
/// on another Space, which leaves it off the on-screen list).
pub fn find_game_window() -> Option<GameWindow> {
    let mut best: Option<(u8, f64, GameWindow)> = None;
    let mut ranks: Vec<(i32, u8, Option<String>)> = Vec::new();
    for w in on_screen_windows() {
        if w.alpha <= 0.0 || w.bounds.size.width < 2.0 || w.bounds.size.height < 2.0 {
            continue;
        }
        let (rank, process) = match ranks.iter().find(|(pid, _, _)| *pid == w.pid) {
            Some((_, rank, process)) => (*rank, process.clone()),
            None => {
                let path = exe_path(w.pid);
                let rank = path.as_deref().map(game_exe_rank).unwrap_or(0);
                let process = path.as_deref().map(|p| file_name(p).to_string());
                ranks.push((w.pid, rank, process.clone()));
                (rank, process)
            }
        };
        if rank == 0 {
            continue;
        }
        let area = w.bounds.size.width * w.bounds.size.height;
        let better = match &best {
            None => true,
            Some((r, a, _)) => rank > *r || (rank == *r && area > *a),
        };
        if better {
            best = Some((rank, area, GameWindow { window: w, process }));
        }
    }
    best.map(|(_, _, g)| g)
}

/// Process id of the application in front.
pub fn frontmost_pid() -> Option<i32> {
    objc2::rc::autoreleasepool(|_| unsafe {
        let workspace: Option<Retained<AnyObject>> = msg_send![class!(NSWorkspace), sharedWorkspace];
        let workspace = workspace?;
        let app: Option<Retained<AnyObject>> = msg_send![&*workspace, frontmostApplication];
        let app = app?;
        let pid: i32 = msg_send![&*app, processIdentifier];
        Some(pid)
    })
}

/// Whether the League game is the application in front.
pub fn game_is_frontmost() -> bool {
    match (find_game_window(), frontmost_pid()) {
        (Some(game), Some(front)) => game.window.pid == front,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_game_ranks_above_everything_and_the_client_never_matches() {
        let game = "/Applications/League of Legends.app/Contents/LoL/Game/LeagueofLegends.app/Contents/MacOS/LeagueofLegends";
        assert_eq!(game_exe_rank(game), 2);
        assert_eq!(game_exe_rank("/somewhere/League of Legends"), 1);
        assert_eq!(
            game_exe_rank("/Applications/League of Legends.app/Contents/LoL/LeagueClient.app/Contents/MacOS/LeagueClient"),
            0
        );
        assert_eq!(
            game_exe_rank("/Applications/League of Legends.app/Contents/LoL/LeagueClientUx.app/Contents/MacOS/LeagueClientUx"),
            0
        );
        assert_eq!(game_exe_rank("/Applications/Safari.app/Contents/MacOS/Safari"), 0);
    }
}
