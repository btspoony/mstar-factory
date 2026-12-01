mod commands;
mod error;
mod hub;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(commands::TokenCell::default())
        .invoke_handler(tauri::generate_handler![
            commands::read_hub_token,
            commands::ping_hub,
            commands::probe_env,
            commands::subscribe_hub_events
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
