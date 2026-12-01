use std::path::PathBuf;
use std::time::Duration;

use crate::error::ShellError;

/// A-21 fixes the port; `packages/hub/src/cli.ts` (DEFAULT_PORT) carries the same number.
pub const ORIGIN: &str = "http://127.0.0.1:4270";

const PING_TIMEOUT: Duration = Duration::from_secs(2);
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// Where the Hub's token file lives. `None` when the state directory is unset —
/// the shell never guesses `~/.mstar` and never uses its cwd (a GUI process has
/// no shell cwd contract, A-28).
pub fn token_path() -> Option<PathBuf> {
    std::env::var_os("MSTAR_HUB_STATE_DIR").map(|dir| PathBuf::from(dir).join("hub.token"))
}

/// One GET against the Hub, answering with the status and the raw body. Each call
/// builds its own client with its own timeout — two calls per refresh do not justify
/// a shared one. Transport-level failures (connect refused, timeout, unreadable
/// body) map to `HUB_UNREACHABLE`; status and body shape are judged by the caller.
async fn get(path: &str, timeout: Duration, token: Option<&str>) -> Result<(u16, String), ShellError> {
    let unreachable = |error: String| {
        ShellError::new("HUB_UNREACHABLE", format!("Hub unreachable: {error}"))
    };
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|error| unreachable(error.to_string()))?;
    let mut request = client.get(format!("{ORIGIN}{path}"));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let response = request
        .send()
        .await
        .map_err(|error| unreachable(error.to_string()))?;
    let status = response.status().as_u16();
    let body = response
        .text()
        .await
        .map_err(|error| unreachable(error.to_string()))?;
    Ok((status, body))
}

/// The existing Hub route, answered without a token this iteration.
pub async fn get_health(token: Option<&str>) -> Result<(u16, String), ShellError> {
    get("/health", PING_TIMEOUT, token).await
}

/// The route plan 05 adds; `Ok` carries the `ProbeReport` verbatim.
pub async fn get_env(token: Option<&str>) -> Result<(u16, String), ShellError> {
    get("/env", PROBE_TIMEOUT, token).await
}
