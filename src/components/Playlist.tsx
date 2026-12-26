import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  defaultSampleSettings,
  getPatternAutoLengthBeats,
  type AudioClipInfo,
  type AutomationClipInfo,
  type AutomationPoint,
  type AutomationTarget,
  type DragPayload,
  type LiveRecClip,
  type LoopRange,
  type MixerTrackInfo,
  type PatternData,
  type PlaylistClip,
  type PlaylistLaneInfo,
  type RenameColorTarget,
  type SampleSettingsDto,
} from '../types/audio';
import type { LastTouchedParam } from '../types/modulation';
import { MixerTrackPicker } from './MixerTrackPicker';
import {
  drawCrispFallbackWaveform,
  drawHdWaveform,
  requestWaveformSlice,
} from '../state/waveformHd';

export interface PlaylistDropGhost {
  lane: number;
  startBeat: number;
  label: string;
}

interface PlaylistProps {
  isFocused: boolean;
  patterns: PatternData[];
  clips: PlaylistClip[];
  audioClips: AudioClipInfo[];
  typingPianoEnabled?: boolean;
  automationClips: AutomationClipInfo[];
  liveRecClips?: LiveRecClip[];
  countInBeatsLeft?: number;
  mixerTracks: MixerTrackInfo[];
  selectedMixerTrackId: number;
  lastTouched: LastTouchedParam | null;
  activePatternId: number;
  songMode: boolean;
  loopRange: LoopRange;
  activeDrag: DragPayload | null;
  externalGhost: PlaylistDropGhost | null;
  playlistLanes?: PlaylistLaneInfo[];
  onRequestRenameColor: (target: RenameColorTarget) => void;
  onSelectPattern: (id: number) => void;
  onDoubleClickPattern: (id: number) => void;
  onOpenAudioClipSettings: (clipId: number) => void;
  onUpdateAudioClipGroupMix: (
    groupId: number,
    mixerTrack: number,
    volume: number,
    pan: number,
    enabled: boolean
  ) => void;
  onCreatePattern: (name: string) => void;
  onDeletePattern: (id: number) => void;
  onSplitPattern: (id: number) => void;
  onSetPlaylistState: (
    clips: PlaylistClip[],
    audioClips: AudioClipInfo[],
    automationClips: AutomationClipInfo[]
  ) => void;
  onCopyPlaylist: (
    patterns: PlaylistClip[],
    audio: AudioClipInfo[],
    automation: AutomationClipInfo[]
  ) => void;
  onDropAudioFile: (
    path: string,
    lane: number,
    startBeat: number,
    opts?: { mixerTrack?: number; volume?: number; pitchCents?: number }
  ) => void;
  onSeek: (beat: number) => void;
  onSetLoopRange: (loop: LoopRange) => void;
}

interface AudioPreset {
  name: string;
  file_path: string;
  mixer_track: number;
  volume: number;
  pitch_cents: number;
}

interface AutoPreset {
  key: string;
  name: string;
  color: string;
  target: AutomationTarget;
  min_val: number;
  max_val: number;
  points: AutomationPoint[];
}

const HEADER_W = 114;
const RULER_H = 22;

const LANE_PALETTE = [
  '#22d3ee',
  '#38bdf8',
  '#818cf8',
  '#a855f7',
  '#6366f1',
  '#14b8a6',
  '#22c55e',
  '#84cc16',
  '#f59e0b',
  '#ec4899',
];

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    const r = parseInt(clean[0] + clean[0], 16);
    const g = parseInt(clean[1] + clean[1], 16);
    const b = parseInt(clean[2] + clean[2], 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  return `rgba(34, 211, 238, ${alpha})`;
}

export function automationTargetKey(t: AutomationTarget): string {
  switch (t.kind) {
    case 'MasterBpm':
      return 'MasterBpm';
    case 'SendAmount':
      return `SendAmount_${t.mixer_id}_${t.send_index}`;
    case 'PluginParam':
      return `PluginParam_${t.instance_id}_${t.param_id}`;
    default:
      return `${t.kind}_${t.mixer_id}`;
  }
}

function evalAutomationPoints(points: AutomationPoint[], x: number): number {
  if (points.length === 0) return 0.5;
  if (points.length === 1 || x <= points[0].x) return Math.min(1, Math.max(0, points[0].y));
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (x <= b.x) {
      const span = Math.max(1e-5, b.x - a.x);
      let t = Math.min(1, Math.max(0, (x - a.x) / span));
      if (Math.abs(a.tension) > 0.001) {
        const exp = Math.pow(2, -Math.min(0.95, Math.max(-0.95, a.tension)) * 2.5);
        t = Math.pow(t, exp);
      }
      return Math.min(1, Math.max(0, a.y + (b.y - a.y) * t));
    }
  }
  return Math.min(1, Math.max(0, points[points.length - 1].y));
}

function formatAutoReadout(
  target: AutomationTarget,
  normY: number,
  minVal: number,
  maxVal: number
): string {
  const val = minVal + normY * (maxVal - minVal);
  switch (target.kind) {
    case 'StripFilterCutoff':
      return `${Math.round(20 * Math.pow(1000, Math.min(1, Math.max(0, val))))} Hz`;
    case 'MixerPan': {
      const p = Math.round((val * 2 - 1) * 100);
      return p === 0 ? 'C' : p < 0 ? `L${Math.abs(p)}` : `R${p}`;
    }
    case 'StripWidth':
      return `${Math.round(val * 200)}%`;
    case 'MasterBpm': {
      const lo = minVal === 0 && maxVal === 1 ? 60 : minVal;
      const hi = minVal === 0 && maxVal === 1 ? 200 : maxVal;
      return `${Math.round(lo + normY * (hi - lo))} BPM`;
    }
    default:
      return `${Math.round(val * 100)}%`;
  }
}

function sampleEnvelopeAt(arr: number[], posFloat: number): number {
  const n = arr.length;
  if (n === 0) return 0;
  const clamped = Math.max(0, Math.min(n - 1, posFloat));
  const i0 = Math.floor(clamped);
  const i1 = Math.min(n - 1, i0 + 1);
  const frac = clamped - i0;
  return arr[i0] + (arr[i1] - arr[i0]) * frac;
}

function drawDawWaveform(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  mins: number[],
  maxs: number[],
  rms: number[],
  cw: number,
  color: string,
  startFrac: number,
  endFrac: number
) {
  const n = maxs.length;
  if (n === 0 || w < 2) return;

  const midY = y + h / 2;
  const halfH = h * 0.45;

  const visStartPx = Math.max(0, Math.floor(HEADER_W - x));
  const visEndPx = Math.min(Math.ceil(w), Math.ceil(cw - x));
  if (visEndPx <= visStartPx) return;

  ctx.fillStyle = hexToRgba(color, 0.2);
  ctx.fillRect(x + visStartPx, midY, visEndPx - visStartPx, 1);

  const idxStart = Math.max(0, Math.min(n - 1, startFrac * (n - 1)));
  const idxSpan = Math.max(0.5, (endFrac - startFrac) * (n - 1));
  const binsPerPx = idxSpan / w;
  const peakColor = hexToRgba(color, 0.88);
  const coreColor = 'rgba(255, 255, 255, 0.28)';

  for (let px = visStartPx; px < visEndPx; px++) {
    let hi = 0;
    let lo = 0;
    let rMax = 0;

    if (binsPerPx <= 1.0) {
      const pos = idxStart + (px / w) * idxSpan;
      hi = sampleEnvelopeAt(maxs, pos);
      lo = sampleEnvelopeAt(mins, pos);
      rMax = sampleEnvelopeAt(rms, pos);
    } else {
      const i0 = Math.min(n - 1, Math.max(0, Math.floor(idxStart + (px / w) * idxSpan)));
      const i1 = Math.min(n - 1, Math.max(i0, Math.floor(idxStart + ((px + 1) / w) * idxSpan)));
      for (let i = i0; i <= i1; i++) {
        if (maxs[i] > hi) hi = maxs[i];
        if (mins[i] < lo) lo = mins[i];
        if (i < rms.length && rms[i] > rMax) rMax = rms[i];
      }
    }

    const topAmp = Math.pow(Math.min(1, hi), 0.78) * halfH;
    const botAmp = Math.pow(Math.min(1, -lo), 0.78) * halfH;
    const topY = midY - Math.max(0.8, topAmp);
    const botY = midY + Math.max(0.8, botAmp);

    ctx.fillStyle = peakColor;
    ctx.fillRect(x + px, topY, 1, Math.max(1.5, botY - topY));

    if (rMax > 0.01) {
      const rAmp = Math.pow(Math.min(1, rMax), 0.78) * halfH;
      ctx.fillStyle = coreColor;
      ctx.fillRect(x + px, midY - rAmp, 1, Math.max(1, rAmp * 2));
    }
  }
}

const AUTO_PRESET_SHAPES: Record<string, AutomationPoint[]> = {
  'Ramp ↑': [
    { x: 0, y: 0, tension: 0 },
    { x: 1, y: 1, tension: 0 },
  ],
  'Ramp ↓': [
    { x: 0, y: 1, tension: 0 },
    { x: 1, y: 0, tension: 0 },
  ],
  Arch: [
    { x: 0, y: 0, tension: 0.35 },
    { x: 0.5, y: 1, tension: -0.35 },
    { x: 1, y: 0, tension: 0 },
  ],
  Dip: [
    { x: 0, y: 1, tension: -0.35 },
    { x: 0.5, y: 0, tension: 0.35 },
    { x: 1, y: 1, tension: 0 },
  ],
  LFO: [
    { x: 0, y: 0.5, tension: 0 },
    { x: 0.25, y: 1, tension: 0 },
    { x: 0.5, y: 0.5, tension: 0 },
    { x: 0.75, y: 0, tension: 0 },
    { x: 1, y: 0.5, tension: 0 },
  ],
  'Flat 50%': [
    { x: 0, y: 0.5, tension: 0 },
    { x: 1, y: 0.5, tension: 0 },
  ],
};

