use std::ffi::{c_char, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::ThreadId;

use libloading::Library;
use serde::{Deserialize, Serialize};

use super::clap_ffi::*;
use super::win32_window::{
    create_plugin_window, destroy_plugin_window, hide_plugin_window, resize_client_area,
    show_plugin_window, GetCurrentThreadId, Hwnd, PluginGuiInfo, WindowCallbackData,
};

const MAX_FRAMES: usize = 4096;
const MAX_INPUT_EVENT_PTRS: usize = 128;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiscoveredPlugin {
    pub path: String,
    pub id: String,
    pub name: String,
    pub vendor: String,
    pub is_instrument: bool,
    pub format: String,
}

fn cstr_to_string(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() }
}

pub fn collect_clap_targets() -> Vec<PathBuf> {
    let mut dirs = vec![PathBuf::from(r"C:\Program Files\Common Files\CLAP")];
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        dirs.push(PathBuf::from(local_app).join(r"Programs\Common\CLAP"));
    }

    let mut files = Vec::new();
    for dir in dirs {
        collect_clap_files(&dir, &mut files);
    }
    files
}

/// Сканирует стандартные папки CLAP на Windows.
#[allow(dead_code)]
pub fn scan_clap_plugins() -> Vec<DiscoveredPlugin> {
    let files = collect_clap_targets();

    let mut found = Vec::new();
    for path in files {
        if let Ok(mut items) = inspect_clap_file(&path) {
            found.append(&mut items);
        }
    }
    found.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    found
}

fn collect_clap_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_clap_files(&p, out);
        } else if p.extension().and_then(|e| e.to_str()) == Some("clap") {
            out.push(p);
        }
    }
}

pub fn inspect_clap_file(path: &Path) -> Result<Vec<DiscoveredPlugin>, String> {
    unsafe {
        let lib = Library::new(path).map_err(|e| format!("Load error: {e}"))?;
        let entry_sym: libloading::Symbol<*const ClapPluginEntry> =
            lib.get(b"clap_entry\0").map_err(|e| format!("Missing clap_entry: {e}"))?;

        let entry = *entry_sym;
        if entry.is_null() {
            return Err("Null clap_entry".into());
        }

        let path_cstr = CString::new(path.to_string_lossy().as_bytes()).unwrap_or_default();
        if let Some(init_fn) = (*entry).init {
            if !init_fn(path_cstr.as_ptr()) {
                return Err("clap_entry.init failed".into());
            }
        }

        let mut list = Vec::new();
        let factory_id = CString::new("clap.plugin-factory").unwrap();
        if let Some(get_factory) = (*entry).get_factory {
            let factory_ptr = get_factory(factory_id.as_ptr()) as *const ClapPluginFactory;
            if !factory_ptr.is_null() {
                let count = (*factory_ptr)
                    .get_plugin_count
                    .map(|f| f(factory_ptr))
                    .unwrap_or(0);

                for i in 0..count {
                    let desc = (*factory_ptr)
                        .get_plugin_descriptor
                        .map(|f| f(factory_ptr, i))
                        .unwrap_or(ptr::null());
                    if desc.is_null() {
                        continue;
                    }

                    let id = cstr_to_string((*desc).id);
                    let name = cstr_to_string((*desc).name);
                    let vendor = cstr_to_string((*desc).vendor);

                    let mut is_instrument = false;
                    if !(*desc).features.is_null() {
                        let mut f_ptr = (*desc).features;
                        for _ in 0..32 {
                            if (*f_ptr).is_null() {
                                break;
                            }
                            let feat = cstr_to_string(*f_ptr);
                            if feat == "instrument" {
                                is_instrument = true;
                            }
                            f_ptr = f_ptr.add(1);
                        }
                    }

                    let display_name = if name.is_empty() {
                        id.clone()
                    } else {
                        name
                    };
                    if !id.is_empty() {
                        list.push(DiscoveredPlugin {
                            path: path.to_string_lossy().into_owned(),
                            id,
                            name: display_name,
                            vendor,
                            is_instrument,
                            format: "CLAP".into(),
                        });
                    }
                }
            }
        }

        if let Some(deinit_fn) = (*entry).deinit {
            deinit_fn();
        }

        Ok(list)
    }
}

/// Внутреннее состояние хоста для одного плагина (живёт по стабильному адресу в Heap).
pub struct ClapHostBox {
    pub host: ClapHost,
    pub host_params: ClapHostParams,
    pub host_gui: ClapHostGui,
    pub host_thread_check: ClapHostThreadCheck,
    pub host_log: ClapHostLog,
    pub host_latency: ClapHostLatency,
    pub main_thread_id: ThreadId,
    pub audio_thread_os_id: AtomicU32,
    pub pending_callback: AtomicBool,
    pub needs_restart: AtomicBool,
    pub latency_dirty: AtomicBool,
    pub last_param_seq: AtomicU32,
    pub last_param_id: AtomicU32,
    pub last_param_val_bits: AtomicU64,
    pub plugin: *const ClapPlugin,
    pub hwnd: Hwnd,
    pub resizable: bool,
}

