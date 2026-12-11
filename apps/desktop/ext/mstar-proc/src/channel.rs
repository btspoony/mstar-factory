//! The private per-child channel: one end is handed to the child as descriptor
//! 3, the other stays in the application. A frame is one UTF-8 line, bounded by
//! [`CHANNEL_FRAME_BYTES`]; every refusal is named, and a longer line closes the
//! channel instead of being read whole.
//!
//! The channel closes with the tree: `terminate` and `terminateAndReclaim` shut
//! both ends down at once. A settled exit refuses writes immediately and
//! releases the read end after [`CHANNEL_SETTLE_DRAIN_MS`], so frames the child
//! already wrote can drain while a reader blocked on a descendant-held
//! descriptor answers `{ closed }` past the grace.

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;

use serde_json::json;

use crate::supervision::lock;

/// The largest frame this channel carries, newline excluded.
pub const CHANNEL_FRAME_BYTES: usize = 64 * 1024;

/// How long a settled channel keeps draining frames before its read end is
/// released; a blocked reader answers `{ closed }` after this grace.
pub(crate) const CHANNEL_SETTLE_DRAIN_MS: u64 = 2_000;

/// Closed channel ids remembered so a later read answers `{ closed }` instead of
/// `HANDLE_UNKNOWN`; bounded so a long-lived host does not accumulate them.
const RETIRED_LIMIT: usize = 256;

pub(crate) struct ChannelState {
    stream: UnixStream,
    /// Bytes read but not yet framed; kept across calls so a timeout never
    /// drops the head of a frame.
    reader: Mutex<Vec<u8>>,
    /// One writer at a time, so frames cannot interleave.
    writer: Mutex<()>,
    closed: AtomicBool,
    id: OnceLock<String>,
}

impl ChannelState {
    pub(crate) fn new(stream: UnixStream) -> Self {
        ChannelState {
            stream,
            reader: Mutex::new(Vec::new()),
            writer: Mutex::new(()),
            closed: AtomicBool::new(false),
            id: OnceLock::new(),
        }
    }

