use std::ffi::c_void;
use std::ptr;
use std::sync::Once;

pub type Hwnd = *mut c_void;

const HEADER_H: i32 = 26;
const BORDER_PX: i32 = 1;
const CLOSE_BTN_W: i32 = 28;
const RESIZE_GRIP: i32 = 6;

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
struct PaintStruct {
    hdc: *mut c_void,
    f_erase: i32,
    rc_paint: Rect,
    f_restore: i32,
    f_inc_update: i32,
    rgb_reserved: [u8; 32],
}

#[repr(C)]
struct TrackMouseEventStruct {
    cb_size: u32,
    dw_flags: u32,
    hwnd_track: Hwnd,
    dw_hover_time: u32,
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

const CW_USEDEFAULT: i32 = 0x8000_0000u32 as i32;
const SW_HIDE: i32 = 0;
const SW_SHOW: i32 = 5;

const WM_SIZE: u32 = 0x0005;
const WM_PAINT: u32 = 0x000F;
const WM_CLOSE: u32 = 0x0010;
const WM_ERASEBKGND: u32 = 0x0014;
const WM_NCHITTEST: u32 = 0x0084;
const WM_MOUSEMOVE: u32 = 0x0200;
const WM_LBUTTONDOWN: u32 = 0x0201;
const WM_LBUTTONUP: u32 = 0x0202;
const WM_MOUSELEAVE: u32 = 0x02A3;

const HTCLIENT: isize = 1;
const HTCAPTION: isize = 2;
const HTLEFT: isize = 10;
const HTRIGHT: isize = 11;
const HTTOP: isize = 12;
const HTTOPLEFT: isize = 13;
const HTTOPRIGHT: isize = 14;
const HTBOTTOM: isize = 15;
const HTBOTTOMLEFT: isize = 16;
const HTBOTTOMRIGHT: isize = 17;

const GWLP_USERDATA: i32 = -21;
const GW_OWNER: u32 = 4;
const HWND_TOPMOST: Hwnd = (-1isize) as Hwnd;
const HWND_NOTOPMOST: Hwnd = (-2isize) as Hwnd;
const SWP_NOSIZE: u32 = 0x0001;
const SWP_NOMOVE: u32 = 0x0002;
const SWP_NOZORDER: u32 = 0x0004;
const SWP_NOACTIVATE: u32 = 0x0010;
const IDC_ARROW: usize = 32512;
const TME_LEAVE: u32 = 0x0000_0002;

const TRANSPARENT_BK: i32 = 1;
const DT_LEFT: u32 = 0x0000_0000;
const DT_CENTER: u32 = 0x0000_0001;
const DT_VCENTER: u32 = 0x0000_0004;
const DT_SINGLELINE: u32 = 0x0000_0020;
const DT_END_ELLIPSIS: u32 = 0x0000_8000;

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(lp_module_name: *const u16) -> *mut c_void;
    pub fn GetCurrentThreadId() -> u32;
}

#[link(name = "dwmapi")]
unsafe extern "system" {
    fn DwmSetWindowAttribute(
        hwnd: Hwnd,
        dw_attribute: u32,
        pv_attribute: *const c_void,
        cb_attribute: u32,
    ) -> i32;
}

#[link(name = "gdi32")]
unsafe extern "system" {
    fn CreateSolidBrush(color: u32) -> *mut c_void;
    fn DeleteObject(ho: *mut c_void) -> i32;
    fn SelectObject(hdc: *mut c_void, h: *mut c_void) -> *mut c_void;
    fn SetBkMode(hdc: *mut c_void, mode: i32) -> i32;
    fn SetTextColor(hdc: *mut c_void, color: u32) -> u32;
    fn CreateFontW(
        c_height: i32,
        c_width: i32,
        c_escapement: i32,
        c_orientation: i32,
        c_weight: i32,
        b_italic: u32,
        b_underline: u32,
        b_strike_out: u32,
        i_char_set: u32,
        i_out_precision: u32,
        i_clip_precision: u32,
        i_quality: u32,
        i_pitch_and_family: u32,
        psz_face_name: *const u16,
    ) -> *mut c_void;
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
    fn GetParent(hwnd: Hwnd) -> Hwnd;
    fn GetClassNameW(hwnd: Hwnd, lp_class_name: *mut u16, n_max_count: i32) -> i32;
    fn GetClientRect(hwnd: Hwnd, lp_rect: *mut Rect) -> i32;
    fn ScreenToClient(hwnd: Hwnd, lp_point: *mut Point) -> i32;
    fn BeginPaint(hwnd: Hwnd, lp_paint: *mut PaintStruct) -> *mut c_void;
    fn EndPaint(hwnd: Hwnd, lp_paint: *const PaintStruct) -> i32;
    fn FillRect(hdc: *mut c_void, lprc: *const Rect, hbr: *mut c_void) -> i32;
    fn DrawTextW(
        hdc: *mut c_void,
        lpch_text: *const u16,
        cch_text: i32,
        lprc: *mut Rect,
        format: u32,
    ) -> i32;
    fn InvalidateRect(hwnd: Hwnd, lp_rect: *const Rect, b_erase: i32) -> i32;
    fn TrackMouseEvent(lp_event_track: *mut TrackMouseEventStruct) -> i32;
    fn GetWindowTextLengthW(hwnd: Hwnd) -> i32;
    fn GetWindowTextW(hwnd: Hwnd, lp_string: *mut u16, n_max_count: i32) -> i32;
    fn GetSystemMetrics(n_index: i32) -> i32;
}

