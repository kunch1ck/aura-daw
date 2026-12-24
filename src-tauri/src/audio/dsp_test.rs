use std::f32::consts::{PI, TAU};
use std::sync::Arc;

use super::decoder::DecodedAudio;
use super::protocol::BuiltinSource;
use super::time_stretch::{
    ArpChord, ArpMode, AuraStretchStream, EnvelopeConfig, FilterKind, LfoConfig, LfoShape,
    SampleSettingsDto, TimeStretchMode,
};

const ECHO_BUF_LEN: usize = 48000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum EnvStage {
    Delay,
    Attack,
    Hold,
    Decay,
    Sustain,
    Release,
    Done,
}

#[derive(Clone, Copy)]
struct EnvRunner {
    stage: EnvStage,
    stage_pos: f32,
    val: f32,
    rel_start_val: f32,
}

impl EnvRunner {
    const fn idle() -> Self {
        Self {
            stage: EnvStage::Done,
            stage_pos: 0.0,
            val: 0.0,
            rel_start_val: 0.0,
        }
    }

    fn trigger(&mut self) {
        self.stage = EnvStage::Delay;
        self.stage_pos = 0.0;
        self.val = 0.0;
        self.rel_start_val = 0.0;
    }

    fn enter_release(&mut self) {
        if self.stage != EnvStage::Done && self.stage != EnvStage::Release {
            self.stage = EnvStage::Release;
            self.stage_pos = 0.0;
            self.rel_start_val = self.val;
        }
    }

    #[inline]
    fn shape_t(t: f32, tension: f32) -> f32 {
        let clamped = t.clamp(0.0, 1.0);
        if tension.abs() < 0.005 {
            return clamped;
        }
        let exp = 2.0_f32.powf(-tension.clamp(-0.95, 0.95) * 2.2).clamp(0.18, 5.5);
        clamped.powf(exp)
    }

    #[inline]
    fn stage_secs(norm: f32, max_secs: f32, tempo_sync: bool, bpm: f32) -> f32 {
        let shaped = norm.clamp(0.0, 1.0).powf(2.2);
        if tempo_sync {
            let beats = shaped * 8.0;
            beats * 60.0 / bpm.max(20.0)
        } else {
            shaped * max_secs
        }
    }

    fn step(&mut self, cfg: &EnvelopeConfig, sr: f32, bpm: f32) -> f32 {
        let dt = 1.0 / sr.max(1.0);
        loop {
            match self.stage {
                EnvStage::Delay => {
                    let dur = Self::stage_secs(cfg.delay, 2.0, cfg.tempo_sync, bpm);
                    if dur <= 0.0005 || self.stage_pos >= dur {
                        self.stage = EnvStage::Attack;
                        self.stage_pos = 0.0;
                        continue;
                    }
                    self.stage_pos += dt;
                    self.val = 0.0;
                    return 0.0;
                }
                EnvStage::Attack => {
                    let dur = Self::stage_secs(cfg.attack, 3.0, cfg.tempo_sync, bpm).max(0.001);
                    if self.stage_pos >= dur {
                        self.stage = EnvStage::Hold;
                        self.stage_pos = 0.0;
                        self.val = 1.0;
                        continue;
                    }
                    self.val = Self::shape_t(self.stage_pos / dur, cfg.att_tension);
                    self.stage_pos += dt;
                    return self.val;
                }
                EnvStage::Hold => {
                    let dur = Self::stage_secs(cfg.hold, 3.0, cfg.tempo_sync, bpm);
                    if dur <= 0.0005 || self.stage_pos >= dur {
                        self.stage = EnvStage::Decay;
                        self.stage_pos = 0.0;
                        continue;
                    }
                    self.val = 1.0;
                    self.stage_pos += dt;
                    return 1.0;
                }
                EnvStage::Decay => {
                    let dur = Self::stage_secs(cfg.decay, 5.0, cfg.tempo_sync, bpm).max(0.002);
                    let sus = cfg.sustain.clamp(0.0, 1.0);
                    if self.stage_pos >= dur {
                        self.stage = EnvStage::Sustain;
                        self.stage_pos = 0.0;
                        self.val = sus;
                        return sus;
                    }
                    let t = Self::shape_t(self.stage_pos / dur, cfg.dec_tension);
                    self.val = 1.0 + (sus - 1.0) * t;
                    self.stage_pos += dt;
                    return self.val;
                }
                EnvStage::Sustain => {
                    self.val = cfg.sustain.clamp(0.0, 1.0);
                    return self.val;
                }
                EnvStage::Release => {
                    let dur = Self::stage_secs(cfg.release, 5.0, cfg.tempo_sync, bpm).max(0.003);
                    if self.stage_pos >= dur || self.rel_start_val <= 0.0002 {
                        self.stage = EnvStage::Done;
                        self.val = 0.0;
                        return 0.0;
                    }
                    let t = Self::shape_t(self.stage_pos / dur, cfg.dec_tension);
                    self.val = self.rel_start_val * (1.0 - t);
                    self.stage_pos += dt;
                    if self.val <= 0.0002 {
                        self.stage = EnvStage::Done;
                        self.val = 0.0;
                    }
                    return self.val;
                }
                EnvStage::Done => {
                    self.val = 0.0;
                    return 0.0;
                }
            }
        }
    }
}

#[derive(Clone, Copy)]
struct LfoRunner {
    phase: f32,
    elapsed: f32,
}

impl LfoRunner {
    const fn new() -> Self {
        Self {
            phase: 0.0,
            elapsed: 0.0,
        }
    }

    fn trigger(&mut self, keep_phase: bool) {
        if !keep_phase {
            self.phase = 0.0;
        }
        self.elapsed = 0.0;
    }

