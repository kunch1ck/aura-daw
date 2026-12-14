import { SpatialReverbCard, VisualEqCard } from './VisualEffects';
import type { EqBand, MixerTrackInfo } from '../types/audio';

interface DeviceRackProps {
  mixerTrack: MixerTrackInfo | undefined;
  onAddBuiltinFx: (mixerId: number, kind: 'eq' | 'reverb') => void;
  onUpdateEq: (instanceId: number, bands: EqBand[]) => void;
  onUpdateReverb: (instanceId: number, size: number, mix: number, damp: number) => void;
  onOpenGui: (id: number) => void;
  onToggleBypass: (id: number, bypass: boolean) => void;
  onRemove: (id: number) => void;
}

export function DeviceRack({
  mixerTrack,
  onAddBuiltinFx,
  onUpdateEq,
  onUpdateReverb,
  onOpenGui,
  onToggleBypass,
  onRemove,
}: DeviceRackProps) {
  if (!mixerTrack) {
    return <div className="empty-hint">Выбери канал в Микшере (F9)</div>;
  }

  return (
    <div className="rack-inner">
      <div className="rack-track-banner">
        <div className="rack-banner-left">
          <span className="track-dot" style={{ background: mixerTrack.color }} />
          <span>
            Mixer FX Chain: <b>{mixerTrack.name}</b>
          </span>
        </div>

        <div className="rack-add-fx">
          <button
            className="mini-action-btn"
            onClick={() => onAddBuiltinFx(mixerTrack.id, 'eq')}
          >
            + Visual EQ
          </button>
          <button
            className="mini-action-btn"
            onClick={() => onAddBuiltinFx(mixerTrack.id, 'reverb')}
          >
            + Spatial Reverb
          </button>
        </div>
      </div>

      <div className="rack-cards">
        {mixerTrack.fx_chain.length === 0 ? (
          <div className="empty-fx-slot">
            Сюда вешаются только эффекты (EQ, Reverb, FabFilter и т.д.). Синтезаторы добавляются в Pattern Matrix (F6).
          </div>
        ) : (
          mixerTrack.fx_chain.map((dev) => {
            if (dev.config.kind === 'VisualEq') {
              return (
                <VisualEqCard
                  key={dev.instance_id}
                  instanceId={dev.instance_id}
                  name={dev.name}
                  bypass={dev.bypass}
                  bands={dev.config.bands}
                  onChangeBands={onUpdateEq}
                  onToggleBypass={onToggleBypass}
                  onRemove={onRemove}
                />
              );
            }

            if (dev.config.kind === 'SpatialReverb') {
              return (
                <SpatialReverbCard
                  key={dev.instance_id}
                  instanceId={dev.instance_id}
                  name={dev.name}
                  bypass={dev.bypass}
                  size={dev.config.size}
                  mix={dev.config.mix}
                  damp={dev.config.damp}
                  onChange={onUpdateReverb}
                  onToggleBypass={onToggleBypass}
                  onRemove={onRemove}
                />
              );
            }

            return (
              <div
                key={dev.instance_id}
                className={`device-card external ${dev.bypass ? 'bypassed' : ''}`}
              >
                <div className="device-head">
                  <span className="device-title" title={dev.name}>
                    {dev.name}
                  </span>
                  <div className="device-actions">
                    <button
                      className={`power-dot ${!dev.bypass ? 'on' : ''}`}
                      onClick={() => onToggleBypass(dev.instance_id, !dev.bypass)}
                      title="Bypass"
                    />
                    <button
                      className="close-dot"
                      onClick={() => onRemove(dev.instance_id)}
                      title="Удалить эффект"
                    >
                      ✕
                    </button>
                  </div>
                </div>

                <div className="device-body">
                  <div className="device-tag">CLAP · AUDIO FX</div>
                  <button className="open-ui-btn" onClick={() => onOpenGui(dev.instance_id)}>
                    Open Effect UI
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}