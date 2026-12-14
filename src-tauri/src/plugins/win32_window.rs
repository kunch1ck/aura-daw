use std::ffi::c_void;
use std::ptr;
use std::sync::Once;

pub type Hwnd = *mut c_void;

#[repr(C)]
struct Rect {
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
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

const WS_OVERLAPPED: u32 = 0x0000_0000;
const WS_CAPTION: u32 = 0x00C0_0000;
const WS_SYSMENU: u32 = 0x0008_0000;
const WS_THICKFRAME: u32 = 0x0004_0000;
const WS_MINIMIZEBOX: u32 = 0x0002_0000;
const WS_MAXIMIZEBOX: u32 = 0x0001_0000;
const WS_CLIPCHILDREN: u32 = 0x0200_0000;
const WS_CLIPSIBLINGS: u32 = 0x0400_0000;

const CW_USEDEFAULT: i32 = 0x8000_0000u32 as i32;
const SW_HIDE: i32 = 0;
const SW_SHOW: i32 = 5;
const WM_CLOSE: u32 = 0x0010;
const WM_SIZE: u32 = 0x0005;
const GWLP_USERDATA: i32 = -21;
const GW_OWNER: u32 = 4;
const SWP_NOMOVE: u32 = 0x0002;
const SWP_NOZORDER: u32 = 0x0004;
const SWP_NOACTIVATE: u32 = 0x0010;
const IDC_ARROW: usize = 32512;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
    pub fn GetCurrentThreadId() -> u32;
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
    fn SetForegroundWindow(hwnd: Hwnd) -> i32;
    fn AdjustWindowRectEx(lp_rect: *mut Rect, dw_style: u32, b_menu: i32, dw_ex_style: u32) -> i32;
    fn SetWindowPos(
        hwnd: Hwnd,
        hwnd_insert_after: Hwnd,
        x: i32,
        y: i32,
        cx: i32,
        cy: i32,
        u_flags: u32,
    ) -> i32;
    fn GetWindowLongPtrW(hwnd: Hwnd, n_index: i32) -> isize;
    fn SetWindowLongPtrW(hwnd: Hwnd, n_index: i32, dw_new_long: isize) -> isize;
    fn LoadCursorW(h_instance: *mut c_void, lp_cursor_name: *const u16) -> *mut c_void;
    fn EnumThreadWindows(
        dw_thread_id: u32,
        lpfn: unsafe extern "system" fn(Hwnd, isize) -> i32,
        l_param: isize,
    ) -> i32;
    fn IsWindowVisible(hwnd: Hwnd) -> i32;
    fn GetWindow(hwnd: Hwnd, u_cmd: u32) -> Hwnd;
    fn GetClassNameW(hwnd: Hwnd, lp_class_name: *mut u16, n_max_count: i32) -> i32;
}

unsafe extern "system" fn find_daw_window_cb(hwnd: Hwnd, l_param: isize) -> i32 {
    unsafe {
        if IsWindowVisible(hwnd) != 0 && GetWindow(hwnd, GW_OWNER).is_null() {
            let mut buf = [0u16; 64];
            let len = GetClassNameW(hwnd, buf.as_mut_ptr(), 64) as usize;
            let cls = String::from_utf16_lossy(&buf[..len]);
            if cls != "AuraDawPluginWindow" {
                let out_ptr = l_param as *mut Hwnd;
                *out_ptr = hwnd;
                return 0;
            }
        }
        1
    }
}

fn find_daw_owner_hwnd() -> Hwnd {
    let mut found: Hwnd = ptr::null_mut();
    unsafe {
        EnumThreadWindows(
            GetCurrentThreadId(),
            find_daw_window_cb,
            &mut found as *mut Hwnd as isize,
        );
    }
    found
}

pub type ResizeFn = unsafe fn(ctx: *mut c_void, width: u32, height: u32);

pub struct WindowCallbackData {
    pub ctx: *mut c_void,
    pub on_resize: ResizeFn,
    pub internal_resize: bool,
}

