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

/* === Векторные студийные иконки 1-в-1 со скрина === */
function IconSearch() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" className="br-svg">
      <circle cx="7" cy="7" r="4.8" stroke="currentColor" strokeWidth="1.5" />
      <path d="M10.7 10.7L14 14" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function IconPlusCircle() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" className="br-svg">
      <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.35" />
      <path d="M8 5v6M5 8h6" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  );
}

function IconSamples() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="br-svg">
      <path
        d="M2.5 6.5v3M5 4v8M7.5 2.5v11M10 4.5v7M12.5 6v4"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconGrid() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="br-svg">
      <rect x="2.5" y="2.5" width="4.3" height="4.3" rx="1" stroke="currentColor" strokeWidth="1.35" />
      <rect x="9.2" y="2.5" width="4.3" height="4.3" rx="1" stroke="currentColor" strokeWidth="1.35" />
      <rect x="2.5" y="9.2" width="4.3" height="4.3" rx="1" stroke="currentColor" strokeWidth="1.35" />
      <rect x="9.2" y="9.2" width="4.3" height="4.3" rx="1" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  );
}

function IconKeys() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="br-svg">
      <rect x="2" y="3" width="12" height="10" rx="1.4" stroke="currentColor" strokeWidth="1.35" />
      <path d="M6 3v10M10 3v10" stroke="currentColor" strokeWidth="1.1" />
      <rect x="4.8" y="3" width="2.4" height="5.5" rx="0.5" fill="currentColor" />
      <rect x="8.8" y="3" width="2.4" height="5.5" rx="0.5" fill="currentColor" />
    </svg>
  );
}

