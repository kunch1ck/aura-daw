export type WorkspaceTab = 'Session' | 'Arrangement' | 'Modular';
export type AutoGainRole = 'Auto' | 'Drums' | 'Bass' | 'LeadSolo' | 'Backing';

export type BuiltinSource =
  | 'None'
  | 'Kick'
  | 'Snare'
  | 'ClosedHat'
  | 'OpenHat'
  | 'MiniSynth'
  | 'Sampler';

export interface PianoNote {
  id: number;
  start_beat: number;
  duration: number;
  key: number;
  velocity: number;
}

export interface PatternData {
  id: number;
  name: string;
  color: string;
  channel_notes: PianoNote[][];
}

export interface PlaylistClip {
  id: number;
  pattern_id: number;
  lane: number;
  start_beat: number;
  duration_beats: number;
  offset_beats?: number;
}

export type DragPayload =
  | { kind: 'audio'; path: string; label: string }
  | { kind: 'plugin'; path: string; format: string; pluginId: string; name: string; isInstrument: boolean };

export interface AudioClipInfo {
  id: number;
  name: string;
  file_path: string;
  lane: number;
  start_beat: number;
  duration_beats: number;
  offset_beats?: number;
  source_beats?: number;
  color: string;
  mixer_track?: number;
  volume?: number;
  pitch_cents?: number;
  peaks_min: number[];
  peaks_max: number[];
  peaks_rms: number[];
}

export interface LiveRecClip {
  mixer_id: number;
  lane: number;
  start_beat: number;
  duration_beats: number;
  peaks_min: number[];
  peaks_max: number[];
}

export interface RecordingPollState {
  is_recording: boolean;
  count_in_beats_left: number;
  live_clips: LiveRecClip[];
  finished_clips: AudioClipInfo[];
}

export interface AutomationPoint {
  x: number; // 0..1
  y: number; // 0..1
  tension: number; // -1..1
}

export type AutomationTarget =
  | { kind: 'MixerVolume'; mixer_id: number }
  | { kind: 'MixerPan'; mixer_id: number }
  | { kind: 'StripFilterCutoff'; mixer_id: number }
  | { kind: 'StripFilterReso'; mixer_id: number }
  | { kind: 'StripWidth'; mixer_id: number }
  | { kind: 'StripDrive'; mixer_id: number }
  | { kind: 'SidechainDepth'; mixer_id: number }
  | { kind: 'TremoloDepth'; mixer_id: number }
  | { kind: 'TremoloPan'; mixer_id: number }
  | { kind: 'SendAmount'; mixer_id: number; send_index: number }
  | { kind: 'MasterBpm' }
  | { kind: 'PluginParam'; instance_id: number; param_id: number; param_name: string };

export interface AutomationClipInfo {
  id: number;
  name: string;
  color: string;
  lane: number;
  start_beat: number;
  duration_beats: number;
  offset_beats?: number;
  source_beats?: number;
  target: AutomationTarget;
  min_val: number;
  max_val: number;
  points: AutomationPoint[];
}

export interface EqBand {
  freq: number;
  gain_db: number;
  q: number;
  enabled: boolean;
}

export type DeviceConfig =
  | {
      kind: 'PluginFx';
      format: string;
      path?: string;
      plugin_id?: string;
      state_b64?: string | null;
    }
  | { kind: 'VisualEq'; bands: EqBand[] }
  | { kind: 'SpatialReverb'; size: number; mix: number; damp: number };

export interface FxDevice {
  instance_id: number;
  name: string;
  bypass: boolean;
  config: DeviceConfig;
}

export interface ChannelInfo {
  id: number;
  name: string;
  color: string;
  source: BuiltinSource;
  sample_path: string | null;
  default_note: number;
  mixer_track: number;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  instrument_id: number | null;
  instrument_name: string | null;
  instrument_format?: string | null;
  instrument_path?: string | null;
  instrument_plugin_id?: string | null;
  instrument_state_b64?: string | null;
}

export interface MixerRoute {
  target_id: number;
  amount: number;
  enabled: boolean;
}

export interface MixerTrackInfo {
  id: number;
  name: string;
  color: string;
  is_send?: boolean;
  volume: number;
  pan: number;
  mute: boolean;
  solo: boolean;
  routes?: MixerRoute[];
  fx_chain: FxDevice[];
  arm?: boolean;
  monitor_mode?: number; // 0 = Off, 1 = Auto, 2 = In
  input_source?: number; // 0 = Stereo, 1 = Mono In 1, 2 = Mono In 2
  auto_gain_enabled?: boolean;
  auto_gain_role?: AutoGainRole;
}

