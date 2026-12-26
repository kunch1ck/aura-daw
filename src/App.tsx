import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { TopBar } from './components/TopBar';
import { PluginBrowser } from './components/PluginBrowser';
import { AdvancedInspector } from './components/AdvancedInspector';
import { Mixer } from './components/Mixer';
import { PianoRoll } from './components/PianoRoll';
import { PatternMatrix } from './components/PatternMatrix';
import { Playlist, type PlaylistDropGhost } from './components/Playlist';
import { WorkspaceWindow } from './components/WorkspaceWindow';
import { DetachedPluginWindow, PluginRackWindow } from './components/PluginHostWindow';
import { AudioStudioPanel } from './components/AudioStudioPanel';
import { RenameColorPopover } from './components/RenameColorPopover';
import {
  ChannelSettingsModal,
  type ChannelSettingsTarget,
} from './components/ChannelSettingsModal';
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
  AudioConfigRequest,
  AudioConfigStatus,
  AutomationClipInfo,
  AutomationTarget,
  DiscoveredPlugin,
  DragPayload,
  GlobalClipboardData,
  LiveRecClip,
  LoopRange,
  MidiStatus,
  MixerRoute,
  OpenPluginTab,
  PanelConfig,
  PanelId,
  PianoNote,
  PlaylistClip,
  PluginGuiInfo,
  PluginViewportLayout,
  ProjectSnapshot,
  RecordingPollState,
  RectDto,
  SampleSettingsDto,
  WorkspaceTab,
  RenameColorTarget,
} from './types/audio';
import './App.css';

const LAYOUT_STORAGE_KEY = 'aura_daw_ui_layout_v5';

const CODE_TO_SEMITONE: Record<string, number> = {
  KeyZ: 0, KeyS: 1, KeyX: 2, KeyD: 3, KeyC: 4, KeyV: 5,
  KeyG: 6, KeyB: 7, KeyH: 8, KeyN: 9, KeyJ: 10, KeyM: 11,
  KeyQ: 12, Digit2: 13, KeyW: 14, Digit3: 15, KeyE: 16, KeyR: 17,
  Digit5: 18, KeyT: 19, Digit6: 20, KeyY: 21, Digit7: 22, KeyU: 23,
  KeyI: 24, Digit9: 25, KeyO: 26, Digit0: 27, KeyP: 28,
};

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
    w: 690,
    h: 460,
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
  plugins: {
    id: 'plugins',
    title: 'Plugins (VST3 / CLAP)',
    hotkey: 'F8',
    isOpen: false,
    isMinimized: false,
    isFloating: true,
    isMaximized: false,
    x: 180,
    y: 36,
    w: 820,
    h: 560,
    zIndex: 110,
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
    h: 340,
    zIndex: 106,
  },
};

