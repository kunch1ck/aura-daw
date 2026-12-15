use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use super::clap_host::{collect_clap_targets, inspect_clap_file, DiscoveredPlugin};
use super::vst3_host::{collect_vst3_targets, inspect_vst3_file};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const SCAN_TIMEOUT: Duration = Duration::from_secs(6);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct WorkerRequest {
    format: String,
    path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct WorkerResponse {
    ok: bool,
    plugins: Vec<DiscoveredPlugin>,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedFileEntry {
    modified_ms: u128,
    size: u64,
    plugins: Vec<DiscoveredPlugin>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlacklistedPlugin {
    pub path: String,
    pub modified_ms: u128,
    pub reason: String,
}

fn appdata_dir() -> Option<PathBuf> {
    let appdata = std::env::var("APPDATA").ok()?;
    Some(PathBuf::from(appdata).join("aura-daw"))
}

fn cache_path() -> Option<PathBuf> {
    Some(appdata_dir()?.join("plugin_cache.json"))
}

fn blacklist_path() -> Option<PathBuf> {
    Some(appdata_dir()?.join("plugin_blacklist.json"))
}

fn load_cache() -> HashMap<String, CachedFileEntry> {
    let Some(p) = cache_path() else {
        return HashMap::new();
    };
    fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_cache(cache: &HashMap<String, CachedFileEntry>) {
    let Some(p) = cache_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string_pretty(cache) {
        let _ = fs::write(p, json);
    }
}

pub fn load_blacklist() -> HashMap<String, BlacklistedPlugin> {
    let Some(p) = blacklist_path() else {
        return HashMap::new();
    };
    fs::read_to_string(p)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_blacklist(bl: &HashMap<String, BlacklistedPlugin>) {
    let Some(p) = blacklist_path() else { return };
    if let Some(dir) = p.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_string_pretty(bl) {
        let _ = fs::write(p, json);
    }
}

pub fn clear_blacklist() {
    if let Some(p) = blacklist_path() {
        let _ = fs::remove_file(p);
    }
}

fn file_fingerprint(path: &Path) -> (u128, u64) {
    // Для VST3-папок (bundle) пробуем взять бинарник внутри Contents/x86_64-win/
    let target = if path.is_dir() {
        let win64 = path.join("Contents").join("x86_64-win");
        fs::read_dir(&win64)
            .ok()
            .and_then(|mut it| {
                it.find_map(|e| {
                    let p = e.ok()?.path();
                    if p.extension().and_then(|x| x.to_str()) == Some("vst3") {
                        Some(p)
                    } else {
                        None
                    }
                })
            })
            .unwrap_or_else(|| path.to_path_buf())
    } else {
        path.to_path_buf()
    };

    let Ok(meta) = fs::metadata(target) else {
        return (0, 0);
    };
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    (modified_ms, meta.len())
}

/// Точка входа дочернего процесса-воркера (`aura-daw.exe --scan-worker`).
pub fn run_scan_worker() {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut out = stdout.lock();

    for line_res in stdin.lock().lines() {
        let Ok(line) = line_res else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req: WorkerRequest = match serde_json::from_str(trimmed) {
            Ok(r) => r,
            Err(e) => {
                let resp = WorkerResponse {
                    ok: false,
                    plugins: vec![],
                    error: Some(format!("Bad request: {e}")),
                };
                let _ = writeln!(out, "{}", serde_json::to_string(&resp).unwrap_or_default());
                let _ = out.flush();
                continue;
            }
        };

        let p = Path::new(&req.path);
        let resp = if req.format == "CLAP" {
            match inspect_clap_file(p) {
                Ok(plugins) => WorkerResponse {
                    ok: true,
                    plugins,
                    error: None,
                },
                Err(e) => WorkerResponse {
                    ok: false,
                    plugins: vec![],
                    error: Some(e),
                },
            }
        } else {
            let plugins = inspect_vst3_file(p);
            WorkerResponse {
                ok: true,
                plugins,
                error: None,
            }
        };

        let _ = writeln!(out, "{}", serde_json::to_string(&resp).unwrap_or_default());
        let _ = out.flush();
    }
}

struct WorkerProc {
    child: Child,
    stdin: ChildStdin,
    rx: Receiver<Option<String>>,
}

impl WorkerProc {
    fn spawn() -> std::io::Result<Self> {
        let exe = std::env::current_exe()?;
        let mut cmd = Command::new(exe);
        cmd.arg("--scan-worker")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd.spawn()?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = child.stdout.take().expect("piped stdout");

        let (tx, rx) = mpsc::channel::<Option<String>>();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            loop {
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        let _ = tx.send(None);
                        break;
                    }
                    Ok(_) => {
                        if tx.send(Some(line)).is_err() {
                            break;
                        }
                    }
                }
            }
        });

        Ok(Self { child, stdin, rx })
    }

    fn inspect(&mut self, format: &str, path: &str) -> Result<Vec<DiscoveredPlugin>, String> {
        let req = WorkerRequest {
            format: format.to_string(),
            path: path.to_string(),
        };
        let payload = serde_json::to_string(&req).map_err(|e| format!("{e}"))?;
        writeln!(self.stdin, "{payload}").map_err(|e| format!("Worker write failed: {e}"))?;
        self.stdin
            .flush()
            .map_err(|e| format!("Worker flush failed: {e}"))?;

        match self.rx.recv_timeout(SCAN_TIMEOUT) {
            Ok(Some(line)) => {
                let resp: WorkerResponse =
                    serde_json::from_str(line.trim()).map_err(|e| format!("Bad worker JSON: {e}"))?;
                Ok(resp.plugins)
            }
            Ok(None) | Err(RecvTimeoutError::Disconnected) => {
                let status = self.child.wait().ok().and_then(|s| s.code());
                Err(format!(
                    "Plugin crashed scanner worker (exit code: {:?})",
                    status
                ))
            }
            Err(RecvTimeoutError::Timeout) => {
                let _ = self.child.kill();
                let _ = self.child.wait();
                Err("Plugin hung during scan (>6s timeout)".into())
            }
        }
    }

    fn shutdown(mut self) {
        drop(self.stdin);
        let _ = self.child.wait();
    }
}

pub fn scan_all_plugins_safe(force_rescan: bool) -> Vec<DiscoveredPlugin> {
    let mut cache = if force_rescan {
        HashMap::new()
    } else {
        load_cache()
    };
    let mut blacklist = if force_rescan {
        clear_blacklist();
        HashMap::new()
    } else {
        load_blacklist()
    };

    let mut targets: Vec<(&'static str, PathBuf)> = Vec::new();
    for p in collect_clap_targets() {
        targets.push(("CLAP", p));
    }
    for p in collect_vst3_targets() {
        targets.push(("VST3", p));
    }

    let mut results: Vec<DiscoveredPlugin> = Vec::new();
    let mut pending: Vec<(&'static str, String, u128, u64)> = Vec::new();

    for (fmt, path) in &targets {
        let path_str = path.to_string_lossy().into_owned();
        let (modified_ms, size) = file_fingerprint(path);

        if let Some(bl) = blacklist.get(&path_str) {
            if bl.modified_ms == modified_ms {
                continue;
            }
        }

        if let Some(entry) = cache.get(&path_str) {
            if entry.modified_ms == modified_ms && entry.size == size {
                results.extend(entry.plugins.clone());
                continue;
            }
        }

        pending.push((fmt, path_str, modified_ms, size));
    }

    if !pending.is_empty() {
        let mut worker: Option<WorkerProc> = WorkerProc::spawn().ok();

        for (fmt, path_str, modified_ms, size) in pending {
            if worker.is_none() {
                worker = WorkerProc::spawn().ok();
            }
            let Some(w) = worker.as_mut() else {
                break;
            };

            match w.inspect(fmt, &path_str) {
                Ok(found) => {
                    results.extend(found.clone());
                    cache.insert(
                        path_str,
                        CachedFileEntry {
                            modified_ms,
                            size,
                            plugins: found,
                        },
                    );
                }
                Err(reason) => {
                    eprintln!("[PluginScanner] BLACKLISTED {path_str}: {reason}");
                    blacklist.insert(
                        path_str.clone(),
                        BlacklistedPlugin {
                            path: path_str,
                            modified_ms,
                            reason,
                        },
                    );
                    save_blacklist(&blacklist);
                    // Старый воркер умер или убит — сбрасываем, на следующем шаге поднимется новый
                    worker = None;
                }
            }
        }

        if let Some(w) = worker {
            w.shutdown();
        }
        save_cache(&cache);
    }

    results.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    results
}