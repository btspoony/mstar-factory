use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::{Mutex, MutexGuard, PoisonError};

use tauri::async_runtime::JoinHandle;

struct Subscription {
    generation: u64,
    task: JoinHandle<()>,
}

/// What a caller can observe of one live entry.
#[allow(dead_code)] // read by the lifecycle tests
pub struct Active {
    pub generation: u64,
    pub finished: bool,
}

#[derive(Default)]
struct Registry {
    next_generation: u64,
    hooked: HashSet<String>,
    entries: HashMap<String, Subscription>,
}

/// One live socket task per webview label. Replacement aborts the prior task
/// before the new generation is inserted, so a window never owns two sockets;
/// each task retires its own entry only while its generation is still current.
#[derive(Default)]
pub struct SubscriptionRegistry(Mutex<Registry>);

impl SubscriptionRegistry {
    fn lock(&self) -> MutexGuard<'_, Registry> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Starts `task` under a fresh generation, aborting whatever is live for
    /// `label`. The generation is handed to the task so it can retire its own
    /// entry when it ends. Holding the lock across the spawn keeps a task that
    /// ends immediately from missing its own entry.
    pub fn replace<T, F>(&self, label: &str, task: T) -> u64
    where
        T: FnOnce(u64) -> F,
        F: Future<Output = ()> + Send + 'static,
    {
        let mut registry = self.lock();
        if let Some(prior) = registry.entries.remove(label) {
            prior.task.abort();
        }
        registry.next_generation += 1;
        let generation = registry.next_generation;
        let task = tauri::async_runtime::spawn(task(generation));
        registry
            .entries
            .insert(label.to_string(), Subscription { generation, task });
        generation
    }

    /// Aborts and removes the live subscription for `label`, if any.
    pub fn remove(&self, label: &str) -> Option<JoinHandle<()>> {
        let mut registry = self.lock();
        let entry = registry.entries.remove(label)?;
        entry.task.abort();
        Some(entry.task)
    }

    /// Retires the entry only while `generation` is current, so a replaced
    /// task's late exit never removes its successor.
    pub fn remove_if_generation(&self, label: &str, generation: u64) -> bool {
        let mut registry = self.lock();
        if registry.entries.get(label).map(|entry| entry.generation) != Some(generation) {
            return false;
        }
        if let Some(entry) = registry.entries.remove(label) {
            entry.task.abort();
        }
        true
    }

    #[allow(dead_code)] // read by the lifecycle tests
    pub fn get(&self, label: &str) -> Option<Active> {
        let registry = self.lock();
        registry.entries.get(label).map(|entry| Active {
            generation: entry.generation,
            finished: entry.task.inner().is_finished(),
        })
    }

    /// True the first time a label asks for its window-destroyed hook, so a
    /// re-subscribe does not stack a second listener on the same window.
    pub fn mark_hooked(&self, label: &str) -> bool {
        self.lock().hooked.insert(label.to_string())
    }

    /// Forgets a label's hook once its window is destroyed, so a window created
    /// later under the same label registers its own listener.
    pub fn unhook(&self, label: &str) {
        self.lock().hooked.remove(label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use futures_util::{SinkExt, StreamExt};
    use tokio::sync::oneshot;
    use tokio_tungstenite::tungstenite::Message;

    use crate::hub;

    const BOUND: Duration = Duration::from_secs(2);

    /// What the in-test peer does right after the handshake.
    enum Script {
        /// Close at once; the client's relay must report it and end.
        Close,
        /// Send one event frame, then wait for the client to hang up.
        SendThenWait(&'static str),
        /// Wait for the client to hang up.
        Wait,
    }

    struct Endpoint {
        url: String,
        accepted: oneshot::Receiver<()>,
        closed: oneshot::Receiver<()>,
    }

    async fn endpoint(script: Script) -> Endpoint {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (accepted_tx, accepted) = oneshot::channel();
        let (closed_tx, closed) = oneshot::channel();
        tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                return;
            };
            let _ = accepted_tx.send(());
            match script {
                Script::Close => {
                    let _ = socket.close(None).await;
                }
                Script::SendThenWait(text) => {
                    let _ = socket.send(Message::text(text)).await;
                }
                Script::Wait => {}
            }
            while let Some(Ok(_)) = socket.next().await {}
            let _ = closed_tx.send(());
        });
        Endpoint {
            url: format!("ws://{addr}/ws/hub/summary"),
            accepted,
            closed,
        }
    }

