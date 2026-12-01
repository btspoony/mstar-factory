mod commands;
mod error;
mod hub;
mod subscriptions;

use std::sync::Arc;

use tauri::webview::PageLoadEvent;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(commands::TokenCell::default())
        .manage(Arc::new(subscriptions::SubscriptionRegistry::default()))
        // A new document taking over the webview retires the previous page's
        // socket without needing that page's JavaScript to finish an IPC reply.
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Started {
                let registry = webview.state::<Arc<subscriptions::SubscriptionRegistry>>();
                subscriptions::on_page_load(registry.inner(), webview.label());
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::read_hub_token,
            commands::ping_hub,
            commands::probe_env,
            commands::get_page_epoch,
            commands::subscribe_hub_events,
            commands::unsubscribe_hub_events
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
