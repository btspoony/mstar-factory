use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

use crate::error::ShellError;
use crate::hub;
pub use crate::hub::HubEventFrame;
use crate::subscriptions::SubscriptionRegistry;

/// The token lives here after `read_hub_token`; managed by `run()`. `ping_hub`
/// and `probe_env` read it from this cell, never from disk, so one refresh is
/// `read_hub_token` → `ping_hub` → `probe_env` and cannot mix two tokens.
#[derive(Default)]
pub struct TokenCell(Mutex<Option<String>>);

#[derive(Debug, Serialize)]
pub struct TokenState {
    pub configured: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PingOk {
    pub origin: String,
    pub latency_ms: u64,
}

/// The cached bearer, or `None` when no refresh has configured one.
pub fn current_token(cell: &TokenCell) -> Option<String> {
    // A poisoned mutex still holds the last good token; recover it rather than
    // dropping the header on every later call.
    cell.0.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

fn store_token(cell: &TokenCell, value: String) {
    *cell.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(value);
}

fn clear_token(cell: &TokenCell) {
    *cell.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
}

fn read_token_at(path: Option<PathBuf>, cell: &TokenCell) -> Result<TokenState, ShellError> {
    // A refresh whose token vanished or cannot be read must also retire the
    // bearer still in the cell, or the next GET would send a revoked token.
    let Some(path) = path else {
        clear_token(cell);
        return Ok(TokenState { configured: false });
    };
    match std::fs::read_to_string(&path) {
        Ok(value) => {
            let trimmed = value.trim().to_string();
            if trimmed.is_empty() {
                // An empty or whitespace-only file is an unconfigured shell,
                // never `Authorization: Bearer ` with an empty value.
                clear_token(cell);
                Ok(TokenState { configured: false })
            } else {
                store_token(cell, trimmed);
                Ok(TokenState { configured: true })
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            clear_token(cell);
            Ok(TokenState { configured: false })
        }
        Err(error) => {
            clear_token(cell);
            Err(ShellError::new(
                "TOKEN_UNREADABLE",
                format!("cannot read {}: {error}", path.display()),
            ))
        }
    }
}

/// Ok carries only `{ configured }`; the token value never crosses the IPC boundary.
#[tauri::command]
pub async fn read_hub_token(cell: State<'_, TokenCell>) -> Result<TokenState, ShellError> {
    read_token_at(hub::token_path(), cell.inner())
}

fn ping_result(status: u16, body: &str, latency_ms: u64) -> Result<PingOk, ShellError> {
    if status / 100 != 2 {
        return Err(ShellError::new(
            "HUB_UNREACHABLE",
            format!("GET /health answered HTTP {status}"),
        ));
    }
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    let healthy = parsed
        .as_ref()
        .and_then(|value| value.get("ok"))
        .and_then(serde_json::Value::as_bool)
        == Some(true);
    if !healthy {
        return Err(ShellError::new(
            "HUB_UNREACHABLE",
            "GET /health returned a body of another shape",
        ));
    }
    Ok(PingOk {
        origin: hub::ORIGIN.to_string(),
        latency_ms,
    })
}

#[tauri::command]
pub async fn ping_hub(cell: State<'_, TokenCell>) -> Result<PingOk, ShellError> {
    let token = current_token(&cell);
    let start = Instant::now();
    let (status, body) = hub::get_health(token.as_deref()).await?;
    let latency_ms = start.elapsed().as_millis() as u64;
    ping_result(status, &body, latency_ms)
}

/// The fields the renderer reads from a probe row: a non-empty `id`, a status
/// the table has a label for (`status.ts` `STATUS_LABELS`), and `version` /
/// `required` that are a string or null — the cells render `-` for null or
/// absent, so anything else would reach the DOM unrendered or throwing.
fn probe_row_renderable(probe: &serde_json::Value) -> bool {
    let nullable_string = |field: &str| {
        probe
            .get(field)
            .map_or(true, |value| value.is_null() || value.is_string())
    };
    probe
        .get("id")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|id| !id.is_empty())
        && probe
            .get("status")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|status| matches!(status, "pass" | "fail" | "reported"))
        && nullable_string("version")
        && nullable_string("required")
}

fn probe_result(status: u16, body: &str) -> Result<serde_json::Value, ShellError> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    if status / 100 != 2 {
        // The message carries the Hub's `error.code` when the body has one.
        let code = parsed
            .as_ref()
            .and_then(|value| value.get("error"))
            .and_then(|error| error.get("code"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown");
        return Err(ShellError::new(
            "ENV_UNAVAILABLE",
            format!("environment probe unavailable: {code}"),
        ));
    }
    let Some(probes) = parsed
        .as_ref()
        .and_then(|value| value.get("probes"))
        .and_then(serde_json::Value::as_array)
    else {
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /env returned 200 without a probes array",
        ));
    };
    if !probes.iter().all(probe_row_renderable) {
        // A malformed row must not reach the webview: the table would render
        // `undefined` cells or throw mid-render with no failure message. A 200
        // with unreadable entries is a bad response; `ENV_UNAVAILABLE` stays
        // reserved for non-2xx Hub answers.
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /env returned 200 with a malformed probe entry",
        ));
    }
    Ok(parsed.expect("parsed above"))
}