#[allow(dead_code)]
unsafe extern "system" fn find_daw_window_cb(hwnd: Hwnd, l_param: isize) -> i32 {
    unsafe {
        if IsWindowVisible(hwnd) != 0 && GetWindow(hwnd, GW_OWNER).is_null() {
            let mut buf = [0u16; 64];
            let len = GetClassNameW(hwnd, buf.as_mut_ptr(), 64) as usize;
            let cls = String::from_utf16_lossy(&buf[..len]);
            if cls != "AuraDawPluginFrame" && cls != "AuraDawPluginHost" {
                let out_ptr = l_param as *mut Hwnd;
                *out_ptr = hwnd;
                return 0;
            }
        }
        1
    }
}

#[allow(dead_code)]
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
    outer_hwnd: Hwnd,
    inner_hwnd: Hwnd,
    resizable: bool,
    close_hover: bool,
    close_down: bool,
    pinned: bool,
    pin_hover: bool,
    pin_down: bool,
}

impl WindowCallbackData {
    pub fn new(ctx: *mut c_void, on_resize: ResizeFn) -> Self {
        Self {
            ctx,
            on_resize,
            internal_resize: false,
            outer_hwnd: ptr::null_mut(),
            inner_hwnd: ptr::null_mut(),
            resizable: false,
            close_hover: false,
            close_down: false,
            pinned: false,
            pin_hover: false,
            pin_down: false,
        }
    }
}

#[inline]
fn close_rect(rc: &Rect) -> Rect {
    Rect {
        left: (rc.right - BORDER_PX - CLOSE_BTN_W).max(BORDER_PX),
        top: BORDER_PX,
        right: rc.right - BORDER_PX,
        bottom: HEADER_H,
    }
}

#[inline]
fn pin_rect(rc: &Rect) -> Rect {
    let c = close_rect(rc);
    Rect {
        left: (c.left - 34).max(BORDER_PX),
        top: BORDER_PX,
        right: c.left,
        bottom: HEADER_H,
    }
}

#[inline]
fn in_rect(r: &Rect, x: i32, y: i32) -> bool {
    x >= r.left && x < r.right && y >= r.top && y < r.bottom
}

#[inline]
fn rgb(r: u32, g: u32, b: u32) -> u32 {
    r | (g << 8) | (b << 16)
}

