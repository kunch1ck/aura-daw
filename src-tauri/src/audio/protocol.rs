use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;

use super::builtin_fx::{ParametricEqDsp, SpatialReverbDsp};
use super::decoder::DecodedAudio;
use super::modulation::{ChannelStripConfig, ModWireDto};
use crate::plugins::AnyAudioProcessor;

pub const MAX_CHANNELS: usize = 32;
pub const MAX_MIXER_TRACKS: usize = 48; // 0 = Master, 1..47 = Inserts / Sends / Buses
pub const MAX_STEPS: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum BuiltinSource {
    None,
    Kick,
    Snare,
    ClosedHat,
    OpenHat,
    MiniSynth,
    Sampler,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PianoNote {
    pub id: u64,
    pub start_beat: f64,
    pub duration: f64,
    pub key: u8,
    pub velocity: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatternData {
    pub id: usize,
    pub name: String,
    pub color: String,
    pub channel_notes: Vec<Vec<PianoNote>>,
}

impl PatternData {
    pub fn compute_length_beats(&self) -> f64 {
        let mut max_end = 0.0_f64;
        for notes in &self.channel_notes {
            for n in notes {
                let end = n.start_beat + n.duration;
                if end > max_end {
                    max_end = end;
                }
            }
        }
        if max_end <= 0.0001 {
            return 4.0;
        }
        let bars = ((max_end - 1e-5) / 4.0).ceil().max(1.0);
        bars * 4.0
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PlaylistClip {
    pub id: u64,
    pub pattern_id: usize,
    pub lane: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioClipDto {
    pub id: u64,
    pub name: String,
    pub file_path: String,
    pub lane: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
    pub color: String,
    #[serde(default)]
    pub mixer_track: usize,
    #[serde(default = "default_audio_clip_vol")]
    pub volume: f32,
    #[serde(default)]
    pub pitch_cents: f32,
    pub peaks_min: Vec<f32>,
    pub peaks_max: Vec<f32>,
    pub peaks_rms: Vec<f32>,
}

fn default_audio_clip_vol() -> f32 {
    0.85
}

#[derive(Clone)]
pub struct RtAudioClip {
    pub lane: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
    pub mixer_track: usize,
    pub volume: f32,
    pub pitch_cents: f32,
    pub audio: Arc<DecodedAudio>,
}

#[derive(Clone)]
pub struct ArrangementSnapshot {
    pub patterns: Vec<PatternData>,
    pub clips: Vec<PlaylistClip>,
    pub audio_clips: Vec<RtAudioClip>,
}

impl ArrangementSnapshot {
    pub fn compute_song_length_beats(&self) -> f64 {
        let mut max_end = 4.0_f64;
        for c in &self.clips {
            let end = c.start_beat + c.duration_beats;
            if end > max_end {
                max_end = end;
            }
        }
        for ac in &self.audio_clips {
            let end = ac.start_beat + ac.duration_beats;
            if end > max_end {
                max_end = end;
            }
        }
        let bars = ((max_end - 1e-5) / 4.0).ceil().max(1.0);
        bars * 4.0
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct EqBandDto {
    pub freq: f32,
    pub gain_db: f32,
    pub q: f32,
    pub enabled: bool,
}

pub fn default_eq_bands() -> [EqBandDto; 4] {
    [
        EqBandDto { freq: 90.0, gain_db: 0.0, q: 0.85, enabled: true },
        EqBandDto { freq: 420.0, gain_db: 0.0, q: 1.2, enabled: true },
        EqBandDto { freq: 2400.0, gain_db: 0.0, q: 1.2, enabled: true },
        EqBandDto { freq: 9500.0, gain_db: 0.0, q: 0.85, enabled: true },
    ]
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum DeviceConfigDto {
    PluginFx {
        format: String,
        #[serde(default)]
        path: String,
        #[serde(default)]
        plugin_id: String,
        #[serde(default)]
        state_b64: Option<String>,
    },
    VisualEq { bands: [EqBandDto; 4] },
    SpatialReverb { size: f32, mix: f32, damp: f32 },
}

pub enum TrackDevice {
    Plugin(AnyAudioProcessor),
    Eq(Box<ParametricEqDsp>),
    Reverb(Box<SpatialReverbDsp>),
}

impl TrackDevice {
    pub fn instance_id(&self) -> u64 {
        match self {
            TrackDevice::Plugin(p) => p.instance_id(),
            TrackDevice::Eq(e) => e.instance_id,
            TrackDevice::Reverb(r) => r.instance_id,
        }
    }

    pub fn set_bypass(&mut self, bypass: bool) {
        match self {
            TrackDevice::Plugin(p) => p.set_bypass(bypass),
            TrackDevice::Eq(e) => e.bypass = bypass,
            TrackDevice::Reverb(r) => r.bypass = bypass,
        }
    }

    pub fn ensure_stopped(&mut self) {
        if let TrackDevice::Plugin(p) = self {
            p.ensure_stopped();
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct MixerRouteDto {
    pub target_id: usize,
    pub amount: f32,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct LastTouchedDto {
    pub instance_id: u64,
    pub plugin_name: String,
    pub param_id: u32,
    pub param_name: String,
    pub value: f64,
}

pub enum AudioCommand {
    ResetEngine,
    SetPlaying(bool),
    SetSongMode(bool),
    SetActivePattern(usize),
    SetBpm(f32),
    SetMasterGain(f32),
    ResetPlayhead,
    SeekBeats(f64),

    PlayPreview(Arc<DecodedAudio>),
    StopPreview,

    AddChannel {
        channel_id: usize,
        source: BuiltinSource,
        mixer_track: usize,
    },
    RemoveChannel {
        channel_id: usize,
    },
    SetChannelMix {
        channel_id: usize,
        volume: f32,
        pan: f32,
        mute: bool,
        solo: bool,
        mixer_track: usize,
    },
    SetChannelSource {
        channel_id: usize,
        source: BuiltinSource,
    },
    SetChannelSample {
        channel_id: usize,
        sample: Option<Arc<DecodedAudio>>,
    },
    SetChannelInstrument {
        channel_id: usize,
        instrument: Option<AnyAudioProcessor>,
    },
    SetActiveMixerCount(usize),
    ConfigureMixerTrack {
        mixer_id: usize,
        is_send: bool,
        routes: Vec<MixerRouteDto>,
    },
    RemoveMixerTrack {
        mixer_id: usize,
    },
    SetMixerTrackMix {
        mixer_id: usize,
        volume: f32,
        pan: f32,
        mute: bool,
        solo: bool,
    },
    SetMixerRoutes {
        mixer_id: usize,
        routes: Vec<MixerRouteDto>,
    },
    SetChannelStrip {
        mixer_id: usize,
        config: Box<ChannelStripConfig>,
    },
    SetModWires(Box<Vec<ModWireDto>>),
    SetArrangement(Box<ArrangementSnapshot>),

    NoteOn {
        channel_id: usize,
        key: u8,
        velocity: f32,
    },
    NoteOff {
        channel_id: usize,
        key: u8,
    },

    InsertFx {
        mixer_id: usize,
        device: TrackDevice,
    },
    ReplaceFx {
        mixer_id: usize,
        index: usize,
        device: TrackDevice,
    },
    MoveFx {
        mixer_id: usize,
        from_idx: usize,
        to_idx: usize,
    },
    RemoveFx {
        instance_id: u64,
    },
    SetFxBypass {
        instance_id: u64,
        bypass: bool,
    },
    UpdateEq {
        instance_id: u64,
        bands: [EqBandDto; 4],
    },
    UpdateReverb {
        instance_id: u64,
        size: f32,
        mix: f32,
        damp: f32,
    },
}

pub struct TelemetryAtomics {
    pub is_playing: AtomicBool,
    pub song_mode: AtomicBool,
    pub inspected_mixer_id: AtomicUsize,
    pub plugins_suspended: AtomicBool,
    pub in_audio_callback: AtomicBool,
    pub sample_rate: AtomicU32,
    pub buffer_size: AtomicU32,
    pub latency_ms_bits: AtomicU32,
    pub cpu_load_bits: AtomicU32,
    pub peak_l_bits: AtomicU32,
    pub peak_r_bits: AtomicU32,
    pub playhead_beats_bits: AtomicU64,
    pub current_step: AtomicI32,
    pub channel_peaks_bits: [AtomicU32; MAX_CHANNELS],
    pub mixer_peaks_bits: [AtomicU32; MAX_MIXER_TRACKS],
}

impl TelemetryAtomics {
    pub fn new() -> Self {
        Self {
            is_playing: AtomicBool::new(false),
            song_mode: AtomicBool::new(true),
            inspected_mixer_id: AtomicUsize::new(5),
            plugins_suspended: AtomicBool::new(false),
            in_audio_callback: AtomicBool::new(false),
            sample_rate: AtomicU32::new(48000),
            buffer_size: AtomicU32::new(480),
            latency_ms_bits: AtomicU32::new(10.0_f32.to_bits()),
            cpu_load_bits: AtomicU32::new(0.0_f32.to_bits()),
            peak_l_bits: AtomicU32::new(0.0_f32.to_bits()),
            peak_r_bits: AtomicU32::new(0.0_f32.to_bits()),
            playhead_beats_bits: AtomicU64::new(0.0_f64.to_bits()),
            current_step: AtomicI32::new(-1),
            channel_peaks_bits: std::array::from_fn(|_| AtomicU32::new(0)),
            mixer_peaks_bits: std::array::from_fn(|_| AtomicU32::new(0)),
        }
    }

    #[inline]
    pub fn store_f32(target: &AtomicU32, value: f32) {
        target.store(value.to_bits(), Ordering::Relaxed);
    }

    #[inline]
    pub fn load_f32(target: &AtomicU32) -> f32 {
        f32::from_bits(target.load(Ordering::Relaxed))
    }

    #[inline]
    pub fn store_f64(target: &AtomicU64, value: f64) {
        target.store(value.to_bits(), Ordering::Relaxed);
    }

    #[inline]
    pub fn load_f64(target: &AtomicU64) -> f64 {
        f64::from_bits(target.load(Ordering::Relaxed))
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct AudioDeviceInfo {
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct AudioConfigStatus {
    pub available_drivers: Vec<String>,
    pub asio_compiled: bool,
    pub driver_name: String,
    pub device_name: String,
    pub sample_rate: u32,
    pub buffer_size: u32,
    pub latency_ms: f32,
    pub available_devices: Vec<AudioDeviceInfo>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FxDeviceDto {
    pub instance_id: u64,
    pub name: String,
    pub bypass: bool,
    pub config: DeviceConfigDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChannelDto {
    pub id: usize,
    pub name: String,
    pub color: String,
    pub source: BuiltinSource,
    pub sample_path: Option<String>,
    pub instrument_id: Option<u64>,
    pub instrument_name: Option<String>,
    #[serde(default)]
    pub instrument_format: Option<String>,
    #[serde(default)]
    pub instrument_path: Option<String>,
    #[serde(default)]
    pub instrument_plugin_id: Option<String>,
    #[serde(default)]
    pub instrument_state_b64: Option<String>,
    pub default_note: u8,
    pub mixer_track: usize,
    pub volume: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MixerTrackDto {
    pub id: usize,
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub is_send: bool,
    pub volume: f32,
    pub pan: f32,
    pub mute: bool,
    pub solo: bool,
    #[serde(default)]
    pub routes: Vec<MixerRouteDto>,
    pub fx_chain: Vec<FxDeviceDto>,
    #[serde(default)]
    pub strip: ChannelStripConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSnapshotDto {
    pub bpm: f32,
    pub channels: Vec<ChannelDto>,
    pub mixer_tracks: Vec<MixerTrackDto>,
    pub patterns: Vec<PatternData>,
    pub clips: Vec<PlaylistClip>,
    pub audio_clips: Vec<AudioClipDto>,
    pub active_pattern_id: usize,
    pub song_mode: bool,
    #[serde(default)]
    pub mod_wires: Vec<ModWireDto>,
}

#[derive(Debug, Clone, Serialize)]
pub struct MediaEntryDto {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub ext: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AudioPreviewDto {
    pub path: String,
    pub name: String,
    pub sample_rate: u32,
    pub duration_secs: f64,
    pub peaks_min: Vec<f32>,
    pub peaks_max: Vec<f32>,
    pub peaks_rms: Vec<f32>,
}