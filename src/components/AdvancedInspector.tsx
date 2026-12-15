import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  SHAPER_PRESETS,
  type ChannelStripConfig,
  type LastTouchedParam,
  type ModSourceKind,
  type ModTargetKind,
  type ModWire,
  type ShaperConfig,
  type ShaperPoint,
} from '../types/modulation';
import type { ChannelInfo, MixerTrackInfo } from '../types/audio';

interface AdvancedInspectorProps {
  collapsed: boolean;
  width: number;
  selectedMixerTrack: MixerTrackInfo | undefined;
  mixerTracks: MixerTrackInfo[];
  channels: ChannelInfo[];
  strip: ChannelStripConfig;
  wires: ModWire[];
  lastTouched: LastTouchedParam | null;
  onToggleCollapse: () => void;
  onUpdateStrip: (next: ChannelStripConfig) => void;
  onAddWire: (source: ModSourceKind, target: ModTargetKind, amount: number) => void;
  onUpdateWire: (id: number, amount: number, enabled: boolean) => void;
  onRemoveWire: (id: number) => void;
  onAutoDuck: (sourceMixerId: number) => void;
}

const SOURCES: { id: ModSourceKind; label: string; color: string }[] = [
  { id: 'Shaper1', label: 'Shaper 1', color: '#22d3ee' },
  { id: 'Shaper2', label: 'Shaper 2', color: '#38bdf8' },
  { id: 'PeakFollower', label: 'Peak (SC)', color: '#a855f7' },
  { id: 'MidiTrigger', label: 'MIDI Trig', color: '#f97316' },
  { id: 'Macro1', label: 'Macro 1', color: '#10b981' },
  { id: 'Macro2', label: 'Macro 2', color: '#eab308' },
];

function formatTargetLabel(t: ModTargetKind): string {
  switch (t.kind) {
    case 'StripVolume':
      return 'Strip Vol';
    case 'StripPan':
      return 'Strip Pan';
    case 'FilterCutoff':
      return 'Filter Cutoff';
    case 'FilterReso':
      return 'Filter Reso';
    case 'StereoWidth':
      return 'Stereo Width';
    case 'Drive':
      return 'Drive / Sat';
    case 'SendAmount':
      return `Send ${t.send_index + 1}`;
    case 'PluginParam':
      return `🎛 ${t.param_name}`;
  }
}

function targetKey(t: ModTargetKind): string {
  if (t.kind === 'SendAmount') return `Send_${t.send_index}`;
  if (t.kind === 'PluginParam') return `Plug_${t.instance_id}_${t.param_id}`;
  return t.kind;
}

function evalShaper(points: ShaperPoint[], phase: number): number {
  if (points.length === 0) return 0.5;
  if (points.length === 1 || phase <= points[0].x) return points[0].y;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (phase <= b.x) {
      const span = Math.max(1e-5, b.x - a.x);
      return a.y + (b.y - a.y) * ((phase - a.x) / span);
    }
  }
  return points[points.length - 1].y;
}

