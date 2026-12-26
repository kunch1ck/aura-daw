mod audio;
mod plugins;

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use tauri::{Emitter, Manager};

use plugins::clap_host::DiscoveredPlugin;
use plugins::win32_window::{
    self, PluginGuiInfo, PluginViewportLayoutDto, RectDto,
};
use plugins::{scan_all_plugins, AnyMainPlugin};

use audio::auto_gain::{analyze_beat_auto_mix, AutoGainRole};
use audio::decoder::{is_supported_audio_ext, DecodedAudio, SampleCache};
use audio::engine::{build_starter_arrangement, AudioConfigRequest, AudioEngine};
use audio::midi::{MidiManager, MidiStatusDto};

use audio::modulation::{ChannelStripConfig, ModTargetKind, ModWireDto};
use audio::protocol::{
    ArrangementSnapshot, AudioClipDto, AudioCommand, AudioConfigStatus, AudioLiveMeters,
    AudioPreviewDto, AutomationClipDto, AutomationTarget, BuiltinSource, ChannelDto,
    DeviceConfigDto, FxDeviceDto, LastTouchedDto, MediaEntryDto, MixerRouteDto, MixerTrackDto,
    PatternData, PianoNote, PlaylistClip, PlaylistLaneDto, ProjectSnapshotDto, RecordingPollDto,
    RtAudioClip, TrackDevice, MAX_CHANNELS, MAX_MIXER_TRACKS,
};
use audio::recorder::{RecCtrlMsg, RecorderManager};
use audio::time_stretch::{
    apply_precomputed_fx, AuraStretchStream, DeclickMode, SampleSettingsDto, TimeStretchMode,
};

pub fn run_scan_worker() {
    plugins::run_scan_worker();
}

fn media_folders_path() -> Option<PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    Some(PathBuf::from(appdata).join("aura-daw").join("media_folders.json"))
}

fn load_saved_media_folders() -> Vec<String> {
    if let Some(p) = media_folders_path() {
        if let Ok(raw) = std::fs::read_to_string(p) {
            if let Ok(list) = serde_json::from_str::<Vec<String>>(&raw) {
                return list;
            }
        }
    }
    let mut defaults = Vec::new();
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let music = PathBuf::from(&profile).join("Music");
        if music.exists() {
            defaults.push(music.to_string_lossy().into_owned());
        }
    }
    defaults
}

fn save_media_folders(folders: &[String]) {
    let Some(p) = media_folders_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string_pretty(folders) {
        let _ = std::fs::write(p, json);
    }
}

fn has_routing_cycle(
    tracks: &[MixerTrackDto],
    source_id: usize,
    new_routes: &[MixerRouteDto],
) -> bool {
    let mut adj: Vec<Vec<usize>> = tracks
        .iter()
        .map(|t| {
            let rs = if t.id == source_id {
                new_routes
            } else {
                t.routes.as_slice()
            };
            rs.iter()
                .filter(|r| r.enabled && r.target_id < tracks.len())
                .map(|r| r.target_id)
                .collect()
        })
        .collect();

    let mut visited = vec![false; adj.len()];
    let mut q = VecDeque::new();
    for &nxt in &adj[source_id] {
        if nxt == source_id {
            return true;
        }
        if nxt > 0 && !visited[nxt] {
            visited[nxt] = true;
            q.push_back(nxt);
        }
    }
    while let Some(u) = q.pop_front() {
        for &v in &adj[u] {
            if v == source_id {
                return true;
            }
            if v > 0 && !visited[v] {
                visited[v] = true;
                q.push_back(v);
            }
        }
    }
    let _ = &mut adj;
    false
}

struct ProjectState {
    inner: Mutex<ProjectSnapshotDto>,
    next_clip_id: AtomicU64,
    media_folders: Mutex<Vec<String>>,
    current_project_path: Mutex<Option<String>>,
    processed_samples: Mutex<HashMap<(String, u64), Arc<DecodedAudio>>>,
}

impl ProjectState {
    fn new() -> Self {
        let arr = build_starter_arrangement();
        let channels = vec![
            ChannelDto {
                id: 0,
                name: "Kick".into(),
                color: "#f97316".into(),
                source: BuiltinSource::Kick,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                instrument_format: None,
                instrument_path: None,
                instrument_plugin_id: None,
                instrument_state_b64: None,
                default_note: 36,
                mixer_track: 1,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
                sample_settings: SampleSettingsDto::default(),
            },
            ChannelDto {
                id: 1,
                name: "Snare / Clap".into(),
                color: "#eab308".into(),
                source: BuiltinSource::Snare,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                instrument_format: None,
                instrument_path: None,
                instrument_plugin_id: None,
                instrument_state_b64: None,
                default_note: 38,
                mixer_track: 2,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
                sample_settings: SampleSettingsDto::default(),
            },
            ChannelDto {
                id: 2,
                name: "Closed Hat".into(),
                color: "#22d3ee".into(),
                source: BuiltinSource::ClosedHat,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                instrument_format: None,
                instrument_path: None,
                instrument_plugin_id: None,
                instrument_state_b64: None,
                default_note: 42,
                mixer_track: 3,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
                sample_settings: SampleSettingsDto::default(),
            },
            ChannelDto {
                id: 3,
                name: "Open Hat".into(),
                color: "#38bdf8".into(),
                source: BuiltinSource::OpenHat,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                instrument_format: None,
                instrument_path: None,
                instrument_plugin_id: None,
                instrument_state_b64: None,
                default_note: 46,
                mixer_track: 4,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
                sample_settings: SampleSettingsDto::default(),
            },
            ChannelDto {
                id: 4,
                name: "Aura Synth".into(),
                color: "#a855f7".into(),
                source: BuiltinSource::MiniSynth,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                instrument_format: None,
                instrument_path: None,
                instrument_plugin_id: None,
                instrument_state_b64: None,
                default_note: 48,
                mixer_track: 5,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
                sample_settings: SampleSettingsDto::default(),
            },
        ];

        let mix_colors = [
            "#22d3ee", "#f97316", "#eab308", "#22d3ee", "#38bdf8", "#a855f7", "#10b981", "#ec4899",
            "#6366f1", "#14b8a6", "#f43f5e", "#8b5cf6", "#0ea5e9", "#84cc16", "#f59e0b", "#ef4444", "#94a3b8",
        ];

        let mut mixer_tracks = Vec::with_capacity(19);
        for id in 0..19 {
            let is_send = id == 17 || id == 18;
            let mut strip = ChannelStripConfig::default();
            if id == 1 {
                strip.sidechain.source_mixer = 2;
            }
            mixer_tracks.push(MixerTrackDto {
                id,
                name: if id == 0 {
                    "Master".into()
                } else if is_send {
                    format!("Send {}", id - 16)
                } else {
                    format!("Insert {id}")
                },
                color: if is_send {
                    "#a855f7".into()
                } else {
                    mix_colors[id % mix_colors.len()].into()
                },
                is_send,
                volume: 1.0,
                pan: 0.0,
                mute: false,
                solo: false,
                routes: if id == 0 {
                    vec![]
                } else {
                    vec![MixerRouteDto {
                        target_id: 0,
                        amount: 1.0,
                        enabled: true,
                    }]
                },
                fx_chain: vec![],
                strip,
                arm: false,
                monitor_mode: 0,
                input_source: 0,
                auto_gain_enabled: true,
                auto_gain_role: AutoGainRole::Auto,
            });
        }

        Self {
            inner: Mutex::new(ProjectSnapshotDto {
                bpm: 128.0,
                channels,
                mixer_tracks,
                patterns: arr.patterns,
                clips: arr.clips,
                audio_clips: vec![],
                automation_clips: vec![],
                active_pattern_id: 0,
                song_mode: true,
                mod_wires: vec![],
                loop_enabled: false,
                loop_start: 0.0,
                loop_end: 4.0,
                auto_gain_master: false,
                playlist_lanes: vec![],
            }),
            next_clip_id: AtomicU64::new(100),
            media_folders: Mutex::new(load_saved_media_folders()),
            current_project_path: Mutex::new(None),
            processed_samples: Mutex::new(HashMap::new()),
        }
    }

    fn resolve_processed_sample(
        &self,
        samples: &SampleCache,
        path: &str,
        settings: &SampleSettingsDto,
    ) -> Result<Arc<DecodedAudio>, String> {
        let raw = samples.get_or_decode(path)?;
        if settings.precomputed.is_identity() && settings.declick_mode == DeclickMode::None {
            return Ok(raw);
        }
        let key = (
            raw.path.clone(),
            settings.precomputed.hash_key(settings.declick_mode),
        );
        if let Some(cached) = self.processed_samples.lock().unwrap().get(&key) {
            return Ok(Arc::clone(cached));
        }
        let processed = apply_precomputed_fx(&raw, &settings.precomputed, settings.declick_mode);
        self.processed_samples
            .lock()
            .unwrap()
            .insert(key, Arc::clone(&processed));
        Ok(processed)
    }

    fn sync_arrangement_to_audio(
        &self,
        audio: &AudioEngine,
        samples: &SampleCache,
        snap: &ProjectSnapshotDto,
    ) {
        let bpm = snap.bpm.max(20.0) as f64;
        let rt_audio_clips: Vec<RtAudioClip> = snap
            .audio_clips
            .iter()
            .filter_map(|ac| {
                self.resolve_processed_sample(samples, &ac.file_path, &ac.sample_settings)
                    .ok()
                    .map(|decoded| {
                        let gid = if ac.group_id != 0 { ac.group_id } else { ac.id };
                        let stretch = if ac.sample_settings.stretch_mode != TimeStretchMode::Resample
                        {
                            Some(AuraStretchStream::new())
                        } else {
                            None
                        };
                        RtAudioClip {
                            group_id: gid,
                            lane: ac.lane,
                            start_beat: ac.start_beat,
                            duration_beats: ac.duration_beats,
                            offset_beats: ac.offset_beats.max(0.0),
                            duration_secs: (ac.duration_beats * 60.0 / bpm).max(0.01),
                            offset_secs: (ac.offset_beats.max(0.0) * 60.0 / bpm).max(0.0),
                            mixer_track: ac.mixer_track,
                            volume: ac.volume,
                            pitch_cents: ac.pitch_cents,
                            sample_settings: ac.sample_settings,
                            audio: decoded,
                            stretch,
                            stretch_primed: false,
                        }
                    })
            })
            .collect();

        audio.send_command(AudioCommand::SetArrangement(Box::new(ArrangementSnapshot {
            patterns: snap.patterns.clone(),
            clips: snap.clips.clone(),
            audio_clips: rt_audio_clips,
            automation_clips: snap.automation_clips.clone(),
        })));
    }
}

struct PluginRegistry {
    next_id: AtomicU64,
    loaded: Mutex<HashMap<u64, AnyMainPlugin>>,
    names: Mutex<HashMap<u64, String>>,
    last_touched: Mutex<Option<LastTouchedDto>>,
}

unsafe impl Send for PluginRegistry {}
unsafe impl Sync for PluginRegistry {}

impl PluginRegistry {
    fn new() -> Self {
        Self {
            next_id: AtomicU64::new(2000),
            loaded: Mutex::new(HashMap::new()),
            names: Mutex::new(HashMap::new()),
            last_touched: Mutex::new(None),
        }
    }
}

struct AppState {
    audio: Arc<AudioEngine>,
    plugins: Arc<PluginRegistry>,
    project: Arc<ProjectState>,
    samples: Arc<SampleCache>,
    recorder: Arc<RecorderManager>,
    midi: Arc<MidiManager>,
}

#[tauri::command]
fn get_audio_status(state: tauri::State<'_, AppState>) -> AudioConfigStatus {
    state.audio.get_status()
}

#[tauri::command]
async fn configure_audio(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    req: AudioConfigRequest,
) -> Result<AudioConfigStatus, String> {
    let old_sr = state.audio.current_sample_rate();
    let audio = Arc::clone(&state.audio);
    let status = tauri::async_runtime::spawn_blocking(move || audio.configure_audio(req))
        .await
        .unwrap_or_else(|_| state.audio.get_status());

    let new_sr = status.sample_rate;
    if status.error.is_none() && new_sr > 0 && new_sr != old_sr {
        state.audio.set_plugins_suspended(true);
        let registry = Arc::clone(&state.plugins);
        let (tx, rx) = mpsc::sync_channel::<()>(1);
        let _ = app.run_on_main_thread(move || {
            if let Ok(map) = registry.loaded.lock() {
                for plug in map.values() {
                    plug.set_sample_rate(new_sr);
                }
            }
            let _ = tx.send(());
        });
        let _ = tauri::async_runtime::spawn_blocking(move || {
            let _ = rx.recv_timeout(Duration::from_secs(2));
        })
        .await;
        state.audio.set_plugins_suspended(false);
    }

    Ok(status)
}

