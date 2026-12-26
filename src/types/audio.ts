export type WorkspaceTab = 'Session' | 'Arrangement' | 'Modular';
export type AutoGainRole = 'Auto' | 'Drums' | 'Bass' | 'LeadSolo' | 'Backing';

export type TimeStretchMode = 'Resample' | 'Stretch' | 'StretchPro';
export type DeclickMode = 'None' | 'OutOnly' | 'Transient' | 'Crossfade' | 'Smooth';

export type LfoShape = 'Sine' | 'Triangle' | 'Square';
export type FilterKind = 'Off' | 'FastLp' | 'Lp12' | 'Hp12' | 'Bp' | 'Notch';

export type ArpMode = 'Off' | 'Up' | 'Down' | 'UpDown' | 'Random';
export type ArpChord = 'Auto' | 'Major' | 'Minor' | 'Maj7' | 'Min7' | 'Sus2' | 'Sus4' | 'Oct';

export interface ArpConfig {
  mode: ArpMode;
  time: number;
  gate: number;
  range: number;
  repeat: number;
  slide: boolean;
  chord: ArpChord;
}

export interface EchoFatConfig {
  feed: number;
  pan: number;
  mod_x: number;
  mod_y: number;
  pitch: number;
  time: number;
  echoes: number;
  ping_pong: boolean;
  fat_mode: boolean;
}

export interface MiscTabSettings {
  level_pan: number;
  level_vol: number;
  level_mod_x: number;
  level_mod_y: number;
  poly_max: number;
  poly_slide: number;
  poly_porta: boolean;
  poly_mono: boolean;
  poly_full_porta: boolean;
  time_gate: number;
  time_shift: number;
  time_swing: number;
  track_pan: number;
  track_mod_x: number;
  track_mod_y: number;
  track_mid: number;
  cut_group: number;
  cut_by: number;
  arp: ArpConfig;
  echo: EchoFatConfig;
}

export function defaultMiscTabSettings(): MiscTabSettings {
  return {
    level_pan: 0,
    level_vol: 1,
    level_mod_x: 0,
    level_mod_y: 0,
    poly_max: 0,
    poly_slide: 0,
    poly_porta: false,
    poly_mono: false,
    poly_full_porta: false,
    time_gate: 1,
    time_shift: 0,
    time_swing: 0,
    track_pan: 0,
    track_mod_x: 0,
    track_mod_y: 0,
    track_mid: 60,
    cut_group: 0,
    cut_by: 0,
    arp: {
      mode: 'Off',
      time: 0.35,
      gate: 0.65,
      range: 1,
      repeat: 1,
      slide: false,
      chord: 'Auto',
    },
    echo: {
      feed: 0,
      pan: 0,
      mod_x: 0.75,
      mod_y: 0,
      pitch: 0,
      time: 0.4,
      echoes: 4,
      ping_pong: false,
      fat_mode: false,
    },
  };
}

export interface EnvelopeConfig {
  enabled: boolean;
  tempo_sync: boolean;
  delay: number;
  attack: number;
  hold: number;
  decay: number;
  sustain: number;
  release: number;
  att_tension: number;
  dec_tension: number;
  amount: number;
}

export interface LfoConfig {
  shape: LfoShape;
  tempo_sync: boolean;
  global: boolean;
  delay: number;
  attack: number;
  amount: number;
  speed: number;
}

export interface ModEnvelopeSet {
  env: EnvelopeConfig;
  lfo: LfoConfig;
}

export interface InstrumentTabSettings {
  pan_env: ModEnvelopeSet;
  vol_env: ModEnvelopeSet;
  mod_x_env: ModEnvelopeSet;
  mod_y_env: ModEnvelopeSet;
  pitch_env: ModEnvelopeSet;
  filter_type: FilterKind;
  mod_x: number;
  mod_y: number;
  root_note: number;
  enable_main_pitch: boolean;
  add_to_key: boolean;
  fine_tune_cents: number;
}

