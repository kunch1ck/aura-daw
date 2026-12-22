import { useEffect, useRef, useState } from 'react';
import type { RenameColorTarget } from '../types/audio';

interface RenameColorPopoverProps {
  target: RenameColorTarget | null;
  onConfirm: (target: RenameColorTarget, name: string, color: string) => void;
  onClose: () => void;
}

const STUDIO_COLORS = [
  '#22d3ee',
  '#38bdf8',
  '#6366f1',
  '#a855f7',
  '#ec4899',
  '#f43f5e',
  '#ef4444',
  '#f97316',
  '#f59e0b',
  '#eab308',
  '#84cc16',
  '#10b981',
  '#14b8a6',
  '#94a3b8',
];

export function RenameColorPopover({ target, onConfirm, onClose }: RenameColorPopoverProps) {
  const [name, setName] = useState('');
  const [color, setColor] = useState('#22d3ee');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!target) return;
    setName(target.name);
    setColor(target.color);
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(id);
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [target, onClose]);

  if (!target) return null;

  const title =
    target.kind === 'mixer'
      ? 'Канал микшера'
      : target.kind === 'channel'
        ? 'Канал Pattern Matrix'
        : target.kind === 'pattern'
          ? 'Паттерн'
          : `Дорожка Playlist #${target.lane + 1}`;

  const left = Math.max(8, Math.min(window.innerWidth - 260, target.x));
  const top = Math.max(8, Math.min(window.innerHeight - 210, target.y));

  const submit = () => {
    onConfirm(target, name, color);
    onClose();
  };

  return (
    <div className="rcp-backdrop" onMouseDown={onClose} onContextMenu={(e) => e.preventDefault()}>
      <div
        className="rcp-popover"
        style={{ left, top }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="rcp-hdr">
          <span>{title}</span>
          <button className="rcp-close" onClick={onClose} title="Закрыть (Esc)">
            ✕
          </button>
        </div>

        <input
          ref={inputRef}
          type="text"
          className="rcp-input"
          value={name}
          maxLength={40}
          placeholder="Название..."
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          }}
        />

        <div className="rcp-swatches">
          {STUDIO_COLORS.map((hex) => (
            <button
              key={hex}
              type="button"
              className={`rcp-swatch ${color.toLowerCase() === hex ? 'active' : ''}`}
              style={{ background: hex }}
              onClick={() => setColor(hex)}
              title={hex}
            />
          ))}
          <label className="rcp-custom-pick" title="Выбрать свой цвет">
            🎨
            <input
              type="color"
              value={color && color.startsWith('#') ? color : '#22d3ee'}
              onChange={(e) => setColor(e.target.value)}
            />
          </label>
          {target.kind === 'lane' && (
            <button
              type="button"
              className={`rcp-auto-btn ${color === '' ? 'active' : ''}`}
              onClick={() => setColor('')}
              title="Автоматический цвет от клипов на дорожке"
            >
              Auto
            </button>
          )}
        </div>

        <div className="rcp-actions">
          <button type="button" className="rcp-btn cancel" onClick={onClose}>
            Отмена
          </button>
          <button type="button" className="rcp-btn ok" onClick={submit}>
            Сохранить
          </button>
        </div>
      </div>
    </div>
  );
}