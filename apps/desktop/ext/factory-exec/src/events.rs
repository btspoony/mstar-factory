//! Bounded `hc events --json` subscription manager.
//!
//! Each subscription runs `hc events --json` on a child process with a background reader thread
//! feeding a bounded `VecDeque` ring buffer. By default it adds `--label owner_app=mstar-factory`;
//! `unfiltered: true` omits that label while keeping optional `factoryId`/`terminal` filters.
//! Stopping a subscription kills and reaps the child and joins its reader thread so no orphan
//! survives.

use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::thread::JoinHandle;

use serde_json::{Value, json};

use crate::{Code, Outcome, field_str, optional_str, parse_object};

const OWNER_APP_LABEL: &str = "owner_app=mstar-factory";
const DEFAULT_MAX_BUFFER: usize = 256;
const MIN_MAX_BUFFER: usize = 16;
const MAX_MAX_BUFFER: usize = 4096;
const MAX_EVENT_LINE_BYTES: usize = 4 * 1024 * 1024;

static NEXT_SUB: AtomicU64 = AtomicU64::new(1);

struct EventBuffer {
    events: VecDeque<Value>,
    dropped: u64,
    closed: bool,
    max: usize,
}

impl EventBuffer {
    fn new(max: usize) -> Self {
        Self {
            events: VecDeque::with_capacity(max.min(256)),
            dropped: 0,
            closed: false,
            max,
        }
    }

    fn push(&mut self, value: Value) {
        if self.events.len() >= self.max {
            self.events.pop_front();
            self.dropped = self.dropped.saturating_add(1);
        }
        self.events.push_back(value);
    }

    fn drain(&mut self, limit: usize) -> (Vec<Value>, u64, bool, bool) {
        let count = limit.min(self.events.len());
        let events: Vec<Value> = self.events.drain(..count).collect();
        let dropped = self.dropped;
        self.dropped = 0;
        let fully_closed = self.closed && self.events.is_empty();
        (events, dropped, self.closed, fully_closed)
    }
}

struct Subscription {
    child: Arc<Mutex<Option<Child>>>,
    reaper: crate::OrphanReaper,
    reader: Option<JoinHandle<()>>,
    buffer: Arc<Mutex<EventBuffer>>,
}

impl Subscription {
    fn shutdown(mut self) {
        if let Some(mut child) = self
            .child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.reaper.stop();
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
    }
}

static SUBSCRIPTIONS: LazyLock<Mutex<HashMap<String, Subscription>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(crate) fn clamp_max_buffer(value: Option<&Value>) -> Result<usize, Code> {
    match value {
        None | Some(Value::Null) => Ok(DEFAULT_MAX_BUFFER),
        Some(value) => match value.as_u64() {
            Some(n) => Ok((n as usize).clamp(MIN_MAX_BUFFER, MAX_MAX_BUFFER)),
            None => Err(Code::InvalidInput),
        },
    }
}

fn clamp_drain_limit(value: Option<&Value>) -> Result<usize, Code> {
    match value {
        None | Some(Value::Null) => Ok(MAX_MAX_BUFFER),
        Some(value) => match value.as_u64() {
            Some(n) if n >= 1 => Ok((n as usize).min(MAX_MAX_BUFFER)),
            _ => Err(Code::InvalidInput),
        },
    }
}

/// Reads lines bounded to `MAX_EVENT_LINE_BYTES` without growing unboundedly on a hostile line.
pub(crate) fn read_bounded_line<R: BufRead>(reader: &mut R, buf: &mut Vec<u8>) -> std::io::Result<Option<bool>> {
    buf.clear();
    let mut oversized = false;
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return if buf.is_empty() && !oversized {
                Ok(None)
            } else {
                Ok(Some(oversized))
            };
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..pos];
            if !oversized {
                if buf.len().saturating_add(chunk.len()) <= MAX_EVENT_LINE_BYTES {
                    buf.extend_from_slice(chunk);
                } else {
                    oversized = true;
                    buf.clear();
                }
            }
            reader.consume(pos + 1);
            return Ok(Some(oversized));
        }
        let len = available.len();
        if !oversized {
            if buf.len().saturating_add(len) <= MAX_EVENT_LINE_BYTES {
                buf.extend_from_slice(available);
            } else {
                oversized = true;
                buf.clear();
            }
        }
        reader.consume(len);
    }
}

