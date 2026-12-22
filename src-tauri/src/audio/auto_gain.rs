use std::collections::HashMap;
use std::f32::consts::TAU;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use super::builtin_fx::{ParametricEqDsp, SpatialReverbDsp};
use super::decoder::{DecodedAudio, SampleCache};
use super::dsp_test::ChannelDsp;
use super::modulation::{pan_gains, ChannelStripDsp, RtStripParams};
use super::protocol::{BuiltinSource, DeviceConfigDto, ProjectSnapshotDto, MAX_MIXER_TRACKS};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AutoGainRole {
    Auto,
    Drums,
    Bass,
    LeadSolo,
    Backing,
}

impl Default for AutoGainRole {
    fn default() -> Self {
        Self::Auto
    }
}

#[derive(Clone, Copy)]
pub struct AutoGainTracker {
    lp_state: f32,
    hp_prev_in: f32,
    hp_prev_out: f32,
    low_e: f32,
    mid_e: f32,
    high_e: f32,
    gated_rms: f32,
    crest_avg: f32,
    solo_peak_env: f32,
    solo_activity: f32,
    peak_guard: f32,
    cur_gain: f32,
    has_measured: bool,
}

impl AutoGainTracker {
    pub const fn new() -> Self {
        Self {
            lp_state: 0.0,
            hp_prev_in: 0.0,
            hp_prev_out: 0.0,
            low_e: 0.0,
            mid_e: 0.0,
            high_e: 0.0,
            gated_rms: 0.0,
            crest_avg: 2.5,
            solo_peak_env: 0.0,
            solo_activity: 0.0,
            peak_guard: 1.0,
            cur_gain: 1.0,
            has_measured: false,
        }
    }

    pub fn reset(&mut self) {
        *self = Self::new();
    }

    pub fn reset_gain_keep_meter(&mut self) {
        self.cur_gain = 1.0;
        self.peak_guard = 1.0;
        self.solo_activity = 0.0;
        self.solo_peak_env = 0.0;
    }

    #[inline]
    pub fn gated_rms(&self) -> f32 {
        self.gated_rms
    }

    #[inline]
    pub fn solo_activity(&self) -> f32 {
        self.solo_activity
    }

    #[inline]
    fn classify_target_db(&self, role: AutoGainRole) -> (f32, bool) {
        let total = (self.low_e + self.mid_e + self.high_e).max(1e-9);
        let low_r = self.low_e / total;
        let high_r = self.high_e / total;

        match role {
            AutoGainRole::Drums => {
                if high_r > 0.36 {
                    (-23.0, true) // Hats / Cymbals
                } else {
                    (-15.5, true) // Kick / Snare
                }
            }
            AutoGainRole::Bass => (-16.5, true),
            AutoGainRole::LeadSolo => (-15.0, false),
            AutoGainRole::Backing => (-20.0, false),
            AutoGainRole::Auto => {
                if low_r > 0.42 && self.crest_avg > 2.65 {
                    (-15.5, true) // Kick
                } else if low_r > 0.42 {
                    (-16.5, true) // Bass / Sub
                } else if high_r > 0.38 {
                    (-23.5, true) // Open/Closed Hats, Shakers, Cymbals (не выпирают!)
                } else if self.crest_avg > 3.1 {
                    (-16.0, true) // Snare / Pluck
                } else {
                    (-16.8, false) // Synth / Guitar / Keys
                }
            }
        }
    }

