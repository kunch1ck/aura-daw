use std::f32::consts::TAU;
use std::sync::Arc;

use super::decoder::DecodedAudio;
use super::protocol::BuiltinSource;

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
        }
    }
}

pub struct ChannelDsp {
    voices: [Voice; 8],
    kick_env: f32,
    kick_pitch_env: f32,
    kick_phase: f32,
    kick_vel: f32,

    snare_env: f32,
    snare_body_env: f32,
    snare_phase: f32,
    snare_vel: f32,

    hat_env: f32,
    hat_decay: f32,
    hat_vel: f32,
    hat_hp_in: f32,
    hat_hp_out: f32,
    hat_p1: f32,
    hat_p2: f32,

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
            snare_env: 0.0,
            snare_body_env: 0.0,
            snare_phase: 0.0,
            snare_vel: 1.0,
            hat_env: 0.0,
            hat_decay: 0.996,
            hat_vel: 1.0,
            hat_hp_in: 0.0,
            hat_hp_out: 0.0,
            hat_p1: 0.0,
            hat_p2: 0.0,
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
                self.hat_decay = 0.9962;
                self.hat_vel = vel;
            }
            BuiltinSource::OpenHat => {
                self.hat_env = 1.0;
                self.hat_decay = 0.9992;
                self.hat_vel = vel;
            }
            BuiltinSource::MiniSynth | BuiltinSource::Sampler => {
                let freq = 440.0 * 2.0_f32.powf((key as f32 - 69.0) / 12.0);
                // Нота C5 (60) играет сэмпл в оригинальной скорости
                let pitch_ratio = 2.0_f64.powf((key as f64 - 60.0) / 12.0);

                let slot = self
                    .voices
                    .iter()
                    .position(|v| v.active && v.key == key)
                    .or_else(|| self.voices.iter().position(|v| !v.active))
                    .unwrap_or(0);

                self.voices[slot] = Voice {
                    active: true,
                    releasing: false,
                    key,
                    freq,
                    phase: 0.0,
                    sub_phase: 0.0,
                    sample_pos: 0.0,
                    pitch_ratio,
                    env: if source == BuiltinSource::Sampler { 1.0 } else { 0.02 },
                    vel,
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
        match source {
            BuiltinSource::None => (0.0, 0.0),
            BuiltinSource::Sampler => {
                let Some(audio) = sample_data else {
                    return (0.0, 0.0);
                };
                let len = audio.left.len();
                if len == 0 {
                    return (0.0, 0.0);
                }
                let base_step = audio.sample_rate as f64 / sample_rate as f64;
                let mut sum_l = 0.0_f32;
                let mut sum_r = 0.0_f32;

                for v in &mut self.voices {
                    if !v.active {
                        continue;
                    }
                    let idx0 = v.sample_pos as usize;
                    if idx0 >= len {
                        v.active = false;
                        continue;
                    }
                    let frac = (v.sample_pos - idx0 as f64) as f32;
                    let idx1 = (idx0 + 1).min(len - 1);

                    let l = audio.left[idx0] + (audio.left[idx1] - audio.left[idx0]) * frac;
                    let r = audio.right[idx0] + (audio.right[idx1] - audio.right[idx0]) * frac;

                    if v.releasing {
                        v.env *= 0.996;
                        if v.env < 0.001 {
                            v.active = false;
                            continue;
                        }
                    }

                    sum_l += l * v.env * v.vel;
                    sum_r += r * v.env * v.vel;
                    v.sample_pos += base_step * v.pitch_ratio;
                }
                (sum_l, sum_r)
            }
            BuiltinSource::Kick => {
                if self.kick_env < 0.0005 {
                    return (0.0, 0.0);
                }
                let freq = 48.0 + 135.0 * self.kick_pitch_env;
                self.kick_phase = (self.kick_phase + freq / sample_rate) % 1.0;
                let s = (self.kick_phase * TAU).sin() * self.kick_env * self.kick_vel;
                let sat = (s * 1.45) / (1.0 + (s * 1.45).abs() * 0.45);
                self.kick_env *= 0.9991;
                self.kick_pitch_env *= 0.9972;
                let out = sat * 0.85;
                (out, out)
            }
            BuiltinSource::Snare => {
                if self.snare_env < 0.0005 {
                    return (0.0, 0.0);
                }
                let body_freq = 140.0 + 95.0 * self.snare_body_env;
                self.snare_phase = (self.snare_phase + body_freq / sample_rate) % 1.0;
                let body = (self.snare_phase * TAU).sin() * self.snare_body_env * 0.5;
                let noise = self.next_noise() * self.snare_env * 0.55;
                let out = (body + noise) * self.snare_vel * 0.75;
                self.snare_env *= 0.9985;
                self.snare_body_env *= 0.9972;
                (out, out)
            }
            BuiltinSource::ClosedHat | BuiltinSource::OpenHat => {
                if self.hat_env < 0.0005 {
                    return (0.0, 0.0);
                }
                self.hat_p1 = (self.hat_p1 + 318.0 / sample_rate) % 1.0;
                self.hat_p2 = (self.hat_p2 + 543.0 / sample_rate) % 1.0;
                let metal = if self.hat_p1 > 0.5 { 0.35 } else { -0.35 }
                    + if self.hat_p2 > 0.5 { 0.35 } else { -0.35 };
                let raw = self.next_noise() * 0.75 + metal * 0.45;
                let hp = 0.82 * (self.hat_hp_out + raw - self.hat_hp_in);
                self.hat_hp_in = raw;
                self.hat_hp_out = hp;

                let out = hp * self.hat_env * self.hat_vel * 0.55;
                self.hat_env *= self.hat_decay;
                (out, out)
            }
            BuiltinSource::MiniSynth => {
                let mut sum_l = 0.0_f32;
                let mut sum_r = 0.0_f32;
                for v in &mut self.voices {
                    if !v.active {
                        continue;
                    }
                    if v.releasing {
                        v.env *= 0.9982;
                        if v.env < 0.0005 {
                            v.active = false;
                            continue;
                        }
                    } else {
                        v.env += (1.0 - v.env) * 0.012;
                    }

                    v.phase = (v.phase + v.freq / sample_rate) % 1.0;
                    v.sub_phase = (v.sub_phase + (v.freq * 1.005) / sample_rate) % 1.0;

                    let saw1 = v.phase * 2.0 - 1.0;
                    let saw2 = v.sub_phase * 2.0 - 1.0;
                    let sine = (v.phase * TAU).sin();
                    let sig = (sine * 0.5 + (saw1 + saw2) * 0.2) * v.env * v.vel * 0.36;

                    sum_l += sig * 0.95;
                    sum_r += sig * 1.05;
                }
                (sum_l, sum_r)
            }
        }
    }
}