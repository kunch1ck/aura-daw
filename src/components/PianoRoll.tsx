import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { subscribeTelemetry } from '../state/telemetryBus';
import { getPatternAutoLengthBeats, type ChannelInfo, type PatternData, type PianoNote } from '../types/audio';

interface PianoRollProps {
  channels: ChannelInfo[];
  channel: ChannelInfo | undefined;
  pattern: PatternData | undefined;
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
const PIANO_W = 54;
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

export function PianoRoll({
  channels,
  channel,
  pattern,
  onSelectChannel,
  onUpdateNotes,
}: PianoRollProps) {
  const [tool, setTool] = useState<'draw' | 'erase'>('draw');
  const [snapDiv, setSnapDiv] = useState<number>(0.25);
  const [scaleLock, setScaleLock] = useState<boolean>(false);
  const [scaleRoot, setScaleRoot] = useState<number>(0);
  const [scaleName, setScaleName] = useState<string>('Minor');
  const [pxPerBeat, setPxPerBeat] = useState<number>(74);
  const [keyHeight, setKeyHeight] = useState<number>(16);
  const [localNotes, setLocalNotes] = useState<PianoNote[]>([]);

  const gridCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const velCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const gridWrapRef = useRef<HTMLDivElement | null>(null);

  const scrollRef = useRef({ x: 0, y: (MAX_KEY - 68) * 16 });
  const playheadBeatsRef = useRef<number>(0);
  const isPlayingRef = useRef<boolean>(false);
  const lastDurationRef = useRef<number>(0.5);
  const auditionKeyRef = useRef<number | null>(null);
  const nextNoteIdRef = useRef<number>(5000);
  const heldPcKeysRef = useRef<Set<number>>(new Set());

  const dragRef = useRef<{
    kind: 'move' | 'resize' | 'draw';
    noteId: number;
    startBeatOffset: number;
    startMouseX: number;
    moved: boolean;
  } | null>(null);

  useEffect(() => {
    if (!channel || !pattern) return;
    const notes = pattern.channel_notes[channel.id] ?? [];
    setLocalNotes(notes);
    const maxId = notes.reduce((m, n) => Math.max(m, n.id), 5000);
    nextNoteIdRef.current = maxId + 1;
  }, [channel?.id, pattern?.id, pattern?.channel_notes]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || !channel) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT') return;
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
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [channel?.id]);

  useEffect(() => {
    return subscribeTelemetry((t) => {
      playheadBeatsRef.current = t.playheadBeats;
      isPlayingRef.current = t.isPlaying;
    });
  }, []);

