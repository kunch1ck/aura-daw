use std::cell::UnsafeCell;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use rtrb::RingBuffer;
use serde::{Deserialize, Serialize};

use crate::plugins::clap_ffi::{
    ClapEventHeader, ClapEventNote, CLAP_EVENT_NOTE_OFF, CLAP_EVENT_NOTE_ON,
};
use crate::plugins::AnyAudioProcessor;

use super::auto_gain::{AutoGainRole, AutoGainTracker};
use super::decoder::DecodedAudio;
use super::dsp_test::ChannelDsp;
use super::fft::{SpectrumAnalyzer, SPECTRUM_BINS};
use super::modulation::{
    pan_gains, ChannelStripConfig, ChannelStripDsp, ModSourceKind, ModTargetKind, ModWireDto,
    RtStripParams,
};
use super::protocol::{
    eval_automation_points, ArrangementSnapshot, AudioCommand, AudioConfigStatus, AudioDeviceInfo,
    AudioLiveMeters, AutomationTarget, BuiltinSource, MixerRouteDto, PatternData, PianoNote,
    PlaylistClip, TelemetryAtomics, TrackDevice, MAX_CHANNELS, MAX_MIXER_TRACKS, MAX_STEPS,
};
use super::time_stretch::{DeclickMode, SampleSettingsDto, TimeStretchMode};
use super::wasapi_custom::{
    list_wasapi_endpoints, DriftPuller, RawCaptureStream, RawRenderStream,
};

const INITIAL_MIXER_COUNT: usize = 19;
const SCRATCH_SIZE: usize = 4096;
const MAX_PDC_SAMPLES: usize = 32768;
const PDC_MASK: usize = MAX_PDC_SAMPLES - 1;

pub struct PdcDelayLine {
    buf_l: Vec<f32>,
    buf_r: Vec<f32>,
    write_pos: usize,
    pub delay_samples: u32,
}

impl PdcDelayLine {
    pub fn new() -> Self {
        Self {
            buf_l: vec![0.0; MAX_PDC_SAMPLES],
            buf_r: vec![0.0; MAX_PDC_SAMPLES],
            write_pos: 0,
            delay_samples: 0,
        }
    }

    pub fn reset(&mut self) {
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.write_pos = 0;
        self.delay_samples = 0;
    }

    pub fn set_delay(&mut self, delay: u32) {
        let clamped = delay.min((MAX_PDC_SAMPLES - 1) as u32);
        if clamped != self.delay_samples {
            self.buf_l.fill(0.0);
            self.buf_r.fill(0.0);
            self.write_pos = 0;
            self.delay_samples = clamped;
        }
    }

