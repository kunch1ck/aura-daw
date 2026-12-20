import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import {
  defaultMasterPolishConfig,
  defaultSidechainConfig,
  defaultTremoloConfig,
  SHAPER_PRESETS,
  type ChannelStripConfig,
  type LastTouchedParam,
  type MasterPolishConfig,
  type ModSourceKind,
  type ModTargetKind,
  type ModWire,
  type ShaperConfig,
  type ShaperPoint,
  type SidechainDuckConfig,
  type SidechainMode,
  type TremoloConfig,
  type TremoloShape,
} from '../types/modulation';
import type { AutomationTarget, ChannelInfo, MixerTrackInfo } from '../types/audio';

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
  onCreateAutomation: (name: string, target: AutomationTarget, initialValue?: number) => void;
}

const SOURCES: { id: ModSourceKind; label: string; color: string }[] = [
  { id: 'Shaper1', label: 'Shaper 1', color: '#38bdf8' },
  { id: 'Shaper2', label: 'Shaper 2', color: '#818cf8' },
  { id: 'PeakFollower', label: 'Peak (SC)', color: '#a855f7' },
  { id: 'MidiTrigger', label: 'MIDI Trig', color: '#f97316' },
  { id: 'Macro1', label: 'Macro 1', color: '#22c55e' },
  { id: 'Macro2', label: 'Macro 2', color: '#eab308' },
];

const SC_BAND_FREQS = [48, 88, 160, 310, 850, 2600];

const SYNC_OPTIONS: { value: number; label: string }[] = [
  { value: 0.0625, label: '1/64' },
  { value: 0.125, label: '1/32' },
  { value: 0.166667, label: '1/16T' },
  { value: 0.25, label: '1/16' },
  { value: 0.333333, label: '1/8T' },
  { value: 0.5, label: '1/8' },
  { value: 0.666667, label: '1/4T' },
  { value: 1, label: '1/4' },
  { value: 2, label: '1/2' },
  { value: 4, label: '1 Bar' },
  { value: 8, label: '2 Bars' },
  { value: 16, label: '4 Bars' },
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

function evalShaper(points: ShaperPoint[], phase: number, phaseOffset = 0): number {
  if (points.length === 0) return 0.5;
  const p = (((phase + phaseOffset) % 1) + 1) % 1;
  if (points.length === 1 || p <= points[0].x) return points[0].y;
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (p <= b.x) {
      const span = Math.max(1e-5, b.x - a.x);
      return a.y + (b.y - a.y) * ((p - a.x) / span);
    }
  }
  return points[points.length - 1].y;
}

function freqToX(freq: number, w: number): number {
  return (Math.log10(Math.max(20, Math.min(20000, freq)) / 20) / 3) * w;
}

