import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  getPatternAutoLengthBeats,
  type AudioClipInfo,
  type DragPayload,
  type MixerTrackInfo,
  type PatternData,
  type PlaylistClip,
} from '../types/audio';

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
  mixerTracks: MixerTrackInfo[];
  activePatternId: number;
  songMode: boolean;
  activeDrag: DragPayload | null;
  externalGhost: PlaylistDropGhost | null;
  onSelectPattern: (id: number) => void;
  onDoubleClickPattern: (id: number) => void;
  onCreatePattern: (name: string) => void;
  onDeletePattern: (id: number) => void;
  onSplitPattern: (id: number) => void;
  onSetPlaylistState: (clips: PlaylistClip[], audioClips: AudioClipInfo[]) => void;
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
}

interface AudioPreset {
  name: string;
  file_path: string;
  mixer_track: number;
  volume: number;
  pitch_cents: number;
}

const HEADER_W = 108;
const RULER_H = 24;

let playlistClipboard: {
  patterns: PlaylistClip[];
  audio: AudioClipInfo[];
} = { patterns: [], audio: [] };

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
  cw: number
) {
  const n = maxs.length;
  if (n === 0 || w < 2) return;

  const midY = y + h / 2;
  const halfH = h * 0.47;

  const visStartPx = Math.max(0, Math.floor(HEADER_W - x));
  const visEndPx = Math.min(Math.ceil(w), Math.ceil(cw - x));
  if (visEndPx <= visStartPx) return;

  ctx.fillStyle = 'rgba(167, 243, 208, 0.16)';
  ctx.fillRect(x + visStartPx, midY, visEndPx - visStartPx, 1);

  const binsPerPx = n / w;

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

    ctx.fillStyle = '#34d399';
    ctx.fillRect(x + px, topY, 1, Math.max(1.5, botY - topY));

    if (rMax > 0.01) {
      const rAmp = Math.pow(Math.min(1, rMax), 0.78) * halfH;
      ctx.fillStyle = 'rgba(209, 250, 229, 0.65)';
      ctx.fillRect(x + px, midY - rAmp, 1, Math.max(1, rAmp * 2));
    }
  }
}

