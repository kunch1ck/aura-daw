import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { TopBar } from './components/TopBar';
import { PluginBrowser } from './components/PluginBrowser';
import { AdvancedInspector } from './components/AdvancedInspector';
import { Mixer } from './components/Mixer';
import { PianoRoll } from './components/PianoRoll';
import { PatternMatrix } from './components/PatternMatrix';
import { Playlist, type PlaylistDropGhost } from './components/Playlist';
import { WorkspaceWindow } from './components/WorkspaceWindow';
import {
  defaultChannelStrip,
  defaultSidechainConfig,
  defaultTremoloConfig,
  defaultMasterPolishConfig,
  type ChannelStripConfig,
  type LastTouchedParam,
  type ModSourceKind,
  type ModTargetKind,
  type ModWire,
} from './types/modulation';
import type {
  AudioClipInfo,
  AudioConfigStatus,
  AutomationClipInfo,
  AutomationTarget,
  BuiltinSource,
  DiscoveredPlugin,
  DragPayload,
  MixerRoute,
  PanelConfig,
  PanelId,
  PianoNote,
  ProjectSnapshot,
  WorkspaceTab,
} from './types/audio';
import './App.css';

const BUFFER_OPTIONS = [32, 64, 96, 128, 256, 480, 512, 1024];
const LAYOUT_STORAGE_KEY = 'aura_daw_ui_layout_v5';

const INITIAL_PANELS: Record<PanelId, PanelConfig> = {
  playlist: {
    id: 'playlist',
    title: 'Playlist / Arrangement',
    hotkey: 'F5',
    isOpen: true,
    isMinimized: false,
    isFloating: true,
    isMaximized: false,
    x: 12,
    y: 10,
    w: 760,
    h: 260,
    zIndex: 101,
  },
  matrix: {
    id: 'matrix',
    title: 'Pattern Matrix (Generators)',
    hotkey: 'F6',
    isOpen: true,
    isMinimized: false,
    isFloating: true,
    isMaximized: false,
    x: 12,
    y: 280,
    w: 620,
    h: 240,
    zIndex: 102,
  },
  pianoroll: {
    id: 'pianoroll',
    title: 'Piano Roll',
    hotkey: 'F7',
    isOpen: false,
    isMinimized: false,
    isFloating: true,
    isMaximized: false,
    x: 160,
    y: 50,
    w: 720,
    h: 410,
    zIndex: 105,
  },
  mixer: {
    id: 'mixer',
    title: 'Mixer & FX',
    hotkey: 'F9',
    isOpen: true,
    isMinimized: false,
    isFloating: true,
    isMaximized: false,
    x: 12,
    y: 530,
    w: 820,
    h: 225,
    zIndex: 103,
  },
  audio: {
    id: 'audio',
    title: 'Audio Driver & Latency',
    hotkey: 'F10',
    isOpen: false,
    isMinimized: false,
    isFloating: true,
    isMaximized: false,
    x: 140,
    y: 60,
    w: 600,
    h: 250,
    zIndex: 106,
  },
};

const PANEL_ORDER: PanelId[] = ['playlist', 'matrix', 'pianoroll', 'mixer', 'audio'];

function loadSavedLayout() {
  try {
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as {
      panels?: Partial<Record<PanelId, PanelConfig>>;
      browserCollapsed?: boolean;
      browserWidth?: number;
      inspectorCollapsed?: boolean;
      inspectorWidth?: number;
      uiScale?: number;
    };
  } catch {
    return null;
  }
}

