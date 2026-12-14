import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import type { EqBand } from '../types/audio';

interface VisualEqCardProps {
  instanceId: number;
  name: string;
  bypass: boolean;
  bands: EqBand[];
  onChangeBands: (instanceId: number, bands: EqBand[]) => void;
  onToggleBypass: (id: number, bypass: boolean) => void;
  onRemove: (id: number) => void;
}

const BAND_COLORS = ['#f97316', '#22d3ee', '#a855f7', '#38bdf8'];

function freqToX(freq: number, w: number): number {
  return (Math.log10(Math.max(20, Math.min(20000, freq)) / 20) / 3) * w;
}

function xToFreq(x: number, w: number): number {
  const t = Math.max(0, Math.min(1, x / w));
  return 20 * Math.pow(1000, t);
}

function dbToY(db: number, h: number): number {
  return h / 2 - (db / 18) * (h * 0.42);
}

function yToDb(y: number, h: number): number {
  return Math.max(-18, Math.min(18, ((h / 2 - y) / (h * 0.42)) * 18));
}

// Точный расчёт амплитудной характеристики (дБ) для каждого фильтра на частоте f
function evalBandDb(band: EqBand, freq: number, index: number, sr: number): number {
  if (!band.enabled || Math.abs(band.gain_db) < 0.02) return 0;
  const w0 = (2 * Math.PI * Math.min(band.freq, sr * 0.45)) / sr;
  const cosW = Math.cos(w0);
  const sinW = Math.sin(w0);
  const A = Math.pow(10, band.gain_db / 40);

  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  if (index === 0) {
    const slope = 0.85;
    const alpha = (sinW * 0.5) * Math.sqrt(Math.max(0.01, (A + 1 / A) * (1 / slope - 1) + 2));
    const two = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cosW + two);
    b1 = 2 * A * (A - 1 - (A + 1) * cosW);
    b2 = A * (A + 1 - (A - 1) * cosW - two);
    a0 = A + 1 + (A - 1) * cosW + two;
    a1 = -2 * (A - 1 + (A + 1) * cosW);
    a2 = A + 1 + (A - 1) * cosW - two;
  } else if (index === 3) {
    const slope = 0.85;
    const alpha = (sinW * 0.5) * Math.sqrt(Math.max(0.01, (A + 1 / A) * (1 / slope - 1) + 2));
    const two = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cosW + two);
    b1 = -2 * A * (A - 1 + (A + 1) * cosW);
    b2 = A * (A + 1 + (A - 1) * cosW - two);
    a0 = A + 1 - (A - 1) * cosW + two;
    a1 = 2 * (A - 1 - (A + 1) * cosW);
    a2 = A + 1 - (A - 1) * cosW - two;
  } else {
    const alpha = sinW / (2 * Math.max(0.25, band.q));
    b0 = 1 + alpha * A;
    b1 = -2 * cosW;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW;
    a2 = 1 - alpha / A;
  }

  const w = (2 * Math.PI * freq) / sr;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const c2w = Math.cos(2 * w);
  const s2w = Math.sin(2 * w);

  const numRe = b0 / a0 + (b1 / a0) * cw + (b2 / a0) * c2w;
  const numIm = -(b1 / a0) * sw - (b2 / a0) * s2w;
  const denRe = 1 + (a1 / a0) * cw + (a2 / a0) * c2w;
  const denIm = -(a1 / a0) * sw - (a2 / a0) * s2w;

  const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-12, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-6, magSq));
}