export interface ProjectSnapshot {
  bpm: number;
  channels: ChannelInfo[];
  mixer_tracks: MixerTrackInfo[];
  patterns: PatternData[];
  clips: PlaylistClip[];
  audio_clips: AudioClipInfo[];
  automation_clips?: AutomationClipInfo[];
  active_pattern_id: number;
  song_mode: boolean;
  loop_enabled?: boolean;
  loop_start?: number;
  loop_end?: number;
  auto_gain_master?: boolean;
  playlist_lanes?: PlaylistLaneInfo[];
}

export interface PlaylistLaneInfo {
  name: string;
  color: string;
}

export type RenameColorTarget =
  | { kind: 'mixer'; id: number; name: string; color: string; x: number; y: number }
  | { kind: 'channel'; id: number; name: string; color: string; x: number; y: number }
  | { kind: 'pattern'; id: number; name: string; color: string; x: number; y: number }
  | { kind: 'lane'; lane: number; name: string; color: string; x: number; y: number };

export interface LoopRange {
  enabled: boolean;
  startBeat: number;
  endBeat: number;
}

export interface AudioDeviceInfo {
  id: string;
  name: string;
  is_default: boolean;
  sample_rate: number;
  min_shared_frames: number;
}

export interface AudioConfigStatus {
  available_drivers: string[];
  asio_compiled: boolean;
  driver_name: string;
  device_id: string;
  device_name: string;
  sample_rate: number;
  buffer_size: number;
  min_hw_frames: number;
  latency_ms: number;
  available_devices: AudioDeviceInfo[];
  available_inputs: AudioDeviceInfo[];
  input_enabled: boolean;
  input_device_id: string;
  input_device_name: string;
  input_loopback: boolean;
  input_exclusive: boolean;
  input_sample_rate: number;
  input_buffer_size: number;
  input_channel_mode: number;
  input_monitor_mixer: number | null;
  input_gain: number;
  mirror_enabled: boolean;
  mirror_device_id: string;
  mirror_device_name: string;
  mirror_volume: number;
  mirror_sample_rate: number;
  mirror_buffer_size: number;
  error: string | null;
}

export interface AudioLiveMeters {
  input_peak_l: number;
  input_peak_r: number;
  input_drift_ppm: number;
  mirror_drift_ppm: number;
}

export interface AudioConfigRequest {
  driver_name?: string;
  device_id?: string;
  device_name?: string;
  buffer_size?: number;
  input_enabled?: boolean;
  input_device_id?: string;
  input_loopback?: boolean;
  input_exclusive?: boolean;
  mirror_enabled?: boolean;
  mirror_device_id?: string;
}

export interface DiscoveredPlugin {
  path: string;
  id: string;
  name: string;
  format: string;
  vendor: string;
  is_instrument: boolean;
}

export interface MediaEntry {
  name: string;
  path: string;
  is_dir: boolean;
  ext: string;
}

export interface AudioPreview {
  path: string;
  name: string;
  sample_rate: number;
  duration_secs: number;
  peaks_min: number[];
  peaks_max: number[];
  peaks_rms: number[];
}

export type PanelId = 'playlist' | 'matrix' | 'pianoroll' | 'mixer' | 'audio';

export interface PanelConfig {
  id: PanelId;
  title: string;
  hotkey: string;
  isOpen: boolean;
  isMinimized: boolean;
  isFloating: boolean;
  isMaximized: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  zIndex: number;
}

export function getPatternAutoLengthBeats(pattern: PatternData | undefined): number {
  if (!pattern) return 4;
  let maxEnd = 0;
  for (const notes of pattern.channel_notes) {
    for (const n of notes) {
      const end = n.start_beat + n.duration;
      if (end > maxEnd) maxEnd = end;
    }
  }
  if (maxEnd <= 0.0001) return 4;
  return Math.max(1, Math.ceil((maxEnd - 1e-5) / 4)) * 4;
}

export type GlobalClipboardData =
  | {
      kind: 'notes';
      notes: PianoNote[];
    }
  | {
      kind: 'playlist';
      patterns: PlaylistClip[];
      audio: AudioClipInfo[];
      automation: AutomationClipInfo[];
    };