export function App() {
  const saved = useRef(loadSavedLayout());

  const [activeTab, setActiveTab] = useState<WorkspaceTab>('Arrangement');
  const [audioStatus, setAudioStatus] = useState<AudioConfigStatus | null>(null);
  const [selectedDriver, setSelectedDriver] = useState<string>('WASAPI');
  const [selectedDevice, setSelectedDevice] = useState<string>('');
  const [selectedBuffer, setSelectedBuffer] = useState<number>(480);

  const [plugins, setPlugins] = useState<DiscoveredPlugin[]>([]);
  const [scanning, setScanning] = useState(false);
  const [project, setProject] = useState<ProjectSnapshot | null>(null);
  const [selectedChannelId, setSelectedChannelId] = useState<number>(4);
  const [selectedMixerId, setSelectedMixerId] = useState<number>(5);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const busyCountRef = useRef(0);

  const [activeDrag, setActiveDrag] = useState<DragPayload | null>(null);
  const [dragCursor, setDragCursor] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [externalGhost, setExternalGhost] = useState<PlaylistDropGhost | null>(null);
  const externalGhostRef = useRef<PlaylistDropGhost | null>(null);
  const osHoverLabelRef = useRef<string>('Audio Clip');

  const [panels, setPanels] = useState<Record<PanelId, PanelConfig>>(() => {
    const merged = { ...INITIAL_PANELS };
    if (saved.current?.panels) {
      for (const k of PANEL_ORDER) {
        if (saved.current.panels[k]) {
          merged[k] = { ...INITIAL_PANELS[k], ...saved.current.panels[k] };
        }
      }
    }
    return merged;
  });
  const [focusedPanelId, setFocusedPanelId] = useState<PanelId | null>('playlist');
  const [browserCollapsed, setBrowserCollapsed] = useState<boolean>(
    saved.current?.browserCollapsed ?? false
  );
  const [browserWidth, setBrowserWidth] = useState<number>(saved.current?.browserWidth ?? 245);
  const [inspectorCollapsed, setInspectorCollapsed] = useState<boolean>(
    saved.current?.inspectorCollapsed ?? false
  );
  const [inspectorWidth, setInspectorWidth] = useState<number>(
    saved.current?.inspectorWidth ?? 315
  );
  const [uiScale, setUiScale] = useState<number>(saved.current?.uiScale ?? 1);
  const uiScaleRef = useRef(uiScale);
  uiScaleRef.current = uiScale;

  const [stripsByMixer, setStripsByMixer] = useState<Record<number, ChannelStripConfig>>({});
  const [modWires, setModWires] = useState<ModWire[]>([]);
  const [lastTouched, setLastTouched] = useState<LastTouchedParam | null>(null);
  const nextWireIdRef = useRef(1);
  const nextAutoIdRef = useRef(950000);

  const currentStrip = stripsByMixer[selectedMixerId] ?? defaultChannelStrip();
  const currentMixerWires = modWires.filter((w) => w.mixer_id === selectedMixerId);

  const runWithLoading = async <T,>(label: string, fn: () => Promise<T>): Promise<T> => {
    busyCountRef.current += 1;
    setBusyLabel(label);
    try {
      return await fn();
    } finally {
      busyCountRef.current = Math.max(0, busyCountRef.current - 1);
      if (busyCountRef.current === 0) {
        setBusyLabel(null);
      }
    }
  };

  useEffect(() => {
    const onCtx = (e: MouseEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
        e.preventDefault();
      }
    };
    window.addEventListener('contextmenu', onCtx);
    return () => window.removeEventListener('contextmenu', onCtx);
  }, []);

  const applyProjectSnapshot = (snap: ProjectSnapshot) => {
    setProject(snap);
    const nextStrips: Record<number, ChannelStripConfig> = {};
    for (const mt of snap.mixer_tracks) {
      const s = (mt as unknown as { strip?: ChannelStripConfig }).strip;
      if (s) {
        nextStrips[mt.id] = {
          ...s,
          sidechain: s.sidechain ?? defaultSidechainConfig(),
          tremolo: s.tremolo ?? defaultTremoloConfig(),
          master_polish: s.master_polish ?? defaultMasterPolishConfig(),
        };
      }
    }
    setStripsByMixer(nextStrips);
    const loadedWires = (snap as unknown as { mod_wires?: ModWire[] }).mod_wires ?? [];
    setModWires(loadedWires);
    const maxW = loadedWires.reduce((m, w) => Math.max(m, w.id), 0);
    nextWireIdRef.current = maxW + 1;
  };

  useEffect(() => {
    try {
      localStorage.setItem(
        LAYOUT_STORAGE_KEY,
        JSON.stringify({
          panels,
          browserCollapsed,
          browserWidth,
          inspectorCollapsed,
          inspectorWidth,
          uiScale,
        })
      );
    } catch {
      // ignore
    }
  }, [panels, browserCollapsed, browserWidth, inspectorCollapsed, inspectorWidth, uiScale]);

  useEffect(() => {
    invoke<AudioConfigStatus>('get_audio_status').then((status) => {
      setAudioStatus(status);
      setSelectedDriver(status.driver_name);
      setSelectedDevice(status.device_name);
      setSelectedBuffer(status.buffer_size);
    });
    invoke<ProjectSnapshot>('get_project_snapshot').then((snap) => {
      applyProjectSnapshot(snap);
      if (snap.channels.length > 0 && !snap.channels.some((c) => c.id === selectedChannelId)) {
        setSelectedChannelId(snap.channels[0].id);
      }
    });
    void handleScanPlugins();
  }, []);

  useEffect(() => {
    void invoke('set_inspected_mixer', { mixerId: selectedMixerId });
  }, [selectedMixerId]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      invoke<LastTouchedParam | null>('poll_last_touched_param')
        .then((res) => {
          if (res) setLastTouched(res);
        })
        .catch(() => {});
    }, 150);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!activeDrag) return;
    const clear = () => setActiveDrag(null);
    const onMove = (e: MouseEvent) => {
      if ((e.buttons & 1) === 0) {
        setActiveDrag(null);
        return;
      }
      setDragCursor({ x: e.clientX, y: e.clientY });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setActiveDrag(null);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', clear);
    window.addEventListener('blur', clear);
    window.addEventListener('keydown', onKey);
    document.documentElement.addEventListener('mouseleave', clear);

    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', clear);
      window.removeEventListener('blur', clear);
      window.removeEventListener('keydown', onKey);
      document.documentElement.removeEventListener('mouseleave', clear);
    };
  }, [activeDrag]);

  useEffect(() => {
    const computePlaylistCoords = (physX: number, physY: number) => {
      const plCanvas = document.getElementById('aura-playlist-canvas');
      if (!plCanvas) return null;
      const dpr = window.devicePixelRatio || 1;
      const cx = physX / dpr;
      const cy = physY / dpr;
      const rect = plCanvas.getBoundingClientRect();
      if (cx < rect.left || cx > rect.right || cy < rect.top || cy > rect.bottom) {
        return null;
      }
      const scaleX = rect.width / Math.max(1, plCanvas.clientWidth);
      const scaleY = rect.height / Math.max(1, plCanvas.clientHeight);
      const x = (cx - rect.left) / scaleX;
      const y = (cy - rect.top) / scaleY;
      const pxPerBeat = Number(plCanvas.dataset.pxPerBeat) || 32;
      const laneHeight = Number(plCanvas.dataset.laneHeight) || 64;
      const sx = Number(plCanvas.dataset.scrollX) || 0;
      const sy = Number(plCanvas.dataset.scrollY) || 0;
      const snap = Number(plCanvas.dataset.snapBeats) || 1;

      const beatRaw = Math.max(0, (x - 108 + sx) / pxPerBeat);
      const startBeat = Math.floor(beatRaw / snap) * snap;
      const lane = Math.max(0, Math.floor((y - 24 + sy) / laneHeight));
      return { lane, startBeat };
    };

    const unlistenPromise = getCurrentWebview().onDragDropEvent((event) => {
      const payload = event.payload;
      if (payload.type === 'enter') {
        const audioPath = payload.paths?.find((p) => /\.(wav|mp3|ogg|flac|m4a|aac)$/i.test(p));
        osHoverLabelRef.current = audioPath?.split(/[/\\]/).pop() ?? 'Audio Clip';
        const coords = computePlaylistCoords(payload.position.x, payload.position.y);
        const ghost = coords ? { ...coords, label: osHoverLabelRef.current } : null;
        externalGhostRef.current = ghost;
        setExternalGhost(ghost);
      } else if (payload.type === 'over') {
        const coords = computePlaylistCoords(payload.position.x, payload.position.y);
        const ghost = coords ? { ...coords, label: osHoverLabelRef.current } : null;
        externalGhostRef.current = ghost;
        setExternalGhost(ghost);
      } else if (payload.type === 'leave') {
        externalGhostRef.current = null;
        setExternalGhost(null);
      } else if (payload.type === 'drop') {
        const ghostSnapshot = externalGhostRef.current;
        externalGhostRef.current = null;
        setExternalGhost(null);

        const audioPath = payload.paths?.find((p) => /\.(wav|mp3|ogg|flac|m4a|aac)$/i.test(p));
        if (!audioPath) return;

        if (ghostSnapshot) {
          void handleAddAudioClipToPlaylist(audioPath, ghostSnapshot.lane, ghostSnapshot.startBeat);
          return;
        }

        const dpr = window.devicePixelRatio || 1;
        const cx = payload.position.x / (dpr * uiScaleRef.current);
        const cy = payload.position.y / (dpr * uiScaleRef.current);
        const matrixEl = document.getElementById('aura-matrix-dropzone');
        if (matrixEl) {
          const mr = matrixEl.getBoundingClientRect();
          if (cx >= mr.left && cx <= mr.right && cy >= mr.top && cy <= mr.bottom) {
            void handleLoadSampleToChannel(audioPath, null);
            return;
          }
        }
        void handleAddAudioClipToPlaylist(audioPath, 0, 0);
      }
    });

    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const hotkeyMap: Record<string, PanelId> = {
        F5: 'playlist',
        F6: 'matrix',
        F7: 'pianoroll',
        F9: 'mixer',
        F10: 'audio',
      };

      if (hotkeyMap[e.key]) {
        e.preventDefault();
        handleHotkeyPanel(hotkeyMap[e.key]);
        return;
      }
      if (e.key === 'F4' || (e.altKey && e.code === 'KeyI')) {
        e.preventDefault();
        setInspectorCollapsed((v) => !v);
        return;
      }
      if (e.altKey && e.code === 'KeyB') {
        e.preventDefault();
        setBrowserCollapsed((v) => !v);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const getMaxZ = (map: Record<PanelId, PanelConfig>) => {
    let m = 100;
    for (const k of PANEL_ORDER) {
      if (map[k].zIndex > m) m = map[k].zIndex;
    }
    return m;
  };

  const handleHotkeyPanel = (id: PanelId) => {
    const cur = panels[id];
    const isVisible = cur.isOpen && !cur.isMinimized;

    if (!isVisible || focusedPanelId !== id) {
      const nextZ = getMaxZ(panels) + 1;
      setFocusedPanelId(id);
      setPanels((prev) => ({
        ...prev,
        [id]: { ...prev[id], isOpen: true, isMinimized: false, zIndex: nextZ },
      }));
      return;
    }

    const nextOpen = PANEL_ORDER.filter(
      (k) => k !== id && panels[k].isOpen && !panels[k].isMinimized
    ).sort((a, b) => panels[b].zIndex - panels[a].zIndex);
    setFocusedPanelId(nextOpen[0] ?? null);

    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isOpen: false, isMinimized: false },
    }));
  };

  const openPanel = (id: PanelId) => {
    const nextZ = getMaxZ(panels) + 1;
    setFocusedPanelId(id);
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isOpen: true, isMinimized: false, zIndex: nextZ },
    }));
  };

  const focusPanel = (id: PanelId) => {
    if (focusedPanelId === id) return;
    const nextZ = getMaxZ(panels) + 1;
    setFocusedPanelId(id);
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], zIndex: nextZ },
    }));
  };

  const minimizePanel = (id: PanelId) => {
    if (focusedPanelId === id) {
      const nextOpen = PANEL_ORDER.filter(
        (k) => k !== id && panels[k].isOpen && !panels[k].isMinimized
      ).sort((a, b) => panels[b].zIndex - panels[a].zIndex);
      setFocusedPanelId(nextOpen[0] ?? null);
    }
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isMinimized: true },
    }));
  };

  const closePanel = (id: PanelId) => {
    if (focusedPanelId === id) {
      const nextOpen = PANEL_ORDER.filter(
        (k) => k !== id && panels[k].isOpen && !panels[k].isMinimized
      ).sort((a, b) => panels[b].zIndex - panels[a].zIndex);
      setFocusedPanelId(nextOpen[0] ?? null);
    }
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isOpen: false, isMinimized: false },
    }));
  };

  const toggleMaximizePanel = (id: PanelId) => {
    const nextZ = getMaxZ(panels) + 1;
    setFocusedPanelId(id);
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isMaximized: !prev[id].isMaximized, zIndex: nextZ },
    }));
  };

  const movePanel = (id: PanelId, x: number, y: number) => {
    setPanels((prev) => ({ ...prev, [id]: { ...prev[id], x, y } }));
  };

  const resizePanel = (id: PanelId, w: number, h: number) => {
    setPanels((prev) => ({ ...prev, [id]: { ...prev[id], w, h } }));
  };

  const resetLayout = () => {
    setPanels(INITIAL_PANELS);
    setFocusedPanelId('playlist');
    setBrowserCollapsed(false);
    setBrowserWidth(245);
    setInspectorCollapsed(false);
    setInspectorWidth(315);
    setUiScale(1);
  };

  const startBrowserResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = browserWidth;
    const onMove = (ev: MouseEvent) => {
      setBrowserWidth(
        Math.min(440, Math.max(190, startW + (ev.clientX - startX) / uiScaleRef.current))
      );
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const startInspectorResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = inspectorWidth;
    const onMove = (ev: MouseEvent) => {
      setInspectorWidth(
        Math.min(480, Math.max(250, startW - (ev.clientX - startX) / uiScaleRef.current))
      );
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleUpdateStrip = (next: ChannelStripConfig) => {
    setStripsByMixer((prev) => ({ ...prev, [selectedMixerId]: next }));
    void invoke('set_channel_strip', { mixerId: selectedMixerId, config: next }).catch(() => {});
  };

  const handleAddWire = (source: ModSourceKind, target: ModTargetKind, amount: number) => {
    const newWire: ModWire = {
      id: nextWireIdRef.current++,
      mixer_id: selectedMixerId,
      source,
      target,
      amount,
      enabled: true,
    };
    const nextWires = [...modWires, newWire];
    setModWires(nextWires);
    void invoke('set_mod_wires', { wires: nextWires }).catch(() => {});
  };

  const handleUpdateWire = (id: number, amount: number, enabled: boolean) => {
    const nextWires = modWires.map((w) => (w.id === id ? { ...w, amount, enabled } : w));
    setModWires(nextWires);
    void invoke('set_mod_wires', { wires: nextWires }).catch(() => {});
  };

  const handleRemoveWire = (id: number) => {
    const nextWires = modWires.filter((w) => w.id !== id);
    setModWires(nextWires);
    void invoke('set_mod_wires', { wires: nextWires }).catch(() => {});
  };

  const handleAutoDuck = (sourceMixerId: number) => {
    const nextStrip: ChannelStripConfig = {
      ...currentStrip,
      peak_source_mixer: sourceMixerId,
      sidechain: {
        ...(currentStrip.sidechain ?? defaultSidechainConfig()),
        enabled: true,
        source_mixer: sourceMixerId,
        mode: 'AutoFreqCarve',
        depth: 0.45,
        aggressiveness: 0.45,
      },
    };
    handleUpdateStrip(nextStrip);
  };

  const handleCreateAutomation = (
    name: string,
    target: AutomationTarget,
    initialValue = 0.5
  ) => {
    if (!project) return;
    const v = Math.min(1, Math.max(0, initialValue));
    const existingAuto = project.automation_clips ?? [];
    const newClip: AutomationClipInfo = {
      id: nextAutoIdRef.current++,
      name,
      color: '#f59e0b',
      lane: Math.min(7, existingAuto.length + 2),
      start_beat: 0,
      duration_beats: 8,
      target,
      min_val: 0,
      max_val: 1,
      points: [
        { x: 0, y: v, tension: 0 },
        { x: 1, y: v, tension: 0 },
      ],
    };
    const nextAuto = [...existingAuto, newClip];
    openPanel('playlist');
    void invoke<ProjectSnapshot>('set_playlist_state', {
      clips: project.clips,
      audioClips: project.audio_clips,
      automationClips: nextAuto,
    }).then(setProject);
  };

const applyAudioConfig = async (
    driverName: string,
    deviceName: string | null,
    bufferSize: number | null
  ) => {
    setSelectedDriver(driverName);
    const status = await runWithLoading('Переключение аудио...', () =>
      invoke<AudioConfigStatus>('configure_audio', {
        driverName,
        deviceName,
        bufferSize: bufferSize && bufferSize > 0 ? bufferSize : null,
      })
    );
    setAudioStatus(status);
    setSelectedDevice(status.device_name);
    setSelectedBuffer(status.buffer_size);
  };

  const handleScanPlugins = async () => {
    setScanning(true);
    try {
      const list = await runWithLoading('Сканирование плагинов...', () =>
        invoke<DiscoveredPlugin[]>('scan_plugins')
      );
      setPlugins(list);
    } finally {
      setScanning(false);
    }
  };

  const loadPluginInternal = async (
    format: string,
    targetChannelId: number,
    targetMixerId: number,
    replaceChannel: boolean,
    path: string,
    pluginId: string,
    name: string,
    isInstrument: boolean,
    replaceFxIndex: number | null = null
  ) => {
    setActiveDrag(null);
    setStatusError(null);
    try {
      const snap = await runWithLoading(`Загрузка ${name}...`, () =>
        invoke<ProjectSnapshot>('load_plugin', {
          targetChannelId,
          targetMixerId,
          replaceChannel,
          replaceFxIndex,
          format,
          path,
          pluginId,
          name,
          isInstrument,
        })
      );
      setProject(snap);
      if (isInstrument && snap.channels.length > 0) {
        const target = replaceChannel
          ? snap.channels.find((c) => c.id === targetChannelId)
          : snap.channels[snap.channels.length - 1];
        if (target) {
          setSelectedChannelId(target.id);
          setSelectedMixerId(target.mixer_track);
        }
      }
    } catch (err) {
      setStatusError(String(err));
    }
  };

  const handleLoadSampleToChannel = async (path: string, channelId: number | null) => {
    setActiveDrag(null);
    setStatusError(null);
    const labelName = path.split(/[/\\]/).pop() ?? 'сэмпл';
    try {
      const snap = await runWithLoading(`Загрузка ${labelName}...`, () =>
        invoke<ProjectSnapshot>('load_sample_to_channel', { path, channelId })
      );
      setProject(snap);
      if (channelId === null && snap.channels.length > 0) {
        const last = snap.channels[snap.channels.length - 1];
        setSelectedChannelId(last.id);
        setSelectedMixerId(last.mixer_track);
      }
    } catch (err) {
      setStatusError(String(err));
    }
  };

  const handleAddAudioClipToPlaylist = async (
    path: string,
    lane: number,
    startBeat: number,
    opts?: { mixerTrack?: number; volume?: number; pitchCents?: number }
  ) => {
    setActiveDrag(null);
    setStatusError(null);
    const labelName = path.split(/[/\\]/).pop() ?? 'аудио';
    try {
      const snap = await runWithLoading(`Декодирование ${labelName}...`, () =>
        invoke<ProjectSnapshot>('add_audio_clip_to_playlist', {
          path,
          lane,
          startBeat,
          mixerTrack: opts?.mixerTrack ?? null,
          volume: opts?.volume ?? null,
          pitchCents: opts?.pitchCents ?? null,
        })
      );
      setProject(snap);
    } catch (err) {
      setStatusError(String(err));
    }
  };

  const handleNewProject = () => {
    void invoke<ProjectSnapshot>('new_project').then(applyProjectSnapshot);
  };

  const handleOpenProject = async () => {
    setStatusError(null);
    try {
      const snap = await runWithLoading('Открытие проекта и плагинов...', () =>
        invoke<ProjectSnapshot | null>('open_project_file')
      );
      if (snap) {
        applyProjectSnapshot(snap);
        if (snap.channels.length > 0) {
          setSelectedChannelId(snap.channels[0].id);
          setSelectedMixerId(snap.channels[0].mixer_track);
        }
      }
    } catch (err) {
      setStatusError(String(err));
    }
  };

  const handleSaveProject = async (saveAs: boolean) => {
    setStatusError(null);
    try {
      await runWithLoading('Сохранение проекта...', () =>
        invoke<string | null>('save_project_file', { saveAs })
      );
    } catch (err) {
      setStatusError(String(err));
    }
  };

  const channels = project?.channels ?? [];
  const mixerTracks = project?.mixer_tracks ?? [];
  const patterns = project?.patterns ?? [];
  const activePattern = patterns.find((p) => p.id === project?.active_pattern_id) ?? patterns[0];
  const selectedChannel = channels.find((c) => c.id === selectedChannelId) ?? channels[0];
  const selectedMixerTrack = mixerTracks.find((m) => m.id === selectedMixerId) ?? mixerTracks[0];

  const renderPanelContent = (id: PanelId) => {
    switch (id) {
      case 'playlist':
        return (
          <Playlist
            isFocused={focusedPanelId === 'playlist'}
            patterns={patterns}
            clips={project?.clips ?? []}
            audioClips={project?.audio_clips ?? []}
            automationClips={project?.automation_clips ?? []}
            mixerTracks={mixerTracks}
            selectedMixerTrackId={selectedMixerId}
            lastTouched={lastTouched}
            activePatternId={project?.active_pattern_id ?? 0}
            songMode={project?.song_mode ?? true}
            activeDrag={activeDrag}
            externalGhost={externalGhost}
            onSelectPattern={(pid) =>
              void invoke<ProjectSnapshot>('select_pattern', { patternId: pid }).then(setProject)
            }
            onDoubleClickPattern={(pid) => {
              void invoke<ProjectSnapshot>('select_pattern', { patternId: pid }).then(setProject);
              openPanel('matrix');
            }}
            onCreatePattern={(name) =>
              void invoke<ProjectSnapshot>('create_pattern', { name }).then(setProject)
            }
            onDeletePattern={(pid) =>
              void invoke<ProjectSnapshot>('delete_pattern', { patternId: pid }).then(setProject)
            }
            onSplitPattern={(pid) =>
              void invoke<ProjectSnapshot>('split_pattern_by_channel', { patternId: pid }).then(
                setProject
              )
            }
            onSetPlaylistState={(nextClips, nextAudio, nextAuto) =>
              void invoke<ProjectSnapshot>('set_playlist_state', {
                clips: nextClips,
                audioClips: nextAudio,
                automationClips: nextAuto,
              }).then(setProject)
            }
            onUpdateAudioClip={(clip: AudioClipInfo) =>
              void invoke<ProjectSnapshot>('update_audio_clip', { clip }).then(setProject)
            }
            onDropAudioFile={(path, lane, startBeat, opts) =>
              void handleAddAudioClipToPlaylist(path, lane, startBeat, opts)
            }
            onSeek={(beat) => void invoke('seek_beats', { beat })}
          />
        );
      case 'matrix':
        return (
          <PatternMatrix
            channels={channels}
            mixerTracks={mixerTracks}
            pattern={activePattern}
            selectedChannelId={selectedChannelId}
            activeDrag={activeDrag}
            onSelectChannel={(ch) => {
              setSelectedChannelId(ch.id);
              setSelectedMixerId(ch.mixer_track);
            }}
            onOpenChannelPlugin={(instId) =>
              void invoke('open_plugin_gui', { instanceId: instId }).catch((e) =>
                setStatusError(String(e))
              )
            }
            onOpenPianoRoll={(chId) => {
              setSelectedChannelId(chId);
              openPanel('pianoroll');
            }}
            onUpdateChannelNotes={(patternId, channelId, notes: PianoNote[]) =>
              void invoke<ProjectSnapshot>('set_channel_notes', {
                patternId,
                channelId,
                notes,
              }).then(setProject)
            }
            onUpdateChannelMix={(ch, patch) => {
              const next = { ...ch, ...patch };
              if (patch.mixer_track !== undefined) setSelectedMixerId(patch.mixer_track);
              void invoke<ProjectSnapshot>('set_channel_mix', {
                channelId: ch.id,
                volume: next.volume,
                pan: next.pan,
                mute: next.mute,
                solo: next.solo,
                mixerTrack: next.mixer_track,
              }).then(setProject);
            }}
            onAddChannel={(name, source: BuiltinSource) =>
              void invoke<ProjectSnapshot>('add_channel', { name, source })
                .then((snap) => {
                  setProject(snap);
                  const last = snap.channels[snap.channels.length - 1];
                  setSelectedChannelId(last.id);
                  setSelectedMixerId(last.mixer_track);
                })
                .catch((err) => setStatusError(String(err)))
            }
            onDeleteChannel={(chId) =>
              void invoke<ProjectSnapshot>('delete_channel', { channelId: chId })
                .then((snap) => {
                  applyProjectSnapshot(snap);
                  const nextChId =
                    selectedChannelId === chId || selectedChannelId >= snap.channels.length
                      ? Math.max(0, snap.channels.length - 1)
                      : selectedChannelId > chId
                        ? selectedChannelId - 1
                        : selectedChannelId;
                  const nextCh = snap.channels[nextChId];
                  if (nextCh) {
                    setSelectedChannelId(nextCh.id);
                    setSelectedMixerId(nextCh.mixer_track);
                  }
                })
                .catch((err) => setStatusError(String(err)))
            }
            onDropSampleToChannel={(path, chId) => void handleLoadSampleToChannel(path, chId)}
            onDropPluginToChannel={(chId, plug) => {
              const replace = chId !== null;
              const target = chId !== null ? chId : 999;
              void loadPluginInternal(
                plug.format,
                target,
                selectedMixerId,
                replace,
                plug.path,
                plug.pluginId,
                plug.name,
                true,
                null
              );
            }}
          />
        );
      case 'pianoroll':
        return (
          <PianoRoll
            isFocused={focusedPanelId === 'pianoroll'}
            channels={channels}
            channel={selectedChannel}
            pattern={activePattern}
            songMode={project?.song_mode ?? true}
            clips={project?.clips ?? []}
            audioClips={project?.audio_clips ?? []}
            onSelectChannel={(chId) => {
              setSelectedChannelId(chId);
              const ch = channels.find((c) => c.id === chId);
              if (ch) setSelectedMixerId(ch.mixer_track);
            }}
            onUpdateNotes={(patternId, channelId, notes: PianoNote[]) =>
              void invoke<ProjectSnapshot>('set_channel_notes', {
                patternId,
                channelId,
                notes,
              }).then(setProject)
            }
          />
        );
      case 'mixer':
        return (
          <Mixer
            tracks={mixerTracks}
            channels={channels}
            selectedMixerId={selectedMixerId}
            activeDrag={activeDrag}
            onSelectMixer={setSelectedMixerId}
            onUpdateMixerTrack={(mt, patch) => {
              const next = { ...mt, ...patch };
              void invoke<ProjectSnapshot>('set_mixer_track_mix', {
                mixerId: mt.id,
                volume: next.volume,
                pan: next.pan,
                mute: next.mute,
                solo: next.solo,
              }).then(setProject);
            }}
            onAddMixerTrack={(isSend) =>
              void invoke<ProjectSnapshot>('add_mixer_track', { isSend, name: null })
                .then((snap) => {
                  applyProjectSnapshot(snap);
                  const added = snap.mixer_tracks[snap.mixer_tracks.length - 1];
                  if (added) setSelectedMixerId(added.id);
                })
                .catch((err) => setStatusError(String(err)))
            }
            onDeleteMixerTrack={(mixerId) =>
              void invoke<ProjectSnapshot>('delete_mixer_track', { mixerId })
                .then((snap) => {
                  applyProjectSnapshot(snap);
                  if (selectedMixerId === mixerId || selectedMixerId >= snap.mixer_tracks.length) {
                    setSelectedMixerId(0);
                  } else if (selectedMixerId > mixerId) {
                    setSelectedMixerId((id) => id - 1);
                  }
                })
                .catch((err) => setStatusError(String(err)))
            }
            onUpdateMixerRoutes={(mixerId, routes: MixerRoute[]) =>
              void invoke<ProjectSnapshot>('set_mixer_routes', { mixerId, routes })
                .then(setProject)
                .catch((err) => setStatusError(String(err)))
            }
            onOpenFxGui={(instanceId) =>
              void invoke('open_plugin_gui', { instanceId }).catch((err) =>
                setStatusError(String(err))
              )
            }
            onToggleFxBypass={(instanceId, bypass) =>
              void invoke<ProjectSnapshot>('toggle_fx_bypass', { instanceId, bypass }).then(
                setProject
              )
            }
            onMoveFx={(mixerId, fromIdx, toIdx) =>
              void invoke<ProjectSnapshot>('move_fx', { mixerId, fromIdx, toIdx }).then(
                setProject
              )
            }
            onReplaceFx={(mixerId, replaceIdx, plug) =>
              void loadPluginInternal(
                plug.format,
                selectedChannelId,
                mixerId,
                false,
                plug.path,
                plug.pluginId,
                plug.name,
                false,
                replaceIdx
              )
            }
            onRemoveFx={(instanceId) =>
              void invoke<ProjectSnapshot>('remove_fx', { instanceId }).then(setProject)
            }
            onDropPluginOnMixer={(mixerId, plug) =>
              void loadPluginInternal(
                plug.format,
                selectedChannelId,
                mixerId,
                false,
                plug.path,
                plug.pluginId,
                plug.name,
                false,
                null
              )
            }
          />
        );
case 'audio': {
        const isAsio = selectedDriver.toUpperCase() === 'ASIO';
        const bufOpts = isAsio
          ? [64, 128, 256, 512, 1024]
          : BUFFER_OPTIONS;
        return (
          <div className="audio-panel-inner">
            <div className="settings-grid">
              <label className="field">
                <span>Драйвер</span>
                <select
                  value={selectedDriver}
                  onChange={(e) => void applyAudioConfig(e.target.value, null, null)}
                >
                  {(audioStatus?.available_drivers ?? ['WASAPI']).map((drv) => (
                    <option key={drv} value={drv}>
                      {drv}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span>Устройство вывода</span>
                <select
                  value={selectedDevice}
                  onChange={(e) =>
                    void applyAudioConfig(
                      selectedDriver,
                      e.target.value,
                      isAsio ? null : selectedBuffer
                    )
                  }
                >
                  {audioStatus?.available_devices.map((dev) => (
                    <option key={dev.name} value={dev.name}>
                      {dev.is_default ? `★ ${dev.name}` : dev.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span>Размер буфера</span>
                <select
                  value={bufOpts.includes(selectedBuffer) ? selectedBuffer : 0}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    void applyAudioConfig(selectedDriver, selectedDevice, v > 0 ? v : null);
                  }}
                >
                  <option value={0}>Auto (ASIO Panel / Default)</option>
                  {bufOpts.map((buf) => (
                    <option key={buf} value={buf}>
                      {buf} samples
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {audioStatus && (
              <div className="info-strip">
                <span>
                  Sample Rate: <b>{audioStatus.sample_rate} Hz</b>
                </span>
                <span>
                  Buffer: <b>{audioStatus.buffer_size} smp</b>
                </span>
                <span>
                  Latency: <b>{audioStatus.latency_ms.toFixed(2)} ms</b>
                </span>
              </div>
            )}
            {audioStatus?.error && <div className="error-box">{audioStatus.error}</div>}
          </div>
        );
      }
    }
  };

  return (
    <div className="daw-shell" style={{ zoom: uiScale } as React.CSSProperties}>
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        audioStatus={audioStatus}
        projectBpm={project?.bpm ?? 128}
        songMode={project?.song_mode ?? true}
        onToggleSongMode={(sm) =>
          void invoke<ProjectSnapshot>('set_song_mode', { songMode: sm }).then(setProject)
        }
        patterns={patterns}
        activePatternId={project?.active_pattern_id ?? 0}
        onSelectPattern={(pid) =>
          void invoke<ProjectSnapshot>('select_pattern', { patternId: pid }).then(setProject)
        }
        onNewProject={handleNewProject}
        onOpenProject={() => void handleOpenProject()}
        onSaveProject={(saveAs) => void handleSaveProject(saveAs)}
      />

      <div className="window-dock-bar">
        <div className="dock-pills">
          {PANEL_ORDER.map((id) => {
            const p = panels[id];
            const active = p.isOpen && !p.isMinimized;
            const focused = focusedPanelId === id && active;
            return (
              <button
                key={id}
                className={`dock-pill ${active ? 'active' : ''} ${focused ? 'focused' : ''} ${
                  p.isMinimized ? 'minimized' : ''
                }`}
                onClick={() => handleHotkeyPanel(id)}
                title={`Показать / фокус / закрыть (${p.hotkey})`}
              >
                <span className="pill-key">{p.hotkey}</span>
                <span>{p.title.split(' ')[0]}</span>
              </button>
            );
          })}
          <button
            className={`dock-pill ${!inspectorCollapsed ? 'active' : ''}`}
            onClick={() => setInspectorCollapsed((v) => !v)}
            title="Показать / скрыть правый Advanced Inspector (F4 / Alt+I)"
          >
            <span className="pill-key">F4</span>
            <span>Inspector</span>
          </button>
        </div>

        <div className="dock-right">
          {busyLabel && (
            <span className="busy-pill">
              <span className="busy-spinner" />
              {busyLabel}
            </span>
          )}
          {statusError && <span className="inline-err">{statusError}</span>}
          <button
            className="scale-btn"
            onClick={resetLayout}
            title="Сбросить позиции и размеры окон по умолчанию"
          >
            ⊞ Сброс окон
          </button>
          <span className="scale-label">Scale:</span>
          {[0.85, 1, 1.15].map((sc) => (
            <button
              key={sc}
              className={`scale-btn ${uiScale === sc ? 'active' : ''}`}
              onClick={() => setUiScale(sc)}
            >
              {Math.round(sc * 100)}%
            </button>
          ))}
        </div>
      </div>

      <div className="main-split">
        <PluginBrowser
          plugins={plugins}
          scanning={scanning}
          collapsed={browserCollapsed}
          width={browserWidth}
          selectedChannelName={selectedChannel?.name ?? 'Channel 1'}
          selectedMixerName={selectedMixerTrack?.name ?? 'Master'}
          onToggleCollapse={() => setBrowserCollapsed((v) => !v)}
          onScan={() => void handleScanPlugins()}
          onLoadPlugin={(p) =>
            void loadPluginInternal(
              p.format,
              selectedChannelId,
              selectedMixerId,
              false,
              p.path,
              p.id,
              p.name,
              p.is_instrument,
              null
            )
          }
          onLoadSampleToChannel={(path) => void handleLoadSampleToChannel(path, null)}
          onAddSampleToPlaylist={(path) => void handleAddAudioClipToPlaylist(path, 2, 0)}
          onStartDrag={(payload, x, y) => {
            setDragCursor({ x, y });
            setActiveDrag(payload);
          }}
        />

        {!browserCollapsed && (
          <div className="v-splitter" onMouseDown={startBrowserResize} title="Ширина браузера" />
        )}

        <main className="workspace-canvas">
          {PANEL_ORDER.map((id) => (
            <WorkspaceWindow
              key={id}
              config={panels[id]}
              isFocused={focusedPanelId === id}
              uiScale={uiScale}
              onFocus={focusPanel}
              onMinimize={minimizePanel}
              onClose={closePanel}
              onToggleMaximize={toggleMaximizePanel}
              onMove={movePanel}
              onResize={resizePanel}
            >
              {renderPanelContent(id)}
            </WorkspaceWindow>
          ))}
        </main>

        {!inspectorCollapsed && (
          <div
            className="v-splitter"
            onMouseDown={startInspectorResize}
            title="Ширина Advanced Inspector"
          />
        )}

        <AdvancedInspector
          collapsed={inspectorCollapsed}
          width={inspectorWidth}
          selectedMixerTrack={selectedMixerTrack}
          mixerTracks={mixerTracks}
          channels={channels}
          strip={currentStrip}
          wires={currentMixerWires}
          lastTouched={lastTouched}
          onToggleCollapse={() => setInspectorCollapsed((v) => !v)}
          onUpdateStrip={handleUpdateStrip}
          onAddWire={handleAddWire}
          onUpdateWire={handleUpdateWire}
          onRemoveWire={handleRemoveWire}
          onAutoDuck={handleAutoDuck}
          onCreateAutomation={handleCreateAutomation}
        />
      </div>

      {activeDrag && (
        <div
          className="drag-ghost-pill"
          style={{
            left: dragCursor.x / uiScale + 14,
            top: dragCursor.y / uiScale + 14,
          }}
        >
          {activeDrag.kind === 'audio' ? `🎵 ${activeDrag.label}` : `🔌 ${activeDrag.name}`}
        </div>
      )}
    </div>
  );
}

export default App;