unsafe extern "C" fn host_get_extension(
    host: *const ClapHost,
    ext_id: *const c_char,
) -> *const c_void {
    unsafe {
        if host.is_null() || ext_id.is_null() {
            return ptr::null();
        }
        let box_ptr = (*host).host_data as *const ClapHostBox;
        if box_ptr.is_null() {
            return ptr::null();
        }
        let id = CStr::from_ptr(ext_id).to_bytes();
        match id {
            b"clap.params" => &(*box_ptr).host_params as *const ClapHostParams as *const c_void,
            b"clap.gui" => &(*box_ptr).host_gui as *const ClapHostGui as *const c_void,
            b"clap.thread-check" => {
                &(*box_ptr).host_thread_check as *const ClapHostThreadCheck as *const c_void
            }
            b"clap.log" => &(*box_ptr).host_log as *const ClapHostLog as *const c_void,
            b"clap.latency" => &(*box_ptr).host_latency as *const ClapHostLatency as *const c_void,
            _ => ptr::null(),
        }
    }
}

unsafe extern "C" fn host_latency_changed(host: *const ClapHost) {
    unsafe {
        if host.is_null() {
            return;
        }
        let box_ptr = (*host).host_data as *const ClapHostBox;
        if !box_ptr.is_null() {
            (*box_ptr).latency_dirty.store(true, Ordering::Release);
        }
    }
}

unsafe extern "C" fn host_request_callback(host: *const ClapHost) {
    unsafe {
        if !host.is_null() {
            let box_ptr = (*host).host_data as *const ClapHostBox;
            if !box_ptr.is_null() {
                (*box_ptr).pending_callback.store(true, Ordering::Release);
            }
        }
    }
}

unsafe extern "C" fn host_noop(_host: *const ClapHost) {}

unsafe extern "C" fn host_gui_resize_hints_changed(_host: *const ClapHost) {}

unsafe extern "C" fn host_gui_request_resize(
    host: *const ClapHost,
    width: u32,
    height: u32,
) -> bool {
    unsafe {
        if host.is_null() {
            return false;
        }
        let box_ptr = (*host).host_data as *const ClapHostBox;
        if !box_ptr.is_null() && !(*box_ptr).hwnd.is_null() {
            resize_client_area((*box_ptr).hwnd, width, height, (*box_ptr).resizable);
            return true;
        }
        false
    }
}

unsafe extern "C" fn host_gui_request_show(host: *const ClapHost) -> bool {
    unsafe {
        if host.is_null() {
            return false;
        }
        let box_ptr = (*host).host_data as *const ClapHostBox;
        if !box_ptr.is_null() && !(*box_ptr).hwnd.is_null() {
            show_plugin_window((*box_ptr).hwnd);
            return true;
        }
        false
    }
}

unsafe extern "C" fn host_gui_request_hide(host: *const ClapHost) -> bool {
    unsafe {
        if host.is_null() {
            return false;
        }
        let box_ptr = (*host).host_data as *const ClapHostBox;
        if !box_ptr.is_null() && !(*box_ptr).hwnd.is_null() {
            hide_plugin_window((*box_ptr).hwnd);
            return true;
        }
        false
    }
}

unsafe extern "C" fn host_gui_closed(_host: *const ClapHost, _was_destroyed: bool) {}

unsafe extern "C" fn thread_is_main(host: *const ClapHost) -> bool {
    unsafe {
        if host.is_null() {
            return false;
        }
        let box_ptr = (*host).host_data as *const ClapHostBox;
        if box_ptr.is_null() {
            return false;
        }
        std::thread::current().id() == (*box_ptr).main_thread_id
    }
}

unsafe extern "C" fn thread_is_audio(host: *const ClapHost) -> bool {
    unsafe {
        if host.is_null() {
            return false;
        }
        let box_ptr = (*host).host_data as *const ClapHostBox;
        if box_ptr.is_null() {
            return false;
        }
        let recorded = (*box_ptr).audio_thread_os_id.load(Ordering::Relaxed);
        recorded != 0 && recorded == GetCurrentThreadId()
    }
}

unsafe extern "C" fn host_log(_host: *const ClapHost, _severity: i32, msg: *const c_char) {
    if !msg.is_null() {
        eprintln!("[CLAP Plugin Log] {}", cstr_to_string(msg));
    }
}

unsafe fn on_win32_resize(ctx: *mut c_void, width: u32, height: u32) -> (u32, u32) {
    unsafe {
        let box_ptr = ctx as *mut ClapHostBox;
        if box_ptr.is_null() || (*box_ptr).plugin.is_null() || !(*box_ptr).resizable {
            return (width, height);
        }
        let plugin = (*box_ptr).plugin;
        let gui_ext_id = CString::new("clap.gui").unwrap();
        let mut w = width;
        let mut h = height;
        if let Some(get_ext) = (*plugin).get_extension {
            let gui = get_ext(plugin, gui_ext_id.as_ptr()) as *const ClapPluginGui;
            if !gui.is_null() {
                if let Some(adjust) = (*gui).adjust_size {
                    let _ = adjust(plugin, &mut w, &mut h);
                }
                if let Some(set_size) = (*gui).set_size {
                    set_size(plugin, w, h);
                }
            }
        }
        (w, h)
    }
}

