use std::ffi::c_void;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::decoder::DecodedAudio;

#[repr(C)]
struct AuraStretchHandle {
    _unused: [u8; 0],
}

unsafe extern "C" {
    fn aura_stretch_create() -> *mut AuraStretchHandle;
    fn aura_stretch_destroy(h: *mut AuraStretchHandle);
    fn aura_stretch_reset(h: *mut AuraStretchHandle);
    fn aura_stretch_seek(
        h: *mut AuraStretchHandle,
        src_l: *const f32,
        src_r: *const f32,
        src_len: i32,
        src_pos: f64,
        time_ratio: f64,
        pitch_ratio: f64,
        src_sample_rate: f64,
        host_sample_rate: f64,
        preserve_formants: bool,
    );
    fn aura_stretch_render(
        h: *mut AuraStretchHandle,
        src_l: *const f32,
        src_r: *const f32,
        src_len: i32,
        src_sample_rate: f64,
        host_sample_rate: f64,
        time_ratio: f64,
        pitch_ratio: f64,
        preserve_formants: bool,
        loop_playback: bool,
        loop_start: i32,
        loop_end: i32,
        ping_pong: bool,
        out_l: *mut f32,
        out_r: *mut f32,
        out_frames: i32,
    ) -> i32;
    fn aura_stretch_current_src_pos(h: *const AuraStretchHandle) -> f64;
}

pub struct AuraStretchStream {
    raw: *mut AuraStretchHandle,
}

unsafe impl Send for AuraStretchStream {}

impl AuraStretchStream {
    pub fn new() -> Self {
        let raw = unsafe { aura_stretch_create() };
        Self { raw }
    }

