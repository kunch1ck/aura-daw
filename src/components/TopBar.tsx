import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { publishTelemetry } from '../state/telemetryBus';
import type { AudioConfigStatus, PatternData, WorkspaceTab } from '../types/audio';

interface TopBarProps {
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  audioStatus: AudioConfigStatus | null;
  projectBpm: number;
  songMode: boolean;
  onToggleSongMode: (song: boolean) => void;
  patterns: PatternData[];
  activePatternId: number;
  onSelectPattern: (id: number) => void;
  onNewProject: () => void;
  onOpenProject: () => void;
  onSaveProject: (saveAs: boolean) => void;
}

const TABS: WorkspaceTab[] = ['Session', 'Arrangement', 'Modular'];

export function TopBar({
  activeTab,
  onTabChange,
  audioStatus,
  projectBpm,
  songMode,
  onToggleSongMode,
  patterns,
  activePatternId,
  onSelectPattern,
  onNewProject,
  onOpenProject,
  onSaveProject,
}: TopBarProps) {
  const [isPlaying, setIsPlaying] = useState(false);
  const [bpm, setBpm] = useState(projectBpm || 128.0);
  const [editingBpm, setEditingBpm] = useState(false);
  const [bpmDraft, setBpmDraft] = useState('128');
  const [gain, setGain] = useState(0.8);
  const [fileMenuOpen, setFileMenuOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(true);

  const oscCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const meterCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const latencyTextRef = useRef<HTMLSpanElement | null>(null);
  const cpuBarRef = useRef<HTMLDivElement | null>(null);
  const cpuTextRef = useRef<HTMLSpanElement | null>(null);
  const beatTextRef = useRef<HTMLSpanElement | null>(null);
  const bpmInputRef = useRef<HTMLInputElement | null>(null);

  const waveRingRef = useRef<Float32Array>(new Float32Array(256));
  const peakRef = useRef({ l: 0, r: 0 });
  const playingRef = useRef(false);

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
    const closeMenu = () => setFileMenuOpen(false);
    if (fileMenuOpen) window.addEventListener('click', closeMenu);
    return () => window.removeEventListener('click', closeMenu);
  }, [fileMenuOpen]);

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
      const next = !playingRef.current;
      playingRef.current = next;
      setIsPlaying(next);
      void invoke('set_playing', { playing: next });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onSaveProject]);

  useEffect(() => {
    let rafId = 0;
    let polling = false;
    let lastUiTextUpdate = 0;
    let disposed = false;

    const drawMeter = (ctx: CanvasRenderingContext2D, w: number, h: number, l: number, r: number) => {
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0f1218';
      ctx.fillRect(0, 0, w, h);

      const drawBar = (y: number, barH: number, level: number) => {
        const clamped = Math.min(1, Math.max(0, level));
        const barW = clamped * (w - 4);
        const grad = ctx.createLinearGradient(2, 0, w - 2, 0);
        grad.addColorStop(0, '#10b981');
        grad.addColorStop(0.7, '#22d3ee');
        grad.addColorStop(0.88, '#f59e0b');
        grad.addColorStop(1, '#ef4444');
        ctx.fillStyle = grad;
        ctx.fillRect(2, y, barW, barH);
      };

      drawBar(3, 4, l);
      drawBar(10, 4, r);
    };

    const drawOscilloscope = (ctx: CanvasRenderingContext2D, w: number, h: number, samples: Float32Array) => {
      ctx.fillStyle = '#0c0f15';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();

      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      const len = samples.length;
      for (let i = 0; i < len; i++) {
        const x = (i / (len - 1)) * w;
        const y = h / 2 - samples[i] * (h * 0.44);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };

    const loop = (now: number) => {
      if (disposed) return;

      if (!polling) {
        polling = true;
        invoke<ArrayBuffer>('poll_telemetry')
          .then((buf) => {
            if (disposed || !(buf instanceof ArrayBuffer) || buf.byteLength < 612) return;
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
            const incoming = floats.subarray(153);

            if (srvPlaying !== playingRef.current) {
              playingRef.current = srvPlaying;
              setIsPlaying(srvPlaying);
            }

            peakRef.current.l = Math.max(pL, peakRef.current.l * 0.85);
            peakRef.current.r = Math.max(pR, peakRef.current.r * 0.85);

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
              mixerPeaks,
              fftBins,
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
              if (cpuTextRef.current) cpuTextRef.current.textContent = `${cpu.toFixed(1)}%`;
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

      const meterCtx = meterCanvasRef.current?.getContext('2d');
      if (meterCtx && meterCanvasRef.current) {
        drawMeter(meterCtx, meterCanvasRef.current.width, meterCanvasRef.current.height, peakRef.current.l, peakRef.current.r);
      }

      const oscCtx = oscCanvasRef.current?.getContext('2d');
      if (oscCtx && oscCanvasRef.current) {
        drawOscilloscope(oscCtx, oscCanvasRef.current.width, oscCanvasRef.current.height, waveRingRef.current);
      }

      rafId = requestAnimationFrame(loop);
    };

    rafId = requestAnimationFrame(loop);
    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
    };
  }, []);

  const togglePlay = () => {
    const next = !isPlaying;
    setIsPlaying(next);
    playingRef.current = next;
    void invoke('set_playing', { playing: next });
  };

  const handleStop = () => {
    setIsPlaying(false);
    playingRef.current = false;
    void invoke('set_playing', { playing: false });
    void invoke('reset_playhead');
  };

  const applyBpm = (val: number) => {
    const clamped = Math.round(Math.min(300, Math.max(20, val)) * 10) / 10;
    setBpm(clamped);
    void invoke('set_bpm', { bpm: clamped });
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
      'button, input, select, canvas, .bpm-box, .gain-box, .file-menu-wrap, .mode-switch, .tabs, .metric-box, .win-controls'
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

  return (
    <header className="topbar" onMouseDown={handleTitlebarMouseDown}>
      <div className="topbar-group">
        <div className="brand-badge">AURA</div>

        <div className="file-menu-wrap" onClick={(e) => e.stopPropagation()}>
          <button className="file-btn" onClick={() => setFileMenuOpen((v) => !v)}>
            File ▾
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

        <div className="tabs">
          {TABS.map((tab) => (
            <button
              key={tab}
              className={`tab-btn ${activeTab === tab ? 'active' : ''}`}
              onClick={() => onTabChange(tab)}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      <div className="topbar-group metrics">
        <div className="metric-box">
          <span ref={latencyTextRef} className="metric-value">
            {audioStatus ? `${audioStatus.latency_ms.toFixed(1)}ms` : '0.0ms'}
          </span>
          <span className="metric-label">{audioStatus?.driver_name ?? 'WASAPI'}</span>
        </div>

        <div className="metric-box cpu-box">
          <div className="cpu-header">
            <span className="metric-label">CPU</span>
            <span ref={cpuTextRef} className="cpu-pct">0.0%</span>
          </div>
          <div className="cpu-track">
            <div ref={cpuBarRef} className="cpu-fill" />
          </div>
        </div>
      </div>

      <div className="topbar-group transport">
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

        <button
          className={`transport-btn play ${isPlaying ? 'active' : ''}`}
          onClick={togglePlay}
          title="Play / Pause (Space)"
        >
          {isPlaying ? '❚❚' : '▶'}
        </button>
        <button className="transport-btn" onClick={handleStop} title="Stop & Reset">■</button>

        <div
          className="bpm-box"
          title="Тяни вверх/вниз или крути колесо на цифрах (100 / 10 / 1). Клик — ввести вручную"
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
          <span className="bpm-unit">BPM</span>
        </div>

        <div className="beat-box">
          <span ref={beatTextRef} className="beat-readout">1.1.1</span>
          <span className="bpm-unit">4/4</span>
        </div>
      </div>

      <div className="topbar-group controls">
        <select
          className="pat-select"
          value={activePatternId}
          onChange={(e) => onSelectPattern(Number(e.target.value))}
        >
          {patterns.map((p) => (
            <option key={p.id} value={p.id}>
              Pat {p.id + 1}: {p.name}
            </option>
          ))}
        </select>

        <div className="gain-box" title="Master Gain">
          <span className="metric-label">MST</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.01}
            value={gain}
            onChange={(e) => handleGainChange(Number(e.target.value))}
          />
        </div>
      </div>

      <div className="topbar-group visuals">
        <canvas ref={meterCanvasRef} width={72} height={17} className="meter-canvas" />
        <canvas ref={oscCanvasRef} width={132} height={30} className="osc-canvas" />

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
    </header>
  );
}