function IconEffects() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" className="br-svg">
      <path
        d="M1.5 8h2l1.6-4 2.2 8 2-5.5 1.4 3.5 1.3-2h2.5"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconChevron({ open }: { open: boolean }) {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 12 12"
      fill="none"
      className={`br-chevron ${open ? 'open' : ''}`}
    >
      <path
        d="M4.2 2.5L7.8 6L4.2 9.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconFolder({ open }: { open: boolean }) {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" className="br-folder-svg">
      <path
        d="M2 4.2C2 3.4 2.6 2.8 3.4 2.8H6.2L7.5 4.2H12.6C13.4 4.2 14 4.8 14 5.6V11.8C14 12.6 13.4 13.2 12.6 13.2H3.4C2.6 13.2 2 12.6 2 11.8V4.2Z"
        fill={open ? 'rgba(148, 163, 184, 0.25)' : 'rgba(148, 163, 184, 0.14)'}
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
    </svg>
  );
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
        className={`br-tree-folder ${expanded ? 'open' : ''}`}
        style={{ paddingLeft: 6 + depth * 13 }}
        onClick={() => void toggle()}
      >
        <IconChevron open={expanded} />
        <IconFolder open={expanded} />
        <span className="br-tree-label" title={path}>
          {name}
        </span>
        {onRemoveRoot && (
          <button
            className="br-hover-btn danger"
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
        <div className="br-tree-children">
          {children.length === 0 ? (
            <div className="br-tree-empty" style={{ paddingLeft: 24 + depth * 13 }}>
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
                  className={`br-tree-file ${selectedFile === entry.path ? 'active' : ''}`}
                  style={{ paddingLeft: 16 + depth * 13 }}
                  onClick={() => onSelectFile(entry.path)}
                  onDoubleClick={() => onAddToPlaylist(entry.path)}
                  title="Клик: прослушать · 2×клик или потяни: на Playlist / Pattern Matrix"
                >
                  <span className="br-audio-badge">{entry.ext}</span>
                  <span className="br-tree-label">{entry.name}</span>
                  <button
                    className="br-hover-btn ch"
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
  const [searchResults, setSearchResults] = useState<MediaEntry[] | null>(null);
  const [preview, setPreview] = useState<AudioPreview | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    invoke<string[]>('get_media_folders').then(setMediaFolders);
  }, []);

  useEffect(() => {
    if (browserTab !== 'media') {
      setSearchResults(null);
      return;
    }
    const q = query.trim();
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
  }, [query, mediaFolders, browserTab]);

  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#12151c';
    ctx.fillRect(0, 0, w, h);

    if (!preview || preview.peaks_max.length === 0) {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(6, h / 2);
      ctx.lineTo(w - 6, h / 2);
      ctx.stroke();
      return;
    }

    const mins = preview.peaks_min;
    const maxs = preview.peaks_max;
    const rms = preview.peaks_rms;
    const n = maxs.length;
    const midY = h / 2;
    const halfH = h * 0.44;

    ctx.fillStyle = 'rgba(148, 163, 184, 0.14)';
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

      ctx.fillStyle = '#6290c3';
      ctx.fillRect(px, topY, 1, Math.max(1.2, botY - topY));

      if (rMax > 0.01) {
        const rAmp = Math.pow(Math.min(1, rMax), 0.78) * halfH;
        ctx.fillStyle = 'rgba(155, 198, 242, 0.65)';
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

  const activeCategory =
    browserTab === 'media'
      ? 'samples'
      : filter === 'inst'
        ? 'inst'
        : filter === 'fx'
          ? 'fx'
          : 'all';

  return (
    <aside className="br-panel" style={{ width }}>
      {/* Верхние вкладки 1-в-1 со скрином */}
      <div className="br-top-tabs">
        <div className="br-tab-list">
          <button
            className={`br-tab ${browserTab === 'media' ? 'active' : ''}`}
            onClick={() => setBrowserTab('media')}
          >
            Media
          </button>
          <button
            className={`br-tab ${browserTab === 'plugins' ? 'active' : ''}`}
            onClick={() => setBrowserTab('plugins')}
          >
            Plugins
          </button>
        </div>

        <button className="br-collapse-btn" onClick={onToggleCollapse} title="Свернуть (Alt+B)">
          ◀
        </button>
      </div>

      {/* Поиск + круглая кнопка "+" */}
      <div className="br-search-row">
        <div className="br-search-box">
          <IconSearch />
          <input
            type="text"
            placeholder="Search browser"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button className="br-clear-q" onClick={() => setQuery('')} title="Очистить">
              ✕
            </button>
          )}
        </div>

        {browserTab === 'media' ? (
          <button
            className="br-circle-btn"
            onClick={() => void invoke<string[]>('pick_and_add_media_folder').then(setMediaFolders)}
            title="Добавить папку сэмплов"
          >
            <IconPlusCircle />
          </button>
        ) : (
          <button
            className="br-circle-btn"
            onClick={onScan}
            disabled={scanning}
            title="Сканировать CLAP / VST3 плагины"
          >
            {scanning ? '…' : '↻'}
          </button>
        )}
      </div>

      {/* Секция Categories */}
      <div className="br-section">
        <div className="br-sec-title">Categories</div>
        <div className="br-cat-list">
          <button
            className={`br-cat-item ${activeCategory === 'samples' ? 'active' : ''}`}
            onClick={() => setBrowserTab('media')}
          >
            <IconSamples />
            <span>Samples</span>
          </button>
          <button
            className={`br-cat-item ${activeCategory === 'all' ? 'active' : ''}`}
            onClick={() => {
              setBrowserTab('plugins');
              setFilter('all');
            }}
          >
            <IconGrid />
            <span>All Plugins</span>
          </button>
          <button
            className={`br-cat-item ${activeCategory === 'inst' ? 'active' : ''}`}
            onClick={() => {
              setBrowserTab('plugins');
              setFilter('inst');
            }}
          >
            <IconKeys />
            <span>Instruments</span>
          </button>
          <button
            className={`br-cat-item ${activeCategory === 'fx' ? 'active' : ''}`}
            onClick={() => {
              setBrowserTab('plugins');
              setFilter('fx');
            }}
          >
            <IconEffects />
            <span>Effects</span>
          </button>
        </div>
      </div>

      <div className="br-divider" />

      {/* Нижняя секция: Дерево папок или Список плагинов */}
      {browserTab === 'media' ? (
        <>
          <div className="br-sec-hdr-row">
            <span className="br-sec-title">Folders</span>
            {mediaFolders.length > 0 && (
              <span className="br-count-muted">{mediaFolders.length}</span>
            )}
          </div>

          <div className="br-scroll-list">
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
                    className={`br-tree-file ${selectedFile === entry.path ? 'active' : ''}`}
                    onClick={() => void handleSelectAudioFile(entry.path)}
                    onDoubleClick={() => onAddSampleToPlaylist(entry.path)}
                  >
                    <span className="br-audio-badge">{entry.ext}</span>
                    <span className="br-tree-label">{entry.name}</span>
                    <button
                      className="br-hover-btn ch"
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
                Нажми <b>⊕</b> сверху, чтобы добавить папку сэмплов.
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
        </>
      ) : (
        <>
          <div className="br-plugin-meta-bar">
            <span className="target-mini">
              INST→<b>{selectedChannelName}</b> · FX→<b>{selectedMixerName}</b>
            </span>
            <div className="br-fmt-pills">
              {(['all', 'CLAP', 'VST3'] as const).map((fmt) => (
                <button
                  key={fmt}
                  className={formatFilter === fmt ? 'active' : ''}
                  onClick={() => setFormatFilter(fmt)}
                >
                  {fmt === 'all' ? 'All' : fmt}
                </button>
              ))}
            </div>
          </div>

          <div className="br-scroll-list">
            {filteredPlugins.length === 0 ? (
              <div className="empty-hint">Нажми «↻» для сканирования CLAP и VST3</div>
            ) : (
              filteredPlugins.map((plug) => (
                <div
                  key={`${plug.format}:${plug.path}:${plug.id}`}
                  className="br-plugin-row draggable-item"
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
                  onDoubleClick={() => onLoadPlugin(plug)}
                  title="2×клик или потяни на Pattern Matrix / Mixer"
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
                  <button className="br-plugin-add" onClick={() => onLoadPlugin(plug)}>
                    +
                  </button>
                </div>
              ))
            )}
          </div>
        </>
      )}

      {/* Нижнее окно волны превью 1-в-1 со скрином */}
      <div
        className="br-wave-card"
        onClick={() => {
          if (selectedFile) void handleSelectAudioFile(selectedFile);
        }}
        title={preview ? `${preview.name} (Клик: прослушать ещё раз)` : 'Кликни на файл для прослушки'}
      >
        <div className="br-wave-overlay">
          <span className="br-wave-name">{preview ? preview.name : ''}</span>
          {preview && (
            <div className="br-wave-actions">
              <span className="br-wave-dur">{preview.duration_secs.toFixed(2)}s</span>
              <button
                className="br-stop-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  void invoke('stop_audio_preview');
                }}
                title="Остановить превью"
              >
                ■
              </button>
            </div>
          )}
        </div>
        <canvas ref={waveCanvasRef} width={240} height={60} className="br-wave-canvas" />
      </div>
    </aside>
  );
}