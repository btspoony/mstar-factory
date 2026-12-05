use std::future::Future;
use std::path::PathBuf;
use std::time::Duration;

use futures_util::{Stream, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::{Request, Response};
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message, Result as WsResult};
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

use crate::error::ShellError;

/// A-21 fixes the port; `packages/hub/src/cli.ts` (DEFAULT_PORT) carries the same number.
pub const ORIGIN: &str = "http://127.0.0.1:4270";

/// The same fixed port, for the two `ws.ts` endpoints.
const WS_ORIGIN: &str = "ws://127.0.0.1:4270";

const PING_TIMEOUT: Duration = Duration::from_secs(2);
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
/// The sign-in routes answer before the Hub asserts or spawns, so 5 s bounds
/// every one of them.
pub const SIGNIN_TIMEOUT: Duration = Duration::from_secs(5);
/// Bound like the sign-in reads: one SQLite projection behind a loopback GET.
const TIMELINE_TIMEOUT: Duration = Duration::from_secs(5);

/// Admission is one SQLite write and a launch, so 10 s bounds it; the turn itself
/// never holds this request.
const MESSAGE_TIMEOUT: Duration = Duration::from_secs(10);
/// The conversation read is the timeline read's neighbour: one SQLite projection.
const CONVERSATION_TIMEOUT: Duration = Duration::from_secs(5);

/// An unanswered WebSocket upgrade is dropped after this: a stalled handshake must
/// surface as `hub.disconnected` instead of leaving the page pending forever.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// The authenticated socket `connect` hands back; the command owns it for one
/// subscription and never parts with the stream type.
pub type HubSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Where the Hub's token file lives. `None` unless the state directory is an
/// absolute path — an empty or relative value reads as not configured instead
/// of resolving against the GUI process's cwd, which is no contract (A-28).
pub fn token_path() -> Option<PathBuf> {
    let dir = PathBuf::from(std::env::var_os("MSTAR_HUB_STATE_DIR")?);
    dir.is_absolute().then(|| dir.join("hub.token"))
}

/// One path segment: anything outside the unreserved set is percent-encoded, so
/// a factory id can never introduce a second segment.
fn encode_segment(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                encoded.push(byte as char);
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// `ws.ts` `^/ws/hub/summary$`.
pub fn summary_url() -> String {
    format!("{WS_ORIGIN}/ws/hub/summary")
}

/// `ws.ts` `^/ws/factories/<one segment>/stage$`.
pub fn stage_url(factory_id: &str) -> String {
    format!("{WS_ORIGIN}/ws/factories/{}/stage", encode_segment(factory_id))
}

/// The upgrade request: the bearer is the only place the token leaves
/// `TokenCell`, and it never appears in an error message.
fn upgrade_request(url: &str, token: &str) -> Result<Request, ShellError> {
    let unreachable =
        |error: String| ShellError::new("HUB_UNREACHABLE", format!("Hub unreachable: {error}"));
    let mut request = url
        .into_client_request()
        .map_err(|error| unreachable(error.to_string()))?;
    let bearer = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| unreachable("the bearer is not a header value".to_string()))?;
    request.headers_mut().insert("authorization", bearer);
    Ok(request)
}

/// `connect` with the transport injected, so a test can hold a connect open and
/// resolve it — or drop it — by hand. The request is built here either way, so
/// the bearer never leaves this module.
pub async fn connect_with<C, F>(
    connector: C,
    url: &str,
    token: &str,
) -> Result<HubSocket, ShellError>
where
    C: FnOnce(Request) -> F,
    F: Future<Output = Result<(HubSocket, Response), WsError>>,
{
    let request = upgrade_request(url, token)?;
    match connector(request).await {
        Ok((socket, _)) => Ok(socket),
        // A refused upgrade is an HTTP answer — 401, 403 or 404 by `ws.ts`.
        Err(WsError::Http(response)) => Err(ShellError::new(
            "HUB_WS_REFUSED",
            format!("WebSocket upgrade answered HTTP {}", response.status().as_u16()),
        )),
        Err(error) => Err(ShellError::new(
            "HUB_UNREACHABLE",
            format!("Hub unreachable: {error}"),
        )),
    }
}

