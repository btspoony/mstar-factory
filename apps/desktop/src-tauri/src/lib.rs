// Task 1 skeleton: open the one window. The Hub bridge commands (read_hub_token,
// ping_hub, probe_env) and the managed token cell arrive with the next task.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
