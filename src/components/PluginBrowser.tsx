import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { AudioPreview, DiscoveredPlugin, DragPayload, MediaEntry } from '../types/audio';

interface PluginBrowserProps {
  plugins: DiscoveredPlugin[];
  scanning: boolean;
  collapsed: boolean;
  width: number;
  selectedChannelName: string;
  selectedMixerName: string;
  onToggleCollapse: () => void;
  onScan: () => void;
  onLoadPlugin: (plugin: DiscoveredPlugin) => void;
  onLoadSampleToChannel: (path: string) => void;
  onAddSampleToPlaylist: (path: string) => void;
  onStartDrag: (payload: DragPayload, x: number, y: number) => void;
}

function beginPointerDrag(
  e: React.MouseEvent,
  payload: DragPayload,
  onStartDrag: (payload: DragPayload, x: number, y: number) => void
) {
  if (e.button !== 0) return;
  if ((e.target as HTMLElement).closest('button')) return;

  const sx = e.clientX;
  const sy = e.clientY;
  let started = false;

  const onMove = (ev: MouseEvent) => {
    if (!started && Math.hypot(ev.clientX - sx, ev.clientY - sy) >= 6) {
      started = true;
      onStartDrag(payload, ev.clientX, ev.clientY);
      cleanup();
    }
  };

  const cleanup = () => {
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', cleanup);
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', cleanup);
}

function FolderNode({
  name,
  path,
  depth,
  selectedFile,
  onSelectFile,
  onLoadToChannel,
  onAddToPlaylist,
  onStartDrag,
  onRemoveRoot,
}: {
  name: string;
  path: string;
  depth: number;
  selectedFile: string | null;
  onSelectFile: (path: string) => void;
  onLoadToChannel: (path: string) => void;
  onAddToPlaylist: (path: string) => void;
  onStartDrag: (payload: DragPayload, x: number, y: number) => void;
  onRemoveRoot?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [children, setChildren] = useState<MediaEntry[] | null>(null);

  const toggle = async () => {
    const next = !expanded;
    setExpanded(next);
    if (next && children === null) {
      const list = await invoke<MediaEntry[]>('list_dir_entries', { path });
      setChildren(list);
    }
  };

  return (
    <div className="tree-node">
      <div
        className="tree-folder-row"
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={() => void toggle()}
      >
        <span className="tree-arrow">{expanded ? '▾' : '▸'}</span>
        <span className="tree-folder-icon">📁</span>
        <span className="tree-label" title={path}>{name}</span>
        {onRemoveRoot && (
          <button
            className="tree-remove-btn"
            onClick={(e) => {
              e.stopPropagation();
              onRemoveRoot();
            }}
            title="Убрать папку из списка"
          >
            ✕
          </button>
        )}
      </div>

      {expanded && children && (
        <div className="tree-children">
          {children.length === 0 ? (
            <div className="tree-empty" style={{ paddingLeft: 22 + depth * 12 }}>
              Пусто
            </div>
          ) : (
            children.map((entry) =>
              entry.is_dir ? (
                <FolderNode
                  key={entry.path}
                  name={entry.name}
                  path={entry.path}
                  depth={depth + 1}
                  selectedFile={selectedFile}
                  onSelectFile={onSelectFile}
                  onLoadToChannel={onLoadToChannel}
                  onAddToPlaylist={onAddToPlaylist}
                  onStartDrag={onStartDrag}
                />
              ) : (
                <div
                  key={entry.path}
                  onMouseDown={(e) =>
                    beginPointerDrag(
                      e,
                      { kind: 'audio', path: entry.path, label: entry.name },
                      onStartDrag
                    )
                  }
                  className={`tree-file-row ${selectedFile === entry.path ? 'active' : ''}`}
                  style={{ paddingLeft: 18 + depth * 12 }}
                  onClick={() => onSelectFile(entry.path)}
                  onDoubleClick={() => onAddToPlaylist(entry.path)}
                  title="Клик: прослушать · Потяни на Playlist или Pattern Matrix"
                >
                  <span className="audio-ext">{entry.ext}</span>
                  <span className="tree-label">{entry.name}</span>
                  <button
                    className="mini-file-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onLoadToChannel(entry.path);
                    }}
                    title="Загрузить в Pattern Matrix как сэмплер"
                  >
                    +Ch
                  </button>
                </div>
              )
            )
          )}
        </div>
      )}
    </div>
  );
}