/// `connect` bounded by `timeout`: an upgrade that never answers is dropped and
/// reported as unreachable. There is no retry: a user refresh may subscribe again.
pub async fn connect_within(
    timeout: Duration,
    url: &str,
    token: &str,
) -> Result<HubSocket, ShellError> {
    match tokio::time::timeout(
        timeout,
        connect_with(|request| connect_async(request), url, token),
    )
    .await
    {
        Ok(result) => result,
        Err(_) => Err(ShellError::new(
            "HUB_UNREACHABLE",
            format!("Hub unreachable: WebSocket handshake did not complete within {timeout:?}"),
        )),
    }
}

/// Opens one authenticated socket.
pub async fn connect(url: &str, token: &str) -> Result<HubSocket, ShellError> {
    connect_within(CONNECT_TIMEOUT, url, token).await
}

/// One Hub event as the webview sees it: the wire envelope itself. `seq` is the
/// Hub's monotonic counter; `0` marks the synthetic `hub.disconnected` frame.
#[derive(Debug, Deserialize, Serialize)]
pub struct HubEventFrame {
    pub seq: u64,
    pub event: serde_json::Value,
}

pub fn disconnected(code: Option<u16>) -> HubEventFrame {
    HubEventFrame {
        seq: 0,
        event: serde_json::json!({ "type": "hub.disconnected", "code": code }),
    }
}

/// Relays one Hub frame per text message into `sink`, then one synthetic
/// `hub.disconnected` frame when the socket closes, fails or ends. A sink that
/// rejects (its consumer is gone) ends the relay with no further frame; the
/// caller drops the socket with it, which closes the connection.
pub async fn run_subscription<S, F>(mut stream: S, mut sink: F)
where
    S: Stream<Item = WsResult<Message>> + Unpin,
    F: FnMut(HubEventFrame) -> Result<(), String>,
{
    while let Some(message) = stream.next().await {
        match message {
            Ok(message) if message.is_text() => {
                // Text outside the envelope carries no event to forward.
                if let Ok(text) = message.to_text() {
                    if let Ok(frame) = serde_json::from_str::<HubEventFrame>(text) {
                        if sink(frame).is_err() {
                            return;
                        }
                    }
                }
            }
            Ok(Message::Close(frame)) => {
                let _ = sink(disconnected(frame.map(|frame| u16::from(frame.code))));
                return;
            }
            Ok(_) => {}
            Err(_) => {
                let _ = sink(disconnected(None));
                return;
            }
        }
    }
    let _ = sink(disconnected(None));
}