#[tauri::command]
fn set_audio_live_routing(
    state: tauri::State<'_, AppState>,
    input_monitor_mixer: Option<usize>,
    input_channel_mode: usize,
    input_gain: f32,
    mirror_volume: f32,
) {
    state.audio.set_audio_live_routing(
        input_monitor_mixer,
        input_channel_mode,
        input_gain,
        mirror_volume,
    );
}

#[tauri::command]
fn get_audio_live_meters(state: tauri::State<'_, AppState>) -> AudioLiveMeters {
    state.audio.get_live_meters()
}

#[tauri::command]
fn set_playing(state: tauri::State<'_, AppState>, playing: bool) {
    win32_window::set_playing_mirror(playing);
    state.audio.send_command(AudioCommand::SetPlaying(playing));
    if !playing {
        state.recorder.send(RecCtrlMsg::StopAll);
    }
}

#[tauri::command]
fn set_bpm(state: tauri::State<'_, AppState>, bpm: f32) -> ProjectSnapshotDto {
    let clamped = bpm.clamp(20.0, 300.0);
    state.audio.send_command(AudioCommand::SetBpm(clamped));
    let mut proj = state.project.inner.lock().unwrap();
    let old_bpm = proj.bpm.max(20.0) as f64;
    let new_bpm = clamped as f64;
    proj.bpm = clamped;

    if (new_bpm - old_bpm).abs() > 0.001 {
        let ratio = new_bpm / old_bpm;
        for ac in &mut proj.audio_clips {
            if ac.sample_settings.time_beats <= 0.0001 {
                ac.source_beats = (ac.source_beats * ratio).max(0.05);
                ac.duration_beats = (ac.duration_beats * ratio).max(0.05);
                ac.offset_beats = (ac.offset_beats * ratio).max(0.0);
            }
        }
    }
    proj.clone()
}

#[tauri::command]
fn set_master_gain(state: tauri::State<'_, AppState>, gain: f32) {
    state.audio.send_command(AudioCommand::SetMasterGain(gain));
}

#[tauri::command]
fn reset_playhead(state: tauri::State<'_, AppState>) {
    state.audio.send_command(AudioCommand::ResetPlayhead);
}

#[tauri::command]
fn seek_beats(state: tauri::State<'_, AppState>, beat: f64) {
    state.audio.send_command(AudioCommand::SeekBeats(beat));
}

#[tauri::command]
fn set_loop_range(
    state: tauri::State<'_, AppState>,
    enabled: bool,
    start_beat: f64,
    end_beat: f64,
) -> ProjectSnapshotDto {
    let s = start_beat.max(0.0);
    let e = end_beat.max(s + 0.25);
    state.audio.send_command(AudioCommand::SetLoopRange {
        start_beat: s,
        end_beat: e,
        enabled,
    });
    let mut proj = state.project.inner.lock().unwrap();
    proj.loop_enabled = enabled;
    proj.loop_start = s;
    proj.loop_end = e;
    proj.clone()
}

#[tauri::command]
fn set_inspected_mixer(state: tauri::State<'_, AppState>, mixer_id: usize) {
    state.audio.set_inspected_mixer(mixer_id);
}

#[tauri::command]
fn get_project_snapshot(state: tauri::State<'_, AppState>) -> ProjectSnapshotDto {
    state.project.inner.lock().unwrap().clone()
}

#[tauri::command]
fn restore_project_state(
    state: tauri::State<'_, AppState>,
    snapshot: ProjectSnapshotDto,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();

    proj.bpm = snapshot.bpm.clamp(20.0, 300.0);
    proj.song_mode = snapshot.song_mode;
    proj.active_pattern_id = snapshot.active_pattern_id;
    proj.loop_enabled = snapshot.loop_enabled;
    proj.loop_start = snapshot.loop_start.max(0.0);
    proj.loop_end = snapshot.loop_end.max(proj.loop_start + 0.25);
    proj.auto_gain_master = snapshot.auto_gain_master;
    proj.playlist_lanes = snapshot.playlist_lanes;
    proj.patterns = snapshot.patterns;
    proj.clips = snapshot.clips;
    proj.audio_clips = snapshot.audio_clips;
    proj.automation_clips = snapshot.automation_clips;
    proj.mod_wires = snapshot.mod_wires;

    let max_mix = proj.mixer_tracks.len().saturating_sub(1);
    for (idx, ch) in proj.channels.iter_mut().enumerate() {
        if let Some(src_ch) = snapshot.channels.get(idx) {
            ch.name = src_ch.name.clone();
            ch.color = src_ch.color.clone();
            ch.volume = src_ch.volume.clamp(0.0, 1.5);
            ch.pan = src_ch.pan.clamp(-1.0, 1.0);
            ch.mute = src_ch.mute;
            ch.solo = src_ch.solo;
            ch.mixer_track = src_ch.mixer_track.min(max_mix);
            ch.sample_settings = src_ch.sample_settings;
            state.audio.send_command(AudioCommand::SetChannelMix {
                channel_id: ch.id,
                volume: ch.volume,
                pan: ch.pan,
                mute: ch.mute,
                solo: ch.solo,
                mixer_track: ch.mixer_track,
            });
            let stretch_stream = if ch.sample_settings.stretch_mode != TimeStretchMode::Resample {
                Some(Box::new(AuraStretchStream::new()))
            } else {
                None
            };
            state
                .audio
                .send_command(AudioCommand::SetChannelSampleSettings {
                    channel_id: ch.id,
                    settings: ch.sample_settings,
                    stretch_stream,
                });
        }
    }

    let mix_len = proj.mixer_tracks.len();
    for (idx, mt) in proj.mixer_tracks.iter_mut().enumerate() {
        if let Some(src_mt) = snapshot.mixer_tracks.get(idx) {
            mt.name = src_mt.name.clone();
            mt.color = src_mt.color.clone();
            mt.volume = src_mt.volume.clamp(0.0, 1.5);
            mt.pan = src_mt.pan.clamp(-1.0, 1.0);
            mt.mute = src_mt.mute;
            mt.solo = src_mt.solo;
            mt.arm = src_mt.arm;
            mt.monitor_mode = src_mt.monitor_mode.min(2);
            mt.input_source = src_mt.input_source.min(2);
            mt.auto_gain_enabled = src_mt.auto_gain_enabled;
            mt.auto_gain_role = src_mt.auto_gain_role;
            mt.strip = src_mt.strip.clone();
            state.audio.send_command(AudioCommand::SetMixerTrackMix {
                mixer_id: mt.id,
                volume: mt.volume,
                pan: mt.pan,
                mute: mt.mute,
                solo: mt.solo,
            });
            state.audio.send_command(AudioCommand::SetMixerArm {
                mixer_id: mt.id,
                arm: mt.arm,
            });
            state.audio.send_command(AudioCommand::SetMixerMonitor {
                mixer_id: mt.id,
                monitor_mode: mt.monitor_mode,
                input_source: mt.input_source,
            });
            state.audio.send_command(AudioCommand::SetMixerAutoGain {
                mixer_id: mt.id,
                enabled: mt.auto_gain_enabled,
                role: mt.auto_gain_role,
            });
            state.audio.send_command(AudioCommand::SetChannelStrip {
                mixer_id: mt.id,
                config: Box::new(mt.strip.clone()),
            });
            if mt.id > 0 {
                let cleaned: Vec<MixerRouteDto> = src_mt
                    .routes
                    .iter()
                    .filter(|r| r.target_id < mix_len && r.target_id != mt.id)
                    .cloned()
                    .collect();
                mt.routes = cleaned.clone();
                state.audio.send_command(AudioCommand::SetMixerRoutes {
                    mixer_id: mt.id,
                    routes: cleaned,
                });
            }
        }
    }

    state
        .audio
        .send_command(AudioCommand::SetAutoGainMaster(proj.auto_gain_master));
    state.audio.send_command(AudioCommand::SetBpm(proj.bpm));
    state
        .audio
        .send_command(AudioCommand::SetSongMode(proj.song_mode));
    state
        .audio
        .send_command(AudioCommand::SetActivePattern(proj.active_pattern_id));
    state.audio.send_command(AudioCommand::SetLoopRange {
        start_beat: proj.loop_start,
        end_beat: proj.loop_end,
        enabled: proj.loop_enabled,
    });
    state
        .audio
        .send_command(AudioCommand::SetModWires(Box::new(proj.mod_wires.clone())));
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);

    proj.clone()
}

#[tauri::command]
fn set_song_mode(state: tauri::State<'_, AppState>, song_mode: bool) -> ProjectSnapshotDto {
    state.audio.send_command(AudioCommand::SetSongMode(song_mode));
    let mut proj = state.project.inner.lock().unwrap();
    proj.song_mode = song_mode;
    proj.clone()
}

#[tauri::command]
fn select_pattern(state: tauri::State<'_, AppState>, pattern_id: usize) -> ProjectSnapshotDto {
    state
        .audio
        .send_command(AudioCommand::SetActivePattern(pattern_id));
    let mut proj = state.project.inner.lock().unwrap();
    proj.active_pattern_id = pattern_id;
    proj.clone()
}

