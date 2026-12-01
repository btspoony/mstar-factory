use std::path::PathBuf;
use std::time::Duration;

use crate::error::ShellError;

/// A-21 fixes the port; `packages/hub/src/cli.ts` (DEFAULT_PORT) carries the same number.
pub const ORIGIN: &str = "http://127.0.0.1:4270";

const PING_TIMEOUT: Duration = Duration::from_secs(2);
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);

/// Where the Hub's token file lives. `None` unless the state directory is an
/// absolute path — an empty or relative value reads as not configured instead
/// of resolving against the GUI process's cwd, which is no contract (A-28).
pub fn token_path() -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("MSTAR_HUB_STATE_DIR")?);
    dir.is_absolute().then(|| dir.join("hub.token"))
}

/// One GET against a fixed loopback origin, answering with the status and the raw
/// body. Each call builds its own client with its own timeout — two calls per refresh
/// do not justify a shared one. The client follows no redirects and uses no proxy:
/// the bearer must not leave the loopback origin, and a 3xx is judged on the
/// original route. Transport-level failures (connect refused, timeout, unreadable
/// body) map to `HUB_UNREACHABLE`; status and body shape are judged by the caller.
async fn get(
    origin: &str,
    path: &str,
    timeout: Duration,
    token: Option<&str>,
) -> Result<(u16, String), ShellError> {
    let unreachable = |error: String| {
        ShellError::new("HUB_UNREACHABLE", format!("Hub unreachable: {error}"))
    };
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .build()
        .map_err(|error| unreachable(error.to_string()))?;
    let mut request = client.get(format!("{origin}{path}"));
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
    get(ORIGIN, "/health", PING_TIMEOUT, token).await
}

/// The route plan 05 adds; `Ok` carries the `ProbeReport` verbatim.
pub async fn get_env(token: Option<&str>) -> Result<(u16, String), ShellError> {
    get(ORIGIN, "/env", PROBE_TIMEOUT, token).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread::JoinHandle;

    /// Answers one request with a canned response and hands back the raw
    /// request bytes, so a test can assert where the client actually went.
    fn serve_once(response: &'static str) -> (String, JoinHandle<Vec<u8>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = Vec::new();
            let mut buffer = [0u8; 1024];
            loop {
                let read = stream.read(&mut buffer).unwrap();
                request.extend_from_slice(&buffer[..read]);
                if read == 0 || request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            stream.write_all(response.as_bytes()).unwrap();
            request
        });
        (url, handle)
    }

    /// Env vars are process-global and reqwest clients read them at build time,
    /// so the proxy and redirect scenarios share one test: no parallel test
    /// sees the proxy setting. Inherited `NO_PROXY`/`no_proxy` exclusions are
    /// cleared — a runner's loopback exclusion would otherwise send the request
    /// direct even without `.no_proxy()`, a green that proves nothing — and the
    /// drop restores every touched variable, assertion panics included.
    struct ProxyEnv {
        saved: Vec<(String, Option<String>)>,
    }

    impl ProxyEnv {
        fn with_dead_proxy() -> Self {
            let saved = ["HTTP_PROXY", "NO_PROXY", "no_proxy"]
                .iter()
                .map(|var| {
                    let value = std::env::var(var).ok();
                    std::env::remove_var(var);
                    (var.to_string(), value)
                })
                .collect();
            std::env::set_var("HTTP_PROXY", "http://127.0.0.1:1");
            Self { saved }
        }
    }

    impl Drop for ProxyEnv {
        fn drop(&mut self) {
            for (var, value) in &self.saved {
                match value {
                    Some(value) => std::env::set_var(var, value),
                    None => std::env::remove_var(var),
                }
            }
        }
    }

    #[tokio::test]
    async fn loopback_gets_ignore_proxies_and_judge_redirects_on_the_original_route() {
        let _proxy_env = ProxyEnv::with_dead_proxy();

        // No proxy may carry the loopback GET: port 1 has no proxy listening,
        // so the request only succeeds when it goes out directly, bearer attached.
        let (url, handle) = serve_once("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        let (status, body) = get(&url, "/health", PING_TIMEOUT, Some("dummy")).await.unwrap();
        let request = String::from_utf8_lossy(&handle.join().unwrap()).to_string();
        assert_eq!(status, 200, "the GET went out directly, not through the dead proxy");
        assert_eq!(body, "ok");
        assert!(request.contains("GET /health"));
        // hyper lowercases header names on the wire.
        assert!(
            request.to_ascii_lowercase().contains("authorization: bearer dummy"),
            "bearer stays on the loopback hop"
        );

        // A redirect is not followed: `ping_result`/`probe_result` judge the
        // original 3xx, never a destination's reply.
        let (url, handle) =
            serve_once("HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/next\r\nContent-Length: 0\r\n\r\n");
        let (status, body) = get(&url, "/health", PING_TIMEOUT, None).await.unwrap();
        let request = String::from_utf8_lossy(&handle.join().unwrap()).to_string();
        assert_eq!(status, 302, "the original status is reported, not the destination's");
        assert_eq!(body, "");
        assert!(request.contains("GET /health"));
    }

    /// An empty or relative `MSTAR_HUB_STATE_DIR` must not resolve against the
    /// GUI process's cwd (no contract, A-28): only an absolute dir is a path.
    #[test]
    fn token_path_reads_only_absolute_state_dirs() {
        let saved = std::env::var_os("MSTAR_HUB_STATE_DIR");
        std::env::remove_var("MSTAR_HUB_STATE_DIR");
        assert_eq!(token_path(), None);

        std::env::set_var("MSTAR_HUB_STATE_DIR", "");
        assert_eq!(token_path(), None);

        std::env::set_var("MSTAR_HUB_STATE_DIR", "relative/dir");
        assert_eq!(token_path(), None);

        std::env::set_var("MSTAR_HUB_STATE_DIR", "/tmp/mstar-hub-state");
        assert_eq!(
            token_path(),
            Some(PathBuf::from("/tmp/mstar-hub-state/hub.token"))
        );

        match saved {
            Some(value) => std::env::set_var("MSTAR_HUB_STATE_DIR", value),
            None => std::env::remove_var("MSTAR_HUB_STATE_DIR"),
        }
    }
}
