use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::plugins::AnyAudioProcessor;

use super::auto_gain::AutoGainRole;
use super::builtin_fx::{ParametricEqDsp, SpatialReverbDsp};
use super::decoder::DecodedAudio;
use super::modulation::{ChannelStripConfig, ModWireDto};
use super::time_stretch::{AuraStretchStream, SampleSettingsDto, TimeStretchMode};

pub const MAX_CHANNELS: usize = 32;
pub const MAX_MIXER_TRACKS: usize = 48;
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
            4.0
        } else {
            ((max_end - 1e-5) / 4.0).ceil().max(1.0) * 4.0
        }
    }
}

fn default_offset() -> f64 {
    0.0
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct PlaylistClip {
    pub id: u64,
    pub pattern_id: usize,
    pub lane: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
    #[serde(default = "default_offset")]
    pub offset_beats: f64,
}

fn default_clip_vol() -> f32 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioClipDto {
    pub id: u64,
    pub name: String,
    pub file_path: String,
    pub lane: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
    #[serde(default = "default_offset")]
    pub offset_beats: f64,
    #[serde(default = "default_offset")]
    pub source_beats: f64,
    pub color: String,
    #[serde(default)]
    pub mixer_track: usize,
    #[serde(default = "default_clip_vol")]
    pub volume: f32,
    #[serde(default)]
    pub pitch_cents: f32,
    #[serde(default)]
    pub group_id: u64,
    #[serde(default)]
    pub sample_settings: SampleSettingsDto,
    pub peaks_min: Vec<f32>,
    pub peaks_max: Vec<f32>,
    pub peaks_rms: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveRecClipDto {
    pub mixer_id: usize,
    pub lane: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
    pub peaks_min: Vec<f32>,
    pub peaks_max: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordingPollDto {
    pub is_recording: bool,
    pub count_in_beats_left: f32,
    pub live_clips: Vec<LiveRecClipDto>,
    pub finished_clips: Vec<AudioClipDto>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct AutomationPoint {
    pub x: f32,
    pub y: f32,
    pub tension: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum AutomationTarget {
    MixerVolume { mixer_id: usize },
    MixerPan { mixer_id: usize },
    StripFilterCutoff { mixer_id: usize },
    StripFilterReso { mixer_id: usize },
    StripWidth { mixer_id: usize },
    StripDrive { mixer_id: usize },
    SidechainDepth { mixer_id: usize },
    TremoloDepth { mixer_id: usize },
    TremoloPan { mixer_id: usize },
    SendAmount { mixer_id: usize, send_index: usize },
    MasterBpm,
    PluginParam {
        instance_id: u64,
        param_id: u32,
        param_name: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutomationClipDto {
    pub id: u64,
    pub name: String,
    pub color: String,
    pub lane: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
    #[serde(default = "default_offset")]
    pub offset_beats: f64,
    #[serde(default = "default_offset")]
    pub source_beats: f64,
    pub target: AutomationTarget,
    pub min_val: f32,
    pub max_val: f32,
    pub points: Vec<AutomationPoint>,
}

#[inline]
pub fn eval_automation_points(points: &[AutomationPoint], x: f32) -> f32 {
    if points.is_empty() {
        return 0.5;
    }
    if points.len() == 1 || x <= points[0].x {
        return points[0].y.clamp(0.0, 1.0);
    }
    for i in 0..points.len() - 1 {
        let a = points[i];
        let b = points[i + 1];
        if x <= b.x {
            let span = (b.x - a.x).max(1e-5);
            let mut t = ((x - a.x) / span).clamp(0.0, 1.0);
            if a.tension.abs() > 0.001 {
                let exp = 2.0_f32.powf(-a.tension.clamp(-0.95, 0.95) * 2.5);
                t = t.powf(exp);
            }
            return (a.y + (b.y - a.y) * t).clamp(0.0, 1.0);
        }
    }
    points[points.len() - 1].y.clamp(0.0, 1.0)
}

pub struct RtAudioClip {
    pub group_id: u64,
    pub lane: usize,
    pub start_beat: f64,
    pub duration_beats: f64,
    pub offset_beats: f64,
    pub duration_secs: f64,
    pub offset_secs: f64,
    pub mixer_track: usize,
    pub volume: f32,
    pub pitch_cents: f32,
    pub sample_settings: SampleSettingsDto,
    pub audio: Arc<DecodedAudio>,
    pub stretch: Option<AuraStretchStream>,
    pub stretch_primed: bool,
}

impl Clone for RtAudioClip {
    fn clone(&self) -> Self {
        Self {
            group_id: self.group_id,
            lane: self.lane,
            start_beat: self.start_beat,
            duration_beats: self.duration_beats,
            offset_beats: self.offset_beats,
            duration_secs: self.duration_secs,
            offset_secs: self.offset_secs,
            mixer_track: self.mixer_track,
            volume: self.volume,
            pitch_cents: self.pitch_cents,
            sample_settings: self.sample_settings,
            audio: Arc::clone(&self.audio),
            stretch: if self.sample_settings.stretch_mode != TimeStretchMode::Resample {
                Some(AuraStretchStream::new())
            } else {
                None
            },
            stretch_primed: false,
        }
    }
}

#[derive(Clone)]
pub struct ArrangementSnapshot {
    pub patterns: Vec<PatternData>,
    pub clips: Vec<PlaylistClip>,
    pub audio_clips: Vec<RtAudioClip>,
    pub automation_clips: Vec<AutomationClipDto>,
}

impl ArrangementSnapshot {
    pub fn compute_song_length_beats(&self) -> f64 {
        let mut max_end = 0.0_f64;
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
        for auc in &self.automation_clips {
            let end = auc.start_beat + auc.duration_beats;
            if end > max_end {
                max_end = end;
            }
        }
        if max_end <= 0.0001 {
            16.0
        } else {
            ((max_end - 1e-5) / 4.0).ceil().max(1.0) * 4.0
        }
    }
}

pub enum TrackDevice {
    Plugin(AnyAudioProcessor),
    Eq(Box<ParametricEqDsp>),
    Reverb(Box<SpatialReverbDsp>),
    Stretch(Box<AuraStretchStream>),
}

impl TrackDevice {
    pub fn instance_id(&self) -> u64 {
        match self {
            Self::Plugin(p) => p.instance_id(),
            Self::Eq(e) => e.instance_id,
            Self::Reverb(r) => r.instance_id,
            Self::Stretch(_) => 0,
        }
    }

    pub fn latency_samples(&self) -> u32 {
        match self {
            Self::Plugin(p) => p.latency_samples(),
            Self::Eq(_) | Self::Reverb(_) | Self::Stretch(_) => 0,
        }
    }

    pub fn is_bypassed(&self) -> bool {
        match self {
            Self::Plugin(p) => p.is_bypassed(),
            Self::Eq(e) => e.bypass,
            Self::Reverb(r) => r.bypass,
            Self::Stretch(_) => false,
        }
    }

    pub fn set_bypass(&mut self, bypass: bool) {
        match self {
            Self::Plugin(p) => p.set_bypass(bypass),
            Self::Eq(e) => e.bypass = bypass,
            Self::Reverb(r) => r.bypass = bypass,
            Self::Stretch(_) => {}
        }
    }

    pub fn ensure_stopped(&mut self) {
        if let Self::Plugin(p) = self {
            p.ensure_stopped();
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct EqBandDto {
    pub freq: f32,
    pub gain_db: f32,
    pub q: f32,
    pub enabled: bool,
}

pub type EqBand = EqBandDto;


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
    #[serde(default)]
    pub sample_settings: SampleSettingsDto,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MixerRouteDto {
    pub target_id: usize,
    pub amount: f32,
    pub enabled: bool,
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
    #[serde(default)]
    pub arm: bool,
    #[serde(default)]
    pub monitor_mode: u8,
    #[serde(default)]
    pub input_source: u8,
    #[serde(default = "default_true_flag")]
    pub auto_gain_enabled: bool,
    #[serde(default)]
    pub auto_gain_role: AutoGainRole,
}

fn default_true_flag() -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PlaylistLaneDto {
    pub name: String,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProjectSnapshotDto {
    pub bpm: f32,
    pub channels: Vec<ChannelDto>,
    pub mixer_tracks: Vec<MixerTrackDto>,
    pub patterns: Vec<PatternData>,
    pub clips: Vec<PlaylistClip>,
    pub audio_clips: Vec<AudioClipDto>,
    #[serde(default)]
    pub automation_clips: Vec<AutomationClipDto>,
    pub active_pattern_id: usize,
    pub song_mode: bool,
    #[serde(default)]
    pub mod_wires: Vec<ModWireDto>,
    #[serde(default)]
    pub loop_enabled: bool,
    #[serde(default)]
    pub loop_start: f64,
    #[serde(default = "default_loop_end")]
    pub loop_end: f64,
    #[serde(default)]
    pub auto_gain_master: bool,
    #[serde(default)]
    pub playlist_lanes: Vec<PlaylistLaneDto>,
}

fn default_loop_end() -> f64 {
    4.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioDeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub sample_rate: u32,
    pub min_shared_frames: u32,
    #[serde(default)]
    pub exclusive_rates: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioConfigStatus {
    pub available_drivers: Vec<String>,
    pub asio_compiled: bool,
    pub driver_name: String,
    pub device_id: String,
    pub device_name: String,
    pub sample_rate: u32,
    #[serde(default)]
    pub supported_sample_rates: Vec<u32>,
    pub buffer_size: u32,
    pub min_hw_frames: u32,
    pub latency_ms: f32,
    pub available_devices: Vec<AudioDeviceInfo>,
    pub available_inputs: Vec<AudioDeviceInfo>,
    pub input_enabled: bool,
    pub input_device_id: String,
    pub input_device_name: String,
    pub input_loopback: bool,
    pub input_exclusive: bool,
    pub input_sample_rate: u32,
    pub input_buffer_size: u32,
    pub input_channel_mode: usize,
    pub input_monitor_mixer: Option<usize>,
    pub input_gain: f32,
    pub mirror_enabled: bool,
    pub mirror_device_id: String,
    pub mirror_device_name: String,
    pub mirror_volume: f32,
    pub mirror_sample_rate: u32,
    pub mirror_buffer_size: u32,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct AudioLiveMeters {
    pub input_peak_l: f32,
    pub input_peak_r: f32,
    pub input_drift_ppm: f32,
    pub mirror_drift_ppm: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaEntryDto {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub ext: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioPreviewDto {
    pub path: String,
    pub name: String,
    pub sample_rate: u32,
    pub duration_secs: f64,
    pub peaks_min: Vec<f32>,
    pub peaks_max: Vec<f32>,
    pub peaks_rms: Vec<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
    SetLoopRange {
        start_beat: f64,
        end_beat: f64,
        enabled: bool,
    },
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
    SetChannelSampleSettings {
        channel_id: usize,
        settings: SampleSettingsDto,
        stretch_stream: Option<Box<AuraStretchStream>>,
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
    SetMixerArm {
        mixer_id: usize,
        arm: bool,
    },
    SetMixerMonitor {
        mixer_id: usize,
        monitor_mode: u8,
        input_source: u8,
    },
    SetMetronome {
        enabled: bool,
        count_in_bars: u8,
    },
    SetLowLatencyMonitor(bool),
    SetRecPostFx(bool),
    StartRecording {
        tracks: Vec<(usize, rtrb::Producer<f32>)>,
        count_in_beats: f64,
    },
    StopRecording,
    SetAutoGainMaster(bool),
    SetMixerAutoGain {
        mixer_id: usize,
        enabled: bool,
        role: AutoGainRole,
    },
}

pub struct TelemetryAtomics {
    pub is_playing: AtomicBool,
    pub song_mode: AtomicBool,
    pub is_recording: AtomicBool,
    pub count_in_beats_bits: AtomicU32,
    pub plugins_suspended: AtomicBool,
    pub in_audio_callback: AtomicBool,
    pub current_step: AtomicI32,
    pub sample_rate: AtomicU32,
    pub buffer_size: AtomicU32,
    pub peak_l_bits: AtomicU32,
    pub peak_r_bits: AtomicU32,
    pub cpu_load_bits: AtomicU32,
    pub latency_ms_bits: AtomicU32,
    pub playhead_beats_bits: AtomicU64,
    pub channel_peaks_bits: [AtomicU32; MAX_CHANNELS],
    pub mixer_peaks_bits: [AtomicU32; MAX_MIXER_TRACKS],
    pub inspected_mixer_id: std::sync::atomic::AtomicUsize,
    pub inspected_sc_tracked_hz_bits: AtomicU32,
    pub inspected_sc_total_gr_db_bits: AtomicU32,
    pub inspected_sc_band_cuts_bits: [AtomicU32; 6],
    pub input_monitor_mixer: std::sync::atomic::AtomicUsize,
    pub input_channel_mode: std::sync::atomic::AtomicUsize,
    pub input_gain_bits: AtomicU32,
    pub mirror_gain_bits: AtomicU32,
    pub input_peak_l_bits: AtomicU32,
    pub input_peak_r_bits: AtomicU32,
    pub input_drift_ppm_bits: AtomicU32,
    pub mirror_drift_ppm_bits: AtomicU32,
    pub auto_gain_master: AtomicBool,
    pub mixer_auto_gains_bits: [AtomicU32; MAX_MIXER_TRACKS],
    pub mixer_gated_rms_bits: [AtomicU32; MAX_MIXER_TRACKS],
}

impl TelemetryAtomics {
    pub fn new() -> Self {
        Self {
            is_playing: AtomicBool::new(false),
            song_mode: AtomicBool::new(true),
            is_recording: AtomicBool::new(false),
            count_in_beats_bits: AtomicU32::new(0),
            plugins_suspended: AtomicBool::new(false),
            in_audio_callback: AtomicBool::new(false),
            current_step: AtomicI32::new(-1),
            sample_rate: AtomicU32::new(48000),
            buffer_size: AtomicU32::new(480),
            peak_l_bits: AtomicU32::new(0),
            peak_r_bits: AtomicU32::new(0),
            cpu_load_bits: AtomicU32::new(0),
            latency_ms_bits: AtomicU32::new(10.0_f32.to_bits()),
            playhead_beats_bits: AtomicU64::new(0),
            channel_peaks_bits: std::array::from_fn(|_| AtomicU32::new(0)),
            mixer_peaks_bits: std::array::from_fn(|_| AtomicU32::new(0)),
            inspected_mixer_id: std::sync::atomic::AtomicUsize::new(5),
            inspected_sc_tracked_hz_bits: AtomicU32::new(62.0_f32.to_bits()),
            inspected_sc_total_gr_db_bits: AtomicU32::new(0),
            inspected_sc_band_cuts_bits: std::array::from_fn(|_| AtomicU32::new(0)),
            input_monitor_mixer: std::sync::atomic::AtomicUsize::new(usize::MAX),
            input_channel_mode: std::sync::atomic::AtomicUsize::new(0),
            input_gain_bits: AtomicU32::new(1.0_f32.to_bits()),
            mirror_gain_bits: AtomicU32::new(1.0_f32.to_bits()),
            input_peak_l_bits: AtomicU32::new(0),
            input_peak_r_bits: AtomicU32::new(0),
            input_drift_ppm_bits: AtomicU32::new(0),
            mirror_drift_ppm_bits: AtomicU32::new(0),
            auto_gain_master: AtomicBool::new(false),
            mixer_auto_gains_bits: std::array::from_fn(|_| AtomicU32::new(1.0_f32.to_bits())),
            mixer_gated_rms_bits: std::array::from_fn(|_| AtomicU32::new(0)),
        }
    }

    #[inline]
    pub fn store_f32(slot: &AtomicU32, val: f32) {
        slot.store(val.to_bits(), Ordering::Relaxed);
    }

    #[inline]
    pub fn load_f32(slot: &AtomicU32) -> f32 {
        f32::from_bits(slot.load(Ordering::Relaxed))
    }

    #[inline]
    pub fn store_f64(slot: &AtomicU64, val: f64) {
        slot.store(val.to_bits(), Ordering::Relaxed);
    }

    #[inline]
    pub fn load_f64(slot: &AtomicU64) -> f64 {
        f64::from_bits(slot.load(Ordering::Relaxed))
    }
}