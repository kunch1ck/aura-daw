import { useEffect, useRef, useState } from 'react';
import { subscribeTelemetry } from '../state/telemetryBus';
import type { ChannelInfo, DragPayload, MixerRoute, MixerTrackInfo } from '../types/audio';

interface MixerProps {
  tracks: MixerTrackInfo[];
  channels: ChannelInfo[];
  selectedMixerId: number;
  activeDrag: DragPayload | null;
  onSelectMixer: (id: number) => void;
  onUpdateMixerTrack: (track: MixerTrackInfo, patch: Partial<MixerTrackInfo>) => void;
  onAddMixerTrack: (isSend: boolean) => void;
  onDeleteMixerTrack: (mixerId: number) => void;
  onUpdateMixerRoutes: (mixerId: number, routes: MixerRoute[]) => void;
  onOpenFxGui: (instanceId: number) => void;
  onToggleFxBypass: (instanceId: number, bypass: boolean) => void;
  onMoveFx: (mixerId: number, fromIdx: number, toIdx: number) => void;
  onReplaceFx: (
    mixerId: number,
    replaceIdx: number,
    plug: Extract<DragPayload, { kind: 'plugin' }>
  ) => void;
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
  onAddMixerTrack,
  onDeleteMixerTrack,
  onUpdateMixerRoutes,
  onOpenFxGui,
  onToggleFxBypass,
  onMoveFx,
  onReplaceFx,
  onRemoveFx,
  onDropPluginOnMixer,
}: MixerProps) {
  const meterRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [hoveredMixerId, setHoveredMixerId] = useState<number | null>(null);
  const [hoverSlotIdx, setHoverSlotIdx] = useState<number | 'append' | null>(null);

  const [draggingFxIdx, setDraggingFxIdx] = useState<number | null>(null);
  const [reorderTargetIdx, setReorderTargetIdx] = useState<number | null>(null);

  const dwellTimerRef = useRef<number | null>(null);

  const isDraggingFx = activeDrag?.kind === 'plugin' && !activeDrag.isInstrument;

  useEffect(() => {
    if (!isDraggingFx) {
      setHoveredMixerId(null);
      setHoverSlotIdx(null);
      if (dwellTimerRef.current !== null) {
        clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
    }
  }, [isDraggingFx]);

  useEffect(() => {
    if (draggingFxIdx === null) return;
    const onWinUp = () => {
      setDraggingFxIdx(null);
      setReorderTargetIdx(null);
    };
    window.addEventListener('mouseup', onWinUp);
    return () => window.removeEventListener('mouseup', onWinUp);
  }, [draggingFxIdx]);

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
    dwellTimerRef.current = window.setTimeout(() => {
      onSelectMixer(mixerId);
    }, 220);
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
  const incomingTracks = tracks.filter(
    (t) => t.id !== selectedMixerId && (t.routes ?? []).some((r) => r.enabled && r.target_id === selectedMixerId)
  );

  const selectedRoutes = selectedTrack?.routes ?? [];
  const availableTargets = tracks.filter(
    (t) =>
      selectedTrack &&
      t.id !== selectedTrack.id &&
      !selectedRoutes.some((r) => r.target_id === t.id)
  );

  const beginFxReorderDrag = (e: React.MouseEvent, idx: number) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button')) return;
    const startY = e.clientY;
    let started = false;

    const onMove = (ev: MouseEvent) => {
      if (!started && Math.abs(ev.clientY - startY) >= 5) {
        started = true;
        setDraggingFxIdx(idx);
        setReorderTargetIdx(idx);
      }
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  };

  const renderRouteBadge = (mt: MixerTrackInfo) => {
    if (mt.id === 0) return 'OUT';
    const enabled = (mt.routes ?? []).filter((r) => r.enabled);
    if (enabled.length === 0) return '—';
    const first = tracks.find((t) => t.id === enabled[0].target_id);
    const short =
      enabled[0].target_id === 0
        ? 'M'
        : first?.is_send
          ? `S${first.name.replace(/\D+/g, '') || first.id}`
          : `${enabled[0].target_id}`;
    return enabled.length > 1 ? `→${short}+${enabled.length - 1}` : `→${short}`;
  };

  return (
    <div className="mixer-unified">
      <div className="mixer-strips-scroll">
        {tracks.map((mt) => {
          const selected = mt.id === selectedMixerId;
          const isMaster = mt.id === 0;
          const isSend = Boolean(mt.is_send);
          const isDropTarget = isDraggingFx && hoveredMixerId === mt.id;

          return (
            <div
              key={mt.id}
              className={`mixer-strip ${selected ? 'selected' : ''} ${
                isMaster ? 'master' : ''
              } ${isSend ? 'send-track' : ''} ${isDropTarget ? 'drop-highlight' : ''}`}
              onClick={() => onSelectMixer(mt.id)}
              onMouseEnter={() => handleStripEnter(mt.id)}
              onMouseLeave={handleStripLeave}
              onMouseUp={(e) => {
                if (e.button === 0 && isDraggingFx && activeDrag?.kind === 'plugin') {
                  onSelectMixer(mt.id);
                  onDropPluginOnMixer(mt.id, activeDrag);
                  setHoveredMixerId(null);
                }
              }}
            >
              <div className="mixer-head" style={{ borderTopColor: mt.color }}>
                <div className="mixer-title-row">
                  <span className="mixer-name">{mt.name}</span>
                  {!isMaster && tracks.length > 2 && (
                    <button
                      className="mixer-del-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteMixerTrack(mt.id);
                      }}
                      title={`Удалить ${mt.name}`}
                    >
                      ✕
                    </button>
                  )}
                </div>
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
                {Array.from({ length: Math.max(4, Math.min(6, mt.fx_chain.length)) }, (_, i) => {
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

              <div className="mixer-route-pill" title="Маршрут выхода">
                {isSend && <span className="send-tag">SND</span>}
                <span>{renderRouteBadge(mt)}</span>
              </div>
            </div>
          );
        })}

        <div className="mixer-add-col">
          <button
            className="mixer-add-btn"
            onClick={() => onAddMixerTrack(false)}
            title="Добавить новый Insert канал"
          >
            + Insert
          </button>
          <button
            className="mixer-add-btn send"
            onClick={() => onAddMixerTrack(true)}
            title="Добавить новый Send канал (для общих эффектов/подмешивания)"
          >
            + Send
          </button>
        </div>
      </div>

      {selectedTrack && (
        <aside className="mixer-fx-dock">
          <div className="mixer-fx-hdr">
            <span className="track-dot" style={{ background: selectedTrack.color }} />
            <b>{selectedTrack.name}</b>
            <span className="fx-count-pill">{selectedTrack.fx_chain.length} FX</span>
          </div>

          {(routedChannels.length > 0 || incomingTracks.length > 0) && (
            <div className="mixer-routed-info">
              Вход:{' '}
              {[
                ...routedChannels.map((c) => c.name),
                ...incomingTracks.map((t) => t.name),
              ].join(', ')}
            </div>
          )}

          {selectedTrack.id !== 0 && (
            <div className="mixer-routing-box">
              <div className="routing-hdr">
                <span>Выход / Sends</span>
                {availableTargets.length > 0 && (
                  <select
                    className="route-add-select"
                    value=""
                    onChange={(e) => {
                      const targetId = Number(e.target.value);
                      if (!Number.isFinite(targetId)) return;
                      onUpdateMixerRoutes(selectedTrack.id, [
                        ...selectedRoutes,
                        { target_id: targetId, amount: targetId === 0 ? 1.0 : 0.35, enabled: true },
                      ]);
                    }}
                  >
                    <option value="">+ Send / Bus</option>
                    {availableTargets.map((t) => (
                      <option key={t.id} value={t.id}>
                        → {t.name}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {selectedRoutes.length === 0 ? (
                <div className="route-empty">Не подключен к выходу (добавь Master или Bus)</div>
              ) : (
                <div className="route-list">
                  {selectedRoutes.map((rt) => {
                    const target = tracks.find((t) => t.id === rt.target_id);
                    return (
                      <div key={rt.target_id} className={`route-row ${!rt.enabled ? 'off' : ''}`}>
                        <button
                          className={`power-dot ${rt.enabled ? 'on' : ''}`}
                          onClick={() =>
                            onUpdateMixerRoutes(
                              selectedTrack.id,
                              selectedRoutes.map((r) =>
                                r.target_id === rt.target_id ? { ...r, enabled: !r.enabled } : r
                              )
                            )
                          }
                          title="Вкл/выкл маршрут"
                        />
                        <span className="route-target" title={target?.name ?? 'Target'}>
                          → {target?.name ?? `#${rt.target_id}`}
                        </span>
                        <input
                          type="range"
                          className="route-slider"
                          min={0}
                          max={1.25}
                          step={0.01}
                          value={rt.amount}
                          onDoubleClick={() =>
                            onUpdateMixerRoutes(
                              selectedTrack.id,
                              selectedRoutes.map((r) =>
                                r.target_id === rt.target_id ? { ...r, amount: 1.0 } : r
                              )
                            )
                          }
                          onChange={(e) => {
                            const val = Number(e.target.value);
                            onUpdateMixerRoutes(
                              selectedTrack.id,
                              selectedRoutes.map((r) =>
                                r.target_id === rt.target_id ? { ...r, amount: val } : r
                              )
                            );
                          }}
                          title="Уровень подмешивания (2×клик: 100%)"
                        />
                        <span className="route-pct">{Math.round(rt.amount * 100)}%</span>
                        <button
                          className="close-dot"
                          onClick={() =>
                            onUpdateMixerRoutes(
                              selectedTrack.id,
                              selectedRoutes.filter((r) => r.target_id !== rt.target_id)
                            )
                          }
                          title="Отключить маршрут"
                        >
                          ✕
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="mixer-fx-slots">
            {selectedTrack.fx_chain.map((fx, idx) => {
              const isReplaceHover = isDraggingFx && hoverSlotIdx === idx;
              const isReorderHover =
                draggingFxIdx !== null && draggingFxIdx !== idx && reorderTargetIdx === idx;
              const isBeingDragged = draggingFxIdx === idx;

              return (
                <div
                  key={fx.instance_id}
                  className={`mixer-fx-slot ${fx.bypass ? 'bypassed' : ''} ${
                    isReplaceHover ? 'drop-highlight' : ''
                  } ${isReorderHover ? 'fx-reorder-target' : ''} ${
                    isBeingDragged ? 'fx-dragging' : ''
                  }`}
                  onMouseDown={(e) => beginFxReorderDrag(e, idx)}
                  onMouseEnter={() => {
                    if (isDraggingFx) setHoverSlotIdx(idx);
                    if (draggingFxIdx !== null) setReorderTargetIdx(idx);
                  }}
                  onMouseLeave={() => {
                    if (isDraggingFx) setHoverSlotIdx((v) => (v === idx ? null : v));
                  }}
                  onMouseUp={(e) => {
                    if (e.button !== 0) return;
                    if (isDraggingFx && activeDrag?.kind === 'plugin') {
                      e.stopPropagation();
                      setHoverSlotIdx(null);
                      onReplaceFx(selectedTrack.id, idx, activeDrag);
                      return;
                    }
                    if (draggingFxIdx !== null && draggingFxIdx !== idx) {
                      e.stopPropagation();
                      onMoveFx(selectedTrack.id, draggingFxIdx, idx);
                      setDraggingFxIdx(null);
                      setReorderTargetIdx(null);
                    }
                  }}
                  onWheel={(e) => {
                    if (selectedTrack.fx_chain.length < 2) return;
                    e.stopPropagation();
                    const dir = e.deltaY < 0 ? -1 : 1;
                    const nextIdx = idx + dir;
                    if (nextIdx >= 0 && nextIdx < selectedTrack.fx_chain.length) {
                      onMoveFx(selectedTrack.id, idx, nextIdx);
                    }
                  }}
                  title="Колёсико или перетаскивание: сменить позицию · Дроп нового плагина: заменить"
                >
                  <span className="fx-drag-grip">⋮⋮</span>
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
                    {isReplaceHover
                      ? `⇄ Заменить на: ${activeDrag?.kind === 'plugin' ? activeDrag.name : ''}`
                      : `${idx + 1}. ${fx.name}`}
                  </button>
                  <button
                    className="close-dot"
                    onClick={() => onRemoveFx(fx.instance_id)}
                    title="Удалить эффект"
                  >
                    ✕
                  </button>
                </div>
              );
            })}

            <div
              className={`mixer-fx-add-zone ${
                isDraggingFx && hoverSlotIdx === 'append' ? 'drop-highlight' : ''
              }`}
              onMouseEnter={() => isDraggingFx && setHoverSlotIdx('append')}
              onMouseLeave={() => setHoverSlotIdx((v) => (v === 'append' ? null : v))}
              onMouseUp={(e) => {
                if (e.button === 0 && isDraggingFx && activeDrag?.kind === 'plugin') {
                  e.stopPropagation();
                  setHoverSlotIdx(null);
                  onDropPluginOnMixer(selectedTrack.id, activeDrag);
                }
              }}
            >
              {isDraggingFx
                ? `+ Добавить «${activeDrag?.kind === 'plugin' ? activeDrag.name : ''}» в конец`
                : '+ Перетащи FX сюда (без лимита)'}
            </div>
          </div>
        </aside>
      )}
    </div>
  );
}