    #[inline]
    pub fn process_in_place(&mut self, left: &mut [f32], right: &mut [f32]) {
        let d = self.delay_samples as usize;
        if d == 0 {
            return;
        }
        let n = left.len().min(right.len());
        let mut wp = self.write_pos;
        for i in 0..n {
            let rp = (wp + MAX_PDC_SAMPLES - d) & PDC_MASK;
            let out_l = self.buf_l[rp];
            let out_r = self.buf_r[rp];
            self.buf_l[wp] = left[i];
            self.buf_r[wp] = right[i];
            left[i] = out_l;
            right[i] = out_r;
            wp = (wp + 1) & PDC_MASK;
        }
        self.write_pos = wp;
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct SavedAudioPrefs {
    driver_name: Option<String>,
    device_name: Option<String>,
    device_id: Option<String>,
    buffer_size: Option<u32>,
    sample_rate: Option<u32>,
    input_enabled: bool,
    input_device_id: Option<String>,
    input_loopback: bool,
    input_exclusive: bool,
    input_channel_mode: usize,
    input_monitor_mixer: Option<usize>,
    input_gain: Option<f32>,
    mirror_enabled: bool,
    mirror_device_id: Option<String>,
    mirror_volume: Option<f32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct AudioConfigRequest {
    pub driver_name: Option<String>,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub buffer_size: Option<u32>,
    pub sample_rate: Option<u32>,
    pub input_enabled: Option<bool>,
    pub input_device_id: Option<String>,
    pub input_loopback: Option<bool>,
    pub input_exclusive: Option<bool>,
    pub mirror_enabled: Option<bool>,
    pub mirror_device_id: Option<String>,
}

fn audio_prefs_path() -> Option<PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    Some(PathBuf::from(appdata).join("aura-daw").join("audio_settings.json"))
}

fn load_audio_prefs() -> SavedAudioPrefs {
    let Some(p) = audio_prefs_path() else {
        return SavedAudioPrefs::default();
    };
    std::fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_audio_prefs(prefs: &SavedAudioPrefs) {
    let Some(p) = audio_prefs_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string_pretty(prefs) {
        let _ = std::fs::write(p, json);
    }
}

#[derive(Clone, Copy)]
struct ActiveRollNote {
    key: u8,
    samples_left: u32,
}

pub struct ChannelSlot {
    pub active: bool,
    pub source: BuiltinSource,
    pub sample: Option<Arc<DecodedAudio>>,
    pub sample_settings: SampleSettingsDto,
    pub instrument: Option<AnyAudioProcessor>,
    pub mixer_track: usize,
    pub volume: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub idle_samples: u32,
    active_roll_notes: [Option<ActiveRollNote>; 32],
    pub dsp: ChannelDsp,
    pub pdc_delay: PdcDelayLine,
    pub buf_l: Vec<f32>,
    pub buf_r: Vec<f32>,
    pub env_peak: f32,
    pub note_events: [ClapEventNote; 64],
    pub note_event_count: usize,
}

fn empty_note_event() -> ClapEventNote {
    ClapEventNote {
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
        key: 60,
        velocity: 1.0,
    }
}

impl ChannelSlot {
    fn new(idx: usize) -> Self {
        Self {
            active: false,
            source: BuiltinSource::None,
            sample: None,
            sample_settings: SampleSettingsDto::default(),
            instrument: None,
            mixer_track: (idx + 1).min(MAX_MIXER_TRACKS - 1),
            volume: 0.85,
            pan: 0.0,
            mute: false,
            solo: false,
            idle_samples: 0,
            active_roll_notes: [None; 32],
            dsp: ChannelDsp::new(idx as u32 + 1),
            pdc_delay: PdcDelayLine::new(),
            buf_l: vec![0.0; SCRATCH_SIZE],
            buf_r: vec![0.0; SCRATCH_SIZE],
            env_peak: 0.0,
            note_events: [empty_note_event(); 64],
            note_event_count: 0,
        }
    }

    #[inline]
    fn push_clap_note(&mut self, time: u32, is_on: bool, key: u8, vel: f32) {
        if self.note_event_count < self.note_events.len() {
            self.note_events[self.note_event_count] = ClapEventNote {
                header: ClapEventHeader {
                    size: std::mem::size_of::<ClapEventNote>() as u32,
                    time,
                    space_id: 0,
                    type_: if is_on {
                        CLAP_EVENT_NOTE_ON
                    } else {
                        CLAP_EVENT_NOTE_OFF
                    },
                    flags: 0,
                },
                note_id: -1,
                port_index: 0,
                channel: 0,
                key: key as i16,
                velocity: if is_on { vel as f64 } else { 0.0 },
            };
            self.note_event_count += 1;
        }
    }

    fn trigger_timed_note(
        &mut self,
        sample_off: u32,
        chunk_u32: u32,
        key: u8,
        vel: f32,
        dur_beats: f64,
        beats_per_sample: f64,
    ) {
        for i in 0..self.active_roll_notes.len() {
            if let Some(existing) = self.active_roll_notes[i] {
                if existing.key == key {
                    self.active_roll_notes[i] = None;
                    self.push_clap_note(sample_off, false, key, 0.0);
                }
            }
        }

        for ev in &mut self.note_events[..self.note_event_count] {
            if ev.header.type_ == CLAP_EVENT_NOTE_OFF
                && ev.key == key as i16
                && ev.header.time > sample_off
            {
                ev.header.time = sample_off;
            }
        }

        self.push_clap_note(sample_off, true, key, vel);

        let raw_dur = (dur_beats.max(0.01) / beats_per_sample).floor() as u32;
        let dur_samples = raw_dur.saturating_sub(2).max(24);
        let played_here = chunk_u32.saturating_sub(sample_off);
        if dur_samples <= played_here {
            let end_off = (sample_off + dur_samples).min(chunk_u32.saturating_sub(1));
            self.push_clap_note(end_off, false, key, 0.0);
        } else {
            let rem = dur_samples - played_here;
            if let Some(empty) = self.active_roll_notes.iter_mut().find(|s| s.is_none()) {
                *empty = Some(ActiveRollNote {
                    key,
                    samples_left: rem,
                });
            }
        }
    }

    fn release_all_roll_notes(&mut self, time: u32) {
        for i in 0..self.active_roll_notes.len() {
            if let Some(rn) = self.active_roll_notes[i].take() {
                self.push_clap_note(time, false, rn.key, 0.0);
            }
        }
    }
}

#[derive(Clone, Copy)]
struct ChannelJob {
    ch_ptr: *mut ChannelSlot,
    chunk: usize,
    ev_count: usize,
    sample_rate: f32,
    eff_bpm: f32,
    is_playing: bool,
    beat_phase: f64,
    loop_range: Option<(f64, f64)>,
}

unsafe impl Send for ChannelJob {}

impl ChannelJob {
    const fn empty() -> Self {
        Self {
            ch_ptr: std::ptr::null_mut(),
            chunk: 0,
            ev_count: 0,
            sample_rate: 48000.0,
            eff_bpm: 128.0,
            is_playing: false,
            beat_phase: 0.0,
            loop_range: None,
        }
    }
}

struct PoolShared {
    shutdown: AtomicBool,
    epoch: AtomicU64,
    job_count: AtomicUsize,
    next_job: AtomicUsize,
    done_count: AtomicUsize,
    jobs: UnsafeCell<[ChannelJob; MAX_CHANNELS]>,
}

unsafe impl Sync for PoolShared {}

pub struct ChannelPool {
    shared: Arc<PoolShared>,
    workers: Vec<JoinHandle<()>>,
}

impl ChannelPool {
    fn new() -> Self {
        let n_workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .saturating_sub(1)
            .clamp(1, 4);

        let shared = Arc::new(PoolShared {
            shutdown: AtomicBool::new(false),
            epoch: AtomicU64::new(0),
            job_count: AtomicUsize::new(0),
            next_job: AtomicUsize::new(0),
            done_count: AtomicUsize::new(0),
            jobs: UnsafeCell::new([ChannelJob::empty(); MAX_CHANNELS]),
        });

        let mut workers = Vec::with_capacity(n_workers);
        for w_id in 0..n_workers {
            let sh = Arc::clone(&shared);
            if let Ok(h) = std::thread::Builder::new()
                .name(format!("aura-dsp-worker-{w_id}"))
                .spawn(move || {
                    #[cfg(target_os = "windows")]
                    let mmcss_handle: *mut std::ffi::c_void = unsafe {
                        #[link(name = "kernel32")]
                        unsafe extern "system" {
                            fn GetCurrentThread() -> *mut std::ffi::c_void;
                            fn SetThreadPriority(
                                h_thread: *mut std::ffi::c_void,
                                n_priority: i32,
                            ) -> i32;
                        }
                        #[link(name = "avrt")]
                        unsafe extern "system" {
                            fn AvSetMmThreadCharacteristicsW(
                                task_name: *const u16,
                                task_index: *mut u32,
                            ) -> *mut std::ffi::c_void;
                            fn AvSetMmThreadPriority(
                                avrt_handle: *mut std::ffi::c_void,
                                priority: i32,
                            ) -> i32;
                        }
                        const TASK_NAME: [u16; 10] = [
                            b'P' as u16, b'r' as u16, b'o' as u16, b' ' as u16,
                            b'A' as u16, b'u' as u16, b'd' as u16, b'i' as u16, b'o' as u16, 0,
                        ];
                        let mut task_idx: u32 = 0;
                        let h = AvSetMmThreadCharacteristicsW(TASK_NAME.as_ptr(), &mut task_idx);
                        if !h.is_null() {
                            AvSetMmThreadPriority(h, 2); // AVRT_PRIORITY_CRITICAL
                        } else {
                            SetThreadPriority(GetCurrentThread(), 2);
                        }
                        h
                    };

                    let mut local_epoch = 0u64;
                    loop {
                        if sh.shutdown.load(Ordering::Acquire) {
                            break;
                        }
                        let cur_ep = sh.epoch.load(Ordering::Acquire);
                        if cur_ep == local_epoch {
                            std::thread::park();
                            continue;
                        }
                        local_epoch = cur_ep;
                        let count = sh.job_count.load(Ordering::Acquire);
                        loop {
                            let j = sh.next_job.fetch_add(1, Ordering::AcqRel);
                            if j >= count {
                                break;
                            }
                            let job = unsafe { (*sh.jobs.get())[j] };
                            Self::run_job(job);
                            sh.done_count.fetch_add(1, Ordering::Release);
                        }
                    }

                    #[cfg(target_os = "windows")]
                    if !mmcss_handle.is_null() {
                        unsafe {
                            #[link(name = "avrt")]
                            unsafe extern "system" {
                                fn AvRevertMmThreadCharacteristics(
                                    avrt_handle: *mut std::ffi::c_void,
                                ) -> i32;
                            }
                            AvRevertMmThreadCharacteristics(mmcss_handle);
                        }
                    }
                })
            {
                workers.push(h);
            }
        }

        Self { shared, workers }
    }

    #[inline]
    fn run_job(job: ChannelJob) {
        if !job.ch_ptr.is_null() {
            unsafe {
                let ch = &mut *job.ch_ptr;
                if let Some(inst) = &mut ch.instrument {
                    inst.process_stereo(
                        &mut ch.buf_l[..job.chunk],
                        &mut ch.buf_r[..job.chunk],
                        &ch.note_events[..job.ev_count],
                        job.sample_rate,
                        job.eff_bpm,
                        job.is_playing,
                        job.beat_phase,
                        true,
                        job.loop_range,
                    );
                }
            }
        }
    }

    fn execute_jobs(&self, jobs: &[ChannelJob]) {
        let count = jobs.len().min(MAX_CHANNELS);
        if count == 0 {
            return;
        }
        if count == 1 {
            Self::run_job(jobs[0]);
            return;
        }
        unsafe {
            let dst = &mut *self.shared.jobs.get();
            dst[..count].copy_from_slice(&jobs[..count]);
        }
        self.shared.job_count.store(count, Ordering::Release);
        self.shared.next_job.store(0, Ordering::Release);
        self.shared.done_count.store(0, Ordering::Release);
        self.shared.epoch.fetch_add(1, Ordering::Release);

        for w in &self.workers {
            w.thread().unpark();
        }

        loop {
            let j = self.shared.next_job.fetch_add(1, Ordering::AcqRel);
            if j >= count {
                break;
            }
            Self::run_job(jobs[j]);
            self.shared.done_count.fetch_add(1, Ordering::Release);
        }

        while self.shared.done_count.load(Ordering::Acquire) < count {
            std::hint::spin_loop();
        }
    }
}

impl Drop for ChannelPool {
    fn drop(&mut self) {
        self.shared.shutdown.store(true, Ordering::Release);
        self.shared.epoch.fetch_add(1, Ordering::Release);
        for w in &self.workers {
            w.thread().unpark();
        }
        for w in self.workers.drain(..) {
            let _ = w.join();
        }
    }
}

pub struct MixerTrackSlot {
    pub is_send: bool,
    pub volume: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    pub routes: Vec<MixerRouteDto>,
    pub fx_chain: Vec<TrackDevice>,
    pub strip_params: RtStripParams,
    pub strip_dsp: ChannelStripDsp,
    pub uses_peak_follower: bool,
    pub mod_sources: [f32; 6],
    pub pdc_delay: PdcDelayLine,
    pub buf_l: Vec<f32>,
    pub buf_r: Vec<f32>,
    pub env_peak: f32,
    pub idle_samples: u32,
    pub arm: bool,
    pub monitor_mode: u8,
    pub input_source: u8,
    pub rec_prod: Option<rtrb::Producer<f32>>,
    pub pdc_out_samples: u32,
    pub auto_gain_enabled: bool,
    pub auto_gain_role: AutoGainRole,
    pub auto_gain: AutoGainTracker,
}

impl MixerTrackSlot {
    fn new(id: usize, is_send: bool) -> Self {
        let routes = if id == 0 {
            Vec::with_capacity(16)
        } else {
            let mut r = Vec::with_capacity(16);
            r.push(MixerRouteDto {
                target_id: 0,
                amount: 1.0,
                enabled: true,
            });
            r
        };
        let mut default_cfg = ChannelStripConfig::default();
        if id == 1 {
            default_cfg.sidechain.source_mixer = 2;
        }
        Self {
            is_send,
            volume: 1.0,
            pan: 0.0,
            mute: false,
            solo: false,
            routes,
            fx_chain: Vec::with_capacity(16),
            strip_params: RtStripParams::from(&default_cfg),
            strip_dsp: ChannelStripDsp::new(&default_cfg),
            uses_peak_follower: false,
            mod_sources: [0.0; 6],
            pdc_delay: PdcDelayLine::new(),
            buf_l: vec![0.0; SCRATCH_SIZE],
            buf_r: vec![0.0; SCRATCH_SIZE],
            pdc_out_samples: 0,
            env_peak: 0.0,
            idle_samples: 0,
            arm: false,
            monitor_mode: 0,
            input_source: 0,
            rec_prod: None,
            auto_gain_enabled: true,
            auto_gain_role: AutoGainRole::Auto,
            auto_gain: AutoGainTracker::new(),
        }
    }
}

fn recompute_mixer_order(
    tracks: &[MixerTrackSlot],
    active_count: usize,
    out_order: &mut Vec<usize>,
) {
    out_order.clear();
    let n = active_count.min(tracks.len());
    if n <= 1 {
        return;
    }

    let mut adj_mask = [0u64; MAX_MIXER_TRACKS];
    for u in 1..n {
        for r in &tracks[u].routes {
            if r.enabled && r.target_id > 0 && r.target_id < n && r.target_id != u {
                adj_mask[u] |= 1u64 << r.target_id;
            }
        }
    }
    for v in 1..n {
        if tracks[v].strip_params.sidechain.enabled {
            let s = tracks[v].strip_params.sidechain.source_mixer;
            if s > 0 && s < n && s != v {
                adj_mask[s] |= 1u64 << v;
            }
        }
        if tracks[v].uses_peak_follower {
            let s = tracks[v].strip_params.peak_source_mixer;
            if s > 0 && s < n && s != v {
                adj_mask[s] |= 1u64 << v;
            }
        }
    }

    let mut in_deg = [0u16; MAX_MIXER_TRACKS];
    for u in 1..n {
        let mask = adj_mask[u];
        for v in 1..n {
            if (mask & (1u64 << v)) != 0 {
                in_deg[v] = in_deg[v].saturating_add(1);
            }
        }
    }

    let mut queue = [0usize; MAX_MIXER_TRACKS];
    let mut head = 0usize;
    let mut tail = 0usize;
    let mut visited = [false; MAX_MIXER_TRACKS];

    for u in 1..n {
        if in_deg[u] == 0 && !tracks[u].is_send {
            queue[tail] = u;
            tail += 1;
            visited[u] = true;
        }
    }
    for u in 1..n {
        if in_deg[u] == 0 && tracks[u].is_send {
            queue[tail] = u;
            tail += 1;
            visited[u] = true;
        }
    }

    while head < tail {
        let u = queue[head];
        head += 1;
        out_order.push(u);

        let mask = adj_mask[u];
        for v in 1..n {
            if (mask & (1u64 << v)) != 0 && !visited[v] {
                in_deg[v] = in_deg[v].saturating_sub(1);
                if in_deg[v] == 0 {
                    queue[tail] = v;
                    tail += 1;
                    visited[v] = true;
                }
            }
        }
    }

    for u in 1..n {
        if !visited[u] {
            out_order.push(u);
        }
    }
}

fn recompute_pdc_if_needed(st: &mut DawAudioState, active_mix: usize) {
    #[inline]
    fn fnv_mix(h: &mut u64, v: u64) {
        *h ^= v;
        *h = h.wrapping_mul(0x100000001b3);
    }

    let mut hash: u64 = 0xcbf29ce484222325;
    fnv_mix(&mut hash, active_mix as u64);

    let mut ch_lat = [0u32; MAX_CHANNELS];
    let ch_count = st.channels.len().min(MAX_CHANNELS);
    for c in 0..ch_count {
        let ch = &st.channels[c];
        let lat = if ch.active {
            ch.instrument
                .as_ref()
                .filter(|i| !i.is_bypassed())
                .map(|i| i.latency_samples())
                .unwrap_or(0)
        } else {
            0
        };
        ch_lat[c] = lat;
        fnv_mix(&mut hash, ch.active as u64);
        fnv_mix(&mut hash, ch.mixer_track as u64);
        fnv_mix(&mut hash, lat as u64);
    }

    let mut fx_lat = [0u32; MAX_MIXER_TRACKS];
    let mix_n = active_mix.min(st.mixer_tracks.len()).min(MAX_MIXER_TRACKS);
    for m in 0..mix_n {
        let mt = &st.mixer_tracks[m];
        let mut sum_lat = 0u32;
        for dev in &mt.fx_chain {
            if !dev.is_bypassed() {
                sum_lat = sum_lat.saturating_add(dev.latency_samples());
            }
        }
        fx_lat[m] = sum_lat;
        fnv_mix(&mut hash, sum_lat as u64);
        fnv_mix(&mut hash, mt.routes.len() as u64);
        for r in &mt.routes {
            fnv_mix(&mut hash, r.enabled as u64);
            fnv_mix(&mut hash, r.target_id as u64);
        }
    }

    for &m in &st.mixer_order {
        fnv_mix(&mut hash, m as u64);
    }

    if hash == st.pdc_hash {
        return;
    }
    st.pdc_hash = hash;

    let mut ch_in = [0u32; MAX_MIXER_TRACKS];
    for c in 0..ch_count {
        if !st.channels[c].active {
            continue;
        }
        let target = st.channels[c].mixer_track.min(mix_n.saturating_sub(1));
        if ch_lat[c] > ch_in[target] {
            ch_in[target] = ch_lat[c];
        }
    }

    let mut raw_in = [0u32; MAX_MIXER_TRACKS];
    let mut raw_out = [0u32; MAX_MIXER_TRACKS];
    for m in 0..mix_n {
        raw_in[m] = ch_in[m];
    }

    for &m in &st.mixer_order {
        if m == 0 || m >= mix_n {
            continue;
        }
        raw_out[m] = raw_in[m].saturating_add(fx_lat[m]);
        for r in &st.mixer_tracks[m].routes {
            if r.enabled && r.target_id < mix_n && r.target_id != m {
                if raw_out[m] > raw_in[r.target_id] {
                    raw_in[r.target_id] = raw_out[m];
                }
            }
        }
    }

    let master_req_in = raw_in[0];

    let mut req_in = [0u32; MAX_MIXER_TRACKS];
    let mut req_out = [0u32; MAX_MIXER_TRACKS];
    req_in[0] = master_req_in;

    for &m in st.mixer_order.iter().rev() {
        if m == 0 || m >= mix_n {
            continue;
        }
        let mut min_down = u32::MAX;
        for r in &st.mixer_tracks[m].routes {
            if r.enabled && r.target_id < mix_n && r.target_id != m {
                min_down = min_down.min(req_in[r.target_id]);
            }
        }
        let target_out = if min_down == u32::MAX {
            raw_out[m]
        } else {
            min_down.max(raw_out[m])
        };
        req_out[m] = target_out;
        req_in[m] = target_out.saturating_sub(fx_lat[m]);
    }

    let mut actual_in = [0u32; MAX_MIXER_TRACKS];
    let mut actual_out = [0u32; MAX_MIXER_TRACKS];
    for m in 0..mix_n {
        actual_in[m] = ch_in[m];
    }

    for &m in &st.mixer_order {
        if m == 0 || m >= mix_n {
            continue;
        }
        let used = actual_in[m].saturating_add(fx_lat[m]);
        let delay = req_out[m].saturating_sub(used);
        st.mixer_tracks[m].pdc_delay.set_delay(delay);
        st.mixer_tracks[m].pdc_out_samples = used.saturating_add(delay);

        actual_out[m] = used.saturating_add(delay);
        for r in &st.mixer_tracks[m].routes {
            if r.enabled && r.target_id < mix_n && r.target_id != m {
                if actual_out[m] > actual_in[r.target_id] {
                    actual_in[r.target_id] = actual_out[m];
                }
            }
        }
    }

    st.mixer_tracks[0].pdc_delay.set_delay(0);
    st.mixer_tracks[0].pdc_out_samples = master_req_in;

    for c in 0..ch_count {
        if !st.channels[c].active {
            st.channels[c].pdc_delay.set_delay(0);
            continue;
        }
        let target = st.channels[c].mixer_track.min(mix_n.saturating_sub(1));
        let target_in = if target == 0 {
            master_req_in
        } else {
            actual_in[target]
        };
        st.channels[c]
            .pdc_delay
            .set_delay(target_in.saturating_sub(ch_lat[c]));
    }

    st.pdc_total_samples = master_req_in.saturating_add(fx_lat[0]);
}

pub fn build_starter_arrangement() -> ArrangementSnapshot {
    let make_step_notes = |hits: &[usize], key: u8, accent: &[usize], base_id: u64| -> Vec<PianoNote> {
        hits.iter()
            .enumerate()
            .map(|(idx, &step)| PianoNote {
                id: base_id + idx as u64,
                start_beat: step as f64 * 0.25,
                duration: 0.25,
                key,
                velocity: if accent.contains(&step) { 0.92 } else { 0.65 },
            })
            .collect()
    };

    let mut pat1: Vec<Vec<PianoNote>> = (0..MAX_CHANNELS).map(|_| Vec::new()).collect();
    pat1[0] = make_step_notes(&[0, 4, 8, 12], 36, &[0, 4, 8, 12], 10);
    pat1[1] = make_step_notes(&[4, 12], 38, &[4, 12], 30);
    pat1[2] = make_step_notes(&[0, 2, 4, 6, 8, 10, 12, 14], 42, &[2, 6, 10, 14], 50);
    pat1[3] = make_step_notes(&[14], 46, &[14], 80);

    let mut pat2: Vec<Vec<PianoNote>> = (0..MAX_CHANNELS).map(|_| Vec::new()).collect();
    pat2[4] = vec![
        PianoNote { id: 101, start_beat: 0.0, duration: 1.5, key: 48, velocity: 0.85 },
        PianoNote { id: 102, start_beat: 0.0, duration: 1.5, key: 55, velocity: 0.72 },
        PianoNote { id: 103, start_beat: 0.0, duration: 1.5, key: 63, velocity: 0.78 },
        PianoNote { id: 104, start_beat: 2.0, duration: 1.5, key: 51, velocity: 0.82 },
        PianoNote { id: 105, start_beat: 2.0, duration: 1.5, key: 58, velocity: 0.75 },
        PianoNote { id: 106, start_beat: 4.0, duration: 1.75, key: 53, velocity: 0.86 },
        PianoNote { id: 107, start_beat: 4.0, duration: 1.75, key: 60, velocity: 0.76 },
        PianoNote { id: 108, start_beat: 4.0, duration: 1.75, key: 67, velocity: 0.8 },
        PianoNote { id: 109, start_beat: 6.0, duration: 1.5, key: 55, velocity: 0.84 },
        PianoNote { id: 110, start_beat: 6.0, duration: 1.5, key: 62, velocity: 0.74 },
    ];

    ArrangementSnapshot {
        patterns: vec![
            PatternData {
                id: 0,
                name: "Drums Main".into(),
                color: "#22d3ee".into(),
                channel_notes: pat1,
            },
            PatternData {
                id: 1,
                name: "Synth Chords".into(),
                color: "#a855f7".into(),
                channel_notes: pat2,
            },
        ],
        clips: vec![
            PlaylistClip {
                id: 1,
                pattern_id: 0,
                lane: 0,
                start_beat: 0.0,
                duration_beats: 16.0,
                offset_beats: 0.0,
            },
            PlaylistClip {
                id: 2,
                pattern_id: 1,
                lane: 1,
                start_beat: 4.0,
                duration_beats: 8.0,
                offset_beats: 0.0,
            },
        ],
        audio_clips: vec![],
        automation_clips: vec![],
    }
}

pub struct DawAudioState {
    pub is_playing: bool,
    pub song_mode: bool,
    pub active_pattern_id: usize,
    pub bpm: f32,
    pub master_gain: f32,
    pub smoothed_gain: f32,
    pub beat_phase: f64,
    pub loop_enabled: bool,
    pub loop_start: f64,
    pub loop_end: f64,
    pub preview_audio: Option<Arc<DecodedAudio>>,
    pub preview_pos: f64,
    pub channels: Vec<ChannelSlot>,
    pub mixer_tracks: Vec<MixerTrackSlot>,
    pub active_mixer_count: usize,
    pub mixer_order: Vec<usize>,
    pub pdc_hash: u64,
    pub pdc_total_samples: u32,
    pub mod_wires: Option<Box<Vec<ModWireDto>>>,
    pub arrangement: Option<Box<ArrangementSnapshot>>,
    pub pool: ChannelPool,
    pub is_recording: bool,
    pub count_in_beats_left: f64,
    pub metronome_enabled: bool,
    pub count_in_bars: u8,
    pub low_latency_monitor: bool,
    pub rec_post_fx: bool,
    pub metro_phase: f32,
    pub metro_env: f32,
    pub metro_freq: f32,
    pub last_metro_beat: i64,
    pub auto_gain_master: bool,
    pub solo_spotlight_env: f32,
}

impl DawAudioState {
    pub fn new() -> Self {
        let mut channels: Vec<ChannelSlot> = (0..MAX_CHANNELS).map(ChannelSlot::new).collect();
        channels[0].active = true;
        channels[0].source = BuiltinSource::Kick;
        channels[0].mixer_track = 1;

        channels[1].active = true;
        channels[1].source = BuiltinSource::Snare;
        channels[1].mixer_track = 2;

        channels[2].active = true;
        channels[2].source = BuiltinSource::ClosedHat;
        channels[2].mixer_track = 3;

        channels[3].active = true;
        channels[3].source = BuiltinSource::OpenHat;
        channels[3].mixer_track = 4;

        channels[4].active = true;
        channels[4].source = BuiltinSource::MiniSynth;
        channels[4].mixer_track = 5;

        let mixer_tracks: Vec<MixerTrackSlot> = (0..MAX_MIXER_TRACKS)
            .map(|id| MixerTrackSlot::new(id, id == 17 || id == 18))
            .collect();

        let mut mixer_order = Vec::with_capacity(MAX_MIXER_TRACKS);
        recompute_mixer_order(&mixer_tracks, INITIAL_MIXER_COUNT, &mut mixer_order);

        Self {
            is_playing: false,
            song_mode: true,
            active_pattern_id: 0,
            bpm: 128.0,
            master_gain: 1.0,
            smoothed_gain: 1.0,
            beat_phase: 0.0,
            loop_enabled: false,
            loop_start: 0.0,
            loop_end: 4.0,
            preview_audio: None,
            preview_pos: 0.0,
            channels,
            mixer_tracks,
            active_mixer_count: INITIAL_MIXER_COUNT,
            mixer_order,
            pdc_hash: u64::MAX,
            pdc_total_samples: 0,
            mod_wires: Some(Box::new(Vec::with_capacity(64))),
            arrangement: Some(Box::new(build_starter_arrangement())),
            pool: ChannelPool::new(),
            is_recording: false,
            count_in_beats_left: 0.0,
            metronome_enabled: false,
            count_in_bars: 1,
            low_latency_monitor: true,
            rec_post_fx: false,
            metro_phase: 0.0,
            metro_env: 0.0,
            metro_freq: 1050.0,
            last_metro_beat: -1,
            auto_gain_master: false,
            solo_spotlight_env: 0.0,
        }
    }
}

enum SupervisorMsg {
    SwitchConfig {
        req: AudioConfigRequest,
        save_prefs: bool,
        reply: mpsc::SyncSender<AudioConfigStatus>,
    },
    UpdateLivePrefs {
        input_monitor_mixer: Option<usize>,
        input_channel_mode: usize,
        input_gain: f32,
        mirror_volume: f32,
    },
    ListStatus {
        reply: mpsc::SyncSender<AudioConfigStatus>,
    },
}

enum ActiveBackend {
    Cpal(cpal::Stream),
    AuraWasapi {
        _capture: Option<RawCaptureStream>,
        _mirror_render: Option<RawRenderStream>,
        _main_render: RawRenderStream,
    },
}

pub struct AudioEngine {
    supervisor_tx: mpsc::Sender<SupervisorMsg>,
    cmd_producer: Arc<Mutex<Option<rtrb::Producer<AudioCommand>>>>,
    scope_consumer: Arc<Mutex<Option<rtrb::Consumer<f32>>>>,
    fft_consumer: Arc<Mutex<Option<rtrb::Consumer<f32>>>>,
    analyzer: Mutex<SpectrumAnalyzer>,
    retired_dev_consumer: Arc<Mutex<Option<rtrb::Consumer<TrackDevice>>>>,
    retired_arr_consumer: Arc<Mutex<Option<rtrb::Consumer<Box<ArrangementSnapshot>>>>>,
    retired_audio_consumer: Arc<Mutex<Option<rtrb::Consumer<Arc<DecodedAudio>>>>>,
    retired_strip_consumer: Arc<Mutex<Option<rtrb::Consumer<Box<ChannelStripConfig>>>>>,
    retired_wires_consumer: Arc<Mutex<Option<rtrb::Consumer<Box<Vec<ModWireDto>>>>>>,
    atomics: Arc<TelemetryAtomics>,
}

impl AudioEngine {
    pub fn new() -> Self {
        let atomics = Arc::new(TelemetryAtomics::new());
        let cmd_producer = Arc::new(Mutex::new(None));
        let scope_consumer = Arc::new(Mutex::new(None));
        let fft_consumer = Arc::new(Mutex::new(None));
        let retired_dev_consumer = Arc::new(Mutex::new(None));
        let retired_arr_consumer = Arc::new(Mutex::new(None));
        let retired_audio_consumer = Arc::new(Mutex::new(None));
        let retired_strip_consumer = Arc::new(Mutex::new(None));
        let retired_wires_consumer = Arc::new(Mutex::new(None));

        let (supervisor_tx, supervisor_rx) = mpsc::channel::<SupervisorMsg>();

        let atomics_clone = Arc::clone(&atomics);
        let cmd_prod_clone = Arc::clone(&cmd_producer);
        let scope_cons_clone = Arc::clone(&scope_consumer);
        let fft_cons_clone = Arc::clone(&fft_consumer);
        let retired_dev_clone = Arc::clone(&retired_dev_consumer);
        let retired_arr_clone = Arc::clone(&retired_arr_consumer);
        let retired_aud_clone = Arc::clone(&retired_audio_consumer);
        let retired_strip_clone = Arc::clone(&retired_strip_consumer);
        let retired_wires_clone = Arc::clone(&retired_wires_consumer);

        std::thread::Builder::new()
            .name("aura-audio-supervisor".into())
            .spawn(move || {
                supervisor_loop(
                    supervisor_rx,
                    atomics_clone,
                    cmd_prod_clone,
                    scope_cons_clone,
                    fft_cons_clone,
                    retired_dev_clone,
                    retired_arr_clone,
                    retired_aud_clone,
                    retired_strip_clone,
                    retired_wires_clone,
                );
            })
            .expect("Failed to spawn audio supervisor thread");

        let engine = Self {
            supervisor_tx,
            cmd_producer,
            scope_consumer,
            fft_consumer,
            analyzer: Mutex::new(SpectrumAnalyzer::new()),
            retired_dev_consumer,
            retired_arr_consumer,
            retired_audio_consumer,
            retired_strip_consumer,
            retired_wires_consumer,
            atomics,
        };

        let prefs = load_audio_prefs();
        TelemetryAtomics::store_f32(&engine.atomics.input_gain_bits, prefs.input_gain.unwrap_or(1.0));
        engine
            .atomics
            .input_channel_mode
            .store(prefs.input_channel_mode.min(2), Ordering::Relaxed);
        engine.atomics.input_monitor_mixer.store(
            prefs.input_monitor_mixer.unwrap_or(usize::MAX),
            Ordering::Relaxed,
        );
        TelemetryAtomics::store_f32(
            &engine.atomics.mirror_gain_bits,
            prefs.mirror_volume.unwrap_or(1.0),
        );

        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let _ = engine.supervisor_tx.send(SupervisorMsg::SwitchConfig {
            req: AudioConfigRequest {
                driver_name: prefs.driver_name.or_else(|| Some("Aura WASAPI (Shared)".into())),
                device_id: prefs.device_id,
                device_name: prefs.device_name,
                buffer_size: prefs.buffer_size,
                sample_rate: prefs.sample_rate,
                input_enabled: Some(prefs.input_enabled),
                input_device_id: prefs.input_device_id,
                input_loopback: Some(prefs.input_loopback),
                input_exclusive: Some(prefs.input_exclusive),
                mirror_enabled: Some(prefs.mirror_enabled),
                mirror_device_id: prefs.mirror_device_id,
            },
            save_prefs: false,
            reply: reply_tx,
        });
        let _ = reply_rx.recv();

        engine
    }

    pub fn set_inspected_mixer(&self, mixer_id: usize) {
        self.atomics
            .inspected_mixer_id
            .store(mixer_id.min(MAX_MIXER_TRACKS - 1), Ordering::Relaxed);
    }

    pub fn set_audio_live_routing(
        &self,
        input_monitor_mixer: Option<usize>,
        input_channel_mode: usize,
        input_gain: f32,
        mirror_volume: f32,
    ) {
        let mon = input_monitor_mixer
            .filter(|&m| m < MAX_MIXER_TRACKS)
            .unwrap_or(usize::MAX);
        let ch_m = input_channel_mode.min(2);
        let in_g = input_gain.clamp(0.0, 4.0);
        let mir_v = mirror_volume.clamp(0.0, 1.5);

        self.atomics.input_monitor_mixer.store(mon, Ordering::Relaxed);
        self.atomics.input_channel_mode.store(ch_m, Ordering::Relaxed);
        TelemetryAtomics::store_f32(&self.atomics.input_gain_bits, in_g);
        TelemetryAtomics::store_f32(&self.atomics.mirror_gain_bits, mir_v);

        let _ = self.supervisor_tx.send(SupervisorMsg::UpdateLivePrefs {
            input_monitor_mixer,
            input_channel_mode: ch_m,
            input_gain: in_g,
            mirror_volume: mir_v,
        });
    }

    pub fn get_live_meters(&self) -> AudioLiveMeters {
        AudioLiveMeters {
            input_peak_l: TelemetryAtomics::load_f32(&self.atomics.input_peak_l_bits),
            input_peak_r: TelemetryAtomics::load_f32(&self.atomics.input_peak_r_bits),
            input_drift_ppm: TelemetryAtomics::load_f32(&self.atomics.input_drift_ppm_bits),
            mirror_drift_ppm: TelemetryAtomics::load_f32(&self.atomics.mirror_drift_ppm_bits),
        }
    }

    pub fn set_plugins_suspended(&self, suspended: bool) {
        self.atomics.plugins_suspended.store(suspended, Ordering::Release);
        if suspended {
            let start = Instant::now();
            while self.atomics.in_audio_callback.load(Ordering::Acquire)
                && start.elapsed().as_millis() < 50
            {
                std::thread::yield_now();
            }
        }
    }

    pub fn send_command(&self, cmd: AudioCommand) {
        if let Ok(mut guard) = self.cmd_producer.lock() {
            if let Some(prod) = guard.as_mut() {
                let _ = prod.push(cmd);
            }
        }
    }

    pub fn pop_retired_resources(&self) -> Vec<AnyAudioProcessor> {
        if let Ok(mut guard) = self.retired_arr_consumer.lock() {
            if let Some(cons) = guard.as_mut() {
                while let Ok(old_arr) = cons.pop() {
                    drop(old_arr);
                }
            }
        }
        if let Ok(mut guard) = self.retired_audio_consumer.lock() {
            if let Some(cons) = guard.as_mut() {
                while let Ok(old_aud) = cons.pop() {
                    drop(old_aud);
                }
            }
        }
        if let Ok(mut guard) = self.retired_strip_consumer.lock() {
            if let Some(cons) = guard.as_mut() {
                while let Ok(old_strip) = cons.pop() {
                    drop(old_strip);
                }
            }
        }
        if let Ok(mut guard) = self.retired_wires_consumer.lock() {
            if let Some(cons) = guard.as_mut() {
                while let Ok(old_wires) = cons.pop() {
                    drop(old_wires);
                }
            }
        }

        let mut plug_out = Vec::new();
        if let Ok(mut guard) = self.retired_dev_consumer.lock() {
            if let Some(cons) = guard.as_mut() {
                while let Ok(dev) = cons.pop() {
                    match dev {
                        TrackDevice::Plugin(p) => plug_out.push(p),
                        other => drop(other),
                    }
                }
            }
        }
        plug_out
    }

    pub fn recording_metrics(&self) -> (f64, u32, u32, f32) {
        let beat = TelemetryAtomics::load_f64(&self.atomics.playhead_beats_bits);
        let sr = self.atomics.sample_rate.load(Ordering::Relaxed).max(44100);
        let buf = self.atomics.buffer_size.load(Ordering::Relaxed).max(64);
        let ci = TelemetryAtomics::load_f32(&self.atomics.count_in_beats_bits);
        (beat, sr, buf, ci)
    }

    pub fn latest_mixer_rms(&self) -> [f32; MAX_MIXER_TRACKS] {
        let mut out = [0.0_f32; MAX_MIXER_TRACKS];
        for i in 0..MAX_MIXER_TRACKS {
            out[i] = TelemetryAtomics::load_f32(&self.atomics.mixer_gated_rms_bits[i]);
        }
        out
    }

    pub fn current_sample_rate(&self) -> u32 {
        self.atomics.sample_rate.load(Ordering::Relaxed).max(44100)
    }

    pub fn configure_audio(&self, req: AudioConfigRequest) -> AudioConfigStatus {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let _ = self.supervisor_tx.send(SupervisorMsg::SwitchConfig {
            req,
            save_prefs: true,
            reply: reply_tx,
        });

        reply_rx
            .recv()
            .unwrap_or_else(|_| fallback_status("Audio supervisor stopped"))
    }

    pub fn get_status(&self) -> AudioConfigStatus {
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        let _ = self
            .supervisor_tx
            .send(SupervisorMsg::ListStatus { reply: reply_tx });

        reply_rx
            .recv()
            .unwrap_or_else(|_| fallback_status("Audio supervisor stopped"))
    }

    pub fn read_telemetry_bytes(&self) -> Vec<u8> {
        let is_playing = if self.atomics.is_playing.load(Ordering::Relaxed) {
            1.0_f32
        } else {
            0.0_f32
        };
        let peak_l = TelemetryAtomics::load_f32(&self.atomics.peak_l_bits);
        let peak_r = TelemetryAtomics::load_f32(&self.atomics.peak_r_bits);
        let cpu_load = TelemetryAtomics::load_f32(&self.atomics.cpu_load_bits);
        let playhead_beats = TelemetryAtomics::load_f64(&self.atomics.playhead_beats_bits) as f32;
        let sample_rate = self.atomics.sample_rate.load(Ordering::Relaxed) as f32;
        let buffer_size = self.atomics.buffer_size.load(Ordering::Relaxed) as f32;
        let latency_ms = TelemetryAtomics::load_f32(&self.atomics.latency_ms_bits);
        let current_step = self.atomics.current_step.load(Ordering::Relaxed) as f32;

        let mut fft_scratch = [0.0_f32; 1024];
        let mut fft_len = 0usize;
        if let Ok(mut guard) = self.fft_consumer.lock() {
            if let Some(cons) = guard.as_mut() {
                let avail = cons.slots();
                if avail > 1024 {
                    for _ in 0..(avail - 1024) {
                        let _ = cons.pop();
                    }
                }
                while fft_len < 1024 {
                    match cons.pop() {
                        Ok(s) => {
                            fft_scratch[fft_len] = s;
                            fft_len += 1;
                        }
                        Err(_) => break,
                    }
                }
            }
        }
        let mut fft_bins = [0.0_f32; SPECTRUM_BINS];
        if let Ok(mut az) = self.analyzer.lock() {
            if fft_len > 0 {
                az.push_samples(&fft_scratch[..fft_len]);
            }
            fft_bins = *az.compute_bins(sample_rate);
        }

        const MAX_WAVE_SAMPLES: usize = 512;
        let mut wave_buf = [0.0_f32; MAX_WAVE_SAMPLES];
        let mut wave_len = 0usize;

        if let Ok(mut guard) = self.scope_consumer.lock() {
            if let Some(cons) = guard.as_mut() {
                let available = cons.slots();
                if available > MAX_WAVE_SAMPLES {
                    for _ in 0..(available - MAX_WAVE_SAMPLES) {
                        let _ = cons.pop();
                    }
                }
                while wave_len < MAX_WAVE_SAMPLES {
                    match cons.pop() {
                        Ok(sample) => {
                            wave_buf[wave_len] = sample;
                            wave_len += 1;
                        }
                        Err(_) => break,
                    }
                }
            }
        }

        let mut bytes = Vec::with_capacity(
            (9 + MAX_CHANNELS + MAX_MIXER_TRACKS + SPECTRUM_BINS + 8 + MAX_MIXER_TRACKS + wave_len)
                * 4,
        );
        let base = [
            is_playing,
            peak_l,
            peak_r,
            cpu_load,
            playhead_beats,
            sample_rate,
            buffer_size,
            latency_ms,
            current_step,
        ];
        for val in base {
            bytes.extend_from_slice(&val.to_le_bytes());
        }
        for i in 0..MAX_CHANNELS {
            let cp = TelemetryAtomics::load_f32(&self.atomics.channel_peaks_bits[i]);
            bytes.extend_from_slice(&cp.to_le_bytes());
        }
        for i in 0..MAX_MIXER_TRACKS {
            let mp = TelemetryAtomics::load_f32(&self.atomics.mixer_peaks_bits[i]);
            bytes.extend_from_slice(&mp.to_le_bytes());
        }
        for val in fft_bins {
            bytes.extend_from_slice(&val.to_le_bytes());
        }
        let sc_hz = TelemetryAtomics::load_f32(&self.atomics.inspected_sc_tracked_hz_bits);
        let sc_gr = TelemetryAtomics::load_f32(&self.atomics.inspected_sc_total_gr_db_bits);
        bytes.extend_from_slice(&sc_hz.to_le_bytes());
        bytes.extend_from_slice(&sc_gr.to_le_bytes());
        for b in 0..6 {
            let cut = TelemetryAtomics::load_f32(&self.atomics.inspected_sc_band_cuts_bits[b]);
            bytes.extend_from_slice(&cut.to_le_bytes());
        }
        for i in 0..MAX_MIXER_TRACKS {
            let ag = TelemetryAtomics::load_f32(&self.atomics.mixer_auto_gains_bits[i]);
            bytes.extend_from_slice(&ag.to_le_bytes());
        }
        for &sample in &wave_buf[..wave_len] {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
        bytes
    }
}

fn available_driver_names() -> Vec<String> {
    let mut drivers = vec![
        "Aura WASAPI (Shared)".to_string(),
        "Aura WASAPI (Exclusive)".to_string(),
    ];
    for h in cpal::available_hosts() {
        drivers.push(h.name().to_string());
    }
    drivers
}

fn wasapi_render_devices_dto() -> Vec<AudioDeviceInfo> {
    list_wasapi_endpoints(false)
        .into_iter()
        .map(|e| AudioDeviceInfo {
            id: e.id,
            name: e.name,
            is_default: e.is_default,
            sample_rate: e.sample_rate,
            min_shared_frames: e.min_shared_frames,
            exclusive_rates: e.exclusive_rates,
        })
        .collect()
}

fn wasapi_capture_devices_dto() -> Vec<AudioDeviceInfo> {
    list_wasapi_endpoints(true)
        .into_iter()
        .map(|e| AudioDeviceInfo {
            id: e.id,
            name: e.name,
            is_default: e.is_default,
            sample_rate: e.sample_rate,
            min_shared_frames: e.min_shared_frames,
            exclusive_rates: e.exclusive_rates,
        })
        .collect()
}

fn fallback_status(err: &str) -> AudioConfigStatus {
    AudioConfigStatus {
        available_drivers: available_driver_names(),
        asio_compiled: cfg!(feature = "asio"),
        driver_name: "Aura WASAPI (Shared)".into(),
        device_id: String::new(),
        device_name: "Unavailable".into(),
        sample_rate: 48000,
        supported_sample_rates: vec![48000],
        buffer_size: 480,
        min_hw_frames: 480,
        latency_ms: 10.0,
        available_devices: vec![],
        available_inputs: vec![],
        input_enabled: false,
        input_device_id: String::new(),
        input_device_name: String::new(),
        input_loopback: false,
        input_exclusive: false,
        input_sample_rate: 48000,
        input_buffer_size: 0,
        input_channel_mode: 0,
        input_monitor_mixer: None,
        input_gain: 1.0,
        mirror_enabled: false,
        mirror_device_id: String::new(),
        mirror_device_name: String::new(),
        mirror_volume: 1.0,
        mirror_sample_rate: 48000,
        mirror_buffer_size: 0,
        error: Some(err.into()),
    }
}

fn enrich_status_live(st: &mut AudioConfigStatus, prefs: &SavedAudioPrefs) {
    st.available_drivers = available_driver_names();
    st.input_enabled = prefs.input_enabled;
    st.input_loopback = prefs.input_loopback;
    st.input_exclusive = prefs.input_exclusive;
    st.input_channel_mode = prefs.input_channel_mode;
    st.input_monitor_mixer = prefs.input_monitor_mixer;
    st.input_gain = prefs.input_gain.unwrap_or(1.0);
    st.mirror_enabled = prefs.mirror_enabled;
    st.mirror_volume = prefs.mirror_volume.unwrap_or(1.0);
}

fn supervisor_loop(
    rx: mpsc::Receiver<SupervisorMsg>,
    atomics: Arc<TelemetryAtomics>,
    cmd_prod_slot: Arc<Mutex<Option<rtrb::Producer<AudioCommand>>>>,
    scope_cons_slot: Arc<Mutex<Option<rtrb::Consumer<f32>>>>,
    fft_cons_slot: Arc<Mutex<Option<rtrb::Consumer<f32>>>>,
    retired_dev_slot: Arc<Mutex<Option<rtrb::Consumer<TrackDevice>>>>,
    retired_arr_slot: Arc<Mutex<Option<rtrb::Consumer<Box<ArrangementSnapshot>>>>>,
    retired_aud_slot: Arc<Mutex<Option<rtrb::Consumer<Arc<DecodedAudio>>>>>,
    retired_strip_slot: Arc<Mutex<Option<rtrb::Consumer<Box<ChannelStripConfig>>>>>,
    retired_wires_slot: Arc<Mutex<Option<rtrb::Consumer<Box<Vec<ModWireDto>>>>>>,
) {
    let mut _active_backend: Option<ActiveBackend> = None;
    let mut active_ret_rx: Option<mpsc::Receiver<DawAudioState>> = None;
    let mut held_state: Option<DawAudioState> = Some(DawAudioState::new());
    let mut cur_prefs = load_audio_prefs();
    let mut last_status = fallback_status("Initializing");
    last_status.error = None;

    while let Ok(msg) = rx.recv() {
        match msg {
            SupervisorMsg::UpdateLivePrefs {
                input_monitor_mixer,
                input_channel_mode,
                input_gain,
                mirror_volume,
            } => {
                cur_prefs.input_monitor_mixer = input_monitor_mixer;
                cur_prefs.input_channel_mode = input_channel_mode;
                cur_prefs.input_gain = Some(input_gain);
                cur_prefs.mirror_volume = Some(mirror_volume);
                save_audio_prefs(&cur_prefs);
                enrich_status_live(&mut last_status, &cur_prefs);
            }
            SupervisorMsg::ListStatus { reply } => {
                let mut status = last_status.clone();
                enrich_status_live(&mut status, &cur_prefs);
                status.sample_rate = atomics.sample_rate.load(Ordering::Relaxed);
                status.buffer_size = atomics.buffer_size.load(Ordering::Relaxed);
                status.latency_ms = TelemetryAtomics::load_f32(&atomics.latency_ms_bits);
                let _ = reply.send(status);
            }
            SupervisorMsg::SwitchConfig {
                req,
                save_prefs,
                reply,
            } => {
                if let Some(d) = req.driver_name.clone() {
                    cur_prefs.driver_name = Some(d);
                }
                if req.device_id.is_some() {
                    cur_prefs.device_id = req.device_id.clone();
                }
                if req.device_name.is_some() {
                    cur_prefs.device_name = req.device_name.clone();
                }
                if req.buffer_size.is_some() {
                    cur_prefs.buffer_size = req.buffer_size;
                }
                if let Some(sr) = req.sample_rate {
                    cur_prefs.sample_rate = if sr >= 8000 { Some(sr) } else { None };
                }
                if let Some(ie) = req.input_enabled {
                    cur_prefs.input_enabled = ie;
                }
                if req.input_device_id.is_some() {
                    cur_prefs.input_device_id = req.input_device_id.clone();
                }
                if let Some(il) = req.input_loopback {
                    cur_prefs.input_loopback = il;
                }
                if let Some(ix) = req.input_exclusive {
                    cur_prefs.input_exclusive = ix;
                }
                if let Some(me) = req.mirror_enabled {
                    cur_prefs.mirror_enabled = me;
                }
                if req.mirror_device_id.is_some() {
                    cur_prefs.mirror_device_id = req.mirror_device_id.clone();
                }

                let driver_str = cur_prefs
                    .driver_name
                    .clone()
                    .unwrap_or_else(|| "Aura WASAPI (Shared)".into());

                let had_stream = _active_backend.is_some();
                _active_backend = None;

                let recovered_from_stream = active_ret_rx
                    .take()
                    .and_then(|r| r.recv_timeout(Duration::from_secs(5)).ok());
                let current_state = recovered_from_stream
                    .or_else(|| held_state.take())
                    .unwrap_or_else(DawAudioState::new);

                if had_stream && driver_str.eq_ignore_ascii_case("ASIO") {
                    std::thread::sleep(Duration::from_millis(80));
                }

                if driver_str.starts_with("Aura WASAPI") {
                    let exclusive = driver_str.contains("Exclusive");
                    let renders = wasapi_render_devices_dto();
                    let captures = wasapi_capture_devices_dto();

                    let main_ep = cur_prefs
                        .device_id
                        .as_deref()
                        .and_then(|id| renders.iter().find(|d| d.id == id))
                        .or_else(|| {
                            cur_prefs
                                .device_name
                                .as_deref()
                                .and_then(|n| renders.iter().find(|d| d.name == n))
                        })
                        .or_else(|| renders.iter().find(|d| d.is_default))
                        .or_else(|| renders.first())
                        .cloned();

                    let Some(main_ep) = main_ep else {
                        held_state = Some(current_state);
                        last_status = fallback_status("No WASAPI output device found");
                        last_status.available_devices = renders;
                        last_status.available_inputs = captures;
                        enrich_status_live(&mut last_status, &cur_prefs);
                        let _ = reply.send(last_status.clone());
                        continue;
                    };

                    let in_list = if cur_prefs.input_loopback {
                        &renders
                    } else {
                        &captures
                    };
                    let in_ep = cur_prefs
                        .input_device_id
                        .as_deref()
                        .and_then(|id| in_list.iter().find(|d| d.id == id))
                        .or_else(|| in_list.iter().find(|d| d.is_default))
                        .or_else(|| in_list.first())
                        .cloned();

                    let mir_ep = cur_prefs
                        .mirror_device_id
                        .as_deref()
                        .and_then(|id| renders.iter().find(|d| d.id == id))
                        .or_else(|| renders.iter().find(|d| d.id != main_ep.id))
                        .or_else(|| renders.first())
                        .cloned();

                    match start_aura_wasapi_backend(
                        &main_ep,
                        exclusive,
                        cur_prefs.buffer_size.unwrap_or(0),
                        if exclusive {
                            cur_prefs.sample_rate.unwrap_or(0)
                        } else {
                            0
                        },
                        cur_prefs.input_enabled,
                        in_ep.as_ref(),
                        cur_prefs.input_loopback,
                        cur_prefs.input_exclusive,
                        cur_prefs.mirror_enabled,
                        mir_ep.as_ref(),
                        Arc::clone(&atomics),
                        current_state,
                    ) {
                        Ok(res) => {
                            if let Ok(mut g) = cmd_prod_slot.lock() {
                                *g = Some(res.cmd_prod);
                            }
                            if let Ok(mut g) = scope_cons_slot.lock() {
                                *g = Some(res.scope_cons);
                            }
                            if let Ok(mut g) = fft_cons_slot.lock() {
                                *g = Some(res.fft_cons);
                            }
                            if let Ok(mut g) = retired_dev_slot.lock() {
                                *g = Some(res.ret_dev);
                            }
                            if let Ok(mut g) = retired_arr_slot.lock() {
                                *g = Some(res.ret_arr);
                            }
                            if let Ok(mut g) = retired_aud_slot.lock() {
                                *g = Some(res.ret_aud);
                            }
                            if let Ok(mut g) = retired_strip_slot.lock() {
                                *g = Some(res.ret_strip);
                            }
                            if let Ok(mut g) = retired_wires_slot.lock() {
                                *g = Some(res.ret_wires);
                            }

                            _active_backend = Some(res.backend);
                            active_ret_rx = Some(res.ret_rx);

                            cur_prefs.device_id = Some(main_ep.id.clone());
                            cur_prefs.device_name = Some(main_ep.name.clone());
                            if let Some(ref ie) = in_ep {
                                cur_prefs.input_device_id = Some(ie.id.clone());
                            }
                            if let Some(ref me) = mir_ep {
                                cur_prefs.mirror_device_id = Some(me.id.clone());
                            }
                            if save_prefs {
                                save_audio_prefs(&cur_prefs);
                            }

                            let latency_ms =
                                (res.buffer_size as f32 / res.sample_rate as f32) * 1000.0;
                            atomics.sample_rate.store(res.sample_rate, Ordering::Relaxed);
                            atomics.buffer_size.store(res.buffer_size, Ordering::Relaxed);
                            TelemetryAtomics::store_f32(&atomics.latency_ms_bits, latency_ms);

                            let supported_rates = if exclusive {
                                if main_ep.exclusive_rates.is_empty() {
                                    vec![res.sample_rate]
                                } else {
                                    main_ep.exclusive_rates.clone()
                                }
                            } else {
                                vec![res.sample_rate]
                            };

                            last_status = AudioConfigStatus {
                                available_drivers: available_driver_names(),
                                asio_compiled: cfg!(feature = "asio"),
                                driver_name: driver_str,
                                device_id: main_ep.id,
                                device_name: main_ep.name,
                                sample_rate: res.sample_rate,
                                supported_sample_rates: supported_rates,
                                buffer_size: res.buffer_size,
                                min_hw_frames: res.min_hw_frames,
                                latency_ms,
                                available_devices: renders,
                                available_inputs: captures,
                                input_enabled: cur_prefs.input_enabled,
                                input_device_id: in_ep
                                    .as_ref()
                                    .map(|e| e.id.clone())
                                    .unwrap_or_default(),
                                input_device_name: in_ep
                                    .as_ref()
                                    .map(|e| e.name.clone())
                                    .unwrap_or_default(),
                                input_loopback: cur_prefs.input_loopback,
                                input_exclusive: cur_prefs.input_exclusive,
                                input_sample_rate: res.in_sr,
                                input_buffer_size: res.in_buf,
                                input_channel_mode: cur_prefs.input_channel_mode,
                                input_monitor_mixer: cur_prefs.input_monitor_mixer,
                                input_gain: cur_prefs.input_gain.unwrap_or(1.0),
                                mirror_enabled: cur_prefs.mirror_enabled,
                                mirror_device_id: mir_ep
                                    .as_ref()
                                    .map(|e| e.id.clone())
                                    .unwrap_or_default(),
                                mirror_device_name: mir_ep
                                    .as_ref()
                                    .map(|e| e.name.clone())
                                    .unwrap_or_default(),
                                mirror_volume: cur_prefs.mirror_volume.unwrap_or(1.0),
                                mirror_sample_rate: res.mir_sr,
                                mirror_buffer_size: res.mir_buf,
                                error: res.soft_warn,
                            };
                        }
                        Err((err, recovered)) => {
                            held_state = Some(recovered);
                            last_status = fallback_status(&err);
                            last_status.driver_name = driver_str;
                            last_status.device_id = main_ep.id;
                            last_status.device_name = main_ep.name;
                            last_status.supported_sample_rates = if exclusive {
                                main_ep.exclusive_rates.clone()
                            } else {
                                vec![main_ep.sample_rate]
                            };
                            last_status.buffer_size = 0;
                            last_status.latency_ms = 0.0;
                            last_status.available_devices = renders;
                            last_status.available_inputs = captures;
                            atomics.buffer_size.store(0, Ordering::Relaxed);
                            TelemetryAtomics::store_f32(&atomics.latency_ms_bits, 0.0);
                            enrich_status_live(&mut last_status, &cur_prefs);
                        }
                    }

                    let _ = reply.send(last_status.clone());
                    continue;
                }

                let selected_host_id = cpal::available_hosts()
                    .into_iter()
                    .find(|id| id.name().eq_ignore_ascii_case(&driver_str))
                    .unwrap_or_else(|| cpal::default_host().id());

                let host = match cpal::host_from_id(selected_host_id) {
                    Ok(h) => h,
                    Err(e) => {
                        held_state = Some(current_state);
                        last_status = fallback_status(&format!("Driver unavailable: {e}"));
                        let _ = reply.send(last_status.clone());
                        continue;
                    }
                };

                let actual_driver = host.id().name().to_string();
                let available_devices = list_cpal_devices(&host);
                let captures = wasapi_capture_devices_dto();
                let target_device = match &cur_prefs.device_name {
                    Some(name) => {
                        find_device_by_name(&host, name).or_else(|| host.default_output_device())
                    }
                    None => host.default_output_device(),
                };

                let Some(device) = target_device else {
                    held_state = Some(current_state);
                    last_status = fallback_status("No output audio device found");
                    last_status.driver_name = actual_driver;
                    last_status.available_devices = available_devices;
                    last_status.available_inputs = captures;
                    enrich_status_live(&mut last_status, &cur_prefs);
                    let _ = reply.send(last_status.clone());
                    continue;
                };

                let dev_name = device.name().unwrap_or_else(|_| "Unknown Device".into());

                match start_cpal_stream_on_device(
                    &device,
                    actual_driver.eq_ignore_ascii_case("ASIO"),
                    cur_prefs.buffer_size,
                    cur_prefs.sample_rate,
                    Arc::clone(&atomics),
                    current_state,
                ) {
                    Ok((
                        stream,
                        ret_rx,
                        cmd_prod,
                        scope_cons,
                        fft_cons,
                        ret_dev,
                        ret_arr,
                        ret_aud,
                        ret_strip,
                        ret_wires,
                        sr,
                        buf_size,
                    )) => {
                        if let Ok(mut g) = cmd_prod_slot.lock() {
                            *g = Some(cmd_prod);
                        }
                        if let Ok(mut g) = scope_cons_slot.lock() {
                            *g = Some(scope_cons);
                        }
                        if let Ok(mut g) = fft_cons_slot.lock() {
                            *g = Some(fft_cons);
                        }
                        if let Ok(mut g) = retired_dev_slot.lock() {
                            *g = Some(ret_dev);
                        }
                        if let Ok(mut g) = retired_arr_slot.lock() {
                            *g = Some(ret_arr);
                        }
                        if let Ok(mut g) = retired_aud_slot.lock() {
                            *g = Some(ret_aud);
                        }
                        if let Ok(mut g) = retired_strip_slot.lock() {
                            *g = Some(ret_strip);
                        }
                        if let Ok(mut g) = retired_wires_slot.lock() {
                            *g = Some(ret_wires);
                        }
                        _active_backend = Some(ActiveBackend::Cpal(stream));
                        active_ret_rx = Some(ret_rx);

                        cur_prefs.device_name = Some(dev_name.clone());
                        if save_prefs {
                            save_audio_prefs(&cur_prefs);
                        }

                        let latency_ms = (buf_size as f32 / sr as f32) * 1000.0;
                        atomics.sample_rate.store(sr, Ordering::Relaxed);
                        atomics.buffer_size.store(buf_size, Ordering::Relaxed);
                        TelemetryAtomics::store_f32(&atomics.latency_ms_bits, latency_ms);

                        let supported_rates = available_devices
                            .iter()
                            .find(|d| d.name == dev_name)
                            .map(|d| d.exclusive_rates.clone())
                            .filter(|v| !v.is_empty())
                            .unwrap_or_else(|| vec![sr]);

                        last_status = AudioConfigStatus {
                            available_drivers: available_driver_names(),
                            asio_compiled: cfg!(feature = "asio"),
                            driver_name: actual_driver,
                            device_id: dev_name.clone(),
                            device_name: dev_name,
                            sample_rate: sr,
                            supported_sample_rates: supported_rates,
                            buffer_size: buf_size,
                            min_hw_frames: buf_size,
                            latency_ms,
                            available_devices,
                            available_inputs: captures,
                            input_enabled: false,
                            input_device_id: String::new(),
                            input_device_name: String::new(),
                            input_loopback: cur_prefs.input_loopback,
                            input_exclusive: cur_prefs.input_exclusive,
                            input_sample_rate: 48000,
                            input_buffer_size: 0,
                            input_channel_mode: cur_prefs.input_channel_mode,
                            input_monitor_mixer: cur_prefs.input_monitor_mixer,
                            input_gain: cur_prefs.input_gain.unwrap_or(1.0),
                            mirror_enabled: false,
                            mirror_device_id: String::new(),
                            mirror_device_name: String::new(),
                            mirror_volume: cur_prefs.mirror_volume.unwrap_or(1.0),
                            mirror_sample_rate: 48000,
                            mirror_buffer_size: 0,
                            error: None,
                        };
                    }
                    Err((err, recovered_state)) => {
                        held_state = Some(recovered_state);
                        last_status = fallback_status(&err);
                        last_status.driver_name = actual_driver;
                        last_status.device_name = dev_name;
                        last_status.available_devices = available_devices;
                        last_status.available_inputs = captures;
                        enrich_status_live(&mut last_status, &cur_prefs);
                    }
                }

                let _ = reply.send(last_status.clone());
            }
        }
    }
}

struct AuraStartedResult {
    backend: ActiveBackend,
    ret_rx: mpsc::Receiver<DawAudioState>,
    cmd_prod: rtrb::Producer<AudioCommand>,
    scope_cons: rtrb::Consumer<f32>,
    fft_cons: rtrb::Consumer<f32>,
    ret_dev: rtrb::Consumer<TrackDevice>,
    ret_arr: rtrb::Consumer<Box<ArrangementSnapshot>>,
    ret_aud: rtrb::Consumer<Arc<DecodedAudio>>,
    ret_strip: rtrb::Consumer<Box<ChannelStripConfig>>,
    ret_wires: rtrb::Consumer<Box<Vec<ModWireDto>>>,
    sample_rate: u32,
    buffer_size: u32,
    min_hw_frames: u32,
    in_sr: u32,
    in_buf: u32,
    mir_sr: u32,
    mir_buf: u32,
    soft_warn: Option<String>,
}

#[allow(clippy::too_many_arguments)]
fn start_aura_wasapi_backend(
    main_ep: &AudioDeviceInfo,
    exclusive_main: bool,
    requested_frames: u32,
    requested_sample_rate: u32,
    input_enabled: bool,
    in_ep: Option<&AudioDeviceInfo>,
    input_loopback: bool,
    input_exclusive: bool,
    mirror_enabled: bool,
    mir_ep: Option<&AudioDeviceInfo>,
    atomics: Arc<TelemetryAtomics>,
    state: DawAudioState,
) -> Result<AuraStartedResult, (String, DawAudioState)> {
    let (ret_tx, ret_rx) = mpsc::sync_channel::<DawAudioState>(1);
    let (cmd_prod, mut cmd_cons) = RingBuffer::<AudioCommand>::new(4096);
    let (mut scope_prod, scope_cons) = RingBuffer::<f32>::new(4096);
    let (mut fft_prod, fft_cons) = RingBuffer::<f32>::new(4096);
    let (mut ret_dev_prod, ret_dev) = RingBuffer::<TrackDevice>::new(256);
    let (mut ret_arr_prod, ret_arr) = RingBuffer::<Box<ArrangementSnapshot>>::new(128);
    let (mut ret_aud_prod, ret_aud) = RingBuffer::<Arc<DecodedAudio>>::new(128);
    let (mut ret_strip_prod, ret_strip) = RingBuffer::<Box<ChannelStripConfig>>::new(256);
    let (mut ret_wires_prod, ret_wires) = RingBuffer::<Box<Vec<ModWireDto>>>::new(128);

    let mut warnings: Vec<String> = Vec::new();

    let mut capture_stream: Option<RawCaptureStream> = None;
    let mut in_puller: Option<DriftPuller> = None;
    let mut in_shared_opt = None;
    let mut in_sr = 48000u32;
    let mut in_buf = 0u32;

    if input_enabled {
        if let Some(iep) = in_ep {
            let (mut in_prod, puller, in_shared) =
                DriftPuller::new(16384, iep.sample_rate.max(44100), 512);
            let in_sr_ref = Arc::clone(&in_shared.src_sr);
            let cap_req_sr = if input_exclusive
                && requested_sample_rate > 0
                && iep.exclusive_rates.contains(&requested_sample_rate)
            {
                requested_sample_rate
            } else {
                0
            };
            match RawCaptureStream::start(
                &iep.id,
                input_exclusive,
                input_loopback,
                requested_frames,
                cap_req_sr,
                move |l, r, sr| {
                    in_sr_ref.store(sr, Ordering::Relaxed);
                    for i in 0..l.len() {
                        if in_prod.slots() >= 2 {
                            let _ = in_prod.push(l[i]);
                            let _ = in_prod.push(r[i]);
                        } else {
                            break;
                        }
                    }
                },
            ) {
                Ok(cap) => {
                    in_sr = cap.sample_rate;
                    in_buf = cap.buffer_frames;
                    in_shared.src_sr.store(in_sr, Ordering::Relaxed);
                    capture_stream = Some(cap);
                    in_puller = Some(puller);
                    in_shared_opt = Some(in_shared);
                }
                Err(e) => {
                    warnings.push(format!("Input ({}) не запущен: {e}", iep.name));
                }
            }
        }
    }

    let mut mirror_prod_opt = None;
    let mut mirror_puller_opt = None;
    let mut mirror_shared_opt = None;
    if mirror_enabled && mir_ep.is_some() {
        let (mprod, mpuller, mshared) = DriftPuller::new(16384, 48000, 512);
        mirror_prod_opt = Some(mprod);
        mirror_puller_opt = Some(mpuller);
        mirror_shared_opt = Some(mshared);
    }

    let shared_guard = Arc::new(Mutex::new(Some(StateDropGuard {
        state: Some(state),
        return_tx: ret_tx,
    })));
    let cb_guard = Arc::clone(&shared_guard);
    let atomics_main = Arc::clone(&atomics);
    let in_shared_for_main = in_shared_opt.clone();

    let mut env_peak_l = 0.0_f32;
    let mut env_peak_r = 0.0_f32;
    let mut smoothed_cpu = 0.0_f32;
    let mut in_buf_l = vec![0.0_f32; SCRATCH_SIZE];
    let mut in_buf_r = vec![0.0_f32; SCRATCH_SIZE];

    let main_res = RawRenderStream::start(
        &main_ep.id,
        exclusive_main,
        requested_frames,
        requested_sample_rate,
        move |out_l, out_r, sr_u32| {
            let frames = out_l.len().min(SCRATCH_SIZE);
            if frames == 0 {
                return;
            }
            let (in_slice_l, in_slice_r) = if let Some(ref mut puller) = in_puller {
                puller.pull_stereo(&mut in_buf_l[..frames], &mut in_buf_r[..frames], sr_u32, 1.0);
                if let Some(ref sh) = in_shared_for_main {
                    atomics_main
                        .input_drift_ppm_bits
                        .store(sh.drift_ppm_bits.load(Ordering::Relaxed), Ordering::Relaxed);
                }
                (&in_buf_l[..frames], &in_buf_r[..frames])
            } else {
                atomics_main.input_peak_l_bits.store(0, Ordering::Relaxed);
                atomics_main.input_peak_r_bits.store(0, Ordering::Relaxed);
                atomics_main.input_drift_ppm_bits.store(0, Ordering::Relaxed);
                (&in_buf_l[..0], &in_buf_r[..0])
            };

            run_audio_callback(
                &cb_guard,
                &atomics_main,
                &mut cmd_cons,
                &mut scope_prod,
                &mut fft_prod,
                &mut ret_dev_prod,
                &mut ret_arr_prod,
                &mut ret_aud_prod,
                &mut ret_strip_prod,
                &mut ret_wires_prod,
                in_slice_l,
                in_slice_r,
                &mut out_l[..frames],
                &mut out_r[..frames],
                sr_u32 as f32,
                &mut env_peak_l,
                &mut env_peak_r,
                &mut smoothed_cpu,
            );

            if let Some(ref mut mprod) = mirror_prod_opt {
                for i in 0..frames {
                    if mprod.slots() >= 2 {
                        let _ = mprod.push(out_l[i]);
                        let _ = mprod.push(out_r[i]);
                    } else {
                        break;
                    }
                }
            }
        },
    );

    let main_render = match main_res {
        Ok(r) => r,
        Err(e) => {
            drop(capture_stream);
            let recovered = shared_guard
                .lock()
                .ok()
                .and_then(|mut g| g.as_mut().and_then(|rg| rg.state.take()))
                .unwrap_or_else(DawAudioState::new);
            return Err((e, recovered));
        }
    };

    let main_sr = main_render.sample_rate;
    let main_buf = main_render.buffer_frames;
    let min_hw = main_render.min_hw_frames;

    if let Some(ref sh) = in_shared_opt {
        let tgt = (in_buf + main_buf).max(256);
        sh.target_fill.store(tgt, Ordering::Relaxed);
    }

    let mut mirror_render: Option<RawRenderStream> = None;
    let mut mir_sr = 48000u32;
    let mut mir_buf = 0u32;
    if mirror_enabled {
        if let (Some(mep), Some(mut mpuller), Some(mshared)) =
            (mir_ep, mirror_puller_opt, mirror_shared_opt)
        {
            mshared.src_sr.store(main_sr, Ordering::Relaxed);
            mshared.target_fill.store((main_buf * 2).max(256), Ordering::Relaxed);
            let atomics_mir = Arc::clone(&atomics);
            let mshared_ref = mshared.clone();
            match RawRenderStream::start(&mep.id, false, main_buf, 0, move |out_l, out_r, sr| {
                let g = TelemetryAtomics::load_f32(&atomics_mir.mirror_gain_bits);
                mpuller.pull_stereo(out_l, out_r, sr, g);
                atomics_mir
                    .mirror_drift_ppm_bits
                    .store(mshared_ref.drift_ppm_bits.load(Ordering::Relaxed), Ordering::Relaxed);
            }) {
                Ok(mr) => {
                    mir_sr = mr.sample_rate;
                    mir_buf = mr.buffer_frames;
                    mshared
                        .target_fill
                        .store((main_buf + mir_buf).max(256), Ordering::Relaxed);
                    mirror_render = Some(mr);
                }
                Err(e) => {
                    warnings.push(format!("Выход 2 ({}) не запущен: {e}", mep.name));
                }
            }
        }
    } else {
        atomics.mirror_drift_ppm_bits.store(0, Ordering::Relaxed);
    }

    let soft_warn = if warnings.is_empty() {
        None
    } else {
        Some(warnings.join(" | "))
    };

    Ok(AuraStartedResult {
        backend: ActiveBackend::AuraWasapi {
            _capture: capture_stream,
            _mirror_render: mirror_render,
            _main_render: main_render,
        },
        ret_rx,
        cmd_prod,
        scope_cons,
        fft_cons,
        ret_dev,
        ret_arr,
        ret_aud,
        ret_strip,
        ret_wires,
        sample_rate: main_sr,
        buffer_size: main_buf,
        min_hw_frames: min_hw,
        in_sr,
        in_buf,
        mir_sr,
        mir_buf,
        soft_warn,
    })
}

fn list_cpal_devices(host: &cpal::Host) -> Vec<AudioDeviceInfo> {
    let default_name = host.default_output_device().and_then(|d| d.name().ok());
    let mut result = Vec::new();
    if let Ok(devices) = host.output_devices() {
        for dev in devices {
            if let Ok(name) = dev.name() {
                let is_default = default_name.as_deref() == Some(name.as_str());
                let mut rates = Vec::new();
                if let Ok(cfgs) = dev.supported_output_configs() {
                    let ranges: Vec<(u32, u32)> = cfgs
                        .map(|c| (c.min_sample_rate().0, c.max_sample_rate().0))
                        .collect();
                    for &sr in &[44100u32, 48000, 88200, 96000, 176400, 192000] {
                        if ranges.iter().any(|&(mn, mx)| sr >= mn && sr <= mx) {
                            rates.push(sr);
                        }
                    }
                }
                result.push(AudioDeviceInfo {
                    id: name.clone(),
                    name,
                    is_default,
                    sample_rate: rates.first().copied().unwrap_or(48000),
                    min_shared_frames: 480,
                    exclusive_rates: rates,
                });
            }
        }
    }
    result
}

fn find_device_by_name(host: &cpal::Host, target: &str) -> Option<cpal::Device> {
    host.output_devices()
        .ok()?
        .find(|d| d.name().ok().as_deref() == Some(target))
}

fn start_cpal_stream_on_device(
    device: &cpal::Device,
    is_asio: bool,
    requested_buffer_size: Option<u32>,
    requested_sample_rate: Option<u32>,
    atomics: Arc<TelemetryAtomics>,
    state: DawAudioState,
) -> Result<
    (
        cpal::Stream,
        mpsc::Receiver<DawAudioState>,
        rtrb::Producer<AudioCommand>,
        rtrb::Consumer<f32>,
        rtrb::Consumer<f32>,
        rtrb::Consumer<TrackDevice>,
        rtrb::Consumer<Box<ArrangementSnapshot>>,
        rtrb::Consumer<Arc<DecodedAudio>>,
        rtrb::Consumer<Box<ChannelStripConfig>>,
        rtrb::Consumer<Box<Vec<ModWireDto>>>,
        u32,
        u32,
    ),
    (String, DawAudioState),
> {
    let supported_config = match device.default_output_config() {
        Ok(c) => c,
        Err(e) => return Err((format!("Default output config error: {e}"), state)),
    };

    let sample_format = supported_config.sample_format();
    let mut sample_rate = supported_config.sample_rate().0;
    let mut stream_config: cpal::StreamConfig = supported_config.clone().into();

    if let Some(req_sr) = requested_sample_rate.filter(|&r| r >= 8000) {
        if let Ok(mut cfgs) = device.supported_output_configs() {
            if cfgs.any(|c| req_sr >= c.min_sample_rate().0 && req_sr <= c.max_sample_rate().0) {
                sample_rate = req_sr;
                stream_config.sample_rate = cpal::SampleRate(req_sr);
            }
        }
    }

    let safe_req = if is_asio {
        requested_buffer_size.filter(|&b| b > 0 && b != 480)
    } else {
        requested_buffer_size.filter(|&b| b > 0)
    };

    let mut est_buf_size = match *supported_config.buffer_size() {
        cpal::SupportedBufferSize::Range { min, max } => {
            if is_asio {
                512u32.clamp(min, max)
            } else {
                (sample_rate / 100).clamp(min, max)
            }
        }
        cpal::SupportedBufferSize::Unknown => {
            if is_asio {
                512
            } else {
                (sample_rate / 100).max(128)
            }
        }
    };

    if let Some(req_buf) = safe_req {
        match *supported_config.buffer_size() {
            cpal::SupportedBufferSize::Range { min, max } => {
                let clamped = req_buf.clamp(min, max);
                stream_config.buffer_size = cpal::BufferSize::Fixed(clamped);
                est_buf_size = clamped;
            }
            cpal::SupportedBufferSize::Unknown => {
                stream_config.buffer_size = cpal::BufferSize::Fixed(req_buf);
                est_buf_size = req_buf;
            }
        }
    }

    match build_cpal_and_play(
        device,
        &stream_config,
        sample_format,
        Arc::clone(&atomics),
        state,
    ) {
        Ok((
            stream,
            ret_rx,
            cmd_prod,
            scope_cons,
            fft_cons,
            ret_dev,
            ret_arr,
            ret_aud,
            ret_strip,
            ret_wires,
        )) => Ok((
            stream,
            ret_rx,
            cmd_prod,
            scope_cons,
            fft_cons,
            ret_dev,
            ret_arr,
            ret_aud,
            ret_strip,
            ret_wires,
            sample_rate,
            est_buf_size,
        )),
        Err((first_err, recovered)) if safe_req.is_some() => {
            stream_config.buffer_size = cpal::BufferSize::Default;
            match build_cpal_and_play(device, &stream_config, sample_format, atomics, recovered) {
                Ok((
                    stream,
                    ret_rx,
                    cmd_prod,
                    scope_cons,
                    fft_cons,
                    ret_dev,
                    ret_arr,
                    ret_aud,
                    ret_strip,
                    ret_wires,
                )) => Ok((
                    stream,
                    ret_rx,
                    cmd_prod,
                    scope_cons,
                    fft_cons,
                    ret_dev,
                    ret_arr,
                    ret_aud,
                    ret_strip,
                    ret_wires,
                    sample_rate,
                    est_buf_size,
                )),
                Err((err2, r2)) => Err((format!("{first_err}; fallback failed: {err2}"), r2)),
            }
        }
        Err(e) => Err(e),
    }
}

fn build_cpal_and_play(
    device: &cpal::Device,
    stream_config: &cpal::StreamConfig,
    sample_format: cpal::SampleFormat,
    atomics: Arc<TelemetryAtomics>,
    state: DawAudioState,
) -> Result<
    (
        cpal::Stream,
        mpsc::Receiver<DawAudioState>,
        rtrb::Producer<AudioCommand>,
        rtrb::Consumer<f32>,
        rtrb::Consumer<f32>,
        rtrb::Consumer<TrackDevice>,
        rtrb::Consumer<Box<ArrangementSnapshot>>,
        rtrb::Consumer<Arc<DecodedAudio>>,
        rtrb::Consumer<Box<ChannelStripConfig>>,
        rtrb::Consumer<Box<Vec<ModWireDto>>>,
    ),
    (String, DawAudioState),
> {
    let (ret_tx, ret_rx) = mpsc::sync_channel::<DawAudioState>(1);
    let (cmd_prod, cmd_cons) = RingBuffer::<AudioCommand>::new(4096);
    let (scope_prod, scope_cons) = RingBuffer::<f32>::new(4096);
    let (fft_prod, fft_cons) = RingBuffer::<f32>::new(4096);
    let (ret_dev_prod, ret_dev_cons) = RingBuffer::<TrackDevice>::new(256);
    let (ret_arr_prod, ret_arr_cons) = RingBuffer::<Box<ArrangementSnapshot>>::new(128);
    let (ret_aud_prod, ret_aud_cons) = RingBuffer::<Arc<DecodedAudio>>::new(128);
    let (ret_strip_prod, ret_strip_cons) = RingBuffer::<Box<ChannelStripConfig>>::new(256);
    let (ret_wires_prod, ret_wires_cons) = RingBuffer::<Box<Vec<ModWireDto>>>::new(128);

    let stream_res = match sample_format {
        cpal::SampleFormat::F32 => build_typed_stream::<f32>(
            device, stream_config, cmd_cons, scope_prod, fft_prod, ret_dev_prod, ret_arr_prod,
            ret_aud_prod, ret_strip_prod, ret_wires_prod, atomics, state, ret_tx,
        ),
        cpal::SampleFormat::I16 => build_typed_stream::<i16>(
            device, stream_config, cmd_cons, scope_prod, fft_prod, ret_dev_prod, ret_arr_prod,
            ret_aud_prod, ret_strip_prod, ret_wires_prod, atomics, state, ret_tx,
        ),
        cpal::SampleFormat::U16 => build_typed_stream::<u16>(
            device, stream_config, cmd_cons, scope_prod, fft_prod, ret_dev_prod, ret_arr_prod,
            ret_aud_prod, ret_strip_prod, ret_wires_prod, atomics, state, ret_tx,
        ),
        cpal::SampleFormat::I32 => build_typed_stream::<i32>(
            device, stream_config, cmd_cons, scope_prod, fft_prod, ret_dev_prod, ret_arr_prod,
            ret_aud_prod, ret_strip_prod, ret_wires_prod, atomics, state, ret_tx,
        ),
        other => return Err((format!("Unsupported sample format: {other:?}"), state)),
    };

    let stream = stream_res?;
    if let Err(e) = stream.play() {
        drop(stream);
        let recovered = ret_rx
            .recv_timeout(Duration::from_secs(3))
            .unwrap_or_else(|_| DawAudioState::new());
        return Err((format!("Failed to start audio stream: {e}"), recovered));
    }

    Ok((
        stream, ret_rx, cmd_prod, scope_cons, fft_cons, ret_dev_cons, ret_arr_cons, ret_aud_cons,
        ret_strip_cons, ret_wires_cons,
    ))
}

struct StateDropGuard {
    state: Option<DawAudioState>,
    return_tx: mpsc::SyncSender<DawAudioState>,
}

impl Drop for StateDropGuard {
    fn drop(&mut self) {
        if let Some(mut st) = self.state.take() {
            for ch in &mut st.channels {
                if let Some(inst) = &mut ch.instrument {
                    inst.ensure_stopped();
                }
            }
            for mt in &mut st.mixer_tracks {
                for dev in &mut mt.fx_chain {
                    dev.ensure_stopped();
                }
            }
            let _ = self.return_tx.try_send(st);
        }
    }
}

fn schedule_notes_segment(
    ch: &mut ChannelSlot,
    notes: &[PianoNote],
    seg_a: f64,
    seg_b: f64,
    max_local_end: f64,
    seg_offset: usize,
    chunk_u32: u32,
    max_sample: usize,
    beats_per_sample: f64,
) {
    for n in notes {
        if n.start_beat >= seg_a && n.start_beat < seg_b {
            let raw_off = seg_offset + ((n.start_beat - seg_a) / beats_per_sample).floor() as usize;
            let sample_off = raw_off.min(max_sample.saturating_sub(1)) as u32;
            let max_dur = (max_local_end - n.start_beat).max(0.005);
            let eff_dur = n.duration.min(max_dur);
            ch.trigger_timed_note(
                sample_off,
                chunk_u32,
                n.key,
                n.velocity.clamp(0.05, 1.0),
                eff_dur,
                beats_per_sample,
            );
        }
    }
}

fn schedule_pattern_on_channel(
    ch: &mut ChannelSlot,
    pat: &PatternData,
    ch_idx: usize,
    b0: f64,
    b1: f64,
    clip_end_local: f64,
    seg_offset: usize,
    chunk_u32: u32,
    max_sample: usize,
    beats_per_sample: f64,
) {
    let Some(notes) = pat.channel_notes.get(ch_idx) else {
        return;
    };
    if notes.is_empty() {
        return;
    }
    let pat_len = pat.compute_length_beats();
    let local_a = b0.rem_euclid(pat_len);
    let local_b = local_a + (b1 - b0);
    let rem_clip = (clip_end_local - b0).max(0.0);

    if local_b <= pat_len {
        schedule_notes_segment(
            ch, notes, local_a, local_b, local_a + rem_clip, seg_offset, chunk_u32, max_sample,
            beats_per_sample,
        );
    } else {
        let wrap_off =
            (seg_offset + (((pat_len - local_a) / beats_per_sample).ceil() as usize)).min(max_sample);
        let first_part = pat_len - local_a;
        schedule_notes_segment(
            ch,
            notes,
            local_a,
            pat_len,
            local_a + rem_clip,
            seg_offset,
            chunk_u32,
            wrap_off.max(seg_offset + 1),
            beats_per_sample,
        );
        let rem_after_wrap = (rem_clip - first_part).max(0.0);
        if rem_after_wrap > 0.0 {
            schedule_notes_segment(
                ch,
                notes,
                0.0,
                local_b - pat_len,
                rem_after_wrap,
                wrap_off,
                chunk_u32,
                max_sample,
                beats_per_sample,
            );
        }
    }
}

#[inline]
fn source_val(mods: &[f32; 6], s: ModSourceKind) -> f32 {
    match s {
        ModSourceKind::Shaper1 => mods[0],
        ModSourceKind::Shaper2 => mods[1],
        ModSourceKind::PeakFollower => mods[2],
        ModSourceKind::MidiTrigger => mods[3],
        ModSourceKind::Macro1 => mods[4],
        ModSourceKind::Macro2 => mods[5],
    }
}

#[inline]
fn interp_hermite4(samples: &[f32], pos: f64) -> f32 {
    let len = samples.len();
    if len == 0 {
        return 0.0;
    }
    let i0 = pos as usize;
    if i0 >= len {
        return 0.0;
    }
    let x = (pos - i0 as f64) as f32;
    let ym1 = samples[i0.saturating_sub(1)];
    let y0 = samples[i0];
    let y1 = samples[(i0 + 1).min(len - 1)];
    let y2 = samples[(i0 + 2).min(len - 1)];

    let c0 = y0;
    let c1 = 0.5 * (y1 - ym1);
    let c2 = ym1 - 2.5 * y0 + 2.0 * y1 - 0.5 * y2;
    let c3 = 0.5 * (y2 - ym1) + 1.5 * (y0 - y1);
    ((c3 * x + c2) * x + c1) * x + c0
}

fn build_typed_stream<T>(
    device: &cpal::Device,
    stream_config: &cpal::StreamConfig,
    mut cmd_cons: rtrb::Consumer<AudioCommand>,
    mut scope_prod: rtrb::Producer<f32>,
    mut fft_prod: rtrb::Producer<f32>,
    mut ret_dev_prod: rtrb::Producer<TrackDevice>,
    mut ret_arr_prod: rtrb::Producer<Box<ArrangementSnapshot>>,
    mut ret_aud_prod: rtrb::Producer<Arc<DecodedAudio>>,
    mut ret_strip_prod: rtrb::Producer<Box<ChannelStripConfig>>,
    mut ret_wires_prod: rtrb::Producer<Box<Vec<ModWireDto>>>,
    atomics: Arc<TelemetryAtomics>,
    state: DawAudioState,
    state_return_tx: mpsc::SyncSender<DawAudioState>,
) -> Result<cpal::Stream, (String, DawAudioState)>
where
    T: cpal::SizedSample + cpal::FromSample<f32>,
{
    let channels_out = (stream_config.channels as usize).max(1);
    let sample_rate = stream_config.sample_rate.0 as f32;

    let shared_guard = Arc::new(Mutex::new(Some(StateDropGuard {
        state: Some(state),
        return_tx: state_return_tx,
    })));
    let cb_guard = Arc::clone(&shared_guard);

    let mut env_peak_l = 0.0_f32;
    let mut env_peak_r = 0.0_f32;
    let mut smoothed_cpu = 0.0_f32;
    let mut prio_set = false;
    let mut tmp_out_l = vec![0.0_f32; SCRATCH_SIZE];
    let mut tmp_out_r = vec![0.0_f32; SCRATCH_SIZE];

    let stream = device
        .build_output_stream(
            stream_config,
            move |data: &mut [T], _info: &cpal::OutputCallbackInfo| {
                if !prio_set {
                    prio_set = true;
                    #[cfg(target_os = "windows")]
                    unsafe {
                        #[link(name = "kernel32")]
                        unsafe extern "system" {
                            fn GetCurrentThread() -> *mut std::ffi::c_void;
                            fn SetThreadPriority(
                                h_thread: *mut std::ffi::c_void,
                                n_priority: i32,
                            ) -> i32;
                        }
                        SetThreadPriority(GetCurrentThread(), 15);
                    }
                }

                let total_frames = (data.len() / channels_out).max(1);
                if total_frames > tmp_out_l.len() {
                    tmp_out_l.resize(total_frames, 0.0);
                    tmp_out_r.resize(total_frames, 0.0);
                }

                run_audio_callback(
                    &cb_guard,
                    &atomics,
                    &mut cmd_cons,
                    &mut scope_prod,
                    &mut fft_prod,
                    &mut ret_dev_prod,
                    &mut ret_arr_prod,
                    &mut ret_aud_prod,
                    &mut ret_strip_prod,
                    &mut ret_wires_prod,
                    &[],
                    &[],
                    &mut tmp_out_l[..total_frames],
                    &mut tmp_out_r[..total_frames],
                    sample_rate,
                    &mut env_peak_l,
                    &mut env_peak_r,
                    &mut smoothed_cpu,
                );

                for i in 0..total_frames {
                    let l = tmp_out_l[i];
                    let r = tmp_out_r[i];
                    let frame_base = i * channels_out;
                    if channels_out == 1 {
                        data[frame_base] = T::from_sample((l + r) * 0.5);
                    } else {
                        for ch_o in 0..channels_out {
                            data[frame_base + ch_o] = match ch_o {
                                0 => T::from_sample(l),
                                1 => T::from_sample(r),
                                _ => T::from_sample(0.0),
                            };
                        }
                    }
                }
            },
            move |err| {
                eprintln!("[AURA Audio Error] {err}");
            },
            None,
        )
        .map_err(|e| {
            let recovered = shared_guard
                .lock()
                .ok()
                .and_then(|mut g| g.as_mut().and_then(|rg| rg.state.take()))
                .unwrap_or_else(DawAudioState::new);
            (format!("Failed to build output stream: {e}"), recovered)
        })?;

    Ok(stream)
}

#[allow(clippy::too_many_arguments)]
fn run_audio_callback(
    cb_guard: &Arc<Mutex<Option<StateDropGuard>>>,
    atomics: &Arc<TelemetryAtomics>,
    cmd_cons: &mut rtrb::Consumer<AudioCommand>,
    scope_prod: &mut rtrb::Producer<f32>,
    fft_prod: &mut rtrb::Producer<f32>,
    ret_dev_prod: &mut rtrb::Producer<TrackDevice>,
    ret_arr_prod: &mut rtrb::Producer<Box<ArrangementSnapshot>>,
    ret_aud_prod: &mut rtrb::Producer<Arc<DecodedAudio>>,
    ret_strip_prod: &mut rtrb::Producer<Box<ChannelStripConfig>>,
    ret_wires_prod: &mut rtrb::Producer<Box<Vec<ModWireDto>>>,
    in_l: &[f32],
    in_r: &[f32],
    out_l: &mut [f32],
    out_r: &mut [f32],
    sample_rate: f32,
    env_peak_l: &mut f32,
    env_peak_r: &mut f32,
    smoothed_cpu: &mut f32,
) {
    struct CbGuard<'a>(&'a AtomicBool);
    impl Drop for CbGuard<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::Release);
        }
    }
    atomics.in_audio_callback.store(true, Ordering::Release);
    let _cb_flag = CbGuard(&atomics.in_audio_callback);
    let plugins_suspended = atomics.plugins_suspended.load(Ordering::Acquire);

