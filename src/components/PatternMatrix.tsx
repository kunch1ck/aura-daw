import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  getPatternAutoLengthBeats,
  MixerTrackInfo,
  type BuiltinSource,
  type ChannelInfo,
  type DragPayload,
  type PatternData,
  type PianoNote,
} from '../types/audio';


interface PatternMatrixProps {
  channels: ChannelInfo[];
  pattern: PatternData | undefined;
  selectedChannelId: number;
  activeDrag: DragPayload | null;
  mixerTracks: MixerTrackInfo[];
  onSelectChannel: (ch: ChannelInfo) => void;
  onOpenChannelPlugin: (instanceId: number) => void;
  onOpenPianoRoll: (channelId: number) => void;
  onUpdateChannelNotes: (patternId: number, channelId: number, notes: PianoNote[]) => void;
  onUpdateChannelMix: (ch: ChannelInfo, patch: Partial<ChannelInfo>) => void;
  onAddChannel: (name: string, source: BuiltinSource) => void;
  onDeleteChannel: (channelId: number) => void;
  onDropSampleToChannel: (path: string, channelId: number | null) => void;
  onDropPluginToChannel: (
    channelId: number | null,
    plug: Extract<DragPayload, { kind: 'plugin' }>
  ) => void;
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
    ctx.fillStyle = '#0f141e';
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

