use std::f32::consts::TAU;
use std::sync::Arc;

use super::decoder::DecodedAudio;
use super::protocol::BuiltinSource;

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

#[inline]
fn poly_blep(t: f32, dt: f32) -> f32 {
    if t < dt {
        let u = t / dt;
        u + u - u * u - 1.0
    } else if t > 1.0 - dt {
        let u = (t - 1.0) / dt;
        u * u + u + u + 1.0
    } else {
        0.0
    }
}

#[derive(Clone, Copy)]
struct Voice {
    active: bool,
    releasing: bool,
    key: u8,
    freq: f32,
    phase: f32,
    sub_phase: f32,
    sample_pos: f64,
    pitch_ratio: f64,
    env: f32,
    vel: f32,
    last_l: f32,
    last_r: f32,
}

impl Voice {
    const fn empty() -> Self {
        Self {
            active: false,
            releasing: false,
            key: 0,
            freq: 220.0,
            phase: 0.0,
            sub_phase: 0.0,
            sample_pos: 0.0,
            pitch_ratio: 1.0,
            env: 0.0,
            vel: 0.0,
            last_l: 0.0,
            last_r: 0.0,
        }
    }
}

pub struct ChannelDsp {
    voices: [Voice; 8],
    kick_env: f32,
    kick_pitch_env: f32,
    kick_phase: f32,
    kick_vel: f32,
    kick_last: f32,

    snare_env: f32,
    snare_body_env: f32,
    snare_phase: f32,
    snare_vel: f32,

    hat_env: f32,
    hat_tau_secs: f32,
    hat_vel: f32,
    hat_hp_in: f32,
    hat_hp_out: f32,
    hat_p1: f32,
    hat_p2: f32,

    declick_l: f32,
    declick_r: f32,
    noise_seed: u32,
}

impl ChannelDsp {
    pub fn new(seed_offset: u32) -> Self {
        Self {
            voices: [Voice::empty(); 8],
            kick_env: 0.0,
            kick_pitch_env: 0.0,
            kick_phase: 0.0,
            kick_vel: 1.0,
            kick_last: 0.0,
            snare_env: 0.0,
            snare_body_env: 0.0,
            snare_phase: 0.0,
            snare_vel: 1.0,
            hat_env: 0.0,
            hat_tau_secs: 0.0055,
            hat_vel: 1.0,
            hat_hp_in: 0.0,
            hat_hp_out: 0.0,
            hat_p1: 0.0,
            hat_p2: 0.0,
            declick_l: 0.0,
            declick_r: 0.0,
            noise_seed: 0x1357_9BDF ^ (seed_offset.wrapping_mul(2654435761) | 1),
        }
    }

    #[inline]
    fn next_noise(&mut self) -> f32 {
        let mut x = self.noise_seed;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.noise_seed = x;
        (x as f32 / u32::MAX as f32) * 2.0 - 1.0
    }

