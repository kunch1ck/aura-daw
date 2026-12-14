import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

interface MiniKeyboardProps {
  selectedTrackId: number;
  selectedTrackName: string;
}

const KEYS = [
  { note: 48, pc: 'z', black: false },
  { note: 49, pc: 's', black: true },
  { note: 50, pc: 'x', black: false },
  { note: 51, pc: 'd', black: true },
  { note: 52, pc: 'c', black: false },
  { note: 53, pc: 'v', black: false },
  { note: 54, pc: 'g', black: true },
  { note: 55, pc: 'b', black: false },
  { note: 56, pc: 'h', black: true },
  { note: 57, pc: 'n', black: false },
  { note: 58, pc: 'j', black: true },
  { note: 59, pc: 'm', black: false },
  { note: 60, pc: 'q', black: false },
  { note: 61, pc: '2', black: true },
  { note: 62, pc: 'w', black: false },
  { note: 63, pc: '3', black: true },
  { note: 64, pc: 'e', black: false },
  { note: 65, pc: 'r', black: false },
  { note: 66, pc: '5', black: true },
  { note: 67, pc: 't', black: false },
  { note: 68, pc: '6', black: true },
  { note: 69, pc: 'y', black: false },
  { note: 70, pc: '7', black: true },
  { note: 71, pc: 'u', black: false },
  { note: 72, pc: 'i', black: false },
];

export function MiniKeyboard({ selectedTrackId, selectedTrackName }: MiniKeyboardProps) {
  const [activeNotes, setActiveNotes] = useState<Set<number>>(new Set());
  const heldRef = useRef<Set<number>>(new Set());
  const trackIdRef = useRef(selectedTrackId);
  trackIdRef.current = selectedTrackId;

  const triggerNote = (note: number, isOn: boolean) => {
    if (isOn) {
      if (heldRef.current.has(note)) return;
      heldRef.current.add(note);
    } else {
      if (!heldRef.current.has(note)) return;
      heldRef.current.delete(note);
    }
    setActiveNotes(new Set(heldRef.current));
    void invoke('send_note', {
      trackId: trackIdRef.current,
      key: note,
      velocity: isOn ? 0.85 : 0.0,
      isOn,
    });
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT') return;
      const found = KEYS.find((k) => k.pc === e.key.toLowerCase());
      if (found) triggerNote(found.note, true);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const found = KEYS.find((k) => k.pc === e.key.toLowerCase());
      if (found) triggerNote(found.note, false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);

  return (
    <div className="keyboard-root">
      <div className="keyboard-header">
        <span>
          Цель: <b>{selectedTrackName}</b> · играй мышкой или клавишами Z..M / Q..I
        </span>
      </div>
      <div className="piano-keys">
        {KEYS.map((k) => {
          const isDown = activeNotes.has(k.note);
          return (
            <button
              key={k.note}
              className={`piano-key ${k.black ? 'black' : 'white'} ${isDown ? 'down' : ''}`}
              onMouseDown={() => triggerNote(k.note, true)}
              onMouseUp={() => triggerNote(k.note, false)}
              onMouseLeave={() => triggerNote(k.note, false)}
            >
              <span>{k.pc.toUpperCase()}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}