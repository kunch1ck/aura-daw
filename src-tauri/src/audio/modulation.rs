#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use std::f32::consts::PI;

pub const MAX_SHAPER_POINTS: usize = 16;
pub const MAX_MOD_WIRES: usize = 16;

fn default_half() -> f32 {
    0.5
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct ShaperPoint {
    pub x: f32, // 0.0 .. 1.0
    pub y: f32, // 0.0 .. 1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShaperConfig {
    pub sync_bpm: bool,
    pub sync_beats: f32, // 0.25 (1/16), 0.5 (1/8), 1.0 (1/4), 2.0, 4.0, 16.0
    pub rate_hz: f32,    // если sync_bpm == false
    pub phase_offset: f32,
    pub smooth: f32,     // 0.0 .. 1.0
    pub points: Vec<ShaperPoint>,
}

impl ShaperConfig {
    pub fn preset_pump() -> Self {
        Self {
            sync_bpm: true,
            sync_beats: 1.0, // 1/4 такта — классический Sidechain Pump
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
        let mut pts = [ShaperPoint { x: 0.0, y: 0.5 }; MAX_SHAPER_POINTS];
        let count = cfg.points.len().min(MAX_SHAPER_POINTS);
        for (i, p) in cfg.points.iter().take(count).enumerate() {
            pts[i] = ShaperPoint {
                x: p.x.clamp(0.0, 1.0),
                y: p.y.clamp(0.0, 1.0),
            };
        }
        Self {
            sync_bpm: cfg.sync_bpm,
            sync_beats: cfg.sync_beats.max(0.0625),
            rate_hz: cfg.rate_hz.clamp(0.05, 40.0),
            phase_offset: cfg.phase_offset,
            smooth: cfg.smooth.clamp(0.0, 0.99),
            points: pts,
            count,
            free_phase: 0.0,
            smoothed_val: 0.5,
        }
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
            self.free_phase = (self.free_phase + (self.rate_hz * frames as f32) / sample_rate) % 1.0;
            self.free_phase
        };

        let raw = self.eval_at(phase);
        let coeff = 1.0 - self.smooth * 0.92;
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
    pub amount: f32, // -1.0 .. +1.0
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelStripConfig {
    pub filter_enabled: bool,
    pub filter_is_hp: bool,
    pub filter_cutoff: f32, // 20.0 .. 20000.0 Hz
    pub filter_reso: f32,   // 0.0 .. 0.95
    pub mono_bass: bool,
    pub mono_bass_hz: f32,  // 60.0 .. 250.0 Hz (обычно 120 Hz)
    pub stereo_width: f32,  // 0.0 (mono) .. 1.0 (normal) .. 2.0 (wide)
    pub drive: f32,         // 0.0 .. 1.0
    pub peak_source_mixer: usize,
    pub peak_attack_ms: f32,
    pub peak_release_ms: f32,
    pub midi_trigger_channel: usize,
    pub midi_release_ms: f32,
    pub macro1: f32,
    pub macro2: f32,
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
            peak_source_mixer: 1, // по умолчанию Insert 1 (Kick)
            peak_attack_ms: 4.0,
            peak_release_ms: 140.0,
            midi_trigger_channel: 0, // по умолчанию Ch 0 (Kick)
            midi_release_ms: 160.0,
            macro1: 0.0,
            macro2: 0.0,
            shaper1: ShaperConfig::preset_pump(),
            shaper2: ShaperConfig::preset_sine(),
        }
    }
}

/// Cytomic / Andy Simper Zero-Delay Feedback State Variable Filter (без щелчков при быстрой модуляции)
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
        let v3 = x - self.ic2eq;
        let v1 = a1 * self.ic1eq + a2 * v3;
        let v2 = self.ic2eq + a2 * self.ic1eq + a3 * v3;
        self.ic1eq = 2.0 * v1 - self.ic1eq;
        self.ic2eq = 2.0 * v2 - self.ic2eq;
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
pub struct ChannelStripDsp {
    pub filter_l: TptSvfChannel,
    pub filter_r: TptSvfChannel,
    pub bass_split_l: TptSvfChannel,
    pub bass_split_r: TptSvfChannel,
    pub peak_env: f32,
    pub midi_env: f32,
    pub shaper1: RtShaper,
    pub shaper2: RtShaper,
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
        }
    }
}