  const commitNotes = (notes: PianoNote[]) => {
    if (!channel || !pattern) return;
    setLocalNotes(notes);
    onUpdateNotes(pattern.id, channel.id, notes);
  };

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
    auditionKeyRef.current = key;
  };

  const autoLenBeats = getPatternAutoLengthBeats(pattern);

  useEffect(() => {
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
      const vh = 54;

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
      const chColor = channel?.color ?? '#22d3ee';
      const litUntilBeat = Math.max(16, autoLenBeats);

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.fillStyle = '#10141d';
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
          ctx.fillStyle = !inScale ? '#0c0f16' : isBlack ? '#151a24' : '#1b2230';
          ctx.fillRect(PIANO_W, rowY, litXEnd - PIANO_W, keyHeight);
        }
        if (litXEnd < cw) {
          const dimStart = Math.max(PIANO_W, litXEnd);
          ctx.fillStyle = isBlack ? '#0d1017' : '#11151f';
          ctx.fillRect(dimStart, rowY, cw - dimStart, keyHeight);
        }

        ctx.strokeStyle = semi === 0 ? 'rgba(34, 211, 238, 0.2)' : 'rgba(255, 255, 255, 0.04)';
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
          ? dimmed ? 'rgba(255,255,255,0.1)' : 'rgba(255,255,255,0.22)'
          : dimmed ? 'rgba(255,255,255,0.03)' : 'rgba(255,255,255,0.08)';
        ctx.lineWidth = isBar ? 1.2 : 1;
        ctx.beginPath();
        ctx.moveTo(bx, RULER_H);
        ctx.lineTo(bx, ch);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(255,255,255,0.03)';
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
        ctx.strokeStyle = 'rgba(249, 115, 22, 0.6)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(autoEndX, RULER_H);
        ctx.lineTo(autoEndX, ch);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      for (const n of localNotes) {
        const nx = PIANO_W + n.start_beat * pxPerBeat - sx;
        const nw = Math.max(6, n.duration * pxPerBeat);
        const ny = RULER_H + (MAX_KEY - n.key) * keyHeight - sy + 1;
        const nh = Math.max(4, keyHeight - 2);
        if (nx + nw < PIANO_W || nx > cw || ny + nh < RULER_H || ny > ch) continue;

        ctx.globalAlpha = 0.55 + n.velocity * 0.45;
        ctx.fillStyle = chColor;
        ctx.beginPath();
        ctx.roundRect(nx, ny, nw, nh, 3);
        ctx.fill();
        ctx.globalAlpha = 1;

        ctx.strokeStyle = 'rgba(255,255,255,0.45)';
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.fillRect(nx + nw - 3, ny + 2, 2, nh - 4);

        if (nw > 24 && keyHeight >= 13) {
          ctx.fillStyle = '#081018';
          ctx.font = 'bold 9px Inter, sans-serif';
          ctx.fillText(`${NOTE_NAMES[n.key % 12]}${Math.floor(n.key / 12) - 1}`, nx + 4, ny + nh - 3);
        }
      }

      if (isPlayingRef.current || playheadBeatsRef.current > 0) {
        const px = PIANO_W + (playheadBeatsRef.current % autoLenBeats) * pxPerBeat - sx;
        if (px >= PIANO_W && px <= cw) {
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
      ctx.fillRect(PIANO_W, 0, cw - PIANO_W, RULER_H);
      ctx.strokeStyle = '#2b3346';
      ctx.beginPath();
      ctx.moveTo(0, RULER_H);
      ctx.lineTo(cw, RULER_H);
      ctx.stroke();

      ctx.font = 'bold 10px Inter, sans-serif';
      const firstBar = Math.floor(startBeat / 4) * 4;
      for (let b = firstBar; b <= endBeat; b += 4) {
        const bx = PIANO_W + b * pxPerBeat - sx;
        if (bx >= PIANO_W - 20 && bx <= cw) {
          ctx.fillStyle = b >= litUntilBeat ? '#475569' : '#94a3b8';
          ctx.fillText(`${b / 4 + 1}`, bx + 4, 15);
        }
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, RULER_H, PIANO_W, ch - RULER_H);
      ctx.clip();
      for (let midi = MIN_KEY; midi <= MAX_KEY; midi++) {
        const rowY = RULER_H + (MAX_KEY - midi) * keyHeight - sy;
        if (rowY + keyHeight < RULER_H || rowY > ch) continue;

        const semi = midi % 12;
        const isBlack = BLACK_SEMIS.has(semi);
        const isAudition = auditionKeyRef.current === midi;

        ctx.fillStyle = isAudition ? '#22d3ee' : isBlack ? '#141822' : '#e2e8f0';
        ctx.fillRect(0, rowY, PIANO_W, keyHeight - 1);

        if (semi === 0) {
          ctx.fillStyle = isAudition ? '#082f49' : '#475569';
          ctx.font = 'bold 9px Inter, sans-serif';
          ctx.fillText(`C${Math.floor(midi / 12) - 1}`, 4, rowY + keyHeight - 3);
        }
      }
      ctx.restore();

      ctx.fillStyle = '#1d2230';
      ctx.fillRect(0, 0, PIANO_W, RULER_H);
      ctx.restore();

      vctx.save();
      vctx.scale(dpr, dpr);
      vctx.fillStyle = '#0f131b';
      vctx.fillRect(0, 0, cw, vh);
      vctx.fillStyle = '#181d28';
      vctx.fillRect(0, 0, PIANO_W, vh);
      vctx.fillStyle = '#64748b';
      vctx.font = 'bold 10px Inter, sans-serif';
      vctx.fillText('VEL', 14, 30);

      vctx.save();
      vctx.beginPath();
      vctx.rect(PIANO_W, 0, cw - PIANO_W, vh);
      vctx.clip();
      for (const n of localNotes) {
        const nx = PIANO_W + n.start_beat * pxPerBeat - sx + 5;
        if (nx < PIANO_W || nx > cw) continue;
        const barH = n.velocity * (vh - 12);
        const topY = vh - 4 - barH;

        vctx.strokeStyle = chColor;
        vctx.lineWidth = 2;
        vctx.beginPath();
        vctx.moveTo(nx, vh - 4);
        vctx.lineTo(nx, topY);
        vctx.stroke();

        vctx.fillStyle = '#f8fafc';
        vctx.beginPath();
        vctx.arc(nx, topY, 3.2, 0, Math.PI * 2);
        vctx.fill();
      }
      vctx.restore();
      vctx.restore();

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [localNotes, autoLenBeats, pxPerBeat, keyHeight, snapDiv, scaleLock, scaleRoot, scaleName, channel?.color]);

  const coordsFromMouse = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const beat = Math.max(0, (x - PIANO_W + scrollRef.current.x) / pxPerBeat);
    const rawKey = MAX_KEY - Math.floor((y - RULER_H + scrollRef.current.y) / keyHeight);
    const key = Math.min(MAX_KEY, Math.max(MIN_KEY, rawKey));
    return { x, y, beat, key };
  };

  const snapBeat = (b: number) => Math.max(0, Math.round(b / snapDiv) * snapDiv);

  const handleGridMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!channel || !pattern) return;
    const { x, y, beat, key } = coordsFromMouse(e);

    if (x < PIANO_W && y > RULER_H) {
      audition(key);
      return;
    }
    if (x < PIANO_W || y < RULER_H) return;

    const hit = [...localNotes]
      .reverse()
      .find((n) => n.key === key && beat >= n.start_beat && beat < n.start_beat + n.duration - 0.002);

    if (e.button === 2 || tool === 'erase') {
      if (hit) commitNotes(localNotes.filter((n) => n.id !== hit.id));
      return;
    }

    if (hit) {
      const noteRightPx = PIANO_W + (hit.start_beat + hit.duration) * pxPerBeat - scrollRef.current.x;
      const isResize = x >= noteRightPx - 7 && x <= noteRightPx + 1;
      dragRef.current = {
        kind: isResize ? 'resize' : 'move',
        noteId: hit.id,
        startBeatOffset: beat - hit.start_beat,
        startMouseX: x,
        moved: false,
      };
      if (!isResize) audition(hit.key);
      return;
    }

    const targetKey = scaleLock ? snapToScale(key, scaleRoot, scaleName) : key;
    const start = Math.floor(beat / snapDiv) * snapDiv;
    const dur = Math.max(snapDiv, lastDurationRef.current);
    const newId = nextNoteIdRef.current++;
    const created: PianoNote = {
      id: newId,
      start_beat: start,
      duration: dur,
      key: targetKey,
      velocity: 0.85,
    };
    setLocalNotes([...localNotes, created]);
    audition(targetKey);

    dragRef.current = {
      kind: 'draw',
      noteId: newId,
      startBeatOffset: 0,
      startMouseX: x,
      moved: false,
    };
  };

  const handleGridMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const { x, y, beat, key } = coordsFromMouse(e);
    if (auditionKeyRef.current !== null && !dragRef.current && x < PIANO_W && y > RULER_H) {
      audition(key);
      return;
    }
    const drag = dragRef.current;
    if (!drag) return;

    if (Math.abs(x - drag.startMouseX) > 4) {
      drag.moved = true;
    }

    setLocalNotes((prev) =>
      prev.map((n) => {
        if (n.id !== drag.noteId) return n;
        if (drag.kind === 'move') {
          const nextStart = Math.max(0, snapBeat(beat - drag.startBeatOffset));
          const nextKey = scaleLock ? snapToScale(key, scaleRoot, scaleName) : key;
          if (nextKey !== n.key) audition(nextKey);
          return { ...n, start_beat: nextStart, key: nextKey };
        }
        if (drag.kind === 'resize' || (drag.kind === 'draw' && drag.moved)) {
          const endBeat = Math.max(n.start_beat + snapDiv, snapBeat(beat));
          const dur = Math.max(snapDiv, endBeat - n.start_beat);
          lastDurationRef.current = dur;
          return { ...n, duration: dur };
        }
        return n;
      })
    );
  };

  const handleGridMouseUp = () => {
    audition(null);
    if (dragRef.current) {
      dragRef.current = null;
      commitNotes(localNotes);
    }
  };

