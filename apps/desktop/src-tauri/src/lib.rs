mod commands;
mod error;
mod hub;
mod subscriptions;

use std::sync::Arc;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(commands::TokenCell::default())
        .manage(Arc::new(subscriptions::SubscriptionRegistry::default()))
        // A new document taking over the webview retires the previous page's
        // socket without needing that page's JavaScript to finish an IPC reply.
        .on_page_load(|webview, payload| {
            let registry = webview.state::<Arc<subscriptions::SubscriptionRegistry>>();
            subscriptions::on_page_load(registry.inner(), webview.label(), payload.event(), |script| {
                // A failed injection leaves the document without its epoch; the
                // front-end reports that instead of subscribing with a guess.
                let _ = webview.eval(script);
            });
        })
        // Installed once per declared window, before any subscription IPC can run:
        // destruction bumps the label's epoch and retires its entry atomically.
        .setup(|app| {
            let registry = app.state::<Arc<subscriptions::SubscriptionRegistry>>();
            for window in app.webview_windows().into_values() {
                subscriptions::on_destroyed(registry.inner(), &window);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::read_hub_token,
            commands::ping_hub,
            commands::probe_env,
            commands::subscribe_hub_events,
            commands::unsubscribe_hub_events
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
