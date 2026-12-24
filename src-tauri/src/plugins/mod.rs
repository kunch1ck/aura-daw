pub mod clap_ffi;
pub mod clap_host;
pub mod scanner;
pub mod vst3_host;
pub mod win32_window;

use clap_ffi::ClapEventNote;
use clap_host::{ClapAudioProcessor, DiscoveredPlugin, MainThreadPlugin};
use vst3_host::{Vst3AudioProcessor, Vst3MainPlugin};

pub enum AnyAudioProcessor {
    Clap(Box<ClapAudioProcessor>),
    Vst3(Box<Vst3AudioProcessor>),
}

impl AnyAudioProcessor {
    pub fn instance_id(&self) -> u64 {
        match self {
            AnyAudioProcessor::Clap(p) => p.instance_id,
            AnyAudioProcessor::Vst3(p) => p.instance_id,
        }
    }

    pub fn latency_samples(&self) -> u32 {
        match self {
            Self::Clap(c) => c.latency_samples(),
            #[cfg(has_vst3_sdk)]
            Self::Vst3(v) => v.latency_samples(),
        }
    }

    pub fn is_bypassed(&self) -> bool {
        match self {
            Self::Clap(c) => c.is_bypassed(),
            #[cfg(has_vst3_sdk)]
            Self::Vst3(v) => v.is_bypassed(),
        }
    }

    pub fn set_param_rt(&mut self, param_id: u32, value: f64) {
        match self {
            AnyAudioProcessor::Clap(p) => p.set_param_rt(param_id, value),
            AnyAudioProcessor::Vst3(p) => p.set_param_rt(param_id, value),
        }
    }

    pub fn is_bypass(&self) -> bool {
        match self {
            AnyAudioProcessor::Clap(p) => p.bypass,
            AnyAudioProcessor::Vst3(p) => p.bypass,
        }
    }

    pub fn set_bypass(&mut self, bypass: bool) {
        match self {
            AnyAudioProcessor::Clap(p) => p.bypass = bypass,
            AnyAudioProcessor::Vst3(p) => p.bypass = bypass,
        }
    }

    pub fn ensure_stopped(&mut self) {
        if let AnyAudioProcessor::Clap(p) = self {
            p.ensure_stopped();
        }
    }

    pub fn is_instrument(&self) -> bool {
        match self {
            AnyAudioProcessor::Clap(p) => p.is_instrument,
            AnyAudioProcessor::Vst3(p) => p.is_instrument,
        }
    }

    pub fn warmup(&mut self, sample_rate: f32) {
        let mut l = [0.0_f32; 512];
        let mut r = [0.0_f32; 512];
        let is_inst = self.is_instrument();
        for _ in 0..4 {
            self.process_stereo(&mut l, &mut r, &[], sample_rate, 128.0, false, 0.0, is_inst, None);
        }
    }

pub fn process_stereo(
        &mut self,
        buf_l: &mut [f32],
        buf_r: &mut [f32],
        notes: &[ClapEventNote],
        sample_rate: f32,
        bpm: f32,
        is_playing: bool,
        beat_pos: f64,
        is_instrument_mode: bool,
        loop_range: Option<(f64, f64)>,
    ) {
        if self.is_bypass() {
            return;
        }
        let frames = buf_l.len();
        match self {
            AnyAudioProcessor::Clap(clap) => {
                if is_instrument_mode {
                    clap.in_l[..frames].fill(0.0);
                    clap.in_r[..frames].fill(0.0);
                } else {
                    clap.in_l[..frames].copy_from_slice(buf_l);
                    clap.in_r[..frames].copy_from_slice(buf_r);
                }
                clap.process(frames, notes, bpm, is_playing, beat_pos, loop_range);
                if is_instrument_mode {
                    for i in 0..frames {
                        buf_l[i] += clap.out_l[i];
                        buf_r[i] += clap.out_r[i];
                    }
                } else {
                    buf_l.copy_from_slice(&clap.out_l[..frames]);
                    buf_r.copy_from_slice(&clap.out_r[..frames]);
                }
            }
            AnyAudioProcessor::Vst3(vst) => {
                if is_instrument_mode {
                    vst.in_l[..frames].fill(0.0);
                    vst.in_r[..frames].fill(0.0);
                } else {
                    vst.in_l[..frames].copy_from_slice(buf_l);
                    vst.in_r[..frames].copy_from_slice(buf_r);
                }
                vst.process(frames, notes, sample_rate, bpm, is_playing, beat_pos);
                if is_instrument_mode {
                    for i in 0..frames {
                        buf_l[i] += vst.out_l[i];
                        buf_r[i] += vst.out_r[i];
                    }
                } else {
                    buf_l.copy_from_slice(&vst.out_l[..frames]);
                    buf_r.copy_from_slice(&vst.out_r[..frames]);
                }
            }
        }
    }
}
    