export function VisualEqCard({
  instanceId,
  name,
  bypass,
  bands,
  onChangeBands,
  onToggleBypass,
  onRemove,
}: VisualEqCardProps) {
  const [localBands, setLocalBands] = useState<EqBand[]>(bands);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fftRef = useRef<Float32Array>(new Float32Array(64));
  const srRef = useRef<number>(48000);
  const dragIdxRef = useRef<number | null>(null);

  useEffect(() => {
    setLocalBands(bands);
  }, [bands]);

  useEffect(() => {
    return subscribeTelemetry((t) => {
      if (t.fftBins.length === 64) {
        fftRef.current.set(t.fftBins);
      }
      if (t.sampleRate > 0) srRef.current = t.sampleRate;
    });
  }, []);

  useEffect(() => {
    let raf = 0;

    const draw = () => {
      const canvas = canvasRef.current;
      if (!canvas) {
        raf = requestAnimationFrame(draw);
        return;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const w = canvas.width;
      const h = canvas.height;
      const sr = srRef.current;

      ctx.fillStyle = '#0c1018';
      ctx.fillRect(0, 0, w, h);

      // Логарифмическая сетка частот
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 1;
      for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000]) {
        const x = freqToX(f, w);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(255,255,255,0.1)';
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();

      // 1. Живой FFT спектр
      const bins = fftRef.current;
      const grad = ctx.createLinearGradient(0, 0, 0, h);
      grad.addColorStop(0, 'rgba(168, 85, 247, 0.55)');
      grad.addColorStop(0.6, 'rgba(34, 211, 238, 0.25)');
      grad.addColorStop(1, 'rgba(34, 211, 238, 0.02)');

      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let i = 0; i < bins.length; i++) {
        const x = (i / (bins.length - 1)) * w;
        const y = h - bins[i] * (h * 0.92);
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      ctx.strokeStyle = 'rgba(192, 132, 252, 0.8)';
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (let i = 0; i < bins.length; i++) {
        const x = (i / (bins.length - 1)) * w;
        const y = h - bins[i] * (h * 0.92);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();

      // 2. Кривая АЧХ эквалайзера
      if (!bypass) {
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 2;
        ctx.beginPath();
        for (let px = 0; px <= w; px += 3) {
          const f = xToFreq(px, w);
          let db = 0;
          for (let bi = 0; bi < localBands.length; bi++) {
            db += evalBandDb(localBands[bi], f, bi, sr);
          }
          const py = dbToY(db, h);
          if (px === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }

      // 3. Точки фильтров
      localBands.forEach((b, idx) => {
        const bx = freqToX(b.freq, w);
        const by = dbToY(b.gain_db, h);
        ctx.fillStyle = BAND_COLORS[idx % BAND_COLORS.length];
        ctx.beginPath();
        ctx.arc(bx, by, idx === activeIdx ? 6 : 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 1.2;
        ctx.stroke();
      });

      raf = requestAnimationFrame(draw);
    };

    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [localBands, bypass, activeIdx]);

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * e.currentTarget.width;
    const y = ((e.clientY - rect.top) / rect.height) * e.currentTarget.height;
    const w = e.currentTarget.width;
    const h = e.currentTarget.height;

    let best = 0;
    let bestDist = Infinity;
    localBands.forEach((b, idx) => {
      const dx = freqToX(b.freq, w) - x;
      const dy = dbToY(b.gain_db, h) - y;
      const d = Math.hypot(dx, dy);
      if (d < bestDist) {
        bestDist = d;
        best = idx;
      }
    });

    dragIdxRef.current = best;
    setActiveIdx(best);
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const idx = dragIdxRef.current;
    if (idx === null) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * e.currentTarget.width;
    const y = ((e.clientY - rect.top) / rect.height) * e.currentTarget.height;

    const nextFreq = xToFreq(x, e.currentTarget.width);
    const nextDb = yToDb(y, e.currentTarget.height);

    const updated = localBands.map((b, i) =>
      i === idx ? { ...b, freq: nextFreq, gain_db: nextDb } : b
    );
    setLocalBands(updated);
    onChangeBands(instanceId, updated);
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (activeIdx === null) return;
    const updated = localBands.map((b, i) =>
      i === activeIdx
        ? { ...b, q: Math.min(8, Math.max(0.3, b.q - e.deltaY * 0.002)) }
        : b
    );
    setLocalBands(updated);
    onChangeBands(instanceId, updated);
  };

  return (
    <div className={`device-card eq-card ${bypass ? 'bypassed' : ''}`}>
      <div className="device-head">
        <span className="device-title">{name}</span>
        <div className="device-actions">
          <button
            className={`power-dot ${!bypass ? 'on' : ''}`}
            onClick={() => onToggleBypass(instanceId, !bypass)}
            title="Bypass"
          />
          <button className="close-dot" onClick={() => onRemove(instanceId)} title="Удалить">
            ✕
          </button>
        </div>
      </div>

      <div className="eq-body">
        <canvas
          ref={canvasRef}
          width={296}
          height={94}
          className="eq-canvas"
          onMouseDown={handleMouseDown}
          onMouseMove={handleMouseMove}
          onMouseUp={() => (dragIdxRef.current = null)}
          onMouseLeave={() => (dragIdxRef.current = null)}
          onWheel={handleWheel}
          title="Тяни точки для частоты/усиления, колёсико = ширина Q"
        />
        <div className="eq-readout">
          {activeIdx !== null
            ? `Band ${activeIdx + 1}: ${Math.round(localBands[activeIdx].freq)} Hz · ${localBands[activeIdx].gain_db.toFixed(1)} dB`
            : 'Тяни точки EQ · Живой спектр FFT'}
        </div>
      </div>
    </div>
  );
}

interface SpatialReverbCardProps {
  instanceId: number;
  name: string;
  bypass: boolean;
  size: number;
  mix: number;
  damp: number;
  onChange: (instanceId: number, size: number, mix: number, damp: number) => void;
  onToggleBypass: (id: number, bypass: boolean) => void;
  onRemove: (id: number) => void;
}

export function SpatialReverbCard({
  instanceId,
  name,
  bypass,
  size,
  mix,
  damp,
  onChange,
  onToggleBypass,
  onRemove,
}: SpatialReverbCardProps) {
  const [vals, setVals] = useState({ size, mix, damp });
  const draggingRef = useRef(false);

  useEffect(() => {
    setVals({ size, mix, damp });
  }, [size, mix, damp]);

  const updateFromPad = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const ny = Math.min(1, Math.max(0, 1 - (e.clientY - rect.top) / rect.height));
    const next = { size: nx, mix: ny, damp: vals.damp };
    setVals(next);
    onChange(instanceId, next.size, next.mix, next.damp);
  };

  return (
    <div className={`device-card reverb-card ${bypass ? 'bypassed' : ''}`}>
      <div className="device-head">
        <span className="device-title">{name}</span>
        <div className="device-actions">
          <button
            className={`power-dot ${!bypass ? 'on' : ''}`}
            onClick={() => onToggleBypass(instanceId, !bypass)}
            title="Bypass"
          />
          <button className="close-dot" onClick={() => onRemove(instanceId)} title="Удалить">
            ✕
          </button>
        </div>
      </div>

      <div className="rev-body">
        <div
          className="xy-pad"
          onMouseDown={(e) => {
            draggingRef.current = true;
            updateFromPad(e);
          }}
          onMouseMove={(e) => {
            if (draggingRef.current) updateFromPad(e);
          }}
          onMouseUp={() => (draggingRef.current = false)}
          onMouseLeave={() => (draggingRef.current = false)}
          title="X = Space Size · Y = Wet Mix"
        >
          <div className="xy-cross-h" style={{ top: `${(1 - vals.mix) * 100}%` }} />
          <div className="xy-cross-v" style={{ left: `${vals.size * 100}%` }} />
          <div
            className="xy-dot"
            style={{
              left: `${vals.size * 100}%`,
              top: `${(1 - vals.mix) * 100}%`,
            }}
          />
          <span className="xy-label">
            Size {Math.round(vals.size * 100)}% · Mix {Math.round(vals.mix * 100)}%
          </span>
        </div>

        <div className="rev-damp-row">
          <span>Damp</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={vals.damp}
            onChange={(e) => {
              const d = Number(e.target.value);
              setVals((v) => ({ ...v, damp: d }));
              onChange(instanceId, vals.size, vals.mix, d);
            }}
          />
        </div>
      </div>
    </div>
  );
}