export function Playlist({
  isFocused,
  patterns,
  clips,
  audioClips,
  mixerTracks,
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
  const [pickerTab, setPickerTab] = useState<'patterns' | 'audio'>('patterns');
  const [paintKind, setPaintKind] = useState<'pattern' | 'audio'>('pattern');
  const [selectedAudioPath, setSelectedAudioPath] = useState<string | null>(null);
  const [selectedAudioClipId, setSelectedAudioClipId] = useState<number | null>(null);
  const [audioBank, setAudioBank] = useState<AudioPreset[]>([]);

  const [tool, setTool] = useState<'draw' | 'erase'>('draw');
  const [snapEnabled, setSnapEnabled] = useState<boolean>(true);
  const [snapBeats, setSnapBeats] = useState<number>(1);
  const [pxPerBeat, setPxPerBeat] = useState<number>(32);
  const [laneHeight, setLaneHeight] = useState<number>(64);

  const [localClips, setLocalClips] = useState<PlaylistClip[]>(clips);
  const [localAudioClips, setLocalAudioClips] = useState<AudioClipInfo[]>(audioClips);
  const [selPatIds, setSelPatIds] = useState<Set<number>>(new Set());
  const [selAudIds, setSelAudIds] = useState<Set<number>>(new Set());
  const [internalGhost, setInternalGhost] = useState<PlaylistDropGhost | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const miniMapRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef({ x: 0, y: 0 });
  const playheadRef = useRef(0);

  const localClipsRef = useRef<PlaylistClip[]>(clips);
  const localAudioRef = useRef<AudioClipInfo[]>(audioClips);
  const committedRef = useRef<PlaylistStateSnapshot>({ clips, audioClips });
  const undoStackRef = useRef<PlaylistStateSnapshot[]>([]);
  const redoStackRef = useRef<PlaylistStateSnapshot[]>([]);
  const selPatRef = useRef<Set<number>>(new Set());
  const selAudRef = useRef<Set<number>>(new Set());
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

  const dragRef = useRef<{
    kind: 'move' | 'resize';
    anchorType: 'pattern' | 'audio';
    anchorId: number;
    anchorStartBeat: number;
    anchorLane: number;
    anchorEndBeat: number;
    beatOffset: number;
    patOrig: Map<number, { lane: number; start_beat: number; duration_beats: number }>;
    audOrig: Map<number, { lane: number; start_beat: number; duration_beats: number }>;
  } | null>(null);

  const panRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const setClipsBoth = (next: PlaylistClip[]) => {
    localClipsRef.current = next;
    setLocalClips(next);
  };

  const setAudioBoth = (next: AudioClipInfo[]) => {
    localAudioRef.current = next;
    setLocalAudioClips(next);
  };

  const setSelBoth = (pats: Set<number>, auds: Set<number>) => {
    selPatRef.current = pats;
    selAudRef.current = auds;
    setSelPatIds(pats);
    setSelAudIds(auds);
  };

  useEffect(() => {
    committedRef.current = { clips, audioClips };
    setClipsBoth(clips);
    setAudioBoth(audioClips);

    // Пополняем библиотеку Audio Clips проекта уникальными звуками
    setAudioBank((prev) => {
      const map = new Map<string, AudioPreset>();
      for (const item of prev) map.set(item.file_path, item);
      for (const ac of audioClips) {
        map.set(ac.file_path, {
          name: ac.name,
          file_path: ac.file_path,
          mixer_track: ac.mixer_track ?? 0,
          volume: ac.volume ?? 0.85,
          pitch_cents: ac.pitch_cents ?? 0,
        });
      }
      return Array.from(map.values());
    });
  }, [clips, audioClips]);

  useEffect(() => {
    if (!activeDrag) setInternalGhost(null);
  }, [activeDrag]);

  useEffect(() => {
    return subscribeTelemetry((t) => {
      playheadRef.current = t.playheadBeats;
    });
  }, []);

  const commitPlaylist = (nextClips: PlaylistClip[], nextAudio: AudioClipInfo[], recordUndo = true) => {
    if (recordUndo) {
      undoStackRef.current.push(committedRef.current);
      if (undoStackRef.current.length > 50) undoStackRef.current.shift();
      redoStackRef.current = [];
    }
    committedRef.current = { clips: nextClips, audioClips: nextAudio };
    setClipsBoth(nextClips);
    setAudioBoth(nextAudio);
    onSetPlaylistState(nextClips, nextAudio);
  };

  const songAutoLen = Math.max(
    16,
    ...localClips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4),
    ...localAudioClips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4)
  );

  // Горячие клавиши Playlist (работают на русской и английской раскладке только в фокусе Playlist)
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
            new Set(localAudioRef.current.map((a) => a.id))
          );
          return;
        }
        if (e.code === 'KeyZ' && !e.shiftKey) {
          e.preventDefault();
          const prev = undoStackRef.current.pop();
          if (prev) {
            redoStackRef.current.push(committedRef.current);
            setSelBoth(new Set(), new Set());
            commitPlaylist(prev.clips, prev.audioClips, false);
          }
          return;
        }
        if (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey)) {
          e.preventDefault();
          const next = redoStackRef.current.pop();
          if (next) {
            undoStackRef.current.push(committedRef.current);
            setSelBoth(new Set(), new Set());
            commitPlaylist(next.clips, next.audioClips, false);
          }
          return;
        }
        if (e.code === 'KeyC') {
          e.preventDefault();
          const sp = selPatRef.current;
          const sa = selAudRef.current;
          const pList = localClipsRef.current.filter((c) => sp.has(c.id));
          const aList = localAudioRef.current.filter((a) => sa.has(a.id));
          if (pList.length > 0 || aList.length > 0) {
            playlistClipboard = {
              patterns: pList.map((c) => ({ ...c })),
              audio: aList.map((a) => ({ ...a })),
            };
          }
          return;
        }
        if (e.code === 'KeyV') {
          e.preventDefault();
          const { patterns: cpP, audio: cpA } = playlistClipboard;
          if (cpP.length === 0 && cpA.length === 0) return;

          const allStarts = [...cpP.map((c) => c.start_beat), ...cpA.map((a) => a.start_beat)];
          const allEnds = [
            ...cpP.map((c) => c.start_beat + c.duration_beats),
            ...cpA.map((a) => a.start_beat + a.duration_beats),
          ];
          const minStart = Math.min(...allStarts);
          const maxEnd = Math.max(...allEnds);
          const rawSpan = maxEnd - minStart;
          const shift = Math.max(4, Math.ceil(rawSpan / 4 - 1e-5) * 4);

          const newPatIds = new Set<number>();
          const newAudIds = new Set<number>();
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

          setSelBoth(newPatIds, newAudIds);
          commitPlaylist(
            [...localClipsRef.current, ...addedP],
            [...localAudioRef.current, ...addedA]
          );
          return;
        }
        if (e.code === 'KeyB') {
          e.preventDefault();
          const sp = selPatRef.current;
          const sa = selAudRef.current;
          const hasSel = sp.size > 0 || sa.size > 0;
          const srcP = hasSel
            ? localClipsRef.current.filter((c) => sp.has(c.id))
            : localClipsRef.current;
          const srcA = hasSel
            ? localAudioRef.current.filter((a) => sa.has(a.id))
            : localAudioRef.current;
          if (srcP.length === 0 && srcA.length === 0) return;

          const allStarts = [...srcP.map((c) => c.start_beat), ...srcA.map((a) => a.start_beat)];
          const allEnds = [
            ...srcP.map((c) => c.start_beat + c.duration_beats),
            ...srcA.map((a) => a.start_beat + a.duration_beats),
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

          setSelBoth(newPatIds, newAudIds);
          commitPlaylist(
            [...localClipsRef.current, ...addedP],
            [...localAudioRef.current, ...addedA]
          );
          return;
        }
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        const sp = selPatRef.current;
        const sa = selAudRef.current;
        if (sp.size > 0 || sa.size > 0) {
          e.preventDefault();
          const nextP = localClipsRef.current.filter((c) => !sp.has(c.id));
          const nextA = localAudioRef.current.filter((a) => !sa.has(a.id));
          setSelBoth(new Set(), new Set());
          commitPlaylist(nextP, nextA);
        }
        return;
      }

      if (e.key === 'Escape') {
        setSelBoth(new Set(), new Set());
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isFocused, songAutoLen]);

  const activeGhost = externalGhost ?? internalGhost;

  useEffect(() => {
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
      const mh = 26;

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
      mctx.fillStyle = '#0d1118';
      mctx.fillRect(0, 0, mw, mh);

      const maxLane = Math.max(
        7,
        ...localClips.map((c) => c.lane),
        ...localAudioClips.map((c) => c.lane)
      );

      for (const c of localClips) {
        const pat = patterns.find((p) => p.id === c.pattern_id);
        const x = (c.start_beat / miniTotalBeats) * mw;
        const w = Math.max(3, (c.duration_beats / miniTotalBeats) * mw);
        const y = 3 + (c.lane / (maxLane + 1)) * (mh - 6);
        mctx.fillStyle = pat?.color ?? '#22d3ee';
        mctx.fillRect(x, y, w, 2.5);
      }
      for (const ac of localAudioClips) {
        const x = (ac.start_beat / miniTotalBeats) * mw;
        const w = Math.max(3, (ac.duration_beats / miniTotalBeats) * mw);
        const y = 3 + (ac.lane / (maxLane + 1)) * (mh - 6);
        mctx.fillStyle = ac.color;
        mctx.fillRect(x, y, w, 2.5);
      }

      const vx = (viewStartBeat / miniTotalBeats) * mw;
      const vw = Math.max(12, (viewBeats / miniTotalBeats) * mw);
      mctx.fillStyle = 'rgba(34, 211, 238, 0.16)';
      mctx.fillRect(vx, 1, vw, mh - 2);
      mctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
      mctx.lineWidth = 1.4;
      mctx.strokeRect(vx + 0.5, 1, vw - 1, mh - 2);

      if (songMode) {
        const px = ((playheadRef.current % songAutoLen) / miniTotalBeats) * mw;
        mctx.strokeStyle = '#f8fafc';
        mctx.lineWidth = 1.5;
        mctx.beginPath();
        mctx.moveTo(px, 0);
        mctx.lineTo(px, mh);
        mctx.stroke();
      }
      mctx.restore();

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = '#11151d';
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
            ? '#141923'
            : '#11151e';
        ctx.fillRect(HEADER_W, y, cw - HEADER_W, laneHeight);
        ctx.strokeStyle = 'rgba(255,255,255,0.05)';
        ctx.beginPath();
        ctx.moveTo(HEADER_W, y + laneHeight);
        ctx.lineTo(cw, y + laneHeight);
        ctx.stroke();
      }

      for (let b = firstBeat; b <= lastBeat; b++) {
        const x = HEADER_W + b * pxPerBeat - sx;
        const isBar = b % 4 === 0;
        ctx.strokeStyle = isBar ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.04)';
        ctx.beginPath();
        ctx.moveTo(x, RULER_H);
        ctx.lineTo(x, ch);
        ctx.stroke();
      }

      for (const c of localClips) {
        const x = HEADER_W + c.start_beat * pxPerBeat - sx;
        const w = Math.max(12, c.duration_beats * pxPerBeat);
        const y = RULER_H + c.lane * laneHeight - sy + 3;
        const h = laneHeight - 6;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isSel = selPatIds.has(c.id);
        const pat = patterns.find((p) => p.id === c.pattern_id);
        const color = pat?.color ?? '#22d3ee';
        const patLen = getPatternAutoLengthBeats(pat);

        ctx.fillStyle = isSel ? 'rgba(65, 22, 42, 0.9)' : 'rgba(26, 33, 46, 0.92)';
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();
        ctx.strokeStyle = isSel ? '#ffffff' : color;
        ctx.lineWidth = isSel ? 2.1 : 1.4;
        ctx.stroke();

        ctx.fillStyle = isSel ? '#f43f5e' : color;
        ctx.beginPath();
        ctx.roundRect(x, y, w, 13, [5, 5, 0, 0]);
        ctx.fill();

        ctx.fillStyle = isSel ? '#ffffff' : '#081018';
        ctx.font = 'bold 10px Inter, sans-serif';
        ctx.fillText(pat ? pat.name : `Pat ${c.pattern_id + 1}`, x + 6, y + 10);

        if (pat) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(x + 2, y + 14, w - 4, h - 16);
          ctx.clip();
          ctx.fillStyle = color;

          const reps = Math.ceil(c.duration_beats / patLen);
          for (let rep = 0; rep < reps; rep++) {
            const repOff = rep * patLen;
            for (const notes of pat.channel_notes) {
              for (const n of notes) {
                const nx = x + (repOff + n.start_beat) * pxPerBeat;
                if (nx > x + w) continue;
                const nw = Math.max(2.5, n.duration * pxPerBeat);
                const ny = y + 16 + ((90 - Math.min(90, Math.max(24, n.key))) / 66) * (h - 21);
                ctx.fillRect(nx, ny, nw, 2.2);
              }
            }
          }
          ctx.restore();
        }
      }

      for (const ac of localAudioClips) {
        const x = HEADER_W + ac.start_beat * pxPerBeat - sx;
        const w = Math.max(14, ac.duration_beats * pxPerBeat);
        const y = RULER_H + ac.lane * laneHeight - sy + 3;
        const h = laneHeight - 6;
        if (x + w < HEADER_W || x > cw || y + h < RULER_H || y > ch) continue;

        const isSel = selAudIds.has(ac.id);
        const isActiveInspector = ac.id === selectedAudioClipId;
        ctx.fillStyle = isSel ? 'rgba(55, 22, 38, 0.9)' : 'rgba(11, 28, 28, 0.92)';
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();
        ctx.strokeStyle = isSel ? '#ffffff' : isActiveInspector ? '#22d3ee' : ac.color;
        ctx.lineWidth = isSel || isActiveInspector ? 2 : 1.3;
        ctx.stroke();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x + 1, y + 1, w - 2, h - 2, 4);
        ctx.clip();

        drawDawWaveform(ctx, x, y + 13, w, h - 14, ac.peaks_min, ac.peaks_max, ac.peaks_rms, cw);

        ctx.fillStyle = isSel ? '#f43f5e' : 'rgba(16, 185, 129, 0.85)';
        ctx.fillRect(x, y, w, 13);
        ctx.fillStyle = isSel ? '#ffffff' : '#042f2e';
        ctx.font = 'bold 10px Inter, sans-serif';
        const mixLbl = (ac.mixer_track ?? 0) === 0 ? 'M' : `In${ac.mixer_track}`;
        const pitchLbl = (ac.pitch_cents ?? 0) !== 0 ? ` ${ac.pitch_cents! > 0 ? '+' : ''}${Math.round(ac.pitch_cents!)}ct` : '';
        ctx.fillText(`🎵 ${ac.name} [${mixLbl}${pitchLbl}]`, x + 5, y + 10);
        ctx.restore();
      }

      if (activeGhost) {
        const gx = HEADER_W + activeGhost.startBeat * pxPerBeat - sx;
        const gw = Math.max(pxPerBeat * 4, 96);
        const gy = RULER_H + activeGhost.lane * laneHeight - sy + 3;
        const gh = laneHeight - 6;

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

      if (songMode) {
        const px = HEADER_W + (playheadRef.current % songAutoLen) * pxPerBeat - sx;
        if (px >= HEADER_W && px <= cw) {
          ctx.strokeStyle = '#22d3ee';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(px, RULER_H);
          ctx.lineTo(px, ch);
          ctx.stroke();
        }
      }
      ctx.restore();

      ctx.fillStyle = '#181d28';
      ctx.fillRect(HEADER_W, 0, cw - HEADER_W, RULER_H);
      ctx.strokeStyle = '#2b3346';
      ctx.beginPath();
      ctx.moveTo(0, RULER_H);
      ctx.lineTo(cw, RULER_H);
      ctx.stroke();

      ctx.fillStyle = '#94a3b8';
      ctx.font = 'bold 10px Inter, sans-serif';
      const firstBar = Math.floor(firstBeat / 4) * 4;
      for (let b = firstBar; b <= lastBeat; b += 4) {
        const bx = HEADER_W + b * pxPerBeat - sx;
        if (bx >= HEADER_W - 10 && bx <= cw) {
          ctx.fillText(`${b / 4 + 1}`, bx + 4, 15);
        }
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, RULER_H, HEADER_W, ch - RULER_H);
      ctx.clip();
      for (let lane = firstLane; lane <= lastLane; lane++) {
        const y = RULER_H + lane * laneHeight - sy;
        const isDropLane = activeGhost?.lane === lane;
        ctx.fillStyle = isDropLane ? '#163832' : '#1a202c';
        ctx.fillRect(0, y, HEADER_W, laneHeight - 1);
        ctx.fillStyle = isDropLane ? '#34d399' : '#94a3b8';
        ctx.font = '600 11px Inter, sans-serif';
        ctx.fillText(`Track ${lane + 1}`, 12, y + laneHeight / 2 + 4);
      }
      ctx.restore();

      ctx.fillStyle = '#202635';
      ctx.fillRect(0, 0, HEADER_W, RULER_H);
      ctx.fillStyle = '#64748b';
      ctx.font = 'bold 10px Inter, sans-serif';
      ctx.fillText('PLAYLIST', 12, 15);
      ctx.restore();

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [
    localClips,
    localAudioClips,
    selPatIds,
    selAudIds,
    selectedAudioClipId,
    patterns,
    songAutoLen,
    songMode,
    pxPerBeat,
    laneHeight,
    activeGhost,
  ]);

  const syncDataset = () => {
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

  const eraseClipAt = (lane: number, beat: number) => {
    const hitA = [...localAudioRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hitA) {
      setAudioBoth(localAudioRef.current.filter((c) => c.id !== hitA.id));
      if (selAudRef.current.has(hitA.id)) {
        const nextSa = new Set(selAudRef.current);
        nextSa.delete(hitA.id);
        setSelBoth(selPatRef.current, nextSa);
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
        setSelBoth(nextSp, selAudRef.current);
      }
      erasingRef.current.changed = true;
    }
  };

  const finishInteraction = () => {
    if (erasingRef.current.active) {
      const changed = erasingRef.current.changed;
      erasingRef.current = { active: false, changed: false };
      if (changed) {
        commitPlaylist(localClipsRef.current, localAudioRef.current);
      }
    }
    if (marqueeRef.current) {
      marqueeRef.current = null;
    }
    if (dragRef.current) {
      dragRef.current = null;
      commitPlaylist(localClipsRef.current, localAudioRef.current);
    }
  };

  const attachWindowMouseUp = () => {
    const onWinUp = () => {
      window.removeEventListener('mouseup', onWinUp);
      finishInteraction();
    };
    window.addEventListener('mouseup', onWinUp);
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
    if (x < HEADER_W || y < RULER_H) return;

    if (e.button === 2 || tool === 'erase') {
      erasingRef.current = { active: true, changed: false };
      eraseClipAt(lane, beat);
      attachWindowMouseUp();
      return;
    }

    if (e.button !== 0) return;

    const hitAudio = [...localAudioRef.current]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    const hitPat = hitAudio
      ? null
      : [...localClipsRef.current]
          .reverse()
          .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);

    if (e.ctrlKey || e.metaKey) {
      if (hitAudio) {
        const nextA = new Set(selAudRef.current);
        if (nextA.has(hitAudio.id)) nextA.delete(hitAudio.id);
        else nextA.add(hitAudio.id);
        setSelBoth(selPatRef.current, nextA);
        setSelectedAudioClipId(hitAudio.id);
        setSelectedAudioPath(hitAudio.file_path);
      } else if (hitPat) {
        const nextP = new Set(selPatRef.current);
        if (nextP.has(hitPat.id)) nextP.delete(hitPat.id);
        else nextP.add(hitPat.id);
        setSelBoth(nextP, selAudRef.current);
      } else {
        marqueeRef.current = { startX: x, startY: y, curX: x, curY: y };
        setSelBoth(new Set(), new Set());
        attachWindowMouseUp();
      }
      return;
    }

    if (hitAudio || hitPat) {
      let sp = selPatRef.current;
      let sa = selAudRef.current;

      if (hitAudio) {
        setSelectedAudioClipId(hitAudio.id);
        setSelectedAudioPath(hitAudio.file_path);
        setPaintKind('audio');
        if (!sa.has(hitAudio.id)) {
          sp = new Set();
          sa = new Set([hitAudio.id]);
          setSelBoth(sp, sa);
        }
      } else if (hitPat) {
        onSelectPattern(hitPat.pattern_id);
        setPaintKind('pattern');
        if (!sp.has(hitPat.id)) {
          sp = new Set([hitPat.id]);
          sa = new Set();
          setSelBoth(sp, sa);
        }
      }

      const anchor = hitAudio ?? hitPat!;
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

      dragRef.current = {
        kind: isResize ? 'resize' : 'move',
        anchorType: hitAudio ? 'audio' : 'pattern',
        anchorId: anchor.id,
        anchorStartBeat: anchor.start_beat,
        anchorLane: anchor.lane,
        anchorEndBeat: anchor.start_beat + anchor.duration_beats,
        beatOffset: beat - anchor.start_beat,
        patOrig,
        audOrig,
      };
      attachWindowMouseUp();
      return;
    }

    // Пустое место -> снимаем выделение и ставим выбранный Pattern или Audio Clip
    setSelBoth(new Set(), new Set());
    const startBeat = snapFloorVal(beat, e.altKey);

    if (paintKind === 'audio' && selectedAudioPath) {
      const preset = audioBank.find((a) => a.file_path === selectedAudioPath);
      onDropAudioFile(selectedAudioPath, lane, startBeat, {
        mixerTrack: preset?.mixer_track ?? 0,
        volume: preset?.volume ?? 0.85,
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
    commitPlaylist([...localClipsRef.current, newClip], localAudioRef.current);
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { lane, beat, x, y } = coordsFromClient(e.clientX, e.clientY);
    if (x < HEADER_W || y < RULER_H) return;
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

    if (erasingRef.current.active) {
      eraseClipAt(lane, beat);
      return;
    }

    if (marqueeRef.current) {
      marqueeRef.current.curX = x;
      marqueeRef.current.curY = y;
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
        const cy1 = RULER_H + c.lane * laneHeight - sy + 3;
        const cy2 = cy1 + (laneHeight - 6);
        if (cx2 >= minX && cx1 <= maxX && cy2 >= minY && cy1 <= maxY) nextP.add(c.id);
      }

      const nextA = new Set<number>();
      for (const a of localAudioRef.current) {
        const ax1 = HEADER_W + a.start_beat * pxPerBeat - sx;
        const ax2 = ax1 + Math.max(14, a.duration_beats * pxPerBeat);
        const ay1 = RULER_H + a.lane * laneHeight - sy + 3;
        const ay2 = ay1 + (laneHeight - 6);
        if (ax2 >= minX && ax1 <= maxX && ay2 >= minY && ay1 <= maxY) nextA.add(a.id);
      }
      setSelBoth(nextP, nextA);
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
      return;
    }

    // Resize
    const anchorOrig =
      drag.anchorType === 'audio'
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
    localAudioClips.find((a) => a.id === selectedAudioClipId) ??
    (selectedAudioPath ? localAudioClips.find((a) => a.file_path === selectedAudioPath) : undefined);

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
              volume: updated.volume ?? 0.85,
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
            volume: editedAudioClip.volume ?? 0.85,
            pitch_cents: editedAudioClip.pitch_cents ?? 0,
          }
        : a
    );
    commitPlaylist(localClips, nextAudio);
  };

  const totalSel = selPatIds.size + selAudIds.size;

  return (
    <div className="pl-root">
      <aside className="pl-picker">
        <div className="pl-picker-tabs">
          <button
            className={pickerTab === 'patterns' ? 'active' : ''}
            onClick={() => setPickerTab('patterns')}
          >
            Pat ({patterns.length})
          </button>
          <button
            className={pickerTab === 'audio' ? 'active' : ''}
            onClick={() => setPickerTab('audio')}
          >
            Audio ({audioBank.length})
          </button>
        </div>

        {pickerTab === 'patterns' ? (
          <>
            <div className="pl-picker-hdr">
              <span>Patterns</span>
              <button
                className="mini-action-btn"
                onClick={() => {
                  setPaintKind('pattern');
                  onCreatePattern(`Pattern ${patterns.length + 1}`);
                }}
              >
                +
              </button>
            </div>

            <div className="pl-pat-list">
              {patterns.map((pat) => (
                <div
                  key={pat.id}
                  className={`pl-pat-item ${
                    paintKind === 'pattern' && pat.id === activePatternId ? 'active' : ''
                  }`}
                  onClick={() => {
                    setPaintKind('pattern');
                    onSelectPattern(pat.id);
                  }}
                  onDoubleClick={() => onDoubleClickPattern(pat.id)}
                  title="Клик: рисовать паттерн · 2×клик: Pattern Matrix"
                >
                  <span className="pl-pat-bar" style={{ background: pat.color }} />
                  <span className="pl-pat-name">{pat.name}</span>
                  <span className="pl-pat-len">{getPatternAutoLengthBeats(pat) / 4}b</span>
                  <button
                    className="pat-icon-btn"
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
                      className="pat-icon-btn del"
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
              ))}
            </div>
          </>
        ) : (
          <div className="pl-pat-list">
            {audioBank.length === 0 ? (
              <div className="empty-hint">
                Перетащи звук из Media сюда или на Playlist — он появится здесь для быстрого рисования!
              </div>
            ) : (
              audioBank.map((item) => {
                const isActive = paintKind === 'audio' && selectedAudioPath === item.file_path;
                return (
                  <div
                    key={item.file_path}
                    className={`pl-pat-item ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      setPaintKind('audio');
                      setSelectedAudioPath(item.file_path);
                      const firstClip = localAudioClips.find((c) => c.file_path === item.file_path);
                      if (firstClip) setSelectedAudioClipId(firstClip.id);
                    }}
                    title="Клик: выбрать звук и рисовать кликами прямо на Playlist"
                  >
                    <span className="pl-pat-bar" style={{ background: '#10b981' }} />
                    <span className="pl-pat-name">🎵 {item.name}</span>
                  </div>
                );
              })
            )}
          </div>
        )}
      </aside>

      <div className="pl-main">
        <div className="pl-toolbar">
          <div className="pr-group">
            <div className="pr-seg">
              <button className={tool === 'draw' ? 'active' : ''} onClick={() => setTool('draw')}>
                ✏ Paint
              </button>
              <button className={tool === 'erase' ? 'active' : ''} onClick={() => setTool('erase')}>
                ⌫ Delete
              </button>
            </div>

            <button
              className={`pr-lock-btn ${snapEnabled ? 'active' : ''}`}
              onClick={() => setSnapEnabled((v) => !v)}
              title="Магнит к сетке (или держи Alt)"
            >
              🧲 {snapEnabled ? 'Snap' : 'Free'}
            </button>

            <select
              className="pr-select"
              value={snapBeats}
              onChange={(e) => setSnapBeats(Number(e.target.value))}
            >
              <option value={4}>1 Bar</option>
              <option value={2}>1/2 Bar</option>
              <option value={1}>1 Beat</option>
              <option value={0.25}>1/4 Beat</option>
            </select>

            <button
              className="pr-mini-btn"
              onClick={() => setLaneHeight((v) => Math.max(32, v - 8))}
              title="Высота дорожек меньше (Alt+колесо)"
            >
              ↕-
            </button>
            <button
              className="pr-mini-btn"
              onClick={() => setLaneHeight((v) => Math.min(130, v + 8))}
              title="Высота дорожек больше (Alt+колесо)"
            >
              ↕+
            </button>

            <span className={`paint-brush-pill ${paintKind}`}>
              {paintKind === 'audio' && selectedAudioPath
                ? `🖌 Audio: ${audioBank.find((a) => a.file_path === selectedAudioPath)?.name ?? 'Sample'}`
                : `🖌 ${patterns.find((p) => p.id === activePatternId)?.name ?? 'Pattern'}`}
            </span>

            {totalSel > 0 && <span className="pr-sel-badge">{totalSel} sel</span>}
          </div>

          <div className="pl-hint">
            СКМ: камера · Ctrl+ЛКМ: рамка · ПКМ: ластик · Ctrl+C/V/B/Z
          </div>
        </div>

        {editedAudioClip && (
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
              <span>Vol {Math.round((editedAudioClip.volume ?? 0.85) * 100)}%</span>
              <input
                type="range"
                min={0}
                max={1.5}
                step={0.01}
                value={editedAudioClip.volume ?? 0.85}
                onDoubleClick={() => patchEditedAudio({ volume: 0.85 })}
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
                title="-1 полутон (-100 центов)"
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
                title="Питч в центах (2×клик: сброс в 0)"
              />
              <button
                className="pr-mini-btn"
                onClick={() =>
                  patchEditedAudio({
                    pitch_cents: Math.min(2400, (editedAudioClip.pitch_cents ?? 0) + 100),
                  })
                }
                title="+1 полутон (+100 центов)"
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

            <button
              className="mini-action-btn"
              onClick={applyEditedToAllCopies}
              title="Применить канал, громкость и питч ко всем копиям этого сэмпла на таймлайне"
            >
              На все копии
            </button>
          </div>
        )}

        <div className="pl-minimap-wrap">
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
            title="Кликни или потяни, чтобы переместить камеру"
          />
        </div>

        <div className="pl-canvas-wrap" ref={wrapRef} onWheel={handleWheel}>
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
        </div>
      </div>
    </div>
  );
}