    #[inline]
    fn analyze_block(
        &mut self,
        role: AutoGainRole,
        buf_l: &[f32],
        buf_r: &[f32],
        sample_rate: f32,
    ) -> (f32, f32, f32) {
        let frames = buf_l.len().min(buf_r.len());
        if frames == 0 {
            return (0.0, 0.0, 0.01);
        }
        let sr = sample_rate.max(44100.0);
        let dt = frames as f32 / sr;
        let lp_c = 1.0 - (-TAU * 180.0 / sr).exp();
        let hp_c = (-TAU * 2200.0 / sr).exp();

        let mut sum_sq = 0.0_f32;
        let mut low_sq = 0.0_f32;
        let mut high_sq = 0.0_f32;
        let mut block_peak = 0.0_f32;

        for i in 0..frames {
            let l = buf_l[i];
            let r = buf_r[i];
            let mono = (l + r) * 0.5;
            block_peak = block_peak.max(l.abs().max(r.abs()));
            sum_sq += mono * mono;

            self.lp_state += (mono - self.lp_state) * lp_c;
            let hp = hp_c * (self.hp_prev_out + mono - self.hp_prev_in);
            self.hp_prev_in = mono;
            self.hp_prev_out = hp;

            low_sq += self.lp_state * self.lp_state;
            high_sq += hp * hp;
        }
        if self.lp_state.abs() < 1e-20 {
            self.lp_state = 0.0;
        }
        if self.hp_prev_out.abs() < 1e-20 {
            self.hp_prev_out = 0.0;
        }

        let inv_n = 1.0 / frames as f32;
        let block_rms = (sum_sq * inv_n).sqrt();
        let block_low = (low_sq * inv_n).sqrt();
        let block_high = (high_sq * inv_n).sqrt();
        let mid_sq = (sum_sq - low_sq - high_sq).max(0.0);
        let block_mid = (mid_sq * inv_n).sqrt();

        // Перцептивная громкость (с поправкой на чувствительность слуха к ВЧ и сабу)
        let weighted_sq = low_sq * 0.56 + mid_sq * 1.0 + high_sq * 2.4;
        let block_perc_rms = (weighted_sq * inv_n).sqrt();

        // Noise/Silence Gate (-48 dBFS): паузы не задирают гейн
        if block_rms > 0.004 {
            let att_c = 1.0 - (-dt / 0.45).exp();
            let rel_c = 1.0 - (-dt / 1.40).exp();
            let rms_c = if block_perc_rms > self.gated_rms {
                att_c
            } else {
                rel_c
            };

            if !self.has_measured {
                self.gated_rms = block_perc_rms;
                self.low_e = block_low;
                self.mid_e = block_mid;
                self.high_e = block_high;
                self.has_measured = true;
            } else {
                self.gated_rms += (block_perc_rms - self.gated_rms) * rms_c;
                let spec_c = 1.0 - (-dt / 0.40).exp();
                self.low_e += (block_low - self.low_e) * spec_c;
                self.mid_e += (block_mid - self.mid_e) * spec_c;
                self.high_e += (block_high - self.high_e) * spec_c;
                let inst_crest = (block_peak / block_rms.max(1e-5)).clamp(1.2, 8.0);
                self.crest_avg += (inst_crest - self.crest_avg) * spec_c;
            }
        }

        // Адаптивный детектор Solo: не залипает на длинном хвосте ревера (ValhallaShimmer и т.п.)
        if role == AutoGainRole::LeadSolo {
            if block_rms > self.solo_peak_env {
                let pk_att = 1.0 - (-dt / 0.06).exp();
                self.solo_peak_env += (block_rms - self.solo_peak_env) * pk_att;
            } else {
                let pk_rel = 1.0 - (-dt / 2.20).exp();
                self.solo_peak_env += (block_rms - self.solo_peak_env) * pk_rel;
            }

            let active_thresh = (self.solo_peak_env * 0.28).max(0.014);
            let target_solo = if block_rms > active_thresh { 1.0 } else { 0.0 };
            let solo_c = if target_solo > self.solo_activity {
                1.0 - (-dt / 0.12).exp()
            } else {
                1.0 - (-dt / 0.65).exp()
            };
            self.solo_activity += (target_solo - self.solo_activity) * solo_c;
        } else {
            self.solo_activity = 0.0;
            self.solo_peak_env = 0.0;
        }

        (block_rms, block_peak, dt)
    }

    pub fn measure_only(&mut self, buf_l: &[f32], buf_r: &[f32], sample_rate: f32) {
        let _ = self.analyze_block(AutoGainRole::Auto, buf_l, buf_r, sample_rate);
        self.cur_gain = 1.0;
        self.peak_guard = 1.0;
    }

