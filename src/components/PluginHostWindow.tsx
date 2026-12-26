import { useEffect, useRef } from 'react';
import type { OpenPluginTab } from '../types/audio';

interface PluginRackWindowProps {
  tabs: OpenPluginTab[];
  activePluginId: number | null;
  isOpen: boolean;
  isMinimized: boolean;
  isMaximized: boolean;
  isFocused: boolean;
  x: number;
  y: number;
  w: number;
  h: number;
  zIndex: number;
  uiScale: number;
  getOwnerMeta: (instanceId: number) => { slotLabel: string; slotColor: string };
  onFocus: () => void;
  onSelectTab: (instanceId: number) => void;
  onResizeEnd: (instanceId: number) => void;
  onFitPlugin: (instanceId: number) => void;
  onViewportScroll: () => void;
  onCloseTab: (instanceId: number) => void;
  onDetachTab: (instanceId: number) => void;
  onMinimize: () => void;
  onClose: () => void;
  onToggleMaximize: () => void;
  onMove: (x: number, y: number) => void;
  onResize: (w: number, h: number) => void;
}

export function PluginRackWindow({
  tabs,
  activePluginId,
  isOpen,
  isMinimized,
  isMaximized,
  isFocused,
  x,
  y,
  w,
  h,
  zIndex,
  uiScale,
  getOwnerMeta,
  onFocus,
  onSelectTab,
  onResizeEnd,
  onFitPlugin,
  onViewportScroll,
  onCloseTab,
  onDetachTab,
  onMinimize,
  onClose,
  onToggleMaximize,
  onMove,
  onResize,
}: PluginRackWindowProps) {
  const dragStartRef = useRef<{ mx: number; my: number; x: number; y: number } | null>(null);
  const resizeStartRef = useRef<{ mx: number; my: number; w: number; h: number } | null>(null);
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);

