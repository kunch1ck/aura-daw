import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  getPatternAutoLengthBeats,
  type AudioClipInfo,
  type AutomationClipInfo,
  type AutomationPoint,
  type AutomationTarget,
  type DragPayload,
  type MixerTrackInfo,
  type PatternData,
  type PlaylistClip,
} from '../types/audio';
import type { LastTouchedParam } from '../types/modulation';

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
  automationClips: AutomationClipInfo[];
  mixerTracks: MixerTrackInfo[];
  selectedMixerTrackId: number;
  lastTouched: LastTouchedParam | null;
  activePatternId: number;
  songMode: boolean;
  activeDrag: DragPayload | null;
  externalGhost: PlaylistDropGhost | null;
  onSelectPattern: (id: number) => void;
  onDoubleClickPattern: (id: number) => void;
  onCreatePattern: (name: string) => void;
  onDeletePattern: (id: number) => void;
  onSplitPattern: (id: number) => void;
  onSetPlaylistState: (
    clips: PlaylistClip[],
    audioClips: AudioClipInfo[],
    automationClips: AutomationClipInfo[]
  ) => void;
  onUpdateAudioClip: (clip: AudioClipInfo) => void;
  onDropAudioFile: (
    path: string,
    lane: number,
    startBeat: number,
    opts?: { mixerTrack?: number; volume?: number; pitchCents?: number }
  ) => void;
  onSeek: (beat: number) => void;
}

interface PlaylistStateSnapshot {
  clips: PlaylistClip[];
  audioClips: AudioClipInfo[];
  automationClips: AutomationClipInfo[];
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

let playlistClipboard: {
  patterns: PlaylistClip[];
  audio: AudioClipInfo[];
  automation: AutomationClipInfo[];
} = { patterns: [], audio: [], automation: [] };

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
  color: string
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

  const binsPerPx = n / w;
  const peakColor = hexToRgba(color, 0.88);
  const coreColor = 'rgba(255, 255, 255, 0.28)';

  for (let px = visStartPx; px < visEndPx; px++) {
    let hi = 0;
    let lo = 0;
    let rMax = 0;

    if (binsPerPx <= 1.0) {
      const pos = (px / w) * (n - 1);
      hi = sampleEnvelopeAt(maxs, pos);
      lo = sampleEnvelopeAt(mins, pos);
      rMax = sampleEnvelopeAt(rms, pos);
    } else {
      const i0 = Math.min(n - 1, Math.max(0, Math.floor((px / w) * n)));
      const i1 = Math.min(n - 1, Math.max(i0, Math.floor(((px + 1) / w) * n)));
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
  automationClips,
  mixerTracks,
  selectedMixerTrackId,
  lastTouched,
  activePatternId,
  songMode,
  activeDrag,
  externalGhost,
  onSelectPattern,
  onDoubleClickPattern,
  onCreatePattern,
  onDeletePattern,
  onSplitPattern,
  onSetPlaylistState,
  onUpdateAudioClip,
  onDropAudioFile,
  onSeek,
}: PlaylistProps) {
  const [pickerTab, setPickerTab] = useState<'patterns' | 'audio' | 'auto'>('patterns');
  const [paintKind, setPaintKind] = useState<'pattern' | 'audio' | 'auto'>('pattern');
  const [selectedAudioPath, setSelectedAudioPath] = useState<string | null>(null);
  const [selectedAudioClipId, setSelectedAudioClipId] = useState<number | null>(null);
  const [selectedAutoKey, setSelectedAutoKey] = useState<string | null>(null);
  const [selectedAutoClipId, setSelectedAutoClipId] = useState<number | null>(null);
  const [newAutoChoice, setNewAutoChoice] = useState<string>('StripFilterCutoff');

  const [audioBank, setAudioBank] = useState<AudioPreset[]>([]);
  const [autoBank, setAutoBank] = useState<AutoPreset[]>([]);

  const [tool, setTool] = useState<'draw' | 'erase'>('draw');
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
  const committedRef = useRef<PlaylistStateSnapshot>({ clips, audioClips, automationClips });
  const undoStackRef = useRef<PlaylistStateSnapshot[]>([]);
  const redoStackRef = useRef<PlaylistStateSnapshot[]>([]);
  const selPatRef = useRef<Set<number>>(new Set());
  const selAudRef = useRef<Set<number>>(new Set());
  const selAutoRef = useRef<Set<number>>(new Set());
  const nextTempIdRef = useRef<number>(900000);

  const miniMetaRef = useRef({ totalBeats: 64, viewBeats: 16 });
  const miniDraggingRef = useRef(false);

  const marqueeRef = useRef<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);

