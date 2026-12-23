use std::fs::File;
use std::io::{BufWriter, Seek, SeekFrom, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rtrb::Consumer;

use super::decoder::SampleCache;
use super::protocol::{AudioClipDto, LiveRecClipDto, RecordingPollDto};

pub enum RecCtrlMsg {
    StartTrack {
        mixer_id: usize,
        lane: usize,
        start_beat: f64,
        bpm: f32,
        sample_rate: u32,
        latency_beats: f64,
        loop_bounds: Option<(f64, f64)>,
        cons: Consumer<f32>,
    },
    StopAll,
}

struct ActiveTrackWriter {
    mixer_id: usize,
    lane: usize,
    start_beat: f64,
    take_idx: usize,
    bpm: f32,
    sample_rate: u32,
    latency_beats: f64,
    loop_bounds: Option<(f64, f64)>,
    take_max_samples: usize,
    samples_in_take: usize,
    path: PathBuf,
    writer: BufWriter<File>,
    data_bytes: u32,
    cons: Consumer<f32>,
    bucket_acc_l_min: f32,
    bucket_acc_l_max: f32,
    bucket_samples: usize,
    bucket_size: usize,
    live_min: Vec<f32>,
    live_max: Vec<f32>,
}

fn recordings_dir() -> PathBuf {
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let p = PathBuf::from(profile).join("Music").join("Aura DAW").join("Recordings");
        if std::fs::create_dir_all(&p).is_ok() {
            return p;
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let p = PathBuf::from(appdata).join("aura-daw").join("Recordings");
        let _ = std::fs::create_dir_all(&p);
        return p;
    }
    PathBuf::from("Recordings")
}

fn write_wav_header(w: &mut BufWriter<File>, sample_rate: u32, data_bytes: u32) -> std::io::Result<()> {
    let riff_size = 36u32.saturating_add(data_bytes);
    let byte_rate = sample_rate * 8; // 2 ch * 4 bytes float32
    w.write_all(b"RIFF")?;
    w.write_all(&riff_size.to_le_bytes())?;
    w.write_all(b"WAVE")?;
    w.write_all(b"fmt ")?;
    w.write_all(&16u32.to_le_bytes())?;
    w.write_all(&3u16.to_le_bytes())?; // IEEE_FLOAT
    w.write_all(&2u16.to_le_bytes())?; // Stereo
    w.write_all(&sample_rate.to_le_bytes())?;
    w.write_all(&byte_rate.to_le_bytes())?;
    w.write_all(&8u16.to_le_bytes())?; // BlockAlign
    w.write_all(&32u16.to_le_bytes())?; // BitsPerSample
    w.write_all(b"data")?;
    w.write_all(&data_bytes.to_le_bytes())?;
    Ok(())
}

fn open_take_wav(
    mixer_id: usize,
    take_idx: usize,
    sample_rate: u32,
) -> std::io::Result<(PathBuf, BufWriter<File>)> {
    let dir = recordings_dir();
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let filename = format!("rec_{ts}_tr{mixer_id}_t{}.wav", take_idx + 1);
    let path = dir.join(filename);
    let file = File::create(&path)?;
    let mut writer = BufWriter::with_capacity(65536, file);
    write_wav_header(&mut writer, sample_rate, 0)?;
    Ok((path, writer))
}

fn finalize_take(
    mut tw: ActiveTrackWriter,
    samples_cache: &SampleCache,
    finished: &Arc<Mutex<Vec<AudioClipDto>>>,
) {
    let data_bytes = tw.data_bytes;
    let _ = tw.writer.flush();
    if let Ok(mut file) = tw.writer.into_inner() {
        let riff_size = 36u32.saturating_add(data_bytes);
        let _ = file.seek(SeekFrom::Start(4));
        let _ = file.write_all(&riff_size.to_le_bytes());
        let _ = file.seek(SeekFrom::Start(40));
        let _ = file.write_all(&data_bytes.to_le_bytes());
        let _ = file.flush();
    }

    if tw.samples_in_take < 64 {
        let _ = std::fs::remove_file(&tw.path);
        return;
    }

    let path_str = tw.path.to_string_lossy().into_owned();
    if let Ok(decoded) = samples_cache.get_or_decode(&path_str) {
        let dur_beats = (decoded.duration_secs * (tw.bpm as f64) / 60.0).max(0.25);
        let comp_start = (tw.start_beat - tw.latency_beats).max(0.0);
        let raw_shift = (tw.start_beat - comp_start).max(0.0);
        let offset_beats = (tw.latency_beats - raw_shift).max(0.0);

        if let Ok(mut out) = finished.lock() {
            out.push(AudioClipDto {
                id: 0,
                name: decoded.name.clone(),
                file_path: decoded.path.clone(),
                lane: tw.lane + tw.take_idx,
                start_beat: comp_start,
                duration_beats: (dur_beats - offset_beats).max(0.1),
                offset_beats,
                source_beats: dur_beats,
                color: "#ef4444".into(),
                mixer_track: tw.mixer_id,
                volume: 1.0,
                pitch_cents: 0.0,
                group_id: 0,
                sample_settings: Default::default(),
                peaks_min: decoded.peaks_min.clone(),
                peaks_max: decoded.peaks_max.clone(),
                peaks_rms: decoded.peaks_rms.clone(),
            });
        }
    }
}

pub struct RecorderManager {
    tx: mpsc::Sender<RecCtrlMsg>,
    live_clips: Arc<Mutex<Vec<LiveRecClipDto>>>,
    finished_clips: Arc<Mutex<Vec<AudioClipDto>>>,
    active_flag: Arc<AtomicBool>,
}

impl RecorderManager {
    pub fn new(samples: Arc<SampleCache>) -> Self {
        let (tx, rx) = mpsc::channel::<RecCtrlMsg>();
        let live_clips = Arc::new(Mutex::new(Vec::new()));
        let finished_clips = Arc::new(Mutex::new(Vec::new()));
        let active_flag = Arc::new(AtomicBool::new(false));

        let live_ref = Arc::clone(&live_clips);
        let fin_ref = Arc::clone(&finished_clips);
        let act_ref = Arc::clone(&active_flag);

        std::thread::Builder::new()
            .name("aura-rec-writer".into())
            .spawn(move || {
                let mut writers: Vec<ActiveTrackWriter> = Vec::new();

                loop {
                    while let Ok(msg) = rx.try_recv() {
                        match msg {
                            RecCtrlMsg::StartTrack {
                                mixer_id,
                                lane,
                                start_beat,
                                bpm,
                                sample_rate,
                                latency_beats,
                                loop_bounds,
                                cons,
                            } => {
                                if let Ok((path, writer)) = open_take_wav(mixer_id, 0, sample_rate) {
                                    let take_max_samples = if let Some((_, le)) = loop_bounds {
                                        let rem_beats = (le - start_beat).max(0.25);
                                        ((rem_beats * 60.0 / bpm as f64) * sample_rate as f64)
                                            .round() as usize
                                    } else {
                                        usize::MAX
                                    };
                                    writers.push(ActiveTrackWriter {
                                        mixer_id,
                                        lane,
                                        start_beat,
                                        take_idx: 0,
                                        bpm,
                                        sample_rate,
                                        latency_beats,
                                        loop_bounds,
                                        take_max_samples,
                                        samples_in_take: 0,
                                        path,
                                        writer,
                                        data_bytes: 0,
                                        cons,
                                        bucket_acc_l_min: 0.0,
                                        bucket_acc_l_max: 0.0,
                                        bucket_samples: 0,
                                        bucket_size: (sample_rate as usize / 90).max(256),
                                        live_min: Vec::with_capacity(2048),
                                        live_max: Vec::with_capacity(2048),
                                    });
                                    act_ref.store(true, Ordering::Release);
                                }
                            }
                            RecCtrlMsg::StopAll => {
                                for mut tw in writers.drain(..) {
                                    while tw.cons.slots() >= 2 {
                                        if let (Ok(l), Ok(r)) = (tw.cons.pop(), tw.cons.pop()) {
                                            let _ = tw.writer.write_all(&l.to_le_bytes());
                                            let _ = tw.writer.write_all(&r.to_le_bytes());
                                            tw.data_bytes = tw.data_bytes.saturating_add(8);
                                            tw.samples_in_take += 1;
                                        } else {
                                            break;
                                        }
                                    }
                                    finalize_take(tw, &samples, &fin_ref);
                                }
                                act_ref.store(false, Ordering::Release);
                                if let Ok(mut lc) = live_ref.lock() {
                                    lc.clear();
                                }
                            }
                        }
                    }

                    if writers.is_empty() {
                        match rx.recv_timeout(Duration::from_millis(25)) {
                            Ok(msg) => {
                                // Передаём обратно через цикл
                                match msg {
                                    RecCtrlMsg::StartTrack {
                                        mixer_id,
                                        lane,
                                        start_beat,
                                        bpm,
                                        sample_rate,
                                        latency_beats,
                                        loop_bounds,
                                        cons,
                                    } => {
                                        if let Ok((path, writer)) =
                                            open_take_wav(mixer_id, 0, sample_rate)
                                        {
                                            let take_max_samples =
                                                if let Some((_, le)) = loop_bounds {
                                                    let rem_beats = (le - start_beat).max(0.25);
                                                    ((rem_beats * 60.0 / bpm as f64)
                                                        * sample_rate as f64)
                                                        .round()
                                                        as usize
                                                } else {
                                                    usize::MAX
                                                };
                                            writers.push(ActiveTrackWriter {
                                                mixer_id,
                                                lane,
                                                start_beat,
                                                take_idx: 0,
                                                bpm,
                                                sample_rate,
                                                latency_beats,
                                                loop_bounds,
                                                take_max_samples,
                                                samples_in_take: 0,
                                                path,
                                                writer,
                                                data_bytes: 0,
                                                cons,
                                                bucket_acc_l_min: 0.0,
                                                bucket_acc_l_max: 0.0,
                                                bucket_samples: 0,
                                                bucket_size: (sample_rate as usize / 90).max(256),
                                                live_min: Vec::with_capacity(2048),
                                                live_max: Vec::with_capacity(2048),
                                            });
                                            act_ref.store(true, Ordering::Release);
                                        }
                                    }
                                    RecCtrlMsg::StopAll => {}
                                }
                            }
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                            Err(mpsc::RecvTimeoutError::Timeout) => continue,
                        }
                    }

                    for idx in 0..writers.len() {
                        let mut loop_rolled = false;
                        {
                            let tw = &mut writers[idx];
                            while tw.cons.slots() >= 2 {
                                let (Ok(l), Ok(r)) = (tw.cons.pop(), tw.cons.pop()) else {
                                    break;
                                };
                                let _ = tw.writer.write_all(&l.to_le_bytes());
                                let _ = tw.writer.write_all(&r.to_le_bytes());
                                tw.data_bytes = tw.data_bytes.saturating_add(8);
                                tw.samples_in_take += 1;

                                let m = (l + r) * 0.5;
                                tw.bucket_acc_l_min = tw.bucket_acc_l_min.min(m);
                                tw.bucket_acc_l_max = tw.bucket_acc_l_max.max(m);
                                tw.bucket_samples += 1;
                                if tw.bucket_samples >= tw.bucket_size {
                                    tw.live_min.push(tw.bucket_acc_l_min);
                                    tw.live_max.push(tw.bucket_acc_l_max);
                                    tw.bucket_acc_l_min = 0.0;
                                    tw.bucket_acc_l_max = 0.0;
                                    tw.bucket_samples = 0;
                                }

                                if tw.samples_in_take >= tw.take_max_samples {
                                    loop_rolled = true;
                                    break;
                                }
                            }
                        }

                        if loop_rolled {
                            let old = writers.remove(idx);
                            let mixer_id = old.mixer_id;
                            let lane = old.lane;
                            let next_take = old.take_idx + 1;
                            let bpm = old.bpm;
                            let sr = old.sample_rate;
                            let lat = old.latency_beats;
                            let lb = old.loop_bounds;
                            let (ls, le) = lb.unwrap_or((0.0, 4.0));
                            let new_max = (((le - ls).max(0.25) * 60.0 / bpm as f64) * sr as f64)
                                .round() as usize;

                            // Забираем consumer на время финализации файла, затем возвращаем в новый тейк
                            let cons = old.cons;
                            let dummy_cons = rtrb::RingBuffer::<f32>::new(4).1;
                            let old_for_fin = ActiveTrackWriter {
                                cons: dummy_cons,
                                ..old
                            };
                            finalize_take(old_for_fin, &samples, &fin_ref);

                            if let Ok((path, writer)) = open_take_wav(mixer_id, next_take, sr) {
                                writers.insert(
                                    idx,
                                    ActiveTrackWriter {
                                        mixer_id,
                                        lane,
                                        start_beat: ls,
                                        take_idx: next_take,
                                        bpm,
                                        sample_rate: sr,
                                        latency_beats: lat,
                                        loop_bounds: lb,
                                        take_max_samples: new_max,
                                        samples_in_take: 0,
                                        path,
                                        writer,
                                        data_bytes: 0,
                                        cons,
                                        bucket_acc_l_min: 0.0,
                                        bucket_acc_l_max: 0.0,
                                        bucket_samples: 0,
                                        bucket_size: (sr as usize / 90).max(256),
                                        live_min: Vec::with_capacity(2048),
                                        live_max: Vec::with_capacity(2048),
                                    },
                                );
                            }
                        }
                    }

                    if let Ok(mut lc) = live_ref.lock() {
                        lc.clear();
                        for tw in &writers {
                            let dur_beats = (tw.samples_in_take as f64 / tw.sample_rate as f64)
                                * (tw.bpm as f64 / 60.0);
                            lc.push(LiveRecClipDto {
                                mixer_id: tw.mixer_id,
                                lane: tw.lane + tw.take_idx,
                                start_beat: tw.start_beat,
                                duration_beats: dur_beats.max(0.05),
                                peaks_min: tw.live_min.clone(),
                                peaks_max: tw.live_max.clone(),
                            });
                        }
                    }

                    std::thread::sleep(Duration::from_millis(12));
                }
            })
            .expect("Failed to spawn recorder writer thread");

        Self {
            tx,
            live_clips,
            finished_clips,
            active_flag,
        }
    }

    pub fn send(&self, msg: RecCtrlMsg) {
        let _ = self.tx.send(msg);
    }

    pub fn poll(&self, count_in_beats_left: f32) -> RecordingPollDto {
        let live_clips = self
            .live_clips
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();
        let finished_clips = self
            .finished_clips
            .lock()
            .map(|mut g| std::mem::take(&mut *g))
            .unwrap_or_default();
        RecordingPollDto {
            is_recording: self.active_flag.load(Ordering::Acquire),
            count_in_beats_left,
            live_clips,
            finished_clips,
        }
    }
}