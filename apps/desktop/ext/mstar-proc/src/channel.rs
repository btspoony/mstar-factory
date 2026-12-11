//! The private per-child channel: one end is handed to the child as descriptor
//! 3, the other stays in the application. A frame is one UTF-8 line, bounded by
//! [`CHANNEL_FRAME_BYTES`]; every refusal is named, and a longer line closes the
//! channel instead of being read whole.
//!
//! The channel closes with the tree: `terminate`, `terminateAndReclaim` and a
//! settled exit shut both ends down, which also releases a reader blocked on a
//! frame.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde_json::json;

use crate::supervision::lock;

/// The largest frame this channel carries, newline excluded.
pub const CHANNEL_FRAME_BYTES: usize = 64 * 1024;

pub(crate) struct ChannelState {
    stream: UnixStream,
    /// Bytes read but not yet framed; kept across calls so a timeout never
    /// drops the head of a frame.
    reader: Mutex<Vec<u8>>,
    /// One writer at a time, so frames cannot interleave.
    writer: Mutex<()>,
    closed: AtomicBool,
}

impl ChannelState {
    pub(crate) fn new(stream: UnixStream) -> Self {
        ChannelState {
            stream,
            reader: Mutex::new(Vec::new()),
            writer: Mutex::new(()),
            closed: AtomicBool::new(false),
        }
    }

    /// Refuses further writes without touching queued frames: a settled exit
    /// still lets the reader drain what the child already wrote.
    pub(crate) fn mark_closed(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }

    /// Shuts both ends down; idempotent, and it wakes a blocked frame read.
    pub(crate) fn close(&self) {
        self.mark_closed();
        let _ = self.stream.shutdown(Shutdown::Both);
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

static CHANNELS: LazyLock<Mutex<HashMap<String, Arc<ChannelState>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static NEXT_CHANNEL: AtomicU64 = AtomicU64::new(1);

pub(crate) fn register(state: Arc<ChannelState>) -> String {
    let id = format!("channel-{}", NEXT_CHANNEL.fetch_add(1, Ordering::SeqCst));
    lock(&CHANNELS).insert(id.clone(), state);
    id
}

fn lookup(channel: &str) -> Option<Arc<ChannelState>> {
    lock(&CHANNELS).get(channel).cloned()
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
/// line longer than the frame bound closes the channel and answers
/// `{ closed, reason: "FRAME_TOO_LARGE" }`.
pub fn channel_read(channel: &str, timeout_ms: Option<u64>) -> String {
    let Some(state) = lookup(channel) else {
        return unknown();
    };
    let mut buffer = lock(&state.reader);
    let timeout = timeout_ms.map(Duration::from_millis);
    if timeout_ms != Some(0) && state.stream.set_read_timeout(timeout).is_err() {
        state.close();
        return json!({"closed": true}).to_string();
    }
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
        if timeout_ms == Some(0) {
            return json!({"timeout": true}).to_string();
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
                    let text = String::from_utf8_lossy(&buffer).into_owned();
                    buffer.clear();
                    return json!({"text": text}).to_string();
                }
                buffer.push(byte[0]);
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    || error.kind() == std::io::ErrorKind::TimedOut =>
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
        return unknown();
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
