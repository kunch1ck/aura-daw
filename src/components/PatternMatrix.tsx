import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  getPatternAutoLengthBeats,
  type AudioClipInfo,
  type ChannelInfo,
  type DragPayload,
  type MixerTrackInfo,
  type PatternData,
  type PianoNote,
  type RenameColorTarget,
} from '../types/audio';

type MatrixFilterTab = 'all' | 'synths' | 'audio';

interface PatternMatrixProps {
  channels: ChannelInfo[];
  audioClips: AudioClipInfo[];
  pattern: PatternData | undefined;
  selectedChannelId: number;
  activeDrag: DragPayload | null;
  mixerTracks: MixerTrackInfo[];
  onSelectChannel: (ch: ChannelInfo) => void;
  onOpenChannelPlugin: (instanceId: number) => void;
  onOpenChannelSettings: (channelId: number) => void;
  onOpenAudioClipSettings: (clipId: number) => void;
  onUpdateAudioClipGroupMix: (
    groupId: number,
    mixerTrack: number,
    volume: number,
    pan: number,
    enabled: boolean
  ) => void;
  onDeleteAudioClipGroup: (groupId: number) => void;
  onOpenPianoRoll: (channelId: number) => void;
  onUpdateChannelNotes: (patternId: number, channelId: number, notes: PianoNote[]) => void;
  onUpdateChannelMix: (ch: ChannelInfo, patch: Partial<ChannelInfo>) => void;
  onDeleteChannel: (channelId: number) => void;
  onDropSampleToChannel: (path: string, channelId: number | null) => void;
  onDropPluginToChannel: (
    channelId: number | null,
    plug: Extract<DragPayload, { kind: 'plugin' }>
  ) => void;
  onRequestRenameColor: (target: RenameColorTarget) => void;
}

function MiniNotesThumb({
  notes,
  lengthBeats,
  color,
}: {
  notes: PianoNote[];
  lengthBeats: number;
  color: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;

    const w = c.width;
    const h = c.height;
    ctx.fillStyle = '#1b1f27';
    ctx.fillRect(0, 0, w, h);

    if (notes.length === 0) return;
    let minK = 127;
    let maxK = 0;
    for (const n of notes) {
      if (n.key < minK) minK = n.key;
      if (n.key > maxK) maxK = n.key;
    }
    const span = Math.max(12, maxK - minK + 4);
    const baseK = minK - 2;

    ctx.fillStyle = color;
    for (const n of notes) {
      const x = (n.start_beat / lengthBeats) * w;
      const nw = Math.max(3, (n.duration / lengthBeats) * w);
      const y = h - 3 - ((n.key - baseK) / span) * (h - 6);
      ctx.fillRect(x, y, nw, 2.5);
    }
  }, [notes, lengthBeats, color]);

  return <canvas ref={canvasRef} width={360} height={22} className="mini-notes-canvas" />;
}

function isSimpleStepGrid(notes: PianoNote[], defaultNote: number): boolean {
  if (notes.length === 0) return true;
  return notes.every(
    (n) =>
      n.key === defaultNote &&
      n.start_beat >= 0 &&
      n.start_beat < 4.0 &&
      Math.abs((n.start_beat * 4) % 1) < 0.01 &&
      n.duration <= 0.35
  );
}

function MiniWaveThumb({
  peaksMin,
  peaksMax,
  color,
}: {
  peaksMin: number[];
  peaksMax: number[];
  color: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(80, c.clientWidth || 360);
    const ch = Math.max(16, c.clientHeight || 22);
    const pw = Math.round(cw * dpr);
    const ph = Math.round(ch * dpr);
    if (c.width !== pw || c.height !== ph) {
      c.width = pw;
      c.height = ph;
    }

    ctx.fillStyle = '#171b23';
    ctx.fillRect(0, 0, pw, ph);

    const mid = ph * 0.5;
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(0, Math.floor(mid), pw, 1);

    const n = peaksMax.length;
    if (n === 0) return;

    const halfH = ph * 0.44;
    ctx.fillStyle = color;
    for (let px = 0; px < pw; px++) {
      const i0 = Math.min(n - 1, Math.floor((px / pw) * n));
      const i1 = Math.min(n - 1, Math.max(i0, Math.floor(((px + 1) / pw) * n)));
      let hi = 0;
      let lo = 0;
      for (let i = i0; i <= i1; i++) {
        if ((peaksMax[i] ?? 0) > hi) hi = peaksMax[i];
        if (-(peaksMin[i] ?? 0) > lo) lo = -peaksMin[i];
      }
      const top = mid - Math.min(1, hi) * halfH;
      const bot = mid + Math.min(1, lo) * halfH;
      ctx.fillRect(px, top, 1, Math.max(1, bot - top));
    }
  }, [peaksMin, peaksMax, color]);

  return <canvas ref={canvasRef} className="mini-notes-canvas" />;
}