impl ChannelStripDsp {
    pub fn new(cfg: &ChannelStripConfig) -> Self {
        Self {
            filter_l: TptSvfChannel::new(),
            filter_r: TptSvfChannel::new(),
            bass_split_l: TptSvfChannel::new(),
            bass_split_r: TptSvfChannel::new(),
            peak_env: 0.0,
            midi_env: 0.0,
            shaper1: RtShaper::from_config(&cfg.shaper1),
            shaper2: RtShaper::from_config(&cfg.shaper2),
        }
    }

    #[inline]
    pub fn update_peak_follower(&mut self, src_abs: f32, attack_ms: f32, release_ms: f32, sr: f32, frames: usize) {
        let dt = frames as f32 / sr;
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
            let dt = frames as f32 / sr;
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
    ) {
        let sr = sample_rate.max(44100.0);

        // Предрасчёт коэффициентов основного LP/HP SVF
        let g = (PI * cutoff_hz.clamp(20.0, sr * 0.45) / sr).tan();
        let k = 2.0 - 2.0 * reso.clamp(0.0, 0.94);
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;

        // Предрасчёт коэффициентов разделителя баса (<120Hz)
        let bg = (PI * mono_bass_hz.clamp(40.0, 300.0) / sr).tan();
        let bk = 1.4142_f32;
        let ba1 = 1.0 / (1.0 + bg * (bg + bk));
        let ba2 = bg * ba1;
        let ba3 = bg * ba2;

        let drive_gain = 1.0 + drive.clamp(0.0, 1.0) * 5.0;
        let width = stereo_width.clamp(0.0, 2.0);
        let g_l = gain_mod * (1.0 - pan_mod).clamp(0.0, 1.0);
        let g_r = gain_mod * (1.0 + pan_mod).clamp(0.0, 1.0);

        for i in 0..buf_l.len() {
            let mut l = buf_l[i];
            let mut r = buf_r[i];

            // 1. Тёплый Drive / Saturation
            if drive > 0.005 {
                let xl = (l * drive_gain).clamp(-3.0, 3.0);
                let xr = (r * drive_gain).clamp(-3.0, 3.0);
                l = xl * (27.0 + xl * xl) / (27.0 + 9.0 * xl * xl);
                r = xr * (27.0 + xr * xr) / (27.0 + 9.0 * xr * xr);
            }

            // 2. Модулируемый TPT SVF фильтр (LP/HP)
            if filter_enabled {
                l = self.filter_l.process(l, a1, a2, a3, k, filter_is_hp);
                r = self.filter_r.process(r, a1, a2, a3, k, filter_is_hp);
            }

            // 3. Mono Bass (<120Hz) + Stereo Width (M/S только для верха!)
            if mono_bass || (width - 1.0).abs() > 0.01 {
                let low_l = self.bass_split_l.process(l, ba1, ba2, ba3, bk, false);
                let low_r = self.bass_split_r.process(r, ba1, ba2, ba3, bk, false);
                let high_l = l - low_l;
                let high_r = r - low_r;

                let (out_low_l, out_low_r) = if mono_bass {
                    let mono = (low_l + low_r) * 0.5;
                    (mono, mono)
                } else {
                    (low_l, low_r)
                };

                let mid = (high_l + high_r) * 0.5;
                let side = (high_l - high_r) * 0.5 * width;
                l = out_low_l + mid + side;
                r = out_low_r + mid - side;
            }

            buf_l[i] = l * g_l;
            buf_r[i] = r * g_r;
        }
    }
}