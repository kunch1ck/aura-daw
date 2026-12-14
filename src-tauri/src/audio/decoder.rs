use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use symphonia::core::audio::SampleBuffer;
use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
use symphonia::core::errors::Error;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::MetadataOptions;
use symphonia::core::probe::Hint;

pub struct DecodedAudio {
    pub path: String,
    pub name: String,
    pub sample_rate: u32,
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub peaks_min: Vec<f32>,
    pub peaks_max: Vec<f32>,
    pub peaks_rms: Vec<f32>,
    pub duration_secs: f64,
}

pub struct SampleCache {
    entries: Mutex<HashMap<String, Arc<DecodedAudio>>>,
}

impl SampleCache {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub fn get_or_decode(&self, path: &str) -> Result<Arc<DecodedAudio>, String> {
        if let Ok(map) = self.entries.lock() {
            if let Some(cached) = map.get(path) {
                return Ok(Arc::clone(cached));
            }
        }

        let decoded = Arc::new(decode_audio_file(Path::new(path))?);
        if let Ok(mut map) = self.entries.lock() {
            map.insert(path.to_string(), Arc::clone(&decoded));
        }
        Ok(decoded)
    }
}

pub fn is_supported_audio_ext(ext: &str) -> bool {
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "wav" | "mp3" | "ogg" | "flac" | "m4a" | "aac"
    )
}

pub fn decode_audio_file(path: &Path) -> Result<DecodedAudio, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("Ошибка открытия файла: {e}"))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("Неподдерживаемый формат аудио: {e}"))?;

    let mut format = probed.format;

    let (track_id, codec_params, sample_rate) = {
        let track = format
            .tracks()
            .iter()
            .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
            .ok_or_else(|| "В файле не найдена аудиодорожка".to_string())?;
        (
            track.id,
            track.codec_params.clone(),
            track.codec_params.sample_rate.unwrap_or(44100).max(8000),
        )
    };

    let mut decoder = symphonia::default::get_codecs()
        .make(&codec_params, &DecoderOptions::default())
        .map_err(|e| format!("Ошибка декодера: {e}"))?;

    let mut left: Vec<f32> = Vec::new();
    let mut right: Vec<f32> = Vec::new();
    const MAX_SAMPLES: usize = 48_000 * 60 * 8;

    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(Error::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(Error::ResetRequired) => {
                decoder.reset();
                continue;
            }
            Err(_) => break,
        };

        if packet.track_id() != track_id {
            continue;
        }

        match decoder.decode(&packet) {
            Ok(decoded) => {
                let spec = *decoded.spec();
                let ch_count = spec.channels.count().max(1);
                let mut sb = SampleBuffer::<f32>::new(decoded.capacity() as u64, spec);
                sb.copy_interleaved_ref(decoded);
                for frame in sb.samples().chunks_exact(ch_count) {
                    let l = frame[0];
                    let r = if ch_count > 1 { frame[1] } else { l };
                    left.push(l);
                    right.push(r);
                }
                if left.len() >= MAX_SAMPLES {
                    break;
                }
            }
            Err(Error::DecodeError(_)) => continue,
            Err(_) => break,
        }
    }

    if left.is_empty() {
        return Err("Файл не содержит аудиосэмплов".into());
    }

let duration_secs = left.len() as f64 / sample_rate as f64;
    let bins = (duration_secs * 500.0).clamp(512.0, 40000.0) as usize;
    let (peaks_min, peaks_max, peaks_rms) = build_waveform_peaks(&left, &right, bins);
    
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("Sample")
        .to_string();

    Ok(DecodedAudio {
        path: path.to_string_lossy().into_owned(),
        name,
        sample_rate,
        left,
        right,
        peaks_min,
        peaks_max,
        peaks_rms,
        duration_secs,
    })
}

fn build_waveform_peaks(
    left: &[f32],
    right: &[f32],
    bins: usize,
) -> (Vec<f32>, Vec<f32>, Vec<f32>) {
    let total = left.len();
    if total == 0 || bins == 0 {
        return (vec![], vec![], vec![]);
    }
    let step = (total as f64 / bins as f64).max(1.0);
    let mut mins = Vec::with_capacity(bins);
    let mut maxs = Vec::with_capacity(bins);
    let mut rms_v = Vec::with_capacity(bins);

    // Читаем ВСЕ сэмплы без пропусков — не теряем ни одного транзиента бочки/снейра!
    let mut global_peak = 0.001_f32;
    for b in 0..bins {
        let start = (b as f64 * step) as usize;
        let end = (((b + 1) as f64 * step) as usize).min(total).max(start + 1);

        let mut min_v = 0.0_f32;
        let mut max_v = 0.0_f32;
        let mut sum_sq = 0.0_f32;

        for idx in start..end {
            let l = left[idx];
            let r = right[idx];
            let hi = l.max(r);
            let lo = l.min(r);
            if hi > max_v {
                max_v = hi;
            }
            if lo < min_v {
                min_v = lo;
            }
            let mono = (l + r) * 0.5;
            sum_sq += mono * mono;
        }

        let count = (end - start) as f32;
        let rms = (sum_sq / count.max(1.0)).sqrt();
        global_peak = global_peak.max(max_v).max(-min_v);

        mins.push(min_v.clamp(-1.0, 0.0));
        maxs.push(max_v.clamp(0.0, 1.0));
        rms_v.push(rms.clamp(0.0, 1.0));
    }

    // Нормализуем визуальную высоту пиков, чтобы тихий трек не выглядел тонкой ниткой
    let inv = if global_peak > 0.01 && global_peak < 0.92 {
        (0.92 / global_peak).min(4.0)
    } else {
        1.0
    };
    if (inv - 1.0).abs() > 0.01 {
        for i in 0..bins {
            mins[i] = (mins[i] * inv).clamp(-1.0, 0.0);
            maxs[i] = (maxs[i] * inv).clamp(0.0, 1.0);
            rms_v[i] = (rms_v[i] * inv).clamp(0.0, 1.0);
        }
    }

    (mins, maxs, rms_v)
}