pub enum AnyMainPlugin {
    Clap(MainThreadPlugin),
    Vst3(Vst3MainPlugin),
}

impl AnyMainPlugin {
    pub fn load_on_main_thread(
        instance_id: u64,
        format: &str,
        path: &str,
        plugin_id: &str,
        name: &str,
        is_instrument: bool,
        sample_rate: u32,
    ) -> Result<(Self, AnyAudioProcessor), String> {
        if format.eq_ignore_ascii_case("VST3") {
            let (m, p) = Vst3MainPlugin::load_on_main_thread(
                instance_id,
                path,
                plugin_id,
                name,
                is_instrument,
                sample_rate,
            )?;
            Ok((AnyMainPlugin::Vst3(m), AnyAudioProcessor::Vst3(Box::new(p))))
        } else {
            let (m, p) = MainThreadPlugin::load_on_main_thread(
                instance_id,
                path,
                plugin_id,
                name,
                is_instrument,
                sample_rate,
            )?;
            Ok((AnyMainPlugin::Clap(m), AnyAudioProcessor::Clap(Box::new(p))))
        }
    }

    pub fn poll_last_touched(&mut self) -> Option<(u32, String, f64)> {
        match self {
            AnyMainPlugin::Vst3(m) => m.poll_last_touched(),
            AnyMainPlugin::Clap(m) => m.poll_last_touched(),
        }
    }

    pub fn open_gui(&mut self) -> Result<win32_window::PluginGuiInfo, String> {
        match self {
            AnyMainPlugin::Clap(m) => m.open_gui(),
            AnyMainPlugin::Vst3(m) => m.open_gui(),
        }
    }

    pub fn set_sample_rate(&self, sample_rate: u32) -> bool {
        match self {
            AnyMainPlugin::Clap(m) => m.set_sample_rate(sample_rate),
            AnyMainPlugin::Vst3(m) => m.set_sample_rate(sample_rate),
        }
    }

    pub fn tick_main_thread(&mut self) {
        match self {
            AnyMainPlugin::Clap(m) => m.tick_main_thread(),
            AnyMainPlugin::Vst3(m) => m.tick_main_thread(),
        }
    }

    pub fn get_state_b64(&self) -> Option<String> {
        let bytes = match self {
            AnyMainPlugin::Clap(m) => m.get_state(),
            AnyMainPlugin::Vst3(m) => m.get_state(),
        }?;
        Some(b64_encode(&bytes))
    }

    pub fn set_state_b64(&self, b64: &str) -> bool {
        let Some(bytes) = b64_decode(b64) else {
            return false;
        };
        match self {
            AnyMainPlugin::Clap(m) => m.set_state(&bytes),
            AnyMainPlugin::Vst3(m) => m.set_state(&bytes),
        }
    }

    pub fn shutdown_on_main_thread(self) {
        match self {
            AnyMainPlugin::Clap(m) => m.shutdown_on_main_thread(),
            AnyMainPlugin::Vst3(m) => m.shutdown_on_main_thread(),
        }
    }
}

pub fn scan_all_plugins() -> Vec<DiscoveredPlugin> {
    scanner::scan_all_plugins_safe(false)
}

pub fn run_scan_worker() {
    scanner::run_scan_worker();
}

pub fn b64_encode(data: &[u8]) -> String {
    const TBL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TBL[((n >> 18) & 63) as usize] as char);
        out.push(TBL[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TBL[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TBL[(n & 63) as usize] as char } else { '=' });
    }
    out
}

pub fn b64_decode(input: &str) -> Option<Vec<u8>> {
    fn val(b: u8) -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some((b - b'A') as u32),
            b'a'..=b'z' => Some((b - b'a' + 26) as u32),
            b'0'..=b'9' => Some((b - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if bytes.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for chunk in bytes.chunks_exact(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        let c = if chunk[2] == b'=' { 0 } else { val(chunk[2])? };
        let d = if chunk[3] == b'=' { 0 } else { val(chunk[3])? };
        let n = (a << 18) | (b << 12) | (c << 6) | d;
        out.push(((n >> 16) & 0xFF) as u8);
        if chunk[2] != b'=' {
            out.push(((n >> 8) & 0xFF) as u8);
        }
        if chunk[3] != b'=' {
            out.push((n & 0xFF) as u8);
        }
    }
    Some(out)
}