    let cb_start = Instant::now();
    let Ok(mut guard_lock) = cb_guard.try_lock() else {
        out_l.fill(0.0);
        out_r.fill(0.0);
        return;
    };
    let Some(guard) = guard_lock.as_mut() else {
        out_l.fill(0.0);
        out_r.fill(0.0);
        return;
    };
    let Some(st) = guard.state.as_mut() else {
        out_l.fill(0.0);
        out_r.fill(0.0);
        return;
    };

    for ch in &mut st.channels {
        ch.note_event_count = 0;
    }

    while let Ok(cmd) = cmd_cons.pop() {
        match cmd {
            AudioCommand::ResetEngine => {
                st.is_playing = false;
                st.is_recording = false;
                st.count_in_beats_left = 0.0;
                st.metro_phase = 0.0;
                st.metro_env = 0.0;
                st.last_metro_beat = -1;
                st.beat_phase = 0.0;
                st.smoothed_gain = 0.0;
                st.loop_enabled = false;
                st.loop_start = 0.0;
                st.loop_end = 4.0;
                st.auto_gain_master = false;
                st.solo_spotlight_env = 0.0;
                st.pdc_hash = u64::MAX;
                st.pdc_total_samples = 0;
                if let Some(old) = st.preview_audio.take() {
                    let _ = ret_aud_prod.push(old);
                }
                for ch in &mut st.channels {
                    ch.active = false;
                    ch.source = BuiltinSource::None;
                    ch.sample_settings = SampleSettingsDto::default();
                    ch.mute = false;
                    ch.solo = false;
                    ch.volume = 0.85;
                    ch.pan = 0.0;
                    ch.idle_samples = 0;
                    ch.pdc_delay.reset();
                    ch.dsp.all_notes_off();
                    ch.dsp.set_sample_settings(SampleSettingsDto::default(), None);
                    if let Some(s) = ch.dsp.take_stretch_stream() {
                        let _ = ret_dev_prod.push(TrackDevice::Stretch(s));
                    }
                    ch.release_all_roll_notes(0);
                    if let Some(old_s) = ch.sample.take() {
                        let _ = ret_aud_prod.push(old_s);
                    }
                    if let Some(mut old_inst) = ch.instrument.take() {
                        old_inst.ensure_stopped();
                        let _ = ret_dev_prod.push(TrackDevice::Plugin(old_inst));
                    }
                }
                st.active_mixer_count = INITIAL_MIXER_COUNT;
                for (id, mt) in st.mixer_tracks.iter_mut().enumerate() {
                    let mut def_cfg = ChannelStripConfig::default();
                    if id == 1 {
                        def_cfg.sidechain.source_mixer = 2;
                    }
                    mt.is_send = id == 17 || id == 18;
                    mt.volume = 1.0;
                    mt.pan = 0.0;
                    mt.mute = false;
                    mt.solo = false;
                    mt.idle_samples = 0;
                    mt.pdc_delay.reset();
                    mt.pdc_out_samples = 0;
                    mt.arm = false;
                    mt.monitor_mode = 0;
                    mt.input_source = 0;
                    mt.rec_prod = None;
                    mt.auto_gain_enabled = true;
                    mt.auto_gain_role = AutoGainRole::Auto;
                    mt.auto_gain.reset();
                    mt.uses_peak_follower = false;
                    mt.strip_params = RtStripParams::from(&def_cfg);
                    mt.strip_dsp = ChannelStripDsp::new(&def_cfg);
                    mt.routes.clear();
                    if id > 0 {
                        mt.routes.push(MixerRouteDto {
                            target_id: 0,
                            amount: 1.0,
                            enabled: true,
                        });
                    }
                    for mut dev in mt.fx_chain.drain(..) {
                        dev.ensure_stopped();
                        let _ = ret_dev_prod.push(dev);
                    }
                }
                if let Some(old_w) = st.mod_wires.take() {
                    let _ = ret_wires_prod.push(old_w);
                }
                recompute_mixer_order(
                    &st.mixer_tracks,
                    st.active_mixer_count,
                    &mut st.mixer_order,
                );
            }
            AudioCommand::SetAutoGainMaster(en) => {
                st.auto_gain_master = en;
                if !en {
                    st.solo_spotlight_env = 0.0;
                    for mt in &mut st.mixer_tracks {
                        mt.auto_gain.reset_gain_keep_meter();
                    }
                }
            }
            AudioCommand::SetMixerAutoGain {
                mixer_id,
                enabled,
                role,
            } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    mt.auto_gain_enabled = enabled;
                    mt.auto_gain_role = role;
                    if !enabled {
                        mt.auto_gain.reset_gain_keep_meter();
                    }
                }
            }
            AudioCommand::SetPlaying(p) => {
                if !p {
                    if st.is_playing {
                        for ch in &mut st.channels {
                            ch.dsp.all_notes_off();
                            ch.release_all_roll_notes(0);
                        }
                    }
                    st.is_recording = false;
                    st.count_in_beats_left = 0.0;
                    st.metro_env = 0.0;
                    st.last_metro_beat = -1;
                    for mt in &mut st.mixer_tracks {
                        mt.rec_prod = None;
                    }
                } else if !st.is_playing && p {
                    for ch in &mut st.channels {
                        ch.idle_samples = 0;
                    }
                    for mt in &mut st.mixer_tracks[..st.active_mixer_count] {
                        mt.idle_samples = 0;
                    }
                    st.last_metro_beat = -1;
                }
                st.is_playing = p;
            }
            AudioCommand::SetSongMode(sm) => {
                for ch in &mut st.channels {
                    ch.dsp.all_notes_off();
                    ch.release_all_roll_notes(0);
                }
                st.song_mode = sm;
                st.beat_phase = 0.0;
                st.last_metro_beat = -1;
            }
            AudioCommand::SetActivePattern(pid) => st.active_pattern_id = pid,
            AudioCommand::SetBpm(b) => {
                st.bpm = b.clamp(20.0, 300.0);
                for ch in &mut st.channels {
                    ch.dsp.set_bpm(st.bpm);
                }
            }
            AudioCommand::SetMasterGain(g) => st.master_gain = g.clamp(0.0, 1.5),
            AudioCommand::ResetPlayhead => {
                for ch in &mut st.channels {
                    ch.dsp.all_notes_off();
                    ch.release_all_roll_notes(0);
                }
                st.beat_phase = 0.0;
                st.last_metro_beat = -1;
            }
            AudioCommand::SeekBeats(beat) => {
                for ch in &mut st.channels {
                    ch.dsp.all_notes_off();
                    ch.release_all_roll_notes(0);
                }
                let b = beat.max(0.0);
                st.beat_phase = b;
                st.last_metro_beat = if (b - b.floor()).abs() < 0.02 {
                    -1
                } else {
                    b.floor() as i64
                };
            }
            AudioCommand::SetLoopRange {
                start_beat,
                end_beat,
                enabled,
            } => {
                let s = start_beat.max(0.0);
                let e = end_beat.max(s + 0.25);
                st.loop_start = s;
                st.loop_end = e;
                st.loop_enabled = enabled;
                if enabled && (st.beat_phase < s || st.beat_phase >= e) {
                    for ch in &mut st.channels {
                        ch.dsp.all_notes_off();
                        ch.release_all_roll_notes(0);
                    }
                    st.beat_phase = s;
                    st.last_metro_beat = if (s - s.floor()).abs() < 0.02 {
                        -1
                    } else {
                        s.floor() as i64
                    };
                }
            }
            AudioCommand::PlayPreview(aud) => {
                if let Some(old) = st.preview_audio.replace(aud) {
                    let _ = ret_aud_prod.push(old);
                }
                st.preview_pos = 0.0;
            }
            AudioCommand::StopPreview => {
                if let Some(old) = st.preview_audio.take() {
                    let _ = ret_aud_prod.push(old);
                }
                st.preview_pos = 0.0;
            }
            AudioCommand::AddChannel {
                channel_id,
                source,
                mixer_track,
            } => {
                if let Some(ch) = st.channels.get_mut(channel_id) {
                    ch.active = true;
                    ch.source = source;
                    ch.sample_settings = SampleSettingsDto::default();
                    ch.dsp.set_sample_settings(SampleSettingsDto::default(), None);
                    ch.dsp.set_bpm(st.bpm);
                    ch.mixer_track = mixer_track.min(MAX_MIXER_TRACKS - 1);
                    ch.mute = false;
                    ch.solo = false;
                    ch.volume = 0.85;
                    ch.pan = 0.0;
                    ch.idle_samples = 0;
                }
            }
            AudioCommand::RemoveChannel { channel_id } => {
                if channel_id < st.channels.len() {
                    let mut ch = st.channels.remove(channel_id);
                    ch.dsp.all_notes_off();
                    if let Some(s) = ch.dsp.take_stretch_stream() {
                        let _ = ret_dev_prod.push(TrackDevice::Stretch(s));
                    }
                    ch.release_all_roll_notes(0);
                    if let Some(old_s) = ch.sample.take() {
                        let _ = ret_aud_prod.push(old_s);
                    }
                    if let Some(mut old_inst) = ch.instrument.take() {
                        old_inst.ensure_stopped();
                        let _ = ret_dev_prod.push(TrackDevice::Plugin(old_inst));
                    }
                    st.channels.push(ChannelSlot::new(MAX_CHANNELS - 1));

                    for mt in &mut st.mixer_tracks[..st.active_mixer_count] {
                        if mt.strip_params.midi_trigger_channel == channel_id {
                            mt.strip_params.midi_trigger_channel = 0;
                        } else if mt.strip_params.midi_trigger_channel > channel_id {
                            mt.strip_params.midi_trigger_channel -= 1;
                        }
                    }
                }
            }
            AudioCommand::SetChannelMix {
                channel_id,
                volume,
                pan,
                mute,
                solo,
                mixer_track,
            } => {
                if let Some(ch) = st.channels.get_mut(channel_id) {
                    ch.volume = volume.clamp(0.0, 1.5);
                    ch.pan = pan.clamp(-1.0, 1.0);
                    ch.mute = mute;
                    ch.solo = solo;
                    ch.mixer_track = mixer_track.min(MAX_MIXER_TRACKS - 1);
                }
            }
            AudioCommand::SetChannelSource { channel_id, source } => {
                if let Some(ch) = st.channels.get_mut(channel_id) {
                    ch.source = source;
                    ch.idle_samples = 0;
                }
            }
            AudioCommand::SetChannelSample { channel_id, sample } => {
                if let Some(ch) = st.channels.get_mut(channel_id) {
                    if let Some(old) = ch.sample.take() {
                        let _ = ret_aud_prod.push(old);
                    }
                    ch.sample = sample;
                    ch.dsp.set_bpm(st.bpm);
                    ch.idle_samples = 0;
                    if ch.sample.is_some() {
                        ch.source = BuiltinSource::Sampler;
                    }
                } else if let Some(s) = sample {
                    let _ = ret_aud_prod.push(s);
                }
            }
            AudioCommand::SetChannelSampleSettings {
                channel_id,
                settings,
                stretch_stream,
            } => {
                if let Some(ch) = st.channels.get_mut(channel_id) {
                    ch.sample_settings = settings;
                    ch.dsp.set_bpm(st.bpm);
                    if settings.stretch_mode == TimeStretchMode::Resample {
                        if let Some(old_s) = ch.dsp.take_stretch_stream() {
                            let _ = ret_dev_prod.push(TrackDevice::Stretch(old_s));
                        }
                    }
                    if let Some(new_s) = stretch_stream {
                        if let Some(prev_s) = ch.dsp.take_stretch_stream() {
                            let _ = ret_dev_prod.push(TrackDevice::Stretch(prev_s));
                        }
                        ch.dsp.set_sample_settings(settings, Some(new_s));
                    } else {
                        ch.dsp.set_sample_settings(settings, None);
                    }
                } else if let Some(s) = stretch_stream {
                    let _ = ret_dev_prod.push(TrackDevice::Stretch(s));
                }
            }
            AudioCommand::SetChannelInstrument {
                channel_id,
                instrument,
            } => {
                if let Some(ch) = st.channels.get_mut(channel_id) {
                    if let Some(mut old) = ch.instrument.take() {
                        old.ensure_stopped();
                        let _ = ret_dev_prod.push(TrackDevice::Plugin(old));
                    }
                    ch.instrument = instrument;
                    ch.idle_samples = 0;
                } else if let Some(mut inst) = instrument {
                    inst.ensure_stopped();
                    let _ = ret_dev_prod.push(TrackDevice::Plugin(inst));
                }
            }
            AudioCommand::SetActiveMixerCount(count) => {
                st.active_mixer_count = count.clamp(1, MAX_MIXER_TRACKS);
                recompute_mixer_order(
                    &st.mixer_tracks,
                    st.active_mixer_count,
                    &mut st.mixer_order,
                );
            }
            AudioCommand::ConfigureMixerTrack {
                mixer_id,
                is_send,
                routes,
            } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    mt.is_send = is_send;
                    mt.routes = routes;
                    if mixer_id >= st.active_mixer_count {
                        st.active_mixer_count = (mixer_id + 1).min(MAX_MIXER_TRACKS);
                    }
                }
                recompute_mixer_order(
                    &st.mixer_tracks,
                    st.active_mixer_count,
                    &mut st.mixer_order,
                );
            }
            AudioCommand::RemoveMixerTrack { mixer_id } => {
                if mixer_id > 0 && mixer_id < st.active_mixer_count {
                    let mut removed = st.mixer_tracks.remove(mixer_id);
                    for mut dev in removed.fx_chain.drain(..) {
                        dev.ensure_stopped();
                        let _ = ret_dev_prod.push(dev);
                    }
                    st.mixer_tracks
                        .push(MixerTrackSlot::new(MAX_MIXER_TRACKS - 1, false));
                    st.active_mixer_count = st.active_mixer_count.saturating_sub(1).max(1);

                    for ch in &mut st.channels {
                        if ch.mixer_track == mixer_id {
                            ch.mixer_track = 0;
                        } else if ch.mixer_track > mixer_id {
                            ch.mixer_track -= 1;
                        }
                    }
                    for mt in &mut st.mixer_tracks[..st.active_mixer_count] {
                        mt.routes.retain(|r| r.target_id != mixer_id);
                        for r in &mut mt.routes {
                            if r.target_id > mixer_id {
                                r.target_id -= 1;
                            }
                        }
                        if mt.strip_params.peak_source_mixer == mixer_id {
                            mt.strip_params.peak_source_mixer = 0;
                        } else if mt.strip_params.peak_source_mixer > mixer_id {
                            mt.strip_params.peak_source_mixer -= 1;
                        }
                        if mt.strip_params.sidechain.source_mixer == mixer_id {
                            mt.strip_params.sidechain.source_mixer =
                                1.min(st.active_mixer_count.saturating_sub(1));
                            mt.strip_params.sidechain.enabled = false;
                        } else if mt.strip_params.sidechain.source_mixer > mixer_id {
                            mt.strip_params.sidechain.source_mixer -= 1;
                        }
                    }
                    recompute_mixer_order(
                        &st.mixer_tracks,
                        st.active_mixer_count,
                        &mut st.mixer_order,
                    );
                }
            }
            AudioCommand::SetMixerTrackMix {
                mixer_id,
                volume,
                pan,
                mute,
                solo,
            } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    mt.volume = volume.clamp(0.0, 1.5);
                    mt.pan = pan.clamp(-1.0, 1.0);
                    mt.mute = mute;
                    mt.solo = solo;
                }
            }
            AudioCommand::SetMixerRoutes { mixer_id, routes } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    mt.routes = routes;
                }
                recompute_mixer_order(
                    &st.mixer_tracks,
                    st.active_mixer_count,
                    &mut st.mixer_order,
                );
            }
            AudioCommand::SetChannelStrip { mixer_id, config } => {
                let mut need_reorder = false;
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    let prev_sc_en = mt.strip_params.sidechain.enabled;
                    let prev_sc_src = mt.strip_params.sidechain.source_mixer;
                    let prev_pk_src = mt.strip_params.peak_source_mixer;
                    mt.strip_params = RtStripParams::from(&*config);
                    mt.strip_dsp.shaper1.update_preserving_state(&config.shaper1);
                    mt.strip_dsp.shaper2.update_preserving_state(&config.shaper2);
                    need_reorder = prev_sc_en != mt.strip_params.sidechain.enabled
                        || prev_sc_src != mt.strip_params.sidechain.source_mixer
                        || prev_pk_src != mt.strip_params.peak_source_mixer;
                }
                if need_reorder {
                    recompute_mixer_order(
                        &st.mixer_tracks,
                        st.active_mixer_count,
                        &mut st.mixer_order,
                    );
                }
                let _ = ret_strip_prod.push(config);
            }
            AudioCommand::SetModWires(wires) => {
                for mt in &mut st.mixer_tracks {
                    mt.uses_peak_follower = false;
                }
                for w in wires.iter() {
                    if w.enabled
                        && w.source == ModSourceKind::PeakFollower
                        && w.mixer_id < st.mixer_tracks.len()
                    {
                        st.mixer_tracks[w.mixer_id].uses_peak_follower = true;
                    }
                }
                if let Some(old) = st.mod_wires.replace(wires) {
                    let _ = ret_wires_prod.push(old);
                }
                recompute_mixer_order(
                    &st.mixer_tracks,
                    st.active_mixer_count,
                    &mut st.mixer_order,
                );
            }
            AudioCommand::SetArrangement(arr) => {
                if let Some(old) = st.arrangement.replace(arr) {
                    let _ = ret_arr_prod.push(old);
                }
            }
            AudioCommand::NoteOn {
                channel_id,
                key,
                velocity,
            } => {
                if let Some(ch) = st.channels.get_mut(channel_id) {
                    ch.idle_samples = 0;
                    ch.push_clap_note(0, true, key, velocity);
                }
            }
            AudioCommand::NoteOff { channel_id, key } => {
                if let Some(ch) = st.channels.get_mut(channel_id) {
                    ch.push_clap_note(0, false, key, 0.0);
                }
            }
            AudioCommand::InsertFx { mixer_id, device } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    mt.fx_chain.push(device);
                } else {
                    let _ = ret_dev_prod.push(device);
                }
            }
            AudioCommand::ReplaceFx {
                mixer_id,
                index,
                mut device,
            } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    if index < mt.fx_chain.len() {
                        let mut old = std::mem::replace(&mut mt.fx_chain[index], device);
                        old.ensure_stopped();
                        let _ = ret_dev_prod.push(old);
                    } else {
                        mt.fx_chain.push(device);
                    }
                } else {
                    device.ensure_stopped();
                    let _ = ret_dev_prod.push(device);
                }
            }
            AudioCommand::MoveFx {
                mixer_id,
                from_idx,
                to_idx,
            } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    let len = mt.fx_chain.len();
                    if from_idx < len && to_idx < len && from_idx != to_idx {
                        let dev = mt.fx_chain.remove(from_idx);
                        mt.fx_chain.insert(to_idx, dev);
                    }
                }
            }
            AudioCommand::RemoveFx { instance_id } => {
                let mut removed = false;
                for mt in &mut st.mixer_tracks {
                    if let Some(idx) =
                        mt.fx_chain.iter().position(|d| d.instance_id() == instance_id)
                    {
                        let mut dev = mt.fx_chain.remove(idx);
                        dev.ensure_stopped();
                        let _ = ret_dev_prod.push(dev);
                        removed = true;
                        break;
                    }
                }
                if !removed {
                    for ch in &mut st.channels {
                        if ch
                            .instrument
                            .as_ref()
                            .is_some_and(|i| i.instance_id() == instance_id)
                        {
                            if let Some(mut old) = ch.instrument.take() {
                                old.ensure_stopped();
                                let _ = ret_dev_prod.push(TrackDevice::Plugin(old));
                            }
                            break;
                        }
                    }
                }
            }
            AudioCommand::SetFxBypass {
                instance_id,
                bypass,
            } => {
                for mt in &mut st.mixer_tracks {
                    if let Some(d) =
                        mt.fx_chain.iter_mut().find(|d| d.instance_id() == instance_id)
                    {
                        d.set_bypass(bypass);
                        break;
                    }
                }
            }
            AudioCommand::UpdateEq { instance_id, bands } => {
                for mt in &mut st.mixer_tracks {
                    for d in &mut mt.fx_chain {
                        if let TrackDevice::Eq(eq) = d {
                            if eq.instance_id == instance_id {
                                eq.set_bands(bands);
                            }
                        }
                    }
                }
            }
            AudioCommand::UpdateReverb {
                instance_id,
                size,
                mix,
                damp,
            } => {
                for mt in &mut st.mixer_tracks {
                    for d in &mut mt.fx_chain {
                        if let TrackDevice::Reverb(rev) = d {
                            if rev.instance_id == instance_id {
                                rev.size = size;
                                rev.mix = mix;
                                rev.damp = damp;
                            }
                        }
                    }
                }
            }
            AudioCommand::SetMixerArm { mixer_id, arm } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    mt.arm = arm;
                }
            }
            AudioCommand::SetMixerMonitor {
                mixer_id,
                monitor_mode,
                input_source,
            } => {
                if let Some(mt) = st.mixer_tracks.get_mut(mixer_id) {
                    mt.monitor_mode = monitor_mode.min(2);
                    mt.input_source = input_source.min(2);
                }
            }
            AudioCommand::SetMetronome {
                enabled,
                count_in_bars,
            } => {
                st.metronome_enabled = enabled;
                st.count_in_bars = count_in_bars.min(2);
            }
            AudioCommand::SetLowLatencyMonitor(v) => st.low_latency_monitor = v,
            AudioCommand::SetRecPostFx(v) => st.rec_post_fx = v,
            AudioCommand::StartRecording {
                tracks,
                count_in_beats,
            } => {
                for mt in &mut st.mixer_tracks {
                    mt.rec_prod = None;
                }
                for (mid, prod) in tracks {
                    if let Some(mt) = st.mixer_tracks.get_mut(mid) {
                        mt.arm = true;
                        mt.rec_prod = Some(prod);
                    }
                }
                st.is_recording = true;
                st.count_in_beats_left = if !st.is_playing {
                    count_in_beats.max(0.0)
                } else {
                    0.0
                };
                if st.count_in_beats_left > 0.0 {
                    st.metro_phase = 0.0;
                    st.metro_env = 0.0;
                    st.last_metro_beat = -1;
                } else if !st.is_playing {
                    st.last_metro_beat = -1;
                    for ch in &mut st.channels {
                        ch.idle_samples = 0;
                    }
                    for mt in &mut st.mixer_tracks[..st.active_mixer_count] {
                        mt.idle_samples = 0;
                    }
                    st.is_playing = true;
                }
            }
            AudioCommand::StopRecording => {
                st.is_recording = false;
                st.count_in_beats_left = 0.0;
                for mt in &mut st.mixer_tracks {
                    mt.rec_prod = None;
                }
            }
        }
    }

    let total_frames = out_l.len().min(out_r.len()).max(1);
    let mut block_peak_l = 0.0_f32;
    let mut block_peak_r = 0.0_f32;

    let active_mix = st.active_mixer_count.clamp(1, MAX_MIXER_TRACKS);
    recompute_pdc_if_needed(st, active_mix);
    let any_ch_solo = st.channels.iter().any(|c| c.active && c.solo);
    let any_insert_solo = st.mixer_tracks[1..active_mix]
        .iter()
        .any(|m| !m.is_send && m.solo);
    let any_send_solo = st.mixer_tracks[1..active_mix]
        .iter()
        .any(|m| m.is_send && m.solo);
    let inspected_mixer = atomics.inspected_mixer_id.load(Ordering::Relaxed);
    let mut arr_opt = st.arrangement.take();
    let wires_opt = st.mod_wires.take();

    let in_gain = TelemetryAtomics::load_f32(&atomics.input_gain_bits);
    let in_mode = atomics.input_channel_mode.load(Ordering::Relaxed);
    let in_mon_mix = atomics.input_monitor_mixer.load(Ordering::Relaxed);
    let mut in_pk_l = 0.0_f32;
    let mut in_pk_r = 0.0_f32;

    let mut offset = 0usize;
    while offset < total_frames {
        let chunk = (total_frames - offset).min(SCRATCH_SIZE);
        let chunk_u32 = chunk as u32;
        let in_count_in = st.is_recording && st.count_in_beats_left > 0.0;
        let effective_playing = st.is_playing && !in_count_in;
        let mut eff_bpm = st.bpm;

        let (eff_start, eff_end, is_custom_loop) =
            if st.loop_enabled && st.loop_end > st.loop_start + 0.05 {
                (st.loop_start, st.loop_end, true)
            } else {
                let nat_len = if let Some(arr) = arr_opt.as_ref() {
                    if st.song_mode {
                        let mut max_end = 0.0_f64;
                        for c in &arr.clips {
                            max_end = max_end.max(c.start_beat + c.duration_beats);
                        }
                        for ac in &arr.audio_clips {
                            let dur_b = if ac.sample_settings.time_beats > 0.0001 {
                                ac.duration_beats
                            } else {
                                (ac.duration_secs * st.bpm as f64 / 60.0).max(0.02)
                            };
                            max_end = max_end.max(ac.start_beat + dur_b);
                        }
                        for auc in &arr.automation_clips {
                            max_end = max_end.max(auc.start_beat + auc.duration_beats);
                        }
                        if max_end <= 0.0001 {
                            16.0
                        } else {
                            ((max_end - 1e-5) / 4.0).ceil().max(1.0) * 4.0
                        }
                    } else {
                        arr.patterns
                            .iter()
                            .find(|p| p.id == st.active_pattern_id)
                            .map(|p| p.compute_length_beats())
                            .unwrap_or(4.0)
                    }
                } else {
                    4.0
                };
                (0.0, nat_len, false)
            };
        let loop_span = (eff_end - eff_start).max(0.05);
        let chunk_b0 = if st.beat_phase >= eff_end {
            eff_start + (st.beat_phase - eff_start).rem_euclid(loop_span)
        } else {
            st.beat_phase
        };
        let active_loop_opt = if is_custom_loop {
            Some((eff_start, eff_end))
        } else {
            None
        };

        if effective_playing && st.song_mode {
            if let Some(arr) = arr_opt.as_ref() {
                let b_now = chunk_b0;
                for auc in &arr.automation_clips {
                    if matches!(auc.target, AutomationTarget::MasterBpm)
                        && b_now >= auc.start_beat
                        && b_now < auc.start_beat + auc.duration_beats
                    {
                        let src_b = if auc.source_beats > 0.01 {
                            auc.source_beats
                        } else {
                            auc.duration_beats
                        };
                        let x = ((auc.offset_beats.max(0.0) + (b_now - auc.start_beat))
                            / src_b.max(0.01))
                        .clamp(0.0, 1.0) as f32;
                        let norm = eval_automation_points(&auc.points, x);
                        let lo = if auc.min_val == 0.0 && auc.max_val == 1.0 {
                            60.0
                        } else {
                            auc.min_val
                        };
                        let hi = if auc.min_val == 0.0 && auc.max_val == 1.0 {
                            200.0
                        } else {
                            auc.max_val
                        };
                        eff_bpm = (lo + norm * (hi - lo)).clamp(20.0, 300.0);
                    }
                }
            }
        }

        let beats_per_sample = (eff_bpm as f64) / (60.0 * sample_rate as f64);
        let chunk_beats = (chunk as f64) * beats_per_sample;
        let chunk_b1 = chunk_b0 + chunk_beats;
        let mut channel_triggered = [false; MAX_CHANNELS];
        let mut cut_group_mask = 0u32;
        let smart_idle_limit = (sample_rate * 8.0) as u32;

        for mt in &mut st.mixer_tracks[..active_mix] {
            mt.buf_l[..chunk].fill(0.0);
            mt.buf_r[..chunk].fill(0.0);
        }

        let has_live_input = in_l.len() >= offset + chunk && in_r.len() >= offset + chunk;
        if has_live_input {
            let sl = &in_l[offset..offset + chunk];
            let sr = &in_r[offset..offset + chunk];
            for i in 0..chunk {
                in_pk_l = in_pk_l.max((sl[i] * in_gain).abs());
                in_pk_r = in_pk_r.max((sr[i] * in_gain).abs());
            }

            if in_mon_mix < active_mix {
                let dst = &mut st.mixer_tracks[in_mon_mix];
                for i in 0..chunk {
                    let (l, r) = match in_mode {
                        1 => (sl[i] * in_gain, sl[i] * in_gain),
                        2 => (sr[i] * in_gain, sr[i] * in_gain),
                        _ => (sl[i] * in_gain, sr[i] * in_gain),
                    };
                    dst.buf_l[i] += l;
                    dst.buf_r[i] += r;
                }
            }

            for m_idx in 1..active_mix {
                let mt = &mut st.mixer_tracks[m_idx];
                let should_mon = m_idx != in_mon_mix
                    && (mt.monitor_mode == 2
                        || (mt.monitor_mode == 1
                            && (!effective_playing || (st.is_recording && mt.arm))));
                let should_rec_dry = st.is_recording && !in_count_in && mt.arm && !st.rec_post_fx;

                if !should_mon && !should_rec_dry {
                    continue;
                }
                for i in 0..chunk {
                    let (l, r) = match mt.input_source {
                        1 => (sl[i] * in_gain, sl[i] * in_gain),
                        2 => (sr[i] * in_gain, sr[i] * in_gain),
                        _ => (sl[i] * in_gain, sr[i] * in_gain),
                    };
                    if should_mon {
                        mt.buf_l[i] += l;
                        mt.buf_r[i] += r;
                    }
                    if should_rec_dry {
                        if let Some(ref mut prod) = mt.rec_prod {
                            if prod.slots() >= 2 {
                                let _ = prod.push(if l.is_finite() { l } else { 0.0 });
                                let _ = prod.push(if r.is_finite() { r } else { 0.0 });
                            }
                        }
                    }
                }
            }
        } else if st.is_recording && !in_count_in && !st.rec_post_fx {
            for m_idx in 1..active_mix {
                let mt = &mut st.mixer_tracks[m_idx];
                if mt.arm {
                    if let Some(ref mut prod) = mt.rec_prod {
                        for _ in 0..chunk {
                            if prod.slots() >= 2 {
                                let _ = prod.push(0.0);
                                let _ = prod.push(0.0);
                            } else {
                                break;
                            }
                        }
                    }
                }
            }
        }

        let mut heavy_jobs = [ChannelJob::empty(); MAX_CHANNELS];
        let mut heavy_count = 0usize;
        let mut audible_flags = [false; MAX_CHANNELS];

        for ch_idx in 0..st.channels.len() {
            let ch = &mut st.channels[ch_idx];
            if !ch.active {
                continue;
            }
            if offset > 0 {
                ch.note_event_count = 0;
            }

            let audible = !ch.mute && (!any_ch_solo || ch.solo);
            audible_flags[ch_idx] = audible;
            if !audible {
                ch.env_peak *= 0.85;
                TelemetryAtomics::store_f32(&atomics.channel_peaks_bits[ch_idx], ch.env_peak);
                ch.dsp.all_notes_off();
                ch.release_all_roll_notes(0);
                continue;
            }

            for i in 0..ch.active_roll_notes.len() {
                if let Some(mut rn) = ch.active_roll_notes[i] {
                    if rn.samples_left < chunk_u32 {
                        ch.active_roll_notes[i] = None;
                        ch.push_clap_note(rn.samples_left, false, rn.key, 0.0);
                    } else {
                        rn.samples_left -= chunk_u32;
                        ch.active_roll_notes[i] = Some(rn);
                    }
                }
            }

            if effective_playing {
                if let Some(arr) = arr_opt.as_ref() {
                    if st.song_mode {
                        let mut has_clip_here = false;
                        let mut max_rem_beats = 0.0_f64;
                        for clip in &arr.clips {
                            let c_end = clip.start_beat + clip.duration_beats;
                            if chunk_b0 >= clip.start_beat && chunk_b0 < c_end {
                                if let Some(pat) =
                                    arr.patterns.iter().find(|p| p.id == clip.pattern_id)
                                {
                                    if pat.channel_notes.get(ch_idx).is_some_and(|n| !n.is_empty()) {
                                        has_clip_here = true;
                                        let rem = c_end - chunk_b0;
                                        if rem > max_rem_beats {
                                            max_rem_beats = rem;
                                        }
                                    }
                                }
                            }
                        }
                        if !has_clip_here {
                            if ch.active_roll_notes.iter().any(|n| n.is_some()) {
                                ch.release_all_roll_notes(0);
                                ch.dsp.all_notes_off();
                            }
                        } else {
                            let max_rem_smp =
                                ((max_rem_beats / beats_per_sample).ceil() as u32).max(1);
                            for slot in &mut ch.active_roll_notes {
                                if let Some(rn) = slot.as_mut() {
                                    if rn.samples_left > max_rem_smp {
                                        rn.samples_left = max_rem_smp;
                                    }
                                }
                            }
                        }

                        let schedule_song_seg =
                            |ch: &mut ChannelSlot,
                             seg_a: f64,
                             seg_b: f64,
                             seg_off: usize,
                             max_s: usize| {
                                for clip in &arr.clips {
                                    let c_end = clip.start_beat + clip.duration_beats;
                                    let ov_a = seg_a.max(clip.start_beat);
                                    let ov_b = seg_b.min(c_end);
                                    if ov_a < ov_b {
                                        if let Some(pat) =
                                            arr.patterns.iter().find(|p| p.id == clip.pattern_id)
                                        {
                                            let clip_off = seg_off
                                                + ((ov_a - seg_a) / beats_per_sample).floor()
                                                    as usize;
                                            let off = clip.offset_beats.max(0.0);
                                            schedule_pattern_on_channel(
                                                ch,
                                                pat,
                                                ch_idx,
                                                off + (ov_a - clip.start_beat),
                                                off + (ov_b - clip.start_beat),
                                                off + clip.duration_beats,
                                                clip_off.min(max_s.saturating_sub(1)),
                                                chunk_u32,
                                                max_s,
                                                beats_per_sample,
                                            );
                                        }
                                    }
                                }
                            };

                        if chunk_b1 <= eff_end {
                            schedule_song_seg(ch, chunk_b0, chunk_b1, 0, chunk);
                        } else {
                            let wrap_s = (((eff_end - chunk_b0).max(0.0) / beats_per_sample).ceil()
                                as usize)
                                .min(chunk);
                            schedule_song_seg(ch, chunk_b0, eff_end, 0, wrap_s.max(1));
                            schedule_song_seg(
                                ch,
                                eff_start,
                                eff_start + (chunk_b1 - eff_end),
                                wrap_s,
                                chunk,
                            );
                        }
                    } else if let Some(pat) =
                        arr.patterns.iter().find(|p| p.id == st.active_pattern_id)
                    {
                        if !is_custom_loop {
                            schedule_pattern_on_channel(
                                ch,
                                pat,
                                ch_idx,
                                chunk_b0,
                                chunk_b1,
                                chunk_b0 + 1024.0,
                                0,
                                chunk_u32,
                                chunk,
                                beats_per_sample,
                            );
                        } else if let Some(notes) = pat.channel_notes.get(ch_idx) {
                            if !notes.is_empty() {
                                if chunk_b1 <= eff_end {
                                    schedule_notes_segment(
                                        ch,
                                        notes,
                                        chunk_b0,
                                        chunk_b1,
                                        eff_end,
                                        0,
                                        chunk_u32,
                                        chunk,
                                        beats_per_sample,
                                    );
                                } else {
                                    let wrap_s = (((eff_end - chunk_b0).max(0.0)
                                        / beats_per_sample)
                                        .ceil()
                                        as usize)
                                        .min(chunk);
                                    schedule_notes_segment(
                                        ch,
                                        notes,
                                        chunk_b0,
                                        eff_end,
                                        eff_end,
                                        0,
                                        chunk_u32,
                                        wrap_s.max(1),
                                        beats_per_sample,
                                    );
                                    schedule_notes_segment(
                                        ch,
                                        notes,
                                        eff_start,
                                        eff_start + (chunk_b1 - eff_end),
                                        eff_end,
                                        wrap_s,
                                        chunk_u32,
                                        chunk,
                                        beats_per_sample,
                                    );
                                }
                            }
                        }
                    }
                }
            }

            let ev_count = ch.note_event_count;
            ch.note_events[..ev_count].sort_by_key(|ev| {
                (
                    ev.header.time,
                    if ev.header.type_ == CLAP_EVENT_NOTE_ON {
                        1u8
                    } else {
                        0u8
                    },
                )
            });

            let mut cur_s = 0usize;
            for ev_i in 0..ev_count {
                let ev = ch.note_events[ev_i];
                let ev_time = (ev.header.time as usize).min(chunk);
                for s in cur_s..ev_time {
                    let (l, r) = ch.dsp.render_sample(ch.source, ch.sample.as_ref(), sample_rate);
                    ch.buf_l[s] = l;
                    ch.buf_r[s] = r;
                }
                cur_s = ev_time;
                if ev.header.type_ == CLAP_EVENT_NOTE_ON {
                    channel_triggered[ch_idx] = true;
                    let cg = ch.sample_settings.misc.cut_group;
                    if cg > 0 && cg < 32 {
                        cut_group_mask |= 1u32 << cg;
                    }
                    ch.dsp.trigger(ch.source, ev.key as u8, ev.velocity as f32);
                } else if ev.header.type_ == CLAP_EVENT_NOTE_OFF {
                    ch.dsp.release(ch.source, ev.key as u8);
                }
            }
            for s in cur_s..chunk {
                let (l, r) = ch.dsp.render_sample(ch.source, ch.sample.as_ref(), sample_rate);
                ch.buf_l[s] = l;
                ch.buf_r[s] = r;
            }

            if !plugins_suspended {
                let has_active_notes =
                    ev_count > 0 || ch.active_roll_notes.iter().any(|n| n.is_some());
                if has_active_notes {
                    ch.idle_samples = 0;
                }
                let smart_disabled = !has_active_notes && ch.idle_samples > smart_idle_limit;

                if !smart_disabled {
                    if let Some(inst) = &mut ch.instrument {
                        if let Some(wires) = wires_opt.as_ref() {
                            for w in wires.iter() {
                                if !w.enabled {
                                    continue;
                                }
                                if let ModTargetKind::PluginParam {
                                    instance_id,
                                    param_id,
                                    base_value,
                                    ..
                                } = w.target
                                {
                                    if instance_id == inst.instance_id() && w.mixer_id < active_mix
                                    {
                                        let sv = source_val(
                                            &st.mixer_tracks[w.mixer_id].mod_sources,
                                            w.source,
                                        );
                                        let is_shaper = matches!(
                                            w.source,
                                            ModSourceKind::Shaper1 | ModSourceKind::Shaper2
                                        );
                                        let tv = if is_shaper {
                                            let bi = (sv - 0.5) * 2.0;
                                            (base_value + bi * w.amount).clamp(0.0, 1.0)
                                        } else {
                                            (base_value + sv * w.amount).clamp(0.0, 1.0)
                                        };
                                        inst.set_param_rt(param_id, tv as f64);
                                    }
                                }
                            }
                        }
                        if effective_playing && st.song_mode {
                            if let Some(arr) = arr_opt.as_ref() {
                                let b_now = chunk_b0;
                                for auc in &arr.automation_clips {
                                    if b_now >= auc.start_beat
                                        && b_now < auc.start_beat + auc.duration_beats
                                    {
                                        if let AutomationTarget::PluginParam {
                                            instance_id,
                                            param_id,
                                            ..
                                        } = auc.target
                                        {
                                            if instance_id == inst.instance_id() {
                                                let src_b = if auc.source_beats > 0.01 {
                                                    auc.source_beats
                                                } else {
                                                    auc.duration_beats
                                                };
                                                let x = ((auc.offset_beats.max(0.0)
                                                    + (b_now - auc.start_beat))
                                                    / src_b.max(0.01))
                                                .clamp(0.0, 1.0)
                                                    as f32;
                                                let norm = eval_automation_points(&auc.points, x);
                                                let v = (auc.min_val
                                                    + norm * (auc.max_val - auc.min_val))
                                                    .clamp(0.0, 1.0);
                                                inst.set_param_rt(param_id, v as f64);
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        heavy_jobs[heavy_count] = ChannelJob {
                            ch_ptr: ch as *mut ChannelSlot,
                            chunk,
                            ev_count,
                            sample_rate,
                            eff_bpm,
                            is_playing: effective_playing,
                            beat_phase: st.beat_phase,
                            loop_range: active_loop_opt,
                        };
                        heavy_count += 1;
                    }
                }
            }
        }

        if cut_group_mask != 0 {
            for ch in &mut st.channels {
                let cb = ch.sample_settings.misc.cut_by;
                if cb > 0 && cb < 32 && (cut_group_mask & (1u32 << cb)) != 0 {
                    ch.dsp.cut_voices();
                }
            }
        }

        if heavy_count == 1 {
            let job = heavy_jobs[0];
            unsafe {
                let ch = &mut *job.ch_ptr;
                if let Some(inst) = &mut ch.instrument {
                    inst.process_stereo(
                        &mut ch.buf_l[..job.chunk],
                        &mut ch.buf_r[..job.chunk],
                        &ch.note_events[..job.ev_count],
                        job.sample_rate,
                        job.eff_bpm,
                        job.is_playing,
                        job.beat_phase,
                        true,
                        job.loop_range,
                    );
                }
            }
        } else if heavy_count >= 2 {
            st.pool.execute_jobs(&heavy_jobs[..heavy_count]);
        }

        for ch_idx in 0..st.channels.len() {
            if !audible_flags[ch_idx] {
                continue;
            }
            let ch = &mut st.channels[ch_idx];
            ch.pdc_delay
                .process_in_place(&mut ch.buf_l[..chunk], &mut ch.buf_r[..chunk]);
            let (pl, pr) = pan_gains(ch.pan);
            let gl = ch.volume * pl;
            let gr = ch.volume * pr;
            let mut ch_peak = 0.0_f32;
            let target_mix = ch.mixer_track.min(active_mix - 1);
            let dst = &mut st.mixer_tracks[target_mix];

            for i in 0..chunk {
                let sl = ch.buf_l[i] * gl;
                let sr = ch.buf_r[i] * gr;
                ch_peak = ch_peak.max(sl.abs().max(sr.abs()));
                dst.buf_l[i] += sl;
                dst.buf_r[i] += sr;
            }
            if ch_peak < 1e-6 {
                ch.idle_samples = ch.idle_samples.saturating_add(chunk_u32);
            } else {
                ch.idle_samples = 0;
            }
            ch.env_peak = (ch.env_peak * 0.86).max(ch_peak);
            TelemetryAtomics::store_f32(&atomics.channel_peaks_bits[ch_idx], ch.env_peak);
        }

        if effective_playing && st.song_mode {
            if let Some(arr) = arr_opt.as_mut() {
                let mut stretch_tmp_l = [0.0_f32; 512];
                let mut stretch_tmp_r = [0.0_f32; 512];

                for ac in &mut arr.audio_clips {
                    if !ac.sample_settings.enabled {
                        ac.stretch_primed = false;
                        continue;
                    }
                    let src_len = ac.audio.left.len().min(ac.audio.right.len());
                    if src_len == 0 {
                        continue;
                    }

                    let is_locked = ac.sample_settings.time_beats > 0.0001;
                    let eff_dur_beats = if is_locked {
                        ac.duration_beats
                    } else {
                        (ac.duration_secs * eff_bpm as f64 / 60.0).max(0.02)
                    };
                    let eff_off_beats = if is_locked {
                        ac.offset_beats
                    } else {
                        ac.offset_secs * eff_bpm as f64 / 60.0
                    };
                    let c_end = ac.start_beat + eff_dur_beats;

                    let overlaps = if chunk_b1 <= eff_end {
                        chunk_b0 < c_end && chunk_b1 > ac.start_beat
                    } else {
                        let b_wrap = eff_start + (chunk_b1 - eff_end);
                        (chunk_b0 < c_end && eff_end > ac.start_beat)
                            || (eff_start < c_end && b_wrap > ac.start_beat)
                    };
                    if !overlaps {
                        ac.stretch_primed = false;
                        continue;
                    }

                    let target_mix = ac.mixer_track.min(active_mix - 1);
                    let total_pitch_cents =
                        ac.pitch_cents as f64 + ac.sample_settings.stretch_pitch_cents as f64;
                    let pitch_ratio = 2.0_f64.powf(total_pitch_cents / 1200.0);
                    let (pan_l, pan_r) = pan_gains(ac.sample_settings.pan);
                    let vol = (ac.volume * ac.sample_settings.vol).clamp(0.0, 1.8);
                    let gl = vol * pan_l;
                    let gr = vol * pan_r;

                    let pb_s = ((ac.sample_settings.playback_start.clamp(0.0, 0.99) as f64)
                        * src_len as f64)
                        .floor();
                    let pb_e = ((ac.sample_settings.playback_end.clamp(0.01, 1.0) as f64)
                        * src_len as f64)
                        .ceil()
                        .max(pb_s + 2.0)
                        .min(src_len as f64);
                    let start_off_smp = pb_s
                        + (ac.sample_settings.start_offset.clamp(0.0, 0.99) as f64)
                            * (pb_e - pb_s);

                    let natural_secs = src_len as f64 / ac.audio.sample_rate.max(1) as f64;
                    let time_ratio = if is_locked {
                        let target_secs = ac.sample_settings.time_beats * 60.0 / eff_bpm as f64;
                        (target_secs / natural_secs.max(0.001)).clamp(0.15, 8.0)
                    } else {
                        (ac.sample_settings.time_mul as f64).clamp(0.25, 4.0)
                    };

                    let is_unity_stretch =
                        (time_ratio - 1.0).abs() < 0.002 && (pitch_ratio - 1.0).abs() < 0.002;
                    let use_stretch = ac.sample_settings.stretch_mode != TimeStretchMode::Resample
                        && !is_unity_stretch
                        && ac.stretch.is_some();
                    let dst = &mut st.mixer_tracks[target_mix];

                    let (declick_in_secs, declick_out_secs) = match ac.sample_settings.declick_mode {
                        DeclickMode::None => (0.0004_f64, 0.0006_f64),
                        DeclickMode::OutOnly => (0.0008_f64, 0.015_f64),
                        DeclickMode::Transient => (0.0015_f64, 0.010_f64),
                        DeclickMode::Crossfade => (0.010_f64, 0.025_f64),
                        DeclickMode::Smooth => (0.018_f64, 0.045_f64),
                    };
                    let has_cut_start = ac.offset_beats > 0.001 || ac.offset_secs > 0.001;

                    if use_stretch {
                        let preserve_formants =
                            ac.sample_settings.stretch_mode == TimeStretchMode::StretchPro;
                        let slice_end = if ac.sample_settings.use_loop_points {
                            src_len
                        } else {
                            (pb_e as usize).clamp(1, src_len)
                        };
                        let st_stream = ac.stretch.as_mut().unwrap();

                        let mut sub_off = 0usize;
                        while sub_off < chunk {
                            let step_cnt = (chunk - sub_off).min(512);
                            let mut active_s0: Option<usize> = None;
                            let mut active_s1 = 0usize;
                            let mut prev_b = -1.0_f64;

                            for k in 0..step_cnt {
                                let raw_b = chunk_b0 + ((sub_off + k) as f64) * beats_per_sample;
                                let b = if raw_b >= eff_end {
                                    eff_start + (raw_b - eff_end).rem_euclid(loop_span)
                                } else {
                                    raw_b
                                };
                                let wrapped = prev_b >= 0.0 && b < prev_b;
                                prev_b = b;
                                let inside = b >= ac.start_beat && b < c_end;
                                if inside && active_s0.is_none() {
                                    active_s0 = Some(k);
                                    active_s1 = k + 1;
                                } else if inside && active_s0.is_some() && !wrapped && k == active_s1
                                {
                                    active_s1 = k + 1;
                                } else if active_s0.is_some() {
                                    break;
                                }
                            }

                            if let Some(s0) = active_s0 {
                                let cnt = active_s1 - s0;
                                let raw_b0 =
                                    chunk_b0 + ((sub_off + s0) as f64) * beats_per_sample;
                                let b0 = if raw_b0 >= eff_end {
                                    eff_start + (raw_b0 - eff_end).rem_euclid(loop_span)
                                } else {
                                    raw_b0
                                };
                                let elapsed_target_secs =
                                    (eff_off_beats.max(0.0) + (b0 - ac.start_beat)) * 60.0
                                        / eff_bpm as f64;
                                let expected_src_pos = start_off_smp
                                    + (elapsed_target_secs / time_ratio)
                                        * ac.audio.sample_rate as f64;

                                if !ac.stretch_primed
                                    || (st_stream.current_src_pos() - expected_src_pos).abs() > 96.0
                                {
                                    st_stream.seek(
                                        &ac.audio.left[..slice_end],
                                        &ac.audio.right[..slice_end],
                                        expected_src_pos,
                                        time_ratio,
                                        pitch_ratio,
                                        ac.audio.sample_rate as f64,
                                        sample_rate as f64,
                                        preserve_formants,
                                    );
                                    ac.stretch_primed = true;
                                }

                                st_stream.render(
                                    &ac.audio.left[..slice_end],
                                    &ac.audio.right[..slice_end],
                                    ac.audio.sample_rate as f64,
                                    sample_rate as f64,
                                    time_ratio,
                                    pitch_ratio,
                                    preserve_formants,
                                    ac.sample_settings.use_loop_points,
                                    pb_s as i32,
                                    pb_e as i32,
                                    ac.sample_settings.ping_pong_loop,
                                    &mut stretch_tmp_l[..cnt],
                                    &mut stretch_tmp_r[..cnt],
                                );

                                for k in 0..cnt {
                                    let idx_out = sub_off + s0 + k;
                                    let raw_bh = chunk_b0 + (idx_out as f64) * beats_per_sample;
                                    let b_here = if raw_bh >= eff_end {
                                        eff_start + (raw_bh - eff_end).rem_euclid(loop_span)
                                    } else {
                                        raw_bh
                                    };
                                    let elapsed_clip_secs =
                                        (b_here - ac.start_beat) * 60.0 / eff_bpm as f64;
                                    let rem_secs = (c_end - b_here) * 60.0 / eff_bpm as f64;
                                    let fi_t = (elapsed_clip_secs / declick_in_secs).clamp(0.0, 1.0)
                                        as f32;
                                    let fo_t =
                                        (rem_secs / declick_out_secs).clamp(0.0, 1.0) as f32;
                                    let fade_in = if has_cut_start {
                                        0.5 - 0.5 * (fi_t * std::f32::consts::PI).cos()
                                    } else {
                                        1.0
                                    };
                                    let fade_out =
                                        0.5 - 0.5 * (fo_t * std::f32::consts::PI).cos();
                                    let edge_fade = fade_in * fade_out;
                                    dst.buf_l[idx_out] += stretch_tmp_l[k] * gl * edge_fade;
                                    dst.buf_r[idx_out] += stretch_tmp_r[k] * gr * edge_fade;
                                }
                                sub_off += active_s1;
                            } else {
                                ac.stretch_primed = false;
                                sub_off += step_cnt;
                            }
                        }
                    } else {
                        for i in 0..chunk {
                            let raw_b = chunk_b0 + (i as f64) * beats_per_sample;
                            let b = if raw_b >= eff_end {
                                eff_start + (raw_b - eff_end).rem_euclid(loop_span)
                            } else {
                                raw_b
                            };
                            if b >= ac.start_beat && b < c_end {
                                let elapsed_secs =
                                    (eff_off_beats.max(0.0) + (b - ac.start_beat)) * 60.0
                                        / eff_bpm as f64;
                                let elapsed_clip_secs =
                                    (b - ac.start_beat) * 60.0 / eff_bpm as f64;
                                let rem_secs = (c_end - b) * 60.0 / eff_bpm as f64;
                                let fi_t = (elapsed_clip_secs / declick_in_secs).clamp(0.0, 1.0)
                                    as f32;
                                let fo_t = (rem_secs / declick_out_secs).clamp(0.0, 1.0) as f32;
                                let fade_in = if has_cut_start {
                                    0.5 - 0.5 * (fi_t * std::f32::consts::PI).cos()
                                } else {
                                    1.0
                                };
                                let fade_out = 0.5 - 0.5 * (fo_t * std::f32::consts::PI).cos();
                                let edge_fade = fade_in * fade_out;
                                let mut pos = start_off_smp
                                    + (elapsed_secs / time_ratio)
                                        * ac.audio.sample_rate as f64
                                        * pitch_ratio;
                                if ac.sample_settings.use_loop_points && pb_e > pb_s + 2.0 {
                                    if pos >= pb_e {
                                        if ac.sample_settings.ping_pong_loop {
                                            let span = pb_e - pb_s;
                                            let m = (pos - pb_s).rem_euclid(span * 2.0);
                                            pos = if m < span {
                                                pb_s + m
                                            } else {
                                                pb_s + (span * 2.0 - m)
                                            };
                                        } else {
                                            pos = pb_s + (pos - pb_s).rem_euclid(pb_e - pb_s);
                                        }
                                    }
                                }
                                let idx0 = pos as usize;
                                if idx0 < src_len
                                    && (ac.sample_settings.use_loop_points || pos < pb_e)
                                {
                                    let l = interp_hermite4(&ac.audio.left, pos);
                                    let r = interp_hermite4(&ac.audio.right, pos);
                                    dst.buf_l[i] += l * gl * edge_fade;
                                    dst.buf_r[i] += r * gr * edge_fade;
                                }
                            }
                        }
                    }
                }
            }
        }

        let mut prev_peaks = [0.0_f32; MAX_MIXER_TRACKS];
        for m_i in 0..active_mix {
            prev_peaks[m_i] = st.mixer_tracks[m_i].env_peak;
        }
        for m_i in 0..active_mix {
            let mt = &mut st.mixer_tracks[m_i];
            let sp = mt.strip_params;
            let shaper_beat = st.beat_phase - (mt.pdc_out_samples as f64) * beats_per_sample;
            let (s1, _) = mt
                .strip_dsp
                .shaper1
                .step_block(shaper_beat, chunk, sample_rate);
            let (s2, _) = mt
                .strip_dsp
                .shaper2
                .step_block(shaper_beat, chunk, sample_rate);
            let trig_ch = sp.midi_trigger_channel.min(MAX_CHANNELS - 1);
            mt.strip_dsp.step_midi_env(
                channel_triggered[trig_ch],
                sp.midi_release_ms,
                sample_rate,
                chunk,
            );
            mt.mod_sources[0] = s1;
            mt.mod_sources[1] = s2;
            mt.mod_sources[3] = mt.strip_dsp.midi_env.clamp(0.0, 1.0);
            mt.mod_sources[4] = sp.macro1.clamp(0.0, 1.0);
            mt.mod_sources[5] = sp.macro2.clamp(0.0, 1.0);
        }

        let mut active_ag_tracks = 0usize;
        let mut max_solo_act = 0.0_f32;
        for m_i in 1..active_mix {
            let mt = &st.mixer_tracks[m_i];
            if !mt.mute && prev_peaks[m_i] > 0.004 {
                active_ag_tracks += 1;
            }
            if mt.auto_gain_enabled {
                max_solo_act = max_solo_act.max(mt.auto_gain.solo_activity());
            }
        }
        let solo_dt = chunk as f32 / sample_rate.max(1.0);
        let solo_c = if max_solo_act > st.solo_spotlight_env {
            1.0 - (-solo_dt / 0.12).exp()
        } else {
            1.0 - (-solo_dt / 0.55).exp()
        };
        st.solo_spotlight_env += (max_solo_act - st.solo_spotlight_env) * solo_c;

        for order_i in 0..st.mixer_order.len() {
            let m_idx = st.mixer_order[order_i];
            if m_idx == 0 || m_idx >= active_mix {
                continue;
            }

            let audible = {
                let mt = &st.mixer_tracks[m_idx];
                if mt.is_send {
                    !mt.mute && (!any_send_solo || mt.solo)
                } else {
                    !mt.mute && (!any_insert_solo || mt.solo)
                }
            };

            if !audible {
                let mt = &mut st.mixer_tracks[m_idx];
                mt.buf_l[..chunk].fill(0.0);
                mt.buf_r[..chunk].fill(0.0);
                if st.is_recording && !in_count_in && mt.arm && st.rec_post_fx {
                    if let Some(ref mut prod) = mt.rec_prod {
                        for _ in 0..chunk {
                            if prod.slots() >= 2 {
                                let _ = prod.push(0.0);
                                let _ = prod.push(0.0);
                            } else {
                                break;
                            }
                        }
                    }
                }
                mt.env_peak *= 0.85;
                TelemetryAtomics::store_f32(&atomics.mixer_peaks_bits[m_idx], mt.env_peak);
                if m_idx == inspected_mixer {
                    TelemetryAtomics::store_f32(&atomics.inspected_sc_tracked_hz_bits, 62.0);
                    TelemetryAtomics::store_f32(&atomics.inspected_sc_total_gr_db_bits, 0.0);
                    for b in 0..6 {
                        TelemetryAtomics::store_f32(&atomics.inspected_sc_band_cuts_bits[b], 0.0);
                    }
                }
                continue;
            }

            let has_sig = st.mixer_tracks[m_idx].buf_l[..chunk]
                .iter()
                .chain(st.mixer_tracks[m_idx].buf_r[..chunk].iter())
                .any(|&s| s.abs() > 1e-6);
            if has_sig {
                st.mixer_tracks[m_idx].idle_samples = 0;
            } else {
                st.mixer_tracks[m_idx].idle_samples =
                    st.mixer_tracks[m_idx].idle_samples.saturating_add(chunk_u32);
            }
            let fx_smart_disabled =
                !has_sig && st.mixer_tracks[m_idx].idle_samples > (sample_rate * 8.0) as u32;
            let has_fx = !st.mixer_tracks[m_idx].fx_chain.is_empty();
            let has_pdc_tail = st.mixer_tracks[m_idx].pdc_delay.delay_samples > 0;
            if !has_sig && !has_pdc_tail && (!has_fx || fx_smart_disabled) {
                let mt = &mut st.mixer_tracks[m_idx];
                if st.is_recording && !in_count_in && mt.arm && st.rec_post_fx {
                    if let Some(ref mut prod) = mt.rec_prod {
                        for i in 0..chunk {
                            if prod.slots() >= 2 {
                                let l = mt.buf_l[i];
                                let r = mt.buf_r[i];
                                let _ = prod.push(if l.is_finite() { l } else { 0.0 });
                                let _ = prod.push(if r.is_finite() { r } else { 0.0 });
                            } else {
                                break;
                            }
                        }
                    }
                }
                mt.env_peak *= 0.85;
                TelemetryAtomics::store_f32(&atomics.mixer_auto_gains_bits[m_idx], 1.0);
                TelemetryAtomics::store_f32(&atomics.mixer_peaks_bits[m_idx], mt.env_peak);
                if m_idx == inspected_mixer {
                    TelemetryAtomics::store_f32(&atomics.inspected_sc_tracked_hz_bits, 62.0);
                    TelemetryAtomics::store_f32(&atomics.inspected_sc_total_gr_db_bits, 0.0);
                    for b in 0..6 {
                        TelemetryAtomics::store_f32(&atomics.inspected_sc_band_cuts_bits[b], 0.0);
                    }
                }
                continue;
            }

            {
                let pk_src = st.mixer_tracks[m_idx]
                    .strip_params
                    .peak_source_mixer
                    .min(active_mix - 1);
                let pk_val = if pk_src == m_idx {
                    prev_peaks[pk_src]
                } else {
                    st.mixer_tracks[pk_src].env_peak
                };
                let sp = st.mixer_tracks[m_idx].strip_params;
                st.mixer_tracks[m_idx].strip_dsp.update_peak_follower(
                    pk_val.clamp(0.0, 1.5),
                    sp.peak_attack_ms,
                    sp.peak_release_ms,
                    sample_rate,
                    chunk,
                );
                st.mixer_tracks[m_idx].mod_sources[2] =
                    st.mixer_tracks[m_idx].strip_dsp.peak_env.clamp(0.0, 1.0);
            }

            {
                let mt = &mut st.mixer_tracks[m_idx];
                if !plugins_suspended {
                    if let Some(wires) = wires_opt.as_ref() {
                        for s in &mut mt.buf_l[..chunk] {
                            if !s.is_finite() {
                                *s = 0.0;
                            }
                        }
                        for s in &mut mt.buf_r[..chunk] {
                            if !s.is_finite() {
                                *s = 0.0;
                            }
                        }
                        for dev in &mut mt.fx_chain {
                            if let TrackDevice::Plugin(plug) = dev {
                                for w in wires.iter() {
                                    if !w.enabled || w.mixer_id != m_idx {
                                        continue;
                                    }
                                    if let ModTargetKind::PluginParam {
                                        instance_id,
                                        param_id,
                                        base_value,
                                        ..
                                    } = w.target
                                    {
                                        if instance_id == plug.instance_id() {
                                            let sv = source_val(&mt.mod_sources, w.source);
                                            let is_shaper = matches!(
                                                w.source,
                                                ModSourceKind::Shaper1 | ModSourceKind::Shaper2
                                            );
                                            let tv = if is_shaper {
                                                let bi = (sv - 0.5) * 2.0;
                                                (base_value + bi * w.amount).clamp(0.0, 1.0)
                                            } else {
                                                (base_value + sv * w.amount).clamp(0.0, 1.0)
                                            };
                                            plug.set_param_rt(param_id, tv as f64);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if effective_playing && st.song_mode {
                        if let Some(arr) = arr_opt.as_ref() {
                            let b_now = chunk_b0;
                            for dev in &mut mt.fx_chain {
                                if let TrackDevice::Plugin(plug) = dev {
                                    for auc in &arr.automation_clips {
                                        if b_now >= auc.start_beat
                                            && b_now < auc.start_beat + auc.duration_beats
                                        {
                                            if let AutomationTarget::PluginParam {
                                                instance_id,
                                                param_id,
                                                ..
                                            } = auc.target
                                            {
                                                if instance_id == plug.instance_id() {
                                                    let src_b = if auc.source_beats > 0.01 {
                                                        auc.source_beats
                                                    } else {
                                                        auc.duration_beats
                                                    };
                                                    let x = ((auc.offset_beats.max(0.0)
                                                        + (b_now - auc.start_beat))
                                                        / src_b.max(0.01))
                                                    .clamp(0.0, 1.0)
                                                        as f32;
                                                    let norm = eval_automation_points(&auc.points, x);
                                                    let v = (auc.min_val
                                                        + norm * (auc.max_val - auc.min_val))
                                                        .clamp(0.0, 1.0);
                                                    plug.set_param_rt(param_id, v as f64);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                for dev in &mut mt.fx_chain {
                    match dev {
                        TrackDevice::Plugin(plug) => {
                            if !plugins_suspended {
                                plug.process_stereo(
                                    &mut mt.buf_l[..chunk],
                                    &mut mt.buf_r[..chunk],
                                    &[],
                                    sample_rate,
                                    eff_bpm,
                                    effective_playing,
                                    st.beat_phase,
                                    false,
                                    active_loop_opt,
                                );
                            }
                        }
                        TrackDevice::Eq(eq) => {
                            eq.process_in_place(&mut mt.buf_l[..chunk], &mut mt.buf_r[..chunk]);
                        }
                        TrackDevice::Reverb(rev) => {
                            rev.process_in_place(&mut mt.buf_l[..chunk], &mut mt.buf_r[..chunk]);
                        }
                        TrackDevice::Stretch(_) => {}
                    }
                }

                mt.pdc_delay
                    .process_in_place(&mut mt.buf_l[..chunk], &mut mt.buf_r[..chunk]);
            }

            let mut sc_cfg = st.mixer_tracks[m_idx].strip_params.sidechain;
            if effective_playing && st.song_mode {
                if let Some(arr) = arr_opt.as_ref() {
                    let b_now = chunk_b0;
                    for auc in &arr.automation_clips {
                        if b_now >= auc.start_beat && b_now < auc.start_beat + auc.duration_beats {
                            if let AutomationTarget::SidechainDepth { mixer_id } = auc.target {
                                if mixer_id == m_idx {
                                    let src_b = if auc.source_beats > 0.01 {
                                        auc.source_beats
                                    } else {
                                        auc.duration_beats
                                    };
                                    let x = ((auc.offset_beats.max(0.0)
                                        + (b_now - auc.start_beat))
                                        / src_b.max(0.01))
                                    .clamp(0.0, 1.0)
                                        as f32;
                                    let norm = eval_automation_points(&auc.points, x);
                                    let v = (auc.min_val + norm * (auc.max_val - auc.min_val))
                                        .clamp(0.0, 1.0);
                                    sc_cfg.depth = v;
                                    sc_cfg.enabled = true;
                                }
                            }
                        }
                    }
                }
            }
            let sc_src = sc_cfg.source_mixer;
            if sc_cfg.enabled && sc_src > 0 && sc_src < active_mix && sc_src != m_idx {
                let sc_tel = if sc_src < m_idx {
                    let (left, right) = st.mixer_tracks.split_at_mut(m_idx);
                    let src_mt = &left[sc_src];
                    let dst_mt = &mut right[0];
                    dst_mt.strip_dsp.sc_ducker.process_block(
                        &sc_cfg,
                        &src_mt.buf_l[..chunk],
                        &src_mt.buf_r[..chunk],
                        &mut dst_mt.buf_l[..chunk],
                        &mut dst_mt.buf_r[..chunk],
                        sample_rate,
                    )
                } else {
                    let (left, right) = st.mixer_tracks.split_at_mut(sc_src);
                    let dst_mt = &mut left[m_idx];
                    let src_mt = &right[0];
                    dst_mt.strip_dsp.sc_ducker.process_block(
                        &sc_cfg,
                        &src_mt.buf_l[..chunk],
                        &src_mt.buf_r[..chunk],
                        &mut dst_mt.buf_l[..chunk],
                        &mut dst_mt.buf_r[..chunk],
                        sample_rate,
                    )
                };

                if m_idx == inspected_mixer {
                    TelemetryAtomics::store_f32(
                        &atomics.inspected_sc_tracked_hz_bits,
                        sc_tel.tracked_hz,
                    );
                    TelemetryAtomics::store_f32(
                        &atomics.inspected_sc_total_gr_db_bits,
                        sc_tel.total_gr_db,
                    );
                    for b in 0..6 {
                        TelemetryAtomics::store_f32(
                            &atomics.inspected_sc_band_cuts_bits[b],
                            sc_tel.band_cuts_db[b],
                        );
                    }
                }
            } else if m_idx == inspected_mixer {
                TelemetryAtomics::store_f32(&atomics.inspected_sc_tracked_hz_bits, 62.0);
                TelemetryAtomics::store_f32(&atomics.inspected_sc_total_gr_db_bits, 0.0);
                for b in 0..6 {
                    TelemetryAtomics::store_f32(&atomics.inspected_sc_band_cuts_bits[b], 0.0);
                }
            }

            let mut routes_buf = [(0usize, 0.0_f32); 32];
            let mut route_count = 0usize;
            {
                let mt = &mut st.mixer_tracks[m_idx];
                let sp = mt.strip_params;
                let mut trem_cfg = sp.tremolo;
                let mut strip_gain = 1.0_f32;
                let mut pan_eff = mt.pan;
                let mut cutoff_oct = 0.0_f32;
                let mut cutoff_override: Option<f32> = None;
                let mut reso_eff = sp.filter_reso;
                let mut width_eff = sp.stereo_width;
                let mut drive_eff = sp.drive;
                let mut has_filter_wire = false;
                let mut has_filter_auto = false;
                let mut auto_vol: Option<f32> = None;
                let mut auto_pan: Option<f32> = None;
                let mut send_mods = [0.0_f32; 32];
                let mut send_over: [Option<f32>; 32] = [None; 32];

                if let Some(wires) = wires_opt.as_ref() {
                    for w in wires.iter() {
                        if !w.enabled || w.mixer_id != m_idx {
                            continue;
                        }
                        let sv = source_val(&mt.mod_sources, w.source);
                        let is_shaper =
                            matches!(w.source, ModSourceKind::Shaper1 | ModSourceKind::Shaper2);
                        match w.target {
                            ModTargetKind::StripVolume => {
                                if is_shaper {
                                    let is_sync = if w.source == ModSourceKind::Shaper1 {
                                        mt.strip_dsp.shaper1.sync_bpm
                                    } else {
                                        mt.strip_dsp.shaper2.sync_bpm
                                    };
                                    if effective_playing || !is_sync {
                                        let depth = w.amount.abs().clamp(0.0, 1.0);
                                        strip_gain *= 1.0 - depth * (1.0 - sv);
                                    }
                                } else {
                                    strip_gain *= (1.0 + sv * w.amount).clamp(0.0, 2.0);
                                }
                            }
                            ModTargetKind::StripPan => {
                                let bi = if is_shaper { (sv - 0.5) * 2.0 } else { sv };
                                pan_eff += bi * w.amount;
                            }
                            ModTargetKind::FilterCutoff => {
                                has_filter_wire = true;
                                let bi = if is_shaper { (sv - 0.5) * 2.0 } else { sv };
                                cutoff_oct += bi * w.amount * 5.0;
                            }
                            ModTargetKind::FilterReso => {
                                has_filter_wire = true;
                                reso_eff += sv * w.amount * 0.6;
                            }
                            ModTargetKind::StereoWidth => {
                                let bi = if is_shaper { (sv - 0.5) * 2.0 } else { sv };
                                width_eff += bi * w.amount;
                            }
                            ModTargetKind::Drive => {
                                drive_eff += sv * w.amount;
                            }
                            ModTargetKind::SendAmount { send_index } => {
                                if send_index < send_mods.len() {
                                    send_mods[send_index] += sv * w.amount;
                                }
                            }
                            ModTargetKind::PluginParam { .. } => {}
                        }
                    }
                }

                if effective_playing && st.song_mode {
                    if let Some(arr) = arr_opt.as_ref() {
                        let b_now = chunk_b0;
                        for auc in &arr.automation_clips {
                            if b_now < auc.start_beat || b_now >= auc.start_beat + auc.duration_beats
                            {
                                continue;
                            }
                            let src_b = if auc.source_beats > 0.01 {
                                auc.source_beats
                            } else {
                                auc.duration_beats
                            };
                            let x = ((auc.offset_beats.max(0.0) + (b_now - auc.start_beat))
                                / src_b.max(0.01))
                            .clamp(0.0, 1.0) as f32;
                            let norm = eval_automation_points(&auc.points, x);
                            let val = auc.min_val + norm * (auc.max_val - auc.min_val);
                            match auc.target {
                                AutomationTarget::MixerVolume { mixer_id }
                                    if mixer_id == m_idx =>
                                {
                                    auto_vol = Some(val.clamp(0.0, 1.3));
                                }
                                AutomationTarget::MixerPan { mixer_id } if mixer_id == m_idx => {
                                    auto_pan = Some((val * 2.0 - 1.0).clamp(-1.0, 1.0));
                                }
                                AutomationTarget::StripFilterCutoff { mixer_id }
                                    if mixer_id == m_idx =>
                                {
                                    has_filter_auto = true;
                                    cutoff_override = Some(
                                        (20.0 * 1000.0_f32.powf(val.clamp(0.0, 1.0)))
                                            .clamp(20.0, 20000.0),
                                    );
                                }
                                AutomationTarget::StripFilterReso { mixer_id }
                                    if mixer_id == m_idx =>
                                {
                                    has_filter_auto = true;
                                    reso_eff = (val * 0.92).clamp(0.0, 0.94);
                                }
                                AutomationTarget::StripWidth { mixer_id }
                                    if mixer_id == m_idx =>
                                {
                                    width_eff = (val * 2.0).clamp(0.0, 2.0);
                                }
                                AutomationTarget::StripDrive { mixer_id }
                                    if mixer_id == m_idx =>
                                {
                                    drive_eff = val.clamp(0.0, 1.0);
                                }
                                AutomationTarget::TremoloDepth { mixer_id }
                                    if mixer_id == m_idx =>
                                {
                                    trem_cfg.depth = val.clamp(0.0, 1.0);
                                    trem_cfg.enabled = true;
                                }
                                AutomationTarget::TremoloPan { mixer_id }
                                    if mixer_id == m_idx =>
                                {
                                    trem_cfg.pan_depth = val.clamp(0.0, 1.0);
                                    trem_cfg.enabled = true;
                                }
                                AutomationTarget::SendAmount {
                                    mixer_id,
                                    send_index,
                                } if mixer_id == m_idx => {
                                    if send_index < send_over.len() {
                                        send_over[send_index] = Some(val.clamp(0.0, 1.5));
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }

                let base_vol = auto_vol.unwrap_or(mt.volume);
                let base_pan = auto_pan.unwrap_or(pan_eff);
                let cutoff_eff = cutoff_override.unwrap_or_else(|| {
                    (sp.filter_cutoff * 2.0_f32.powf(cutoff_oct)).clamp(20.0, 20000.0)
                });

                let pdc_beat = st.beat_phase - (mt.pdc_out_samples as f64) * beats_per_sample;
                mt.strip_dsp.process_audio(
                    &mut mt.buf_l[..chunk],
                    &mut mt.buf_r[..chunk],
                    sample_rate,
                    sp.filter_enabled || has_filter_wire || has_filter_auto,
                    sp.filter_is_hp,
                    cutoff_eff,
                    reso_eff.clamp(0.0, 0.94),
                    sp.mono_bass,
                    sp.mono_bass_hz,
                    width_eff.clamp(0.0, 2.0),
                    drive_eff.clamp(0.0, 1.0),
                    base_vol * strip_gain.clamp(0.0, 2.0),
                    base_pan.clamp(-1.0, 1.0),
                    &trem_cfg,
                    effective_playing,
                    pdc_beat,
                    eff_bpm,
                );

                let ag_lin = if st.auto_gain_master && mt.auto_gain_enabled {
                    mt.auto_gain.process_block(
                        mt.auto_gain_role,
                        &mut mt.buf_l[..chunk],
                        &mut mt.buf_r[..chunk],
                        sample_rate,
                        active_ag_tracks,
                        st.solo_spotlight_env,
                    )
                } else {
                    mt.auto_gain
                        .measure_only(&mt.buf_l[..chunk], &mt.buf_r[..chunk], sample_rate);
                    1.0
                };
                TelemetryAtomics::store_f32(&atomics.mixer_auto_gains_bits[m_idx], ag_lin);
                TelemetryAtomics::store_f32(
                    &atomics.mixer_gated_rms_bits[m_idx],
                    mt.auto_gain.gated_rms(),
                );

                if st.is_recording && !in_count_in && mt.arm && st.rec_post_fx {
                    if let Some(ref mut prod) = mt.rec_prod {
                        for i in 0..chunk {
                            if prod.slots() >= 2 {
                                let l = mt.buf_l[i];
                                let r = mt.buf_r[i];
                                let _ = prod.push(if l.is_finite() { l } else { 0.0 });
                                let _ = prod.push(if r.is_finite() { r } else { 0.0 });
                            } else {
                                break;
                            }
                        }
                    }
                }

                if m_idx == inspected_mixer {
                    for i in 0..chunk {
                        let _ = fft_prod.push((mt.buf_l[i] + mt.buf_r[i]) * 0.5);
                    }
                }

                let mut m_peak = 0.0_f32;
                for i in 0..chunk {
                    m_peak = m_peak.max(mt.buf_l[i].abs().max(mt.buf_r[i].abs()));
                }
                if m_peak >= 1e-6 {
                    mt.idle_samples = 0;
                }
                mt.env_peak = (mt.env_peak * 0.86).max(m_peak);
                TelemetryAtomics::store_f32(&atomics.mixer_peaks_bits[m_idx], mt.env_peak);

                for (r_idx, r) in mt.routes.iter().enumerate() {
                    let base_r = if r_idx < send_over.len() {
                        send_over[r_idx].unwrap_or(r.amount)
                    } else {
                        r.amount
                    };
                    let amt = (base_r
                        + if r_idx < send_mods.len() {
                            send_mods[r_idx]
                        } else {
                            0.0
                        })
                    .clamp(0.0, 1.5);
                    if r.enabled
                        && amt > 0.0001
                        && r.target_id < active_mix
                        && r.target_id != m_idx
                        && route_count < routes_buf.len()
                    {
                        routes_buf[route_count] = (r.target_id, amt);
                        route_count += 1;
                    }
                }
            }

            for &(target_id, amount) in &routes_buf[..route_count] {
                if target_id < m_idx {
                    let (left, right) = st.mixer_tracks.split_at_mut(m_idx);
                    let dst = &mut left[target_id];
                    let src = &right[0];
                    for i in 0..chunk {
                        dst.buf_l[i] += src.buf_l[i] * amount;
                        dst.buf_r[i] += src.buf_r[i] * amount;
                    }
                } else {
                    let (left, right) = st.mixer_tracks.split_at_mut(target_id);
                    let src = &left[m_idx];
                    let dst = &mut right[0];
                    for i in 0..chunk {
                        dst.buf_l[i] += src.buf_l[i] * amount;
                        dst.buf_r[i] += src.buf_r[i] * amount;
                    }
                }
            }
        }

        let mut master_auto_vol: Option<f32> = None;
        let any_mon = has_live_input
            && (in_mon_mix < active_mix
                || st.mixer_tracks[1..active_mix].iter().any(|m| {
                    m.monitor_mode == 2
                        || (m.monitor_mode == 1
                            && (!effective_playing || (st.is_recording && m.arm)))
                }));
        let skip_master_heavy = st.low_latency_monitor && any_mon;

        {
            let master = &mut st.mixer_tracks[0];
            if !plugins_suspended && effective_playing && st.song_mode {
                if let Some(arr) = arr_opt.as_ref() {
                    let b_now = chunk_b0;
                    for dev in &mut master.fx_chain {
                        if let TrackDevice::Plugin(plug) = dev {
                            for auc in &arr.automation_clips {
                                if b_now >= auc.start_beat
                                    && b_now < auc.start_beat + auc.duration_beats
                                {
                                    if let AutomationTarget::PluginParam {
                                        instance_id,
                                        param_id,
                                        ..
                                    } = auc.target
                                    {
                                        if instance_id == plug.instance_id() {
                                            let src_b = if auc.source_beats > 0.01 {
                                                auc.source_beats
                                            } else {
                                                auc.duration_beats
                                            };
                                            let x = ((auc.offset_beats.max(0.0)
                                                + (b_now - auc.start_beat))
                                                / src_b.max(0.01))
                                            .clamp(0.0, 1.0)
                                                as f32;
                                            let norm = eval_automation_points(&auc.points, x);
                                            let v = (auc.min_val
                                                + norm * (auc.max_val - auc.min_val))
                                                .clamp(0.0, 1.0);
                                            plug.set_param_rt(param_id, v as f64);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            for dev in &mut master.fx_chain {
                match dev {
                    TrackDevice::Plugin(plug) => {
                        if !plugins_suspended && !skip_master_heavy {
                            plug.process_stereo(
                                &mut master.buf_l[..chunk],
                                &mut master.buf_r[..chunk],
                                &[],
                                sample_rate,
                                eff_bpm,
                                effective_playing,
                                st.beat_phase,
                                false,
                                active_loop_opt,
                            );
                        }
                    }
                    TrackDevice::Eq(eq) => {
                        eq.process_in_place(&mut master.buf_l[..chunk], &mut master.buf_r[..chunk]);
                    }
                    TrackDevice::Reverb(rev) => {
                        rev.process_in_place(
                            &mut master.buf_l[..chunk],
                            &mut master.buf_r[..chunk],
                        );
                    }
                    TrackDevice::Stretch(_) => {}
                }
            }

            let sp = master.strip_params;
            let mut trem_cfg = sp.tremolo;
            let mut pan_eff = master.pan;
            let mut cutoff_eff = sp.filter_cutoff;
            let mut reso_eff = sp.filter_reso;
            let mut width_eff = sp.stereo_width;
            let mut drive_eff = sp.drive;
            let mut has_filter_auto = false;

            if effective_playing && st.song_mode {
                if let Some(arr) = arr_opt.as_ref() {
                    let b_now = chunk_b0;
                    for auc in &arr.automation_clips {
                        if b_now < auc.start_beat || b_now >= auc.start_beat + auc.duration_beats {
                            continue;
                        }
                        let src_b = if auc.source_beats > 0.01 {
                            auc.source_beats
                        } else {
                            auc.duration_beats
                        };
                        let x = ((auc.offset_beats.max(0.0) + (b_now - auc.start_beat))
                            / src_b.max(0.01))
                        .clamp(0.0, 1.0) as f32;
                        let norm = eval_automation_points(&auc.points, x);
                        let val = auc.min_val + norm * (auc.max_val - auc.min_val);
                        match auc.target {
                            AutomationTarget::MixerVolume { mixer_id: 0 } => {
                                master_auto_vol = Some(val.clamp(0.0, 1.3));
                            }
                            AutomationTarget::MixerPan { mixer_id: 0 } => {
                                pan_eff = (val * 2.0 - 1.0).clamp(-1.0, 1.0);
                            }
                            AutomationTarget::StripFilterCutoff { mixer_id: 0 } => {
                                has_filter_auto = true;
                                cutoff_eff = (20.0 * 1000.0_f32.powf(val.clamp(0.0, 1.0)))
                                    .clamp(20.0, 20000.0);
                            }
                            AutomationTarget::StripFilterReso { mixer_id: 0 } => {
                                has_filter_auto = true;
                                reso_eff = (val * 0.92).clamp(0.0, 0.94);
                            }
                            AutomationTarget::StripWidth { mixer_id: 0 } => {
                                width_eff = (val * 2.0).clamp(0.0, 2.0);
                            }
                            AutomationTarget::StripDrive { mixer_id: 0 } => {
                                drive_eff = val.clamp(0.0, 1.0);
                            }
                            AutomationTarget::TremoloDepth { mixer_id: 0 } => {
                                trem_cfg.depth = val.clamp(0.0, 1.0);
                                trem_cfg.enabled = true;
                            }
                            AutomationTarget::TremoloPan { mixer_id: 0 } => {
                                trem_cfg.pan_depth = val.clamp(0.0, 1.0);
                                trem_cfg.enabled = true;
                            }
                            _ => {}
                        }
                    }
                }
            }

            let master_pdc_beat =
                st.beat_phase - (master.pdc_out_samples as f64) * beats_per_sample;
            master.strip_dsp.process_audio(
                &mut master.buf_l[..chunk],
                &mut master.buf_r[..chunk],
                sample_rate,
                sp.filter_enabled || has_filter_auto,
                sp.filter_is_hp,
                cutoff_eff,
                reso_eff,
                sp.mono_bass,
                sp.mono_bass_hz,
                width_eff,
                drive_eff,
                1.0,
                pan_eff,
                &trem_cfg,
                effective_playing,
                master_pdc_beat,
                eff_bpm,
            );

            let mp_cfg = master.strip_params.master_polish;
            master.strip_dsp.master_polish.process_block(
                &mp_cfg,
                &mut master.buf_l[..chunk],
                &mut master.buf_r[..chunk],
                sample_rate,
            );

            if st.is_recording && !in_count_in && master.arm {
                if let Some(ref mut prod) = master.rec_prod {
                    for i in 0..chunk {
                        if prod.slots() >= 2 {
                            let l = if master.mute { 0.0 } else { master.buf_l[i] };
                            let r = if master.mute { 0.0 } else { master.buf_r[i] };
                            let _ = prod.push(if l.is_finite() { l } else { 0.0 });
                            let _ = prod.push(if r.is_finite() { r } else { 0.0 });
                        } else {
                            break;
                        }
                    }
                }
            }

            if inspected_mixer == 0 {
                for i in 0..chunk {
                    let _ = fft_prod.push((master.buf_l[i] + master.buf_r[i]) * 0.5);
                }
                TelemetryAtomics::store_f32(&atomics.inspected_sc_tracked_hz_bits, 62.0);
                TelemetryAtomics::store_f32(&atomics.inspected_sc_total_gr_db_bits, 0.0);
                for b in 0..6 {
                    TelemetryAtomics::store_f32(&atomics.inspected_sc_band_cuts_bits[b], 0.0);
                }
            }
        }

        if let Some(prev) = st.preview_audio.as_ref() {
            let plen = prev.left.len();
            let step = prev.sample_rate as f64 / sample_rate as f64;
            let master = &mut st.mixer_tracks[0];
            let mut finished = false;
            for i in 0..chunk {
                let idx0 = st.preview_pos as usize;
                if idx0 >= plen {
                    finished = true;
                    break;
                }
                let l = interp_hermite4(&prev.left, st.preview_pos);
                let r = interp_hermite4(&prev.right, st.preview_pos);
                master.buf_l[i] += l * 0.8;
                master.buf_r[i] += r * 0.8;
                st.preview_pos += step;
            }
            if finished {
                if let Some(old) = st.preview_audio.take() {
                    let _ = ret_aud_prod.push(old);
                }
                st.preview_pos = 0.0;
            }
        }

        if in_count_in {
            let prev_ci = st.count_in_beats_left;
            let next_ci = (prev_ci - chunk_beats).max(0.0);
            let rem_beat = next_ci.ceil() as i64;
            if rem_beat > 0 && rem_beat != st.last_metro_beat {
                st.metro_freq = if rem_beat % 4 == 0 { 1600.0 } else { 1050.0 };
                st.metro_phase = 0.0;
                st.metro_env = 0.42;
                st.last_metro_beat = rem_beat;
            }
            st.count_in_beats_left = next_ci;
            if next_ci <= 0.0 {
                st.is_playing = true;
                st.last_metro_beat = -1;
                for ch in &mut st.channels {
                    ch.idle_samples = 0;
                }
                for mt in &mut st.mixer_tracks[..active_mix] {
                    mt.idle_samples = 0;
                }
            }
        } else if st.metronome_enabled && effective_playing {
            let cur_beat_i = chunk_b0.floor() as i64;
            if cur_beat_i != st.last_metro_beat {
                st.last_metro_beat = cur_beat_i;
                st.metro_freq = if cur_beat_i.rem_euclid(4) == 0 {
                    1600.0
                } else {
                    1050.0
                };
                st.metro_phase = 0.0;
                st.metro_env = 0.36;
            }
        }

        if st.metro_env > 0.0005 {
            let master = &mut st.mixer_tracks[0];
            let phase_inc = std::f32::consts::TAU * st.metro_freq / sample_rate;
            let decay = (-1.0 / (0.022 * sample_rate)).exp();
            for i in 0..chunk {
                let click = st.metro_phase.sin() * st.metro_env;
                st.metro_phase = (st.metro_phase + phase_inc) % std::f32::consts::TAU;
                st.metro_env *= decay;
                master.buf_l[i] += click;
                master.buf_r[i] += click;
            }
        }

        if effective_playing {
            st.beat_phase = if chunk_b1 >= eff_end {
                eff_start + (chunk_b1 - eff_end).rem_euclid(loop_span)
            } else {
                chunk_b1
            };
        }

        let master = &mut st.mixer_tracks[0];
        let mut master_peak = 0.0_f32;
        for i in 0..chunk {
            st.smoothed_gain += (st.master_gain - st.smoothed_gain) * 0.002;
            let eff_gain = st.smoothed_gain * master_auto_vol.unwrap_or(master.volume);
            let l = if master.mute {
                0.0
            } else {
                (master.buf_l[i] * eff_gain).clamp(-0.995, 0.995)
            };
            let r = if master.mute {
                0.0
            } else {
                (master.buf_r[i] * eff_gain).clamp(-0.995, 0.995)
            };

            block_peak_l = block_peak_l.max(l.abs());
            block_peak_r = block_peak_r.max(r.abs());
            master_peak = master_peak.max(l.abs().max(r.abs()));

            out_l[offset + i] = l;
            out_r[offset + i] = r;

            if ((offset + i) & 1) == 0 {
                let _ = scope_prod.push((l + r) * 0.5);
            }
        }
        master.env_peak = (master.env_peak * 0.86).max(master_peak);
        TelemetryAtomics::store_f32(&atomics.mixer_peaks_bits[0], master.env_peak);

        offset += chunk;
    }

    st.arrangement = arr_opt;
    st.mod_wires = wires_opt;

    *env_peak_l = (*env_peak_l * 0.88).max(block_peak_l);
    *env_peak_r = (*env_peak_r * 0.88).max(block_peak_r);

    let prev_in_l = TelemetryAtomics::load_f32(&atomics.input_peak_l_bits);
    let prev_in_r = TelemetryAtomics::load_f32(&atomics.input_peak_r_bits);
    TelemetryAtomics::store_f32(&atomics.input_peak_l_bits, (prev_in_l * 0.84).max(in_pk_l));
    TelemetryAtomics::store_f32(&atomics.input_peak_r_bits, (prev_in_r * 0.84).max(in_pk_r));

    let elapsed_secs = cb_start.elapsed().as_secs_f32();
    let budget_secs = total_frames as f32 / sample_rate;
    let instant_cpu = ((elapsed_secs / budget_secs) * 100.0).clamp(0.0, 100.0);
    *smoothed_cpu = *smoothed_cpu * 0.9 + instant_cpu * 0.1;

    let latency_ms = (total_frames as f32 / sample_rate) * 1000.0;
    let step_now = if st.is_playing {
        ((st.beat_phase * 4.0).floor() as i32).rem_euclid(MAX_STEPS as i32)
    } else {
        -1
    };

    atomics.is_playing.store(st.is_playing, Ordering::Relaxed);
    atomics.is_recording.store(st.is_recording, Ordering::Relaxed);
    atomics.auto_gain_master.store(st.auto_gain_master, Ordering::Relaxed);
    TelemetryAtomics::store_f32(&atomics.count_in_beats_bits, st.count_in_beats_left as f32);
    atomics.song_mode.store(st.song_mode, Ordering::Relaxed);
    atomics.current_step.store(step_now, Ordering::Relaxed);
    atomics.buffer_size.store(total_frames as u32, Ordering::Relaxed);
    TelemetryAtomics::store_f32(&atomics.latency_ms_bits, latency_ms);
    TelemetryAtomics::store_f32(&atomics.cpu_load_bits, *smoothed_cpu);
    TelemetryAtomics::store_f32(&atomics.peak_l_bits, *env_peak_l);
    TelemetryAtomics::store_f32(&atomics.peak_r_bits, *env_peak_r);
    TelemetryAtomics::store_f64(&atomics.playhead_beats_bits, st.beat_phase);
}