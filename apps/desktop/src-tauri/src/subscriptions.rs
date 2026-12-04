use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tauri::async_runtime::JoinHandle;
use tauri::webview::PageLoadEvent;
use tauri::{WebviewWindow, WindowEvent};
use tokio::sync::oneshot;

use crate::error::ShellError;
use crate::hub::{self, HubEventFrame, HubSocket};

/// A subscription's phase. `Pending` means the task exists but no socket has
/// been claimed yet, so teardown drops the connect future.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    Pending,
    Live,
}

struct Subscription {
    generation: u64,
    phase: Phase,
    // `None` only between `begin` and `attach`, both inside the command's
    // synchronous prologue.
    task: Option<JoinHandle<()>>,
}

/// What a caller can observe of one entry.
#[allow(dead_code)] // read by the lifecycle tests
pub struct Active {
    pub generation: u64,
    pub phase: Phase,
    pub finished: bool,
}

#[derive(Default)]
struct Registry {
    next_generation: u64,
    entries: HashMap<String, Subscription>,
    epochs: HashMap<String, u64>,
}

/// One subscription per webview label. `begin` installs a fresh `Pending` entry
/// (aborting whatever lived there), `attach` stores the task handle so
/// cancellation reaches a connect still in flight, and `install` is the
/// compare-and-swap that lets only the current generation go `Live`.
#[derive(Default)]
pub struct SubscriptionRegistry(Mutex<Registry>);

impl SubscriptionRegistry {
    fn lock(&self) -> MutexGuard<'_, Registry> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The label's current document epoch; `0` before the first page load.
    pub fn epoch(&self, label: &str) -> u64 {
        self.lock().epochs.get(label).copied().unwrap_or(0)
    }

    /// A new document took over the webview: bump the label's epoch and retire
    /// whatever the previous document held, under one lock so a subscribe
    /// carrying the old epoch can no longer begin.
    pub fn page_loaded(&self, label: &str) {
        let mut registry = self.lock();
        *registry.epochs.entry(label.to_string()).or_insert(0) += 1;
        if let Some(prior) = registry.entries.remove(label) {
            if let Some(task) = prior.task {
                task.abort();
            }
        }
    }

    /// Replacement: aborts and removes whatever the label holds and installs a
    /// fresh `Pending` entry. The caller attaches the task handle next. An
    /// `epoch` older than the label's current document is refused before
    /// anything is created or replaced, so a command dispatched by a departed
    /// page can neither open a socket nor disturb the page that replaced it.
    pub fn begin(&self, label: &str, epoch: u64) -> Result<u64, ShellError> {
        let mut registry = self.lock();
        let current = registry.epochs.get(label).copied().unwrap_or(0);
        if epoch != current {
            return Err(ShellError::new(
                "STALE_PAGE_EPOCH",
                format!("subscription epoch {epoch} is stale; the page is at epoch {current}"),
            ));
        }
        if let Some(prior) = registry.entries.remove(label) {
            if let Some(task) = prior.task {
                task.abort();
            }
        }
        registry.next_generation += 1;
        let generation = registry.next_generation;
        registry.entries.insert(
            label.to_string(),
            Subscription {
                generation,
                phase: Phase::Pending,
                task: None,
            },
        );
        Ok(generation)
    }

    /// Stores the handle of a `Pending` entry's task. A handle whose entry was
    /// already replaced or removed is aborted instead, so a connect cannot
    /// outlive the order that started it.
    pub fn attach(&self, label: &str, generation: u64, task: JoinHandle<()>) -> bool {
        let mut registry = self.lock();
        match registry.entries.get_mut(label) {
            Some(entry) if entry.generation == generation && entry.task.is_none() => {
                entry.task = Some(task);
                true
            }
            _ => {
                task.abort();
                false
            }
        }
    }

    /// Compare-and-swap: turns the entry `Live` only while the label still holds
    /// exactly this generation, still `Pending`. An older connect that resolves
    /// after a newer subscription took the label is refused here.
    pub fn install(&self, label: &str, generation: u64) -> bool {
        let mut registry = self.lock();
        match registry.entries.get_mut(label) {
            Some(entry) if entry.generation == generation && entry.phase == Phase::Pending => {
                entry.phase = Phase::Live;
                true
            }
            _ => false,
        }
    }

    /// Aborts and removes the entry for `label`, whether `Pending` (cancelling
    /// the connect) or `Live` (dropping the socket).
    pub fn remove(&self, label: &str) -> Option<JoinHandle<()>> {
        let entry = self.lock().entries.remove(label)?;
        let task = entry.task?;
        task.abort();
        Some(task)
    }

    /// Generation-scoped teardown: removes the entry only while the label's
    /// current generation is exactly `generation`. A delayed cleanup from a page
    /// whose subscription was already replaced returns `false` and touches
    /// nothing.
    pub fn remove_if(&self, label: &str, generation: u64) -> bool {
        let mut registry = self.lock();
        if registry.entries.get(label).map(|entry| entry.generation) != Some(generation) {
            return false;
        }
        if let Some(entry) = registry.entries.remove(label) {
            if let Some(task) = entry.task {
                task.abort();
            }
        }
        true
    }