interface AudioClipGroup {
  groupId: number;
  rep: AudioClipInfo;
  count: number;
}

export function PatternMatrix({
  channels,
  audioClips,
  pattern,
  selectedChannelId,
  activeDrag,
  mixerTracks,
  onSelectChannel,
  onOpenChannelPlugin,
  onOpenChannelSettings,
  onOpenAudioClipSettings,
  onUpdateAudioClipGroupMix,
  onDeleteAudioClipGroup,
  onOpenPianoRoll,
  onUpdateChannelNotes,
  onUpdateChannelMix,
  onDeleteChannel,
  onDropSampleToChannel,
  onDropPluginToChannel,
  onRequestRenameColor,
}: PatternMatrixProps) {
  const stepLedRefs = useRef<(HTMLDivElement | null)[]>([]);
  const activityDotRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const nextIdRef = useRef(5000);

  const [matrixTab, setMatrixTab] = useState<MatrixFilterTab>('all');
  const [hoverRowId, setHoverRowId] = useState<number | 'new' | null>(null);
  const [sliderMode, setSliderMode] = useState<'velocity' | 'volume'>('volume');
  const [brushVel, setBrushVel] = useState(0.85);
  const [draftNotesByCh, setDraftNotesByCh] = useState<Record<number, PianoNote[]>>({});

  const stepPaintRef = useRef<{
    channelId: number;
    mode: 'add' | 'remove';
    notes: PianoNote[];
  } | null>(null);

  const canAcceptDrop =
    activeDrag?.kind === 'audio' ||
    (activeDrag?.kind === 'plugin' && activeDrag.isInstrument);

  useEffect(() => {
    if (!canAcceptDrop) setHoverRowId(null);
  }, [canAcceptDrop]);

  useEffect(() => {
    setDraftNotesByCh({});
  }, [pattern?.id, pattern?.channel_notes]);

  useEffect(() => {
    return subscribeTelemetry((data) => {
      for (let i = 0; i < 16; i++) {
        const el = stepLedRefs.current[i];
        if (el) {
          if (i === data.currentStep) el.classList.add('current');
          else el.classList.remove('current');
        }
      }
      for (let c = 0; c < activityDotRefs.current.length; c++) {
        const dot = activityDotRefs.current[c];
        if (dot && c < data.channelPeaks.length) {
          const pk = data.channelPeaks[c];
          if (pk > 0.03) dot.classList.add('hot');
          else dot.classList.remove('hot');
        }
      }
    });
  }, []);

  if (!pattern) {
    return <div className="empty-hint">Нет активного паттерна</div>;
  }

  const patLen = getPatternAutoLengthBeats(pattern);

  const audioGroups: AudioClipGroup[] = [];
  const groupMap = new Map<number, AudioClipGroup>();
  for (const ac of audioClips) {
    const gid = ac.group_id && ac.group_id !== 0 ? ac.group_id : ac.id;
    const existing = groupMap.get(gid);
    if (existing) {
      existing.count += 1;
    } else {
      const grp: AudioClipGroup = { groupId: gid, rep: ac, count: 1 };
      groupMap.set(gid, grp);
      audioGroups.push(grp);
    }
  }

  const getChannelNotes = (ch: ChannelInfo) =>
    draftNotesByCh[ch.id] ?? pattern.channel_notes[ch.id] ?? [];

  const applyStepState = (
    ch: ChannelInfo,
    currentNotes: PianoNote[],
    stepIdx: number,
    wantActive: boolean
  ): PianoNote[] => {
    const beat = stepIdx * 0.25;
    const existing = currentNotes.find(
      (n) => n.key === ch.default_note && Math.abs(n.start_beat - beat) < 0.02
    );
    if (wantActive && !existing) {
      return [
        ...currentNotes,
        {
          id: nextIdRef.current++,
          start_beat: beat,
          duration: 0.25,
          key: ch.default_note,
          velocity: brushVel,
        },
      ];
    }
    if (!wantActive && existing) {
      return currentNotes.filter((n) => n.id !== existing.id);
    }
    return currentNotes;
  };

  const startStepDrag = (
    e: React.MouseEvent,
    ch: ChannelInfo,
    stepIdx: number,
    notes: PianoNote[]
  ) => {
    if (e.button !== 0 && e.button !== 2) return;
    e.stopPropagation();
    e.preventDefault();
    onSelectChannel(ch);

    const beat = stepIdx * 0.25;
    const hasStep = notes.some(
      (n) => n.key === ch.default_note && Math.abs(n.start_beat - beat) < 0.02
    );
    const mode: 'add' | 'remove' = e.button === 2 ? 'remove' : hasStep ? 'remove' : 'add';
    const next = applyStepState(ch, notes, stepIdx, mode === 'add');

    stepPaintRef.current = { channelId: ch.id, mode, notes: next };
    setDraftNotesByCh((prev) => ({ ...prev, [ch.id]: next }));

    const finish = () => {
      window.removeEventListener('mouseup', finish);
      const cur = stepPaintRef.current;
      stepPaintRef.current = null;
      if (cur) {
        onUpdateChannelNotes(pattern.id, cur.channelId, cur.notes);
      }
    };
    window.addEventListener('mouseup', finish);
  };

  const continueStepDrag = (ch: ChannelInfo, stepIdx: number) => {
    const cur = stepPaintRef.current;
    if (!cur || cur.channelId !== ch.id) return;
    const next = applyStepState(ch, cur.notes, stepIdx, cur.mode === 'add');
    if (next !== cur.notes) {
      cur.notes = next;
      setDraftNotesByCh((prev) => ({ ...prev, [ch.id]: next }));
    }
  };

  const adjustStepVelocity = (
    e: React.WheelEvent,
    ch: ChannelInfo,
    stepIdx: number,
    notes: PianoNote[]
  ) => {
    const beat = stepIdx * 0.25;
    const existing = notes.find(
      (n) => n.key === ch.default_note && Math.abs(n.start_beat - beat) < 0.02
    );
    if (!existing) return;
    e.stopPropagation();
    const delta = e.deltaY < 0 ? 0.08 : -0.08;
    const nextVel = Math.min(1.0, Math.max(0.15, existing.velocity + delta));
    const next = notes.map((n) => (n.id === existing.id ? { ...n, velocity: nextVel } : n));
    onUpdateChannelNotes(pattern.id, ch.id, next);
  };

  const selectedCh = channels.find((c) => c.id === selectedChannelId) ?? channels[0];

  const fillFourOnFloor = () => {
    if (!selectedCh) return;
    let next = [...getChannelNotes(selectedCh)];
    for (const s of [0, 4, 8, 12]) {
      next = applyStepState(selectedCh, next, s, true);
    }
    onUpdateChannelNotes(pattern.id, selectedCh.id, next);
  };

  const clearSelectedSteps = () => {
    if (!selectedCh) return;
    onUpdateChannelNotes(pattern.id, selectedCh.id, []);
  };

  const getChannelAvgVelocity = (notes: PianoNote[]): number => {
    if (notes.length === 0) return brushVel;
    return notes.reduce((acc, n) => acc + n.velocity, 0) / notes.length;
  };

  const setChannelNotesVelocity = (ch: ChannelInfo, notes: PianoNote[], vel: number) => {
    setBrushVel(vel);
    if (notes.length === 0) return;
    const next = notes.map((n) => ({ ...n, velocity: vel }));
    onUpdateChannelNotes(pattern.id, ch.id, next);
  };

  const showSynths = matrixTab === 'synths' || matrixTab === 'all';
  const showAudio = matrixTab === 'audio' || matrixTab === 'all';

  return (
    <div id="aura-matrix-dropzone" className="pmx-root">
      <div className="pmx-topbar">
        <div className="pmx-topbar-left">
          <div className="pmx-filter-tabs">
            <button
              className={matrixTab === 'synths' ? 'active' : ''}
              onClick={() => setMatrixTab('synths')}
              title="Показать только синтезаторы и сэмплеры"
            >
              Synths ({channels.length})
            </button>
            <button
              className={matrixTab === 'audio' ? 'active' : ''}
              onClick={() => setMatrixTab('audio')}
              title="Показать только аудиоклипы из Playlist"
            >
              Audio Clips ({audioGroups.length})
            </button>
            <button
              className={matrixTab === 'all' ? 'active' : ''}
              onClick={() => setMatrixTab('all')}
              title="Показать всё вместе"
            >
              All
            </button>
          </div>

          <span
            className="pmx-pat-tag clickable"
            style={{ borderColor: pattern.color, color: pattern.color }}
            onClick={(e) =>
              onRequestRenameColor({
                kind: 'pattern',
                id: pattern.id,
                name: pattern.name,
                color: pattern.color,
                x: e.clientX,
                y: e.clientY,
              })
            }
            onContextMenu={(e) => {
              e.preventDefault();
              onRequestRenameColor({
                kind: 'pattern',
                id: pattern.id,
                name: pattern.name,
                color: pattern.color,
                x: e.clientX,
                y: e.clientY,
              });
            }}
            title="Клик или ПКМ: переименовать паттерн и сменить цвет"
          >
            {pattern.name} · {patLen / 4}b ✎
          </span>
        </div>

        <div className="pmx-topbar-right">
          <button
            className="pmx-icon-btn"
            onClick={clearSelectedSteps}
            title={`Очистить шаги (${selectedCh?.name ?? ''})`}
          >
            ↻
          </button>
          <input
            type="range"
            className="pmx-slim-slider brush"
            style={{ '--val': `${brushVel * 100}%` } as React.CSSProperties}
            min={0.15}
            max={1.0}
            step={0.01}
            value={brushVel}
            onChange={(e) => setBrushVel(Number(e.target.value))}
            title={`Сила новых шагов (Velocity): ${Math.round(brushVel * 100)}%`}
          />
          <button
            className="pmx-icon-btn"
            onClick={fillFourOnFloor}
            title={`Забить 4/4 (шаги 1, 5, 9, 13) для ${selectedCh?.name ?? ''}`}
          >
            ||||
          </button>
          <button
            className="pmx-icon-btn"
            onClick={() => selectedCh && onOpenPianoRoll(selectedCh.id)}
            title="Открыть Piano Roll (F7)"
          >
            ◫
          </button>
        </div>
      </div>

      <div className="pmx-col-header">
        <div className="pmx-left-cols pmx-header-left">
          <span className="pmx-col-spacer" />
          <button
            className="pmx-slider-mode-btn"
            onClick={() => setSliderMode((m) => (m === 'volume' ? 'velocity' : 'volume'))}
            title="Клик: переключить слайдеры между Volume и Velocity"
          >
            {sliderMode === 'velocity' ? 'Velocity' : 'Volume'}
          </button>
        </div>

        <div className="pmx-steps-header">
          {Array.from({ length: 16 }, (_, i) => (
            <div
              key={i}
              ref={(el) => {
                stepLedRefs.current[i] = el;
              }}
              className={`pmx-step-num ${i % 4 === 0 ? 'beat-start' : ''}`}
            >
              {i + 1}
            </div>
          ))}
        </div>
      </div>

      <div className="pmx-rows">
        {showSynths &&
          channels.map((ch, idx) => {
            const isSelected = ch.id === selectedChannelId;
            const isDropHover = canAcceptDrop && hoverRowId === ch.id;
            const notes = getChannelNotes(ch);
            const showSteps = isSimpleStepGrid(notes, ch.default_note);
            const hasNotes = notes.length > 0;
            const sliderVal =
              sliderMode === 'volume' ? ch.volume / 1.2 : getChannelAvgVelocity(notes);

            return (
              <div
                key={ch.id}
                className={`pmx-row ${isSelected ? 'selected' : ''} ${
                  isDropHover ? 'drop-highlight' : ''
                }`}
                style={{ borderLeftColor: ch.color || '#22d3ee', borderLeftWidth: 3 }}
                onClick={() => onSelectChannel(ch)}
                onMouseEnter={() => canAcceptDrop && setHoverRowId(ch.id)}
                onMouseLeave={() => setHoverRowId((v) => (v === ch.id ? null : v))}
                onMouseUp={(e) => {
                  if (e.button !== 0 || !canAcceptDrop || !activeDrag) return;
                  setHoverRowId(null);
                  if (activeDrag.kind === 'audio') {
                    onDropSampleToChannel(activeDrag.path, ch.id);
                  } else if (activeDrag.kind === 'plugin' && activeDrag.isInstrument) {
                    onDropPluginToChannel(ch.id, activeDrag);
                  }
                }}
              >
                <div
                  className="pmx-left-cols"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onRequestRenameColor({
                      kind: 'channel',
                      id: ch.id,
                      name: ch.name,
                      color: ch.color,
                      x: e.clientX,
                      y: e.clientY,
                    });
                  }}
                >
                  <span
                    ref={(el) => {
                      activityDotRefs.current[ch.id] = el;
                    }}
                    className={`pmx-led primary ${hasNotes ? 'lit' : ''}`}
                    style={{ '--ch-color': ch.color || '#f97316' } as React.CSSProperties}
                  />
                  <span className={`pmx-led secondary ${isSelected ? 'on' : ''}`} />

                  <span className="pmx-idx">{idx + 1}</span>

                  <select
                    className="pmx-mix-pill"
                    value={ch.mixer_track}
                    onClick={(e) => e.stopPropagation()}
                    onChange={(e) =>
                      onUpdateChannelMix(ch, { mixer_track: Number(e.target.value) })
                    }
                    title="Направить в канал микшера"
                  >
                    {mixerTracks.map((mt) => (
                      <option key={mt.id} value={mt.id}>
                        {mt.id === 0 ? 'M' : mt.is_send ? mt.name : mt.id}
                      </option>
                    ))}
                  </select>

                  <span
                    className="pmx-ch-name"
                    style={{ color: isSelected ? '#ffffff' : undefined }}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (ch.instrument_id !== null) onOpenChannelPlugin(ch.instrument_id);
                      else if (ch.sample_path) onOpenChannelSettings(ch.id);
                      else onOpenPianoRoll(ch.id);
                    }}
                    title={
                      ch.instrument_id !== null
                        ? `${ch.name} (2×клик: открыть плагин · ПКМ: цвет/имя)`
                        : ch.sample_path
                          ? `${ch.name} (2×клик: Channel Settings · ПКМ: цвет/имя)`
                          : `${ch.name} (2×клик: Piano Roll · ПКМ: цвет/имя)`
                    }
                  >
                    {isDropHover
                      ? `⇄ ${activeDrag?.kind === 'audio' ? activeDrag.label : activeDrag?.name}`
                      : ch.name}
                  </span>

                  <button
                    className="pmx-gear-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectChannel(ch);
                      onOpenChannelSettings(ch.id);
                    }}
                    title="Открыть Channel Settings (Sample / Time-Stretch / Precomputed FX)"
                  >
                    ⚙
                  </button>

                  <button
                    className={`ms-btn mute ${ch.mute ? 'active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateChannelMix(ch, { mute: !ch.mute });
                    }}
                  >
                    M
                  </button>
                  <button
                    className={`ms-btn solo ${ch.solo ? 'active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateChannelMix(ch, { solo: !ch.solo });
                    }}
                  >
                    S
                  </button>

                  <input
                    type="range"
                    className="pmx-slim-slider"
                    style={
                      {
                        '--val': `${Math.min(100, Math.max(0, sliderVal * 100)).toFixed(1)}%`,
                      } as React.CSSProperties
                    }
                    min={sliderMode === 'volume' ? 0 : 0.1}
                    max={sliderMode === 'volume' ? 1.2 : 1.0}
                    step={0.01}
                    value={sliderMode === 'volume' ? ch.volume : getChannelAvgVelocity(notes)}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (sliderMode === 'volume') onUpdateChannelMix(ch, { volume: 0.85 });
                      else setChannelNotesVelocity(ch, notes, 0.85);
                    }}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (sliderMode === 'volume') onUpdateChannelMix(ch, { volume: v });
                      else setChannelNotesVelocity(ch, notes, v);
                    }}
                    title={
                      sliderMode === 'volume'
                        ? `Громкость: ${Math.round(ch.volume * 100)}% (2×клик: 85%)`
                        : `Velocity нот: ${Math.round(getChannelAvgVelocity(notes) * 100)}%`
                    }
                  />

                  <button
                    className="pmx-edit-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestRenameColor({
                        kind: 'channel',
                        id: ch.id,
                        name: ch.name,
                        color: ch.color,
                        x: e.clientX,
                        y: e.clientY,
                      });
                    }}
                    title="Переименовать и сменить цвет"
                  >
                    ✎
                  </button>

                  {channels.length > 1 && (
                    <button
                      className="pmx-del-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteChannel(ch.id);
                      }}
                      title="Удалить канал"
                    >
                      ✕
                    </button>
                  )}
                </div>

                {showSteps ? (
                  <div
                    className="pmx-step-grid"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      onOpenPianoRoll(ch.id);
                    }}
                  >
                    {Array.from({ length: 16 }, (_, stepIdx) => {
                      const groupAlt = Math.floor(stepIdx / 4) % 2 === 1;
                      const hitNote = notes.find(
                        (n) =>
                          n.key === ch.default_note &&
                          Math.abs(n.start_beat - stepIdx * 0.25) < 0.02
                      );
                      const active = Boolean(hitNote);
                      const velAlpha = hitNote ? 0.55 + hitNote.velocity * 0.45 : 1;

                      return (
                        <button
                          key={stepIdx}
                          className={`pmx-step-pad ${groupAlt ? 'alt' : ''} ${active ? 'on' : ''}`}
                          style={
                            active
                              ? ({
                                  '--vel-alpha': velAlpha.toFixed(2),
                                } as React.CSSProperties)
                              : undefined
                          }
                          onContextMenu={(e) => e.preventDefault()}
                          onMouseDown={(e) => startStepDrag(e, ch, stepIdx, notes)}
                          onMouseEnter={() => continueStepDrag(ch, stepIdx)}
                          onWheel={(e) => adjustStepVelocity(e, ch, stepIdx, notes)}
                          title={
                            active
                              ? `Step ${stepIdx + 1} · Vel ${Math.round(
                                  (hitNote?.velocity ?? 0.85) * 100
                                )}%`
                              : `Step ${stepIdx + 1}`
                          }
                        />
                      );
                    })}
                  </div>
                ) : (
                  <div
                    className="pmx-roll-thumb"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      onOpenPianoRoll(ch.id);
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectChannel(ch);
                    }}
                    title="2×клик: открыть Piano Roll (F7)"
                  >
                    <MiniNotesThumb
                      notes={notes}
                      lengthBeats={patLen}
                      color={ch.color || '#94a3b8'}
                    />
                    <span className="roll-thumb-badge">🎹 {notes.length} · 2×click</span>
                  </div>
                )}
              </div>
            );
          })}

        {matrixTab === 'all' && channels.length > 0 && audioGroups.length > 0 && (
          <div className="pmx-section-sep">
            <span>Audio Clips</span>
          </div>
        )}

        {showAudio &&
          (audioGroups.length === 0 && matrixTab === 'audio' ? (
            <div className="empty-hint">
              Аудиоклипов пока нет — перетащи WAV/MP3 из Browser на Playlist
            </div>
          ) : (
            audioGroups.map(({ groupId, rep, count }, idx) => {
              const mix = rep.mixer_track ?? 0;
              const vol = rep.volume ?? rep.sample_settings?.vol ?? 1.0;
              const pan = rep.sample_settings?.pan ?? 0.0;
              const enabled = rep.sample_settings?.enabled ?? true;
              const modeLbl = rep.sample_settings?.stretch_mode ?? 'Resample';

              return (
                <div
                  key={groupId}
                  className="pmx-row audio-row"
                  style={{ borderLeftColor: rep.color || '#10b981', borderLeftWidth: 3 }}
                  onClick={() => onOpenAudioClipSettings(rep.id)}
                >
                  <div className="pmx-left-cols">
                    <span className={`pmx-led secondary ${enabled ? 'on' : ''}`} />
                    <span className="pmx-idx">A{idx + 1}</span>

                    <select
                      className="pmx-mix-pill"
                      value={mix}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) =>
                        onUpdateAudioClipGroupMix(
                          groupId,
                          Number(e.target.value),
                          vol,
                          pan,
                          enabled
                        )
                      }
                      title="Канал микшера для аудиоклипа"
                    >
                      {mixerTracks.map((mt) => (
                        <option key={mt.id} value={mt.id}>
                          {mt.id === 0 ? 'M' : mt.is_send ? mt.name : mt.id}
                        </option>
                      ))}
                    </select>

                    <span
                      className="pmx-ch-name audio-name"
                      title={`${rep.name} (Клик: настройки клипа / Time-Stretch / Precomputed FX)`}
                    >
                      {rep.name}
                    </span>

                    <button
                      className="pmx-gear-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenAudioClipSettings(rep.id);
                      }}
                      title="Настройки аудиоклипа (Time Stretch, Pitch, Precomputed FX)"
                    >
                      ⚙
                    </button>

                    <button
                      className={`ms-btn mute ${!enabled ? 'active' : ''}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onUpdateAudioClipGroupMix(groupId, mix, vol, pan, !enabled);
                      }}
                      title="Mute аудиоклипа"
                    >
                      M
                    </button>

                    <input
                      type="range"
                      className="pmx-slim-slider"
                      style={
                        {
                          '--val': `${Math.min(100, Math.max(0, (vol / 1.5) * 100)).toFixed(1)}%`,
                        } as React.CSSProperties
                      }
                      min={0}
                      max={1.5}
                      step={0.01}
                      value={vol}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onUpdateAudioClipGroupMix(groupId, mix, 1.0, pan, enabled);
                      }}
                      onChange={(e) =>
                        onUpdateAudioClipGroupMix(
                          groupId,
                          mix,
                          Number(e.target.value),
                          pan,
                          enabled
                        )
                      }
                      title={`Громкость клипа: ${Math.round(vol * 100)}% (2×клик: 100%)`}
                    />

                    <button
                      className="pmx-del-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteAudioClipGroup(groupId);
                      }}
                      title="Удалить клип из Playlist"
                    >
                      ✕
                    </button>
                  </div>

                  <div
                    className="pmx-roll-thumb"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenAudioClipSettings(rep.id);
                    }}
                    title="Клик: открыть настройки аудиоклипа"
                  >
                    <MiniWaveThumb
                      peaksMin={rep.peaks_min}
                      peaksMax={rep.peaks_max}
                      color={rep.color || '#10b981'}
                    />
                    <span className="roll-thumb-badge">
                      🎵 {count > 1 ? `${count}× · ` : ''}
                      {modeLbl}
                    </span>
                  </div>
                </div>
              );
            })
          ))}

        {canAcceptDrop && (
          <div
            className={`matrix-new-drop ${hoverRowId === 'new' ? 'drop-highlight' : ''}`}
            onMouseEnter={() => setHoverRowId('new')}
            onMouseLeave={() => setHoverRowId(null)}
            onMouseUp={(e) => {
              if (e.button !== 0 || !activeDrag) return;
              setHoverRowId(null);
              if (activeDrag.kind === 'audio') {
                onDropSampleToChannel(activeDrag.path, null);
              } else if (activeDrag.kind === 'plugin' && activeDrag.isInstrument) {
                onDropPluginToChannel(null, activeDrag);
              }
            }}
          >
            + Отпусти сюда, чтобы создать новый канал для «
            {activeDrag?.kind === 'audio' ? activeDrag.label : activeDrag?.name}»
          </div>
        )}
      </div>
    </div>
  );
}