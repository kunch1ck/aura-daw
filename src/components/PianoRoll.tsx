import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  getPatternAutoLengthBeats,
  type AudioClipInfo,
  type ChannelInfo,
  type PatternData,
  type PianoNote,
  type PlaylistClip,
  type LoopRange,
} from '../types/audio';

interface PianoRollProps {
  isFocused: boolean;
  channels: ChannelInfo[];
  channel: ChannelInfo | undefined;
  pattern: PatternData | undefined;
  songMode: boolean;
  clips: PlaylistClip[];
  audioClips: AudioClipInfo[];
  loopRange: LoopRange;
  onCopyNotes: (notes: PianoNote[]) => void;
  onSetLoopRange: (loop: LoopRange) => void;
  onSeek: (beat: number) => void;
  onSelectChannel: (channelId: number) => void;
  onUpdateNotes: (patternId: number, channelId: number, notes: PianoNote[]) => void;
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK_SEMIS = new Set([1, 3, 6, 8, 10]);

const SCALES: Record<string, number[]> = {
  Off: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  Minor: [0, 2, 3, 5, 7, 8, 10],
  Major: [0, 2, 4, 5, 7, 9, 11],
  Pentatonic: [0, 3, 5, 7, 10],
};

const PC_KEYS: Record<string, number> = {
  z: 48, s: 49, x: 50, d: 51, c: 52, v: 53, g: 54, b: 55, h: 56, n: 57, j: 58, m: 59,
  q: 60, '2': 61, w: 62, '3': 63, e: 64, r: 65, '5': 66, t: 67, '6': 68, y: 69, '7': 70, u: 71, i: 72,
};

const MIN_KEY = 24;
const MAX_KEY = 95;
const PIANO_W = 58;
const RULER_H = 22;

function isNoteInScale(midi: number, root: number, scaleName: string): boolean {
  if (scaleName === 'Off') return true;
  const intervals = SCALES[scaleName] ?? SCALES.Off;
  return intervals.includes((((midi - root) % 12) + 12) % 12);
}

function snapToScale(midi: number, root: number, scaleName: string): number {
  if (isNoteInScale(midi, root, scaleName)) return midi;
  for (let d = 1; d <= 6; d++) {
    if (midi + d <= MAX_KEY && isNoteInScale(midi + d, root, scaleName)) return midi + d;
    if (midi - d >= MIN_KEY && isNoteInScale(midi - d, root, scaleName)) return midi - d;
  }
  return midi;
}

/* Векторные иконки тулбара 1-в-1 со скрином */
function IconDrawCursor() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M3 2l4.2 11.5 1.8-4.2 4.2-1.8L3 2z"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconEraserTool() {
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

function IconSnapGrid() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M5.5 2.5v11M10.5 2.5v11M2.5 5.5h11M2.5 10.5h11"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconGhostLayers() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <path
        d="M3 5h6M6 8.5h7M3 12h5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconLock() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
      <rect x="3.5" y="7" width="9" height="6.5" rx="1.4" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function PianoRoll({
  isFocused,
  channels,
  channel,
  pattern,
  songMode,
  clips,
  audioClips,
  onSelectChannel,
  onUpdateNotes,
  loopRange, 
  onSetLoopRange, 
  onSeek,
  onCopyNotes,
}: PianoRollProps) {
  const [tool, setTool] = useState<'draw' | 'erase'>('draw');
  const [snapEnabled, setSnapEnabled] = useState<boolean>(true);
  const [ghostNotes, setGhostNotes] = useState<boolean>(true);
  const [snapDiv, setSnapDiv] = useState<number>(0.25);
  const [scaleLock, setScaleLock] = useState<boolean>(false);
  const [scaleRoot, setScaleRoot] = useState<number>(0);
  const [scaleName, setScaleName] = useState<string>('Minor');
  const [pxPerBeat, setPxPerBeat] = useState<number>(74);
  const [keyHeight, setKeyHeight] = useState<number>(16);
  const [localNotes, setLocalNotes] = useState<PianoNote[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());


  const gridCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const playheadCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const velPlayheadRef = useRef<HTMLCanvasElement | null>(null);
  const velCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const gridWrapRef = useRef<HTMLDivElement | null>(null);

  const scrollRef = useRef({ x: 0, y: (MAX_KEY - 68) * 16 });
  const playheadBeatsRef = useRef<number>(0);
  const isPlayingRef = useRef<boolean>(false);
  const dirtyRef = useRef<boolean>(true);
  const lastSizeRef = useRef({ w: 0, h: 0, dpr: 1 });
  const lastPlayheadDrawnRef = useRef<number>(-1);

  const lastDurationRef = useRef<number>(0.5);
  const auditionKeyRef = useRef<number | null>(null);
  const nextNoteIdRef = useRef<number>(5000);
  const heldPcKeysRef = useRef<Set<number>>(new Set());
  const velDraggingRef = useRef<boolean>(false);

  const localNotesRef = useRef<PianoNote[]>([]);
  const committedNotesRef = useRef<PianoNote[]>([]);
  const selectedIdsRef = useRef<Set<number>>(new Set());

  const rulerScrubRef = useRef<boolean>(false);
  const loopDragRef = useRef<{ anchorBeat: number; curBeat: number; moved: boolean } | null>(null);

  const marqueeRef = useRef<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);

  const activeClipOffset = (() => {
    if (!songMode || !pattern) return 0;
    const matchClips = clips.filter((c) => c.pattern_id === pattern.id);
    if (matchClips.length === 0) return 0;
    const cur = playheadBeatsRef.current;
    const inside = matchClips.find(
      (c) => cur >= c.start_beat && cur < c.start_beat + c.duration_beats
    );
    return (inside ?? matchClips[0]).start_beat;
  })();

  const erasingRef = useRef<{ active: boolean; changed: boolean }>({
    active: false,
    changed: false,
  });

  const dragRef = useRef<{
    kind: 'move' | 'resize' | 'draw';
    anchorId: number;
    anchorStartBeat: number;
    anchorKey: number;
    anchorEndBeat: number;
    grabBeatOffset: number;
    startMouseX: number;
    moved: boolean;
    originals: Map<number, { start_beat: number; duration: number; key: number }>;
  } | null>(null);

  const panRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const updateLocalNotes = (notes: PianoNote[]) => {
    localNotesRef.current = notes;
    dirtyRef.current = true;
    setLocalNotes(notes);
  };

  const updateSelectedIds = (next: Set<number>) => {
    selectedIdsRef.current = next;
    dirtyRef.current = true;
    setSelectedIds(next);
  };

  useEffect(() => {
    if (!channel || !pattern) return;
    const notes = pattern.channel_notes[channel.id] ?? [];
    committedNotesRef.current = notes;
    updateLocalNotes(notes);
    updateSelectedIds(new Set());
    const maxId = notes.reduce((m, n) => Math.max(m, n.id), 5000);
    nextNoteIdRef.current = maxId + 1;
  }, [channel?.id, pattern?.id, pattern?.channel_notes]);


