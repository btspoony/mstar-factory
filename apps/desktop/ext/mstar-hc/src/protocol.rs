//! The `hc connect` protocol boundary: one `hello` handshake, then
//! `terminal.list`, over JSON-RPC 2.0 on the child's stdin/stdout.
//!
//! The child is the user's `hc` at the caller-supplied absolute path. It gets
//! an explicit environment: only the path variables the core's own socket and
//! config resolution reads (`HOME`, `TMPDIR`, `XDG_*`) are passed, so the app's
//! environment — including `HC_SESSION` and `HC_SOCKET` — is not inherited.
//! Reads are bounded per reply line and per queued reply, each request is
//! written on its own thread so one deadline covers delivery and the answer,
//! a reply counts only once its request was written in full, and the child is
//! killed as soon as the answer is read.

use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

/// The first release whose `hello` and `terminal.list` surface this port uses.
const MIN_VERSION: (u64, u64, u64) = (0, 1, 22);
/// The longest this port waits for one reply line.
const ANSWER_BOUND: Duration = Duration::from_secs(3);
/// The longest reply line this port reads.
const MAX_LINE: usize = 1024 * 1024;
/// The most replies a session can need: one per request it sends.
const MAX_QUEUED: usize = 2;

pub const HC_BINARY_NOT_FOUND: &str = "HC_BINARY_NOT_FOUND";
pub const HC_CORE_UNREACHABLE: &str = "HC_CORE_UNREACHABLE";
pub const HC_CORE_UNSUPPORTED: &str = "HC_CORE_UNSUPPORTED";
pub const HC_RESPONSE_MALFORMED: &str = "HC_RESPONSE_MALFORMED";
pub const HC_LIST_REFUSED: &str = "HC_LIST_REFUSED";

const BINARY_NOT_FOUND: &str = "hc is not an executable file at the configured path.";
const CORE_UNREACHABLE: &str = "the hc core did not answer on the connection.";
const CORE_UNSUPPORTED: &str = "the hc core does not offer the read-only protocol this app needs.";
const RESPONSE_MALFORMED: &str = "the hc core answered with a message this app cannot read.";
const LIST_REFUSED: &str = "the hc core refused to list terminals.";

/// The version answer, or a named refusal.
pub fn version(hc_path: &str) -> String {
    match read_version(hc_path) {
        Ok(value) => value.to_string(),
        Err(refusal) => refusal.json(),
    }
}

/// The labelled terminal list, or a named refusal.
pub fn list(hc_path: &str, labels: &BTreeMap<String, String>) -> String {
    match read_list(hc_path, labels) {
        Ok(value) => value.to_string(),
        Err(refusal) => refusal.json(),
    }
}

/// The refusal for a call that could not be run at all.
pub fn failed() -> String {
    Refusal::new(HC_CORE_UNREACHABLE, CORE_UNREACHABLE).json()
}

fn read_version(hc_path: &str) -> Result<Value, Refusal> {
    let mut session = Session::open(hc_path)?;
    let (version, methods) = handshake(&mut session)?;
    Ok(json!({ "status": "ok", "version": version, "methods": methods }))
}

fn read_list(hc_path: &str, labels: &BTreeMap<String, String>) -> Result<Value, Refusal> {
    let mut session = Session::open(hc_path)?;
    handshake(&mut session)?;
    let terminals = listed(&mut session, labels)?;
    Ok(json!({ "status": "ok", "terminals": terminals }))
}

/// Asserts `hello`: a version at or above the minimum, and a method list that
/// carries `terminal.list`.
fn handshake(session: &mut Session) -> Result<(String, Vec<String>), Refusal> {
    let result = match session.call(1, "hello", json!({}))? {
        Reply::Result(result) => result,
        Reply::Error(error) => {
            return Err(Refusal::with_detail(
                HC_CORE_UNSUPPORTED,
                CORE_UNSUPPORTED,
                kind_of(&error),
            ));
        }
    };
    let object = result.as_object().ok_or_else(malformed)?;
    let version = object
        .get("version")
        .and_then(Value::as_str)
        .ok_or_else(malformed)?;
    let methods = object
        .get("methods")
        .and_then(Value::as_array)
        .ok_or_else(malformed)?
        .iter()
        .map(|method| method.as_str().map(str::to_owned).ok_or_else(malformed))
        .collect::<Result<Vec<_>, _>>()?;
    let parsed = parse_version(version).ok_or_else(unsupported)?;
    if parsed < MIN_VERSION || !methods.iter().any(|method| method == "terminal.list") {
        return Err(unsupported());
    }
    Ok((version.to_owned(), methods))
}

