use std::ffi::{c_char, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;

use super::clap_ffi::{ClapEventNote, CLAP_EVENT_NOTE_ON};
use super::clap_host::DiscoveredPlugin;
use super::win32_window::{
    create_plugin_window, destroy_plugin_window, get_viewport_size, main_dpi_scale,
    resize_client_area, show_plugin_window, Hwnd, PluginGuiInfo, WindowCallbackData,
};

const MAX_FRAMES: usize = 4096;

#[repr(C)]
struct AuraVst3Handle {
    _private: [u8; 0],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct AuraVst3NoteEvent {
    time: u32,
    is_on: bool,
    key: u8,
    velocity: f32,
}

type AuraVst3ScanCb = unsafe extern "C" fn(
    user_data: *mut c_void,
    class_id: *const c_char,
    name: *const c_char,
    vendor: *const c_char,
    is_instrument: bool,
);

type AuraVst3ResizeCb = unsafe extern "C" fn(ctx: *mut c_void, width: u32, height: u32);

unsafe extern "C" {
    fn aura_vst3_inspect_file(
        path_utf8: *const c_char,
        cb: AuraVst3ScanCb,
        user_data: *mut c_void,
    );
    fn aura_vst3_load(
        path_utf8: *const c_char,
        class_id_utf8: *const c_char,
        sample_rate: f64,
        max_frames: i32,
        out_has_audio_in: *mut bool,
        out_has_audio_out: *mut bool,
    ) -> *mut AuraVst3Handle;
    fn aura_vst3_get_latency(handle: *mut AuraVst3Handle) -> u32;
    fn aura_vst3_take_latency_dirty(handle: *mut AuraVst3Handle) -> bool;
    fn aura_vst3_process(
        handle: *mut AuraVst3Handle,
        in_l: *const f32,
        in_r: *const f32,
        out_l: *mut f32,
        out_r: *mut f32,
        frames: i32,
        events: *const AuraVst3NoteEvent,
        event_count: i32,
        sample_rate: f64,
        bpm: f64,
        is_playing: bool,
        beat_pos: f64,
    );
    fn aura_vst3_prepare_gui(
        handle: *mut AuraVst3Handle,
        out_w: *mut u32,
        out_h: *mut u32,
        out_resizable: *mut bool,
    ) -> bool;
    fn aura_vst3_open_gui(
        handle: *mut AuraVst3Handle,
        hwnd: *mut c_void,
        scale_factor: f32,
        out_w: *mut u32,
        out_h: *mut u32,
        out_resizable: *mut bool,
        resize_cb: AuraVst3ResizeCb,
        resize_ctx: *mut c_void,
    ) -> bool;
    fn aura_vst3_resize_gui(
        handle: *mut AuraVst3Handle,
        io_width: *mut u32,
        io_height: *mut u32,
    );
    fn aura_vst3_destroy(handle: *mut AuraVst3Handle);
    fn aura_vst3_get_state(handle: *mut AuraVst3Handle, out_len: *mut i32) -> *mut u8;
    fn aura_vst3_set_state(handle: *mut AuraVst3Handle, data: *const u8, len: i32) -> bool;
    fn aura_vst3_free_buf(ptr: *mut u8);
    fn aura_vst3_set_sample_rate(handle: *mut AuraVst3Handle, sample_rate: f64) -> bool;
    fn aura_vst3_poll_last_touched(
        handle: *mut AuraVst3Handle,
        last_seen_seq: u32,
        out_seq: *mut u32,
        out_param_id: *mut u32,
        out_val: *mut f64,
        out_name_buf: *mut c_char,
        name_buf_cap: i32,
    ) -> bool;
    fn aura_vst3_set_param_rt(handle: *mut AuraVst3Handle, param_id: u32, value: f64);
    fn aura_vst3_sync_gui_params(handle: *mut AuraVst3Handle);
}

struct ScanCtx {
    path: String,
    items: Vec<DiscoveredPlugin>,
}

unsafe extern "C" fn on_scan_class(
    user_data: *mut c_void,
    class_id: *const c_char,
    name: *const c_char,
    vendor: *const c_char,
    is_instrument: bool,
) {
    unsafe {
        if user_data.is_null() || class_id.is_null() {
            return;
        }
        let ctx = &mut *(user_data as *mut ScanCtx);
        let id = CStr::from_ptr(class_id).to_string_lossy().into_owned();
        let name_str = if name.is_null() {
            id.clone()
        } else {
            CStr::from_ptr(name).to_string_lossy().into_owned()
        };
        let vendor_str = if vendor.is_null() {
            String::new()
        } else {
            CStr::from_ptr(vendor).to_string_lossy().into_owned()
        };

        ctx.items.push(DiscoveredPlugin {
            format: "VST3".into(),
            path: ctx.path.clone(),
            id,
            name: name_str,
            vendor: vendor_str,
            is_instrument,
        });
    }
}

pub fn inspect_vst3_file(path: &Path) -> Vec<DiscoveredPlugin> {
    let path_str = path.to_string_lossy().into_owned();
    let Ok(c_path) = CString::new(path_str.as_bytes()) else {
        return vec![];
    };
    let mut ctx = ScanCtx {
        path: path_str,
        items: Vec::new(),
    };
    unsafe {
        aura_vst3_inspect_file(
            c_path.as_ptr(),
            on_scan_class,
            &mut ctx as *mut ScanCtx as *mut c_void,
        );
    }
    ctx.items
}

pub fn collect_vst3_targets() -> Vec<PathBuf> {
    let mut dirs = vec![PathBuf::from(r"C:\Program Files\Common Files\VST3")];
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local_app).join(r"Programs\Common\VST3"));
    }

    let mut targets = Vec::new();
    for dir in dirs {
        collect_vst3_recursive(&dir, &mut targets);
    }
    targets
}