    async fn within<T>(
        what: &str,
        future: impl Future<Output = T>,
    ) -> T {
        tokio::time::timeout(BOUND, future)
            .await
            .unwrap_or_else(|_| panic!("{what} did not happen within {BOUND:?}"))
    }

    async fn wait_gone(registry: &SubscriptionRegistry, label: &str) {
        let deadline = Instant::now() + BOUND;
        while registry.get(label).is_some() {
            assert!(Instant::now() < deadline, "the entry for {label} was never retired");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn replacement_aborts_the_prior_task_and_closes_its_socket() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Wait).await;
            let registry = SubscriptionRegistry::default();
            let first = registry.replace("main", move |_generation| async move {
                let socket = hub::connect(&url, "test-token").await.unwrap();
                hub::run_subscription(socket, |_| Ok(())).await;
            });
            within("the handshake", accepted).await.unwrap();

            let successor = registry.replace("main", |_| std::future::pending());
            assert!(successor > first, "the replacement takes a new generation");
            within("the aborted connection to close", closed).await.unwrap();
            let active = registry.get("main").expect("the successor stays registered");
            assert_eq!(active.generation, successor);
            assert!(!active.finished, "the successor is live");
        });
    }

    #[test]
    fn remove_aborts_the_live_task_closes_it_and_empties_the_entry() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Wait).await;
            let registry = SubscriptionRegistry::default();
            registry.replace("main", move |_generation| async move {
                let socket = hub::connect(&url, "test-token").await.unwrap();
                hub::run_subscription(socket, |_| Ok(())).await;
            });
            within("the handshake", accepted).await.unwrap();

            let task = registry.remove("main").expect("a live entry");
            let deadline = Instant::now() + BOUND;
            while !task.inner().is_finished() {
                assert!(Instant::now() < deadline, "the aborted task still runs");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            within("the aborted connection to close", closed).await.unwrap();
            assert!(registry.get("main").is_none(), "the entry is gone");
            assert!(registry.remove("main").is_none(), "nothing is left to remove");
        });
    }

    #[test]
    fn a_replaced_task_does_not_remove_its_successor() {
        tauri::async_runtime::block_on(async {
            let registry = SubscriptionRegistry::default();
            let stale = registry.replace("main", |_| async {});
            let live = registry.replace("main", |_| std::future::pending());

            // The replaced task's late exit arrives after the successor landed.
            assert!(!registry.remove_if_generation("main", stale));
            let active = registry.get("main").expect("the successor survives");
            assert_eq!(active.generation, live);
            assert!(!active.finished);
        });
    }

    #[test]
    fn a_server_close_ends_the_task_and_retires_its_own_entry() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, .. } = endpoint(Script::Close).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let cleanup = Arc::clone(&registry);
            registry.replace("main", move |generation| async move {
                let socket = hub::connect(&url, "test-token").await.unwrap();
                hub::run_subscription(socket, |_| Ok(())).await;
                cleanup.remove_if_generation("main", generation);
            });
            within("the handshake", accepted).await.unwrap();
            wait_gone(&registry, "main").await;
        });
    }

    #[test]
    fn a_rejected_sink_ends_the_task_closes_the_socket_and_reports_nothing() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } =
                endpoint(Script::SendThenWait(r#"{"seq":4,"event":{"type":"factory.created"}}"#))
                    .await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let cleanup = Arc::clone(&registry);
            let seen = Arc::new(Mutex::new(Vec::new()));
            let recorded = Arc::clone(&seen);
            registry.replace("main", move |generation| async move {
                let socket = hub::connect(&url, "test-token").await.unwrap();
                hub::run_subscription(socket, |frame| {
                    recorded.lock().unwrap_or_else(PoisonError::into_inner).push(frame.seq);
                    // The consumer is gone: the first frame fails to send.
                    Err("the channel is closed".to_string())
                })
                .await;
                cleanup.remove_if_generation("main", generation);
            });
            within("the handshake", accepted).await.unwrap();
            within("the rejected sink to close the socket", closed).await.unwrap();
            wait_gone(&registry, "main").await;
            assert_eq!(*seen.lock().unwrap_or_else(PoisonError::into_inner), vec![4]);
        });
    }

    #[test]
    fn the_destroyed_hook_is_registered_once_per_window() {
        let registry = SubscriptionRegistry::default();
        assert!(registry.mark_hooked("main"));
        assert!(!registry.mark_hooked("main"), "a re-subscribe adds no second listener");
        assert!(registry.mark_hooked("other"));

        // A destroyed window leaves no listener behind: a replacement window
        // under the same label registers its own.
        registry.unhook("main");
        assert!(registry.mark_hooked("main"));
    }
}