    pub fn reset(&mut self) {
        if !self.raw.is_null() {
            unsafe { aura_stretch_reset(self.raw) };
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn seek(
        &mut self,
        src_l: &[f32],
        src_r: &[f32],
        src_pos: f64,
        time_ratio: f64,
        pitch_ratio: f64,
        src_sr: f64,
        host_sr: f64,
        preserve_formants: bool,
    ) {
        if self.raw.is_null() {
            return;
        }
        let len = src_l.len().min(src_r.len()) as i32;
        unsafe {
            aura_stretch_seek(
                self.raw,
                src_l.as_ptr(),
                src_r.as_ptr(),
                len,
                src_pos,
                time_ratio,
                pitch_ratio,
                src_sr,
                host_sr,
                preserve_formants,
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &mut self,
        src_l: &[f32],
        src_r: &[f32],
        src_sr: f64,
        host_sr: f64,
        time_ratio: f64,
        pitch_ratio: f64,
        preserve_formants: bool,
        loop_playback: bool,
        loop_start: i32,
        loop_end: i32,
        ping_pong: bool,
        out_l: &mut [f32],
        out_r: &mut [f32],
    ) -> usize {
        if self.raw.is_null() {
            out_l.fill(0.0);
            out_r.fill(0.0);
            return 0;
        }
        let src_len = src_l.len().min(src_r.len()) as i32;
        let frames = out_l.len().min(out_r.len()) as i32;
        let res = unsafe {
            aura_stretch_render(
                self.raw,
                src_l.as_ptr(),
                src_r.as_ptr(),
                src_len,
                src_sr,
                host_sr,
                time_ratio,
                pitch_ratio,
                preserve_formants,
                loop_playback,
                loop_start,
                loop_end,
                ping_pong,
                out_l.as_mut_ptr(),
                out_r.as_mut_ptr(),
                frames,
            )
        };
        res.max(0) as usize
    }

    pub fn current_src_pos(&self) -> f64 {
        if self.raw.is_null() {
            0.0
        } else {
            unsafe { aura_stretch_current_src_pos(self.raw) }
        }
    }
}

impl Drop for AuraStretchStream {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            let ptr = self.raw as *mut c_void;
            let _ = ptr;
            unsafe { aura_stretch_destroy(self.raw) };
            self.raw = std::ptr::null_mut();
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum TimeStretchMode {
    #[default]
    Resample,
    Stretch,
    StretchPro,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum DeclickMode {
    None,
    #[default]
    OutOnly,
    Transient,
    Crossfade,
    Smooth,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct PrecomputedFxConfig {
    pub remove_dc: bool,
    pub normalize: bool,
    pub reverse: bool,
    pub reverse_polarity: bool,
    pub fade_stereo: bool,
    pub swap_stereo: bool,
    pub smp_start: f32,
    pub smp_length: f32,
    pub fade_in: f32,
    pub fade_out: f32,
    pub crossfade: f32,
    pub trim_threshold: f32,
}

impl Default for PrecomputedFxConfig {
    fn default() -> Self {
        Self {
            remove_dc: false,
            normalize: false,
            reverse: false,
            reverse_polarity: false,
            fade_stereo: false,
            swap_stereo: false,
            smp_start: 0.0,
            smp_length: 1.0,
            fade_in: 0.0,
            fade_out: 0.0,
            crossfade: 0.0,
            trim_threshold: 0.0,
        }
    }
}

impl PrecomputedFxConfig {
    pub fn is_identity(&self) -> bool {
        !self.remove_dc
            && !self.normalize
            && !self.reverse
            && !self.reverse_polarity
            && !self.fade_stereo
            && !self.swap_stereo
            && self.smp_start <= 0.0005
            && self.smp_length >= 0.9995
            && self.fade_in <= 0.0005
            && self.fade_out <= 0.0005
            && self.crossfade <= 0.0005
            && self.trim_threshold <= 0.0005
    }

    pub fn hash_key(&self, declick: DeclickMode) -> u64 {
        let mut h = 14695981039346656037u64;
        let mix_u32 = |h: &mut u64, v: u32| {
            *h ^= v as u64;
            *h = h.wrapping_mul(1099511628211u64);
        };
        let flags = (self.remove_dc as u32)
            | ((self.normalize as u32) << 1)
            | ((self.reverse as u32) << 2)
            | ((self.reverse_polarity as u32) << 3)
            | ((self.fade_stereo as u32) << 4)
            | ((self.swap_stereo as u32) << 5)
            | ((declick as u32) << 6);
        mix_u32(&mut h, flags);
        mix_u32(&mut h, self.smp_start.to_bits());
        mix_u32(&mut h, self.smp_length.to_bits());
        mix_u32(&mut h, self.fade_in.to_bits());
        mix_u32(&mut h, self.fade_out.to_bits());
        mix_u32(&mut h, self.crossfade.to_bits());
        mix_u32(&mut h, self.trim_threshold.to_bits());
        h
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct SampleSettingsDto {
    pub enabled: bool,
    pub pan: f32,
    pub vol: f32,
    pub pitch_cents: f32,
    pub pitch_range_semitones: u8,
    pub keep_on_disk: bool,
    pub load_regions: bool,
    pub load_slice_markers: bool,
    pub declick_mode: DeclickMode,
    pub start_offset: f32,
    pub playback_start: f32,
    pub playback_end: f32,
    pub use_loop_points: bool,
    pub ping_pong_loop: bool,
    pub stretch_mode: TimeStretchMode,
    pub stretch_pitch_cents: f32,
    pub time_mul: f32,
    pub time_beats: f64,
    pub source_bpm: f32,
    pub precomputed: PrecomputedFxConfig,
    pub ins: InstrumentTabSettings,
    pub misc: MiscTabSettings,
}

impl Default for SampleSettingsDto {
    fn default() -> Self {
        Self {
            enabled: true,
            pan: 0.0,
            vol: 1.0,
            pitch_cents: 0.0,
            pitch_range_semitones: 2,
            keep_on_disk: false,
            load_regions: true,
            load_slice_markers: false,
            declick_mode: DeclickMode::OutOnly,
            start_offset: 0.0,
            playback_start: 0.0,
            playback_end: 1.0,
            use_loop_points: false,
            ping_pong_loop: false,
            stretch_mode: TimeStretchMode::Resample,
            stretch_pitch_cents: 0.0,
            time_mul: 1.0,
            time_beats: 0.0,
            source_bpm: 0.0,
            precomputed: PrecomputedFxConfig::default(),
            ins: InstrumentTabSettings::default(),
            misc: MiscTabSettings::default(),
        }
    }
}

fn compute_peaks_512(left: &[f32], right: &[f32]) -> (Vec<f32>, Vec<f32>, Vec<f32>) {
    const BINS: usize = 512;
    let total = left.len().min(right.len());
    if total == 0 {
        return (vec![0.0; BINS], vec![0.0; BINS], vec![0.0; BINS]);
    }
    let mut peaks_min = Vec::with_capacity(BINS);
    let mut peaks_max = Vec::with_capacity(BINS);
    let mut peaks_rms = Vec::with_capacity(BINS);
    for b in 0..BINS {
        let s = (b * total) / BINS;
        let e = (((b + 1) * total) / BINS).max(s + 1).min(total);
        let mut lo = 0.0_f32;
        let mut hi = 0.0_f32;
        let mut sum_sq = 0.0_f32;
        for i in s..e {
            let m = (left[i] + right[i]) * 0.5;
            if m < lo {
                lo = m;
            }
            if m > hi {
                hi = m;
            }
            sum_sq += m * m;
        }
        let rms = (sum_sq / (e - s) as f32).sqrt();
        peaks_min.push(lo);
        peaks_max.push(hi);
        peaks_rms.push(rms);
    }
    (peaks_min, peaks_max, peaks_rms)
}

pub fn apply_precomputed_fx(
    raw: &Arc<DecodedAudio>,
    fx: &PrecomputedFxConfig,
    declick: DeclickMode,
) -> Arc<DecodedAudio> {
    if fx.is_identity() && declick == DeclickMode::None {
        return Arc::clone(raw);
    }
    let total = raw.left.len().min(raw.right.len());
    if total == 0 {
        return Arc::clone(raw);
    }

    let s_norm = fx.smp_start.clamp(0.0, 0.99);
    let l_norm = fx.smp_length.clamp(0.01, 1.0);
    let mut start_idx = ((s_norm as f64) * total as f64).floor() as usize;
    let mut end_idx = (((s_norm + l_norm).min(1.0) as f64) * total as f64).ceil() as usize;
    if end_idx <= start_idx {
        end_idx = (start_idx + 1).min(total);
        start_idx = end_idx.saturating_sub(1);
    }

    if fx.trim_threshold > 0.001 {
        let thr = fx.trim_threshold.clamp(0.0, 1.0) * 0.05;
        let mut t_start = start_idx;
        let mut t_end = end_idx;
        while t_start + 64 < t_end
            && raw.left[t_start].abs().max(raw.right[t_start].abs()) < thr
        {
            t_start += 1;
        }
        while t_end > t_start + 64
            && raw.left[t_end - 1].abs().max(raw.right[t_end - 1].abs()) < thr
        {
            t_end -= 1;
        }
        start_idx = t_start;
        end_idx = t_end;
    }

    let mut left = raw.left[start_idx..end_idx].to_vec();
    let mut right = raw.right[start_idx..end_idx].to_vec();
    let n = left.len();

    if fx.remove_dc && n > 0 {
        let mean_l = (left.iter().map(|&x| x as f64).sum::<f64>() / n as f64) as f32;
        let mean_r = (right.iter().map(|&x| x as f64).sum::<f64>() / n as f64) as f32;
        for i in 0..n {
            left[i] -= mean_l;
            right[i] -= mean_r;
        }
    }

    if fx.reverse {
        left.reverse();
        right.reverse();
    }

    if fx.reverse_polarity {
        for i in 0..n {
            left[i] = -left[i];
            right[i] = -right[i];
        }
    }

    if fx.swap_stereo {
        std::mem::swap(&mut left, &mut right);
    }

    if fx.fade_stereo && n > 1 {
        for i in 0..n {
            let t = i as f32 / (n - 1) as f32;
            let mono = (left[i] + right[i]) * 0.5;
            left[i] = left[i] * (1.0 - t) + mono * t;
            right[i] = right[i] * t + mono * (1.0 - t);
        }
    }

    if fx.crossfade > 0.001 && n > 16 {
        let cf = ((fx.crossfade.clamp(0.0, 1.0) * 0.25) * n as f32) as usize;
        if cf > 4 && cf * 2 < n {
            for i in 0..cf {
                let t = i as f32 / cf as f32;
                let tail_i = n - cf + i;
                let mix_l = left[i] * t + left[tail_i] * (1.0 - t);
                let mix_r = right[i] * t + right[tail_i] * (1.0 - t);
                left[i] = mix_l;
                right[i] = mix_r;
                left[tail_i] = mix_l;
                right[tail_i] = mix_r;
            }
        }
    }

    if fx.fade_in > 0.001 && n > 4 {
        let fi = (((fx.fade_in.clamp(0.0, 1.0) * 0.5) * n as f32) as usize).clamp(1, n);
        for i in 0..fi {
            let t = i as f32 / fi as f32;
            let g = 0.5 - 0.5 * (t * std::f32::consts::PI).cos();
            left[i] *= g;
            right[i] *= g;
        }
    }

    if fx.fade_out > 0.001 && n > 4 {
        let fo = (((fx.fade_out.clamp(0.0, 1.0) * 0.5) * n as f32) as usize).clamp(1, n);
        for i in 0..fo {
            let t = i as f32 / fo as f32;
            let g = 0.5 + 0.5 * (t * std::f32::consts::PI).cos();
            let idx = n - fo + i;
            left[idx] *= g;
            right[idx] *= g;
        }
    }

    if fx.normalize && n > 0 {
        let mut peak = 0.0_f32;
        for i in 0..n {
            peak = peak.max(left[i].abs().max(right[i].abs()));
        }
        if peak > 1e-5 {
            let gain = (0.98 / peak).min(32.0);
            for i in 0..n {
                left[i] *= gain;
                right[i] *= gain;
            }
        }
    }

    let sr_f = raw.sample_rate.max(8000) as f32;
    let (in_ms, out_ms) = match declick {
        DeclickMode::None => (0.0_f32, 0.0_f32),
        DeclickMode::OutOnly => (0.0, 3.5),
        DeclickMode::Transient => (1.5, 4.0),
        DeclickMode::Crossfade => (10.0, 10.0),
        DeclickMode::Smooth => (18.0, 18.0),
    };
    let in_smp = ((in_ms * 0.001 * sr_f) as usize).min(n / 2);
    let out_smp = ((out_ms * 0.001 * sr_f) as usize).min(n / 2);
    if in_smp > 1 {
        for i in 0..in_smp {
            let g = i as f32 / in_smp as f32;
            left[i] *= g;
            right[i] *= g;
        }
    }
    if out_smp > 1 {
        for i in 0..out_smp {
            let g = 1.0 - (i as f32 / out_smp as f32);
            let idx = n - out_smp + i;
            left[idx] *= g;
            right[idx] *= g;
        }
    }

    let (peaks_min, peaks_max, peaks_rms) = compute_peaks_512(&left, &right);
    let duration_secs = n as f64 / raw.sample_rate.max(1) as f64;

    Arc::new(DecodedAudio {
        path: raw.path.clone(),
        name: raw.name.clone(),
        sample_rate: raw.sample_rate,
        duration_secs,
        left,
        right,
        peaks_min,
        peaks_max,
        peaks_rms,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum LfoShape {
    #[default]
    Sine,
    Triangle,
    Square,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum FilterKind {
    Off,
    #[default]
    FastLp,
    Lp12,
    Hp12,
    Bp,
    Notch,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct EnvelopeConfig {
    pub enabled: bool,
    pub tempo_sync: bool,
    pub delay: f32,
    pub attack: f32,
    pub hold: f32,
    pub decay: f32,
    pub sustain: f32,
    pub release: f32,
    pub att_tension: f32,
    pub dec_tension: f32,
    pub amount: f32,
}

impl Default for EnvelopeConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            tempo_sync: false,
            delay: 0.0,
            attack: 0.02,
            hold: 0.08,
            decay: 0.35,
            sustain: 0.65,
            release: 0.25,
            att_tension: 0.0,
            dec_tension: 0.0,
            amount: 1.0,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct LfoConfig {
    pub shape: LfoShape,
    pub tempo_sync: bool,
    pub global: bool,
    pub delay: f32,
    pub attack: f32,
    pub amount: f32,
    pub speed: f32,
}

impl Default for LfoConfig {
    fn default() -> Self {
        Self {
            shape: LfoShape::Sine,
            tempo_sync: false,
            global: false,
            delay: 0.0,
            attack: 0.0,
            amount: 0.0,
            speed: 0.35,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct ModEnvelopeSet {
    pub env: EnvelopeConfig,
    pub lfo: LfoConfig,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct InstrumentTabSettings {
    pub pan_env: ModEnvelopeSet,
    pub vol_env: ModEnvelopeSet,
    pub mod_x_env: ModEnvelopeSet,
    pub mod_y_env: ModEnvelopeSet,
    pub pitch_env: ModEnvelopeSet,
    pub filter_type: FilterKind,
    pub mod_x: f32,
    pub mod_y: f32,
    pub root_note: u8,
    pub enable_main_pitch: bool,
    pub add_to_key: bool,
    pub fine_tune_cents: f32,
}

impl Default for InstrumentTabSettings {
    fn default() -> Self {
        let mut vol_env = ModEnvelopeSet::default();
        vol_env.env.amount = 1.0;
        let mut pan_env = ModEnvelopeSet::default();
        pan_env.env.amount = 0.5;
        let mut mod_x_env = ModEnvelopeSet::default();
        mod_x_env.env.amount = 0.5;
        let mut mod_y_env = ModEnvelopeSet::default();
        mod_y_env.env.amount = 0.5;
        let mut pitch_env = ModEnvelopeSet::default();
        pitch_env.env.amount = 0.5;
        Self {
            pan_env,
            vol_env,
            mod_x_env,
            mod_y_env,
            pitch_env,
            filter_type: FilterKind::FastLp,
            mod_x: 1.0,
            mod_y: 0.0,
            root_note: 60,
            enable_main_pitch: true,
            add_to_key: false,
            fine_tune_cents: 0.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum ArpMode {
    #[default]
    Off,
    Up,
    Down,
    UpDown,
    Random,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub enum ArpChord {
    #[default]
    Auto,
    Major,
    Minor,
    Maj7,
    Min7,
    Sus2,
    Sus4,
    Oct,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct ArpConfig {
    pub mode: ArpMode,
    pub time: f32,
    pub gate: f32,
    pub range: u8,
    pub repeat: u8,
    pub slide: bool,
    pub chord: ArpChord,
}

impl Default for ArpConfig {
    fn default() -> Self {
        Self {
            mode: ArpMode::Off,
            time: 0.35,
            gate: 0.65,
            range: 1,
            repeat: 1,
            slide: false,
            chord: ArpChord::Auto,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct EchoFatConfig {
    pub feed: f32,
    pub pan: f32,
    pub mod_x: f32,
    pub mod_y: f32,
    pub pitch: f32,
    pub time: f32,
    pub echoes: u8,
    pub ping_pong: bool,
    pub fat_mode: bool,
}

impl Default for EchoFatConfig {
    fn default() -> Self {
        Self {
            feed: 0.0,
            pan: 0.0,
            mod_x: 0.75,
            mod_y: 0.0,
            pitch: 0.0,
            time: 0.4,
            echoes: 4,
            ping_pong: false,
            fat_mode: false,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct MiscTabSettings {
    pub level_pan: f32,
    pub level_vol: f32,
    pub level_mod_x: f32,
    pub level_mod_y: f32,
    pub poly_max: u8,
    pub poly_slide: f32,
    pub poly_porta: bool,
    pub poly_mono: bool,
    pub poly_full_porta: bool,
    pub time_gate: f32,
    pub time_shift: f32,
    pub time_swing: f32,
    pub track_pan: f32,
    pub track_mod_x: f32,
    pub track_mod_y: f32,
    pub track_mid: u8,
    pub cut_group: u8,
    pub cut_by: u8,
    pub arp: ArpConfig,
    pub echo: EchoFatConfig,
}

impl Default for MiscTabSettings {
    fn default() -> Self {
        Self {
            level_pan: 0.0,
            level_vol: 1.0,
            level_mod_x: 0.0,
            level_mod_y: 0.0,
            poly_max: 0,
            poly_slide: 0.0,
            poly_porta: false,
            poly_mono: false,
            poly_full_porta: false,
            time_gate: 1.0,
            time_shift: 0.0,
            time_swing: 0.0,
            track_pan: 0.0,
            track_mod_x: 0.0,
            track_mod_y: 0.0,
            track_mid: 60,
            cut_group: 0,
            cut_by: 0,
            arp: ArpConfig::default(),
            echo: EchoFatConfig::default(),
        }
    }
}