import { StudioKnob } from './StudioKnob';
import { RootNoteKeyboard, formatMidiNote } from './ChannelSettingsTabEnv';
import {
  defaultInstrumentTabSettings,
  defaultMiscTabSettings,
  type ArpChord,
  type ArpConfig,
  type ArpMode,
  type EchoFatConfig,
  type InstrumentTabSettings,
  type MiscTabSettings,
} from '../types/audio';

interface ChannelSettingsTabMiscProps {
  selfCutGroup: number;
  misc: MiscTabSettings | undefined;
  ins: InstrumentTabSettings | undefined;
  onChangeMisc: (next: MiscTabSettings, immediate: boolean) => void;
  onChangeIns: (next: InstrumentTabSettings, immediate: boolean) => void;
}

const ARP_MODES: { id: ArpMode; label: string }[] = [
  { id: 'Off', label: '✕' },
  { id: 'Up', label: '▲' },
  { id: 'Down', label: '▼' },
  { id: 'UpDown', label: '◆' },
  { id: 'Random', label: '?' },
];

const pct = (v: number) => `${Math.round(v * 100)}%`;
const panFmt = (v: number) => {
  const p = Math.round(v * 100);
  if (p === 0) return 'C';
  return p < 0 ? `L${Math.abs(p)}` : `R${p}`;
};

