import { invoke } from '@tauri-apps/api/core';
import type { SampleSettingsDto } from '../types/audio';

export interface HdWaveformSlice {
  isLine: boolean;
  bins: number;
  data: Float32Array; // bins * 3: [lo, hi, rms, lo, hi, rms, ...]
}

const cache = new Map<string, HdWaveformSlice>();
const inFlight = new Set<string>();
const MAX_CACHE = 160;

function fxKey(settings: SampleSettingsDto | null): string {
  if (!settings) return 'raw';
  const f = settings.precomputed;
  return [
    settings.declick_mode,
    f.remove_dc ? 1 : 0,
    f.normalize ? 1 : 0,
    f.reverse ? 1 : 0,
    f.reverse_polarity ? 1 : 0,
    f.fade_stereo ? 1 : 0,
    f.swap_stereo ? 1 : 0,
    f.smp_start.toFixed(3),
    f.smp_length.toFixed(3),
    f.fade_in.toFixed(3),
    f.fade_out.toFixed(3),
    f.crossfade.toFixed(3),
    f.trim_threshold.toFixed(3),
  ].join(':');
}

export function requestWaveformSlice(
  filePath: string,
  settings: SampleSettingsDto | null,
  startFrac: number,
  endFrac: number,
  bins: number,
  onReady: () => void
): HdWaveformSlice | null {
  if (!filePath || bins < 16) return null;
  const qBins = Math.min(4096, Math.max(64, Math.ceil(bins / 64) * 64));
  const sf = Math.max(0, Math.min(0.9999, Math.round(startFrac * 10000) / 10000));
  const ef = Math.max(sf + 0.0001, Math.min(1, Math.round(endFrac * 10000) / 10000));
  const key = `${filePath}|${fxKey(settings)}|${sf}|${ef}|${qBins}`;

  const hit = cache.get(key);
  if (hit) return hit;

  if (!inFlight.has(key)) {
    inFlight.add(key);
    invoke<ArrayBuffer>('get_waveform_slice', {
      filePath,
      settings,
      startFrac: sf,
      endFrac: ef,
      bins: qBins,
    })
      .then((buf) => {
        if (!(buf instanceof ArrayBuffer) || buf.byteLength < 16) return;
        const f32 = new Float32Array(buf);
        const isLine = f32[0] > 0.5;
        const body = f32.subarray(1);
        const parsedBins = Math.floor(body.length / 3);
        if (parsedBins <= 0) return;

        if (cache.size >= MAX_CACHE) {
          const firstKey = cache.keys().next().value;
          if (firstKey !== undefined) cache.delete(firstKey);
        }
        cache.set(key, { isLine, bins: parsedBins, data: body });
        onReady();
      })
      .catch(() => {})
      .finally(() => {
        inFlight.delete(key);
      });
  }

  return null;
}

export function drawHdWaveform(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  slice: HdWaveformSlice,
  peakColor: string,
  coreColor: string,
  dpr: number
) {
  if (w < 1 || h < 2 || slice.bins <= 0) return;
  const midY = y + h * 0.5;
  const halfH = h * 0.46;
  const invDpr = 1 / Math.max(1, dpr);

  // Тонкая центральная ось
  ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.fillRect(Math.floor(x * dpr) * invDpr, Math.floor(midY * dpr) * invDpr, w, invDpr);

  if (slice.isLine) {
    ctx.strokeStyle = peakColor;
    ctx.lineWidth = Math.max(1, invDpr * 1.25);
    ctx.beginPath();
    for (let i = 0; i < slice.bins; i++) {
      const px = x + (i / Math.max(1, slice.bins - 1)) * w;
      const py = midY - Math.max(-1, Math.min(1, slice.data[i * 3])) * halfH;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    return;
  }

  const physW = Math.max(1, Math.ceil(w * dpr));
  const startPx = Math.floor(x * dpr);
  const d = slice.data;
  const n = slice.bins;

  for (let px = 0; px < physW; px++) {
    const i0 = Math.min(n - 1, Math.floor((px / physW) * n));
    const i1 = Math.min(n - 1, Math.max(i0, Math.floor(((px + 1) / physW) * n)));
    let hi = 0;
    let lo = 0;
    let rms = 0;
    for (let i = i0; i <= i1; i++) {
      const base = i * 3;
      if (d[base] < lo) lo = d[base];
      if (d[base + 1] > hi) hi = d[base + 1];
      if (d[base + 2] > rms) rms = d[base + 2];
    }

    const drawX = (startPx + px) * invDpr;
    const topY = midY - Math.min(1, hi) * halfH;
    const botY = midY + Math.min(1, -lo) * halfH;
    const barH = Math.max(invDpr, botY - topY);

    ctx.fillStyle = peakColor;
    ctx.fillRect(drawX, topY, invDpr, barH);

    if (rms > 0.008) {
      const rH = Math.min(1, rms) * halfH;
      ctx.fillStyle = coreColor;
      ctx.fillRect(drawX, midY - rH, invDpr, Math.max(invDpr, rH * 2));
    }
  }
}

export function drawCrispFallbackWaveform(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  mins: number[],
  maxs: number[],
  rms: number[],
  startFrac: number,
  endFrac: number,
  peakColor: string,
  coreColor: string,
  dpr: number
) {
  const n = maxs.length;
  if (n === 0 || w < 1) return;
  const midY = y + h * 0.5;
  const halfH = h * 0.46;
  const invDpr = 1 / Math.max(1, dpr);
  const physW = Math.max(1, Math.ceil(w * dpr));
  const startPx = Math.floor(x * dpr);

  ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
  ctx.fillRect(startPx * invDpr, Math.floor(midY * dpr) * invDpr, w, invDpr);

  const idxStart = Math.max(0, Math.min(n - 1, startFrac * (n - 1)));
  const idxSpan = Math.max(0.5, (endFrac - startFrac) * (n - 1));

  for (let px = 0; px < physW; px++) {
    const pos = idxStart + (px / physW) * idxSpan;
    const i0 = Math.min(n - 1, Math.max(0, Math.floor(pos)));
    const i1 = Math.min(n - 1, i0 + 1);
    const f = pos - i0;
    const hi = maxs[i0] + (maxs[i1] - maxs[i0]) * f;
    const lo = mins[i0] + (mins[i1] - mins[i0]) * f;
    const rv = i0 < rms.length ? rms[i0] : 0;

    const drawX = (startPx + px) * invDpr;
    const topY = midY - Math.min(1, hi) * halfH;
    const botY = midY + Math.min(1, -lo) * halfH;

    ctx.fillStyle = peakColor;
    ctx.fillRect(drawX, topY, invDpr, Math.max(invDpr, botY - topY));
    if (rv > 0.008) {
      const rH = Math.min(1, rv) * halfH;
      ctx.fillStyle = coreColor;
      ctx.fillRect(drawX, midY - rH, invDpr, Math.max(invDpr, rH * 2));
    }
  }
}