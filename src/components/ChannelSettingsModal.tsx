import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { StudioKnob } from './StudioKnob';
import {
  defaultSampleSettings,
  type AudioClipInfo,
  type AudioPreview,
  type ChannelInfo,
  type DeclickMode,
  type MixerTrackInfo,
  type PrecomputedFxConfig,
  type SampleSettingsDto,
  type TimeStretchMode,
} from '../types/audio';
import { ChannelSettingsTabEnv } from './ChannelSettingsTabEnv';
import { defaultInstrumentTabSettings } from '../types/audio';
import { ChannelSettingsTabMisc } from './ChannelSettingsTabMisc';
import { MixerTrackPicker } from './MixerTrackPicker';
import { defaultMiscTabSettings } from '../types/audio';
import {
  drawCrispFallbackWaveform,
  drawHdWaveform,
  requestWaveformSlice,
} from '../state/waveformHd';

export type ChannelSettingsTarget =
  | { kind: 'channel'; channelId: number }
  | { kind: 'audioClip'; clipId: number };

interface ChannelSettingsModalProps {
  target: ChannelSettingsTarget | null;
  projectBpm: number;
  channels: ChannelInfo[];
  audioClips: AudioClipInfo[];
  mixerTracks: MixerTrackInfo[];
  uiScale?: number;
  onClose: () => void;
  onQuickAudioClipMix?: (
    groupId: number,
    mixerTrack: number,
    volume: number,
    pan: number,
    enabled: boolean
  ) => void;
  onUpdateChannelSampleSettings: (
    channelId: number,
    settings: SampleSettingsDto,
    mixerTrack: number
  ) => void;
  onUpdateAudioClipSettings: (
    clipId: number,
    settings: SampleSettingsDto,
    mixerTrack: number,
    applyToGroup: boolean
  ) => void;
  onMakeAudioClipUnique: (clipId: number) => void;
  onPickAudioFile: (channelId: number | null, clipId: number | null) => void;
  onPreviewFile: (path: string, play: boolean) => void;
  onStopPreview: () => void;
}

function IconWaveTab() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <path
        d="M1.5 8h2l1.5-4.5L7 12.5 9 3.5l2 7.5 1.5-3h2"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconEnvTab() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <path
        d="M2 12L5.5 4.5L9 4.5L11.5 9.5L14.5 12"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="5.5" cy="4.5" r="1.4" fill="currentColor" />
      <circle cx="9" cy="4.5" r="1.4" fill="currentColor" />
      <circle cx="11.5" cy="9.5" r="1.4" fill="currentColor" />
    </svg>
  );
}

function IconMiscTab() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none">
      <path
        d="M10.8 2.6a3.4 3.4 0 0 0-4.2 4.2L2.8 10.6a1.3 1.3 0 1 0 1.8 1.8l3.8-3.8a3.4 3.4 0 0 0 4.2-4.2L10.9 6.1 9.1 4.3l1.7-1.7z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function formatPan(v: number): string {
  const p = Math.round(v * 100);
  if (p === 0) return 'C';
  return p < 0 ? `L${Math.abs(p)}` : `R${p}`;
}

function formatPct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

function formatCents(v: number): string {
  const r = Math.round(v);
  return `${r >= 0 ? '+' : ''}${r} ct`;
}

