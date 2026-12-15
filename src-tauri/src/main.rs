// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args().any(|a| a == "--scan-worker") {
        aura_daw_lib::run_scan_worker();
        return;
    }
    aura_daw_lib::run();
}