use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};
use std::time::Instant;

use futures_util::{Stream, StreamExt};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::State;
use tokio_tungstenite::tungstenite::{Message, Result as WsResult};

use crate::error::ShellError;
use crate::hub;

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

fn current_token(cell: &TokenCell) -> Option<String> {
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

/// One Hub event as the webview sees it: the wire envelope itself. `seq` is the
/// Hub's monotonic counter; `0` marks the synthetic `hub.disconnected` frame.
#[derive(Debug, Deserialize, Serialize)]
pub struct HubEventFrame {
    pub seq: u64,
    pub event: serde_json::Value,
}

fn disconnected(code: Option<u16>) -> HubEventFrame {
    HubEventFrame {
        seq: 0,
        event: serde_json::json!({ "type": "hub.disconnected", "code": code }),
    }
}

/// Relays one Hub frame per text message into `emit`, then one synthetic
/// `hub.disconnected` frame when the socket closes, fails or ends.
async fn forward<S, F>(mut stream: S, mut emit: F)
where
    S: Stream<Item = WsResult<Message>> + Unpin,
    F: FnMut(HubEventFrame),
{
    while let Some(message) = stream.next().await {
        match message {
            Ok(message) if message.is_text() => {
                // Text outside the envelope carries no event to forward.
                if let Ok(text) = message.to_text() {
                    if let Ok(frame) = serde_json::from_str::<HubEventFrame>(text) {
                        emit(frame);
                    }
                }
            }
            Ok(Message::Close(frame)) => {
                emit(disconnected(frame.map(|frame| u16::from(frame.code))));
                return;
            }
            Ok(_) => {}
            Err(_) => {
                emit(disconnected(None));
                return;
            }
        }
    }
    emit(disconnected(None));
}

/// One socket per call, owned by the spawned task; a closed window ends it with
/// the socket and there is no reconnect (A-22).
#[tauri::command]
pub async fn subscribe_hub_events(
    kind: String,
    factory_id: Option<String>,
    channel: Channel<HubEventFrame>,
    cell: State<'_, TokenCell>,
) -> Result<(), ShellError> {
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
    let token = current_token(&cell).ok_or_else(|| {
        ShellError::new("HUB_TOKEN_UNCONFIGURED", "the Hub token is not configured")
    })?;
    let socket = hub::connect(&url, &token).await?;
    tauri::async_runtime::spawn(async move {
        forward(socket, |frame| {
            // A closed window leaves nothing to send to; the task ends with it.
            let _ = channel.send(frame);
        })
        .await;
    });
    Ok(())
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

    #[tokio::test]
    async fn forwarding_relays_the_envelope_and_reports_a_close_or_an_end() {
        // A frame in the Hub's envelope arrives as itself, same seq; the stream
        // ending right after adds the disconnected frame.
        let mut frames = Vec::new();
        let stream = futures_util::stream::iter(vec![Ok(Message::text(
            r#"{"seq":7,"event":{"type":"factory.created","factory":{"id":"f1"}}}"#,
        ))]);
        forward(stream, |frame| frames.push(frame)).await;
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].seq, 7);
        assert_eq!(frames[0].event["type"], "factory.created");
        assert_eq!(frames[1].event["type"], "hub.disconnected");

        // A server close ends the relay with the synthetic frame, code null here.
        let mut frames = Vec::new();
        let stream = futures_util::stream::iter(vec![
            Ok(Message::text(r#"{"seq":8,"event":{"type":"cell.created"}}"#)),
            Ok(Message::Close(None)),
        ]);
        forward(stream, |frame| frames.push(frame)).await;
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1].seq, 0);
        assert_eq!(frames[1].event["type"], "hub.disconnected");
        assert_eq!(frames[1].event["code"], serde_json::Value::Null);

        // A close frame's code is carried through to the webview.
        use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
        use tokio_tungstenite::tungstenite::protocol::frame::CloseFrame;
        let mut frames = Vec::new();
        let stream = futures_util::stream::iter(vec![Ok(Message::Close(Some(CloseFrame {
            code: CloseCode::Away,
            reason: "".into(),
        })))]);
        forward(stream, |frame| frames.push(frame)).await;
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event["code"], 1001);

        // A stream that ends without a close frame still reports the drop.
        let mut frames = Vec::new();
        let stream = futures_util::stream::empty::<WsResult<Message>>();
        forward(stream, |frame| frames.push(frame)).await;
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event["type"], "hub.disconnected");
    }
}