    pub fn trigger(&mut self, source: BuiltinSource, key: u8, vel: f32) {
        let vel = vel.clamp(0.05, 1.0);
        match source {
            BuiltinSource::None => {}
            BuiltinSource::Kick => {
                if self.kick_env > 0.001 {
                    self.declick_l += self.kick_last;
                    self.declick_r += self.kick_last;
                }
                self.kick_env = 1.0;
                self.kick_pitch_env = 1.0;
                self.kick_phase = 0.0;
                self.kick_vel = vel;
            }
            BuiltinSource::Snare => {
                self.snare_env = 1.0;
                self.snare_body_env = 1.0;
                self.snare_phase = 0.0;
                self.snare_vel = vel;
            }
            BuiltinSource::ClosedHat => {
                self.hat_env = 1.0;
                self.hat_tau_secs = 0.0055;
                self.hat_vel = vel;
            }
            BuiltinSource::OpenHat => {
                self.hat_env = 1.0;
                self.hat_tau_secs = 0.026;
                self.hat_vel = vel;
            }
            BuiltinSource::MiniSynth | BuiltinSource::Sampler => {
                let freq = 440.0 * 2.0_f32.powf((key as f32 - 69.0) / 12.0);
                let pitch_ratio = 2.0_f64.powf((key as f64 - 60.0) / 12.0);

                let slot = self
                    .voices
                    .iter()
                    .position(|v| v.active && v.key == key)
                    .or_else(|| self.voices.iter().position(|v| !v.active))
                    .unwrap_or(0);

                if self.voices[slot].active {
                    self.declick_l += self.voices[slot].last_l;
                    self.declick_r += self.voices[slot].last_r;
                }

                self.voices[slot] = Voice {
                    active: true,
                    releasing: false,
                    key,
                    freq,
                    phase: 0.0,
                    sub_phase: 0.0,
                    sample_pos: 0.0,
                    pitch_ratio,
                    env: if source == BuiltinSource::Sampler { 1.0 } else { 0.01 },
                    vel,
                    last_l: 0.0,
                    last_r: 0.0,
                };
            }
        }
    }

    pub fn release(&mut self, source: BuiltinSource, key: u8) {
        if source == BuiltinSource::MiniSynth || source == BuiltinSource::Sampler {
            for v in &mut self.voices {
                if v.active && v.key == key {
                    v.releasing = true;
                }
            }
        }
    }

    pub fn all_notes_off(&mut self) {
        for v in &mut self.voices {
            if v.active {
                v.releasing = true;
            }
        }
    }