export function ChannelSettingsTabMisc({
  selfCutGroup,
  misc: miscProp,
  ins: insProp,
  onChangeMisc,
  onChangeIns,
}: ChannelSettingsTabMiscProps) {
  const misc: MiscTabSettings = miscProp ?? defaultMiscTabSettings();
  const ins: InstrumentTabSettings = insProp ?? defaultInstrumentTabSettings();

  const patchMisc = (patch: Partial<MiscTabSettings>, immediate = false) => {
    onChangeMisc({ ...misc, ...patch }, immediate);
  };

  const patchArp = (patch: Partial<ArpConfig>, immediate = false) => {
    patchMisc({ arp: { ...misc.arp, ...patch } }, immediate);
  };

  const patchEcho = (patch: Partial<EchoFatConfig>, immediate = false) => {
    patchMisc({ echo: { ...misc.echo, ...patch } }, immediate);
  };

  const patchIns = (patch: Partial<InstrumentTabSettings>, immediate = false) => {
    onChangeIns({ ...ins, ...patch }, immediate);
  };

  const handleCutSelf = () => {
    const g = Math.max(1, Math.min(16, selfCutGroup));
    if (misc.cut_group === g && misc.cut_by === g) {
      patchMisc({ cut_group: 0, cut_by: 0 }, true);
    } else {
      patchMisc({ cut_group: g, cut_by: g }, true);
    }
  };

  const isCutSelfActive = misc.cut_group > 0 && misc.cut_group === misc.cut_by;

  return (
    <div className="cs-body">
      {/* Верхний ряд: Levels / Polyphony / Time / Key Tracking */}
      <div className="cs-misc-top-grid">
        <div className="cs-card">
          <div className="cs-card-title">Levels adjustment</div>
          <div className="cs-knobs-row four">
            <StudioKnob label="PAN" value={misc.level_pan} min={-1} max={1} defaultValue={0} bipolar size={26} formatValue={panFmt} onChange={(v) => patchMisc({ level_pan: v })} />
            <StudioKnob label="VOL" value={misc.level_vol} min={0} max={1.5} defaultValue={1} size={26} accentColor="#10b981" formatValue={pct} onChange={(v) => patchMisc({ level_vol: v })} />
            <StudioKnob label="MOD X" value={misc.level_mod_x} min={-1} max={1} defaultValue={0} bipolar size={26} formatValue={pct} onChange={(v) => patchMisc({ level_mod_x: v })} />
            <StudioKnob label="MOD Y" value={misc.level_mod_y} min={-1} max={1} defaultValue={0} bipolar size={26} accentColor="#a855f7" formatValue={pct} onChange={(v) => patchMisc({ level_mod_y: v })} />
          </div>
        </div>

        <div className="cs-card">
          <div className="cs-card-title">Polyphony</div>
          <div className="cs-misc-inline">
            <span className="cs-micro-lbl">MAX</span>
            <input
              type="number"
              className="cs-num-input"
              min={0}
              max={8}
              value={misc.poly_max}
              onChange={(e) =>
                patchMisc({ poly_max: Math.max(0, Math.min(8, Number(e.target.value) || 0)) }, true)
              }
              title="0 = без лимита (8 голосов)"
            />
            <StudioKnob label="SLIDE" value={misc.poly_slide} min={0} max={1} defaultValue={0} size={26} accentColor="#f59e0b" formatValue={pct} onChange={(v) => patchMisc({ poly_slide: v })} />
          </div>
          <div className="cs-check-grid">
            <label className="cs-check">
              <input
                type="checkbox"
                checked={misc.poly_porta}
                onChange={(e) => patchMisc({ poly_porta: e.target.checked }, true)}
              />
              <span>Porta</span>
            </label>
            <label className="cs-check">
              <input
                type="checkbox"
                checked={misc.poly_mono}
                onChange={(e) => patchMisc({ poly_mono: e.target.checked }, true)}
              />
              <span>Mono</span>
            </label>
          </div>
        </div>

        <div className="cs-card">
          <div className="cs-card-title">Time</div>
          <div className="cs-knobs-row three">
            <StudioKnob label="GATE" value={misc.time_gate} min={0.1} max={1.5} defaultValue={1} size={26} accentColor="#f59e0b" formatValue={pct} onChange={(v) => patchMisc({ time_gate: v })} />
            <StudioKnob label="SHIFT" value={misc.time_shift} min={0} max={1} defaultValue={0} size={26} accentColor="#f59e0b" formatValue={pct} onChange={(v) => patchMisc({ time_shift: v })} />
            <StudioKnob label="SWING" value={misc.time_swing} min={0} max={1} defaultValue={0} size={26} accentColor="#f59e0b" formatValue={pct} onChange={(v) => patchMisc({ time_swing: v })} />
          </div>
          <label className="cs-check">
            <input
              type="checkbox"
              checked={misc.poly_full_porta}
              onChange={(e) => patchMisc({ poly_full_porta: e.target.checked }, true)}
            />
            <span>Full porta</span>
          </label>
        </div>

        <div className="cs-card">
          <div className="cs-card-title">Key Tracking</div>
          <div className="cs-knobs-row three">
            <StudioKnob label="PAN" value={misc.track_pan} min={-1} max={1} defaultValue={0} bipolar size={24} formatValue={pct} onChange={(v) => patchMisc({ track_pan: v })} />
            <StudioKnob label="MOD X" value={misc.track_mod_x} min={-1} max={1} defaultValue={0} bipolar size={24} formatValue={pct} onChange={(v) => patchMisc({ track_mod_x: v })} />
            <StudioKnob label="MOD Y" value={misc.track_mod_y} min={-1} max={1} defaultValue={0} bipolar size={24} accentColor="#a855f7" formatValue={pct} onChange={(v) => patchMisc({ track_mod_y: v })} />
          </div>
          <label className="cs-track-mid">
            <span>Mid {formatMidiNote(misc.track_mid)}</span>
            <input
              type="range"
              min={24}
              max={96}
              step={1}
              value={misc.track_mid}
              onDoubleClick={() => patchMisc({ track_mid: 60 }, true)}
              onChange={(e) => patchMisc({ track_mid: Number(e.target.value) })}
            />
          </label>
        </div>
      </div>

      {/* Средний ряд: Group (Cut Self) / Arpeggiator / Echo delay / fat mode */}
      <div className="cs-misc-mid-grid">
        <div className="cs-card cs-group-card">
          <div className="cs-card-title">Group</div>
          <label className="cs-inline-field">
            <span>Cut</span>
            <input
              type="number"
              className="cs-num-input"
              min={0}
              max={16}
              value={misc.cut_group}
              onChange={(e) =>
                patchMisc(
                  { cut_group: Math.max(0, Math.min(16, Number(e.target.value) || 0)) },
                  true
                )
              }
            />
          </label>
          <label className="cs-inline-field">
            <span>By</span>
            <input
              type="number"
              className="cs-num-input"
              min={0}
              max={16}
              value={misc.cut_by}
              onChange={(e) =>
                patchMisc({ cut_by: Math.max(0, Math.min(16, Number(e.target.value) || 0)) }, true)
              }
            />
          </label>
          <button
            className={`cs-cut-self-btn ${isCutSelfActive ? 'active' : ''}`}
            onClick={handleCutSelf}
            title="Обрезать предыдущую ноту на этом же канале (для 808 и хэтов)"
          >
            Cut self
          </button>
        </div>

        <div className="cs-card">
          <div className="cs-card-hdr-row">
            <span className="cs-card-title">Arpeggiator</span>
            <div className="cs-lfo-shapes">
              {ARP_MODES.map((m) => (
                <button
                  key={m.id}
                  className={`cs-mini-chip ${misc.arp.mode === m.id ? 'active' : ''}`}
                  onClick={() => patchArp({ mode: m.id }, true)}
                  title={m.id}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="cs-arp-body">
            <div className="cs-knobs-row">
              <StudioKnob label="TIME" value={misc.arp.time} min={0} max={1} defaultValue={0.35} size={28} accentColor="#f59e0b" formatValue={pct} onChange={(v) => patchArp({ time: v })} />
              <StudioKnob label="GATE" value={misc.arp.gate} min={0.1} max={1} defaultValue={0.65} size={28} accentColor="#f59e0b" formatValue={pct} onChange={(v) => patchArp({ gate: v })} />
            </div>

            <div className="cs-arp-right">
              <div className="cs-misc-inline">
                <span className="cs-micro-lbl">RNG</span>
                <input
                  type="number"
                  className="cs-num-input narrow"
                  min={1}
                  max={4}
                  value={misc.arp.range}
                  onChange={(e) =>
                    patchArp({ range: Math.max(1, Math.min(4, Number(e.target.value) || 1)) }, true)
                  }
                />
                <span className="cs-micro-lbl">REP</span>
                <input
                  type="number"
                  className="cs-num-input narrow"
                  min={1}
                  max={8}
                  value={misc.arp.repeat}
                  onChange={(e) =>
                    patchArp({ repeat: Math.max(1, Math.min(8, Number(e.target.value) || 1)) }, true)
                  }
                />
              </div>

              <div className="cs-misc-inline">
                <label className="cs-check">
                  <input
                    type="checkbox"
                    checked={misc.arp.slide}
                    onChange={(e) => patchArp({ slide: e.target.checked }, true)}
                  />
                  <span>Slide</span>
                </label>
                <select
                  className="cs-select"
                  value={misc.arp.chord}
                  onChange={(e) => patchArp({ chord: e.target.value as ArpChord }, true)}
                >
                  <option value="Auto">Auto</option>
                  <option value="Major">Major</option>
                  <option value="Minor">Minor</option>
                  <option value="Maj7">Maj7</option>
                  <option value="Min7">Min7</option>
                  <option value="Sus2">Sus2</option>
                  <option value="Sus4">Sus4</option>
                  <option value="Oct">Oct</option>
                </select>
              </div>
            </div>
          </div>
        </div>

        <div className="cs-card">
          <div className="cs-card-title">Echo delay / fat mode</div>
          <div className="cs-knobs-row six">
            <StudioKnob label="FEED" value={misc.echo.feed} min={0} max={0.88} defaultValue={0} size={25} accentColor="#38bdf8" formatValue={pct} onChange={(v) => patchEcho({ feed: v })} />
            <StudioKnob label="PAN" value={misc.echo.pan} min={-1} max={1} defaultValue={0} bipolar size={25} formatValue={panFmt} onChange={(v) => patchEcho({ pan: v })} />
            <StudioKnob label="MOD X" value={misc.echo.mod_x} min={0} max={1} defaultValue={0.75} size={25} formatValue={pct} onChange={(v) => patchEcho({ mod_x: v })} />
            <StudioKnob label="MOD Y" value={misc.echo.mod_y} min={0} max={1} defaultValue={0} size={25} accentColor="#a855f7" formatValue={pct} onChange={(v) => patchEcho({ mod_y: v })} />
            <StudioKnob label="PITCH" value={misc.echo.pitch} min={-12} max={12} defaultValue={0} step={1} bipolar size={25} accentColor="#f97316" formatValue={(v) => `${Math.round(v)}st`} onChange={(v) => patchEcho({ pitch: v })} />
            <StudioKnob label="TIME" value={misc.echo.time} min={0} max={1} defaultValue={0.4} size={25} accentColor="#f59e0b" formatValue={pct} onChange={(v) => patchEcho({ time: v })} />
          </div>

          <div className="cs-echo-bot">
            <label className="cs-misc-inline">
              <span className="cs-micro-lbl">ECHOES</span>
              <input
                type="number"
                className="cs-num-input narrow"
                min={0}
                max={12}
                value={misc.echo.echoes}
                onChange={(e) =>
                  patchEcho(
                    { echoes: Math.max(0, Math.min(12, Number(e.target.value) || 0)) },
                    true
                  )
                }
              />
            </label>
            <label className="cs-check">
              <input
                type="checkbox"
                checked={misc.echo.ping_pong}
                onChange={(e) => patchEcho({ ping_pong: e.target.checked }, true)}
              />
              <span>Ping pong</span>
            </label>
            <label className="cs-check">
              <input
                type="checkbox"
                checked={misc.echo.fat_mode}
                onChange={(e) => patchEcho({ fat_mode: e.target.checked }, true)}
              />
              <span>Fat mode</span>
            </label>
          </div>
        </div>
      </div>

      <RootNoteKeyboard ins={ins} onPatch={patchIns} />
    </div>
  );
}