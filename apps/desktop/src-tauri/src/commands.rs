use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};
use std::time::Instant;

use serde::Serialize;
use tauri::State;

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
            store_token(cell, value.trim().to_string());
            Ok(TokenState { configured: true })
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
    if parsed
        .as_ref()
        .and_then(|value| value.get("probes"))
        .is_some_and(serde_json::Value::is_array)
    {
        return Ok(parsed.expect("just checked"));
    }
    Err(ShellError::new(
        "HUB_BAD_RESPONSE",
        "GET /env returned 200 without a probes array",
    ))
}

#[tauri::command]
pub async fn probe_env(cell: State<'_, TokenCell>) -> Result<serde_json::Value, ShellError> {
    let token = current_token(&cell);
    let (status, body) = hub::get_env(token.as_deref()).await?;
    probe_result(status, &body)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Unique marker nothing else in the output contains.
    const SECRET: &str = "hub-token-6b1f0e2-secret";

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mstar-desktop-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    // A refresh that loses the token — no state dir, deleted file, or a read
    // error — must retire the bearer in the cell, or the next GET would still
    // send the old token. The cell read here observes exactly that behavior;
    // asserting the outgoing header instead would need a live server on the
    // fixed Hub origin.
    #[test]
    fn refresh_clears_a_stale_token_when_the_file_is_missing_or_unreadable() {
        let dir = temp_dir("token-clear");
        let path = dir.join("hub.token");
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

        // Read error.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::write(&path, SECRET).unwrap();
            assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();
            let error = read_token_at(Some(path.clone()), &cell).unwrap_err();
            assert_eq!(error.code, "TOKEN_UNREADABLE");
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert_eq!(current_token(&cell), None, "read error clears the bearer");
        }

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn token_value_never_reaches_a_serialized_result() {
        let dir = temp_dir("token-ok");
        let path = dir.join("hub.token");
        std::fs::write(&path, format!("{SECRET}\n")).unwrap();
        let cell = TokenCell::default();

        // Configured: the result is the flag alone; the value never leaves Rust.
        let state = read_token_at(Some(path.clone()), &cell).unwrap();
        assert!(state.configured);
        assert!(!serde_json::to_string(&state).unwrap().contains(SECRET));

        // File absent: still only the flag.
        std::fs::remove_file(&path).unwrap();
        let state = read_token_at(Some(path.clone()), &cell).unwrap();
        assert!(!state.configured);
        assert!(!serde_json::to_string(&state).unwrap().contains(SECRET));

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn unreadable_token_is_token_unreadable_without_naming_the_value() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("token-denied");
        let path = dir.join("hub.token");
        std::fs::write(&path, SECRET).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o000)).unwrap();

        let error = read_token_at(Some(path.clone()), &TokenCell::default()).unwrap_err();

        // Restore before cleanup: the directory is otherwise unremovable.
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();

        assert_eq!(error.code, "TOKEN_UNREADABLE");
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

        let error = probe_result(503, r#"{"error":{"code":"PROBE_BUSY"}}"#).unwrap_err();
        assert_eq!(error.code, "ENV_UNAVAILABLE");
        assert!(error.message.contains("PROBE_BUSY"));
        assert_eq!(probe_result(503, "not json").unwrap_err().code, "ENV_UNAVAILABLE");
    }
}