#[tauri::command]
fn create_pattern(state: tauri::State<'_, AppState>, name: String) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    let new_id = proj.patterns.iter().map(|p| p.id).max().unwrap_or(0) + 1;
    let colors = ["#10b981", "#ec4899", "#eab308", "#38bdf8", "#a855f7", "#f97316"];
    let color = colors[new_id % colors.len()].to_string();

    proj.patterns.push(PatternData {
        id: new_id,
        name,
        color,
        channel_notes: (0..MAX_CHANNELS).map(|_| Vec::new()).collect(),
    });
    proj.active_pattern_id = new_id;
    state.audio.send_command(AudioCommand::SetActivePattern(new_id));
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn delete_pattern(state: tauri::State<'_, AppState>, pattern_id: usize) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if proj.patterns.len() <= 1 {
        return proj.clone();
    }
    proj.patterns.retain(|p| p.id != pattern_id);
    proj.clips.retain(|c| c.pattern_id != pattern_id);
    if proj.active_pattern_id == pattern_id {
        proj.active_pattern_id = proj.patterns[0].id;
        state
            .audio
            .send_command(AudioCommand::SetActivePattern(proj.active_pattern_id));
    }
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn split_pattern_by_channel(
    state: tauri::State<'_, AppState>,
    pattern_id: usize,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    let Some(pat_pos) = proj.patterns.iter().position(|p| p.id == pattern_id) else {
        return proj.clone();
    };
    let old_pat = proj.patterns[pat_pos].clone();

    let mut active_parts: Vec<(usize, String, String, Vec<PianoNote>)> = Vec::new();
    for (ch_idx, notes) in old_pat.channel_notes.iter().enumerate() {
        if !notes.is_empty() {
            let (ch_name, ch_color) = proj
                .channels
                .get(ch_idx)
                .map(|c| (c.name.clone(), c.color.clone()))
                .unwrap_or_else(|| (format!("Ch {}", ch_idx + 1), "#22d3ee".into()));
            active_parts.push((ch_idx, ch_name, ch_color, notes.clone()));
        }
    }

    if active_parts.len() <= 1 {
        return proj.clone();
    }

    let mut next_id = proj.patterns.iter().map(|p| p.id).max().unwrap_or(0) + 1;
    let mut created_ids = Vec::new();

    for (ch_idx, ch_name, ch_color, notes) in active_parts {
        let mut ch_notes: Vec<Vec<PianoNote>> = (0..MAX_CHANNELS).map(|_| Vec::new()).collect();
        ch_notes[ch_idx] = notes;

        let pid = next_id;
        next_id += 1;
        created_ids.push(pid);

        proj.patterns.push(PatternData {
            id: pid,
            name: format!("{} · {}", old_pat.name, ch_name),
            color: ch_color,
            channel_notes: ch_notes,
        });
    }

    proj.patterns.remove(pat_pos);

    let mut updated_clips = Vec::new();
    for clip in &proj.clips {
        if clip.pattern_id == pattern_id {
            for (idx, &new_pid) in created_ids.iter().enumerate() {
                let mut cid;
                loop {
                    cid = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
                    if !proj.clips.iter().any(|c| c.id == cid)
                        && !proj.audio_clips.iter().any(|ac| ac.id == cid)
                        && !proj.automation_clips.iter().any(|auc| auc.id == cid)
                    {
                        break;
                    }
                }
                updated_clips.push(PlaylistClip {
                    id: cid,
                    pattern_id: new_pid,
                    lane: clip.lane + idx,
                    start_beat: clip.start_beat,
                    duration_beats: clip.duration_beats,
                    offset_beats: clip.offset_beats,
                });
            }
        } else {
            updated_clips.push(*clip);
        }
    }
    proj.clips = updated_clips;

    proj.active_pattern_id = created_ids[0];
    state
        .audio
        .send_command(AudioCommand::SetActivePattern(created_ids[0]));
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn set_playlist_state(
    state: tauri::State<'_, AppState>,
    mut clips: Vec<PlaylistClip>,
    mut audio_clips: Vec<AudioClipDto>,
    automation_clips: Option<Vec<AutomationClipDto>>,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    let mut auto_clips = automation_clips.unwrap_or_else(|| proj.automation_clips.clone());

    let max_existing = clips
        .iter()
        .map(|c| c.id)
        .chain(audio_clips.iter().map(|ac| ac.id))
        .chain(auto_clips.iter().map(|auc| auc.id))
        .max()
        .unwrap_or(99);
    state
        .project
        .next_clip_id
        .fetch_max(max_existing + 1, Ordering::Relaxed);

    for c in &mut clips {
        if c.id == 0 {
            c.id = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
        }
    }
    for ac in &mut audio_clips {
        if ac.id == 0 {
            ac.id = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
        }
        if ac.group_id == 0 {
            ac.group_id = ac.id;
        }
    }
    for auc in &mut auto_clips {
        if auc.id == 0 {
            auc.id = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
        }
    }

    proj.clips = clips;
    proj.audio_clips = audio_clips;
    proj.automation_clips = auto_clips;
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn upsert_playlist_clip(
    state: tauri::State<'_, AppState>,
    mut clip: PlaylistClip,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if clip.id == 0 {
        loop {
            let cand = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
            if !proj.clips.iter().any(|c| c.id == cand)
                && !proj.audio_clips.iter().any(|ac| ac.id == cand)
                && !proj.automation_clips.iter().any(|auc| auc.id == cand)
            {
                clip.id = cand;
                break;
            }
        }
    }
    if let Some(existing) = proj.clips.iter_mut().find(|c| c.id == clip.id) {
        *existing = clip;
    } else {
        proj.clips.push(clip);
    }
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn delete_playlist_clip(state: tauri::State<'_, AppState>, clip_id: u64) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    proj.clips.retain(|c| c.id != clip_id);
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn update_audio_clip(
    state: tauri::State<'_, AppState>,
    mut clip: AudioClipDto,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if clip.group_id == 0 {
        clip.group_id = clip.id;
    }
    if let Some(existing) = proj.audio_clips.iter_mut().find(|c| c.id == clip.id) {
        *existing = clip;
    }
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn delete_audio_clip(state: tauri::State<'_, AppState>, clip_id: u64) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    proj.audio_clips.retain(|c| c.id != clip_id);
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
async fn add_audio_clip_to_playlist(
    state: tauri::State<'_, AppState>,
    path: String,
    lane: usize,
    start_beat: f64,
    mixer_track: Option<usize>,
    volume: Option<f32>,
    pitch_cents: Option<f32>,
) -> Result<ProjectSnapshotDto, String> {
    let samples = Arc::clone(&state.samples);
    let project = Arc::clone(&state.project);
    let path_clone = path.clone();
    let settings = SampleSettingsDto::default();
    let decoded = tauri::async_runtime::spawn_blocking(move || {
        project.resolve_processed_sample(&samples, &path_clone, &settings)
    })
    .await
    .map_err(|e| format!("{e}"))??;

    let mut proj = state.project.inner.lock().unwrap();
    let duration_beats = (decoded.duration_secs * (proj.bpm as f64) / 60.0).max(0.25);
    let max_mix = proj.mixer_tracks.len().saturating_sub(1);
    let mix = mixer_track.unwrap_or(0).min(max_mix);
    let vol = volume.unwrap_or(1.0).clamp(0.0, 1.5);
    let pitch = pitch_cents.unwrap_or(0.0).clamp(-4800.0, 4800.0);

    let mut id;
    loop {
        id = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
        if !proj.clips.iter().any(|c| c.id == id)
            && !proj.audio_clips.iter().any(|ac| ac.id == id)
            && !proj.automation_clips.iter().any(|auc| auc.id == id)
        {
            break;
        }
    }
    let mut ss = SampleSettingsDto::default();
    ss.vol = vol;
    ss.pitch_cents = pitch;
    proj.audio_clips.push(AudioClipDto {
        id,
        name: decoded.name.clone(),
        file_path: decoded.path.clone(),
        lane,
        start_beat: start_beat.max(0.0),
        duration_beats,
        offset_beats: 0.0,
        source_beats: duration_beats,
        color: "#10b981".into(),
        mixer_track: mix,
        volume: vol,
        pitch_cents: pitch,
        group_id: id,
        sample_settings: ss,
        peaks_min: decoded.peaks_min.clone(),
        peaks_max: decoded.peaks_max.clone(),
        peaks_rms: decoded.peaks_rms.clone(),
    });
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    Ok(proj.clone())
}

#[tauri::command]
async fn load_sample_to_channel(
    state: tauri::State<'_, AppState>,
    path: String,
    channel_id: Option<usize>,
) -> Result<ProjectSnapshotDto, String> {
    let samples = Arc::clone(&state.samples);
    let project = Arc::clone(&state.project);
    let path_clone = path.clone();
    let settings = SampleSettingsDto::default();
    let decoded = tauri::async_runtime::spawn_blocking(move || {
        project.resolve_processed_sample(&samples, &path_clone, &settings)
    })
    .await
    .map_err(|e| format!("{e}"))??;

    let mut proj = state.project.inner.lock().unwrap();
    let target_id = if let Some(cid) = channel_id {
        cid
    } else {
        if proj.channels.len() >= MAX_CHANNELS {
            return Err(format!("Максимум {MAX_CHANNELS} каналов"));
        }
        let new_id = proj.channels.len();
        let max_mix = proj.mixer_tracks.len().saturating_sub(1);
        let mixer_track = (new_id + 1).min(max_mix);
        proj.channels.push(ChannelDto {
            id: new_id,
            name: decoded.name.clone(),
            color: "#10b981".into(),
            source: BuiltinSource::Sampler,
            sample_path: Some(decoded.path.clone()),
            instrument_id: None,
            instrument_name: None,
            instrument_format: None,
            instrument_path: None,
            instrument_plugin_id: None,
            instrument_state_b64: None,
            default_note: 60,
            mixer_track,
            volume: 0.85,
            pan: 0.0,
            mute: false,
            solo: false,
            sample_settings: SampleSettingsDto::default(),
        });
        state.audio.send_command(AudioCommand::AddChannel {
            channel_id: new_id,
            source: BuiltinSource::Sampler,
            mixer_track,
        });
        new_id
    };

    if let Some(ch) = proj.channels.iter_mut().find(|c| c.id == target_id) {
        ch.name = decoded.name.clone();
        ch.source = BuiltinSource::Sampler;
        ch.sample_path = Some(decoded.path.clone());
        ch.instrument_id = None;
        ch.instrument_name = None;
        ch.instrument_format = None;
        ch.instrument_path = None;
        ch.instrument_plugin_id = None;
        ch.instrument_state_b64 = None;
        ch.default_note = 60;
        ch.sample_settings.vol = ch.volume;
        ch.sample_settings.pan = ch.pan;
        ch.sample_settings.enabled = !ch.mute;
        let ss = ch.sample_settings;
        state
            .audio
            .send_command(AudioCommand::SetChannelSampleSettings {
                channel_id: target_id,
                settings: ss,
                stretch_stream: if ss.stretch_mode != TimeStretchMode::Resample {
                    Some(Box::new(AuraStretchStream::new()))
                } else {
                    None
                },
            });
    }

    state.audio.send_command(AudioCommand::SetChannelInstrument {
        channel_id: target_id,
        instrument: None,
    });
    state.audio.send_command(AudioCommand::SetChannelSample {
        channel_id: target_id,
        sample: Some(decoded),
    });

    Ok(proj.clone())
}

#[tauri::command]
async fn update_channel_sample_settings(
    state: tauri::State<'_, AppState>,
    channel_id: usize,
    settings: SampleSettingsDto,
    mixer_track: Option<usize>,
) -> Result<ProjectSnapshotDto, String> {
    let sample_path = {
        let proj = state.project.inner.lock().unwrap();
        proj.channels
            .get(channel_id)
            .and_then(|c| c.sample_path.clone())
    };

    let processed = if let Some(ref p) = sample_path {
        let samples = Arc::clone(&state.samples);
        let project = Arc::clone(&state.project);
        let path_c = p.clone();
        let st_c = settings;
        Some(
            tauri::async_runtime::spawn_blocking(move || {
                project.resolve_processed_sample(&samples, &path_c, &st_c)
            })
            .await
            .map_err(|e| format!("{e}"))??,
        )
    } else {
        None
    };

    let mut proj = state.project.inner.lock().unwrap();
    let max_mix = proj.mixer_tracks.len().saturating_sub(1);
    if let Some(ch) = proj.channels.iter_mut().find(|c| c.id == channel_id) {
        ch.sample_settings = settings;
        ch.volume = settings.vol.clamp(0.0, 1.5);
        ch.pan = settings.pan.clamp(-1.0, 1.0);
        ch.mute = !settings.enabled;
        if let Some(m) = mixer_track {
            ch.mixer_track = m.min(max_mix);
        }

        state.audio.send_command(AudioCommand::SetChannelMix {
            channel_id: ch.id,
            volume: ch.volume,
            pan: ch.pan,
            mute: ch.mute,
            solo: ch.solo,
            mixer_track: ch.mixer_track,
        });
    }

    if let Some(dec) = processed {
        state.audio.send_command(AudioCommand::SetChannelSample {
            channel_id,
            sample: Some(dec),
        });
    }

    let stretch_stream = if settings.stretch_mode != TimeStretchMode::Resample {
        Some(Box::new(AuraStretchStream::new()))
    } else {
        None
    };
    state
        .audio
        .send_command(AudioCommand::SetChannelSampleSettings {
            channel_id,
            settings,
            stretch_stream,
        });
    Ok(proj.clone())
}

#[tauri::command]
async fn update_audio_clip_settings(
    state: tauri::State<'_, AppState>,
    clip_id: u64,
    settings: SampleSettingsDto,
    mixer_track: usize,
    apply_to_group: bool,
) -> Result<ProjectSnapshotDto, String> {
    let (file_path, group_id) = {
        let proj = state.project.inner.lock().unwrap();
        let clip = proj
            .audio_clips
            .iter()
            .find(|c| c.id == clip_id)
            .ok_or_else(|| "Audio clip not found".to_string())?;
        let gid = if clip.group_id != 0 {
            clip.group_id
        } else {
            clip.id
        };
        (clip.file_path.clone(), gid)
    };

    let samples = Arc::clone(&state.samples);
    let project = Arc::clone(&state.project);
    let processed = tauri::async_runtime::spawn_blocking(move || {
        project.resolve_processed_sample(&samples, &file_path, &settings)
    })
    .await
    .map_err(|e| format!("{e}"))??;

    let mut proj = state.project.inner.lock().unwrap();
    let max_mix = proj.mixer_tracks.len().saturating_sub(1);
    let clamped_mix = mixer_track.min(max_mix);
    let bpm = proj.bpm.max(20.0) as f64;
    let natural_beats = (processed.duration_secs * bpm / 60.0).max(0.05);

    for ac in &mut proj.audio_clips {
        let ac_gid = if ac.group_id != 0 { ac.group_id } else { ac.id };
        let is_target = if apply_to_group {
            ac_gid == group_id
        } else {
            ac.id == clip_id
        };
        if !is_target {
            continue;
        }
        ac.group_id = ac_gid;
        let old_src = ac.source_beats.max(0.01);
        let new_src = if settings.time_beats > 0.0001 {
            settings.time_beats.max(0.05)
        } else {
            (natural_beats * settings.time_mul.clamp(0.25, 4.0) as f64).max(0.05)
        };
        let ratio = new_src / old_src;

        ac.sample_settings = settings;
        ac.mixer_track = clamped_mix;
        ac.volume = settings.vol.clamp(0.0, 1.5);
        ac.pitch_cents = settings.pitch_cents.clamp(-4800.0, 4800.0);
        ac.source_beats = new_src;
        ac.duration_beats = (ac.duration_beats * ratio).clamp(0.05, new_src);
        ac.offset_beats = (ac.offset_beats * ratio).clamp(0.0, (new_src - 0.05).max(0.0));
        ac.peaks_min = processed.peaks_min.clone();
        ac.peaks_max = processed.peaks_max.clone();
        ac.peaks_rms = processed.peaks_rms.clone();
    }

    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    Ok(proj.clone())
}

#[tauri::command]
fn make_audio_clip_unique(state: tauri::State<'_, AppState>, clip_id: u64) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    let new_gid = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
    if let Some(ac) = proj.audio_clips.iter_mut().find(|c| c.id == clip_id) {
        ac.group_id = new_gid;
        if !ac.name.contains(" #") {
            ac.name = format!("{} #2", ac.name);
        }
    }
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn update_audio_clip_group_mix(
    state: tauri::State<'_, AppState>,
    group_id: u64,
    mixer_track: usize,
    volume: f32,
    pan: f32,
    enabled: bool,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    let max_mix = proj.mixer_tracks.len().saturating_sub(1);
    let clamped_mix = mixer_track.min(max_mix);
    for ac in &mut proj.audio_clips {
        let gid = if ac.group_id != 0 { ac.group_id } else { ac.id };
        if gid == group_id {
            ac.group_id = gid;
            ac.mixer_track = clamped_mix;
            ac.volume = volume.clamp(0.0, 1.5);
            ac.sample_settings.vol = ac.volume;
            ac.sample_settings.pan = pan.clamp(-1.0, 1.0);
            ac.sample_settings.enabled = enabled;
        }
    }
    eprintln!(
        "[AudioClip Mix] group_id={} -> mixer_track={} (total_clips={})",
        group_id,
        clamped_mix,
        proj.audio_clips.len()
    );
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn delete_audio_clip_group(state: tauri::State<'_, AppState>, group_id: u64) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    proj.audio_clips.retain(|ac| {
        let gid = if ac.group_id != 0 { ac.group_id } else { ac.id };
        gid != group_id
    });
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
async fn pick_audio_file_for_target(
    state: tauri::State<'_, AppState>,
    channel_id: Option<usize>,
    clip_id: Option<u64>,
) -> Result<Option<ProjectSnapshotDto>, String> {
    let picked = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .add_filter("Audio", &["wav", "mp3", "ogg", "flac", "m4a", "aac"])
            .pick_file()
    })
    .await
    .ok()
    .flatten();

    let Some(path) = picked else {
        return Ok(None);
    };
    let path_str = path.to_string_lossy().into_owned();

    if let Some(cid) = channel_id {
        let snap = load_sample_to_channel(state, path_str, Some(cid)).await?;
        return Ok(Some(snap));
    }

    if let Some(acid) = clip_id {
        let (settings, group_id) = {
            let proj = state.project.inner.lock().unwrap();
            let clip = proj
                .audio_clips
                .iter()
                .find(|c| c.id == acid)
                .ok_or_else(|| "Audio clip not found".to_string())?;
            let gid = if clip.group_id != 0 {
                clip.group_id
            } else {
                clip.id
            };
            (clip.sample_settings, gid)
        };

        let samples = Arc::clone(&state.samples);
        let project = Arc::clone(&state.project);
        let path_c = path_str.clone();
        let processed = tauri::async_runtime::spawn_blocking(move || {
            project.resolve_processed_sample(&samples, &path_c, &settings)
        })
        .await
        .map_err(|e| format!("{e}"))??;

        let mut proj = state.project.inner.lock().unwrap();
        let bpm = proj.bpm.max(20.0) as f64;
        let natural_beats = (processed.duration_secs * bpm / 60.0).max(0.05);

        for ac in &mut proj.audio_clips {
            let ac_gid = if ac.group_id != 0 { ac.group_id } else { ac.id };
            if ac_gid == group_id {
                ac.group_id = ac_gid;
                ac.name = processed.name.clone();
                ac.file_path = processed.path.clone();
                let new_src = if settings.time_beats > 0.0001 {
                    settings.time_beats.max(0.05)
                } else {
                    (natural_beats * settings.time_mul.clamp(0.25, 4.0) as f64).max(0.05)
                };
                ac.source_beats = new_src;
                ac.duration_beats = ac.duration_beats.min(new_src).max(0.25);
                ac.offset_beats = ac.offset_beats.min((new_src - 0.05).max(0.0));
                ac.peaks_min = processed.peaks_min.clone();
                ac.peaks_max = processed.peaks_max.clone();
                ac.peaks_rms = processed.peaks_rms.clone();
            }
        }
        state
            .project
            .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
        return Ok(Some(proj.clone()));
    }

    Ok(None)
}

// === MEDIA BROWSER COMMANDS ===
#[tauri::command]
fn get_media_folders(state: tauri::State<'_, AppState>) -> Vec<String> {
    state.project.media_folders.lock().unwrap().clone()
}

#[tauri::command]
async fn pick_and_add_media_folder(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<String>, String> {
    let picked = tauri::async_runtime::spawn_blocking(|| rfd::FileDialog::new().pick_folder())
        .await
        .ok()
        .flatten();

    let mut folders = state.project.media_folders.lock().unwrap();
    if let Some(path) = picked {
        let s = path.to_string_lossy().into_owned();
        if !folders.contains(&s) {
            folders.push(s);
            save_media_folders(&folders);
        }
    }
    Ok(folders.clone())
}

#[tauri::command]
fn remove_media_folder(state: tauri::State<'_, AppState>, path: String) -> Vec<String> {
    let mut folders = state.project.media_folders.lock().unwrap();
    folders.retain(|f| f != &path);
    save_media_folders(&folders);
    folders.clone()
}

#[tauri::command]
fn list_dir_entries(path: String) -> Vec<MediaEntryDto> {
    let Ok(entries) = std::fs::read_dir(&path) else {
        return vec![];
    };
    let mut dirs = Vec::new();
    let mut files = Vec::new();

    for entry in entries.flatten() {
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        if p.is_dir() {
            dirs.push(MediaEntryDto {
                name,
                path: p.to_string_lossy().into_owned(),
                is_dir: true,
                ext: String::new(),
            });
        } else if let Some(ext) = p.extension().and_then(|e| e.to_str()) {
            if is_supported_audio_ext(ext) {
                files.push(MediaEntryDto {
                    name,
                    path: p.to_string_lossy().into_owned(),
                    is_dir: false,
                    ext: ext.to_ascii_uppercase(),
                });
            }
        }
    }

    dirs.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    dirs.extend(files);
    dirs
}

#[tauri::command]
async fn search_media_files(folders: Vec<String>, query: String) -> Vec<MediaEntryDto> {
    tauri::async_runtime::spawn_blocking(move || {
        let q = query.trim().to_lowercase();
        let mut results = Vec::new();
        fn walk(dir: &Path, q: &str, out: &mut Vec<MediaEntryDto>) {
            if out.len() >= 150 {
                return;
            }
            let Ok(entries) = std::fs::read_dir(dir) else { return };
            for e in entries.flatten() {
                if out.len() >= 150 {
                    return;
                }
                let p = e.path();
                if p.is_dir() {
                    walk(&p, q, out);
                } else if let Some(ext) = p.extension().and_then(|x| x.to_str()) {
                    if is_supported_audio_ext(ext) {
                        let name = e.file_name().to_string_lossy().into_owned();
                        if q.is_empty() || name.to_lowercase().contains(q) {
                            out.push(MediaEntryDto {
                                name,
                                path: p.to_string_lossy().into_owned(),
                                is_dir: false,
                                ext: ext.to_ascii_uppercase(),
                            });
                        }
                    }
                }
            }
        }
        for f in folders {
            walk(Path::new(&f), &q, &mut results);
        }
        results
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
async fn get_waveform_slice(
    state: tauri::State<'_, AppState>,
    file_path: String,
    settings: Option<SampleSettingsDto>,
    start_frac: f64,
    end_frac: f64,
    bins: u32,
) -> Result<tauri::ipc::Response, String> {
    let samples = Arc::clone(&state.samples);
    let project = Arc::clone(&state.project);

    let bytes = tauri::async_runtime::spawn_blocking(move || -> Result<Vec<u8>, String> {
        let decoded = if let Some(ss) = settings {
            project.resolve_processed_sample(&samples, &file_path, &ss)?
        } else {
            samples.get_or_decode(&file_path)?
        };

        let n = decoded.left.len().min(decoded.right.len());
        let out_bins = (bins as usize).clamp(32, 4096);
        let mut out = Vec::with_capacity((1 + out_bins * 3) * 4);

        if n == 0 {
            out.extend_from_slice(&0.0_f32.to_le_bytes());
            out.resize((1 + out_bins * 3) * 4, 0);
            return Ok(out);
        }

        let sf = start_frac.clamp(0.0, 0.99999);
        let ef = end_frac.clamp(sf + 0.00001, 1.0);
        let s_total = (sf * n as f64).floor() as usize;
        let e_total = ((ef * n as f64).ceil() as usize).max(s_total + 1).min(n);
        let span = e_total - s_total;

        // Если зум настолько сильный, что на пиксель < 2 сэмплов — отдаём непрерывную волну
        let is_line_mode = span <= out_bins * 2;
        out.extend_from_slice(&(if is_line_mode { 1.0_f32 } else { 0.0_f32 }).to_le_bytes());

        if is_line_mode {
            let denom = out_bins.saturating_sub(1).max(1) as f64;
            for b in 0..out_bins {
                let pos = sf * (n - 1) as f64 + (b as f64 / denom) * ((ef - sf) * (n - 1) as f64);
                let i0 = (pos as usize).min(n - 1);
                let i1 = (i0 + 1).min(n - 1);
                let frac = (pos - i0 as f64) as f32;
                let m0 = (decoded.left[i0] + decoded.right[i0]) * 0.5;
                let m1 = (decoded.left[i1] + decoded.right[i1]) * 0.5;
                let val = m0 + (m1 - m0) * frac;
                out.extend_from_slice(&val.to_le_bytes());
                out.extend_from_slice(&val.to_le_bytes());
                out.extend_from_slice(&val.abs().to_le_bytes());
            }
        } else {
            for b in 0..out_bins {
                let bs = s_total + (b * span) / out_bins;
                let be = (s_total + ((b + 1) * span) / out_bins).max(bs + 1).min(e_total);
                let count = be - bs;
                let step = (count / 512).max(1);
                let mut lo = 0.0_f32;
                let mut hi = 0.0_f32;
                let mut sum_sq = 0.0_f64;
                let mut sampled = 0usize;
                let mut i = bs;
                while i < be {
                    let l = decoded.left[i];
                    let r = decoded.right[i];
                    let mx = l.max(r);
                    let mn = l.min(r);
                    if mx > hi {
                        hi = mx;
                    }
                    if mn < lo {
                        lo = mn;
                    }
                    let m = (l + r) * 0.5;
                    sum_sq += (m * m) as f64;
                    sampled += 1;
                    i += step;
                }
                let rms = if sampled > 0 {
                    (sum_sq / sampled as f64).sqrt() as f32
                } else {
                    0.0
                };
                out.extend_from_slice(&lo.to_le_bytes());
                out.extend_from_slice(&hi.to_le_bytes());
                out.extend_from_slice(&rms.to_le_bytes());
            }
        }

        Ok(out)
    })
    .await
    .map_err(|e| format!("{e}"))??;

    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
async fn preview_audio_file(
    state: tauri::State<'_, AppState>,
    path: String,
    play: bool,
) -> Result<AudioPreviewDto, String> {
    let samples = Arc::clone(&state.samples);
    let path_clone = path.clone();
    let decoded = tauri::async_runtime::spawn_blocking(move || samples.get_or_decode(&path_clone))
        .await
        .map_err(|e| format!("{e}"))??;

    let dto = AudioPreviewDto {
        path: decoded.path.clone(),
        name: decoded.name.clone(),
        sample_rate: decoded.sample_rate,
        duration_secs: decoded.duration_secs,
        peaks_min: decoded.peaks_min.clone(),
        peaks_max: decoded.peaks_max.clone(),
        peaks_rms: decoded.peaks_rms.clone(),
    };

    if play {
        state.audio.send_command(AudioCommand::PlayPreview(decoded));
    }
    Ok(dto)
}

#[tauri::command]
fn stop_audio_preview(state: tauri::State<'_, AppState>) {
    state.audio.send_command(AudioCommand::StopPreview);
}

// === FILE: SAVE / OPEN (.aura) ===
#[tauri::command]
async fn save_project_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    save_as: bool,
) -> Result<Option<String>, String> {
    let existing_path = if save_as {
        None
    } else {
        state.project.current_project_path.lock().unwrap().clone()
    };

    let target_path = if let Some(p) = existing_path {
        Some(PathBuf::from(p))
    } else {
        tauri::async_runtime::spawn_blocking(|| {
            rfd::FileDialog::new()
                .add_filter("Aura Project", &["aura"])
                .set_file_name("project.aura")
                .save_file()
        })
        .await
        .ok()
        .flatten()
    };

    let Some(path) = target_path else {
        return Ok(None);
    };

    let registry = Arc::clone(&state.plugins);
    let (tx, rx) = mpsc::sync_channel::<HashMap<u64, String>>(1);
    let _ = app.run_on_main_thread(move || {
        let mut states = HashMap::new();
        if let Ok(map) = registry.loaded.lock() {
            for (&id, plug) in map.iter() {
                if let Some(b64) = plug.get_state_b64() {
                    states.insert(id, b64);
                }
            }
        }
        let _ = tx.send(states);
    });
    let plugin_states = tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or_default())
        .await
        .unwrap_or_default();

    let mut snap = state.project.inner.lock().unwrap().clone();
    for ch in &mut snap.channels {
        if let Some(id) = ch.instrument_id {
            ch.instrument_state_b64 = plugin_states.get(&id).cloned();
        }
    }
    for mt in &mut snap.mixer_tracks {
        for fx in &mut mt.fx_chain {
            if let DeviceConfigDto::PluginFx { state_b64, .. } = &mut fx.config {
                *state_b64 = plugin_states.get(&fx.instance_id).cloned();
            }
        }
    }

    let json = serde_json::to_string_pretty(&snap).map_err(|e| format!("{e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("Не удалось сохранить проект: {e}"))?;
    let path_str = path.to_string_lossy().into_owned();
    *state.project.current_project_path.lock().unwrap() = Some(path_str.clone());
    Ok(Some(path_str))
}

#[tauri::command]
async fn open_project_file(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Option<ProjectSnapshotDto>, String> {
    let picked = tauri::async_runtime::spawn_blocking(|| {
        rfd::FileDialog::new()
            .add_filter("Aura Project", &["aura"])
            .pick_file()
    })
    .await
    .ok()
    .flatten();

    let Some(path) = picked else {
        return Ok(None);
    };

    let raw = std::fs::read_to_string(&path).map_err(|e| format!("Ошибка чтения файла: {e}"))?;
    let mut loaded: ProjectSnapshotDto =
        serde_json::from_str(&raw).map_err(|e| format!("Повреждённый .aura файл: {e}"))?;

    if loaded.mixer_tracks.iter().all(|m| m.routes.is_empty()) {
        for mt in &mut loaded.mixer_tracks {
            if mt.id > 0 {
                mt.routes.push(MixerRouteDto {
                    target_id: 0,
                    amount: 1.0,
                    enabled: true,
                });
            }
        }
    }
    for ac in &mut loaded.audio_clips {
        if ac.group_id == 0 {
            ac.group_id = ac.id;
        }
    }

    state.recorder.send(RecCtrlMsg::StopAll);

    let samples = Arc::clone(&state.samples);
    let project_ref = Arc::clone(&state.project);
    let sample_reqs: Vec<(usize, String, SampleSettingsDto)> = loaded
        .channels
        .iter()
        .filter_map(|c| c.sample_path.clone().map(|sp| (c.id, sp, c.sample_settings)))
        .collect();
    let decoded_samples = tauri::async_runtime::spawn_blocking(move || {
        let mut map = HashMap::new();
        for (cid, sp, ss) in sample_reqs {
            if let Ok(dec) = project_ref.resolve_processed_sample(&samples, &sp, &ss) {
                map.insert(cid, dec);
            }
        }
        map
    })
    .await
    .unwrap_or_default();

    let audio = Arc::clone(&state.audio);
    let registry = Arc::clone(&state.plugins);
    let sample_rate = audio.current_sample_rate();

    let (tx, rx) = mpsc::sync_channel::<ProjectSnapshotDto>(1);
    app.run_on_main_thread(move || {
        audio.send_command(AudioCommand::ResetEngine);
        audio.send_command(AudioCommand::SetBpm(loaded.bpm));
        audio.send_command(AudioCommand::SetSongMode(loaded.song_mode));
        audio.send_command(AudioCommand::SetActivePattern(loaded.active_pattern_id));
        audio.send_command(AudioCommand::SetLoopRange {
            start_beat: loaded.loop_start,
            end_beat: loaded.loop_end,
            enabled: loaded.loop_enabled,
        });
        audio.send_command(AudioCommand::SetAutoGainMaster(loaded.auto_gain_master));
        audio.send_command(AudioCommand::SetActiveMixerCount(
            loaded.mixer_tracks.len().clamp(1, MAX_MIXER_TRACKS),
        ));

        let mut id_remap: HashMap<u64, u64> = HashMap::new();

        for ch in &mut loaded.channels {
            audio.send_command(AudioCommand::AddChannel {
                channel_id: ch.id,
                source: ch.source,
                mixer_track: ch.mixer_track,
            });
            audio.send_command(AudioCommand::SetChannelMix {
                channel_id: ch.id,
                volume: ch.volume,
                pan: ch.pan,
                mute: ch.mute,
                solo: ch.solo,
                mixer_track: ch.mixer_track,
            });
            let stretch_stream = if ch.sample_settings.stretch_mode != TimeStretchMode::Resample {
                Some(Box::new(AuraStretchStream::new()))
            } else {
                None
            };
            audio.send_command(AudioCommand::SetChannelSampleSettings {
                channel_id: ch.id,
                settings: ch.sample_settings,
                stretch_stream,
            });
            if let Some(dec) = decoded_samples.get(&ch.id) {
                audio.send_command(AudioCommand::SetChannelSample {
                    channel_id: ch.id,
                    sample: Some(Arc::clone(dec)),
                });
            }

            if let (Some(fmt), Some(p_path), Some(pid)) = (
                ch.instrument_format.clone(),
                ch.instrument_path.clone(),
                ch.instrument_plugin_id.clone(),
            ) {
                let old_id = ch.instrument_id;
                let new_id = registry.next_id.fetch_add(1, Ordering::Relaxed);
                let p_name = ch.instrument_name.clone().unwrap_or_else(|| ch.name.clone());
                match AnyMainPlugin::load_on_main_thread(
                    new_id,
                    &fmt,
                    &p_path,
                    &pid,
                    &p_name,
                    true,
                    sample_rate,
                ) {
                    Ok((main_plug, proc_handle)) => {
                        if let Some(b64) = ch.instrument_state_b64.as_deref() {
                            let _ = main_plug.set_state_b64(b64);
                        }
                        let proc_handle = std::thread::spawn(move || {
                            let mut proc_handle = proc_handle;
                            proc_handle.warmup(sample_rate as f32);
                            proc_handle
                        })
                        .join()
                        .unwrap();
                        if let Ok(mut map) = registry.loaded.lock() {
                            map.insert(new_id, main_plug);
                        }
                        if let Ok(mut names) = registry.names.lock() {
                            names.insert(new_id, p_name);
                        }
                        if let Some(oid) = old_id {
                            id_remap.insert(oid, new_id);
                        }
                        ch.instrument_id = Some(new_id);
                        ch.instrument_state_b64 = None;
                        audio.send_command(AudioCommand::SetChannelInstrument {
                            channel_id: ch.id,
                            instrument: Some(proc_handle),
                        });
                    }
                    Err(e) => {
                        eprintln!("[OpenProject] Не удалось загрузить инструмент {p_name}: {e}");
                        ch.instrument_id = None;
                    }
                }
            } else {
                ch.instrument_id = None;
            }
        }

        for mt in &mut loaded.mixer_tracks {
            audio.send_command(AudioCommand::ConfigureMixerTrack {
                mixer_id: mt.id,
                is_send: mt.is_send,
                routes: mt.routes.clone(),
            });
            audio.send_command(AudioCommand::SetMixerTrackMix {
                mixer_id: mt.id,
                volume: mt.volume,
                pan: mt.pan,
                mute: mt.mute,
                solo: mt.solo,
            });
            audio.send_command(AudioCommand::SetMixerArm {
                mixer_id: mt.id,
                arm: mt.arm,
            });
            audio.send_command(AudioCommand::SetMixerMonitor {
                mixer_id: mt.id,
                monitor_mode: mt.monitor_mode.min(2),
                input_source: mt.input_source.min(2),
            });
            audio.send_command(AudioCommand::SetMixerAutoGain {
                mixer_id: mt.id,
                enabled: mt.auto_gain_enabled,
                role: mt.auto_gain_role,
            });
            audio.send_command(AudioCommand::SetChannelStrip {
                mixer_id: mt.id,
                config: Box::new(mt.strip.clone()),
            });

            for fx in &mut mt.fx_chain {
                match &mut fx.config {
                    DeviceConfigDto::PluginFx {
                        format,
                        path: p_path,
                        plugin_id,
                        state_b64,
                    } => {
                        if p_path.is_empty() || plugin_id.is_empty() {
                            continue;
                        }
                        let old_id = fx.instance_id;
                        let new_id = registry.next_id.fetch_add(1, Ordering::Relaxed);
                        match AnyMainPlugin::load_on_main_thread(
                            new_id,
                            format,
                            p_path,
                            plugin_id,
                            &fx.name,
                            false,
                            sample_rate,
                        ) {
                            Ok((main_plug, mut proc_handle)) => {
                                if let Some(b64) = state_b64.as_deref() {
                                    let _ = main_plug.set_state_b64(b64);
                                }
                                *state_b64 = None;
                                proc_handle.set_bypass(fx.bypass);
                                let proc_handle = std::thread::spawn(move || {
                                    proc_handle.warmup(sample_rate as f32);
                                    proc_handle
                                })
                                .join()
                                .unwrap();
                                if let Ok(mut map) = registry.loaded.lock() {
                                    map.insert(new_id, main_plug);
                                }
                                if let Ok(mut names) = registry.names.lock() {
                                    names.insert(new_id, fx.name.clone());
                                }
                                id_remap.insert(old_id, new_id);
                                fx.instance_id = new_id;
                                audio.send_command(AudioCommand::InsertFx {
                                    mixer_id: mt.id,
                                    device: TrackDevice::Plugin(proc_handle),
                                });
                            }
                            Err(e) => {
                                eprintln!("[OpenProject] Не удалось загрузить FX {}: {e}", fx.name);
                            }
                        }
                    }
                    DeviceConfigDto::VisualEq { bands } => {
                        let new_id = registry.next_id.fetch_add(1, Ordering::Relaxed);
                        fx.instance_id = new_id;
                        let mut dev = TrackDevice::Eq(Box::new(
                            audio::builtin_fx::ParametricEqDsp::new(
                                new_id,
                                *bands,
                                sample_rate as f32,
                            ),
                        ));
                        dev.set_bypass(fx.bypass);
                        audio.send_command(AudioCommand::InsertFx {
                            mixer_id: mt.id,
                            device: dev,
                        });
                    }
                    DeviceConfigDto::SpatialReverb { size, mix, damp } => {
                        let new_id = registry.next_id.fetch_add(1, Ordering::Relaxed);
                        fx.instance_id = new_id;
                        let mut dev = TrackDevice::Reverb(Box::new(
                            audio::builtin_fx::SpatialReverbDsp::new(
                                new_id,
                                *size,
                                *mix,
                                *damp,
                                sample_rate as f32,
                            ),
                        ));
                        dev.set_bypass(fx.bypass);
                        audio.send_command(AudioCommand::InsertFx {
                            mixer_id: mt.id,
                            device: dev,
                        });
                    }
                }
            }
        }

        for w in &mut loaded.mod_wires {
            if let ModTargetKind::PluginParam { instance_id, .. } = &mut w.target {
                if let Some(&mapped) = id_remap.get(instance_id) {
                    *instance_id = mapped;
                }
            }
        }
        for auc in &mut loaded.automation_clips {
            if let AutomationTarget::PluginParam { instance_id, .. } = &mut auc.target {
                if let Some(&mapped) = id_remap.get(instance_id) {
                    *instance_id = mapped;
                }
            }
        }
        audio.send_command(AudioCommand::SetModWires(Box::new(loaded.mod_wires.clone())));

        let _ = tx.send(loaded);
    })
    .map_err(|e| format!("Main thread dispatch failed: {e}"))?;

    let loaded = tauri::async_runtime::spawn_blocking(move || {
        rx.recv().map_err(|_| "Open project cancelled".to_string())
    })
    .await
    .map_err(|e| format!("{e}"))??;

    let max_clip_id = loaded
        .clips
        .iter()
        .map(|c| c.id)
        .chain(loaded.audio_clips.iter().map(|ac| ac.id))
        .chain(loaded.automation_clips.iter().map(|auc| auc.id))
        .max()
        .unwrap_or(99);
    state
        .project
        .next_clip_id
        .fetch_max(max_clip_id + 1, Ordering::Relaxed);

    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &loaded);
    *state.project.current_project_path.lock().unwrap() =
        Some(path.to_string_lossy().into_owned());
    *state.project.inner.lock().unwrap() = loaded.clone();

    Ok(Some(loaded))
}

#[tauri::command]
fn new_project(state: tauri::State<'_, AppState>) -> ProjectSnapshotDto {
    state.recorder.send(RecCtrlMsg::StopAll);
    state.audio.send_command(AudioCommand::ResetEngine);
    state.project.processed_samples.lock().unwrap().clear();
    let fresh = ProjectState::new();
    let snap = fresh.inner.lock().unwrap().clone();
    state
        .audio
        .send_command(AudioCommand::SetAutoGainMaster(snap.auto_gain_master));
    state.audio.send_command(AudioCommand::SetBpm(snap.bpm));
    state
        .audio
        .send_command(AudioCommand::SetSongMode(snap.song_mode));
    state
        .audio
        .send_command(AudioCommand::SetActivePattern(snap.active_pattern_id));
    state
        .audio
        .send_command(AudioCommand::SetActiveMixerCount(snap.mixer_tracks.len()));
    for ch in &snap.channels {
        state.audio.send_command(AudioCommand::AddChannel {
            channel_id: ch.id,
            source: ch.source,
            mixer_track: ch.mixer_track,
        });
        state.audio.send_command(AudioCommand::SetChannelMix {
            channel_id: ch.id,
            volume: ch.volume,
            pan: ch.pan,
            mute: ch.mute,
            solo: ch.solo,
            mixer_track: ch.mixer_track,
        });
    }
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &snap);
    *state.project.current_project_path.lock().unwrap() = None;
    *state.project.inner.lock().unwrap() = snap.clone();
    snap
}

#[tauri::command]
fn rename_mixer_track(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
    name: String,
    color: String,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mixer_id) {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            mt.name = trimmed.chars().take(40).collect();
        }
        let col = color.trim();
        if !col.is_empty() {
            mt.color = col.to_string();
        }
    }
    proj.clone()
}

#[tauri::command]
fn rename_channel(
    state: tauri::State<'_, AppState>,
    channel_id: usize,
    name: String,
    color: String,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(ch) = proj.channels.iter_mut().find(|c| c.id == channel_id) {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            ch.name = trimmed.chars().take(40).collect();
        }
        let col = color.trim();
        if !col.is_empty() {
            ch.color = col.to_string();
        }
    }
    proj.clone()
}

#[tauri::command]
fn rename_pattern(
    state: tauri::State<'_, AppState>,
    pattern_id: usize,
    name: String,
    color: String,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(pat) = proj.patterns.iter_mut().find(|p| p.id == pattern_id) {
        let trimmed = name.trim();
        if !trimmed.is_empty() {
            pat.name = trimmed.chars().take(40).collect();
        }
        let col = color.trim();
        if !col.is_empty() {
            pat.color = col.to_string();
        }
    }
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn rename_playlist_lane(
    state: tauri::State<'_, AppState>,
    lane: usize,
    name: String,
    color: String,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if lane < 128 {
        while proj.playlist_lanes.len() <= lane {
            let idx = proj.playlist_lanes.len();
            proj.playlist_lanes.push(PlaylistLaneDto {
                name: format!("Track {}", idx + 1),
                color: String::new(),
            });
        }
        let trimmed = name.trim();
        proj.playlist_lanes[lane].name = if trimmed.is_empty() {
            format!("Track {}", lane + 1)
        } else {
            trimmed.chars().take(40).collect()
        };
        proj.playlist_lanes[lane].color = color.trim().to_string();
    }
    proj.clone()
}

#[tauri::command]
fn set_auto_gain_master(
    state: tauri::State<'_, AppState>,
    enabled: bool,
) -> ProjectSnapshotDto {
    state
        .audio
        .send_command(AudioCommand::SetAutoGainMaster(enabled));
    let mut proj = state.project.inner.lock().unwrap();
    proj.auto_gain_master = enabled;
    proj.clone()
}

#[tauri::command]
fn set_mixer_auto_gain(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
    enabled: bool,
    role: AutoGainRole,
) -> ProjectSnapshotDto {
    state.audio.send_command(AudioCommand::SetMixerAutoGain {
        mixer_id,
        enabled,
        role,
    });
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mixer_id) {
        mt.auto_gain_enabled = enabled;
        mt.auto_gain_role = role;
    }
    proj.clone()
}

#[tauri::command]
async fn auto_balance_beat(
    state: tauri::State<'_, AppState>,
) -> Result<ProjectSnapshotDto, String> {
    let snap = state.project.inner.lock().unwrap().clone();
    let samples = Arc::clone(&state.samples);
    let live_rms = state.audio.latest_mixer_rms();

    let updates = tauri::async_runtime::spawn_blocking(move || {
        analyze_beat_auto_mix(&snap, &samples, &live_rms)
    })
    .await
    .map_err(|e| format!("{e}"))?;

    let mut proj = state.project.inner.lock().unwrap();
    for (mid, vol) in updates {
        if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mid) {
            mt.volume = vol.clamp(0.12, 1.3);
            state.audio.send_command(AudioCommand::SetMixerTrackMix {
                mixer_id: mt.id,
                volume: mt.volume,
                pan: mt.pan,
                mute: mt.mute,
                solo: mt.solo,
            });
        }
    }
    Ok(proj.clone())
}

#[tauri::command]
fn commit_auto_gain_to_faders(
    state: tauri::State<'_, AppState>,
    gains: Vec<(usize, f32)>,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    for (mid, mult) in gains {
        if mid > 0 {
            if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mid) {
                if mt.auto_gain_enabled && mult.is_finite() && mult > 0.05 {
                    mt.volume = (mt.volume * mult).clamp(0.05, 1.3);
                    state.audio.send_command(AudioCommand::SetMixerTrackMix {
                        mixer_id: mt.id,
                        volume: mt.volume,
                        pan: mt.pan,
                        mute: mt.mute,
                        solo: mt.solo,
                    });
                }
            }
        }
    }
    proj.auto_gain_master = false;
    state
        .audio
        .send_command(AudioCommand::SetAutoGainMaster(false));
    proj.clone()
}

#[tauri::command]
fn set_mixer_arm(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
    arm: bool,
) -> ProjectSnapshotDto {
    state
        .audio
        .send_command(AudioCommand::SetMixerArm { mixer_id, arm });
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mixer_id) {
        mt.arm = arm;
    }
    proj.clone()
}

#[tauri::command]
fn set_mixer_monitor(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
    monitor_mode: u8,
    input_source: u8,
) -> ProjectSnapshotDto {
    state.audio.send_command(AudioCommand::SetMixerMonitor {
        mixer_id,
        monitor_mode,
        input_source,
    });
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mixer_id) {
        mt.monitor_mode = monitor_mode.min(2);
        mt.input_source = input_source.min(2);
    }
    proj.clone()
}

#[tauri::command]
fn set_recording_options(
    state: tauri::State<'_, AppState>,
    metronome: bool,
    count_in_bars: u8,
    low_latency_monitor: bool,
    rec_post_fx: bool,
) {
    state.audio.send_command(AudioCommand::SetMetronome {
        enabled: metronome,
        count_in_bars,
    });
    state
        .audio
        .send_command(AudioCommand::SetLowLatencyMonitor(low_latency_monitor));
    state
        .audio
        .send_command(AudioCommand::SetRecPostFx(rec_post_fx));
}

#[tauri::command]
fn set_recording(
    state: tauri::State<'_, AppState>,
    recording: bool,
    count_in_bars: Option<u8>,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if !recording {
        state.audio.send_command(AudioCommand::StopRecording);
        state.recorder.send(RecCtrlMsg::StopAll);
        return proj.clone();
    }

    if !proj.mixer_tracks.iter().any(|m| m.id > 0 && m.arm) {
        if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == 1) {
            mt.arm = true;
            if mt.monitor_mode == 0 {
                mt.monitor_mode = 1;
            }
            state
                .audio
                .send_command(AudioCommand::SetMixerArm { mixer_id: 1, arm: true });
            state.audio.send_command(AudioCommand::SetMixerMonitor {
                mixer_id: 1,
                monitor_mode: mt.monitor_mode,
                input_source: mt.input_source,
            });
        }
    }

    let (beat_now, sr, buf_frames, _) = state.audio.recording_metrics();
    let status = state.audio.get_status();
    let total_lat_frames = buf_frames + status.input_buffer_size.max(buf_frames);
    let lat_secs = total_lat_frames as f64 / sr as f64;
    let latency_beats = lat_secs * (proj.bpm as f64 / 60.0);

    let loop_bounds = if proj.loop_enabled && proj.loop_end > proj.loop_start + 0.05 {
        Some((proj.loop_start, proj.loop_end))
    } else {
        None
    };

    let base_lane = proj
        .clips
        .iter()
        .map(|c| c.lane + 1)
        .chain(proj.audio_clips.iter().map(|a| a.lane + 1))
        .max()
        .unwrap_or(2);

    let mut tracks_rt = Vec::new();
    let mut armed_idx = 0usize;
    for mt in &proj.mixer_tracks {
        if mt.id > 0 && mt.arm {
            let (prod, cons) = rtrb::RingBuffer::<f32>::new(65536 * 2);
            state.recorder.send(RecCtrlMsg::StartTrack {
                mixer_id: mt.id,
                lane: base_lane + armed_idx,
                start_beat: beat_now,
                bpm: proj.bpm,
                sample_rate: sr,
                latency_beats,
                loop_bounds,
                cons,
            });
            tracks_rt.push((mt.id, prod));
            armed_idx += 1;
        }
    }

    let ci_beats = count_in_bars.unwrap_or(0) as f64 * 4.0;
    state.audio.send_command(AudioCommand::StartRecording {
        tracks: tracks_rt,
        count_in_beats: ci_beats,
    });
    proj.clone()
}

#[tauri::command]
fn poll_recording_state(state: tauri::State<'_, AppState>) -> RecordingPollDto {
    let (_, _, _, ci) = state.audio.recording_metrics();
    state.recorder.poll(ci)
}

#[tauri::command]
fn add_channel(
    state: tauri::State<'_, AppState>,
    name: String,
    source: BuiltinSource,
) -> Result<ProjectSnapshotDto, String> {
    let mut proj = state.project.inner.lock().unwrap();
    if proj.channels.len() >= MAX_CHANNELS {
        return Err(format!("Максимум {MAX_CHANNELS} каналов"));
    }
    let channel_id = proj.channels.len();
    let max_mix = proj.mixer_tracks.len().saturating_sub(1);
    let mixer_track = (channel_id + 1).min(max_mix);
    let colors = ["#ec4899", "#10b981", "#6366f1", "#f43f5e", "#14b8a6"];
    let color = colors[channel_id % colors.len()].to_string();
    let default_note = if source == BuiltinSource::MiniSynth || source == BuiltinSource::Sampler {
        48
    } else {
        60
    };

    proj.channels.push(ChannelDto {
        id: channel_id,
        name,
        color,
        source,
        sample_path: None,
        instrument_id: None,
        instrument_name: None,
        instrument_format: None,
        instrument_path: None,
        instrument_plugin_id: None,
        instrument_state_b64: None,
        default_note,
        mixer_track,
        volume: 0.85,
        pan: 0.0,
        mute: false,
        solo: false,
        sample_settings: SampleSettingsDto::default(),
    });

    state.audio.send_command(AudioCommand::AddChannel {
        channel_id,
        source,
        mixer_track,
    });
    Ok(proj.clone())
}

#[tauri::command]
fn delete_channel(
    state: tauri::State<'_, AppState>,
    channel_id: usize,
) -> Result<ProjectSnapshotDto, String> {
    let mut proj = state.project.inner.lock().unwrap();
    if proj.channels.len() <= 1 {
        return Err("Нельзя удалить последний канал".into());
    }
    let Some(pos) = proj.channels.iter().position(|c| c.id == channel_id) else {
        return Ok(proj.clone());
    };

    proj.channels.remove(pos);
    for (idx, ch) in proj.channels.iter_mut().enumerate() {
        ch.id = idx;
    }
    for pat in &mut proj.patterns {
        if pos < pat.channel_notes.len() {
            pat.channel_notes.remove(pos);
            pat.channel_notes.push(Vec::new());
        }
    }
    for mt in &mut proj.mixer_tracks {
        if mt.strip.midi_trigger_channel == pos {
            mt.strip.midi_trigger_channel = 0;
        } else if mt.strip.midi_trigger_channel > pos {
            mt.strip.midi_trigger_channel -= 1;
        }
    }

    state
        .audio
        .send_command(AudioCommand::RemoveChannel { channel_id: pos });
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    Ok(proj.clone())
}

#[tauri::command]
fn set_channel_mix(
    state: tauri::State<'_, AppState>,
    channel_id: usize,
    volume: f32,
    pan: f32,
    mute: bool,
    solo: bool,
    mixer_track: usize,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    let max_mix = proj.mixer_tracks.len().saturating_sub(1);
    let clamped_mix = mixer_track.min(max_mix);
    state.audio.send_command(AudioCommand::SetChannelMix {
        channel_id,
        volume,
        pan,
        mute,
        solo,
        mixer_track: clamped_mix,
    });
    if let Some(ch) = proj.channels.iter_mut().find(|c| c.id == channel_id) {
        ch.volume = volume;
        ch.pan = pan;
        ch.mute = mute;
        ch.solo = solo;
        ch.mixer_track = clamped_mix;
        ch.sample_settings.vol = volume;
        ch.sample_settings.pan = pan;
        ch.sample_settings.enabled = !mute;
    }
    proj.clone()
}

#[tauri::command]
fn add_mixer_track(
    state: tauri::State<'_, AppState>,
    is_send: bool,
    name: Option<String>,
) -> Result<ProjectSnapshotDto, String> {
    let mut proj = state.project.inner.lock().unwrap();
    if proj.mixer_tracks.len() >= MAX_MIXER_TRACKS {
        return Err(format!("Максимум {MAX_MIXER_TRACKS} каналов микшера"));
    }
    let id = proj.mixer_tracks.len();
    let track_name = name.unwrap_or_else(|| {
        if is_send {
            let sends = proj.mixer_tracks.iter().filter(|m| m.is_send).count();
            format!("Send {}", sends + 1)
        } else {
            let inserts = proj.mixer_tracks.iter().filter(|m| !m.is_send && m.id > 0).count();
            format!("Insert {}", inserts + 1)
        }
    });
    let color = if is_send {
        "#a855f7".to_string()
    } else {
        let colors = ["#22d3ee", "#10b981", "#38bdf8", "#f97316", "#ec4899", "#eab308"];
        colors[id % colors.len()].to_string()
    };
    let routes = vec![MixerRouteDto {
        target_id: 0,
        amount: 1.0,
        enabled: true,
    }];

    proj.mixer_tracks.push(MixerTrackDto {
        id,
        name: track_name,
        color,
        is_send,
        volume: 1.0,
        pan: 0.0,
        mute: false,
        solo: false,
        routes: routes.clone(),
        fx_chain: vec![],
        strip: ChannelStripConfig::default(),
        arm: false,
        monitor_mode: 0,
        input_source: 0,
        auto_gain_enabled: true,
        auto_gain_role: AutoGainRole::Auto,
    });

    state.audio.send_command(AudioCommand::ConfigureMixerTrack {
        mixer_id: id,
        is_send,
        routes,
    });
    Ok(proj.clone())
}

#[tauri::command]
fn delete_mixer_track(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
) -> Result<ProjectSnapshotDto, String> {
    let mut proj = state.project.inner.lock().unwrap();
    if mixer_id == 0 || mixer_id >= proj.mixer_tracks.len() {
        return Err("Нельзя удалить Master".into());
    }
    if proj.mixer_tracks.len() <= 2 {
        return Err("Должен остаться хотя бы 1 канал кроме Master".into());
    }

    proj.mixer_tracks.remove(mixer_id);
    let max_after = proj.mixer_tracks.len().saturating_sub(1);
    for (idx, mt) in proj.mixer_tracks.iter_mut().enumerate() {
        mt.id = idx;
        mt.routes.retain(|r| r.target_id != mixer_id);
        for r in &mut mt.routes {
            if r.target_id > mixer_id {
                r.target_id -= 1;
            }
        }
        if mt.strip.peak_source_mixer == mixer_id {
            mt.strip.peak_source_mixer = 0;
        } else if mt.strip.peak_source_mixer > mixer_id {
            mt.strip.peak_source_mixer -= 1;
        }
        if mt.strip.sidechain.source_mixer == mixer_id {
            mt.strip.sidechain.source_mixer = 1.min(max_after);
            mt.strip.sidechain.enabled = false;
        } else if mt.strip.sidechain.source_mixer > mixer_id {
            mt.strip.sidechain.source_mixer -= 1;
        }
    }
    for ch in &mut proj.channels {
        if ch.mixer_track == mixer_id {
            ch.mixer_track = 0;
        } else if ch.mixer_track > mixer_id {
            ch.mixer_track -= 1;
        }
    }
    for ac in &mut proj.audio_clips {
        if ac.mixer_track == mixer_id {
            ac.mixer_track = 0;
        } else if ac.mixer_track > mixer_id {
            ac.mixer_track -= 1;
        }
    }
    proj.mod_wires.retain(|w| w.mixer_id != mixer_id);
    for w in &mut proj.mod_wires {
        if w.mixer_id > mixer_id {
            w.mixer_id -= 1;
        }
    }
    proj.automation_clips.retain(|auc| {
        !matches!(
            auc.target,
            AutomationTarget::MixerVolume { mixer_id: m }
                | AutomationTarget::MixerPan { mixer_id: m }
                | AutomationTarget::StripFilterCutoff { mixer_id: m }
                | AutomationTarget::StripFilterReso { mixer_id: m }
                | AutomationTarget::StripWidth { mixer_id: m }
                | AutomationTarget::StripDrive { mixer_id: m }
                | AutomationTarget::SidechainDepth { mixer_id: m }
                | AutomationTarget::TremoloDepth { mixer_id: m }
                | AutomationTarget::TremoloPan { mixer_id: m }
                | AutomationTarget::SendAmount { mixer_id: m, .. }
                if m == mixer_id
        )
    });
    for auc in &mut proj.automation_clips {
        match &mut auc.target {
            AutomationTarget::MixerVolume { mixer_id: m }
            | AutomationTarget::MixerPan { mixer_id: m }
            | AutomationTarget::StripFilterCutoff { mixer_id: m }
            | AutomationTarget::StripFilterReso { mixer_id: m }
            | AutomationTarget::StripWidth { mixer_id: m }
            | AutomationTarget::StripDrive { mixer_id: m }
            | AutomationTarget::SidechainDepth { mixer_id: m }
            | AutomationTarget::TremoloDepth { mixer_id: m }
            | AutomationTarget::TremoloPan { mixer_id: m }
            | AutomationTarget::SendAmount { mixer_id: m, .. }
                if *m > mixer_id =>
            {
                *m -= 1;
            }
            _ => {}
        }
    }

    state
        .audio
        .send_command(AudioCommand::RemoveMixerTrack { mixer_id });
    state
        .audio
        .send_command(AudioCommand::SetModWires(Box::new(proj.mod_wires.clone())));
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    Ok(proj.clone())
}

#[tauri::command]
fn set_mixer_routes(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
    routes: Vec<MixerRouteDto>,
) -> Result<ProjectSnapshotDto, String> {
    let mut proj = state.project.inner.lock().unwrap();
    if mixer_id == 0 || mixer_id >= proj.mixer_tracks.len() {
        return Err("Master не может роутиться наружу".into());
    }
    if has_routing_cycle(&proj.mixer_tracks, mixer_id, &routes) {
        return Err("Нельзя создать циклическую петлю маршрутизации".into());
    }

    let cleaned: Vec<MixerRouteDto> = routes
        .into_iter()
        .filter(|r| r.target_id < proj.mixer_tracks.len() && r.target_id != mixer_id)
        .map(|mut r| {
            r.amount = r.amount.clamp(0.0, 1.5);
            r
        })
        .collect();

    if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mixer_id) {
        mt.routes = cleaned.clone();
    }

    state.audio.send_command(AudioCommand::SetMixerRoutes {
        mixer_id,
        routes: cleaned,
    });
    Ok(proj.clone())
}

#[tauri::command]
fn set_mixer_track_mix(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
    volume: f32,
    pan: f32,
    mute: bool,
    solo: bool,
) -> ProjectSnapshotDto {
    state.audio.send_command(AudioCommand::SetMixerTrackMix {
        mixer_id,
        volume,
        pan,
        mute,
        solo,
    });
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mixer_id) {
        mt.volume = volume;
        mt.pan = pan;
        mt.mute = mute;
        mt.solo = solo;
    }
    proj.clone()
}