function IconMagnet() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M4 3v5a4 4 0 0 0 8 0V3M4 5.5h2.2M9.8 5.5H12"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconPaint() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M11.5 2.5l2 2-7.5 7.5-2.8.8.8-2.8 7.5-7.5z"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconSlice() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M13.5 2.5L3 13M8 2.5v11"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconErase() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M6.5 13h6M4 10.5l5.5-6.5a1.2 1.2 0 0 1 1.7-.1l2.2 1.9a1.2 1.2 0 0 1 .1 1.7L8 13H5l-1-2.5z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function Playlist({
  isFocused,
  patterns,
  clips,
  audioClips,
  typingPianoEnabled = false,
  onUpdateAudioClipGroupMix,
  automationClips,
  liveRecClips = [],
  countInBeatsLeft = 0,
  mixerTracks,
  selectedMixerTrackId,
  lastTouched,
  activePatternId,
  songMode,
  loopRange,
  activeDrag,
  externalGhost,
  playlistLanes = [],
  onRequestRenameColor,
  onSelectPattern,
  onDoubleClickPattern,
  onOpenAudioClipSettings,
  onCreatePattern,
  onDeletePattern,
  onSplitPattern,
  onSetPlaylistState,
  onCopyPlaylist,
  onDropAudioFile,
  onSeek,
  onSetLoopRange,
}: PlaylistProps) {
  const [pickerTab, setPickerTab] = useState<'patterns' | 'audio' | 'auto'>('patterns');
  const [paintKind, setPaintKind] = useState<'pattern' | 'audio' | 'auto'>('pattern');
  const [selectedAudioPath, setSelectedAudioPath] = useState<string | null>(null);
  const [selectedAutoKey, setSelectedAutoKey] = useState<string | null>(null);
  const [selectedAutoClipId, setSelectedAutoClipId] = useState<number | null>(null);
  const [newAutoChoice, setNewAutoChoice] = useState<string>('StripFilterCutoff');

  const [audioBank, setAudioBank] = useState<AudioPreset[]>([]);
  const [autoBank, setAutoBank] = useState<AutoPreset[]>([]);

  const [tool, setTool] = useState<'draw' | 'slice' | 'erase'>('draw');
  const [stretchModePlaylist, setStretchModePlaylist] = useState<boolean>(false);
  const [snapEnabled, setSnapEnabled] = useState<boolean>(true);
  const [snapBeats, setSnapBeats] = useState<number>(1);
  const [pxPerBeat, setPxPerBeat] = useState<number>(32);
  const [laneHeight, setLaneHeight] = useState<number>(58);

  const [localClips, setLocalClips] = useState<PlaylistClip[]>(clips);
  const [localAudioClips, setLocalAudioClips] = useState<AudioClipInfo[]>(audioClips);
  const [localAutoClips, setLocalAutoClips] = useState<AutomationClipInfo[]>(automationClips);
  const [selPatIds, setSelPatIds] = useState<Set<number>>(new Set());
  const [selAudIds, setSelAudIds] = useState<Set<number>>(new Set());
  const [selAutoIds, setSelAutoIds] = useState<Set<number>>(new Set());
  const [internalGhost, setInternalGhost] = useState<PlaylistDropGhost | null>(null);
  const [activeAutoTooltip, setActiveAutoTooltip] = useState<{
    x: number;
    y: number;
    text: string;
  } | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const playheadCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const miniMapRef = useRef<HTMLCanvasElement | null>(null);
  const miniPlayheadRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const scrollRef = useRef({ x: 0, y: 0 });
  const playheadRef = useRef(0);
  const isPlayingRef = useRef(false);
  const dirtyRef = useRef(true);
  const dirtyOverlayRef = useRef(true);
  const lastSizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const lastOverlayRef = useRef({ beat: -1, sx: -1, w: 0, h: 0, songMode: true });

  const localClipsRef = useRef<PlaylistClip[]>(clips);
  const localAudioRef = useRef<AudioClipInfo[]>(audioClips);
  const localAutoRef = useRef<AutomationClipInfo[]>(automationClips);
  const liveRecRef = useRef<LiveRecClip[]>(liveRecClips);
  const playlistLanesRef = useRef<PlaylistLaneInfo[]>(playlistLanes);
  const countInRef = useRef<number>(countInBeatsLeft);
  const selPatRef = useRef<Set<number>>(new Set());
  const selAudRef = useRef<Set<number>>(new Set());
  const selAutoRef = useRef<Set<number>>(new Set());
  const nextTempIdRef = useRef<number>(900000);

  const miniMetaRef = useRef({ totalBeats: 64, viewBeats: 16 });
  const miniDraggingRef = useRef(false);

  const rulerScrubRef = useRef<boolean>(false);
  const loopDragRef = useRef<{ anchorBeat: number; curBeat: number; moved: boolean } | null>(null);
  const sliceHoverRef = useRef<{ x: number; lane: number; beat: number } | null>(null);
  const slicingRef = useRef<{
    active: boolean;
    changed: boolean;
    cutBeat: number;
    prevY: number;
    slicedIds: Set<string>;
    deleteSmaller: boolean;
  }>({
    active: false,
    changed: false,
    cutBeat: 0,
    prevY: 0,
    slicedIds: new Set(),
    deleteSmaller: false,
  });

  const paintDragRef = useRef<{
    active: boolean;
    lane: number;
    lastBeat: number;
    stepBeats: number;
    changed: boolean;
  } | null>(null);

  const marqueeRef = useRef<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    active: boolean;
    pendingToggle?: { type: 'pattern' | 'audio' | 'auto'; id: number };
  } | null>(null);

  const erasingRef = useRef<{
    active: boolean;
    changed: boolean;
    prevX: number;
    prevY: number;
  }>({ active: false, changed: false, prevX: 0, prevY: 0 });

  const autoNodeDragRef = useRef<{
    clipId: number;
    pointIndex: number;
  } | null>(null);

  const autoTensionDragRef = useRef<{
    clipId: number;
    pointIndex: number;
    startY: number;
    origTension: number;
  } | null>(null);

  const dragRef = useRef<{
    kind: 'move' | 'resize-right' | 'resize-left';
    anchorType: 'pattern' | 'audio' | 'auto';
    anchorId: number;
    anchorStartBeat: number;
    anchorLane: number;
    anchorEndBeat: number;
    beatOffset: number;
    patOrig: Map<
      number,
      { lane: number; start_beat: number; duration_beats: number; offset_beats: number }
    >;
    audOrig: Map<
      number,
      {
        lane: number;
        start_beat: number;
        duration_beats: number;
        offset_beats: number;
        source_beats: number;
        sample_settings: SampleSettingsDto;
      }
    >;
    autoOrig: Map<
      number,
      {
        lane: number;
        start_beat: number;
        duration_beats: number;
        offset_beats: number;
        source_beats: number;
      }
    >;
  } | null>(null);

  const panRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const setClipsBoth = (next: PlaylistClip[]) => {
    localClipsRef.current = next;
    dirtyRef.current = true;
    setLocalClips(next);
  };

  const setAudioBoth = (next: AudioClipInfo[]) => {
    localAudioRef.current = next;
    dirtyRef.current = true;
    setLocalAudioClips(next);
  };

  const setAutoBoth = (next: AutomationClipInfo[]) => {
    localAutoRef.current = next;
    dirtyRef.current = true;
    setLocalAutoClips(next);
  };

  const setSelBoth = (pats: Set<number>, auds: Set<number>, autos: Set<number>) => {
    selPatRef.current = pats;
    selAudRef.current = auds;
    selAutoRef.current = autos;
    dirtyRef.current = true;
    setSelPatIds(pats);
    setSelAudIds(auds);
    setSelAutoIds(autos);
  };

  useEffect(() => {
    liveRecRef.current = liveRecClips;
    countInRef.current = countInBeatsLeft;
    dirtyRef.current = true;
  }, [liveRecClips, countInBeatsLeft]);

  useEffect(() => {
    playlistLanesRef.current = playlistLanes;
    dirtyRef.current = true;
  }, [playlistLanes]);

  useEffect(() => {
    const maxIncoming = Math.max(
      900000,
      ...clips.map((c) => c.id),
      ...audioClips.map((a) => a.id),
      ...automationClips.map((u) => u.id)
    );
    if (nextTempIdRef.current <= maxIncoming) {
      nextTempIdRef.current = maxIncoming + 1;
    }

    setClipsBoth(clips);
    setAudioBoth(audioClips);
    setAutoBoth(automationClips);

    setAudioBank((prev) => {
      const map = new Map<string, AudioPreset>();
      for (const item of prev) map.set(item.file_path, item);
      for (const ac of audioClips) {
        map.set(ac.file_path, {
          name: ac.name,
          file_path: ac.file_path,
          mixer_track: ac.mixer_track ?? 0,
          volume: ac.volume ?? 1.0,
          pitch_cents: ac.pitch_cents ?? 0,
        });
      }
      return Array.from(map.values());
    });

    setAutoBank((prev) => {
      const map = new Map<string, AutoPreset>();
      for (const item of prev) map.set(item.key, item);
      for (const auc of automationClips) {
        const key = automationTargetKey(auc.target);
        map.set(key, {
          key,
          name: auc.name,
          color: auc.color,
          target: auc.target,
          min_val: auc.min_val,
          max_val: auc.max_val,
          points: auc.points,
        });
      }
      return Array.from(map.values());
    });
  }, [clips, audioClips, automationClips]);

  useEffect(() => {
    if (!activeDrag) setInternalGhost(null);
  }, [activeDrag]);

  useEffect(() => {
    return subscribeTelemetry((t) => {
      if (t.playheadBeats !== playheadRef.current || t.isPlaying !== isPlayingRef.current) {
        dirtyOverlayRef.current = true;
      }
      playheadRef.current = t.playheadBeats;
      isPlayingRef.current = t.isPlaying;
    });
  }, []);

  const commitPlaylist = (
    nextClips: PlaylistClip[],
    nextAudio: AudioClipInfo[],
    nextAuto: AutomationClipInfo[]
  ) => {
    setClipsBoth(nextClips);
    setAudioBoth(nextAudio);
    setAutoBoth(nextAuto);
    onSetPlaylistState(nextClips, nextAudio, nextAuto);
  };

  const songAutoLen = Math.max(
    16,
    ...localClips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4),
    ...localAudioClips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4),
    ...localAutoClips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4)
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isFocused) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if (e.ctrlKey || e.metaKey) {
        if (e.code === 'KeyA') {
          e.preventDefault();
          setSelBoth(
            new Set(localClipsRef.current.map((c) => c.id)),
            new Set(localAudioRef.current.map((a) => a.id)),
            new Set(localAutoRef.current.map((u) => u.id))
          );
          return;
        }
        if (e.code === 'KeyC') {
          e.preventDefault();
          const sp = selPatRef.current;
          const sa = selAudRef.current;
          const su = selAutoRef.current;
          onCopyPlaylist(
            localClipsRef.current.filter((c) => sp.has(c.id)),
            localAudioRef.current.filter((a) => sa.has(a.id)),
            localAutoRef.current.filter((u) => su.has(u.id))
          );
          return;
        }
        if (e.code === 'KeyB') {
          e.preventDefault();
          if (e.repeat) return;
          const sp = selPatRef.current;
          const sa = selAudRef.current;
          const su = selAutoRef.current;
          const hasSel = sp.size > 0 || sa.size > 0 || su.size > 0;
          const srcP = hasSel
            ? localClipsRef.current.filter((c) => sp.has(c.id))
            : localClipsRef.current;
          const srcA = hasSel
            ? localAudioRef.current.filter((a) => sa.has(a.id))
            : localAudioRef.current;
          const srcU = hasSel
            ? localAutoRef.current.filter((u) => su.has(u.id))
            : localAutoRef.current;
          if (srcP.length === 0 && srcA.length === 0 && srcU.length === 0) return;

          const allStarts = [
            ...srcP.map((c) => c.start_beat),
            ...srcA.map((a) => a.start_beat),
            ...srcU.map((u) => u.start_beat),
          ];
          const allEnds = [
            ...srcP.map((c) => c.start_beat + c.duration_beats),
            ...srcA.map((a) => a.start_beat + a.duration_beats),
            ...srcU.map((u) => u.start_beat + u.duration_beats),
          ];
          const minStart = Math.min(...allStarts);
          const maxStart = Math.max(...allStarts);
          const maxEnd = Math.max(...allEnds);

          let shift: number;
          if (!hasSel) {
            shift = songAutoLen;
          } else {
            const onlyAudio = srcP.length === 0 && srcU.length === 0 && srcA.length > 0;
            const spanByStarts = maxStart - minStart;
            const rawSpan = maxEnd - minStart;
            if (onlyAudio && maxEnd - maxStart <= 2.0) {
              shift = Math.max(1, Math.ceil((spanByStarts + snapBeats - 1e-5) / 4) * 4);
            } else {
              shift = rawSpan < 1 ? rawSpan : Math.ceil(rawSpan / 4 - 1e-5) * 4;
            }
          }

          const newPatIds = new Set<number>();
          const newAudIds = new Set<number>();
          const newAutoIds = new Set<number>();
          const addedP = srcP.map((c) => {
            const id = nextTempIdRef.current++;
            newPatIds.add(id);
            return { ...c, id, start_beat: c.start_beat + shift };
          });
          const addedA = srcA.map((a) => {
            const id = nextTempIdRef.current++;
            newAudIds.add(id);
            return {
              ...a,
              id,
              group_id: a.group_id || a.id,
              start_beat: a.start_beat + shift,
            };
          });
          const addedU = srcU.map((u) => {
            const id = nextTempIdRef.current++;
            newAutoIds.add(id);
            return {
              ...u,
              id,
              start_beat: u.start_beat + shift,
              points: u.points.map((pt) => ({ ...pt })),
            };
          });

          setSelBoth(newPatIds, newAudIds, newAutoIds);
          commitPlaylist(
            [...localClipsRef.current, ...addedP],
            [...localAudioRef.current, ...addedA],
            [...localAutoRef.current, ...addedU]
          );
          return;
        }
        return;
      }

           if (!typingPianoEnabled) {
             if (e.code === 'KeyP' || e.code === 'KeyB') {
               setTool('draw');
               return;
             }
             if (e.code === 'KeyC') {
               setTool('slice');
               return;
             }
             if (e.code === 'KeyE') {
               setTool('erase');
               return;
             }
           }


      if (e.key === 'Delete' || e.key === 'Backspace') {
        const sp = selPatRef.current;
        const sa = selAudRef.current;
        const su = selAutoRef.current;
        if (sp.size > 0 || sa.size > 0 || su.size > 0) {
          e.preventDefault();
          const nextP = localClipsRef.current.filter((c) => !sp.has(c.id));
          const nextA = localAudioRef.current.filter((a) => !sa.has(a.id));
          const nextU = localAutoRef.current.filter((u) => !su.has(u.id));
          setSelBoth(new Set(), new Set(), new Set());
          commitPlaylist(nextP, nextA, nextU);
        }
        return;
      }

      if (e.key === 'Escape') {
        setSelBoth(new Set(), new Set(), new Set());
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFocused, songAutoLen, snapBeats, onCopyPlaylist]);

  const activeGhost = externalGhost ?? internalGhost;

  useEffect(() => {
    dirtyRef.current = true;
    dirtyOverlayRef.current = true;
    let raf = 0;

    const draw = () => {
      const canvas = canvasRef.current;
      const mini = miniMapRef.current;
      const wrap = wrapRef.current;
      if (!canvas || !mini || !wrap) {
        raf = requestAnimationFrame(draw);
        return;
      }

      const dpr = window.devicePixelRatio || 1;
      const cw = Math.max(360, wrap.clientWidth);
      const ch = Math.max(150, wrap.clientHeight);
      const mw = Math.max(200, mini.parentElement?.clientWidth ?? cw);
      const mh = 24;

      const curLiveRec = liveRecRef.current;
      const curCountIn = countInRef.current;

      const sizeChanged =
        cw !== lastSizeRef.current.w ||
        ch !== lastSizeRef.current.h ||
        dpr !== lastSizeRef.current.dpr;
      const interacting =
        activeGhost !== null ||
        miniDraggingRef.current ||
        marqueeRef.current !== null ||
        erasingRef.current.active ||
        slicingRef.current.active ||
        sliceHoverRef.current !== null ||
        loopDragRef.current !== null ||
        rulerScrubRef.current ||
        dragRef.current !== null ||
        panRef.current !== null ||
        autoNodeDragRef.current !== null ||
        autoTensionDragRef.current !== null;

      if (!dirtyRef.current && !sizeChanged && !interacting) {
        raf = requestAnimationFrame(draw);
        return;
      }
      dirtyRef.current = false;
      dirtyOverlayRef.current = true;
      lastSizeRef.current = { w: cw, h: ch, dpr };

      if (canvas.width !== Math.floor(cw * dpr) || canvas.height !== Math.floor(ch * dpr)) {
        canvas.width = Math.floor(cw * dpr);
        canvas.height = Math.floor(ch * dpr);
        canvas.style.width = `${cw}px`;
        canvas.style.height = `${ch}px`;
      }
      if (mini.width !== Math.floor(mw * dpr) || mini.height !== Math.floor(mh * dpr)) {
        mini.width = Math.floor(mw * dpr);
        mini.height = Math.floor(mh * dpr);
        mini.style.width = `${mw}px`;
        mini.style.height = `${mh}px`;
      }

      const ctx = canvas.getContext('2d');
      const mctx = mini.getContext('2d');
      if (!ctx || !mctx) {
        raf = requestAnimationFrame(draw);
        return;
      }

      const sx = scrollRef.current.x;
      const sy = scrollRef.current.y;
      const viewStartBeat = sx / pxPerBeat;
      const viewBeats = Math.max(2, (cw - HEADER_W) / pxPerBeat);
      const liveMaxEnd = Math.max(
        0,
        ...curLiveRec.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4)
      );
      const miniTotalBeats = Math.max(
        64,
        Math.max(songAutoLen, liveMaxEnd) + 16,
        viewStartBeat + viewBeats + 12
      );
      miniMetaRef.current = { totalBeats: miniTotalBeats, viewBeats };

      mctx.save();
      mctx.scale(dpr, dpr);
      mctx.fillStyle = '#141820';
      mctx.fillRect(0, 0, mw, mh);

      const maxLane = Math.max(
        7,
        ...localClips.map((c) => c.lane),
        ...localAudioClips.map((c) => c.lane),
        ...localAutoClips.map((c) => c.lane),
        ...curLiveRec.map((c) => c.lane)
      );

      for (const c of localClips) {
        const pat = patterns.find((p) => p.id === c.pattern_id);
        const x = (c.start_beat / miniTotalBeats) * mw;
        const w = Math.max(3, (c.duration_beats / miniTotalBeats) * mw);
        const y = 3 + (c.lane / (maxLane + 1)) * (mh - 6);
        mctx.fillStyle = pat?.color ?? LANE_PALETTE[c.lane % LANE_PALETTE.length];
        mctx.fillRect(x, y, w, 2);
      }
      for (const ac of localAudioClips) {
        const x = (ac.start_beat / miniTotalBeats) * mw;
        const w = Math.max(3, (ac.duration_beats / miniTotalBeats) * mw);
        const y = 3 + (ac.lane / (maxLane + 1)) * (mh - 6);
        mctx.fillStyle = LANE_PALETTE[ac.lane % LANE_PALETTE.length];
        mctx.fillRect(x, y, w, 2);
      }
      for (const auc of localAutoClips) {
        const x = (auc.start_beat / miniTotalBeats) * mw;
        const w = Math.max(3, (auc.duration_beats / miniTotalBeats) * mw);
        const y = 3 + (auc.lane / (maxLane + 1)) * (mh - 6);
        mctx.fillStyle = auc.color || '#a855f7';
        mctx.fillRect(x, y, w, 2);
      }
      for (const rc of curLiveRec) {
        const x = (rc.start_beat / miniTotalBeats) * mw;
        const w = Math.max(4, (rc.duration_beats / miniTotalBeats) * mw);
        const y = 3 + (rc.lane / (maxLane + 1)) * (mh - 6);
        mctx.fillStyle = '#ef4444';
        mctx.fillRect(x, y, w, 2.5);
      }

      const vx = (viewStartBeat / miniTotalBeats) * mw;
      const vw = Math.max(14, (viewBeats / miniTotalBeats) * mw);
      mctx.fillStyle = 'rgba(226, 232, 240, 0.08)';
      mctx.fillRect(vx, 1, vw, mh - 2);
      mctx.strokeStyle = 'rgba(226, 232, 240, 0.45)';
      mctx.lineWidth = 1.2;
      mctx.strokeRect(vx + 0.5, 1, vw - 1, mh - 2);
      mctx.restore();

      const liveRecLanes = new Set<number>();
      for (const rc of curLiveRec) {
        liveRecLanes.add(rc.lane);
      }

      const laneColors = new Map<number, string>();
      for (const c of localClips) {
        if (!laneColors.has(c.lane)) {
          const pat = patterns.find((p) => p.id === c.pattern_id);
          laneColors.set(c.lane, pat?.color ?? LANE_PALETTE[c.lane % LANE_PALETTE.length]);
        }
      }
      for (const ac of localAudioClips) {
        if (!laneColors.has(ac.lane)) {
          laneColors.set(ac.lane, LANE_PALETTE[ac.lane % LANE_PALETTE.length]);
        }
      }
      for (const auc of localAutoClips) {
        if (!laneColors.has(auc.lane)) {
          laneColors.set(auc.lane, auc.color || LANE_PALETTE[auc.lane % LANE_PALETTE.length]);
        }
      }

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = '#14171f';
      ctx.fillRect(0, 0, cw, ch);

      const firstLane = Math.max(0, Math.floor(sy / laneHeight));
      const lastLane = Math.ceil((sy + ch - RULER_H) / laneHeight);
      const firstBeat = Math.max(0, Math.floor(sx / pxPerBeat));
      const lastBeat = Math.ceil((sx + cw - HEADER_W) / pxPerBeat);

      ctx.save();
      ctx.beginPath();
      ctx.rect(HEADER_W, RULER_H, cw - HEADER_W, ch - RULER_H);
      ctx.clip();

      for (let lane = firstLane; lane <= lastLane; lane++) {
        const y = RULER_H + lane * laneHeight - sy;
        const isDropLane = activeGhost?.lane === lane;
        const isRecLane = liveRecLanes.has(lane);
        const customCol = playlistLanesRef.current[lane]?.color?.trim();
        ctx.fillStyle = isDropLane
          ? 'rgba(16, 185, 129, 0.16)'
          : isRecLane
            ? 'rgba(239, 68, 68, 0.08)'
            : customCol
              ? hexToRgba(customCol, lane % 2 === 0 ? 0.075 : 0.05)
              : lane % 2 === 0
                ? '#191d26'
                : '#161a22';
        ctx.fillRect(HEADER_W, y, cw - HEADER_W, laneHeight);
        ctx.strokeStyle = 'rgba(255,255,255,0.045)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(HEADER_W, y + laneHeight);
        ctx.lineTo(cw, y + laneHeight);
        ctx.stroke();
      }

      for (let b = firstBeat; b <= lastBeat; b++) {
        const x = HEADER_W + b * pxPerBeat - sx;
        const isTwoBar = b % 8 === 0;
        const isBar = b % 4 === 0;
        ctx.strokeStyle = isTwoBar
          ? 'rgba(255,255,255,0.12)'
          : isBar
            ? 'rgba(255,255,255,0.07)'
            : 'rgba(255,255,255,0.025)';
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, ch);
        ctx.stroke();
      }

      for (const c of localClips) {
        const x = HEADER_W + c.start_beat * pxPerBeat - sx;
        const w = Math.max(8, c.duration_beats * pxPerBeat);
        const y = RULER_H + c.lane * laneHeight - sy + 2;
        const h = laneHeight - 4;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isSel = selPatIds.has(c.id);
        const pat = patterns.find((p) => p.id === c.pattern_id);
        const color = pat?.color ?? LANE_PALETTE[c.lane % LANE_PALETTE.length];
        const patLen = getPatternAutoLengthBeats(pat);
        const clipOff = c.offset_beats ?? 0;

        ctx.fillStyle = isSel ? 'rgba(82, 24, 48, 0.72)' : hexToRgba(color, 0.17);
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();

        ctx.fillStyle = isSel ? '#f43f5e' : hexToRgba(color, 0.68);
        ctx.beginPath();
        ctx.roundRect(x, y, w, 15, [5, 5, 0, 0]);
        ctx.fill();

        ctx.strokeStyle = isSel ? '#ffffff' : hexToRgba(color, 0.78);
        ctx.lineWidth = isSel ? 1.8 : 1;
        ctx.beginPath();
        ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 5);
        ctx.stroke();

        ctx.fillStyle = '#f8fafc';
        ctx.font = '600 10px Inter, sans-serif';
        if (w > 24) {
          ctx.fillText(pat ? pat.name : `Pattern ${c.pattern_id + 1}`, x + 7, y + 11);
        }

        if (pat) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x + 2, y + 16, w - 4, h - 18);
          ctx.clip();
          ctx.fillStyle = isSel ? '#fda4af' : color;

          const startRep = Math.floor(clipOff / patLen);
          const endRep = Math.ceil((clipOff + c.duration_beats) / patLen);
          for (let rep = startRep; rep < endRep; rep++) {
            const repOff = rep * patLen - clipOff;
            for (const notes of pat.channel_notes) {
              for (const n of notes) {
                const ns = repOff + n.start_beat;
                const ne = ns + n.duration;
                if (ne <= 0 || ns >= c.duration_beats) continue;
                const vs = Math.max(0, ns);
                const ve = Math.min(c.duration_beats, ne);
                const nx = x + vs * pxPerBeat;
                const nw = Math.max(2.5, (ve - vs) * pxPerBeat);
                const ny = y + 18 + ((90 - Math.min(90, Math.max(24, n.key))) / 66) * (h - 23);
                ctx.fillRect(nx, ny, nw, 2.5);
              }
            }
          }
          ctx.restore();
        }
      }

      for (const ac of localAudioClips) {
        const x = HEADER_W + ac.start_beat * pxPerBeat - sx;
        const w = Math.max(8, ac.duration_beats * pxPerBeat);
        const y = RULER_H + ac.lane * laneHeight - sy + 2;
        const h = laneHeight - 4;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isSel = selAudIds.has(ac.id);
        const isMuted = ac.sample_settings?.enabled === false;
        const color = isMuted
          ? '#64748b'
          : ac.color || LANE_PALETTE[ac.lane % LANE_PALETTE.length];
        const acOff = ac.offset_beats ?? 0;
        const srcBeats =
          ac.source_beats && ac.source_beats > 0.01 ? ac.source_beats : acOff + ac.duration_beats;
        const startFrac = Math.min(1, Math.max(0, acOff / srcBeats));
        const endFrac = Math.min(
          1,
          Math.max(startFrac + 0.001, (acOff + ac.duration_beats) / srcBeats)
        );

        ctx.save();
        if (isMuted) ctx.globalAlpha = 0.52;

        ctx.fillStyle = isSel ? 'rgba(82, 24, 48, 0.72)' : hexToRgba(color, 0.14);
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x + 1, y + 1, w - 2, h - 2, 4);
        ctx.clip();

        const visX0 = Math.max(HEADER_W, x);
        const visX1 = Math.min(cw, x + w);
        const visW = visX1 - visX0;
        if (visW > 1) {
          const visStartFrac = startFrac + ((visX0 - x) / w) * (endFrac - startFrac);
          const visEndFrac = startFrac + ((visX1 - x) / w) * (endFrac - startFrac);
          const targetBins = Math.round(visW * dpr);
          const hd = requestWaveformSlice(
            ac.file_path,
            ac.sample_settings ?? null,
            visStartFrac,
            visEndFrac,
            targetBins,
            () => {
              dirtyRef.current = true;
            }
          );
          const pCol = isSel ? '#fb7185' : color;
          const cCol = isSel ? 'rgba(255, 255, 255, 0.34)' : 'rgba(255, 255, 255, 0.28)';
          if (hd) {
            drawHdWaveform(ctx, visX0, y + 15, visW, h - 16, hd, pCol, cCol, dpr);
          } else {
            drawCrispFallbackWaveform(
              ctx,
              visX0,
              y + 15,
              visW,
              h - 16,
              ac.peaks_min,
              ac.peaks_max,
              ac.peaks_rms,
              visStartFrac,
              visEndFrac,
              pCol,
              cCol,
              dpr
            );
          }
        }

        ctx.fillStyle = isSel ? '#f43f5e' : hexToRgba(color, 0.65);
        ctx.fillRect(x, y, w, 15);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '600 10px Inter, sans-serif';
        if (w > 24) {
          const mixLbl = (ac.mixer_track ?? 0) === 0 ? 'M' : `In${ac.mixer_track}`;
          const pitchLbl =
            (ac.pitch_cents ?? 0) !== 0
              ? ` ${ac.pitch_cents! > 0 ? '+' : ''}${Math.round(ac.pitch_cents!)}ct`
              : '';
          const strMode = ac.sample_settings?.stretch_mode;
          const strTag =
            strMode && strMode !== 'Resample'
              ? ` · ${strMode === 'StretchPro' ? 'Pro' : 'Str'}`
              : (ac.sample_settings?.time_beats ?? 0) > 0.0001
                ? ' · Lock'
                : '';
          ctx.fillText(`${ac.name} [${mixLbl}${pitchLbl}${strTag}]`, x + 6, y + 11);
        }
        ctx.restore();

        ctx.strokeStyle = isSel ? '#ffffff' : hexToRgba(color, 0.78);
        ctx.lineWidth = isSel ? 1.8 : 1;
        ctx.beginPath();
        ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 5);
        ctx.stroke();
        ctx.restore();
      }

      for (const auc of localAutoClips) {
        const x = HEADER_W + auc.start_beat * pxPerBeat - sx;
        const w = Math.max(8, auc.duration_beats * pxPerBeat);
        const y = RULER_H + auc.lane * laneHeight - sy + 2;
        const h = laneHeight - 4;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isSel = selAutoIds.has(auc.id);
        const isEdited = auc.id === selectedAutoClipId;
        const color = auc.color || LANE_PALETTE[auc.lane % LANE_PALETTE.length];
        const aucOff = auc.offset_beats ?? 0;
        const srcBeats =
          auc.source_beats && auc.source_beats > 0.01 ? auc.source_beats : aucOff + auc.duration_beats;

        ctx.fillStyle = isSel ? 'rgba(82, 24, 48, 0.72)' : hexToRgba(color, 0.14);
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x + 1, y + 1, w - 2, h - 2, 4);
        ctx.clip();

        ctx.fillStyle = isSel ? '#f43f5e' : hexToRgba(color, 0.68);
        ctx.fillRect(x, y, w, 15);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '600 10px Inter, sans-serif';
        if (w > 24) {
          ctx.fillText(`📈 ${auc.name}`, x + 6, y + 11);
        }

        const cyTop = y + 18;
        const cyBot = y + h - 5;
        const curveH = Math.max(6, cyBot - cyTop);

        if (auc.points.length > 0) {
          const steps = Math.min(180, Math.max(16, Math.floor(w / 3)));

          ctx.beginPath();
          ctx.moveTo(x, cyBot + 4);
          for (let s = 0; s <= steps; s++) {
            const localB = aucOff + (s / steps) * auc.duration_beats;
            const nx = Math.min(1, Math.max(0, localB / Math.max(0.01, srcBeats)));
            const ny = evalAutomationPoints(auc.points, nx);
            ctx.lineTo(x + (s / steps) * w, cyBot - ny * curveH);
          }
          ctx.lineTo(x + w, cyBot + 4);
          ctx.closePath();
          ctx.fillStyle = hexToRgba(color, 0.18);
          ctx.fill();

          ctx.strokeStyle = color;
          ctx.lineWidth = 2;
          ctx.beginPath();
          for (let s = 0; s <= steps; s++) {
            const localB = aucOff + (s / steps) * auc.duration_beats;
            const nx = Math.min(1, Math.max(0, localB / Math.max(0.01, srcBeats)));
            const ny = evalAutomationPoints(auc.points, nx);
            const px = x + (s / steps) * w;
            const py = cyBot - ny * curveH;
            if (s === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.stroke();

          if (w > 22) {
            for (let i = 0; i < auc.points.length; i++) {
              const p = auc.points[i];
              const localBeat = p.x * srcBeats - aucOff;
              if (localBeat < -0.001 || localBeat > auc.duration_beats + 0.001) continue;
              const px = x + (localBeat / auc.duration_beats) * w;
              const py = cyBot - p.y * curveH;

              if (i < auc.points.length - 1) {
                const nextLocal = auc.points[i + 1].x * srcBeats - aucOff;
                const segPx = ((nextLocal - localBeat) / auc.duration_beats) * w;
                if (segPx > 26 && nextLocal <= auc.duration_beats + 0.001) {
                  const mx = (p.x + auc.points[i + 1].x) * 0.5;
                  const my = evalAutomationPoints(auc.points, mx);
                  const hx = x + ((mx * srcBeats - aucOff) / auc.duration_beats) * w;
                  const hy = cyBot - my * curveH;
                  ctx.fillStyle = '#14171f';
                  ctx.strokeStyle = '#e2e8f0';
                  ctx.lineWidth = 1.3;
                  ctx.beginPath();
                  ctx.arc(hx, hy, 2.8, 0, Math.PI * 2);
                  ctx.fill();
                  ctx.stroke();
                }
              }

              ctx.fillStyle =
                autoNodeDragRef.current?.clipId === auc.id &&
                autoNodeDragRef.current?.pointIndex === i
                  ? '#ffffff'
                  : color;
              ctx.strokeStyle = '#14171f';
              ctx.lineWidth = 1.3;
              ctx.beginPath();
              ctx.arc(px, py, 4.2, 0, Math.PI * 2);
              ctx.fill();
              ctx.stroke();
            }
          }
        }
        ctx.restore();

        ctx.strokeStyle = isSel ? '#ffffff' : isEdited ? '#fde68a' : hexToRgba(color, 0.78);
        ctx.lineWidth = isSel || isEdited ? 1.8 : 1;
        ctx.beginPath();
        ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 5);
        ctx.stroke();
      }

      for (const rc of curLiveRec) {
        const x = HEADER_W + rc.start_beat * pxPerBeat - sx;
        const w = Math.max(18, rc.duration_beats * pxPerBeat);
        const y = RULER_H + rc.lane * laneHeight - sy + 2;
        const h = laneHeight - 4;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isCi = curCountIn > 0.01;
        ctx.fillStyle = isCi ? 'rgba(180, 83, 9, 0.28)' : 'rgba(127, 29, 29, 0.42)';
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x + 1, y + 1, w - 2, h - 2, 4);
        ctx.clip();

        if (rc.peaks_max.length > 0) {
          drawDawWaveform(
            ctx,
            x,
            y + 15,
            w,
            h - 16,
            rc.peaks_min,
            rc.peaks_max,
            [],
            cw,
            '#f87185',
            0,
            1
          );
        } else {
          const midY = y + 15 + (h - 16) / 2;
          ctx.fillStyle = isCi ? 'rgba(251, 191, 36, 0.5)' : 'rgba(248, 113, 113, 0.5)';
          ctx.fillRect(x, midY, w, 1.5);
        }

        ctx.fillStyle = isCi ? '#d97706' : '#dc2626';
        ctx.fillRect(x, y, w, 15);
        ctx.fillStyle = '#ffffff';
        ctx.font = '700 10px Inter, sans-serif';
        if (w > 22) {
          const lbl = isCi
            ? `⏱ Count-In ${Math.ceil(curCountIn)} · Ins ${rc.mixer_id}`
            : `● REC · Insert ${rc.mixer_id}`;
          ctx.fillText(lbl, x + 6, y + 11);
        }
        ctx.restore();

        ctx.strokeStyle = isCi ? '#fbbf24' : '#ef4444';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 5);
        ctx.stroke();
      }

      if (sliceHoverRef.current && (tool === 'slice' || slicingRef.current.active)) {
        const cutBeat = slicingRef.current.active
          ? slicingRef.current.cutBeat
          : sliceHoverRef.current.beat;
        const cx = HEADER_W + cutBeat * pxPerBeat - sx;
        if (cx >= HEADER_W && cx <= cw) {
          ctx.strokeStyle = '#f97316';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(cx, RULER_H);
          ctx.lineTo(cx, ch);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      if (activeAutoTooltip) {
        const tx = activeAutoTooltip.x;
        const ty = Math.max(RULER_H + 16, activeAutoTooltip.y - 12);
        ctx.fillStyle = 'rgba(15, 23, 42, 0.94)';
        ctx.strokeStyle = '#fbbf24';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(tx - 26, ty - 14, 58, 17, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#fde68a';
        ctx.font = 'bold 10px Inter, sans-serif';
        ctx.fillText(activeAutoTooltip.text, tx - 21, ty - 2);
      }

      if (activeGhost) {
        const gx = HEADER_W + activeGhost.startBeat * pxPerBeat - sx;
        const gw = Math.max(pxPerBeat * 4, 96);
        const gy = RULER_H + activeGhost.lane * laneHeight - sy + 2;
        const gh = laneHeight - 4;

        ctx.fillStyle = 'rgba(16, 185, 129, 0.25)';
        ctx.beginPath();
        ctx.roundRect(gx, gy, gw, gh, 5);
        ctx.fill();
        ctx.strokeStyle = '#34d399';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = '#ecfdf5';
        ctx.font = 'bold 10px Inter, sans-serif';
        ctx.fillText(
          `+ ${activeGhost.label} (Bar ${Math.floor(activeGhost.startBeat / 4) + 1})`,
          gx + 6,
          gy + 22
        );
      }

      const mq = marqueeRef.current;
      if (mq && mq.active) {
        const mx = Math.min(mq.startX, mq.curX);
        const my = Math.min(mq.startY, mq.curY);
        const mw = Math.abs(mq.curX - mq.startX);
        const mh = Math.abs(mq.curY - mq.startY);
        ctx.fillStyle = 'rgba(34, 211, 238, 0.14)';
        ctx.fillRect(mx, my, mw, mh);
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 1.4;
        ctx.strokeRect(mx, my, mw, mh);
      }
      ctx.restore();

      ctx.fillStyle = '#171b23';
      ctx.fillRect(HEADER_W, 0, cw - HEADER_W, RULER_H);
      ctx.strokeStyle = '#262b36';
      ctx.beginPath();
      ctx.moveTo(0, RULER_H);
      ctx.lineTo(cw, RULER_H);
      ctx.stroke();

      ctx.fillStyle = '#8b94a3';
      ctx.font = '600 10px Inter, sans-serif';
      const firstBar = Math.floor(firstBeat / 4) * 4;
      const barStep = pxPerBeat < 16 ? 8 : 4;
      for (let b = firstBar; b <= lastBeat; b += barStep) {
        const bx = HEADER_W + b * pxPerBeat - sx;
        if (bx >= HEADER_W - 10 && bx <= cw) {
          ctx.fillText(`${b / 4 + 1}`, bx + 4, 15);
        }
      }

      const liveLoop = loopDragRef.current
        ? {
            enabled: true,
            startBeat: Math.min(loopDragRef.current.anchorBeat, loopDragRef.current.curBeat),
            endBeat: Math.max(loopDragRef.current.anchorBeat, loopDragRef.current.curBeat),
          }
        : loopRange;

      if (liveLoop.enabled && liveLoop.endBeat > liveLoop.startBeat) {
        const lx1 = Math.max(HEADER_W, HEADER_W + liveLoop.startBeat * pxPerBeat - sx);
        const lx2 = Math.min(cw, HEADER_W + liveLoop.endBeat * pxPerBeat - sx);
        if (lx2 > lx1) {
          ctx.fillStyle = 'rgba(239, 68, 68, 0.34)';
          ctx.fillRect(lx1, 0, lx2 - lx1, RULER_H);
          ctx.fillStyle = '#f87171';
          ctx.fillRect(lx1, 0, lx2 - lx1, 3);
        }
      }

      ctx.fillStyle = '#14171f';
      ctx.fillRect(0, RULER_H, HEADER_W, ch - RULER_H);

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, RULER_H, HEADER_W, ch - RULER_H);
      ctx.clip();
      for (let lane = firstLane; lane <= lastLane; lane++) {
        const y = RULER_H + lane * laneHeight - sy + 2;
        const h = laneHeight - 4;
        const isDropLane = activeGhost?.lane === lane;
        const isRecLane = liveRecLanes.has(lane);
        const customLane = playlistLanesRef.current[lane];
        const customName = customLane?.name?.trim();
        const customCol = customLane?.color?.trim();
        const laneCol = isRecLane ? '#ef4444' : customCol || laneColors.get(lane);
        const laneTitle = customName || `Track ${lane + 1}`;

        ctx.fillStyle = isDropLane
          ? 'rgba(16, 185, 129, 0.35)'
          : isRecLane
            ? 'rgba(239, 68, 68, 0.28)'
            : laneCol
              ? hexToRgba(laneCol, 0.44)
              : '#212631';
        ctx.beginPath();
        ctx.roundRect(4, y, HEADER_W - 8, h, 5);
        ctx.fill();

        if (laneCol || isDropLane) {
          ctx.fillStyle = isDropLane ? '#34d399' : laneCol!;
          ctx.beginPath();
          ctx.roundRect(4, y, 3.5, h, [5, 0, 0, 5]);
          ctx.fill();
        }

        ctx.strokeStyle = laneCol ? hexToRgba(laneCol, 0.55) : '#2b313e';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(4.5, y + 0.5, HEADER_W - 9, h - 1, 5);
        ctx.stroke();

        ctx.save();
        ctx.beginPath();
        ctx.rect(8, y, HEADER_W - 28, h);
        ctx.clip();
        ctx.fillStyle = laneCol || isDropLane ? '#f8fafc' : '#8b94a3';
        ctx.font = '600 11px Inter, sans-serif';
        ctx.fillText(isRecLane ? `● ${laneTitle}` : laneTitle, 13, y + 16);
        ctx.restore();

        if (h >= 38) {
          ctx.fillStyle = 'rgba(255,255,255,0.45)';
          ctx.font = '10px Inter, sans-serif';
          ctx.fillText('🔊', HEADER_W - 22, y + h - 7);
        }
      }
      ctx.restore();

      ctx.fillStyle = '#181c24';
      ctx.fillRect(0, 0, HEADER_W, RULER_H);
      ctx.strokeStyle = '#262b36';
      ctx.beginPath();
      ctx.moveTo(HEADER_W, 0);
      ctx.lineTo(HEADER_W, ch);
      ctx.stroke();
      ctx.fillStyle = '#7c8596';
      ctx.font = '600 10px Inter, sans-serif';
      ctx.fillText('Playlist', 12, 15);
      ctx.restore();

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [
    localClips,
    localAudioClips,
    localAutoClips,
    selPatIds,
    selAudIds,
    selAutoIds,
    selectedAutoClipId,
    activeAutoTooltip,
    patterns,
    songAutoLen,
    pxPerBeat,
    laneHeight,
    activeGhost,
    loopRange,
    tool,
  ]);

  useEffect(() => {
    dirtyOverlayRef.current = true;
    let raf = 0;

    const drawPlayhead = () => {
      const pCanvas = playheadCanvasRef.current;
      const mCanvas = miniPlayheadRef.current;
      const wrap = wrapRef.current;
      if (!pCanvas || !mCanvas || !wrap) {
        raf = requestAnimationFrame(drawPlayhead);
        return;
      }

      const dpr = window.devicePixelRatio || 1;
      const cw = Math.max(360, wrap.clientWidth);
      const ch = Math.max(150, wrap.clientHeight);
      const mw = Math.max(200, mCanvas.parentElement?.clientWidth ?? cw);
      const mh = 24;
      const sx = scrollRef.current.x;
      const curBeat = playheadRef.current;

      const changed =
        dirtyOverlayRef.current ||
        isPlayingRef.current ||
        curBeat !== lastOverlayRef.current.beat ||
        sx !== lastOverlayRef.current.sx ||
        cw !== lastOverlayRef.current.w ||
        ch !== lastOverlayRef.current.h ||
        songMode !== lastOverlayRef.current.songMode;

      if (!changed) {
        raf = requestAnimationFrame(drawPlayhead);
        return;
      }

      dirtyOverlayRef.current = false;
      lastOverlayRef.current = { beat: curBeat, sx, w: cw, h: ch, songMode };

      if (pCanvas.width !== Math.floor(cw * dpr) || pCanvas.height !== Math.floor(ch * dpr)) {
        pCanvas.width = Math.floor(cw * dpr);
        pCanvas.height = Math.floor(ch * dpr);
        pCanvas.style.width = `${cw}px`;
        pCanvas.style.height = `${ch}px`;
      }
      if (mCanvas.width !== Math.floor(mw * dpr) || mCanvas.height !== Math.floor(mh * dpr)) {
        mCanvas.width = Math.floor(mw * dpr);
        mCanvas.height = Math.floor(mh * dpr);
        mCanvas.style.width = `${mw}px`;
        mCanvas.style.height = `${mh}px`;
      }

      const pctx = pCanvas.getContext('2d');
      const mctx = mCanvas.getContext('2d');
      if (pctx) {
        pctx.save();
        pctx.scale(dpr, dpr);
        pctx.clearRect(0, 0, cw, ch);
        if (songMode) {
          const px = HEADER_W + curBeat * pxPerBeat - sx;
          if (px >= HEADER_W && px <= cw) {
            pctx.strokeStyle = '#e2e8f0';
            pctx.lineWidth = 1.6;
            pctx.beginPath();
            pctx.moveTo(px, RULER_H);
            pctx.lineTo(px, ch);
            pctx.stroke();
          }
          if (px >= HEADER_W - 6 && px <= cw + 6) {
            pctx.fillStyle = '#e2e8f0';
            pctx.beginPath();
            pctx.moveTo(px - 5, 13);
            pctx.lineTo(px + 5, 13);
            pctx.lineTo(px, 21);
            pctx.closePath();
            pctx.fill();
          }
        }
        pctx.restore();
      }

      if (mctx) {
        mctx.save();
        mctx.scale(dpr, dpr);
        mctx.clearRect(0, 0, mw, mh);
        if (songMode) {
          const { totalBeats } = miniMetaRef.current;
          const mpx = (curBeat / totalBeats) * mw;
          mctx.strokeStyle = '#ffffff';
          mctx.lineWidth = 1.4;
          mctx.beginPath();
          mctx.moveTo(mpx, 0);
          mctx.lineTo(mpx, mh);
          mctx.stroke();

          mctx.fillStyle = '#ffffff';
          mctx.beginPath();
          mctx.moveTo(mpx - 3.5, 0);
          mctx.lineTo(mpx + 3.5, 0);
          mctx.lineTo(mpx, 5);
          mctx.closePath();
          mctx.fill();
        }
        mctx.restore();
      }

      raf = requestAnimationFrame(drawPlayhead);
    };

    raf = requestAnimationFrame(drawPlayhead);
    return () => cancelAnimationFrame(raf);
  }, [songAutoLen, songMode, pxPerBeat]);

  const syncDataset = () => {
    dirtyRef.current = true;
    dirtyOverlayRef.current = true;
    if (canvasRef.current) {
      canvasRef.current.dataset.scrollX = String(scrollRef.current.x);
      canvasRef.current.dataset.scrollY = String(scrollRef.current.y);
    }
  };

  const snapBeatVal = (b: number, altKey: boolean) => {
    if (snapEnabled && !altKey) {
      return Math.max(0, Math.round(b / snapBeats) * snapBeats);
    }
    return Math.max(0, Math.round(b * 20) / 20);
  };

  const snapFloorVal = (b: number, altKey: boolean) => {
    if (snapEnabled && !altKey) {
      return Math.max(0, Math.floor(b / snapBeats) * snapBeats);
    }
    return Math.max(0, Math.round(b * 20) / 20);
  };

  const coordsFromClient = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { lane: 0, beat: 0, x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width / Math.max(1, canvas.clientWidth);
    const scaleY = rect.height / Math.max(1, canvas.clientHeight);
    const x = (clientX - rect.left) / scaleX;
    const y = (clientY - rect.top) / scaleY;
    const beat = Math.max(0, (x - HEADER_W + scrollRef.current.x) / pxPerBeat);
    const lane = Math.max(0, Math.floor((y - RULER_H + scrollRef.current.y) / laneHeight));
    return { lane, beat, x, y };
  };

  const coordsFromCanvasXY = (x: number, y: number) => {
    const beat = Math.max(0, (x - HEADER_W + scrollRef.current.x) / pxPerBeat);
    const lane = Math.max(0, Math.floor((y - RULER_H + scrollRef.current.y) / laneHeight));
    return { lane, beat };
  };

  const panFromMiniMap = (clientX: number) => {
    const mini = miniMapRef.current;
    if (!mini) return;
    const rect = mini.getBoundingClientRect();
    const t = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const { totalBeats, viewBeats } = miniMetaRef.current;
    const centerBeat = t * totalBeats;
    const targetStartBeat = Math.max(0, centerBeat - viewBeats / 2);
    scrollRef.current.x = targetStartBeat * pxPerBeat;
    syncDataset();
  };

  const createAutomationClipFromChoice = () => {
    const mt = mixerTracks.find((m) => m.id === selectedMixerTrackId) ?? mixerTracks[0];
    const mId = mt?.id ?? 0;
    const mName = mt?.name ?? 'Master';

    let target: AutomationTarget;
    let name: string;
    let minVal = 0;
    let maxVal = 1;
    let points: AutomationPoint[] = [...AUTO_PRESET_SHAPES['Ramp ↑'].map((p) => ({ ...p }))];

    if (newAutoChoice === 'LastTouched' && lastTouched) {
      target = {
        kind: 'PluginParam',
        instance_id: lastTouched.instance_id,
        param_id: lastTouched.param_id,
        param_name: lastTouched.param_name,
      };
      name = `${lastTouched.plugin_name} · ${lastTouched.param_name}`;
      points = [
        { x: 0, y: Math.min(1, Math.max(0, lastTouched.value)), tension: 0 },
        { x: 1, y: Math.min(1, Math.max(0, lastTouched.value)), tension: 0 },
      ];
    } else if (newAutoChoice === 'MasterBpm') {
      target = { kind: 'MasterBpm' };
      name = 'Master · BPM';
      minVal = 80;
      maxVal = 160;
      points = [
        { x: 0, y: 0.6, tension: 0 },
        { x: 1, y: 0.6, tension: 0 },
      ];
    } else if (newAutoChoice === 'MixerVolume') {
      target = { kind: 'MixerVolume', mixer_id: mId };
      name = `${mName} · Volume`;
      points = [
        { x: 0, y: 0.85, tension: 0 },
        { x: 1, y: 0.85, tension: 0 },
      ];
    } else if (newAutoChoice === 'MixerPan') {
      target = { kind: 'MixerPan', mixer_id: mId };
      name = `${mName} · Pan`;
      points = [
        { x: 0, y: 0.5, tension: 0 },
        { x: 0.5, y: 0.85, tension: 0 },
        { x: 1, y: 0.5, tension: 0 },
      ];
    } else if (newAutoChoice === 'StripFilterReso') {
      target = { kind: 'StripFilterReso', mixer_id: mId };
      name = `${mName} · Reso`;
    } else if (newAutoChoice === 'StripWidth') {
      target = { kind: 'StripWidth', mixer_id: mId };
      name = `${mName} · Width`;
    } else if (newAutoChoice === 'StripDrive') {
      target = { kind: 'StripDrive', mixer_id: mId };
      name = `${mName} · Drive`;
    } else if (newAutoChoice === 'SidechainDepth') {
      target = { kind: 'SidechainDepth', mixer_id: mId };
      name = `${mName} · Sidechain`;
    } else if (newAutoChoice === 'TremoloDepth') {
      target = { kind: 'TremoloDepth', mixer_id: mId };
      name = `${mName} · Trem Depth`;
    } else if (newAutoChoice === 'TremoloPan') {
      target = { kind: 'TremoloPan', mixer_id: mId };
      name = `${mName} · Trem Pan`;
    } else {
      target = { kind: 'StripFilterCutoff', mixer_id: mId };
      name = `${mName} · Filter Cutoff`;
    }

    const key = automationTargetKey(target);
    const color = '#a855f7';
    const preset: AutoPreset = {
      key,
      name,
      color,
      target,
      min_val: minVal,
      max_val: maxVal,
      points,
    };

    setAutoBank((prev) => {
      const next = prev.filter((p) => p.key !== key);
      return [...next, preset];
    });
    setSelectedAutoKey(key);
    setPaintKind('auto');

    const newId = nextTempIdRef.current++;
    const lane = Math.min(7, localAutoRef.current.length + 2);
    const newClip: AutomationClipInfo = {
      id: newId,
      name,
      color,
      lane,
      start_beat: 0,
      duration_beats: 8,
      offset_beats: 0,
      source_beats: 8,
      target,
      min_val: minVal,
      max_val: maxVal,
      points: points.map((p) => ({ ...p })),
    };
    setSelectedAutoClipId(newId);
    commitPlaylist(localClipsRef.current, localAudioRef.current, [
      ...localAutoRef.current,
      newClip,
    ]);
  };

  const eraseClipAt = (lane: number, beat: number) => {
    const hitU = [...localAutoRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hitU) {
      setAutoBoth(localAutoRef.current.filter((c) => c.id !== hitU.id));
      if (selAutoRef.current.has(hitU.id)) {
        const nextSu = new Set(selAutoRef.current);
        nextSu.delete(hitU.id);
        setSelBoth(selPatRef.current, selAudRef.current, nextSu);
      }
      erasingRef.current.changed = true;
      return;
    }

    const hitA = [...localAudioRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hitA) {
      setAudioBoth(localAudioRef.current.filter((c) => c.id !== hitA.id));
      if (selAudRef.current.has(hitA.id)) {
        const nextSa = new Set(selAudRef.current);
        nextSa.delete(hitA.id);
        setSelBoth(selPatRef.current, nextSa, selAutoRef.current);
      }
      erasingRef.current.changed = true;
      return;
    }

    const hitP = [...localClipsRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hitP) {
      setClipsBoth(localClipsRef.current.filter((c) => c.id !== hitP.id));
      if (selPatRef.current.has(hitP.id)) {
        const nextSp = new Set(selPatRef.current);
        nextSp.delete(hitP.id);
        setSelBoth(nextSp, selAudRef.current, selAutoRef.current);
      }
      erasingRef.current.changed = true;
    }
  };

  const eraseSegment = (x0: number, y0: number, x1: number, y1: number) => {
    const dist = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(dist / 6));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const sx = x0 + (x1 - x0) * t;
      const sy = y0 + (y1 - y0) * t;
      if (sx < HEADER_W || sy < RULER_H) continue;
      const { lane, beat } = coordsFromCanvasXY(sx, sy);
      eraseClipAt(lane, beat);
    }
  };

  const sliceAtLaneBeat = (lane: number, cutBeat: number, deleteSmaller: boolean) => {
    const sliceEps = 0.02;
    const sliced = slicingRef.current.slicedIds;

    let patChanged = false;
    const nextPats: PlaylistClip[] = [];
    for (const c of localClipsRef.current) {
      const key = `p:${c.id}`;
      const cEnd = c.start_beat + c.duration_beats;
      if (
        !sliced.has(key) &&
        c.lane === lane &&
        cutBeat > c.start_beat + sliceEps &&
        cutBeat < cEnd - sliceEps
      ) {
        const leftDur = cutBeat - c.start_beat;
        const rightDur = cEnd - cutBeat;
        const origOff = c.offset_beats ?? 0;
        const leftPart: PlaylistClip = {
          ...c,
          duration_beats: leftDur,
          offset_beats: origOff,
        };
        const rightId = nextTempIdRef.current++;
        const rightPart: PlaylistClip = {
          ...c,
          id: rightId,
          start_beat: cutBeat,
          duration_beats: rightDur,
          offset_beats: origOff + leftDur,
        };
        sliced.add(key);
        sliced.add(`p:${rightId}`);
        patChanged = true;
        if (deleteSmaller) {
          nextPats.push(leftDur >= rightDur ? leftPart : rightPart);
        } else {
          nextPats.push(leftPart, rightPart);
        }
      } else {
        nextPats.push(c);
      }
    }
    if (patChanged) {
      setClipsBoth(nextPats);
      slicingRef.current.changed = true;
    }

    let audChanged = false;
    const nextAuds: AudioClipInfo[] = [];
    for (const a of localAudioRef.current) {
      const key = `a:${a.id}`;
      const aEnd = a.start_beat + a.duration_beats;
      if (
        !sliced.has(key) &&
        a.lane === lane &&
        cutBeat > a.start_beat + sliceEps &&
        cutBeat < aEnd - sliceEps
      ) {
        const leftDur = cutBeat - a.start_beat;
        const rightDur = aEnd - cutBeat;
        const origOff = a.offset_beats ?? 0;
        const srcBeats =
          a.source_beats && a.source_beats > 0.01 ? a.source_beats : origOff + a.duration_beats;
        const gid = a.group_id || a.id;
        const leftPart: AudioClipInfo = {
          ...a,
          group_id: gid,
          duration_beats: leftDur,
          offset_beats: origOff,
          source_beats: srcBeats,
        };
        const rightId = nextTempIdRef.current++;
        const rightPart: AudioClipInfo = {
          ...a,
          id: rightId,
          group_id: gid,
          start_beat: cutBeat,
          duration_beats: rightDur,
          offset_beats: origOff + leftDur,
          source_beats: srcBeats,
        };
        sliced.add(key);
        sliced.add(`a:${rightId}`);
        audChanged = true;
        if (deleteSmaller) {
          nextAuds.push(leftDur >= rightDur ? leftPart : rightPart);
        } else {
          nextAuds.push(leftPart, rightPart);
        }
      } else {
        nextAuds.push(a);
      }
    }
    if (audChanged) {
      setAudioBoth(nextAuds);
      slicingRef.current.changed = true;
    }

    let autoChanged = false;
    const nextAutos: AutomationClipInfo[] = [];
    for (const u of localAutoRef.current) {
      const key = `u:${u.id}`;
      const uEnd = u.start_beat + u.duration_beats;
      if (
        !sliced.has(key) &&
        u.lane === lane &&
        cutBeat > u.start_beat + sliceEps &&
        cutBeat < uEnd - sliceEps
      ) {
        const leftDur = cutBeat - u.start_beat;
        const rightDur = uEnd - cutBeat;
        const origOff = u.offset_beats ?? 0;
        const srcBeats =
          u.source_beats && u.source_beats > 0.01 ? u.source_beats : origOff + u.duration_beats;
        const leftPart: AutomationClipInfo = {
          ...u,
          duration_beats: leftDur,
          offset_beats: origOff,
          source_beats: srcBeats,
        };
        const rightId = nextTempIdRef.current++;
        const rightPart: AutomationClipInfo = {
          ...u,
          id: rightId,
          start_beat: cutBeat,
          duration_beats: rightDur,
          offset_beats: origOff + leftDur,
          source_beats: srcBeats,
          points: u.points.map((pt) => ({ ...pt })),
        };
        sliced.add(key);
        sliced.add(`u:${rightId}`);
        autoChanged = true;
        if (deleteSmaller) {
          nextAutos.push(leftDur >= rightDur ? leftPart : rightPart);
        } else {
          nextAutos.push(leftPart, rightPart);
        }
      } else {
        nextAutos.push(u);
      }
    }
    if (autoChanged) {
      setAutoBoth(nextAutos);
      slicingRef.current.changed = true;
    }
  };

  const sliceSweepY = (y0: number, y1: number) => {
    const cutBeat = slicingRef.current.cutBeat;
    const minY = Math.max(RULER_H, Math.min(y0, y1));
    const maxY = Math.max(RULER_H, Math.max(y0, y1));
    const laneA = Math.max(0, Math.floor((minY - RULER_H + scrollRef.current.y) / laneHeight));
    const laneB = Math.max(0, Math.floor((maxY - RULER_H + scrollRef.current.y) / laneHeight));
    for (let ln = laneA; ln <= laneB; ln++) {
      sliceAtLaneBeat(ln, cutBeat, slicingRef.current.deleteSmaller);
    }
  };

  const finishInteraction = () => {
    setActiveAutoTooltip(null);
    rulerScrubRef.current = false;

    if (loopDragRef.current) {
      const ld = loopDragRef.current;
      loopDragRef.current = null;
      dirtyRef.current = true;
      if (!ld.moved) {
        onSetLoopRange({ ...loopRange, enabled: false });
      } else {
        const s = Math.min(ld.anchorBeat, ld.curBeat);
        let e = Math.max(ld.anchorBeat, ld.curBeat);
        if (e - s < snapBeats) e = s + Math.max(1, snapBeats);
        onSetLoopRange({ enabled: true, startBeat: s, endBeat: e });
        onSeek(s);
      }
    }

    if (slicingRef.current.active) {
      const changed = slicingRef.current.changed;
      slicingRef.current = {
        active: false,
        changed: false,
        cutBeat: 0,
        prevY: 0,
        slicedIds: new Set(),
        deleteSmaller: false,
      };
      dirtyRef.current = true;
      if (changed) {
        commitPlaylist(localClipsRef.current, localAudioRef.current, localAutoRef.current);
      }
    }

    if (paintDragRef.current) {
      const changed = paintDragRef.current.changed;
      paintDragRef.current = null;
      if (changed) {
        commitPlaylist(localClipsRef.current, localAudioRef.current, localAutoRef.current);
      }
    }

    if (autoNodeDragRef.current) {
      autoNodeDragRef.current = null;
      commitPlaylist(localClipsRef.current, localAudioRef.current, localAutoRef.current);
    }
    if (autoTensionDragRef.current) {
      autoTensionDragRef.current = null;
      commitPlaylist(localClipsRef.current, localAudioRef.current, localAutoRef.current);
    }
    if (erasingRef.current.active) {
      const changed = erasingRef.current.changed;
      erasingRef.current = { active: false, changed: false, prevX: 0, prevY: 0 };
      if (changed) {
        commitPlaylist(localClipsRef.current, localAudioRef.current, localAutoRef.current);
      }
    }
    if (marqueeRef.current) {
      const mq = marqueeRef.current;
      marqueeRef.current = null;
      if (!mq.active && mq.pendingToggle) {
        const pt = mq.pendingToggle;
        if (pt.type === 'auto') {
          const nextU = new Set(selAutoRef.current);
          if (nextU.has(pt.id)) nextU.delete(pt.id);
          else nextU.add(pt.id);
          setSelBoth(selPatRef.current, selAudRef.current, nextU);
        } else if (pt.type === 'audio') {
          const nextA = new Set(selAudRef.current);
          if (nextA.has(pt.id)) nextA.delete(pt.id);
          else nextA.add(pt.id);
          setSelBoth(selPatRef.current, nextA, selAutoRef.current);
        } else {
          const nextP = new Set(selPatRef.current);
          if (nextP.has(pt.id)) nextP.delete(pt.id);
          else nextP.add(pt.id);
          setSelBoth(nextP, selAudRef.current, selAutoRef.current);
        }
      }
      dirtyRef.current = true;
    }
    if (dragRef.current) {
      dragRef.current = null;
      commitPlaylist(localClipsRef.current, localAudioRef.current, localAutoRef.current);
    }
  };

  const attachWindowMouseUp = () => {
    const onWinUp = () => {
      window.removeEventListener('mouseup', onWinUp);
      finishInteraction();
    };
    window.addEventListener('mouseup', onWinUp);
  };

  const hitTestAutomationHandles = (mouseX: number, mouseY: number) => {
    const sx = scrollRef.current.x;
    const sy = scrollRef.current.y;

    for (let ci = localAutoRef.current.length - 1; ci >= 0; ci--) {
      const auc = localAutoRef.current[ci];
      const x = HEADER_W + auc.start_beat * pxPerBeat - sx;
      const w = Math.max(8, auc.duration_beats * pxPerBeat);
      const y = RULER_H + auc.lane * laneHeight - sy + 2;
      const h = laneHeight - 4;
      if (mouseX < x - 6 || mouseX > x + w + 6 || mouseY < y || mouseY > y + h) continue;

      const aucOff = auc.offset_beats ?? 0;
      const srcBeats =
        auc.source_beats && auc.source_beats > 0.01 ? auc.source_beats : aucOff + auc.duration_beats;
      const cyTop = y + 18;
      const cyBot = y + h - 5;
      const curveH = Math.max(6, cyBot - cyTop);

      for (let i = 0; i < auc.points.length; i++) {
        const p = auc.points[i];
        const localBeat = p.x * srcBeats - aucOff;
        if (localBeat < -0.001 || localBeat > auc.duration_beats + 0.001) continue;
        const px = x + (localBeat / auc.duration_beats) * w;
        const py = cyBot - p.y * curveH;
        if (Math.hypot(mouseX - px, mouseY - py) <= 8) {
          return { kind: 'node' as const, clip: auc, pointIndex: i, px, py };
        }
      }

      for (let i = 0; i < auc.points.length - 1; i++) {
        const lb0 = auc.points[i].x * srcBeats - aucOff;
        const lb1 = auc.points[i + 1].x * srcBeats - aucOff;
        if (((lb1 - lb0) / auc.duration_beats) * w <= 26) continue;
        const mx = (auc.points[i].x + auc.points[i + 1].x) * 0.5;
        const my = evalAutomationPoints(auc.points, mx);
        const hx = x + ((mx * srcBeats - aucOff) / auc.duration_beats) * w;
        const hy = cyBot - my * curveH;
        if (Math.hypot(mouseX - hx, mouseY - hy) <= 8) {
          return { kind: 'tension' as const, clip: auc, pointIndex: i, px: hx, py: hy };
        }
      }
    }
    return null;
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (e.button === 1) {
      e.preventDefault();
      panRef.current = {
        startX: e.clientX,
        startY: e.clientY,
        origX: scrollRef.current.x,
        origY: scrollRef.current.y,
      };
      const onWinMove = (ev: MouseEvent) => {
        const p = panRef.current;
        if (!p) return;
        scrollRef.current.x = Math.max(0, p.origX - (ev.clientX - p.startX));
        scrollRef.current.y = Math.max(0, p.origY - (ev.clientY - p.startY));
        syncDataset();
      };
      const onWinUp = () => {
        panRef.current = null;
        dirtyRef.current = true;
        window.removeEventListener('mousemove', onWinMove);
        window.removeEventListener('mouseup', onWinUp);
      };
      window.addEventListener('mousemove', onWinMove);
      window.addEventListener('mouseup', onWinUp);
      return;
    }

    if (activeDrag) return;
    const { lane, beat, x, y } = coordsFromClient(e.clientX, e.clientY);

    if (x >= HEADER_W && y <= RULER_H) {
      if (e.button === 2) {
        if (loopRange.enabled) onSetLoopRange({ ...loopRange, enabled: false });
        return;
      }
      if (e.button === 0 && (e.ctrlKey || e.metaKey)) {
        const bSnap = snapFloorVal(beat, e.altKey);
        loopDragRef.current = { anchorBeat: bSnap, curBeat: bSnap, moved: false };
        dirtyRef.current = true;
        attachWindowMouseUp();
        return;
      }
      if (e.button === 0) {
        rulerScrubRef.current = true;
        onSeek(Math.max(0, beat));
        attachWindowMouseUp();
      }
      return;
    }

    if (x < HEADER_W && y > RULER_H) {
      if (e.button === 2) {
        const curLane = playlistLanesRef.current[lane];
        onRequestRenameColor({
          kind: 'lane',
          lane,
          name: curLane?.name?.trim() || `Track ${lane + 1}`,
          color: curLane?.color?.trim() || '',
          x: e.clientX,
          y: e.clientY,
        });
        return;
      }
      const sp = new Set(localClipsRef.current.filter((c) => c.lane === lane).map((c) => c.id));
      const sa = new Set(localAudioRef.current.filter((a) => a.lane === lane).map((a) => a.id));
      const su = new Set(localAutoRef.current.filter((u) => u.lane === lane).map((u) => u.id));
      setSelBoth(sp, sa, su);
      return;
    }
    if (x < HEADER_W || y < RULER_H) return;

    if (e.button === 2 || tool === 'erase') {
      erasingRef.current = { active: true, changed: false, prevX: x, prevY: y };
      eraseClipAt(lane, beat);
      attachWindowMouseUp();
      return;
    }

    if (e.button === 0 && tool === 'slice' && !e.ctrlKey && !e.metaKey) {
      const cutBeat = snapBeatVal(beat, e.altKey);
      slicingRef.current = {
        active: true,
        changed: false,
        cutBeat,
        prevY: y,
        slicedIds: new Set(),
        deleteSmaller: e.shiftKey,
      };
      sliceAtLaneBeat(lane, cutBeat, e.shiftKey);
      dirtyRef.current = true;
      attachWindowMouseUp();
      return;
    }

    const handleHit = hitTestAutomationHandles(x, y);
    if (handleHit && !e.ctrlKey && !e.metaKey) {
      setSelectedAutoClipId(handleHit.clip.id);
      setSelectedAutoKey(automationTargetKey(handleHit.clip.target));
      setPaintKind('auto');

      if (e.button === 2) {
        if (handleHit.kind === 'node') {
          const pts = handleHit.clip.points;
          if (pts.length > 2 && handleHit.pointIndex > 0 && handleHit.pointIndex < pts.length - 1) {
            const nextPts = pts.filter((_, idx) => idx !== handleHit.pointIndex);
            commitPlaylist(
              localClipsRef.current,
              localAudioRef.current,
              localAutoRef.current.map((c) =>
                c.id === handleHit.clip.id ? { ...c, points: nextPts } : c
              )
            );
          }
        }
        return;
      }

      if (e.button === 0) {
        if (handleHit.kind === 'node') {
          autoNodeDragRef.current = {
            clipId: handleHit.clip.id,
            pointIndex: handleHit.pointIndex,
          };
          const pt = handleHit.clip.points[handleHit.pointIndex];
          setActiveAutoTooltip({
            x: handleHit.px,
            y: handleHit.py,
            text: formatAutoReadout(
              handleHit.clip.target,
              pt.y,
              handleHit.clip.min_val,
              handleHit.clip.max_val
            ),
          });
        } else {
          autoTensionDragRef.current = {
            clipId: handleHit.clip.id,
            pointIndex: handleHit.pointIndex,
            startY: y,
            origTension: handleHit.clip.points[handleHit.pointIndex].tension,
          };
        }
        attachWindowMouseUp();
        return;
      }
    }

    if (e.button !== 0) return;

    const hitAuto = [...localAutoRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    const hitAudio = hitAuto
      ? null
      : [...localAudioRef.current]
          .reverse()
          .find(
            (c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats
          );
    const hitPat =
      hitAuto || hitAudio
        ? null
        : [...localClipsRef.current]
            .reverse()
            .find(
              (c) =>
                c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats
            );

    if (e.ctrlKey || e.metaKey) {
      const pendingToggle = hitAuto
        ? { type: 'auto' as const, id: hitAuto.id }
        : hitAudio
          ? { type: 'audio' as const, id: hitAudio.id }
          : hitPat
            ? { type: 'pattern' as const, id: hitPat.id }
            : undefined;
      marqueeRef.current = {
        startX: x,
        startY: y,
        curX: x,
        curY: y,
        active: false,
        pendingToggle,
      };
      attachWindowMouseUp();
      return;
    }

    if (hitAuto && e.shiftKey && !e.altKey) {
      const sx = scrollRef.current.x;
      const sy = scrollRef.current.y;
      const cx = HEADER_W + hitAuto.start_beat * pxPerBeat - sx;
      const cy = RULER_H + hitAuto.lane * laneHeight - sy + 2;
      const ch = laneHeight - 4;
      const cyTop = cy + 18;
      const cyBot = cy + ch - 5;
      const curveH = Math.max(6, cyBot - cyTop);

      const aucOff = hitAuto.offset_beats ?? 0;
      const srcBeats =
        hitAuto.source_beats && hitAuto.source_beats > 0.01
          ? hitAuto.source_beats
          : aucOff + hitAuto.duration_beats;
      const localBeat = Math.max(0, Math.min(hitAuto.duration_beats, (x - cx) / pxPerBeat));
      const nx = Math.min(0.995, Math.max(0.005, (aucOff + localBeat) / Math.max(0.01, srcBeats)));
      const ny = Math.min(1, Math.max(0, (cyBot - y) / curveH));
      const nextPts = [...hitAuto.points, { x: nx, y: ny, tension: 0 }].sort((a, b) => a.x - b.x);
      const newIdx = nextPts.findIndex((p) => p.x === nx && p.y === ny);

      setSelectedAutoClipId(hitAuto.id);
      setSelectedAutoKey(automationTargetKey(hitAuto.target));
      setPaintKind('auto');
      setAutoBoth(
        localAutoRef.current.map((c) => (c.id === hitAuto.id ? { ...c, points: nextPts } : c))
      );
      autoNodeDragRef.current = { clipId: hitAuto.id, pointIndex: newIdx };
      setActiveAutoTooltip({
        x,
        y,
        text: formatAutoReadout(hitAuto.target, ny, hitAuto.min_val, hitAuto.max_val),
      });
      attachWindowMouseUp();
      return;
    }

    if (hitAuto && e.altKey) {
      const sx = scrollRef.current.x;
      const cx = HEADER_W + hitAuto.start_beat * pxPerBeat - sx;
      const cw = Math.max(8, hitAuto.duration_beats * pxPerBeat);
      const aucOff = hitAuto.offset_beats ?? 0;
      const srcBeats =
        hitAuto.source_beats && hitAuto.source_beats > 0.01
          ? hitAuto.source_beats
          : aucOff + hitAuto.duration_beats;
      const nx = Math.min(
        1,
        Math.max(0, (aucOff + ((x - cx) / cw) * hitAuto.duration_beats) / Math.max(0.01, srcBeats))
      );
      let segIdx = 0;
      for (let i = 0; i < hitAuto.points.length - 1; i++) {
        if (nx >= hitAuto.points[i].x && nx <= hitAuto.points[i + 1].x) {
          segIdx = i;
          break;
        }
      }
      setSelectedAutoClipId(hitAuto.id);
      autoTensionDragRef.current = {
        clipId: hitAuto.id,
        pointIndex: segIdx,
        startY: y,
        origTension: hitAuto.points[segIdx]?.tension ?? 0,
      };
      attachWindowMouseUp();
      return;
    }

    if (hitAuto || hitAudio || hitPat) {
      let sp = selPatRef.current;
      let sa = selAudRef.current;
      let su = selAutoRef.current;

      if (hitAuto) {
        setSelectedAutoClipId(hitAuto.id);
        setSelectedAutoKey(automationTargetKey(hitAuto.target));
        setPaintKind('auto');
        if (!su.has(hitAuto.id)) {
          sp = new Set();
          sa = new Set();
          su = new Set([hitAuto.id]);
          setSelBoth(sp, sa, su);
        }
      } else if (hitAudio) {
        setSelectedAudioPath(hitAudio.file_path);
        setPaintKind('audio');
        if (!sa.has(hitAudio.id)) {
          sp = new Set();
          sa = new Set([hitAudio.id]);
          su = new Set();
          setSelBoth(sp, sa, su);
        }
      } else if (hitPat) {
        onSelectPattern(hitPat.pattern_id);
        setPaintKind('pattern');
        if (!sp.has(hitPat.id)) {
          sp = new Set([hitPat.id]);
          sa = new Set();
          su = new Set();
          setSelBoth(sp, sa, su);
        }
      }

      const anchor = hitAuto ?? hitAudio ?? hitPat!;
      const leftEdgeX = HEADER_W + anchor.start_beat * pxPerBeat - scrollRef.current.x;
      const rightEdgeX =
        HEADER_W + (anchor.start_beat + anchor.duration_beats) * pxPerBeat - scrollRef.current.x;
      const clipW = rightEdgeX - leftEdgeX;

      const isResizeRight = clipW >= 16 && x >= rightEdgeX - 7 && x <= rightEdgeX + 2;
      const isResizeLeft = !isResizeRight && clipW >= 20 && x >= leftEdgeX - 2 && x <= leftEdgeX + 7;

      if (e.shiftKey && !isResizeLeft && !isResizeRight) {
        const cloneSp = new Set<number>();
        const cloneSa = new Set<number>();
        const cloneSu = new Set<number>();
        const clonedP: PlaylistClip[] = [];
        const clonedA: AudioClipInfo[] = [];
        const clonedU: AutomationClipInfo[] = [];
        let clonedAnchorId = anchor.id;

        for (const c of localClipsRef.current) {
          if (sp.has(c.id)) {
            const nid = nextTempIdRef.current++;
            if (anchor === c) clonedAnchorId = nid;
            cloneSp.add(nid);
            clonedP.push({ ...c, id: nid });
          }
        }
        for (const a of localAudioRef.current) {
          if (sa.has(a.id)) {
            const nid = nextTempIdRef.current++;
            if (anchor === a) clonedAnchorId = nid;
            cloneSa.add(nid);
            clonedA.push({ ...a, id: nid, group_id: a.group_id || a.id });
          }
        }
        for (const u of localAutoRef.current) {
          if (su.has(u.id)) {
            const nid = nextTempIdRef.current++;
            if (anchor === u) clonedAnchorId = nid;
            cloneSu.add(nid);
            clonedU.push({ ...u, id: nid, points: u.points.map((pt) => ({ ...pt })) });
          }
        }

        const allP = [...localClipsRef.current, ...clonedP];
        const allA = [...localAudioRef.current, ...clonedA];
        const allU = [...localAutoRef.current, ...clonedU];
        setClipsBoth(allP);
        setAudioBoth(allA);
        setAutoBoth(allU);
        setSelBoth(cloneSp, cloneSa, cloneSu);
        sp = cloneSp;
        sa = cloneSa;
        su = cloneSu;

        const patOrig = new Map<
          number,
          { lane: number; start_beat: number; duration_beats: number; offset_beats: number }
        >();
        for (const c of clonedP) {
          patOrig.set(c.id, {
            lane: c.lane,
            start_beat: c.start_beat,
            duration_beats: c.duration_beats,
            offset_beats: c.offset_beats ?? 0,
          });
        }
        const audOrig = new Map<
          number,
          {
            lane: number;
            start_beat: number;
            duration_beats: number;
            offset_beats: number;
            source_beats: number;
            sample_settings: SampleSettingsDto;
          }
        >();
        for (const a of clonedA) {
          const off = a.offset_beats ?? 0;
          audOrig.set(a.id, {
            lane: a.lane,
            start_beat: a.start_beat,
            duration_beats: a.duration_beats,
            offset_beats: off,
            source_beats:
              a.source_beats && a.source_beats > 0.01 ? a.source_beats : off + a.duration_beats,
            sample_settings: a.sample_settings ?? defaultSampleSettings(),
          });
        }
        const autoOrig = new Map<
          number,
          {
            lane: number;
            start_beat: number;
            duration_beats: number;
            offset_beats: number;
            source_beats: number;
          }
        >();
        for (const u of clonedU) {
          const off = u.offset_beats ?? 0;
          autoOrig.set(u.id, {
            lane: u.lane,
            start_beat: u.start_beat,
            duration_beats: u.duration_beats,
            offset_beats: off,
            source_beats:
              u.source_beats && u.source_beats > 0.01 ? u.source_beats : off + u.duration_beats,
          });
        }

        dragRef.current = {
          kind: 'move',
          anchorType: hitAuto ? 'auto' : hitAudio ? 'audio' : 'pattern',
          anchorId: clonedAnchorId,
          anchorStartBeat: anchor.start_beat,
          anchorLane: anchor.lane,
          anchorEndBeat: anchor.start_beat + anchor.duration_beats,
          beatOffset: beat - anchor.start_beat,
          patOrig,
          audOrig,
          autoOrig,
        };
        attachWindowMouseUp();
        return;
      }

      const patOrig = new Map<
        number,
        { lane: number; start_beat: number; duration_beats: number; offset_beats: number }
      >();
      for (const c of localClipsRef.current) {
        if (sp.has(c.id)) {
          patOrig.set(c.id, {
            lane: c.lane,
            start_beat: c.start_beat,
            duration_beats: c.duration_beats,
            offset_beats: c.offset_beats ?? 0,
          });
        }
      }
      const audOrig = new Map<
        number,
        {
          lane: number;
          start_beat: number;
          duration_beats: number;
          offset_beats: number;
          source_beats: number;
          sample_settings: SampleSettingsDto;
        }
      >();
      for (const a of localAudioRef.current) {
        if (sa.has(a.id)) {
          const off = a.offset_beats ?? 0;
          audOrig.set(a.id, {
            lane: a.lane,
            start_beat: a.start_beat,
            duration_beats: a.duration_beats,
            offset_beats: off,
            source_beats:
              a.source_beats && a.source_beats > 0.01 ? a.source_beats : off + a.duration_beats,
            sample_settings: a.sample_settings ?? defaultSampleSettings(),
          });
        }
      }
      const autoOrig = new Map<
        number,
        {
          lane: number;
          start_beat: number;
          duration_beats: number;
          offset_beats: number;
          source_beats: number;
        }
      >();
      for (const u of localAutoRef.current) {
        if (su.has(u.id)) {
          const off = u.offset_beats ?? 0;
          autoOrig.set(u.id, {
            lane: u.lane,
            start_beat: u.start_beat,
            duration_beats: u.duration_beats,
            offset_beats: off,
            source_beats:
              u.source_beats && u.source_beats > 0.01 ? u.source_beats : off + u.duration_beats,
          });
        }
      }

      dragRef.current = {
        kind: isResizeLeft ? 'resize-left' : isResizeRight ? 'resize-right' : 'move',
        anchorType: hitAuto ? 'auto' : hitAudio ? 'audio' : 'pattern',
        anchorId: anchor.id,
        anchorStartBeat: anchor.start_beat,
        anchorLane: anchor.lane,
        anchorEndBeat: anchor.start_beat + anchor.duration_beats,
        beatOffset: beat - anchor.start_beat,
        patOrig,
        audOrig,
        autoOrig,
      };
      attachWindowMouseUp();
      return;
    }

    setSelBoth(new Set(), new Set(), new Set());
    const startBeat = snapFloorVal(beat, e.altKey);

    if (paintKind === 'auto' && selectedAutoKey) {
      const preset = autoBank.find((a) => a.key === selectedAutoKey);
      if (preset) {
        const newId = nextTempIdRef.current++;
        const newAuto: AutomationClipInfo = {
          id: newId,
          name: preset.name,
          color: preset.color,
          lane,
          start_beat: startBeat,
          duration_beats: 8,
          offset_beats: 0,
          source_beats: 8,
          target: preset.target,
          min_val: preset.min_val,
          max_val: preset.max_val,
          points: preset.points.map((p) => ({ ...p })),
        };
        setSelectedAutoClipId(newId);
        commitPlaylist(localClipsRef.current, localAudioRef.current, [
          ...localAutoRef.current,
          newAuto,
        ]);
      }
      return;
    }

    if (paintKind === 'audio' && selectedAudioPath) {
      const preset = audioBank.find((a) => a.file_path === selectedAudioPath);
      onDropAudioFile(selectedAudioPath, lane, startBeat, {
        mixerTrack: preset?.mixer_track ?? 0,
        volume: preset?.volume ?? 1.0,
        pitchCents: preset?.pitch_cents ?? 0,
      });
      return;
    }

    const pat = patterns.find((p) => p.id === activePatternId);
    const dur = getPatternAutoLengthBeats(pat);
    const newClip: PlaylistClip = {
      id: nextTempIdRef.current++,
      pattern_id: activePatternId,
      lane,
      start_beat: startBeat,
      duration_beats: dur,
      offset_beats: 0,
    };
    setClipsBoth([...localClipsRef.current, newClip]);
    paintDragRef.current = {
      active: true,
      lane,
      lastBeat: startBeat,
      stepBeats: dur,
      changed: true,
    };
    attachWindowMouseUp();
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (tool === 'slice') return;
    const { lane, beat, x, y } = coordsFromClient(e.clientX, e.clientY);
    if (x < HEADER_W && y > RULER_H) {
      const curLane = playlistLanesRef.current[lane];
      onRequestRenameColor({
        kind: 'lane',
        lane,
        name: curLane?.name?.trim() || `Track ${lane + 1}`,
        color: curLane?.color?.trim() || '',
        x: e.clientX,
        y: e.clientY,
      });
      return;
    }
    if (x < HEADER_W || y < RULER_H) return;

    const hitAuto = [...localAutoRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hitAuto) {
      const sx = scrollRef.current.x;
      const sy = scrollRef.current.y;
      const cx = HEADER_W + hitAuto.start_beat * pxPerBeat - sx;
      const cy = RULER_H + hitAuto.lane * laneHeight - sy + 2;
      const ch = laneHeight - 4;
      const cyTop = cy + 18;
      const cyBot = cy + ch - 5;
      const curveH = Math.max(6, cyBot - cyTop);

      const aucOff = hitAuto.offset_beats ?? 0;
      const srcBeats =
        hitAuto.source_beats && hitAuto.source_beats > 0.01
          ? hitAuto.source_beats
          : aucOff + hitAuto.duration_beats;
      const localBeat = Math.max(0, Math.min(hitAuto.duration_beats, (x - cx) / pxPerBeat));
      const nx = Math.min(0.995, Math.max(0.005, (aucOff + localBeat) / Math.max(0.01, srcBeats)));
      const ny = Math.min(1, Math.max(0, (cyBot - y) / curveH));
      const nextPts = [...hitAuto.points, { x: nx, y: ny, tension: 0 }].sort((a, b) => a.x - b.x);
      setSelectedAutoClipId(hitAuto.id);
      setSelectedAutoKey(automationTargetKey(hitAuto.target));
      setPickerTab('auto');
      commitPlaylist(
        localClipsRef.current,
        localAudioRef.current,
        localAutoRef.current.map((c) => (c.id === hitAuto.id ? { ...c, points: nextPts } : c))
      );
      return;
    }

    const hitAudio = [...localAudioRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hitAudio) {
      setSelectedAudioPath(hitAudio.file_path);
      onOpenAudioClipSettings(hitAudio.id);
      return;
    }
    const hit = [...localClipsRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hit) onDoubleClickPattern(hit.pattern_id);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (activeDrag?.kind === 'audio') {
      const { lane, beat } = coordsFromClient(e.clientX, e.clientY);
      setInternalGhost({
        lane,
        startBeat: snapFloorVal(beat, e.altKey),
        label: activeDrag.label,
      });
      return;
    }

    const { lane, beat, x, y } = coordsFromClient(e.clientX, e.clientY);

    if (rulerScrubRef.current) {
      onSeek(Math.max(0, beat));
      return;
    }

    if (loopDragRef.current) {
      const cur = snapBeatVal(beat, e.altKey);
      if (cur !== loopDragRef.current.curBeat) {
        loopDragRef.current.moved = true;
        loopDragRef.current.curBeat = cur;
        dirtyRef.current = true;
      }
      return;
    }

    if (slicingRef.current.active) {
      sliceSweepY(slicingRef.current.prevY, y);
      slicingRef.current.prevY = y;
      dirtyRef.current = true;
      return;
    }

    if (paintDragRef.current?.active) {
      const pd = paintDragRef.current;
      const curBeat = snapFloorVal(beat, e.altKey);
      if (Math.abs(curBeat - pd.lastBeat) >= pd.stepBeats - 0.01) {
        const nextBeat =
          curBeat > pd.lastBeat ? pd.lastBeat + pd.stepBeats : Math.max(0, pd.lastBeat - pd.stepBeats);
        const alreadyThere = localClipsRef.current.some(
          (c) => c.lane === pd.lane && Math.abs(c.start_beat - nextBeat) < 0.05
        );
        if (!alreadyThere) {
          const newClip: PlaylistClip = {
            id: nextTempIdRef.current++,
            pattern_id: activePatternId,
            lane: pd.lane,
            start_beat: nextBeat,
            duration_beats: pd.stepBeats,
            offset_beats: 0,
          };
          setClipsBoth([...localClipsRef.current, newClip]);
          pd.changed = true;
        }
        pd.lastBeat = nextBeat;
      }
      return;
    }

    if (autoNodeDragRef.current) {
      const { clipId, pointIndex } = autoNodeDragRef.current;
      const clip = localAutoRef.current.find((c) => c.id === clipId);
      if (!clip) return;

      const sy = scrollRef.current.y;
      const cy = RULER_H + clip.lane * laneHeight - sy + 2;
      const ch = laneHeight - 4;
      const cyTop = cy + 18;
      const cyBot = cy + ch - 5;
      const curveH = Math.max(6, cyBot - cyTop);

      const ny = Math.min(1, Math.max(0, (cyBot - y) / curveH));
      const pts = [...clip.points];
      let nx = pts[pointIndex].x;

      const aucOff = clip.offset_beats ?? 0;
      const srcBeats =
        clip.source_beats && clip.source_beats > 0.01
          ? clip.source_beats
          : aucOff + clip.duration_beats;

      if (pointIndex === 0) {
        nx = 0;
      } else if (pointIndex === pts.length - 1) {
        nx = 1;
      } else {
        let localBeat = Math.max(0, Math.min(clip.duration_beats, beat - clip.start_beat));
        if (snapEnabled && !e.altKey) {
          localBeat = Math.round(localBeat / snapBeats) * snapBeats;
        }
        const rawX = (aucOff + localBeat) / Math.max(0.05, srcBeats);
        const minX = pts[pointIndex - 1].x + 0.005;
        const maxX = pts[pointIndex + 1].x - 0.005;
        nx = Math.min(maxX, Math.max(minX, rawX));
      }

      pts[pointIndex] = { ...pts[pointIndex], x: nx, y: ny };
      setAutoBoth(localAutoRef.current.map((c) => (c.id === clipId ? { ...c, points: pts } : c)));
      setActiveAutoTooltip({
        x,
        y,
        text: formatAutoReadout(clip.target, ny, clip.min_val, clip.max_val),
      });
      return;
    }

    if (autoTensionDragRef.current) {
      const { clipId, pointIndex, startY, origTension } = autoTensionDragRef.current;
      const delta = (startY - y) / 65;
      const nextT = Math.min(0.95, Math.max(-0.95, origTension + delta));
      setAutoBoth(
        localAutoRef.current.map((c) =>
          c.id === clipId
            ? {
                ...c,
                points: c.points.map((pt, idx) =>
                  idx === pointIndex ? { ...pt, tension: nextT } : pt
                ),
              }
            : c
        )
      );
      setActiveAutoTooltip({
        x,
        y,
        text: `Curve ${nextT >= 0 ? '+' : ''}${Math.round(nextT * 100)}%`,
      });
      return;
    }

    if (erasingRef.current.active) {
      eraseSegment(erasingRef.current.prevX, erasingRef.current.prevY, x, y);
      erasingRef.current.prevX = x;
      erasingRef.current.prevY = y;
      return;
    }

    if (marqueeRef.current) {
      const mq = marqueeRef.current;
      if (!mq.active && Math.hypot(x - mq.startX, y - mq.startY) >= 4) {
        mq.active = true;
      }
      mq.curX = x;
      mq.curY = y;
      if (!mq.active) return;

      dirtyRef.current = true;
      const sx = scrollRef.current.x;
      const sy = scrollRef.current.y;
      const minX = Math.min(mq.startX, x);
      const maxX = Math.max(mq.startX, x);
      const minY = Math.min(mq.startY, y);
      const maxY = Math.max(mq.startY, y);

      const nextP = new Set<number>();
      for (const c of localClipsRef.current) {
        const cx1 = HEADER_W + c.start_beat * pxPerBeat - sx;
        const cx2 = cx1 + Math.max(8, c.duration_beats * pxPerBeat);
        const cy1 = RULER_H + c.lane * laneHeight - sy + 2;
        const cy2 = cy1 + (laneHeight - 4);
        if (cx2 >= minX && cx1 <= maxX && cy2 >= minY && cy1 <= maxY) nextP.add(c.id);
      }

      const nextA = new Set<number>();
      for (const a of localAudioRef.current) {
        const ax1 = HEADER_W + a.start_beat * pxPerBeat - sx;
        const ax2 = ax1 + Math.max(8, a.duration_beats * pxPerBeat);
        const ay1 = RULER_H + a.lane * laneHeight - sy + 2;
        const ay2 = ay1 + (laneHeight - 4);
        if (ax2 >= minX && ax1 <= maxX && ay2 >= minY && ay1 <= maxY) nextA.add(a.id);
      }

      const nextU = new Set<number>();
      for (const u of localAutoRef.current) {
        const ux1 = HEADER_W + u.start_beat * pxPerBeat - sx;
        const ux2 = ux1 + Math.max(8, u.duration_beats * pxPerBeat);
        const uy1 = RULER_H + u.lane * laneHeight - sy + 2;
        const uy2 = uy1 + (laneHeight - 4);
        if (ux2 >= minX && ux1 <= maxX && uy2 >= minY && uy1 <= maxY) nextU.add(u.id);
      }
      setSelBoth(nextP, nextA, nextU);
      return;
    }

    const drag = dragRef.current;
    if (drag) {
      if (drag.kind === 'move') {
        const targetBeat = snapBeatVal(beat - drag.beatOffset, e.altKey);
        const rawDeltaBeat = targetBeat - drag.anchorStartBeat;
        const rawDeltaLane = lane - drag.anchorLane;

        let minStart = Infinity;
        let minLane = Infinity;
        for (const o of drag.patOrig.values()) {
          if (o.start_beat < minStart) minStart = o.start_beat;
          if (o.lane < minLane) minLane = o.lane;
        }
        for (const o of drag.audOrig.values()) {
          if (o.start_beat < minStart) minStart = o.start_beat;
          if (o.lane < minLane) minLane = o.lane;
        }
        for (const o of drag.autoOrig.values()) {
          if (o.start_beat < minStart) minStart = o.start_beat;
          if (o.lane < minLane) minLane = o.lane;
        }
        const deltaBeat = Math.max(-minStart, rawDeltaBeat);
        const deltaLane = Math.max(-minLane, rawDeltaLane);

        setClipsBoth(
          localClipsRef.current.map((c) => {
            const o = drag.patOrig.get(c.id);
            if (!o) return c;
            return {
              ...c,
              lane: Math.max(0, o.lane + deltaLane),
              start_beat: Math.max(0, Math.round((o.start_beat + deltaBeat) * 1000) / 1000),
            };
          })
        );
        setAudioBoth(
          localAudioRef.current.map((a) => {
            const o = drag.audOrig.get(a.id);
            if (!o) return a;
            return {
              ...a,
              lane: Math.max(0, o.lane + deltaLane),
              start_beat: Math.max(0, Math.round((o.start_beat + deltaBeat) * 1000) / 1000),
            };
          })
        );
        setAutoBoth(
          localAutoRef.current.map((u) => {
            const o = drag.autoOrig.get(u.id);
            if (!o) return u;
            return {
              ...u,
              lane: Math.max(0, o.lane + deltaLane),
              start_beat: Math.max(0, Math.round((o.start_beat + deltaBeat) * 1000) / 1000),
            };
          })
        );
        return;
      }

      const anchorOrig =
        drag.anchorType === 'auto'
          ? drag.autoOrig.get(drag.anchorId)
          : drag.anchorType === 'audio'
            ? drag.audOrig.get(drag.anchorId)
            : drag.patOrig.get(drag.anchorId);
      if (!anchorOrig) return;

      const minDur = snapEnabled && !e.altKey ? snapBeats : 0.05;

      if (drag.kind === 'resize-left') {
        const targetStart = snapBeatVal(beat, e.altKey);
        const rawDelta = targetStart - anchorOrig.start_beat;

        setClipsBoth(
          localClipsRef.current.map((c) => {
            const o = drag.patOrig.get(c.id);
            if (!o) return c;
            const d = Math.min(o.duration_beats - minDur, Math.max(-o.offset_beats, rawDelta));
            return {
              ...c,
              start_beat: Math.max(0, Math.round((o.start_beat + d) * 1000) / 1000),
              offset_beats: Math.max(0, Math.round((o.offset_beats + d) * 1000) / 1000),
              duration_beats: Math.max(minDur, Math.round((o.duration_beats - d) * 1000) / 1000),
            };
          })
        );
        setAudioBoth(
          localAudioRef.current.map((a) => {
            const o = drag.audOrig.get(a.id);
            if (!o) return a;
            const d = Math.min(o.duration_beats - minDur, Math.max(-o.offset_beats, rawDelta));
            return {
              ...a,
              start_beat: Math.max(0, Math.round((o.start_beat + d) * 1000) / 1000),
              offset_beats: Math.max(0, Math.round((o.offset_beats + d) * 1000) / 1000),
              duration_beats: Math.max(minDur, Math.round((o.duration_beats - d) * 1000) / 1000),
            };
          })
        );
        setAutoBoth(
          localAutoRef.current.map((u) => {
            const o = drag.autoOrig.get(u.id);
            if (!o) return u;
            const d = Math.min(o.duration_beats - minDur, Math.max(-o.offset_beats, rawDelta));
            return {
              ...u,
              start_beat: Math.max(0, Math.round((o.start_beat + d) * 1000) / 1000),
              offset_beats: Math.max(0, Math.round((o.offset_beats + d) * 1000) / 1000),
              duration_beats: Math.max(minDur, Math.round((o.duration_beats - d) * 1000) / 1000),
            };
          })
        );
        return;
      }

      const targetEnd = snapBeatVal(beat, e.altKey);
      const newDur = Math.max(minDur, targetEnd - anchorOrig.start_beat);
      const deltaDur = newDur - anchorOrig.duration_beats;

      setClipsBoth(
        localClipsRef.current.map((c) => {
          const o = drag.patOrig.get(c.id);
          if (!o) return c;
          return {
            ...c,
            duration_beats: Math.max(minDur, Math.round((o.duration_beats + deltaDur) * 1000) / 1000),
          };
        })
      );

      if (stretchModePlaylist) {
        setAudioBoth(
          localAudioRef.current.map((a) => {
            const o = drag.audOrig.get(a.id);
            if (!o) return a;
            const nextDur = Math.max(
              minDur,
              Math.round((o.duration_beats + deltaDur) * 1000) / 1000
            );
            const scale = nextDur / Math.max(0.01, o.duration_beats);
            const nextSrc = Math.max(minDur, Math.round(o.source_beats * scale * 1000) / 1000);
            const nextOff = Math.round(o.offset_beats * scale * 1000) / 1000;
            const prevMode = o.sample_settings.stretch_mode;
            const nextMode =
              prevMode === 'Resample' && o.sample_settings.time_beats <= 0.0001
                ? ('Stretch' as const)
                : prevMode;
            return {
              ...a,
              duration_beats: nextDur,
              source_beats: nextSrc,
              offset_beats: nextOff,
              sample_settings: {
                ...o.sample_settings,
                stretch_mode: nextMode,
                time_beats: nextSrc,
                time_mul: Math.max(
                  0.25,
                  Math.min(4.0, Math.round(o.sample_settings.time_mul * scale * 100) / 100)
                ),
              },
            };
          })
        );
      } else {
        setAudioBoth(
          localAudioRef.current.map((a) => {
            const o = drag.audOrig.get(a.id);
            if (!o) return a;
            const maxDur = Math.max(minDur, o.source_beats - o.offset_beats);
            return {
              ...a,
              duration_beats: Math.min(
                maxDur,
                Math.max(minDur, Math.round((o.duration_beats + deltaDur) * 1000) / 1000)
              ),
            };
          })
        );
      }

      setAutoBoth(
        localAutoRef.current.map((u) => {
          const o = drag.autoOrig.get(u.id);
          if (!o) return u;
          const nextD = Math.max(minDur, Math.round((o.duration_beats + deltaDur) * 1000) / 1000);
          return {
            ...u,
            duration_beats: nextD,
            source_beats: Math.max(o.source_beats, o.offset_beats + nextD),
          };
        })
      );
      return;
    }

    if (tool === 'slice' && x >= HEADER_W && y > RULER_H) {
      sliceHoverRef.current = { x, lane, beat: snapBeatVal(beat, e.altKey) };
      dirtyRef.current = true;
      if (canvasRef.current) canvasRef.current.style.cursor = 'crosshair';
      return;
    }

    if (sliceHoverRef.current) {
      sliceHoverRef.current = null;
      dirtyRef.current = true;
    }

    if (canvasRef.current) {
      if (y <= RULER_H && x >= HEADER_W) {
        canvasRef.current.style.cursor = 'ew-resize';
      } else if (x >= HEADER_W && y > RULER_H) {
        const hit =
          [...localAutoRef.current, ...localAudioRef.current, ...localClipsRef.current].find(
            (c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats
          );
        if (hit && tool === 'draw') {
          const lx = HEADER_W + hit.start_beat * pxPerBeat - scrollRef.current.x;
          const rx =
            HEADER_W + (hit.start_beat + hit.duration_beats) * pxPerBeat - scrollRef.current.x;
          const cw = rx - lx;
          if ((cw >= 16 && x >= rx - 7) || (cw >= 20 && x <= lx + 7)) {
            canvasRef.current.style.cursor = 'ew-resize';
          } else {
            canvasRef.current.style.cursor = 'grab';
          }
        } else {
          canvasRef.current.style.cursor = tool === 'erase' ? 'not-allowed' : 'crosshair';
        }
      } else {
        canvasRef.current.style.cursor = 'default';
      }
    }
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (e.button === 0 && activeDrag?.kind === 'audio') {
      const { lane, beat } = coordsFromClient(e.clientX, e.clientY);
      setPaintKind('audio');
      setSelectedAudioPath(activeDrag.path);
      onDropAudioFile(activeDrag.path, lane, snapFloorVal(beat, e.altKey));
      setInternalGhost(null);
      return;
    }
    finishInteraction();
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const canvas = canvasRef.current;
    if (e.ctrlKey && canvas) {
      const rect = canvas.getBoundingClientRect();
      const scaleX = rect.width / Math.max(1, canvas.clientWidth);
      const localX = (e.clientX - rect.left) / scaleX;
      const anchorX = Math.max(0, localX - HEADER_W);
      const beatAtMouse = (anchorX + scrollRef.current.x) / pxPerBeat;

      const factor = e.deltaY < 0 ? 1.14 : 0.88;
      const nextPx = Math.min(260, Math.max(8, pxPerBeat * factor));
      scrollRef.current.x = Math.max(0, beatAtMouse * nextPx - anchorX);
      setPxPerBeat(nextPx);
      syncDataset();
      return;
    }

    if (e.altKey && canvas) {
      const rect = canvas.getBoundingClientRect();
      const scaleY = rect.height / Math.max(1, canvas.clientHeight);
      const localY = (e.clientY - rect.top) / scaleY;
      const anchorY = Math.max(0, localY - RULER_H);
      const laneAtMouse = (anchorY + scrollRef.current.y) / laneHeight;

      const nextH = Math.min(130, Math.max(32, laneHeight + (e.deltaY < 0 ? 6 : -6)));
      scrollRef.current.y = Math.max(0, laneAtMouse * nextH - anchorY);
      setLaneHeight(nextH);
      syncDataset();
      return;
    }

    if (e.shiftKey) {
      scrollRef.current.y = Math.max(0, scrollRef.current.y + e.deltaY * 0.5);
    } else {
      scrollRef.current.x = Math.max(0, scrollRef.current.x + e.deltaY * 0.6);
    }
    syncDataset();
  };

  const editedAutoClip =
    paintKind === 'auto'
      ? localAutoClips.find((u) => u.id === selectedAutoClipId) ??
        (selectedAutoKey
          ? localAutoClips.find((u) => automationTargetKey(u.target) === selectedAutoKey)
          : undefined)
      : localAutoClips.find((u) => selAutoIds.has(u.id));

  const patchEditedAuto = (patch: Partial<AutomationClipInfo>) => {
    if (!editedAutoClip) return;
    const nextAuto = localAutoClips.map((u) =>
      u.id === editedAutoClip.id ? { ...u, ...patch } : u
    );
    commitPlaylist(localClips, localAudioClips, nextAuto);
  };

  const totalSel = selPatIds.size + selAudIds.size + selAutoIds.size;
  const selectedAudioClip =
    selAudIds.size > 0
      ? localAudioClips.find((a) => selAudIds.has(a.id))
      : undefined;
  const selTrackName = mixerTracks.find((m) => m.id === selectedMixerTrackId)?.name ?? 'Master';

  return (
    <div className="plx-root">
      <aside className="plx-picker">
        <div className="plx-picker-top">
          <div className="plx-picker-tabs">
            <button
              className={pickerTab === 'patterns' ? 'active' : ''}
              onClick={() => setPickerTab('patterns')}
            >
              Pat
            </button>
            <button
              className={pickerTab === 'audio' ? 'active' : ''}
              onClick={() => setPickerTab('audio')}
            >
              Aud
            </button>
            <button
              className={pickerTab === 'auto' ? 'active' : ''}
              onClick={() => setPickerTab('auto')}
            >
              Auto
            </button>
          </div>
          {pickerTab === 'patterns' && (
            <button
              className="plx-plus-btn"
              onClick={() => {
                setPaintKind('pattern');
                onCreatePattern(`Pattern ${patterns.length + 1}`);
              }}
              title="Создать новый паттерн"
            >
              +
            </button>
          )}
        </div>

        {pickerTab === 'patterns' ? (
          <div className="plx-picker-list">
            {patterns.map((pat) => {
              const isAct = paintKind === 'pattern' && pat.id === activePatternId;
              return (
                <div
                  key={pat.id}
                  className={`plx-pat-card ${isAct ? 'active' : ''}`}
                  style={
                    {
                      '--card-col': pat.color || '#22d3ee',
                      background: `linear-gradient(90deg, ${hexToRgba(
                        pat.color,
                        isAct ? 0.65 : 0.36
                      )} 0%, ${hexToRgba(pat.color, isAct ? 0.42 : 0.2)} 100%)`,
                      borderColor: isAct ? '#e2e8f0' : hexToRgba(pat.color, 0.5),
                    } as React.CSSProperties
                  }
                  onClick={() => {
                    setPaintKind('pattern');
                    onSelectPattern(pat.id);
                  }}
                  onDoubleClick={() => onDoubleClickPattern(pat.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onRequestRenameColor({
                      kind: 'pattern',
                      id: pat.id,
                      name: pat.name,
                      color: pat.color,
                      x: e.clientX,
                      y: e.clientY,
                    });
                  }}
                  title="Клик: рисовать паттерн · 2×клик: Pattern Matrix · ПКМ: имя/цвет"
                >
                  <span className="plx-card-tri">▸</span>
                  <span className="plx-card-name">{pat.name}</span>
                  <span className="plx-card-len">{getPatternAutoLengthBeats(pat) / 4}b</span>
                  <button
                    className="plx-card-act"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestRenameColor({
                        kind: 'pattern',
                        id: pat.id,
                        name: pat.name,
                        color: pat.color,
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                    title="Переименовать и сменить цвет паттерна"
                  >
                    ✎
                  </button>
                  <button
                    className="plx-card-act"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSplitPattern(pat.id);
                    }}
                    title="Split by channel"
                  >
                    ✂
                  </button>
                  {patterns.length > 1 && (
                    <button
                      className="plx-card-act del"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeletePattern(pat.id);
                      }}
                      title="Удалить паттерн"
                    >
                      ✕
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ) : pickerTab === 'audio' ? (
          <div className="plx-picker-list">
            {audioBank.length === 0 ? (
              <div className="empty-hint">Перетащи сэмпл из Browser на дорожки.</div>
            ) : (
              audioBank.map((item) => {
                const isActive = paintKind === 'audio' && selectedAudioPath === item.file_path;
                return (
                  <div
                    key={item.file_path}
                    className={`plx-pat-card ${isActive ? 'active' : ''}`}
                    style={{
                      background: `linear-gradient(90deg, rgba(16, 185, 129, ${
                        isActive ? 0.6 : 0.32
                      }) 0%, rgba(16, 185, 129, 0.16) 100%)`,
                      borderColor: isActive ? '#e2e8f0' : 'rgba(16, 185, 129, 0.5)',
                    }}
                    onClick={() => {
                      setPaintKind('audio');
                      setSelectedAudioPath(item.file_path);
                    }}
                  >
                    <span className="plx-card-tri">▸</span>
                    <span className="plx-card-name">🎵 {item.name}</span>
                  </div>
                );
              })
            )}
          </div>
        ) : (
          <>
            <div className="auto-create-row">
              <select
                className="auto-target-select"
                value={newAutoChoice}
                onChange={(e) => setNewAutoChoice(e.target.value)}
              >
                {lastTouched && (
                  <option value="LastTouched">
                    🎛 {lastTouched.plugin_name}: {lastTouched.param_name}
                  </option>
                )}
                <option value="StripFilterCutoff">{selTrackName} · Filter Cutoff</option>
                <option value="MixerVolume">{selTrackName} · Volume</option>
                <option value="MixerPan">{selTrackName} · Pan</option>
                <option value="StripWidth">{selTrackName} · Stereo Width</option>
                <option value="StripDrive">{selTrackName} · Drive</option>
                <option value="SidechainDepth">{selTrackName} · Sidechain Depth</option>
                <option value="TremoloDepth">{selTrackName} · Tremolo Depth</option>
                <option value="TremoloPan">{selTrackName} · Tremolo Pan</option>
                <option value="MasterBpm">Master · Tempo (BPM)</option>
              </select>
              <button className="mini-action-btn" onClick={createAutomationClipFromChoice}>
                + Создать клип
              </button>
            </div>

            <div className="plx-picker-list">
              {autoBank.length === 0 ? (
                <div className="empty-hint">Выбери цель и нажми «+ Создать клип».</div>
              ) : (
                autoBank.map((item) => {
                  const isActive = paintKind === 'auto' && selectedAutoKey === item.key;
                  return (
                    <div
                      key={item.key}
                      className={`plx-pat-card ${isActive ? 'active' : ''}`}
                      style={{
                        background: `linear-gradient(90deg, ${hexToRgba(
                          item.color,
                          isActive ? 0.65 : 0.35
                        )} 0%, ${hexToRgba(item.color, 0.18)} 100%)`,
                        borderColor: isActive ? '#e2e8f0' : hexToRgba(item.color, 0.55),
                      }}
                      onClick={() => {
                        setPaintKind('auto');
                        setSelectedAutoKey(item.key);
                        const first = localAutoClips.find(
                          (u) => automationTargetKey(u.target) === item.key
                        );
                        if (first) setSelectedAutoClipId(first.id);
                      }}
                    >
                      <span className="plx-card-tri">▸</span>
                      <span className="plx-card-name">📈 {item.name}</span>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}
      </aside>

      <div className="plx-main">
        <div className="plx-toolbar">
          <div className="plx-tb-group">
            <button
              className={`plx-tool-btn ${tool === 'draw' ? 'active' : ''}`}
              onClick={() => setTool('draw')}
              title="Paint / Draw (P / B): рисовать, двигать, тянуть края"
            >
              <IconPaint />
            </button>
            <button
              className={`plx-tool-btn ${tool === 'slice' ? 'active' : ''}`}
              onClick={() => setTool('slice')}
              title="Нож / Slice (C): разрезать клипы (Shift+клик — удалить меньшую часть)"
            >
              <IconSlice />
            </button>
            <button
              className={`plx-tool-btn ${tool === 'erase' ? 'active' : ''}`}
              onClick={() => setTool('erase')}
              title="Erase (E или ПКМ): удалять клипы"
            >
              <IconErase />
            </button>

            <span className="plx-tb-sep" />

            <button
              className={`plx-tool-btn ${snapEnabled ? 'active' : ''}`}
              onClick={() => setSnapEnabled((v) => !v)}
              title="Магнит к сетке (или держи Alt)"
            >
              <IconMagnet />
            </button>

            <select
              className="plx-select"
              value={snapBeats}
              onChange={(e) => setSnapBeats(Number(e.target.value))}
            >
              <option value={4}>1 Bar</option>
              <option value={2}>1/2 Bar</option>
              <option value={1}>1 Beat</option>
              <option value={0.25}>1/4 Beat</option>
            </select>

            <button
              className={`plx-tool-btn stretch-toggle ${stretchModePlaylist ? 'active' : ''}`}
              onClick={() => setStretchModePlaylist((v) => !v)}
              title="Stretch Mode: тянуть правый край аудиоклипа = Time-Stretch вместо обрезки (Trim)"
            >
              ↔ Stretch
            </button>

            <span className={`paint-brush-pill ${paintKind}`}>
              {paintKind === 'auto' && selectedAutoKey
                ? `📈 ${autoBank.find((a) => a.key === selectedAutoKey)?.name ?? 'Auto'}`
                : paintKind === 'audio' && selectedAudioPath
                  ? `🎵 ${audioBank.find((a) => a.file_path === selectedAudioPath)?.name ?? 'Sample'}`
                  : `${patterns.find((p) => p.id === activePatternId)?.name ?? 'Pattern'}`}
            </span>

            {totalSel > 0 && <span className="pr-sel-badge">{totalSel} sel</span>}
          </div>

          <div className="plx-tb-group">
            <button
              className="plx-tool-btn"
              onClick={() => setLaneHeight((v) => Math.max(34, v - 8))}
              title="Высота дорожек меньше (Alt+колесо)"
            >
              ↕-
            </button>
            <button
              className="plx-tool-btn"
              onClick={() => setLaneHeight((v) => Math.min(128, v + 8))}
              title="Высота дорожек больше (Alt+колесо)"
            >
              ↕+
            </button>
          </div>
        </div>

        {selectedAudioClip && (
          <div className="audio-clip-inspector">
            <span className="aci-title" title={selectedAudioClip.name}>
              🎵 {selectedAudioClip.name}
            </span>

            <label className="aci-ctrl">
              <span>Канал</span>
<MixerTrackPicker
                value={selectedAudioClip.mixer_track ?? 0}
                tracks={mixerTracks}
                className="plx-select"
                title="Канал микшера для аудиоклипа"
                onChange={(nextMix) => {
                  const gid =
                    selectedAudioClip.group_id && selectedAudioClip.group_id !== 0
                      ? selectedAudioClip.group_id
                      : selectedAudioClip.id;
                  const vol =
                    selectedAudioClip.volume ??
                    selectedAudioClip.sample_settings?.vol ??
                    1.0;
                  const pan = selectedAudioClip.sample_settings?.pan ?? 0.0;
                  const en = selectedAudioClip.sample_settings?.enabled ?? true;
                  onUpdateAudioClipGroupMix(gid, nextMix, vol, pan, en);
                }}
              />
            </label>

            <label className="aci-ctrl">
              <span>Vol {Math.round((selectedAudioClip.volume ?? 1.0) * 100)}%</span>
              <input
                type="range"
                min={0}
                max={1.5}
                step={0.01}
                value={selectedAudioClip.volume ?? 1.0}
                onChange={(e) => {
                  const nextVol = Number(e.target.value);
                  const gid =
                    selectedAudioClip.group_id && selectedAudioClip.group_id !== 0
                      ? selectedAudioClip.group_id
                      : selectedAudioClip.id;
                  const pan = selectedAudioClip.sample_settings?.pan ?? 0.0;
                  const en = selectedAudioClip.sample_settings?.enabled ?? true;
                  onUpdateAudioClipGroupMix(
                    gid,
                    selectedAudioClip.mixer_track ?? 0,
                    nextVol,
                    pan,
                    en
                  );
                }}
              />
            </label>

            <button
              className="mini-action-btn"
              onClick={() => onOpenAudioClipSettings(selectedAudioClip.id)}
              title="Открыть полные настройки аудиоклипа"
            >
              ⚙ Настройки
            </button>
          </div>
        )}

        {editedAutoClip && (
          <div className="auto-clip-inspector">
            <span className="aci-title" title={editedAutoClip.name}>
              📈 {editedAutoClip.name}
            </span>

            {Object.entries(AUTO_PRESET_SHAPES).map(([lbl, pts]) => (
              <button
                key={lbl}
                className="mini-action-btn"
                onClick={() => patchEditedAuto({ points: pts.map((p) => ({ ...p })) })}
              >
                {lbl}
              </button>
            ))}

            <label className="aci-ctrl">
              <span>Min</span>
              <input
                type="number"
                className="aci-cents-num"
                step={0.05}
                value={editedAutoClip.min_val}
                onChange={(e) => patchEditedAuto({ min_val: Number(e.target.value) || 0 })}
              />
            </label>
            <label className="aci-ctrl">
              <span>Max</span>
              <input
                type="number"
                className="aci-cents-num"
                step={0.05}
                value={editedAutoClip.max_val}
                onChange={(e) => patchEditedAuto({ max_val: Number(e.target.value) || 1 })}
              />
            </label>
          </div>
        )}

        <div className="plx-minimap-row">
          <div className="plx-minimap-corner">
            <span>❖ Arrangement</span>
          </div>
          <div className="plx-minimap-wrap" style={{ position: 'relative' }}>
            <canvas
              ref={miniMapRef}
              className="pl-minimap-canvas"
              onMouseDown={(e) => {
                miniDraggingRef.current = true;
                panFromMiniMap(e.clientX);
              }}
              onMouseMove={(e) => {
                if (miniDraggingRef.current) panFromMiniMap(e.clientX);
              }}
              onMouseUp={() => (miniDraggingRef.current = false)}
              onMouseLeave={() => (miniDraggingRef.current = false)}
              title="Навигация по проекту"
            />
            <canvas
              ref={miniPlayheadRef}
              style={{
                position: 'absolute',
                left: 0,
                top: 0,
                pointerEvents: 'none',
                zIndex: 5,
              }}
            />
          </div>
        </div>

        <div
          className="plx-canvas-wrap"
          ref={wrapRef}
          onWheel={handleWheel}
          style={{ position: 'relative' }}
        >
          <canvas
            id="aura-playlist-canvas"
            data-px-per-beat={pxPerBeat}
            data-lane-height={laneHeight}
            data-scroll-x={scrollRef.current.x}
            data-scroll-y={scrollRef.current.y}
            data-snap-beats={snapBeats}
            ref={canvasRef}
            onContextMenu={(e) => e.preventDefault()}
            onAuxClick={(e) => {
              if (e.button === 1) e.preventDefault();
            }}
            onMouseDown={handleMouseDown}
            onDoubleClick={handleDoubleClick}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={() => {
              setInternalGhost(null);
              if (sliceHoverRef.current) {
                sliceHoverRef.current = null;
                dirtyRef.current = true;
              }
            }}
          />
          <canvas
            ref={playheadCanvasRef}
            style={{
              position: 'absolute',
              left: 0,
              top: 0,
              pointerEvents: 'none',
              zIndex: 5,
            }}
          />
        </div>

        <div className="plx-bottom-bar">
          <span className="plx-hint">
            2×клик на аудио: Настройки · P: Кисть · C: Нож · E/ПКМ: Ластик · ↔ Stretch: Растяжка
          </span>
          <div className="plx-zoom-wrap">
            <button
              className="plx-zoom-btn"
              onClick={() => setPxPerBeat((v) => Math.max(10, v - 4))}
            >
              −
            </button>
            <input
              type="range"
              className="pmx-slim-slider"
              style={
                {
                  '--val': `${(((pxPerBeat - 10) / (180 - 10)) * 100).toFixed(1)}%`,
                } as React.CSSProperties
              }
              min={10}
              max={180}
              step={1}
              value={pxPerBeat}
              onChange={(e) => {
                dirtyRef.current = true;
                setPxPerBeat(Number(e.target.value));
              }}
              title="Горизонтальный масштаб (Ctrl+колесо)"
            />
            <button
              className="plx-zoom-btn"
              onClick={() => setPxPerBeat((v) => Math.min(180, v + 4))}
            >
              +
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}