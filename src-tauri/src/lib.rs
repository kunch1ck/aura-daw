mod audio;
mod plugins;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use plugins::clap_host::DiscoveredPlugin;
use plugins::{scan_all_plugins, AnyMainPlugin};

use audio::decoder::{is_supported_audio_ext, SampleCache};
use audio::engine::{build_starter_arrangement, AudioEngine};
use audio::protocol::{
    ArrangementSnapshot, AudioClipDto, AudioCommand, AudioConfigStatus, AudioPreviewDto,
    BuiltinSource, ChannelDto, DeviceConfigDto, FxDeviceDto, MediaEntryDto, MixerTrackDto,
    PatternData, PianoNote, PlaylistClip, ProjectSnapshotDto, RtAudioClip, TrackDevice,
    MAX_CHANNELS, MAX_MIXER_TRACKS,
};
use plugins::clap_host::{scan_clap_plugins, MainThreadPlugin};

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

struct ProjectState {
    inner: Mutex<ProjectSnapshotDto>,
    next_clip_id: AtomicU64,
    media_folders: Mutex<Vec<String>>,
    current_project_path: Mutex<Option<String>>,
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
                default_note: 36,
                mixer_track: 1,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
            },
            ChannelDto {
                id: 1,
                name: "Snare / Clap".into(),
                color: "#eab308".into(),
                source: BuiltinSource::Snare,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                default_note: 38,
                mixer_track: 2,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
            },
            ChannelDto {
                id: 2,
                name: "Closed Hat".into(),
                color: "#22d3ee".into(),
                source: BuiltinSource::ClosedHat,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                default_note: 42,
                mixer_track: 3,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
            },
            ChannelDto {
                id: 3,
                name: "Open Hat".into(),
                color: "#38bdf8".into(),
                source: BuiltinSource::OpenHat,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                default_note: 46,
                mixer_track: 4,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
            },
            ChannelDto {
                id: 4,
                name: "Aura Synth".into(),
                color: "#a855f7".into(),
                source: BuiltinSource::MiniSynth,
                sample_path: None,
                instrument_id: None,
                instrument_name: None,
                default_note: 48,
                mixer_track: 5,
                volume: 0.85,
                pan: 0.0,
                mute: false,
                solo: false,
            },
        ];

        let mix_colors = [
            "#22d3ee", "#f97316", "#eab308", "#22d3ee", "#38bdf8", "#a855f7", "#10b981", "#ec4899",
            "#6366f1", "#14b8a6", "#f43f5e", "#8b5cf6", "#0ea5e9", "#84cc16", "#f59e0b", "#ef4444", "#94a3b8",
        ];

        let mut mixer_tracks = Vec::with_capacity(MAX_MIXER_TRACKS);
        for id in 0..MAX_MIXER_TRACKS {
            mixer_tracks.push(MixerTrackDto {
                id,
                name: if id == 0 {
                    "Master".into()
                } else {
                    format!("Insert {id}")
                },
                color: mix_colors[id % mix_colors.len()].into(),
                volume: 1.0,
                pan: 0.0,
                mute: false,
                solo: false,
                fx_chain: vec![],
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
                active_pattern_id: 0,
                song_mode: true,
            }),
            next_clip_id: AtomicU64::new(100),
            media_folders: Mutex::new(load_saved_media_folders()),
            current_project_path: Mutex::new(None),
        }
    }

    fn sync_arrangement_to_audio(
        &self,
        audio: &AudioEngine,
        samples: &SampleCache,
        snap: &ProjectSnapshotDto,
    ) {
        let rt_audio_clips: Vec<RtAudioClip> = snap
            .audio_clips
            .iter()
            .filter_map(|ac| {
                samples
                    .get_or_decode(&ac.file_path)
                    .ok()
                    .map(|decoded| RtAudioClip {
                        lane: ac.lane,
                        start_beat: ac.start_beat,
                        duration_beats: ac.duration_beats,
                        audio: decoded,
                    })
            })
            .collect();

        audio.send_command(AudioCommand::SetArrangement(Box::new(ArrangementSnapshot {
            patterns: snap.patterns.clone(),
            clips: snap.clips.clone(),
            audio_clips: rt_audio_clips,
        })));
    }
}

struct PluginRegistry {
    next_id: AtomicU64,
    loaded: Mutex<HashMap<u64, AnyMainPlugin>>,
}

unsafe impl Send for PluginRegistry {}
unsafe impl Sync for PluginRegistry {}

impl PluginRegistry {
    fn new() -> Self {
        Self {
            next_id: AtomicU64::new(2000),
            loaded: Mutex::new(HashMap::new()),
        }
    }
}

struct AppState {
    audio: Arc<AudioEngine>,
    plugins: Arc<PluginRegistry>,
    project: Arc<ProjectState>,
    samples: Arc<SampleCache>,
}

#[tauri::command]
fn get_audio_status(state: tauri::State<'_, AppState>) -> AudioConfigStatus {
    state.audio.get_status()
}