/// Часть плагина для RT-аудиопотока (никаких аллокаций и мьютексов!).
#[allow(dead_code)]
pub struct ClapAudioProcessor {
    pub instance_id: u64,
    pub name: String,
    pub is_instrument: bool,
    pub bypass: bool,
    pub has_audio_in: bool,
    pub has_audio_out: bool,
    pub latency_samples: Arc<AtomicU32>,
    plugin: *const ClapPlugin,
    audio_thread_os_id: *const AtomicU32,
    needs_restart: *const AtomicBool,
    host_box_ptr: *mut ClapHostBox,
    param_ranges: Vec<(u32, f64, f64, *mut c_void)>,
    pending_param_events: [ClapEventParamValue; 64],
    pending_param_count: usize,
    last_sent_params: [(u32, f64); 64],
    last_sent_count: usize,
    is_processing: bool,
    pub in_l: Vec<f32>,
    pub in_r: Vec<f32>,
    pub out_l: Vec<f32>,
    pub out_r: Vec<f32>,
    in_ptrs: [*mut f32; 2],
    out_ptrs: [*mut f32; 2],
}

unsafe impl Send for ClapAudioProcessor {}

struct CombinedEventListCtx {
    ptrs: [*const ClapEventHeader; MAX_INPUT_EVENT_PTRS],
    count: u32,
}

unsafe extern "C" fn ev_size(list: *const ClapInputEvents) -> u32 {
    unsafe {
        if list.is_null() || (*list).ctx.is_null() {
            return 0;
        }
        let ctx = &*((*list).ctx as *const CombinedEventListCtx);
        ctx.count
    }
}

unsafe extern "C" fn ev_get(list: *const ClapInputEvents, index: u32) -> *const ClapEventHeader {
    unsafe {
        if list.is_null() || (*list).ctx.is_null() {
            return ptr::null();
        }
        let ctx = &*((*list).ctx as *const CombinedEventListCtx);
        let idx = index as usize;
        if idx < ctx.count as usize {
            ctx.ptrs[idx]
        } else {
            ptr::null()
        }
    }
}

unsafe extern "C" fn ev_out_try_push(
    list: *const ClapOutputEvents,
    event: *const ClapEventHeader,
) -> bool {
    unsafe {
        if !list.is_null() && !event.is_null() && !(*list).ctx.is_null() {
            let ev = &*event;
            if ev.space_id == 0 && ev.type_ == CLAP_EVENT_PARAM_VALUE {
                let pev = &*(event as *const ClapEventParamValue);
                let hb = &*((*list).ctx as *const ClapHostBox);
                hb.last_param_id.store(pev.param_id, Ordering::Relaxed);
                hb.last_param_val_bits
                    .store(pev.value.to_bits(), Ordering::Relaxed);
                hb.last_param_seq.fetch_add(1, Ordering::Release);
            }
        }
        true
    }
}

impl ClapAudioProcessor {
    pub fn latency_samples(&self) -> u32 {
        self.latency_samples.load(Ordering::Relaxed)
    }

    pub fn is_bypassed(&self) -> bool {
        self.bypass
    }

    pub fn set_param_rt(&mut self, param_id: u32, norm_val: f64) {
        let norm = norm_val.clamp(0.0, 1.0);
        // Не спамим одинаковым значением на каждом буфере
        for i in 0..self.last_sent_count {
            if self.last_sent_params[i].0 == param_id {
                if (self.last_sent_params[i].1 - norm).abs() < 0.0005 {
                    return;
                }
                self.last_sent_params[i].1 = norm;
                break;
            }
        }
        if !self.last_sent_params[..self.last_sent_count]
            .iter()
            .any(|x| x.0 == param_id)
        {
            if self.last_sent_count < 64 {
                self.last_sent_params[self.last_sent_count] = (param_id, norm);
                self.last_sent_count += 1;
            }
        }

        if self.pending_param_count >= self.pending_param_events.len() {
            return;
        }
        let (min_v, max_v, cookie) = self
            .param_ranges
            .iter()
            .find(|r| r.0 == param_id)
            .map(|r| (r.1, r.2, r.3))
            .unwrap_or((0.0, 1.0, ptr::null_mut()));
        let plain = min_v + norm * (max_v - min_v);
        self.pending_param_events[self.pending_param_count] = ClapEventParamValue {
            header: ClapEventHeader {
                size: std::mem::size_of::<ClapEventParamValue>() as u32,
                time: 0,
                space_id: 0,
                type_: CLAP_EVENT_PARAM_VALUE,
                flags: 0,
            },
            param_id,
            cookie,
            note_id: -1,
            port_index: -1,
            channel: -1,
            key: -1,
            value: plain,
        };
        self.pending_param_count += 1;
    }

    pub fn ensure_stopped(&mut self) {
        if self.is_processing {
            unsafe {
                if let Some(stop_fn) = (*self.plugin).stop_processing {
                    stop_fn(self.plugin);
                }
            }
            self.is_processing = false;
        }
    }

