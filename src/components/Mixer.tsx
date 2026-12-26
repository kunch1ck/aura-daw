import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import type {
  AutoGainRole,
  ChannelInfo,
  DragPayload,
  MixerRoute,
  MixerTrackInfo,
  RenameColorTarget,
} from '../types/audio';

interface MixerProps {
  tracks: MixerTrackInfo[];
  channels: ChannelInfo[];
  selectedMixerId: number;
  autoGainMaster: boolean;
  activeDrag: DragPayload | null;
  onRequestRenameColor: (target: RenameColorTarget) => void;
  onSelectMixer: (id: number) => void;
  onUpdateMixerTrack: (track: MixerTrackInfo, patch: Partial<MixerTrackInfo>) => void;
  onToggleArm: (mixerId: number, arm: boolean) => void;
  onSetMonitor: (mixerId: number, monitorMode: number, inputSource: number) => void;
  onAutoBalanceBeat: () => void;
  onToggleAutoGainMaster: (enabled: boolean) => void;
  onSetMixerAutoGain: (mixerId: number, enabled: boolean, role: AutoGainRole) => void;
  onCommitAutoGain: (gains: [number, number][]) => void;
  onAddMixerTrack: (isSend: boolean) => void;
  onDeleteMixerTrack: (mixerId: number) => void;
  onUpdateMixerRoutes: (mixerId: number, routes: MixerRoute[]) => void;
  onOpenFxGui: (instanceId: number) => void;
  onToggleFxBypass: (instanceId: number, bypass: boolean) => void;
  onMoveFx: (mixerId: number, fromIdx: number, toIdx: number) => void;
  onReplaceFx: (
    mixerId: number,
    replaceIdx: number,
    plug: Extract<DragPayload, { kind: 'plugin' }>
  ) => void;
  onRemoveFx: (instanceId: number) => void;
  onDropPluginOnMixer: (
    mixerId: number,
    plug: Extract<DragPayload, { kind: 'plugin' }>
  ) => void;
}

const MAX_MIXER_SLOTS = 48;
const WAVE_HIST_LEN = 160;

const ROLE_ORDER: AutoGainRole[] = ['Auto', 'Drums', 'Bass', 'LeadSolo', 'Backing'];

function roleShortLabel(role?: AutoGainRole): string {
  switch (role) {
    case 'Drums':
      return 'DRUM';
    case 'Bass':
      return 'BASS';
    case 'LeadSolo':
      return 'SOLO';
    case 'Backing':
      return 'BG';
    default:
      return 'AUTO';
  }
}