/// One request against a fixed loopback origin, answering with the status and the
/// raw body. Each call builds its own client with its own timeout — a few calls
/// per user action do not justify a shared one. The client follows no redirects
/// and uses no proxy: the bearer must not leave the loopback origin, and a 3xx is
/// judged on the original route. Transport-level failures (connect refused,
/// timeout, unreadable body) map to `HUB_UNREACHABLE`; status and body shape are
/// judged by the caller.
async fn send(
    method: reqwest::Method,
    origin: &str,
    path: &str,
    body: Option<&serde_json::Value>,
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
    let mut request = client.request(method, format!("{origin}{path}"));
    if let Some(body) = body {
        request = request.json(body);
    }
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

async fn get(
    origin: &str,
    path: &str,
    timeout: Duration,
    token: Option<&str>,
) -> Result<(u16, String), ShellError> {
    send(reqwest::Method::GET, origin, path, None, timeout, token).await
}

/// The sign-in routes' POST, under the same redirect, proxy and bearer policy.
/// The body is JSON, so `reqwest` stamps its content type and length.
pub async fn post(
    origin: &str,
    path: &str,
    body: &serde_json::Value,
    timeout: Duration,
    token: Option<&str>,
) -> Result<(u16, String), ShellError> {
    send(reqwest::Method::POST, origin, path, Some(body), timeout, token).await
}

/// The existing Hub route, answered without a token this iteration.
pub async fn get_health(token: Option<&str>) -> Result<(u16, String), ShellError> {
    get(ORIGIN, "/health", PING_TIMEOUT, token).await
}

/// The route plan 05 adds; `Ok` carries the `ProbeReport` verbatim.
pub async fn get_env(token: Option<&str>) -> Result<(u16, String), ShellError> {
    get(ORIGIN, "/env", PROBE_TIMEOUT, token).await
}

/// The card's restore read; a page reload must not reopen the browser.
pub async fn get_signin(token: Option<&str>) -> Result<(u16, String), ShellError> {
    get(ORIGIN, "/signin", SIGNIN_TIMEOUT, token).await
}

/// `server.ts` `GET /foreman/timeline`: the console's one-factory read projection.
pub async fn get_foreman_timeline(token: Option<&str>) -> Result<(u16, String), ShellError> {
    get_foreman_timeline_from(ORIGIN, token).await
}

/// The request the wrapper sends, against a caller-named origin so a loopback
/// fixture can record it.
async fn get_foreman_timeline_from(
    origin: &str,
    token: Option<&str>,
) -> Result<(u16, String), ShellError> {
    get(origin, "/foreman/timeline", TIMELINE_TIMEOUT, token).await
}

/// `server.ts` `POST /foreman/messages`; the bearer rides the one loopback hop
/// inside `send`.
pub async fn post_foreman_message(
    body: &serde_json::Value,
    token: Option<&str>,
) -> Result<(u16, String), ShellError> {
    post_foreman_message_from(ORIGIN, body, token).await
}

async fn post_foreman_message_from(
    origin: &str,
    body: &serde_json::Value,
    token: Option<&str>,
) -> Result<(u16, String), ShellError> {
    post(origin, "/foreman/messages", body, MESSAGE_TIMEOUT, token).await
}

/// `server.ts` `GET /foreman/conversation`.
pub async fn get_foreman_conversation(
    token: Option<&str>,
) -> Result<(u16, String), ShellError> {
    get_foreman_conversation_from(ORIGIN, token).await
}

async fn get_foreman_conversation_from(
    origin: &str,
    token: Option<&str>,
) -> Result<(u16, String), ShellError> {
    get(origin, "/foreman/conversation", CONVERSATION_TIMEOUT, token).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpListener, TcpStream};
    use std::time::Instant;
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
            let mut headers_done = false;
            loop {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        received.extend_from_slice(&buffer[..read]);
                        if !headers_done && received.windows(4).any(|window| window == b"\r\n\r\n")
                        {
                            headers_done = true;
                            // Keep reading briefly: a body byte sent after the
                            // header terminator must still land in the recorded
                            // request instead of racing the response.
                            let _ =
                                stream.set_read_timeout(Some(Duration::from_millis(200)));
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
    async fn loopback_requests_ignore_proxies_and_judge_redirects_on_the_original_route() {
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

        // A POST keeps the same policy: it reaches the origin directly, carries
        // the bearer and the JSON body, and never follows a redirect either.
        let body = serde_json::json!({ "attemptId": "attempt-1234" });
        let posted = serve_once("HTTP/1.1 202 Accepted\r\nContent-Length: 2\r\n\r\nok");
        let (status, answer) =
            post(&posted.url, "/signin", &body, PING_TIMEOUT, Some("dummy")).await.unwrap();
        assert_eq!(status, 202, "the POST went out directly, not through the owned proxy");
        assert_eq!(answer, "ok");
        let request = String::from_utf8_lossy(&posted.request()).to_string();
        assert!(request.contains("POST /signin"));
        assert!(
            request.to_ascii_lowercase().contains("authorization: bearer dummy"),
            "bearer stays on the loopback hop"
        );
        assert!(
            request.to_ascii_lowercase().contains("content-type: application/json"),
            "the body is sent as JSON"
        );

        let redirect = serve_once(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:9/next\r\nContent-Length: 0\r\n\r\n",
        );
        let (status, _) =
            post(&redirect.url, "/signin", &body, PING_TIMEOUT, None).await.unwrap();
        assert_eq!(status, 307, "a POST redirect is not followed either");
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

    /// One endpoint that completes the WebSocket handshake only when the
    /// request carries `expected`; anything else answers `401` from the same
    /// handshake. The recorded header is what the client actually sent.
    async fn serve_handshake(expected: &'static str) -> (String, Arc<Mutex<Option<String>>>) {
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
        use tokio_tungstenite::tungstenite::http::{Response as HttpResponse, StatusCode};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let slot = Arc::clone(&seen);
        tokio::spawn(async move {
            let Ok((stream, _)) = listener.accept().await else {
                return;
            };
            let handshake = tokio_tungstenite::accept_hdr_async(
                stream,
                move |request: &Request, response: Response| {
                    let presented = request
                        .headers()
                        .get("authorization")
                        .and_then(|value| value.to_str().ok())
                        .map(str::to_string);
                    *slot.lock().unwrap_or_else(PoisonError::into_inner) = presented.clone();
                    if presented.as_deref() == Some(expected) {
                        Ok(response)
                    } else {
                        Err(HttpResponse::builder()
                            .status(StatusCode::UNAUTHORIZED)
                            .body(Some("unauthorized".to_string()))
                            .expect("a fixed 401 response builds"))
                    }
                },
            );
            // The client drops the socket right after `connect`; the outcome is
            // read from `seen` and the 401 the client received.
            let _ = handshake.await;
        });
        (format!("ws://{addr}/ws/hub/summary"), seen)
    }

    #[tokio::test]
    async fn connect_sends_the_bearer_and_maps_refusals() {
        let (url, seen) = serve_handshake("Bearer test-token").await;
        let socket = connect(&url, "test-token").await.unwrap();
        drop(socket);
        assert_eq!(
            seen.lock().unwrap_or_else(PoisonError::into_inner).as_deref(),
            Some("Bearer test-token"),
            "the upgrade request must carry the bearer"
        );

        // A refused upgrade is the HTTP status, and the message names no token.
        let (url, _) = serve_handshake("Bearer test-token").await;
        let error = connect(&url, "wrong-token").await.err().expect("the upgrade is refused");
        assert_eq!(error.code, "HUB_WS_REFUSED");
        assert!(error.message.contains("401"), "{}", error.message);
        assert!(!error.message.contains("wrong-token"));

        // Nothing listening is a transport failure, not a refusal.
        let dead = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = dead.local_addr().unwrap();
        drop(dead);
        let error = connect(&format!("ws://{addr}/ws/hub/summary"), "test-token")
            .await
            .err()
            .expect("the port is closed");
        assert_eq!(error.code, "HUB_UNREACHABLE");
    }

    /// A peer that accepts the TCP connection and never answers the upgrade; the
    /// worker ends when the client's socket closes, which it signals on `closed`.
    fn stalling_peer() -> (String, std::sync::mpsc::Receiver<()>, JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (closed_tx, closed_rx) = std::sync::mpsc::channel::<()>();
        let worker = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buffer = [0u8; 1024];
            loop {
                match stream.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
            let _ = closed_tx.send(());
        });
        (format!("ws://{addr}/ws/hub/summary"), closed_rx, worker)
    }

    #[tokio::test]
    async fn connect_within_bounds_a_stalled_handshake() {
        let (url, closed, worker) = stalling_peer();
        let started = Instant::now();

        let error = connect_within(Duration::from_millis(200), &url, "test-token")
            .await
            .err()
            .expect("the stalled handshake is abandoned");

        assert_eq!(error.code, "HUB_UNREACHABLE");
        assert!(error.message.contains("handshake"), "{}", error.message);
        assert!(started.elapsed() < Duration::from_secs(2));
        // The dropped future closed its socket, and the peer sees the connection end.
        assert!(
            closed.recv_timeout(Duration::from_secs(2)).is_ok(),
            "the peer must observe the abandoned connection close"
        );
        let _ = worker.join();
    }

    #[tokio::test]
    async fn a_timed_out_connect_reports_hub_disconnected_and_retires_the_entry() {
        use crate::subscriptions::SubscriptionRegistry;

        let (url, _closed, worker) = stalling_peer();
        let registry = SubscriptionRegistry::default();
        let generation = registry.begin("main", registry.epoch("main")).unwrap();
        let (start, waiting) = tokio::sync::oneshot::channel::<()>();
        let _ = start.send(());
        let mut frames = Vec::new();

        registry
            .drive(
                "main",
                generation,
                waiting,
                connect_within(Duration::from_millis(200), &url, "test-token"),
                {
                    let (ready, _) = tokio::sync::oneshot::channel::<()>();
                    ready
                },
                |frame| {
                    frames.push(frame);
                    Ok(())
                },
            )
            .await;

        assert!(registry.get("main").is_none(), "the failed entry is retired");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].seq, 0);
        assert_eq!(frames[0].event["type"], "hub.disconnected");
        assert_eq!(frames[0].event["code"], serde_json::Value::Null);
        let _ = worker.join();
    }

    #[test]
    fn urls_match_the_two_hub_endpoints() {
        assert_eq!(summary_url(), "ws://127.0.0.1:4270/ws/hub/summary");
        assert_eq!(
            stage_url("factory-1"),
            "ws://127.0.0.1:4270/ws/factories/factory-1/stage"
        );
        // One segment only: a slash or a space cannot add a path segment.
        assert_eq!(
            stage_url("a/b c"),
            "ws://127.0.0.1:4270/ws/factories/a%2Fb%20c/stage"
        );
    }

    #[tokio::test]
    async fn run_subscription_relays_the_envelope_and_reports_a_close_or_an_end() {
        // A frame in the Hub's envelope arrives as itself, same seq; the stream
        // ending right after adds the disconnected frame.
        let mut frames = Vec::new();
        let stream = futures_util::stream::iter(vec![Ok(Message::text(
            r#"{"seq":7,"event":{"type":"factory.created","factory":{"id":"f1"}}}"#,
        ))]);
        run_subscription(stream, |frame| {
            frames.push(frame);
            Ok(())
        })
        .await;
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
        run_subscription(stream, |frame| {
            frames.push(frame);
            Ok(())
        })
        .await;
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
        run_subscription(stream, |frame| {
            frames.push(frame);
            Ok(())
        })
        .await;
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event["code"], 1001);

        // A stream that ends without a close frame still reports the drop.
        let mut frames = Vec::new();
        let stream = futures_util::stream::empty::<WsResult<Message>>();
        run_subscription(stream, |frame| {
            frames.push(frame);
            Ok(())
        })
        .await;
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event["type"], "hub.disconnected");
    }

    /// Plan 20's read is exactly one GET with the bearer and no body: the
    /// production wrapper runs against the fixture, whose recorded request —
    /// kept reading past the header terminator — fails on anything more.
    #[tokio::test]
    async fn get_foreman_timeline_sends_one_get_with_the_bearer() {
        let fixture = serve_once("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        let (status, _) = get_foreman_timeline_from(&fixture.url, Some("dummy")).await.unwrap();
        assert_eq!(status, 200);
        let request = String::from_utf8_lossy(&fixture.request()).to_string();
        assert!(request.starts_with("GET /foreman/timeline "), "one GET on the route: {request:?}");
        // hyper lowercases header names on the wire.
        assert!(
            request.to_ascii_lowercase().contains("authorization: bearer dummy"),
            "the bearer rides the one loopback hop"
        );
        // Nothing else: the request ends at the header terminator — no body bytes.
        assert!(request.ends_with("\r\n\r\n"), "the read carries no body: {request:?}");
    }

    /// The conversation pair is one request each on its `server.ts` route: the
    /// POST carries the turn as JSON, the GET carries no body, both the bearer.
    #[tokio::test]
    async fn foreman_conversation_helpers_send_one_request_on_their_routes() {
        let posted = serve_once("HTTP/1.1 202 Accepted\r\nContent-Length: 2\r\n\r\nok");
        let body = serde_json::json!({ "turnId": "turn-1234", "text": "hello foreman" });
        let (status, answer) =
            post_foreman_message_from(&posted.url, &body, Some("dummy")).await.unwrap();
        assert_eq!((status, answer.as_str()), (202, "ok"));
        let request = String::from_utf8_lossy(&posted.request()).to_string();
        assert!(
            request.starts_with("POST /foreman/messages "),
            "one POST on the route: {request:?}"
        );
        assert!(
            request.to_ascii_lowercase().contains("authorization: bearer dummy"),
            "the bearer rides the one loopback hop"
        );
        assert!(
            request.contains("turn-1234") && request.contains("hello foreman"),
            "the turn is the body: {request:?}"
        );

        let read = serve_once("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        let (status, answer) =
            get_foreman_conversation_from(&read.url, Some("dummy")).await.unwrap();
        assert_eq!((status, answer.as_str()), (200, "ok"));
        let request = String::from_utf8_lossy(&read.request()).to_string();
        assert!(
            request.starts_with("GET /foreman/conversation "),
            "one GET on the route: {request:?}"
        );
        assert!(request.to_ascii_lowercase().contains("authorization: bearer dummy"));
        assert!(request.ends_with("\r\n\r\n"), "the read carries no body: {request:?}");
    }

    /// A consumer that is gone ends the relay at once: no `hub.disconnected`
    /// frame is attempted, because there is nobody left to receive it.
    #[tokio::test]
    async fn run_subscription_stops_at_a_rejected_sink_without_a_disconnected_frame() {
        let mut frames = Vec::new();
        let stream = futures_util::stream::iter(vec![
            Ok(Message::text(r#"{"seq":9,"event":{"type":"cell.created"}}"#)),
            Ok(Message::Close(None)),
        ]);
        run_subscription(stream, |frame| {
            frames.push(frame);
            Err("the channel is closed".to_string())
        })
        .await;
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].seq, 9);
        assert_eq!(frames[0].event["type"], "cell.created");
    }
}