unsafe extern "system" fn wnd_proc(hwnd: Hwnd, msg: u32, w_param: usize, l_param: isize) -> isize {
    unsafe {
        match msg {
            WM_CLOSE => {
                ShowWindow(hwnd, SW_HIDE);
                0
            }
            WM_SIZE => {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowCallbackData;
                if !ptr.is_null() {
                    let data = &*ptr;
                    if !data.internal_resize {
                        let w = (l_param & 0xFFFF) as u32;
                        let h = ((l_param >> 16) & 0xFFFF) as u32;
                        if w > 0 && h > 0 {
                            (data.on_resize)(data.ctx, w, h);
                        }
                    }
                }
                DefWindowProcW(hwnd, msg, w_param, l_param)
            }
            _ => DefWindowProcW(hwnd, msg, w_param, l_param),
        }
    }
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn ensure_class_registered() -> Vec<u16> {
    static INIT: Once = Once::new();
    let class_name = to_wide("AuraDawPluginWindow");

    INIT.call_once(|| unsafe {
        let h_inst = GetModuleHandleW(ptr::null());
        let wc = WndClassExW {
            cb_size: std::mem::size_of::<WndClassExW>() as u32,
            style: 0,
            lpfn_wnd_proc: Some(wnd_proc),
            cb_cls_extra: 0,
            cb_wnd_extra: 0,
            h_instance: h_inst,
            h_icon: ptr::null_mut(),
            h_cursor: LoadCursorW(ptr::null_mut(), IDC_ARROW as *const u16),
            hbr_background: 2 as *mut c_void,
            lpsz_menu_name: ptr::null(),
            lpsz_class_name: class_name.as_ptr(),
            h_icon_sm: ptr::null_mut(),
        };
        RegisterClassExW(&wc);
    });

    class_name
}

pub fn create_plugin_window(
    title: &str,
    client_w: u32,
    client_h: u32,
    resizable: bool,
    cb_data: Box<WindowCallbackData>,
) -> (Hwnd, Box<WindowCallbackData>) {
    let class_name = ensure_class_registered();
    let wide_title = to_wide(title);
    let owner_hwnd = find_daw_owner_hwnd();

    let mut style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN | WS_CLIPSIBLINGS;
    if resizable {
        style |= WS_THICKFRAME | WS_MAXIMIZEBOX;
    }

    let mut rect = Rect {
        left: 0,
        top: 0,
        right: client_w.max(200) as i32,
        bottom: client_h.max(120) as i32,
    };

    unsafe {
        AdjustWindowRectEx(&mut rect, style, 0, 0);
        let h_inst = GetModuleHandleW(ptr::null());
        let hwnd = CreateWindowExW(
            0,
            class_name.as_ptr(),
            wide_title.as_ptr(),
            style,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            rect.right - rect.left,
            rect.bottom - rect.top,
            owner_hwnd, // Владелец = главное окно Aura DAW (плагин всегда поверх DAW и без дубля в панели задач!)
            ptr::null_mut(),
            h_inst,
            ptr::null_mut(),
        );

        let raw_cb = Box::into_raw(cb_data);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, raw_cb as isize);
        let cb_box = Box::from_raw(raw_cb);
        (hwnd, cb_box)
    }
}

pub fn resize_client_area(hwnd: Hwnd, client_w: u32, client_h: u32, resizable: bool) {
    if hwnd.is_null() {
        return;
    }
    let mut style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_CLIPCHILDREN | WS_CLIPSIBLINGS;
    if resizable {
        style |= WS_THICKFRAME | WS_MAXIMIZEBOX;
    }
    let mut rect = Rect {
        left: 0,
        top: 0,
        right: client_w.max(200) as i32,
        bottom: client_h.max(120) as i32,
    };
    unsafe {
        let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowCallbackData;
        if !ptr.is_null() {
            (*ptr).internal_resize = true;
        }
        AdjustWindowRectEx(&mut rect, style, 0, 0);
        SetWindowPos(
            hwnd,
            ptr::null_mut(),
            0,
            0,
            rect.right - rect.left,
            rect.bottom - rect.top,
            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        if !ptr.is_null() {
            (*ptr).internal_resize = false;
        }
    }
}

pub fn show_plugin_window(hwnd: Hwnd) {
    if !hwnd.is_null() {
        unsafe {
            ShowWindow(hwnd, SW_SHOW);
            SetForegroundWindow(hwnd);
        }
    }
}

pub fn hide_plugin_window(hwnd: Hwnd) {
    if !hwnd.is_null() {
        unsafe {
            ShowWindow(hwnd, SW_HIDE);
        }
    }
}

pub fn destroy_plugin_window(hwnd: Hwnd) {
    if !hwnd.is_null() {
        unsafe {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            DestroyWindow(hwnd);
        }
    }
}