// === ADVANCED INSPECTOR COMMANDS ===
#[tauri::command]
fn set_channel_strip(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
    config: ChannelStripConfig,
) {
    state.audio.send_command(AudioCommand::SetChannelStrip {
        mixer_id,
        config: Box::new(config.clone()),
    });
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mixer_id) {
        mt.strip = config;
    }
}

#[tauri::command]
fn set_mod_wires(state: tauri::State<'_, AppState>, wires: Vec<ModWireDto>) {
    state
        .audio
        .send_command(AudioCommand::SetModWires(Box::new(wires.clone())));
    let mut proj = state.project.inner.lock().unwrap();
    proj.mod_wires = wires;
}

#[tauri::command]
fn poll_last_touched_param(state: tauri::State<'_, AppState>) -> Option<LastTouchedDto> {
    state.plugins.last_touched.lock().unwrap().clone()
}

#[tauri::command]
fn set_channel_notes(
    state: tauri::State<'_, AppState>,
    pattern_id: usize,
    channel_id: usize,
    mut notes: Vec<PianoNote>,
) -> ProjectSnapshotDto {
    notes.sort_by(|a, b| a.start_beat.total_cmp(&b.start_beat));
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(pat) = proj.patterns.iter_mut().find(|p| p.id == pattern_id) {
        if let Some(slot) = pat.channel_notes.get_mut(channel_id) {
            *slot = notes;
        }
    }
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &proj);
    proj.clone()
}

