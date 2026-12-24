#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::f32::consts::{PI, SQRT_2, TAU};

pub const MAX_SHAPER_POINTS: usize = 16;
pub const MAX_MOD_WIRES: usize = 16;
pub const SC_BANDS: usize = 6;
pub const SC_BAND_FREQS: [f32; SC_BANDS] = [48.0, 88.0, 160.0, 310.0, 850.0, 2600.0];

fn default_half() -> f32 {
    0.5
}

#[inline]
pub fn pan_gains(pan: f32) -> (f32, f32) {
    let p = pan.clamp(-1.0, 1.0);
    let angle = (p + 1.0) * (PI * 0.25);
    (angle.cos() * SQRT_2, angle.sin() * SQRT_2)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SidechainMode {
    AutoFreqCarve,
    SpectralBands,
    BroadPump,
}

impl Default for SidechainMode {
    fn default() -> Self {
        Self::AutoFreqCarve
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct SidechainDuckConfig {
    pub enabled: bool,
    pub source_mixer: usize,
    pub mode: SidechainMode,
    pub depth: f32,          // 0.0 .. 1.0
    pub aggressiveness: f32, // 0.0 .. 1.0
    pub threshold_db: f32,   // -48.0 .. 0.0
    pub attack_ms: f32,      // 0.2 .. 40.0
    pub hold_ms: f32,        // 0.0 .. 120.0
    pub release_ms: f32,     // 15.0 .. 500.0
    pub min_hz: f32,         // 25.0 .. 200.0
    pub max_hz: f32,         // 120.0 .. 12000.0
    pub q: f32,              // 0.5 .. 4.0
    pub mid_only: f32,       // 0.0 .. 1.0
    pub broad_mix: f32,      // 0.0 .. 1.0
}

impl Default for SidechainDuckConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            source_mixer: 1,
            mode: SidechainMode::AutoFreqCarve,
            depth: 0.45,
            aggressiveness: 0.45,
            threshold_db: -28.0,
            attack_ms: 0.6,
            hold_ms: 24.0,
            release_ms: 115.0,
            min_hz: 30.0,
            max_hz: 380.0,
            q: 1.15,
            mid_only: 0.35,
            broad_mix: 0.15,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TremoloShape {
    Sine,
    Triangle,
    Square,
    Shaper1,
    Shaper2,
}

impl Default for TremoloShape {
    fn default() -> Self {
        Self::Sine
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct TremoloConfig {
    pub enabled: bool,
    pub sync_bpm: bool,
    pub sync_beats: f32,
    pub rate_hz: f32,
    pub depth: f32,        // 0.0 .. 1.0 (громкость тремоло)
    pub pan_depth: f32,    // 0.0 .. 1.0 (панорамирование влево-вправо)
    pub stereo_phase: f32, // 0.0 .. 0.5 (0° .. 180° пинг-понг сдвиг фаз L vs R)
    pub smooth: f32,       // 0.0 .. 1.0
    pub shape: TremoloShape,
}

impl Default for TremoloConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            sync_bpm: true,
            sync_beats: 0.5,
            rate_hz: 6.0,
            depth: 0.65,
            pan_depth: 0.40,
            stereo_phase: 0.0,
            smooth: 0.15,
            shape: TremoloShape::Sine,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(default)]
pub struct MasterPolishConfig {
    pub enabled: bool,
    pub input_gain_db: f32, // -12.0 .. +12.0 dB
    pub air_amount: f32,    // 0.0 .. 1.0 (верхний воздух 9.5 кГц+)
    pub soft_clip: f32,     // 0.0 .. 1.0 (аналоговое округление пиков как Soft Clipper)
    pub limiter_enabled: bool,
    pub ceiling_db: f32,    // -6.0 .. -0.05 dBFS
}

impl Default for MasterPolishConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            input_gain_db: 0.0,
            air_amount: 0.0,
            soft_clip: 0.0,
            limiter_enabled: true,
            ceiling_db: -0.1,
        }
    }
}

#[derive(Clone, Copy)]
pub struct MasterPolishDsp {
    air_lp_l: f32,
    air_lp_r: f32,
    lim_gr: f32,
}

impl MasterPolishDsp {
    pub const fn new() -> Self {
        Self {
            air_lp_l: 0.0,
            air_lp_r: 0.0,
            lim_gr: 1.0,
        }
    }

    pub fn process_block(
        &mut self,
        cfg: &MasterPolishConfig,
        buf_l: &mut [f32],
        buf_r: &mut [f32],
        sample_rate: f32,
    ) {
        if !cfg.enabled {
            self.lim_gr = 1.0;
            return;
        }
        let frames = buf_l.len().min(buf_r.len());
        if frames == 0 {
            return;
        }

        let sr = sample_rate.max(8000.0);
        let in_gain = 10.0_f32.powf(cfg.input_gain_db.clamp(-12.0, 12.0) / 20.0);
        let air_gain = cfg.air_amount.clamp(0.0, 1.0) * 0.50;
        let air_c = 1.0 - (-TAU * 9500.0 / sr).exp();

        let sc = cfg.soft_clip.clamp(0.0, 1.0);
        let thresh = 0.96 - sc * 0.34;
        let head = (1.0 - thresh).max(0.05);

        let ceiling = 10.0_f32.powf(cfg.ceiling_db.clamp(-6.0, -0.05) / 20.0);
        let att_c = 1.0 - (-1.0 / (0.00015 * sr)).exp();
        let rel_c = 1.0 - (-1.0 / (0.075 * sr)).exp();

        if !self.air_lp_l.is_finite() {
            self.air_lp_l = 0.0;
        }
        if !self.air_lp_r.is_finite() {
            self.air_lp_r = 0.0;
        }
        if !self.lim_gr.is_finite() {
            self.lim_gr = 1.0;
        }

        for i in 0..frames {
            let mut l = if buf_l[i].is_finite() {
                buf_l[i] * in_gain
            } else {
                0.0
            };
            let mut r = if buf_r[i].is_finite() {
                buf_r[i] * in_gain
            } else {
                0.0
            };

            if air_gain > 0.001 {
                self.air_lp_l += (l - self.air_lp_l) * air_c;
                self.air_lp_r += (r - self.air_lp_r) * air_c;
                l += (l - self.air_lp_l) * air_gain;
                r += (r - self.air_lp_r) * air_gain;
            }

            if sc > 0.005 {
                if l.abs() > thresh {
                    let over = (l.abs() - thresh) / head;
                    l = l.signum() * (thresh + head * over.tanh());
                }
                if r.abs() > thresh {
                    let over = (r.abs() - thresh) / head;
                    r = r.signum() * (thresh + head * over.tanh());
                }
            }

            if cfg.limiter_enabled {
                let peak = l.abs().max(r.abs());
                let target_gr = if peak > ceiling { ceiling / peak } else { 1.0 };
                let c = if target_gr < self.lim_gr { att_c } else { rel_c };
                self.lim_gr += (target_gr - self.lim_gr) * c;
                l *= self.lim_gr;
                r *= self.lim_gr;
            }

            buf_l[i] = l;
            buf_r[i] = r;
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ShaperPoint {
    pub x: f32,
    pub y: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShaperConfig {
    pub sync_bpm: bool,
    pub sync_beats: f32,
    pub rate_hz: f32,
    pub phase_offset: f32,
    pub smooth: f32,
    pub points: Vec<ShaperPoint>,
}

impl ShaperConfig {
    pub fn preset_pump() -> Self {
        Self {
            sync_bpm: true,
            sync_beats: 1.0,
            rate_hz: 2.0,
            phase_offset: 0.0,
            smooth: 0.08,
            points: vec![
                ShaperPoint { x: 0.0, y: 0.0 },
                ShaperPoint { x: 0.12, y: 0.08 },
                ShaperPoint { x: 0.45, y: 0.72 },
                ShaperPoint { x: 0.85, y: 1.0 },
                ShaperPoint { x: 1.0, y: 1.0 },
            ],
        }
    }

    pub fn preset_sine() -> Self {
        Self {
            sync_bpm: true,
            sync_beats: 4.0,
            rate_hz: 1.0,
            phase_offset: 0.0,
            smooth: 0.05,
            points: vec![
                ShaperPoint { x: 0.0, y: 0.5 },
                ShaperPoint { x: 0.25, y: 1.0 },
                ShaperPoint { x: 0.5, y: 0.5 },
                ShaperPoint { x: 0.75, y: 0.0 },
                ShaperPoint { x: 1.0, y: 0.5 },
            ],
        }
    }
}

#[derive(Clone, Copy)]
pub struct RtShaper {
    pub sync_bpm: bool,
    pub sync_beats: f32,
    pub rate_hz: f32,
    pub phase_offset: f32,
    pub smooth: f32,
    pub points: [ShaperPoint; MAX_SHAPER_POINTS],
    pub count: usize,
    free_phase: f32,
    smoothed_val: f32,
}

impl RtShaper {
    pub fn from_config(cfg: &ShaperConfig) -> Self {
        let mut s = Self {
            sync_bpm: true,
            sync_beats: 1.0,
            rate_hz: 2.0,
            phase_offset: 0.0,
            smooth: 0.08,
            points: [ShaperPoint { x: 0.0, y: 0.5 }; MAX_SHAPER_POINTS],
            count: 0,
            free_phase: 0.0,
            smoothed_val: 0.5,
        };
        s.update_preserving_state(cfg);
        s.smoothed_val = s.eval_at(0.0);
        s
    }

    pub fn update_preserving_state(&mut self, cfg: &ShaperConfig) {
        self.sync_bpm = cfg.sync_bpm;
        self.sync_beats = cfg.sync_beats.max(0.03125);
        self.rate_hz = cfg.rate_hz.clamp(0.05, 40.0);
        self.phase_offset = cfg.phase_offset;
        self.smooth = cfg.smooth.clamp(0.0, 0.99);
        let count = cfg.points.len().min(MAX_SHAPER_POINTS);
        for (i, p) in cfg.points.iter().take(count).enumerate() {
            self.points[i] = ShaperPoint {
                x: p.x.clamp(0.0, 1.0),
                y: p.y.clamp(0.0, 1.0),
            };
        }
        self.count = count;
    }

    #[inline]
    pub fn eval_at(&self, phase: f32) -> f32 {
        if self.count == 0 {
            return 0.5;
        }
        if self.count == 1 {
            return self.points[0].y;
        }
        let p = (phase + self.phase_offset).rem_euclid(1.0);
        if p <= self.points[0].x {
            return self.points[0].y;
        }
        for i in 0..(self.count - 1) {
            let a = self.points[i];
            let b = self.points[i + 1];
            if p <= b.x {
                let span = (b.x - a.x).max(1e-5);
                let t = (p - a.x) / span;
                return a.y + (b.y - a.y) * t;
            }
        }
        self.points[self.count - 1].y
    }

    #[inline]
    pub fn step_block(&mut self, beat_phase: f64, frames: usize, sample_rate: f32) -> (f32, f32) {
        let phase = if self.sync_bpm {
            ((beat_phase / self.sync_beats as f64).fract() as f32).rem_euclid(1.0)
        } else {
            self.free_phase =
                (self.free_phase + (self.rate_hz * frames as f32) / sample_rate.max(1.0)) % 1.0;
            self.free_phase
        };

        let raw = self.eval_at(phase);
        let dt = frames as f32 / sample_rate.max(1.0);
        let tau = (self.smooth * 0.045).max(0.0005);
        let coeff = 1.0 - (-dt / tau).exp();
        self.smoothed_val += (raw - self.smoothed_val) * coeff;
        (self.smoothed_val, phase)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModSourceKind {
    Shaper1,
    Shaper2,
    PeakFollower,
    MidiTrigger,
    Macro1,
    Macro2,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum ModTargetKind {
    StripVolume,
    StripPan,
    FilterCutoff,
    FilterReso,
    StereoWidth,
    Drive,
    SendAmount { send_index: usize },
    PluginParam {
        instance_id: u64,
        param_id: u32,
        param_name: String,
        #[serde(default = "default_half")]
        base_value: f32,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModWireDto {
    pub id: u64,
    pub mixer_id: usize,
    pub source: ModSourceKind,
    pub target: ModTargetKind,
    pub amount: f32,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ChannelStripConfig {
    pub filter_enabled: bool,
    pub filter_is_hp: bool,
    pub filter_cutoff: f32,
    pub filter_reso: f32,
    pub mono_bass: bool,
    pub mono_bass_hz: f32,
    pub stereo_width: f32,
    pub drive: f32,
    pub peak_source_mixer: usize,
    pub peak_attack_ms: f32,
    pub peak_release_ms: f32,
    pub midi_trigger_channel: usize,
    pub midi_release_ms: f32,
    pub macro1: f32,
    pub macro2: f32,
    pub sidechain: SidechainDuckConfig,
    pub tremolo: TremoloConfig,
    pub master_polish: MasterPolishConfig,
    pub shaper1: ShaperConfig,
    pub shaper2: ShaperConfig,
}

impl Default for ChannelStripConfig {
    fn default() -> Self {
        Self {
            filter_enabled: false,
            filter_is_hp: false,
            filter_cutoff: 18000.0,
            filter_reso: 0.15,
            mono_bass: false,
            mono_bass_hz: 120.0,
            stereo_width: 1.0,
            drive: 0.0,
            peak_source_mixer: 1,
            peak_attack_ms: 4.0,
            peak_release_ms: 140.0,
            midi_trigger_channel: 0,
            midi_release_ms: 160.0,
            macro1: 0.0,
            macro2: 0.0,
            sidechain: SidechainDuckConfig::default(),
            tremolo: TremoloConfig::default(),
            master_polish: MasterPolishConfig::default(),
            shaper1: ShaperConfig::preset_pump(),
            shaper2: ShaperConfig::preset_sine(),
        }
    }
}

#[derive(Clone, Copy)]
pub struct TptSvfChannel {
    ic1eq: f32,
    ic2eq: f32,
}

impl TptSvfChannel {
    pub const fn new() -> Self {
        Self { ic1eq: 0.0, ic2eq: 0.0 }
    }

    #[inline]
    pub fn process(&mut self, x: f32, a1: f32, a2: f32, a3: f32, k: f32, is_hp: bool) -> f32 {
        let x = if x.is_finite() { x } else { 0.0 };
        let v3 = x - self.ic2eq;
        let v1 = a1 * self.ic1eq + a2 * v3;
        let v2 = self.ic2eq + a2 * self.ic1eq + a3 * v3;
        self.ic1eq = 2.0 * v1 - self.ic1eq;
        self.ic2eq = 2.0 * v2 - self.ic2eq;
        if !self.ic1eq.is_finite() || !self.ic2eq.is_finite() {
            self.ic1eq = 0.0;
            self.ic2eq = 0.0;
            return x;
        }
        if self.ic1eq.abs() < 1e-20 {
            self.ic1eq = 0.0;
        }
        if self.ic2eq.abs() < 1e-20 {
            self.ic2eq = 0.0;
        }
        if is_hp {
            x - k * v1 - v2
        } else {
            v2
        }
    }
}

#[derive(Clone, Copy)]
struct HoldEnvelope {
    env: f32,
    hold_left: u32,
}

impl HoldEnvelope {
    const fn new() -> Self {
        Self { env: 0.0, hold_left: 0 }
    }

    #[inline]
    fn step(&mut self, input_abs: f32, att_c: f32, rel_c: f32, hold_samples: u32) -> f32 {
        let input_abs = if input_abs.is_finite() { input_abs } else { 0.0 };
        if !self.env.is_finite() {
            self.env = 0.0;
        }
        if input_abs >= self.env {
            self.env = input_abs + (self.env - input_abs) * att_c;
            self.hold_left = hold_samples;
        } else if self.hold_left > 0 {
            self.hold_left -= 1;
        } else {
            self.env = input_abs + (self.env - input_abs) * rel_c;
            if self.env < 1e-7 {
                self.env = 0.0;
            }
        }
        self.env
    }
}

#[derive(Clone, Copy)]
struct DynamicSvfBell {
    ic1eq: f32,
    ic2eq: f32,
}

impl DynamicSvfBell {
    const fn new() -> Self {
        Self { ic1eq: 0.0, ic2eq: 0.0 }
    }

    #[inline]
    fn calc_coeffs(g: f32, q: f32, gain_db: f32) -> (f32, f32, f32, f32) {
        if gain_db.abs() < 0.02 {
            let k = 1.0 / q.max(0.35);
            let a1 = 1.0 / (1.0 + g * (g + k));
            return (a1, g * a1, g * g * a1, 0.0);
        }
        let a_lin = 10.0_f32.powf(gain_db.clamp(-36.0, 12.0) * 0.025);
        let k = 1.0 / (q.max(0.35) * a_lin.max(0.05));
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;
        let m1 = k * (a_lin * a_lin - 1.0);
        (a1, a2, a3, m1)
    }

    #[inline]
    fn process_coeffs(&mut self, x: f32, a1: f32, a2: f32, a3: f32, m1: f32) -> f32 {
        let x = if x.is_finite() { x } else { 0.0 };
        let v3 = x - self.ic2eq;
        let v1 = a1 * self.ic1eq + a2 * v3;
        let v2 = self.ic2eq + a2 * self.ic1eq + a3 * v3;
        self.ic1eq = 2.0 * v1 - self.ic1eq;
        self.ic2eq = 2.0 * v2 - self.ic2eq;
        if !self.ic1eq.is_finite() || !self.ic2eq.is_finite() {
            self.ic1eq = 0.0;
            self.ic2eq = 0.0;
            return x;
        }
        if self.ic1eq.abs() < 1e-20 {
            self.ic1eq = 0.0;
        }
        if self.ic2eq.abs() < 1e-20 {
            self.ic2eq = 0.0;
        }
        if m1 == 0.0 {
            x
        } else {
            x + m1 * v1
        }
    }

    #[inline]
    fn process_bp(&mut self, x: f32, a1: f32, a2: f32, a3: f32, k: f32) -> f32 {
        let x = if x.is_finite() { x } else { 0.0 };
        let v3 = x - self.ic2eq;
        let v1 = a1 * self.ic1eq + a2 * v3;
        let v2 = self.ic2eq + a2 * self.ic1eq + a3 * v3;
        self.ic1eq = 2.0 * v1 - self.ic1eq;
        self.ic2eq = 2.0 * v2 - self.ic2eq;
        if !self.ic1eq.is_finite() || !self.ic2eq.is_finite() {
            self.ic1eq = 0.0;
            self.ic2eq = 0.0;
            return 0.0;
        }
        if self.ic1eq.abs() < 1e-20 {
            self.ic1eq = 0.0;
        }
        if self.ic2eq.abs() < 1e-20 {
            self.ic2eq = 0.0;
        }
        k * v1
    }
}

#[derive(Clone, Copy)]
pub struct SidechainTelemetry {
    pub tracked_hz: f32,
    pub total_gr_db: f32,
    pub band_cuts_db: [f32; SC_BANDS],
}

#[derive(Clone, Copy)]
pub struct SidechainDuckerDsp {
    sc_bp: [DynamicSvfBell; SC_BANDS],
    sc_band_env: [HoldEnvelope; SC_BANDS],
    sc_full_env: HoldEnvelope,
    tracked_hz: f32,
    smoothed_gain_db: [f32; SC_BANDS],
    smoothed_broad_gain: f32,
    mid_bells: [DynamicSvfBell; SC_BANDS],
    side_bells: [DynamicSvfBell; SC_BANDS],
    auto_mid_bell: DynamicSvfBell,
    auto_side_bell: DynamicSvfBell,
    auto_click_mid: DynamicSvfBell,
    auto_click_side: DynamicSvfBell,
}

impl SidechainDuckerDsp {
    pub fn new() -> Self {
        Self {
            sc_bp: [DynamicSvfBell::new(); SC_BANDS],
            sc_band_env: [HoldEnvelope::new(); SC_BANDS],
            sc_full_env: HoldEnvelope::new(),
            tracked_hz: 62.0,
            smoothed_gain_db: [0.0; SC_BANDS],
            smoothed_broad_gain: 1.0,
            mid_bells: [DynamicSvfBell::new(); SC_BANDS],
            side_bells: [DynamicSvfBell::new(); SC_BANDS],
            auto_mid_bell: DynamicSvfBell::new(),
            auto_side_bell: DynamicSvfBell::new(),
            auto_click_mid: DynamicSvfBell::new(),
            auto_click_side: DynamicSvfBell::new(),
        }
    }

    pub fn process_block(
        &mut self,
        cfg: &SidechainDuckConfig,
        sc_l: &[f32],
        sc_r: &[f32],
        dst_l: &mut [f32],
        dst_r: &mut [f32],
        sample_rate: f32,
    ) -> SidechainTelemetry {
        #[inline]
        fn amp_to_db(x: f32) -> f32 {
            6.0205999 * x.max(1e-6).log2()
        }

        let frames = dst_l.len().min(sc_l.len()).min(sc_r.len()).min(dst_r.len());
        if !cfg.enabled || cfg.depth <= 0.001 || frames == 0 {
            self.tracked_hz = 62.0;
            self.smoothed_gain_db = [0.0; SC_BANDS];
            self.smoothed_broad_gain = 1.0;
            return SidechainTelemetry {
                tracked_hz: 62.0,
                total_gr_db: 0.0,
                band_cuts_db: [0.0; SC_BANDS],
            };
        }

        let sr = sample_rate.max(8000.0);
        let att_c = (-1.0 / (cfg.attack_ms.max(0.2) * 0.001 * sr)).exp();
        let rel_c = (-1.0 / (cfg.release_ms.max(10.0) * 0.001 * sr)).exp();
        let band_att_c = (-1.0 / (1.2_f32 * 0.001 * sr)).exp();
        let band_rel_c = (-1.0 / (cfg.release_ms.max(15.0) * 0.75 * 0.001 * sr)).exp();
        let hold_samples = (cfg.hold_ms.clamp(0.0, 200.0) * 0.001 * sr) as u32;
        let freq_slew = 1.0 - (-16.0 / (0.006 * sr)).exp();
        let smooth_param_c = 1.0 - (-16.0 / (0.0015 * sr)).exp();

        let mut bp_a1 = [0.0_f32; SC_BANDS];
        let mut bp_a2 = [0.0_f32; SC_BANDS];
        let mut bp_a3 = [0.0_f32; SC_BANDS];
        let bp_k = 1.0 / 1.35_f32;
        let mut bell_g = [0.0_f32; SC_BANDS];

        for b in 0..SC_BANDS {
            let g = (PI * SC_BAND_FREQS[b].clamp(20.0, sr * 0.45) / sr).tan();
            bell_g[b] = g;
            let a1 = 1.0 / (1.0 + g * (g + bp_k));
            bp_a1[b] = a1;
            bp_a2[b] = g * a1;
            bp_a3[b] = g * bp_a2[b];
        }

        let aggr = cfg.aggressiveness.clamp(0.0, 1.0);
        let depth = cfg.depth.clamp(0.0, 1.0);
        let thresh_db = cfg.threshold_db.clamp(-60.0, 0.0);
        let range_db = (24.0 - aggr * 14.0).max(6.0);
        let curve_exp = 1.25 - aggr * 0.70;
        let max_cut_db = 2.0 + depth * depth * 32.0 + depth * 6.0;
        let eff_q = (cfg.q * (1.25 - aggr * 0.45)).clamp(0.45, 4.5);
        let side_scale = 1.0 - cfg.mid_only.clamp(0.0, 1.0);
        let min_hz = cfg.min_hz.min(cfg.max_hz).max(25.0);
        let max_hz = cfg.max_hz.max(min_hz + 20.0).min(16000.0);
        let broad_amount = if cfg.mode == SidechainMode::BroadPump {
            1.0
        } else {
            cfg.broad_mix.clamp(0.0, 1.0) * depth
        };

        let mut last_full_cut_db = 0.0_f32;
        let mut c_auto_mid = (1.0, 0.0, 0.0, 0.0);
        let mut c_auto_side = (1.0, 0.0, 0.0, 0.0);
        let mut c_click_mid = (1.0, 0.0, 0.0, 0.0);
        let mut c_click_side = (1.0, 0.0, 0.0, 0.0);
        let mut c_band_mid = [(1.0, 0.0, 0.0, 0.0); SC_BANDS];
        let mut c_band_side = [(1.0, 0.0, 0.0, 0.0); SC_BANDS];
        let mut b_envs = [0.0_f32; SC_BANDS];

        for i in 0..frames {
            let sl = if sc_l[i].is_finite() { sc_l[i] } else { 0.0 };
            let sr_s = if sc_r[i].is_finite() { sc_r[i] } else { 0.0 };
            let sc_mono = (sl + sr_s) * 0.5;
            let full_env = self
                .sc_full_env
                .step(sc_mono.abs(), att_c, rel_c, hold_samples);

            for b in 0..SC_BANDS {
                let bp = self.sc_bp[b].process_bp(sc_mono, bp_a1[b], bp_a2[b], bp_a3[b], bp_k);
                b_envs[b] = self.sc_band_env[b].step(
                    bp.abs(),
                    band_att_c,
                    band_rel_c,
                    hold_samples,
                );
            }

            if (i & 15) == 0 {
                let mut w_sum = 0.0_f32;
                let mut log_f_sum = 0.0_f32;
                let mut band_over = [0.0_f32; SC_BANDS];

                for b in 0..SC_BANDS {
                    let freq = SC_BAND_FREQS[b];
                    let in_range = freq >= min_hz * 0.7 && freq <= max_hz * 1.35;
                    let b_db = amp_to_db(b_envs[b]) + 6.0;
                    let norm = ((b_db - thresh_db) / range_db).clamp(0.0, 1.0);
                    band_over[b] = if in_range { norm.powf(curve_exp) } else { 0.0 };

                    if b <= 3 && in_range && b_envs[b] > 1e-4 {
                        let w = b_envs[b] * b_envs[b];
                        w_sum += w;
                        log_f_sum += w * freq.ln();
                    }
                }

                if w_sum > 1e-8 {
                    let target_hz = (log_f_sum / w_sum)
                        .exp()
                        .clamp(min_hz, max_hz.min(800.0));
                    self.tracked_hz += (target_hz - self.tracked_hz) * freq_slew;
                }

                let full_db = amp_to_db(full_env);
                let full_norm = ((full_db - thresh_db) / range_db)
                    .clamp(0.0, 1.0)
                    .powf(curve_exp);

                match cfg.mode {
                    SidechainMode::AutoFreqCarve => {
                        let target_db = -(full_norm * max_cut_db);
                        self.smoothed_gain_db[0] +=
                            (target_db - self.smoothed_gain_db[0]) * smooth_param_c;
                        let click_db = -(band_over[5] * max_cut_db * 0.45);
                        self.smoothed_gain_db[5] +=
                            (click_db - self.smoothed_gain_db[5]) * smooth_param_c;
                        for b in 1..5 {
                            self.smoothed_gain_db[b] = 0.0;
                        }
                        let auto_g = (PI * self.tracked_hz.clamp(25.0, sr * 0.4) / sr).tan();
                        c_auto_mid =
                            DynamicSvfBell::calc_coeffs(auto_g, eff_q, self.smoothed_gain_db[0]);
                        c_auto_side = DynamicSvfBell::calc_coeffs(
                            auto_g,
                            eff_q,
                            self.smoothed_gain_db[0] * side_scale,
                        );
                        c_click_mid =
                            DynamicSvfBell::calc_coeffs(bell_g[5], 0.9, self.smoothed_gain_db[5]);
                        c_click_side = DynamicSvfBell::calc_coeffs(
                            bell_g[5],
                            0.9,
                            self.smoothed_gain_db[5] * side_scale,
                        );
                        last_full_cut_db = self.smoothed_gain_db[0];
                    }
                    SidechainMode::SpectralBands => {
                        let mut min_db = 0.0_f32;
                        for b in 0..SC_BANDS {
                            let target_db = -(band_over[b] * max_cut_db);
                            self.smoothed_gain_db[b] +=
                                (target_db - self.smoothed_gain_db[b]) * smooth_param_c;
                            c_band_mid[b] = DynamicSvfBell::calc_coeffs(
                                bell_g[b],
                                eff_q,
                                self.smoothed_gain_db[b],
                            );
                            c_band_side[b] = DynamicSvfBell::calc_coeffs(
                                bell_g[b],
                                eff_q,
                                self.smoothed_gain_db[b] * side_scale,
                            );
                            if self.smoothed_gain_db[b] < min_db {
                                min_db = self.smoothed_gain_db[b];
                            }
                        }
                        last_full_cut_db = min_db;
                    }
                    SidechainMode::BroadPump => {
                        let target_db = -(full_norm * max_cut_db);
                        self.smoothed_gain_db[0] +=
                            (target_db - self.smoothed_gain_db[0]) * smooth_param_c;
                        for b in 1..SC_BANDS {
                            self.smoothed_gain_db[b] = self.smoothed_gain_db[0];
                        }
                        last_full_cut_db = self.smoothed_gain_db[0];
                    }
                }

                let target_broad_gain = if broad_amount > 0.001 {
                    let db = -(full_norm * max_cut_db * broad_amount);
                    10.0_f32.powf(db.clamp(-48.0, 0.0) / 20.0)
                } else {
                    1.0
                };
                self.smoothed_broad_gain +=
                    (target_broad_gain - self.smoothed_broad_gain) * smooth_param_c;
            }

            let dl = if dst_l[i].is_finite() { dst_l[i] } else { 0.0 };
            let dr = if dst_r[i].is_finite() { dst_r[i] } else { 0.0 };
            let mid_in = (dl + dr) * 0.5;
            let side_in = (dl - dr) * 0.5;
            let mut mid_out = mid_in;
            let mut side_out = side_in;

            match cfg.mode {
                SidechainMode::AutoFreqCarve => {
                    mid_out = self.auto_mid_bell.process_coeffs(
                        mid_out,
                        c_auto_mid.0,
                        c_auto_mid.1,
                        c_auto_mid.2,
                        c_auto_mid.3,
                    );
                    side_out = self.auto_side_bell.process_coeffs(
                        side_out,
                        c_auto_side.0,
                        c_auto_side.1,
                        c_auto_side.2,
                        c_auto_side.3,
                    );
                    mid_out = self.auto_click_mid.process_coeffs(
                        mid_out,
                        c_click_mid.0,
                        c_click_mid.1,
                        c_click_mid.2,
                        c_click_mid.3,
                    );
                    side_out = self.auto_click_side.process_coeffs(
                        side_out,
                        c_click_side.0,
                        c_click_side.1,
                        c_click_side.2,
                        c_click_side.3,
                    );
                }
                SidechainMode::SpectralBands => {
                    for b in 0..SC_BANDS {
                        mid_out = self.mid_bells[b].process_coeffs(
                            mid_out,
                            c_band_mid[b].0,
                            c_band_mid[b].1,
                            c_band_mid[b].2,
                            c_band_mid[b].3,
                        );
                        side_out = self.side_bells[b].process_coeffs(
                            side_out,
                            c_band_side[b].0,
                            c_band_side[b].1,
                            c_band_side[b].2,
                            c_band_side[b].3,
                        );
                    }
                }
                SidechainMode::BroadPump => {}
            }

            let side_broad = 1.0 - (1.0 - self.smoothed_broad_gain) * side_scale;
            mid_out *= self.smoothed_broad_gain;
            side_out *= side_broad;

            dst_l[i] = mid_out + side_out;
            dst_r[i] = mid_out - side_out;
        }

        SidechainTelemetry {
            tracked_hz: self.tracked_hz,
            total_gr_db: last_full_cut_db,
            band_cuts_db: self.smoothed_gain_db,
        }
    }
}

#[inline]
fn eval_trem_shape(shape: TremoloShape, p: f32, s1: &RtShaper, s2: &RtShaper) -> f32 {
    match shape {
        TremoloShape::Sine => 0.5 - 0.5 * (p * TAU).cos(),
        TremoloShape::Triangle => 1.0 - (2.0 * p - 1.0).abs(),
        TremoloShape::Square => {
            if p < 0.5 {
                1.0
            } else {
                0.0
            }
        }
        TremoloShape::Shaper1 => s1.eval_at(p),
        TremoloShape::Shaper2 => s2.eval_at(p),
    }
}

#[derive(Clone, Copy)]
pub struct ChannelStripDsp {
    pub filter_l: TptSvfChannel,
    pub filter_r: TptSvfChannel,
    bass_lp_l1: TptSvfChannel,
    bass_lp_l2: TptSvfChannel,
    bass_lp_r1: TptSvfChannel,
    bass_lp_r2: TptSvfChannel,
    bass_hp_l1: TptSvfChannel,
    bass_hp_l2: TptSvfChannel,
    bass_hp_r1: TptSvfChannel,
    bass_hp_r2: TptSvfChannel,
    pub peak_env: f32,
    pub midi_env: f32,
    pub shaper1: RtShaper,
    pub shaper2: RtShaper,
    pub sc_ducker: SidechainDuckerDsp,
    pub master_polish: MasterPolishDsp,
    trem_phase: f32,
    trem_env_l: f32,
    trem_env_r: f32,
    prev_g_l: f32,
    prev_g_r: f32,
    prev_width: f32,
    prev_drive_gain: f32,
    cur_cutoff_hz: f32,
}

#[derive(Clone, Copy)]
pub struct RtStripParams {
    pub filter_enabled: bool,
    pub filter_is_hp: bool,
    pub filter_cutoff: f32,
    pub filter_reso: f32,
    pub mono_bass: bool,
    pub mono_bass_hz: f32,
    pub stereo_width: f32,
    pub drive: f32,
    pub peak_source_mixer: usize,
    pub peak_attack_ms: f32,
    pub peak_release_ms: f32,
    pub midi_trigger_channel: usize,
    pub midi_release_ms: f32,
    pub macro1: f32,
    pub macro2: f32,
    pub sidechain: SidechainDuckConfig,
    pub tremolo: TremoloConfig,
    pub master_polish: MasterPolishConfig,
}

impl From<&ChannelStripConfig> for RtStripParams {
    fn from(c: &ChannelStripConfig) -> Self {
        Self {
            filter_enabled: c.filter_enabled,
            filter_is_hp: c.filter_is_hp,
            filter_cutoff: c.filter_cutoff,
            filter_reso: c.filter_reso,
            mono_bass: c.mono_bass,
            mono_bass_hz: c.mono_bass_hz,
            stereo_width: c.stereo_width,
            drive: c.drive,
            peak_source_mixer: c.peak_source_mixer,
            peak_attack_ms: c.peak_attack_ms,
            peak_release_ms: c.peak_release_ms,
            midi_trigger_channel: c.midi_trigger_channel,
            midi_release_ms: c.midi_release_ms,
            macro1: c.macro1,
            macro2: c.macro2,
            sidechain: c.sidechain,
            tremolo: c.tremolo,
            master_polish: c.master_polish,
        }
    }
}

impl ChannelStripDsp {
    pub fn new(cfg: &ChannelStripConfig) -> Self {
        Self {
            filter_l: TptSvfChannel::new(),
            filter_r: TptSvfChannel::new(),
            bass_lp_l1: TptSvfChannel::new(),
            bass_lp_l2: TptSvfChannel::new(),
            bass_lp_r1: TptSvfChannel::new(),
            bass_lp_r2: TptSvfChannel::new(),
            bass_hp_l1: TptSvfChannel::new(),
            bass_hp_l2: TptSvfChannel::new(),
            bass_hp_r1: TptSvfChannel::new(),
            bass_hp_r2: TptSvfChannel::new(),
            peak_env: 0.0,
            midi_env: 0.0,
            shaper1: RtShaper::from_config(&cfg.shaper1),
            shaper2: RtShaper::from_config(&cfg.shaper2),
            sc_ducker: SidechainDuckerDsp::new(),
            master_polish: MasterPolishDsp::new(),
            trem_phase: 0.0,
            trem_env_l: 1.0,
            trem_env_r: 1.0,
            prev_g_l: 1.0,
            prev_g_r: 1.0,
            prev_width: cfg.stereo_width.clamp(0.0, 2.0),
            prev_drive_gain: 1.0 + cfg.drive.clamp(0.0, 1.0) * 5.0,
            cur_cutoff_hz: cfg.filter_cutoff.clamp(20.0, 20000.0),
        }
    }

    #[inline]
    pub fn update_peak_follower(
        &mut self,
        src_abs: f32,
        attack_ms: f32,
        release_ms: f32,
        sr: f32,
        frames: usize,
    ) {
        let src_abs = if src_abs.is_finite() { src_abs } else { 0.0 };
        if !self.peak_env.is_finite() {
            self.peak_env = 0.0;
        }
        let dt = frames as f32 / sr.max(1.0);
        let att_c = (-dt / (attack_ms.max(0.5) * 0.001)).exp();
        let rel_c = (-dt / (release_ms.max(5.0) * 0.001)).exp();
        let c = if src_abs > self.peak_env { att_c } else { rel_c };
        self.peak_env = src_abs + (self.peak_env - src_abs) * c;
    }

    #[inline]
    pub fn step_midi_env(&mut self, triggered: bool, release_ms: f32, sr: f32, frames: usize) {
        if triggered {
            self.midi_env = 1.0;
        } else {
            let dt = frames as f32 / sr.max(1.0);
            let rel_c = (-dt / (release_ms.max(5.0) * 0.001)).exp();
            self.midi_env *= rel_c;
        }
    }

    #[inline]
    pub fn process_audio(
        &mut self,
        buf_l: &mut [f32],
        buf_r: &mut [f32],
        sample_rate: f32,
        filter_enabled: bool,
        filter_is_hp: bool,
        cutoff_hz: f32,
        reso: f32,
        mono_bass: bool,
        mono_bass_hz: f32,
        stereo_width: f32,
        drive: f32,
        gain_mod: f32,
        pan_mod: f32,
        tremolo: &TremoloConfig,
        is_playing: bool,
        beat_phase: f64,
        bpm: f32,
    ) {
        let frames = buf_l.len().min(buf_r.len());
        if frames == 0 {
            return;
        }
        let sr = sample_rate.max(8000.0);
        let eff_bpm = bpm.clamp(20.0, 300.0);
        let inv_n = 1.0 / frames as f32;

        let target_cutoff = cutoff_hz.clamp(20.0, sr * 0.45);
        let k = 2.0 - 2.0 * reso.clamp(0.0, 0.94);

        let bg = (PI * mono_bass_hz.clamp(40.0, 300.0) / sr).tan();
        let bk = 1.4142135_f32;
        let ba1 = 1.0 / (1.0 + bg * (bg + bk));
        let ba2 = bg * ba1;
        let ba3 = bg * ba2;

        let target_drive_gain = 1.0 + drive.clamp(0.0, 1.0) * 5.0;
        let target_width = stereo_width.clamp(0.0, 2.0);
        let safe_gain = gain_mod.max(0.0);
        let (pl, pr) = pan_gains(pan_mod);
        let target_g_l = safe_gain * pl;
        let target_g_r = safe_gain * pr;

        let step_g_l = (target_g_l - self.prev_g_l) * inv_n;
        let step_g_r = (target_g_r - self.prev_g_r) * inv_n;
        let step_width = (target_width - self.prev_width) * inv_n;
        let step_drive = (target_drive_gain - self.prev_drive_gain) * inv_n;

        let mut cur_gl = self.prev_g_l;
        let mut cur_gr = self.prev_g_r;
        let mut cur_w = self.prev_width;
        let mut cur_dg = self.prev_drive_gain;
        let cutoff_slew = 1.0 - (-1.0 / (0.004 * sr)).exp();

        let trem_on = tremolo.enabled && (tremolo.depth > 0.001 || tremolo.pan_depth > 0.001);
        let trem_sync_b = tremolo.sync_beats.max(0.03125);
        let trem_bps = eff_bpm as f64 / (60.0 * sr as f64);
        let trem_hz = if tremolo.sync_bpm {
            (eff_bpm / 60.0) / trem_sync_b
        } else {
            tremolo.rate_hz.clamp(0.1, 30.0)
        };
        let trem_tau = 0.0015 + tremolo.smooth.clamp(0.0, 1.0) * 0.035;
        let trem_slew_c = 1.0 - (-1.0 / (trem_tau * sr)).exp();
        let trem_td = tremolo.depth.clamp(0.0, 1.0);
        let trem_pd = tremolo.pan_depth.clamp(0.0, 1.0);
        let trem_stereo_ph = tremolo.stereo_phase.clamp(0.0, 0.5);

        let mut a1 = 1.0;
        let mut a2 = 0.0;
        let mut a3 = 0.0;

        for i in 0..frames {
            cur_gl += step_g_l;
            cur_gr += step_g_r;
            cur_w += step_width;
            cur_dg += step_drive;

            let mut l = if buf_l[i].is_finite() { buf_l[i] } else { 0.0 };
            let mut r = if buf_r[i].is_finite() { buf_r[i] } else { 0.0 };

            if cur_dg > 1.02 {
                let xl = (l * cur_dg).clamp(-3.0, 3.0);
                let xr = (r * cur_dg).clamp(-3.0, 3.0);
                l = xl * (27.0 + xl * xl) / (27.0 + 9.0 * xl * xl);
                r = xr * (27.0 + xr * xr) / (27.0 + 9.0 * xr * xr);
            }

            if filter_enabled {
                if (i & 15) == 0 {
                    self.cur_cutoff_hz +=
                        (target_cutoff - self.cur_cutoff_hz) * (cutoff_slew * 16.0).min(1.0);
                    let g = (PI * self.cur_cutoff_hz.clamp(20.0, sr * 0.45) / sr).tan();
                    a1 = 1.0 / (1.0 + g * (g + k));
                    a2 = g * a1;
                    a3 = g * a2;
                }
                l = self.filter_l.process(l, a1, a2, a3, k, filter_is_hp);
                r = self.filter_r.process(r, a1, a2, a3, k, filter_is_hp);
            } else {
                self.cur_cutoff_hz = target_cutoff;
            }

            if mono_bass || (cur_w - 1.0).abs() > 0.01 {
                let low_l = self.bass_lp_l2.process(
                    self.bass_lp_l1.process(l, ba1, ba2, ba3, bk, false),
                    ba1,
                    ba2,
                    ba3,
                    bk,
                    false,
                );
                let low_r = self.bass_lp_r2.process(
                    self.bass_lp_r1.process(r, ba1, ba2, ba3, bk, false),
                    ba1,
                    ba2,
                    ba3,
                    bk,
                    false,
                );
                let high_l = self.bass_hp_l2.process(
                    self.bass_hp_l1.process(l, ba1, ba2, ba3, bk, true),
                    ba1,
                    ba2,
                    ba3,
                    bk,
                    true,
                );
                let high_r = self.bass_hp_r2.process(
                    self.bass_hp_r1.process(r, ba1, ba2, ba3, bk, true),
                    ba1,
                    ba2,
                    ba3,
                    bk,
                    true,
                );

                let (out_low_l, out_low_r) = if mono_bass {
                    let mono = (low_l + low_r) * 0.5;
                    (mono, mono)
                } else {
                    (low_l, low_r)
                };

                let mid = (high_l + high_r) * 0.5;
                let side = (high_l - high_r) * 0.5 * cur_w;
                l = out_low_l + mid + side;
                r = out_low_r + mid - side;
            }

            if trem_on {
                let phase = if tremolo.sync_bpm && is_playing {
                    let b_now = beat_phase + (i as f64) * trem_bps;
                    let ph = (b_now / trem_sync_b as f64).rem_euclid(1.0) as f32;
                    self.trem_phase = ph;
                    ph
                } else {
                    self.trem_phase = (self.trem_phase + trem_hz / sr) % 1.0;
                    self.trem_phase
                };

                let raw_l = eval_trem_shape(tremolo.shape, phase, &self.shaper1, &self.shaper2);
                let raw_r = eval_trem_shape(
                    tremolo.shape,
                    (phase + trem_stereo_ph) % 1.0,
                    &self.shaper1,
                    &self.shaper2,
                );

                self.trem_env_l += (raw_l - self.trem_env_l) * trem_slew_c;
                self.trem_env_r += (raw_r - self.trem_env_r) * trem_slew_c;

                l *= 1.0 - trem_td * (1.0 - self.trem_env_l);
                r *= 1.0 - trem_td * (1.0 - self.trem_env_r);

                if trem_pd > 0.001 {
                    let pan_lfo = ((self.trem_env_l - 0.5) * 2.0 * trem_pd).clamp(-1.0, 1.0);
                    let angle = (pan_lfo + 1.0) * (PI * 0.25);
                    l *= angle.cos() * SQRT_2;
                    r *= angle.sin() * SQRT_2;
                }
            } else {
                self.trem_env_l = 1.0;
                self.trem_env_r = 1.0;
            }

            buf_l[i] = l * cur_gl;
            buf_r[i] = r * cur_gr;
        }

        self.prev_g_l = target_g_l;
        self.prev_g_r = target_g_r;
        self.prev_width = target_width;
        self.prev_drive_gain = target_drive_gain;
    }
}