#[tauri::command]
pub async fn probe_env(cell: State<'_, TokenCell>) -> Result<serde_json::Value, ShellError> {
    let token = current_token(&cell);
    let (status, body) = hub::get_env(token.as_deref()).await?;
    probe_result(status, &body)
}

/// The attempt a successful `signin_start` returned — the one it started, or
/// the active one a busy Hub named. The window-close and exit hooks cancel this
/// one and nothing else.
#[derive(Default)]
pub struct SigninAttemptCell {
    record: Mutex<Option<String>>,
    /// The close and exit flights: only one runs, and the other waits here
    /// (bounded by the winner's own timeout) instead of exiting under it.
    flight: tokio::sync::Mutex<()>,
    /// Cancellations in flight, raised before the record disappears so the
    /// synchronous close/exit decision still sees an attempt being cancelled.
    active: AtomicUsize,
}

impl SigninAttemptCell {
    /// Recorded or being cancelled: the hook must prevent the close or exit and
    /// route through `cancel_within` either way.
    pub fn busy(&self) -> bool {
        self.active.load(Ordering::SeqCst) > 0 || self.has()
    }

    fn has(&self) -> bool {
        self.record.lock().unwrap_or_else(PoisonError::into_inner).is_some()
    }

    fn record(&self, attempt_id: &str) {
        *self.record.lock().unwrap_or_else(PoisonError::into_inner) = Some(attempt_id.to_string());
    }

    /// The single-flight guard: the first close or exit owns the attempt, so a
    /// second pass — this hook's own `close` raises one — finds nothing.
    fn take(&self) -> Option<String> {
        self.record.lock().unwrap_or_else(PoisonError::into_inner).take()
    }
}

/// `signin_start`'s answer: `started: true` for the id the page minted,
/// `started: false` with the active attempt a busy Hub named.
#[derive(Debug, Serialize)]
pub struct SigninStartResult {
    pub started: bool,
    pub attempt: serde_json::Value,
}

/// `ATTEMPT_ID` in `packages/hub/src/signin.ts`: the Hub refuses anything else,
/// so a malformed id never becomes a request.
fn attempt_id_valid(value: &str) -> bool {
    (8..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn bad_response(message: impl Into<String>) -> ShellError {
    ShellError::new("SIGNIN_BAD_RESPONSE", message)
}

/// The Hub's `error.code`, when the body carries one; never the body itself.
fn error_label(parsed: Option<&serde_json::Value>) -> &str {
    parsed
        .and_then(|value| value.get("error"))
        .and_then(|error| error.get("code"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown")
}

/// A `SigninAttempt` the card can render: an object naming its attempt. Anything
/// else would reach the webview as `undefined.attemptId` and throw mid-render.
fn readable_attempt(
    attempt: Option<&serde_json::Value>,
    what: &str,
) -> Result<serde_json::Value, ShellError> {
    attempt
        .filter(|attempt| {
            attempt
                .get("attemptId")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|id| !id.is_empty())
        })
        .cloned()
        .ok_or_else(|| bad_response(format!("{what} without a readable attempt")))
}

fn start_result(status: u16, body: &str) -> Result<SigninStartResult, ShellError> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    if (200..300).contains(&status) {
        let attempt = parsed.as_ref().and_then(|value| value.get("attempt"));
        return Ok(SigninStartResult {
            started: true,
            attempt: readable_attempt(attempt, "POST /signin answered 2xx")?,
        });
    }
    let error = parsed.as_ref().and_then(|value| value.get("error"));
    let label = error_label(parsed.as_ref());
    if status == 409 && label == "SIGNIN_BUSY" {
        // Not an error: the card adopts the active attempt instead of painting one.
        let attempt = error
            .and_then(|error| error.get("details"))
            .and_then(|details| details.get("attempt"));
        return Ok(SigninStartResult {
            started: false,
            attempt: readable_attempt(attempt, "POST /signin answered 409 SIGNIN_BUSY")?,
        });
    }
    Err(if status / 100 == 5 {
        ShellError::new(
            "SIGNIN_UNAVAILABLE",
            format!("POST /signin answered HTTP {status} ({label})"),
        )
    } else {
        ShellError::new(
            "BAD_REQUEST",
            format!("POST /signin answered HTTP {status} ({label})"),
        )
    })
}

fn cancel_result(status: u16, body: &str) -> Result<serde_json::Value, ShellError> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    if (200..300).contains(&status) {
        let attempt = parsed.as_ref().and_then(|value| value.get("attempt"));
        return readable_attempt(attempt, "POST /signin/cancel answered 2xx");
    }
    let label = error_label(parsed.as_ref());
    Err(if status == 400 {
        ShellError::new("BAD_REQUEST", format!("POST /signin/cancel answered HTTP 400 ({label})"))
    } else {
        // 409 SIGNIN_NOT_ACTIVE is the expected refusal; a shutdown has no
        // active attempt either, and the Hub's own code stays in the message.
        ShellError::new(
            "SIGNIN_NOT_ACTIVE",
            format!("POST /signin/cancel answered HTTP {status} ({label})"),
        )
    })
}

fn status_result(status: u16, body: &str) -> Result<serde_json::Value, ShellError> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    if !(200..300).contains(&status) {
        let label = error_label(parsed.as_ref());
        return Err(bad_response(format!("GET /signin answered HTTP {status} ({label})")));
    }
    let Some(parsed) = parsed else {
        return Err(bad_response("GET /signin answered 2xx without JSON"));
    };
    if parsed.get("available").and_then(serde_json::Value::as_bool).is_none() {
        return Err(bad_response("GET /signin answered without an available flag"));
    }
    match parsed.get("attempt") {
        Some(serde_json::Value::Null) => {}
        Some(attempt)
            if attempt
                .get("attemptId")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|id| !id.is_empty()) => {}
        _ => return Err(bad_response("GET /signin answered without a readable attempt")),
    }
    Ok(parsed)
}