#[tauri::command]
fn send_note(
    state: tauri::State<'_, AppState>,
    channel_id: usize,
    key: u8,
    velocity: f32,
    is_on: bool,
) {
    if is_on {
        state
            .audio
            .send_command(AudioCommand::NoteOn { channel_id, key, velocity });
        state.midi.bump_activity("Note");
    } else {
        state
            .audio
            .send_command(AudioCommand::NoteOff { channel_id, key });
    }
}

#[tauri::command]
fn get_midi_status(state: tauri::State<'_, AppState>) -> MidiStatusDto {
    state.midi.reconnect();
    state.midi.status()
}

#[tauri::command]
fn poll_midi_status(state: tauri::State<'_, AppState>) -> MidiStatusDto {
    state.midi.status()
}

#[tauri::command]
fn select_midi_input(
    state: tauri::State<'_, AppState>,
    port_name: Option<String>,
) -> MidiStatusDto {
    state.midi.select_port(port_name)
}

#[tauri::command]
fn set_active_midi_channel(state: tauri::State<'_, AppState>, channel_id: usize) {
    state.midi.set_active_channel(channel_id);
}

#[tauri::command]
fn set_typing_piano(
    state: tauri::State<'_, AppState>,
    enabled: bool,
    octave_offset: i32,
) -> MidiStatusDto {
    state.midi.set_typing_piano(enabled, octave_offset);
    state.midi.status()
}

