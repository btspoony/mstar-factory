// Prevents an additional console window on Windows in release builds; required by Tauri.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    mstar_desktop_lib::run()
}