  const commitNotes = (notes: PianoNote[]) => {
    if (!channel || !pattern) return;
    committedNotesRef.current = notes;
    updateLocalNotes(notes);
    onUpdateNotes(pattern.id, channel.id, notes);
  };

  const autoLenBeats = getPatternAutoLengthBeats(pattern);

  const songAutoLen = Math.max(
    4,
    ...clips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4),
    ...audioClips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4)
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!channel || !pattern || !isFocused) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      if (e.ctrlKey || e.metaKey) {
        if (e.code === 'KeyA') {
          e.preventDefault();
          updateSelectedIds(new Set(localNotesRef.current.map((n) => n.id)));
          return;
        }
        if (e.code === 'KeyC') {
          e.preventDefault();
          const sel = selectedIdsRef.current;
          const src =
            sel.size > 0
              ? localNotesRef.current.filter((n) => sel.has(n.id))
              : localNotesRef.current;
          onCopyNotes(src);
          return;
        }
        if (e.code === 'KeyB') {
          e.preventDefault();
          const sel = selectedIdsRef.current;
          const hasSel = sel.size > 0;
          const src = hasSel
            ? localNotesRef.current.filter((n) => sel.has(n.id))
            : localNotesRef.current;
          if (src.length === 0) return;

          const minStart = Math.min(...src.map((n) => n.start_beat));
          const maxEnd = Math.max(...src.map((n) => n.start_beat + n.duration));
          const shift = hasSel
            ? maxEnd - minStart < 1
              ? maxEnd - minStart
              : Math.ceil(maxEnd - minStart - 1e-5)
            : autoLenBeats;

          const newIds = new Set<number>();
          const dupes = src.map((n) => {
            const id = nextNoteIdRef.current++;
            newIds.add(id);
            return { ...n, id, start_beat: n.start_beat + shift };
          });
          updateSelectedIds(newIds);
          commitNotes([...localNotesRef.current, ...dupes]);
          return;
        }
        return;
      }

      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedIdsRef.current.size > 0) {
          e.preventDefault();
          const sel = selectedIdsRef.current;
          updateSelectedIds(new Set());
          commitNotes(localNotesRef.current.filter((n) => !sel.has(n.id)));
        }
        return;
      }

      if (e.key === 'Escape') {
        updateSelectedIds(new Set());
        return;
      }

      if (e.repeat) return;
      const note = PC_KEYS[e.key.toLowerCase()];
      if (note !== undefined && !heldPcKeysRef.current.has(note)) {
        heldPcKeysRef.current.add(note);
        void invoke('send_note', { channelId: channel.id, key: note, velocity: 0.85, isOn: true });
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!channel) return;
      const note = PC_KEYS[e.key.toLowerCase()];
      if (note !== undefined && heldPcKeysRef.current.has(note)) {
        heldPcKeysRef.current.delete(note);
        void invoke('send_note', { channelId: channel.id, key: note, velocity: 0.0, isOn: false });
      }
         };

         window.addEventListener('keydown', onKeyDown);
         return () => {
           window.removeEventListener('keydown', onKeyDown);
         };
  }, [isFocused, channel?.id, pattern?.id, autoLenBeats]);

  useEffect(() => {
    let raf = 0;
    let lastDraw = { beat: -1, sx: -1, w: 0, h: 0, songMode: true };

    const drawPlayhead = () => {
      const pCanvas = playheadCanvasRef.current;
      const vpCanvas = velPlayheadRef.current;
      const wrap = gridWrapRef.current;
      if (!pCanvas || !vpCanvas || !wrap) {
        raf = requestAnimationFrame(drawPlayhead);
        return;
      }

      const dpr = window.devicePixelRatio || 1;
      const cw = Math.max(300, wrap.clientWidth);
      const ch = Math.max(150, wrap.clientHeight);
      const vh = 66;
      const sx = scrollRef.current.x;
      const curBeat = playheadBeatsRef.current;

      const changed =
        isPlayingRef.current ||
        curBeat !== lastDraw.beat ||
        sx !== lastDraw.sx ||
        cw !== lastDraw.w ||
        ch !== lastDraw.h ||
        songMode !== lastDraw.songMode;

      if (!changed) {
        raf = requestAnimationFrame(drawPlayhead);
        return;
      }
      lastDraw = { beat: curBeat, sx, w: cw, h: ch, songMode };

      if (pCanvas.width !== Math.floor(cw * dpr) || pCanvas.height !== Math.floor(ch * dpr)) {
        pCanvas.width = Math.floor(cw * dpr);
        pCanvas.height = Math.floor(ch * dpr);
        pCanvas.style.width = `${cw}px`;
        pCanvas.style.height = `${ch}px`;
      }
      if (vpCanvas.width !== Math.floor(cw * dpr) || vpCanvas.height !== Math.floor(vh * dpr)) {
        vpCanvas.width = Math.floor(cw * dpr);
        vpCanvas.height = Math.floor(vh * dpr);
        vpCanvas.style.width = `${cw}px`;
        vpCanvas.style.height = `${vh}px`;
      }

      const activeBeats: number[] = [];
      if (pattern && (isPlayingRef.current || curBeat > 0)) {
        if (!songMode) {
          activeBeats.push(((curBeat % autoLenBeats) + autoLenBeats) % autoLenBeats);
        } else {
          const songBeat = ((curBeat % songAutoLen) + songAutoLen) % songAutoLen;
          for (const c of clips) {
            if (
              c.pattern_id === pattern.id &&
              songBeat >= c.start_beat &&
              songBeat < c.start_beat + c.duration_beats
            ) {
              activeBeats.push((songBeat - c.start_beat) % autoLenBeats);
            }
          }
        }
      }

      const pctx = pCanvas.getContext('2d');
      if (pctx) {
        pctx.save();
        pctx.scale(dpr, dpr);
        pctx.clearRect(0, 0, cw, ch);
        for (const localBeat of activeBeats) {
          const px = PIANO_W + localBeat * pxPerBeat - sx;
          if (px >= PIANO_W && px <= cw) {
            pctx.strokeStyle = 'rgba(226, 232, 240, 0.8)';
            pctx.lineWidth = 1.5;
            pctx.beginPath();
            pctx.moveTo(px, RULER_H);
            pctx.lineTo(px, ch);
            pctx.stroke();
          }
        }
        pctx.restore();
      }

      const vctx = vpCanvas.getContext('2d');
      if (vctx) {
        vctx.save();
        vctx.scale(dpr, dpr);
        vctx.clearRect(0, 0, cw, vh);
        for (const localBeat of activeBeats) {
          const px = PIANO_W + localBeat * pxPerBeat - sx;
          if (px >= PIANO_W && px <= cw) {
            vctx.strokeStyle = 'rgba(226, 232, 240, 0.8)';
            vctx.lineWidth = 1.5;
            vctx.beginPath();
            vctx.moveTo(px, 0);
            vctx.lineTo(px, vh);
            vctx.stroke();
          }
        }
        vctx.restore();
      }

      raf = requestAnimationFrame(drawPlayhead);
    };

    raf = requestAnimationFrame(drawPlayhead);
    return () => cancelAnimationFrame(raf);
  }, [autoLenBeats, songAutoLen, songMode, clips, pattern, pxPerBeat]);

  useEffect(() => {
    return subscribeTelemetry((t) => {
      playheadBeatsRef.current = t.playheadBeats;
      isPlayingRef.current = t.isPlaying;
    });
  }, []);

  const audition = (key: number | null) => {
    if (!channel) return;
    if (auditionKeyRef.current !== null && auditionKeyRef.current !== key) {
      void invoke('send_note', {
        channelId: channel.id,
        key: auditionKeyRef.current,
        velocity: 0.0,
        isOn: false,
      });
    }
    if (key !== null && auditionKeyRef.current !== key) {
      void invoke('send_note', { channelId: channel.id, key, velocity: 0.82, isOn: true });
    }
    if (auditionKeyRef.current !== key) {
      dirtyRef.current = true;
    }
    auditionKeyRef.current = key;
  };

  useEffect(() => {
    dirtyRef.current = true;
    let raf = 0;

    const draw = () => {
      const gridCanvas = gridCanvasRef.current;
      const velCanvas = velCanvasRef.current;
      const wrap = gridWrapRef.current;
      if (!gridCanvas || !velCanvas || !wrap) {
        raf = requestAnimationFrame(draw);
        return;
      }

      const dpr = window.devicePixelRatio || 1;
      const cw = Math.max(300, wrap.clientWidth);
      const ch = Math.max(150, wrap.clientHeight);
      const vh = 66;

      const sizeChanged =
        cw !== lastSizeRef.current.w ||
        ch !== lastSizeRef.current.h ||
        dpr !== lastSizeRef.current.dpr;
      const interacting =
        velDraggingRef.current ||
        dragRef.current !== null ||
        marqueeRef.current !== null ||
        erasingRef.current.active ||
        panRef.current !== null ||
        auditionKeyRef.current !== null ||
        rulerScrubRef.current ||
        loopDragRef.current !== null;

      if (!dirtyRef.current && !sizeChanged && !interacting) {
        raf = requestAnimationFrame(draw);
        return;
      }
      dirtyRef.current = false;
      lastSizeRef.current = { w: cw, h: ch, dpr };
      lastPlayheadDrawnRef.current = playheadBeatsRef.current;

      if (gridCanvas.width !== Math.floor(cw * dpr) || gridCanvas.height !== Math.floor(ch * dpr)) {
        gridCanvas.width = Math.floor(cw * dpr);
        gridCanvas.height = Math.floor(ch * dpr);
        gridCanvas.style.width = `${cw}px`;
        gridCanvas.style.height = `${ch}px`;
      }
      if (velCanvas.width !== Math.floor(cw * dpr) || velCanvas.height !== Math.floor(vh * dpr)) {
        velCanvas.width = Math.floor(cw * dpr);
        velCanvas.height = Math.floor(vh * dpr);
        velCanvas.style.width = `${cw}px`;
        velCanvas.style.height = `${vh}px`;
      }

      const ctx = gridCanvas.getContext('2d');
      const vctx = velCanvas.getContext('2d');
      if (!ctx || !vctx) {
        raf = requestAnimationFrame(draw);
        return;
      }

      const sx = scrollRef.current.x;
      const sy = scrollRef.current.y;
      const litUntilBeat = Math.max(16, autoLenBeats);

      const activeBeats: number[] = [];
      if (pattern && (isPlayingRef.current || playheadBeatsRef.current > 0)) {
        if (!songMode) {
          activeBeats.push(
            ((playheadBeatsRef.current % autoLenBeats) + autoLenBeats) % autoLenBeats
          );
        } else {
          const songBeat = ((playheadBeatsRef.current % songAutoLen) + songAutoLen) % songAutoLen;
          for (const c of clips) {
            if (
              c.pattern_id === pattern.id &&
              songBeat >= c.start_beat &&
              songBeat < c.start_beat + c.duration_beats
            ) {
              activeBeats.push((songBeat - c.start_beat) % autoLenBeats);
            }
          }
        }
      }

      // === ОСНОВНАЯ СЕТКА PIANO ROLL ===
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = '#141820';
      ctx.fillRect(0, 0, cw, ch);

      ctx.save();
      ctx.beginPath();
      ctx.rect(PIANO_W, RULER_H, cw - PIANO_W, ch - RULER_H);
      ctx.clip();

      const litXEnd = Math.min(cw, PIANO_W + litUntilBeat * pxPerBeat - sx);

      for (let midi = MIN_KEY; midi <= MAX_KEY; midi++) {
        const rowY = RULER_H + (MAX_KEY - midi) * keyHeight - sy;
        if (rowY + keyHeight < RULER_H || rowY > ch) continue;

        const semi = midi % 12;
        const isBlack = BLACK_SEMIS.has(semi);
        const inScale = !scaleLock || isNoteInScale(midi, scaleRoot, scaleName);

        if (litXEnd > PIANO_W) {
          ctx.fillStyle = !inScale ? '#11141a' : isBlack ? '#171b23' : '#1e232d';
          ctx.fillRect(PIANO_W, rowY, litXEnd - PIANO_W, keyHeight);
        }
        if (litXEnd < cw) {
          const dimStart = Math.max(PIANO_W, litXEnd);
          ctx.fillStyle = isBlack ? '#11141a' : '#151921';
          ctx.fillRect(dimStart, rowY, cw - dimStart, keyHeight);
        }

        ctx.strokeStyle =
          semi === 0 ? 'rgba(255, 255, 255, 0.085)' : 'rgba(255, 255, 255, 0.032)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(PIANO_W, rowY + keyHeight);
        ctx.lineTo(cw, rowY + keyHeight);
        ctx.stroke();
      }

      const startBeat = Math.max(0, Math.floor(sx / pxPerBeat));
      const endBeat = Math.ceil((sx + cw - PIANO_W) / pxPerBeat);
      const stepPerBeat = Math.max(1, Math.round(1 / snapDiv));

      for (let b = startBeat; b <= endBeat; b++) {
        const bx = PIANO_W + b * pxPerBeat - sx;
        const isBar = b % 4 === 0;
        const dimmed = b >= litUntilBeat;
        ctx.strokeStyle = isBar
          ? dimmed
            ? 'rgba(255,255,255,0.08)'
            : 'rgba(255,255,255,0.18)'
          : dimmed
            ? 'rgba(255,255,255,0.025)'
            : 'rgba(255,255,255,0.065)';
        ctx.lineWidth = isBar ? 1.2 : 1;
        ctx.beginPath();
        ctx.moveTo(bx, RULER_H);
        ctx.lineTo(bx, ch);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(255,255,255,0.028)';
        ctx.lineWidth = 1;
        for (let sub = 1; sub < stepPerBeat; sub++) {
          const subX = bx + (sub / stepPerBeat) * pxPerBeat;
          ctx.beginPath();
          ctx.moveTo(subX, RULER_H);
          ctx.lineTo(subX, ch);
          ctx.stroke();
        }
      }

      const autoEndX = PIANO_W + autoLenBeats * pxPerBeat - sx;
      if (autoEndX >= PIANO_W && autoEndX <= cw) {
        ctx.strokeStyle = 'rgba(249, 115, 22, 0.45)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(autoEndX, RULER_H);
        ctx.lineTo(autoEndX, ch);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Теневые ноты (Ghost Notes)
      if (ghostNotes && pattern && channel) {
        for (const otherCh of channels) {
          if (otherCh.id === channel.id) continue;
          const otherNotes = pattern.channel_notes[otherCh.id];
          if (!otherNotes || otherNotes.length === 0) continue;

          for (const gn of otherNotes) {
            const gx = PIANO_W + gn.start_beat * pxPerBeat - sx;
            const gw = Math.max(5, gn.duration * pxPerBeat);
            const gy = RULER_H + (MAX_KEY - gn.key) * keyHeight - sy + 1;
            const gh = Math.max(3, keyHeight - 2);
            if (gx + gw < PIANO_W || gx > cw || gy + gh < RULER_H || gy > ch) continue;

            ctx.fillStyle = 'rgba(148, 163, 184, 0.14)';
            ctx.beginPath();
            ctx.roundRect(gx, gy, gw, gh, 2);
            ctx.fill();
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.2)';
            ctx.lineWidth = 0.8;
            ctx.stroke();
          }
        }
      }

      // Основные ноты (стильные стальные капсулы 1-в-1 со скрином)
      for (const n of localNotes) {
        const nx = PIANO_W + n.start_beat * pxPerBeat - sx;
        const nw = Math.max(6, n.duration * pxPerBeat);
        const ny = RULER_H + (MAX_KEY - n.key) * keyHeight - sy + 1;
        const nh = Math.max(4, keyHeight - 2);
        if (nx + nw < PIANO_W || nx > cw || ny + nh < RULER_H || ny > ch) continue;

        const isSel = selectedIds.has(n.id);
        const lum = Math.round(72 + n.velocity * 38);
        ctx.fillStyle = isSel ? '#ea580c' : `rgb(${lum - 8}, ${lum}, ${lum + 14})`;
        ctx.beginPath();
        ctx.roundRect(nx, ny, nw, nh, 2.5);
        ctx.fill();

        // Верхний лёгкий блик + тёмная рамка
        ctx.fillStyle = isSel ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.12)';
        ctx.fillRect(nx + 1, ny + 1, Math.max(0, nw - 2), 1.5);

        ctx.strokeStyle = isSel ? '#fed7aa' : '#0f1218';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.roundRect(nx + 0.5, ny + 0.5, nw - 1, nh - 1, 2.5);
        ctx.stroke();

        if (nw > 26 && keyHeight >= 13) {
          ctx.fillStyle = isSel ? '#ffffff' : '#d1d5db';
          ctx.font = '600 9px Inter, sans-serif';
          ctx.fillText(
            `${NOTE_NAMES[n.key % 12]}${Math.floor(n.key / 12) - 1}`,
            nx + 4,
            ny + nh - 3
          );
        }
      }

      const mq = marqueeRef.current;
      if (mq) {
        const mx = Math.min(mq.startX, mq.curX);
        const my = Math.min(mq.startY, mq.curY);
        const mw = Math.abs(mq.curX - mq.startX);
        const mh = Math.abs(mq.curY - mq.startY);
        ctx.fillStyle = 'rgba(249, 115, 22, 0.14)';
        ctx.fillRect(mx, my, mw, mh);
        ctx.strokeStyle = '#f97316';
        ctx.lineWidth = 1.3;
        ctx.strokeRect(mx, my, mw, mh);
      }

      // === ВЕРХНЯЯ ЛИНЕЙКА С РИСКАМИ (1, 2, 3...) ===
      ctx.fillStyle = '#171a21';
      ctx.fillRect(PIANO_W, 0, cw - PIANO_W, RULER_H);
      ctx.strokeStyle = '#292f3b';
      ctx.beginPath();
      ctx.moveTo(0, RULER_H);
      ctx.lineTo(cw, RULER_H);
      ctx.stroke();

      for (let b = startBeat; b <= endBeat; b++) {
        const bx = PIANO_W + b * pxPerBeat - sx;
        if (bx < PIANO_W || bx > cw) continue;
        const isBar = b % 4 === 0;
        ctx.strokeStyle = isBar ? '#6b7280' : '#3a414f';
        ctx.beginPath();
        ctx.moveTo(bx, isBar ? 10 : 15);
        ctx.lineTo(bx, RULER_H);
        ctx.stroke();

        if (isBar) {
          ctx.fillStyle = b >= litUntilBeat ? '#4b5563' : '#9ca3af';
          ctx.font = '600 10px Inter, sans-serif';
          ctx.fillText(`${b / 4 + 1}`, bx + 4, 12);
        }
      }

      const liveLoop = loopDragRef.current
        ? {
            enabled: true,
            startBeat: Math.min(loopDragRef.current.anchorBeat, loopDragRef.current.curBeat),
            endBeat: Math.max(loopDragRef.current.anchorBeat, loopDragRef.current.curBeat),
          }
        : loopRange.enabled
          ? {
              enabled: true,
              startBeat: loopRange.startBeat - activeClipOffset,
              endBeat: loopRange.endBeat - activeClipOffset,
            }
          : null;

      if (liveLoop && liveLoop.endBeat > liveLoop.startBeat) {
        const lx1 = Math.max(PIANO_W, PIANO_W + liveLoop.startBeat * pxPerBeat - sx);
        const lx2 = Math.min(cw, PIANO_W + liveLoop.endBeat * pxPerBeat - sx);
        if (lx2 > lx1) {
          ctx.fillStyle = 'rgba(239, 68, 68, 0.34)';
          ctx.fillRect(lx1, 0, lx2 - lx1, RULER_H);
          ctx.fillStyle = '#f87171';
          ctx.fillRect(lx1, 0, lx2 - lx1, 3);
        }
      }


      // === НАСТОЯЩАЯ 3D-КЛАВИАТУРА ПИАНИНО СЛЕВА ===
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, RULER_H, PIANO_W, ch - RULER_H);
      ctx.clip();

      const minOct = Math.floor(MIN_KEY / 12);
      const maxOct = Math.floor(MAX_KEY / 12);

      // 1) Белые клавиши (C..E делят 5 строк на 3 части, F..B делят 7 строк на 4 части)
      for (let oct = minOct; oct <= maxOct; oct++) {
        const base = oct * 12;

        // C, D, E (5 semitones)
        const cBot = RULER_H + (MAX_KEY - base + 1) * keyHeight - sy;
        const eTop = cBot - 5 * keyHeight;
        const h3 = (5 * keyHeight) / 3;
        const cdeSemis = [0, 2, 4];
        for (let k = 0; k < 3; k++) {
          const midi = base + cdeSemis[k];
          const ky = cBot - (k + 1) * h3;
          if (ky + h3 < RULER_H || ky > ch) continue;
          const isAud = auditionKeyRef.current === midi;
          const wGrad = ctx.createLinearGradient(0, ky, PIANO_W, ky);
          wGrad.addColorStop(0, isAud ? '#fb923c' : '#cbd2dc');
          wGrad.addColorStop(1, isAud ? '#f97316' : '#e6ebf2');
          ctx.fillStyle = wGrad;
          ctx.fillRect(0, ky, PIANO_W - 1, h3 - 0.5);
          ctx.fillStyle = '#252a34';
          ctx.fillRect(0, ky + h3 - 1, PIANO_W - 1, 1);

          if (k === 0) {
            ctx.fillStyle = isAud ? '#ffffff' : '#4b5563';
            ctx.font = '700 9px Inter, sans-serif';
            ctx.fillText(`C${oct - 1}`, PIANO_W - 17, ky + h3 - 3);
          }
        }
        void eTop;

        // F, G, A, B (7 semitones)
        const fBot = RULER_H + (MAX_KEY - (base + 5) + 1) * keyHeight - sy;
        const h4 = (7 * keyHeight) / 4;
        const fgabSemis = [5, 7, 9, 11];
        for (let k = 0; k < 4; k++) {
          const midi = base + fgabSemis[k];
          const ky = fBot - (k + 1) * h4;
          if (ky + h4 < RULER_H || ky > ch) continue;
          const isAud = auditionKeyRef.current === midi;
          const wGrad = ctx.createLinearGradient(0, ky, PIANO_W, ky);
          wGrad.addColorStop(0, isAud ? '#fb923c' : '#cbd2dc');
          wGrad.addColorStop(1, isAud ? '#f97316' : '#e6ebf2');
          ctx.fillStyle = wGrad;
          ctx.fillRect(0, ky, PIANO_W - 1, h4 - 0.5);
          ctx.fillStyle = '#252a34';
          ctx.fillRect(0, ky + h4 - 1, PIANO_W - 1, 1);
        }
      }

      // 2) Чёрные клавиши поверх слева (62% ширины)
      const blackW = Math.round(PIANO_W * 0.62);
      for (let midi = MIN_KEY; midi <= MAX_KEY; midi++) {
        if (!BLACK_SEMIS.has(midi % 12)) continue;
        const rowY = RULER_H + (MAX_KEY - midi) * keyHeight - sy;
        if (rowY + keyHeight < RULER_H || rowY > ch) continue;
        const isAud = auditionKeyRef.current === midi;

        ctx.fillStyle = isAud ? '#ea580c' : '#141820';
        ctx.beginPath();
        ctx.roundRect(0, rowY + 1, blackW, Math.max(4, keyHeight - 2), [0, 2, 2, 0]);
        ctx.fill();

        ctx.fillStyle = isAud ? 'rgba(255,255,255,0.3)' : 'rgba(255,255,255,0.12)';
        ctx.fillRect(1, rowY + 2, blackW - 3, 1.5);
      }

      // Правая граница клавиатуры
      ctx.fillStyle = '#0f1218';
      ctx.fillRect(PIANO_W - 2, RULER_H, 2, ch - RULER_H);
      ctx.restore();

      ctx.fillStyle = '#181c24';
      ctx.fillRect(0, 0, PIANO_W, RULER_H);
      ctx.strokeStyle = '#292f3b';
      ctx.beginPath();
      ctx.moveTo(PIANO_W, 0);
      ctx.lineTo(PIANO_W, RULER_H);
      ctx.stroke();
      ctx.restore();

      // === ПАНЕЛЬ VELOCITY СНИЗУ (1-в-1 со скрином: Vel / 0, ступенчатая линия + полые кружки) ===
      vctx.save();
      vctx.scale(dpr, dpr);
      vctx.fillStyle = '#161a22';
      vctx.fillRect(0, 0, cw, vh);

      vctx.fillStyle = '#181c24';
      vctx.fillRect(0, 0, PIANO_W, vh);
      vctx.strokeStyle = '#262b36';
      vctx.beginPath();
      vctx.moveTo(PIANO_W, 0);
      vctx.lineTo(PIANO_W, vh);
      vctx.moveTo(0, 0.5);
      vctx.lineTo(cw, 0.5);
      vctx.stroke();

      vctx.fillStyle = '#8b94a3';
      vctx.font = '600 10px Inter, sans-serif';
      vctx.fillText('Vel', PIANO_W - 24, 15);
      vctx.fillText('0', PIANO_W - 16, vh - 6);

      vctx.save();
      vctx.beginPath();
      vctx.rect(PIANO_W, 0, cw - PIANO_W, vh);
      vctx.clip();

      const baseLineY = vh - 5;
      const topPad = 10;
      const availH = Math.max(10, baseLineY - topPad);

      // Тактовые линии на панели Velocity
      for (let b = startBeat; b <= endBeat; b++) {
        const bx = PIANO_W + b * pxPerBeat - sx;
        const isBar = b % 4 === 0;
        vctx.strokeStyle = isBar ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.04)';
        vctx.lineWidth = 1;
        vctx.beginPath();
        vctx.moveTo(bx, 0);
        vctx.lineTo(bx, vh);
        vctx.stroke();
      }

      const sorted = [...localNotes].sort((a, b) => a.start_beat - b.start_beat);

      // Ступенчатая соединительная линия между нотами
      if (sorted.length > 0) {
        vctx.strokeStyle = 'rgba(156, 163, 175, 0.55)';
        vctx.lineWidth = 1.4;
        vctx.beginPath();
        for (let i = 0; i < sorted.length; i++) {
          const n = sorted[i];
          const nx = PIANO_W + n.start_beat * pxPerBeat - sx;
          const nw = Math.max(6, n.duration * pxPerBeat);
          const ny = baseLineY - n.velocity * availH;
          if (i === 0) {
            vctx.moveTo(nx, ny);
          } else {
            const prev = sorted[i - 1];
            const prevY = baseLineY - prev.velocity * availH;
            vctx.lineTo(nx, prevY);
            vctx.lineTo(nx, ny);
          }
          if (i === sorted.length - 1) {
            vctx.lineTo(nx + nw, ny);
          }
        }
        vctx.stroke();
      }

      // Вертикальные стебли + полые кружки
      for (const n of sorted) {
        const nx = PIANO_W + n.start_beat * pxPerBeat - sx;
        if (nx < PIANO_W - 8 || nx > cw + 8) continue;
        const ny = baseLineY - n.velocity * availH;
        const isSel = selectedIds.has(n.id);

        vctx.strokeStyle = isSel ? '#f97316' : '#9ca3af';
        vctx.lineWidth = 1.5;
        vctx.beginPath();
        vctx.moveTo(nx, baseLineY);
        vctx.lineTo(nx, ny + 3.2);
        vctx.stroke();

        vctx.fillStyle = '#161a22';
        vctx.strokeStyle = isSel ? '#fb923c' : '#d1d5db';
        vctx.lineWidth = 1.5;
        vctx.beginPath();
        vctx.arc(nx, ny, 3.2, 0, Math.PI * 2);
        vctx.fill();
        vctx.stroke();
      }

      vctx.restore();
      vctx.restore();

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [
    localNotes,
    selectedIds,
    autoLenBeats,
    songAutoLen,
    songMode,
    clips,
    pattern,
    channels,
    channel?.id,
    channel?.color,
    ghostNotes,
    pxPerBeat,
    keyHeight,
    snapDiv,
    scaleLock,
    scaleRoot,
    scaleName,
    loopRange,
    activeClipOffset,
  ]);

  const coordsFromClient = (clientX: number, clientY: number) => {
    const canvas = gridCanvasRef.current;
    if (!canvas) return { x: 0, y: 0, beat: 0, key: 60 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width / Math.max(1, canvas.clientWidth);
    const scaleY = rect.height / Math.max(1, canvas.clientHeight);
    const x = (clientX - rect.left) / scaleX;
    const y = (clientY - rect.top) / scaleY;
    const beat = Math.max(0, (x - PIANO_W + scrollRef.current.x) / pxPerBeat);
    const rawKey = MAX_KEY - Math.floor((y - RULER_H + scrollRef.current.y) / keyHeight);
    const key = Math.min(MAX_KEY, Math.max(MIN_KEY, rawKey));
    return { x, y, beat, key };
  };

  const snapBeatVal = (b: number, altKey: boolean) => {
    if (snapEnabled && !altKey) {
      return Math.max(0, Math.round(b / snapDiv) * snapDiv);
    }
    return Math.max(0, Math.round(b * 100) / 100);
  };

  const snapFloorBeat = (b: number, altKey: boolean) => {
    if (snapEnabled && !altKey) {
      return Math.max(0, Math.floor(b / snapDiv) * snapDiv);
    }
    return Math.max(0, Math.round(b * 100) / 100);
  };

  const snapDurVal = (d: number, altKey: boolean) => {
    if (snapEnabled && !altKey) {
      return Math.max(snapDiv, Math.round(d / snapDiv) * snapDiv);
    }
    return Math.max(0.02, Math.round(d * 100) / 100);
  };

  const eraseNoteAt = (beat: number, key: number) => {
    const hit = [...localNotesRef.current]
      .reverse()
      .find((n) => n.key === key && beat >= n.start_beat && beat < n.start_beat + n.duration);
    if (!hit) return;
    const next = localNotesRef.current.filter((n) => n.id !== hit.id);
    updateLocalNotes(next);
    if (selectedIdsRef.current.has(hit.id)) {
      const nextSel = new Set(selectedIdsRef.current);
      nextSel.delete(hit.id);
      updateSelectedIds(nextSel);
    }
    erasingRef.current.changed = true;
  };

  const finishInteraction = () => {
    audition(null);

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
        if (e - s < snapDiv) e = s + 1;
        onSetLoopRange({
          enabled: true,
          startBeat: activeClipOffset + s,
          endBeat: activeClipOffset + e,
        });
        onSeek(activeClipOffset + s);
      }
    }

    if (erasingRef.current.active) {
      const changed = erasingRef.current.changed;
      erasingRef.current = { active: false, changed: false };
      if (changed) {
        commitNotes(localNotesRef.current);
      }
    }

    if (marqueeRef.current) {
      marqueeRef.current = null;
      dirtyRef.current = true;
    }

    if (dragRef.current) {
      dragRef.current = null;
      commitNotes(localNotesRef.current);
    }
  };

  const finishInteractionRef = useRef(finishInteraction);
  finishInteractionRef.current = finishInteraction;

  const attachWindowMouseUp = () => {
    const onWinUp = () => {
      window.removeEventListener('mouseup', onWinUp);
      finishInteractionRef.current();
    };
    window.addEventListener('mouseup', onWinUp);
  };

  const handleGridMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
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
        const maxScrollY = Math.max(0, (MAX_KEY - MIN_KEY + 1) * keyHeight - 150);
        scrollRef.current.x = Math.max(0, p.origX - (ev.clientX - p.startX));
        scrollRef.current.y = Math.min(maxScrollY, Math.max(0, p.origY - (ev.clientY - p.startY)));
        dirtyRef.current = true;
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

    if (!channel || !pattern) return;
    const { x, y, beat, key } = coordsFromClient(e.clientX, e.clientY);

    if (x < PIANO_W && y > RULER_H) {
      audition(key);
      attachWindowMouseUp();
      return;
    }
    if (x >= PIANO_W && y <= RULER_H) {
      if (e.button === 2) {
        if (loopRange.enabled) onSetLoopRange({ ...loopRange, enabled: false });
        return;
      }
      if (e.button === 0 && (e.ctrlKey || e.metaKey)) {
        const bSnap = snapFloorBeat(beat, e.altKey);
        loopDragRef.current = { anchorBeat: bSnap, curBeat: bSnap, moved: false };
        dirtyRef.current = true;
        attachWindowMouseUp();
        return;
      }
      if (e.button === 0) {
        rulerScrubRef.current = true;
        onSeek(activeClipOffset + Math.max(0, beat));
        attachWindowMouseUp();
      }
      return;
    }
    if (x < PIANO_W || y < RULER_H) return;

    if (e.button === 2 || tool === 'erase') {
      erasingRef.current = { active: true, changed: false };
      eraseNoteAt(beat, key);
      attachWindowMouseUp();
      return;
    }

    if (e.button !== 0) return;

    const hit = [...localNotesRef.current]
      .reverse()
      .find(
        (n) => n.key === key && beat >= n.start_beat && beat < n.start_beat + n.duration - 0.002
      );

    if (e.ctrlKey || e.metaKey) {
      if (hit) {
        const nextSel = new Set(selectedIdsRef.current);
        if (nextSel.has(hit.id)) nextSel.delete(hit.id);
        else nextSel.add(hit.id);
        updateSelectedIds(nextSel);
      } else {
        marqueeRef.current = { startX: x, startY: y, curX: x, curY: y };
        updateSelectedIds(new Set());
        attachWindowMouseUp();
      }
      return;
    }

    if (hit) {
      let activeSel = selectedIdsRef.current;
      if (!activeSel.has(hit.id)) {
        activeSel = new Set([hit.id]);
        updateSelectedIds(activeSel);
      }

      const noteRightPx =
        PIANO_W + (hit.start_beat + hit.duration) * pxPerBeat - scrollRef.current.x;
      const isResize = x >= noteRightPx - 7 && x <= noteRightPx + 1;

      const originals = new Map<number, { start_beat: number; duration: number; key: number }>();
      for (const n of localNotesRef.current) {
        if (activeSel.has(n.id)) {
          originals.set(n.id, {
            start_beat: n.start_beat,
            duration: n.duration,
            key: n.key,
          });
        }
      }

      dragRef.current = {
        kind: isResize ? 'resize' : 'move',
        anchorId: hit.id,
        anchorStartBeat: hit.start_beat,
        anchorKey: hit.key,
        anchorEndBeat: hit.start_beat + hit.duration,
        grabBeatOffset: beat - hit.start_beat,
        startMouseX: x,
        moved: false,
        originals,
      };
      if (!isResize) audition(hit.key);
      attachWindowMouseUp();
      return;
    }

    updateSelectedIds(new Set());
    const targetKey = scaleLock ? snapToScale(key, scaleRoot, scaleName) : key;
    const start = snapFloorBeat(beat, e.altKey);
    const dur =
      snapEnabled && !e.altKey
        ? Math.max(snapDiv, lastDurationRef.current)
        : Math.max(0.25, lastDurationRef.current);
    const newId = nextNoteIdRef.current++;
    const created: PianoNote = {
      id: newId,
      start_beat: start,
      duration: dur,
      key: targetKey,
      velocity: 0.85,
    };
    const nextNotes = [...localNotesRef.current, created];
    updateLocalNotes(nextNotes);
    audition(targetKey);

    const originals = new Map<number, { start_beat: number; duration: number; key: number }>();
    originals.set(newId, { start_beat: start, duration: dur, key: targetKey });

    dragRef.current = {
      kind: 'draw',
      anchorId: newId,
      anchorStartBeat: start,
      anchorKey: targetKey,
      anchorEndBeat: start + dur,
      grabBeatOffset: 0,
      startMouseX: x,
      moved: false,
      originals,
    };
    attachWindowMouseUp();
  };

  const handleGridMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { x, y, beat, key } = coordsFromClient(e.clientX, e.clientY);

    if (rulerScrubRef.current) {
      onSeek(activeClipOffset + Math.max(0, beat));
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

    if (
      auditionKeyRef.current !== null &&
      !dragRef.current &&
      !erasingRef.current.active &&
      x < PIANO_W &&
      y > RULER_H
    ) {
      audition(key);
      return;
    }

    if (erasingRef.current.active) {
      eraseNoteAt(beat, key);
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

      const nextSel = new Set<number>();
      for (const n of localNotesRef.current) {
        const nx1 = PIANO_W + n.start_beat * pxPerBeat - sx;
        const nx2 = nx1 + Math.max(6, n.duration * pxPerBeat);
        const ny1 = RULER_H + (MAX_KEY - n.key) * keyHeight - sy + 1;
        const ny2 = ny1 + Math.max(4, keyHeight - 2);
        if (nx2 >= minX && nx1 <= maxX && ny2 >= minY && ny1 <= maxY) {
          nextSel.add(n.id);
        }
      }
      updateSelectedIds(nextSel);
      return;
    }

    const drag = dragRef.current;
    if (!drag) return;

    if (Math.abs(x - drag.startMouseX) > 4) {
      drag.moved = true;
    }

    if (drag.kind === 'move') {
      const targetStart = snapBeatVal(beat - drag.grabBeatOffset, e.altKey);
      const rawDeltaBeat = targetStart - drag.anchorStartBeat;
      const targetKey = scaleLock ? snapToScale(key, scaleRoot, scaleName) : key;
      const rawDeltaKey = targetKey - drag.anchorKey;

      let minStart = Infinity;
      let minK = Infinity;
      let maxK = -Infinity;
      for (const orig of drag.originals.values()) {
        if (orig.start_beat < minStart) minStart = orig.start_beat;
        if (orig.key < minK) minK = orig.key;
        if (orig.key > maxK) maxK = orig.key;
      }
      const deltaBeat = Math.max(-minStart, rawDeltaBeat);
      const deltaKey = Math.max(MIN_KEY - minK, Math.min(MAX_KEY - maxK, rawDeltaKey));

      const anchorCur = localNotesRef.current.find((n) => n.id === drag.anchorId);
      if (anchorCur && drag.anchorKey + deltaKey !== anchorCur.key) {
        audition(drag.anchorKey + deltaKey);
      }

      const next = localNotesRef.current.map((n) => {
        const orig = drag.originals.get(n.id);
        if (!orig) return n;
        const nextK = scaleLock
          ? snapToScale(orig.key + deltaKey, scaleRoot, scaleName)
          : orig.key + deltaKey;
        return {
          ...n,
          start_beat: Math.max(0, Math.round((orig.start_beat + deltaBeat) * 1000) / 1000),
          key: Math.min(MAX_KEY, Math.max(MIN_KEY, nextK)),
        };
      });
      updateLocalNotes(next);
      return;
    }

    if (drag.kind === 'resize' || (drag.kind === 'draw' && drag.moved)) {
      const targetEnd = snapBeatVal(beat, e.altKey);
      const anchorOrig = drag.originals.get(drag.anchorId);
      if (!anchorOrig) return;

      const newAnchorDur = snapDurVal(targetEnd - anchorOrig.start_beat, e.altKey);
      const deltaDur = newAnchorDur - anchorOrig.duration;
      lastDurationRef.current = newAnchorDur;

      const next = localNotesRef.current.map((n) => {
        const orig = drag.originals.get(n.id);
        if (!orig) return n;
        const minD = snapEnabled && !e.altKey ? snapDiv : 0.02;
        return {
          ...n,
          duration: Math.max(minD, Math.round((orig.duration + deltaDur) * 1000) / 1000),
        };
      });
      updateLocalNotes(next);
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const canvas = gridCanvasRef.current;
    if (e.ctrlKey && canvas) {
      const rect = canvas.getBoundingClientRect();
      const scaleX = rect.width / Math.max(1, canvas.clientWidth);
      const localX = (e.clientX - rect.left) / scaleX;
      const anchorX = Math.max(0, localX - PIANO_W);
      const beatAtMouse = (anchorX + scrollRef.current.x) / pxPerBeat;

      const factor = e.deltaY < 0 ? 1.14 : 0.88;
      const nextPx = Math.min(240, Math.max(20, pxPerBeat * factor));
      scrollRef.current.x = Math.max(0, beatAtMouse * nextPx - anchorX);
      dirtyRef.current = true;
      setPxPerBeat(nextPx);
      return;
    }
    if (e.altKey && canvas) {
      const rect = canvas.getBoundingClientRect();
      const scaleY = rect.height / Math.max(1, canvas.clientHeight);
      const localY = (e.clientY - rect.top) / scaleY;
      const anchorY = Math.max(0, localY - RULER_H);
      const rowAtMouse = (anchorY + scrollRef.current.y) / keyHeight;

      const nextH = Math.min(32, Math.max(9, keyHeight + (e.deltaY < 0 ? 2 : -2)));
      const maxScrollY = Math.max(0, (MAX_KEY - MIN_KEY + 1) * nextH - 150);
      scrollRef.current.y = Math.min(maxScrollY, Math.max(0, rowAtMouse * nextH - anchorY));
      dirtyRef.current = true;
      setKeyHeight(nextH);
      return;
    }
    if (e.shiftKey) {
      scrollRef.current.x = Math.max(0, scrollRef.current.x + e.deltaY * 0.65);
      dirtyRef.current = true;
      return;
    }
    const maxScrollY = Math.max(0, (MAX_KEY - MIN_KEY + 1) * keyHeight - 150);
    scrollRef.current.y = Math.min(maxScrollY, Math.max(0, scrollRef.current.y + e.deltaY * 0.45));
    dirtyRef.current = true;
  };

  const applyVelAtClient = (canvas: HTMLCanvasElement, clientX: number, clientY: number) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width / Math.max(1, canvas.clientWidth);
    const scaleY = rect.height / Math.max(1, canvas.clientHeight);
    const x = (clientX - rect.left) / scaleX;
    const y = (clientY - rect.top) / scaleY;
    const chH = Math.max(1, canvas.clientHeight);
    if (x < PIANO_W) return;

    const beat = (x - PIANO_W + scrollRef.current.x) / pxPerBeat;
    const vel = Math.min(1, Math.max(0.08, 1 - (y - 10) / Math.max(10, chH - 15)));

    let best: PianoNote | null = null;
    let bestDist = 0.35;
    for (const n of localNotesRef.current) {
      const d = Math.abs(n.start_beat - beat);
      if (d < bestDist) {
        bestDist = d;
        best = n;
      }
    }
    if (!best) return;
    const targetId = best.id;
    const next = localNotesRef.current.map((n) => (n.id === targetId ? { ...n, velocity: vel } : n));
    updateLocalNotes(next);
  };

  const handleVelMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const canvas = e.currentTarget;
    velDraggingRef.current = true;
    applyVelAtClient(canvas, e.clientX, e.clientY);

    const onWinMove = (ev: MouseEvent) => {
      if (!velDraggingRef.current) return;
      applyVelAtClient(canvas, ev.clientX, ev.clientY);
    };
    const onWinUp = () => {
      velDraggingRef.current = false;
      window.removeEventListener('mousemove', onWinMove);
      window.removeEventListener('mouseup', onWinUp);
      commitNotes(localNotesRef.current);
    };
    window.addEventListener('mousemove', onWinMove);
    window.addEventListener('mouseup', onWinUp);
  };

  if (!channel || !pattern) {
    return <div className="empty-hint">Выбери канал в Pattern Matrix</div>;
  }

  return (
    <div className="prx-root" onContextMenu={(e) => e.preventDefault()}>
      {/* Тулбар 1-в-1 со скрином */}
      <div className="prx-toolbar">
        <div className="prx-group">
          <button
            className={`prx-tool-btn draw ${tool === 'draw' ? 'active' : ''}`}
            onClick={() => setTool('draw')}
            title="Рисовать и двигать ноты (ЛКМ)"
          >
            <IconDrawCursor />
          </button>
          <button
            className={`prx-tool-btn erase ${tool === 'erase' ? 'active' : ''}`}
            onClick={() => setTool('erase')}
            title="Ластик (или ПКМ)"
          >
            <IconEraserTool />
          </button>

          <span className="prx-sep" />

          <span className="track-dot" style={{ background: channel.color }} />
          <select
            className="prx-channel-select"
            value={channel.id}
            onChange={(e) => onSelectChannel(Number(e.target.value))}
            title="Переключить инструмент"
          >
            {channels.map((ch) => {
              const count = pattern.channel_notes[ch.id]?.length ?? 0;
              return (
                <option key={ch.id} value={ch.id}>
                  {count > 0 ? `● ${ch.name} (${count})` : `○ ${ch.name}`}
                </option>
              );
            })}
          </select>

          <span className="prx-sep" />

          <button
            className={`prx-tool-btn ${snapEnabled ? 'active-blue' : ''}`}
            onClick={() => setSnapEnabled((v) => !v)}
            title="Магнит к сетке (или держи Alt)"
          >
            <IconSnapGrid />
          </button>
          <select
            className="prx-select"
            value={snapDiv}
            onChange={(e) => setSnapDiv(Number(e.target.value))}
          >
            <option value={1}>1/4</option>
            <option value={0.5}>1/8</option>
            <option value={0.25}>1/16</option>
            <option value={0.125}>1/32</option>
          </select>

          <button
            className={`prx-tool-btn ${ghostNotes ? 'active-blue' : ''}`}
            onClick={() => setGhostNotes((v) => !v)}
            title="Ghost Notes (тени нот других каналов)"
          >
            <IconGhostLayers />
          </button>

          <span className="prx-bars-tag">
            {autoLenBeats / 4}b
          </span>
          {selectedIds.size > 0 && <span className="pr-sel-badge">{selectedIds.size} sel</span>}
        </div>

        <div className="prx-group">
          <button
            className={`prx-scale-pill ${scaleLock ? 'active' : ''}`}
            onClick={() => setScaleLock((v) => !v)}
            title="Привязка к ладу (Scale Lock)"
          >
            <IconLock />
            <span>Scale Lock</span>
          </button>
          <select
            className="prx-select"
            value={scaleRoot}
            onChange={(e) => setScaleRoot(Number(e.target.value))}
          >
            {NOTE_NAMES.map((n, idx) => (
              <option key={n} value={idx}>
                {n}
              </option>
            ))}
          </select>
          <select
            className="prx-select"
            value={scaleName}
            onChange={(e) => setScaleName(e.target.value)}
          >
            {Object.keys(SCALES).map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>

          <button
            className="prx-tool-btn"
            onClick={() => setKeyHeight((v) => Math.max(10, v - 2))}
            title="Высота клавиш меньше"
          >
            ↕-
          </button>
          <button
            className="prx-tool-btn"
            onClick={() => setKeyHeight((v) => Math.min(28, v + 2))}
            title="Высота клавиш больше"
          >
            ↕+
          </button>
          <button
            className="prx-tool-btn danger"
            onClick={() => {
              updateSelectedIds(new Set());
              commitNotes([]);
            }}
            title="Очистить ноты"
          >
            🗑
          </button>
        </div>
      </div>

<div
        className="prx-grid-wrap"
        ref={gridWrapRef}
        onWheel={handleWheel}
        style={{ position: 'relative' }}
      >
        <canvas
          ref={gridCanvasRef}
          onContextMenu={(e) => e.preventDefault()}
          onAuxClick={(e) => {
            if (e.button === 1) e.preventDefault();
          }}
          onMouseDown={handleGridMouseDown}
          onMouseMove={handleGridMouseMove}
        />
        <canvas
          ref={playheadCanvasRef}
          style={{ position: 'absolute', left: 0, top: 0, pointerEvents: 'none', zIndex: 5 }}
        />
      </div>

      <div className="prx-vel-wrap" style={{ position: 'relative' }}>
        <canvas ref={velCanvasRef} onMouseDown={handleVelMouseDown} />
        <canvas
          ref={velPlayheadRef}
          style={{ position: 'absolute', left: 0, top: 0, pointerEvents: 'none', zIndex: 5 }}
        />
      </div>
    </div>
  );
}