use std::collections::HashMap;
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Once, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::Emitter;

use crate::audio::engine::AudioEngine;
use crate::audio::midi::MidiManager;
use crate::audio::protocol::AudioCommand;

pub type Hwnd = *mut c_void;

#[repr(C)]
#[derive(Clone, Copy)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Point {
    x: i32,
    y: i32,
}

#[repr(C)]
struct WndClassExW {
    cb_size: u32,
    style: u32,
    lpfn_wnd_proc: Option<unsafe extern "system" fn(Hwnd, u32, usize, isize) -> isize>,
    cb_cls_extra: i32,
    cb_wnd_extra: i32,
    h_instance: *mut c_void,
    h_icon: *mut c_void,
    h_cursor: *mut c_void,
    hbr_background: *mut c_void,
    lpsz_menu_name: *const u16,
    lpsz_class_name: *const u16,
    h_icon_sm: *mut c_void,
}

const WS_CHILD: u32 = 0x4000_0000;
const WS_VISIBLE: u32 = 0x1000_0000;
const WS_POPUP: u32 = 0x8000_0000;
const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
const WS_CLIPCHILDREN: u32 = 0x0200_0000;
const WS_CLIPSIBLINGS: u32 = 0x0400_0000;

const SW_HIDE: i32 = 0;
const SW_SHOWNOACTIVATE: i32 = 4;

const WM_SIZE: u32 = 0x0005;
const WM_CLOSE: u32 = 0x0010;
const WM_ERASEBKGND: u32 = 0x0014;
const WM_MOUSEACTIVATE: u32 = 0x0021;

const GWLP_USERDATA: i32 = -21;
const SWP_NOSIZE: u32 = 0x0001;
const SWP_NOMOVE: u32 = 0x0002;
const SWP_NOZORDER: u32 = 0x0004;
const SWP_NOACTIVATE: u32 = 0x0010;
const IDC_ARROW: usize = 32512;

const RGN_AND: i32 = 1;
const RGN_DIFF: i32 = 4;
const NULLREGION: i32 = 1;
const WH_KEYBOARD: i32 = 2;
const VK_CONTROL: i32 = 0x11;
const VK_MENU: i32 = 0x12;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
    pub fn GetCurrentThreadId() -> u32;
}