export function ChannelSettingsModal({
  target,
  projectBpm,
  channels,
  audioClips,
  mixerTracks,
  uiScale = 1,
  onClose,
  onQuickAudioClipMix,
  onUpdateChannelSampleSettings,
  onUpdateAudioClipSettings,
  onMakeAudioClipUnique,
  onPickAudioFile,
  onPreviewFile,
  onStopPreview,
}: ChannelSettingsModalProps) {
  const [activeTab, setActiveTab] = useState<'sample' | 'env' | 'misc'>('sample');
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: 240, y: 84 });
  const [settings, setSettings] = useState<SampleSettingsDto>(defaultSampleSettings);
  const [mixerTrack, setMixerTrack] = useState<number>(0);
  const [srcBpmDraft, setSrcBpmDraft] = useState<string>('');
  const [previewInfo, setPreviewInfo] = useState<AudioPreview | null>(null);
  const [waveZoom, setWaveZoom] = useState<number>(1);
  const [waveOffset, setWaveOffset] = useState<number>(0);
  const [hdTick, setHdTick] = useState(0);

  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const commitTimerRef = useRef<number | null>(null);
  const pendingCommitRef = useRef<{ s: SampleSettingsDto; m: number } | null>(null);

  const channelObj =
    target?.kind === 'channel'
      ? channels.find((c) => c.id === target.channelId) ?? null
      : null;
  const clipObj =
    target?.kind === 'audioClip'
      ? audioClips.find((c) => c.id === target.clipId) ?? null
      : null;

  const filePath = channelObj?.sample_path ?? clipObj?.file_path ?? null;
  const titleName = channelObj?.name ?? clipObj?.name ?? 'Channel Settings';
  const mixerObj = mixerTracks.find((m) => m.id === mixerTrack) ?? mixerTracks[0];

  useEffect(() => {
    if (channelObj) {
      const base = channelObj.sample_settings
        ? { ...defaultSampleSettings(), ...channelObj.sample_settings }
        : defaultSampleSettings();
      base.vol = channelObj.volume;
      base.pan = channelObj.pan;
      base.enabled = !channelObj.mute;
      setSettings(base);
      setMixerTrack(channelObj.mixer_track);
      setSrcBpmDraft(base.source_bpm > 0 ? String(Math.round(base.source_bpm)) : '');
    } else if (clipObj) {
      const base = clipObj.sample_settings
        ? { ...defaultSampleSettings(), ...clipObj.sample_settings }
        : defaultSampleSettings();
      base.vol = clipObj.volume ?? base.vol;
      base.pitch_cents = clipObj.pitch_cents ?? base.pitch_cents;
      setSettings(base);
      setMixerTrack(clipObj.mixer_track ?? 0);
      setSrcBpmDraft(base.source_bpm > 0 ? String(Math.round(base.source_bpm)) : '');
    }
  }, [
    target?.kind,
    channelObj?.id,
    channelObj?.volume,
    channelObj?.pan,
    channelObj?.mute,
    channelObj?.mixer_track,
    channelObj?.sample_path,
    channelObj?.sample_settings,
    clipObj?.id,
    clipObj?.volume,
    clipObj?.pitch_cents,
    clipObj?.mixer_track,
    clipObj?.file_path,
    clipObj?.sample_settings,
  ]);

  useEffect(() => {
    if (!target || !filePath) {
      setPreviewInfo(null);
      return;
    }
    let cancelled = false;
    invoke<AudioPreview>('preview_audio_file', { path: filePath, play: false })
      .then((res) => {
        if (!cancelled) setPreviewInfo(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [target?.kind, filePath]);

const flushPendingCommit = () => {
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    if (pendingCommitRef.current && target) {
      const { s, m } = pendingCommitRef.current;
      pendingCommitRef.current = null;
      if (target.kind === 'channel') {
        onUpdateChannelSampleSettings(target.channelId, s, m);
      } else {
        onUpdateAudioClipSettings(target.clipId, s, m, true);
      }
    }
  };

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        flushPendingCommit();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      flushPendingCommit();
    };
  }, [target, onClose]);

  const peaksMin = clipObj?.peaks_min?.length
    ? clipObj.peaks_min
    : (previewInfo?.peaks_min ?? []);
  const peaksMax = clipObj?.peaks_max?.length
    ? clipObj.peaks_max
    : (previewInfo?.peaks_max ?? []);
  const peaksRms = clipObj?.peaks_rms?.length
    ? clipObj.peaks_rms
    : (previewInfo?.peaks_rms ?? []);

useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas || !target) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(200, canvas.clientWidth || 596);
    const ch = Math.max(60, canvas.clientHeight || 96);
    const pw = Math.round(cw * dpr);
    const ph = Math.round(ch * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#0e1117';
    ctx.fillRect(0, 0, cw, ch);

    if (!filePath) {
      ctx.fillStyle = '#64748b';
      ctx.font = '11px Inter, sans-serif';
      ctx.fillText('Нет загруженного аудиофайла', 12, ch / 2 + 4);
      ctx.restore();
      return;
    }

    const visSpan = 1 / Math.max(1, waveZoom);
    const viewStart = Math.min(1 - visSpan, Math.max(0, waveOffset));
    const viewEnd = viewStart + visSpan;

    const hd = requestWaveformSlice(
      filePath,
      settings,
      viewStart,
      viewEnd,
      Math.round(cw * dpr),
      () => setHdTick((t) => t + 1)
    );

    const pCol = clipObj ? '#34d399' : '#6290c3';
    const cCol = 'rgba(255, 255, 255, 0.30)';
    if (hd) {
      drawHdWaveform(ctx, 0, 0, cw, ch, hd, pCol, cCol, dpr);
    } else if (peaksMax.length > 0) {
      drawCrispFallbackWaveform(
        ctx,
        0,
        0,
        cw,
        ch,
        peaksMin,
        peaksMax,
        peaksRms,
        viewStart,
        viewEnd,
        pCol,
        cCol,
        dpr
      );
    }

    const toPx = (frac: number) => ((frac - viewStart) / visSpan) * cw;
    const pbStartPx = toPx(settings.playback_start);
    const pbEndPx = toPx(settings.playback_end);
    if (pbStartPx > 0) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
      ctx.fillRect(0, 0, Math.min(cw, pbStartPx), ch);
    }
    if (pbEndPx < cw) {
      ctx.fillStyle = 'rgba(0, 0, 0, 0.48)';
      ctx.fillRect(Math.max(0, pbEndPx), 0, cw - Math.max(0, pbEndPx), ch);
    }
    if (settings.playback_start > 0.002 && pbStartPx >= 0 && pbStartPx <= cw) {
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(pbStartPx, 0);
      ctx.lineTo(pbStartPx, ch);
      ctx.stroke();
    }
    if (settings.playback_end < 0.998 && pbEndPx >= 0 && pbEndPx <= cw) {
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(pbEndPx, 0);
      ctx.lineTo(pbEndPx, ch);
      ctx.stroke();
    }
    if (settings.start_offset > 0.002) {
      const offFrac =
        settings.playback_start +
        settings.start_offset * (settings.playback_end - settings.playback_start);
      const ox = toPx(offFrac);
      if (ox >= 0 && ox <= cw) {
        ctx.strokeStyle = '#f59e0b';
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(ox, 0);
        ctx.lineTo(ox, ch);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    if (settings.precomputed.fade_in > 0.002) {
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(toPx(0), ch);
      ctx.lineTo(toPx(settings.precomputed.fade_in * 0.5), 4);
      ctx.stroke();
    }
    if (settings.precomputed.fade_out > 0.002) {
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(toPx(1 - settings.precomputed.fade_out * 0.5), 4);
      ctx.lineTo(toPx(1), ch);
      ctx.stroke();
    }
    ctx.restore();
  }, [target, filePath, peaksMin, peaksMax, peaksRms, settings, waveZoom, waveOffset, clipObj, hdTick]);

  if (!target || (!channelObj && !clipObj)) return null;

  const commitNow = (nextS: SampleSettingsDto, nextMix: number) => {
    if (commitTimerRef.current !== null) {
      window.clearTimeout(commitTimerRef.current);
      commitTimerRef.current = null;
    }
    pendingCommitRef.current = null;
    if (target.kind === 'channel') {
      onUpdateChannelSampleSettings(target.channelId, nextS, nextMix);
    } else {
      onUpdateAudioClipSettings(target.clipId, nextS, nextMix, true);
    }
  };

  const scheduleCommit = (nextS: SampleSettingsDto, nextMix: number) => {
    pendingCommitRef.current = { s: nextS, m: nextMix };
    if (commitTimerRef.current === null) {
      commitTimerRef.current = window.setTimeout(() => {
        commitTimerRef.current = null;
        if (pendingCommitRef.current) {
          const { s, m } = pendingCommitRef.current;
          pendingCommitRef.current = null;
          commitNow(s, m);
        }
      }, 65);
    }
  };

  const patchSettings = (patch: Partial<SampleSettingsDto>, immediate = false) => {
    const next = { ...settings, ...patch };
    setSettings(next);
    if (immediate) commitNow(next, mixerTrack);
    else scheduleCommit(next, mixerTrack);
  };

  const patchPrecomputed = (patch: Partial<PrecomputedFxConfig>, immediate = false) => {
    const next: SampleSettingsDto = {
      ...settings,
      precomputed: { ...settings.precomputed, ...patch },
    };
    setSettings(next);
    if (immediate) commitNow(next, mixerTrack);
    else scheduleCommit(next, mixerTrack);
  };

  const startDragWindow = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button, input, select')) return;
    e.preventDefault();
    const sx = e.clientX;
    const sy = e.clientY;
    const ox = pos.x;
    const oy = pos.y;

    const onMove = (ev: MouseEvent) => {
      setPos({
        x: Math.max(8, ox + (ev.clientX - sx) / uiScale),
        y: Math.max(8, oy + (ev.clientY - sy) / uiScale),
      });
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const rawDurationSecs = previewInfo?.duration_secs ?? 0;
  const pitchRangeCents = Math.max(1, settings.pitch_range_semitones) * 100;

  const fitToSourceBpm = (bpmVal: number) => {
    if (!rawDurationSecs || bpmVal <= 0) return;
    const beats = Math.max(0.25, Math.round(((rawDurationSecs * bpmVal) / 60) * 4) / 4);
    const nextMode: TimeStretchMode =
      settings.stretch_mode === 'Resample' ? 'Stretch' : settings.stretch_mode;
    patchSettings(
      {
        source_bpm: bpmVal,
        time_beats: beats,
        time_mul: 1,
        stretch_mode: nextMode,
      },
      true
    );
  };

  return (
    <div
      className="cs-window"
      style={{ left: pos.x, top: pos.y }}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).tagName !== 'INPUT') e.preventDefault();
      }}
    >
      {/* Шапка окна (FL функционал в тёмном стиле Aura) */}
      <div className="cs-titlebar" onMouseDown={startDragWindow}>
        <div className="cs-title-left">
          <span className="cs-badge">{clipObj ? 'AUDIO CLIP' : 'SAMPLER'}</span>
          <span className="cs-title" title={titleName}>
            {titleName}
          </span>
          <span className="cs-mixer-tag">({mixerObj?.name ?? 'Master'})</span>
        </div>

        <button
          className="ws-btn close"
          onClick={() => {
            flushPendingCommit();
            onClose();
          }}
          title="Закрыть (Esc)"
        >
          ✕
        </button>
      </div>

      {/* Панель вкладок + Глобальные крутилки канала (ON / PAN / VOL / PITCH / TRACK) */}
      <div className="cs-top-strip">
        <div className="cs-tabs">
          <button
            className={`cs-tab-btn ${activeTab === 'sample' ? 'active' : ''}`}
            onClick={() => setActiveTab('sample')}
            title="Sample / Time Stretching / Precomputed FX"
          >
            <IconWaveTab />
          </button>
          <button
            className={`cs-tab-btn ${activeTab === 'env' ? 'active' : ''}`}
            onClick={() => setActiveTab('env')}
            title="Envelope / LFO / Filter / Root Note (Этап 2)"
          >
            <IconEnvTab />
          </button>
          <button
            className={`cs-tab-btn ${activeTab === 'misc' ? 'active' : ''}`}
            onClick={() => setActiveTab('misc')}
            title="Polyphony / Cut Self / Arp / Echo (Этап 3)"
          >
            <IconMiscTab />
          </button>
        </div>

        <div className="cs-global-ctrls">
          <button
            className={`cs-on-led ${settings.enabled ? 'on' : ''}`}
            onClick={() => patchSettings({ enabled: !settings.enabled }, true)}
            title="Вкл/выкл канал (Mute)"
          >
            ON
          </button>

          <StudioKnob
            label="PAN"
            value={settings.pan}
            min={-1}
            max={1}
            defaultValue={0}
            step={0.01}
            bipolar
            size={30}
            formatValue={formatPan}
            onChange={(v) => patchSettings({ pan: v })}
            onCommit={(v) => commitNow({ ...settings, pan: v }, mixerTrack)}
          />

          <StudioKnob
            label="VOL"
            value={settings.vol}
            min={0}
            max={1.5}
            defaultValue={clipObj ? 1.0 : 0.85}
            step={0.01}
            size={30}
            accentColor="#10b981"
            formatValue={formatPct}
            onChange={(v) => patchSettings({ vol: v })}
            onCommit={(v) => commitNow({ ...settings, vol: v }, mixerTrack)}
          />

          <StudioKnob
            label="PITCH"
            value={settings.pitch_cents}
            min={-pitchRangeCents}
            max={pitchRangeCents}
            defaultValue={0}
            step={1}
            bipolar
            size={30}
            accentColor="#f97316"
            formatValue={formatCents}
            onChange={(v) => patchSettings({ pitch_cents: v })}
            onCommit={(v) => commitNow({ ...settings, pitch_cents: v }, mixerTrack)}
          />

          <div className="cs-range-box" title="Диапазон ручки PITCH (в полутонах)">
            <input
              type="number"
              className="cs-num-input"
              min={1}
              max={48}
              value={settings.pitch_range_semitones}
              onChange={(e) => {
                const r = Math.min(48, Math.max(1, Number(e.target.value) || 2));
                patchSettings({ pitch_range_semitones: r }, true);
              }}
            />
            <span className="cs-micro-lbl">RANGE</span>
          </div>

          <div className="cs-track-box" title="Маршрут в канал микшера">
            <MixerTrackPicker
              className="cs-track-select"
              value={mixerTrack}
              tracks={mixerTracks}
              title="Маршрут в канал микшера"
              onChange={(m) => {
                setMixerTrack(m);
                if (target.kind === 'audioClip' && clipObj && onQuickAudioClipMix) {
                  const gid =
                    clipObj.group_id && clipObj.group_id !== 0 ? clipObj.group_id : clipObj.id;
                  onQuickAudioClipMix(
                    gid,
                    m,
                    settings.vol,
                    settings.pan,
                    settings.enabled
                  );
                } else {
                  commitNow(settings, m);
                }
              }}
            />
            <span className="cs-micro-lbl">TRACK</span>
          </div>
        </div>
      </div>

      {activeTab === 'sample' ? (
        <div className="cs-body">
          {/* Секция 1: File */}
          <div className="cs-file-row">
            <span className="cs-file-lbl">File</span>
            <span className="cs-file-name" title={filePath ?? ''}>
              {filePath ? filePath.split(/[/\\]/).pop() : 'Файл не выбран'}
            </span>
            <button
              className="cs-btn-sm"
              onClick={() =>
                onPickAudioFile(
                  target.kind === 'channel' ? target.channelId : null,
                  target.kind === 'audioClip' ? target.clipId : null
                )
              }
              title="Открыть / заменить аудиофайл"
            >
              📂 Открыть
            </button>
            {target.kind === 'audioClip' && (
              <button
                className="cs-btn-sm accent"
                onClick={() => onMakeAudioClipUnique(target.clipId)}
                title="Make Unique: отделить этот клип от других копий для индивидуальной обработки"
              >
                ✨ Make Unique
              </button>
            )}
          </div>

          {/* Средняя сетка 2x2: Content + Time stretching | Playback + Precomputed effects */}
          <div className="cs-grid-2">
            {/* Левая колонка */}
            <div className="cs-col">
              <div className="cs-card">
                <div className="cs-card-title">Content</div>
                <div className="cs-check-grid">
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.keep_on_disk}
                      onChange={(e) => patchSettings({ keep_on_disk: e.target.checked }, true)}
                    />
                    <span>Keep on disk</span>
                  </label>
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.load_regions}
                      onChange={(e) => patchSettings({ load_regions: e.target.checked }, true)}
                    />
                    <span>Load regions</span>
                  </label>
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.load_slice_markers}
                      onChange={(e) =>
                        patchSettings({ load_slice_markers: e.target.checked }, true)
                      }
                    />
                    <span>Load slice markers</span>
                  </label>
                </div>

                <label className="cs-inline-field">
                  <span>Declicking mode</span>
                  <select
                    className="cs-select"
                    value={settings.declick_mode}
                    onChange={(e) =>
                      patchSettings({ declick_mode: e.target.value as DeclickMode }, true)
                    }
                  >
                    <option value="OutOnly">Out only (no bleeding)</option>
                    <option value="Transient">Transient (no bleeding)</option>
                    <option value="Crossfade">Crossfade (bleeding)</option>
                    <option value="Smooth">Generic / Smooth</option>
                    <option value="None">None (Raw)</option>
                  </select>
                </label>
              </div>

              <div className="cs-card">
                <div className="cs-card-title">Playback</div>
                <div className="cs-playback-row">
                  <div className="cs-knobs-row">
                    <StudioKnob
                      label="OFFSET"
                      value={settings.start_offset}
                      min={0}
                      max={0.95}
                      defaultValue={0}
                      step={0.01}
                      formatValue={formatPct}
                      onChange={(v) => patchSettings({ start_offset: v })}
                      onCommit={(v) => commitNow({ ...settings, start_offset: v }, mixerTrack)}
                    />
                    <StudioKnob
                      label="START"
                      value={settings.playback_start}
                      min={0}
                      max={Math.max(0.05, settings.playback_end - 0.02)}
                      defaultValue={0}
                      step={0.005}
                      formatValue={formatPct}
                      onChange={(v) => patchSettings({ playback_start: v })}
                      onCommit={(v) => commitNow({ ...settings, playback_start: v }, mixerTrack)}
                    />
                    <StudioKnob
                      label="END"
                      value={settings.playback_end}
                      min={Math.min(0.95, settings.playback_start + 0.02)}
                      max={1}
                      defaultValue={1}
                      step={0.005}
                      formatValue={formatPct}
                      onChange={(v) => patchSettings({ playback_end: v })}
                      onCommit={(v) => commitNow({ ...settings, playback_end: v }, mixerTrack)}
                    />
                  </div>
                  <div className="cs-check-col">
                    <label className="cs-check">
                      <input
                        type="checkbox"
                        checked={settings.use_loop_points}
                        onChange={(e) =>
                          patchSettings({ use_loop_points: e.target.checked }, true)
                        }
                      />
                      <span>Use loop points</span>
                    </label>
                    <label className="cs-check">
                      <input
                        type="checkbox"
                        checked={settings.ping_pong_loop}
                        onChange={(e) => patchSettings({ ping_pong_loop: e.target.checked }, true)}
                      />
                      <span>Ping pong loop</span>
                    </label>
                  </div>
                </div>
              </div>
            </div>

            {/* Правая колонка */}
            <div className="cs-col">
              <div className="cs-card">
                <div className="cs-card-hdr-row">
                  <span className="cs-card-title">Time stretching</span>
                  <span className="cs-sync-badge">
                    {settings.time_beats > 0.0001
                      ? `Locked: ${settings.time_beats.toFixed(2)} beats`
                      : 'Free (Auto BPM)'}
                  </span>
                </div>

                <div className="cs-stretch-top">
                  <div className="cs-knobs-row">
                    <StudioKnob
                      label="PITCH"
                      value={settings.stretch_pitch_cents}
                      min={-2400}
                      max={2400}
                      defaultValue={0}
                      step={10}
                      bipolar
                      accentColor="#a855f7"
                      formatValue={formatCents}
                      onChange={(v) => patchSettings({ stretch_pitch_cents: v })}
                      onCommit={(v) =>
                        commitNow({ ...settings, stretch_pitch_cents: v }, mixerTrack)
                      }
                    />
                    <StudioKnob
                      label="MUL"
                      value={settings.time_mul}
                      min={0.25}
                      max={4}
                      defaultValue={1}
                      step={0.01}
                      accentColor="#22d3ee"
                      formatValue={(v) => `${v.toFixed(2)}x`}
                      onChange={(v) => {
                        if (settings.time_beats > 0.0001 && rawDurationSecs > 0) {
                          const baseBeats =
                            settings.source_bpm > 0
                              ? (rawDurationSecs * settings.source_bpm) / 60
                              : (rawDurationSecs * projectBpm) / 60;
                          patchSettings({
                            time_mul: v,
                            time_beats: Math.max(0.25, baseBeats * v),
                          });
                        } else {
                          patchSettings({ time_mul: v });
                        }
                      }}
                      onCommit={(v) => commitNow({ ...settings, time_mul: v }, mixerTrack)}
                    />
                    <StudioKnob
                      label="TIME"
                      value={settings.time_beats}
                      min={0}
                      max={Math.max(32, Math.ceil(settings.time_beats / 4) * 4 + 16)}
                      defaultValue={0}
                      step={0.25}
                      accentColor="#f59e0b"
                      formatValue={(v) => (v <= 0.0001 ? 'Auto' : `${v.toFixed(2)} b`)}
                      onChange={(v) => {
                        const nextMode: TimeStretchMode =
                          v > 0.0001 && settings.stretch_mode === 'Resample'
                            ? 'Stretch'
                            : settings.stretch_mode;
                        patchSettings({ time_beats: v, stretch_mode: nextMode });
                      }}
                      onCommit={(v) => commitNow({ ...settings, time_beats: v }, mixerTrack)}
                    />
                  </div>

                  <div className="cs-mode-box">
                    <span className="cs-micro-lbl">Mode</span>
                    <select
                      className="cs-select"
                      value={settings.stretch_mode}
                      onChange={(e) =>
                        patchSettings({ stretch_mode: e.target.value as TimeStretchMode }, true)
                      }
                    >
                      <option value="Resample">Resample</option>
                      <option value="Stretch">Stretch (Keep Pitch)</option>
                      <option value="StretchPro">Stretch Pro (Formant)</option>
                    </select>
                  </div>
                </div>

                {/* Быстрая подгонка под BPM исходника (например 90 BPM песня -> 120 BPM проект) */}
                <div className="cs-bpm-fit-row">
                  <button
                    className={`cs-mini-chip ${settings.time_beats <= 0.0001 ? 'active' : ''}`}
                    onClick={() => patchSettings({ time_beats: 0, time_mul: 1, source_bpm: 0 }, true)}
                    title="Отвязать от темпа (играет в оригинальной скорости)"
                  >
                    Auto
                  </button>
                  {[4, 8, 16, 32].map((b) => (
                    <button
                      key={b}
                      className={`cs-mini-chip ${
                        Math.abs(settings.time_beats - b) < 0.01 ? 'active' : ''
                      }`}
                      onClick={() =>
                        patchSettings(
                          {
                            time_beats: b,
                            stretch_mode:
                              settings.stretch_mode === 'Resample'
                                ? 'Stretch'
                                : settings.stretch_mode,
                          },
                          true
                        )
                      }
                    >
                      {b / 4} bar
                    </button>
                  ))}
                  <div className="cs-fit-bpm-wrap" title="Укажи оригинальный BPM трека и нажми Fit">
                    <input
                      type="number"
                      className="cs-num-input wide"
                      placeholder="Src BPM"
                      min={20}
                      max={300}
                      value={srcBpmDraft}
                      onChange={(e) => setSrcBpmDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          const v = Number(srcBpmDraft);
                          if (v >= 20 && v <= 300) fitToSourceBpm(v);
                        }
                      }}
                    />
                    <button
                      className="cs-mini-chip fit"
                      onClick={() => {
                        const v = Number(srcBpmDraft) || projectBpm;
                        fitToSourceBpm(v);
                      }}
                    >
                      Fit BPM
                    </button>
                  </div>
                </div>
              </div>

              <div className="cs-card">
                <div className="cs-card-title">Precomputed effects</div>
                <div className="cs-check-grid">
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.precomputed.remove_dc}
                      onChange={(e) => patchPrecomputed({ remove_dc: e.target.checked }, true)}
                    />
                    <span>Remove DC offset</span>
                  </label>
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.precomputed.reverse_polarity}
                      onChange={(e) =>
                        patchPrecomputed({ reverse_polarity: e.target.checked }, true)
                      }
                    />
                    <span>Reverse polarity</span>
                  </label>
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.precomputed.normalize}
                      onChange={(e) => patchPrecomputed({ normalize: e.target.checked }, true)}
                    />
                    <span>Normalize</span>
                  </label>
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.precomputed.fade_stereo}
                      onChange={(e) => patchPrecomputed({ fade_stereo: e.target.checked }, true)}
                    />
                    <span>Fade stereo</span>
                  </label>
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.precomputed.reverse}
                      onChange={(e) => patchPrecomputed({ reverse: e.target.checked }, true)}
                    />
                    <span>Reverse</span>
                  </label>
                  <label className="cs-check">
                    <input
                      type="checkbox"
                      checked={settings.precomputed.swap_stereo}
                      onChange={(e) => patchPrecomputed({ swap_stereo: e.target.checked }, true)}
                    />
                    <span>Swap stereo</span>
                  </label>
                </div>

                <div className="cs-knobs-row six">
                  <StudioKnob
                    label="SMP START"
                    value={settings.precomputed.smp_start}
                    min={0}
                    max={0.95}
                    defaultValue={0}
                    step={0.01}
                    size={28}
                    formatValue={formatPct}
                    onChange={(v) => patchPrecomputed({ smp_start: v })}
                    onCommit={(v) =>
                      commitNow(
                        { ...settings, precomputed: { ...settings.precomputed, smp_start: v } },
                        mixerTrack
                      )
                    }
                  />
                  <StudioKnob
                    label="LENGTH"
                    value={settings.precomputed.smp_length}
                    min={0.02}
                    max={1}
                    defaultValue={1}
                    step={0.01}
                    size={28}
                    accentColor="#f97316"
                    formatValue={formatPct}
                    onChange={(v) => patchPrecomputed({ smp_length: v })}
                    onCommit={(v) =>
                      commitNow(
                        { ...settings, precomputed: { ...settings.precomputed, smp_length: v } },
                        mixerTrack
                      )
                    }
                  />
                  <StudioKnob
                    label="IN"
                    value={settings.precomputed.fade_in}
                    min={0}
                    max={1}
                    defaultValue={0}
                    step={0.01}
                    size={28}
                    accentColor="#fbbf24"
                    formatValue={formatPct}
                    onChange={(v) => patchPrecomputed({ fade_in: v })}
                    onCommit={(v) =>
                      commitNow(
                        { ...settings, precomputed: { ...settings.precomputed, fade_in: v } },
                        mixerTrack
                      )
                    }
                  />
                  <StudioKnob
                    label="OUT"
                    value={settings.precomputed.fade_out}
                    min={0}
                    max={1}
                    defaultValue={0}
                    step={0.01}
                    size={28}
                    accentColor="#fbbf24"
                    formatValue={formatPct}
                    onChange={(v) => patchPrecomputed({ fade_out: v })}
                    onCommit={(v) =>
                      commitNow(
                        { ...settings, precomputed: { ...settings.precomputed, fade_out: v } },
                        mixerTrack
                      )
                    }
                  />
                  <StudioKnob
                    label="XFADE"
                    value={settings.precomputed.crossfade}
                    min={0}
                    max={1}
                    defaultValue={0}
                    step={0.01}
                    size={28}
                    formatValue={formatPct}
                    onChange={(v) => patchPrecomputed({ crossfade: v })}
                    onCommit={(v) =>
                      commitNow(
                        { ...settings, precomputed: { ...settings.precomputed, crossfade: v } },
                        mixerTrack
                      )
                    }
                  />
                  <StudioKnob
                    label="TRIM"
                    value={settings.precomputed.trim_threshold}
                    min={0}
                    max={1}
                    defaultValue={0}
                    step={0.01}
                    size={28}
                    formatValue={formatPct}
                    onChange={(v) => patchPrecomputed({ trim_threshold: v })}
                    onCommit={(v) =>
                      commitNow(
                        {
                          ...settings,
                          precomputed: { ...settings.precomputed, trim_threshold: v },
                        },
                        mixerTrack
                      )
                    }
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Нижняя интерактивная волна */}
          <div className="cs-wave-wrap">
            <div className="cs-wave-overlay">
              <span className="cs-wave-meta">
                {previewInfo
                  ? `${previewInfo.sample_rate} Hz · ${previewInfo.duration_secs.toFixed(2)}s`
                  : 'Waveform'}
              </span>
              <div className="cs-wave-btns">
                {filePath && (
                  <>
                    <button
                      className="cs-btn-xs"
                      onClick={() => onPreviewFile(filePath, true)}
                      title="Прослушать исходный файл"
                    >
                      ▶
                    </button>
                    <button className="cs-btn-xs" onClick={onStopPreview} title="Стоп">
                      ■
                    </button>
                  </>
                )}
              </div>
            </div>

            <canvas
              ref={waveCanvasRef}
              width={596}
              height={96}
              className="cs-wave-canvas"
              onWheel={(e) => {
                e.preventDefault();
                const nextZoom = Math.min(16, Math.max(1, waveZoom * (e.deltaY < 0 ? 1.2 : 0.85)));
                setWaveZoom(nextZoom);
                const maxOff = Math.max(0, 1 - 1 / nextZoom);
                setWaveOffset((o) => Math.min(maxOff, o));
              }}
            />

            {waveZoom > 1.05 && (
              <input
                type="range"
                className="cs-wave-scroll"
                min={0}
                max={Math.max(0.001, 1 - 1 / waveZoom)}
                step={0.005}
                value={waveOffset}
                onChange={(e) => setWaveOffset(Number(e.target.value))}
              />
            )}
          </div>
        </div>
      ) : activeTab === 'env' ? (
        <ChannelSettingsTabEnv
          ins={settings.ins ?? defaultInstrumentTabSettings()}
          onChange={(nextIns, immediate) => patchSettings({ ins: nextIns }, immediate)}
        />
      ) : (
        <ChannelSettingsTabMisc
          selfCutGroup={target.kind === 'channel' ? Math.min(16, target.channelId + 1) : 1}
          misc={settings.misc ?? defaultMiscTabSettings()}
          ins={settings.ins ?? defaultInstrumentTabSettings()}
          onChangeMisc={(nextMisc, immediate) => patchSettings({ misc: nextMisc }, immediate)}
          onChangeIns={(nextIns, immediate) => patchSettings({ ins: nextIns }, immediate)}
        />
      )}
    </div>
  );
}