    pub fn process_block(
        &mut self,
        role: AutoGainRole,
        buf_l: &mut [f32],
        buf_r: &mut [f32],
        sample_rate: f32,
        active_sources: usize,
        mix_solo_presence: f32,
    ) -> f32 {
        let frames = buf_l.len().min(buf_r.len());
        if frames == 0 {
            return self.cur_gain;
        }

        let (_block_rms, block_peak, dt) = self.analyze_block(role, buf_l, buf_r, sample_rate);
        let (base_target_db, is_rhythmic_anchor) = self.classify_target_db(role);

        // Мягкий запас под плотность микса (не душит припев)
        let n_act = active_sources.max(1) as f32;
        let density_trim_db = -1.1 * n_act.log2().min(2.6);

        // Деликатный Solo Spotlight: выделяет лид, оставляя ударные и бас плотными
        let solo_trim_db = if mix_solo_presence > 0.01 {
            if role == AutoGainRole::LeadSolo {
                1.4 * mix_solo_presence
            } else if role == AutoGainRole::Backing
                || (role == AutoGainRole::Auto && !is_rhythmic_anchor)
            {
                -1.8 * mix_solo_presence
            } else {
                0.0
            }
        } else {
            0.0
        };

        let target_db = base_target_db + density_trim_db + solo_trim_db;
        let target_rms = 10.0_f32.powf(target_db / 20.0);

        let max_boost = if role == AutoGainRole::LeadSolo {
            1.88 // +5.5 dB макс для соло
        } else {
            1.58 // +4.0 dB макс для обычных дорожек (не вытаскивает тихий шум/перкуссию на +8 дБ)
        };
        let min_cut = 0.38; // -8.4 dB макс срез (плотные синты не проваливаются в тишину)

        let desired = if !self.has_measured || self.gated_rms < 0.0008 {
            1.0
        } else {
            (target_rms / self.gated_rms).clamp(min_cut, max_boost)
        };

        // Защита от клиппинга выше -1.4 dBFS
        if block_peak > 1e-4 && block_peak * desired > 0.85 {
            let max_safe = (0.85 / block_peak).max(0.2);
            self.peak_guard = self.peak_guard.min((max_safe / desired.max(0.01)).clamp(0.25, 1.0));
        } else {
            let guard_rel = 1.0 - (-dt / 1.2).exp();
            self.peak_guard += (1.0 - self.peak_guard) * guard_rel;
        }

        let final_target = (desired * self.peak_guard).clamp(min_cut, max_boost);
        let slew_c = if final_target < self.cur_gain {
            1.0 - (-dt / 0.14).exp()
        } else {
            1.0 - (-dt / 0.70).exp()
        };

        let g0 = self.cur_gain;
        let g1 = g0 + (final_target - g0) * slew_c;
        let step = (g1 - g0) / frames as f32;

        for i in 0..frames {
            let g = g0 + step * i as f32;
            buf_l[i] *= g;
            buf_r[i] *= g;
        }
        self.cur_gain = g1;
        g1
    }
}

