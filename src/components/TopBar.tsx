import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { publishTelemetry } from '../state/telemetryBus';
import type { AudioConfigStatus, PatternData, ProjectSnapshot, WorkspaceTab } from '../types/audio';


interface TopBarProps {
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  audioStatus: AudioConfigStatus | null;
  projectBpm: number;
  onBpmProjectSync: (snap: ProjectSnapshot) => void;
  songMode: boolean;
  onToggleSongMode: (song: boolean) => void;
  patterns: PatternData[];
  activePatternId: number;
  onSelectPattern: (id: number) => void;
  onNewProject: () => void;
  onOpenProject: () => void;
  onSaveProject: (saveAs: boolean) => void;
  isRecording: boolean;
  countInBeatsLeft: number;
  metronome: boolean;
  countInBars: number;
  lowLatencyMonitor: boolean;
  recPostFx: boolean;
  onToggleRecording: () => void;
  onToggleMetronome: () => void;
  onCycleCountIn: () => void;
  onToggleLowLatency: () => void;
  onToggleRecPostFx: () => void;
  onTransportStopped: () => void;
  typingPianoEnabled: boolean;
  typingOctave: number;
  midiLedHot: boolean;
  selectedChannelName: string;
  onToggleTypingPiano: () => void;
  onChangeTypingOctave: (nextOct: number) => void;
}

const TABS: WorkspaceTab[] = ['Session', 'Arrangement', 'Modular'];

function shortDriverLabel(name?: string): string {
  if (!name) return 'WASAPI';
  if (name === 'Aura WASAPI (Shared)') return 'WASAPI';
  if (name === 'Aura WASAPI (Exclusive)') return 'WASAPI EX';
  return name;
}

function IconPlay() {
  return (
    <svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor">
      <path d="M2.5 1.8L10.2 6L2.5 10.2V1.8Z" />
    </svg>
  );
}

function IconPause() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor">
      <rect x="2.2" y="2" width="2.6" height="8" rx="0.6" />
      <rect x="7.2" y="2" width="2.6" height="8" rx="0.6" />
    </svg>
  );
}

function IconStop() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor">
      <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1" />
    </svg>
  );
}

function IconRec() {
  return (
    <svg width="10" height="10" viewBox="0 0 12 12" fill="currentColor">
      <circle cx="6" cy="6" r="4.4" />
    </svg>
  );
}

function IconMetro() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none">
      <path
        d="M5.2 13.5L7.3 2.8C7.4 2.3 8.6 2.3 8.7 2.8L10.8 13.5H5.2Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path
        d="M8 11.2L12.2 4.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconBolt() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor">
      <path d="M9.3 1.5L3.4 9.1H7.7L6.7 14.5L12.6 6.9H8.3L9.3 1.5Z" />
    </svg>
  );
}

function IconPiano() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none">
      <rect x="1.5" y="2.5" width="13" height="11" rx="1.6" stroke="currentColor" strokeWidth="1.3" />
      <path d="M5.8 2.5v11M10.2 2.5v11" stroke="currentColor" strokeWidth="1" opacity="0.55" />
      <rect x="4.5" y="2.5" width="2.4" height="6.2" rx="0.6" fill="currentColor" />
      <rect x="9.1" y="2.5" width="2.4" height="6.2" rx="0.6" fill="currentColor" />
    </svg>
  );
}