#[tauri::command]
fn sync_plugin_viewports(
    app: tauri::AppHandle,
    workspace_rect: RectDto,
    css_width: f64,
    css_height: f64,
    layouts: Vec<PluginViewportLayoutDto>,
) {
    let _ = app.run_on_main_thread(move || {
        win32_window::sync_viewports_on_main_thread(workspace_rect, css_width, css_height, layouts);
    });
}

#[tauri::command]
fn get_plugin_viewport_size(instance_id: u64) -> Option<(u32, u32, bool)> {
    win32_window::get_viewport_size(instance_id)
}

#[tauri::command]
fn hide_plugin_gui(app: tauri::AppHandle, instance_id: u64) {
    let _ = app.run_on_main_thread(move || {
        win32_window::hide_viewport_by_id(instance_id);
    });
}

#[tauri::command]
fn poll_telemetry(state: tauri::State<'_, AppState>) -> tauri::ipc::Response {
    tauri::ipc::Response::new(state.audio.read_telemetry_bytes())
}

#[tauri::command]
async fn scan_plugins() -> Vec<DiscoveredPlugin> {
    tauri::async_runtime::spawn_blocking(scan_all_plugins)
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn rescan_all_plugins() -> Vec<DiscoveredPlugin> {
    tauri::async_runtime::spawn_blocking(|| plugins::scanner::scan_all_plugins_safe(true))
        .await
        .unwrap_or_default()
}

#[tauri::command]
fn get_plugin_blacklist() -> Vec<plugins::scanner::BlacklistedPlugin> {
    plugins::scanner::load_blacklist().into_values().collect()
}

#[tauri::command]
async fn load_plugin(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    target_channel_id: usize,
    target_mixer_id: usize,
    replace_channel: Option<bool>,
    replace_fx_index: Option<usize>,
    format: String,
    path: String,
    plugin_id: String,
    name: String,
    is_instrument: bool,
) -> Result<ProjectSnapshotDto, String> {
    let instance_id = state.plugins.next_id.fetch_add(1, Ordering::Relaxed);
    let sample_rate = state.audio.current_sample_rate();
    let audio = Arc::clone(&state.audio);
    let registry = Arc::clone(&state.plugins);
    let project = Arc::clone(&state.project);
    let force_replace = replace_channel.unwrap_or(false);
    let app_for_emit = app.clone();

    let (tx, rx) = mpsc::sync_channel::<Result<ProjectSnapshotDto, String>>(1);

    app.run_on_main_thread(move || {
        let res = AnyMainPlugin::load_on_main_thread(
            instance_id,
            &format,
            &path,
            &plugin_id,
            &name,
            is_instrument,
            sample_rate,
        )
        .map(|(mut main_plug, mut proc_handle)| {
            let proc_handle = std::thread::spawn(move || {
                proc_handle.warmup(sample_rate as f32);
                proc_handle
            })
            .join()
            .unwrap();
            if let Ok(gui_info) = main_plug.open_gui() {
                let _ = app_for_emit.emit("aura:plugin-opened", gui_info);
            }
            if let Ok(mut map) = registry.loaded.lock() {
                map.insert(instance_id, main_plug);
            }
            if let Ok(mut names) = registry.names.lock() {
                names.insert(instance_id, name.clone());
            }

            let mut proj = project.inner.lock().unwrap();
            if is_instrument {
                let target_exists = target_channel_id < proj.channels.len();
                let replace_existing = target_exists
                    && (force_replace
                        || proj
                            .channels
                            .get(target_channel_id)
                            .is_some_and(|c| {
                                c.source == BuiltinSource::MiniSynth || c.source == BuiltinSource::None
                            }));

                let ch_id = if replace_existing {
                    target_channel_id
                } else if proj.channels.len() < MAX_CHANNELS {
                    let new_id = proj.channels.len();
                    let max_mix = proj.mixer_tracks.len().saturating_sub(1);
                    let mixer_track = (new_id + 1).min(max_mix);
                    proj.channels.push(ChannelDto {
                        id: new_id,
                        name: name.clone(),
                        color: "#a855f7".into(),
                        source: BuiltinSource::None,
                        sample_path: None,
                        instrument_id: Some(instance_id),
                        instrument_name: Some(name.clone()),
                        instrument_format: Some(format.clone()),
                        instrument_path: Some(path.clone()),
                        instrument_plugin_id: Some(plugin_id.clone()),
                        instrument_state_b64: None,
                        default_note: 60,
                        mixer_track,
                        volume: 0.85,
                        pan: 0.0,
                        mute: false,
                        solo: false,
                        sample_settings: SampleSettingsDto::default(),
                    });
                    audio.send_command(AudioCommand::AddChannel {
                        channel_id: new_id,
                        source: BuiltinSource::None,
                        mixer_track,
                    });
                    new_id
                } else {
                    target_channel_id
                };

                if replace_existing {
                    if let Some(ch) = proj.channels.iter_mut().find(|c| c.id == ch_id) {
                        ch.name = name.clone();
                        ch.source = BuiltinSource::None;
                        ch.sample_path = None;
                        ch.instrument_id = Some(instance_id);
                        ch.instrument_name = Some(name);
                        ch.instrument_format = Some(format);
                        ch.instrument_path = Some(path);
                        ch.instrument_plugin_id = Some(plugin_id);
                        ch.instrument_state_b64 = None;
                        ch.sample_settings = SampleSettingsDto::default();
                    }
                    audio.send_command(AudioCommand::SetChannelSample {
                        channel_id: ch_id,
                        sample: None,
                    });
                    audio.send_command(AudioCommand::SetChannelSampleSettings {
                        channel_id: ch_id,
                        settings: SampleSettingsDto::default(),
                        stretch_stream: None,
                    });
                    audio.send_command(AudioCommand::SetChannelSource {
                        channel_id: ch_id,
                        source: BuiltinSource::None,
                    });
                }

                audio.send_command(AudioCommand::SetChannelInstrument {
                    channel_id: ch_id,
                    instrument: Some(proc_handle),
                });
            } else {
                let fx_dto = FxDeviceDto {
                    instance_id,
                    name,
                    bypass: false,
                    config: DeviceConfigDto::PluginFx {
                        format,
                        path,
                        plugin_id,
                        state_b64: None,
                    },
                };
                if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == target_mixer_id) {
                    if let Some(idx) = replace_fx_index.filter(|&i| i < mt.fx_chain.len()) {
                        mt.fx_chain[idx] = fx_dto;
                        audio.send_command(AudioCommand::ReplaceFx {
                            mixer_id: target_mixer_id,
                            index: idx,
                            device: TrackDevice::Plugin(proc_handle),
                        });
                    } else {
                        mt.fx_chain.push(fx_dto);
                        audio.send_command(AudioCommand::InsertFx {
                            mixer_id: target_mixer_id,
                            device: TrackDevice::Plugin(proc_handle),
                        });
                    }
                } else {
                    audio.send_command(AudioCommand::InsertFx {
                        mixer_id: target_mixer_id,
                        device: TrackDevice::Plugin(proc_handle),
                    });
                }
            }
            proj.clone()
        });

        let _ = tx.send(res);
    })
    .map_err(|e| format!("Main thread dispatch failed: {e}"))?;

    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(Err("Channel closed".into())))
        .await
        .map_err(|e| format!("Join error: {e}"))?
}

