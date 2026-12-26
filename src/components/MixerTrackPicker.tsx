import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MixerTrackInfo } from '../types/audio';

interface MixerTrackPickerProps {
  value: number;
  tracks: MixerTrackInfo[];
  compact?: boolean;
  className?: string;
  title?: string;
  onChange: (mixerId: number) => void;
}

export function MixerTrackPicker({
  value,
  tracks,
  compact = false,
  className = '',
  title,
  onChange,
}: MixerTrackPickerProps) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target;
      if (t instanceof Node && (btnRef.current?.contains(t) || menuRef.current?.contains(t))) {
        return;
      }
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const current = tracks.find((t) => t.id === value) ?? tracks[0];
  const label = compact
    ? value === 0
      ? 'M'
      : current?.is_send
        ? current.name.replace('Send ', 'S')
        : String(value)
    : value === 0
      ? 'Master'
      : current?.is_send
        ? current.name
        : `${value} · ${current?.name ?? `Insert ${value}`}`;

  const toggleMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!open && btnRef.current) {
      const zoom = Number(document.documentElement.style.zoom) || 1;
      const r = btnRef.current.getBoundingClientRect();
      const maxLeft = Math.max(8, window.innerWidth / zoom - 172);
      const maxTop = Math.max(8, window.innerHeight / zoom - 260);
      setPos({
        left: Math.min(maxLeft, Math.max(8, r.left / zoom)),
        top: Math.min(maxTop, Math.max(8, r.bottom / zoom + 3)),
      });
    }
    setOpen((v) => !v);
  };

  const portalHost = document.getElementById('root') ?? document.body;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`mx-pick-btn ${open ? 'open' : ''} ${className}`}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={toggleMenu}
        title={title}
      >
        <span className="mx-pick-lbl">{label}</span>
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="mx-pick-menu"
            style={{ position: 'fixed', left: pos.left, top: pos.top, zIndex: 99999 }}
            onMouseDown={(e) => e.stopPropagation()}
            onMouseUp={(e) => {
              e.stopPropagation();
              window.setTimeout(() => setOpen(false), 0);
            }}
            onClick={(e) => {
              e.stopPropagation();
              setOpen(false);
            }}
          >
            {tracks.map((mt) => {
              const active = mt.id === value;
              const itemText =
                mt.id === 0 ? 'Master' : mt.is_send ? mt.name : `${mt.id} · ${mt.name}`;
              return (
                <button
                  key={mt.id}
                  type="button"
                  className={`mx-pick-item ${active ? 'active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onChange(mt.id);
                  }}
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setOpen(false);
                  }}
                >
                  <span className="mx-pick-dot" style={{ background: mt.color }} />
                  <span className="mx-pick-text">{itemText}</span>
                </button>
              );
            })}
          </div>,
          portalHost
        )}
    </>
  );
}