fn collect_vst3_recursive(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) == Some("vst3") {
            out.push(p);
        } else if p.is_dir() {
            collect_vst3_recursive(&p, out);
        }
    }
}

pub struct Vst3AudioProcessor {
    pub instance_id: u64,
    pub is_instrument: bool,
    pub bypass: bool,
    pub latency_samples: Arc<AtomicU32>,
    pub has_audio_in: bool,
    handle: *mut AuraVst3Handle,
    pub in_l: Vec<f32>,
    pub in_r: Vec<f32>,
    pub out_l: Vec<f32>,
    pub out_r: Vec<f32>,
    note_scratch: [AuraVst3NoteEvent; 64],
    last_sent_params: [(u32, f64); 64],
    last_sent_count: usize,
}

unsafe impl Send for Vst3AudioProcessor {}

impl Vst3AudioProcessor {
    pub fn latency_samples(&self) -> u32 {
        self.latency_samples.load(Ordering::Relaxed)
    }

    pub fn is_bypassed(&self) -> bool {
        self.bypass
    }

    pub fn set_param_rt(&mut self, param_id: u32, value: f64) {
        if self.handle.is_null() {
            return;
        }
        let v = value.clamp(0.0, 1.0);
        for i in 0..self.last_sent_count {
            if self.last_sent_params[i].0 == param_id {
                if (self.last_sent_params[i].1 - v).abs() < 0.0005 {
                    return;
                }
                self.last_sent_params[i].1 = v;
                unsafe {
                    aura_vst3_set_param_rt(self.handle, param_id, v);
                }
                return;
            }
        }
        if self.last_sent_count < 64 {
            self.last_sent_params[self.last_sent_count] = (param_id, v);
            self.last_sent_count += 1;
        }
        unsafe {
            aura_vst3_set_param_rt(self.handle, param_id, v);
        }
    }

    pub fn process(
        &mut self,
        frames: usize,
        notes: &[ClapEventNote],
        sample_rate: f32,
        bpm: f32,
        is_playing: bool,
        beat_pos: f64,
    ) {
        if self.handle.is_null() {
            return;
        }
        let frames = frames.min(MAX_FRAMES);
        self.out_l[..frames].fill(0.0);
        self.out_r[..frames].fill(0.0);

        let count = notes.len().min(64);
        for (i, n) in notes.iter().take(count).enumerate() {
            self.note_scratch[i] = AuraVst3NoteEvent {
                time: n.header.time,
                is_on: n.header.type_ == CLAP_EVENT_NOTE_ON,
                key: n.key as u8,
                velocity: n.velocity as f32,
            };
        }

        unsafe {
            aura_vst3_process(
                self.handle,
                self.in_l.as_ptr(),
                self.in_r.as_ptr(),
                self.out_l.as_mut_ptr(),
                self.out_r.as_mut_ptr(),
                frames as i32,
                self.note_scratch.as_ptr(),
                count as i32,
                sample_rate as f64,
                bpm as f64,
                is_playing,
                beat_pos,
            );
        }
    }
}

struct Vst3GuiBox {
    handle: *mut AuraVst3Handle,
    hwnd: Hwnd,
    resizable: bool,
}

unsafe extern "C" fn on_plugin_resize_req(ctx: *mut c_void, width: u32, height: u32) {
    unsafe {
        if ctx.is_null() {
            return;
        }
        let g = &*(ctx as *const Vst3GuiBox);
        if !g.hwnd.is_null() {
            resize_client_area(g.hwnd, width, height, g.resizable);
        }
    }
}