#[tauri::command]
async fn open_plugin_gui(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    instance_id: u64,
) -> Result<PluginGuiInfo, String> {
    let registry = Arc::clone(&state.plugins);
    let app_for_emit = app.clone();
    let (tx, rx) = mpsc::sync_channel::<Result<PluginGuiInfo, String>>(1);

    app.run_on_main_thread(move || {
        let res = if let Ok(mut map) = registry.loaded.lock() {
            if let Some(plug) = map.get_mut(&instance_id) {
                plug.open_gui()
            } else {
                Err("Plugin instance not found".into())
            }
        } else {
            Err("Lock error".into())
        };
        if let Ok(ref info) = res {
            let _ = app_for_emit.emit("aura:plugin-opened", info.clone());
        }
        let _ = tx.send(res);
    })
    .map_err(|e| format!("{e}"))?;

    tauri::async_runtime::spawn_blocking(move || rx.recv().unwrap_or(Err("Channel closed".into())))
        .await
        .map_err(|e| format!("{e}"))?
}

#[tauri::command]
fn toggle_fx_bypass(
    state: tauri::State<'_, AppState>,
    instance_id: u64,
    bypass: bool,
) -> ProjectSnapshotDto {
    state
        .audio
        .send_command(AudioCommand::SetFxBypass { instance_id, bypass });
    let mut proj = state.project.inner.lock().unwrap();
    for mt in proj.mixer_tracks.iter_mut() {
        if let Some(d) = mt.fx_chain.iter_mut().find(|d| d.instance_id == instance_id) {
            d.bypass = bypass;
            break;
        }
    }
    proj.clone()
}