    #[inline]
    pub fn render_sample(
        &mut self,
        source: BuiltinSource,
        sample_data: Option<&Arc<DecodedAudio>>,
        sample_rate: f32,
    ) -> (f32, f32) {
        let sr = sample_rate.max(44100.0);
        let dc_decay = (-1.0 / (0.004 * sr)).exp();
        let dc_l = self.declick_l;
        let dc_r = self.declick_r;
        self.declick_l *= dc_decay;
        self.declick_r *= dc_decay;
        if self.declick_l.abs() < 1e-12 {
            self.declick_l = 0.0;
        }
        if self.declick_r.abs() < 1e-12 {
            self.declick_r = 0.0;
        }

        let (raw_l, raw_r) = match source {
            BuiltinSource::None => (0.0, 0.0),
            BuiltinSource::Sampler => {
                let Some(audio) = sample_data else {
                    return (dc_l, dc_r);
                };
                let len = audio.left.len();
                if len == 0 {
                    return (dc_l, dc_r);
                }
                let base_step = audio.sample_rate as f64 / sr as f64;
                let rel_c = (-1.0 / (0.0052 * sr)).exp();
                let mut sum_l = 0.0_f32;
                let mut sum_r = 0.0_f32;

                for v in &mut self.voices {
                    if !v.active {
                        continue;
                    }
                    let idx0 = v.sample_pos as usize;
                    if idx0 >= len {
                        v.active = false;
                        v.last_l = 0.0;
                        v.last_r = 0.0;
                        continue;
                    }

                    let l = interp_hermite4(&audio.left, v.sample_pos);
                    let r = interp_hermite4(&audio.right, v.sample_pos);

                    if v.releasing {
                        v.env *= rel_c;
                        if v.env < 0.001 {
                            v.active = false;
                            v.last_l = 0.0;
                            v.last_r = 0.0;
                            continue;
                        }
                    }

                    let vl = l * v.env * v.vel;
                    let vr = r * v.env * v.vel;
                    v.last_l = vl;
                    v.last_r = vr;
                    sum_l += vl;
                    sum_r += vr;
                    v.sample_pos += base_step * v.pitch_ratio;
                }
                (sum_l, sum_r)
            }
            BuiltinSource::Kick => {
                if self.kick_env < 0.0005 {
                    self.kick_last = 0.0;
                    (0.0, 0.0)
                } else {
                    let freq = 48.0 + 135.0 * self.kick_pitch_env;
                    self.kick_phase = (self.kick_phase + freq / sr) % 1.0;
                    let s = (self.kick_phase * TAU).sin() * self.kick_env * self.kick_vel;
                    let sat = (s * 1.45) / (1.0 + (s * 1.45).abs() * 0.45);
                    self.kick_env *= (-1.0 / (0.0231 * sr)).exp();
                    self.kick_pitch_env *= (-1.0 / (0.0074 * sr)).exp();
                    let out = sat * 0.85;
                    self.kick_last = out;
                    (out, out)
                }
            }
            BuiltinSource::Snare => {
                if self.snare_env < 0.0005 {
                    (0.0, 0.0)
                } else {
                    let body_freq = 140.0 + 95.0 * self.snare_body_env;
                    self.snare_phase = (self.snare_phase + body_freq / sr) % 1.0;
                    let body = (self.snare_phase * TAU).sin() * self.snare_body_env * 0.5;
                    let noise = self.next_noise() * self.snare_env * 0.55;
                    let out = (body + noise) * self.snare_vel * 0.75;
                    self.snare_env *= (-1.0 / (0.0139 * sr)).exp();
                    self.snare_body_env *= (-1.0 / (0.0074 * sr)).exp();
                    (out, out)
                }
            }
            BuiltinSource::ClosedHat | BuiltinSource::OpenHat => {
                if self.hat_env < 0.0005 {
                    (0.0, 0.0)
                } else {
                    self.hat_p1 = (self.hat_p1 + 318.0 / sr) % 1.0;
                    self.hat_p2 = (self.hat_p2 + 543.0 / sr) % 1.0;
                    let metal = if self.hat_p1 > 0.5 { 0.35 } else { -0.35 }
                        + if self.hat_p2 > 0.5 { 0.35 } else { -0.35 };
                    let raw = self.next_noise() * 0.75 + metal * 0.45;
                    let hp = 0.82 * (self.hat_hp_out + raw - self.hat_hp_in);
                    self.hat_hp_in = raw;
                    self.hat_hp_out = hp;

                    let out = hp * self.hat_env * self.hat_vel * 0.55;
                    self.hat_env *= (-1.0 / (self.hat_tau_secs * sr)).exp();
                    (out, out)
                }
            }
            BuiltinSource::MiniSynth => {
                let mut sum_l = 0.0_f32;
                let mut sum_r = 0.0_f32;
                let att_c = 1.0 - (-1.0 / (0.002 * sr)).exp();
                let rel_c = (-1.0 / (0.0115 * sr)).exp();
                for v in &mut self.voices {
                    if !v.active {
                        continue;
                    }
                    if v.releasing {
                        v.env *= rel_c;
                        if v.env < 0.0005 {
                            v.active = false;
                            v.last_l = 0.0;
                            v.last_r = 0.0;
                            continue;
                        }
                    } else {
                        v.env += (1.0 - v.env) * att_c;
                    }

                    let dt1 = (v.freq / sr).clamp(1e-5, 0.45);
                    let dt2 = ((v.freq * 1.005) / sr).clamp(1e-5, 0.45);
                    v.phase = (v.phase + dt1) % 1.0;
                    v.sub_phase = (v.sub_phase + dt2) % 1.0;

                    let saw1 = (v.phase * 2.0 - 1.0) - poly_blep(v.phase, dt1);
                    let saw2 = (v.sub_phase * 2.0 - 1.0) - poly_blep(v.sub_phase, dt2);
                    let sine = (v.phase * TAU).sin();
                    let sig = (sine * 0.5 + (saw1 + saw2) * 0.2) * v.env * v.vel * 0.36;

                    let vl = sig * 0.95;
                    let vr = sig * 1.05;
                    v.last_l = vl;
                    v.last_r = vr;
                    sum_l += vl;
                    sum_r += vr;
                }
                (sum_l, sum_r)
            }
        };

        (raw_l + dc_l, raw_r + dc_r)
    }
}