#[tauri::command]
fn configure_audio(
    state: tauri::State<'_, AppState>,
    driver_name: Option<String>,
    device_name: Option<String>,
    buffer_size: Option<u32>,
) -> AudioConfigStatus {
    state
        .audio
        .configure_audio(driver_name, device_name, buffer_size)
}

#[tauri::command]
fn set_playing(state: tauri::State<'_, AppState>, playing: bool) {
    state.audio.send_command(AudioCommand::SetPlaying(playing));
}

#[tauri::command]
fn set_bpm(state: tauri::State<'_, AppState>, bpm: f32) {
    let clamped = bpm.clamp(20.0, 300.0);
    state.audio.send_command(AudioCommand::SetBpm(clamped));
    state.project.inner.lock().unwrap().bpm = clamped;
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
fn set_inspected_mixer(state: tauri::State<'_, AppState>, mixer_id: usize) {
    state.audio.set_inspected_mixer(mixer_id);
}

#[tauri::command]
fn get_project_snapshot(state: tauri::State<'_, AppState>) -> ProjectSnapshotDto {
    state.project.inner.lock().unwrap().clone()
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
                let cid = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
                updated_clips.push(PlaylistClip {
                    id: cid,
                    pattern_id: new_pid,
                    lane: clip.lane + idx,
                    start_beat: clip.start_beat,
                    duration_beats: clip.duration_beats,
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
fn upsert_playlist_clip(
    state: tauri::State<'_, AppState>,
    mut clip: PlaylistClip,
) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
    if clip.id == 0 {
        clip.id = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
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
fn update_audio_clip(state: tauri::State<'_, AppState>, clip: AudioClipDto) -> ProjectSnapshotDto {
    let mut proj = state.project.inner.lock().unwrap();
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
) -> Result<ProjectSnapshotDto, String> {
    let samples = Arc::clone(&state.samples);
    let path_clone = path.clone();
    let decoded = tauri::async_runtime::spawn_blocking(move || samples.get_or_decode(&path_clone))
        .await
        .map_err(|e| format!("{e}"))??;

    let mut proj = state.project.inner.lock().unwrap();
    let duration_beats = (decoded.duration_secs * (proj.bpm as f64) / 60.0).max(0.25);
    let id = state.project.next_clip_id.fetch_add(1, Ordering::Relaxed);
    proj.audio_clips.push(AudioClipDto {
        id,
        name: decoded.name.clone(),
        file_path: decoded.path.clone(),
        lane,
        start_beat: start_beat.max(0.0),
        duration_beats,
        color: "#10b981".into(),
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
    let path_clone = path.clone();
    let decoded = tauri::async_runtime::spawn_blocking(move || samples.get_or_decode(&path_clone))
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
        let mixer_track = (new_id + 1).min(MAX_MIXER_TRACKS - 1);
        proj.channels.push(ChannelDto {
            id: new_id,
            name: decoded.name.clone(),
            color: "#10b981".into(),
            source: BuiltinSource::Sampler,
            sample_path: Some(decoded.path.clone()),
            instrument_id: None,
            instrument_name: None,
            default_note: 60,
            mixer_track,
            volume: 0.85,
            pan: 0.0,
            mute: false,
            solo: false,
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
        ch.default_note = 60;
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

    let json = {
        let proj = state.project.inner.lock().unwrap();
        serde_json::to_string_pretty(&*proj).map_err(|e| format!("{e}"))?
    };

    std::fs::write(&path, json).map_err(|e| format!("Не удалось сохранить проект: {e}"))?;
    let path_str = path.to_string_lossy().into_owned();
    *state.project.current_project_path.lock().unwrap() = Some(path_str.clone());
    Ok(Some(path_str))
}

#[tauri::command]
async fn open_project_file(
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

    state.audio.send_command(AudioCommand::SetPlaying(false));
    state.audio.send_command(AudioCommand::SetBpm(loaded.bpm));
    state
        .audio
        .send_command(AudioCommand::SetSongMode(loaded.song_mode));
    state
        .audio
        .send_command(AudioCommand::SetActivePattern(loaded.active_pattern_id));

    for ch in &mut loaded.channels {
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
        if let Some(sp) = &ch.sample_path {
            if let Ok(dec) = state.samples.get_or_decode(sp) {
                state.audio.send_command(AudioCommand::SetChannelSample {
                    channel_id: ch.id,
                    sample: Some(dec),
                });
            }
        }
    }

    for mt in &loaded.mixer_tracks {
        state.audio.send_command(AudioCommand::SetMixerTrackMix {
            mixer_id: mt.id,
            volume: mt.volume,
            pan: mt.pan,
            mute: mt.mute,
            solo: mt.solo,
        });
    }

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
    state.audio.send_command(AudioCommand::SetPlaying(false));
    state.audio.send_command(AudioCommand::ResetPlayhead);
    let fresh = ProjectState::new();
    let snap = fresh.inner.lock().unwrap().clone();
    state.audio.send_command(AudioCommand::SetBpm(snap.bpm));
    state
        .audio
        .send_command(AudioCommand::SetSongMode(snap.song_mode));
    state
        .audio
        .send_command(AudioCommand::SetActivePattern(snap.active_pattern_id));
    state
        .project
        .sync_arrangement_to_audio(&state.audio, &state.samples, &snap);
    *state.project.current_project_path.lock().unwrap() = None;
    *state.project.inner.lock().unwrap() = snap.clone();
    snap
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
    let mixer_track = (channel_id + 1).min(MAX_MIXER_TRACKS - 1);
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
        default_note,
        mixer_track,
        volume: 0.85,
        pan: 0.0,
        mute: false,
        solo: false,
    });

    state.audio.send_command(AudioCommand::AddChannel {
        channel_id,
        source,
        mixer_track,
    });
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
    state.audio.send_command(AudioCommand::SetChannelMix {
        channel_id,
        volume,
        pan,
        mute,
        solo,
        mixer_track,
    });
    let mut proj = state.project.inner.lock().unwrap();
    if let Some(ch) = proj.channels.iter_mut().find(|c| c.id == channel_id) {
        ch.volume = volume;
        ch.pan = pan;
        ch.mute = mute;
        ch.solo = solo;
        ch.mixer_track = mixer_track.min(MAX_MIXER_TRACKS - 1);
    }
    proj.clone()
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
    } else {
        state
            .audio
            .send_command(AudioCommand::NoteOff { channel_id, key });
    }
}

#[tauri::command]
fn poll_telemetry(state: tauri::State<'_, AppState>) -> tauri::ipc::Response {
    tauri::ipc::Response::new(state.audio.read_telemetry_bytes())
}

#[tauri::command]
async fn scan_plugins() -> Vec<DiscoveredPlugin> {
    tauri::async_runtime::spawn_blocking(scan_all_plugins).await.unwrap_or_default()
}

#[tauri::command]
async fn load_plugin(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    target_channel_id: usize,
    target_mixer_id: usize,
    replace_channel: Option<bool>,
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
        .map(|(mut main_plug, proc_handle)| {
            let _ = main_plug.open_gui();
            if let Ok(mut map) = registry.loaded.lock() {
                map.insert(instance_id, main_plug);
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
                    let mixer_track = (new_id + 1).min(MAX_MIXER_TRACKS - 1);
                    proj.channels.push(ChannelDto {
                        id: new_id,
                        name: name.clone(),
                        color: "#a855f7".into(),
                        source: BuiltinSource::None,
                        sample_path: None,
                        instrument_id: Some(instance_id),
                        instrument_name: Some(name.clone()),
                        default_note: 60,
                        mixer_track,
                        volume: 0.85,
                        pan: 0.0,
                        mute: false,
                        solo: false,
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
                    }
                    audio.send_command(AudioCommand::SetChannelSample {
                        channel_id: ch_id,
                        sample: None,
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
                audio.send_command(AudioCommand::InsertFx {
                    mixer_id: target_mixer_id,
                    device: TrackDevice::Plugin(proc_handle),
                });
                if let Some(mt) = proj.mixer_tracks.iter_mut().find(|m| m.id == target_mixer_id) {
                    mt.fx_chain.push(FxDeviceDto {
                        instance_id,
                        name,
                        bypass: false,
                        config: DeviceConfigDto::PluginFx { format },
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
) -> Result<(), String> {
    let registry = Arc::clone(&state.plugins);
    let (tx, rx) = mpsc::sync_channel::<Result<(), String>>(1);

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

    let audio_for_pump = Arc::clone(&audio);
    let plugins_for_pump = Arc::clone(&plugins);

    tauri::Builder::default()
        .manage(AppState {
            audio,
            plugins,
            project,
            samples,
        })
        .setup(move |app| {
            let app_handle = app.handle().clone();
            std::thread::Builder::new()
                .name("aura-plugin-pump".into())
                .spawn(move || loop {
                    std::thread::sleep(Duration::from_millis(16));
                    let audio_ref = Arc::clone(&audio_for_pump);
                    let reg_ref = Arc::clone(&plugins_for_pump);
                    let _ = app_handle.run_on_main_thread(move || {
                        let retired = audio_ref.pop_retired_resources();
                        if let Ok(mut map) = reg_ref.loaded.lock() {
                            for plug in map.values_mut() {
                                plug.tick_main_thread();
                            }
                            for old_proc in retired {
                                let id = old_proc.instance_id();
                                drop(old_proc);
                                if let Some(main_plug) = map.remove(&id) {
                                    main_plug.shutdown_on_main_thread();
                                }
                            }
                        }
                    });
                })
                .ok();
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_audio_status,
            configure_audio,
            set_playing,
            set_bpm,
            set_master_gain,
            reset_playhead,
            seek_beats,
            set_inspected_mixer,
            get_project_snapshot,
            set_song_mode,
            select_pattern,
            create_pattern,
            delete_pattern,
            split_pattern_by_channel,
            upsert_playlist_clip,
            delete_playlist_clip,
            update_audio_clip,
            delete_audio_clip,
            add_audio_clip_to_playlist,
            load_sample_to_channel,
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
            add_channel,
            set_channel_mix,
            set_mixer_track_mix,
            set_channel_notes,
            send_note,
            poll_telemetry,
            scan_plugins,
            load_plugin,
            open_plugin_gui,
            toggle_fx_bypass,
            remove_fx,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}