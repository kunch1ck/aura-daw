import { useEffect, useRef, useState } from 'react';

interface StudioKnobProps {
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  step?: number;
  bipolar?: boolean;
  size?: number;
  accentColor?: string;
  formatValue?: (val: number) => string;
  disabled?: boolean;
  onChange: (val: number) => void;
  onCommit?: (val: number) => void;
}

function describeArc(
  cx: number,
  cy: number,
  r: number,
  startAngle: number,
  endAngle: number
): string {
  const a0 = Math.min(startAngle, endAngle);
  const a1 = Math.max(startAngle, endAngle);
  if (a1 - a0 < 0.6) return '';
  const rad0 = ((a0 - 90) * Math.PI) / 180;
  const rad1 = ((a1 - 90) * Math.PI) / 180;
  const x0 = cx + r * Math.cos(rad0);
  const y0 = cy + r * Math.sin(rad0);
  const x1 = cx + r * Math.cos(rad1);
  const y1 = cy + r * Math.sin(rad1);
  const largeArc = a1 - a0 > 180 ? 1 : 0;
  return `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}

export function StudioKnob({
  label,
  value,
  min,
  max,
  defaultValue,
  step = 0,
  bipolar = false,
  size = 34,
  accentColor = '#38bdf8',
  formatValue,
  disabled = false,
  onChange,
  onCommit,
}: StudioKnobProps) {
  const [dragging, setDragging] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const latestRef = useRef(value);
  latestRef.current = value;

  const clampAndSnap = (raw: number) => {
    let v = Math.min(max, Math.max(min, raw));
    if (step > 0) {
      v = Math.round(v / step) * step;
      v = Math.min(max, Math.max(min, v));
    }
    return v;
  };

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (disabled) return;
      e.preventDefault();
      e.stopPropagation();
      const span = max - min;
      const deltaStep = step > 0 ? step : span / (e.shiftKey ? 120 : 40);
      const dir = e.deltaY < 0 ? 1 : -1;
      const next = clampAndSnap(latestRef.current + dir * deltaStep);
      onChange(next);
      onCommit?.(next);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [disabled, min, max, step, onChange, onCommit]);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (disabled || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startY = e.clientY;
    const startVal = value;
    const span = max - min;
    let curVal = startVal;
    setDragging(true);

    const onMove = (ev: MouseEvent) => {
      const sens = ev.shiftKey ? 360 : 120;
      const delta = ((startY - ev.clientY) / sens) * span;
      curVal = clampAndSnap(startVal + delta);
      onChange(curVal);
    };

    const onUp = () => {
      setDragging(false);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      onCommit?.(curVal);
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleDoubleClick = (e: React.MouseEvent) => {
    if (disabled) return;
    e.stopPropagation();
    const resetVal = clampAndSnap(defaultValue);
    onChange(resetVal);
    onCommit?.(resetVal);
  };

  const norm = max > min ? (Math.min(max, Math.max(min, value)) - min) / (max - min) : 0;
  const angle = -135 + norm * 270;
  const cx = size / 2;
  const cy = size / 2;
  const rTrack = size / 2 - 3.5;
  const rBody = size / 2 - 6.5;

  const trackPath = describeArc(cx, cy, rTrack, -135, 135);
  const valPath = bipolar
    ? describeArc(cx, cy, rTrack, Math.min(0, angle), Math.max(0, angle))
    : describeArc(cx, cy, rTrack, -135, angle);

  const indRad = ((angle - 90) * Math.PI) / 180;
  const ix1 = cx + (rBody - 5) * Math.cos(indRad);
  const iy1 = cy + (rBody - 5) * Math.sin(indRad);
  const ix2 = cx + (rBody - 1) * Math.cos(indRad);
  const iy2 = cy + (rBody - 1) * Math.sin(indRad);

  const displayText = formatValue ? formatValue(value) : value.toFixed(2);

  return (
    <div
      ref={wrapRef}
      className={`sk-wrap ${disabled ? 'disabled' : ''} ${dragging ? 'dragging' : ''}`}
      onMouseDown={handleMouseDown}
      onDoubleClick={handleDoubleClick}
      title={`${label}: ${displayText} (Тяни вверх/вниз · 2×клик: сброс · Shift: точнее)`}
    >
      <div className="sk-dial-box" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
          <path
            d={trackPath}
            fill="none"
            stroke="#0e1117"
            strokeWidth="2.6"
            strokeLinecap="round"
          />
          {valPath && (
            <path
              d={valPath}
              fill="none"
              stroke={disabled ? '#475569' : accentColor}
              strokeWidth="2.6"
              strokeLinecap="round"
            />
          )}
          <circle
            cx={cx}
            cy={cy}
            r={rBody}
            fill="#1f242f"
            stroke={dragging ? accentColor : '#323a4a'}
            strokeWidth="1.2"
          />
          <line
            x1={ix1}
            y1={iy1}
            x2={ix2}
            y2={iy2}
            stroke={disabled ? '#64748b' : '#f8fafc'}
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
        {dragging && <span className="sk-float-val">{displayText}</span>}
      </div>
      <span className="sk-label">{label}</span>
    </div>
  );
}