    /// Window destruction: a new epoch starts and the entry is retired under one
    /// lock, so a subscribe dispatched by the destroyed document is refused
    /// before it can create work.
    pub fn destroyed(&self, label: &str) {
        self.page_loaded(label);
    }

    #[allow(dead_code)] // read by the lifecycle tests
    pub fn get(&self, label: &str) -> Option<Active> {
        let registry = self.lock();
        registry.entries.get(label).map(|entry| Active {
            generation: entry.generation,
            phase: entry.phase,
            finished: entry.task.as_ref().is_none_or(|task| task.inner().is_finished()),
        })
    }

    /// The body of one subscription task. It first awaits `start`: the command
    /// stores the handle and only then releases the barrier, so the connect is
    /// never polled before teardown can abort it; a dropped sender (refused
    /// attach or an early teardown) ends the task unconnected. After the
    /// connect it claims the entry only while `generation` is current and then
    /// signals `ready` — the caller's only proof that the socket is attached,
    /// not merely spawned. It relays frames, then retires. A connect that lost
    /// its claim drops the socket unserved; a failed connect still reports the
    /// ended stream so the webview's next refresh can retry. Dropping `ready`
    /// reports that the attempt ended without a socket.
    pub async fn drive<C, K>(
        &self,
        label: &str,
        generation: u64,
        start: oneshot::Receiver<()>,
        connect: C,
        ready: oneshot::Sender<()>,
        mut sink: K,
    ) where
        C: Future<Output = Result<HubSocket, ShellError>>,
        K: FnMut(HubEventFrame) -> Result<(), String>,
    {
        if start.await.is_err() {
            return;
        }
        let socket = match connect.await {
            Ok(socket) => socket,
            Err(_) => {
                if self.remove_if(label, generation) {
                    let _ = sink(hub::disconnected(None));
                }
                return;
            }
        };
        if !self.install(label, generation) {
            return;
        }
        let _ = ready.send(());
        hub::run_subscription(socket, &mut sink).await;
        self.remove_if(label, generation);
    }
}

/// The `PageLoadEvent::Started` half: a new document is taking over the webview,
/// so its epoch is bumped and the previous document's subscription is retired
/// here instead of depending on its JavaScript surviving an IPC round trip.
pub fn handle_started(registry: &SubscriptionRegistry, label: &str) {
    registry.page_loaded(label);
}

/// The `PageLoadEvent::Finished` half: inject this label's current epoch into the
/// document that just loaded. The document carries that value for its whole
/// lifetime, so a command dispatched later by an older document still presents
/// the epoch it was given and is refused.
pub fn inject_epoch(registry: &SubscriptionRegistry, label: &str, eval: impl FnOnce(String)) {
    eval(format!("window.__MSTAR_DOC_EPOCH__ = {};", registry.epoch(label)));
}

/// The one page-load closure `lib.rs` registers: `Started` invalidates the old
/// document, `Finished` hands the new document its epoch.
pub fn on_page_load(
    registry: &SubscriptionRegistry,
    label: &str,
    event: PageLoadEvent,
    eval: impl FnOnce(String),
) {
    match event {
        PageLoadEvent::Started => handle_started(registry, label),
        PageLoadEvent::Finished => inject_epoch(registry, label, eval),
    }
}