    fn step(&mut self, cfg: &LfoConfig, sr: f32, bpm: f32) -> f32 {
        if cfg.amount.abs() < 0.001 {
            return 0.0;
        }
        let dt = 1.0 / sr.max(1.0);
        let delay_s = cfg.delay.clamp(0.0, 1.0).powi(2) * 2.0;
        let att_s = cfg.attack.clamp(0.0, 1.0).powi(2) * 2.0;
        self.elapsed += dt;
        if self.elapsed < delay_s {
            return 0.0;
        }
        let env = if att_s <= 0.001 {
            1.0
        } else {
            ((self.elapsed - delay_s) / att_s).clamp(0.0, 1.0)
        };
        let hz = if cfg.tempo_sync {
            let beat_divs = [4.0_f32, 2.0, 1.0, 0.5, 0.25, 0.125];
            let idx = ((cfg.speed.clamp(0.0, 0.999) * beat_divs.len() as f32) as usize)
                .min(beat_divs.len() - 1);
            (bpm.max(20.0) / 60.0) / beat_divs[idx]
        } else {
            0.15 * (160.0_f32).powf(cfg.speed.clamp(0.0, 1.0))
        };
        self.phase = (self.phase + hz * dt) % 1.0;
        let w = match cfg.shape {
            LfoShape::Sine => (self.phase * TAU).sin(),
            LfoShape::Triangle => {
                if self.phase < 0.5 {
                    self.phase * 4.0 - 1.0
                } else {
                    3.0 - self.phase * 4.0
                }
            }
            LfoShape::Square => {
                if self.phase < 0.5 {
                    1.0
                } else {
                    -1.0
                }
            }
        };
        w * cfg.amount.clamp(-1.0, 1.0) * env
    }
}

#[derive(Clone, Copy)]
struct SvfStereo {
    ic1_l: f32,
    ic2_l: f32,
    ic1_r: f32,
    ic2_r: f32,
}

impl SvfStereo {
    const fn new() -> Self {
        Self {
            ic1_l: 0.0,
            ic2_l: 0.0,
            ic1_r: 0.0,
            ic2_r: 0.0,
        }
    }

    fn reset(&mut self) {
        self.ic1_l = 0.0;
        self.ic2_l = 0.0;
        self.ic1_r = 0.0;
        self.ic2_r = 0.0;
    }

    #[inline]
    fn process(
        &mut self,
        kind: FilterKind,
        cutoff_norm: f32,
        reso_norm: f32,
        sr: f32,
        l: f32,
        r: f32,
    ) -> (f32, f32) {
        if kind == FilterKind::Off
            || (matches!(kind, FilterKind::FastLp | FilterKind::Lp12)
                && cutoff_norm >= 0.992
                && reso_norm < 0.02)
        {
            return (l, r);
        }
        let fc = (20.0 * 1000.0_f32.powf(cutoff_norm.clamp(0.0, 1.0))).clamp(20.0, sr * 0.44);
        let g = (PI * fc / sr.max(1.0)).tan().clamp(0.0001, 20.0);
        let k = (2.0 - 1.92 * reso_norm.clamp(0.0, 0.96)).max(0.08);
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;

        let step_ch = |x: f32, ic1: &mut f32, ic2: &mut f32| -> f32 {
            let v3 = x - *ic2;
            let v1 = a1 * *ic1 + a2 * v3;
            let v2 = *ic2 + a2 * *ic1 + a3 * v3;
            *ic1 = 2.0 * v1 - *ic1;
            *ic2 = 2.0 * v2 - *ic2;
            if !ic1.is_finite() || !ic2.is_finite() {
                *ic1 = 0.0;
                *ic2 = 0.0;
                return x;
            }
            match kind {
                FilterKind::Off => x,
                FilterKind::FastLp | FilterKind::Lp12 => v2,
                FilterKind::Hp12 => x - k * v1 - v2,
                FilterKind::Bp => v1,
                FilterKind::Notch => x - k * v1,
            }
        };

        (
            step_ch(l, &mut self.ic1_l, &mut self.ic2_l),
            step_ch(r, &mut self.ic1_r, &mut self.ic2_r),
        )
    }
}

#[derive(Clone, Copy)]
struct Voice {
    active: bool,
    releasing: bool,
    force_fade: bool,
    fast_cut: bool,
    key: u8,
    freq: f32,
    target_freq: f32,
    phase: f32,
    sub_phase: f32,
    sample_pos: f64,
    sample_dir: f64,
    pitch_ratio: f64,
    target_pitch_ratio: f64,
    env: f32,
    vel: f32,
    last_l: f32,
    last_r: f32,
    vol_env: EnvRunner,
    pan_env: EnvRunner,
    mod_x_env: EnvRunner,
    mod_y_env: EnvRunner,
    pitch_env: EnvRunner,
    vol_lfo: LfoRunner,
    pan_lfo: LfoRunner,
    mod_x_lfo: LfoRunner,
    mod_y_lfo: LfoRunner,
    pitch_lfo: LfoRunner,
    filter: SvfStereo,
}

impl Voice {
    const fn empty() -> Self {
        Self {
            active: false,
            releasing: false,
            force_fade: false,
            fast_cut: false,
            key: 0,
            freq: 220.0,
            target_freq: 220.0,
            phase: 0.0,
            sub_phase: 0.0,
            sample_pos: -1.0,
            sample_dir: 1.0,
            pitch_ratio: 1.0,
            target_pitch_ratio: 1.0,
            env: 0.0,
            vel: 0.0,
            last_l: 0.0,
            last_r: 0.0,
            vol_env: EnvRunner::idle(),
            pan_env: EnvRunner::idle(),
            mod_x_env: EnvRunner::idle(),
            mod_y_env: EnvRunner::idle(),
            pitch_env: EnvRunner::idle(),
            vol_lfo: LfoRunner::new(),
            pan_lfo: LfoRunner::new(),
            mod_x_lfo: LfoRunner::new(),
            mod_y_lfo: LfoRunner::new(),
            pitch_lfo: LfoRunner::new(),
            filter: SvfStereo::new(),
        }
    }
}