const PANEL_ORDER: PanelId[] = ['playlist', 'matrix', 'pianoroll', 'plugins', 'mixer', 'audio'];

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
  const workspaceRef = useRef<HTMLElement | null>(null);

  const [activeTab, setActiveTab] = useState<WorkspaceTab>('Arrangement');
  const [audioStatus, setAudioStatus] = useState<AudioConfigStatus | null>(null);

  const [plugins, setPlugins] = useState<DiscoveredPlugin[]>([]);
  const [scanning, setScanning] = useState(false);
  const [project, setProject] = useState<ProjectSnapshot | null>(null);
  const [selectedChannelId, setSelectedChannelId] = useState<number>(4);
  const [selectedMixerId, setSelectedMixerId] = useState<number>(5);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const busyCountRef = useRef(0);

  const [isRecording, setIsRecording] = useState(false);
  const [metronome, setMetronome] = useState(false);
  const [countInBars, setCountInBars] = useState<number>(1);
  const [lowLatencyMonitor, setLowLatencyMonitor] = useState(true);
  const [recPostFx, setRecPostFx] = useState(false);
  const [countInBeatsLeft, setCountInBeatsLeft] = useState(0);
  const [liveRecClips, setLiveRecClips] = useState<LiveRecClip[]>([]);
  const [recPollActive, setRecPollActive] = useState(false);

  const isRecordingRef = useRef(false);
  const recSeenActiveRef = useRef(false);
  const recTailPollsRef = useRef(0);
  const recInFlightRef = useRef(false);

  const [activeDrag, setActiveDrag] = useState<DragPayload | null>(null);
  const [dragCursor, setDragCursor] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [externalGhost, setExternalGhost] = useState<PlaylistDropGhost | null>(null);
  const externalGhostRef = useRef<PlaylistDropGhost | null>(null);
  const osHoverLabelRef = useRef<string>('Audio Clip');

  const [channelSettingsTarget, setChannelSettingsTarget] = useState<ChannelSettingsTarget | null>(
    null
  );

  // Вкладки и открепляемые окна плагинов внутри приложения
  const [openPlugins, setOpenPlugins] = useState<OpenPluginTab[]>([]);
  const [activeRackPluginId, setActiveRackPluginId] = useState<number | null>(null);
  const [focusedPluginId, setFocusedPluginId] = useState<number | null>(null);
  const [nativeSelectOpen, setNativeSelectOpen] = useState(false);
  const nativeSelectOpenRef = useRef(false);
  nativeSelectOpenRef.current = nativeSelectOpen;

  // Аппаратный MIDI + глобальная пиано-клавиатура ПК
  const [midiStatus, setMidiStatus] = useState<MidiStatus | null>(null);
  const [typingPianoEnabled, setTypingPianoEnabled] = useState<boolean>(true);
  const [typingOctave, setTypingOctave] = useState<number>(0);
  const [midiLedHot, setMidiLedHot] = useState<boolean>(false);

  const midiLedTimerRef = useRef<number | null>(null);
  const lastMidiSeqRef = useRef<number>(0);
  const typingEnabledRef = useRef<boolean>(true);
  const typingOctaveRef = useRef<number>(0);
  const heldTypingCodesRef = useRef<Map<string, number>>(new Map());
  typingEnabledRef.current = typingPianoEnabled;
  typingOctaveRef.current = typingOctave;

  const flashMidiLed = useCallback(() => {
    setMidiLedHot(true);
    if (midiLedTimerRef.current !== null) {
      window.clearTimeout(midiLedTimerRef.current);
    }
    midiLedTimerRef.current = window.setTimeout(() => {
      midiLedTimerRef.current = null;
      setMidiLedHot(false);
    }, 140);
  }, []);

  const [panels, setPanels] = useState<Record<PanelId, PanelConfig>>(() => {
    const merged = { ...INITIAL_PANELS };
    if (saved.current?.panels) {
      for (const k of PANEL_ORDER) {
        if (saved.current.panels[k]) {
          merged[k] = { ...INITIAL_PANELS[k], ...saved.current.panels[k] };
        }
      }
    }
    merged.plugins = { ...merged.plugins, isOpen: false, isMinimized: false };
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

  const panelsRef = useRef(panels);
  const openPluginsRef = useRef(openPlugins);
  const activeRackPluginIdRef = useRef<number | null>(activeRackPluginId);
  const focusedPanelRef = useRef<PanelId | null>(focusedPanelId);
  const selectedChannelIdRef = useRef<number>(selectedChannelId);
  panelsRef.current = panels;
  openPluginsRef.current = openPlugins;
  activeRackPluginIdRef.current = activeRackPluginId;
  focusedPanelRef.current = focusedPanelId;
  selectedChannelIdRef.current = selectedChannelId;

  useEffect(() => {
    (document.documentElement.style as unknown as Record<string, string>).zoom = String(uiScale);
  }, [uiScale]);

  const [renameTarget, setRenameTarget] = useState<RenameColorTarget | null>(null);

  const handleConfirmRenameColor = (
    target: RenameColorTarget,
    name: string,
    color: string
  ) => {
    recordUndo();
    if (target.kind === 'mixer') {
      void invoke<ProjectSnapshot>('rename_mixer_track', {
        mixerId: target.id,
        name,
        color,
      }).then(applyProjectSnapshot);
    } else if (target.kind === 'channel') {
      void invoke<ProjectSnapshot>('rename_channel', {
        channelId: target.id,
        name,
        color,
      }).then(applyProjectSnapshot);
    } else if (target.kind === 'pattern') {
      void invoke<ProjectSnapshot>('rename_pattern', {
        patternId: target.id,
        name,
        color,
      }).then(applyProjectSnapshot);
    } else if (target.kind === 'lane') {
      void invoke<ProjectSnapshot>('rename_playlist_lane', {
        lane: target.lane,
        name,
        color,
      }).then(applyProjectSnapshot);
    }
  };

  const [stripsByMixer, setStripsByMixer] = useState<Record<number, ChannelStripConfig>>({});
  const [modWires, setModWires] = useState<ModWire[]>([]);
  const [lastTouched, setLastTouched] = useState<LastTouchedParam | null>(null);
  const nextWireIdRef = useRef(1);
  const nextAutoIdRef = useRef(950000);

  const currentStrip = stripsByMixer[selectedMixerId] ?? defaultChannelStrip();
  const currentMixerWires = modWires.filter((w) => w.mixer_id === selectedMixerId);

  const projectRef = useRef<ProjectSnapshot | null>(null);
  const stripsRef = useRef<Record<number, ChannelStripConfig>>({});
  const modWiresRef = useRef<ModWire[]>([]);
  const undoStackRef = useRef<ProjectSnapshot[]>([]);
  const redoStackRef = useRef<ProjectSnapshot[]>([]);
  const lastUndoMetaRef = useRef<{ time: number; kind: string | null }>({ time: 0, kind: null });
  const clipboardRef = useRef<GlobalClipboardData | null>(null);

  projectRef.current = project;
  stripsRef.current = stripsByMixer;
  modWiresRef.current = modWires;

  const getHighestZ = (
    panMap: Record<PanelId, PanelConfig>,
    plugList: OpenPluginTab[]
  ): number => {
    let m = 100;
    for (const k of PANEL_ORDER) {
      if (panMap[k].zIndex > m) m = panMap[k].zIndex;
    }
    for (const p of plugList) {
      if (p.zIndex > m) m = p.zIndex;
    }
    return m;
  };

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

  const buildFullSnapshot = (base: ProjectSnapshot): ProjectSnapshot => {
    const mixerTracks = base.mixer_tracks.map((mt) => ({
      ...mt,
      strip: stripsRef.current[mt.id] ?? (mt as unknown as { strip?: ChannelStripConfig }).strip,
    }));
    return {
      ...base,
      mixer_tracks: mixerTracks,
      mod_wires: modWiresRef.current,
    } as ProjectSnapshot;
  };

  const recordUndo = (coalesceKind?: string) => {
    const cur = projectRef.current;
    if (!cur) return;
    const now = Date.now();
    if (
      coalesceKind &&
      lastUndoMetaRef.current.kind === coalesceKind &&
      now - lastUndoMetaRef.current.time < 650
    ) {
      lastUndoMetaRef.current.time = now;
      return;
    }
    lastUndoMetaRef.current = { time: now, kind: coalesceKind ?? null };
    undoStackRef.current.push(buildFullSnapshot(cur));
    if (undoStackRef.current.length > 60) undoStackRef.current.shift();
    redoStackRef.current = [];
  };

  const handleGlobalUndo = () => {
    const prev = undoStackRef.current.pop();
    if (!prev) return;
    if (projectRef.current) {
      redoStackRef.current.push(buildFullSnapshot(projectRef.current));
    }
    void invoke<ProjectSnapshot>('restore_project_state', { snapshot: prev }).then(
      applyProjectSnapshot
    );
  };

  const handleGlobalRedo = () => {
    const next = redoStackRef.current.pop();
    if (!next) return;
    if (projectRef.current) {
      undoStackRef.current.push(buildFullSnapshot(projectRef.current));
    }
    void invoke<ProjectSnapshot>('restore_project_state', { snapshot: next }).then(
      applyProjectSnapshot
    );
  };

  const handleCopyNotes = (notes: PianoNote[]) => {
    if (notes.length === 0) return;
    const cloned = notes.map((n) => ({ ...n }));
    clipboardRef.current = { kind: 'notes', notes: cloned };
    try {
      void navigator.clipboard?.writeText(JSON.stringify({ __aura: 1, kind: 'notes', notes: cloned }));
    } catch {
      // ignore
    }
  };

  const handleCopyPlaylist = (
    pats: PlaylistClip[],
    auds: AudioClipInfo[],
    autos: AutomationClipInfo[]
  ) => {
    if (pats.length === 0 && auds.length === 0 && autos.length === 0) return;
    clipboardRef.current = {
      kind: 'playlist',
      patterns: pats.map((c) => ({ ...c })),
      audio: auds.map((a) => ({ ...a })),
      automation: autos.map((u) => ({ ...u, points: u.points.map((pt) => ({ ...pt })) })),
    };
  };

  const handlePasteNotes = () => {
    const cb = clipboardRef.current;
    const cur = projectRef.current;
    if (!cb || cb.kind !== 'notes' || !cur || cb.notes.length === 0) return;
    const pat = cur.patterns.find((p) => p.id === cur.active_pattern_id) ?? cur.patterns[0];
    if (!pat) return;
    const targetChId = selectedChannelIdRef.current;
    const existing = pat.channel_notes[targetChId] ?? [];

    let maxId = existing.reduce((m, n) => Math.max(m, n.id), 5000);
    const minStart = Math.min(...cb.notes.map((n) => n.start_beat));
    const maxEnd = Math.max(...cb.notes.map((n) => n.start_beat + n.duration));
    const rawSpan = maxEnd - minStart;
    const span = rawSpan < 1 ? Math.max(0.25, rawSpan) : Math.ceil(rawSpan - 1e-5);

    const collides = cb.notes.every((cn) =>
      existing.some((en) => en.key === cn.key && Math.abs(en.start_beat - cn.start_beat) < 0.01)
    );
    const offset = collides ? span : 0;

    const pasted: PianoNote[] = cb.notes.map((n) => ({
      ...n,
      id: ++maxId,
      start_beat: Math.max(0, n.start_beat + offset),
    }));
    const merged = [...existing, ...pasted];
    recordUndo();
    void invoke<ProjectSnapshot>('set_channel_notes', {
      patternId: pat.id,
      channelId: targetChId,
      notes: merged,
    }).then(applyProjectSnapshot);
  };

  const handlePastePlaylist = () => {
    const cb = clipboardRef.current;
    const cur = projectRef.current;
    if (!cb || cb.kind !== 'playlist' || !cur) return;
    const { patterns: cpP, audio: cpA, automation: cpU } = cb;
    if (cpP.length === 0 && cpA.length === 0 && cpU.length === 0) return;

    const allStarts = [
      ...cpP.map((c) => c.start_beat),
      ...cpA.map((a) => a.start_beat),
      ...cpU.map((u) => u.start_beat),
    ];
    const allEnds = [
      ...cpP.map((c) => c.start_beat + c.duration_beats),
      ...cpA.map((a) => a.start_beat + a.duration_beats),
      ...cpU.map((u) => u.start_beat + u.duration_beats),
    ];
    const minStart = Math.min(...allStarts);
    const maxEnd = Math.max(...allEnds);
    const shift = Math.max(4, Math.ceil((maxEnd - minStart) / 4 - 1e-5) * 4);

    let nextId =
      Math.max(
        900000,
        ...cur.clips.map((c) => c.id),
        ...cur.audio_clips.map((a) => a.id),
        ...(cur.automation_clips ?? []).map((u) => u.id)
      ) + 1;

    const addedP = cpP.map((c) => ({ ...c, id: nextId++, start_beat: c.start_beat + shift }));
    const addedA = cpA.map((a) => ({
      ...a,
      id: nextId++,
      group_id: a.group_id || a.id,
      start_beat: a.start_beat + shift,
    }));
    const addedU = cpU.map((u) => ({
      ...u,
      id: nextId++,
      start_beat: u.start_beat + shift,
      points: u.points.map((pt) => ({ ...pt })),
    }));

    recordUndo();
    void invoke<ProjectSnapshot>('set_playlist_state', {
      clips: [...cur.clips, ...addedP],
      audioClips: [...cur.audio_clips, ...addedA],
      automationClips: [...(cur.automation_clips ?? []), ...addedU],
    }).then(applyProjectSnapshot);
  };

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

  const calcPluginWindowSize = useCallback(
    (physW: number, physH: number, resizable: boolean) => {
      const dpr = window.devicePixelRatio || 1;
      const sc = uiScaleRef.current || 1;
      const TITLEBAR_H = 31;
      const BORDER_X = 2;
      const BORDER_Y = 2;

      const wsEl = workspaceRef.current;
      const maxW = wsEl ? Math.max(320, Math.floor(wsEl.clientWidth - 16)) : 1200;
      const maxH = wsEl ? Math.max(220, Math.floor(wsEl.clientHeight - 16)) : 800;

      let w = Math.round(physW / (dpr * sc)) + BORDER_X;
      let h = Math.round(physH / (dpr * sc)) + TITLEBAR_H + BORDER_Y;

      if (resizable && (w > maxW || h > maxH)) {
        const k = Math.min(maxW / w, maxH / h);
        w = Math.max(300, Math.floor(w * k));
        h = Math.max(200, Math.floor(h * k));
      } else {
        w = Math.min(maxW, Math.max(220, w));
        h = Math.min(maxH, Math.max(160, h));
      }
      return { w, h };
    },
    []
  );

  const openOrFocusPlugin = useCallback(
    (info: PluginGuiInfo) => {
      const { w: cssW, h: cssH } = calcPluginWindowSize(info.width, info.height, info.resizable);
      const curPanels = panelsRef.current;
      const curPlugs = openPluginsRef.current;
      const nextZ = getHighestZ(curPanels, curPlugs) + 1;
      const existing = curPlugs.find((p) => p.instance_id === info.instance_id);
      const useDocked = existing ? existing.docked : true;

      setOpenPlugins((prev) => {
        if (prev.some((p) => p.instance_id === info.instance_id)) {
          return prev.map((p) =>
            p.instance_id === info.instance_id
              ? {
                  ...p,
                  ...info,
                  isMinimized: false,
                  w: cssW,
                  h: cssH,
                  zIndex: p.docked ? p.zIndex : nextZ,
                }
              : p
          );
        }
        return [
          ...prev,
          {
            ...info,
            docked: true,
            x: 160 + (prev.length % 5) * 24,
            y: 36 + (prev.length % 5) * 22,
            w: cssW,
            h: cssH,
            zIndex: nextZ,
            isMinimized: false,
          },
        ];
      });

      if (useDocked) {
        setActiveRackPluginId(info.instance_id);
        setFocusedPluginId(null);
        setFocusedPanelId('plugins');
        setPanels((prev) => {
          const wsEl = workspaceRef.current;
          const maxX = wsEl ? Math.max(6, wsEl.clientWidth - cssW - 6) : prev.plugins.x;
          const maxY = wsEl ? Math.max(6, wsEl.clientHeight - cssH - 6) : prev.plugins.y;
          return {
            ...prev,
            plugins: {
              ...prev.plugins,
              isOpen: true,
              isMinimized: false,
              isMaximized: info.resizable ? prev.plugins.isMaximized : false,
              x: Math.min(prev.plugins.x, maxX),
              y: Math.min(prev.plugins.y, maxY),
              w: cssW,
              h: cssH,
              zIndex: nextZ,
            },
          };
        });
      } else {
        setFocusedPanelId(null);
        setFocusedPluginId(info.instance_id);
      }
    },
    [calcPluginWindowSize]
  );

  const snapWindowToPlugin = useCallback(
    (instanceId: number, forceNative = false) => {
      const applySize = (physW: number, physH: number, resizable: boolean) => {
        const { w, h } = calcPluginWindowSize(physW, physH, resizable);
        const existing = openPluginsRef.current.find((p) => p.instance_id === instanceId);
        const isDocked = existing ? existing.docked : true;

        setOpenPlugins((prev) =>
          prev.map((p) =>
            p.instance_id === instanceId
              ? { ...p, width: physW, height: physH, resizable, w, h }
              : p
          )
        );
        if (isDocked && activeRackPluginIdRef.current === instanceId) {
          setPanels((ps) => ({
            ...ps,
            plugins: {
              ...ps.plugins,
              isMaximized: resizable ? ps.plugins.isMaximized : false,
              w,
              h,
            },
          }));
        }
      };

      if (forceNative) {
        void invoke<PluginGuiInfo>('open_plugin_gui', { instanceId })
          .then((info) => applySize(info.width, info.height, info.resizable))
          .catch(() => {});
        return;
      }

      void invoke<[number, number, boolean] | null>('get_plugin_viewport_size', {
        instanceId,
      })
        .then((res) => {
          if (res) applySize(res[0], res[1], res[2]);
        })
        .catch(() => {});
    },
    [calcPluginWindowSize]
  );

  useEffect(() => {
    const activeId = activeRackPluginIdRef.current;
    if (activeId !== null && panelsRef.current.plugins.isOpen) {
      const t = openPluginsRef.current.find((p) => p.instance_id === activeId);
      if (t && t.docked) {
        const { w, h } = calcPluginWindowSize(t.width, t.height, t.resizable);
        setPanels((ps) => ({
          ...ps,
          plugins: { ...ps.plugins, w, h },
        }));
      }
    }
  }, [uiScale, calcPluginWindowSize]);

  const hidePluginTab = useCallback(
    (instanceId: number) => {
      void invoke('hide_plugin_gui', { instanceId });
      const curPlugs = openPluginsRef.current;
      const target = curPlugs.find((p) => p.instance_id === instanceId);
      const next = curPlugs.filter((p) => p.instance_id !== instanceId);
      setOpenPlugins(next);

      if (target?.docked) {
        const nextDocked = next.filter((p) => p.docked);
        const nextTab = nextDocked[0] ?? null;
        setActiveRackPluginId(nextTab?.instance_id ?? null);
        if (!nextTab) {
          setPanels((ps) => ({
            ...ps,
            plugins: { ...ps.plugins, isOpen: false, isMinimized: false },
          }));
        } else {
          const { w, h } = calcPluginWindowSize(nextTab.width, nextTab.height, nextTab.resizable);
          setPanels((ps) => ({
            ...ps,
            plugins: {
              ...ps.plugins,
              isMaximized: nextTab.resizable ? ps.plugins.isMaximized : false,
              w,
              h,
            },
          }));
        }
      }
      setFocusedPluginId((cur) => (cur === instanceId ? null : cur));
    },
    [calcPluginWindowSize]
  );

  const handleHotkeyPanel = useCallback((id: PanelId) => {
    const curPanels = panelsRef.current;
    const curPlugs = openPluginsRef.current;
    const cur = curPanels[id];

    if (id === 'plugins') {
      const docked = curPlugs.filter((p) => p.docked);
      if (docked.length === 0) {
        const detached = curPlugs.filter((p) => !p.docked);
        if (detached.length > 0) {
          const target = detached[0];
          const nz = getHighestZ(curPanels, curPlugs) + 1;
          setFocusedPanelId(null);
          setFocusedPluginId(target.instance_id);
          setOpenPlugins((prev) =>
            prev.map((p) =>
              p.instance_id === target.instance_id
                ? { ...p, isMinimized: false, zIndex: nz }
                : p
            )
          );
        }
        return;
      }
    }

    const isVisible = cur.isOpen && !cur.isMinimized;
    if (!isVisible || focusedPanelRef.current !== id) {
      const nextZ = getHighestZ(curPanels, curPlugs) + 1;
      setFocusedPluginId(null);
      setFocusedPanelId(id);
      setPanels((prev) => ({
        ...prev,
        [id]: { ...prev[id], isOpen: true, isMinimized: false, zIndex: nextZ },
      }));
      return;
    }

    const nextOpen = PANEL_ORDER.filter(
      (k) => k !== id && curPanels[k].isOpen && !curPanels[k].isMinimized
    ).sort((a, b) => curPanels[b].zIndex - curPanels[a].zIndex);
    setFocusedPanelId(nextOpen[0] ?? null);

    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isOpen: false, isMinimized: false },
    }));
  }, []);

  const openPanel = (id: PanelId) => {
    const nextZ = getHighestZ(panelsRef.current, openPluginsRef.current) + 1;
    setFocusedPluginId(null);
    setFocusedPanelId(id);
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isOpen: true, isMinimized: false, zIndex: nextZ },
    }));
  };

  const focusPanel = (id: PanelId) => {
    if (focusedPanelRef.current === id && focusedPluginId === null) return;
    const nextZ = getHighestZ(panelsRef.current, openPluginsRef.current) + 1;
    setFocusedPluginId(null);
    setFocusedPanelId(id);
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], zIndex: nextZ },
    }));
  };

  const minimizePanel = (id: PanelId) => {
    if (focusedPanelRef.current === id) {
      const curPanels = panelsRef.current;
      const nextOpen = PANEL_ORDER.filter(
        (k) => k !== id && curPanels[k].isOpen && !curPanels[k].isMinimized
      ).sort((a, b) => curPanels[b].zIndex - curPanels[a].zIndex);
      setFocusedPanelId(nextOpen[0] ?? null);
    }
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isMinimized: true },
    }));
  };

  const closePanel = (id: PanelId) => {
    if (focusedPanelRef.current === id) {
      const curPanels = panelsRef.current;
      const nextOpen = PANEL_ORDER.filter(
        (k) => k !== id && curPanels[k].isOpen && !curPanels[k].isMinimized
      ).sort((a, b) => curPanels[b].zIndex - curPanels[a].zIndex);
      setFocusedPanelId(nextOpen[0] ?? null);
    }
    setPanels((prev) => ({
      ...prev,
      [id]: { ...prev[id], isOpen: false, isMinimized: false },
    }));
  };

  const toggleMaximizePanel = (id: PanelId) => {
    const nextZ = getHighestZ(panelsRef.current, openPluginsRef.current) + 1;
    setFocusedPluginId(null);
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

  const syncRafRef = useRef<number | null>(null);
  const syncPluginViewports = useCallback(() => {
    if (syncRafRef.current !== null) return;
    syncRafRef.current = requestAnimationFrame(() => {
      syncRafRef.current = null;
      const wsEl = workspaceRef.current;
      if (!wsEl) return;

      const curPlugs = openPluginsRef.current;
      const sc = uiScaleRef.current;
      const wsRaw = wsEl.getBoundingClientRect();
      const workspaceRect: RectDto = {
        x: wsRaw.left * sc,
        y: wsRaw.top * sc,
        w: wsRaw.width * sc,
        h: wsRaw.height * sc,
      };

      const allWindows = Array.from(document.querySelectorAll<HTMLElement>('[data-ws-z]')).map(
        (el) => {
          const r = el.getBoundingClientRect();
          return {
            z: Number(el.dataset.wsZ) || 0,
            rect: { x: r.left * sc, y: r.top * sc, w: r.width * sc, h: r.height * sc },
          };
        }
      );

const modalSelectors =
        '.cs-window, .rcp-popover, .file-dropdown, .tb-rec-popover, .pmx-add-menu, .drag-ghost-pill, .mx-pick-menu';
      const modalRects: RectDto[] = Array.from(
        document.querySelectorAll<HTMLElement>(modalSelectors)
      ).map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left * sc, y: r.top * sc, w: r.width * sc, h: r.height * sc };
      });

      const layouts: PluginViewportLayout[] = curPlugs.map((plug) => {
        const vpEl = document.querySelector<HTMLElement>(
          `[data-plugin-viewport="${plug.instance_id}"]`
        );
        if (!vpEl) {
          return {
            instance_id: plug.instance_id,
            visible: false,
            x: 0,
            y: 0,
            w: 0,
            h: 0,
            z_order: plug.zIndex,
            occluders: [],
          };
        }
        const vr = vpEl.getBoundingClientRect();
        const pz =
          Number(vpEl.dataset.pluginZ) ||
          (plug.docked ? panelsRef.current.plugins.zIndex : plug.zIndex);
        const occluders: RectDto[] = [
          ...allWindows.filter((w) => w.z > pz).map((w) => w.rect),
          ...modalRects,
        ];
        return {
          instance_id: plug.instance_id,
          visible: true,
          x: vr.left * sc,
          y: vr.top * sc,
          w: vr.width * sc,
          h: vr.height * sc,
          z_order: pz,
          occluders,
        };
      });

      void invoke('sync_plugin_viewports', {
        workspaceRect,
        cssWidth: window.innerWidth * sc,
        cssHeight: window.innerHeight * sc,
        layouts,
      });
    });
  }, []);

  useLayoutEffect(() => {
    syncPluginViewports();
  }, [
    syncPluginViewports,
    panels,
    openPlugins,
    activeRackPluginId,
    browserCollapsed,
    browserWidth,
    inspectorCollapsed,
    nativeSelectOpen,
    inspectorWidth,
    uiScale,
    channelSettingsTarget,
    renameTarget,
    activeDrag,
  ]);

useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 0 && (e.target as HTMLElement)?.tagName === 'SELECT') {
        setNativeSelectOpen(true);
      } else if (nativeSelectOpenRef.current) {
        setNativeSelectOpen(false);
      }
    };
    const onChange = (e: Event) => {
      if ((e.target as HTMLElement)?.tagName === 'SELECT') {
        setNativeSelectOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === 'Escape' || e.key === 'Enter') && nativeSelectOpenRef.current) {
        setNativeSelectOpen(false);
      }
    };
    const onBlur = () => {
      const activeTag = document.activeElement?.tagName;
      if (nativeSelectOpenRef.current && activeTag !== 'SELECT') {
        setNativeSelectOpen(false);
      }
    };
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('change', onChange, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('change', onChange, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKey, true);
    };
  }, []);

  // Авто-вырезание вьюпортов плагинов, когда открывается/закрывается любое меню (File, Rec, +Add и т.д.)
  useEffect(() => {
    const onWinResize = () => syncPluginViewports();
    window.addEventListener('resize', onWinResize);
    const mo = new MutationObserver(() => {
      if (openPluginsRef.current.length > 0) {
        syncPluginViewports();
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    return () => {
      window.removeEventListener('resize', onWinResize);
      mo.disconnect();
    };
  }, [syncPluginViewports]);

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
    });
    invoke<ProjectSnapshot>('get_project_snapshot').then((snap) => {
      applyProjectSnapshot(snap);
      if (snap.channels.length > 0 && !snap.channels.some((c) => c.id === selectedChannelId)) {
        setSelectedChannelId(snap.channels[0].id);
      }
    });
    void handleScanPlugins();
  }, []);

  // Аппаратный MIDI статус и опрос лампочки активности
  useEffect(() => {
    void invoke<MidiStatus>('get_midi_status')
      .then((st) => {
        setMidiStatus(st);
        lastMidiSeqRef.current = st.activity_seq;
      })
      .catch(() => {});

    const timer = window.setInterval(() => {
      invoke<MidiStatus>('poll_midi_status')
        .then((st) => {
          setMidiStatus(st);
          if (st.activity_seq !== lastMidiSeqRef.current) {
            lastMidiSeqRef.current = st.activity_seq;
            flashMidiLed();
          }
        })
        .catch(() => {});
    }, 120);
    return () => clearInterval(timer);
  }, [flashMidiLed]);

  useEffect(() => {
    void invoke('set_active_midi_channel', { channelId: selectedChannelId }).catch(() => {});
  }, [selectedChannelId]);

  useEffect(() => {
    void invoke<MidiStatus>('set_typing_piano', {
      enabled: typingPianoEnabled,
      octaveOffset: typingOctave,
    })
      .then(setMidiStatus)
      .catch(() => {});
  }, [typingPianoEnabled, typingOctave]);

  // События от нативного Win32-хоста плагинов и клавиатурного хука
  useEffect(() => {
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    void Promise.all([
      listen<PluginGuiInfo>('aura:plugin-opened', (e) => openOrFocusPlugin(e.payload)),
      listen<{ instance_id: number; width: number; height: number; resizable: boolean }>(
        'aura:plugin-resized',
        (e) => {
          const { w: cw, h: ch } = calcPluginWindowSize(
            e.payload.width,
            e.payload.height,
            e.payload.resizable
          );
          setOpenPlugins((prev) =>
            prev.map((p) =>
              p.instance_id === e.payload.instance_id
                ? {
                    ...p,
                    width: e.payload.width,
                    height: e.payload.height,
                    resizable: e.payload.resizable,
                    w: cw,
                    h: ch,
                  }
                : p
            )
          );
          const found = openPluginsRef.current.find(
            (p) => p.instance_id === e.payload.instance_id
          );
          if (found?.docked && activeRackPluginIdRef.current === e.payload.instance_id) {
            setPanels((ps) => ({
              ...ps,
              plugins: { ...ps.plugins, w: cw, h: ch },
            }));
          }
        }
      ),
      listen<number>('aura:plugin-closed', (e) => {
        setOpenPlugins((prev) => {
          const next = prev.filter((p) => p.instance_id !== e.payload);
          const dockedLeft = next.filter((p) => p.docked);
          setActiveRackPluginId((cur) =>
            cur === e.payload ? (dockedLeft[0]?.instance_id ?? null) : cur
          );
          if (dockedLeft.length === 0) {
            setPanels((ps) => ({
              ...ps,
              plugins: { ...ps.plugins, isOpen: false, isMinimized: false },
            }));
          }
          return next;
        });
        setFocusedPluginId((cur) => (cur === e.payload ? null : cur));
      }),
      listen<number>('aura:plugin-close-req', (e) => hidePluginTab(e.payload)),
      listen<number>('aura:plugin-focus', (e) => {
        const instId = e.payload;
        const curPlugs = openPluginsRef.current;
        const found = curPlugs.find((p) => p.instance_id === instId);
        if (!found) return;
        const nz = getHighestZ(panelsRef.current, curPlugs) + 1;
        if (found.docked) {
          setActiveRackPluginId(instId);
          setFocusedPluginId(null);
          setFocusedPanelId('plugins');
          setPanels((ps) => ({
            ...ps,
            plugins: { ...ps.plugins, isOpen: true, isMinimized: false, zIndex: nz },
          }));
        } else {
          setFocusedPanelId(null);
          setFocusedPluginId(instId);
          setOpenPlugins((prev) =>
            prev.map((p) =>
              p.instance_id === instId ? { ...p, isMinimized: false, zIndex: nz } : p
            )
          );
        }
      }),
      listen<boolean>('aura:typing-toggled', (e) => setTypingPianoEnabled(e.payload)),
      listen<string>('aura:hotkey', (e) => {
        const map: Record<string, PanelId> = {
          F5: 'playlist',
          F6: 'matrix',
          F7: 'pianoroll',
          F8: 'plugins',
          F9: 'mixer',
          F10: 'audio',
        };
        if (e.payload === 'F4') {
          setInspectorCollapsed((v) => !v);
        } else if (map[e.payload]) {
          handleHotkeyPanel(map[e.payload]);
        }
      }),
    ]).then((fns) => {
      if (disposed) {
        for (const fn of fns) fn();
      } else {
        unlisteners.push(...fns);
      }
    });
    return () => {
      disposed = true;
      for (const fn of unlisteners) fn();
    };
  }, [openOrFocusPlugin, hidePluginTab, handleHotkeyPanel, calcPluginWindowSize]);

  useEffect(() => {
    void invoke('set_inspected_mixer', { mixerId: selectedMixerId });
  }, [selectedMixerId]);

  useEffect(() => {
    void invoke('set_recording_options', {
      metronome,
      countInBars,
      lowLatencyMonitor,
      recPostFx,
    }).catch(() => {});
  }, [metronome, countInBars, lowLatencyMonitor, recPostFx]);

  useEffect(() => {
    if (!recPollActive) return;

    const timer = window.setInterval(() => {
      if (recInFlightRef.current) return;
      recInFlightRef.current = true;
      invoke<RecordingPollState>('poll_recording_state')
        .then((res) => {
          if (res.finished_clips.length > 0) {
            const cur = projectRef.current;
            if (cur) {
              recordUndo();
              const mergedAudio = [...cur.audio_clips, ...res.finished_clips];
              const optimistic: ProjectSnapshot = {
                ...cur,
                audio_clips: mergedAudio,
              };
              projectRef.current = optimistic;
              setProject(optimistic);
              void invoke<ProjectSnapshot>('set_playlist_state', {
                clips: cur.clips,
                audioClips: mergedAudio,
                automationClips: cur.automation_clips ?? [],
              }).then(applyProjectSnapshot);
            }
          }

          if (res.is_recording) {
            recSeenActiveRef.current = true;
            recTailPollsRef.current = 0;
            setCountInBeatsLeft(res.count_in_beats_left);
            setLiveRecClips(res.live_clips);
            if (!isRecordingRef.current) {
              isRecordingRef.current = true;
              setIsRecording(true);
            }
          } else {
            setCountInBeatsLeft(0);
            setLiveRecClips([]);
            if (recSeenActiveRef.current) {
              recSeenActiveRef.current = false;
              isRecordingRef.current = false;
              setIsRecording(false);
              setRecPollActive(false);
            } else if (recTailPollsRef.current > 0) {
              recTailPollsRef.current =
                res.finished_clips.length > 0
                  ? Math.min(recTailPollsRef.current - 1, 4)
                  : recTailPollsRef.current - 1;
              if (recTailPollsRef.current <= 0) {
                isRecordingRef.current = false;
                setIsRecording(false);
                setRecPollActive(false);
              }
            } else {
              isRecordingRef.current = false;
              setIsRecording(false);
              setRecPollActive(false);
            }
          }
        })
        .catch(() => {})
        .finally(() => {
          recInFlightRef.current = false;
        });
    }, 45);

    return () => clearInterval(timer);
  }, [recPollActive]);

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
      const laneHeight = Number(plCanvas.dataset.laneHeight) || 58;
      const sx = Number(plCanvas.dataset.scrollX) || 0;
      const sy = Number(plCanvas.dataset.scrollY) || 0;
      const snap = Number(plCanvas.dataset.snapBeats) || 1;

      const beatRaw = Math.max(0, (x - 114 + sx) / pxPerBeat);
      const startBeat = Math.floor(beatRaw / snap) * snap;
      const lane = Math.max(0, Math.floor((y - 22 + sy) / laneHeight));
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

  // Глобальный Typing-to-Piano (работает в ЛЮБОМ окне DAW на EN и RU раскладках!)
  useEffect(() => {
    const releaseAll = () => {
      if (heldTypingCodesRef.current.size === 0) return;
      for (const note of heldTypingCodesRef.current.values()) {
        void invoke('send_note', {
          channelId: selectedChannelIdRef.current,
          key: note,
          velocity: 0.0,
          isOn: false,
        });
      }
      heldTypingCodesRef.current.clear();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyT' && !e.altKey) {
        e.preventDefault();
        setTypingPianoEnabled((v) => !v);
        return;
      }

      if (inInput || e.ctrlKey || e.metaKey || e.altKey || !typingEnabledRef.current) return;
      const semi = CODE_TO_SEMITONE[e.code];
      if (semi === undefined) return;
      e.preventDefault();
      if (e.repeat || heldTypingCodesRef.current.has(e.code)) return;

      const note = Math.max(0, Math.min(127, 48 + semi + typingOctaveRef.current * 12));
      heldTypingCodesRef.current.set(e.code, note);
      flashMidiLed();
      void invoke('send_note', {
        channelId: selectedChannelIdRef.current,
        key: note,
        velocity: 0.85,
        isOn: true,
      });
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const note = heldTypingCodesRef.current.get(e.code);
      if (note === undefined) return;
      heldTypingCodesRef.current.delete(e.code);
      void invoke('send_note', {
        channelId: selectedChannelIdRef.current,
        key: note,
        velocity: 0.0,
        isOn: false,
      });
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', releaseAll);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', releaseAll);
    };
  }, [flashMidiLed]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA';

      if (!inInput && (e.ctrlKey || e.metaKey)) {
        if (e.code === 'KeyZ' && !e.shiftKey) {
          e.preventDefault();
          handleGlobalUndo();
          return;
        }
        if (e.code === 'KeyY' || (e.code === 'KeyZ' && e.shiftKey)) {
          e.preventDefault();
          handleGlobalRedo();
          return;
        }
        if (e.code === 'KeyC' && focusedPanelRef.current === 'matrix') {
          e.preventDefault();
          const cur = projectRef.current;
          const pat =
            cur?.patterns.find((p) => p.id === cur.active_pattern_id) ?? cur?.patterns[0];
          const notes = pat?.channel_notes[selectedChannelIdRef.current] ?? [];
          handleCopyNotes(notes);
          return;
        }
        if (e.code === 'KeyV') {
          if (focusedPanelRef.current === 'playlist' && clipboardRef.current?.kind === 'playlist') {
            e.preventDefault();
            handlePastePlaylist();
            return;
          }
          if (clipboardRef.current?.kind === 'notes') {
            e.preventDefault();
            handlePasteNotes();
            return;
          }
        }
      }

      const hotkeyMap: Record<string, PanelId> = {
        F5: 'playlist',
        F6: 'matrix',
        F7: 'pianoroll',
        F8: 'plugins',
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

  const resetLayout = () => {
    setPanels(INITIAL_PANELS);
    setFocusedPanelId('playlist');
    setFocusedPluginId(null);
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

  const handleToggleRecording = () => {
    const next = !isRecordingRef.current;
    if (next) {
      isRecordingRef.current = true;
      recSeenActiveRef.current = false;
      recTailPollsRef.current = 18;
      setIsRecording(true);
      setRecPollActive(true);
      openPanel('playlist');
      void invoke<ProjectSnapshot>('set_recording', {
        recording: true,
        countInBars,
      })
        .then(applyProjectSnapshot)
        .catch((err) => {
          isRecordingRef.current = false;
          setIsRecording(false);
          setRecPollActive(false);
          setStatusError(String(err));
        });
    } else {
      isRecordingRef.current = false;
      recSeenActiveRef.current = false;
      recTailPollsRef.current = 15;
      setIsRecording(false);
      setRecPollActive(true);
      void invoke<ProjectSnapshot>('set_recording', {
        recording: false,
        countInBars: null,
      })
        .then(applyProjectSnapshot)
        .catch(() => {});
    }
  };

  const handleTransportStopped = useCallback(() => {
    if (!isRecordingRef.current) return;
    isRecordingRef.current = false;
    recSeenActiveRef.current = false;
    recTailPollsRef.current = 15;
    setIsRecording(false);
    setRecPollActive(true);
  }, []);

  const handleUpdateStrip = (next: ChannelStripConfig) => {
    recordUndo(`strip_${selectedMixerId}`);
    setStripsByMixer((prev) => ({ ...prev, [selectedMixerId]: next }));
    void invoke('set_channel_strip', { mixerId: selectedMixerId, config: next }).catch(() => {});
  };

  const handleAddWire = (source: ModSourceKind, target: ModTargetKind, amount: number) => {
    recordUndo();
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
    recordUndo(`wire_${id}`);
    const nextWires = modWires.map((w) => (w.id === id ? { ...w, amount, enabled } : w));
    setModWires(nextWires);
    void invoke('set_mod_wires', { wires: nextWires }).catch(() => {});
  };

  const handleRemoveWire = (id: number) => {
    recordUndo();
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
    recordUndo();
    const v = Math.min(1, Math.max(0, initialValue));
    const existingAuto = project.automation_clips ?? [];
    const newClip: AutomationClipInfo = {
      id: nextAutoIdRef.current++,
      name,
      color: '#f59e0b',
      lane: Math.min(7, existingAuto.length + 2),
      start_beat: 0,
      duration_beats: 8,
      offset_beats: 0,
      source_beats: 8,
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
    }).then(applyProjectSnapshot);
  };

  const applyAudioConfig = async (req: AudioConfigRequest) => {
    const status = await runWithLoading('Настройка аудиоустройств...', () =>
      invoke<AudioConfigStatus>('configure_audio', { req })
    );
    setAudioStatus(status);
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
      applyProjectSnapshot(snap);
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
      applyProjectSnapshot(snap);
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
    recordUndo();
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
      applyProjectSnapshot(snap);
    } catch (err) {
      setStatusError(String(err));
    }
  };

  const resetRecUi = () => {
    isRecordingRef.current = false;
    recSeenActiveRef.current = false;
    recTailPollsRef.current = 0;
    setIsRecording(false);
    setRecPollActive(false);
    setCountInBeatsLeft(0);
    setLiveRecClips([]);
  };

  const handleNewProject = () => {
    resetRecUi();
    setChannelSettingsTarget(null);
    setOpenPlugins([]);
    setActiveRackPluginId(null);
    setFocusedPluginId(null);
    setPanels((ps) => ({ ...ps, plugins: { ...ps.plugins, isOpen: false, isMinimized: false } }));
    undoStackRef.current = [];
    redoStackRef.current = [];
    void invoke<ProjectSnapshot>('new_project').then(applyProjectSnapshot);
  };

  const handleOpenProject = async () => {
    resetRecUi();
    setChannelSettingsTarget(null);
    setOpenPlugins([]);
    setActiveRackPluginId(null);
    setFocusedPluginId(null);
    setPanels((ps) => ({ ...ps, plugins: { ...ps.plugins, isOpen: false, isMinimized: false } }));
    setStatusError(null);
    try {
      const snap = await runWithLoading('Открытие проекта и плагинов...', () =>
        invoke<ProjectSnapshot | null>('open_project_file')
      );
      if (snap) {
        undoStackRef.current = [];
        redoStackRef.current = [];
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

  const getPluginOwnerMeta = (instanceId: number): { slotLabel: string; slotColor: string } => {
    const ch = channels.find((c) => c.instrument_id === instanceId);
    if (ch) {
      const mixTag = ch.mixer_track === 0 ? `Ch ${ch.id + 1}` : `Ins ${ch.mixer_track}`;
      return { slotLabel: `${mixTag} Inst`, slotColor: ch.color || '#a855f7' };
    }
    for (const mt of mixerTracks) {
      if (mt.fx_chain.some((fx) => fx.instance_id === instanceId)) {
        const mixTag = mt.id === 0 ? 'Master' : mt.is_send ? mt.name : `Ins ${mt.id}`;
        return { slotLabel: `${mixTag} FX`, slotColor: mt.color || '#22d3ee' };
      }
    }
    return { slotLabel: 'FX', slotColor: '#64748b' };
  };

  const loopRange: LoopRange = {
    enabled: Boolean(project?.loop_enabled),
    startBeat: project?.loop_start ?? 0,
    endBeat: project?.loop_end ?? 4,
  };

  const handleSetLoopRange = (next: LoopRange) => {
    recordUndo('loop_range');
    void invoke<ProjectSnapshot>('set_loop_range', {
      enabled: next.enabled,
      startBeat: next.startBeat,
      endBeat: next.endBeat,
    }).then(applyProjectSnapshot);
  };

  const renderPanelContent = (id: PanelId) => {
    switch (id) {
      case 'playlist':
        return (
          <Playlist
            isFocused={focusedPanelId === 'playlist'}
            typingPianoEnabled={typingPianoEnabled}
            patterns={patterns}
            clips={project?.clips ?? []}
            audioClips={project?.audio_clips ?? []}
            automationClips={project?.automation_clips ?? []}
            playlistLanes={project?.playlist_lanes ?? []}
            onRequestRenameColor={setRenameTarget}
            liveRecClips={liveRecClips}
            countInBeatsLeft={countInBeatsLeft}
            mixerTracks={mixerTracks}
            selectedMixerTrackId={selectedMixerId}
            lastTouched={lastTouched}
            activePatternId={project?.active_pattern_id ?? 0}
            songMode={project?.song_mode ?? true}
            loopRange={loopRange}
            activeDrag={activeDrag}
            externalGhost={externalGhost}
            onSelectPattern={(pid) =>
              void invoke<ProjectSnapshot>('select_pattern', { patternId: pid }).then(
                applyProjectSnapshot
              )
            }
            onDoubleClickPattern={(pid) => {
              void invoke<ProjectSnapshot>('select_pattern', { patternId: pid }).then(
                applyProjectSnapshot
              );
              openPanel('matrix');
            }}
            onOpenAudioClipSettings={(clipId) =>
              setChannelSettingsTarget({ kind: 'audioClip', clipId })
            }
            onUpdateAudioClipGroupMix={(groupId, mixerTrack, volume, pan, enabled) => {
              recordUndo(`aclip_grp_${groupId}`);
              void invoke<ProjectSnapshot>('update_audio_clip_group_mix', {
                groupId,
                mixerTrack,
                volume,
                pan,
                enabled,
              }).then(applyProjectSnapshot);
            }}
            onCreatePattern={(name) => {
              recordUndo();
              void invoke<ProjectSnapshot>('create_pattern', { name }).then(applyProjectSnapshot);
            }}
            onDeletePattern={(pid) => {
              recordUndo();
              void invoke<ProjectSnapshot>('delete_pattern', { patternId: pid }).then(
                applyProjectSnapshot
              );
            }}
            onSplitPattern={(pid) => {
              recordUndo();
              void invoke<ProjectSnapshot>('split_pattern_by_channel', { patternId: pid }).then(
                applyProjectSnapshot
              );
            }}
            onSetPlaylistState={(nextClips, nextAudio, nextAuto) => {
              recordUndo();
              void invoke<ProjectSnapshot>('set_playlist_state', {
                clips: nextClips,
                audioClips: nextAudio,
                automationClips: nextAuto,
              }).then(applyProjectSnapshot);
            }}
            onCopyPlaylist={handleCopyPlaylist}
            onDropAudioFile={(path, lane, startBeat, opts) =>
              void handleAddAudioClipToPlaylist(path, lane, startBeat, opts)
            }
            onSeek={(beat) => void invoke('seek_beats', { beat })}
            onSetLoopRange={handleSetLoopRange}
          />
        );
      case 'matrix':
        return (
          <PatternMatrix
            channels={channels}
            audioClips={project?.audio_clips ?? []}
            mixerTracks={mixerTracks}
            pattern={activePattern}
            selectedChannelId={selectedChannelId}
            activeDrag={activeDrag}
            onRequestRenameColor={setRenameTarget}
            onSelectChannel={(ch) => {
              setSelectedChannelId(ch.id);
              setSelectedMixerId(ch.mixer_track);
            }}
            onOpenChannelPlugin={(instId) =>
              void invoke('open_plugin_gui', { instanceId: instId }).catch((e) =>
                setStatusError(String(e))
              )
            }
            onOpenChannelSettings={(chId) =>
              setChannelSettingsTarget({ kind: 'channel', channelId: chId })
            }
            onOpenAudioClipSettings={(clipId) =>
              setChannelSettingsTarget({ kind: 'audioClip', clipId })
            }
            onUpdateAudioClipGroupMix={(groupId, mixerTrack, volume, pan, enabled) => {
              recordUndo(`aclip_grp_${groupId}`);
              void invoke<ProjectSnapshot>('update_audio_clip_group_mix', {
                groupId,
                mixerTrack,
                volume,
                pan,
                enabled,
              }).then(applyProjectSnapshot);
            }}
            onDeleteAudioClipGroup={(groupId) => {
              recordUndo();
              setChannelSettingsTarget(null);
              void invoke<ProjectSnapshot>('delete_audio_clip_group', { groupId }).then(
                applyProjectSnapshot
              );
            }}
            onOpenPianoRoll={(chId) => {
              setSelectedChannelId(chId);
              openPanel('pianoroll');
            }}
            onUpdateChannelNotes={(patternId, channelId, notes: PianoNote[]) => {
              recordUndo();
              void invoke<ProjectSnapshot>('set_channel_notes', {
                patternId,
                channelId,
                notes,
              }).then(applyProjectSnapshot);
            }}
            onUpdateChannelMix={(ch, patch) => {
              recordUndo(`chmix_${ch.id}`);
              const next = { ...ch, ...patch };
              if (patch.mixer_track !== undefined) setSelectedMixerId(patch.mixer_track);
              void invoke<ProjectSnapshot>('set_channel_mix', {
                channelId: ch.id,
                volume: next.volume,
                pan: next.pan,
                mute: next.mute,
                solo: next.solo,
                mixerTrack: next.mixer_track,
              }).then(applyProjectSnapshot);
            }}
            onDeleteChannel={(chId) => {
              if (
                channelSettingsTarget?.kind === 'channel' &&
                channelSettingsTarget.channelId === chId
              ) {
                setChannelSettingsTarget(null);
              }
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
                .catch((err) => setStatusError(String(err)));
            }}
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
            loopRange={loopRange}
            onSelectChannel={(chId) => {
              setSelectedChannelId(chId);
              const ch = channels.find((c) => c.id === chId);
              if (ch) setSelectedMixerId(ch.mixer_track);
            }}
            onUpdateNotes={(patternId, channelId, notes: PianoNote[]) => {
              recordUndo();
              void invoke<ProjectSnapshot>('set_channel_notes', {
                patternId,
                channelId,
                notes,
              }).then(applyProjectSnapshot);
            }}
            onCopyNotes={handleCopyNotes}
            onSetLoopRange={handleSetLoopRange}
            onSeek={(beat) => void invoke('seek_beats', { beat })}
          />
        );
      case 'plugins':
        return null;
      case 'mixer':
        return (
          <Mixer
            tracks={mixerTracks}
            channels={channels}
            selectedMixerId={selectedMixerId}
            activeDrag={activeDrag}
            onSelectMixer={setSelectedMixerId}
            onRequestRenameColor={setRenameTarget}
            onUpdateMixerTrack={(mt, patch) => {
              recordUndo(`mix_${mt.id}`);
              const next = { ...mt, ...patch };
              void invoke<ProjectSnapshot>('set_mixer_track_mix', {
                mixerId: mt.id,
                volume: next.volume,
                pan: next.pan,
                mute: next.mute,
                solo: next.solo,
              }).then(applyProjectSnapshot);
            }}
            onToggleArm={(mixerId, arm) => {
              recordUndo(`arm_${mixerId}`);
              void invoke<ProjectSnapshot>('set_mixer_arm', { mixerId, arm }).then(
                applyProjectSnapshot
              );
            }}
            onSetMonitor={(mixerId, monitorMode, inputSource) => {
              recordUndo(`mon_${mixerId}`);
              void invoke<ProjectSnapshot>('set_mixer_monitor', {
                mixerId,
                monitorMode,
                inputSource,
              }).then(applyProjectSnapshot);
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
            autoGainMaster={Boolean(project?.auto_gain_master)}
            onAutoBalanceBeat={() => {
              recordUndo();
              void runWithLoading('Авто-баланс микса по биту...', () =>
                invoke<ProjectSnapshot>('auto_balance_beat')
              )
                .then(applyProjectSnapshot)
                .catch((err) => setStatusError(String(err)));
            }}
            onToggleAutoGainMaster={(enabled) => {
              recordUndo();
              void invoke<ProjectSnapshot>('set_auto_gain_master', { enabled }).then(
                applyProjectSnapshot
              );
            }}
            onSetMixerAutoGain={(mixerId, enabled, role) => {
              recordUndo(`ag_${mixerId}`);
              void invoke<ProjectSnapshot>('set_mixer_auto_gain', {
                mixerId,
                enabled,
                role,
              }).then(applyProjectSnapshot);
            }}
            onCommitAutoGain={(gains) => {
              recordUndo();
              void invoke<ProjectSnapshot>('commit_auto_gain_to_faders', { gains }).then(
                applyProjectSnapshot
              );
            }}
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
            onUpdateMixerRoutes={(mixerId, routes: MixerRoute[]) => {
              recordUndo(`routes_${mixerId}`);
              void invoke<ProjectSnapshot>('set_mixer_routes', { mixerId, routes })
                .then(applyProjectSnapshot)
                .catch((err) => setStatusError(String(err)));
            }}
            onOpenFxGui={(instanceId) =>
              void invoke('open_plugin_gui', { instanceId }).catch((err) =>
                setStatusError(String(err))
              )
            }
            onToggleFxBypass={(instanceId, bypass) =>
              void invoke<ProjectSnapshot>('toggle_fx_bypass', { instanceId, bypass }).then(
                applyProjectSnapshot
              )
            }
            onMoveFx={(mixerId, fromIdx, toIdx) =>
              void invoke<ProjectSnapshot>('move_fx', { mixerId, fromIdx, toIdx }).then(
                applyProjectSnapshot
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
              void invoke<ProjectSnapshot>('remove_fx', { instanceId }).then(applyProjectSnapshot)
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
      case 'audio':
        return (
          <AudioStudioPanel
            audioStatus={audioStatus}
            midiStatus={midiStatus}
            mixerTracks={mixerTracks}
            onConfigureAudio={(req) => void applyAudioConfig(req)}
            onSetLiveRouting={(inputMonitorMixer, inputChannelMode, inputGain, mirrorVolume) =>
              void invoke('set_audio_live_routing', {
                inputMonitorMixer,
                inputChannelMode,
                inputGain,
                mirrorVolume,
              })
            }
            onRefreshMidi={() =>
              void invoke<MidiStatus>('get_midi_status').then(setMidiStatus).catch(() => {})
            }
            onSelectMidiPort={(portName) =>
              void invoke<MidiStatus>('select_midi_input', { portName })
                .then(setMidiStatus)
                .catch(() => {})
            }
          />
        );
    }
  };

  const dockedPlugins = openPlugins.filter((p) => p.docked);
  const detachedPlugins = openPlugins.filter((p) => !p.docked);

  return (
    <div className="daw-shell">
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        audioStatus={audioStatus}
        projectBpm={project?.bpm ?? 128}
        onBpmProjectSync={applyProjectSnapshot}
        songMode={project?.song_mode ?? true}
        onToggleSongMode={(sm) =>
          void invoke<ProjectSnapshot>('set_song_mode', { songMode: sm }).then(applyProjectSnapshot)
        }
        patterns={patterns}
        activePatternId={project?.active_pattern_id ?? 0}
        onSelectPattern={(pid) =>
          void invoke<ProjectSnapshot>('select_pattern', { patternId: pid }).then(
            applyProjectSnapshot
          )
        }
        onNewProject={handleNewProject}
        onOpenProject={() => void handleOpenProject()}
        onSaveProject={(saveAs) => void handleSaveProject(saveAs)}
        isRecording={isRecording}
        countInBeatsLeft={countInBeatsLeft}
        metronome={metronome}
        countInBars={countInBars}
        lowLatencyMonitor={lowLatencyMonitor}
        recPostFx={recPostFx}
        onToggleRecording={handleToggleRecording}
        onToggleMetronome={() => setMetronome((v) => !v)}
        onCycleCountIn={() => setCountInBars((v) => (v + 1) % 3)}
        onToggleLowLatency={() => setLowLatencyMonitor((v) => !v)}
        onToggleRecPostFx={() => setRecPostFx((v) => !v)}
        onTransportStopped={handleTransportStopped}
        typingPianoEnabled={typingPianoEnabled}
        typingOctave={typingOctave}
        midiLedHot={midiLedHot}
        selectedChannelName={selectedChannel?.name ?? 'Channel 1'}
        onToggleTypingPiano={() => setTypingPianoEnabled((v) => !v)}
        onChangeTypingOctave={setTypingOctave}
      />

      <div className="window-dock-bar">
        <div className="dock-pills">
          {PANEL_ORDER.map((id) => {
            const p = panels[id];
            const active = p.isOpen && !p.isMinimized;
            const focused = focusedPanelId === id && active && focusedPluginId === null;
            const dockedCount = id === 'plugins' ? dockedPlugins.length : 0;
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
                <span>
                  {p.title.split(' ')[0]}
                  {dockedCount > 0 ? ` (${dockedCount})` : ''}
                </span>
              </button>
            );
          })}

          {detachedPlugins.map((plug) => {
            const isFoc = focusedPluginId === plug.instance_id && !plug.isMinimized;
            const meta = getPluginOwnerMeta(plug.instance_id);
            return (
              <button
                key={plug.instance_id}
                className={`dock-pill ${!plug.isMinimized ? 'active' : ''} ${
                  isFoc ? 'focused' : ''
                } ${plug.isMinimized ? 'minimized' : ''}`}
                onClick={() => {
                  const nz = getHighestZ(panelsRef.current, openPluginsRef.current) + 1;
                  if (!plug.isMinimized && isFoc) {
                    setFocusedPluginId(null);
                    setOpenPlugins((prev) =>
                      prev.map((p) =>
                        p.instance_id === plug.instance_id ? { ...p, isMinimized: true } : p
                      )
                    );
                  } else {
                    setFocusedPanelId(null);
                    setFocusedPluginId(plug.instance_id);
                    setOpenPlugins((prev) =>
                      prev.map((p) =>
                        p.instance_id === plug.instance_id
                          ? { ...p, isMinimized: false, zIndex: nz }
                          : p
                      )
                    );
                  }
                }}
                title={`Показать / свернуть ${meta.slotLabel} · ${plug.name}`}
              >
                <span className="pill-key">{meta.slotLabel}</span>
                <span>{plug.name}</span>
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

        <main className="workspace-canvas" ref={workspaceRef}>
          {PANEL_ORDER.filter((id) => id !== 'plugins').map((id) => (
            <WorkspaceWindow
              key={id}
              config={panels[id]}
              isFocused={focusedPanelId === id && focusedPluginId === null}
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

          <PluginRackWindow
            tabs={dockedPlugins}
            activePluginId={activeRackPluginId}
            onViewportScroll={syncPluginViewports}
            isOpen={panels.plugins.isOpen}
            isMinimized={panels.plugins.isMinimized}
            isMaximized={panels.plugins.isMaximized}
            isFocused={focusedPanelId === 'plugins' && focusedPluginId === null}
            x={panels.plugins.x}
            y={panels.plugins.y}
            w={panels.plugins.w}
            h={panels.plugins.h}
            zIndex={panels.plugins.zIndex}
            uiScale={uiScale}
            getOwnerMeta={getPluginOwnerMeta}
            onFocus={() => focusPanel('plugins')}
            onSelectTab={(instId) => {
              setActiveRackPluginId(instId);
              const t = openPluginsRef.current.find((p) => p.instance_id === instId);
              if (t) {
                const { w, h } = calcPluginWindowSize(t.width, t.height, t.resizable);
                setPanels((ps) => ({
                  ...ps,
                  plugins: {
                    ...ps.plugins,
                    isMaximized: t.resizable ? ps.plugins.isMaximized : false,
                    w,
                    h,
                  },
                }));
              }
            }}
            onResizeEnd={(instId) => snapWindowToPlugin(instId, false)}
            onFitPlugin={(instId) => snapWindowToPlugin(instId, true)}
            onCloseTab={hidePluginTab}
            onDetachTab={(instId) => {
              const nz = getHighestZ(panelsRef.current, openPluginsRef.current) + 1;
              const next = openPluginsRef.current.map((p) =>
                p.instance_id === instId
                  ? { ...p, docked: false, isMinimized: false, zIndex: nz }
                  : p
              );
              const leftDocked = next.filter((p) => p.docked);
              const nextTab = leftDocked[0] ?? null;
              setFocusedPanelId(null);
              setFocusedPluginId(instId);
              setOpenPlugins(next);
              setActiveRackPluginId(nextTab?.instance_id ?? null);
              if (!nextTab) {
                setPanels((ps) => ({
                  ...ps,
                  plugins: { ...ps.plugins, isOpen: false, isMinimized: false },
                }));
              } else {
                const { w, h } = calcPluginWindowSize(
                  nextTab.width,
                  nextTab.height,
                  nextTab.resizable
                );
                setPanels((ps) => ({
                  ...ps,
                  plugins: {
                    ...ps.plugins,
                    isMaximized: nextTab.resizable ? ps.plugins.isMaximized : false,
                    w,
                    h,
                  },
                }));
              }
            }}
            onMinimize={() => minimizePanel('plugins')}
            onClose={() => closePanel('plugins')}
            onToggleMaximize={() => toggleMaximizePanel('plugins')}
            onMove={(nx, ny) => movePanel('plugins', nx, ny)}
            onResize={(nw, nh) => resizePanel('plugins', nw, nh)}
          />

          {detachedPlugins.map((plug) => (
            <DetachedPluginWindow
              key={plug.instance_id}
              plugin={plug}
              isFocused={focusedPluginId === plug.instance_id}
              uiScale={uiScale}
              onViewportScroll={syncPluginViewports}
              ownerMeta={getPluginOwnerMeta(plug.instance_id)}
              onResizeEnd={() => snapWindowToPlugin(plug.instance_id, false)}
              onFitPlugin={() => snapWindowToPlugin(plug.instance_id, true)}
              onFocus={() => {
                const nz = getHighestZ(panelsRef.current, openPluginsRef.current) + 1;
                setFocusedPanelId(null);
                setFocusedPluginId(plug.instance_id);
                setOpenPlugins((prev) =>
                  prev.map((p) =>
                    p.instance_id === plug.instance_id ? { ...p, zIndex: nz } : p
                  )
                );
              }}
              onDockBack={() => {
                const nz = getHighestZ(panelsRef.current, openPluginsRef.current) + 1;
                const { w: cw, h: ch } = calcPluginWindowSize(
                  plug.width,
                  plug.height,
                  plug.resizable
                );
                setFocusedPluginId(null);
                setFocusedPanelId('plugins');
                setActiveRackPluginId(plug.instance_id);
                setPanels((ps) => ({
                  ...ps,
                  plugins: {
                    ...ps.plugins,
                    isOpen: true,
                    isMinimized: false,
                    isMaximized: plug.resizable ? ps.plugins.isMaximized : false,
                    w: cw,
                    h: ch,
                    zIndex: nz,
                  },
                }));
                setOpenPlugins((prev) =>
                  prev.map((p) =>
                    p.instance_id === plug.instance_id
                      ? { ...p, docked: true, w: cw, h: ch }
                      : p
                  )
                );
              }}
              onMinimize={() => {
                if (focusedPluginId === plug.instance_id) {
                  setFocusedPluginId(null);
                }
                setOpenPlugins((prev) =>
                  prev.map((p) =>
                    p.instance_id === plug.instance_id ? { ...p, isMinimized: true } : p
                  )
                );
              }}
              onClose={() => hidePluginTab(plug.instance_id)}
              onMove={(nx, ny) =>
                setOpenPlugins((prev) =>
                  prev.map((p) =>
                    p.instance_id === plug.instance_id ? { ...p, x: nx, y: ny } : p
                  )
                )
              }
              onResize={(nw, nh) =>
                setOpenPlugins((prev) =>
                  prev.map((p) =>
                    p.instance_id === plug.instance_id ? { ...p, w: nw, h: nh } : p
                  )
                )
              }
            />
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

      <ChannelSettingsModal
        target={channelSettingsTarget}
        projectBpm={project?.bpm ?? 128}
        channels={channels}
        audioClips={project?.audio_clips ?? []}
        mixerTracks={mixerTracks}
        uiScale={uiScale}
        onClose={() => setChannelSettingsTarget(null)}
        onQuickAudioClipMix={(groupId, mixerTrack, volume, pan, enabled) => {
          recordUndo(`aclip_grp_${groupId}`);
          void invoke<ProjectSnapshot>('update_audio_clip_group_mix', {
            groupId,
            mixerTrack,
            volume,
            pan,
            enabled,
          }).then(applyProjectSnapshot);
        }}
        onUpdateChannelSampleSettings={(channelId, settings: SampleSettingsDto, mixerTrack) => {
          recordUndo(`ch_ss_${channelId}`);
          void invoke<ProjectSnapshot>('update_channel_sample_settings', {
            channelId,
            settings,
            mixerTrack,
          })
            .then(applyProjectSnapshot)
            .catch((err) => setStatusError(String(err)));
        }}
        onUpdateAudioClipSettings={(
          clipId,
          settings: SampleSettingsDto,
          mixerTrack,
          applyToGroup
        ) => {
          recordUndo(`ac_ss_${clipId}`);
          void invoke<ProjectSnapshot>('update_audio_clip_settings', {
            clipId,
            settings,
            mixerTrack,
            applyToGroup,
          })
            .then(applyProjectSnapshot)
            .catch((err) => setStatusError(String(err)));
        }}
        onMakeAudioClipUnique={(clipId) => {
          recordUndo();
          void invoke<ProjectSnapshot>('make_audio_clip_unique', { clipId })
            .then(applyProjectSnapshot)
            .catch((err) => setStatusError(String(err)));
        }}
        onPickAudioFile={(channelId, clipId) => {
          void runWithLoading('Загрузка аудиофайла...', () =>
            invoke<ProjectSnapshot | null>('pick_audio_file_for_target', {
              channelId,
              clipId,
            })
          )
            .then((snap) => {
              if (snap) {
                recordUndo();
                applyProjectSnapshot(snap);
              }
            })
            .catch((err) => setStatusError(String(err)));
        }}
        onPreviewFile={(path, play) =>
          void invoke('preview_audio_file', { path, play }).catch(() => {})
        }
        onStopPreview={() => void invoke('stop_audio_preview').catch(() => {})}
      />

      <RenameColorPopover
        target={renameTarget}
        onConfirm={handleConfirmRenameColor}
        onClose={() => setRenameTarget(null)}
      />
    </div>
  );
}

export default App;