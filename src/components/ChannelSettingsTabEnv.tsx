import { useEffect, useRef, useState } from 'react';
import { StudioKnob } from './StudioKnob';
import {
  defaultInstrumentTabSettings,
  type EnvelopeConfig,
  type FilterKind,
  type InstrumentTabSettings,
  type LfoConfig,
  type LfoShape,
  type ModEnvelopeSet,
} from '../types/audio';

type EnvSubTab = 'pan_env' | 'vol_env' | 'mod_x_env' | 'mod_y_env' | 'pitch_env';

const SUB_TABS: { id: EnvSubTab; label: string }[] = [
  { id: 'pan_env', label: 'Panning' },
  { id: 'vol_env', label: 'Volume' },
  { id: 'mod_x_env', label: 'Mod X' },
  { id: 'mod_y_env', label: 'Mod Y' },
  { id: 'pitch_env', label: 'Pitch' },
];

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
const BLACK_SEMIS = new Set([1, 3, 6, 8, 10]);

export function formatMidiNote(midi: number): string {
  const n = Math.max(0, Math.min(127, Math.round(midi)));
  return `${NOTE_NAMES[n % 12]}${Math.floor(n / 12)}`;
}

function shapeT(t: number, tens: number): number {
  const c = Math.min(1, Math.max(0, t));
  if (Math.abs(tens) < 0.005) return c;
  return Math.pow(c, Math.min(5.5, Math.max(0.18, Math.pow(2, -tens * 2.2))));
}