export function TopBar({
  activeTab,
  onTabChange,
  audioStatus,
  projectBpm,
  onBpmProjectSync,
  songMode,
  onToggleSongMode,
  patterns,
  activePatternId,
  onSelectPattern,
  onNewProject,
  onOpenProject,
  onSaveProject,
  isRecording,
  countInBeatsLeft,
  metronome,
  countInBars,
  lowLatencyMonitor,
  recPostFx,
  onToggleRecording,
  onToggleMetronome,
  onCycleCountIn,
  onToggleLowLatency,
  onToggleRecPostFx,
  onTransportStopped,
  typingPianoEnabled,
  typingOctave,
  midiLedHot,
  selectedChannelName,
  onToggleTypingPiano,
  onChangeTypingOctave,
}: TopBarProps) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [bpm, setBpm] = useState(projectBpm || 128.0);
  const [editingBpm, setEditingBpm] = useState(false);
  const [bpmDraft, setBpmDraft] = useState('128');
  const [gain, setGain] = useState(1.0);
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [recMenuOpen, setRecMenuOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(true);

  const oscCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const meterCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const latencyTextRef = useRef<HTMLSpanElement | null>(null);
  const cpuBarRef = useRef<HTMLDivElement | null>(null);
  const cpuTextRef = useRef<HTMLSpanElement | null>(null);
  const beatTextRef = useRef<HTMLSpanElement | null>(null);
  const bpmInputRef = useRef<HTMLInputElement | null>(null);

  const waveRingRef = useRef<Float32Array>(new Float32Array(256));
  const peakRef = useRef({ l: 0, r: 0, holdL: 0, holdR: 0 });
  const playingRef = useRef(false);
  const isRecordingRef = useRef(isRecording);
  isRecordingRef.current = isRecording;

  useEffect(() => {
    const win = getCurrentWindow();
    void win.isMaximized().then(setIsMaximized).catch(() => {});
    const unlisten = win.onResized(() => {
      void win.isMaximized().then(setIsMaximized).catch(() => {});
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (projectBpm > 0) setBpm(projectBpm);
  }, [projectBpm]);

  useEffect(() => {
    if (editingBpm && bpmInputRef.current) {
      bpmInputRef.current.focus();
      bpmInputRef.current.select();
    }
  }, [editingBpm]);

  useEffect(() => {
    const closeMenus = () => {
      setFileMenuOpen(false);
      setRecMenuOpen(false);
    };
    if (fileMenuOpen || recMenuOpen) window.addEventListener('click', closeMenus);
    return () => window.removeEventListener('click', closeMenus);
  }, [fileMenuOpen, recMenuOpen]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.code === 'KeyS') {
        e.preventDefault();
        onSaveProject(e.shiftKey);
        return;
      }
      if (e.code !== 'Space') return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      e.preventDefault();
      if (isRecordingRef.current && !playingRef.current) {
        void invoke('set_playing', { playing: false });
        onTransportStopped();
        return;
      }
      const next = !playingRef.current;
      playingRef.current = next;
      setIsPlaying(next);
      void invoke('set_playing', { playing: next });
      if (!next) {
        onTransportStopped();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onSaveProject, onTransportStopped]);

useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import('@tauri-apps/api/event').then(({ listen }) =>
      listen<boolean>('aura:transport-sync', (ev) => {
        playingRef.current = ev.payload;
        setIsPlaying(ev.payload);
        if (!ev.payload) onTransportStopped();
      }).then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
    );
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [onTransportStopped]);

  useEffect(() => {
    let rafId = 0;
    let polling = false;
    let lastUiTextUpdate = 0;
    let lastPollMs = 0;
    let idleCanvasDrawn = false;
    let disposed = false;

    const drawMeter = (
      ctx: CanvasRenderingContext2D,
      w: number,
      h: number,
      l: number,
      r: number,
      holdL: number,
      holdR: number
    ) => {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0c0f15';
      ctx.fillRect(0, 0, w, h);

      const barMaxW = w - 34;

      const drawBar = (y: number, barH: number, level: number, hold: number) => {
        const clamped = Math.min(1, Math.max(0, level));
        const holdClamped = Math.min(1, Math.max(0, hold));
        const barW = clamped * barMaxW;

        ctx.fillStyle = '#171b24';
        ctx.fillRect(3, y, barMaxW, barH);

        if (barW > 0.5) {
          const grad = ctx.createLinearGradient(3, 0, 3 + barMaxW, 0);
          grad.addColorStop(0, '#06b6d4');
          grad.addColorStop(0.55, '#10b981');
          grad.addColorStop(0.84, '#f59e0b');
          grad.addColorStop(1, '#ef4444');
          ctx.fillStyle = grad;
          ctx.fillRect(3, y, barW, barH);
        }

        if (holdClamped > 0.01) {
          const hx = 3 + holdClamped * (barMaxW - 2);
          ctx.fillStyle = holdClamped > 0.96 ? '#ef4444' : '#e2e8f0';
          ctx.fillRect(hx, y, 1.5, barH);
        }

        const db = holdClamped <= 0.001 ? '-∞' : (20 * Math.log10(holdClamped)).toFixed(0);
        ctx.fillStyle = holdClamped > 0.96 ? '#f87171' : '#7c8596';
        ctx.font = '600 8px Inter, sans-serif';
        ctx.fillText(`${db}dB`, 6 + barMaxW, y + barH - 0.5);
      };

      drawBar(5, 6, l, holdL);
      drawBar(16, 6, r, holdR);
    };

    const drawOscilloscope = (
      ctx: CanvasRenderingContext2D,
      w: number,
      h: number,
      samples: Float32Array
    ) => {
      ctx.fillStyle = '#0c0f15';
      ctx.fillRect(0, 0, w, h);

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.045)';
      ctx.lineWidth = 1;
      for (let gx = 12; gx < w; gx += 12) {
        ctx.beginPath();
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, h);
        ctx.stroke();
      }
      for (let gy = 8; gy < h; gy += 8) {
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }

      ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();

      const grad = ctx.createLinearGradient(0, 0, w, 0);
      grad.addColorStop(0, '#38bdf8');
      grad.addColorStop(0.55, '#22d3ee');
      grad.addColorStop(1, '#34d399');

      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      const len = samples.length;
      for (let i = 0; i < len; i++) {
        const x = (i / (len - 1)) * w;
        const y = h / 2 - samples[i] * (h * 0.44);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.22)';
      ctx.lineWidth = 3.4;
      ctx.stroke();

      ctx.strokeStyle = grad;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    };

    const loop = (now: number) => {
      if (disposed) return;

      const activeAudio =
        playingRef.current ||
        isRecordingRef.current ||
        peakRef.current.holdL > 0.001 ||
        peakRef.current.holdR > 0.001;
      const pollInterval = activeAudio ? 15 : 85;

      if (!polling && now - lastPollMs >= pollInterval) {
        lastPollMs = now;
        polling = true;
        invoke<ArrayBuffer>('poll_telemetry')
          .then((buf) => {
            if (disposed || !(buf instanceof ArrayBuffer) || buf.byteLength < 836) return;
            const floats = new Float32Array(buf);
            const srvPlaying = floats[0] > 0.5;
            const pL = floats[1];
            const pR = floats[2];
            const cpu = floats[3];
            const beats = floats[4];
            const sampleRate = floats[5];
            const latencyMs = floats[7];
            const currentStep = Math.round(floats[8]);
            const channelPeaks = floats.subarray(9, 41);
            const mixerPeaks = floats.subarray(41, 89);
            const fftBins = floats.subarray(89, 153);
            const scInfo = floats.subarray(153, 161);
            const mixerAutoGains = floats.subarray(161, 209);
            const incoming = floats.subarray(209);

            if (srvPlaying !== playingRef.current) {
              playingRef.current = srvPlaying;
              setIsPlaying(srvPlaying);
            }

            peakRef.current.l = Math.max(pL, peakRef.current.l * 0.84);
            peakRef.current.r = Math.max(pR, peakRef.current.r * 0.84);
            peakRef.current.holdL = Math.max(pL, peakRef.current.holdL * 0.985);
            peakRef.current.holdR = Math.max(pR, peakRef.current.holdR * 0.985);

            if (incoming.length > 0) {
              const ring = waveRingRef.current;
              if (incoming.length >= ring.length) {
                ring.set(incoming.subarray(incoming.length - ring.length));
              } else {
                ring.copyWithin(0, incoming.length);
                ring.set(incoming, ring.length - incoming.length);
              }
            }

            publishTelemetry({
              isPlaying: srvPlaying,
              peakL: pL,
              peakR: pR,
              cpuLoad: cpu,
              playheadBeats: beats,
              sampleRate,
              latencyMs,
              currentStep,
              channelPeaks,
              mixerAutoGains, 
              mixerPeaks,
              fftBins,
              scTrackedHz: scInfo[0],
              scTotalGrDb: scInfo[1],
              scBandCuts: scInfo.subarray(2, 8),
              waveform: incoming,
            });

            if (now - lastUiTextUpdate > 80) {
              lastUiTextUpdate = now;
              if (latencyTextRef.current) latencyTextRef.current.textContent = `${latencyMs.toFixed(1)}ms`;
              if (cpuBarRef.current) {
                cpuBarRef.current.style.width = `${Math.min(100, Math.max(2, cpu)).toFixed(1)}%`;
                cpuBarRef.current.style.background =
                  cpu > 75 ? '#ef4444' : cpu > 45 ? '#f59e0b' : '#22c55e';
              }
              if (cpuTextRef.current) cpuTextRef.current.textContent = `${cpu.toFixed(0)}%`;
              if (beatTextRef.current) {
                const totalBeats = Math.floor(beats);
                const bar = Math.floor(totalBeats / 4) + 1;
                const beat = (totalBeats % 4) + 1;
                const sixteenth = Math.floor((beats - totalBeats) * 4) + 1;
                beatTextRef.current.textContent = `${bar}.${beat}.${sixteenth}`;
              }
            }
          })
          .catch(() => {})
          .finally(() => {
            polling = false;
          });
      }

      if (activeAudio || !idleCanvasDrawn) {
        idleCanvasDrawn = !activeAudio;

        const meterCtx = meterCanvasRef.current?.getContext('2d');
        if (meterCtx && meterCanvasRef.current) {
          drawMeter(
            meterCtx,
            meterCanvasRef.current.width,
            meterCanvasRef.current.height,
            peakRef.current.l,
            peakRef.current.r,
            peakRef.current.holdL,
            peakRef.current.holdR
          );
        }

        const oscCtx = oscCanvasRef.current?.getContext('2d');
        if (oscCtx && oscCanvasRef.current) {
          drawOscilloscope(
            oscCtx,
            oscCanvasRef.current.width,
            oscCanvasRef.current.height,
            waveRingRef.current
          );
        }
      }
      if (activeAudio) idleCanvasDrawn = false;

      rafId = requestAnimationFrame(loop);
    };

    rafId = requestAnimationFrame(loop);
    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
    };
  }, []);

  const handlePlay = () => {
    setIsPlaying(true);
    playingRef.current = true;
    void invoke('set_playing', { playing: true });
  };

  const handlePause = () => {
    setIsPlaying(false);
    playingRef.current = false;
    void invoke('set_playing', { playing: false });
    onTransportStopped();
  };

  const handleStop = () => {
    setIsPlaying(false);
    playingRef.current = false;
    void invoke('set_playing', { playing: false });
    void invoke('reset_playhead');
    onTransportStopped();
  };

  const applyBpm = (val: number) => {
    const clamped = Math.round(Math.min(300, Math.max(20, val)) * 10) / 10;
    setBpm(clamped);
    void invoke<ProjectSnapshot>('set_bpm', { bpm: clamped }).then(onBpmProjectSync);
  };

  const commitBpmInput = () => {
    const parsed = Number(bpmDraft.replace(',', '.'));
    if (Number.isFinite(parsed) && parsed > 0) {
      applyBpm(parsed);
    }
    setEditingBpm(false);
  };

  const startDigitDrag = (e: React.MouseEvent, step: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startBpm = bpm;
    let moved = false;

    const onMove = (ev: MouseEvent) => {
      const dy = startY - ev.clientY;
      if (Math.abs(dy) > 3) moved = true;
      if (!moved) return;
      const deltaSteps = Math.round(dy / 10);
      applyBpm(startBpm + deltaSteps * step);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (!moved) {
        setBpmDraft(String(Math.round(bpm * 10) / 10));
        setEditingBpm(true);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleDigitWheel = (e: React.WheelEvent, step: number) => {
    e.preventDefault();
    e.stopPropagation();
    const dir = e.deltaY < 0 ? 1 : -1;
    applyBpm(bpm + dir * step);
  };

  const handleGainChange = (val: number) => {
    setGain(val);
    void invoke('set_master_gain', { gain: val });
  };

  const handleTitlebarMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const interactive = (e.target as HTMLElement).closest(
      'button, input, select, canvas, .tb-bpm-box, .tb-rec-wrap, .tb-rec-popover, .file-menu-wrap, .mode-switch, .tb-tabs, .tb-metric-box, .tb-status-pill, .tb-piano-wrap, .win-controls'
    );
    if (interactive) return;

    const win = getCurrentWindow();
    if (e.detail === 2) {
      void win.toggleMaximize();
    } else {
      void win.startDragging();
    }
  };

  const intBpm = Math.round(bpm);
  const d100 = Math.floor(intBpm / 100);
  const d10 = Math.floor((intBpm % 100) / 10);
  const d1 = intBpm % 10;
  const inCountIn = isRecording && countInBeatsLeft > 0.01;

return (
    <header
      className="tb-bar tb-pro-two-row"
      onMouseDown={handleTitlebarMouseDown}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).tagName !== 'INPUT') e.preventDefault();
      }}
    >
      {/* Строка 1: Строгий заголовок окна + File + Вкладки + Телеметрия + ─ □ ✕ */}
      <div className="tb-row-1">
        <div className="tb-group">
          <div className="tb-brand">AURA</div>

          <div className="file-menu-wrap" onClick={(e) => e.stopPropagation()}>
            <button
              className="tb-file-btn"
              onClick={() => {
                setRecMenuOpen(false);
                setFileMenuOpen((v) => !v);
              }}
            >
              <span>File</span>
              <span className="tb-caret">▾</span>
            </button>
            {fileMenuOpen && (
              <div className="file-dropdown">
                <button onClick={() => { setFileMenuOpen(false); onNewProject(); }}>
                  New Project
                </button>
                <button onClick={() => { setFileMenuOpen(false); onOpenProject(); }}>
                  Open (.aura)...
                </button>
                <div className="menu-sep" />
                <button onClick={() => { setFileMenuOpen(false); onSaveProject(false); }}>
                  Save (Ctrl+S)
                </button>
                <button onClick={() => { setFileMenuOpen(false); onSaveProject(true); }}>
                  Save As...
                </button>
              </div>
            )}
          </div>

          <div className="tb-tabs">
            {TABS.map((tab) => (
              <button
                key={tab}
                className={`tb-tab-btn ${activeTab === tab ? 'active' : ''}`}
                onClick={() => onTabChange(tab)}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>

        <div className="tb-drag-spacer" />

        <div className="tb-group tb-r1-right">
          <div
            className="tb-status-pill"
            title={audioStatus ? `${audioStatus.driver_name} · ${audioStatus.device_name}` : 'Audio'}
          >
            <span ref={latencyTextRef} className="tb-stat-main">
              {audioStatus ? `${audioStatus.latency_ms.toFixed(1)}ms` : '0.0ms'}
            </span>
            <span className="tb-stat-sub">{shortDriverLabel(audioStatus?.driver_name)}</span>
          </div>

          <div className="tb-status-pill tb-cpu-pill">
            <span className="tb-stat-sub">CPU</span>
            <div className="tb-cpu-track">
              <div ref={cpuBarRef} className="tb-cpu-fill" />
            </div>
            <span ref={cpuTextRef} className="tb-cpu-pct">
              0%
            </span>
          </div>

          <div className="win-controls">
            <button
              className="win-btn"
              onClick={() => void getCurrentWindow().minimize()}
              title="Свернуть"
            >
              ─
            </button>
            <button
              className="win-btn"
              onClick={() => void getCurrentWindow().toggleMaximize()}
              title={isMaximized ? 'Восстановить окно' : 'Развернуть на весь экран'}
            >
              {isMaximized ? '❐' : '□'}
            </button>
            <button
              className="win-btn close"
              onClick={() => void getCurrentWindow().close()}
              title="Закрыть Aura DAW"
            >
              ✕
            </button>
          </div>
        </div>
      </div>

      {/* Строка 2: Слева Режим/Клавиатура | По центру Hero-Транспорт | Справа Индикаторы */}
      <div className="tb-row-2">
        <div className="tb-r2-left">
          <div className="mode-switch">
            <button
              className={`mode-btn ${!songMode ? 'active' : ''}`}
              onClick={() => onToggleSongMode(false)}
            >
              PAT
            </button>
            <button
              className={`mode-btn song ${songMode ? 'active' : ''}`}
              onClick={() => onToggleSongMode(true)}
            >
              SONG
            </button>
          </div>

          <div
            className="tb-piano-wrap"
            title={`Typing Piano → ${selectedChannelName} (Ctrl+T · работает даже в окне VST/CLAP)`}
          >
            <button
              className={`tb-t-btn piano-tog ${typingPianoEnabled ? 'active' : ''}`}
              onClick={onToggleTypingPiano}
            >
              <IconPiano />
            </button>
            <button
              className="tb-oct-btn"
              onClick={() => onChangeTypingOctave(Math.max(-2, typingOctave - 1))}
              title="Октава ниже"
            >
              −
            </button>
            <span className="tb-oct-lbl" title="Базовая октава клавиатуры">
              C{3 + typingOctave}
            </span>
            <button
              className="tb-oct-btn"
              onClick={() => onChangeTypingOctave(Math.min(2, typingOctave + 1))}
              title="Октава выше"
            >
              +
            </button>
            <span
              className={`tb-midi-led ${midiLedHot ? 'hot' : ''}`}
              title={`Индикатор входящих MIDI / клавиш → ${selectedChannelName}`}
            />
          </div>
        </div>

        <div className="tb-transport tb-transport-deck">
          <button
            className={`tb-t-btn play ${isPlaying ? 'active' : ''}`}
            onClick={handlePlay}
            title="Play (Space)"
          >
            <IconPlay />
          </button>
          <button
            className={`tb-t-btn ${!isPlaying ? 'dim' : ''}`}
            onClick={handlePause}
            title="Pause (Space)"
          >
            <IconPause />
          </button>
          <button className="tb-t-btn" onClick={handleStop} title="Stop & Reset">
            <IconStop />
          </button>
          <button
            className={`tb-t-btn rec ${isRecording ? 'active' : ''} ${
              inCountIn ? 'count-in' : ''
            }`}
            onClick={onToggleRecording}
            title={
              inCountIn
                ? `Обратный отсчёт: ${Math.ceil(countInBeatsLeft)}`
                : isRecording
                  ? 'Остановить запись и сохранить WAV в Playlist'
                  : 'Начать запись аудио (● REC)'
            }
          >
            {inCountIn ? Math.ceil(countInBeatsLeft) : <IconRec />}
          </button>

          <span className="tb-sep-v" />

          <button
            className={`tb-t-btn metro ${metronome ? 'active' : ''}`}
            onClick={onToggleMetronome}
            title="Метроном (клик по долям)"
          >
            <IconMetro />
          </button>
          <button
            className={`tb-t-btn lowlat ${lowLatencyMonitor ? 'active' : ''}`}
            onClick={onToggleLowLatency}
            title="Low-Latency Monitor: обход тяжёлых VST на Master при мониторинге входа"
          >
            <IconBolt />
          </button>

          <div className="tb-rec-wrap" onClick={(e) => e.stopPropagation()}>
            <button
              className={`tb-t-btn menu-arrow ${recMenuOpen ? 'active' : ''}`}
              onClick={() => {
                setFileMenuOpen(false);
                setRecMenuOpen((v) => !v);
              }}
              title="Настройки записи, Count-In, Pattern и Master Gain"
            >
              ▾
            </button>
            {recMenuOpen && (
              <div className="tb-rec-popover">
                <div className="tb-pop-row">
                  <span>Count-In</span>
                  <button className="tb-pop-chip" onClick={onCycleCountIn}>
                    {countInBars === 0 ? 'Выкл' : `${countInBars} такт${countInBars > 1 ? 'а' : ''}`}
                  </button>
                </div>
                <div className="tb-pop-row">
                  <span>Режим записи</span>
                  <button
                    className={`tb-pop-chip ${recPostFx ? 'accent' : ''}`}
                    onClick={onToggleRecPostFx}
                  >
                    {recPostFx ? 'Post-FX' : 'Pre-FX'}
                  </button>
                </div>
                <div className="menu-sep" />
                <div className="tb-pop-row">
                  <span>Pattern</span>
                  <select
                    className="tb-pop-select"
                    value={activePatternId}
                    onChange={(e) => onSelectPattern(Number(e.target.value))}
                  >
                    {patterns.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.id + 1}. {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="tb-pop-row">
                  <span>Master {Math.round(gain * 100)}%</span>
                  <input
                    type="range"
                    className="pmx-slim-slider"
                    style={{ '--val': `${(gain * 100).toFixed(0)}%`, width: 95 } as React.CSSProperties}
                    min={0}
                    max={1}
                    step={0.01}
                    value={gain}
                    onDoubleClick={() => handleGainChange(1.0)}
                    onChange={(e) => handleGainChange(Number(e.target.value))}
                  />
                </div>
              </div>
            )}
          </div>

          <div
            className="tb-bpm-box"
            title="Тяни вверх/вниз или крути колесо на цифрах. Клик — ввести вручную"
          >
            {editingBpm ? (
              <input
                ref={bpmInputRef}
                type="text"
                className="bpm-input"
                value={bpmDraft}
                onChange={(e) => setBpmDraft(e.target.value)}
                onBlur={commitBpmInput}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitBpmInput();
                  if (e.key === 'Escape') setEditingBpm(false);
                }}
              />
            ) : (
              <div className="bpm-digits">
                <span
                  className={`bpm-digit ${d100 === 0 ? 'dim' : ''}`}
                  onMouseDown={(e) => startDigitDrag(e, 100)}
                  onWheel={(e) => handleDigitWheel(e, 100)}
                >
                  {d100}
                </span>
                <span
                  className="bpm-digit"
                  onMouseDown={(e) => startDigitDrag(e, 10)}
                  onWheel={(e) => handleDigitWheel(e, 10)}
                >
                  {d10}
                </span>
                <span
                  className="bpm-digit"
                  onMouseDown={(e) => startDigitDrag(e, 1)}
                  onWheel={(e) => handleDigitWheel(e, 1)}
                >
                  {d1}
                </span>
              </div>
            )}
            <span className="tb-unit">BPM</span>
            <span className="tb-sep-v" />
            <span className="tb-sig-time">4/4</span>
            <span className="tb-sep-v" />
            <span ref={beatTextRef} className="tb-beat-readout">
              1.1.1
            </span>
          </div>
        </div>

        <div className="tb-r2-right">
          <canvas ref={meterCanvasRef} width={104} height={28} className="tb-meter-canvas" />
          <canvas ref={oscCanvasRef} width={124} height={28} className="tb-osc-canvas" />
        </div>
      </div>
    </header>
  );
}