#[inline]
fn poly_blep(t: f32, dt: f32) -> f32 {
    if t < dt {
        let x = t / dt;
        x + x - x * x - 1.0
    } else if t > 1.0 - dt {
        let x = (t - 1.0) / dt;
        x * x + x + x + 1.0
    } else {
        0.0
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

fn chord_intervals(chord: ArpChord) -> &'static [u8] {
    match chord {
        ArpChord::Auto => &[0],
        ArpChord::Major => &[0, 4, 7],
        ArpChord::Minor => &[0, 3, 7],
        ArpChord::Maj7 => &[0, 4, 7, 11],
        ArpChord::Min7 => &[0, 3, 7, 10],
        ArpChord::Sus2 => &[0, 2, 7],
        ArpChord::Sus4 => &[0, 5, 7],
        ArpChord::Oct => &[0, 12],
    }
}

pub struct ChannelDsp {
    kick_env: f32,
    kick_phase: f32,
    snare_env: f32,
    snare_phase: f32,
    hat_env: f32,
    open_hat_env: f32,
    rng: u32,
    voices: [Voice; 8],
    declick_l: f32,
    declick_r: f32,
    sample_settings: SampleSettingsDto,
    sample_bpm: f32,
    sample_stretch: Option<Box<AuraStretchStream>>,
    stretch_voice_idx: Option<usize>,
    stretch_cache_l: [f32; 64],
    stretch_cache_r: [f32; 64],
    stretch_cache_idx: usize,
    stretch_cache_len: usize,
    global_lfo_phases: [f32; 5],
    last_freq: f32,
    last_pitch_ratio: f64,
    has_played_once: bool,
    arp_held: [u8; 8],
    arp_held_count: usize,
    arp_vel: f32,
    arp_timer: f32,
    arp_step: usize,
    arp_dir_up: bool,
    arp_active_key: Option<u8>,
    echo_l: Vec<f32>,
    echo_r: Vec<f32>,
    echo_pos: usize,
    echo_lp_l: f32,
    echo_lp_r: f32,
}

impl ChannelDsp {
    pub fn new(seed: u32) -> Self {
        Self {
            kick_env: 0.0,
            kick_phase: 0.0,
            snare_env: 0.0,
            snare_phase: 0.0,
            hat_env: 0.0,
            open_hat_env: 0.0,
            rng: seed.max(1),
            voices: [Voice::empty(); 8],
            declick_l: 0.0,
            declick_r: 0.0,
            sample_settings: SampleSettingsDto::default(),
            sample_bpm: 128.0,
            sample_stretch: None,
            stretch_voice_idx: None,
            stretch_cache_l: [0.0; 64],
            stretch_cache_r: [0.0; 64],
            stretch_cache_idx: 0,
            stretch_cache_len: 0,
            global_lfo_phases: [0.0; 5],
            last_freq: 261.63,
            last_pitch_ratio: 1.0,
            has_played_once: false,
            arp_held: [0; 8],
            arp_held_count: 0,
            arp_vel: 0.85,
            arp_timer: 0.0,
            arp_step: 0,
            arp_dir_up: true,
            arp_active_key: None,
            echo_l: vec![0.0; ECHO_BUF_LEN],
            echo_r: vec![0.0; ECHO_BUF_LEN],
            echo_pos: 0,
            echo_lp_l: 0.0,
            echo_lp_r: 0.0,
        }
    }

    pub fn set_sample_settings(
        &mut self,
        settings: SampleSettingsDto,
        stretch_stream: Option<Box<AuraStretchStream>>,
    ) {
        self.sample_settings = settings;
        if let Some(s) = stretch_stream {
            self.sample_stretch = Some(s);
        }
        self.stretch_cache_idx = 0;
        self.stretch_cache_len = 0;
    }

    pub fn take_stretch_stream(&mut self) -> Option<Box<AuraStretchStream>> {
        self.stretch_voice_idx = None;
        self.stretch_cache_idx = 0;
        self.stretch_cache_len = 0;
        self.sample_stretch.take()
    }

    pub fn set_bpm(&mut self, bpm: f32) {
        self.sample_bpm = bpm.clamp(20.0, 300.0);
    }

    pub fn cut_voices(&mut self) {
        for v in &mut self.voices {
            if v.active {
                v.releasing = true;
                v.force_fade = true;
                v.fast_cut = true;
                v.vol_env.enter_release();
            }
        }
    }

    #[inline]
    fn next_noise(&mut self) -> f32 {
        self.rng ^= self.rng << 13;
        self.rng ^= self.rng >> 17;
        self.rng ^= self.rng << 5;
        ((self.rng & 0xFFFF) as f32 / 32768.0) - 1.0
    }

    fn trigger_internal(&mut self, source: BuiltinSource, key: u8, velocity: f32) {
        let vel = velocity.clamp(0.05, 1.0);
        let ins = self.sample_settings.ins;
        let m = self.sample_settings.misc;

        // Cut Self (когда Cut == By и > 0)
        if m.cut_group > 0 && m.cut_by == m.cut_group {
            self.cut_voices();
        }

        let root = ins.root_note as f64;
        let main_pitch = if ins.enable_main_pitch {
            self.sample_settings.pitch_cents as f64
        } else {
            0.0
        };
        let fine_cents = ins.fine_tune_cents as f64;
        let base_key_cents = (key as f64 - root) * 100.0
            + if ins.add_to_key {
                (key as f64 - 60.0) * 100.0
            } else {
                0.0
            };
        let total_pitch_cents = base_key_cents + main_pitch + fine_cents;
        let target_pitch_ratio = 2.0_f64.powf(total_pitch_cents / 1200.0);
        let target_freq = 440.0
            * 2.0_f32.powf(
                ((key as f32 - 69.0)
                    + (60.0 - ins.root_note as f32)
                    + ((main_pitch + fine_cents) as f32) / 100.0)
                    / 12.0,
            );

        let max_v = if m.poly_mono {
            1
        } else if m.poly_max == 0 {
            8
        } else {
            (m.poly_max as usize).clamp(1, 8)
        };

        let slot = if m.poly_mono {
            0
        } else {
            self.voices[..max_v]
                .iter()
                .position(|v| v.active && v.key == key)
                .or_else(|| self.voices[..max_v].iter().position(|v| !v.active))
                .unwrap_or(0)
        };

        let use_slide = (m.poly_porta || m.poly_full_porta || (m.poly_mono && m.poly_slide > 0.005))
            && self.has_played_once
            && m.poly_slide > 0.002;
        let start_freq = if use_slide { self.last_freq } else { target_freq };
        let start_pr = if use_slide {
            self.last_pitch_ratio
        } else {
            target_pitch_ratio
        };

        if self.voices[slot].active && !use_slide {
            self.declick_l += self.voices[slot].last_l;
            self.declick_r += self.voices[slot].last_r;
        }

        let mut v = if m.poly_mono && self.voices[slot].active && use_slide {
            self.voices[slot]
        } else {
            Voice::empty()
        };
        v.active = true;
        v.releasing = false;
        v.force_fade = false;
        v.fast_cut = false;
        v.key = key;
        v.freq = start_freq;
        v.target_freq = target_freq;
        v.pitch_ratio = start_pr;
        v.target_pitch_ratio = target_pitch_ratio;
        v.vel = vel;
        if !(m.poly_mono && use_slide && self.voices[slot].active) {
            v.sample_pos = -1.0;
            v.sample_dir = 1.0;
            v.env = if source == BuiltinSource::Sampler { 1.0 } else { 0.01 };
            v.vol_env.trigger();
            v.pan_env.trigger();
            v.mod_x_env.trigger();
            v.mod_y_env.trigger();
            v.pitch_env.trigger();
            v.vol_lfo.phase = self.global_lfo_phases[0];
            v.pan_lfo.phase = self.global_lfo_phases[1];
            v.mod_x_lfo.phase = self.global_lfo_phases[2];
            v.mod_y_lfo.phase = self.global_lfo_phases[3];
            v.pitch_lfo.phase = self.global_lfo_phases[4];
            v.vol_lfo.trigger(ins.vol_env.lfo.global);
            v.pan_lfo.trigger(ins.pan_env.lfo.global);
            v.mod_x_lfo.trigger(ins.mod_x_env.lfo.global);
            v.mod_y_lfo.trigger(ins.mod_y_env.lfo.global);
            v.pitch_lfo.trigger(ins.pitch_env.lfo.global);
            v.filter.reset();
        }

        self.voices[slot] = v;
        self.last_freq = target_freq;
        self.last_pitch_ratio = target_pitch_ratio;
        self.has_played_once = true;

        if source == BuiltinSource::Sampler
            && self.sample_settings.stretch_mode != TimeStretchMode::Resample
        {
            self.stretch_voice_idx = Some(slot);
            self.stretch_cache_idx = 0;
            self.stretch_cache_len = 0;
        }
    }

    pub fn trigger(&mut self, source: BuiltinSource, key: u8, velocity: f32) {
        let vel = velocity.clamp(0.05, 1.0);
        match source {
            BuiltinSource::None => {}
            BuiltinSource::Kick => {
                self.kick_env = vel;
                self.kick_phase = 0.0;
            }
            BuiltinSource::Snare => {
                self.snare_env = vel;
                self.snare_phase = 0.0;
            }
            BuiltinSource::ClosedHat => {
                self.hat_env = vel;
                self.open_hat_env *= 0.1;
            }
            BuiltinSource::OpenHat => {
                self.open_hat_env = vel;
            }
            BuiltinSource::MiniSynth | BuiltinSource::Sampler => {
                if self.sample_settings.misc.arp.mode != ArpMode::Off {
                    if !self.arp_held[..self.arp_held_count].contains(&key)
                        && self.arp_held_count < self.arp_held.len()
                    {
                        self.arp_held[self.arp_held_count] = key;
                        self.arp_held_count += 1;
                    }
                    self.arp_vel = vel;
                    if self.arp_held_count == 1 {
                        self.arp_step = 0;
                        self.arp_dir_up = true;
                        self.arp_timer = 0.0;
                    }
                } else {
                    self.trigger_internal(source, key, vel);
                }
            }
        }
    }

    pub fn release(&mut self, source: BuiltinSource, key: u8) {
        if self.sample_settings.misc.arp.mode != ArpMode::Off
            && matches!(source, BuiltinSource::MiniSynth | BuiltinSource::Sampler)
        {
            if let Some(pos) = self.arp_held[..self.arp_held_count]
                .iter()
                .position(|&k| k == key)
            {
                self.arp_held_count -= 1;
                for i in pos..self.arp_held_count {
                    self.arp_held[i] = self.arp_held[i + 1];
                }
            }
            if self.arp_held_count == 0 {
                if let Some(ak) = self.arp_active_key.take() {
                    self.release_internal(source, ak);
                }
            }
            return;
        }
        self.release_internal(source, key);
    }

    fn release_internal(&mut self, source: BuiltinSource, key: u8) {
        let vol_env_on = self.sample_settings.ins.vol_env.env.enabled;
        let should_rel = source == BuiltinSource::MiniSynth
            || (source == BuiltinSource::Sampler
                && (vol_env_on || self.sample_settings.use_loop_points));
        if should_rel {
            for v in &mut self.voices {
                if v.active && v.key == key {
                    v.releasing = true;
                    v.vol_env.enter_release();
                    v.pan_env.enter_release();
                    v.mod_x_env.enter_release();
                    v.mod_y_env.enter_release();
                    v.pitch_env.enter_release();
                }
            }
        }
    }

    pub fn all_notes_off(&mut self) {
        self.arp_held_count = 0;
        self.arp_active_key = None;
        for v in &mut self.voices {
            if v.active {
                v.releasing = true;
                v.force_fade = true;
                v.vol_env.enter_release();
                v.pan_env.enter_release();
                v.mod_x_env.enter_release();
                v.mod_y_env.enter_release();
                v.pitch_env.enter_release();
            }
        }
    }

    fn step_arp(&mut self, source: BuiltinSource, sr: f32) {
        let arp = self.sample_settings.misc.arp;
        if arp.mode == ArpMode::Off || self.arp_held_count == 0 {
            return;
        }
        let step_beats = 0.0625 * (8.0_f32).powf(arp.time.clamp(0.0, 1.0));
        let step_secs = (step_beats * 60.0 / self.sample_bpm.max(20.0)).max(0.025);
        let gate_secs = step_secs * arp.gate.clamp(0.08, 1.0);
        let dt = 1.0 / sr.max(1.0);

        if self.arp_timer <= 0.0 {
            let mut pool = [0u8; 32];
            let mut pool_len = 0usize;
            let range = (arp.range.clamp(1, 4)) as usize;
            let held_count = self.arp_held_count;

            for oct in 0..range {
                let off = (oct * 12) as u8;
                if held_count == 1 && arp.chord != ArpChord::Auto {
                    let base = self.arp_held[0];
                    for &iv in chord_intervals(arp.chord) {
                        if pool_len < pool.len() {
                            pool[pool_len] = base.saturating_add(iv).saturating_add(off).min(127);
                            pool_len += 1;
                        }
                    }
                } else {
                    for i in 0..held_count {
                        if pool_len < pool.len() {
                            pool[pool_len] = self.arp_held[i].saturating_add(off).min(127);
                            pool_len += 1;
                        }
                    }
                }
            }

            if pool_len > 0 {
                let rep = arp.repeat.clamp(1, 8) as usize;
                let logical_idx = (self.arp_step / rep) % pool_len;
                let chosen_idx = match arp.mode {
                    ArpMode::Off | ArpMode::Up => logical_idx,
                    ArpMode::Down => pool_len - 1 - logical_idx,
                    ArpMode::UpDown => {
                        let idx = logical_idx.min(pool_len - 1);
                        if self.arp_dir_up {
                            if idx + 1 >= pool_len && pool_len > 1 {
                                self.arp_dir_up = false;
                            }
                            idx
                        } else {
                            let d = pool_len - 1 - idx;
                            if d == 0 {
                                self.arp_dir_up = true;
                            }
                            d
                        }
                    }
                    ArpMode::Random => {
                        let _ = self.next_noise();
                        (self.rng as usize) % pool_len
                    }
                };
                let next_k = pool[chosen_idx];
                if let Some(prev_k) = self.arp_active_key.take() {
                    if !arp.slide {
                        self.release_internal(source, prev_k);
                    }
                }
                self.trigger_internal(source, next_k, self.arp_vel);
                self.arp_active_key = Some(next_k);
                self.arp_step = self.arp_step.wrapping_add(1);
            }
            self.arp_timer = step_secs;
        } else {
            let prev = self.arp_timer;
            self.arp_timer -= dt;
            let elapsed = step_secs - prev;
            if elapsed >= gate_secs {
                if let Some(ak) = self.arp_active_key.take() {
                    self.release_internal(source, ak);
                }
            }
        }
    }

    #[inline]
    fn apply_echo_fat(&mut self, l: f32, r: f32, sr: f32) -> (f32, f32) {
        let ec = self.sample_settings.misc.echo;
        if ec.echoes == 0 || (ec.feed <= 0.005 && !ec.fat_mode) {
            return (l, r);
        }

        let buf_len = self.echo_l.len();
        let delay_secs = if ec.fat_mode {
            0.008 + ec.time.clamp(0.0, 1.0) * 0.025
        } else {
            let beats = 0.0625 + ec.time.clamp(0.0, 1.0) * 1.4375;
            (beats * 60.0 / self.sample_bpm.max(20.0)).clamp(0.015, 0.95)
        };
        let d_smp = ((delay_secs * sr) as usize).clamp(32, buf_len - 2);
        let r_idx = (self.echo_pos + buf_len - d_smp) % buf_len;

        let mut dl = self.echo_l[r_idx];
        let mut dr = self.echo_r[r_idx];

        let damp = (0.08 + ec.mod_x.clamp(0.0, 1.0) * 0.9).clamp(0.05, 0.99);
        self.echo_lp_l += (dl - self.echo_lp_l) * damp;
        self.echo_lp_r += (dr - self.echo_lp_r) * damp;
        dl = self.echo_lp_l;
        dr = self.echo_lp_r;

        let fb = if ec.fat_mode {
            (ec.feed * 0.45).clamp(0.0, 0.45)
        } else {
            ec.feed.clamp(0.0, 0.88)
        };

        let (in_l, in_r) = if ec.ping_pong || ec.fat_mode {
            (r * fb + dr * fb, l * fb + dl * fb)
        } else {
            (l * fb + dl * fb, r * fb + dr * fb)
        };

        self.echo_l[self.echo_pos] = (in_l * 1.1).tanh() * 0.95;
        self.echo_r[self.echo_pos] = (in_r * 1.1).tanh() * 0.95;
        self.echo_pos = (self.echo_pos + 1) % buf_len;

        let wet = (ec.echoes as f32 / 8.0).clamp(0.15, 0.9);
        let pan_bias = ec.pan.clamp(-1.0, 1.0);
        let wl = dl * wet * (1.0 - pan_bias.max(0.0) * 0.7);
        let wr = dr * wet * (1.0 + pan_bias.min(0.0) * 0.7);
        (l + wl, r + wr)
    }

    pub fn render_sample(
        &mut self,
        source: BuiltinSource,
        sample: Option<&Arc<DecodedAudio>>,
        sample_rate: f32,
    ) -> (f32, f32) {
        if matches!(source, BuiltinSource::MiniSynth | BuiltinSource::Sampler) {
            self.step_arp(source, sample_rate);
        }

        let mut l = self.declick_l;
        let mut r = self.declick_r;
        self.declick_l *= 0.985;
        self.declick_r *= 0.985;
        if self.declick_l.abs() < 1e-6 {
            self.declick_l = 0.0;
        }
        if self.declick_r.abs() < 1e-6 {
            self.declick_r = 0.0;
        }

        let ins = self.sample_settings.ins;
        let m = self.sample_settings.misc;
        let bpm = self.sample_bpm;
        let slide_coeff = if m.poly_slide > 0.002 {
            let secs = (m.poly_slide * m.poly_slide * 1.1).max(0.002);
            1.0 - (-1.0 / (secs * sample_rate.max(1.0))).exp()
        } else {
            1.0
        };

        let (out_l, out_r) = match source {
            BuiltinSource::None => (l, r),
            BuiltinSource::Kick => {
                if self.kick_env > 0.0005 {
                    let pitch_hz = 46.0 + 135.0 * self.kick_env.powi(3);
                    self.kick_phase = (self.kick_phase + TAU * pitch_hz / sample_rate) % TAU;
                    let click = if self.kick_env > 0.85 {
                        (self.kick_phase * 2.5).sin() * 0.25
                    } else {
                        0.0
                    };
                    let s = (self.kick_phase.sin() * 0.88 + click) * self.kick_env;
                    self.kick_env *= 1.0 - (14.5 / sample_rate);
                    l += s;
                    r += s;
                }
                (l, r)
            }
            BuiltinSource::Snare => {
                if self.snare_env > 0.0005 {
                    let body_hz = 175.0 + 50.0 * self.snare_env;
                    self.snare_phase = (self.snare_phase + TAU * body_hz / sample_rate) % TAU;
                    let tone = self.snare_phase.sin() * self.snare_env.powi(2) * 0.48;
                    let noise = self.next_noise() * self.snare_env * 0.58;
                    self.snare_env *= 1.0 - (18.0 / sample_rate);
                    l += tone + noise;
                    r += tone + noise * 0.96;
                }
                (l, r)
            }
            BuiltinSource::ClosedHat => {
                if self.hat_env > 0.0005 {
                    let n = self.next_noise() * self.hat_env * 0.42;
                    self.hat_env *= 1.0 - (48.0 / sample_rate);
                    l += n;
                    r += n;
                }
                (l, r)
            }
            BuiltinSource::OpenHat => {
                if self.open_hat_env > 0.0005 {
                    let n = self.next_noise() * self.open_hat_env * 0.42;
                    self.open_hat_env *= 1.0 - (9.5 / sample_rate);
                    l += n;
                    r += n;
                }
                (l, r)
            }
            BuiltinSource::MiniSynth => {
                for v in &mut self.voices {
                    if !v.active {
                        continue;
                    }
                    v.freq += (v.target_freq - v.freq) * slide_coeff;
                    let amp_env = if v.fast_cut {
                        v.env *= 0.985;
                        if v.env < 0.001 {
                            v.active = false;
                            continue;
                        }
                        v.env
                    } else if ins.vol_env.env.enabled {
                        let e = v.vol_env.step(&ins.vol_env.env, sample_rate, bpm);
                        if v.vol_env.stage == EnvStage::Done {
                            v.active = false;
                            v.last_l = 0.0;
                            v.last_r = 0.0;
                            continue;
                        }
                        e
                    } else if v.releasing {
                        v.env *= 1.0 - (8.0 / sample_rate);
                        if v.env < 0.001 {
                            v.active = false;
                            v.last_l = 0.0;
                            v.last_r = 0.0;
                            continue;
                        }
                        v.env
                    } else {
                        v.env = (v.env + (1.0 - v.env) * (90.0 / sample_rate)).min(1.0);
                        v.env
                    };

                    let kd = ((v.key as f32 - m.track_mid as f32) / 36.0).clamp(-1.0, 1.0);
                    let vlfo = v.vol_lfo.step(&ins.vol_env.lfo, sample_rate, bpm);
                    let pan_e = if ins.pan_env.env.enabled {
                        (v.pan_env.step(&ins.pan_env.env, sample_rate, bpm) - 0.5) * 2.0
                    } else {
                        0.0
                    };
                    let pan_mod = (pan_e
                        + v.pan_lfo.step(&ins.pan_env.lfo, sample_rate, bpm)
                        + m.level_pan
                        + kd * m.track_pan)
                        .clamp(-1.0, 1.0);
                    let mx_e = if ins.mod_x_env.env.enabled {
                        v.mod_x_env.step(&ins.mod_x_env.env, sample_rate, bpm)
                            * ((ins.mod_x_env.env.amount - 0.5) * 2.0)
                    } else {
                        0.0
                    };
                    let my_e = if ins.mod_y_env.env.enabled {
                        v.mod_y_env.step(&ins.mod_y_env.env, sample_rate, bpm)
                            * ((ins.mod_y_env.env.amount - 0.5) * 2.0)
                    } else {
                        0.0
                    };
                    let cut_eff = (ins.mod_x
                        + mx_e
                        + v.mod_x_lfo.step(&ins.mod_x_env.lfo, sample_rate, bpm)
                        + m.level_mod_x
                        + kd * m.track_mod_x)
                        .clamp(0.0, 1.0);
                    let res_eff = (ins.mod_y
                        + my_e
                        + v.mod_y_lfo.step(&ins.mod_y_env.lfo, sample_rate, bpm)
                        + m.level_mod_y
                        + kd * m.track_mod_y)
                        .clamp(0.0, 0.96);

                    let p_e = if ins.pitch_env.env.enabled {
                        v.pitch_env.step(&ins.pitch_env.env, sample_rate, bpm)
                            * ((ins.pitch_env.env.amount - 0.5) * 2.0)
                    } else {
                        0.0
                    };
                    let p_lfo = v.pitch_lfo.step(&ins.pitch_env.lfo, sample_rate, bpm);
                    let pitch_mult = 2.0_f32.powf(p_e + p_lfo);

                    let dt = ((v.freq * pitch_mult) / sample_rate).clamp(0.0001, 0.45);
                    let mut saw = 2.0 * v.phase - 1.0;
                    saw -= poly_blep(v.phase, dt);
                    v.phase = (v.phase + dt) % 1.0;
                    v.sub_phase = (v.sub_phase + dt * 0.5) % 1.0;
                    let sub = (v.sub_phase * TAU).sin();
                    let raw_s = (saw * 0.24 + sub * 0.14)
                        * amp_env
                        * (1.0 + vlfo * 0.85).clamp(0.0, 1.5)
                        * v.vel
                        * m.level_vol;
                    let (fl, fr) = v
                        .filter
                        .process(ins.filter_type, cut_eff, res_eff, sample_rate, raw_s, raw_s);
                    let pa = (pan_mod + 1.0) * (PI * 0.25);
                    let vl = fl * pa.cos() * 1.414;
                    let vr = fr * pa.sin() * 1.414;
                    v.last_l = vl;
                    v.last_r = vr;
                    l += vl;
                    r += vr;
                    self.global_lfo_phases = [
                        v.vol_lfo.phase,
                        v.pan_lfo.phase,
                        v.mod_x_lfo.phase,
                        v.mod_y_lfo.phase,
                        v.pitch_lfo.phase,
                    ];
                }
                (l, r)
            }
            BuiltinSource::Sampler => {
                let Some(smp) = sample else {
                    return self.apply_echo_fat(l, r, sample_rate);
                };
                let len = smp.left.len().min(smp.right.len());
                if len == 0 {
                    return self.apply_echo_fat(l, r, sample_rate);
                }

                let pb_s = ((self.sample_settings.playback_start.clamp(0.0, 0.99) as f64)
                    * len as f64)
                    .floor();
                let pb_e = ((self.sample_settings.playback_end.clamp(0.01, 1.0) as f64)
                    * len as f64)
                    .ceil()
                    .max(pb_s + 2.0)
                    .min(len as f64);
                let start_off = pb_s
                    + (self.sample_settings.start_offset.clamp(0.0, 0.99) as f64) * (pb_e - pb_s);

                let natural_secs = len as f64 / smp.sample_rate.max(1) as f64;
                let time_ratio = if self.sample_settings.time_beats > 0.0001 {
                    let target_secs =
                        self.sample_settings.time_beats * 60.0 / bpm.max(20.0) as f64;
                    (target_secs / natural_secs.max(0.001)).clamp(0.15, 8.0)
                } else {
                    (self.sample_settings.time_mul as f64).clamp(0.25, 4.0)
                };
                let stretch_pitch =
                    2.0_f64.powf(self.sample_settings.stretch_pitch_cents as f64 / 1200.0);

                if self.sample_settings.stretch_mode != TimeStretchMode::Resample {
                    if let (Some(sv_idx), Some(st_stream)) =
                        (self.stretch_voice_idx, self.sample_stretch.as_mut())
                    {
                        let v = &mut self.voices[sv_idx];
                        if v.active {
                            v.pitch_ratio +=
                                (v.target_pitch_ratio - v.pitch_ratio) * (slide_coeff as f64);
                            let amp_env = if v.fast_cut {
                                v.env *= 0.985;
                                if v.env < 0.001 {
                                    v.active = false;
                                    return self.apply_echo_fat(l, r, sample_rate);
                                }
                                v.env
                            } else if ins.vol_env.env.enabled {
                                let e = v.vol_env.step(&ins.vol_env.env, sample_rate, bpm);
                                if v.vol_env.stage == EnvStage::Done {
                                    v.active = false;
                                    v.last_l = 0.0;
                                    v.last_r = 0.0;
                                    return self.apply_echo_fat(l, r, sample_rate);
                                }
                                e
                            } else if v.releasing || v.force_fade {
                                v.env *= 1.0 - (24.0 / sample_rate);
                                if v.env < 0.001 {
                                    v.active = false;
                                    v.last_l = 0.0;
                                    v.last_r = 0.0;
                                    return self.apply_echo_fat(l, r, sample_rate);
                                }
                                v.env
                            } else {
                                v.env
                            };

                            let kd = ((v.key as f32 - m.track_mid as f32) / 36.0).clamp(-1.0, 1.0);
                            let vlfo = v.vol_lfo.step(&ins.vol_env.lfo, sample_rate, bpm);
                            let pan_e = if ins.pan_env.env.enabled {
                                (v.pan_env.step(&ins.pan_env.env, sample_rate, bpm) - 0.5) * 2.0
                            } else {
                                0.0
                            };
                            let pan_mod = (pan_e
                                + v.pan_lfo.step(&ins.pan_env.lfo, sample_rate, bpm)
                                + m.level_pan
                                + kd * m.track_pan)
                                .clamp(-1.0, 1.0);
                            let mx_e = if ins.mod_x_env.env.enabled {
                                v.mod_x_env.step(&ins.mod_x_env.env, sample_rate, bpm)
                                    * ((ins.mod_x_env.env.amount - 0.5) * 2.0)
                            } else {
                                0.0
                            };
                            let my_e = if ins.mod_y_env.env.enabled {
                                v.mod_y_env.step(&ins.mod_y_env.env, sample_rate, bpm)
                                    * ((ins.mod_y_env.env.amount - 0.5) * 2.0)
                            } else {
                                0.0
                            };
                            let cut_eff = (ins.mod_x
                                + mx_e
                                + v.mod_x_lfo.step(&ins.mod_x_env.lfo, sample_rate, bpm)
                                + m.level_mod_x
                                + kd * m.track_mod_x)
                                .clamp(0.0, 1.0);
                            let res_eff = (ins.mod_y
                                + my_e
                                + v.mod_y_lfo.step(&ins.mod_y_env.lfo, sample_rate, bpm)
                                + m.level_mod_y
                                + kd * m.track_mod_y)
                                .clamp(0.0, 0.96);

                            let p_e = if ins.pitch_env.env.enabled {
                                v.pitch_env.step(&ins.pitch_env.env, sample_rate, bpm)
                                    * ((ins.pitch_env.env.amount - 0.5) * 2.0)
                            } else {
                                0.0
                            };
                            let p_lfo = v.pitch_lfo.step(&ins.pitch_env.lfo, sample_rate, bpm);
                            let env_pitch_mult = 2.0_f64.powf((p_e + p_lfo) as f64);
                            let full_pitch = v.pitch_ratio * stretch_pitch * env_pitch_mult;

                            let preserve_formants =
                                self.sample_settings.stretch_mode == TimeStretchMode::StretchPro;
                            if v.sample_pos < 0.0 {
                                v.sample_pos = start_off;
                                st_stream.seek(
                                    &smp.left,
                                    &smp.right,
                                    start_off,
                                    time_ratio,
                                    full_pitch,
                                    smp.sample_rate as f64,
                                    sample_rate as f64,
                                    preserve_formants,
                                );
                            }
                            if self.stretch_cache_idx >= self.stretch_cache_len {
                                let got = st_stream.render(
                                    &smp.left,
                                    &smp.right,
                                    smp.sample_rate as f64,
                                    sample_rate as f64,
                                    time_ratio,
                                    full_pitch,
                                    preserve_formants,
                                    self.sample_settings.use_loop_points,
                                    pb_s as i32,
                                    pb_e as i32,
                                    self.sample_settings.ping_pong_loop,
                                    &mut self.stretch_cache_l,
                                    &mut self.stretch_cache_r,
                                );
                                if got == 0 {
                                    v.active = false;
                                    v.last_l = 0.0;
                                    v.last_r = 0.0;
                                    return self.apply_echo_fat(l, r, sample_rate);
                                }
                                self.stretch_cache_idx = 0;
                                self.stretch_cache_len = got;
                            }
                            let i = self.stretch_cache_idx;
                            self.stretch_cache_idx += 1;
                            let g =
                                amp_env * (1.0 + vlfo * 0.85).clamp(0.0, 1.5) * v.vel * m.level_vol;
                            let (fl, fr) = v.filter.process(
                                ins.filter_type,
                                cut_eff,
                                res_eff,
                                sample_rate,
                                self.stretch_cache_l[i] * g,
                                self.stretch_cache_r[i] * g,
                            );
                            let pa = (pan_mod + 1.0) * (PI * 0.25);
                            let vl = fl * pa.cos() * 1.414;
                            let vr = fr * pa.sin() * 1.414;
                            v.last_l = vl;
                            v.last_r = vr;
                            self.global_lfo_phases = [
                                v.vol_lfo.phase,
                                v.pan_lfo.phase,
                                v.mod_x_lfo.phase,
                                v.mod_y_lfo.phase,
                                v.pitch_lfo.phase,
                            ];
                            return self.apply_echo_fat(l + vl, r + vr, sample_rate);
                        }
                    }
                }

                let sr_ratio = smp.sample_rate as f64 / sample_rate.max(1.0) as f64;
                for v in &mut self.voices {
                    if !v.active {
                        continue;
                    }
                    v.pitch_ratio += (v.target_pitch_ratio - v.pitch_ratio) * (slide_coeff as f64);
                    let amp_env = if v.fast_cut {
                        v.env *= 0.985;
                        if v.env < 0.001 {
                            v.active = false;
                            v.last_l = 0.0;
                            v.last_r = 0.0;
                            continue;
                        }
                        v.env
                    } else if ins.vol_env.env.enabled {
                        let e = v.vol_env.step(&ins.vol_env.env, sample_rate, bpm);
                        if v.vol_env.stage == EnvStage::Done {
                            v.active = false;
                            v.last_l = 0.0;
                            v.last_r = 0.0;
                            continue;
                        }
                        e
                    } else if v.releasing || v.force_fade {
                        v.env *= 1.0 - (24.0 / sample_rate);
                        if v.env < 0.001 {
                            v.active = false;
                            v.last_l = 0.0;
                            v.last_r = 0.0;
                            continue;
                        }
                        v.env
                    } else {
                        v.env
                    };

                    let kd = ((v.key as f32 - m.track_mid as f32) / 36.0).clamp(-1.0, 1.0);
                    let vlfo = v.vol_lfo.step(&ins.vol_env.lfo, sample_rate, bpm);
                    let pan_e = if ins.pan_env.env.enabled {
                        (v.pan_env.step(&ins.pan_env.env, sample_rate, bpm) - 0.5) * 2.0
                    } else {
                        0.0
                    };
                    let pan_mod = (pan_e
                        + v.pan_lfo.step(&ins.pan_env.lfo, sample_rate, bpm)
                        + m.level_pan
                        + kd * m.track_pan)
                        .clamp(-1.0, 1.0);
                    let mx_e = if ins.mod_x_env.env.enabled {
                        v.mod_x_env.step(&ins.mod_x_env.env, sample_rate, bpm)
                            * ((ins.mod_x_env.env.amount - 0.5) * 2.0)
                    } else {
                        0.0
                    };
                    let my_e = if ins.mod_y_env.env.enabled {
                        v.mod_y_env.step(&ins.mod_y_env.env, sample_rate, bpm)
                            * ((ins.mod_y_env.env.amount - 0.5) * 2.0)
                    } else {
                        0.0
                    };
                    let cut_eff = (ins.mod_x
                        + mx_e
                        + v.mod_x_lfo.step(&ins.mod_x_env.lfo, sample_rate, bpm)
                        + m.level_mod_x
                        + kd * m.track_mod_x)
                        .clamp(0.0, 1.0);
                    let res_eff = (ins.mod_y
                        + my_e
                        + v.mod_y_lfo.step(&ins.mod_y_env.lfo, sample_rate, bpm)
                        + m.level_mod_y
                        + kd * m.track_mod_y)
                        .clamp(0.0, 0.96);

                    let p_e = if ins.pitch_env.env.enabled {
                        v.pitch_env.step(&ins.pitch_env.env, sample_rate, bpm)
                            * ((ins.pitch_env.env.amount - 0.5) * 2.0)
                    } else {
                        0.0
                    };
                    let p_lfo = v.pitch_lfo.step(&ins.pitch_env.lfo, sample_rate, bpm);
                    let env_pitch_mult = 2.0_f64.powf((p_e + p_lfo) as f64);

                    if v.sample_pos < 0.0 {
                        v.sample_pos = start_off;
                    }
                    if v.sample_pos >= pb_e || v.sample_pos < 0.0 {
                        if self.sample_settings.use_loop_points && pb_e > pb_s + 2.0 {
                            if self.sample_settings.ping_pong_loop {
                                if v.sample_pos >= pb_e {
                                    v.sample_pos = pb_e - 1.0;
                                    v.sample_dir = -1.0;
                                } else if v.sample_pos < pb_s {
                                    v.sample_pos = pb_s;
                                    v.sample_dir = 1.0;
                                }
                            } else {
                                v.sample_pos =
                                    pb_s + (v.sample_pos - pb_s).rem_euclid(pb_e - pb_s);
                            }
                        } else {
                            v.active = false;
                            v.last_l = 0.0;
                            v.last_r = 0.0;
                            continue;
                        }
                    } else if self.sample_settings.use_loop_points
                        && self.sample_settings.ping_pong_loop
                        && v.sample_dir < 0.0
                        && v.sample_pos <= pb_s
                    {
                        v.sample_pos = pb_s;
                        v.sample_dir = 1.0;
                    }

                    let sl = interp_hermite4(&smp.left, v.sample_pos);
                    let sr = interp_hermite4(&smp.right, v.sample_pos);
                    let full_pitch = v.pitch_ratio * stretch_pitch * env_pitch_mult;
                    v.sample_pos += sr_ratio * (full_pitch / time_ratio) * v.sample_dir;

                    let g = amp_env * (1.0 + vlfo * 0.85).clamp(0.0, 1.5) * v.vel * m.level_vol;
                    let (fl, fr) = v
                        .filter
                        .process(ins.filter_type, cut_eff, res_eff, sample_rate, sl * g, sr * g);
                    let pa = (pan_mod + 1.0) * (PI * 0.25);
                    let vl = fl * pa.cos() * 1.414;
                    let vr = fr * pa.sin() * 1.414;
                    v.last_l = vl;
                    v.last_r = vr;
                    l += vl;
                    r += vr;
                    self.global_lfo_phases = [
                        v.vol_lfo.phase,
                        v.pan_lfo.phase,
                        v.mod_x_lfo.phase,
                        v.mod_y_lfo.phase,
                        v.pitch_lfo.phase,
                    ];
                }
                (l, r)
            }
        };

        if matches!(source, BuiltinSource::MiniSynth | BuiltinSource::Sampler) {
            self.apply_echo_fat(out_l, out_r, sample_rate)
        } else {
            (out_l, out_r)
        }
    }
}