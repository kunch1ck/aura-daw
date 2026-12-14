import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import type { ChannelInfo, DragPayload, MixerTrackInfo } from '../types/audio';

interface MixerProps {
  tracks: MixerTrackInfo[];
  channels: ChannelInfo[];
  selectedMixerId: number;
  activeDrag: DragPayload | null;
  onSelectMixer: (id: number) => void;
  onUpdateMixerTrack: (track: MixerTrackInfo, patch: Partial<MixerTrackInfo>) => void;
  onOpenFxGui: (instanceId: number) => void;
  onToggleFxBypass: (instanceId: number, bypass: boolean) => void;
  onRemoveFx: (instanceId: number) => void;
  onDropPluginOnMixer: (
    mixerId: number,
    plug: Extract<DragPayload, { kind: 'plugin' }>
  ) => void;
}

function gainToDb(vol: number): string {
  if (vol <= 0.005) return '-∞';
  const db = 20 * Math.log10(vol);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)}`;
}

export function Mixer({
  tracks,
  channels,
  selectedMixerId,
  activeDrag,
  onSelectMixer,
  onUpdateMixerTrack,
  onOpenFxGui,
  onToggleFxBypass,
  onRemoveFx,
  onDropPluginOnMixer,
}: MixerProps) {
  const meterRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [hoveredMixerId, setHoveredMixerId] = useState<number | null>(null);
  const [dockDropHover, setDockDropHover] = useState(false);
  const dwellTimerRef = useRef<number | null>(null);

  const isDraggingFx = activeDrag?.kind === 'plugin' && !activeDrag.isInstrument;

  useEffect(() => {
    if (!isDraggingFx) {
      setHoveredMixerId(null);
      setDockDropHover(false);
      if (dwellTimerRef.current !== null) {
        clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
    }
  }, [isDraggingFx]);

  useEffect(() => {
    return subscribeTelemetry((data) => {
      for (let i = 0; i < meterRefs.current.length; i++) {
        const el = meterRefs.current[i];
        if (el && i < data.mixerPeaks.length) {
          const pct = Math.min(100, data.mixerPeaks[i] * 100);
          el.style.height = `${pct.toFixed(1)}%`;
        }
      }
    });
  }, []);

  const handleStripEnter = (mixerId: number) => {
    if (!isDraggingFx) return;
    setHoveredMixerId(mixerId);
    if (dwellTimerRef.current !== null) clearTimeout(dwellTimerRef.current);
    // При задержке курсора с эффектом на инсерте (250 мс) автоматически открываем его FX-слоты!
    dwellTimerRef.current = window.setTimeout(() => {
      onSelectMixer(mixerId);
    }, 250);
  };

  const handleStripLeave = () => {
    setHoveredMixerId(null);
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  };

  const selectedTrack = tracks.find((t) => t.id === selectedMixerId) ?? tracks[0];
  const routedChannels = channels.filter((c) => c.mixer_track === selectedMixerId);

  return (
    <div className="mixer-unified">
      <div className="mixer-strips-scroll">
        {tracks.map((mt) => {
          const selected = mt.id === selectedMixerId;
          const isMaster = mt.id === 0;
          const isDropTarget = isDraggingFx && hoveredMixerId === mt.id;

          return (
            <div
              key={mt.id}
              className={`mixer-strip ${selected ? 'selected' : ''} ${
                isMaster ? 'master' : ''
              } ${isDropTarget ? 'drop-highlight' : ''}`}
              onClick={() => onSelectMixer(mt.id)}
              onMouseEnter={() => handleStripEnter(mt.id)}
              onMouseLeave={handleStripLeave}
              onMouseUp={() => {
                if (isDraggingFx && activeDrag?.kind === 'plugin') {
                  onSelectMixer(mt.id);
                  onDropPluginOnMixer(mt.id, activeDrag);
                  setHoveredMixerId(null);
                }
              }}
            >
              <div className="mixer-head" style={{ borderTopColor: mt.color }}>
                <span className="mixer-name">{mt.name}</span>
                <span className="mixer-db">{gainToDb(mt.volume)} dB</span>
              </div>

              <input
                type="range"
                className="mixer-pan"
                min={-1}
                max={1}
                step={0.05}
                value={mt.pan}
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onUpdateMixerTrack(mt, { pan: 0 });
                }}
                onChange={(e) => onUpdateMixerTrack(mt, { pan: Number(e.target.value) })}
                title={`Pan: ${Math.round(mt.pan * 100)} (2×клик: сброс)`}
              />

              <div className="mixer-fader-area">
                <div className="mixer-meter-bg">
                  <div
                    ref={(el) => {
                      meterRefs.current[mt.id] = el;
                    }}
                    className="mixer-meter-fill"
                  />
                </div>

                <input
                  type="range"
                  className="mixer-fader"
                  min={0}
                  max={1.3}
                  step={0.01}
                  value={mt.volume}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onUpdateMixerTrack(mt, { volume: 1.0 });
                  }}
                  onChange={(e) => onUpdateMixerTrack(mt, { volume: Number(e.target.value) })}
                />
              </div>

              <div className="mixer-fx-leds">
                {Array.from({ length: 4 }, (_, i) => {
                  const fx = mt.fx_chain[i];
                  return (
                    <span
                      key={i}
                      className={`fx-led ${fx ? (fx.bypass ? 'off' : 'on') : ''}`}
                    />
                  );
                })}
              </div>

              <div className="mixer-btns">
                <button
                  className={`ms-btn mute ${mt.mute ? 'active' : ''}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onUpdateMixerTrack(mt, { mute: !mt.mute });
                  }}
                >
                  M
                </button>
                {!isMaster && (
                  <button
                    className={`ms-btn solo ${mt.solo ? 'active' : ''}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUpdateMixerTrack(mt, { solo: !mt.solo });
                    }}
                  >
                    S
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {selectedTrack && (
        <aside
          className={`mixer-fx-dock ${isDraggingFx && dockDropHover ? 'drop-highlight' : ''}`}
          onMouseEnter={() => isDraggingFx && setDockDropHover(true)}
          onMouseLeave={() => setDockDropHover(false)}
          onMouseUp={() => {
            if (isDraggingFx && activeDrag?.kind === 'plugin') {
              onDropPluginOnMixer(selectedTrack.id, activeDrag);
              setDockDropHover(false);
            }
          }}
        >
          <div className="mixer-fx-hdr">
            <span className="track-dot" style={{ background: selectedTrack.color }} />
            <b>{selectedTrack.name} · FX Slots</b>
          </div>

          {routedChannels.length > 0 && (
            <div className="mixer-routed-info">
              Вход: {routedChannels.map((c) => c.name).join(', ')}
            </div>
          )}

          <div className="mixer-fx-slots">
            {selectedTrack.fx_chain.length === 0 ? (
              <div className="empty-hint">
                {isDraggingFx
                  ? 'Отпусти эффект сюда, чтобы повесить на этот канал!'
                  : 'Перетащи эффект из Plugins сюда или на нужный инсерт слева.'}
              </div>
            ) : (
              selectedTrack.fx_chain.map((fx, idx) => (
                <div
                  key={fx.instance_id}
                  className={`mixer-fx-slot ${fx.bypass ? 'bypassed' : ''}`}
                >
                  <button
                    className={`power-dot ${!fx.bypass ? 'on' : ''}`}
                    onClick={() => onToggleFxBypass(fx.instance_id, !fx.bypass)}
                    title="Вкл/Выкл эффект"
                  />
                  <button
                    className="mixer-fx-name"
                    onClick={() => onOpenFxGui(fx.instance_id)}
                    title="Открыть окно эффекта"
                  >
                    {idx + 1}. {fx.name}
                  </button>
                  <button
                    className="close-dot"
                    onClick={() => onRemoveFx(fx.instance_id)}
                    title="Удалить эффект"
                  >
                    ✕
                  </button>
                </div>
              ))
            )}
          </div>
        </aside>
      )}
    </div>
  );
}