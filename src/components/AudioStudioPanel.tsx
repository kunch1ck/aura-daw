import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type {
  AudioConfigRequest,
  AudioConfigStatus,
  AudioLiveMeters,
  MidiStatus,
  MixerTrackInfo,
} from '../types/audio';

interface AudioStudioPanelProps {
  audioStatus: AudioConfigStatus | null;
  midiStatus: MidiStatus | null;
  mixerTracks: MixerTrackInfo[];
  onConfigureAudio: (req: AudioConfigRequest) => void;
  onSetLiveRouting: (
    inputMonitorMixer: number | null,
    inputChannelMode: number,
    inputGain: number,
    mirrorVolume: number
  ) => void;
  onRefreshMidi: () => void;
  onSelectMidiPort: (portName: string | null) => void;
}

const BUFFER_CHIPS = [16, 32, 64, 96, 128, 256, 480, 512, 1024];
const SAMPLE_RATE_CHIPS = [44100, 48000, 88200, 96000, 176400, 192000];

function formatSrKhz(sr: number): string {
  const khz = sr / 1000;
  return Number.isInteger(khz) ? `${khz}` : `${khz.toFixed(1)}`;
}

function toMeterPct(peak: number): number {
  if (peak <= 0.0001) return 0;
  const db = 20 * Math.log10(peak);
  return Math.min(100, Math.max(0, ((db + 54) / 54) * 100));
}

function formatDb(peak: number): string {
  if (peak <= 0.0005) return '-∞';
  const db = 20 * Math.log10(peak);
  return `${db.toFixed(1)} dB`;
}

