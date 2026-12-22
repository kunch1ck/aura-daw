export interface LiveTelemetry {
  isPlaying: boolean;
  peakL: number;
  peakR: number;
  cpuLoad: number;
  playheadBeats: number;
  sampleRate: number;
  latencyMs: number;
  currentStep: number;
  channelPeaks: Float32Array;
  mixerPeaks: Float32Array;
  mixerAutoGains: Float32Array;
  fftBins: Float32Array;
  waveform: Float32Array;
  scTrackedHz: number;
  scTotalGrDb: number;
  scBandCuts: Float32Array;
}

type Listener = (data: LiveTelemetry) => void;
const listeners = new Set<Listener>();

export function subscribeTelemetry(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function publishTelemetry(data: LiveTelemetry) {
  listeners.forEach((fn) => fn(data));
}