#[tauri::command]
fn move_fx(
    state: tauri::State<'_, AppState>,
    mixer_id: usize,
    from_idx: usize,
    to_idx: usize,
) -> ProjectSnapshotDto {
    state.audio.send_command(AudioCommand::MoveFx {
        mixer_id,
        from_idx,
        to_idx,
    });
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == mixer_id) {
        let len = mt.fx_chain.len();
        if from_idx < len && to_idx < len && from_idx != to_idx {
            let item = mt.fx_chain.remove(from_idx);
            mt.fx_chain.insert(to_idx, item);
        }
    }
    proj.clone()
}

#[tauri::command]
fn remove_fx(state: tauri::State<'_, AppState>, instance_id: u64) -> ProjectSnapshotDto {
    state
        .audio
        .send_command(AudioCommand::RemoveFx { instance_id });
    let mut proj = state.project.inner.lock().unwrap();
    for mt in proj.mixer_tracks.iter_mut() {
        mt.fx_chain.retain(|d| d.instance_id != instance_id);
    }
    proj.clone()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let audio = Arc::new(AudioEngine::new());
    let plugins = Arc::new(PluginRegistry::new());
    let project = Arc::new(ProjectState::new());
    let samples = Arc::new(SampleCache::new());
    let recorder = Arc::new(RecorderManager::new(Arc::clone(&samples)));
    let midi = Arc::new(MidiManager::new(Arc::clone(&audio)));

    let audio_for_pump = Arc::clone(&audio);
    let plugins_for_pump = Arc::clone(&plugins);
    let audio_for_setup = Arc::clone(&audio);
    let midi_for_setup = Arc::clone(&midi);

    tauri::Builder::default()
        .manage(AppState {
            audio,
            plugins,
            project,
            samples,
            recorder,
            midi,
        })
        .on_window_event(|window, event| {
            if matches!(
                event,
                tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)
            ) {
                win32_window::reapply_cached_layouts_on_main_thread(window.app_handle());
            }
        })
        .setup(move |app| {
            let app_handle = app.handle().clone();
            if let Some(main_win) = app.get_webview_window("main") {
                if let Ok(hwnd) = main_win.hwnd() {
                    let h = hwnd.0 as usize;
                    let ah = app_handle.clone();
                    let mm = Arc::clone(&midi_for_setup);
                    let au = Arc::clone(&audio_for_setup);
                    let _ = app_handle.run_on_main_thread(move || {
                        win32_window::init_main_window(h, ah, mm, au);
                    });
                }
            }
            let pump_in_flight = Arc::new(std::sync::atomic::AtomicBool::new(false));
            std::thread::Builder::new()
                .name("aura-plugin-pump".into())
                .spawn(move || loop {
                    std::thread::sleep(Duration::from_millis(16));
                    if pump_in_flight.swap(true, Ordering::AcqRel) {
                        continue;
                    }
                    let flag_done = Arc::clone(&pump_in_flight);
                    let audio_ref = Arc::clone(&audio_for_pump);
                    let reg_ref = Arc::clone(&plugins_for_pump);
                    let scheduled = app_handle.run_on_main_thread(move || {
                        let retired = audio_ref.pop_retired_resources();
                        if let Ok(mut map) = reg_ref.loaded.lock() {
                            for (&id, plug) in map.iter_mut() {
                                plug.tick_main_thread();
                                if let Some((param_id, param_name, value)) = plug.poll_last_touched() {
                                    let p_name = reg_ref
                                        .names
                                        .lock()
                                        .ok()
                                        .and_then(|n| n.get(&id).cloned())
                                        .unwrap_or_else(|| "VST3".into());
                                    if let Ok(mut lt) = reg_ref.last_touched.lock() {
                                        *lt = Some(LastTouchedDto {
                                            instance_id: id,
                                            plugin_name: p_name,
                                            param_id,
                                            param_name,
                                            value,
                                        });
                                    }
                                }
                            }
                            for old_proc in retired {
                                let id = old_proc.instance_id();
                                drop(old_proc);
                                if let Ok(mut names) = reg_ref.names.lock() {
                                    names.remove(&id);
                                }
                                if let Some(main_plug) = map.remove(&id) {
                                    main_plug.shutdown_on_main_thread();
                                }
                            }
                        }
                        flag_done.store(false, Ordering::Release);
                    });
                    if scheduled.is_err() {
                        pump_in_flight.store(false, Ordering::Release);
                    }
                })
                .ok();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_audio_status,
            configure_audio,
            set_playing,
            set_bpm,
            get_plugin_viewport_size,
            set_master_gain,
            reset_playhead,
            seek_beats,
            set_inspected_mixer,
            get_project_snapshot,
            set_song_mode,
            select_pattern,
            create_pattern,
            delete_pattern,
            restore_project_state,
            set_audio_live_routing,
            get_audio_live_meters,
            split_pattern_by_channel,
            get_midi_status,
            poll_midi_status,
            select_midi_input,
            set_active_midi_channel,
            set_typing_piano,
            sync_plugin_viewports,
            hide_plugin_gui,
            set_playlist_state,
            upsert_playlist_clip,
            delete_playlist_clip,
            update_audio_clip,
            delete_audio_clip,
            add_audio_clip_to_playlist,
            load_sample_to_channel,
            get_waveform_slice,
            update_channel_sample_settings,
            update_audio_clip_settings,
            make_audio_clip_unique,
            update_audio_clip_group_mix,
            delete_audio_clip_group,
            pick_audio_file_for_target,
            get_media_folders,
            pick_and_add_media_folder,
            remove_media_folder,
            list_dir_entries,
            search_media_files,
            preview_audio_file,
            stop_audio_preview,
            save_project_file,
            open_project_file,
            new_project,
            rename_mixer_track,
            rename_channel,
            rename_pattern,
            rename_playlist_lane,
            set_auto_gain_master,
            set_mixer_auto_gain,
            auto_balance_beat,
            commit_auto_gain_to_faders,
            set_mixer_arm,
            set_mixer_monitor,
            set_recording_options,
            set_recording,
            poll_recording_state,
            add_channel,
            delete_channel,
            set_channel_mix,
            add_mixer_track,
            delete_mixer_track,
            set_mixer_routes,
            set_mixer_track_mix,
            set_channel_strip,
            set_mod_wires,
            poll_last_touched_param,
            set_channel_notes,
            send_note,
            poll_telemetry,
            scan_plugins,
            rescan_all_plugins,
            get_plugin_blacklist,
            load_plugin,
            open_plugin_gui,
            toggle_fx_bypass,
            move_fx,
            remove_fx,
            set_loop_range,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}