export function AudioStudioPanel({
  audioStatus,
  midiStatus,
  mixerTracks,
  onConfigureAudio,
  onSetLiveRouting,
  onRefreshMidi,
  onSelectMidiPort,
}: AudioStudioPanelProps) {
  const [meters, setMeters] = useState<AudioLiveMeters>({
    input_peak_l: 0,
    input_peak_r: 0,
    input_drift_ppm: 0,
    mirror_drift_ppm: 0,
  });

  const [inGain, setInGain] = useState<number>(audioStatus?.input_gain ?? 1.0);
  const [mirVol, setMirVol] = useState<number>(audioStatus?.mirror_volume ?? 1.0);
  const [monMixer, setMonMixer] = useState<number | null>(
    audioStatus?.input_monitor_mixer ?? null
  );
  const [chMode, setChMode] = useState<number>(audioStatus?.input_channel_mode ?? 0);

  const pollingRef = useRef(false);

  useEffect(() => {
    if (!audioStatus) return;
    setInGain(audioStatus.input_gain);
    setMirVol(audioStatus.mirror_volume);
    setMonMixer(audioStatus.input_monitor_mixer);
    setChMode(audioStatus.input_channel_mode);
  }, [
    audioStatus?.input_gain,
    audioStatus?.mirror_volume,
    audioStatus?.input_monitor_mixer,
    audioStatus?.input_channel_mode,
  ]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (pollingRef.current) return;
      pollingRef.current = true;
      invoke<AudioLiveMeters>('get_audio_live_meters')
        .then(setMeters)
        .catch(() => {})
        .finally(() => {
          pollingRef.current = false;
        });
    }, 55);
    return () => clearInterval(id);
  }, []);

  if (!audioStatus) {
    return <div className="empty-hint">Загрузка аудио-движка...</div>;
  }

  const isAuraDriver = audioStatus.driver_name.startsWith('Aura WASAPI');
  const isExclusive = audioStatus.driver_name.includes('Exclusive');
  const isAsio = audioStatus.driver_name.toUpperCase() === 'ASIO';
  const sharedFixed = isAuraDriver && !isExclusive && audioStatus.min_hw_frames >= 480;
  const supportedRates =
    isAuraDriver && !isExclusive
      ? [audioStatus.sample_rate]
      : audioStatus.supported_sample_rates && audioStatus.supported_sample_rates.length > 0
        ? audioStatus.supported_sample_rates
        : [audioStatus.sample_rate];

  const inputChoices = audioStatus.input_loopback
    ? audioStatus.available_devices
    : audioStatus.available_inputs;

  const pushLive = (
    nextMon: number | null,
    nextCh: number,
    nextGain: number,
    nextMirVol: number
  ) => {
    setMonMixer(nextMon);
    setChMode(nextCh);
    setInGain(nextGain);
    setMirVol(nextMirVol);
    onSetLiveRouting(nextMon, nextCh, nextGain, nextMirVol);
  };

  return (
    <div className="as-root">
      {audioStatus.error && (
        <div
          className="error-box"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
        >
          <span>{audioStatus.error}</span>
          {isExclusive && audioStatus.buffer_size === 0 && (
            <button
              className="as-chip"
              onClick={() =>
                onConfigureAudio({ driver_name: 'Aura WASAPI (Shared)', buffer_size: 0 })
              }
            >
              ↩ На Shared
            </button>
          )}
        </div>
      )}

      {/* Секция 1: Драйвер и Буфер */}
      <div className="as-card">
        <div className="as-card-hdr">
          <span>⚡ Аудиодрайвер и Задержка</span>
          <span className="as-badge">
            {audioStatus.sample_rate} Hz · {audioStatus.buffer_size} smp ·{' '}
            <b>{audioStatus.latency_ms.toFixed(2)} ms</b>
          </span>
        </div>

        <div className="as-driver-pills">
          {audioStatus.available_drivers.map((drv) => {
            const active = audioStatus.driver_name === drv;
            const hint =
              drv === 'Aura WASAPI (Shared)'
                ? 'Не блокирует Windows · IAudioClient3'
                : drv === 'Aura WASAPI (Exclusive)'
                  ? 'Прямой доступ к карте · буфер от 16–128 smp'
                  : drv;
            return (
              <button
                key={drv}
                className={`as-drv-btn ${active ? 'active' : ''}`}
                onClick={() => onConfigureAudio({ driver_name: drv, buffer_size: 0 })}
                title={hint}
              >
                {drv}
              </button>
            );
          })}
        </div>

        <div className="as-buf-row">
          <span className="as-lbl">Буфер:</span>
          <div className="as-buf-chips">
            {BUFFER_CHIPS.map((b) => {
              const active = audioStatus.buffer_size === b;
              const disabledShared =
                isAuraDriver &&
                !isExclusive &&
                (b < audioStatus.min_hw_frames || (sharedFixed && b !== audioStatus.buffer_size));
              return (
                <button
                  key={b}
                  disabled={disabledShared}
                  style={disabledShared ? { opacity: 0.35, cursor: 'not-allowed' } : undefined}
                  className={`as-chip ${active ? 'active' : ''}`}
                  onClick={() => onConfigureAudio({ buffer_size: b })}
                  title={
                    disabledShared
                      ? `В Shared-режиме драйвер ограничен (${audioStatus.min_hw_frames} smp). Для выбора буфера переключись на Aura WASAPI (Exclusive) или ASIO`
                      : `Запросить ${b} семплов`
                  }
                >
                  {b}
                </button>
              );
            })}
            <button
              className="as-chip"
              onClick={() => onConfigureAudio({ buffer_size: 0 })}
              title="Минимальный поддерживаемый аппаратный буфер (Auto)"
            >
              Auto
            </button>
          </div>
        </div>

        <div className="as-buf-row">
          <span className="as-lbl">Частота (kHz):</span>
          <div className="as-buf-chips">
            {SAMPLE_RATE_CHIPS.map((sr) => {
              const active = audioStatus.sample_rate === sr;
              const supported = supportedRates.includes(sr);
              return (
                <button
                  key={sr}
                  disabled={!supported}
                  style={!supported ? { opacity: 0.35, cursor: 'not-allowed' } : undefined}
                  className={`as-chip ${active ? 'active' : ''}`}
                  onClick={() => onConfigureAudio({ sample_rate: sr })}
                  title={
                    !supported
                      ? isAuraDriver && !isExclusive
                        ? 'В Shared-режиме частота фиксирована системой Windows. Для смены выбери Exclusive или ASIO'
                        : `Карта не поддерживает ${formatSrKhz(sr)} kHz в этом режиме`
                      : `Переключить частоту на ${sr} Hz`
                  }
                >
                  {formatSrKhz(sr)}
                </button>
              );
            })}
          </div>
        </div>

        <div className="as-sub-info">
          {isAuraDriver && !isExclusive && (
            <span>
              Минимум карты в Shared: <b>{audioStatus.min_hw_frames} smp</b>{' '}
              {sharedFixed
                ? '(драйвер Windows фиксирует 480 smp — для 64–256 выбери Exclusive или ASIO)'
                : '(в Shared доступны шаги от min до 480 smp; для 32–64 выбери Exclusive)'}
            </span>
          )}
          {isAuraDriver && isExclusive && (
            <span>
              Режим <b>Exclusive</b> активен · Мин. период железа:{' '}
              <b>{audioStatus.min_hw_frames} smp</b>
            </span>
          )}
          {isAsio && <span>Нативный ASIO-драйвер (внешний пульт карты)</span>}
        </div>
      </div>

      {/* Секция 2: Две звуковые карты на вывод */}
      <div className="as-grid-2">
        <div className="as-card">
          <div className="as-card-hdr">
            <span>🔊 Выход 1 (Основной)</span>
            <span className="as-mini-meta">{audioStatus.buffer_size} smp</span>
          </div>

          <select
            className="as-select"
            value={isAuraDriver ? audioStatus.device_id : audioStatus.device_name}
            onChange={(e) => {
              if (isAuraDriver) {
                const found = audioStatus.available_devices.find((d) => d.id === e.target.value);
                onConfigureAudio({
                  device_id: e.target.value,
                  device_name: found?.name,
                });
              } else {
                onConfigureAudio({ device_name: e.target.value });
              }
            }}
          >
            {audioStatus.available_devices.map((dev) => {
              const val = isAuraDriver ? dev.id : dev.name;
              const label = isAuraDriver
                ? `${dev.is_default ? '★ ' : ''}${dev.name} (${dev.sample_rate}Hz · min ${dev.min_shared_frames})`
                : `${dev.is_default ? '★ ' : ''}${dev.name}`;
              return (
                <option key={val} value={val}>
                  {label}
                </option>
              );
            })}
          </select>
        </div>

        <div className={`as-card ${!isAuraDriver ? 'as-dim' : ''}`}>
          <div className="as-card-hdr">
            <label className="as-check">
              <input
                type="checkbox"
                disabled={!isAuraDriver}
                checked={audioStatus.mirror_enabled}
                onChange={(e) => onConfigureAudio({ mirror_enabled: e.target.checked })}
              />
              <span>🎧 Выход 2 (Параллельно)</span>
            </label>
            {audioStatus.mirror_enabled && (
              <span className="as-mini-meta">
                Drift: {meters.mirror_drift_ppm >= 0 ? '+' : ''}
                {meters.mirror_drift_ppm.toFixed(0)} ppm
              </span>
            )}
          </div>

          <select
            className="as-select"
            disabled={!isAuraDriver || !audioStatus.mirror_enabled}
            value={audioStatus.mirror_device_id}
            onChange={(e) =>
              onConfigureAudio({
                mirror_enabled: true,
                mirror_device_id: e.target.value,
              })
            }
          >
            {audioStatus.available_devices.map((dev) => (
              <option key={dev.id} value={dev.id}>
                {dev.is_default ? `★ ${dev.name}` : dev.name}
              </option>
            ))}
          </select>

          <label className="as-slider-row">
            <span>Громкость 2-го: {Math.round(mirVol * 100)}%</span>
            <input
              type="range"
              disabled={!isAuraDriver || !audioStatus.mirror_enabled}
              min={0}
              max={1.3}
              step={0.01}
              value={mirVol}
              onDoubleClick={() => pushLive(monMixer, chMode, inGain, 1.0)}
              onChange={(e) => pushLive(monMixer, chMode, inGain, Number(e.target.value))}
            />
          </label>
        </div>
      </div>

      {/* Секция 3: Вход (Внешняя звуковая карта / Loopback + Живой мониторинг) */}
      <div className={`as-card ${!isAuraDriver ? 'as-dim' : ''}`}>
        <div className="as-card-hdr">
          <label className="as-check">
            <input
              type="checkbox"
              disabled={!isAuraDriver}
              checked={audioStatus.input_enabled}
              onChange={(e) => onConfigureAudio({ input_enabled: e.target.checked })}
            />
            <span>🎙 Вход (Гитара / Микрофон / Внешняя карта)</span>
          </label>

          <div className="as-hdr-checks">
            <label className="as-check" title="Запись звука из браузера/Windows (WASAPI Loopback)">
              <input
                type="checkbox"
                disabled={!isAuraDriver}
                checked={audioStatus.input_loopback}
                onChange={(e) =>
                  onConfigureAudio({ input_enabled: true, input_loopback: e.target.checked })
                }
              />
              <span>Loopback</span>
            </label>
            <label className="as-check" title="Exclusive режим только для входной карты">
              <input
                type="checkbox"
                disabled={!isAuraDriver || audioStatus.input_loopback}
                checked={audioStatus.input_exclusive}
                onChange={(e) =>
                  onConfigureAudio({ input_enabled: true, input_exclusive: e.target.checked })
                }
              />
              <span>Exclusive In</span>
            </label>
          </div>
        </div>

        <div className="as-in-grid">
          <select
            className="as-select"
            disabled={!isAuraDriver || !audioStatus.input_enabled}
            value={audioStatus.input_device_id}
            onChange={(e) =>
              onConfigureAudio({
                input_enabled: true,
                input_device_id: e.target.value,
              })
            }
          >
            {inputChoices.map((dev) => (
              <option key={dev.id} value={dev.id}>
                {dev.is_default ? '★ ' : ''}
                {dev.name} ({dev.sample_rate}Hz)
              </option>
            ))}
          </select>

          <select
            className="as-select"
            disabled={!isAuraDriver}
            value={chMode}
            onChange={(e) => pushLive(monMixer, Number(e.target.value), inGain, mirVol)}
            title="Какие каналы брать со входа"
          >
            <option value={0}>Stereo (In 1 + 2)</option>
            <option value={1}>Mono In 1 (Left → L+R)</option>
            <option value={2}>Mono In 2 (Right → L+R)</option>
          </select>

          <select
            className="as-select"
            disabled={!isAuraDriver}
            value={monMixer === null ? -1 : monMixer}
            onChange={(e) => {
              const v = Number(e.target.value);
              pushLive(v < 0 ? null : v, chMode, inGain, mirVol);
            }}
            title="Слышать вход через эффекты выбранного канала микшера"
          >
            <option value={-1}>Мониторинг: Off</option>
            <option value={0}>Мониторинг → Master</option>
            {mixerTracks
              .filter((m) => m.id > 0)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  Мониторинг → {m.name}
                </option>
              ))}
          </select>
        </div>

        <div className="as-in-bottom">
          <label className="as-slider-row" style={{ width: 205 }}>
            <span>Input Gain: {Math.round(inGain * 100)}%</span>
            <input
              type="range"
              disabled={!isAuraDriver}
              min={0}
              max={2.5}
              step={0.02}
              value={inGain}
              onDoubleClick={() => pushLive(monMixer, chMode, 1.0, mirVol)}
              onChange={(e) => pushLive(monMixer, chMode, Number(e.target.value), mirVol)}
            />
          </label>

          <div className="as-in-meters">
            <div className="as-meter-row">
              <span>L</span>
              <div className="as-meter-track">
                <div
                  className="as-meter-fill"
                  style={{ width: `${toMeterPct(meters.input_peak_l).toFixed(1)}%` }}
                />
              </div>
              <span className="as-meter-db">{formatDb(meters.input_peak_l)}</span>
            </div>
            <div className="as-meter-row">
              <span>R</span>
              <div className="as-meter-track">
                <div
                  className="as-meter-fill"
                  style={{ width: `${toMeterPct(meters.input_peak_r).toFixed(1)}%` }}
                />
              </div>
              <span className="as-meter-db">{formatDb(meters.input_peak_r)}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Секция 4: Аппаратный MIDI контроллер */}
      <div className="as-card">
        <div className="as-card-hdr">
          <span>🎹 Аппаратный MIDI-вход</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span className="as-mini-meta">
              {midiStatus?.last_event || 'Ожидание нот...'}
            </span>
            <button className="as-chip" onClick={onRefreshMidi} title="Обновить список MIDI">
              ↻ Обновить
            </button>
          </div>
        </div>

        <div className="as-grid-2">
          <select
            className="as-select"
            value={midiStatus?.selected_port ?? ''}
            onChange={(e) => onSelectMidiPort(e.target.value ? e.target.value : null)}
          >
            <option value="">
              ★ Все MIDI-устройства ({midiStatus?.available_ports.length ?? 0})
            </option>
            {(midiStatus?.available_ports ?? []).map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>

          <div className="as-sub-info" style={{ display: 'flex', alignItems: 'center' }}>
            {midiStatus && midiStatus.available_ports.length > 0 ? (
              <span>
                Подключено устройств: <b>{midiStatus.available_ports.length}</b> · Sustain CC64
                поддерживается
              </span>
            ) : (
              <span>MIDI-контроллеры не обнаружены (клавиатура ПК всегда активна по Ctrl+T)</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}