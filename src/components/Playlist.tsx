import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  getPatternAutoLengthBeats,
  type AudioClipInfo,
  type DragPayload,
  type PatternData,
  type PlaylistClip,
} from '../types/audio';

export interface PlaylistDropGhost {
  lane: number;
  startBeat: number;
  label: string;
}

interface PlaylistProps {
  patterns: PatternData[];
  clips: PlaylistClip[];
  audioClips: AudioClipInfo[];
  activePatternId: number;
  songMode: boolean;
  activeDrag: DragPayload | null;
  externalGhost: PlaylistDropGhost | null;
  onSelectPattern: (id: number) => void;
  onDoubleClickPattern: (id: number) => void;
  onCreatePattern: (name: string) => void;
  onDeletePattern: (id: number) => void;
  onSplitPattern: (id: number) => void;
  onUpsertClip: (clip: PlaylistClip) => void;
  onDeleteClip: (clipId: number) => void;
  onUpdateAudioClip: (clip: AudioClipInfo) => void;
  onDeleteAudioClip: (clipId: number) => void;
  onDropAudioFile: (path: string, lane: number, startBeat: number) => void;
  onSeek: (beat: number) => void;
}

const HEADER_W = 108;
const RULER_H = 24;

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
      // При сильном зуме плавно интерполируем между точками — никаких квадратных ступенек!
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
  patterns,
  clips,
  audioClips,
  activePatternId,
  songMode,
  activeDrag,
  externalGhost,
  onSelectPattern,
  onDoubleClickPattern,
  onCreatePattern,
  onDeletePattern,
  onSplitPattern,
  onUpsertClip,
  onDeleteClip,
  onUpdateAudioClip,
  onDeleteAudioClip,
  onDropAudioFile,
  onSeek,
}: PlaylistProps) {
  const [tool, setTool] = useState<'draw' | 'erase'>('draw');
  const [snapBeats, setSnapBeats] = useState<number>(1);
  const [pxPerBeat, setPxPerBeat] = useState<number>(32);
  const [laneHeight, setLaneHeight] = useState<number>(64);
  const [localClips, setLocalClips] = useState<PlaylistClip[]>(clips);
  const [localAudioClips, setLocalAudioClips] = useState<AudioClipInfo[]>(audioClips);
  const [internalGhost, setInternalGhost] = useState<PlaylistDropGhost | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const miniMapRef = useRef<HTMLCanvasElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef({ x: 0, y: 0 });
  const playheadRef = useRef(0);

  const miniMetaRef = useRef({ totalBeats: 64, viewBeats: 16 });
  const miniDraggingRef = useRef(false);

  const dragRef = useRef<{
    kind: 'move' | 'resize';
    clipType: 'pattern' | 'audio';
    clipId: number;
    beatOffset: number;
  } | null>(null);

  useEffect(() => {
    setLocalClips(clips);
  }, [clips]);

  useEffect(() => {
    setLocalAudioClips(audioClips);
  }, [audioClips]);

  useEffect(() => {
    if (!activeDrag) setInternalGhost(null);
  }, [activeDrag]);

  useEffect(() => {
    return subscribeTelemetry((t) => {
      playheadRef.current = t.playheadBeats;
    });
  }, []);

  const songAutoLen = Math.max(
    16,
    ...localClips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4),
    ...localAudioClips.map((c) => Math.ceil((c.start_beat + c.duration_beats - 1e-5) / 4) * 4)
  );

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

      // === 1. МИНИ-КАРТА С ПОДСВЕЧЕННОЙ РАМКОЙ КАМЕРЫ ===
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

      // Видимое окно камеры на мини-карте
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

      // === 2. ТАЙМЛАЙН ===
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

        const pat = patterns.find((p) => p.id === c.pattern_id);
        const color = pat?.color ?? '#22d3ee';
        const patLen = getPatternAutoLengthBeats(pat);

        ctx.fillStyle = 'rgba(26, 33, 46, 0.92)';
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.4;
        ctx.stroke();

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.roundRect(x, y, w, 13, [5, 5, 0, 0]);
        ctx.fill();

        ctx.fillStyle = '#081018';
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

        ctx.fillStyle = 'rgba(11, 28, 28, 0.92)';
        ctx.beginPath();
        ctx.roundRect(x, y, w, h, 5);
        ctx.fill();
        ctx.strokeStyle = ac.color;
        ctx.lineWidth = 1.3;
        ctx.stroke();

        ctx.save();
        ctx.beginPath();
        ctx.roundRect(x + 1, y + 1, w - 2, h - 2, 4);
        ctx.clip();

        drawDawWaveform(ctx, x, y + 13, w, h - 14, ac.peaks_min, ac.peaks_max, ac.peaks_rms, cw);

        ctx.fillStyle = 'rgba(16, 185, 129, 0.85)';
        ctx.fillRect(x, y, w, 13);
        ctx.fillStyle = '#042f2e';
        ctx.font = 'bold 10px Inter, sans-serif';
        ctx.fillText(`🎵 ${ac.name}`, x + 5, y + 10);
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
  }, [localClips, localAudioClips, patterns, songAutoLen, songMode, pxPerBeat, laneHeight, activeGhost]);

  const syncDataset = () => {
    if (canvasRef.current) {
      canvasRef.current.dataset.scrollX = String(scrollRef.current.x);
      canvasRef.current.dataset.scrollY = String(scrollRef.current.y);
    }
  };

  const snapBeat = (b: number) => Math.max(0, Math.round(b / snapBeats) * snapBeats);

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

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (activeDrag) return;
    const { lane, beat, x, y } = coordsFromClient(e.clientX, e.clientY);

    if (x >= HEADER_W && y <= RULER_H) {
      onSeek(beat);
      return;
    }
    if (x < HEADER_W || y < RULER_H) return;

    const hitAudio = [...localAudioClips]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);

    if (hitAudio) {
      if (e.button === 2 || tool === 'erase') {
        onDeleteAudioClip(hitAudio.id);
        return;
      }
      const rightEdgeX =
        HEADER_W + (hitAudio.start_beat + hitAudio.duration_beats) * pxPerBeat - scrollRef.current.x;
      dragRef.current = {
        kind: x >= rightEdgeX - 8 && x <= rightEdgeX + 2 ? 'resize' : 'move',
        clipType: 'audio',
        clipId: hitAudio.id,
        beatOffset: beat - hitAudio.start_beat,
      };
      return;
    }

    const hit = [...localClips]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);

    if (e.button === 2 || tool === 'erase') {
      if (hit) onDeleteClip(hit.id);
      return;
    }

    if (hit) {
      const rightEdgeX =
        HEADER_W + (hit.start_beat + hit.duration_beats) * pxPerBeat - scrollRef.current.x;
      dragRef.current = {
        kind: x >= rightEdgeX - 8 && x <= rightEdgeX + 2 ? 'resize' : 'move',
        clipType: 'pattern',
        clipId: hit.id,
        beatOffset: beat - hit.start_beat,
      };
      onSelectPattern(hit.pattern_id);
      return;
    }

    const pat = patterns.find((p) => p.id === activePatternId);
    onUpsertClip({
      id: 0,
      pattern_id: activePatternId,
      lane,
      start_beat: Math.floor(beat / snapBeats) * snapBeats,
      duration_beats: getPatternAutoLengthBeats(pat),
    });
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { lane, beat, x, y } = coordsFromClient(e.clientX, e.clientY);
    if (x < HEADER_W || y < RULER_H) return;
    const hit = [...localClips]
      .reverse()
      .find((c) => c.lane === lane && beat >= c.start_beat && beat < c.start_beat + c.duration_beats);
    if (hit) onDoubleClickPattern(hit.pattern_id);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (activeDrag?.kind === 'audio') {
      const { lane, beat } = coordsFromClient(e.clientX, e.clientY);
      setInternalGhost({
        lane,
        startBeat: Math.floor(beat / snapBeats) * snapBeats,
        label: activeDrag.label,
      });
      return;
    }

    const drag = dragRef.current;
    if (!drag) return;
    const { lane, beat } = coordsFromClient(e.clientX, e.clientY);

    if (drag.clipType === 'audio') {
      setLocalAudioClips((prev) =>
        prev.map((c) => {
          if (c.id !== drag.clipId) return c;
          if (drag.kind === 'move') return { ...c, lane, start_beat: snapBeat(beat - drag.beatOffset) };
          return { ...c, duration_beats: Math.max(snapBeats, snapBeat(beat) - c.start_beat) };
        })
      );
      return;
    }

    setLocalClips((prev) =>
      prev.map((c) => {
        if (c.id !== drag.clipId) return c;
        if (drag.kind === 'move') return { ...c, lane, start_beat: snapBeat(beat - drag.beatOffset) };
        return { ...c, duration_beats: Math.max(snapBeats, snapBeat(beat) - c.start_beat) };
      })
    );
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (activeDrag?.kind === 'audio') {
      const { lane, beat } = coordsFromClient(e.clientX, e.clientY);
      onDropAudioFile(activeDrag.path, lane, Math.floor(beat / snapBeats) * snapBeats);
      setInternalGhost(null);
      return;
    }

    if (!dragRef.current) return;
    const d = dragRef.current;
    dragRef.current = null;
    if (d.clipType === 'audio') {
      const edited = localAudioClips.find((c) => c.id === d.clipId);
      if (edited) onUpdateAudioClip(edited);
    } else {
      const edited = localClips.find((c) => c.id === d.clipId);
      if (edited) onUpsertClip(edited);
    }
  };

  // Зум строго под курсором (якорим бит под мышью при Ctrl+колесо, и высоту при Alt+колесо!)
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

  return (
    <div className="pl-root">
      <aside className="pl-picker">
        <div className="pl-picker-hdr">
          <span>Patterns</span>
          <button
            className="mini-action-btn"
            onClick={() => onCreatePattern(`Pattern ${patterns.length + 1}`)}
          >
            +
          </button>
        </div>

        <div className="pl-pat-list">
          {patterns.map((pat) => (
            <div
              key={pat.id}
              className={`pl-pat-item ${pat.id === activePatternId ? 'active' : ''}`}
              onClick={() => onSelectPattern(pat.id)}
              onDoubleClick={() => onDoubleClickPattern(pat.id)}
              title="2×клик: открыть Pattern Matrix"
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
                title="Split by channel (разделить паттерн по инструментам)"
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
          </div>

          <div className="pl-hint">
            Ctrl+колесо: зум · Alt+колесо: высота · Мини-карта сверху: тяни камеру
          </div>
        </div>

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