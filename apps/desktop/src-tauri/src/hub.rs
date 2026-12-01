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
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::sync::{Arc, Mutex, PoisonError};
    use std::thread::JoinHandle;

    type RequestSlot = Arc<Mutex<Option<Vec<u8>>>>;

    /// One owned loopback fixture: binds port 0, answers the first request with
    /// the canned response, and records its raw bytes — before answering, so a
    /// completed client call always finds them. `Drop` wakes the worker even
    /// when no request arrived (a connect-then-drop delivers EOF) and joins it
    /// on every path, assertion panics included.
    struct Served {
        url: String,
        addr: SocketAddr,
        request: RequestSlot,
        worker: Option<JoinHandle<()>>,
    }

    impl Served {
        /// The raw bytes of the one request that reached this fixture.
        fn request(&self) -> Vec<u8> {
            self.request
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone()
                .expect("no request reached this fixture")
        }
    }

    impl Drop for Served {
        fn drop(&mut self) {
            if let Ok(wake) = TcpStream::connect(self.addr) {
                drop(wake); // the FIN the worker reads as "shut down"
            }
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    fn serve_once(response: &'static str) -> Served {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let request: RequestSlot = Arc::new(Mutex::new(None));
        let slot = Arc::clone(&request);
        let worker = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            // Bounded so a half-open client cannot park the thread the Drop join waits on.
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut received = Vec::new();
            let mut buffer = [0u8; 1024];
            loop {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        received.extend_from_slice(&buffer[..read]);
                        if received.windows(4).any(|window| window == b"\r\n\r\n") {
                            break;
                        }
                    }
                }
            }
            if received.is_empty() {
                return; // the guard's wake-up, not a client request
            }
            *slot.lock().unwrap_or_else(PoisonError::into_inner) = Some(received);
            let _ = stream.write_all(response.as_bytes());
        });
        Served {
            url: format!("http://{addr}"),
            addr,
            request,
            worker: Some(worker),
        }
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
        /// Points `HTTP_PROXY` at an owned fixture answering a distinct 599,
        /// so a bypass regression fails loudly without assuming any host port
        /// is dead — the old `127.0.0.1:1` proxy depended on exactly that.
        fn pointing_at(proxy_url: &str) -> Self {
            let saved = ["HTTP_PROXY", "NO_PROXY", "no_proxy"]
                .iter()
                .map(|var| {
                    let value = std::env::var(var).ok();
                    std::env::remove_var(var);
                    (var.to_string(), value)
                })
                .collect();
            std::env::set_var("HTTP_PROXY", proxy_url);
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
        // Owned proxy fixture answering a distinct 599: if loopback bypass
        // regresses, the GET lands here and that status fails the assertion.
        let proxy = serve_once("HTTP/1.1 599 Via Proxy\r\nContent-Length: 0\r\n\r\n");
        let _proxy_env = ProxyEnv::pointing_at(&proxy.url);

        // No proxy may carry the loopback GET: only a direct request reaches
        // the origin fixture, bearer attached.
        let origin = serve_once("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        let (status, body) =
            get(&origin.url, "/health", PING_TIMEOUT, Some("dummy")).await.unwrap();
        assert_eq!(status, 200, "the GET went out directly, not through the owned proxy");
        assert_eq!(body, "ok");
        let request = String::from_utf8_lossy(&origin.request()).to_string();
        assert!(request.contains("GET /health"));
        // hyper lowercases header names on the wire.
        assert!(
            request.to_ascii_lowercase().contains("authorization: bearer dummy"),
            "bearer stays on the loopback hop"
        );

        // A redirect is not followed: `ping_result`/`probe_result` judge the
        // original 3xx, never a destination's reply.
        let redirect = serve_once(
            "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/next\r\nContent-Length: 0\r\n\r\n",
        );
        let (status, body) =
            get(&redirect.url, "/health", PING_TIMEOUT, None).await.unwrap();
        assert_eq!(status, 302, "the original status is reported, not the destination's");
        assert_eq!(body, "");
        assert!(String::from_utf8_lossy(&redirect.request()).contains("GET /health"));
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

        // `temp_dir()` is absolute on Unix and Windows; a Unix literal is not (a
        // rooted drive-less path is relative there), which would pin this test.
        let state = std::env::temp_dir().join("mstar-hub-state");
        std::env::set_var("MSTAR_HUB_STATE_DIR", &state);
        assert_eq!(token_path(), Some(state.join("hub.token")));

        match saved {
            Some(value) => std::env::set_var("MSTAR_HUB_STATE_DIR", value),
            None => std::env::remove_var("MSTAR_HUB_STATE_DIR"),
        }
    }
}