#[link(name = "gdi32")]
unsafe extern "system" {
    fn CreateSolidBrush(color: u32) -> *mut c_void;
    fn DeleteObject(ho: *mut c_void) -> i32;
    fn CreateRectRgn(x1: i32, y1: i32, x2: i32, y2: i32) -> *mut c_void;
    fn CombineRgn(
        hrgn_dst: *mut c_void,
        hrgn_src1: *mut c_void,
        hrgn_src2: *mut c_void,
        i_mode: i32,
    ) -> i32;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn RegisterClassExW(lpwcx: *const WndClassExW) -> u16;
    fn CreateWindowExW(
        dw_ex_style: u32,
        lp_class_name: *const u16,
        lp_window_name: *const u16,
        dw_style: u32,
        x: i32,
        y: i32,
        n_width: i32,
        n_height: i32,
        hwnd_parent: Hwnd,
        h_menu: *mut c_void,
        h_instance: *mut c_void,
        lp_param: *mut c_void,
    ) -> Hwnd;
    fn DefWindowProcW(hwnd: Hwnd, msg: u32, w_param: usize, l_param: isize) -> isize;
    fn ShowWindow(hwnd: Hwnd, n_cmd_show: i32) -> i32;
    fn DestroyWindow(hwnd: Hwnd) -> i32;
    fn SetWindowPos(
        hwnd: Hwnd,
        hwnd_insert_after: Hwnd,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        u_flags: u32,
    ) -> i32;
    fn SetWindowRgn(hwnd: Hwnd, hrgn: *mut c_void, b_redraw: i32) -> i32;
    fn GetWindowLongPtrW(hwnd: Hwnd, n_index: i32) -> isize;
    fn SetWindowLongPtrW(hwnd: Hwnd, n_index: i32, dw_new_long: isize) -> isize;
    fn LoadCursorW(h_instance: *mut c_void, lp_cursor_name: *const u16) -> *mut c_void;
    fn GetParent(hwnd: Hwnd) -> Hwnd;
    fn GetClientRect(hwnd: Hwnd, lp_rect: *mut Rect) -> i32;
    fn ClientToScreen(hwnd: Hwnd, lp_point: *mut Point) -> i32;
    fn GetDpiForWindow(hwnd: Hwnd) -> u32;
    fn RedrawWindow(
        hwnd: Hwnd,
        lprc_update: *const Rect,
        hrgn_update: *mut c_void,
        flags: u32,
    ) -> i32;
    fn GetWindow(hwnd: Hwnd, u_cmd: u32) -> Hwnd;
    fn IsWindowVisible(hwnd: Hwnd) -> i32;
    fn IsIconic(hwnd: Hwnd) -> i32;
    fn GetForegroundWindow() -> Hwnd;
    fn GetFocus() -> Hwnd;
    fn IsChild(hwnd_parent: Hwnd, hwnd: Hwnd) -> i32;
    fn GetClassNameW(hwnd: Hwnd, lp_class_name: *mut u16, n_max_count: i32) -> i32;
    fn GetKeyState(n_virt_key: i32) -> i16;
    fn SetWindowsHookExW(
        id_hook: i32,
        lpfn: Option<unsafe extern "system" fn(i32, usize, isize) -> isize>,
        hmod: *mut c_void,
        dw_thread_id: u32,
    ) -> *mut c_void;
    fn CallNextHookEx(hhk: *mut c_void, n_code: i32, w_param: usize, l_param: isize) -> isize;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginGuiInfo {
    pub instance_id: u64,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub resizable: bool,
    pub is_instrument: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RectDto {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginViewportLayoutDto {
    pub instance_id: u64,
    pub visible: bool,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub z_order: u32,
    pub occluders: Vec<RectDto>,
    #[serde(default)]
    pub clip_rect: Option<RectDto>,
}

#[derive(Clone, Copy)]
struct ViewportEntry {
    instance_id: u64,
    outer_hwnd: Hwnd,
    inner_hwnd: Hwnd,
    native_w: u32,
    native_h: u32,
    resizable: bool,
    last_phys: (i32, i32, i32, i32),
    last_shown: bool,
}

unsafe impl Send for ViewportEntry {}

struct CachedSyncState {
    workspace_rect: RectDto,
    css_w: f64,
    css_h: f64,
    layouts: Vec<PluginViewportLayoutDto>,
}

struct HookServices {
    app: tauri::AppHandle,
    midi: Arc<MidiManager>,
    audio: Arc<AudioEngine>,
    playing_mirror: AtomicBool,
}

static MAIN_HWND: AtomicUsize = AtomicUsize::new(0);
static HOOK_HANDLE: AtomicUsize = AtomicUsize::new(0);
static HOOK_SERVICES: OnceLock<HookServices> = OnceLock::new();
static ACTIVE_VIEWPORTS: OnceLock<Mutex<HashMap<u64, ViewportEntry>>> = OnceLock::new();
static CACHED_SYNC: OnceLock<Mutex<Option<CachedSyncState>>> = OnceLock::new();
static HELD_SCAN_MASK: AtomicU32 = AtomicU32::new(0);
static HELD_SCAN_NOTES: OnceLock<Mutex<[Option<u8>; 64]>> = OnceLock::new();

fn viewports_map() -> &'static Mutex<HashMap<u64, ViewportEntry>> {
    ACTIVE_VIEWPORTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_sync_slot() -> &'static Mutex<Option<CachedSyncState>> {
    CACHED_SYNC.get_or_init(|| Mutex::new(None))
}

fn held_scan_notes_map() -> &'static Mutex<[Option<u8>; 64]> {
    HELD_SCAN_NOTES.get_or_init(|| Mutex::new([None; 64]))
}

pub fn set_playing_mirror(playing: bool) {
    if let Some(svc) = HOOK_SERVICES.get() {
        svc.playing_mirror.store(playing, Ordering::Relaxed);
    }
}

#[allow(dead_code)]
pub fn main_dpi_scale() -> f64 {
    let main_hwnd = MAIN_HWND.load(Ordering::Acquire) as Hwnd;
    if main_hwnd.is_null() {
        return 1.0;
    }
    unsafe {
        let dpi = GetDpiForWindow(main_hwnd);
        if dpi >= 96 { dpi as f64 / 96.0 } else { 1.0 }
    }
}

pub fn get_viewport_size(instance_id: u64) -> Option<(u32, u32, bool)> {
    let map = viewports_map().lock().ok()?;
    let vp = map.get(&instance_id)?;
    Some((vp.native_w, vp.native_h, vp.resizable))
}

pub fn init_main_window(
    main_hwnd: usize,
    app: tauri::AppHandle,
    midi: Arc<MidiManager>,
    audio: Arc<AudioEngine>,
) {
    MAIN_HWND.store(main_hwnd, Ordering::Release);
    let _ = HOOK_SERVICES.set(HookServices {
        app,
        midi,
        audio,
        playing_mirror: AtomicBool::new(false),
    });

    if HOOK_HANDLE.load(Ordering::Acquire) == 0 {
        unsafe {
            let tid = GetCurrentThreadId();
            let hook = SetWindowsHookExW(WH_KEYBOARD, Some(keyboard_hook_proc), ptr::null_mut(), tid);
            if !hook.is_null() {
                HOOK_HANDLE.store(hook as usize, Ordering::Release);
            }
        }
    }
}

#[inline]
fn scan_to_semitone(scan: u8) -> Option<i32> {
    match scan {
        0x2C => Some(0),  // Z
        0x1F => Some(1),  // S
        0x2D => Some(2),  // X
        0x20 => Some(3),  // D
        0x2E => Some(4),  // C
        0x2F => Some(5),  // V
        0x22 => Some(6),  // G
        0x30 => Some(7),  // B
        0x23 => Some(8),  // H
        0x31 => Some(9),  // N
        0x24 => Some(10), // J
        0x32 => Some(11), // M
        0x10 => Some(12), // Q
        0x03 => Some(13), // 2
        0x11 => Some(14), // W
        0x04 => Some(15), // 3
        0x12 => Some(16), // E
        0x13 => Some(17), // R
        0x06 => Some(18), // 5
        0x14 => Some(19), // T
        0x07 => Some(20), // 6
        0x15 => Some(21), // Y
        0x08 => Some(22), // 7
        0x16 => Some(23), // U
        0x17 => Some(24), // I
        0x0A => Some(25), // 9
        0x18 => Some(26), // O
        0x0B => Some(27), // 0
        0x19 => Some(28), // P
        _ => None,
    }
}

unsafe fn is_plugin_hwnd_focused() -> bool {
    unsafe {
        let fg = GetForegroundWindow();
        if fg.is_null() {
            return false;
        }
        let Ok(map) = viewports_map().try_lock() else {
            return false;
        };
        for vp in map.values() {
            if vp.outer_hwnd == fg || IsChild(vp.outer_hwnd, fg) != 0 {
                return true;
            }
        }
        false
    }
}

unsafe fn is_native_edit_focused() -> bool {
    unsafe {
        let f = GetFocus();
        if f.is_null() {
            return false;
        }
        let mut buf = [0u16; 32];
        let n = GetClassNameW(f, buf.as_mut_ptr(), 32) as usize;
        let cls = String::from_utf16_lossy(&buf[..n]);
        cls.eq_ignore_ascii_case("Edit")
    }
}

unsafe extern "system" fn keyboard_hook_proc(code: i32, w_param: usize, l_param: isize) -> isize {
    unsafe {
        let hook = HOOK_HANDLE.load(Ordering::Relaxed) as *mut c_void;
        if code != 0 {
            return CallNextHookEx(hook, code, w_param, l_param);
        }

        let Some(svc) = HOOK_SERVICES.get() else {
            return CallNextHookEx(hook, code, w_param, l_param);
        };

        let scan = ((l_param >> 16) & 0xFF) as u8;
        let is_extended = (l_param & (1 << 24)) != 0;
        let was_down = (l_param & (1 << 30)) != 0;
        let is_up = (l_param & (1 << 31)) != 0;

        if is_up && (scan as usize) < 64 {
            if let Ok(mut held) = held_scan_notes_map().lock() {
                if let Some(key) = held[scan as usize].take() {
                    HELD_SCAN_MASK.fetch_and(!(1u32 << (scan.min(31))), Ordering::Relaxed);
                    svc.midi.send_typing_note(key, false);
                    return 1;
                }
            }
        }

        if !is_plugin_hwnd_focused() {
            return CallNextHookEx(hook, code, w_param, l_param);
        }

        let ctrl_down = (GetKeyState(VK_CONTROL) as u16 & 0x8000) != 0;
        let alt_down = (GetKeyState(VK_MENU) as u16 & 0x8000) != 0;

        if !is_up && !was_down && ctrl_down && !alt_down && scan == 0x14 {
            let next = !svc.midi.is_typing_enabled();
            svc.midi.set_typing_piano(next, svc.midi.typing_octave());
            let _ = svc.app.emit("aura:typing-toggled", next);
            return 1;
        }

        if !is_up && !was_down && !ctrl_down && !alt_down && (0x73..=0x79).contains(&w_param) {
            let key_name = match w_param {
                0x73 => "F4",
                0x74 => "F5",
                0x75 => "F6",
                0x76 => "F7",
                0x77 => "F8",
                0x78 => "F9",
                0x79 => "F10",
                _ => "",
            };
            if !key_name.is_empty() {
                let _ = svc.app.emit("aura:hotkey", key_name);
                return 1;
            }
        }

        if is_native_edit_focused() {
            return CallNextHookEx(hook, code, w_param, l_param);
        }

        if !is_up && !was_down && !ctrl_down && !alt_down && scan == 0x39 {
            let next = !svc.playing_mirror.load(Ordering::Relaxed);
            svc.playing_mirror.store(next, Ordering::Relaxed);
            svc.audio.send_command(AudioCommand::SetPlaying(next));
            let _ = svc.app.emit("aura:transport-sync", next);
            return 1;
        }

        if svc.midi.is_typing_enabled() && !ctrl_down && !alt_down && !is_extended {
            if let Some(semi) = scan_to_semitone(scan) {
                if !is_up {
                    if !was_down {
                        let base = 48 + semi + svc.midi.typing_octave() * 12;
                        let note = base.clamp(0, 127) as u8;
                        if let Ok(mut held) = held_scan_notes_map().lock() {
                            if held[scan as usize].is_none() {
                                held[scan as usize] = Some(note);
                                svc.midi.send_typing_note(note, true);
                            }
                        }
                    }
                    return 1;
                }
            }
        }

        CallNextHookEx(hook, code, w_param, l_param)
    }
}

pub type ResizeFn = unsafe fn(ctx: *mut c_void, width: u32, height: u32) -> (u32, u32);

pub struct WindowCallbackData {
    pub instance_id: u64,
    pub ctx: *mut c_void,
    pub on_resize: ResizeFn,
    pub internal_resize: bool,
    pub in_host_resize: bool,
    pub last_actual_w: u32,
    pub last_actual_h: u32,
    outer_hwnd: Hwnd,
    inner_hwnd: Hwnd,
    resizable: bool,
}

impl WindowCallbackData {
    pub fn new(ctx: *mut c_void, on_resize: ResizeFn) -> Self {
        Self {
            instance_id: 0,
            ctx,
            on_resize,
            internal_resize: false,
            in_host_resize: false,
            last_actual_w: 0,
            last_actual_h: 0,
            outer_hwnd: ptr::null_mut(),
            inner_hwnd: ptr::null_mut(),
            resizable: false,
        }
    }
}

unsafe extern "system" fn viewport_wnd_proc(
    hwnd: Hwnd,
    msg: u32,
    w_param: usize,
    l_param: isize,
) -> isize {
    unsafe {
        let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowCallbackData;
        match msg {
            WM_MOUSEACTIVATE => {
                if !ptr.is_null() {
                    let inst_id = (*ptr).instance_id;
                    if inst_id != 0 {
                        if let Some(svc) = HOOK_SERVICES.get() {
                            let _ = svc.app.emit("aura:plugin-focus", inst_id);
                        }
                    }
                }
                DefWindowProcW(hwnd, msg, w_param, l_param)
            }
            WM_CLOSE => {
                ShowWindow(hwnd, SW_HIDE);
                if !ptr.is_null() {
                    let inst_id = (*ptr).instance_id;
                    if inst_id != 0 {
                        if let Some(svc) = HOOK_SERVICES.get() {
                            let _ = svc.app.emit("aura:plugin-close-req", inst_id);
                        }
                    }
                }
                0
            }
            WM_SIZE => {
                if !ptr.is_null() {
                    let data = &mut *ptr;
                    let w = (l_param & 0xFFFF) as i32;
                    let h = ((l_param >> 16) & 0xFFFF) as i32;
                    if data.resizable && !data.inner_hwnd.is_null() && w > 0 && h > 0 {
                        if !data.internal_resize {
                            data.in_host_resize = true;
                            let (aw, ah) = (data.on_resize)(data.ctx, w as u32, h as u32);
                            data.in_host_resize = false;
                            let aw_i = (aw as i32).max(100);
                            let ah_i = (ah as i32).max(80);
                            data.last_actual_w = aw_i as u32;
                            data.last_actual_h = ah_i as u32;
                            let ix = ((w - aw_i) / 2).max(0);
                            let iy = ((h - ah_i) / 2).max(0);
                            SetWindowPos(
                                data.inner_hwnd,
                                ptr::null_mut(),
                                ix,
                                iy,
                                aw_i,
                                ah_i,
                                SWP_NOZORDER | SWP_NOACTIVATE,
                            );
                        } else {
                            SetWindowPos(
                                data.inner_hwnd,
                                ptr::null_mut(),
                                0,
                                0,
                                w,
                                h,
                                SWP_NOZORDER | SWP_NOACTIVATE,
                            );
                        }
                    }
                }
                DefWindowProcW(hwnd, msg, w_param, l_param)
            }
            _ => DefWindowProcW(hwnd, msg, w_param, l_param),
        }
    }
}

unsafe extern "system" fn host_wnd_proc(
    hwnd: Hwnd,
    msg: u32,
    w_param: usize,
    l_param: isize,
) -> isize {
    unsafe {
        if msg == WM_ERASEBKGND {
            return 1;
        }
        DefWindowProcW(hwnd, msg, w_param, l_param)
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn ensure_classes_registered() -> (Vec<u16>, Vec<u16>) {
    static INIT: Once = Once::new();
    let frame_cls = to_wide("AuraDawPluginViewport");
    let host_cls = to_wide("AuraDawPluginHost");

    INIT.call_once(|| unsafe {
        let h_inst = GetModuleHandleW(ptr::null());
        let cursor = LoadCursorW(ptr::null_mut(), IDC_ARROW as *const u16);
        let bg_brush = CreateSolidBrush(0x001E1612);

        let wc_frame = WndClassExW {
            cb_size: std::mem::size_of::<WndClassExW>() as u32,
            style: 0,
            lpfn_wnd_proc: Some(viewport_wnd_proc),
            cb_cls_extra: 0,
            cb_wnd_extra: 0,
            h_instance: h_inst,
            h_icon: ptr::null_mut(),
            h_cursor: cursor,
            hbr_background: bg_brush,
            lpsz_menu_name: ptr::null(),
            lpsz_class_name: frame_cls.as_ptr(),
            h_icon_sm: ptr::null_mut(),
        };
        RegisterClassExW(&wc_frame);

        let wc_host = WndClassExW {
            cb_size: std::mem::size_of::<WndClassExW>() as u32,
            style: 0,
            lpfn_wnd_proc: Some(host_wnd_proc),
            cb_cls_extra: 0,
            cb_wnd_extra: 0,
            h_instance: h_inst,
            h_icon: ptr::null_mut(),
            h_cursor: cursor,
            hbr_background: ptr::null_mut(),
            lpsz_menu_name: ptr::null(),
            lpsz_class_name: host_cls.as_ptr(),
            h_icon_sm: ptr::null_mut(),
        };
        RegisterClassExW(&wc_host);
    });

    (frame_cls, host_cls)
}

pub fn create_plugin_window(
    instance_id: u64,
    title: &str,
    client_w: u32,
    client_h: u32,
    resizable: bool,
    mut cb_data: Box<WindowCallbackData>,
) -> (Hwnd, Box<WindowCallbackData>) {
    let (frame_cls, host_cls) = ensure_classes_registered();
    let wide_title = to_wide(title);

    let inner_w = client_w.max(200) as i32;
    let inner_h = client_h.max(120) as i32;
    cb_data.instance_id = instance_id;
    cb_data.resizable = resizable;
    cb_data.last_actual_w = inner_w as u32;
    cb_data.last_actual_h = inner_h as u32;

    let owner_hwnd = MAIN_HWND.load(Ordering::Acquire) as Hwnd;

    unsafe {
        let mut spawn_x = 0i32;
        let mut spawn_y = 0i32;
        if !owner_hwnd.is_null() {
            let mut origin = Point { x: 0, y: 0 };
            if ClientToScreen(owner_hwnd, &mut origin) != 0 {
                spawn_x = origin.x;
                spawn_y = origin.y;
            }
        }

        let h_inst = GetModuleHandleW(ptr::null());
        let outer_hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            frame_cls.as_ptr(),
            wide_title.as_ptr(),
            WS_POPUP | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            spawn_x,
            spawn_y,
            inner_w,
            inner_h,
            owner_hwnd,
            ptr::null_mut(),
            h_inst,
            ptr::null_mut(),
        );

        let inner_hwnd = CreateWindowExW(
            0,
            host_cls.as_ptr(),
            ptr::null(),
            WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            0,
            0,
            inner_w,
            inner_h,
            outer_hwnd,
            ptr::null_mut(),
            h_inst,
            ptr::null_mut(),
        );

        cb_data.outer_hwnd = outer_hwnd;
        cb_data.inner_hwnd = inner_hwnd;

        let raw_cb = Box::into_raw(cb_data);
        SetWindowLongPtrW(outer_hwnd, GWLP_USERDATA, raw_cb as isize);
        let cb_box = Box::from_raw(raw_cb);

        if let Ok(mut map) = viewports_map().lock() {
            map.insert(
                instance_id,
                ViewportEntry {
                    instance_id,
                    outer_hwnd,
                    inner_hwnd,
                    native_w: inner_w as u32,
                    native_h: inner_h as u32,
                    resizable,
                    last_phys: (spawn_x, spawn_y, inner_w, inner_h),
                    last_shown: false,
                },
            );
        }

        (inner_hwnd, cb_box)
    }
}

fn outer_for(hwnd: Hwnd) -> Hwnd {
    if hwnd.is_null() {
        return ptr::null_mut();
    }
    unsafe {
        let parent = GetParent(hwnd);
        if parent.is_null() { hwnd } else { parent }
    }
}

pub fn resize_client_area(hwnd: Hwnd, client_w: u32, client_h: u32, resizable: bool) {
    let outer = outer_for(hwnd);
    if outer.is_null() {
        return;
    }
    let inner_w = client_w.max(200) as i32;
    let inner_h = client_h.max(120) as i32;

    unsafe {
        let ptr = GetWindowLongPtrW(outer, GWLP_USERDATA) as *mut WindowCallbackData;
        if !ptr.is_null() {
            if (*ptr).in_host_resize {
                return;
            }
            (*ptr).internal_resize = true;
            (*ptr).resizable = resizable;
            (*ptr).last_actual_w = inner_w as u32;
            (*ptr).last_actual_h = inner_h as u32;
            let inst_id = (*ptr).instance_id;
            let inner_hwnd = (*ptr).inner_hwnd;

            if let Ok(mut map) = viewports_map().lock() {
                if let Some(vp) = map.get_mut(&inst_id) {
                    vp.native_w = inner_w as u32;
                    vp.native_h = inner_h as u32;
                    vp.resizable = resizable;
                }
            }

            if !inner_hwnd.is_null() {
                SetWindowPos(
                    inner_hwnd,
                    ptr::null_mut(),
                    0,
                    0,
                    inner_w,
                    inner_h,
                    SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                );
            }
            SetWindowPos(
                outer,
                ptr::null_mut(),
                0,
                0,
                inner_w,
                inner_h,
                SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
            (*ptr).internal_resize = false;

            if let Some(svc) = HOOK_SERVICES.get() {
                let _ = svc.app.emit(
                    "aura:plugin-resized",
                    serde_json::json!({
                        "instance_id": inst_id,
                        "width": inner_w,
                        "height": inner_h,
                        "resizable": resizable
                    }),
                );
            }
        }
    }
}

pub fn show_plugin_window(_hwnd: Hwnd) {
    // Видимостью и Z-order управляет sync_plugin_viewports из React
}

pub fn hide_plugin_window(hwnd: Hwnd) {
    let outer = outer_for(hwnd);
    if !outer.is_null() {
        unsafe {
            ShowWindow(outer, SW_HIDE);
        }
    }
}

pub fn hide_viewport_by_id(instance_id: u64) {
    if let Ok(mut map) = viewports_map().lock() {
        if let Some(vp) = map.get_mut(&instance_id) {
            vp.last_shown = false;
            let outer = vp.outer_hwnd;
            drop(map);
            unsafe {
                ShowWindow(outer, SW_HIDE);
            }
        }
    }
}

pub fn destroy_plugin_window(hwnd: Hwnd) {
    let outer = outer_for(hwnd);
    if !outer.is_null() {
        unsafe {
            let ptr = GetWindowLongPtrW(outer, GWLP_USERDATA) as *mut WindowCallbackData;
            if !ptr.is_null() {
                let inst_id = (*ptr).instance_id;
                if let Ok(mut map) = viewports_map().lock() {
                    map.remove(&inst_id);
                }
                if let Some(svc) = HOOK_SERVICES.get() {
                    let _ = svc.app.emit("aura:plugin-closed", inst_id);
                }
            }
            SetWindowLongPtrW(outer, GWLP_USERDATA, 0);
            DestroyWindow(outer);
        }
    }
}

pub fn sync_viewports_on_main_thread(
    workspace_rect: RectDto,
    css_w: f64,
    css_h: f64,
    layouts: Vec<PluginViewportLayoutDto>,
) {
    if let Ok(mut cache) = cached_sync_slot().lock() {
        *cache = Some(CachedSyncState {
            workspace_rect: workspace_rect.clone(),
            css_w,
            css_h,
            layouts: layouts.clone(),
        });
    }
    apply_viewport_layouts(&workspace_rect, css_w, css_h, &layouts);
}

pub fn reapply_cached_layouts_on_main_thread(app: &tauri::AppHandle) {
    let snap = cached_sync_slot().lock().ok().and_then(|g| {
        g.as_ref()
            .map(|c| (c.workspace_rect.clone(), c.css_w, c.css_h, c.layouts.clone()))
    });
    let Some((ws, cw, ch, layouts)) = snap else {
        return;
    };
    if layouts.is_empty() {
        return;
    }
    let _ = app.run_on_main_thread(move || {
        apply_viewport_layouts(&ws, cw, ch, &layouts);
    });
}

fn apply_viewport_layouts(
    workspace_rect: &RectDto,
    css_w: f64,
    css_h: f64,
    layouts: &[PluginViewportLayoutDto],
) {
    let main_hwnd = MAIN_HWND.load(Ordering::Acquire) as Hwnd;
    if main_hwnd.is_null() {
        return;
    }

    // 1. Быстро забираем снимок состояний без удержания Mutex во время Win32-вызовов (иначе возможен deadlock с Waves!)
    let mut snapshot: HashMap<u64, ViewportEntry> = {
        let Ok(map) = viewports_map().lock() else {
            return;
        };
        map.clone()
    };

    unsafe {
        if IsIconic(main_hwnd) != 0 {
            let mut hidden_ids = Vec::new();
            for vp in snapshot.values() {
                if vp.last_shown {
                    ShowWindow(vp.outer_hwnd, SW_HIDE);
                    hidden_ids.push(vp.instance_id);
                }
            }
            if !hidden_ids.is_empty() {
                if let Ok(mut map) = viewports_map().lock() {
                    for id in hidden_ids {
                        if let Some(vp) = map.get_mut(&id) {
                            vp.last_shown = false;
                        }
                    }
                }
            }
            return;
        }

        let mut client_rc: Rect = std::mem::zeroed();
        GetClientRect(main_hwnd, &mut client_rc);
        let phys_w = (client_rc.right - client_rc.left).max(1) as f64;
        let phys_h = (client_rc.bottom - client_rc.top).max(1) as f64;

        let mut origin = Point { x: 0, y: 0 };
        ClientToScreen(main_hwnd, &mut origin);

        let sx = phys_w / css_w.max(1.0);
        let sy = phys_h / css_h.max(1.0);

        let ws_l = origin.x + (workspace_rect.x * sx).round() as i32;
        let ws_t = origin.y + (workspace_rect.y * sy).round() as i32;
        let ws_r = origin.x + ((workspace_rect.x + workspace_rect.w) * sx).round() as i32;
        let ws_b = origin.y + ((workspace_rect.y + workspace_rect.h) * sy).round() as i32;

        let fg = GetForegroundWindow();
        let app_in_foreground = !fg.is_null()
            && (fg == main_hwnd
                || IsChild(main_hwnd, fg) != 0
                || snapshot
                    .values()
                    .any(|vp| vp.outer_hwnd == fg || IsChild(vp.outer_hwnd, fg) != 0));

        let mut sorted: Vec<&PluginViewportLayoutDto> = layouts.iter().collect();
        sorted.sort_by(|a, b| b.z_order.cmp(&a.z_order));

        let mut visible_z_chain: Vec<Hwnd> = Vec::new();
        let mut updates: Vec<(u64, u32, u32, (i32, i32, i32, i32), bool)> = Vec::new();

        for lay in &sorted {
            let Some(mut vp) = snapshot.get(&lay.instance_id).copied() else {
                continue;
            };

            if !lay.visible || lay.w < 4.0 || lay.h < 4.0 {
                if vp.last_shown {
                    ShowWindow(vp.outer_hwnd, SW_HIDE);
                    vp.last_shown = false;
                    updates.push((vp.instance_id, vp.native_w, vp.native_h, vp.last_phys, false));
                }
                continue;
            }

            let px = origin.x + (lay.x * sx).round() as i32;
            let py = origin.y + (lay.y * sy).round() as i32;
            let pw = (lay.w * sx).round().max(1.0) as i32;
            let ph = (lay.h * sy).round().max(1.0) as i32;

            let (cl_l, cl_t, cl_r, cl_b) = if let Some(cr) = &lay.clip_rect {
                let c_l = origin.x + (cr.x * sx).round() as i32;
                let c_t = origin.y + (cr.y * sy).round() as i32;
                let c_r = origin.x + ((cr.x + cr.w) * sx).round() as i32;
                let c_b = origin.y + ((cr.y + cr.h) * sy).round() as i32;
                (ws_l.max(c_l), ws_t.max(c_t), ws_r.min(c_r), ws_b.min(c_b))
            } else {
                (ws_l, ws_t, ws_r, ws_b)
            };

            let vis_l = (cl_l - px).clamp(0, pw);
            let vis_t = (cl_t - py).clamp(0, ph);
            let vis_r = (cl_r - px).clamp(0, pw);
            let vis_b = (cl_b - py).clamp(0, ph);

            if vis_r <= vis_l || vis_b <= vis_t {
                if vp.last_shown {
                    ShowWindow(vp.outer_hwnd, SW_HIDE);
                    vp.last_shown = false;
                    updates.push((vp.instance_id, vp.native_w, vp.native_h, vp.last_phys, false));
                }
                continue;
            }

            let rgn = CreateRectRgn(0, 0, pw, ph);
            let ws_rgn = CreateRectRgn(vis_l, vis_t, vis_r, vis_b);
            let mut reg_res = CombineRgn(rgn, rgn, ws_rgn, RGN_AND);
            DeleteObject(ws_rgn);

            let mut clipped = vis_l > 0 || vis_t > 0 || vis_r < pw || vis_b < ph;

            for occ in &lay.occluders {
                let ox1 = (origin.x + (occ.x * sx).floor() as i32 - px).clamp(0, pw);
                let oy1 = (origin.y + (occ.y * sy).floor() as i32 - py).clamp(0, ph);
                let ox2 = (origin.x + ((occ.x + occ.w) * sx).ceil() as i32 - px).clamp(0, pw);
                let oy2 = (origin.y + ((occ.y + occ.h) * sy).ceil() as i32 - py).clamp(0, ph);
                if ox2 > ox1 && oy2 > oy1 {
                    let occ_rgn = CreateRectRgn(ox1, oy1, ox2, oy2);
                    reg_res = CombineRgn(rgn, rgn, occ_rgn, RGN_DIFF);
                    DeleteObject(occ_rgn);
                    clipped = true;
                }
            }

            if reg_res == NULLREGION {
                DeleteObject(rgn);
                if vp.last_shown {
                    ShowWindow(vp.outer_hwnd, SW_HIDE);
                    vp.last_shown = false;
                    updates.push((vp.instance_id, vp.native_w, vp.native_h, vp.last_phys, false));
                }
                continue;
            }

            let rect_tuple = (px, py, pw, ph);
            if vp.last_phys != rect_tuple {
                let mut flags = SWP_NOZORDER | SWP_NOACTIVATE;
                if vp.last_phys.0 == px && vp.last_phys.1 == py {
                    flags |= SWP_NOMOVE;
                }
                if vp.last_phys.2 == pw && vp.last_phys.3 == ph {
                    flags |= SWP_NOSIZE;
                }
                let cb_ptr =
                    GetWindowLongPtrW(vp.outer_hwnd, GWLP_USERDATA) as *mut WindowCallbackData;
                SetWindowPos(vp.outer_hwnd, ptr::null_mut(), px, py, pw, ph, flags);
                if vp.resizable {
                    if !cb_ptr.is_null()
                        && (*cb_ptr).last_actual_w > 0
                        && (*cb_ptr).last_actual_h > 0
                    {
                        vp.native_w = (*cb_ptr).last_actual_w;
                        vp.native_h = (*cb_ptr).last_actual_h;
                    } else {
                        SetWindowPos(
                            vp.inner_hwnd,
                            ptr::null_mut(),
                            0,
                            0,
                            pw,
                            ph,
                            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }
                } else {
                    let ix = ((pw - vp.native_w as i32) / 2).max(0);
                    let iy = ((ph - vp.native_h as i32) / 2).max(0);
                    SetWindowPos(
                        vp.inner_hwnd,
                        ptr::null_mut(),
                        ix,
                        iy,
                        vp.native_w as i32,
                        vp.native_h as i32,
                        SWP_NOZORDER | SWP_NOACTIVATE,
                    );
                }
                RedrawWindow(vp.outer_hwnd, ptr::null(), ptr::null_mut(), 0x0001 | 0x0004);
                vp.last_phys = rect_tuple;
            }

            if clipped {
                if SetWindowRgn(vp.outer_hwnd, rgn, 1) == 0 {
                    DeleteObject(rgn);
                }
            } else {
                SetWindowRgn(vp.outer_hwnd, ptr::null_mut(), 1);
                DeleteObject(rgn);
            }

            if !vp.last_shown {
                let child = GetWindow(vp.inner_hwnd, 5); // GW_CHILD
                if !child.is_null() && IsWindowVisible(child) == 0 {
                    ShowWindow(child, SW_SHOWNOACTIVATE);
                }
                ShowWindow(vp.inner_hwnd, SW_SHOWNOACTIVATE);
                ShowWindow(vp.outer_hwnd, SW_SHOWNOACTIVATE);
                // Только асинхронная перерисовка (без RDW_UPDATENOW, чтобы не ловить синхронный deadlock на Waves/OpenGL)
                RedrawWindow(vp.outer_hwnd, ptr::null(), ptr::null_mut(), 0x0001 | 0x0080);
                vp.last_shown = true;
            }

            updates.push((
                vp.instance_id,
                vp.native_w,
                vp.native_h,
                vp.last_phys,
                vp.last_shown,
            ));
            snapshot.insert(vp.instance_id, vp);
            visible_z_chain.push(vp.outer_hwnd);
        }

        if let Ok(mut map) = viewports_map().lock() {
            for (id, nw, nh, lp, ls) in updates {
                if let Some(vp) = map.get_mut(&id) {
                    vp.native_w = nw;
                    vp.native_h = nh;
                    vp.last_phys = lp;
                    vp.last_shown = ls;
                }
            }
        }

        // Поднимаем плагины поверх окна DAW ТОЛЬКО если Aura сейчас активное окно (не перекрываем VS Code!)
        if app_in_foreground {
            let mut prev_hwnd: Hwnd = ptr::null_mut();
            for &hwnd in &visible_z_chain {
                SetWindowPos(
                    hwnd,
                    prev_hwnd,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
                prev_hwnd = hwnd;
            }
        }
    }
}