/// Sends `terminal.list` with the caller's labels and keeps only the frozen
/// terminal fields.
fn listed(session: &mut Session, labels: &BTreeMap<String, String>) -> Result<Vec<Value>, Refusal> {
    let result = match session.call(2, "terminal.list", json!({ "labels": labels }))? {
        Reply::Result(result) => result,
        Reply::Error(error) => {
            return Err(Refusal::with_detail(
                HC_LIST_REFUSED,
                LIST_REFUSED,
                kind_of(&error),
            ));
        }
    };
    let terminals = result
        .get("terminals")
        .and_then(Value::as_array)
        .ok_or_else(malformed)?;
    terminals
        .iter()
        .map(|terminal| {
            let object = terminal.as_object().ok_or_else(malformed)?;
            let address = object
                .get("address")
                .and_then(Value::as_str)
                .ok_or_else(malformed)?;
            let state = object
                .get("state")
                .and_then(Value::as_str)
                .ok_or_else(malformed)?;
            let labels = object
                .get("labels")
                .and_then(Value::as_object)
                .ok_or_else(malformed)?;
            let mut kept = Map::new();
            for (key, value) in labels {
                let value = value.as_str().ok_or_else(malformed)?;
                kept.insert(key.clone(), Value::String(value.to_owned()));
            }
            Ok(json!({ "address": address, "labels": kept, "state": state }))
        })
        .collect()
}