unsafe fn paint_frame(hwnd: Hwnd, data: *const WindowCallbackData) {
    unsafe {
        let mut ps: PaintStruct = std::mem::zeroed();
        let hdc = BeginPaint(hwnd, &mut ps);
        if hdc.is_null() {
            return;
        }

        let mut rc: Rect = std::mem::zeroed();
        GetClientRect(hwnd, &mut rc);

        let br_border = CreateSolidBrush(rgb(0x32, 0x3C, 0x52));
        let br_bg = CreateSolidBrush(rgb(0x14, 0x18, 0x22));
        let br_hdr = CreateSolidBrush(rgb(0x1D, 0x23, 0x31));
        let br_sep = CreateSolidBrush(rgb(0x2B, 0x34, 0x47));
        let br_dot = CreateSolidBrush(rgb(0x22, 0xD3, 0xEE));

        // 1px рамка вокруг всего окна
        FillRect(hdc, &rc, br_border);

        // Тело окна
        let body_rc = Rect {
            left: BORDER_PX,
            top: HEADER_H,
            right: rc.right - BORDER_PX,
            bottom: rc.bottom - BORDER_PX,
        };
        FillRect(hdc, &body_rc, br_bg);

        // Компактный тёмный заголовок
        let hdr_rc = Rect {
            left: BORDER_PX,
            top: BORDER_PX,
            right: rc.right - BORDER_PX,
            bottom: HEADER_H - 1,
        };
        FillRect(hdc, &hdr_rc, br_hdr);

        let sep_rc = Rect {
            left: BORDER_PX,
            top: HEADER_H - 1,
            right: rc.right - BORDER_PX,
            bottom: HEADER_H,
        };
        FillRect(hdc, &sep_rc, br_sep);

        // Индикатор-точка слева
        let dot_rc = Rect {
            left: 10,
            top: 10,
            right: 16,
            bottom: 16,
        };
        FillRect(hdc, &dot_rc, br_dot);

// Кнопка PIN и крестик справа
        let c_rc = close_rect(&rc);
        let p_rc = pin_rect(&rc);
        let hovered = !data.is_null() && (*data).close_hover;
        let pinned = !data.is_null() && (*data).pinned;
        let p_hov = !data.is_null() && (*data).pin_hover;

        if pinned {
            let br_pin = CreateSolidBrush(rgb(0x0E, 0x74, 0x90));
            FillRect(hdc, &p_rc, br_pin);
            DeleteObject(br_pin);
        } else if p_hov {
            let br_pin = CreateSolidBrush(rgb(0x2B, 0x34, 0x47));
            FillRect(hdc, &p_rc, br_pin);
            DeleteObject(br_pin);
        }

        if hovered {
            let br_close = CreateSolidBrush(rgb(0xBE, 0x12, 0x3C));
            FillRect(hdc, &c_rc, br_close);
            DeleteObject(br_close);
        }

        let font_face = to_wide("Segoe UI");
        let font = CreateFontW(
            -12, 0, 0, 0, 600, 0, 0, 0, 1, 0, 0, 5, 0, font_face.as_ptr(),
        );
        let old_font = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT_BK);

        // Название плагина
        let t_len = GetWindowTextLengthW(hwnd);
        if t_len > 0 {
            let mut t_buf = vec![0u16; (t_len as usize) + 1];
            let copied = GetWindowTextW(hwnd, t_buf.as_mut_ptr(), t_buf.len() as i32);
            if copied > 0 {
                SetTextColor(hdc, rgb(0xE2, 0xE8, 0xF0));
                let mut text_rc = Rect {
                    left: 23,
                    top: BORDER_PX,
                    right: p_rc.left - 6,
                    bottom: HEADER_H - 1,
                };
                DrawTextW(
                    hdc,
                    t_buf.as_ptr(),
                    copied,
                    &mut text_rc,
                    DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS,
                );
            }
        }

        // Текст кнопки PIN
        SetTextColor(
            hdc,
            if pinned || p_hov { rgb(0xFF, 0xFF, 0xFF) } else { rgb(0x64, 0x74, 0x8B) },
        );
        let pin_txt = to_wide("PIN");
        let mut pr = p_rc;
        DrawTextW(
            hdc,
            pin_txt.as_ptr(),
            3,
            &mut pr,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE,
        );

        // Символ крестика
        SetTextColor(
            hdc,
            if hovered { rgb(0xFF, 0xFF, 0xFF) } else { rgb(0x94, 0xA3, 0xB8) },
        );
        let close_txt = to_wide("✕");
        let mut x_rc = c_rc;
        DrawTextW(
            hdc,
            close_txt.as_ptr(),
            1,
            &mut x_rc,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE,
        );

        SelectObject(hdc, old_font);
        DeleteObject(font);
        DeleteObject(br_border);
        DeleteObject(br_bg);
        DeleteObject(br_hdr);
        DeleteObject(br_sep);
        DeleteObject(br_dot);
        EndPaint(hwnd, &ps);
    }
}