useEffect(() => {
    const el = tabsScrollRef.current;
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
      el.scrollLeft += diff * 0.24;
      rafId = requestAnimationFrame(step);
    };

    const onWheel = (e: WheelEvent) => {
      const maxScroll = el.scrollWidth - el.clientWidth;
      if (maxScroll <= 0) return;
      e.preventDefault();
      e.stopPropagation();
      const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (rafId === null) target = el.scrollLeft;
      target = Math.max(0, Math.min(maxScroll, target + delta * 0.9));
      if (rafId === null) rafId = requestAnimationFrame(step);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      el.removeEventListener('wheel', onWheel);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [tabs.length, isOpen, isMinimized]);

  if (!isOpen || isMinimized || tabs.length === 0) {
    return null;
  }

  const activeTab = tabs.find((t) => t.instance_id === activePluginId) ?? tabs[0];
  const dpr = window.devicePixelRatio || 1;
  const nativeCssW = Math.round(activeTab.width / (dpr * (uiScale || 1)));
  const nativeCssH = Math.round(activeTab.height / (dpr * (uiScale || 1)));

  const startDrag = (e: React.MouseEvent) => {
    if (isMaximized) return;
    if ((e.target as HTMLElement).closest('button, .phw-tab')) return;
    e.preventDefault();
    onFocus();

    dragStartRef.current = { mx: e.clientX, my: e.clientY, x, y };
    const onMoveWin = (ev: MouseEvent) => {
      if (!dragStartRef.current) return;
      onMove(
        Math.max(0, dragStartRef.current.x + (ev.clientX - dragStartRef.current.mx) / uiScale),
        Math.max(0, dragStartRef.current.y + (ev.clientY - dragStartRef.current.my) / uiScale)
      );
    };
    const onUp = () => {
      dragStartRef.current = null;
      window.removeEventListener('mousemove', onMoveWin);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMoveWin);
    window.addEventListener('mouseup', onUp);
  };

  const startResize = (e: React.MouseEvent) => {
    if (isMaximized || !activeTab.resizable) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus();

    resizeStartRef.current = { mx: e.clientX, my: e.clientY, w, h };
    const onMoveWin = (ev: MouseEvent) => {
      if (!resizeStartRef.current) return;
      onResize(
        Math.max(320, resizeStartRef.current.w + (ev.clientX - resizeStartRef.current.mx) / uiScale),
        Math.max(220, resizeStartRef.current.h + (ev.clientY - resizeStartRef.current.my) / uiScale)
      );
    };
    const onUp = () => {
      resizeStartRef.current = null;
      window.removeEventListener('mousemove', onMoveWin);
      window.removeEventListener('mouseup', onUp);
      onResizeEnd(activeTab.instance_id);
    };
    window.addEventListener('mousemove', onMoveWin);
    window.addEventListener('mouseup', onUp);
  };

  const style: React.CSSProperties = isMaximized
    ? { position: 'absolute', inset: 6, zIndex }
    : { position: 'absolute', left: x, top: y, width: w, height: h, zIndex };

  return (
    <section
      data-ws-window="plugins"
      data-ws-z={zIndex}
      className={`ws-window floating phw-window ${isFocused ? 'focused' : ''} ${
        isMaximized ? 'maximized' : ''
      }`}
      style={style}
      onMouseDownCapture={onFocus}
    >
      <div
        className="ws-titlebar phw-titlebar"
        onMouseDown={startDrag}
        onDoubleClick={() => {
          if (activeTab.resizable) onToggleMaximize();
        }}
        title="Окно плагинов · Колёсико мыши на вкладках: прокрутка"
      >
        <div className="phw-tabs-bar">
          <span className="ws-hotkey">F8</span>
          <div className="phw-tabs-scroll" ref={tabsScrollRef}>
            {tabs.map((tab) => {
              const isAct = tab.instance_id === activeTab.instance_id;
              const meta = getOwnerMeta(tab.instance_id);
              return (
                <div
                  key={tab.instance_id}
                  className={`phw-tab ${isAct ? 'active' : ''}`}
                  onClick={() => {
                    onFocus();
                    onSelectTab(tab.instance_id);
                  }}
                  title={`${meta.slotLabel} · ${tab.name}`}
                >
                  <span
                    className="phw-slot-pill"
                    style={{ borderColor: meta.slotColor, color: meta.slotColor }}
                  >
                    {meta.slotLabel}
                  </span>
                  <span className="phw-tab-name">{tab.name}</span>
                  <button
                    className="phw-tab-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDetachTab(tab.instance_id);
                    }}
                    title="Открепить плагин в отдельное внутреннее окно"
                  >
                    ⧉
                  </button>
                  <button
                    className="phw-tab-btn close"
                    onClick={(e) => {
                      e.stopPropagation();
                      onCloseTab(tab.instance_id);
                    }}
                    title="Скрыть вкладку плагина"
                  >
                    ✕
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        <div className="ws-controls">
          <button
            className="ws-btn"
            onClick={() => onFitPlugin(activeTab.instance_id)}
            title="Подогнать размер окна 1:1 под плагин"
          >
            ⊡
          </button>
          <button className="ws-btn" onClick={onMinimize} title="Свернуть">
            —
          </button>
          {activeTab.resizable && (
            <button
              className={`ws-btn ${isMaximized ? 'active' : ''}`}
              onClick={onToggleMaximize}
              title="На весь экран"
            >
              □
            </button>
          )}
          <button className="ws-btn close" onClick={onClose} title="Скрыть (F8)">
            ✕
          </button>
        </div>
      </div>

      <div
        className={`phw-viewport ${!activeTab.resizable ? 'scrollable' : ''}`}
        onScroll={onViewportScroll}
        onClick={onFocus}
      >
        <div
          className="phw-viewport-inner"
          data-plugin-viewport={activeTab.instance_id}
          data-plugin-z={zIndex}
          style={
            activeTab.resizable
              ? { width: '100%', height: '100%' }
              : { width: nativeCssW, height: nativeCssH, minWidth: '100%', minHeight: '100%' }
          }
        >
          <div className="phw-placeholder">
            <span>
              {activeTab.is_instrument ? '🎹' : '🎛'} {activeTab.name}
            </span>
            <small>Кликни сюда, чтобы поднять плагин поверх остальных окон</small>
          </div>
        </div>
      </div>

      {!isMaximized && activeTab.resizable && (
        <div
          className="ws-resize-corner"
          onMouseDown={startResize}
          title="Потяни, чтобы изменить размер"
        />
      )}
    </section>
  );
}

interface DetachedPluginWindowProps {
  plugin: OpenPluginTab;
  isFocused: boolean;
  uiScale: number;
  ownerMeta: { slotLabel: string; slotColor: string };
  onFocus: () => void;
  onResizeEnd: () => void;
  onFitPlugin: () => void;
  onViewportScroll: () => void;
  onDockBack: () => void;
  onMinimize: () => void;
  onClose: () => void;
  onMove: (x: number, y: number) => void;
  onResize: (w: number, h: number) => void;
}

export function DetachedPluginWindow({
  plugin,
  isFocused,
  uiScale,
  ownerMeta,
  onFocus,
  onResizeEnd,
  onFitPlugin,
  onViewportScroll,
  onDockBack,
  onMinimize,
  onClose,
  onMove,
  onResize,
}: DetachedPluginWindowProps) {
  const dragStartRef = useRef<{ mx: number; my: number; x: number; y: number } | null>(null);
  const resizeStartRef = useRef<{ mx: number; my: number; w: number; h: number } | null>(null);

  if (plugin.isMinimized) {
    return null;
  }

  const dpr = window.devicePixelRatio || 1;
  const nativeCssW = Math.round(plugin.width / (dpr * (uiScale || 1)));
  const nativeCssH = Math.round(plugin.height / (dpr * (uiScale || 1)));

  const startDrag = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    onFocus();

    dragStartRef.current = { mx: e.clientX, my: e.clientY, x: plugin.x, y: plugin.y };
    const onMoveWin = (ev: MouseEvent) => {
      if (!dragStartRef.current) return;
      onMove(
        Math.max(0, dragStartRef.current.x + (ev.clientX - dragStartRef.current.mx) / uiScale),
        Math.max(0, dragStartRef.current.y + (ev.clientY - dragStartRef.current.my) / uiScale)
      );
    };
    const onUp = () => {
      dragStartRef.current = null;
      window.removeEventListener('mousemove', onMoveWin);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMoveWin);
    window.addEventListener('mouseup', onUp);
  };

  const startResize = (e: React.MouseEvent) => {
    if (!plugin.resizable) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus();

    resizeStartRef.current = { mx: e.clientX, my: e.clientY, w: plugin.w, h: plugin.h };
    const onMoveWin = (ev: MouseEvent) => {
      if (!resizeStartRef.current) return;
      onResize(
        Math.max(260, resizeStartRef.current.w + (ev.clientX - resizeStartRef.current.mx) / uiScale),
        Math.max(180, resizeStartRef.current.h + (ev.clientY - resizeStartRef.current.my) / uiScale)
      );
    };
    const onUp = () => {
      resizeStartRef.current = null;
      window.removeEventListener('mousemove', onMoveWin);
      window.removeEventListener('mouseup', onUp);
      onResizeEnd();
    };
    window.addEventListener('mousemove', onMoveWin);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <section
      data-ws-window={`plugin-${plugin.instance_id}`}
      data-ws-z={plugin.zIndex}
      className={`ws-window floating phw-window ${isFocused ? 'focused' : ''}`}
      style={{
        position: 'absolute',
        left: plugin.x,
        top: plugin.y,
        width: plugin.w,
        height: plugin.h,
        zIndex: plugin.zIndex,
      }}
      onMouseDownCapture={onFocus}
    >
      <div className="ws-titlebar" onMouseDown={startDrag}>
        <div className="ws-title-left">
          <span
            className="phw-slot-pill"
            style={{ borderColor: ownerMeta.slotColor, color: ownerMeta.slotColor }}
          >
            {ownerMeta.slotLabel}
          </span>
          <span className="ws-title">{plugin.name}</span>
        </div>

        <div className="ws-controls">
          <button className="ws-btn" onClick={onFitPlugin} title="Размер 1:1">
            ⊡
          </button>
          <button
            className="ws-btn"
            onClick={onDockBack}
            title="Вернуть плагин обратно во вкладки (F8)"
          >
            ⇥
          </button>
          <button className="ws-btn" onClick={onMinimize} title="Свернуть">
            —
          </button>
          <button className="ws-btn close" onClick={onClose} title="Скрыть">
            ✕
          </button>
        </div>
      </div>

      <div
        className={`phw-viewport ${!plugin.resizable ? 'scrollable' : ''}`}
        onScroll={onViewportScroll}
        onClick={onFocus}
      >
        <div
          className="phw-viewport-inner"
          data-plugin-viewport={plugin.instance_id}
          data-plugin-z={plugin.zIndex}
          style={
            plugin.resizable
              ? { width: '100%', height: '100%' }
              : { width: nativeCssW, height: nativeCssH, minWidth: '100%', minHeight: '100%' }
          }
        >
          <div className="phw-placeholder">
            <span>
              {plugin.is_instrument ? '🎹' : '🎛'} {plugin.name}
            </span>
            <small>Кликни сюда, чтобы поднять плагин поверх остальных окон</small>
          </div>
        </div>
      </div>

      {plugin.resizable && (
        <div
          className="ws-resize-corner"
          onMouseDown={startResize}
          title="Потяни, чтобы изменить размер"
        />
      )}
    </section>
  );
}