unsafe fn on_win32_resize_vst3(ctx: *mut c_void, width: u32, height: u32) -> (u32, u32) {
    unsafe {
        if ctx.is_null() {
            return (width, height);
        }
        let g = &*(ctx as *const Vst3GuiBox);
        let mut w = width;
        let mut h = height;
        if g.resizable && !g.handle.is_null() {
            aura_vst3_resize_gui(g.handle, &mut w, &mut h);
        }
        (w, h)
    }
}

pub struct Vst3MainPlugin {
    pub instance_id: u64,
    pub name: String,
    pub is_instrument: bool,
    pub latency_samples: Arc<AtomicU32>,
    handle: *mut AuraVst3Handle,
    gui_box: Box<Vst3GuiBox>,
    gui_created: bool,
    last_w: u32,
    last_h: u32,
    win_cb_box: Option<Box<WindowCallbackData>>,
    latency_poll_tick: u32,
    last_polled_seq: u32,
}

impl Vst3MainPlugin {
    pub fn tick_main_thread(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                aura_vst3_sync_gui_params(self.handle);
            }
            self.latency_poll_tick = self.latency_poll_tick.wrapping_add(1);
            if unsafe { aura_vst3_take_latency_dirty(self.handle) }
                || (self.latency_poll_tick % 32 == 0)
            {
                let lat = unsafe { aura_vst3_get_latency(self.handle) };
                self.latency_samples.store(lat, Ordering::Relaxed);
            }
        }
    }

    pub fn load_on_main_thread(
        instance_id: u64,
        path: &str,
        class_id: &str,
        name: &str,
        is_instrument: bool,
        sample_rate: u32,
    ) -> Result<(Self, Vst3AudioProcessor), String> {
        let c_path = CString::new(path).map_err(|_| "Invalid path")?;
        let c_id = CString::new(class_id).map_err(|_| "Invalid class id")?;
        let mut has_in = !is_instrument;
        let mut has_out = true;

        let handle = unsafe {
            aura_vst3_load(
                c_path.as_ptr(),
                c_id.as_ptr(),
                sample_rate as f64,
                MAX_FRAMES as i32,
                &mut has_in,
                &mut has_out,
            )
        };

        if handle.is_null() {
            return Err(format!("Не удалось загрузить VST3 плагин «{name}»"));
        }

        let init_lat = unsafe { aura_vst3_get_latency(handle) };
        let latency_samples = Arc::new(AtomicU32::new(init_lat));

        let proc_handle = Vst3AudioProcessor {
            instance_id,
            is_instrument,
            bypass: false,
            latency_samples: Arc::clone(&latency_samples),
            has_audio_in: has_in,
            handle,
            in_l: vec![0.0; MAX_FRAMES],
            in_r: vec![0.0; MAX_FRAMES],
            out_l: vec![0.0; MAX_FRAMES],
            out_r: vec![0.0; MAX_FRAMES],
            note_scratch: [AuraVst3NoteEvent {
                time: 0,
                is_on: false,
                key: 60,
                velocity: 0.0,
            }; 64],
            last_sent_params: [(0, -1.0); 64],
            last_sent_count: 0,
        };

        let main_plugin = Self {
            instance_id,
            name: name.to_string(),
            is_instrument,
            latency_samples,
            handle,
            gui_box: Box::new(Vst3GuiBox {
                handle,
                hwnd: ptr::null_mut(),
                resizable: false,
            }),
            gui_created: false,
            last_w: 800,
            last_h: 520,
            win_cb_box: None,
            latency_poll_tick: 0,
            last_polled_seq: 0,
        };

        Ok((main_plugin, proc_handle))
    }

    pub fn poll_last_touched(&mut self) -> Option<(u32, String, f64)> {
        if self.handle.is_null() {
            return None;
        }
        let mut seq = 0u32;
        let mut param_id = 0u32;
        let mut val = 0.0f64;
        let mut name_buf = [0 as c_char; 128];

        let ok = unsafe {
            aura_vst3_poll_last_touched(
                self.handle,
                self.last_polled_seq,
                &mut seq,
                &mut param_id,
                &mut val,
                name_buf.as_mut_ptr(),
                128,
            )
        };
        if !ok || seq == 0 || seq == self.last_polled_seq {
            return None;
        }
        self.last_polled_seq = seq;

        let raw_name = unsafe { CStr::from_ptr(name_buf.as_ptr()).to_string_lossy().into_owned() };
        let clean_name = if raw_name.trim().is_empty() {
            format!("Param #{param_id}")
        } else {
            raw_name
        };
        Some((param_id, clean_name, val))
    }

    pub fn open_gui(&mut self) -> Result<PluginGuiInfo, String> {
        if self.gui_created && !self.gui_box.hwnd.is_null() {
            let (w, h, resizable) = get_viewport_size(self.instance_id)
                .unwrap_or((self.last_w, self.last_h, self.gui_box.resizable));
            self.last_w = w;
            self.last_h = h;
            show_plugin_window(self.gui_box.hwnd);
            return Ok(PluginGuiInfo {
                instance_id: self.instance_id,
                name: self.name.clone(),
                width: w,
                height: h,
                resizable,
                is_instrument: self.is_instrument,
            });
        }

        let mut w = 800u32;
        let mut h = 520u32;
        let mut resizable = false;
        if !unsafe { aura_vst3_prepare_gui(self.handle, &mut w, &mut h, &mut resizable) } {
            return Err("VST3 плагин не предоставил Win32 GUI".into());
        }
        w = w.max(200);
        h = h.max(120);

        let cb_data = Box::new(WindowCallbackData::new(
            &mut *self.gui_box as *mut Vst3GuiBox as *mut c_void,
            on_win32_resize_vst3,
        ));

        let (hwnd, cb_box) =
            create_plugin_window(self.instance_id, &self.name, w, h, resizable, cb_data);
        self.gui_box.hwnd = hwnd;
        self.gui_box.resizable = resizable;
        self.win_cb_box = Some(cb_box);

        let mut post_w = w;
        let mut post_h = h;
        let mut post_res = resizable;
        let dpi_scale = main_dpi_scale() as f32;

        let ok = unsafe {
            aura_vst3_open_gui(
                self.handle,
                hwnd,
                dpi_scale,
                &mut post_w,
                &mut post_h,
                &mut post_res,
                on_plugin_resize_req,
                &mut *self.gui_box as *mut Vst3GuiBox as *mut c_void,
            )
        };

        if !ok {
            self.gui_box.hwnd = ptr::null_mut();
            self.win_cb_box = None;
            destroy_plugin_window(hwnd);
            return Err("Не удалось встроить GUI VST3 плагина".into());
        }

        self.gui_created = true;
        self.last_w = post_w.max(200);
        self.last_h = post_h.max(120);
        self.gui_box.resizable = post_res;

        if self.last_w != w || self.last_h != h || post_res != resizable {
            resize_client_area(hwnd, self.last_w, self.last_h, post_res);
        }
        show_plugin_window(hwnd);
        eprintln!(
            "[VST3 GUI] '{}' id={} size={}x{} resizable={}",
            self.name, self.instance_id, self.last_w, self.last_h, post_res
        );

        Ok(PluginGuiInfo {
            instance_id: self.instance_id,
            name: self.name.clone(),
            width: self.last_w,
            height: self.last_h,
            resizable: post_res,
            is_instrument: self.is_instrument,
        })
    }

    pub fn get_state(&self) -> Option<Vec<u8>> {
        if self.handle.is_null() {
            return None;
        }
        let mut len: i32 = 0;
        let ptr = unsafe { aura_vst3_get_state(self.handle, &mut len) };
        if ptr.is_null() || len <= 0 {
            return None;
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
        let out = slice.to_vec();
        unsafe { aura_vst3_free_buf(ptr) };
        Some(out)
    }

    pub fn set_state(&self, data: &[u8]) -> bool {
        if self.handle.is_null() || data.is_empty() {
            return false;
        }
        let ok = unsafe { aura_vst3_set_state(self.handle, data.as_ptr(), data.len() as i32) };
        if ok {
            let lat = unsafe { aura_vst3_get_latency(self.handle) };
            self.latency_samples.store(lat, Ordering::Relaxed);
        }
        ok
    }

    pub fn set_sample_rate(&self, sample_rate: u32) -> bool {
        if self.handle.is_null() {
            return false;
        }
        let ok = unsafe { aura_vst3_set_sample_rate(self.handle, sample_rate as f64) };
        if ok {
            let lat = unsafe { aura_vst3_get_latency(self.handle) };
            self.latency_samples.store(lat, Ordering::Relaxed);
        }
        ok
    }

    pub fn shutdown_on_main_thread(mut self) {
        unsafe {
            aura_vst3_destroy(self.handle);
        }
        self.handle = ptr::null_mut();
        if !self.gui_box.hwnd.is_null() {
            destroy_plugin_window(self.gui_box.hwnd);
            self.gui_box.hwnd = ptr::null_mut();
        }
    }
}