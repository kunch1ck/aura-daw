import type { ReactNode } from 'react';
import { useRef } from 'react';
import type { PanelConfig, PanelId } from '../types/audio';

interface WorkspaceWindowProps {
  config: PanelConfig;
  isFocused: boolean;
  uiScale?: number;
  children: ReactNode;
  onFocus: (id: PanelId) => void;
  onMinimize: (id: PanelId) => void;
  onClose: (id: PanelId) => void;
  onToggleMaximize: (id: PanelId) => void;
  onMove: (id: PanelId, x: number, y: number) => void;
  onResize: (id: PanelId, w: number, h: number) => void;
}

export function WorkspaceWindow({
  config,
  isFocused,
  uiScale = 1,
  children,
  onFocus,
  onMinimize,
  onClose,
  onToggleMaximize,
  onMove,
  onResize,
}: WorkspaceWindowProps) {
  const dragStartRef = useRef<{ mx: number; my: number; x: number; y: number } | null>(null);
  const resizeStartRef = useRef<{ mx: number; my: number; w: number; h: number } | null>(null);

  if (!config.isOpen || config.isMinimized) {
    return null;
  }

  const startDrag = (e: React.MouseEvent) => {
    if (config.isMaximized) return;
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    onFocus(config.id);

    dragStartRef.current = {
      mx: e.clientX,
      my: e.clientY,
      x: config.x,
      y: config.y,
    };

    const onMouseMove = (ev: MouseEvent) => {
      if (!dragStartRef.current) return;
      const dx = (ev.clientX - dragStartRef.current.mx) / uiScale;
      const dy = (ev.clientY - dragStartRef.current.my) / uiScale;
      onMove(
        config.id,
        Math.max(0, dragStartRef.current.x + dx),
        Math.max(0, dragStartRef.current.y + dy)
      );
    };

    const onMouseUp = () => {
      dragStartRef.current = null;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const startResize = (e: React.MouseEvent) => {
    if (config.isMaximized) return;
    e.preventDefault();
    e.stopPropagation();
    onFocus(config.id);

    resizeStartRef.current = {
      mx: e.clientX,
      my: e.clientY,
      w: config.w,
      h: config.h,
    };

    const onMouseMove = (ev: MouseEvent) => {
      if (!resizeStartRef.current) return;
      const dw = (ev.clientX - resizeStartRef.current.mx) / uiScale;
      const dh = (ev.clientY - resizeStartRef.current.my) / uiScale;
      onResize(
        config.id,
        Math.max(300, resizeStartRef.current.w + dw),
        Math.max(150, resizeStartRef.current.h + dh)
      );
    };

    const onMouseUp = () => {
      resizeStartRef.current = null;
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
    };

    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
  };

  const style: React.CSSProperties = config.isMaximized
    ? {
        position: 'absolute',
        inset: 6,
        zIndex: config.zIndex,
      }
    : {
        position: 'absolute',
        left: config.x,
        top: config.y,
        width: config.w,
        height: config.h,
        zIndex: config.zIndex,
      };

  return (
    <section
      data-ws-window={config.id}
      data-ws-z={config.zIndex}
      className={`ws-window floating ${isFocused ? 'focused' : ''} ${
        config.isMaximized ? 'maximized' : ''
      }`}
      style={style}
      onMouseDownCapture={() => onFocus(config.id)}
    >

      <div
        className="ws-titlebar"
        onMouseDown={startDrag}
        onDoubleClick={() => onToggleMaximize(config.id)}
        title="Перетащить окно · 2×клик: на весь экран"
      >
        <div className="ws-title-left">
          <span className="ws-hotkey">{config.hotkey}</span>
          <span className="ws-title">{config.title}</span>
        </div>

        <div className="ws-controls">
          <button className="ws-btn" onClick={() => onMinimize(config.id)} title="Свернуть">
            —
          </button>
          <button
            className={`ws-btn ${config.isMaximized ? 'active' : ''}`}
            onClick={() => onToggleMaximize(config.id)}
            title="Развернуть на всю рабочую область"
          >
            □
          </button>
          <button
            className="ws-btn close"
            onClick={() => onClose(config.id)}
            title={`Закрыть (${config.hotkey})`}
          >
            ✕
          </button>
        </div>
      </div>

      <div className="ws-body">{children}</div>

      {!config.isMaximized && (
        <div
          className="ws-resize-corner"
          onMouseDown={startResize}
          title="Потяни, чтобы изменить размер"
        />
      )}
    </section>
  );
}