    pub fn process(
        &mut self,
        frames: usize,
        notes: &[ClapEventNote],
        bpm: f32,
        is_playing: bool,
        beat_pos: f64,
        loop_range: Option<(f64, f64)>,
    ) {
        let frames = frames.min(MAX_FRAMES);
        unsafe {
            if (*self.needs_restart).swap(false, Ordering::AcqRel) {
                self.is_processing = false;
            }
            (*self.audio_thread_os_id).store(GetCurrentThreadId(), Ordering::Relaxed);

            if !self.is_processing {
                if let Some(start_fn) = (*self.plugin).start_processing {
                    if !start_fn(self.plugin) {
                        self.pending_param_count = 0;
                        return;
                    }
                }
                self.is_processing = true;
            }

            self.out_l[..frames].fill(0.0);
            self.out_r[..frames].fill(0.0);

            self.in_ptrs[0] = self.in_l.as_mut_ptr();
            self.in_ptrs[1] = self.in_r.as_mut_ptr();
            self.out_ptrs[0] = self.out_l.as_mut_ptr();
            self.out_ptrs[1] = self.out_r.as_mut_ptr();

            let in_buf = ClapAudioBuffer {
                data32: self.in_ptrs.as_mut_ptr(),
                data64: ptr::null_mut(),
                channel_count: 2,
                latency: 0,
                constant_mask: 0,
            };
            let out_buf = ClapAudioBuffer {
                data32: self.out_ptrs.as_mut_ptr(),
                data64: ptr::null_mut(),
                channel_count: 2,
                latency: 0,
                constant_mask: 0,
            };

            let param_count = self.pending_param_count.min(self.pending_param_events.len());
            let max_notes = MAX_INPUT_EVENT_PTRS.saturating_sub(param_count).min(64);
            let note_count = notes.len().min(max_notes);

            let mut note_storage = [ClapEventNote {
                header: ClapEventHeader {
                    size: std::mem::size_of::<ClapEventNote>() as u32,
                    time: 0,
                    space_id: 0,
                    type_: CLAP_EVENT_NOTE_ON,
                    flags: 0,
                },
                note_id: -1,
                port_index: 0,
                channel: 0,
                key: 0,
                velocity: 0.0,
            }; 64];

            let mut ev_ctx = CombinedEventListCtx {
                ptrs: [ptr::null(); MAX_INPUT_EVENT_PTRS],
                count: 0,
            };

            let mut total = 0usize;
            for (i, n) in notes.iter().take(note_count).enumerate() {
                note_storage[i] = *n;
                ev_ctx.ptrs[total] = &note_storage[i].header as *const ClapEventHeader;
                total += 1;
            }
            for i in 0..param_count {
                ev_ctx.ptrs[total] = &self.pending_param_events[i].header as *const ClapEventHeader;
                total += 1;
            }
            ev_ctx.count = total as u32;

            let in_events = ClapInputEvents {
                ctx: &mut ev_ctx as *mut CombinedEventListCtx as *mut c_void,
                size: Some(ev_size),
                get: Some(ev_get),
            };
            let out_events = ClapOutputEvents {
                ctx: self.host_box_ptr as *mut c_void,
                try_push: Some(ev_out_try_push),
            };

            let mut t_flags = CLAP_TRANSPORT_HAS_TEMPO
                | CLAP_TRANSPORT_HAS_BEATS_TIMELINE
                | CLAP_TRANSPORT_HAS_TIME_SIGNATURE;
            if is_playing {
                t_flags |= CLAP_TRANSPORT_IS_PLAYING;
            }
            let (loop_s, loop_e) = if let Some((ls, le)) = loop_range {
                t_flags |= CLAP_TRANSPORT_IS_LOOP_ACTIVE;
                (
                    (ls * CLAP_BEATTIME_FACTOR as f64) as i64,
                    (le * CLAP_BEATTIME_FACTOR as f64) as i64,
                )
            } else {
                (0, 0)
            };
            let bar_idx = (beat_pos / 4.0).floor() as i32;
            let transport = ClapEventTransport {
                header: ClapEventHeader {
                    size: std::mem::size_of::<ClapEventTransport>() as u32,
                    time: 0,
                    space_id: 0,
                    type_: 9, // CLAP_EVENT_TRANSPORT
                    flags: 0,
                },
                flags: t_flags,
                song_pos_beats: (beat_pos * CLAP_BEATTIME_FACTOR as f64) as i64,
                song_pos_seconds: 0,
                tempo: bpm as f64,
                tempo_inc: 0.0,
                loop_start_beats: loop_s,
                loop_end_beats: loop_e,
                loop_start_seconds: 0,
                loop_end_seconds: 0,
                bar_start: (bar_idx as i64 * 4) * CLAP_BEATTIME_FACTOR,
                bar_number: bar_idx,
                tsig_num: 4,
                tsig_denom: 4,
            };

            let proc_data = ClapProcess {
                steady_time: -1,
                frames_count: frames as u32,
                transport: &transport,
                audio_inputs: if self.has_audio_in { &in_buf } else { ptr::null() },
                audio_outputs: if self.has_audio_out { &out_buf } else { ptr::null() },
                audio_inputs_count: if self.has_audio_in { 1 } else { 0 },
                audio_outputs_count: if self.has_audio_out { 1 } else { 0 },
                in_events: &in_events,
                out_events: &out_events,
            };

            if let Some(process_fn) = (*self.plugin).process {
                let _ = process_fn(self.plugin, &proc_data);
            }

            self.pending_param_count = 0;
        }
    }
}