export function RootNoteKeyboard({
  ins,
  onPatch,
}: {
  ins: InstrumentTabSettings;
  onPatch: (patch: Partial<InstrumentTabSettings>, immediate?: boolean) => void;
}) {
  const minOct = 2;
  const maxOct = 6;
  const keys: { midi: number; black: boolean; label: string }[] = [];
  for (let oct = minOct; oct <= maxOct; oct++) {
    for (let s = 0; s < 12; s++) {
      const midi = (oct + 1) * 12 + s;
      keys.push({
        midi,
        black: BLACK_SEMIS.has(s),
        label: s === 0 ? `C${oct + 1}` : '',
      });
    }
  }
  const whites = keys.filter((k) => !k.black);

  return (
    <div className="cs-card cs-root-card">
      <div className="cs-root-top">
        <span className="cs-card-title">
          Root note: <b style={{ color: '#38bdf8' }}>{formatMidiNote(ins.root_note)}</b>
        </span>
        <button
          className="cs-mini-chip"
          onClick={() =>
            onPatch(
              {
                root_note: 60,
                fine_tune_cents: 0,
                enable_main_pitch: true,
                add_to_key: false,
              },
              true
            )
          }
        >
          Reset
        </button>
        <label className="cs-check">
          <input
            type="checkbox"
            checked={ins.enable_main_pitch}
            onChange={(e) => onPatch({ enable_main_pitch: e.target.checked }, true)}
          />
          <span>Enable main pitch</span>
        </label>
        <label className="cs-check">
          <input
            type="checkbox"
            checked={ins.add_to_key}
            onChange={(e) => onPatch({ add_to_key: e.target.checked }, true)}
          />
          <span>Add to key</span>
        </label>
        <label className="cs-root-fine">
          <span>Fine {Math.round(ins.fine_tune_cents)}ct</span>
          <input
            type="range"
            min={-100}
            max={100}
            step={1}
            value={ins.fine_tune_cents}
            onDoubleClick={() => onPatch({ fine_tune_cents: 0 }, true)}
            onChange={(e) => onPatch({ fine_tune_cents: Number(e.target.value) })}
          />
        </label>
      </div>

      <div className="cs-piano-strip">
        {whites.map((wk) => {
          const isRoot = ins.root_note === wk.midi;
          const nextSemi = wk.midi + 1;
          const hasBlack = BLACK_SEMIS.has(nextSemi % 12) && nextSemi <= (maxOct + 1) * 12 + 11;
          const isBlackRoot = ins.root_note === nextSemi;
          return (
            <div key={wk.midi} className="cs-piano-cell">
              <button
                className={`cs-w-key ${isRoot ? 'root' : ''}`}
                onClick={() => onPatch({ root_note: wk.midi }, true)}
                title={formatMidiNote(wk.midi)}
              >
                {wk.label && <span>{wk.label}</span>}
              </button>
              {hasBlack && (
                <button
                  className={`cs-b-key ${isBlackRoot ? 'root' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onPatch({ root_note: nextSemi }, true);
                  }}
                  title={formatMidiNote(nextSemi)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

interface ChannelSettingsTabEnvProps {
  ins: InstrumentTabSettings | undefined;
  onChange: (next: InstrumentTabSettings, immediate: boolean) => void;
}

export function ChannelSettingsTabEnv({ ins: insProp, onChange }: ChannelSettingsTabEnvProps) {
  const ins: InstrumentTabSettings = insProp ?? defaultInstrumentTabSettings();
  const [subTab, setSubTab] = useState<EnvSubTab>('vol_env');
  const envCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lfoCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const curSet: ModEnvelopeSet = ins[subTab];
  const env = curSet.env;
  const lfo = curSet.lfo;
  const accent = subTab === 'vol_env' ? '#10b981' : subTab === 'pitch_env' ? '#f97316' : '#38bdf8';

  const patchIns = (patch: Partial<InstrumentTabSettings>, immediate = false) => {
    onChange({ ...ins, ...patch }, immediate);
  };

  const patchEnv = (patch: Partial<EnvelopeConfig>, immediate = false) => {
    patchIns({ [subTab]: { ...curSet, env: { ...env, ...patch } } }, immediate);
  };

  const patchLfo = (patch: Partial<LfoConfig>, immediate = false) => {
    patchIns({ [subTab]: { ...curSet, lfo: { ...lfo, ...patch } } }, immediate);
  };

  useEffect(() => {
    const c = envCanvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;

    const w = c.width;
    const h = c.height;
    ctx.fillStyle = '#0e1117';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.05)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      ctx.beginPath();
      ctx.moveTo((w * i) / 4, 0);
      ctx.lineTo((w * i) / 4, h);
      ctx.moveTo(0, (h * i) / 4);
      ctx.lineTo(w, (h * i) / 4);
      ctx.stroke();
    }

    const pad = 8;
    const bot = h - pad;
    const top = pad;
    const uh = bot - top;

    const dW = env.delay * 32;
    const aW = Math.max(4, env.attack * 56);
    const hW = env.hold * 42;
    const decW = Math.max(6, env.decay * 62);
    const rW = Math.max(6, env.release * 54);
    const total = Math.max(w - 16, dW + aW + hW + decW + rW + 16);
    const sx = (v: number) => 8 + (v / total) * (w - 16);

    const x0 = sx(0);
    const xDel = sx(dW);
    const xAtt = sx(dW + aW);
    const xHold = sx(dW + aW + hW);
    const xDec = sx(dW + aW + hW + decW);
    const xRel = sx(dW + aW + hW + decW + rW);
    const ySus = bot - env.sustain * uh;

    ctx.beginPath();
    ctx.moveTo(x0, bot);
    ctx.lineTo(xDel, bot);
    for (let i = 1; i <= 16; i++) {
      const t = i / 16;
      ctx.lineTo(xDel + (xAtt - xDel) * t, bot - shapeT(t, env.att_tension) * uh);
    }
    ctx.lineTo(xHold, top);
    for (let i = 1; i <= 16; i++) {
      const t = i / 16;
      ctx.lineTo(xHold + (xDec - xHold) * t, top + (ySus - top) * shapeT(t, env.dec_tension));
    }
    for (let i = 1; i <= 16; i++) {
      const t = i / 16;
      ctx.lineTo(xDec + (xRel - xDec) * t, ySus + (bot - ySus) * shapeT(t, env.dec_tension));
    }

    ctx.strokeStyle = env.enabled ? accent : '#475569';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.lineTo(xRel, bot);
    ctx.closePath();
    ctx.fillStyle = env.enabled ? `${accent}24` : 'rgba(71, 85, 105, 0.12)';
    ctx.fill();

    for (const [px, py] of [
      [xDel, bot],
      [xAtt, top],
      [xHold, top],
      [xDec, ySus],
      [xRel, bot],
    ]) {
      ctx.fillStyle = env.enabled ? accent : '#64748b';
      ctx.beginPath();
      ctx.arc(px, py, 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }, [env, accent]);

  useEffect(() => {
    const c = lfoCanvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    if (!ctx) return;

    const w = c.width;
    const h = c.height;
    ctx.fillStyle = '#0e1117';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(0, h / 2);
    ctx.lineTo(w, h / 2);
    ctx.stroke();

    const active = Math.abs(lfo.amount) >= 0.005;
    const cycles = 1.5 + lfo.speed * 7;
    const dEnd = lfo.delay * w * 0.35;
    const aSpan = Math.max(1, lfo.attack * w * 0.35);

    ctx.strokeStyle = active ? accent : '#475569';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    for (let px = 0; px < w; px++) {
      let y = h / 2;
      if (px >= dEnd) {
        const ramp = lfo.attack <= 0.005 ? 1 : Math.min(1, (px - dEnd) / aSpan);
        const p = (((px - dEnd) / w) * cycles) % 1;
        let wv = 0;
        if (lfo.shape === 'Sine') wv = Math.sin(p * Math.PI * 2);
        else if (lfo.shape === 'Triangle') wv = p < 0.5 ? p * 4 - 1 : 3 - p * 4;
        else wv = p < 0.5 ? 1 : -1;
        y = h / 2 - wv * lfo.amount * ramp * (h * 0.42);
      }
      if (px === 0) ctx.moveTo(px, y);
      else ctx.lineTo(px, y);
    }
    ctx.stroke();
  }, [lfo, accent]);

  const pct = (v: number) => `${Math.round(v * 100)}%`;

  return (
    <div className="cs-body">
      <div className="cs-env-subtabs">
        {SUB_TABS.map((t) => (
          <button
            key={t.id}
            className={`cs-subtab-btn ${subTab === t.id ? 'active' : ''}`}
            onClick={() => setSubTab(t.id)}
          >
            {t.label}
            {ins[t.id].env.enabled && <span className="cs-subtab-dot" />}
          </button>
        ))}
      </div>

      <div className="cs-env-grid">
        {/* Envelope */}
        <div className="cs-card">
          <div className="cs-card-hdr-row">
            <label className="cs-check">
              <input
                type="checkbox"
                checked={env.enabled}
                onChange={(e) => patchEnv({ enabled: e.target.checked }, true)}
              />
              <b>Envelope</b>
            </label>
            <label className="cs-check">
              <input
                type="checkbox"
                checked={env.tempo_sync}
                onChange={(e) => patchEnv({ tempo_sync: e.target.checked }, true)}
              />
              <span>Tempo</span>
            </label>
          </div>

          <canvas ref={envCanvasRef} width={250} height={68} className="cs-env-canvas" />

          <div className="cs-knobs-row six">
            <StudioKnob label="DEL" value={env.delay} min={0} max={1} defaultValue={0} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchEnv({ delay: v })} />
            <StudioKnob label="ATT" value={env.attack} min={0} max={1} defaultValue={0.02} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchEnv({ attack: v })} />
            <StudioKnob label="HOLD" value={env.hold} min={0} max={1} defaultValue={0.08} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchEnv({ hold: v })} />
            <StudioKnob label="DEC" value={env.decay} min={0} max={1} defaultValue={0.35} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchEnv({ decay: v })} />
            <StudioKnob label="SUS" value={env.sustain} min={0} max={1} defaultValue={0.65} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchEnv({ sustain: v })} />
            <StudioKnob label="REL" value={env.release} min={0} max={1} defaultValue={0.25} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchEnv({ release: v })} />
          </div>

          <div className="cs-knobs-row" style={{ justifyContent: 'space-around' }}>
            <StudioKnob label="ATT TENS" value={env.att_tension} min={-0.9} max={0.9} defaultValue={0} bipolar size={24} accentColor={accent} formatValue={pct} onChange={(v) => patchEnv({ att_tension: v })} />
            <StudioKnob label="DEC TENS" value={env.dec_tension} min={-0.9} max={0.9} defaultValue={0} bipolar size={24} accentColor={accent} formatValue={pct} onChange={(v) => patchEnv({ dec_tension: v })} />
            {subTab !== 'vol_env' && (
              <StudioKnob
                label="AMT"
                value={env.amount}
                min={0}
                max={1}
                defaultValue={0.5}
                bipolar
                size={24}
                accentColor={accent}
                formatValue={(v) => `${Math.round((v - 0.5) * 200)}%`}
                onChange={(v) => patchEnv({ amount: v })}
              />
            )}
          </div>
        </div>

        {/* LFO */}
        <div className="cs-card">
          <div className="cs-card-hdr-row">
            <b>LFO</b>
            <div className="cs-lfo-shapes">
              {([['Sine', '∿'], ['Triangle', '∧'], ['Square', '⊓']] as [LfoShape, string][]).map(
                ([sh, sym]) => (
                  <button
                    key={sh}
                    className={`cs-mini-chip ${lfo.shape === sh ? 'active' : ''}`}
                    onClick={() => patchLfo({ shape: sh }, true)}
                    title={sh}
                  >
                    {sym}
                  </button>
                )
              )}
            </div>
          </div>

          <canvas ref={lfoCanvasRef} width={160} height={68} className="cs-env-canvas" />

          <div className="cs-knobs-row" style={{ justifyContent: 'space-between' }}>
            <StudioKnob label="DEL" value={lfo.delay} min={0} max={1} defaultValue={0} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchLfo({ delay: v })} />
            <StudioKnob label="ATT" value={lfo.attack} min={0} max={1} defaultValue={0} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchLfo({ attack: v })} />
            <StudioKnob label="AMT" value={lfo.amount} min={-1} max={1} defaultValue={0} bipolar size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchLfo({ amount: v })} />
            <StudioKnob label="SPD" value={lfo.speed} min={0} max={1} defaultValue={0.35} size={26} accentColor={accent} formatValue={pct} onChange={(v) => patchLfo({ speed: v })} />
          </div>

          <div className="cs-check-grid" style={{ marginTop: 2 }}>
            <label className="cs-check">
              <input
                type="checkbox"
                checked={lfo.tempo_sync}
                onChange={(e) => patchLfo({ tempo_sync: e.target.checked }, true)}
              />
              <span>Tempo</span>
            </label>
            <label className="cs-check">
              <input
                type="checkbox"
                checked={lfo.global}
                onChange={(e) => patchLfo({ global: e.target.checked }, true)}
              />
              <span>Global</span>
            </label>
          </div>
        </div>

        {/* Filter */}
        <div className="cs-card cs-filter-card">
          <div className="cs-card-title">Filter</div>
          <StudioKnob
            label="MOD X"
            value={ins.mod_x}
            min={0}
            max={1}
            defaultValue={1}
            size={42}
            accentColor="#38bdf8"
            formatValue={(v) => `${Math.round(20 * Math.pow(1000, v))} Hz`}
            onChange={(v) => patchIns({ mod_x: v })}
          />
          <StudioKnob
            label="MOD Y"
            value={ins.mod_y}
            min={0}
            max={0.96}
            defaultValue={0}
            size={42}
            accentColor="#a855f7"
            formatValue={pct}
            onChange={(v) => patchIns({ mod_y: v })}
          />
          <select
            className="cs-select"
            value={ins.filter_type}
            onChange={(e) => patchIns({ filter_type: e.target.value as FilterKind }, true)}
          >
            <option value="FastLp">Fast LP</option>
            <option value="Lp12">LP 12dB</option>
            <option value="Hp12">HP 12dB</option>
            <option value="Bp">Band Pass</option>
            <option value="Notch">Notch</option>
            <option value="Off">Off</option>
          </select>
        </div>
      </div>

      <RootNoteKeyboard ins={ins} onPatch={patchIns} />
    </div>
  );
}