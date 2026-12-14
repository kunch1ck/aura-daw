pub mod clap_ffi;
pub mod clap_host;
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
                clap.process(frames, notes, bpm, is_playing, beat_pos);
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

    pub fn open_gui(&mut self) -> Result<(), String> {
        match self {
            AnyMainPlugin::Clap(m) => m.open_gui(),
            AnyMainPlugin::Vst3(m) => m.open_gui(),
        }
    }

    pub fn tick_main_thread(&mut self) {
        if let AnyMainPlugin::Clap(m) = self {
            m.tick_main_thread();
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
    let mut list = clap_host::scan_clap_plugins();
    list.extend(vst3_host::scan_vst3_plugins());
    list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    list
}