/// Быстрый оффлайн-анализатор бита/песни: симулирует до 16 долей активного паттерна или плейлиста
/// и подбирает сбалансированные позиции фейдеров микшера с защитой Master от перегруза.
pub fn analyze_beat_auto_mix(
    snap: &ProjectSnapshotDto,
    samples: &SampleCache,
    live_rms_fallback: &[f32],
) -> Vec<(usize, f32)> {
    const SIM_SR: f32 = 24000.0;
    const BLOCK: usize = 64;

    let mix_len = snap.mixer_tracks.len().clamp(1, MAX_MIXER_TRACKS);
    let bpm = snap.bpm.clamp(20.0, 300.0);
    let beats_per_sample = (bpm as f64) / (60.0 * SIM_SR as f64);

    let (win_start, win_end) = if !snap.song_mode {
        let len = snap
            .patterns
            .iter()
            .find(|p| p.id == snap.active_pattern_id)
            .map(|p| p.compute_length_beats())
            .unwrap_or(4.0)
            .clamp(4.0, 16.0);
        (0.0, len)
    } else {
        let mut earliest = f64::MAX;
        let mut latest = 0.0_f64;
        for c in &snap.clips {
            earliest = earliest.min(c.start_beat);
            latest = latest.max(c.start_beat + c.duration_beats);
        }
        for ac in &snap.audio_clips {
            earliest = earliest.min(ac.start_beat);
            latest = latest.max(ac.start_beat + ac.duration_beats);
        }
        if earliest == f64::MAX {
            (0.0, 8.0)
        } else {
            let s = earliest.max(0.0);
            let e = latest.min(s + 16.0).max(s + 4.0);
            (s, e)
        }
    };

    let total_samples =
        (((win_end - win_start) / beats_per_sample).ceil() as usize).clamp(1024, 480_000);

    let mut ch_notes: Vec<Vec<(usize, u8, f32, usize)>> = vec![Vec::new(); snap.channels.len()];
    if !snap.song_mode {
        if let Some(pat) = snap.patterns.iter().find(|p| p.id == snap.active_pattern_id) {
            for (ch_idx, notes) in pat.channel_notes.iter().enumerate() {
                if ch_idx >= snap.channels.len() {
                    break;
                }
                for n in notes {
                    if n.start_beat >= win_start && n.start_beat < win_end {
                        let on_s = ((n.start_beat - win_start) / beats_per_sample) as usize;
                        let dur_s = ((n.duration.max(0.05)) / beats_per_sample) as usize;
                        ch_notes[ch_idx].push((
                            on_s,
                            n.key,
                            n.velocity.clamp(0.05, 1.0),
                            on_s + dur_s.max(24),
                        ));
                    }
                }
            }
        }
    } else {
        for clip in &snap.clips {
            let c_end = clip.start_beat + clip.duration_beats;
            let ov_a = win_start.max(clip.start_beat);
            let ov_b = win_end.min(c_end);
            if ov_a >= ov_b {
                continue;
            }
            let Some(pat) = snap.patterns.iter().find(|p| p.id == clip.pattern_id) else {
                continue;
            };
            let pat_len = pat.compute_length_beats();
            let off = clip.offset_beats.max(0.0);
            for (ch_idx, notes) in pat.channel_notes.iter().enumerate() {
                if ch_idx >= snap.channels.len() || notes.is_empty() {
                    continue;
                }
                let local_start = off + (ov_a - clip.start_beat);
                let local_end = off + (ov_b - clip.start_beat);
                let rep0 = (local_start / pat_len).floor() as usize;
                let rep1 = (local_end / pat_len).floor() as usize;
                for rep in rep0..=rep1 {
                    let rep_base = rep as f64 * pat_len;
                    for n in notes {
                        let abs_local = rep_base + n.start_beat;
                        if abs_local >= local_start && abs_local < local_end {
                            let song_b = clip.start_beat + (abs_local - off);
                            if song_b >= win_start && song_b < win_end {
                                let on_s = ((song_b - win_start) / beats_per_sample) as usize;
                                let dur_s = ((n.duration.min(local_end - abs_local).max(0.05))
                                    / beats_per_sample)
                                    as usize;
                                ch_notes[ch_idx].push((
                                    on_s,
                                    n.key,
                                    n.velocity.clamp(0.05, 1.0),
                                    on_s + dur_s.max(24),
                                ));
                            }
                        }
                    }
                }
            }
        }
    }

    let mut ch_dsps: Vec<ChannelDsp> = (0..snap.channels.len())
        .map(|i| ChannelDsp::new(i as u32 + 1))
        .collect();
    let mut ch_samples: Vec<Option<Arc<DecodedAudio>>> = snap
        .channels
        .iter()
        .map(|c| c.sample_path.as_deref().and_then(|p| samples.get_or_decode(p).ok()))
        .collect();
    for (i, ch) in snap.channels.iter().enumerate() {
        if ch.source != BuiltinSource::Sampler {
            ch_samples[i] = None;
        }
    }

    let mut decoded_clips: Vec<(usize, f64, f64, f64, f32, f32, Arc<DecodedAudio>)> = Vec::new();
    if snap.song_mode {
        let mut cache_map: HashMap<&str, Arc<DecodedAudio>> = HashMap::new();
        for ac in &snap.audio_clips {
            let c_end = ac.start_beat + ac.duration_beats;
            if c_end <= win_start || ac.start_beat >= win_end {
                continue;
            }
            if let Some(dec) = cache_map
                .get(ac.file_path.as_str())
                .cloned()
                .or_else(|| samples.get_or_decode(&ac.file_path).ok())
            {
                cache_map.insert(ac.file_path.as_str(), Arc::clone(&dec));
                decoded_clips.push((
                    ac.mixer_track.min(mix_len - 1),
                    ac.start_beat,
                    c_end,
                    ac.offset_beats.max(0.0),
                    ac.volume.clamp(0.0, 1.5),
                    2.0_f32.powf(ac.pitch_cents / 1200.0),
                    dec,
                ));
            }
        }
    }

    let mut trackers = vec![AutoGainTracker::new(); mix_len];
    let mut strips: Vec<ChannelStripDsp> = snap
        .mixer_tracks
        .iter()
        .map(|mt| ChannelStripDsp::new(&mt.strip))
        .collect();
    let strip_params: Vec<RtStripParams> = snap
        .mixer_tracks
        .iter()
        .map(|mt| RtStripParams::from(&mt.strip))
        .collect();

    let mut eq_chains: Vec<Vec<ParametricEqDsp>> = (0..mix_len).map(|_| Vec::new()).collect();
    let mut rev_chains: Vec<Vec<SpatialReverbDsp>> = (0..mix_len).map(|_| Vec::new()).collect();
    for (m_idx, mt) in snap.mixer_tracks.iter().take(mix_len).enumerate() {
        for fx in &mt.fx_chain {
            match fx.config {
                DeviceConfigDto::VisualEq { bands } => {
                    let mut eq = ParametricEqDsp::new(fx.instance_id, bands, SIM_SR);
                    eq.bypass = fx.bypass;
                    eq_chains[m_idx].push(eq);
                }
                DeviceConfigDto::SpatialReverb { size, mix, damp } => {
                    let mut rev = SpatialReverbDsp::new(fx.instance_id, size, mix, damp, SIM_SR);
                    rev.bypass = fx.bypass;
                    rev_chains[m_idx].push(rev);
                }
                DeviceConfigDto::PluginFx { .. } => {}
            }
        }
    }

    let mut track_peaks = vec![0.0_f32; mix_len];
    let mut ch_note_cursors = vec![0usize; snap.channels.len()];
    let mut ch_active_offs: Vec<Vec<(usize, u8)>> = vec![Vec::new(); snap.channels.len()];

    for c_notes in &mut ch_notes {
        c_notes.sort_by_key(|x| x.0);
    }

    let mut bufs_l = vec![vec![0.0_f32; BLOCK]; mix_len];
    let mut bufs_r = vec![vec![0.0_f32; BLOCK]; mix_len];

    let num_blocks = (total_samples + BLOCK - 1) / BLOCK;
    let mut block_peaks_per_track = vec![Vec::with_capacity(num_blocks); mix_len];

    let mut s_idx = 0usize;
    while s_idx < total_samples {
        let chunk = (total_samples - s_idx).min(BLOCK);
        for m in 0..mix_len {
            bufs_l[m][..chunk].fill(0.0);
            bufs_r[m][..chunk].fill(0.0);
        }

        for (ch_idx, ch) in snap.channels.iter().enumerate() {
            if ch.mute {
                continue;
            }
            let target_mix = ch.mixer_track.min(mix_len - 1);
            let (pl, pr) = pan_gains(ch.pan);
            let gl = ch.volume * pl;
            let gr = ch.volume * pr;

            for i in 0..chunk {
                let abs_s = s_idx + i;
                while ch_note_cursors[ch_idx] < ch_notes[ch_idx].len()
                    && ch_notes[ch_idx][ch_note_cursors[ch_idx]].0 <= abs_s
                {
                    let (_, key, vel, off_s) = ch_notes[ch_idx][ch_note_cursors[ch_idx]];
                    ch_dsps[ch_idx].trigger(ch.source, key, vel);
                    ch_active_offs[ch_idx].push((off_s, key));
                    ch_note_cursors[ch_idx] += 1;
                }
                ch_active_offs[ch_idx].retain(|&(off_s, key)| {
                    if abs_s >= off_s {
                        ch_dsps[ch_idx].release(ch.source, key);
                        false
                    } else {
                        true
                    }
                });

                let (l, r) = ch_dsps[ch_idx].render_sample(
                    ch.source,
                    ch_samples[ch_idx].as_ref(),
                    SIM_SR,
                );
                bufs_l[target_mix][i] += l * gl;
                bufs_r[target_mix][i] += r * gr;
            }
        }

        for &(target_mix, c_start, c_end, off_b, vol, pitch, ref dec) in &decoded_clips {
            let src_len = dec.left.len();
            if src_len == 0 {
                continue;
            }
            for i in 0..chunk {
                let b = win_start + ((s_idx + i) as f64) * beats_per_sample;
                if b >= c_start && b < c_end {
                    let elapsed = (off_b + (b - c_start)) * 60.0 / bpm as f64;
                    let pos = elapsed * dec.sample_rate as f64 * pitch as f64;
                    let idx0 = pos as usize;
                    if idx0 < src_len {
                        let frac = (pos - idx0 as f64) as f32;
                        let idx1 = (idx0 + 1).min(src_len - 1);
                        let l = dec.left[idx0] + (dec.left[idx1] - dec.left[idx0]) * frac;
                        let r = dec.right[idx0] + (dec.right[idx1] - dec.right[idx0]) * frac;
                        bufs_l[target_mix][i] += l * vol;
                        bufs_r[target_mix][i] += r * vol;
                    }
                }
            }
        }

        let beat_now = win_start + (s_idx as f64) * beats_per_sample;
        for m_idx in 1..mix_len {
            let mt = &snap.mixer_tracks[m_idx];
            if mt.mute {
                block_peaks_per_track[m_idx].push(0.0);
                continue;
            }
            for eq in &mut eq_chains[m_idx] {
                eq.process_in_place(&mut bufs_l[m_idx][..chunk], &mut bufs_r[m_idx][..chunk]);
            }
            for rev in &mut rev_chains[m_idx] {
                rev.process_in_place(&mut bufs_l[m_idx][..chunk], &mut bufs_r[m_idx][..chunk]);
            }
            let sp = strip_params[m_idx];
            strips[m_idx].process_audio(
                &mut bufs_l[m_idx][..chunk],
                &mut bufs_r[m_idx][..chunk],
                SIM_SR,
                sp.filter_enabled,
                sp.filter_is_hp,
                sp.filter_cutoff,
                sp.filter_reso,
                sp.mono_bass,
                sp.mono_bass_hz,
                sp.stereo_width,
                sp.drive,
                1.0,
                mt.pan,
                &sp.tremolo,
                true,
                beat_now,
                bpm,
            );

            let mut pk = 0.0_f32;
            for i in 0..chunk {
                pk = pk.max(bufs_l[m_idx][i].abs().max(bufs_r[m_idx][i].abs()));
            }
            track_peaks[m_idx] = track_peaks[m_idx].max(pk);
            block_peaks_per_track[m_idx].push(pk);
            trackers[m_idx].measure_only(
                &bufs_l[m_idx][..chunk],
                &bufs_r[m_idx][..chunk],
                SIM_SR,
            );
        }

        s_idx += chunk;
    }

    let mut active_count = 0usize;
    let mut measured_rms = vec![0.0_f32; mix_len];
    for m_idx in 1..mix_len {
        let mut r = trackers[m_idx].gated_rms();
        let mut pk = track_peaks[m_idx];
        if r <= 0.0008 && m_idx < live_rms_fallback.len() && live_rms_fallback[m_idx] > 0.002 {
            let cur_fader = snap.mixer_tracks[m_idx].volume.max(0.05);
            r = live_rms_fallback[m_idx] / cur_fader;
            pk = (r * 2.5).min(1.0);
        }
        measured_rms[m_idx] = r;
        track_peaks[m_idx] = pk;
        if r > 0.0008 {
            active_count += 1;
        }
    }

    if active_count == 0 {
        return Vec::new();
    }

    let density_trim_db = -1.1 * (active_count as f32).log2().min(2.6);
    let mut ideal_vols = vec![None; mix_len];

    for m_idx in 1..mix_len {
        let r = measured_rms[m_idx];
        if r <= 0.0008 {
            continue;
        }
        let mt = &snap.mixer_tracks[m_idx];
        let (base_db, is_anchor) = trackers[m_idx].classify_target_db(mt.auto_gain_role);
        let solo_boost = if mt.auto_gain_role == AutoGainRole::LeadSolo {
            1.4
        } else if mt.auto_gain_role == AutoGainRole::Backing && !is_anchor {
            -1.6
        } else {
            0.0
        };
        let target_rms = 10.0_f32.powf((base_db + density_trim_db + solo_boost) / 20.0);
        let mut vol = (target_rms / r).clamp(0.35, 1.25);

        let pk = track_peaks[m_idx];
        if pk > 1e-4 && pk * vol > 0.85 {
            vol = (0.85 / pk).clamp(0.20, 1.25);
        }
        ideal_vols[m_idx] = Some(vol);
    }

    let mut est_master_peak = 0.0_f32;
    for b_idx in 0..num_blocks {
        let mut sum_l2 = 0.0_f32;
        for m_idx in 1..mix_len {
            if let Some(v) = ideal_vols[m_idx] {
                let p = block_peaks_per_track[m_idx].get(b_idx).copied().unwrap_or(0.0);
                sum_l2 += (p * v) * (p * v);
            }
        }
        est_master_peak = est_master_peak.max(sum_l2.sqrt() * 1.22);
    }
    if est_master_peak > 0.80 {
        let scale = (0.80 / est_master_peak).clamp(0.45, 1.0);
        for v_opt in ideal_vols.iter_mut().flatten() {
            *v_opt = (*v_opt * scale).clamp(0.20, 1.25);
        }
    }

    let mut out = Vec::new();
    for (m_idx, v_opt) in ideal_vols.into_iter().enumerate().skip(1) {
        if let Some(v) = v_opt {
            out.push((m_idx, (v * 100.0).round() / 100.0));
        }
    }
    out
}