function IconInspector() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" style={{ color: '#94a3b8' }}>
      <path
        d="M2.5 4h11M2.5 8h11M2.5 12h11"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <circle cx="5.5" cy="4" r="1.4" fill="#22d3ee" />
      <circle cx="10.5" cy="8" r="1.4" fill="#a855f7" />
      <circle cx="7" cy="12" r="1.4" fill="#22c55e" />
    </svg>
  );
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
  onCreateAutomation,
}: AdvancedInspectorProps) {
  const [tab, setTab] = useState<'mod' | 'routing'>('mod');
  const [modMatrixOpen, setModMatrixOpen] = useState(true);
  const [scExpanded, setScExpanded] = useState(false);
  const [tremExpanded, setTremExpanded] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(true);
  const [activeShaperIdx, setActiveShaperIdx] = useState<1 | 2>(1);
  const [previewOn, setPreviewOn] = useState(true);
  const [draggingPtIdx, setDraggingPtIdx] = useState<number | null>(null);
  const [patchingSource, setPatchingSource] = useState<ModSourceKind | null>(null);
  const [patchMouse, setPatchMouse] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [hoveredWireId, setHoveredWireId] = useState<number | null>(null);
  const [scrubWireId, setScrubWireId] = useState<number | null>(null);
  const [conflictRefMixer, setConflictRefMixer] = useState<number>(1);

  const curveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const conflictCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const matrixRef = useRef<HTMLDivElement | null>(null);
  const cableSvgRef = useRef<SVGSVGElement | null>(null);
  const srcPortRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const dstPortRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const wiresRef = useRef(wires);
  wiresRef.current = wires;
  const onUpdateWireRef = useRef(onUpdateWire);
  onUpdateWireRef.current = onUpdateWire;

  const playheadRef = useRef(0);
  const isPlayingRef = useRef(false);
  const fftRef = useRef<Float32Array>(new Float32Array(64));
  const scLiveRef = useRef<{ hz: number; grDb: number; bands: number[] }>({
    hz: 62,
    grDb: 0,
    bands: [0, 0, 0, 0, 0, 0],
  });

  const pendingStripRef = useRef<ChannelStripConfig | null>(null);
  const stripRafRef = useRef<number | null>(null);

  const [cableCoords, setCableCoords] = useState<
    { wire: ModWire; x1: number; y1: number; x2: number; y2: number; color: string }[]
  >([]);

  const sc: SidechainDuckConfig = strip.sidechain ?? defaultSidechainConfig();
  const trem: TremoloConfig = strip.tremolo ?? defaultTremoloConfig();
  const mp: MasterPolishConfig = strip.master_polish ?? defaultMasterPolishConfig();
  const curShaper: ShaperConfig = activeShaperIdx === 1 ? strip.shaper1 : strip.shaper2;

  const scSources = mixerTracks.filter((m) => m.id > 0 && m.id !== selectedMixerTrack?.id);
  const effectiveScSource = scSources.some((m) => m.id === sc.source_mixer)
    ? sc.source_mixer
    : (scSources[0]?.id ?? 0);

  const pushStripThrottled = (next: ChannelStripConfig) => {
    pendingStripRef.current = next;
    if (stripRafRef.current === null) {
      stripRafRef.current = requestAnimationFrame(() => {
        stripRafRef.current = null;
        if (pendingStripRef.current) {
          const payload = pendingStripRef.current;
          pendingStripRef.current = null;
          onUpdateStrip(payload);
        }
      });
    }
  };

  const updateSc = (patch: Partial<SidechainDuckConfig>, immediate = false) => {
    const nextSource = patch.source_mixer ?? effectiveScSource;
    const next: ChannelStripConfig = {
      ...strip,
      sidechain: { ...sc, source_mixer: nextSource, ...patch },
    };
    if (immediate) onUpdateStrip(next);
    else pushStripThrottled(next);
  };

  const updateTrem = (patch: Partial<TremoloConfig>, immediate = false) => {
    const next: ChannelStripConfig = {
      ...strip,
      tremolo: { ...trem, ...patch },
    };
    if (immediate) onUpdateStrip(next);
    else pushStripThrottled(next);
  };

  const updateMp = (patch: Partial<MasterPolishConfig>, immediate = false) => {
    const next: ChannelStripConfig = {
      ...strip,
      master_polish: { ...mp, ...patch },
    };
    if (immediate) onUpdateStrip(next);
    else pushStripThrottled(next);
  };

  const setCurShaper = (next: ShaperConfig, immediate = false) => {
    const updated =
      activeShaperIdx === 1 ? { ...strip, shaper1: next } : { ...strip, shaper2: next };
    if (immediate) onUpdateStrip(updated);
    else pushStripThrottled(updated);
  };

  useEffect(() => {
    return subscribeTelemetry((t) => {
      playheadRef.current = t.playheadBeats;
      isPlayingRef.current = t.isPlaying;
      if (t.fftBins.length === 64) fftRef.current.set(t.fftBins);
      if (t.scBandCuts && t.scBandCuts.length >= 6) {
        scLiveRef.current.hz = t.scTrackedHz || 62;
        scLiveRef.current.grDb = t.scTotalGrDb || 0;
        for (let i = 0; i < 6; i++) scLiveRef.current.bands[i] = t.scBandCuts[i];
      }
    });
  }, []);

  // Нативный non-passive wheel listener на SVG-проводах — блокирует скролл списка намертво!
  useEffect(() => {
    const svg = cableSvgRef.current;
    if (!svg) return;

    const onNativeWheel = (e: WheelEvent) => {
      const hitEl = (e.target as Element | null)?.closest?.('[data-wire-id]');
      if (!hitEl) return;
      const wireId = Number(hitEl.getAttribute('data-wire-id'));
      const wire = wiresRef.current.find((w) => w.id === wireId);
      if (!wire) return;

      e.preventDefault();
      e.stopPropagation();

      const step = e.deltaY < 0 ? 0.05 : -0.05;
      const next = Math.round(Math.max(-1, Math.min(1, wire.amount + step)) * 100) / 100;
      onUpdateWireRef.current(wire.id, next, wire.enabled);
      setHoveredWireId(wire.id);
    };

    svg.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => svg.removeEventListener('wheel', onNativeWheel);
  }, [collapsed, tab, modMatrixOpen]);

  // Живая визуализация частотного выреза Sidechain Carve
  useEffect(() => {
    if (collapsed || tab !== 'mod' || !scExpanded) return;
    let raf = 0;

    const drawSc = () => {
      const c = scCanvasRef.current;
      if (!c) {
        raf = requestAnimationFrame(drawSc);
        return;
      }
      const ctx = c.getContext('2d');
      if (!ctx) return;

      const w = c.width;
      const h = c.height;
      ctx.fillStyle = '#0d1016';
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
      ctx.lineWidth = 1;
      for (const f of [40, 80, 150, 300, 1000, 3000]) {
        const x = freqToX(f, w);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }

      const bins = fftRef.current;
      ctx.fillStyle = 'rgba(34, 211, 238, 0.16)';
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let i = 0; i < bins.length; i++) {
        ctx.lineTo((i / (bins.length - 1)) * w, h - bins[i] * (h * 0.85));
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fill();

      const topY = 12;
      ctx.strokeStyle = sc.enabled ? '#f59e0b' : '#475569';
      ctx.lineWidth = 2;
      ctx.beginPath();

      for (let px = 0; px <= w; px += 3) {
        const freq = 20 * Math.pow(1000, px / w);
        let cutDb = 0;
        if (sc.enabled) {
          if (sc.mode === 'AutoFreqCarve') {
            const dOct = Math.log2(freq / Math.max(25, scLiveRef.current.hz));
            const shape = Math.exp(-dOct * dOct * sc.q * 3.5);
            const clickOct = Math.log2(freq / 2600);
            const clickShape = Math.exp(-clickOct * clickOct * 2.5);
            cutDb = scLiveRef.current.bands[0] * shape + scLiveRef.current.bands[5] * clickShape;
          } else if (sc.mode === 'SpectralBands') {
            for (let b = 0; b < 6; b++) {
              const dOct = Math.log2(freq / SC_BAND_FREQS[b]);
              cutDb += scLiveRef.current.bands[b] * Math.exp(-dOct * dOct * sc.q * 3.2);
            }
          } else {
            cutDb = scLiveRef.current.grDb;
          }
        }
        const py = topY + Math.min(h - topY - 4, (-cutDb / 30) * (h - topY - 6));
        if (px === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();

      ctx.font = '600 10px Inter, sans-serif';
      if (sc.enabled) {
        const kx = freqToX(scLiveRef.current.hz, w);
        if (sc.mode === 'AutoFreqCarve') {
          ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
          ctx.beginPath();
          ctx.moveTo(kx, topY);
          ctx.lineTo(kx, h);
          ctx.stroke();
        }
        ctx.fillStyle = scLiveRef.current.grDb < -0.5 ? '#fbbf24' : '#94a3b8';
        ctx.fillText(
          sc.mode === 'AutoFreqCarve'
            ? `Kick ~${Math.round(scLiveRef.current.hz)} Hz · Cut ${scLiveRef.current.grDb.toFixed(1)} dB`
            : `Carve: ${scLiveRef.current.grDb.toFixed(1)} dB`,
          6,
          11
        );
      } else {
        ctx.fillStyle = '#64748b';
        ctx.fillText('Sidechain Carve выключен', 6, 11);
      }

      raf = requestAnimationFrame(drawSc);
    };

    raf = requestAnimationFrame(drawSc);
    return () => cancelAnimationFrame(raf);
  }, [collapsed, tab, scExpanded, sc.enabled, sc.mode, sc.q]);

  // Рендер редактора кривой Shaper/LFO (стиль 1-в-1 со скрином!)
  useEffect(() => {
    if (collapsed || tab !== 'mod' || !modMatrixOpen) return;
let raf = 0;
    let drawnOnce = false;

    const drawCurve = (nowMs: number) => {
      if (drawnOnce && draggingPtIdx === null && (!previewOn || !isPlayingRef.current)) {
        raf = requestAnimationFrame(drawCurve);
        return;
      }
      drawnOnce = true;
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

      ctx.fillStyle = '#10141b';
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = 'rgba(255,255,255,0.05)';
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
        const grad = ctx.createLinearGradient(0, 0, 0, h);
        grad.addColorStop(0, 'rgba(34, 211, 238, 0.25)');
        grad.addColorStop(1, 'rgba(34, 211, 238, 0.01)');

        ctx.beginPath();
        ctx.moveTo(pts[0].x * w, h);
        for (const p of pts) {
          ctx.lineTo(p.x * w, (1 - p.y) * (h - 14) + 7);
        }
        ctx.lineTo(pts[pts.length - 1].x * w, h);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        ctx.beginPath();
        pts.forEach((p, idx) => {
          const px = p.x * w;
          const py = (1 - p.y) * (h - 14) + 7;
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.strokeStyle = 'rgba(56, 214, 245, 0.22)';
        ctx.lineWidth = 5;
        ctx.stroke();

        ctx.strokeStyle = '#38d6f5';
        ctx.lineWidth = 2;
        ctx.stroke();

        pts.forEach((p, idx) => {
          const px = p.x * w;
          const py = (1 - p.y) * (h - 14) + 7;
          ctx.fillStyle = idx === draggingPtIdx ? '#ffffff' : '#67e8f9';
          ctx.beginPath();
          ctx.arc(px, py, idx === draggingPtIdx ? 5 : 3.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#0e1726';
          ctx.lineWidth = 1.2;
          ctx.stroke();
        });
      }

      if (previewOn) {
        const basePhase = curShaper.sync_bpm
          ? (((isPlayingRef.current ? playheadRef.current : (nowMs / 1000) * (128 / 60)) /
              Math.max(0.03125, curShaper.sync_beats)) %
              1 +
              1) %
            1
          : ((nowMs / 1000) * curShaper.rate_hz) % 1;
        const val = evalShaper(pts, basePhase, curShaper.phase_offset);
        const lx = basePhase * w;
        const ly = (1 - val) * (h - 14) + 7;

        ctx.strokeStyle = 'rgba(255,255,255,0.22)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(lx, 0);
        ctx.lineTo(lx, h);
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(lx, ly, 4, 0, Math.PI * 2);
        ctx.fill();
      }

      raf = requestAnimationFrame(drawCurve);
    };

    raf = requestAnimationFrame(drawCurve);
    return () => cancelAnimationFrame(raf);
  }, [collapsed, tab, modMatrixOpen, curShaper, previewOn, draggingPtIdx]);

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
            base_value: lastTouched.value,
          },
        ]
      : []),
  ];

  // Пересчёт координат SVG-кабелей
  useEffect(() => {
    if (collapsed || tab !== 'mod' || !modMatrixOpen) return;
    const box = matrixRef.current;
    if (!box) return;

    const recalc = () => {
      const b = matrixRef.current;
      if (!b) return;
      const br = b.getBoundingClientRect();
      const next = wires
        .map((w) => {
          const sEl = srcPortRefs.current[w.source];
          const dEl = dstPortRefs.current[targetKey(w.target)];
          if (!sEl || !dEl) return null;
          const sr = sEl.getBoundingClientRect();
          const dr = dEl.getBoundingClientRect();
          const srcMeta = SOURCES.find((s) => s.id === w.source);
          const col =
            w.amount < 0
              ? '#8b5cf6'
              : w.source === 'Macro1' || w.source === 'Macro2'
                ? '#22c55e'
                : srcMeta?.color ?? '#38bdf8';
          return {
            wire: w,
            x1: sr.left + sr.width / 2 - br.left,
            y1: sr.top + sr.height / 2 - br.top,
            x2: dr.left + dr.width / 2 - br.left,
            y2: dr.top + dr.height / 2 - br.top,
            color: col,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      setCableCoords(next);
    };

    const raf = requestAnimationFrame(recalc);
    const ro = new ResizeObserver(() => requestAnimationFrame(recalc));
    ro.observe(box);

    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [
    collapsed,
    tab,
    modMatrixOpen,
    wires,
    width,
    scExpanded,
    tremExpanded,
    advancedOpen,
    selectedMixerTrack?.id,
    selectedMixerTrack?.routes?.length,
    lastTouched,
  ]);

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
      ctx.fillStyle = '#0d1016';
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
      <aside
        className="inspector-collapsed"
        onContextMenu={(e) => e.preventDefault()}
      >
        <button
          className="browser-expand-btn"
          onClick={onToggleCollapse}
          title="Открыть Inspector (Alt+I)"
        >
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
    const ny = Math.min(1, Math.max(0, 1 - (e.clientY - rect.top - 7) / (rect.height - 14)));

    if (isDown) {
      if (e.button === 2) {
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
      x:
        draggingPtIdx === 0
          ? 0
          : draggingPtIdx === pts.length - 1
            ? 1
            : Math.min(maxX, Math.max(minX, nx)),
      y: ny,
    };
    setCurShaper({ ...curShaper, points: pts });
  };

  const startWireScrub = (e: React.MouseEvent, wire: ModWire) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startVal = wire.amount;
    setScrubWireId(wire.id);

    const onMove = (ev: MouseEvent) => {
      const delta = (startY - ev.clientY) / 90;
      const next = Math.round(Math.max(-1, Math.min(1, startVal + delta)) * 100) / 100;
      onUpdateWireRef.current(wire.id, next, wire.enabled);
    };

    const onUp = () => {
      setScrubWireId(null);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const routedIn = channels.filter((c) => c.mixer_track === selectedMixerTrack?.id);
  const trackId = selectedMixerTrack?.id ?? 0;
  const trackName = selectedMixerTrack?.name ?? 'Master';
  const curSyncLabel =
    SYNC_OPTIONS.find((o) => Math.abs(o.value - curShaper.sync_beats) < 0.005)?.label ??
    `${curShaper.sync_beats}b`;

  return (
    <aside
      className="ai-panel"
      style={{ width }}
      onContextMenu={(e) => {
        const el = e.target as HTMLInputElement;
        const allowNative =
          (el.tagName === 'INPUT' && (el.type === 'text' || el.type === 'number')) ||
          el.tagName === 'TEXTAREA';
        if (!allowNative) {
          e.preventDefault();
        }
      }}
    >
      {/* Шапка 1-в-1 со скрином */}
      <div className="ai-header">
        <div className="ai-title-row">
          <IconInspector />
          <span className="ai-title">Advanced Inspector</span>
        </div>
        <div className="ai-hdr-right">
          <span className="ai-track-badge">
            <span
              className="track-dot"
              style={{ background: selectedMixerTrack?.color ?? '#22d3ee' }}
            />
            {trackName}
          </span>
          <button className="ai-collapse-btn" onClick={onToggleCollapse} title="Свернуть (Alt+I)">
            ▶
          </button>
        </div>
      </div>

      {/* Вкладки 1-в-1 со скрином */}
      <div className="ai-tabs">
        <button className={tab === 'mod' ? 'active' : ''} onClick={() => setTab('mod')}>
          Modulation
        </button>
        <button className={tab === 'routing' ? 'active' : ''} onClick={() => setTab('routing')}>
          Routing &amp; Strip
        </button>
      </div>

      {tab === 'mod' ? (
        <div className="ai-scroll">
          {/* 1. Modulation Matrix (LFO / Shaper + Кабели 1-в-1 со скрином) */}
          <div className="ai-acc-card">
            <button
              className="ai-acc-hdr"
              onClick={() => setModMatrixOpen((v) => !v)}
            >
              <span className="ai-acc-left">
                <span className="ai-acc-arrow">{modMatrixOpen ? '▾' : '▸'}</span>
                <span>Modulation Matrix</span>
              </span>
              <span className="ai-acc-sub">
                {wires.length > 0 ? `${wires.length} links` : 'LFO'}
              </span>
            </button>

            {modMatrixOpen && (
              <div className="ai-acc-body">
                <div className="ai-lfo-top">
                  <label className="insp-check">
                    <input
                      type="checkbox"
                      checked={previewOn}
                      onChange={(e) => setPreviewOn(e.target.checked)}
                    />
                    <span>Preview</span>
                  </label>
                  <span className="ai-freq-readout">
                    {curShaper.sync_bpm
                      ? `Sync: ${curSyncLabel}`
                      : `Rate: ${curShaper.rate_hz.toFixed(1)} Hz`}
                  </span>
                </div>

                <canvas
                  ref={curveCanvasRef}
                  width={290}
                  height={112}
                  className="shaper-canvas"
                  onMouseDown={(e) => handleCurvePointer(e, true)}
                  onMouseMove={(e) => handleCurvePointer(e, false)}
                  onMouseUp={() => setDraggingPtIdx(null)}
                  onMouseLeave={() => setDraggingPtIdx(null)}
                  title="ЛКМ: поставить/тянуть точку · ПКМ: удалить точку"
                />

                {/* Компактная полоса параметров LFO */}
                <div className="ai-pill-strip">
                  <div className="ai-seg-mini">
                    <button
                      className={activeShaperIdx === 1 ? 'active' : ''}
                      onClick={() => setActiveShaperIdx(1)}
                    >
                      LFO 1
                    </button>
                    <button
                      className={activeShaperIdx === 2 ? 'active' : ''}
                      onClick={() => setActiveShaperIdx(2)}
                    >
                      LFO 2
                    </button>
                  </div>

                  <div className="ai-seg-mini">
                    <button
                      className={curShaper.sync_bpm ? 'active' : ''}
                      onClick={() => setCurShaper({ ...curShaper, sync_bpm: true }, true)}
                    >
                      Sync
                    </button>
                    <button
                      className={!curShaper.sync_bpm ? 'active' : ''}
                      onClick={() => setCurShaper({ ...curShaper, sync_bpm: false }, true)}
                    >
                      Hz
                    </button>
                  </div>

                  {curShaper.sync_bpm ? (
                    <select
                      className="ai-mini-select"
                      value={curShaper.sync_beats}
                      onChange={(e) =>
                        setCurShaper(
                          { ...curShaper, sync_bpm: true, sync_beats: Number(e.target.value) },
                          true
                        )
                      }
                    >
                      {SYNC_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="ai-val-chip">{curShaper.rate_hz.toFixed(1)}Hz</span>
                  )}
                </div>

                {!curShaper.sync_bpm && (
                  <label className="mini-slider">
                    <span>Frequency ({curShaper.rate_hz.toFixed(1)} Hz)</span>
                    <input
                      type="range"
                      min={0.1}
                      max={25}
                      step={0.1}
                      value={curShaper.rate_hz}
                      onChange={(e) =>
                        setCurShaper({ ...curShaper, rate_hz: Number(e.target.value) })
                      }
                    />
                  </label>
                )}

                <div className="shaper-presets">
                  {Object.entries(SHAPER_PRESETS).map(([name, pts]) => (
                    <button
                      key={name}
                      className="ai-preset-chip"
                      onClick={() => setCurShaper({ ...curShaper, points: [...pts] }, true)}
                    >
                      {name}
                    </button>
                  ))}
                </div>

                <label className="mini-slider">
                  <span>
                    Phase {Math.round(curShaper.phase_offset * 360)}° · Smooth{' '}
                    {Math.round(curShaper.smooth * 100)}%
                  </span>
                  <div className="dual-range">
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.01}
                      value={curShaper.phase_offset}
                      onChange={(e) =>
                        setCurShaper({ ...curShaper, phase_offset: Number(e.target.value) })
                      }
                    />
                    <input
                      type="range"
                      min={0}
                      max={0.95}
                      step={0.01}
                      value={curShaper.smooth}
                      onChange={(e) =>
                        setCurShaper({ ...curShaper, smooth: Number(e.target.value) })
                      }
                    />
                  </div>
                </label>

                {/* Матрица кабелей 1-в-1 со скрином */}
                <div
                  ref={matrixRef}
                  className="ai-cable-matrix"
                  onMouseMove={(e) => {
                    if (!patchingSource || !matrixRef.current) return;
                    const r = matrixRef.current.getBoundingClientRect();
                    setPatchMouse({ x: e.clientX - r.left, y: e.clientY - r.top });
                  }}
                  onMouseUp={() => setPatchingSource(null)}
                >
                  <div className="cable-col">
                    <div className="cable-col-hdr">Source</div>
                    {SOURCES.map((s) => (
                      <div
                        key={s.id}
                        className="ai-cable-node src"
                        onMouseDown={(e) => {
                          if (!matrixRef.current || e.button !== 0) return;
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
                          className="ai-port"
                          style={{ borderColor: s.color }}
                        />
                      </div>
                    ))}
                  </div>

                  <div className="cable-col">
                    <div className="cable-col-hdr">Target</div>
                    {targets.map((t) => {
                      const k = targetKey(t);
                      return (
                        <div
                          key={k}
                          className={`ai-cable-node dst ${patchingSource ? 'ready' : ''}`}
                          onMouseUp={() => {
                            if (!patchingSource) return;
                            onAddWire(
                              patchingSource,
                              t,
                              patchingSource === 'PeakFollower' ? -0.75 : 0.5
                            );
                            setPatchingSource(null);
                          }}
                        >
                          <div
                            ref={(el) => {
                              dstPortRefs.current[k] = el;
                            }}
                            className="ai-port"
                          />
                          <span className="cable-dst-label">{formatTargetLabel(t)}</span>
                        </div>
                      );
                    })}
                  </div>

                  <svg ref={cableSvgRef} className="cable-svg-layer">
                    {cableCoords.map(({ wire, x1, y1, x2, y2, color }) => {
                      const cx1 = x1 + (x2 - x1) * 0.48;
                      const cx2 = x2 - (x2 - x1) * 0.48;
                      const mx = (x1 + x2) / 2;
                      const my = (y1 + y2) / 2;
                      const isActive = hoveredWireId === wire.id || scrubWireId === wire.id;
                      const pctLabel = `${wire.amount >= 0 ? '+' : ''}${Math.round(wire.amount * 100)}%`;

                      return (
                        <g key={wire.id} opacity={wire.enabled ? 1 : 0.35}>
                          <path
                            d={`M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`}
                            fill="none"
                            stroke={color}
                            strokeWidth={isActive ? 2.8 : 2}
                          />
                          {/* Невидимая широкая зона попадания для скролла и драга */}
                          <circle
                            data-wire-id={wire.id}
                            cx={mx}
                            cy={my}
                            r={12}
                            fill="transparent"
                            style={{ pointerEvents: 'all', cursor: 'ns-resize' }}
                            onMouseEnter={() => setHoveredWireId(wire.id)}
                            onMouseLeave={() =>
                              setHoveredWireId((id) => (id === wire.id ? null : id))
                            }
                            onMouseDown={(e) => startWireScrub(e, wire)}
                            onDoubleClick={(e) => {
                              e.stopPropagation();
                              onUpdateWire(wire.id, 0, wire.enabled);
                            }}
                            onContextMenu={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              onRemoveWire(wire.id);
                            }}
                          />
                          {/* Видимый кружок-крутилка */}
                          <circle
                            cx={mx}
                            cy={my}
                            r={isActive ? 7.5 : 6.2}
                            fill="#131720"
                            stroke={isActive ? '#ffffff' : color}
                            strokeWidth={2}
                            style={{ pointerEvents: 'none' }}
                          />
                          {isActive && (
                            <g style={{ pointerEvents: 'none' }}>
                              <rect
                                x={mx - 20}
                                y={my - 26}
                                width={40}
                                height={15}
                                rx={4}
                                fill="#0f141e"
                                stroke={color}
                                strokeWidth={1}
                              />
                              <text
                                x={mx}
                                y={my - 15}
                                textAnchor="middle"
                                fill="#f8fafc"
                                fontSize="9"
                                fontWeight="700"
                              >
                                {pctLabel}
                              </text>
                            </g>
                          )}
                        </g>
                      );
                    })}

                    {patchingSource &&
                      srcPortRefs.current[patchingSource] &&
                      matrixRef.current &&
                      (() => {
                        const sr = srcPortRefs.current[patchingSource]!.getBoundingClientRect();
                        const br = matrixRef.current!.getBoundingClientRect();
                        const x1 = sr.left + sr.width / 2 - br.left;
                        const y1 = sr.top + sr.height / 2 - br.top;
                        return (
                          <path
                            d={`M ${x1} ${y1} L ${patchMouse.x} ${patchMouse.y}`}
                            stroke="#38bdf8"
                            strokeWidth={2}
                            strokeDasharray="4 3"
                            fill="none"
                          />
                        );
                      })()}
                  </svg>
                </div>

                {/* Список активных проводов с иконкой корзины 1-в-1 со скрином */}
                {wires.length > 0 && (
                  <div className="ai-wires-list">
                    {wires.map((w) => (
                      <div key={w.id} className="ai-wire-row">
                        <span className="ai-wire-name">
                          {w.source} → {formatTargetLabel(w.target)}
                        </span>
                        <span className="ai-wire-pct">
                          {w.amount >= 0 ? '+' : ''}
                          {Math.round(w.amount * 100)}%
                        </span>
                        <button
                          className="ai-trash-btn"
                          onClick={() => onRemoveWire(w.id)}
                          title="Удалить связь"
                        >
                          🗑
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 2. Master Polish & Glue (если выбран Master) ИЛИ Dynamic Kick Carve */}
          {selectedMixerTrack && selectedMixerTrack.id === 0 ? (
            <div className="ai-acc-card">
              <div className="ai-acc-hdr-row">
                <label className="insp-check">
                  <input
                    type="checkbox"
                    checked={mp.enabled}
                    onChange={(e) => updateMp({ enabled: e.target.checked }, true)}
                  />
                  <b>✨ Master Polish &amp; Glue</b>
                </label>
                <label className="insp-check">
                  <input
                    type="checkbox"
                    checked={mp.limiter_enabled}
                    onChange={(e) => updateMp({ limiter_enabled: e.target.checked }, true)}
                  />
                  <span>Limiter</span>
                </label>
              </div>
              <div className="ai-acc-body">
                <div className="shaper-presets">
                  <button
                    className="ai-preset-chip"
                    onClick={() =>
                      updateMp(
                        {
                          enabled: true,
                          input_gain_db: 1.5,
                          air_amount: 0.18,
                          soft_clip: 0.55,
                          limiter_enabled: true,
                          ceiling_db: -0.2,
                        },
                        true
                      )
                    }
                  >
                    FL Soft-Clip
                  </button>
                  <button
                    className="ai-preset-chip"
                    onClick={() =>
                      updateMp(
                        {
                          enabled: true,
                          input_gain_db: 0.0,
                          air_amount: 0.0,
                          soft_clip: 0.0,
                          limiter_enabled: true,
                          ceiling_db: -0.1,
                        },
                        true
                      )
                    }
                  >
                    Clean
                  </button>
                  <button
                    className="ai-preset-chip"
                    onClick={() =>
                      updateMp(
                        {
                          enabled: true,
                          input_gain_db: 3.5,
                          air_amount: 0.28,
                          soft_clip: 0.72,
                          limiter_enabled: true,
                          ceiling_db: -0.1,
                        },
                        true
                      )
                    }
                  >
                    Club Loud
                  </button>
                  <button
                    className="ai-preset-chip"
                    onClick={() =>
                      updateMp(
                        {
                          enabled: false,
                          input_gain_db: 0.0,
                          air_amount: 0.0,
                          soft_clip: 0.0,
                          limiter_enabled: false,
                        },
                        true
                      )
                    }
                  >
                    Raw
                  </button>
                </div>

                <label className="mini-slider">
                  <span>
                    Input Drive ({mp.input_gain_db >= 0 ? '+' : ''}
                    {mp.input_gain_db.toFixed(1)} dB)
                  </span>
                  <input
                    type="range"
                    min={-6}
                    max={9}
                    step={0.1}
                    value={mp.input_gain_db}
                    onChange={(e) => updateMp({ input_gain_db: Number(e.target.value) })}
                  />
                </label>

                <label className="mini-slider">
                  <span>Soft Clip ({Math.round(mp.soft_clip * 100)}%)</span>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={mp.soft_clip}
                    onChange={(e) => updateMp({ soft_clip: Number(e.target.value) })}
                  />
                </label>

                <label className="mini-slider">
                  <span>Air 10kHz+ ({Math.round(mp.air_amount * 100)}%)</span>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={mp.air_amount}
                    onChange={(e) => updateMp({ air_amount: Number(e.target.value) })}
                  />
                </label>

                <label className="mini-slider">
                  <span>Ceiling ({mp.ceiling_db.toFixed(1)} dB)</span>
                  <input
                    type="range"
                    min={-6}
                    max={-0.1}
                    step={0.1}
                    value={mp.ceiling_db}
                    onChange={(e) => updateMp({ ceiling_db: Number(e.target.value) })}
                  />
                </label>
              </div>
            </div>
          ) : (
            <div className="ai-acc-card">
              <div className="ai-acc-hdr-row">
                <label className="insp-check">
                  <input
                    type="checkbox"
                    checked={sc.enabled}
                    onChange={(e) => updateSc({ enabled: e.target.checked }, true)}
                  />
                  <b>⚡ Carve {trackName}</b>
                </label>
                <button
                  className="ai-acc-toggle"
                  onClick={() => setScExpanded((v) => !v)}
                >
                  {scExpanded ? '▾' : '▸'}
                </button>
              </div>

              {scExpanded && (
                <div className="ai-acc-body">
                  <canvas ref={scCanvasRef} width={290} height={64} className="shaper-canvas" />

                  <div className="sc-row-2">
                    <select
                      className="ai-mini-select"
                      style={{ flex: 1 }}
                      value={effectiveScSource}
                      onChange={(e) => updateSc({ source_mixer: Number(e.target.value) }, true)}
                    >
                      {scSources.map((m) => (
                        <option key={m.id} value={m.id}>
                          От: {m.name}
                        </option>
                      ))}
                    </select>

                    <div className="ai-seg-mini">
                      {(
                        [
                          ['AutoFreqCarve', 'Auto'],
                          ['SpectralBands', '6-Band'],
                          ['BroadPump', 'Pump'],
                        ] as [SidechainMode, string][]
                      ).map(([m, lbl]) => (
                        <button
                          key={m}
                          className={sc.mode === m ? 'active' : ''}
                          onClick={() => updateSc({ mode: m, enabled: true }, true)}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="shaper-presets">
                    <button
                      className="ai-preset-chip"
                      onClick={() =>
                        updateSc(
                          {
                            enabled: true,
                            mode: 'AutoFreqCarve',
                            depth: 0.25,
                            aggressiveness: 0.28,
                            broad_mix: 0.0,
                            mid_only: 0.55,
                            release_ms: 95,
                          },
                          true
                        )
                      }
                    >
                      Осторожно
                    </button>
                    <button
                      className="ai-preset-chip"
                      onClick={() =>
                        updateSc(
                          {
                            enabled: true,
                            mode: 'SpectralBands',
                            depth: 0.55,
                            aggressiveness: 0.55,
                            broad_mix: 0.2,
                            mid_only: 0.35,
                            release_ms: 120,
                          },
                          true
                        )
                      }
                    >
                      Плотнее
                    </button>
                    <button
                      className="ai-preset-chip"
                      onClick={() =>
                        updateSc(
                          {
                            enabled: true,
                            mode: 'BroadPump',
                            depth: 0.92,
                            aggressiveness: 0.85,
                            broad_mix: 0.9,
                            mid_only: 0.0,
                            release_ms: 155,
                          },
                          true
                        )
                      }
                    >
                      Жёсткий Pump
                    </button>
                  </div>

                  <label className="mini-slider">
                    <span>
                      Depth ({Math.round(sc.depth * 100)}%)
                      <button
                        className="mini-file-btn"
                        style={{ marginLeft: 5 }}
                        onClick={(e) => {
                          e.preventDefault();
                          onCreateAutomation(
                            `${trackName} · Sidechain`,
                            { kind: 'SidechainDepth', mixer_id: trackId },
                            sc.depth
                          );
                        }}
                      >
                        +A
                      </button>
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.01}
                      value={sc.depth}
                      onChange={(e) => updateSc({ depth: Number(e.target.value), enabled: true })}
                    />
                  </label>

                  <label className="mini-slider">
                    <span>Aggressiveness ({Math.round(sc.aggressiveness * 100)}%)</span>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.01}
                      value={sc.aggressiveness}
                      onChange={(e) => updateSc({ aggressiveness: Number(e.target.value) })}
                    />
                  </label>

                  <label className="mini-slider">
                    <span>Threshold ({sc.threshold_db.toFixed(0)} dB)</span>
                    <input
                      type="range"
                      min={-48}
                      max={0}
                      step={0.5}
                      value={sc.threshold_db}
                      onChange={(e) => updateSc({ threshold_db: Number(e.target.value) })}
                    />
                  </label>

                  <label className="mini-slider">
                    <span>
                      Atk {sc.attack_ms.toFixed(1)}ms · Hold {Math.round(sc.hold_ms)}ms
                    </span>
                    <div className="dual-range">
                      <input
                        type="range"
                        min={0.2}
                        max={30}
                        step={0.2}
                        value={sc.attack_ms}
                        onChange={(e) => updateSc({ attack_ms: Number(e.target.value) })}
                      />
                      <input
                        type="range"
                        min={0}
                        max={100}
                        step={1}
                        value={sc.hold_ms}
                        onChange={(e) => updateSc({ hold_ms: Number(e.target.value) })}
                      />
                    </div>
                  </label>

                  <label className="mini-slider">
                    <span>Release ({Math.round(sc.release_ms)} ms)</span>
                    <input
                      type="range"
                      min={15}
                      max={500}
                      step={1}
                      value={sc.release_ms}
                      onChange={(e) => updateSc({ release_ms: Number(e.target.value) })}
                    />
                  </label>

                  <label className="mini-slider">
                    <span>
                      Focus {Math.round(sc.min_hz)}–{Math.round(sc.max_hz)} Hz · Q {sc.q.toFixed(2)}
                    </span>
                    <div className="dual-range">
                      <input
                        type="range"
                        min={120}
                        max={6000}
                        step={10}
                        value={sc.max_hz}
                        onChange={(e) => updateSc({ max_hz: Number(e.target.value) })}
                      />
                      <input
                        type="range"
                        min={0.5}
                        max={3.5}
                        step={0.05}
                        value={sc.q}
                        onChange={(e) => updateSc({ q: Number(e.target.value) })}
                      />
                    </div>
                  </label>

                  <label className="mini-slider">
                    <span>
                      Mid-Only {Math.round(sc.mid_only * 100)}% · Pump{' '}
                      {Math.round(sc.broad_mix * 100)}%
                    </span>
                    <div className="dual-range">
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.02}
                        value={sc.mid_only}
                        onChange={(e) => updateSc({ mid_only: Number(e.target.value) })}
                      />
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.02}
                        value={sc.broad_mix}
                        onChange={(e) => updateSc({ broad_mix: Number(e.target.value) })}
                      />
                    </div>
                  </label>
                </div>
              )}
            </div>
          )}

          {/* 3. Tremolo & Auto-Pan */}
          <div className="ai-acc-card">
            <div className="ai-acc-hdr-row">
              <label className="insp-check">
                <input
                  type="checkbox"
                  checked={trem.enabled}
                  onChange={(e) => updateTrem({ enabled: e.target.checked }, true)}
                />
                <b>🌊 Tremolo &amp; Auto-Pan</b>
              </label>
              <button className="ai-acc-toggle" onClick={() => setTremExpanded((v) => !v)}>
                {tremExpanded ? '▾' : '▸'}
              </button>
            </div>

            {tremExpanded && (
              <div className="ai-acc-body">
                <div className="shaper-presets">
                  <button
                    className="ai-preset-chip"
                    onClick={() =>
                      updateTrem(
                        {
                          enabled: true,
                          shape: 'Sine',
                          depth: 0.72,
                          pan_depth: 0.0,
                          stereo_phase: 0.0,
                          sync_bpm: true,
                          sync_beats: 0.5,
                        },
                        true
                      )
                    }
                  >
                    Classic
                  </button>
                  <button
                    className="ai-preset-chip"
                    onClick={() =>
                      updateTrem(
                        {
                          enabled: true,
                          shape: 'Sine',
                          depth: 0.0,
                          pan_depth: 0.85,
                          stereo_phase: 0.0,
                          sync_bpm: true,
                          sync_beats: 1.0,
                        },
                        true
                      )
                    }
                  >
                    Auto-Pan
                  </button>
                  <button
                    className="ai-preset-chip"
                    onClick={() =>
                      updateTrem(
                        {
                          enabled: true,
                          shape: 'Sine',
                          depth: 0.65,
                          pan_depth: 0.65,
                          stereo_phase: 0.25,
                          sync_bpm: true,
                          sync_beats: 0.5,
                        },
                        true
                      )
                    }
                  >
                    Pan Trem
                  </button>
                  <button
                    className="ai-preset-chip"
                    onClick={() =>
                      updateTrem(
                        {
                          enabled: true,
                          shape: 'Triangle',
                          depth: 0.85,
                          pan_depth: 0.45,
                          stereo_phase: 0.5,
                          sync_bpm: true,
                          sync_beats: 0.25,
                        },
                        true
                      )
                    }
                  >
                    Ping-Pong
                  </button>
                </div>

                <div className="sc-row-2">
                  <select
                    className="ai-mini-select"
                    style={{ flex: 1 }}
                    value={trem.shape}
                    onChange={(e) =>
                      updateTrem({ shape: e.target.value as TremoloShape, enabled: true }, true)
                    }
                  >
                    <option value="Sine">Shape: Sine</option>
                    <option value="Triangle">Shape: Triangle</option>
                    <option value="Square">Shape: Gate/Sq</option>
                    <option value="Shaper1">Shape: Shaper 1</option>
                    <option value="Shaper2">Shape: Shaper 2</option>
                  </select>

                  <div className="ai-seg-mini">
                    <button
                      className={trem.sync_bpm ? 'active' : ''}
                      onClick={() => updateTrem({ sync_bpm: true }, true)}
                    >
                      Sync
                    </button>
                    <button
                      className={!trem.sync_bpm ? 'active' : ''}
                      onClick={() => updateTrem({ sync_bpm: false }, true)}
                    >
                      Hz
                    </button>
                  </div>
                </div>

                {trem.sync_bpm ? (
                  <select
                    className="ai-mini-select"
                    value={trem.sync_beats}
                    onChange={(e) => updateTrem({ sync_beats: Number(e.target.value) }, true)}
                  >
                    {SYNC_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        Rate: {o.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <label className="mini-slider">
                    <span>Rate ({trem.rate_hz.toFixed(1)} Hz)</span>
                    <input
                      type="range"
                      min={0.1}
                      max={25}
                      step={0.1}
                      value={trem.rate_hz}
                      onChange={(e) => updateTrem({ rate_hz: Number(e.target.value) })}
                    />
                  </label>
                )}

                <label className="mini-slider">
                  <span>
                    Depth ({Math.round(trem.depth * 100)}%)
                    <button
                      className="mini-file-btn"
                      style={{ marginLeft: 5 }}
                      onClick={(e) => {
                        e.preventDefault();
                        onCreateAutomation(
                          `${trackName} · Trem Depth`,
                          { kind: 'TremoloDepth', mixer_id: trackId },
                          trem.depth
                        );
                      }}
                    >
                      +A
                    </button>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={trem.depth}
                    onChange={(e) => updateTrem({ depth: Number(e.target.value), enabled: true })}
                  />
                </label>

                <label className="mini-slider">
                  <span>
                    Pan L↔R ({Math.round(trem.pan_depth * 100)}%)
                    <button
                      className="mini-file-btn"
                      style={{ marginLeft: 5 }}
                      onClick={(e) => {
                        e.preventDefault();
                        onCreateAutomation(
                          `${trackName} · Trem Pan`,
                          { kind: 'TremoloPan', mixer_id: trackId },
                          trem.pan_depth
                        );
                      }}
                    >
                      +A
                    </button>
                  </span>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={trem.pan_depth}
                    onChange={(e) =>
                      updateTrem({ pan_depth: Number(e.target.value), enabled: true })
                    }
                  />
                </label>

                <label className="mini-slider">
                  <span>
                    Stereo {Math.round(trem.stereo_phase * 360)}° · Smooth{' '}
                    {Math.round(trem.smooth * 100)}%
                  </span>
                  <div className="dual-range">
                    <input
                      type="range"
                      min={0}
                      max={0.5}
                      step={0.02}
                      value={trem.stereo_phase}
                      onChange={(e) => updateTrem({ stereo_phase: Number(e.target.value) })}
                    />
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.01}
                      value={trem.smooth}
                      onChange={(e) => updateTrem({ smooth: Number(e.target.value) })}
                    />
                  </div>
                </label>
              </div>
            )}
          </div>

          {/* 4. Нижняя секция: Macros + Last Touched VST3/CLAP + Быстрые строки как на скрине */}
          <div className="ai-acc-card">
            <button
              className="ai-acc-hdr"
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              <span className="ai-acc-left">
                <span className="ai-acc-arrow">{advancedOpen ? '▾' : '▸'}</span>
                <span>Advanced &amp; VST Link</span>
              </span>
            </button>

            {advancedOpen && (
              <div className="ai-acc-body">
                <label className="mini-slider">
                  <span>Macro 1 ({Math.round(strip.macro1 * 100)}%)</span>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={strip.macro1}
                    onChange={(e) => pushStripThrottled({ ...strip, macro1: Number(e.target.value) })}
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
                    onChange={(e) => pushStripThrottled({ ...strip, macro2: Number(e.target.value) })}
                  />
                </label>

                <div className="ai-link-box">
                  <span className="lt-text">
                    {lastTouched
                      ? `🎛 ${lastTouched.plugin_name}: ${lastTouched.param_name}`
                      : '🎛 Покрути любую ручку в VST3 / CLAP'}
                  </span>
                  {lastTouched && (
                    <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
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
                              base_value: lastTouched.value,
                            },
                            0.5
                          )
                        }
                      >
                        + Link
                      </button>
                      <button
                        className="mini-file-btn"
                        onClick={() =>
                          onCreateAutomation(
                            `${lastTouched.plugin_name} · ${lastTouched.param_name}`,
                            {
                              kind: 'PluginParam',
                              instance_id: lastTouched.instance_id,
                              param_id: lastTouched.param_id,
                              param_name: lastTouched.param_name,
                            },
                            lastTouched.value
                          )
                        }
                      >
                        + Auto
                      </button>
                    </div>
                  )}
                </div>

                <div className="ai-quick-rows">
                  <button className="ai-quick-row" onClick={() => setTab('routing')}>
                    <span className="ai-q-badge teal">■</span>
                    <span className="ai-q-label">Track Routing &amp; Strip</span>
                    <span className="ai-q-arrow">›</span>
                  </button>
                  <button
                    className="ai-quick-row"
                    onClick={() =>
                      onCreateAutomation(
                        `${trackName} · Volume`,
                        { kind: 'MixerVolume', mixer_id: trackId },
                        selectedMixerTrack?.volume ?? 1
                      )
                    }
                  >
                    <span className="ai-q-badge purple">■</span>
                    <span className="ai-q-label">Automate Volume</span>
                    <span className="ai-q-arrow">+</span>
                  </button>
                  <button
                    className="ai-quick-row"
                    onClick={() =>
                      onCreateAutomation(
                        `${trackName} · Cutoff`,
                        { kind: 'StripFilterCutoff', mixer_id: trackId },
                        Math.log10(Math.max(20, strip.filter_cutoff) / 20) / 3
                      )
                    }
                  >
                    <span className="ai-q-badge amber">■</span>
                    <span className="ai-q-label">Automate Filter Cutoff</span>
                    <span className="ai-q-arrow">+</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="ai-scroll">
          {/* Вкладка 2: Routing & Channel Strip */}
          <div className="ai-acc-card">
            <div className="ai-acc-hdr-row">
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

            <div className="ai-acc-body">
              <div className="insp-card-hdr">
                <label className="insp-check">
                  <input
                    type="checkbox"
                    checked={strip.filter_enabled}
                    onChange={(e) =>
                      onUpdateStrip({ ...strip, filter_enabled: e.target.checked })
                    }
                  />
                  <span>SVF Filter</span>
                </label>
                <div className="ai-seg-mini">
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
                <span>
                  Cutoff: {Math.round(strip.filter_cutoff)} Hz
                  <button
                    className="mini-file-btn"
                    style={{ marginLeft: 5 }}
                    onClick={(e) => {
                      e.preventDefault();
                      onCreateAutomation(
                        `${trackName} · Cutoff`,
                        { kind: 'StripFilterCutoff', mixer_id: trackId },
                        Math.log10(Math.max(20, strip.filter_cutoff) / 20) / 3
                      );
                    }}
                  >
                    +A
                  </button>
                </span>
                <input
                  type="range"
                  min={25}
                  max={20000}
                  step={5}
                  value={strip.filter_cutoff}
                  onChange={(e) =>
                    pushStripThrottled({ ...strip, filter_cutoff: Number(e.target.value) })
                  }
                />
              </label>

              <label className="mini-slider">
                <span>
                  Width: {Math.round(strip.stereo_width * 100)}%
                  <button
                    className="mini-file-btn"
                    style={{ marginLeft: 5 }}
                    onClick={(e) => {
                      e.preventDefault();
                      onCreateAutomation(
                        `${trackName} · Width`,
                        { kind: 'StripWidth', mixer_id: trackId },
                        strip.stereo_width / 2
                      );
                    }}
                  >
                    +A
                  </button>
                </span>
                <input
                  type="range"
                  min={0}
                  max={2}
                  step={0.02}
                  value={strip.stereo_width}
                  onChange={(e) =>
                    pushStripThrottled({ ...strip, stereo_width: Number(e.target.value) })
                  }
                />
              </label>

              <label className="mini-slider">
                <span>
                  Drive: {Math.round(strip.drive * 100)}%
                  <button
                    className="mini-file-btn"
                    style={{ marginLeft: 5 }}
                    onClick={(e) => {
                      e.preventDefault();
                      onCreateAutomation(
                        `${trackName} · Drive`,
                        { kind: 'StripDrive', mixer_id: trackId },
                        strip.drive
                      );
                    }}
                  >
                    +A
                  </button>
                </span>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  value={strip.drive}
                  onChange={(e) => pushStripThrottled({ ...strip, drive: Number(e.target.value) })}
                />
              </label>
            </div>
          </div>

          <div className="ai-acc-card">
            <div className="ai-acc-hdr-row">
              <b>Track Routing</b>
            </div>
            <div className="ai-acc-body">
              <div className="routing-flow">
                <div className="rf-pill">
                  IN: {routedIn.length > 0 ? routedIn.map((c) => c.name).join(', ') : 'None / Bus'}
                </div>
                <div className="rf-arrow">↓</div>
                <div className="rf-pill center">{trackName} + Strip + FX</div>
                <div className="rf-arrow">↓</div>
                <div className="rf-pill">
                  OUT:{' '}
                  {(selectedMixerTrack?.routes ?? [])
                    .filter((r) => r.enabled)
                    .map(
                      (r) =>
                        mixerTracks.find((m) => m.id === r.target_id)?.name ?? `Tr ${r.target_id}`
                    )
                    .join(', ') || 'No output'}
                </div>
              </div>
            </div>
          </div>

          <div className="ai-acc-card">
            <div className="ai-acc-hdr-row">
              <b>FFT Conflict Detector</b>
              <select
                className="ai-mini-select"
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
            <div className="ai-acc-body">
              <canvas ref={conflictCanvasRef} width={290} height={68} className="shaper-canvas" />
              <button
                className="open-ui-btn"
                onClick={() => {
                  onAutoDuck(conflictRefMixer);
                  setTab('mod');
                  setScExpanded(true);
                }}
                title="Автоматически включить Dynamic Kick Carve с выбранного канала"
              >
                ⚡ Auto Kick Carve (Sidechain)
              </button>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}