export function defaultModEnvSet(amount = 0.5): ModEnvelopeSet {
  return {
    env: {
      enabled: false,
      tempo_sync: false,
      delay: 0,
      attack: 0.02,
      hold: 0.08,
      decay: 0.35,
      sustain: 0.65,
      release: 0.25,
      att_tension: 0,
      dec_tension: 0,
      amount,
    },
    lfo: {
      shape: 'Sine',
      tempo_sync: false,
      global: false,
      delay: 0,
      attack: 0,
      amount: 0,
      speed: 0.35,
    },
  };
}

export function defaultInstrumentTabSettings(): InstrumentTabSettings {
  return {
    pan_env: defaultModEnvSet(0.5),
    vol_env: defaultModEnvSet(1.0),
    mod_x_env: defaultModEnvSet(0.5),
    mod_y_env: defaultModEnvSet(0.5),
    pitch_env: defaultModEnvSet(0.5),
    filter_type: 'FastLp',
    mod_x: 1,
    mod_y: 0,
    root_note: 60,
    enable_main_pitch: true,
    add_to_key: false,
    fine_tune_cents: 0,
  };
}

export interface PrecomputedFxConfig {
  remove_dc: boolean;
  normalize: boolean;
  reverse: boolean;
  reverse_polarity: boolean;
  fade_stereo: boolean;
  swap_stereo: boolean;
  smp_start: number;
  smp_length: number;
  fade_in: number;
  fade_out: number;
  crossfade: number;
  trim_threshold: number;
}

export interface SampleSettingsDto {
  enabled: boolean;
  pan: number;
  vol: number;
  pitch_cents: number;
  pitch_range_semitones: number;
  keep_on_disk: boolean;
  load_regions: boolean;
  load_slice_markers: boolean;
  declick_mode: DeclickMode;
  start_offset: number;
  playback_start: number;
  playback_end: number;
  use_loop_points: boolean;
  ping_pong_loop: boolean;
  stretch_mode: TimeStretchMode;
  stretch_pitch_cents: number;
  time_mul: number;
  time_beats: number;
  source_bpm: number;
  precomputed: PrecomputedFxConfig;
  ins?: InstrumentTabSettings;
  misc?: MiscTabSettings;
}

export function defaultSampleSettings(): SampleSettingsDto {
  return {
    enabled: true,
    pan: 0,
    vol: 1,
    pitch_cents: 0,
    ins: defaultInstrumentTabSettings(),
    pitch_range_semitones: 2,
    keep_on_disk: false,
    load_regions: true,
    load_slice_markers: false,
    declick_mode: 'OutOnly',
    start_offset: 0,
    playback_start: 0,
    playback_end: 1,
    use_loop_points: false,
    ping_pong_loop: false,
    stretch_mode: 'Resample',
    stretch_pitch_cents: 0,
    misc: defaultMiscTabSettings(),
    time_mul: 1,
    time_beats: 0,
    source_bpm: 0,
    precomputed: {
      remove_dc: false,
      normalize: false,
      reverse: false,
      reverse_polarity: false,
      fade_stereo: false,
      swap_stereo: false,
      smp_start: 0,
      smp_length: 1,
      fade_in: 0,
      fade_out: 0,
      crossfade: 0,
      trim_threshold: 0,
    },
  };
}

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
  group_id?: number;
  sample_settings?: SampleSettingsDto;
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
  x: number;
  y: number;
  tension: number;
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
  sample_settings?: SampleSettingsDto;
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
  monitor_mode?: number;
  input_source?: number;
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
  exclusive_rates?: number[];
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
  supported_sample_rates?: number[];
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
  sample_rate?: number;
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

export type PanelId = 'playlist' | 'matrix' | 'pianoroll' | 'mixer' | 'plugins' | 'audio';

export interface MidiStatus {
  available_ports: string[];
  selected_port: string | null;
  active_channel: number;
  typing_enabled: boolean;
  typing_octave: number;
  activity_seq: number;
  last_event: string;
}

export interface PluginGuiInfo {
  instance_id: number;
  name: string;
  width: number;
  height: number;
  resizable: boolean;
  is_instrument: boolean;
}

export interface OpenPluginTab extends PluginGuiInfo {
  docked: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  zIndex: number;
  isMinimized: boolean;
}

export interface RectDto {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PluginViewportLayout {
  instance_id: number;
  visible: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  z_order: number;
  clip_rect?: RectDto;
  occluders: RectDto[];
}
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