/// `major.minor.patch`, with an optional leading `v`: exactly three numeric
/// parts and nothing else, as the supported release format has no suffix.
fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let text = text.strip_prefix('v').unwrap_or(text);
    let mut parts = text.split('.');
    let major = number(parts.next()?)?;
    let minor = number(parts.next()?)?;
    let patch = number(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn number(part: &str) -> Option<u64> {
    if part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    part.parse().ok()
}

/// Whether `error` is a JSON-RPC 2.0 error object: an integer `code` and a
/// string `message`.
fn error_object(error: &Value) -> bool {
    let Some(object) = error.as_object() else {
        return false;
    };
    object.get("code").is_some_and(Value::is_i64)
        && object.get("message").is_some_and(Value::is_string)
}

fn kind_of(error: &Value) -> Option<String> {
    error
        .get("data")
        .and_then(|data| data.get("kind"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

fn malformed() -> Refusal {
    Refusal::new(HC_RESPONSE_MALFORMED, RESPONSE_MALFORMED)
}

fn unsupported() -> Refusal {
    Refusal::new(HC_CORE_UNSUPPORTED, CORE_UNSUPPORTED)
}

struct Refusal {
    code: &'static str,
    reason: &'static str,
    detail: Option<String>,
}

impl Refusal {
    fn new(code: &'static str, reason: &'static str) -> Self {
        Self {
            code,
            reason,
            detail: None,
        }
    }

    fn with_detail(code: &'static str, reason: &'static str, detail: Option<String>) -> Self {
        Self {
            code,
            reason,
            detail,
        }
    }

    fn json(&self) -> String {
        let mut object = Map::new();
        object.insert("status".into(), Value::String("unavailable".into()));
        object.insert("code".into(), Value::String(self.code.into()));
        object.insert("reason".into(), Value::String(self.reason.into()));
        if let Some(detail) = &self.detail {
            object.insert("detail".into(), Value::String(detail.clone()));
        }
        Value::Object(object).to_string()
    }
}

enum Reply {
    Result(Value),
    Error(Value),
}

enum Line {
    Text(String),
    TooLong,
    Invalid,
    Closed,
}

/// One `hc connect` child: its request queue, the reader thread's bounded
/// lines, and the kill on drop.
struct Session {
    child: Child,
    /// Each request travels with the sender its delivery is acknowledged on.
    requests: mpsc::Sender<(String, mpsc::Sender<()>)>,
    lines: Receiver<Line>,
}

impl Session {
    fn open(hc_path: &str) -> Result<Self, Refusal> {
        // Only the checked absolute path may launch: a relative or bare name
        // can resolve to a different file at spawn time.
        if !Path::new(hc_path).is_absolute() || !is_executable(hc_path) {
            return Err(Refusal::new(HC_BINARY_NOT_FOUND, BINARY_NOT_FOUND));
        }
        let mut command = Command::new(hc_path);
        command
            .arg("connect")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env_clear();
        // The core resolves its default session socket and config from these
        // paths; nothing else of the app's environment reaches it.
        for key in [
            "HOME",
            "TMPDIR",
            "XDG_RUNTIME_DIR",
            "XDG_STATE_HOME",
            "XDG_CONFIG_HOME",
        ] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        let mut child = command.spawn().map_err(|error| {
            let code = if error.kind() == std::io::ErrorKind::NotFound {
                HC_BINARY_NOT_FOUND
            } else {
                HC_CORE_UNREACHABLE
            };
            Refusal::new(
                code,
                if code == HC_BINARY_NOT_FOUND {
                    BINARY_NOT_FOUND
                } else {
                    CORE_UNREACHABLE
                },
            )
        })?;
        let stdin = match child.stdin.take() {
            Some(stdin) => stdin,
            None => return Err(ended(child)),
        };
        let stdout = match child.stdout.take() {
            Some(stdout) => stdout,
            None => return Err(ended(child)),
        };
        // Requests are written on their own thread: a core that stops reading
        // its stdin then cannot block the caller past its reply deadline.
        let (requests, pending) = mpsc::channel::<(String, mpsc::Sender<()>)>();
        let writer = std::thread::Builder::new()
            .name("mstar-hc-writer".into())
            .spawn(move || {
                let mut stdin = stdin;
                for (request, delivered) in pending {
                    if writeln!(stdin, "{request}")
                        .and_then(|_| stdin.flush())
                        .is_err()
                    {
                        break;
                    }
                    // Only a completed write and flush is a delivery: a core
                    // that never reads leaves this blocked, and the dropped
                    // sender turns that into a named failure.
                    let _ = delivered.send(());
                }
            });
        if writer.is_err() {
            return Err(ended(child));
        }
        let (sender, lines) = mpsc::sync_channel(MAX_QUEUED);
        let reader = std::thread::Builder::new()
            .name("mstar-hc-reader".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    let mut line = Vec::new();
                    let read = reader
                        .by_ref()
                        .take((MAX_LINE + 1) as u64)
                        .read_until(b'\n', &mut line);
                    let next = match read {
                        Ok(0) => Line::Closed,
                        Ok(_) if line.len() > MAX_LINE => Line::TooLong,
                        Ok(_) => match String::from_utf8(line) {
                            Ok(text) => Line::Text(text),
                            Err(_) => Line::Invalid,
                        },
                        Err(_) => Line::Closed,
                    };
                    // Any line that is not a reply ends the exchange: queue it
                    // once for the caller's refusal and read no further.
                    let last = !matches!(next, Line::Text(_));
                    if sender.send(next).is_err() || last {
                        break;
                    }
                }
            });
        if reader.is_err() {
            return Err(ended(child));
        }
        Ok(Self {
            child,
            requests,
            lines,
        })
    }

    /// Queues one request and reads the one reply that answers it.
    fn call(&mut self, id: u64, method: &str, params: Value) -> Result<Reply, Refusal> {
        let request = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        })
        .to_string();
        // The deadline below covers delivery too, since the writer thread runs
        // beside it. One session sends at most two requests, so this queue
        // cannot grow past them.
        let (delivered, delivery) = mpsc::channel();
        self.requests
            .send((request, delivered))
            .map_err(|_| unreachable())?;
        // A reply is only an answer to a request the core received: the
        // writer's acknowledgment comes after the whole request was written
        // and flushed, so a core that answers without reading fails here.
        let deadline = Instant::now() + ANSWER_BOUND;
        if delivery.recv_timeout(ANSWER_BOUND).is_err() {
            return Err(unreachable());
        }
        let left = deadline.saturating_duration_since(Instant::now());
        let line = match self.lines.recv_timeout(left) {
            Ok(Line::Text(line)) => line,
            Ok(Line::TooLong | Line::Invalid) => return Err(malformed()),
            Ok(Line::Closed) | Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => {
                return Err(unreachable());
            }
        };
        let value: Value = serde_json::from_str(&line).map_err(|_| malformed())?;
        let object = value.as_object().ok_or_else(malformed)?;
        if object.get("jsonrpc").and_then(Value::as_str) != Some("2.0")
            || object.get("id").and_then(Value::as_u64) != Some(id)
        {
            return Err(malformed());
        }
        match (object.get("result"), object.get("error")) {
            (Some(result), None) => Ok(Reply::Result(result.clone())),
            (None, Some(error)) if error_object(error) => Ok(Reply::Error(error.clone())),
            _ => Err(malformed()),
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn unreachable() -> Refusal {
    Refusal::new(HC_CORE_UNREACHABLE, CORE_UNREACHABLE)
}

/// Ends a child that cannot be handed to a session.
fn ended(mut child: Child) -> Refusal {
    let _ = child.kill();
    let _ = child.wait();
    Refusal::new(HC_CORE_UNREACHABLE, CORE_UNREACHABLE)
}

fn is_executable(path: &str) -> bool {
    let Ok(metadata) = fs::metadata(Path::new(path)) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::parse_version;

    #[test]
    fn versions_are_parsed_strictly() {
        for (text, expected) in [
            ("0.1.22", Some((0, 1, 22))),
            ("v0.1.23", Some((0, 1, 23))),
            ("1.4.0", Some((1, 4, 0))),
            ("0.1.22-rc.1", None),
            ("0.1.22garbage", None),
            ("0.1.21.1", None),
            ("0.1", None),
            ("0.1.x", None),
            (" 0.1.22", None),
            ("0..22", None),
            ("", None),
        ] {
            assert_eq!(parse_version(text), expected, "{text:?}");
        }
    }
}