export function AdvancedInspector({
  collapsed,
  width,
  selectedMixerTrack,
  mixerTracks,
  channels,
  strip,
  wires,
  lastTouched,
  onToggleCollapse,
  onUpdateStrip,
  onAddWire,
  onUpdateWire,
  onRemoveWire,
  onAutoDuck,
}: AdvancedInspectorProps) {
  const [tab, setTab] = useState<'mod' | 'routing'>('mod');
  const [activeShaperIdx, setActiveShaperIdx] = useState<1 | 2>(1);
  const [previewOn, setPreviewOn] = useState(true);
  const [draggingPtIdx, setDraggingPtIdx] = useState<number | null>(null);
  const [patchingSource, setPatchingSource] = useState<ModSourceKind | null>(null);
  const [patchMouse, setPatchMouse] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [conflictRefMixer, setConflictRefMixer] = useState<number>(1);

  const curveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const conflictCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const matrixRef = useRef<HTMLDivElement | null>(null);
  const srcPortRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const dstPortRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const playheadRef = useRef(0);
  const isPlayingRef = useRef(false);
  const fftRef = useRef<Float32Array>(new Float32Array(64));
  const [cableCoords, setCableCoords] = useState<
    { wire: ModWire; x1: number; y1: number; x2: number; y2: number; color: string }[]
  >([]);

  const curShaper: ShaperConfig = activeShaperIdx === 1 ? strip.shaper1 : strip.shaper2;

  const setCurShaper = (next: ShaperConfig) => {
    onUpdateStrip(
      activeShaperIdx === 1 ? { ...strip, shaper1: next } : { ...strip, shaper2: next }
    );
  };

  useEffect(() => {
    return subscribeTelemetry((t) => {
      playheadRef.current = t.playheadBeats;
      isPlayingRef.current = t.isPlaying;
      if (t.fftBins.length === 64) {
        fftRef.current.set(t.fftBins);
      }
    });
  }, []);

  // Рендер редактора кривой Shaper/LFO (60-120 FPS с живой бегущей точкой)
  useEffect(() => {
    if (collapsed || tab !== 'mod') return;
    let raf = 0;

    const drawCurve = (nowMs: number) => {
      const canvas = curveCanvasRef.current;
      if (!canvas) {
        raf = requestAnimationFrame(drawCurve);
        return;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const w = canvas.width;
      const h = canvas.height;
      const pts = curShaper.points;

      ctx.fillStyle = '#0d1118';
      ctx.fillRect(0, 0, w, h);

      // Сетка 4x4
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 1;
      for (let i = 1; i < 4; i++) {
        const gx = (i / 4) * w;
        const gy = (i / 4) * h;
        ctx.beginPath();
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, h);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }

      if (pts.length > 0) {
        // Заливка под кривой
        const grad = ctx.createLinearGradient(0, 0, 0, h);
        grad.addColorStop(0, 'rgba(34, 211, 238, 0.28)');
        grad.addColorStop(1, 'rgba(34, 211, 238, 0.02)');

        ctx.beginPath();
        ctx.moveTo(pts[0].x * w, h);
        for (const p of pts) {
          ctx.lineTo(p.x * w, (1 - p.y) * (h - 12) + 6);
        }
        ctx.lineTo(pts[pts.length - 1].x * w, h);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        // Неоновая линия кривой
        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 2;
        ctx.beginPath();
        pts.forEach((p, idx) => {
          const px = p.x * w;
          const py = (1 - p.y) * (h - 12) + 6;
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.stroke();

        // Узловые точки
        pts.forEach((p, idx) => {
          const px = p.x * w;
          const py = (1 - p.y) * (h - 12) + 6;
          ctx.fillStyle = idx === draggingPtIdx ? '#fff' : '#22d3ee';
          ctx.beginPath();
          ctx.arc(px, py, idx === draggingPtIdx ? 5 : 3.8, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#082f49';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        });
      }

      // Живая бегущая точка Preview в такт музыке
      if (previewOn) {
        const phase = curShaper.sync_bpm
          ? (((isPlayingRef.current ? playheadRef.current : (nowMs / 1000) * (128 / 60)) /
              Math.max(0.0625, curShaper.sync_beats)) %
              1 +
              1) %
            1
          : ((nowMs / 1000) * curShaper.rate_hz) % 1;
        const val = evalShaper(pts, phase);
        const lx = phase * w;
        const ly = (1 - val) * (h - 12) + 6;

        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(lx, 0);
        ctx.lineTo(lx, h);
        ctx.stroke();

        ctx.fillStyle = '#f8fafc';
        ctx.beginPath();
        ctx.arc(lx, ly, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }

      raf = requestAnimationFrame(drawCurve);
    };

    raf = requestAnimationFrame(drawCurve);
    return () => cancelAnimationFrame(raf);
  }, [collapsed, tab, curShaper, previewOn, draggingPtIdx]);

  // Пересчёт координат SVG-кабелей между левыми и правыми портами
  const targets: ModTargetKind[] = [
    { kind: 'StripVolume' },
    { kind: 'StripPan' },
    { kind: 'FilterCutoff' },
    { kind: 'StereoWidth' },
    { kind: 'Drive' },
    ...(selectedMixerTrack?.routes ?? []).map((_, idx) => ({
      kind: 'SendAmount' as const,
      send_index: idx,
    })),
    ...(lastTouched
      ? [
          {
            kind: 'PluginParam' as const,
            instance_id: lastTouched.instance_id,
            param_id: lastTouched.param_id,
            param_name: lastTouched.param_name,
          },
        ]
      : []),
  ];

  useEffect(() => {
    if (collapsed || tab !== 'mod') return;
    const box = matrixRef.current;
    if (!box) return;
    const br = box.getBoundingClientRect();

    const next = wires
      .map((w) => {
        const sEl = srcPortRefs.current[w.source];
        const dEl = dstPortRefs.current[targetKey(w.target)];
        if (!sEl || !dEl) return null;
        const sr = sEl.getBoundingClientRect();
        const dr = dEl.getBoundingClientRect();
        const srcMeta = SOURCES.find((s) => s.id === w.source);
        return {
          wire: w,
          x1: sr.left + sr.width / 2 - br.left,
          y1: sr.top + sr.height / 2 - br.top,
          x2: dr.left + dr.width / 2 - br.left,
          y2: dr.top + dr.height / 2 - br.top,
          color: w.amount < 0 ? '#a855f7' : srcMeta?.color ?? '#22d3ee',
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    setCableCoords(next);
  }, [collapsed, tab, wires, width, selectedMixerTrack?.id, selectedMixerTrack?.routes.length, lastTouched]);

  // Рендер Conflict Detector на вкладке Routing & Strip
  useEffect(() => {
    if (collapsed || tab !== 'routing') return;
    let raf = 0;

    const drawConflict = () => {
      const c = conflictCanvasRef.current;
      if (!c) {
        raf = requestAnimationFrame(drawConflict);
        return;
      }
      const ctx = c.getContext('2d');
      if (!ctx) return;

      const w = c.width;
      const h = c.height;
      ctx.fillStyle = '#0c1018';
      ctx.fillRect(0, 0, w, h);

      const bins = fftRef.current;
      let maxLowEnergy = 0;
      let conflictFreq = 62;
      for (let i = 0; i < 20; i++) {
        if (bins[i] > maxLowEnergy) {
          maxLowEnergy = bins[i];
          conflictFreq = Math.round(20 * Math.pow(1000, i / 63));
        }
      }

      ctx.fillStyle = 'rgba(34, 211, 238, 0.35)';
      for (let i = 0; i < bins.length; i++) {
        const x = (i / (bins.length - 1)) * w;
        const bh = bins[i] * (h - 14);
        ctx.fillRect(x, h - bh, Math.max(2, w / bins.length - 1), bh);
      }

      if (maxLowEnergy > 0.25) {
        ctx.fillStyle = '#fbbf24';
        ctx.font = 'bold 10px Inter, sans-serif';
        ctx.fillText(`⚠ Пик саб-энергии: ~${conflictFreq} Hz`, 8, 13);
      } else {
        ctx.fillStyle = '#64748b';
        ctx.font = '10px Inter, sans-serif';
        ctx.fillText('Запусти Play для анализа спектра и конфликтов', 8, 13);
      }

      raf = requestAnimationFrame(drawConflict);
    };

    raf = requestAnimationFrame(drawConflict);
    return () => cancelAnimationFrame(raf);
  }, [collapsed, tab, conflictRefMixer]);

  if (collapsed) {
    return (
      <aside className="inspector-collapsed">
        <button className="browser-expand-btn" onClick={onToggleCollapse} title="Открыть Inspector (Alt+I)">
          ◀
        </button>
        <span className="browser-vertical-label">INSPECTOR</span>
      </aside>
    );
  }

  const handleCurvePointer = (e: React.MouseEvent<HTMLCanvasElement>, isDown: boolean) => {
    const canvas = curveCanvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const nx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const ny = Math.min(1, Math.max(0, 1 - (e.clientY - rect.top - 6) / (rect.height - 12)));

    if (isDown) {
      if (e.button === 2) {
        // ПКМ — удалить ближайшую точку (кроме крайних)
        let best = -1;
        let bestD = 0.08;
        curShaper.points.forEach((p, idx) => {
          if (idx === 0 || idx === curShaper.points.length - 1) return;
          const d = Math.hypot(p.x - nx, p.y - ny);
          if (d < bestD) {
            bestD = d;
            best = idx;
          }
        });
        if (best > 0) {
          setCurShaper({
            ...curShaper,
            points: curShaper.points.filter((_, i) => i !== best),
          });
        }
        return;
      }

      let hit = -1;
      let hitD = 0.08;
      curShaper.points.forEach((p, idx) => {
        const d = Math.hypot(p.x - nx, p.y - ny);
        if (d < hitD) {
          hitD = d;
          hit = idx;
        }
      });

      if (hit >= 0) {
        setDraggingPtIdx(hit);
      } else {
        const nextPts = [...curShaper.points, { x: nx, y: ny }].sort((a, b) => a.x - b.x);
        const newIdx = nextPts.findIndex((p) => p.x === nx && p.y === ny);
        setCurShaper({ ...curShaper, points: nextPts });
        setDraggingPtIdx(newIdx);
      }
      return;
    }

    if (draggingPtIdx === null || e.buttons !== 1) return;
    const pts = [...curShaper.points];
    const minX = draggingPtIdx === 0 ? 0 : pts[draggingPtIdx - 1].x + 0.01;
    const maxX = draggingPtIdx === pts.length - 1 ? 1 : pts[draggingPtIdx + 1].x - 0.01;
    pts[draggingPtIdx] = {
      x: draggingPtIdx === 0 ? 0 : draggingPtIdx === pts.length - 1 ? 1 : Math.min(maxX, Math.max(minX, nx)),
      y: ny,
    };
    setCurShaper({ ...curShaper, points: pts });
  };

  const routedIn = channels.filter((c) => c.mixer_track === selectedMixerTrack?.id);

  return (
    <aside className="inspector-panel" style={{ width }}>
      <div className="insp-header">
        <div className="insp-title-row">
          <span className="insp-icon">🎛</span>
          <b>Advanced Inspector</b>
        </div>
        <button className="collapse-btn" onClick={onToggleCollapse} title="Свернуть (Alt+I)">
          ▶
        </button>
      </div>

      <div className="insp-track-pill">
        <span className="track-dot" style={{ background: selectedMixerTrack?.color ?? '#22d3ee' }} />
        <span>{selectedMixerTrack?.name ?? 'Master'}</span>
      </div>

      <div className="insp-tabs">
        <button className={tab === 'mod' ? 'active' : ''} onClick={() => setTab('mod')}>
          Modulation
        </button>
        <button className={tab === 'routing' ? 'active' : ''} onClick={() => setTab('routing')}>
          Routing &amp; Strip
        </button>
      </div>

      {tab === 'mod' ? (
        <div className="insp-scroll">
          {/* 1. Shaper / LFO редактор */}
          <div className="insp-card">
            <div className="insp-card-hdr">
              <div className="pr-seg">
                <button
                  className={activeShaperIdx === 1 ? 'active' : ''}
                  onClick={() => setActiveShaperIdx(1)}
                >
                  Shaper 1
                </button>
                <button
                  className={activeShaperIdx === 2 ? 'active' : ''}
                  onClick={() => setActiveShaperIdx(2)}
                >
                  Shaper 2
                </button>
              </div>
              <label className="insp-check">
                <input
                  type="checkbox"
                  checked={previewOn}
                  onChange={(e) => setPreviewOn(e.target.checked)}
                />
                <span>Preview</span>
              </label>
            </div>

            <canvas
              ref={curveCanvasRef}
              width={290}
              height={110}
              className="shaper-canvas"
              onMouseDown={(e) => handleCurvePointer(e, true)}
              onMouseMove={(e) => handleCurvePointer(e, false)}
              onMouseUp={() => setDraggingPtIdx(null)}
              onMouseLeave={() => setDraggingPtIdx(null)}
              title="ЛКМ: поставить/тянуть точку · ПКМ: удалить точку"
            />

            <div className="shaper-presets">
              {Object.entries(SHAPER_PRESETS).map(([name, pts]) => (
                <button
                  key={name}
                  className="mini-action-btn"
                  onClick={() => setCurShaper({ ...curShaper, points: [...pts] })}
                >
                  {name}
                </button>
              ))}
            </div>

            <div className="shaper-params">
              <select
                className="pr-select"
                value={curShaper.sync_beats}
                onChange={(e) =>
                  setCurShaper({ ...curShaper, sync_bpm: true, sync_beats: Number(e.target.value) })
                }
              >
                <option value={0.25}>1/16 Beat</option>
                <option value={0.5}>1/8 Beat</option>
                <option value={1}>1/4 Pump</option>
                <option value={2}>1/2 Bar</option>
                <option value={4}>1 Bar</option>
                <option value={16}>4 Bars</option>
              </select>

              <label className="mini-slider">
                <span>Smooth</span>
                <input
                  type="range"
                  min={0}
                  max={0.95}
                  step={0.01}
                  value={curShaper.smooth}
                  onChange={(e) => setCurShaper({ ...curShaper, smooth: Number(e.target.value) })}
                />
              </label>
            </div>
          </div>

          {/* 2. Macro 1-2 + Last Touched VST/CLAP */}
          <div className="insp-card">
            <div className="macro-row">
              <label className="mini-slider">
                <span>Macro 1 ({Math.round(strip.macro1 * 100)}%)</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={strip.macro1}
                  onChange={(e) => onUpdateStrip({ ...strip, macro1: Number(e.target.value) })}
                />
              </label>
              <label className="mini-slider">
                <span>Macro 2 ({Math.round(strip.macro2 * 100)}%)</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={strip.macro2}
                  onChange={(e) => onUpdateStrip({ ...strip, macro2: Number(e.target.value) })}
                />
              </label>
            </div>

            <div className="last-touched-bar">
              <span className="lt-text">
                {lastTouched
                  ? `🎛 ${lastTouched.plugin_name}: ${lastTouched.param_name}`
                  : '🎛 Покрути любую ручку в VST3 / CLAP'}
              </span>
              {lastTouched && (
                <button
                  className="mini-file-btn"
                  onClick={() =>
                    onAddWire(
                      activeShaperIdx === 1 ? 'Shaper1' : 'Shaper2',
                      {
                        kind: 'PluginParam',
                        instance_id: lastTouched.instance_id,
                        param_id: lastTouched.param_id,
                        param_name: lastTouched.param_name,
                      },
                      0.5
                    )
                  }
                >
                  + Link
                </button>
              )}
            </div>
          </div>

          {/* 3. Визуальная матрица кабелей (как на скрине!) */}
          <div
            ref={matrixRef}
            className="insp-card cable-matrix"
            onMouseMove={(e) => {
              if (!patchingSource || !matrixRef.current) return;
              const r = matrixRef.current.getBoundingClientRect();
              setPatchMouse({ x: e.clientX - r.left, y: e.clientY - r.top });
            }}
            onMouseUp={() => setPatchingSource(null)}
          >
            <div className="cable-col">
              <div className="cable-col-hdr">Sources (Тяни →)</div>
              {SOURCES.map((s) => (
                <div
                  key={s.id}
                  className="cable-node src"
                  onMouseDown={(e) => {
                    if (!matrixRef.current) return;
                    const r = matrixRef.current.getBoundingClientRect();
                    setPatchingSource(s.id);
                    setPatchMouse({ x: e.clientX - r.left, y: e.clientY - r.top });
                  }}
                >
                  <span style={{ color: s.color }}>{s.label}</span>
                  <div
                    ref={(el) => {
                      srcPortRefs.current[s.id] = el;
                    }}
                    className="cable-port"
                    style={{ borderColor: s.color }}
                  />
                </div>
              ))}
            </div>

            <div className="cable-col">
              <div className="cable-col-hdr">Targets</div>
              {targets.map((t) => {
                const k = targetKey(t);
                return (
                  <div
                    key={k}
                    className={`cable-node dst ${patchingSource ? 'ready' : ''}`}
                    onMouseUp={() => {
                      if (!patchingSource) return;
                      onAddWire(patchingSource, t, patchingSource === 'PeakFollower' ? -0.75 : 0.5);
                      setPatchingSource(null);
                    }}
                  >
                    <div
                      ref={(el) => {
                        dstPortRefs.current[k] = el;
                      }}
                      className="cable-port"
                    />
                    <span className="cable-dst-label">{formatTargetLabel(t)}</span>
                  </div>
                );
              })}
            </div>

            {/* SVG-кабели поверх матрицы */}
            <svg className="cable-svg-layer">
              {cableCoords.map(({ wire, x1, y1, x2, y2, color }) => {
                const cx1 = x1 + (x2 - x1) * 0.45;
                const cx2 = x2 - (x2 - x1) * 0.45;
                const mx = (x1 + x2) / 2;
                const my = (y1 + y2) / 2;
                return (
                  <g key={wire.id} opacity={wire.enabled ? 1 : 0.35}>
                    <path
                      d={`M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`}
                      fill="none"
                      stroke={color}
                      strokeWidth={2.2}
                    />
                    <circle
                      cx={mx}
                      cy={my}
                      r={7}
                      fill="#12161f"
                      stroke={color}
                      strokeWidth={2}
                      style={{ pointerEvents: 'all', cursor: 'ns-resize' }}
                      onWheel={(e) => {
                        e.stopPropagation();
                        const next = Math.max(-1, Math.min(1, wire.amount + (e.deltaY < 0 ? 0.08 : -0.08)));
                        onUpdateWire(wire.id, next, wire.enabled);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        onRemoveWire(wire.id);
                      }}
                    >
                      <title>{`Depth: ${Math.round(wire.amount * 100)}% (Колесо: изменить · ПКМ: удалить)`}</title>
                    </circle>
                  </g>
                );
              })}

              {patchingSource && srcPortRefs.current[patchingSource] && matrixRef.current && (() => {
                const sr = srcPortRefs.current[patchingSource]!.getBoundingClientRect();
                const br = matrixRef.current!.getBoundingClientRect();
                const x1 = sr.left + sr.width / 2 - br.left;
                const y1 = sr.top + sr.height / 2 - br.top;
                return (
                  <path
                    d={`M ${x1} ${y1} L ${patchMouse.x} ${patchMouse.y}`}
                    stroke="#22d3ee"
                    strokeWidth={2}
                    strokeDasharray="4 3"
                    fill="none"
                  />
                );
              })()}
            </svg>
          </div>
        </div>
      ) : (
        <div className="insp-scroll">
          {/* Вкладка 2: Routing & Channel Strip */}
          <div className="insp-card">
            <div className="insp-card-hdr">
              <b>Channel Strip (0 ms)</b>
              <label className="insp-check">
                <input
                  type="checkbox"
                  checked={strip.mono_bass}
                  onChange={(e) => onUpdateStrip({ ...strip, mono_bass: e.target.checked })}
                />
                <span>Mono Bass &lt;120Hz</span>
              </label>
            </div>

            <div className="strip-controls">
              <div className="insp-card-hdr">
                <label className="insp-check">
                  <input
                    type="checkbox"
                    checked={strip.filter_enabled}
                    onChange={(e) => onUpdateStrip({ ...strip, filter_enabled: e.target.checked })}
                  />
                  <span>SVF Filter</span>
                </label>
                <div className="pr-seg">
                  <button
                    className={!strip.filter_is_hp ? 'active' : ''}
                    onClick={() => onUpdateStrip({ ...strip, filter_is_hp: false })}
                  >
                    LP
                  </button>
                  <button
                    className={strip.filter_is_hp ? 'active' : ''}
                    onClick={() => onUpdateStrip({ ...strip, filter_is_hp: true })}
                  >
                    HP
                  </button>
                </div>
              </div>

              <label className="mini-slider">
                <span>Cutoff: {Math.round(strip.filter_cutoff)} Hz</span>
                <input
                  type="range"
                  min={25}
                  max={20000}
                  step={5}
                  value={strip.filter_cutoff}
                  onChange={(e) => onUpdateStrip({ ...strip, filter_cutoff: Number(e.target.value) })}
                />
              </label>

              <label className="mini-slider">
                <span>Width: {Math.round(strip.stereo_width * 100)}%</span>
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.02}
                  value={strip.stereo_width}
                  onChange={(e) => onUpdateStrip({ ...strip, stereo_width: Number(e.target.value) })}
                />
              </label>

              <label className="mini-slider">
                <span>Drive: {Math.round(strip.drive * 100)}%</span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={strip.drive}
                  onChange={(e) => onUpdateStrip({ ...strip, drive: Number(e.target.value) })}
                />
              </label>
            </div>
          </div>

          <div className="insp-card">
            <div className="insp-card-hdr">
              <b>Track Routing</b>
            </div>
            <div className="routing-flow">
              <div className="rf-pill">
                IN: {routedIn.length > 0 ? routedIn.map((c) => c.name).join(', ') : 'None / Bus'}
              </div>
              <div className="rf-arrow">↓</div>
              <div className="rf-pill center">{selectedMixerTrack?.name} + Strip + FX</div>
              <div className="rf-arrow">↓</div>
              <div className="rf-pill">
                OUT:{' '}
                {(selectedMixerTrack?.routes ?? [])
                  .filter((r) => r.enabled)
                  .map((r) => mixerTracks.find((m) => m.id === r.target_id)?.name ?? `Tr ${r.target_id}`)
                  .join(', ') || 'No output'}
              </div>
            </div>
          </div>

          <div className="insp-card">
            <div className="insp-card-hdr">
              <b>FFT Conflict Detector</b>
              <select
                className="pr-select"
                value={conflictRefMixer}
                onChange={(e) => setConflictRefMixer(Number(e.target.value))}
              >
                {mixerTracks
                  .filter((m) => m.id !== selectedMixerTrack?.id)
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      vs {m.name}
                    </option>
                  ))}
              </select>
            </div>
            <canvas ref={conflictCanvasRef} width={290} height={68} className="shaper-canvas" />
            <button
              className="open-ui-btn"
              onClick={() => onAutoDuck(conflictRefMixer)}
              title="Создать автоматический сайдчейн-провод от выбранного канала"
            >
              ⚡ Auto Sidechain Duck
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}