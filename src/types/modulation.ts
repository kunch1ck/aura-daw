export interface ShaperPoint {
  x: number; // 0..1
  y: number; // 0..1
}

export interface ShaperConfig {
  sync_bpm: boolean;
  sync_beats: number;
  rate_hz: number;
  phase_offset: number;
  smooth: number;
  points: ShaperPoint[];
}

export type ModSourceKind =
  | 'Shaper1'
  | 'Shaper2'
  | 'PeakFollower'
  | 'MidiTrigger'
  | 'Macro1'
  | 'Macro2';

export type ModTargetKind =
  | { kind: 'StripVolume' }
  | { kind: 'StripPan' }
  | { kind: 'FilterCutoff' }
  | { kind: 'FilterReso' }
  | { kind: 'StereoWidth' }
  | { kind: 'Drive' }
  | { kind: 'SendAmount'; send_index: number }
  | { kind: 'PluginParam'; instance_id: number; param_id: number; param_name: string };

export interface ModWire {
  id: number;
  mixer_id: number;
  source: ModSourceKind;
  target: ModTargetKind;
  amount: number; // -1..+1
  enabled: boolean;
}

export interface ChannelStripConfig {
  filter_enabled: boolean;
  filter_is_hp: boolean;
  filter_cutoff: number;
  filter_reso: number;
  mono_bass: boolean;
  mono_bass_hz: number;
  stereo_width: number;
  drive: number;
  peak_source_mixer: number;
  peak_attack_ms: number;
  peak_release_ms: number;
  midi_trigger_channel: number;
  midi_release_ms: number;
  macro1: number;
  macro2: number;
  shaper1: ShaperConfig;
  shaper2: ShaperConfig;
}

export interface LastTouchedParam {
  instance_id: number;
  plugin_name: string;
  param_id: number;
  param_name: string;
  value: number;
}

export const SHAPER_PRESETS: Record<string, ShaperPoint[]> = {
  Pump: [
    { x: 0, y: 0 },
    { x: 0.14, y: 0.08 },
    { x: 0.48, y: 0.72 },
    { x: 0.85, y: 1 },
    { x: 1, y: 1 },
  ],
  Sine: [
    { x: 0, y: 0.5 },
    { x: 0.25, y: 1 },
    { x: 0.5, y: 0.5 },
    { x: 0.75, y: 0 },
    { x: 1, y: 0.5 },
  ],
  Tri: [
    { x: 0, y: 0 },
    { x: 0.5, y: 1 },
    { x: 1, y: 0 },
  ],
  Gate: [
    { x: 0, y: 1 },
    { x: 0.45, y: 1 },
    { x: 0.5, y: 0 },
    { x: 0.95, y: 0 },
    { x: 1, y: 1 },
  ],
  Rise: [
    { x: 0, y: 0 },
    { x: 0.65, y: 0.35 },
    { x: 1, y: 1 },
  ],
};

export function defaultChannelStrip(): ChannelStripConfig {
  return {
    filter_enabled: false,
    filter_is_hp: false,
    filter_cutoff: 18000,
    filter_reso: 0.15,
    mono_bass: false,
    mono_bass_hz: 120,
    stereo_width: 1.0,
    drive: 0.0,
    peak_source_mixer: 1,
    peak_attack_ms: 4,
    peak_release_ms: 140,
    midi_trigger_channel: 0,
    midi_release_ms: 160,
    macro1: 0.0,
    macro2: 0.0,
    shaper1: {
      sync_bpm: true,
      sync_beats: 1.0,
      rate_hz: 2.0,
      phase_offset: 0.0,
      smooth: 0.08,
      points: [...SHAPER_PRESETS.Pump],
    },
    shaper2: {
      sync_bpm: true,
      sync_beats: 4.0,
      rate_hz: 1.0,
      phase_offset: 0.0,
      smooth: 0.05,
      points: [...SHAPER_PRESETS.Sine],
    },
  };
}