    /// Refuses further writes without touching queued frames.
    fn mark_closed(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    /// Shuts both ends down; idempotent, and it wakes a blocked frame read.
    /// The registry entry is removed and only its id is remembered.
    pub(crate) fn close(&self) {
        self.mark_closed();
        let _ = self.stream.shutdown(Shutdown::Both);
        if let Some(id) = self.id.get() {
            lock(&CHANNELS).remove(id);
            retire(id);
        }
    }

    /// A settled exit: writes are refused now, queued frames may drain, and the
    /// read end is released after `grace` even when a descendant holds the
    /// child's descriptor.
    pub(crate) fn release_after(self: &Arc<Self>, grace: Duration) {
        self.mark_closed();
        let state = Arc::clone(self);
        std::thread::Builder::new()
            .name("mstar-proc-channel-drain".into())
            .spawn(move || {
                std::thread::sleep(grace);
                state.close();
            })
            .ok();
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

static CHANNELS: LazyLock<Mutex<HashMap<String, Arc<ChannelState>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static RETIRED: LazyLock<Mutex<VecDeque<String>>> = LazyLock::new(|| Mutex::new(VecDeque::new()));

static NEXT_CHANNEL: AtomicU64 = AtomicU64::new(1);

pub(crate) fn register(state: Arc<ChannelState>) -> String {
    let id = format!("channel-{}", NEXT_CHANNEL.fetch_add(1, Ordering::SeqCst));
    let _ = state.id.set(id.clone());
    lock(&CHANNELS).insert(id.clone(), state);
    id
}

fn lookup(channel: &str) -> Option<Arc<ChannelState>> {
    lock(&CHANNELS).get(channel).cloned()
}

fn retire(channel: &str) {
    let mut retired = lock(&RETIRED);
    if retired.iter().any(|id| id == channel) {
        return;
    }
    retired.push_back(channel.to_owned());
    while retired.len() > RETIRED_LIMIT {
        retired.pop_front();
    }
}

fn is_retired(channel: &str) -> bool {
    lock(&RETIRED).iter().any(|id| id == channel)
}

/// Answers for an id no longer in the live registry: `{ closed }` for a channel
/// this process closed, `HANDLE_UNKNOWN` for an id it never issued.
fn closed_or_unknown(channel: &str) -> String {
    if is_retired(channel) {
        json!({"closed": true}).to_string()
    } else {
        unknown()
    }
}

fn unknown() -> String {
    json!({
        "status": "refused",
        "code": "HANDLE_UNKNOWN",
        "reason": "the channel is not known to this process.",
    })
    .to_string()
}

/// Reads one frame: `{ text }`, `{ timeout }` when no full line arrived within
/// `timeout_ms` (the default waits), or `{ closed }` when the end is gone. A
/// `timeout_ms` of 0 drains what is already waiting without blocking. A line
/// longer than the frame bound closes the channel and answers
/// `{ closed, reason: "FRAME_TOO_LARGE" }`.
pub fn channel_read(channel: &str, timeout_ms: Option<u64>) -> String {
    let Some(state) = lookup(channel) else {
        return closed_or_unknown(channel);
    };
    let mut buffer = lock(&state.reader);
    if timeout_ms == Some(0) {
        if state.stream.set_nonblocking(true).is_err() {
            state.close();
            return json!({"closed": true}).to_string();
        }
        let answer = read_frame(&state, &mut buffer);
        let _ = state.stream.set_nonblocking(false);
        return answer;
    }
    if state
        .stream
        .set_read_timeout(timeout_ms.map(Duration::from_millis))
        .is_err()
    {
        state.close();
        return json!({"closed": true}).to_string();
    }
    read_frame(&state, &mut buffer)
}

fn read_frame(state: &ChannelState, buffer: &mut Vec<u8>) -> String {
    loop {
        if let Some(position) = buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = buffer.drain(..=position).collect();
            let text = String::from_utf8_lossy(&line[..line.len() - 1]).into_owned();
            return json!({"text": text}).to_string();
        }
        if buffer.len() > CHANNEL_FRAME_BYTES {
            state.close();
            return json!({"closed": true, "reason": "FRAME_TOO_LARGE"}).to_string();
        }
        let mut byte = [0u8; 1];
        let mut stream = &state.stream;
        match stream.read(&mut byte) {
            Ok(0) => {
                state.close();
                return json!({"closed": true}).to_string();
            }
            Ok(_) => {
                if byte[0] == b'\n' {
                    let text = String::from_utf8_lossy(buffer).into_owned();
                    buffer.clear();
                    return json!({"text": text}).to_string();
                }
                buffer.push(byte[0]);
            }
            Err(error)
                if error.kind() == io::ErrorKind::WouldBlock
                    || error.kind() == io::ErrorKind::TimedOut =>
            {
                return json!({"timeout": true}).to_string();
            }
            Err(_) => {
                state.close();
                return json!({"closed": true}).to_string();
            }
        }
    }
}

/// Writes one frame (the text plus a newline): `{}` or `{ closed }`. A text
/// longer than the frame bound closes the channel and is not sent.
pub fn channel_write(channel: &str, text: &str) -> String {
    let Some(state) = lookup(channel) else {
        return closed_or_unknown(channel);
    };
    if state.is_closed() {
        return json!({"closed": true}).to_string();
    }
    if text.len() > CHANNEL_FRAME_BYTES {
        state.close();
        return json!({"closed": true, "reason": "FRAME_TOO_LARGE"}).to_string();
    }
    let _guard = lock(&state.writer);
    let mut frame = Vec::with_capacity(text.len() + 1);
    frame.extend_from_slice(text.as_bytes());
    frame.push(b'\n');
    let mut stream = &state.stream;
    match stream.write_all(&frame) {
        Ok(()) => json!({}).to_string(),
        Err(_) => {
            state.close();
            json!({"closed": true}).to_string()
        }
    }
}

/// Whether a channel id is still live; tests use it to prove a closed channel is released.
#[cfg(test)]
pub(crate) fn channel_registered(id: &str) -> bool {
    lock(&CHANNELS).contains_key(id)
}