/// An absent bearer is refused before any request is built, the way
/// `subscribe_hub_events` already refuses it.
fn required_token(token: Option<&str>) -> Result<&str, ShellError> {
    token.ok_or_else(|| {
        ShellError::new("HUB_TOKEN_UNCONFIGURED", "the Hub token is not configured")
    })
}

/// The Hub's sign-in start with the transport injected: the id is checked
/// first, then the bearer, so neither a malformed id nor an absent token
/// reaches the network.
async fn signin_start_via<F, Fut>(
    attempt_id: &str,
    token: Option<&str>,
    post: F,
) -> Result<SigninStartResult, ShellError>
where
    F: FnOnce(serde_json::Value, String) -> Fut,
    Fut: Future<Output = Result<(u16, String), ShellError>>,
{
    if !attempt_id_valid(attempt_id) {
        return Err(ShellError::new("BAD_REQUEST", "attempt id is malformed"));
    }
    let token = required_token(token)?.to_string();
    let body = serde_json::json!({ "attemptId": attempt_id });
    let (status, body) = post(body, token).await?;
    start_result(status, &body)
}

fn record_attempt(record: &SigninAttemptCell, attempt: &serde_json::Value) {
    if let Some(attempt_id) = attempt.get("attemptId").and_then(serde_json::Value::as_str) {
        record.record(attempt_id);
    }
}

/// The Hub answers before it asserts or spawns, so 5 s bounds every sign-in call.
#[tauri::command]
pub async fn signin_start(
    attempt_id: String,
    cell: State<'_, TokenCell>,
    record: State<'_, Arc<SigninAttemptCell>>,
) -> Result<SigninStartResult, ShellError> {
    let token = current_token(&cell);
    let result = signin_start_via(&attempt_id, token.as_deref(), |body, token| async move {
        hub::post(hub::ORIGIN, "/signin", &body, hub::SIGNIN_TIMEOUT, Some(&token)).await
    })
    .await?;
    // Started or adopted: either way this is the attempt a close must cancel.
    record_attempt(record.inner(), &result.attempt);
    Ok(result)
}

async fn cancel_attempt(
    attempt_id: &str,
    token: Option<&str>,
) -> Result<serde_json::Value, ShellError> {
    let token = required_token(token)?;
    let body = serde_json::json!({ "attemptId": attempt_id });
    let (status, body) =
        hub::post(hub::ORIGIN, "/signin/cancel", &body, hub::SIGNIN_TIMEOUT, Some(token)).await?;
    cancel_result(status, &body)
}

#[tauri::command]
pub async fn signin_cancel(
    attempt_id: String,
    cell: State<'_, TokenCell>,
) -> Result<serde_json::Value, ShellError> {
    let token = current_token(&cell);
    cancel_attempt(&attempt_id, token.as_deref()).await
}

#[tauri::command]
pub async fn signin_status(cell: State<'_, TokenCell>) -> Result<serde_json::Value, ShellError> {
    let token = current_token(&cell);
    let token = required_token(token.as_deref())?;
    let (status, body) = hub::get_signin(Some(token)).await?;
    status_result(status, &body)
}