const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const canvas = gridCanvasRef.current;
    if (e.ctrlKey && canvas) {
      const rect = canvas.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const anchorX = Math.max(0, localX - PIANO_W);
      const beatAtMouse = (anchorX + scrollRef.current.x) / pxPerBeat;

      const factor = e.deltaY < 0 ? 1.14 : 0.88;
      const nextPx = Math.min(240, Math.max(20, pxPerBeat * factor));
      scrollRef.current.x = Math.max(0, beatAtMouse * nextPx - anchorX);
      setPxPerBeat(nextPx);
      return;
    }
    if (e.altKey && canvas) {
      const rect = canvas.getBoundingClientRect();
      const localY = e.clientY - rect.top;
      const anchorY = Math.max(0, localY - RULER_H);
      const rowAtMouse = (anchorY + scrollRef.current.y) / keyHeight;

      const nextH = Math.min(32, Math.max(9, keyHeight + (e.deltaY < 0 ? 2 : -2)));
      const maxScrollY = Math.max(0, (MAX_KEY - MIN_KEY + 1) * nextH - 150);
      scrollRef.current.y = Math.min(maxScrollY, Math.max(0, rowAtMouse * nextH - anchorY));
      setKeyHeight(nextH);
      return;
    }
    if (e.shiftKey) {
      scrollRef.current.x = Math.max(0, scrollRef.current.x + e.deltaY * 0.65);
      return;
    }
    const maxScrollY = Math.max(0, (MAX_KEY - MIN_KEY + 1) * keyHeight - 150);
    scrollRef.current.y = Math.min(maxScrollY, Math.max(0, scrollRef.current.y + e.deltaY * 0.45));
  };

  const handleVelMouseDownOrMove = (e: React.MouseEvent<HTMLCanvasElement>, isDown: boolean) => {
    if (!isDown && e.buttons !== 1) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < PIANO_W) return;

    const beat = (x - PIANO_W + scrollRef.current.x) / pxPerBeat;
    const vel = Math.min(1, Math.max(0.08, 1 - (y - 6) / (rect.height - 12)));

    let best: PianoNote | null = null;
    let bestDist = 0.35;
    for (const n of localNotes) {
      const d = Math.abs(n.start_beat - beat);
      if (d < bestDist) {
        bestDist = d;
        best = n;
      }
    }
    if (!best) return;
    const targetId = best.id;
    const next = localNotes.map((n) => (n.id === targetId ? { ...n, velocity: vel } : n));
    setLocalNotes(next);
    if (isDown) commitNotes(next);
  };

  if (!channel || !pattern) {
    return <div className="empty-hint">Выбери канал в Pattern Matrix</div>;
  }

  return (
    <div className="pr-root">
      <div className="pr-toolbar">
        <div className="pr-group">
          <span className="track-dot" style={{ background: channel.color }} />

          {/* Выпадающее меню инструментов из Pattern Matrix с показом, где прописаны ноты */}
          <select
            className="pr-channel-select"
            value={channel.id}
            onChange={(e) => onSelectChannel(Number(e.target.value))}
            title="Переключить инструмент в этом паттерне"
          >
            {channels.map((ch) => {
              const count = pattern.channel_notes[ch.id]?.length ?? 0;
              return (
                <option key={ch.id} value={ch.id}>
                  {count > 0 ? `● ${ch.name} (${count} notes)` : `○ ${ch.name}`}
                </option>
              );
            })}
          </select>

          <div className="pr-seg">
            <button className={tool === 'draw' ? 'active' : ''} onClick={() => setTool('draw')}>
              ✏ Draw
            </button>
            <button className={tool === 'erase' ? 'active' : ''} onClick={() => setTool('erase')}>
              ⌫ Erase
            </button>
          </div>

          <select
            className="pr-select"
            value={snapDiv}
            onChange={(e) => setSnapDiv(Number(e.target.value))}
          >
            <option value={1}>1/4 Beat</option>
            <option value={0.5}>1/8</option>
            <option value={0.25}>1/16</option>
            <option value={0.125}>1/32</option>
          </select>

          <span className="auto-bars-pill">
            Auto: {autoLenBeats / 4} bar{autoLenBeats > 4 ? 's' : ''}
          </span>
        </div>

        <div className="pr-group">
          <button
            className={`pr-lock-btn ${scaleLock ? 'active' : ''}`}
            onClick={() => setScaleLock((v) => !v)}
          >
            🔒 Scale Lock
          </button>
          <select
            className="pr-select"
            value={scaleRoot}
            onChange={(e) => setScaleRoot(Number(e.target.value))}
          >
            {NOTE_NAMES.map((n, idx) => (
              <option key={n} value={idx}>{n}</option>
            ))}
          </select>
          <select
            className="pr-select"
            value={scaleName}
            onChange={(e) => setScaleName(e.target.value)}
          >
            {Object.keys(SCALES).map((s) => (
              <option key={s} value={s}>{s}</option>
            ))}
          </select>
          <button className="pr-mini-btn" onClick={() => setKeyHeight((v) => Math.max(10, v - 2))}>↕-</button>
          <button className="pr-mini-btn" onClick={() => setKeyHeight((v) => Math.min(28, v + 2))}>↕+</button>
          <button className="pr-mini-btn danger" onClick={() => commitNotes([])}>Clear</button>
        </div>
      </div>

      <div className="pr-grid-wrap" ref={gridWrapRef} onWheel={handleWheel}>
        <canvas
          ref={gridCanvasRef}
          onContextMenu={(e) => e.preventDefault()}
          onMouseDown={handleGridMouseDown}
          onMouseMove={handleGridMouseMove}
          onMouseUp={handleGridMouseUp}
          onMouseLeave={handleGridMouseUp}
        />
      </div>

      <div className="pr-vel-wrap">
        <canvas
          ref={velCanvasRef}
          onMouseDown={(e) => handleVelMouseDownOrMove(e, true)}
          onMouseMove={(e) => handleVelMouseDownOrMove(e, false)}
          onMouseUp={() => commitNotes(localNotes)}
        />
      </div>
    </div>
  );
}