  return <canvas ref={canvasRef} width={360} height={24} className="mini-notes-canvas" />;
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

export function PatternMatrix({
  channels,
  pattern,
  selectedChannelId,
  activeDrag,
  mixerTracks,
  onSelectChannel,
  onOpenChannelPlugin,
  onOpenPianoRoll,
  onUpdateChannelNotes,
  onUpdateChannelMix,
  onAddChannel,
  onDeleteChannel,
  onDropSampleToChannel,
  onDropPluginToChannel,
}: PatternMatrixProps) {
  const stepLedRefs = useRef<(HTMLDivElement | null)[]>([]);
  const chMeterRefs = useRef<(HTMLDivElement | null)[]>([]);
  const nextIdRef = useRef(5000);
  const [hoverRowId, setHoverRowId] = useState<number | 'new' | null>(null);

  const canAcceptDrop =
    activeDrag?.kind === 'audio' ||
    (activeDrag?.kind === 'plugin' && activeDrag.isInstrument);

  useEffect(() => {
    if (!canAcceptDrop) setHoverRowId(null);
  }, [canAcceptDrop]);

  useEffect(() => {
    return subscribeTelemetry((data) => {
      for (let i = 0; i < 16; i++) {
        const el = stepLedRefs.current[i];
        if (el) {
          if (i === data.currentStep) el.classList.add('current');
          else el.classList.remove('current');
        }
      }
      for (let c = 0; c < chMeterRefs.current.length; c++) {
        const bar = chMeterRefs.current[c];
        if (bar && c < data.channelPeaks.length) {
          const pct = Math.min(100, data.channelPeaks[c] * 100);
          bar.style.width = `${pct.toFixed(1)}%`;
        }
      }
    });
  }, []);

  if (!pattern) {
    return <div className="empty-hint">Нет активного паттерна</div>;
  }

  const patLen = getPatternAutoLengthBeats(pattern);

  const toggleStepNote = (ch: ChannelInfo, stepIdx: number, notes: PianoNote[]) => {
    const beat = stepIdx * 0.25;
    const existing = notes.find(
      (n) => n.key === ch.default_note && Math.abs(n.start_beat - beat) < 0.02
    );
    const nextNotes = existing
      ? notes.filter((n) => n.id !== existing.id)
      : [
          ...notes,
          {
            id: nextIdRef.current++,
            start_beat: beat,
            duration: 0.25,
            key: ch.default_note,
            velocity: 0.85,
          },
        ];
    onUpdateChannelNotes(pattern.id, ch.id, nextNotes);
  };

  return (
    <div id="aura-matrix-dropzone" className="matrix-root">
      <div className="matrix-toolbar">
        <div className="matrix-actions">
          <button className="mini-action-btn" onClick={() => onAddChannel('Synth Channel', 'MiniSynth')}>
            + Synth
          </button>
          <button className="mini-action-btn" onClick={() => onAddChannel('Drum Channel', 'Kick')}>
            + Drum
          </button>
          <span className="pat-badge-mini" style={{ borderColor: pattern.color }}>
            {pattern.name} ({patLen / 4}b)
          </span>
        </div>

        <div className="matrix-steps-header">
          {Array.from({ length: 16 }, (_, i) => (
            <div
              key={i}
              ref={(el) => {
                stepLedRefs.current[i] = el;
              }}
              className={`step-num ${i % 4 === 0 ? 'beat-start' : ''}`}
            >
              {i + 1}
            </div>
          ))}
        </div>
      </div>

      <div className="matrix-rows">
        {channels.map((ch) => {
          const isSelected = ch.id === selectedChannelId;
          const isDropHover = canAcceptDrop && hoverRowId === ch.id;
          const notes = pattern.channel_notes[ch.id] ?? [];
          const showSteps = isSimpleStepGrid(notes, ch.default_note);

          return (
            <div
              key={ch.id}
              className={`matrix-row ${isSelected ? 'selected' : ''} ${
                isDropHover ? 'drop-highlight' : ''
              }`}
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
              <div className="track-left">
                <span className="track-dot" style={{ background: ch.color }} />

                <select
                  className="mixer-route-badge"
                  value={ch.mixer_track}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => onUpdateChannelMix(ch, { mixer_track: Number(e.target.value) })}
                  title="Направить в канал Микшера"
                >
                  {mixerTracks.map((mt) => (
                    <option key={mt.id} value={mt.id}>
                      {mt.id === 0 ? 'M' : mt.is_send ? mt.name : mt.id}
                    </option>
                  ))}
                </select>

                <div
                  className="track-name-col"
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (ch.instrument_id !== null) onOpenChannelPlugin(ch.instrument_id);
                  }}
                  title={
                    ch.instrument_id !== null
                      ? '2×клик: открыть окно плагина'
                      : ch.sample_path ?? ch.name
                  }
                >
                  <span className="track-name">
                    {isDropHover
                      ? `⇄ Заменить на: ${activeDrag?.kind === 'audio' ? activeDrag.label : activeDrag?.name}`
                      : ch.instrument_name
                        ? `🔌 ${ch.name}`
                        : ch.sample_path
                          ? `🎵 ${ch.name}`
                          : ch.name}
                  </span>
                  <div className="track-meter-bg">
                    <div
                      ref={(el) => {
                        chMeterRefs.current[ch.id] = el;
                      }}
                      className="track-meter-fill"
                      style={{ background: ch.color }}
                    />
                  </div>
                </div>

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
                  className="track-vol-slider"
                  min={0}
                  max={1.2}
                  step={0.01}
                  value={ch.volume}
                  onClick={(e) => e.stopPropagation()}
                  onChange={(e) => onUpdateChannelMix(ch, { volume: Number(e.target.value) })}
                />

                {channels.length > 1 && (
                  <button
                    className="ch-del-btn"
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
                  className="step-grid"
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onOpenPianoRoll(ch.id);
                  }}
                  title="Клик: шаг · 2×клик: открыть Piano Roll (F7)"
                >
                  {Array.from({ length: 16 }, (_, stepIdx) => {
                    const groupAlt = Math.floor(stepIdx / 4) % 2 === 1;
                    const active = notes.some(
                      (n) =>
                        n.key === ch.default_note && Math.abs(n.start_beat - stepIdx * 0.25) < 0.02
                    );
                    return (
                      <button
                        key={stepIdx}
                        className={`step-btn ${groupAlt ? 'alt' : ''} ${active ? 'on' : ''}`}
                        style={
                          active
                            ? { backgroundColor: ch.color, borderColor: ch.color }
                            : undefined
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleStepNote(ch, stepIdx, notes);
                        }}
                      />
                    );
                  })}
                </div>
              ) : (
                <div
                  className="roll-thumb-wrap"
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
                  <MiniNotesThumb notes={notes} lengthBeats={patLen} color={ch.color} />
                  <span className="roll-thumb-badge">🎹 {notes.length} notes · 2×click</span>
                </div>
              )}
            </div>
          );
        })}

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
            + Отпусти сюда, чтобы создать новый канал для «{activeDrag?.kind === 'audio' ? activeDrag.label : activeDrag?.name}»
          </div>
        )}
      </div>
    </div>
  );
}