export function PluginBrowser({
  plugins,
  scanning,
  collapsed,
  width,
  selectedChannelName,
  selectedMixerName,
  onToggleCollapse,
  onScan,
  onLoadPlugin,
  onLoadSampleToChannel,
  onAddSampleToPlaylist,
  onStartDrag,
}: PluginBrowserProps) {
  const [browserTab, setBrowserTab] = useState<'media' | 'plugins'>('media');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'inst' | 'fx'>('all');
  const [formatFilter, setFormatFilter] = useState<'all' | 'CLAP' | 'VST3'>('all');

  const [mediaFolders, setMediaFolders] = useState<string[]>([]);
  const [mediaQuery, setMediaQuery] = useState('');
  const [searchResults, setSearchResults] = useState<MediaEntry[] | null>(null);
  const [preview, setPreview] = useState<AudioPreview | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    invoke<string[]>('get_media_folders').then(setMediaFolders);
  }, []);

  useEffect(() => {
    const q = mediaQuery.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    const timer = setTimeout(() => {
      invoke<MediaEntry[]>('search_media_files', { folders: mediaFolders, query: q }).then(
        setSearchResults
      );
    }, 180);
    return () => clearTimeout(timer);
  }, [mediaQuery, mediaFolders]);

  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#0c1018';
    ctx.fillRect(0, 0, w, h);

    if (!preview || preview.peaks_max.length === 0) {
      ctx.strokeStyle = 'rgba(255,255,255,0.08)';
      ctx.beginPath();
      ctx.moveTo(0, h / 2);
      ctx.lineTo(w, h / 2);
      ctx.stroke();
      return;
    }

    const mins = preview.peaks_min;
    const maxs = preview.peaks_max;
    const rms = preview.peaks_rms;
    const n = maxs.length;
    const midY = h / 2;
    const halfH = h * 0.45;

    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fillRect(0, midY, w, 1);

    for (let px = 0; px < w; px++) {
      const i0 = Math.min(n - 1, Math.floor((px / w) * n));
      const i1 = Math.min(n - 1, Math.floor(((px + 1) / w) * n));
      let hi = 0;
      let lo = 0;
      let rMax = 0;
      for (let i = i0; i <= i1; i++) {
        if (maxs[i] > hi) hi = maxs[i];
        if (mins[i] < lo) lo = mins[i];
        if (i < rms.length && rms[i] > rMax) rMax = rms[i];
      }

      const topY = midY - Math.pow(Math.min(1, hi), 0.78) * halfH;
      const botY = midY + Math.pow(Math.min(1, -lo), 0.78) * halfH;

      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(px, topY, 1, Math.max(1.5, botY - topY));

      if (rMax > 0.01) {
        const rAmp = Math.pow(Math.min(1, rMax), 0.78) * halfH;
        ctx.fillStyle = 'rgba(224, 242, 254, 0.6)';
        ctx.fillRect(px, midY - rAmp, 1, Math.max(1, rAmp * 2));
      }
    }
  }, [preview, browserTab, collapsed]);

  if (collapsed) {
    return (
      <aside className="browser-collapsed">
        <button className="browser-expand-btn" onClick={onToggleCollapse} title="Alt+B">
          ▶
        </button>
        <span className="browser-vertical-label">BROWSER</span>
      </aside>
    );
  }

  const handleSelectAudioFile = async (path: string) => {
    setSelectedFile(path);
    try {
      const res = await invoke<AudioPreview>('preview_audio_file', { path, play: true });
      setPreview(res);
    } catch {
      // ignore
    }
  };

  const filteredPlugins = plugins.filter((p) => {
    const matchesText =
      p.name.toLowerCase().includes(query.toLowerCase()) ||
      p.vendor.toLowerCase().includes(query.toLowerCase());
    if (!matchesText) return false;
    if (formatFilter !== 'all' && p.format !== formatFilter) return false;
    if (filter === 'inst') return p.is_instrument;
    if (filter === 'fx') return !p.is_instrument;
    return true;
  });

  return (
    <aside className="browser-panel" style={{ width }}>
      <div className="browser-header">
        <div className="browser-mode-tabs">
          <button
            className={browserTab === 'media' ? 'active' : ''}
            onClick={() => setBrowserTab('media')}
          >
            Media
          </button>
          <button
            className={browserTab === 'plugins' ? 'active' : ''}
            onClick={() => setBrowserTab('plugins')}
          >
            Plugins
          </button>
        </div>

        <button className="collapse-btn" onClick={onToggleCollapse} title="Свернуть (Alt+B)">
          ◀
        </button>
      </div>

      {browserTab === 'media' ? (
        <>
          <div className="media-actions-row">
            <button
              className="scan-btn"
              onClick={() => void invoke<string[]>('pick_and_add_media_folder').then(setMediaFolders)}
            >
              + Папка сэмплов
            </button>
            <button
              className="mini-action-btn"
              onClick={() => void invoke('stop_audio_preview')}
            >
              ■ Stop
            </button>
          </div>

          <input
            type="text"
            className="browser-search"
            placeholder="Поиск WAV / MP3 / OGG / FLAC..."
            value={mediaQuery}
            onChange={(e) => setMediaQuery(e.target.value)}
          />

          <div className="plugin-list">
            {searchResults ? (
              searchResults.length === 0 ? (
                <div className="empty-hint">Ничего не найдено</div>
              ) : (
                searchResults.map((entry) => (
                  <div
                    key={entry.path}
                    onMouseDown={(e) =>
                      beginPointerDrag(
                        e,
                        { kind: 'audio', path: entry.path, label: entry.name },
                        onStartDrag
                      )
                    }
                    className={`tree-file-row ${selectedFile === entry.path ? 'active' : ''}`}
                    onClick={() => void handleSelectAudioFile(entry.path)}
                    onDoubleClick={() => onAddSampleToPlaylist(entry.path)}
                  >
                    <span className="audio-ext">{entry.ext}</span>
                    <span className="tree-label">{entry.name}</span>
                    <button
                      className="mini-file-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onLoadSampleToChannel(entry.path);
                      }}
                    >
                      +Ch
                    </button>
                  </div>
                ))
              )
            ) : mediaFolders.length === 0 ? (
              <div className="empty-hint">
                Нажми <b>«+ Папка сэмплов»</b>, чтобы подключить библиотеку звуков.
              </div>
            ) : (
              mediaFolders.map((folder) => {
                const shortName = folder.split(/[/\\]/).filter(Boolean).pop() || folder;
                return (
                  <FolderNode
                    key={folder}
                    name={shortName}
                    path={folder}
                    depth={0}
                    selectedFile={selectedFile}
                    onSelectFile={(p) => void handleSelectAudioFile(p)}
                    onLoadToChannel={onLoadSampleToChannel}
                    onAddToPlaylist={onAddSampleToPlaylist}
                    onStartDrag={onStartDrag}
                    onRemoveRoot={() =>
                      void invoke<string[]>('remove_media_folder', { path: folder }).then(
                        setMediaFolders
                      )
                    }
                  />
                );
              })
            )}
          </div>

          <div className="wave-preview-box">
            <div className="wave-preview-meta">
              <span className="wave-preview-name">
                {preview ? preview.name : 'Кликни файл для прослушки'}
              </span>
              {preview && (
                <span className="wave-preview-dur">{preview.duration_secs.toFixed(2)}s</span>
              )}
            </div>
            <canvas ref={waveCanvasRef} width={220} height={46} className="wave-preview-canvas" />
          </div>
        </>
      ) : (
        <>
          <div className="media-actions-row">
            <span className="target-mini">
              INST→<b>{selectedChannelName}</b> · FX→<b>{selectedMixerName}</b>
            </span>
            <button className="scan-btn" onClick={onScan} disabled={scanning}>
              {scanning ? '...' : '↻ Scan'}
            </button>
          </div>

          <input
            type="text"
            className="browser-search"
            placeholder="Поиск CLAP / VST3..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />

          <div className="filter-pills">
            <button className={formatFilter === 'all' ? 'active' : ''} onClick={() => setFormatFilter('all')}>
              All Formats
            </button>
            <button className={formatFilter === 'CLAP' ? 'active' : ''} onClick={() => setFormatFilter('CLAP')}>
              CLAP
            </button>
            <button className={formatFilter === 'VST3' ? 'active' : ''} onClick={() => setFormatFilter('VST3')}>
              VST3
            </button>
          </div>

          <div className="filter-pills">
            <button className={filter === 'all' ? 'active' : ''} onClick={() => setFilter('all')}>
              All ({plugins.length})
            </button>
            <button className={filter === 'inst' ? 'active' : ''} onClick={() => setFilter('inst')}>
              Synths
            </button>
            <button className={filter === 'fx' ? 'active' : ''} onClick={() => setFilter('fx')}>
              Effects
            </button>
          </div>

          <div className="plugin-list">
            {filteredPlugins.length === 0 ? (
              <div className="empty-hint">Нажми "Scan" для поиска CLAP и VST3 плагинов</div>
            ) : (
              filteredPlugins.map((plug) => (
                <div
                  key={`${plug.format}:${plug.path}:${plug.id}`}
                  className="plugin-item draggable-item"
                  onMouseDown={(e) =>
                    beginPointerDrag(
                      e,
                      {
                        kind: 'plugin',
                        format: plug.format,
                        path: plug.path,
                        pluginId: plug.id,
                        name: plug.name,
                        isInstrument: plug.is_instrument,
                      },
                      onStartDrag
                    )
                  }
                  title={
                    plug.is_instrument
                      ? 'Потяни в Pattern Matrix или нажми +'
                      : 'Потяни на любой канал Микшера (Insert/Master) или нажми +'
                  }
                >
                  <div className="plugin-meta">
                    <div className="plugin-name">{plug.name}</div>
                    <div className="plugin-vendor">
                      <span className={`tag fmt-${plug.format.toLowerCase()}`}>
                        {plug.format}
                      </span>
                      <span className={`tag ${plug.is_instrument ? 'inst' : 'fx'}`}>
                        {plug.is_instrument ? 'INST' : 'FX'}
                      </span>
                      {plug.vendor || plug.format}
                    </div>
                  </div>
                  <button className="add-btn" onClick={() => onLoadPlugin(plug)}>
                    +
                  </button>
                </div>
              ))
            )}
          </div>
        </>
      )}
    </aside>
  );
}