/// Starts one bounded `hc events --json` subscription scoped to `owner_app=mstar-factory`, or
/// unscoped when `unfiltered` is true.
pub(crate) fn start_hc_events(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let factory_id = optional_str(&object, "factoryId")?;
    if let Some(id) = factory_id {
        if !crate::is_single_segment(id) {
            return Err(Code::InvalidInput);
        }
    }
    let terminal = optional_str(&object, "terminal")?;
    if let Some(addr) = terminal {
        if !crate::is_address(addr) {
            return Err(Code::InvalidInput);
        }
    }
    let unfiltered = match object.get("unfiltered") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(Code::InvalidInput),
    };
    let max_buffer = clamp_max_buffer(object.get("maxBuffer"))?;

    let mut args: Vec<String> = vec!["events".into(), "--json".into()];
    if !unfiltered {
        args.push("--label".into());
        args.push(OWNER_APP_LABEL.into());
    }
    if let Some(id) = factory_id {
        args.push("--label".into());
        args.push(format!("factory_id={id}"));
    }
    if let Some(addr) = terminal {
        args.push("--terminal".into());
        args.push(addr.into());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut cmd = crate::hc::command(&refs);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = cmd.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            Code::HcNotInstalled
        } else {
            Code::HcUnavailable
        }
    })?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(Code::HcUnavailable);
    };

    let buffer = Arc::new(Mutex::new(EventBuffer::new(max_buffer)));
    let reader_buffer = Arc::clone(&buffer);
    let reader = std::thread::Builder::new()
        .name("factory-exec-hc-events".into())
        .spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = Vec::with_capacity(1024);
            loop {
                match read_bounded_line(&mut reader, &mut line) {
                    Ok(Some(oversized)) => {
                        if oversized || line.is_empty() {
                            if oversized {
                                let mut guard = reader_buffer
                                    .lock()
                                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                                guard.dropped = guard.dropped.saturating_add(1);
                            }
                            continue;
                        }
                        if let Ok(value @ Value::Object(_)) = serde_json::from_slice::<Value>(&line) {
                            let mut guard = reader_buffer
                                .lock()
                                .unwrap_or_else(|poisoned| poisoned.into_inner());
                            guard.push(value);
                        }
                    }
                    Ok(None) | Err(_) => {
                        let mut guard = reader_buffer
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        guard.closed = true;
                        break;
                    }
                }
            }
        })
        .map_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
            Code::IoFailed
        })?;

    let Some(reaper) = crate::OrphanReaper::spawn(child.id()) else {
        let _ = child.kill();
        let _ = child.wait();
        let _ = reader.join();
        return Err(Code::IoFailed);
    };
    let sub_id = format!("ev_{:x}", NEXT_SUB.fetch_add(1, Ordering::Relaxed));
    let sub = Subscription {
        child: Arc::new(Mutex::new(Some(child))),
        reaper,
        reader: Some(reader),
        buffer,
    };
    let mut map = SUBSCRIPTIONS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    map.insert(sub_id.clone(), sub);

    Ok(json!({
        "subscriptionId": sub_id,
        "maxBuffer": max_buffer,
    }))
}

/// Drains buffered JSON events from an active subscription.
pub(crate) fn drain_hc_events(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let sub_id = field_str(&object, "subscriptionId")?;
    if !crate::is_single_segment(sub_id) {
        return Err(Code::InvalidInput);
    }
    let limit = clamp_drain_limit(object.get("maxEvents"))?;
    let buffer = {
        let map = SUBSCRIPTIONS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.get(sub_id)
            .map(|sub| Arc::clone(&sub.buffer))
            .ok_or(Code::InvalidInput)?
    };
    let (events, dropped, closed, fully_closed) = buffer
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .drain(limit);
    // Evict and reap once EOF is reached and the buffer is empty so closed children never leak.
    if fully_closed {
        let removed = SUBSCRIPTIONS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(sub_id);
        if let Some(sub) = removed {
            sub.shutdown();
        }
    }
    Ok(json!({
        "subscriptionId": sub_id,
        "events": events,
        "dropped": dropped,
        "closed": closed,
    }))
}

/// Stops one subscription (or all when `subscriptionId` is omitted) and reaps its process.
pub(crate) fn stop_hc_events(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let sub_id = optional_str(&object, "subscriptionId")?;
    match sub_id {
        Some(id) => {
            if !crate::is_single_segment(id) {
                return Err(Code::InvalidInput);
            }
            let removed = SUBSCRIPTIONS
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(id);
            let count = if let Some(sub) = removed {
                sub.shutdown();
                1
            } else {
                0
            };
            Ok(json!({ "stopped": true, "count": count }))
        }
        None => {
            let count = stop_all();
            Ok(json!({ "stopped": true, "count": count }))
        }
    }
}

/// Kills and reaps every active `hc events` subscription.
pub(crate) fn stop_all() -> usize {
    let subs: Vec<Subscription> = {
        let mut map = SUBSCRIPTIONS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.drain().map(|(_, sub)| sub).collect()
    };
    let count = subs.len();
    for sub in subs {
        sub.shutdown();
    }
    count
}