/// The `Destroyed` listener `lib.rs` installs per declared window at `setup`,
/// before any subscription IPC can run: destruction bumps the label's epoch and
/// retires its entry, so a delayed subscribe for the destroyed window is refused.
pub fn on_destroyed(registry: &Arc<SubscriptionRegistry>, window: &WebviewWindow) {
    let registry = Arc::clone(registry);
    let label = window.label().to_string();
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            registry.destroyed(&label);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    use futures_util::{SinkExt, StreamExt};
    use tokio::sync::oneshot;
    use tokio_tungstenite::tungstenite::Message;

    const BOUND: Duration = Duration::from_secs(2);

    /// What the in-test peer does right after the handshake.
    #[derive(Clone, Copy)]
    enum Script {
        /// Close at once; the client's relay must report it and end.
        Close,
        /// Send one event frame, then wait for the client to hang up.
        SendThenWait(&'static str),
        /// Wait for the client to hang up.
        Wait,
        /// Accept the TCP connection and never answer the upgrade.
        Stall,
    }

    struct Endpoint {
        url: String,
        /// Bytes of the upgrade request the peer read before the handshake; `0`
        /// when the handshake completed.
        accepted: oneshot::Receiver<usize>,
        closed: oneshot::Receiver<()>,
    }

    async fn endpoint(script: Script) -> Endpoint {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (accepted_tx, accepted) = oneshot::channel();
        let (closed_tx, closed) = oneshot::channel();
        tokio::spawn(async move {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            if let Script::Stall = script {
                // Read the upgrade request but never answer it: the client's
                // connect stays in flight until its task is aborted.
                let mut read = 0;
                let mut buffer = [0u8; 1024];
                loop {
                    match tokio::io::AsyncReadExt::read(&mut stream, &mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(now) => {
                            read += now;
                            if buffer[..now].windows(4).any(|window| window == b"\r\n\r\n") {
                                break;
                            }
                        }
                    }
                }
                let _ = accepted_tx.send(read);
                while let Ok(now) = tokio::io::AsyncReadExt::read(&mut stream, &mut buffer).await {
                    if now == 0 {
                        break;
                    }
                }
                let _ = closed_tx.send(());
                return;
            }
            let Ok(mut socket) = tokio_tungstenite::accept_async(stream).await else {
                return;
            };
            let _ = accepted_tx.send(0);
            match script {
                Script::Close => {
                    let _ = socket.close(None).await;
                }
                Script::SendThenWait(text) => {
                    let _ = socket.send(Message::text(text)).await;
                }
                Script::Wait => {}
                Script::Stall => unreachable!(),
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

    async fn within<T>(what: &str, future: impl Future<Output = T>) -> T {
        tokio::time::timeout(BOUND, future)
            .await
            .unwrap_or_else(|_| panic!("{what} did not happen within {BOUND:?}"))
    }

    async fn wait_for(mut check: impl FnMut() -> bool) {
        let deadline = Instant::now() + BOUND;
        while !check() {
            assert!(Instant::now() < deadline, "the expected state never arrived");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Records that the task future was dropped — aborted mid-connect.
    struct Dropped(Arc<AtomicBool>);

    impl Drop for Dropped {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }

    /// A barrier already released, for tests that are not exercising the
    /// attach-then-release handshake itself.
    fn released() -> oneshot::Receiver<()> {
        let (start, waiting) = oneshot::channel();
        let _ = start.send(());
        waiting
    }

    /// A readiness channel nobody waits on, for tests that are not about it.
    fn unwatched_ready() -> oneshot::Sender<()> {
        let (ready, _) = oneshot::channel();
        ready
    }

    fn spawn_relay(
        registry: &Arc<SubscriptionRegistry>,
        label: &str,
        generation: u64,
        url: String,
        dropped: Arc<AtomicBool>,
    ) -> JoinHandle<()> {
        let registry = Arc::clone(registry);
        let label = label.to_string();
        tauri::async_runtime::spawn(async move {
            let _dropped = Dropped(dropped);
            registry
                .drive(
                    &label,
                    generation,
                    released(),
                    hub::connect(&url, "test-token"),
                    unwatched_ready(),
                    |_| Ok(()),
                )
                .await;
        })
    }

    /// The production sequence: begin, spawn behind the barrier, attach, release.
    fn subscribe(registry: &Arc<SubscriptionRegistry>, label: &str, url: &str) -> u64 {
        let generation = registry.begin(label, registry.epoch(label)).unwrap();
        let (start, waiting) = oneshot::channel();
        let driving = Arc::clone(registry);
        let label_owned = label.to_string();
        let url = url.to_string();
        let task = tauri::async_runtime::spawn(async move {
            driving
                .drive(
                    &label_owned,
                    generation,
                    waiting,
                    hub::connect(&url, "test-token"),
                    unwatched_ready(),
                    |_| Ok(()),
                )
                .await;
        });
        assert!(registry.attach(label, generation, task), "the prologue attaches its own task");
        let _ = start.send(());
        generation
    }

    #[test]
    fn replacement_aborts_a_live_task_closes_it_and_keeps_the_new_generation() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Wait).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let dropped = Arc::new(AtomicBool::new(false));
            let task = spawn_relay(&registry, "main", generation, url, Arc::clone(&dropped));
            assert!(registry.attach("main", generation, task));

            within("the handshake", accepted).await.unwrap();

            let successor = registry.begin("main", registry.epoch("main")).unwrap();
            assert!(successor > generation);
            wait_for(|| dropped.load(Ordering::SeqCst)).await;
            within("the aborted connection to close", closed).await.unwrap();
            let active = registry.get("main").expect("the successor stays registered");
            assert_eq!(active.generation, successor);
            assert_eq!(active.phase, Phase::Pending);
        });
    }

    #[test]
    fn remove_aborts_the_live_task_closes_it_and_empties_the_entry() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Wait).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let dropped = Arc::new(AtomicBool::new(false));
            let task = spawn_relay(&registry, "main", generation, url, dropped);
            assert!(registry.attach("main", generation, task));
            within("the handshake", accepted).await.unwrap();

            let task = registry.remove("main").expect("a live entry");
            wait_for(|| task.inner().is_finished()).await;
            within("the aborted connection to close", closed).await.unwrap();
            assert!(registry.get("main").is_none(), "the entry is gone");
            assert!(registry.remove("main").is_none(), "nothing is left to remove");
        });
    }

    #[test]
    fn a_replaced_task_does_not_remove_its_successor() {
        tauri::async_runtime::block_on(async {
            let registry = SubscriptionRegistry::default();
            let stale = registry.begin("main", registry.epoch("main")).unwrap();
            let live = registry.begin("main", registry.epoch("main")).unwrap();

            assert!(!registry.remove_if("main", stale));
            let active = registry.get("main").expect("the successor survives");
            assert_eq!(active.generation, live);
            assert_eq!(active.phase, Phase::Pending);
        });
    }

    #[test]
    fn a_server_close_ends_the_task_and_retires_its_own_entry() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, .. } = endpoint(Script::Close).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let driving = Arc::clone(&registry);
            let task = tauri::async_runtime::spawn(async move {
                driving
                    .drive(
                        "main",
                        generation,
                        released(),
                        hub::connect(&url, "test-token"),
                        unwatched_ready(),
                        |_| Ok(()),
                    )
                    .await;
            });
            assert!(registry.attach("main", generation, task));
            within("the handshake", accepted).await.unwrap();
            wait_for(|| registry.get("main").is_none()).await;
        });
    }

    #[test]
    fn a_rejected_sink_ends_the_task_closes_the_socket_and_reports_nothing() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } =
                endpoint(Script::SendThenWait(r#"{"seq":4,"event":{"type":"factory.created"}}"#))
                    .await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let recorded = Arc::clone(&seen);
            let driving = Arc::clone(&registry);
            let task = tauri::async_runtime::spawn(async move {
                driving
                    .drive(
                        "main",
                        generation,
                        released(),
                        hub::connect(&url, "test-token"),
                        unwatched_ready(),
                        move |frame| {
                            recorded.lock().unwrap_or_else(PoisonError::into_inner).push(frame.seq);
                            // The consumer is gone: the first frame fails to send.
                            Err("the channel is closed".to_string())
                        },
                    )
                    .await;
            });
            assert!(registry.attach("main", generation, task));
            within("the handshake", accepted).await.unwrap();
            within("the rejected sink to close the socket", closed).await.unwrap();
            wait_for(|| registry.get("main").is_none()).await;
            assert_eq!(*seen.lock().unwrap_or_else(PoisonError::into_inner), vec![4]);
        });
    }

    #[test]
    fn a_failed_connect_retires_the_entry_and_reports_the_end() {
        tauri::async_runtime::block_on(async {
            let registry = SubscriptionRegistry::default();
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let mut frames = Vec::new();
            registry
                .drive(
                    "main",
                    generation,
                    released(),
                    async { Err(ShellError::new("HUB_UNREACHABLE", "refused")) },
                    unwatched_ready(),
                    |frame| {
                        frames.push(frame);
                        Ok(())
                    },
                )
                .await;
            assert!(registry.get("main").is_none(), "the failed entry is retired");
            assert_eq!(frames.len(), 1);
            assert_eq!(frames[0].event["type"], "hub.disconnected");
            assert_eq!(frames[0].event["code"], serde_json::Value::Null);
        });
    }

    /// Readiness waits for the upgrade: releasing the start barrier is not a
    /// ready subscription, so a restore snapshot cannot outrun its stream.
    #[test]
    fn readiness_waits_for_the_upgrade() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Stall).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let (start, waiting) = oneshot::channel();
            let (ready_tx, mut ready) = oneshot::channel();
            let driving = Arc::clone(&registry);
            let task = tauri::async_runtime::spawn(async move {
                driving
                    .drive(
                        "main",
                        generation,
                        waiting,
                        hub::connect(&url, "test-token"),
                        ready_tx,
                        |_| Ok(()),
                    )
                    .await;
            });
            assert!(registry.attach("main", generation, task));
            let _ = start.send(());
            within("the upgrade request", accepted).await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(100), &mut ready)
                    .await
                    .is_err(),
                "the upgrade never completed, so the subscription is not ready"
            );
            assert_eq!(
                registry.get("main").map(|active| active.phase),
                Some(Phase::Pending),
                "the connect is still in flight"
            );
            assert!(registry.remove_if("main", generation));
            within("the aborted connect", closed).await.unwrap();
        });
    }

    /// Readiness means the socket was claimed, not merely that the task ran.
    #[test]
    fn readiness_reports_a_live_entry() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Wait).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let (start, waiting) = oneshot::channel();
            let (ready_tx, ready) = oneshot::channel();
            let driving = Arc::clone(&registry);
            let task = tauri::async_runtime::spawn(async move {
                driving
                    .drive(
                        "main",
                        generation,
                        waiting,
                        hub::connect(&url, "test-token"),
                        ready_tx,
                        |_| Ok(()),
                    )
                    .await;
            });
            assert!(registry.attach("main", generation, task));
            let _ = start.send(());
            within("the handshake", accepted).await.unwrap();
            within("readiness", ready).await.unwrap();
            assert_eq!(
                registry.get("main").map(|active| active.phase),
                Some(Phase::Live),
                "ready is reported only after the entry is live"
            );
            assert!(registry.remove_if("main", generation));
            within("the closed socket", closed).await.unwrap();
        });
    }

    #[test]
    fn remove_during_a_stalled_connect_cancels_it_with_no_entry() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Stall).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let dropped = Arc::new(AtomicBool::new(false));
            let task = spawn_relay(&registry, "main", generation, url, Arc::clone(&dropped));
            assert!(registry.attach("main", generation, task));
            let read = within("the upgrade request", accepted).await.unwrap();
            assert!(read > 0, "the connect reached the peer");

            let task = registry.remove("main").expect("a pending entry");
            wait_for(|| task.inner().is_finished()).await;
            wait_for(|| dropped.load(Ordering::SeqCst)).await;
            within("the aborted connection to close", closed).await.unwrap();
            assert!(registry.get("main").is_none(), "the pending entry is gone");
        });
    }

    #[test]
    fn replacement_during_a_stalled_connect_aborts_the_connect() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Stall).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let dropped = Arc::new(AtomicBool::new(false));
            let task = spawn_relay(&registry, "main", generation, url, Arc::clone(&dropped));
            assert!(registry.attach("main", generation, task));
            within("the upgrade request", accepted).await.unwrap();

            let successor = registry.begin("main", registry.epoch("main")).unwrap();
            wait_for(|| dropped.load(Ordering::SeqCst)).await;
            within("the aborted connection to close", closed).await.unwrap();
            let active = registry.get("main").expect("the successor stays pending");
            assert_eq!(active.generation, successor);
            assert_eq!(active.phase, Phase::Pending);
        });
    }

    #[test]
    fn a_destroyed_window_cancels_a_stalled_connect() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Stall).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let dropped = Arc::new(AtomicBool::new(false));
            let task = spawn_relay(&registry, "main", generation, url, Arc::clone(&dropped));
            assert!(registry.attach("main", generation, task));
            within("the upgrade request", accepted).await.unwrap();

            registry.destroyed("main");
            wait_for(|| dropped.load(Ordering::SeqCst)).await;
            within("the aborted connection to close", closed).await.unwrap();
            assert!(registry.get("main").is_none());
        });
    }

    #[test]
    fn attach_after_removal_aborts_the_task_and_keeps_no_entry() {
        tauri::async_runtime::block_on(async {
            let registry = SubscriptionRegistry::default();
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            assert!(registry.remove("main").is_none(), "nothing was attached yet");
            let task = tauri::async_runtime::spawn(std::future::pending::<()>());
            assert!(!registry.attach("main", generation, task));
            assert!(registry.get("main").is_none());
        });
    }

    #[test]
    fn install_is_a_compare_and_swap_on_the_current_generation() {
        let registry = SubscriptionRegistry::default();
        let stale = registry.begin("main", registry.epoch("main")).unwrap();
        let live = registry.begin("main", registry.epoch("main")).unwrap();

        assert!(!registry.install("main", stale), "an older generation never installs");
        assert!(registry.install("main", live));
        let active = registry.get("main").unwrap();
        assert_eq!(active.generation, live);
        assert_eq!(active.phase, Phase::Live);
        assert!(!registry.install("main", live), "an installed entry does not reinstall");
        assert!(!registry.install("main", stale));
    }

    #[test]
    fn an_out_of_order_connect_drops_its_socket_unserved() {
        tauri::async_runtime::block_on(async {
            let live_endpoint = endpoint(Script::Wait).await;
            let stale_endpoint = endpoint(Script::Wait).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let stale = registry.begin("main", registry.epoch("main")).unwrap();
            let live = registry.begin("main", registry.epoch("main")).unwrap();

            // The newer connect resolves first and claims the label.
            let (live_go, live_wait) = oneshot::channel::<()>();
            let url = live_endpoint.url.clone();
            let driving = Arc::clone(&registry);
            let live_task = tauri::async_runtime::spawn(async move {
                driving
                    .drive(
                        "main",
                        live,
                        released(),
                        hub::connect_with(
                            |request| async move {
                                let _ = live_wait.await;
                                tokio_tungstenite::connect_async(request).await
                            },
                            &url,
                            "test-token",
                        ),
                        unwatched_ready(),
                        |_| Ok(()),
                    )
                    .await;
            });
            assert!(registry.attach("main", live, live_task));
            let _ = live_go.send(());
            wait_for(|| registry.get("main").is_some_and(|active| active.phase == Phase::Live)).await;

            // The older connect resolves afterwards: its socket is dropped unserved.
            let (stale_go, stale_wait) = oneshot::channel::<()>();
            let url = stale_endpoint.url.clone();
            let stale_frames = Arc::new(Mutex::new(Vec::new()));
            let recorded = Arc::clone(&stale_frames);
            let driving = Arc::clone(&registry);
            tauri::async_runtime::spawn(async move {
                driving
                    .drive(
                        "main",
                        stale,
                        released(),
                        hub::connect_with(
                            |request| async move {
                                let _ = stale_wait.await;
                                tokio_tungstenite::connect_async(request).await
                            },
                            &url,
                            "test-token",
                        ),
                        unwatched_ready(),
                        move |frame| {
                            recorded.lock().unwrap_or_else(PoisonError::into_inner).push(frame.seq);
                            Ok(())
                        },
                    )
                    .await;
            });
            let _ = stale_go.send(());

            within("the stale socket to close", stale_endpoint.closed).await.unwrap();
            assert!(
                stale_frames.lock().unwrap_or_else(PoisonError::into_inner).is_empty(),
                "the stale sink never receives a frame"
            );
            let active = registry.get("main").expect("the newer generation survives");
            assert_eq!(active.generation, live);
            assert_eq!(active.phase, Phase::Live);
            registry.destroyed("main");
        });
    }

    #[test]
    fn the_start_barrier_holds_the_connect_until_the_handle_is_attached() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, .. } = endpoint(Script::Wait).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            let polls = Arc::new(AtomicUsize::new(0));
            let counting = Arc::clone(&polls);
            let (start, waiting) = oneshot::channel();
            let driving = Arc::clone(&registry);
            let task = tauri::async_runtime::spawn(async move {
                driving
                    .drive(
                        "main",
                        generation,
                        waiting,
                        hub::connect_with(
                            move |request| {
                                counting.fetch_add(1, Ordering::SeqCst);
                                async move { tokio_tungstenite::connect_async(request).await }
                            },
                            &url,
                            "test-token",
                        ),
                        unwatched_ready(),
                        |_| Ok(()),
                    )
                    .await;
            });

            // Spawned but neither attached nor released: the connector is untouched.
            for _ in 0..5 {
                tokio::task::yield_now().await;
            }
            assert_eq!(polls.load(Ordering::SeqCst), 0, "connect is not polled before attach");
            assert!(registry.attach("main", generation, task));
            for _ in 0..5 {
                tokio::task::yield_now().await;
            }
            assert_eq!(
                polls.load(Ordering::SeqCst),
                0,
                "attach alone does not release the barrier"
            );

            let _ = start.send(());
            within("the handshake", accepted).await.unwrap();
            assert_eq!(polls.load(Ordering::SeqCst), 1, "the released task connects once");
            registry.destroyed("main");
        });
    }

    #[test]
    fn a_refused_attach_never_polls_the_connector() {
        tauri::async_runtime::block_on(async {
            let registry = Arc::new(SubscriptionRegistry::default());
            let generation = registry.begin("main", registry.epoch("main")).unwrap();
            assert!(registry.remove("main").is_none(), "nothing was attached yet");

            let polls = Arc::new(AtomicUsize::new(0));
            let counting = Arc::clone(&polls);
            let dropped = Arc::new(AtomicBool::new(false));
            let guard = Dropped(Arc::clone(&dropped));
            let (start, waiting) = oneshot::channel();
            let driving = Arc::clone(&registry);
            let task = tauri::async_runtime::spawn(async move {
                let _dropped = guard;
                driving
                    .drive(
                        "main",
                        generation,
                        waiting,
                        hub::connect_with(
                            move |request| {
                                counting.fetch_add(1, Ordering::SeqCst);
                                async move { tokio_tungstenite::connect_async(request).await }
                            },
                            "ws://127.0.0.1:1/ws/hub/summary",
                            "test-token",
                        ),
                        unwatched_ready(),
                        |_| Ok(()),
                    )
                    .await;
            });
            assert!(!registry.attach("main", generation, task), "the entry is gone");
            drop(start);
            wait_for(|| dropped.load(Ordering::SeqCst)).await;
            assert_eq!(polls.load(Ordering::SeqCst), 0, "an unattached task never connects");
            assert!(registry.get("main").is_none());
        });
    }

    #[test]
    fn remove_if_is_scoped_to_the_current_generation() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url: first_url, accepted: first_accepted, closed: first_closed } =
                endpoint(Script::Wait).await;
            let Endpoint { url: second_url, accepted: second_accepted, closed: second_closed } =
                endpoint(Script::Wait).await;
            let registry = Arc::new(SubscriptionRegistry::default());

            let first = subscribe(&registry, "main", &first_url);
            within("the first handshake", first_accepted).await.unwrap();
            wait_for(|| registry.get("main").is_some_and(|entry| entry.phase == Phase::Live)).await;

            let second = subscribe(&registry, "main", &second_url);
            within("the second handshake", second_accepted).await.unwrap();
            wait_for(|| {
                registry.get("main").is_some_and(|entry| {
                    entry.generation == second && entry.phase == Phase::Live
                })
            })
            .await;
            within("the replaced connection to close", first_closed).await.unwrap();

            // An older generation's late teardown touches nothing.
            assert!(!registry.remove_if("main", first));
            let mut second_closed = second_closed;
            assert!(
                second_closed.try_recv().is_err(),
                "the newer live connection stays open"
            );
            let active = registry.get("main").expect("the newer generation survives");
            assert_eq!(active.generation, second);
            assert_eq!(active.phase, Phase::Live);

            // The current generation's teardown closes it.
            assert!(registry.remove_if("main", second));
            within("the live connection to close", second_closed).await.unwrap();
            assert!(registry.get("main").is_none());
        });
    }

    #[test]
    fn a_page_load_retires_live_and_pending_entries_without_the_old_page() {
        tauri::async_runtime::block_on(async {
            let live_endpoint = endpoint(Script::Wait).await;
            let pending_endpoint = endpoint(Script::Stall).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            assert_eq!(registry.epoch("A"), 0, "no load has happened yet");

            // Label A holds a Live connection; label B a connect still in flight.
            let dropped_a = Arc::new(AtomicBool::new(false));
            let generation_a = registry.begin("A", registry.epoch("A")).unwrap();
            let task_a = spawn_relay(
                &registry,
                "A",
                generation_a,
                live_endpoint.url.clone(),
                Arc::clone(&dropped_a),
            );
            assert!(registry.attach("A", generation_a, task_a));
            within("the live handshake", live_endpoint.accepted).await.unwrap();
            wait_for(|| registry.get("A").is_some_and(|entry| entry.phase == Phase::Live)).await;

            let dropped_b = Arc::new(AtomicBool::new(false));
            let generation_b = registry.begin("B", registry.epoch("B")).unwrap();
            let task_b = spawn_relay(
                &registry,
                "B",
                generation_b,
                pending_endpoint.url.clone(),
                Arc::clone(&dropped_b),
            );
            assert!(registry.attach("B", generation_b, task_b));
            within("the pending upgrade request", pending_endpoint.accepted).await.unwrap();

            // The closure `lib.rs` registers for `PageLoadEvent::Started`.
            handle_started(&registry, "A");
            handle_started(&registry, "B");
            assert_eq!(registry.epoch("A"), 1, "one load bumps the epoch once");
            assert_eq!(registry.epoch("B"), 1);

            wait_for(|| dropped_a.load(Ordering::SeqCst)).await;
            wait_for(|| dropped_b.load(Ordering::SeqCst)).await;
            within("the live connection to close", live_endpoint.closed).await.unwrap();
            within("the pending connection to close", pending_endpoint.closed).await.unwrap();
            assert!(registry.get("A").is_none(), "the live entry is retired");
            assert!(registry.get("B").is_none(), "the pending entry is retired");

            // The reload's fresh generation is untouched by the retired one's id.
            let fresh = registry.begin("A", registry.epoch("A")).unwrap();
            assert!(fresh > generation_a);
            assert!(!registry.remove_if("A", generation_a));
            assert_eq!(registry.get("A").unwrap().generation, fresh);
            registry.destroyed("A");
        });
    }

    #[test]
    fn a_stale_epoch_is_refused_before_anything_is_created() {
        tauri::async_runtime::block_on(async {
            let registry = SubscriptionRegistry::default();
            assert_eq!(registry.epoch("main"), 0, "epoch starts at zero");
            handle_started(&registry, "main");
            handle_started(&registry, "main");
            assert_eq!(registry.epoch("main"), 2, "each page load bumps it once");

            // A command dispatched by the departed page carries the older epoch.
            let error = registry.begin("main", 1).unwrap_err();
            assert_eq!(error.code, "STALE_PAGE_EPOCH");
            assert!(error.message.contains('1') && error.message.contains('2'));
            assert!(registry.get("main").is_none(), "no entry is created");
        });
    }

    #[test]
    fn a_delayed_old_command_cannot_disturb_the_new_pages_live_generation() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Wait).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let old_epoch = registry.epoch("main");

            // The old page's command is still on its way when the reload starts.
            handle_started(&registry, "main");
            assert_eq!(registry.epoch("main"), old_epoch + 1);

            // The new page subscribes first and is live.
            let generation = subscribe(&registry, "main", &url);
            within("the new page's handshake", accepted).await.unwrap();
            wait_for(|| registry.get("main").is_some_and(|entry| entry.phase == Phase::Live)).await;

            // The delayed command from the old document is refused, untouched.
            let error = registry.begin("main", old_epoch).unwrap_err();
            assert_eq!(error.code, "STALE_PAGE_EPOCH");
            let mut closed = closed;
            assert!(closed.try_recv().is_err(), "the new page's connection stays open");
            let active = registry.get("main").expect("the new generation survives");
            assert_eq!(active.generation, generation);
            assert_eq!(active.phase, Phase::Live);

            // A subscribe carrying the current epoch still replaces it normally.
            let successor = registry.begin("main", registry.epoch("main")).unwrap();
            assert!(successor > generation);
            within("the replaced connection to close", closed).await.unwrap();
            registry.destroyed("main");
        });
    }

    #[test]
    fn finished_injects_the_epoch_the_preceding_started_produced() {
        let registry = SubscriptionRegistry::default();
        let mut scripts: Vec<String> = Vec::new();

        on_page_load(&registry, "main", PageLoadEvent::Started, |script| scripts.push(script));
        assert!(scripts.is_empty(), "Started alone injects nothing");

        on_page_load(&registry, "main", PageLoadEvent::Finished, |script| scripts.push(script));
        assert_eq!(scripts, vec!["window.__MSTAR_DOC_EPOCH__ = 1;"]);

        handle_started(&registry, "main");
        on_page_load(&registry, "main", PageLoadEvent::Finished, |script| scripts.push(script));
        assert_eq!(scripts.last().unwrap(), "window.__MSTAR_DOC_EPOCH__ = 2;");
    }

    #[test]
    fn destroyed_retires_live_and_pending_entries_and_bumps_the_epoch() {
        tauri::async_runtime::block_on(async {
            let live_endpoint = endpoint(Script::Wait).await;
            let pending_endpoint = endpoint(Script::Stall).await;
            let registry = Arc::new(SubscriptionRegistry::default());

            let live_generation = registry.begin("live", registry.epoch("live")).unwrap();
            let dropped_live = Arc::new(AtomicBool::new(false));
            let live_task = spawn_relay(
                &registry,
                "live",
                live_generation,
                live_endpoint.url.clone(),
                Arc::clone(&dropped_live),
            );
            assert!(registry.attach("live", live_generation, live_task));
            within("the live handshake", live_endpoint.accepted).await.unwrap();
            wait_for(|| registry.get("live").is_some_and(|entry| entry.phase == Phase::Live)).await;

            let pending_generation = registry.begin("pending", registry.epoch("pending")).unwrap();
            let dropped_pending = Arc::new(AtomicBool::new(false));
            let pending_task = spawn_relay(
                &registry,
                "pending",
                pending_generation,
                pending_endpoint.url.clone(),
                Arc::clone(&dropped_pending),
            );
            assert!(registry.attach("pending", pending_generation, pending_task));
            within("the pending upgrade request", pending_endpoint.accepted).await.unwrap();

            // The one `Destroyed` listener `lib.rs` installs calls exactly this.
            registry.destroyed("live");
            registry.destroyed("pending");

            // An aborted task is dropped, which `Dropped` observes on the same boundary
            // `is_finished()` would report.
            wait_for(|| dropped_live.load(Ordering::SeqCst)).await;
            wait_for(|| dropped_pending.load(Ordering::SeqCst)).await;
            within("the live connection to close", live_endpoint.closed).await.unwrap();
            within("the pending connection to close", pending_endpoint.closed).await.unwrap();
            assert!(registry.get("live").is_none(), "the live entry is retired");
            assert!(registry.get("pending").is_none(), "the pending entry is retired");
            assert_eq!(registry.epoch("live"), 1, "destruction bumps the epoch exactly once");
            assert_eq!(registry.epoch("pending"), 1);
        });
    }

    #[test]
    fn a_delayed_subscribe_after_destruction_is_refused_before_creating_work() {
        let registry = SubscriptionRegistry::default();
        let old_epoch = registry.epoch("main");
        registry.destroyed("main");

        let error = registry.begin("main", old_epoch).unwrap_err();
        assert_eq!(error.code, "STALE_PAGE_EPOCH");
        assert!(
            registry.get("main").is_none(),
            "a destroyed window opens no entry"
        );
        assert!(!registry.attach("main", old_epoch + 1, {
            tauri::async_runtime::spawn(std::future::pending::<()>())
        }));
        assert!(registry.get("main").is_none());
    }

    #[test]
    fn a_delayed_subscribe_after_a_successor_cannot_disturb_it() {
        tauri::async_runtime::block_on(async {
            let Endpoint { url, accepted, closed } = endpoint(Script::Wait).await;
            let registry = Arc::new(SubscriptionRegistry::default());
            let old_epoch = registry.epoch("main");
            registry.destroyed("main");
            assert_eq!(registry.epoch("main"), old_epoch + 1);

            // The replacement window subscribes with the epoch it was handed.
            let generation = subscribe(&registry, "main", &url);
            within("the successor handshake", accepted).await.unwrap();
            wait_for(|| registry.get("main").is_some_and(|entry| entry.phase == Phase::Live)).await;

            // The destroyed document's command is refused; nothing it owns is disturbed.
            let error = registry.begin("main", old_epoch).unwrap_err();
            assert_eq!(error.code, "STALE_PAGE_EPOCH");
            let active = registry.get("main").expect("the successor survives");
            assert_eq!(active.generation, generation);
            assert_eq!(active.phase, Phase::Live);
            let mut closed = closed;
            assert!(
                closed.try_recv().is_err(),
                "the successor's connection stays open"
            );
            registry.destroyed("main");
        });
    }
}