unsafe extern "system" fn frame_wnd_proc(
    hwnd: Hwnd,
    msg: u32,
    w_param: usize,
    l_param: isize,
) -> isize {
    unsafe {
        let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut WindowCallbackData;
        match msg {
            WM_ERASEBKGND => 1,
            WM_PAINT => {
                paint_frame(hwnd, ptr);
                0
            }
            WM_NCHITTEST => {
                let mut pt = Point {
                    x: (l_param as i16) as i32,
                    y: ((l_param >> 16) as i16) as i32,
                };
                ScreenToClient(hwnd, &mut pt);
                let mut rc: Rect = std::mem::zeroed();
                GetClientRect(hwnd, &mut rc);

                if !ptr.is_null() && (*ptr).resizable {
                    let left = pt.x < RESIZE_GRIP;
                    let right = pt.x >= rc.right - RESIZE_GRIP;
                    let top = pt.y < RESIZE_GRIP;
                    let bottom = pt.y >= rc.bottom - RESIZE_GRIP;
                    if top && left { return HTTOPLEFT; }
                    if top && right { return HTTOPRIGHT; }
                    if bottom && left { return HTBOTTOMLEFT; }
                    if bottom && right { return HTBOTTOMRIGHT; }
                    if left { return HTLEFT; }
                    if right { return HTRIGHT; }
                    if top { return HTTOP; }
                    if bottom { return HTBOTTOM; }
                }

let c_rc = close_rect(&rc);
                let p_rc = pin_rect(&rc);
                if in_rect(&c_rc, pt.x, pt.y) || in_rect(&p_rc, pt.x, pt.y) {
                    return HTCLIENT;
                }
                if pt.y >= 0 && pt.y < HEADER_H {
                    return HTCAPTION;
                }
                HTCLIENT
            }
            WM_MOUSEMOVE => {
                if !ptr.is_null() {
                    let x = (l_param as i16) as i32;
                    let y = ((l_param >> 16) as i16) as i32;
                    let mut rc: Rect = std::mem::zeroed();
                    GetClientRect(hwnd, &mut rc);
                    let hov = in_rect(&close_rect(&rc), x, y);
                    let p_hov = in_rect(&pin_rect(&rc), x, y);
                    if hov != (*ptr).close_hover || p_hov != (*ptr).pin_hover {
                        (*ptr).close_hover = hov;
                        (*ptr).pin_hover = p_hov;
                        if hov || p_hov {
                            let mut tme = TrackMouseEventStruct {
                                cb_size: std::mem::size_of::<TrackMouseEventStruct>() as u32,
                                dw_flags: TME_LEAVE,
                                hwnd_track: hwnd,
                                dw_hover_time: 0,
                            };
                            TrackMouseEvent(&mut tme);
                        }
                        InvalidateRect(hwnd, ptr::null(), 0);
                    }
                }
                0
            }
            WM_MOUSELEAVE => {
                if !ptr.is_null()
                    && ((*ptr).close_hover
                        || (*ptr).close_down
                        || (*ptr).pin_hover
                        || (*ptr).pin_down)
                {
                    (*ptr).close_hover = false;
                    (*ptr).close_down = false;
                    (*ptr).pin_hover = false;
                    (*ptr).pin_down = false;
                    InvalidateRect(hwnd, ptr::null(), 0);
                }
                0
            }
            WM_LBUTTONDOWN => {
                if !ptr.is_null() {
                    let x = (l_param as i16) as i32;
                    let y = ((l_param >> 16) as i16) as i32;
                    let mut rc: Rect = std::mem::zeroed();
                    GetClientRect(hwnd, &mut rc);
                    if in_rect(&close_rect(&rc), x, y) {
                        (*ptr).close_down = true;
                    } else if in_rect(&pin_rect(&rc), x, y) {
                        (*ptr).pin_down = true;
                    }
                }
                0
            }
            WM_LBUTTONUP => {
                if !ptr.is_null() {
                    let x = (l_param as i16) as i32;
                    let y = ((l_param >> 16) as i16) as i32;
                    let mut rc: Rect = std::mem::zeroed();
                    GetClientRect(hwnd, &mut rc);
                    if (*ptr).close_down {
                        (*ptr).close_down = false;
                        if in_rect(&close_rect(&rc), x, y) {
                            ShowWindow(hwnd, SW_HIDE);
                        }
                    } else if (*ptr).pin_down {
                        (*ptr).pin_down = false;
                        if in_rect(&pin_rect(&rc), x, y) {
                            (*ptr).pinned = !(*ptr).pinned;
                            SetWindowPos(
                                hwnd,
                                if (*ptr).pinned { HWND_TOPMOST } else { HWND_NOTOPMOST },
                                0,
                                0,
                                0,
                                0,
                                SWP_NOMOVE | SWP_NOSIZE,
                            );
                            InvalidateRect(hwnd, ptr::null(), 0);
                        }
                    }
                }
                0
            }
            WM_CLOSE => {
                ShowWindow(hwnd, SW_HIDE);
                0
            }
            WM_SIZE => {
                if !ptr.is_null() {
                    let data = &*ptr;
                    let w = (l_param & 0xFFFF) as i32;
                    let h = ((l_param >> 16) & 0xFFFF) as i32;
                    let inner_w = (w - BORDER_PX * 2).max(1);
                    let inner_h = (h - HEADER_H - BORDER_PX).max(1);

                    if !data.inner_hwnd.is_null() {
                        SetWindowPos(
                            data.inner_hwnd,
                            ptr::null_mut(),
                            BORDER_PX,
                            HEADER_H,
                            inner_w,
                            inner_h,
                            SWP_NOZORDER | SWP_NOACTIVATE,
                        );
                    }

                    InvalidateRect(hwnd, ptr::null(), 0);

                    if !data.internal_resize && inner_w > 0 && inner_h > 0 {
                        (data.on_resize)(data.ctx, inner_w as u32, inner_h as u32);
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
    unsafe { DefWindowProcW(hwnd, msg, w_param, l_param) }
}

fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn ensure_classes_registered() -> (Vec<u16>, Vec<u16>) {
    static INIT: Once = Once::new();
    let frame_cls = to_wide("AuraDawPluginFrame");
    let host_cls = to_wide("AuraDawPluginHost");

    INIT.call_once(|| unsafe {
        let h_inst = GetModuleHandleW(ptr::null());
        let cursor = LoadCursorW(ptr::null_mut(), IDC_ARROW as *const u16);

        let wc_frame = WndClassExW {
            cb_size: std::mem::size_of::<WndClassExW>() as u32,
            style: 0,
            lpfn_wnd_proc: Some(frame_wnd_proc),
            cb_cls_extra: 0,
            cb_wnd_extra: 0,
            h_instance: h_inst,
            h_icon: ptr::null_mut(),
            h_cursor: cursor,
            hbr_background: ptr::null_mut(),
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
    let total_w = inner_w + BORDER_PX * 2;
    let total_h = inner_h + HEADER_H + BORDER_PX;

    cb_data.resizable = resizable;

    unsafe {
        let screen_w = GetSystemMetrics(0).max(1280);
        let screen_h = GetSystemMetrics(1).max(720);
        let pos_x = ((screen_w - total_w) / 2).max(40);
        let pos_y = ((screen_h - total_h) / 2).max(40);

        let h_inst = GetModuleHandleW(ptr::null());
        let outer_hwnd = CreateWindowExW(
            WS_EX_TOOLWINDOW,
            frame_cls.as_ptr(),
            wide_title.as_ptr(),
            WS_POPUP | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            if pos_x > 0 { pos_x } else { CW_USEDEFAULT },
            if pos_y > 0 { pos_y } else { CW_USEDEFAULT },
            total_w,
            total_h,
            ptr::null_mut(),
            ptr::null_mut(),
            h_inst,
            ptr::null_mut(),
        );

        // Включаем нативное скругление Win11 (мягкая тень + 1px рамка)
        let corner_pref: u32 = 2; // DWMWCP_ROUND
        let _ = DwmSetWindowAttribute(
            outer_hwnd,
            33,
            &corner_pref as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        );

        let inner_hwnd = CreateWindowExW(
            0,
            host_cls.as_ptr(),
            ptr::null(),
            WS_CHILD | WS_VISIBLE | WS_CLIPCHILDREN | WS_CLIPSIBLINGS,
            BORDER_PX,
            HEADER_H,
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
    let total_w = inner_w + BORDER_PX * 2;
    let total_h = inner_h + HEADER_H + BORDER_PX;

    unsafe {
        let ptr = GetWindowLongPtrW(outer, GWLP_USERDATA) as *mut WindowCallbackData;
        if !ptr.is_null() {
            (*ptr).internal_resize = true;
            (*ptr).resizable = resizable;
        }
        SetWindowPos(
            outer,
            ptr::null_mut(),
            0,
            0,
            total_w,
            total_h,
            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        if !ptr.is_null() {
            (*ptr).internal_resize = false;
        }
    }
}

pub fn show_plugin_window(hwnd: Hwnd) {
    let outer = outer_for(hwnd);
    if !outer.is_null() {
        unsafe {
            ShowWindow(outer, SW_SHOW);
            SetWindowPos(
                outer,
                ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE,
            );
            SetForegroundWindow(outer);
        }
    }
}

pub fn hide_plugin_window(hwnd: Hwnd) {
    let outer = outer_for(hwnd);
    if !outer.is_null() {
        unsafe {
            ShowWindow(outer, SW_HIDE);
        }
    }
}

pub fn destroy_plugin_window(hwnd: Hwnd) {
    let outer = outer_for(hwnd);
    if !outer.is_null() {
        unsafe {
            SetWindowLongPtrW(outer, GWLP_USERDATA, 0);
            DestroyWindow(outer);
        }
    }
}