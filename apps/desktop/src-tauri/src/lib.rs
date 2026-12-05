mod commands;
mod error;
mod hub;
mod signin;
mod subscriptions;

use std::sync::Arc;

use tauri::{Manager, RunEvent, WindowEvent};

/// A quit forwards the code it requested; none means success.
fn requested_exit(code: Option<i32>) -> i32 {
    code.unwrap_or(0)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(commands::TokenCell::default())
        .manage(Arc::new(subscriptions::SubscriptionRegistry::default()))
        .manage(Arc::new(signin::SigninAttemptCell::default()))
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
            commands::unsubscribe_hub_events,
            commands::signin_start,
            commands::signin_cancel,
            commands::signin_status,
            commands::read_foreman_timeline,
            commands::send_foreman_message,
            commands::read_foreman_conversation
        ])
        // Closing the window admits the shutdown and cancels the recorded
        // sign-in attempt while the process is still alive; the admission stops
        // queued and new starts. The `CloseRequested` this hook's own `close`
        // raises afterwards finds the attempt cleared and passes straight
        // through; an unreachable Hub or an expired deadline closes anyway.
        .on_window_event(|window, event| {
            let WindowEvent::CloseRequested { api, .. } = event else {
                return;
            };
            let record = window.state::<Arc<signin::SigninAttemptCell>>();
            if !record.admit_shutdown() {
                return;
            }
            api.prevent_close();
            let record = Arc::clone(record.inner());
            let token = commands::current_token(&window.state::<commands::TokenCell>());
            let window = window.clone();
            tauri::async_runtime::spawn(async move {
                signin::cancel_recorded(&record, token).await;
                let _ = window.close();
            });
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        // The same admission guards an exit that never closed the window first,
        // then exits with the requested code (success when none). A Cmd-Q during a close's
        // cancellation waits on that flight instead of exiting under it, and the
        // whole shutdown shares one deadline.
        .run(|app, event| {
            let RunEvent::ExitRequested { api, code, .. } = event else {
                return;
            };
            let record = app.state::<Arc<signin::SigninAttemptCell>>();
            if !record.admit_shutdown() {
                return;
            }
            api.prevent_exit();
            let record = Arc::clone(record.inner());
            let token = commands::current_token(&app.state::<commands::TokenCell>());
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                signin::cancel_recorded(&record, token).await;
                app.exit(requested_exit(code));
            });
        });
}

#[cfg(test)]
mod tests {
    use super::requested_exit;

    /// A requested exit code passes through; a quit without one reports success.
    #[test]
    fn a_requested_exit_code_passes_through() {
        assert_eq!(requested_exit(None), 0);
        assert_eq!(requested_exit(Some(3)), 3);
    }
}