  const erasingRef = useRef<{ active: boolean; changed: boolean }>({
    active: false,
    changed: false,
  });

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
    kind: 'move' | 'resize';
    anchorType: 'pattern' | 'audio' | 'auto';
    anchorId: number;
    anchorStartBeat: number;
    anchorLane: number;
    anchorEndBeat: number;
    beatOffset: number;
    patOrig: Map<number, { lane: number; start_beat: number; duration_beats: number }>;
    audOrig: Map<number, { lane: number; start_beat: number; duration_beats: number }>;
    autoOrig: Map<number, { lane: number; start_beat: number; duration_beats: number }>;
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
    committedRef.current = { clips, audioClips, automationClips };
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
    nextAuto: AutomationClipInfo[],
    recordUndo = true
  ) => {
    if (recordUndo) {
      undoStackRef.current.push(committedRef.current);
      if (undoStackRef.current.length > 50) undoStackRef.current.shift();
      redoStackRef.current = [];
    }
    committedRef.current = { clips: nextClips, audioClips: nextAudio, automationClips: nextAuto };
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
        if (e.code === 'KeyZ' && !e.shiftKey) {
          e.preventDefault();
          const prev = undoStackRef.current.pop();
          if (prev) {
            redoStackRef.current.push(committedRef.current);
            setSelBoth(new Set(), new Set(), new Set());
            commitPlaylist(prev.clips, prev.audioClips, prev.automationClips, false);
          }
          return;
        }
        if (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey)) {
          e.preventDefault();
          const next = redoStackRef.current.pop();
          if (next) {
            undoStackRef.current.push(committedRef.current);
            setSelBoth(new Set(), new Set(), new Set());
            commitPlaylist(next.clips, next.audioClips, next.automationClips, false);
          }
          return;
        }
        if (e.code === 'KeyC') {
          e.preventDefault();
          const sp = selPatRef.current;
          const sa = selAudRef.current;
          const su = selAutoRef.current;
          const pList = localClipsRef.current.filter((c) => sp.has(c.id));
          const aList = localAudioRef.current.filter((a) => sa.has(a.id));
          const uList = localAutoRef.current.filter((u) => su.has(u.id));
          if (pList.length > 0 || aList.length > 0 || uList.length > 0) {
            playlistClipboard = {
              patterns: pList.map((c) => ({ ...c })),
              audio: aList.map((a) => ({ ...a })),
              automation: uList.map((u) => ({
                ...u,
                points: u.points.map((pt) => ({ ...pt })),
              })),
            };
          }
          return;
        }
        if (e.code === 'KeyV') {
          e.preventDefault();
          const { patterns: cpP, audio: cpA, automation: cpU } = playlistClipboard;
          if (cpP.length === 0 && cpA.length === 0 && cpU.length === 0) return;

          const allStarts = [
            ...cpP.map((c) => c.start_beat),
            ...cpA.map((a) => a.start_beat),
            ...cpU.map((u) => u.start_beat),
          ];
          const allEnds = [
            ...cpP.map((c) => c.start_beat + c.duration_beats),
            ...cpA.map((a) => a.start_beat + a.duration_beats),
            ...cpU.map((u) => u.start_beat + u.duration_beats),
          ];
          const minStart = Math.min(...allStarts);
          const maxEnd = Math.max(...allEnds);
          const rawSpan = maxEnd - minStart;
          const shift = Math.max(4, Math.ceil(rawSpan / 4 - 1e-5) * 4);

          const newPatIds = new Set<number>();
          const newAudIds = new Set<number>();
          const newAutoIds = new Set<number>();
          const addedP = cpP.map((c) => {
            const id = nextTempIdRef.current++;
            newPatIds.add(id);
            return { ...c, id, start_beat: c.start_beat + shift };
          });
          const addedA = cpA.map((a) => {
            const id = nextTempIdRef.current++;
            newAudIds.add(id);
            return { ...a, id, start_beat: a.start_beat + shift };
          });
          const addedU = cpU.map((u) => {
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
        if (e.code === 'KeyB') {
          e.preventDefault();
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
          const maxEnd = Math.max(...allEnds);
          const rawSpan = maxEnd - minStart;
          const shift = hasSel
            ? rawSpan < 1
              ? rawSpan
              : Math.ceil(rawSpan / 4 - 1e-5) * 4
            : songAutoLen;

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
            return { ...a, id, start_beat: a.start_beat + shift };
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
  }, [isFocused, songAutoLen]);

  const activeGhost = externalGhost ?? internalGhost;

  // 1) Слой статичных клипов, волн и кривых (НЕ тратит CPU во время проигрывания!)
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

      const sizeChanged =
        cw !== lastSizeRef.current.w ||
        ch !== lastSizeRef.current.h ||
        dpr !== lastSizeRef.current.dpr;
      const interacting =
        activeGhost !== null ||
        miniDraggingRef.current ||
        marqueeRef.current !== null ||
        erasingRef.current.active ||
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
      const miniTotalBeats = Math.max(64, songAutoLen + 16, viewStartBeat + viewBeats + 12);
      miniMetaRef.current = { totalBeats: miniTotalBeats, viewBeats };

      mctx.save();
      mctx.scale(dpr, dpr);
      mctx.fillStyle = '#141820';
      mctx.fillRect(0, 0, mw, mh);

      const maxLane = Math.max(
        7,
        ...localClips.map((c) => c.lane),
        ...localAudioClips.map((c) => c.lane),
        ...localAutoClips.map((c) => c.lane)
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

      const vx = (viewStartBeat / miniTotalBeats) * mw;
      const vw = Math.max(14, (viewBeats / miniTotalBeats) * mw);
      mctx.fillStyle = 'rgba(226, 232, 240, 0.08)';
      mctx.fillRect(vx, 1, vw, mh - 2);
      mctx.strokeStyle = 'rgba(226, 232, 240, 0.45)';
      mctx.lineWidth = 1.2;
      mctx.strokeRect(vx + 0.5, 1, vw - 1, mh - 2);
      mctx.restore();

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
        ctx.fillStyle = isDropLane
          ? 'rgba(16, 185, 129, 0.16)'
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
        const w = Math.max(12, c.duration_beats * pxPerBeat);
        const y = RULER_H + c.lane * laneHeight - sy + 2;
        const h = laneHeight - 4;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isSel = selPatIds.has(c.id);
        const pat = patterns.find((p) => p.id === c.pattern_id);
        const color = pat?.color ?? LANE_PALETTE[c.lane % LANE_PALETTE.length];
        const patLen = getPatternAutoLengthBeats(pat);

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
        ctx.fillText(pat ? pat.name : `Pattern ${c.pattern_id + 1}`, x + 7, y + 11);

        if (pat) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x + 2, y + 16, w - 4, h - 18);
          ctx.clip();
          ctx.fillStyle = isSel ? '#fda4af' : color;

          const reps = Math.ceil(c.duration_beats / patLen);
          for (let rep = 0; rep < reps; rep++) {
            const repOff = rep * patLen;
            for (const notes of pat.channel_notes) {
              for (const n of notes) {
                const nx = x + (repOff + n.start_beat) * pxPerBeat;
                if (nx > x + w) continue;
                const nw = Math.max(3, n.duration * pxPerBeat);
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
        const w = Math.max(14, ac.duration_beats * pxPerBeat);
        const y = RULER_H + ac.lane * laneHeight - sy + 2;
        const h = laneHeight - 4;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isSel = selAudIds.has(ac.id);
        const isActiveInspector = ac.id === selectedAudioClipId;
        const color = LANE_PALETTE[ac.lane % LANE_PALETTE.length];

        ctx.fillStyle = isSel ? 'rgba(82, 24, 48, 0.72)' : hexToRgba(color, 0.14);
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x + 1, y + 1, w - 2, h - 2, 4);
        ctx.clip();

        drawDawWaveform(
          ctx,
          x,
          y + 15,
          w,
          h - 16,
          ac.peaks_min,
          ac.peaks_max,
          ac.peaks_rms,
          cw,
          isSel ? '#fb7185' : color
        );

        ctx.fillStyle = isSel ? '#f43f5e' : hexToRgba(color, 0.65);
        ctx.fillRect(x, y, w, 15);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '600 10px Inter, sans-serif';
        const mixLbl = (ac.mixer_track ?? 0) === 0 ? 'M' : `In${ac.mixer_track}`;
        const pitchLbl =
          (ac.pitch_cents ?? 0) !== 0
            ? ` ${ac.pitch_cents! > 0 ? '+' : ''}${Math.round(ac.pitch_cents!)}ct`
            : '';
        ctx.fillText(`${ac.name} [${mixLbl}${pitchLbl}]`, x + 6, y + 11);
        ctx.restore();

        ctx.strokeStyle = isSel
          ? '#ffffff'
          : isActiveInspector
            ? '#f8fafc'
            : hexToRgba(color, 0.78);
        ctx.lineWidth = isSel || isActiveInspector ? 1.8 : 1;
        ctx.beginPath();
        ctx.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, 5);
        ctx.stroke();
      }

      for (const auc of localAutoClips) {
        const x = HEADER_W + auc.start_beat * pxPerBeat - sx;
        const w = Math.max(14, auc.duration_beats * pxPerBeat);
        const y = RULER_H + auc.lane * laneHeight - sy + 2;
        const h = laneHeight - 4;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isSel = selAutoIds.has(auc.id);
        const isEdited = auc.id === selectedAutoClipId;
        const color = auc.color || LANE_PALETTE[auc.lane % LANE_PALETTE.length];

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
        ctx.fillText(`📈 ${auc.name}`, x + 6, y + 11);

        const cyTop = y + 18;
        const cyBot = y + h - 5;
        const curveH = Math.max(6, cyBot - cyTop);

        if (auc.points.length > 0) {
          const steps = Math.min(180, Math.max(16, Math.floor(w / 3)));

          ctx.beginPath();
          ctx.moveTo(x, cyBot + 4);
          for (let s = 0; s <= steps; s++) {
            const nx = s / steps;
            const ny = evalAutomationPoints(auc.points, nx);
            ctx.lineTo(x + nx * w, cyBot - ny * curveH);
          }
          ctx.lineTo(x + w, cyBot + 4);
          ctx.closePath();
          ctx.fillStyle = hexToRgba(color, 0.18);
          ctx.fill();

          ctx.strokeStyle = color;
          ctx.lineWidth = 2;
          ctx.beginPath();
          for (let s = 0; s <= steps; s++) {
            const nx = s / steps;
            const ny = evalAutomationPoints(auc.points, nx);
            const px = x + nx * w;
            const py = cyBot - ny * curveH;
            if (s === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.stroke();

          if (w > 22) {
            for (let i = 0; i < auc.points.length; i++) {
              const p = auc.points[i];
              const px = x + p.x * w;
              const py = cyBot - p.y * curveH;

              if (i < auc.points.length - 1 && (auc.points[i + 1].x - p.x) * w > 26) {
                const mx = (p.x + auc.points[i + 1].x) * 0.5;
                const my = evalAutomationPoints(auc.points, mx);
                const hx = x + mx * w;
                const hy = cyBot - my * curveH;
                ctx.fillStyle = '#14171f';
                ctx.strokeStyle = '#e2e8f0';
                ctx.lineWidth = 1.3;
                ctx.beginPath();
                ctx.arc(hx, hy, 2.8, 0, Math.PI * 2);
                ctx.fill();
                ctx.stroke();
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
      if (mq) {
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
        const laneCol = laneColors.get(lane);

        ctx.fillStyle = isDropLane
          ? 'rgba(16, 185, 129, 0.35)'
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

        ctx.fillStyle = laneCol || isDropLane ? '#f8fafc' : '#8b94a3';
        ctx.font = '600 11px Inter, sans-serif';
        ctx.fillText(`Track ${lane + 1}`, 13, y + 16);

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
    selectedAudioClipId,
    selectedAutoClipId,
    activeAutoTooltip,
    patterns,
    songAutoLen,
    pxPerBeat,
    laneHeight,
    activeGhost,
  ]);

  // 2) Отдельный сверхбыстрый 60 FPS слой только для плейхеда (0.03 мс на кадр!)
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
          const px = HEADER_W + (curBeat % songAutoLen) * pxPerBeat - sx;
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
          const mpx = ((curBeat % songAutoLen) / totalBeats) * mw;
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

  const finishInteraction = () => {
    setActiveAutoTooltip(null);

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
      erasingRef.current = { active: false, changed: false };
      if (changed) {
        commitPlaylist(localClipsRef.current, localAudioRef.current, localAutoRef.current);
      }
    }
    if (marqueeRef.current) {
      marqueeRef.current = null;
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
      const w = Math.max(14, auc.duration_beats * pxPerBeat);
      const y = RULER_H + auc.lane * laneHeight - sy + 2;
      const h = laneHeight - 4;
      if (mouseX < x - 6 || mouseX > x + w + 6 || mouseY < y || mouseY > y + h) continue;

      const cyTop = y + 18;
      const cyBot = y + h - 5;
      const curveH = Math.max(6, cyBot - cyTop);

      for (let i = 0; i < auc.points.length; i++) {
        const p = auc.points[i];
        const px = x + p.x * w;
        const py = cyBot - p.y * curveH;
        if (Math.hypot(mouseX - px, mouseY - py) <= 8) {
          return { kind: 'node' as const, clip: auc, pointIndex: i, px, py };
        }
      }

      for (let i = 0; i < auc.points.length - 1; i++) {
        if ((auc.points[i + 1].x - auc.points[i].x) * w <= 26) continue;
        const mx = (auc.points[i].x + auc.points[i + 1].x) * 0.5;
        const my = evalAutomationPoints(auc.points, mx);
        const hx = x + mx * w;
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
      onSeek(beat);
      return;
    }

    if (x < HEADER_W && y > RULER_H) {
      const sp = new Set(localClipsRef.current.filter((c) => c.lane === lane).map((c) => c.id));
      const sa = new Set(localAudioRef.current.filter((a) => a.lane === lane).map((a) => a.id));
      const su = new Set(localAutoRef.current.filter((u) => u.lane === lane).map((u) => u.id));
      setSelBoth(sp, sa, su);
      return;
    }
    if (x < HEADER_W || y < RULER_H) return;

    const handleHit = hitTestAutomationHandles(x, y);
    if (handleHit) {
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
        } else {
          commitPlaylist(
            localClipsRef.current,
            localAudioRef.current,
            localAutoRef.current.map((c) =>
              c.id === handleHit.clip.id
                ? {
                    ...c,
                    points: c.points.map((pt, idx) =>
                      idx === handleHit.pointIndex ? { ...pt, tension: 0 } : pt
                    ),
                  }
                : c
            )
          );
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

    if (e.button === 2 || tool === 'erase') {
      erasingRef.current = { active: true, changed: false };
      eraseClipAt(lane, beat);
      attachWindowMouseUp();
      return;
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

    if (hitAuto && e.shiftKey) {
      const sx = scrollRef.current.x;
      const sy = scrollRef.current.y;
      const cx = HEADER_W + hitAuto.start_beat * pxPerBeat - sx;
      const cw = Math.max(14, hitAuto.duration_beats * pxPerBeat);
      const cy = RULER_H + hitAuto.lane * laneHeight - sy + 2;
      const ch = laneHeight - 4;
      const cyTop = cy + 18;
      const cyBot = cy + ch - 5;
      const curveH = Math.max(6, cyBot - cyTop);

      const nx = Math.min(0.995, Math.max(0.005, (x - cx) / cw));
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
      const cw = Math.max(14, hitAuto.duration_beats * pxPerBeat);
      const nx = Math.min(1, Math.max(0, (x - cx) / cw));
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

    if (e.ctrlKey || e.metaKey) {
      if (hitAuto) {
        const nextU = new Set(selAutoRef.current);
        if (nextU.has(hitAuto.id)) nextU.delete(hitAuto.id);
        else nextU.add(hitAuto.id);
        setSelBoth(selPatRef.current, selAudRef.current, nextU);
        setSelectedAutoClipId(hitAuto.id);
        setSelectedAutoKey(automationTargetKey(hitAuto.target));
      } else if (hitAudio) {
        const nextA = new Set(selAudRef.current);
        if (nextA.has(hitAudio.id)) nextA.delete(hitAudio.id);
        else nextA.add(hitAudio.id);
        setSelBoth(selPatRef.current, nextA, selAutoRef.current);
        setSelectedAudioClipId(hitAudio.id);
        setSelectedAudioPath(hitAudio.file_path);
      } else if (hitPat) {
        const nextP = new Set(selPatRef.current);
        if (nextP.has(hitPat.id)) nextP.delete(hitPat.id);
        else nextP.add(hitPat.id);
        setSelBoth(nextP, selAudRef.current, selAutoRef.current);
      } else {
        marqueeRef.current = { startX: x, startY: y, curX: x, curY: y };
        setSelBoth(new Set(), new Set(), new Set());
        attachWindowMouseUp();
      }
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
        setSelectedAudioClipId(hitAudio.id);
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
      const rightEdgeX =
        HEADER_W + (anchor.start_beat + anchor.duration_beats) * pxPerBeat - scrollRef.current.x;
      const isResize = x >= rightEdgeX - 8 && x <= rightEdgeX + 2;

      const patOrig = new Map<number, { lane: number; start_beat: number; duration_beats: number }>();
      for (const c of localClipsRef.current) {
        if (sp.has(c.id)) {
          patOrig.set(c.id, { lane: c.lane, start_beat: c.start_beat, duration_beats: c.duration_beats });
        }
      }
      const audOrig = new Map<number, { lane: number; start_beat: number; duration_beats: number }>();
      for (const a of localAudioRef.current) {
        if (sa.has(a.id)) {
          audOrig.set(a.id, { lane: a.lane, start_beat: a.start_beat, duration_beats: a.duration_beats });
        }
      }
      const autoOrig = new Map<number, { lane: number; start_beat: number; duration_beats: number }>();
      for (const u of localAutoRef.current) {
        if (su.has(u.id)) {
          autoOrig.set(u.id, { lane: u.lane, start_beat: u.start_beat, duration_beats: u.duration_beats });
        }
      }

      dragRef.current = {
        kind: isResize ? 'resize' : 'move',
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
    const newClip: PlaylistClip = {
      id: nextTempIdRef.current++,
      pattern_id: activePatternId,
      lane,
      start_beat: startBeat,
      duration_beats: getPatternAutoLengthBeats(pat),
    };
    commitPlaylist([...localClipsRef.current, newClip], localAudioRef.current, localAutoRef.current);
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { lane, beat, x, y } = coordsFromClient(e.clientX, e.clientY);
    if (x < HEADER_W || y < RULER_H) return;

    const hitAuto = [...localAutoRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hitAuto) {
      const sx = scrollRef.current.x;
      const sy = scrollRef.current.y;
      const cx = HEADER_W + hitAuto.start_beat * pxPerBeat - sx;
      const cw = Math.max(14, hitAuto.duration_beats * pxPerBeat);
      const cy = RULER_H + hitAuto.lane * laneHeight - sy + 2;
      const ch = laneHeight - 4;
      const cyTop = cy + 18;
      const cyBot = cy + ch - 5;
      const curveH = Math.max(6, cyBot - cyTop);

      const nx = Math.min(0.995, Math.max(0.005, (x - cx) / cw));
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
      setSelectedAudioClipId(hitAudio.id);
      setSelectedAudioPath(hitAudio.file_path);
      setPickerTab('audio');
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

      if (pointIndex === 0) {
        nx = 0;
      } else if (pointIndex === pts.length - 1) {
        nx = 1;
      } else {
        let localBeat = Math.max(0, Math.min(clip.duration_beats, beat - clip.start_beat));
        if (snapEnabled && !e.altKey) {
          localBeat = Math.round(localBeat / snapBeats) * snapBeats;
        }
        const rawX = localBeat / Math.max(0.05, clip.duration_beats);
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
      eraseClipAt(lane, beat);
      return;
    }

    if (marqueeRef.current) {
      marqueeRef.current.curX = x;
      marqueeRef.current.curY = y;
      dirtyRef.current = true;
      const sx = scrollRef.current.x;
      const sy = scrollRef.current.y;
      const minX = Math.min(marqueeRef.current.startX, x);
      const maxX = Math.max(marqueeRef.current.startX, x);
      const minY = Math.min(marqueeRef.current.startY, y);
      const maxY = Math.max(marqueeRef.current.startY, y);

      const nextP = new Set<number>();
      for (const c of localClipsRef.current) {
        const cx1 = HEADER_W + c.start_beat * pxPerBeat - sx;
        const cx2 = cx1 + Math.max(12, c.duration_beats * pxPerBeat);
        const cy1 = RULER_H + c.lane * laneHeight - sy + 2;
        const cy2 = cy1 + (laneHeight - 4);
        if (cx2 >= minX && cx1 <= maxX && cy2 >= minY && cy1 <= maxY) nextP.add(c.id);
      }

      const nextA = new Set<number>();
      for (const a of localAudioRef.current) {
        const ax1 = HEADER_W + a.start_beat * pxPerBeat - sx;
        const ax2 = ax1 + Math.max(14, a.duration_beats * pxPerBeat);
        const ay1 = RULER_H + a.lane * laneHeight - sy + 2;
        const ay2 = ay1 + (laneHeight - 4);
        if (ax2 >= minX && ax1 <= maxX && ay2 >= minY && ay1 <= maxY) nextA.add(a.id);
      }

      const nextU = new Set<number>();
      for (const u of localAutoRef.current) {
        const ux1 = HEADER_W + u.start_beat * pxPerBeat - sx;
        const ux2 = ux1 + Math.max(14, u.duration_beats * pxPerBeat);
        const uy1 = RULER_H + u.lane * laneHeight - sy + 2;
        const uy2 = uy1 + (laneHeight - 4);
        if (ux2 >= minX && ux1 <= maxX && uy2 >= minY && uy1 <= maxY) nextU.add(u.id);
      }
      setSelBoth(nextP, nextA, nextU);
      return;
    }

    const drag = dragRef.current;
    if (!drag) return;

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
    setAudioBoth(
      localAudioRef.current.map((a) => {
        const o = drag.audOrig.get(a.id);
        if (!o) return a;
        return {
          ...a,
          duration_beats: Math.max(minDur, Math.round((o.duration_beats + deltaDur) * 1000) / 1000),
        };
      })
    );
    setAutoBoth(
      localAutoRef.current.map((u) => {
        const o = drag.autoOrig.get(u.id);
        if (!o) return u;
        return {
          ...u,
          duration_beats: Math.max(minDur, Math.round((o.duration_beats + deltaDur) * 1000) / 1000),
        };
      })
    );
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

  const editedAudioClip =
    paintKind !== 'auto'
      ? localAudioClips.find((a) => a.id === selectedAudioClipId) ??
        (selectedAudioPath ? localAudioClips.find((a) => a.file_path === selectedAudioPath) : undefined)
      : undefined;

  const editedAutoClip =
    paintKind === 'auto'
      ? localAutoClips.find((u) => u.id === selectedAutoClipId) ??
        (selectedAutoKey
          ? localAutoClips.find((u) => automationTargetKey(u.target) === selectedAutoKey)
          : undefined)
      : localAutoClips.find((u) => selAutoIds.has(u.id));

  const patchEditedAudio = (patch: Partial<AudioClipInfo>) => {
    if (!editedAudioClip) return;
    const updated: AudioClipInfo = { ...editedAudioClip, ...patch };
    setAudioBoth(localAudioClips.map((a) => (a.id === updated.id ? updated : a)));
    onUpdateAudioClip(updated);
    setAudioBank((prev) =>
      prev.map((p) =>
        p.file_path === updated.file_path
          ? {
              ...p,
              mixer_track: updated.mixer_track ?? 0,
              volume: updated.volume ?? 1.0,
              pitch_cents: updated.pitch_cents ?? 0,
            }
          : p
      )
    );
  };

  const applyEditedToAllCopies = () => {
    if (!editedAudioClip) return;
    const nextAudio = localAudioClips.map((a) =>
      a.file_path === editedAudioClip.file_path
        ? {
            ...a,
            mixer_track: editedAudioClip.mixer_track ?? 0,
            volume: editedAudioClip.volume ?? 1.0,
            pitch_cents: editedAudioClip.pitch_cents ?? 0,
          }
        : a
    );
    commitPlaylist(localClips, nextAudio, localAutoClips);
  };

  const patchEditedAuto = (patch: Partial<AutomationClipInfo>) => {
    if (!editedAutoClip) return;
    const nextAuto = localAutoClips.map((u) =>
      u.id === editedAutoClip.id ? { ...u, ...patch } : u
    );
    commitPlaylist(localClips, localAudioClips, nextAuto);
  };

  const totalSel = selPatIds.size + selAudIds.size + selAutoIds.size;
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
                      background: `linear-gradient(90deg, ${hexToRgba(pat.color, isAct ? 0.65 : 0.36)} 0%, ${hexToRgba(pat.color, isAct ? 0.42 : 0.2)} 100%)`,
                      borderColor: isAct ? '#e2e8f0' : hexToRgba(pat.color, 0.5),
                    } as React.CSSProperties
                  }
                  onClick={() => {
                    setPaintKind('pattern');
                    onSelectPattern(pat.id);
                  }}
                  onDoubleClick={() => onDoubleClickPattern(pat.id)}
                  title="Клик: рисовать паттерн · 2×клик: Pattern Matrix"
                >
                  <span className="plx-card-tri">▸</span>
                  <span className="plx-card-name">{pat.name}</span>
                  <span className="plx-card-len">{getPatternAutoLengthBeats(pat) / 4}b</span>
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
                      background: `linear-gradient(90deg, rgba(16, 185, 129, ${isActive ? 0.6 : 0.32}) 0%, rgba(16, 185, 129, 0.16) 100%)`,
                      borderColor: isActive ? '#e2e8f0' : 'rgba(16, 185, 129, 0.5)',
                    }}
                    onClick={() => {
                      setPaintKind('audio');
                      setSelectedAudioPath(item.file_path);
                      const firstClip = localAudioClips.find((c) => c.file_path === item.file_path);
                      if (firstClip) setSelectedAudioClipId(firstClip.id);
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
                        background: `linear-gradient(90deg, ${hexToRgba(item.color, isActive ? 0.65 : 0.35)} 0%, ${hexToRgba(item.color, 0.18)} 100%)`,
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
              title="Paint (рисовать и двигать клипы)"
            >
              <IconPaint />
            </button>
            <button
              className={`plx-tool-btn ${tool === 'erase' ? 'active' : ''}`}
              onClick={() => setTool('erase')}
              title="Erase (удалять клипы)"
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

        {!editedAutoClip && editedAudioClip && (
          <div className="audio-clip-inspector">
            <span className="aci-title" title={editedAudioClip.file_path}>
              🎵 {editedAudioClip.name}
            </span>

            <label className="aci-ctrl">
              <span>Канал</span>
              <select
                className="pr-select"
                value={editedAudioClip.mixer_track ?? 0}
                onChange={(e) => patchEditedAudio({ mixer_track: Number(e.target.value) })}
              >
                {mixerTracks.map((mt) => (
                  <option key={mt.id} value={mt.id}>
                    {mt.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="aci-ctrl">
              <span>Vol {Math.round((editedAudioClip.volume ?? 1.0) * 100)}%</span>
              <input
                type="range"
                min={0}
                max={1.5}
                step={0.01}
                value={editedAudioClip.volume ?? 1.0}
                onDoubleClick={() => patchEditedAudio({ volume: 1.0 })}
                onChange={(e) => patchEditedAudio({ volume: Number(e.target.value) })}
              />
            </label>

            <div className="aci-ctrl">
              <span>Pitch</span>
              <button
                className="pr-mini-btn"
                onClick={() =>
                  patchEditedAudio({
                    pitch_cents: Math.max(-2400, (editedAudioClip.pitch_cents ?? 0) - 100),
                  })
                }
              >
                -1st
              </button>
              <input
                type="range"
                min={-2400}
                max={2400}
                step={5}
                value={editedAudioClip.pitch_cents ?? 0}
                onDoubleClick={() => patchEditedAudio({ pitch_cents: 0 })}
                onChange={(e) => patchEditedAudio({ pitch_cents: Number(e.target.value) })}
              />
              <button
                className="pr-mini-btn"
                onClick={() =>
                  patchEditedAudio({
                    pitch_cents: Math.min(2400, (editedAudioClip.pitch_cents ?? 0) + 100),
                  })
                }
              >
                +1st
              </button>
              <input
                type="number"
                className="aci-cents-num"
                min={-2400}
                max={2400}
                step={1}
                value={Math.round(editedAudioClip.pitch_cents ?? 0)}
                onChange={(e) =>
                  patchEditedAudio({
                    pitch_cents: Math.min(2400, Math.max(-2400, Number(e.target.value) || 0)),
                  })
                }
              />
              <span className="aci-unit">ct</span>
            </div>

            <button className="mini-action-btn" onClick={applyEditedToAllCopies}>
              На все копии
            </button>
          </div>
        )}

        {/* Верхняя полоса с Minimap + оверлей плейхеда */}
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

        {/* Основная сетка дорожек + оверлей плейхеда */}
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
            onMouseLeave={() => setInternalGhost(null)}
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

        {/* Нижняя полоса со слайдером зума 1-в-1 со скрином */}
        <div className="plx-bottom-bar">
          <span className="plx-hint">
            СКМ: камера · Ctrl+ЛКМ: рамка · Shift+Клик / 2×Клик: +точка автоматизации · Alt: изгиб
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