/// Sends the recorded attempt's cancellation, bounded by `timeout`, and forgets
/// it either way: a refused, unreachable or stalled Hub still closes the window,
/// and dsh's own expiry plus the Hub's deadline are the backstop. An overlapping
/// hook waits on `flight` here, so a Cmd-Q cannot exit under a close's
/// cancellation or send a second one.
async fn cancel_within<F, Fut>(record: &SigninAttemptCell, timeout: Duration, cancel: F)
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Result<(), ShellError>>,
{
    let _flight = record.flight.lock().await;
    record.active.fetch_add(1, Ordering::SeqCst);
    let Some(attempt_id) = record.take() else {
        record.active.fetch_sub(1, Ordering::SeqCst);
        return;
    };
    let _ = tokio::time::timeout(timeout, cancel(attempt_id)).await;
    record.active.fetch_sub(1, Ordering::SeqCst);
}

/// The window-close and exit hooks' whole body.
pub async fn cancel_recorded(record: &SigninAttemptCell, token: Option<String>) {
    cancel_within(record, hub::SIGNIN_TIMEOUT, move |attempt_id| async move {
        cancel_attempt(&attempt_id, token.as_deref()).await.map(|_| ())
    })
    .await;
}

/// One socket per webview window, owned by the managed registry: a new call
/// replaces the window's prior task, the `Destroyed` listener installed at
/// setup or a generation-scoped `unsubscribe_hub_events` aborts it, and a failed
/// `channel.send` ends it. There is no reconnect (A-22). The returned id is the
/// subscription's generation, the only handle a later teardown may use.
#[tauri::command]
pub async fn subscribe_hub_events(
    window: WebviewWindow,
    epoch: u64,
    kind: String,
    factory_id: Option<String>,
    channel: Channel<HubEventFrame>,
    cell: State<'_, TokenCell>,
    registry: State<'_, Arc<SubscriptionRegistry>>,
) -> Result<u64, ShellError> {
    let url = match kind.as_str() {
        "summary" => hub::summary_url(),
        "stage" => hub::stage_url(factory_id.as_deref().ok_or_else(|| {
            ShellError::new("BAD_REQUEST", "a stage subscription requires a factory id")
        })?),
        other => {
            return Err(ShellError::new(
                "BAD_REQUEST",
                format!("unknown subscription kind: {other}"),
            ))
        }
    };
    // The bearer is added inside `hub::connect` and nowhere else.
    let token = current_token(&cell);
    let token = required_token(token.as_deref())?.to_string();
    let label = window.label().to_string();
    let registry = Arc::clone(registry.inner());

    // Prologue without an await: a command carrying a stale document epoch is
    // refused before anything is created or replaced, the `Pending` entry
    // exists, the task is spawned behind a start barrier and its handle is
    // attached before the barrier opens.
    let generation = registry.begin(&label, epoch)?;
    let (start, waiting) = tokio::sync::oneshot::channel::<()>();
    let task = {
        let registry = Arc::clone(&registry);
        let task_label = label.clone();
        tauri::async_runtime::spawn(async move {
            registry
                .drive(
                    &task_label,
                    generation,
                    waiting,
                    hub::connect(&url, &token),
                    |frame| {
                        // A closed window leaves nothing to send to; the task ends with it.
                        channel.send(frame).map_err(|error| error.to_string())
                    },
                )
                .await;
        })
    };
    // A refused attach (the entry was replaced or destroyed in between) drops
    // `start` with the task, so it ends without ever connecting.
    if registry.attach(&label, generation, task) {
        let _ = start.send(());
    }
    Ok(generation)
}