unsafe extern "C" fn params_rescan(_host: *const ClapHost, _flags: u32) {}
unsafe extern "C" fn params_clear(_host: *const ClapHost, _param_id: u32, _flags: u32) {}
unsafe extern "C" fn params_request_flush(_host: *const ClapHost) {}

unsafe extern "C" fn clap_ostream_write(
    stream: *const ClapOStream,
    buffer: *const c_void,
    size: u64,
) -> i64 {
    if stream.is_null() || buffer.is_null() {
        return -1;
    }
    if size == 0 {
        return 0;
    }
    unsafe {
        let vec = &mut *((*stream).ctx as *mut Vec<u8>);
        let slice = std::slice::from_raw_parts(buffer as *const u8, size as usize);
        vec.extend_from_slice(slice);
        size as i64
    }
}

struct ClapIStreamCtx<'a> {
    data: &'a [u8],
    pos: usize,
}

unsafe extern "C" fn clap_istream_read(
    stream: *const ClapIStream,
    buffer: *mut c_void,
    size: u64,
) -> i64 {
    if stream.is_null() || buffer.is_null() {
        return -1;
    }
    if size == 0 {
        return 0;
    }
    unsafe {
        let ctx = &mut *((*stream).ctx as *mut ClapIStreamCtx<'_>);
        let avail = ctx.data.len().saturating_sub(ctx.pos);
        if avail == 0 {
            return 0;
        }
        let to_read = avail.min(size as usize);
        std::ptr::copy_nonoverlapping(ctx.data.as_ptr().add(ctx.pos), buffer as *mut u8, to_read);
        ctx.pos += to_read;
        to_read as i64
    }
}

/// Основная часть плагина, живущая строго на Main Thread (GUI + жизненный цикл DLL).
#[allow(dead_code)]
pub struct MainThreadPlugin {
    pub instance_id: u64,
    pub name: String,
    pub is_instrument: bool,
    pub _lib: Library,
    pub entry: *const ClapPluginEntry,
    pub host_box: Box<ClapHostBox>,
    pub plugin: *const ClapPlugin,
    pub gui_created: bool,
    pub last_w: u32,
    pub last_h: u32,
    pub win_cb_box: Option<Box<WindowCallbackData>>,
    pub last_polled_param_seq: u32,
    pub latency_samples: Arc<AtomicU32>,
    pub latency_poll_tick: u32,
}

impl MainThreadPlugin {
    fn refresh_latency(&self) {
        unsafe {
            if let Some(get_ext) = (*self.plugin).get_extension {
                let ptr = get_ext(self.plugin, CLAP_EXT_LATENCY.as_ptr() as *const c_char);
                if !ptr.is_null() {
                    let lat_ext = &*(ptr as *const ClapPluginLatency);
                    if let Some(get_fn) = lat_ext.get {
                        let lat = get_fn(self.plugin);
                        self.latency_samples.store(lat, Ordering::Relaxed);
                    }
                }
            }
        }
    }

    pub fn poll_last_touched(&mut self) -> Option<(u32, String, f64)> {
        let seq = self.host_box.last_param_seq.load(Ordering::Acquire);
        if seq == 0 || seq == self.last_polled_param_seq {
            return None;
        }
        self.last_polled_param_seq = seq;
        let pid = self.host_box.last_param_id.load(Ordering::Relaxed);
        let val = f64::from_bits(self.host_box.last_param_val_bits.load(Ordering::Relaxed));
        unsafe {
            let params_id = CString::new("clap.params").unwrap();
            let params = (*self.plugin)
                .get_extension
                .map(|f| f(self.plugin, params_id.as_ptr()) as *const ClapPluginParams)
                .unwrap_or(ptr::null());
            if !params.is_null() {
                if let (Some(cnt_fn), Some(info_fn)) = ((*params).count, (*params).get_info) {
                    let cnt = cnt_fn(self.plugin).min(4096);
                    for i in 0..cnt {
                        let mut info: ClapParamInfo = std::mem::zeroed();
                        if info_fn(self.plugin, i, &mut info) && info.id == pid {
                            let name = cstr_to_string(info.name.as_ptr());
                            let span = (info.max_value - info.min_value).max(1e-9);
                            let norm = ((val - info.min_value) / span).clamp(0.0, 1.0);
                            return Some((
                                pid,
                                if name.is_empty() {
                                    format!("Param #{pid}")
                                } else {
                                    name
                                },
                                norm,
                            ));
                        }
                    }
                }
            }
        }
        Some((pid, format!("Param #{pid}"), val.clamp(0.0, 1.0)))
    }

    pub fn load_on_main_thread(
        instance_id: u64,
        path: &str,
        plugin_id: &str,
        name: &str,
        is_instrument: bool,
        sample_rate: u32,
    ) -> Result<(Self, ClapAudioProcessor), String> {
        unsafe {
            let lib = Library::new(path).map_err(|e| format!("Failed to load DLL: {e}"))?;
            let entry_sym: libloading::Symbol<*const ClapPluginEntry> =
                lib.get(b"clap_entry\0").map_err(|e| format!("Missing clap_entry: {e}"))?;
            let entry = *entry_sym;
            if entry.is_null() {
                return Err("Null clap_entry".into());
            }

            let path_cstr = CString::new(path).unwrap_or_default();
            if let Some(init_fn) = (*entry).init {
                if !init_fn(path_cstr.as_ptr()) {
                    return Err("clap_entry.init failed".into());
                }
            }

            let factory_id = CString::new("clap.plugin-factory").unwrap();
            let factory_ptr = (*entry)
                .get_factory
                .and_then(|f| {
                    let p = f(factory_id.as_ptr()) as *const ClapPluginFactory;
                    if p.is_null() { None } else { Some(p) }
                })
                .ok_or_else(|| "Missing clap.plugin-factory".to_string())?;

            let mut host_box = Box::new(ClapHostBox {
                host: ClapHost {
                    clap_version: CLAP_VERSION,
                    host_data: ptr::null_mut(),
                    name: b"Aura DAW\0".as_ptr() as *const c_char,
                    vendor: b"Aura\0".as_ptr() as *const c_char,
                    url: b"https://aura.daw\0".as_ptr() as *const c_char,
                    version: b"0.1.0\0".as_ptr() as *const c_char,
                    get_extension: Some(host_get_extension),
                    request_restart: Some(host_noop),
                    request_process: Some(host_noop),
                    request_callback: Some(host_request_callback),
                },
                host_gui: ClapHostGui {
                    resize_hints_changed: Some(host_gui_resize_hints_changed),
                    request_resize: Some(host_gui_request_resize),
                    request_show: Some(host_gui_request_show),
                    request_hide: Some(host_gui_request_hide),
                    closed: Some(host_gui_closed),
                },
                host_thread_check: ClapHostThreadCheck {
                    is_main_thread: Some(thread_is_main),
                    is_audio_thread: Some(thread_is_audio),
                },
                host_params: ClapHostParams {
                    rescan: Some(params_rescan),
                    clear: Some(params_clear),
                    request_flush: Some(params_request_flush),
                },
                host_log: ClapHostLog { log: Some(host_log) },
                host_latency: ClapHostLatency {
                    changed: Some(host_latency_changed),
                },
                main_thread_id: std::thread::current().id(),
                audio_thread_os_id: AtomicU32::new(0),
                pending_callback: AtomicBool::new(false),
                needs_restart: AtomicBool::new(false),
                latency_dirty: AtomicBool::new(false),
                last_param_seq: AtomicU32::new(0),
                last_param_id: AtomicU32::new(0),
                last_param_val_bits: AtomicU64::new(0),
                plugin: ptr::null(),
                hwnd: ptr::null_mut(),
                resizable: false,
            });
            host_box.host.host_data = &mut *host_box as *mut ClapHostBox as *mut c_void;

            let id_cstr = CString::new(plugin_id).map_err(|_| "Invalid plugin id")?;
            let plugin = (*factory_ptr)
                .create_plugin
                .map(|f| f(factory_ptr, &host_box.host, id_cstr.as_ptr()))
                .unwrap_or(ptr::null());

            if plugin.is_null() {
                if let Some(deinit_fn) = (*entry).deinit {
                    deinit_fn();
                }
                return Err("create_plugin returned null".into());
            }
            host_box.plugin = plugin;

            if let Some(init_fn) = (*plugin).init {
                if !init_fn(plugin) {
                    if let Some(destroy_fn) = (*plugin).destroy {
                        destroy_fn(plugin);
                    }
                    if let Some(deinit_fn) = (*entry).deinit {
                        deinit_fn();
                    }
                    return Err("plugin.init() returned false".into());
                }
            }

            // Узнаём количество аудио-портов (вход/выход)
            let mut has_audio_in = !is_instrument;
            let mut has_audio_out = true;
            if let Some(get_ext) = (*plugin).get_extension {
                let ports_id = CString::new("clap.audio-ports").unwrap();
                let ports = get_ext(plugin, ports_id.as_ptr()) as *const ClapPluginAudioPorts;
                if !ports.is_null() {
                    if let Some(count_fn) = (*ports).count {
                        has_audio_in = count_fn(plugin, true) > 0;
                        has_audio_out = count_fn(plugin, false) > 0;
                    }
                }
            }

            // Читаем диапазоны параметров clap.params (до 4096 параметров)
            let mut param_ranges = Vec::new();
            if let Some(get_ext) = (*plugin).get_extension {
                let params_id = CString::new("clap.params").unwrap();
                let params = get_ext(plugin, params_id.as_ptr()) as *const ClapPluginParams;
                if !params.is_null() {
                    if let (Some(cnt_fn), Some(info_fn)) = ((*params).count, (*params).get_info) {
                        let cnt = cnt_fn(plugin).min(4096);
                        param_ranges.reserve(cnt as usize);
                        for i in 0..cnt {
                            let mut info: ClapParamInfo = std::mem::zeroed();
                            if info_fn(plugin, i, &mut info) {
                                param_ranges.push((
                                    info.id,
                                    info.min_value,
                                    info.max_value,
                                    info.cookie,
                                ));
                            }
                        }
                    }
                }
            }

            if let Some(activate_fn) = (*plugin).activate {
                if !activate_fn(plugin, sample_rate as f64, 1, MAX_FRAMES as u32) {
                    if let Some(destroy_fn) = (*plugin).destroy {
                        destroy_fn(plugin);
                    }
                    if let Some(deinit_fn) = (*entry).deinit {
                        deinit_fn();
                    }
                    return Err("plugin.activate() failed".into());
                }
            }

            let latency_samples = Arc::new(AtomicU32::new(0));
            let host_box_ptr = &mut *host_box as *mut ClapHostBox;
            let zero_ev = ClapEventParamValue {
                header: ClapEventHeader {
                    size: std::mem::size_of::<ClapEventParamValue>() as u32,
                    time: 0,
                    space_id: 0,
                    type_: CLAP_EVENT_PARAM_VALUE,
                    flags: 0,
                },
                param_id: 0,
                cookie: ptr::null_mut(),
                note_id: -1,
                port_index: -1,
                channel: -1,
                key: -1,
                value: 0.0,
            };

            let proc_handle = ClapAudioProcessor {
                instance_id,
                name: name.to_string(),
                is_instrument,
                bypass: false,
                has_audio_in,
                has_audio_out,
                latency_samples: Arc::clone(&latency_samples),
                plugin,
                audio_thread_os_id: &host_box.audio_thread_os_id as *const AtomicU32,
                needs_restart: &host_box.needs_restart as *const AtomicBool,
                host_box_ptr,
                param_ranges,
                pending_param_events: [zero_ev; 64],
                pending_param_count: 0,
                last_sent_params: [(0, -1.0); 64],
                last_sent_count: 0,
                is_processing: false,
                in_l: vec![0.0; MAX_FRAMES],
                in_r: vec![0.0; MAX_FRAMES],
                out_l: vec![0.0; MAX_FRAMES],
                out_r: vec![0.0; MAX_FRAMES],
                in_ptrs: [ptr::null_mut(); 2],
                out_ptrs: [ptr::null_mut(); 2],
            };

            let main_plugin = Self {
                instance_id,
                name: name.to_string(),
                is_instrument,
                _lib: lib,
                entry,
                host_box,
                plugin,
                gui_created: false,
                last_w: 800,
                last_h: 520,
                win_cb_box: None,
                last_polled_param_seq: 0,
                latency_samples,
                latency_poll_tick: 0,
            };
            main_plugin.refresh_latency();

            Ok((main_plugin, proc_handle))
        }
    }

    pub fn open_gui(&mut self) -> Result<PluginGuiInfo, String> {
        unsafe {
            if self.gui_created && !self.host_box.hwnd.is_null() {
                let (w, h, resizable) = super::win32_window::get_viewport_size(self.instance_id)
                    .unwrap_or((self.last_w, self.last_h, self.host_box.resizable));
                self.last_w = w;
                self.last_h = h;
                show_plugin_window(self.host_box.hwnd);
                return Ok(PluginGuiInfo {
                    instance_id: self.instance_id,
                    name: self.name.clone(),
                    width: w,
                    height: h,
                    resizable,
                    is_instrument: self.is_instrument,
                });
            }

            let gui_id = CString::new("clap.gui").unwrap();
            let gui = (*self.plugin)
                .get_extension
                .map(|f| f(self.plugin, gui_id.as_ptr()) as *const ClapPluginGui)
                .unwrap_or(ptr::null());

            if gui.is_null() {
                return Err("Plugin does not expose clap.gui".into());
            }

            let win32_api = b"win32\0".as_ptr() as *const c_char;
            let supports_embedded = (*gui)
                .is_api_supported
                .map(|f| f(self.plugin, win32_api, false))
                .unwrap_or(false);

            if supports_embedded {
                let created = (*gui)
                    .create
                    .map(|f| f(self.plugin, win32_api, false))
                    .unwrap_or(false);
                if !created {
                    return Err("clap_gui.create() failed".into());
                }

                if let Some(set_scale) = (*gui).set_scale {
                    let _ = set_scale(self.plugin, super::win32_window::main_dpi_scale());
                }

                let mut w: u32 = 800;
                let mut h: u32 = 520;
                if let Some(get_size) = (*gui).get_size {
                    let _ = get_size(self.plugin, &mut w, &mut h);
                }
                let resizable = (*gui)
                    .can_resize
                    .map(|f| f(self.plugin))
                    .unwrap_or(false);
                self.host_box.resizable = resizable;
                self.last_w = w.max(200);
                self.last_h = h.max(120);

                let cb_data = Box::new(WindowCallbackData::new(
                    &mut *self.host_box as *mut ClapHostBox as *mut c_void,
                    on_win32_resize,
                ));

                let (hwnd, cb_box) = create_plugin_window(
                    self.instance_id,
                    &self.name,
                    self.last_w,
                    self.last_h,
                    resizable,
                    cb_data,
                );
                self.host_box.hwnd = hwnd;
                self.win_cb_box = Some(cb_box);

                let clap_win = ClapWindow {
                    api: win32_api,
                    hwnd,
                };
                if let Some(set_parent) = (*gui).set_parent {
                    let _ = set_parent(self.plugin, &clap_win);
                }
                if let Some(show_fn) = (*gui).show {
                    let _ = show_fn(self.plugin);
                }

                let mut post_w = self.last_w;
                let mut post_h = self.last_h;
                if let Some(get_size) = (*gui).get_size {
                    if get_size(self.plugin, &mut post_w, &mut post_h) {
                        post_w = post_w.max(200);
                        post_h = post_h.max(120);
                        if post_w != self.last_w || post_h != self.last_h {
                            self.last_w = post_w;
                            self.last_h = post_h;
                            resize_client_area(hwnd, post_w, post_h, resizable);
                        }
                    }
                }
                show_plugin_window(hwnd);
                self.gui_created = true;
                return Ok(PluginGuiInfo {
                    instance_id: self.instance_id,
                    name: self.name.clone(),
                    width: self.last_w,
                    height: self.last_h,
                    resizable,
                    is_instrument: self.is_instrument,
                });
            }

            // Запасной вариант: если плагин поддерживает только floating окно
            let supports_floating = (*gui)
                .is_api_supported
                .map(|f| f(self.plugin, win32_api, true))
                .unwrap_or(false);
            if supports_floating {
                let created = (*gui)
                    .create
                    .map(|f| f(self.plugin, win32_api, true))
                    .unwrap_or(false);
                if created {
                    if let Some(show_fn) = (*gui).show {
                        let _ = show_fn(self.plugin);
                    }
                    self.gui_created = true;
                    return Ok(PluginGuiInfo {
                        instance_id: self.instance_id,
                        name: self.name.clone(),
                        width: 800,
                        height: 520,
                        resizable: true,
                        is_instrument: self.is_instrument,
                    });
                }
            }

            Err("Win32 GUI API not supported by plugin".into())
        }
    }

    pub fn get_state(&self) -> Option<Vec<u8>> {
        unsafe {
            let state_id = CString::new("clap.state").unwrap();
            let ext = (*self.plugin)
                .get_extension
                .map(|f| f(self.plugin, state_id.as_ptr()) as *const ClapPluginState)
                .unwrap_or(ptr::null());
            if ext.is_null() {
                return None;
            }
            let save_fn = (*ext).save?;
            let mut buf = Vec::new();
            let stream = ClapOStream {
                ctx: &mut buf as *mut Vec<u8> as *mut c_void,
                write: Some(clap_ostream_write),
            };
            if save_fn(self.plugin, &stream) && !buf.is_empty() {
                Some(buf)
            } else {
                None
            }
        }
    }

    pub fn set_state(&self, data: &[u8]) -> bool {
        if data.is_empty() {
            return false;
        }
        unsafe {
            let state_id = CString::new("clap.state").unwrap();
            let ext = (*self.plugin)
                .get_extension
                .map(|f| f(self.plugin, state_id.as_ptr()) as *const ClapPluginState)
                .unwrap_or(ptr::null());
            if ext.is_null() {
                return false;
            }
            let Some(load_fn) = (*ext).load else {
                return false;
            };
            let mut ctx = ClapIStreamCtx { data, pos: 0 };
            let stream = ClapIStream {
                ctx: &mut ctx as *mut ClapIStreamCtx<'_> as *mut c_void,
                read: Some(clap_istream_read),
            };
            let ok = load_fn(self.plugin, &stream);
            if ok {
                self.refresh_latency();
            }
            ok
        }
    }

    pub fn set_sample_rate(&self, sample_rate: u32) -> bool {
        unsafe {
            if let Some(stop_fn) = (*self.plugin).stop_processing {
                stop_fn(self.plugin);
            }
            if let Some(deact) = (*self.plugin).deactivate {
                deact(self.plugin);
            }
            let ok = if let Some(act) = (*self.plugin).activate {
                act(self.plugin, sample_rate as f64, 1, MAX_FRAMES as u32)
            } else {
                true
            };
            self.host_box.needs_restart.store(true, Ordering::Release);
            if ok {
                self.refresh_latency();
            }
            ok
        }
    }

    pub fn tick_main_thread(&mut self) {
        if self.host_box.pending_callback.swap(false, Ordering::AcqRel) {
            unsafe {
                if let Some(cb) = (*self.plugin).on_main_thread {
                    cb(self.plugin);
                }
            }
        }
        self.latency_poll_tick = self.latency_poll_tick.wrapping_add(1);
        if self.host_box.latency_dirty.swap(false, Ordering::AcqRel)
            || (self.latency_poll_tick % 32 == 0)
        {
            self.refresh_latency();
        }
    }

    pub fn shutdown_on_main_thread(mut self) {
        unsafe {
            if self.gui_created {
                let gui_id = CString::new("clap.gui").unwrap();
                if let Some(get_ext) = (*self.plugin).get_extension {
                    let gui = get_ext(self.plugin, gui_id.as_ptr()) as *const ClapPluginGui;
                    if !gui.is_null() {
                        if let Some(destroy_gui) = (*gui).destroy {
                            destroy_gui(self.plugin);
                        }
                    }
                }
                destroy_plugin_window(self.host_box.hwnd);
                self.host_box.hwnd = ptr::null_mut();
            }

            if let Some(deact) = (*self.plugin).deactivate {
                deact(self.plugin);
            }
            if let Some(destroy) = (*self.plugin).destroy {
                destroy(self.plugin);
            }
            if let Some(deinit_fn) = (*self.entry).deinit {
                deinit_fn();
            }
        }
    }
}