use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use midir::{MidiInput, MidiInputConnection};
use serde::{Deserialize, Serialize};

use super::engine::AudioEngine;
use super::protocol::{AudioCommand, MAX_CHANNELS};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct SavedMidiPrefs {
    selected_port: Option<String>,
}

fn midi_prefs_path() -> Option<PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    Some(PathBuf::from(appdata).join("aura-daw").join("midi_settings.json"))
}

fn load_midi_prefs() -> SavedMidiPrefs {
    let Some(p) = midi_prefs_path() else {
        return SavedMidiPrefs::default();
    };
    std::fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_midi_prefs(prefs: &SavedMidiPrefs) {
    let Some(p) = midi_prefs_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string_pretty(prefs) {
        let _ = std::fs::write(p, json);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MidiStatusDto {
    pub available_ports: Vec<String>,
    pub selected_port: Option<String>,
    pub active_channel: usize,
    pub typing_enabled: bool,
    pub typing_octave: i32,
    pub activity_seq: u64,
    pub last_event: String,
}

struct MidiRuntimeState {
    sustain_down: bool,
    sustained_notes: Vec<(usize, u8)>,
    last_event: String,
}

pub struct MidiManager {
    audio: Arc<AudioEngine>,
    connections: Mutex<Vec<MidiInputConnection<()>>>,
    selected_port: Mutex<Option<String>>,
    active_channel: Arc<AtomicUsize>,
    typing_enabled: Arc<AtomicBool>,
    typing_octave: Arc<AtomicI32>,
    activity_seq: Arc<AtomicU64>,
    rt_state: Arc<Mutex<MidiRuntimeState>>,
}

impl MidiManager {
    pub fn new(audio: Arc<AudioEngine>) -> Self {
        let prefs = load_midi_prefs();
        let mgr = Self {
            audio,
            connections: Mutex::new(Vec::new()),
            selected_port: Mutex::new(prefs.selected_port),
            active_channel: Arc::new(AtomicUsize::new(4)),
            typing_enabled: Arc::new(AtomicBool::new(true)),
            typing_octave: Arc::new(AtomicI32::new(0)),
            activity_seq: Arc::new(AtomicU64::new(0)),
            rt_state: Arc::new(Mutex::new(MidiRuntimeState {
                sustain_down: false,
                sustained_notes: Vec::with_capacity(32),
                last_event: String::new(),
            })),
        };
        mgr.reconnect();
        mgr
    }

    pub fn list_ports() -> Vec<String> {
        let Ok(midi_in) = MidiInput::new("Aura DAW Probe") else {
            return vec![];
        };
        midi_in
            .ports()
            .iter()
            .filter_map(|p| midi_in.port_name(p).ok())
            .collect()
    }

    pub fn reconnect(&self) {
        let mut conns = self.connections.lock().unwrap();
        conns.clear();

        let target = self.selected_port.lock().unwrap().clone();
        let Ok(probe) = MidiInput::new("Aura DAW MIDI Enum") else {
            return;
        };
        let ports = probe.ports();

        for (idx, port) in ports.iter().enumerate() {
            let Ok(name) = probe.port_name(port) else {
                continue;
            };
            if let Some(ref wanted) = target {
                if &name != wanted {
                    continue;
                }
            }
            let Ok(midi_in) = MidiInput::new(&format!("Aura DAW In #{idx}")) else {
                continue;
            };
            let Some(fresh_port) = midi_in.ports().into_iter().nth(idx) else {
                continue;
            };

            let audio = Arc::clone(&self.audio);
            let active_ch = Arc::clone(&self.active_channel);
            let act_seq = Arc::clone(&self.activity_seq);
            let rt_st = Arc::clone(&self.rt_state);
            let port_label = name.clone();

            if let Ok(conn) = midi_in.connect(
                &fresh_port,
                &format!("aura-midi-{idx}"),
                move |_stamp, msg, _| {
                    handle_midi_packet(msg, &port_label, &audio, &active_ch, &act_seq, &rt_st);
                },
                (),
            ) {
                conns.push(conn);
            }
        }
    }

    pub fn select_port(&self, port_name: Option<String>) -> MidiStatusDto {
        let clean = port_name.filter(|s| !s.trim().is_empty());
        *self.selected_port.lock().unwrap() = clean.clone();
        save_midi_prefs(&SavedMidiPrefs {
            selected_port: clean,
        });
        self.reconnect();
        self.status()
    }

    pub fn set_active_channel(&self, channel_id: usize) {
        self.active_channel
            .store(channel_id.min(MAX_CHANNELS - 1), Ordering::Relaxed);
    }

    pub fn active_channel(&self) -> usize {
        self.active_channel.load(Ordering::Relaxed)
    }

    pub fn set_typing_piano(&self, enabled: bool, octave_offset: i32) {
        self.typing_enabled.store(enabled, Ordering::Relaxed);
        self.typing_octave
            .store(octave_offset.clamp(-2, 2), Ordering::Relaxed);
    }

    pub fn is_typing_enabled(&self) -> bool {
        self.typing_enabled.load(Ordering::Relaxed)
    }

    pub fn typing_octave(&self) -> i32 {
        self.typing_octave.load(Ordering::Relaxed)
    }

    pub fn bump_activity(&self, label: &str) {
        self.activity_seq.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut st) = self.rt_state.lock() {
            st.last_event = label.to_string();
        }
    }

    pub fn send_typing_note(&self, key: u8, is_on: bool) {
        let ch = self.active_channel.load(Ordering::Relaxed);
        if is_on {
            self.audio.send_command(AudioCommand::NoteOn {
                channel_id: ch,
                key,
                velocity: 0.85,
            });
            self.bump_activity(&format!("Keys · {}", note_name(key)));
        } else {
            self.audio
                .send_command(AudioCommand::NoteOff { channel_id: ch, key });
        }
    }

    pub fn status(&self) -> MidiStatusDto {
        let last_event = self
            .rt_state
            .lock()
            .map(|g| g.last_event.clone())
            .unwrap_or_default();
        MidiStatusDto {
            available_ports: Self::list_ports(),
            selected_port: self.selected_port.lock().unwrap().clone(),
            active_channel: self.active_channel.load(Ordering::Relaxed),
            typing_enabled: self.typing_enabled.load(Ordering::Relaxed),
            typing_octave: self.typing_octave.load(Ordering::Relaxed),
            activity_seq: self.activity_seq.load(Ordering::Relaxed),
            last_event,
        }
    }
}

fn note_name(key: u8) -> String {
    const NAMES: [&str; 12] = [
        "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
    ];
    let oct = (key as i32 / 12) - 1;
    format!("{}{}", NAMES[(key % 12) as usize], oct)
}

fn handle_midi_packet(
    msg: &[u8],
    port_name: &str,
    audio: &AudioEngine,
    active_ch: &AtomicUsize,
    act_seq: &AtomicU64,
    rt_st: &Mutex<MidiRuntimeState>,
) {
    if msg.is_empty() {
        return;
    }
    let status = msg[0] & 0xF0;
    let ch = active_ch.load(Ordering::Relaxed);

    match status {
        0x90 if msg.len() >= 3 => {
            let key = msg[1] & 0x7F;
            let vel_u7 = msg[2] & 0x7F;
            if vel_u7 > 0 {
                let vel = (vel_u7 as f32 / 127.0).clamp(0.05, 1.0);
                if let Ok(mut st) = rt_st.lock() {
                    st.sustained_notes.retain(|&(c, k)| !(c == ch && k == key));
                    st.last_event = format!("{port_name}: {} ({vel_u7})", note_name(key));
                }
                audio.send_command(AudioCommand::NoteOn {
                    channel_id: ch,
                    key,
                    velocity: vel,
                });
                act_seq.fetch_add(1, Ordering::Relaxed);
            } else {
                release_with_sustain(ch, key, audio, rt_st);
            }
        }
        0x80 if msg.len() >= 3 => {
            let key = msg[1] & 0x7F;
            release_with_sustain(ch, key, audio, rt_st);
        }
        0xB0 if msg.len() >= 3 => {
            let cc = msg[1] & 0x7F;
            let val = msg[2] & 0x7F;
            if cc == 64 {
                let down = val >= 64;
                let to_release = if let Ok(mut st) = rt_st.lock() {
                    st.sustain_down = down;
                    if !down {
                        std::mem::take(&mut st.sustained_notes)
                    } else {
                        Vec::new()
                    }
                } else {
                    Vec::new()
                };
                for (rc, rk) in to_release {
                    audio.send_command(AudioCommand::NoteOff {
                        channel_id: rc,
                        key: rk,
                    });
                }
            } else if cc == 120 || cc == 123 {
                if let Ok(mut st) = rt_st.lock() {
                    st.sustain_down = false;
                    st.sustained_notes.clear();
                }
                for k in 0..=127u8 {
                    audio.send_command(AudioCommand::NoteOff {
                        channel_id: ch,
                        key: k,
                    });
                }
            }
            act_seq.fetch_add(1, Ordering::Relaxed);
        }
        _ => {}
    }
}

fn release_with_sustain(
    ch: usize,
    key: u8,
    audio: &AudioEngine,
    rt_st: &Mutex<MidiRuntimeState>,
) {
    let hold = if let Ok(mut st) = rt_st.lock() {
        if st.sustain_down {
            if !st.sustained_notes.contains(&(ch, key)) {
                st.sustained_notes.push((ch, key));
            }
            true
        } else {
            false
        }
    } else {
        false
    };
    if !hold {
        audio.send_command(AudioCommand::NoteOff {
            channel_id: ch,
            key,
        });
    }
}