function gainToDb(vol: number): string {
  if (vol <= 0.005) return '-∞';
  const db = 20 * Math.log10(vol);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)}`;
}

function formatSignalDb(peak: number): { text: string; tier: 'idle' | 'ok' | 'hot' | 'clip' } {
  if (peak <= 0.0005) return { text: '-∞', tier: 'idle' };
  const db = 20 * Math.log10(peak);
  if (db >= -0.05) return { text: 'CLIP', tier: 'clip' };
  if (db >= -3.0) return { text: db.toFixed(1), tier: 'hot' };
  return { text: db.toFixed(1), tier: 'ok' };
}

function formatPanLabel(pan: number): string {
  const pct = Math.round(pan * 100);
  if (pct === 0) return 'C';
  return pct < 0 ? `L${Math.abs(pct)}` : `R${pct}`;
}

export function Mixer({
  tracks,
  channels,
  selectedMixerId,
  autoGainMaster,
  activeDrag,
  onRequestRenameColor,
  onSelectMixer,
  onUpdateMixerTrack,
  onToggleArm,
  onSetMonitor,
  onAutoBalanceBeat,
  onToggleAutoGainMaster,
  onSetMixerAutoGain,
  onCommitAutoGain,
  onAddMixerTrack,
  onDeleteMixerTrack,
  onUpdateMixerRoutes,
  onOpenFxGui,
  onToggleFxBypass,
  onMoveFx,
  onReplaceFx,
  onRemoveFx,
  onDropPluginOnMixer,
}: MixerProps) {
  const [meterMode, setMeterMode] = useState<'peak' | 'wave'>('peak');

  const stripsScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = stripsScrollRef.current;
    if (!el) return;
    let target = el.scrollLeft;
    let rafId: number | null = null;

    const step = () => {
      const diff = target - el.scrollLeft;
      if (Math.abs(diff) < 0.5) {
        el.scrollLeft = target;
        rafId = null;
        return;
      }
      el.scrollLeft += diff * 0.22;
      rafId = requestAnimationFrame(step);
    };

    const onWheel = (e: WheelEvent) => {
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 0 || e.ctrlKey) return;
      const routeList = (e.target as HTMLElement | null)?.closest('.route-list');
      if (routeList && routeList.scrollHeight > routeList.clientHeight) return;

      e.preventDefault();
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (rafId === null) target = el.scrollLeft;
      target = Math.max(0, Math.min(maxScroll, target + delta * 1.1));
      if (rafId === null) rafId = requestAnimationFrame(step);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);
  const meterRefs = useRef<(HTMLDivElement | null)[]>([]);
  const peakHoldRefs = useRef<(HTMLDivElement | null)[]>([]);
  const sigDbRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const waveCanvasRefs = useRef<(HTMLCanvasElement | null)[]>([]);
  const agMarkerRefs = useRef<(HTMLDivElement | null)[]>([]);
  const agDbRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const selectedSigRef = useRef<HTMLSpanElement | null>(null);

  const latestAutoGainsRef = useRef<Float32Array>(new Float32Array(MAX_MIXER_SLOTS).fill(1.0));
  const holdValsRef = useRef<Float32Array>(new Float32Array(MAX_MIXER_SLOTS));
  const holdTimersRef = useRef<Float32Array>(new Float32Array(MAX_MIXER_SLOTS));
  const clipFlagsRef = useRef<Uint8Array>(new Uint8Array(MAX_MIXER_SLOTS));
  const waveRingRef = useRef<Float32Array[]>(
    Array.from({ length: MAX_MIXER_SLOTS }, () => new Float32Array(WAVE_HIST_LEN))
  );
  const waveHeadRef = useRef<number>(0);

  const meterModeRef = useRef(meterMode);
  meterModeRef.current = meterMode;
  const selectedMixerIdRef = useRef(selectedMixerId);
  selectedMixerIdRef.current = selectedMixerId;
  const tracksRef = useRef(tracks);
  tracksRef.current = tracks;
  const autoGainMasterRef = useRef(autoGainMaster);
  autoGainMasterRef.current = autoGainMaster;

  const [hoveredMixerId, setHoveredMixerId] = useState<number | null>(null);
  const [hoverSlotIdx, setHoverSlotIdx] = useState<number | 'append' | null>(null);
  const [draggingFxIdx, setDraggingFxIdx] = useState<number | null>(null);
  const [reorderTargetIdx, setReorderTargetIdx] = useState<number | null>(null);
  const dwellTimerRef = useRef<number | null>(null);

  const isDraggingFx = activeDrag?.kind === 'plugin' && !activeDrag.isInstrument;

  useEffect(() => {
    if (!isDraggingFx) {
      setHoveredMixerId(null);
      setHoverSlotIdx(null);
      if (dwellTimerRef.current !== null) {
        clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
    }
  }, [isDraggingFx]);

  useEffect(() => {
    if (draggingFxIdx === null) return;
    const onWinUp = () => {
      setDraggingFxIdx(null);
      setReorderTargetIdx(null);
    };
    window.addEventListener('mouseup', onWinUp);
    return () => window.removeEventListener('mouseup', onWinUp);
  }, [draggingFxIdx]);

  useEffect(() => {
    if (!autoGainMaster) {
      latestAutoGainsRef.current.fill(1.0);
      for (let i = 0; i < MAX_MIXER_SLOTS; i++) {
        const mk = agMarkerRefs.current[i];
        if (mk) mk.style.opacity = '0';
        const lbl = agDbRefs.current[i];
        if (lbl) {
          lbl.textContent = '';
          lbl.dataset.dir = 'idle';
        }
      }
    }
  }, [autoGainMaster]);

  const resetAllPeaks = () => {
    holdValsRef.current.fill(0);
    holdTimersRef.current.fill(0);
    clipFlagsRef.current.fill(0);
    for (let i = 0; i < MAX_MIXER_SLOTS; i++) {
      const el = sigDbRefs.current[i];
      if (el) {
        el.textContent = '-∞';
        el.dataset.tier = 'idle';
      }
    }
  };

  useEffect(() => {
    let lastTextMs = 0;

    return subscribeTelemetry((data) => {
      const now = performance.now();
      const updateText = now - lastTextMs >= 85;
      if (updateText) lastTextMs = now;

      const head = (waveHeadRef.current + 1) % WAVE_HIST_LEN;
      waveHeadRef.current = head;
      const mode = meterModeRef.current;
      const agMasterOn = autoGainMasterRef.current;

      for (let i = 0; i < data.mixerPeaks.length && i < MAX_MIXER_SLOTS; i++) {
        const pk = data.mixerPeaks[i];
        waveRingRef.current[i][head] = pk;

        if (pk >= 0.985) {
          clipFlagsRef.current[i] = 1;
        }
        if (pk >= holdValsRef.current[i]) {
          holdValsRef.current[i] = pk;
          holdTimersRef.current[i] = now;
        } else if (now - holdTimersRef.current[i] > 550) {
          holdValsRef.current[i] *= 0.92;
          if (holdValsRef.current[i] < 0.0005) holdValsRef.current[i] = 0;
        }

        if (mode === 'peak') {
          const bar = meterRefs.current[i];
          if (bar) {
            const db = pk <= 0.0001 ? -60 : 20 * Math.log10(pk);
            const pct = Math.min(100, Math.max(0, ((db + 54) / 54) * 100));
            bar.style.height = `${pct.toFixed(1)}%`;
          }
          const holdEl = peakHoldRefs.current[i];
          if (holdEl) {
            const hv = holdValsRef.current[i];
            if (hv <= 0.0005) {
              holdEl.style.opacity = '0';
            } else {
              const hdb = 20 * Math.log10(hv);
              const hpct = Math.min(99, Math.max(0, ((hdb + 54) / 54) * 100));
              holdEl.style.opacity = '1';
              holdEl.style.bottom = `${hpct.toFixed(1)}%`;
            }
          }
        } else {
          const c = waveCanvasRefs.current[i];
          if (c) {
            const ctx = c.getContext('2d');
if (ctx) {
              const dpr = window.devicePixelRatio || 1;
              const cw = Math.max(20, c.clientWidth || 26);
              const ch = Math.max(60, c.clientHeight || 110);
              const pw = Math.round(cw * dpr);
              const ph = Math.round(ch * dpr);
              if (c.width !== pw || c.height !== ph) {
                c.width = pw;
                c.height = ph;
              }
              const ring = waveRingRef.current[i];
              const mtColor = tracksRef.current.find((t) => t.id === i)?.color ?? '#22d3ee';

              ctx.fillStyle = '#0c0f15';
              ctx.fillRect(0, 0, pw, ph);

              ctx.fillStyle = 'rgba(255,255,255,0.08)';
              ctx.fillRect(Math.floor(pw / 2), 0, Math.max(1, Math.round(dpr)), ph);

              const mid = pw * 0.5;
              const maxHalf = pw * 0.46;
              for (let row = 0; row < ph; row++) {
                const histIdx = Math.min(
                  WAVE_HIST_LEN - 1,
                  Math.floor((row / ph) * WAVE_HIST_LEN)
                );
                const idx = (head - histIdx + WAVE_HIST_LEN) % WAVE_HIST_LEN;
                const amp = Math.min(1, ring[idx]);
                const halfW = amp * maxHalf;
                if (halfW >= 0.5) {
                  ctx.fillStyle = amp >= 0.96 ? '#ef4444' : mtColor;
                  ctx.fillRect(Math.floor(mid - halfW), row, Math.max(1, Math.ceil(halfW * 2)), 1);
                }
              }
            }
          }
        }

        // Визуальный индикатор Auto-Gain прямо на каждом фейдере
        if (i > 0 && data.mixerAutoGains && i < data.mixerAutoGains.length) {
          const ag = data.mixerAutoGains[i] || 1.0;
          latestAutoGainsRef.current[i] = ag;
          const tr = tracksRef.current.find((t) => t.id === i);
          const agOn = agMasterOn && tr && tr.auto_gain_enabled !== false;

          const mk = agMarkerRefs.current[i];
          if (mk) {
            if (!agOn || !tr) {
              mk.style.opacity = '0';
            } else {
              const effVol = Math.min(1.3, Math.max(0, tr.volume * ag));
              const pct = (effVol / 1.3) * 90 + 5;
              mk.style.opacity = '1';
              mk.style.bottom = `${pct.toFixed(1)}%`;
            }
          }

          if (updateText) {
            const agLbl = agDbRefs.current[i];
            if (agLbl) {
              if (!agOn) {
                agLbl.textContent = '';
                agLbl.dataset.dir = 'idle';
              } else {
                const db = 20 * Math.log10(Math.max(0.01, ag));
                const sign = db >= 0.05 ? '+' : '';
                agLbl.textContent = `AG ${sign}${db.toFixed(1)}`;
                agLbl.dataset.dir = db > 0.15 ? 'boost' : db < -0.15 ? 'cut' : 'flat';
              }
            }
          }
        }

        if (updateText) {
          const lbl = sigDbRefs.current[i];
          const dispVal = Math.max(pk, holdValsRef.current[i]);
          const fmt = clipFlagsRef.current[i]
            ? { text: 'CLIP', tier: 'clip' as const }
            : formatSignalDb(dispVal);

          if (lbl) {
            lbl.textContent = fmt.text;
            lbl.dataset.tier = fmt.tier;
          }
          if (i === selectedMixerIdRef.current && selectedSigRef.current) {
            selectedSigRef.current.textContent =
              fmt.text === '-∞' ? '-∞ dB' : fmt.text === 'CLIP' ? 'CLIP!' : `${fmt.text} dB`;
            selectedSigRef.current.dataset.tier = fmt.tier;
          }
        }
      }
    });
  }, []);

  const handleStripEnter = (mixerId: number) => {
    if (!isDraggingFx) return;
    setHoveredMixerId(mixerId);
    if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
    dwellTimerRef.current = window.setTimeout(() => {
      onSelectMixer(mixerId);
    }, 220);
  };

  const handleStripLeave = () => {
    setHoveredMixerId(null);
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  };

  const handleCommitClick = () => {
    const gains: [number, number][] = [];
    for (const mt of tracks) {
      if (mt.id > 0 && mt.auto_gain_enabled !== false) {
        gains.push([mt.id, latestAutoGainsRef.current[mt.id] || 1.0]);
      }
    }
    onCommitAutoGain(gains);
  };

  const selectedTrack = tracks.find((t) => t.id === selectedMixerId) ?? tracks[0];
  const routedChannels = channels.filter((c) => c.mixer_track === selectedMixerId);
  const incomingTracks = tracks.filter(
    (t) =>
      t.id !== selectedMixerId &&
      (t.routes ?? []).some((r) => r.enabled && r.target_id === selectedMixerId)
  );

  const selectedRoutes = selectedTrack?.routes ?? [];
  const availableTargets = tracks.filter(
    (t) =>
      selectedTrack &&
      t.id !== selectedTrack.id &&
      !selectedRoutes.some((r) => r.target_id === t.id)
  );

  const beginFxReorderDrag = (e: React.MouseEvent, idx: number) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    const startY = e.clientY;
    let started = false;

    const onMove = (ev: MouseEvent) => {
      if (!started && Math.abs(ev.clientY - startY) >= 5) {
        started = true;
        setDraggingFxIdx(idx);
        setReorderTargetIdx(idx);
      }
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const renderRouteBadge = (mt: MixerTrackInfo) => {
    if (mt.id === 0) return 'OUT';
    const enabled = (mt.routes ?? []).filter((r) => r.enabled);
    if (enabled.length === 0) return '—';
    const first = tracks.find((t) => t.id === enabled[0].target_id);
    const short =
      enabled[0].target_id === 0
        ? 'M'
        : first?.is_send
          ? `S${first.name.replace(/\D+/g, '') || first.id}`
          : `${enabled[0].target_id}`;
    return enabled.length > 1 ? `→${short}+${enabled.length - 1}` : `→${short}`;
  };

  return (
    <div
      className="mx-root"
      onContextMenu={(e) => {
        const el = e.target as HTMLElement;
        if (el.tagName !== 'TEXTAREA') e.preventDefault();
      }}
    >
      {/* Верхняя полоса управления Микшером */}
      <div className="mx-topbar">
        <div className="mx-tb-left">
          <span className="mx-tb-title">Mixer</span>
          <div className="mx-mode-seg" title="Переключить отображение: Уровень dB или Волна">
            <button
              className={meterMode === 'peak' ? 'active' : ''}
              onClick={() => setMeterMode('peak')}
            >
              📊 Peak dB
            </button>
            <button
              className={meterMode === 'wave' ? 'active' : ''}
              onClick={() => setMeterMode('wave')}
            >
              〰 Wave
            </button>
          </div>
          <button
            className="mx-mini-btn"
            onClick={resetAllPeaks}
            title="Сбросить пики и индикаторы CLIP"
          >
            Reset Peaks
          </button>

          <span className="mx-tb-sep" />

          <button
            className="mx-ag-mix-btn"
            onClick={onAutoBalanceBeat}
            title="Проанализировать прописанный бит/аудио и выставить баланс всех фейдеров микшера"
          >
            ⚡ Auto-Mix Beat
          </button>

          <button
            className={`mx-ag-rt-btn ${autoGainMaster ? 'active' : ''}`}
            onClick={() => onToggleAutoGainMaster(!autoGainMaster)}
            title="Реалтайм Auto-Gain: автоматически выравнивает громкость и выделяет SOLO-инструменты"
          >
            🤖 Auto-Gain: {autoGainMaster ? 'ON' : 'OFF'}
          </button>

          {autoGainMaster && (
            <button
              className="mx-ag-apply-btn"
              onClick={handleCommitClick}
              title="Зафиксировать текущие поправки Auto-Gain прямо в фейдеры и выключить Auto-Gain"
            >
              ✓ В фейдеры
            </button>
          )}
        </div>

        <div className="mx-tb-right">
          <button
            className="mx-add-top-btn"
            onClick={() => onAddMixerTrack(false)}
            title="Добавить новый Insert канал"
          >
            + Insert
          </button>
          <button
            className="mx-add-top-btn send"
            onClick={() => onAddMixerTrack(true)}
            title="Добавить новый Send канал"
          >
            + Send
          </button>
        </div>
      </div>

      {/* Основная зона: Стрипы + Правая панель FX/Routing */}
      <div className="mx-body">
        <div className="mx-strips-scroll" ref={stripsScrollRef}>
          {tracks.map((mt) => {
            const selected = mt.id === selectedMixerId;
            const isMaster = mt.id === 0;
            const isSend = Boolean(mt.is_send);
            const isArmed = Boolean(mt.arm);
            const monMode = mt.monitor_mode ?? 0;
            const inSrc = mt.input_source ?? 0;
            const agEnabled = mt.auto_gain_enabled !== false;
            const agRole = mt.auto_gain_role ?? 'Auto';
            const isDropTarget = isDraggingFx && hoveredMixerId === mt.id;
            const faderPct = Math.min(100, Math.max(0, (mt.volume / 1.3) * 100));
            const panPct = ((mt.pan + 1) / 2) * 100;

            return (
              <div
                key={mt.id}
                className={`mx-strip ${selected ? 'selected' : ''} ${
                  isMaster ? 'master' : ''
                } ${isSend ? 'send-track' : ''} ${isArmed ? 'armed' : ''} ${
                  isDropTarget ? 'drop-highlight' : ''
                }`}
                style={{ '--strip-col': mt.color } as React.CSSProperties}
                onClick={() => onSelectMixer(mt.id)}
                onContextMenu={(e) => {
                  if ((e.target as HTMLElement).closest('input, button, select')) return;
                  e.preventDefault();
                  e.stopPropagation();
                  onRequestRenameColor({
                    kind: 'mixer',
                    id: mt.id,
                    name: mt.name,
                    color: mt.color,
                    x: e.clientX,
                    y: e.clientY,
                  });
                }}
                onMouseEnter={() => handleStripEnter(mt.id)}
                onMouseLeave={handleStripLeave}
                onMouseUp={(e) => {
                  if (e.button === 0 && isDraggingFx && activeDrag?.kind === 'plugin') {
                    onSelectMixer(mt.id);
                    onDropPluginOnMixer(mt.id, activeDrag);
                    setHoveredMixerId(null);
                  }
                }}
              >
                <div className="mx-strip-accent" style={{ background: mt.color }} />

                <div className="mx-head">
                  <div className="mx-title-row">
                    <span
                      className="mx-name"
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onRequestRenameColor({
                          kind: 'mixer',
                          id: mt.id,
                          name: mt.name,
                          color: mt.color,
                          x: e.clientX,
                          y: e.clientY,
                        });
                      }}
                      title={`${mt.name} (2×клик или ПКМ: переименовать и сменить цвет)`}
                    >
                      {mt.name}
                    </span>
                    {!isMaster && tracks.length > 2 && (
                      <button
                        className="mx-del-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteMixerTrack(mt.id);
                        }}
                        title={`Удалить ${mt.name}`}
                      >
                        ✕
                      </button>
                    )}
                  </div>

                  {/* Живой уровень сигнала в dB */}
                  <span
                    ref={(el) => {
                      sigDbRefs.current[mt.id] = el;
                    }}
                    className="mx-sig-db"
                    data-tier="idle"
                    onClick={(e) => {
                      e.stopPropagation();
                      clipFlagsRef.current[mt.id] = 0;
                      holdValsRef.current[mt.id] = 0;
                    }}
                    title="Живой пиковый уровень сигнала (клик — сбросить)"
                  >
                    -∞
                  </span>
                </div>

                {/* Панорама */}
                <div className="mx-pan-wrap">
                  <input
                    type="range"
                    className="pmx-slim-slider mx-pan-slider"
                    style={{ '--val': `${panPct.toFixed(1)}%` } as React.CSSProperties}
                    min={-1}
                    max={1}
                    step={0.05}
                    value={mt.pan}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      onUpdateMixerTrack(mt, { pan: 0 });
                    }}
                    onChange={(e) => onUpdateMixerTrack(mt, { pan: Number(e.target.value) })}
                    title={`Pan: ${formatPanLabel(mt.pan)} (2×клик: центр)`}
                  />
                </div>

                {/* Зона: Измеритель / Волна + Вертикальный фейдер + Маркер Auto-Gain */}
                <div className="mx-fader-area">
                  {meterMode === 'peak' ? (
                    <div className="mx-meter-wrap">
                      <div className="mx-meter-ticks">
                        <span>0</span>
                        <span>6</span>
                        <span>12</span>
                        <span>24</span>
                        <span>48</span>
                      </div>
                      <div className="mx-meter-bg">
                        <div
                          ref={(el) => {
                            meterRefs.current[mt.id] = el;
                          }}
                          className="mx-meter-fill"
                        />
                        <div
                          ref={(el) => {
                            peakHoldRefs.current[mt.id] = el;
                          }}
                          className="mx-meter-hold"
                        />
                      </div>
                    </div>
                  ) : (
                    <canvas
                      ref={(el) => {
                        waveCanvasRefs.current[mt.id] = el;
                      }}
                      width={26}
                      height={110}
                      className="mx-wave-canvas"
                      title="Живая волна канала"
                    />
                  )}

                  <div className="mx-fader-wrap">
                    <input
                      type="range"
                      className="mx-v-fader"
                      style={{ '--val': `${faderPct.toFixed(1)}%` } as React.CSSProperties}
                      min={0}
                      max={1.3}
                      step={0.01}
                      value={mt.volume}
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        onUpdateMixerTrack(mt, { volume: 1.0 });
                      }}
                      onChange={(e) => onUpdateMixerTrack(mt, { volume: Number(e.target.value) })}
                      title={`Громкость фейдера: ${gainToDb(mt.volume)} dB (2×клик: 0.0 dB)`}
                    />
                    {!isMaster && (
                      <div
                        ref={(el) => {
                          agMarkerRefs.current[mt.id] = el;
                        }}
                        className="mx-ag-marker"
                        title="Итоговый уровень с учётом Auto-Gain"
                      />
                    )}
                  </div>
                </div>

                {/* Текущее значение фейдера в dB + живой сдвиг Auto-Gain */}
                <div className="mx-fader-db-row">
                  <span className="mx-fader-db">{gainToDb(mt.volume)} dB</span>
                  {!isMaster && (
                    <span
                      ref={(el) => {
                        agDbRefs.current[mt.id] = el;
                      }}
                      className="mx-ag-db"
                      data-dir="idle"
                    />
                  )}
                </div>

                <div className="mixer-fx-leds">
                  {Array.from({ length: Math.max(4, Math.min(6, mt.fx_chain.length)) }, (_, i) => {
                    const fx = mt.fx_chain[i];
                    return (
                      <span
                        key={i}
                        className={`fx-led ${fx ? (fx.bypass ? 'off' : 'on') : ''}`}
                      />
                    );
                  })}
                </div>

                <div className="mixer-btns">
                  <button
                    className={`ms-btn mute ${mt.mute ? 'active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateMixerTrack(mt, { mute: !mt.mute });
                    }}
                  >
                    M
                  </button>
                  {!isMaster && (
                    <>
                      <button
                        className={`ms-btn solo ${mt.solo ? 'active' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onUpdateMixerTrack(mt, { solo: !mt.solo });
                        }}
                      >
                        S
                      </button>
                      <button
                        className={`ms-btn arm ${isArmed ? 'active' : ''}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onToggleArm(mt.id, !isArmed);
                        }}
                        title={
                          isArmed
                            ? 'Снять Arm (дорожка не будет записываться)'
                            : 'Arm (подготовить дорожку к аудиозаписи)'
                        }
                      >
                        ●
                      </button>
                    </>
                  )}
                </div>

                {!isMaster && (
                  <div className="mx-ag-row" onClick={(e) => e.stopPropagation()}>
                    <button
                      className={`mx-ag-btn ${agEnabled ? 'on' : ''}`}
                      onClick={() => onSetMixerAutoGain(mt.id, !agEnabled, agRole)}
                      title="Разрешить Auto-Gain для этой дорожки"
                    >
                      AG
                    </button>
                    <button
                      className={`mx-role-btn role-${agRole}`}
                      onClick={() => {
                        const next = ROLE_ORDER[(ROLE_ORDER.indexOf(agRole) + 1) % ROLE_ORDER.length];
                        onSetMixerAutoGain(mt.id, agEnabled, next);
                      }}
                      title="Роль в миксе: AUTO (сам определяет) → DRUM → BASS → SOLO (выделяет соло!) → BG (аккомпанемент)"
                    >
                      {roleShortLabel(agRole)}
                    </button>
                  </div>
                )}

                {!isMaster && (
                  <div className="mx-mon-row" onClick={(e) => e.stopPropagation()}>
                    <button
                      className={`mx-mon-btn mode-${monMode}`}
                      onClick={() => onSetMonitor(mt.id, (monMode + 1) % 3, inSrc)}
                      title="Мониторинг входа: OFF (выкл) → AUTO (при записи/стопе) → IN (всегда)"
                    >
                      {monMode === 2 ? 'IN' : monMode === 1 ? 'AUTO' : 'OFF'}
                    </button>
                    <button
                      className="mx-in-src-btn"
                      onClick={() => onSetMonitor(mt.id, monMode, (inSrc + 1) % 3)}
                      title="Источник входа: ST (Stereo) → L (Mono In 1) → R (Mono In 2)"
                    >
                      {inSrc === 1 ? 'L' : inSrc === 2 ? 'R' : 'ST'}
                    </button>
                  </div>
                )}

                <div className="mixer-route-pill" title="Маршрут выхода">
                  {isSend && <span className="send-tag">SND</span>}
                  <span>{renderRouteBadge(mt)}</span>
                </div>
              </div>
            );
          })}
        </div>

        {/* Правая панель FX и роутинга */}
        {selectedTrack && (
          <aside className="mx-fx-dock">
            <div className="mx-fx-hdr">
              <span className="track-dot" style={{ background: selectedTrack.color }} />
              <b>{selectedTrack.name}</b>
              <button
                className="mx-edit-btn"
                onClick={(e) =>
                  onRequestRenameColor({
                    kind: 'mixer',
                    id: selectedTrack.id,
                    name: selectedTrack.name,
                    color: selectedTrack.color,
                    x: e.clientX,
                    y: e.clientY,
                  })
                }
                title="Переименовать и сменить цвет"
              >
                ✎
              </button>
              <span ref={selectedSigRef} className="mx-dock-sig" data-tier="idle">
                -∞ dB
              </span>
              <span className="fx-count-pill">{selectedTrack.fx_chain.length} FX</span>
            </div>

            {(routedChannels.length > 0 || incomingTracks.length > 0) && (
              <div className="mx-routed-info">
                Вход:{' '}
                {[
                  ...routedChannels.map((c) => c.name),
                  ...incomingTracks.map((t) => t.name),
                ].join(', ')}
              </div>
            )}

            {selectedTrack.id !== 0 && (
              <div className="mx-rec-dock-box">
                <div className="mx-rec-dock-row">
                  <button
                    className={`mx-dock-arm-btn ${selectedTrack.arm ? 'active' : ''}`}
                    onClick={() => onToggleArm(selectedTrack.id, !selectedTrack.arm)}
                    title="Включить/выключить запись этой дорожки"
                  >
                    ● {selectedTrack.arm ? 'Armed' : 'Arm'}
                  </button>

                  <div className="mx-mode-seg" title="Мониторинг входа">
                    {(
                      [
                        [0, 'Off'],
                        [1, 'Auto'],
                        [2, 'In'],
                      ] as [number, string][]
                    ).map(([m, lbl]) => (
                      <button
                        key={m}
                        className={(selectedTrack.monitor_mode ?? 0) === m ? 'active' : ''}
                        onClick={() =>
                          onSetMonitor(
                            selectedTrack.id,
                            m,
                            selectedTrack.input_source ?? 0
                          )
                        }
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>

                  <div className="mx-mode-seg" title="Канал входа">
                    {(
                      [
                        [0, 'St'],
                        [1, 'L'],
                        [2, 'R'],
                      ] as [number, string][]
                    ).map(([s, lbl]) => (
                      <button
                        key={s}
                        className={(selectedTrack.input_source ?? 0) === s ? 'active' : ''}
                        onClick={() =>
                          onSetMonitor(
                            selectedTrack.id,
                            selectedTrack.monitor_mode ?? 0,
                            s
                          )
                        }
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="mx-rec-dock-row" style={{ marginTop: 4 }}>
                  <button
                    className={`mx-ag-btn ${selectedTrack.auto_gain_enabled !== false ? 'on' : ''}`}
                    style={{ width: 'auto', padding: '0 6px' }}
                    onClick={() =>
                      onSetMixerAutoGain(
                        selectedTrack.id,
                        !(selectedTrack.auto_gain_enabled !== false),
                        selectedTrack.auto_gain_role ?? 'Auto'
                      )
                    }
                  >
                    AG
                  </button>
                  <div className="mx-mode-seg" style={{ flex: 1 }}>
                    {ROLE_ORDER.map((r) => (
                      <button
                        key={r}
                        style={{ flex: 1, padding: '2px 3px', fontSize: 9 }}
                        className={(selectedTrack.auto_gain_role ?? 'Auto') === r ? 'active' : ''}
                        onClick={() =>
                          onSetMixerAutoGain(
                            selectedTrack.id,
                            selectedTrack.auto_gain_enabled !== false,
                            r
                          )
                        }
                        title={
                          r === 'LeadSolo'
                            ? 'Выделять как Solo / Вокал / Гитара (+2.5 dB, пригибает фон)'
                            : `Роль: ${r}`
                        }
                      >
                        {roleShortLabel(r)}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {selectedTrack.id !== 0 && (
              <div className="mx-routing-box">
                <div className="routing-hdr">
                  <span>Выход / Sends</span>
                  {availableTargets.length > 0 && (
                    <select
                      className="route-add-select"
                      value=""
                      onChange={(e) => {
                        const targetId = Number(e.target.value);
                        if (!Number.isFinite(targetId)) return;
                        onUpdateMixerRoutes(selectedTrack.id, [
                          ...selectedRoutes,
                          {
                            target_id: targetId,
                            amount: targetId === 0 ? 1.0 : 0.35,
                            enabled: true,
                          },
                        ]);
                      }}
                    >
                      <option value="">+ Send / Bus</option>
                      {availableTargets.map((t) => (
                        <option key={t.id} value={t.id}>
                          → {t.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {selectedRoutes.length === 0 ? (
                  <div className="route-empty">Не подключен к выходу (добавь Master или Bus)</div>
                ) : (
                  <div className="route-list">
                    {selectedRoutes.map((rt) => {
                      const target = tracks.find((t) => t.id === rt.target_id);
                      return (
                        <div key={rt.target_id} className={`route-row ${!rt.enabled ? 'off' : ''}`}>
                          <button
                            className={`power-dot ${rt.enabled ? 'on' : ''}`}
                            onClick={() =>
                              onUpdateMixerRoutes(
                                selectedTrack.id,
                                selectedRoutes.map((r) =>
                                  r.target_id === rt.target_id ? { ...r, enabled: !r.enabled } : r
                                )
                              )
                            }
                            title="Вкл/выкл маршрут"
                          />
                          <span className="route-target" title={target?.name ?? 'Target'}>
                            → {target?.name ?? `#${rt.target_id}`}
                          </span>
                          <input
                            type="range"
                            className="route-slider"
                            min={0}
                            max={1.25}
                            step={0.01}
                            value={rt.amount}
                            onDoubleClick={() =>
                              onUpdateMixerRoutes(
                                selectedTrack.id,
                                selectedRoutes.map((r) =>
                                  r.target_id === rt.target_id ? { ...r, amount: 1.0 } : r
                                )
                              )
                            }
                            onChange={(e) => {
                              const val = Number(e.target.value);
                              onUpdateMixerRoutes(
                                selectedTrack.id,
                                selectedRoutes.map((r) =>
                                  r.target_id === rt.target_id ? { ...r, amount: val } : r
                                )
                              );
                            }}
                            title="Уровень подмешивания (2×клик: 100%)"
                          />
                          <span className="route-pct">{Math.round(rt.amount * 100)}%</span>
                          <button
                            className="close-dot"
                            onClick={() =>
                              onUpdateMixerRoutes(
                                selectedTrack.id,
                                selectedRoutes.filter((r) => r.target_id !== rt.target_id)
                              )
                            }
                            title="Отключить маршрут"
                          >
                            ✕
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="mx-fx-slots">
              {selectedTrack.fx_chain.map((fx, idx) => {
                const isReplaceHover = isDraggingFx && hoverSlotIdx === idx;
                const isReorderHover =
                  draggingFxIdx !== null && draggingFxIdx !== idx && reorderTargetIdx === idx;
                const isBeingDragged = draggingFxIdx === idx;

                return (
                  <div
                    key={fx.instance_id}
                    className={`mx-fx-slot ${fx.bypass ? 'bypassed' : ''} ${
                      isReplaceHover ? 'drop-highlight' : ''
                    } ${isReorderHover ? 'fx-reorder-target' : ''} ${
                      isBeingDragged ? 'fx-dragging' : ''
                    }`}
                    onMouseDown={(e) => beginFxReorderDrag(e, idx)}
                    onMouseEnter={() => {
                      if (isDraggingFx) setHoverSlotIdx(idx);
                      if (draggingFxIdx !== null) setReorderTargetIdx(idx);
                    }}
                    onMouseLeave={() => {
                      if (isDraggingFx) setHoverSlotIdx((v) => (v === idx ? null : v));
                    }}
                    onMouseUp={(e) => {
                      if (e.button !== 0) return;
                      if (isDraggingFx && activeDrag?.kind === 'plugin') {
                        e.stopPropagation();
                        setHoverSlotIdx(null);
                        onReplaceFx(selectedTrack.id, idx, activeDrag);
                        return;
                      }
                      if (draggingFxIdx !== null && draggingFxIdx !== idx) {
                        e.stopPropagation();
                        onMoveFx(selectedTrack.id, draggingFxIdx, idx);
                        setDraggingFxIdx(null);
                        setReorderTargetIdx(null);
                      }
                    }}
                    onWheel={(e) => {
                      if (selectedTrack.fx_chain.length < 2) return;
                      e.stopPropagation();
                      const dir = e.deltaY < 0 ? -1 : 1;
                      const nextIdx = idx + dir;
                      if (nextIdx >= 0 && nextIdx < selectedTrack.fx_chain.length) {
                        onMoveFx(selectedTrack.id, idx, nextIdx);
                      }
                    }}
                    title="Колёсико или перетаскивание: сменить позицию · Дроп нового плагина: заменить"
                  >
                    <span className="fx-drag-grip">⋮⋮</span>
                    <button
                      className={`power-dot ${!fx.bypass ? 'on' : ''}`}
                      onClick={() => onToggleFxBypass(fx.instance_id, !fx.bypass)}
                      title="Вкл/Выкл эффект"
                    />
                    <button
                      className="mixer-fx-name"
                      onClick={() => onOpenFxGui(fx.instance_id)}
                      title="Открыть окно эффекта"
                    >
                      {isReplaceHover
                        ? `⇄ Заменить на: ${activeDrag?.kind === 'plugin' ? activeDrag.name : ''}`
                        : `${idx + 1}. ${fx.name}`}
                    </button>
                    <button
                      className="close-dot"
                      onClick={() => onRemoveFx(fx.instance_id)}
                      title="Удалить эффект"
                    >
                      ✕
                    </button>
                  </div>
                );
              })}

              <div
                className={`mixer-fx-add-zone ${
                  isDraggingFx && hoverSlotIdx === 'append' ? 'drop-highlight' : ''
                }`}
                onMouseEnter={() => isDraggingFx && setHoverSlotIdx('append')}
                onMouseLeave={() => setHoverSlotIdx((v) => (v === 'append' ? null : v))}
                onMouseUp={(e) => {
                  if (e.button === 0 && isDraggingFx && activeDrag?.kind === 'plugin') {
                    e.stopPropagation();
                    setHoverSlotIdx(null);
                    onDropPluginOnMixer(selectedTrack.id, activeDrag);
                  }
                }}
              >
                {isDraggingFx
                  ? `+ Добавить «${activeDrag?.kind === 'plugin' ? activeDrag.name : ''}» в конец`
                  : '+ Перетащи FX сюда (без лимита)'}
              </div>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}