/// Generation-scoped teardown from the webview: only the caller's own
/// subscription is removed, so a delayed pagehide from an older page can never
/// retire the page that replaced it. `true` when the generation was current.
#[tauri::command]
pub async fn unsubscribe_hub_events(
    window: WebviewWindow,
    generation: u64,
    registry: State<'_, Arc<SubscriptionRegistry>>,
) -> Result<bool, ShellError> {
    Ok(registry.remove_if(&window.label().to_string(), generation))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Unique marker nothing else in the output contains.
    const SECRET: &str = "hub-token-6b1f0e2-secret";

    // A uniquely allocated temporary directory that removes itself on unwind,
    // so an assertion failure cannot leak state into later runs.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            // mkdtemp semantics: exclusive `create_dir` — a directory a killed
            // earlier run left under the same pid is never adopted; the
            // counter moves to the next free name instead.
            for attempt in 0..1000u32 {
                let dir = std::env::temp_dir().join(format!(
                    "mstar-desktop-{name}-{}-{attempt}",
                    std::process::id()
                ));
                match std::fs::create_dir(&dir) {
                    Ok(()) => return Self(dir),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => panic!("cannot create {}: {error}", dir.display()),
                }
            }
            panic!("no free mstar-desktop-{name} directory for pid {}", std::process::id());
        }

        fn token_path(&self) -> PathBuf {
            self.0.join("hub.token")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // A refresh that loses the token — no state dir, deleted file, or a read
    // error — must retire the bearer in the cell, or the next GET would still
    // send the old token. The cell read here observes exactly that behavior;
    // asserting the outgoing header instead would need a live server on the
    // fixed Hub origin.
    #[test]
    fn refresh_clears_a_stale_token_when_the_file_is_missing_or_unreadable() {
        let dir = TempDir::new("token-clear");
        let path = dir.token_path();
        std::fs::write(&path, SECRET).unwrap();
        let cell = TokenCell::default();
        assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);

        // Deleted token file.
        std::fs::remove_file(&path).unwrap();
        assert!(!read_token_at(Some(path.clone()), &cell).unwrap().configured);
        assert_eq!(current_token(&cell), None, "deletion clears the bearer");

        // Unset state directory.
        std::fs::write(&path, SECRET).unwrap();
        assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);
        assert!(!read_token_at(None, &cell).unwrap().configured);
        assert_eq!(current_token(&cell), None, "no state dir clears the bearer");

        // A read error: invalid UTF-8 fails `read_to_string` deterministically,
        // on every platform, for privileged runners too — unlike `chmod 000`,
        // which a root process can still read through. The bearer is seeded
        // again right before the error, so the assertion cannot pass on an
        // already-empty cell.
        std::fs::write(&path, SECRET).unwrap();
        assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);
        std::fs::write(&path, [0xFF, 0xFE]).unwrap();
        let error = read_token_at(Some(path.clone()), &cell).unwrap_err();
        assert_eq!(error.code, "TOKEN_UNREADABLE");
        assert_eq!(current_token(&cell), None, "read error clears the bearer");
    }

    #[test]
    fn token_value_never_reaches_a_serialized_result() {
        let dir = TempDir::new("token-ok");
        let path = dir.token_path();
        let cell = TokenCell::default();

        // Configured: the result is the flag alone; the value never leaves Rust.
        std::fs::write(&path, format!("{SECRET}\n")).unwrap();
        let state = read_token_at(Some(path.clone()), &cell).unwrap();
        assert!(state.configured);
        assert!(!serde_json::to_string(&state).unwrap().contains(SECRET));

        // An empty or whitespace-only file is an unconfigured shell, never an
        // empty bearer.
        std::fs::write(&path, "  \n\t").unwrap();
        let state = read_token_at(Some(path.clone()), &cell).unwrap();
        assert!(!state.configured);
        assert_eq!(current_token(&cell), None, "empty file clears the bearer");
        assert!(!serde_json::to_string(&state).unwrap().contains(SECRET));

        // File absent: still only the flag.
        std::fs::remove_file(&path).unwrap();
        let state = read_token_at(Some(path.clone()), &cell).unwrap();
        assert!(!state.configured);
        assert!(!serde_json::to_string(&state).unwrap().contains(SECRET));
    }

    #[test]
    fn unreadable_token_is_token_unreadable_without_naming_the_value() {
        let dir = TempDir::new("token-denied");
        let path = dir.token_path();
        let cell = TokenCell::default();

        // Seed a previous bearer first: the read error below must retire a
        // cached token, not merely pass on an already-empty cell.
        std::fs::write(&path, SECRET).unwrap();
        assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);
        assert_eq!(current_token(&cell), Some(SECRET.to_string()));

        // Invalid UTF-8 forces a deterministic read error on every platform.
        std::fs::write(&path, [0xFF, 0xFE]).unwrap();
        let error = read_token_at(Some(path.clone()), &cell).unwrap_err();

        assert_eq!(error.code, "TOKEN_UNREADABLE");
        assert_eq!(current_token(&cell), None, "read error clears the seeded bearer");
        // The message names the path (not secret), never the value.
        assert!(!error.message.contains(SECRET));
    }

    #[test]
    fn ping_judges_status_and_body_shape() {
        let ok = ping_result(200, r#"{"ok":true}"#, 3).unwrap();
        assert_eq!(ok.origin, hub::ORIGIN);
        assert_eq!(ok.latency_ms, 3);
        assert_eq!(
            ping_result(500, r#"{"ok":true}"#, 3).unwrap_err().code,
            "HUB_UNREACHABLE"
        );
        // A redirect is not a healthy answer: the client does not follow one,
        // and the 3xx itself is judged here (QC3-01/QC1-2).
        assert_eq!(
            ping_result(302, r#"{"ok":true}"#, 3).unwrap_err().code,
            "HUB_UNREACHABLE"
        );
        assert_eq!(
            ping_result(200, r#"{"ok":false}"#, 3).unwrap_err().code,
            "HUB_UNREACHABLE"
        );
    }

    #[test]
    fn probe_judges_status_and_probes_array_per_contract() {
        let report = serde_json::json!({ "ok": true, "probes": [] });
        assert!(probe_result(200, &report.to_string()).is_ok());
        assert_eq!(
            probe_result(200, r#"{"hello":1}"#).unwrap_err().code,
            "HUB_BAD_RESPONSE"
        );

        // A populated report passes through intact.
        let report = serde_json::json!({
            "ok": true,
            "probes": [
                { "id": "node", "status": "pass", "version": "24.22.3", "found": true, "required": "24" },
                { "id": "dsh", "status": "reported", "version": null, "found": false, "required": null }
            ]
        });
        assert_eq!(probe_result(200, &report.to_string()).unwrap(), report);

        // A row the renderer cannot read — null element, missing id, unknown
        // status, or a non-string, non-null `version`/`required` (the two
        // remaining table cells) — refuses the whole 200 as `HUB_BAD_RESPONSE`;
        // `ENV_UNAVAILABLE` stays reserved for non-2xx Hub answers below.
        for body in [
            r#"{"probes":[null]}"#,
            r#"{"probes":[{"status":"pass"}]}"#,
            r#"{"probes":[{"id":"node","status":"exploded"}]}"#,
            r#"{"probes":[{"id":"","status":"pass"}]}"#,
            r#"{"probes":[{"id":"node","status":"pass","version":{"semver":"24"}}]}"#,
            r#"{"probes":[{"id":"node","status":"pass","required":24}]}"#,
        ] {
            let error = probe_result(200, body).unwrap_err();
            assert_eq!(error.code, "HUB_BAD_RESPONSE", "{body}");
        }

        let error = probe_result(503, r#"{"error":{"code":"PROBE_BUSY"}}"#).unwrap_err();
        assert_eq!(error.code, "ENV_UNAVAILABLE");
        assert!(error.message.contains("PROBE_BUSY"));
        assert_eq!(probe_result(503, "not json").unwrap_err().code, "ENV_UNAVAILABLE");
    }

    /// `ATTEMPT_ID` in `packages/hub/src/signin.ts`: the same set of ids is
    /// accepted and refused on both sides of the boundary.
    #[test]
    fn signin_attempt_ids_follow_the_hub_pattern() {
        for good in ["abcdefgh", "a1b2c3d4-e5f6-7890-abcd-ef0123456789", "A_b-1234"] {
            assert!(attempt_id_valid(good), "{good}");
        }
        let longest = "a".repeat(64);
        assert!(attempt_id_valid(&longest), "64 characters is the inclusive bound");
        let too_long = "a".repeat(65);
        for bad in [
            "",
            "short",
            too_long.as_str(),
            "spaces in id",
            "slash/id",
            "dot.id",
            "plus+id",
            "attempt-1234\n",
        ] {
            assert!(!attempt_id_valid(bad), "{bad:?}");
        }
    }

    /// A malformed id and an absent token are both decided before the transport
    /// is built: the closure below marks any request as a failure.
    #[tokio::test]
    async fn signin_start_refuses_a_malformed_id_or_an_absent_token_without_a_request() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let called = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&called);
        let refused = signin_start_via("not an id", Some("token"), move |_body, _token| {
            flag.store(true, Ordering::SeqCst);
            async {
                Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-1234"}}"#)))
            }
        })
        .await
        .unwrap_err();
        assert_eq!(refused.code, "BAD_REQUEST");
        assert!(!called.load(Ordering::SeqCst), "no request for a malformed id");

        let flag = Arc::clone(&called);
        let refused = signin_start_via("attempt-1234", None, move |_body, _token| {
            flag.store(true, Ordering::SeqCst);
            async {
                Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-1234"}}"#)))
            }
        })
        .await
        .unwrap_err();
        assert_eq!(refused.code, "HUB_TOKEN_UNCONFIGURED");
        assert!(!called.load(Ordering::SeqCst), "no request without a bearer");
    }

    /// The bearer and the page's id are what the transport receives, and the
    /// 202 attempt is passed through unchanged.
    #[tokio::test]
    async fn signin_start_sends_the_minted_id_with_the_bearer() {
        let started = signin_start_via("attempt-1234", Some("test-token"), |body, token| {
            assert_eq!(body, serde_json::json!({ "attemptId": "attempt-1234" }));
            assert_eq!(token, "test-token");
            async {
                Ok((
                    202,
                    String::from(
                        r#"{"attempt":{"attemptId":"attempt-1234","status":"starting"}}"#,
                    ),
                ))
            }
        })
        .await
        .unwrap();
        assert!(started.started);
        assert_eq!(started.attempt["attemptId"], "attempt-1234");
        assert_eq!(started.attempt["status"], "starting");
    }

    #[test]
    fn signin_start_adopts_a_busy_hub_and_maps_refusals() {
        let busy = r#"{"error":{"code":"SIGNIN_BUSY","message":"another sign-in attempt is active","details":{"attempt":{"attemptId":"attempt-9999","status":"awaiting_browser"}}}}"#;
        let adopted = start_result(409, busy).unwrap();
        assert!(!adopted.started);
        assert_eq!(adopted.attempt["attemptId"], "attempt-9999");
        assert_eq!(adopted.attempt["status"], "awaiting_browser");

        // The Hub's own code reaches the message; the body never does.
        let unavailable = start_result(503, r#"{"error":{"code":"SHUTTING_DOWN"}}"#).unwrap_err();
        assert_eq!(unavailable.code, "SIGNIN_UNAVAILABLE");
        assert!(unavailable.message.contains("SHUTTING_DOWN"));

        for (status, body, code) in [
            (400, r#"{"error":{"code":"BAD_REQUEST"}}"#, "BAD_REQUEST"),
            (401, r#"{"error":{"code":"UNAUTHORIZED"}}"#, "BAD_REQUEST"),
            (409, r#"{"error":{"code":"SIGNIN_NOT_ACTIVE"}}"#, "BAD_REQUEST"),
            (503, r#"{"error":{"code":"SIGNIN_UNAVAILABLE"}}"#, "SIGNIN_UNAVAILABLE"),
            (500, "not json", "SIGNIN_UNAVAILABLE"),
        ] {
            assert_eq!(start_result(status, body).unwrap_err().code, code, "{body}");
        }

        // A success or a busy answer without a readable attempt cannot be adopted.
        assert_eq!(
            start_result(202, r#"{"attempt":null}"#).unwrap_err().code,
            "SIGNIN_BAD_RESPONSE"
        );
        assert_eq!(start_result(202, "not json").unwrap_err().code, "SIGNIN_BAD_RESPONSE");
        assert_eq!(
            start_result(409, r#"{"error":{"code":"SIGNIN_BUSY","details":{}}}"#)
                .unwrap_err()
                .code,
            "SIGNIN_BAD_RESPONSE"
        );
    }

    #[test]
    fn signin_cancel_answers_the_attempt_and_maps_refusals() {
        let attempt = cancel_result(
            202,
            r#"{"attempt":{"attemptId":"attempt-1234","status":"cancelling"}}"#,
        )
        .unwrap();
        assert_eq!(attempt["status"], "cancelling");

        assert_eq!(
            cancel_result(
                409,
                r#"{"error":{"code":"SIGNIN_NOT_ACTIVE","details":{"attemptId":"attempt-1234"}}}"#
            )
            .unwrap_err()
            .code,
            "SIGNIN_NOT_ACTIVE"
        );
        assert_eq!(
            cancel_result(400, r#"{"error":{"code":"BAD_REQUEST"}}"#).unwrap_err().code,
            "BAD_REQUEST"
        );
        // A shutdown has no active attempt to cancel: the refusal stays in the
        // contract's set, with the Hub's own code in the message.
        let shutting_down =
            cancel_result(503, r#"{"error":{"code":"SHUTTING_DOWN"}}"#).unwrap_err();
        assert_eq!(shutting_down.code, "SIGNIN_NOT_ACTIVE");
        assert!(shutting_down.message.contains("SHUTTING_DOWN"));
        // A 202 without a readable attempt is a bad response, never a success.
        assert_eq!(
            cancel_result(202, r#"{"attempt":null}"#).unwrap_err().code,
            "SIGNIN_BAD_RESPONSE"
        );
    }

    #[test]
    fn signin_status_passes_the_snapshot_and_refuses_unreadable_ones() {
        let snapshot = serde_json::json!({
            "available": true,
            "attempt": { "attemptId": "attempt-1234", "status": "succeeded" }
        });
        assert_eq!(status_result(200, &snapshot.to_string()).unwrap(), snapshot);

        let idle = r#"{"available":false,"reason":"RUNTIME_UNAVAILABLE","attempt":null}"#;
        assert_eq!(status_result(200, idle).unwrap()["available"], false);

        for body in [
            r#"{"available":true}"#,
            r#"{"attempt":null}"#,
            r#"{"available":"yes","attempt":null}"#,
            r#"{"available":true,"attempt":{"status":"failed"}}"#,
            r#"{"available":true,"attempt":{"attemptId":"","status":"failed"}}"#,
            "not json",
        ] {
            assert_eq!(status_result(200, body).unwrap_err().code, "SIGNIN_BAD_RESPONSE", "{body}");
        }
        assert_eq!(
            status_result(503, r#"{"error":{"code":"SHUTTING_DOWN"}}"#).unwrap_err().code,
            "SIGNIN_BAD_RESPONSE"
        );
    }

    /// The close and exit hooks cancel exactly the attempt `signin_start`
    /// recorded — the started one or the adopted one.
    #[test]
    fn the_close_hook_records_the_started_or_adopted_attempt() {
        let record = SigninAttemptCell::default();
        record_attempt(&record, &serde_json::json!({ "attemptId": "started-1234" }));
        assert_eq!(record.take(), Some("started-1234".to_string()));
        record_attempt(&record, &serde_json::json!({ "attemptId": "adopted-5678" }));
        assert_eq!(record.take(), Some("adopted-5678".to_string()));
        assert!(!record.has());
    }

    /// Closing cancels the recorded attempt once, forgets it, and leaves nothing
    /// for the next close — the sequence the window and exit hooks rely on.
    #[tokio::test]
    async fn closing_cancels_the_recorded_attempt_once_and_forgets_it() {
        let record = SigninAttemptCell::default();
        record.record("attempt-1234");

        let mut sent = Vec::new();
        cancel_within(&record, Duration::from_secs(1), |attempt_id| {
            sent.push(attempt_id);
            async { Ok(()) }
        })
        .await;
        assert_eq!(sent, vec!["attempt-1234".to_string()]);
        assert!(!record.has(), "the record is cleared before the close");

        cancel_within(&record, Duration::from_secs(1), |attempt_id| {
            sent.push(attempt_id);
            async { Ok(()) }
        })
        .await;
        assert_eq!(sent, vec!["attempt-1234".to_string()], "one cancel per recorded attempt");
    }

    /// A refused, unreachable or stalled cancel still forgets the record: the
    /// window closes either way, and dsh's own expiry is the backstop.
    #[tokio::test]
    async fn an_unreachable_or_stalled_cancel_still_closes() {
        let record = SigninAttemptCell::default();
        record.record("attempt-1234");
        cancel_within(&record, Duration::from_secs(1), |_attempt_id| async {
            Err(ShellError::new("HUB_UNREACHABLE", "Hub unreachable: connection refused"))
        })
        .await;
        assert!(!record.has(), "an unreachable Hub still clears the record");

        record.record("attempt-5678");
        let started = Instant::now();
        cancel_within(&record, Duration::from_millis(50), |_attempt_id| async {
            std::future::pending::<Result<(), ShellError>>().await
        })
        .await;
        assert!(started.elapsed() < Duration::from_secs(1), "the wait is bounded");
        assert!(!record.has(), "an expired wait still clears the record");
    }

    /// A Cmd-Q while the close hook is cancelling must not exit under the
    /// flight: the exit waits for it, sends no second cancellation, and runs
    /// only after the record is cleared.
    #[tokio::test]
    async fn an_exit_during_a_close_cancellation_waits_for_it() {
        let cell = Arc::new(SigninAttemptCell::default());
        cell.record("attempt-1234");
        let log: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));

        let (started_tx, started) = tokio::sync::oneshot::channel::<()>();
        let (release, parked) = tokio::sync::oneshot::channel::<()>();
        let close = {
            let cell = Arc::clone(&cell);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                cancel_within(&cell, Duration::from_secs(1), |_attempt_id| async move {
                    log.lock().unwrap_or_else(PoisonError::into_inner).push("close-cancel");
                    let _ = started_tx.send(());
                    let _ = parked.await;
                    log.lock().unwrap_or_else(PoisonError::into_inner).push("close-cancel-end");
                    Ok(())
                })
                .await;
            })
        };
        started.await.expect("the close flight reaches its transport");
        assert!(
            cell.busy(),
            "an in-flight cancellation still prevents the exit from passing through"
        );

        let exit = {
            let cell = Arc::clone(&cell);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                let transport_log = Arc::clone(&log);
                cancel_within(&cell, Duration::from_secs(1), move |_attempt_id| async move {
                    transport_log
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .push("exit-cancel");
                    Ok(())
                })
                .await;
                log.lock().unwrap_or_else(PoisonError::into_inner).push("exit");
            })
        };
        tokio::task::yield_now().await;
        assert!(!exit.is_finished(), "the exit waits for the close cancellation");

        release.send(()).expect("the close flight is still parked");
        close.await.unwrap();
        exit.await.unwrap();
        assert_eq!(
            *log.lock().unwrap_or_else(PoisonError::into_inner),
            vec!["close-cancel", "close-cancel-end", "exit"],
            "one cancellation, and the exit only after it finished"
        );
        assert!(!cell.has(), "the record is cleared before the exit runs");
    }
}
