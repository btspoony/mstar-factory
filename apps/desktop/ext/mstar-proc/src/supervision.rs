//! Tree supervision behind the bridge surface: launch, capture, termination
//! and tree state.
//!
//! A child leads its own process group (`process_group(0)`), so every signal
//! here reaches the whole tree. One reader thread per pipe applies the capture
//! bound from the first byte the child writes; the store's deeper fields are
//! borrowed from the live surface in `packages/hub/src/dsh/process.ts`:
//! `ESRCH` is the only proof of `gone`, a bounded stdio settlement reports
//! `forced`, and the exit-time group sample is taken when the leader is reaped,
//! before any reclaim.

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::os::unix::io::AsRawFd;
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::channel::{self, ChannelState};

/// The bound on bytes retained from one supervised child.
pub const OUTPUT_LIMIT_BYTES: usize = 64 * 1024 * 1024;
/// The headless one-shot's stderr window, kept as a tail.
pub const HEADLESS_STDERR_BYTES: usize = 64 * 1024;

/// How long a terminated tree may keep its stdio open before the exit settles.
const STDIO_DRAIN_MS: u64 = 250;
/// A leader that exited on its own can still leave a descendant holding its pipes.
const STDIO_EXIT_GRACE_MS: u64 = 2_000;
const GONE_TIMEOUT_MS: u64 = 2_000;
const GONE_POLL_MS: u64 = 50;

const LAUNCH_REFUSED: &str = "LAUNCH_REFUSED";
const LAUNCH_REFUSED_COPY: &str = "the child could not be started.";
const STDIN_CLOSED: &str = "STDIN_CLOSED";
const STDIN_CLOSED_COPY: &str = "the child's stdin is closed.";
const READER_EXISTS: &str = "READER_EXISTS";
const READER_EXISTS_COPY: &str = "another reader already owns this handle's streams.";
const HANDLE_UNKNOWN: &str = "HANDLE_UNKNOWN";
const HANDLE_UNKNOWN_COPY: &str = "the handle is not known to this process.";
const PROC_UNAVAILABLE: &str = "PROC_UNAVAILABLE";
const PROC_UNAVAILABLE_COPY: &str = "the process supervisor could not run.";

/// A named refusal beside fixed copy; `osCode` is set only when the OS named the
/// failure (`ENOENT` for a missing command).
struct Refusal {
    code: &'static str,
    reason: &'static str,
    os_code: Option<String>,
}

impl Refusal {
    fn new(code: &'static str, reason: &'static str) -> Self {
        Refusal {
            code,
            reason,
            os_code: None,
        }
    }

    fn with_os(code: &'static str, reason: &'static str, error: &io::Error) -> Self {
        Refusal {
            code,
            reason,
            os_code: Some(os_code_name(error)),
        }
    }

    fn json(&self) -> String {
        let mut value = json!({"status": "refused", "code": self.code, "reason": self.reason});
        if let Some(code) = &self.os_code {
            value["osCode"] = json!(code);
        }
        value.to_string()
    }
}

fn refusal_json(code: &str, reason: &str) -> String {
    json!({"status": "refused", "code": code, "reason": reason}).to_string()
}

/// The refusal for a call the bridge could not run at all.
pub fn failed() -> String {
    refusal_json(PROC_UNAVAILABLE, PROC_UNAVAILABLE_COPY)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TreeState {
    Gone,
    Alive,
    Unverified,
}

impl TreeState {
    fn as_str(self) -> &'static str {
        match self {
            TreeState::Gone => "gone",
            TreeState::Alive => "alive",
            TreeState::Unverified => "unverified",
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct TreeExit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

/// A condition variable beside a version counter: every capture append and
/// every settlement bumps it, so a waiter can sleep across both pipes and the
/// exit without owning three locks.
struct Signal {
    version: Mutex<u64>,
    cv: Condvar,
}

impl Signal {
    fn new() -> Self {
        Signal {
            version: Mutex::new(0),
            cv: Condvar::new(),
        }
    }

    fn current(&self) -> u64 {
        *lock(&self.version)
    }

    fn bump(&self) {
        let mut version = lock(&self.version);
        *version += 1;
        self.cv.notify_all();
    }

    fn wait(&self, seen: u64, timeout: Duration) -> u64 {
        let guard = lock(&self.version);
        let (guard, _) = self
            .cv
            .wait_timeout_while(guard, timeout, |version| *version == seen)
            .unwrap_or_else(|error| error.into_inner());
        *guard
    }
}

/// Incremental UTF-8 decoding: an incomplete trailing sequence is held for the
/// next call instead of being reported as a replacement character.
#[derive(Default)]
struct Decoder {
    pending: Vec<u8>,
}

impl Decoder {
    fn decode(&mut self, bytes: &[u8]) -> String {
        let mut buffer = std::mem::take(&mut self.pending);
        buffer.extend_from_slice(bytes);
        let mut out = String::with_capacity(buffer.len());
        let mut rest: &[u8] = &buffer;
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    out.push_str(text);
                    return out;
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    out.push_str(
                        std::str::from_utf8(&rest[..valid]).expect("a valid UTF-8 prefix"),
                    );
                    match error.error_len() {
                        Some(skip) => {
                            out.push('\u{FFFD}');
                            rest = &rest[valid + skip..];
                        }
                        None => {
                            self.pending = rest[valid..].to_vec();
                            return out;
                        }
                    }
                }
            }
        }
    }
}

/// A tail window can start mid-codepoint; at most three continuation bytes are
/// dropped so the retained text decodes without a leading replacement character.
pub(crate) fn tail_from_codepoint(tail: &[u8]) -> &[u8] {
    let mut start = 0;
    while start < 3 && start < tail.len() && (tail[start] & 0xc0) == 0x80 {
        start += 1;
    }
    &tail[start..]
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    /// Keep the head, up to the limit.
    Capture,
    /// Count only; nothing is kept.
    Count,
    /// Keep the last bytes, trimmed to a code-point boundary on read.
    Tail,
}

struct CaptureInner {
    bytes: Vec<u8>,
    eof: bool,
    oversized: bool,
    decoder: Decoder,
}

struct Capture {
    limit: usize,
    mode: Mode,
    signal: Arc<Signal>,
    inner: Mutex<CaptureInner>,
}

impl Capture {
    fn new(limit: usize, mode: Mode, signal: Arc<Signal>) -> Self {
        Capture {
            limit,
            mode,
            signal,
            inner: Mutex::new(CaptureInner {
                bytes: Vec::new(),
                eof: false,
                oversized: false,
                decoder: Decoder::default(),
            }),
        }
    }

    /// Appends one chunk; answers whether stdout crossed its bound. The bound is
    /// on the bytes the child wrote, applied before any reader asks for output.
    fn append(&self, chunk: &[u8]) -> bool {
        let mut inner = lock(&self.inner);
        let mut overflowed = false;
        match self.mode {
            Mode::Count => {}
            Mode::Capture => {
                let room = self.limit.saturating_sub(inner.bytes.len());
                if chunk.len() > room {
                    inner.bytes.extend_from_slice(&chunk[..room]);
                    inner.oversized = true;
                    overflowed = true;
                } else {
                    inner.bytes.extend_from_slice(chunk);
                }
            }
            Mode::Tail => {
                if self.limit > 0 {
                    inner.bytes.extend_from_slice(chunk);
                    if inner.bytes.len() > self.limit {
                        let excess = inner.bytes.len() - self.limit;
                        inner.bytes.drain(..excess);
                    }
                }
            }
        }
        drop(inner);
        self.signal.bump();
        overflowed
    }

    fn finish(&self) {
        lock(&self.inner).eof = true;
        self.signal.bump();
    }

    fn eof(&self) -> bool {
        lock(&self.inner).eof
    }

    fn oversized(&self) -> bool {
        lock(&self.inner).oversized
    }

    fn has_bytes(&self) -> bool {
        !lock(&self.inner).bytes.is_empty()
    }

    fn take_text(&self) -> String {
        let mut inner = lock(&self.inner);
        let bytes = std::mem::take(&mut inner.bytes);
        let bytes = if self.mode == Mode::Tail {
            tail_from_codepoint(&bytes).to_vec()
        } else {
            bytes
        };
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn take_decoded(&self) -> String {
        let mut inner = lock(&self.inner);
        let bytes = std::mem::take(&mut inner.bytes);
        let bytes = if self.mode == Mode::Tail {
            tail_from_codepoint(&bytes).to_vec()
        } else {
            bytes
        };
        let mut decoder = std::mem::take(&mut inner.decoder);
        let out = decoder.decode(&bytes);
        inner.decoder = decoder;
        out
    }
}

#[derive(Clone, Copy, Debug)]
struct ExitSnapshot {
    exit: TreeExit,
    exited_observed: bool,
    forced: bool,
    descendants_at_leader_exit: TreeState,
}

struct ExitState {
    settled: bool,
    status: Option<TreeExit>,
    last_status: Option<TreeExit>,
    exited_observed: bool,
    forced: bool,
    descendants_at_leader_exit: TreeState,
}

impl Default for ExitState {
    fn default() -> Self {
        ExitState {
            settled: false,
            status: None,
            last_status: None,
            exited_observed: false,
            forced: false,
            descendants_at_leader_exit: TreeState::Gone,
        }
    }
}

struct Core {
    pid: i32,
    signal: Arc<Signal>,
    stdin: Mutex<Option<ChildStdin>>,
    exit: Mutex<ExitState>,
    /// The application's end of the private channel, closed with the tree.
    channel: Mutex<Option<Arc<ChannelState>>>,
    /// The caller asked to terminate this tree; its handle is retired at exit.
    terminated: AtomicBool,
}

impl Core {
    fn settle_channel(&self) {
        if let Some(channel) = lock(&self.channel).take() {
            channel.release_after(Duration::from_millis(channel::CHANNEL_SETTLE_DRAIN_MS));
        }
    }

    fn abort_channel(&self) {
        if let Some(channel) = lock(&self.channel).take() {
            channel.close();
        }
    }

    fn is_settled(&self) -> bool {
        lock(&self.exit).settled
    }

    fn snapshot(&self) -> Option<ExitSnapshot> {
        let state = lock(&self.exit);
        if !state.settled {
            return None;
        }
        Some(ExitSnapshot {
            exit: state.status.unwrap_or(TreeExit {
                code: None,
                signal: None,
            }),
            exited_observed: state.exited_observed,
            forced: state.forced,
            descendants_at_leader_exit: state.descendants_at_leader_exit,
        })
    }

    /// Waits for a settlement, or until `timeout` expires. `None` waits forever.
    fn wait_settled(&self, timeout: Option<Duration>) -> Option<ExitSnapshot> {
        let deadline = timeout.map(|duration| Instant::now() + duration);
        loop {
            if let Some(snapshot) = self.snapshot() {
                return Some(snapshot);
            }
            let remaining = match deadline {
                None => Duration::from_millis(100),
                Some(deadline) => {
                    let remaining = deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero() {
                        return None;
                    }
                    remaining.min(Duration::from_millis(100))
                }
            };
            let seen = self.signal.current();
            if let Some(snapshot) = self.snapshot() {
                return Some(snapshot);
            }
            self.signal.wait(seen, remaining);
        }
    }

    /// First settlement wins: a termination's bounded release can land before
    /// the waiter's grace, and the elapsed record keeps the exit it saw.
    fn settle(&self, status: Option<TreeExit>, exited_observed: bool, forced: bool) {
        let mut state = lock(&self.exit);
        if state.settled {
            if exited_observed {
                state.exited_observed = true;
            }
            return;
        }
        let last = state.last_status;
        state.settled = true;
        state.status = Some(status.or(last).unwrap_or(TreeExit {
            code: None,
            signal: None,
        }));
        state.exited_observed = state.exited_observed || exited_observed;
        state.forced = forced;
        drop(state);
        self.settle_channel();
        self.signal.bump();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReaderKind {
    Collect,
    Read,
}

struct Handle {
    core: Arc<Core>,
    stdout: Arc<Capture>,
    stderr: Arc<Capture>,
    reader: Mutex<Option<ReaderKind>>,
}

static HANDLES: LazyLock<Mutex<HashMap<String, Arc<Handle>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// A live handle beyond this many is kept only while its tree may still be
/// observed: the oldest terminated, settled handle is retired first, so a host
/// that repeatedly cancels runs cannot accumulate captures without bound.
pub(crate) const MAX_LIVE_HANDLES: usize = 64;

static LIVE_ORDER: LazyLock<Mutex<VecDeque<String>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

static NEXT_HANDLE: AtomicU64 = AtomicU64::new(1);

fn register(handle: Arc<Handle>) -> String {
    let id = format!(
        "{}-{}",
        handle.core.pid,
        NEXT_HANDLE.fetch_add(1, Ordering::SeqCst)
    );
    lock(&HANDLES).insert(id.clone(), handle);
    lock(&LIVE_ORDER).push_back(id.clone());
    prune_live();
    id
}

fn lookup(handle: &str) -> Option<Arc<Handle>> {
    lock(&HANDLES).get(handle).cloned()
}

struct Retired {
    reader: Option<ReaderKind>,
    exit: Option<TreeExit>,
    /// The tree's collected answer, kept only when no reader claimed the pipes,
    /// so a late collect still sees the output an eviction retired.
    answer: Option<Value>,
}

/// Retired handle ids with the facts a late call can still answer; bounded so a
/// long-lived host does not accumulate one per launch.
const RETIRED_HANDLES: usize = 256;
/// Total stdout/stderr bytes retained across retired answers.
const RETIRED_ANSWER_BYTES: usize = 64 * 1024 * 1024;

static RETIRED: LazyLock<Mutex<VecDeque<(String, Retired)>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

fn answer_bytes(answer: &Value) -> usize {
    let stdout = answer
        .get("stdout")
        .and_then(Value::as_str)
        .map_or(0, str::len);
    let stderr = answer
        .get("stderr")
        .and_then(Value::as_str)
        .map_or(0, str::len);
    stdout + stderr
}

/// The `Collected` shape without the reclaim `collect` performs; used when a
/// handle is retired outside `collect`.
fn collected_snapshot(handle: &Handle, snapshot: ExitSnapshot) -> Value {
    json!({
        "exit": exit_json(snapshot.exit),
        "stdout": handle.stdout.take_text(),
        "stderr": handle.stderr.take_text(),
        "stdoutOversized": handle.stdout.oversized(),
        "forced": snapshot.forced,
        "exitedObserved": snapshot.exited_observed,
        "aborted": false,
        "descendants": group_state(handle.core.pid).as_str(),
        "descendantsBeforeReclaim": snapshot.descendants_at_leader_exit.as_str(),
    })
}

/// Retires a handle with the facts a late call can still answer. An unclaimed
/// handle keeps its collected answer (a bounded total), so evicting or
/// observing it never loses output; a claimed one has been read already.
fn retire(id: &str, handle: &Arc<Handle>) {
    let reader = *lock(&handle.reader);
    let snapshot = handle.core.snapshot();
    let answer = if reader.is_none() {
        snapshot.map(|snapshot| collected_snapshot(handle, snapshot))
    } else {
        None
    };
    let entry = Retired {
        reader,
        exit: snapshot.map(|snapshot| snapshot.exit),
        answer,
    };
    lock(&HANDLES).remove(id);
    lock(&LIVE_ORDER).retain(|key| key != id);
    let mut retired = lock(&RETIRED);
    if retired.iter().any(|(key, _)| key == id) {
        return;
    }
    retired.push_back((id.to_owned(), entry));
    while retired.len() > RETIRED_HANDLES {
        retired.pop_front();
    }
    let mut total: usize = retired
        .iter()
        .map(|(_, entry)| entry.answer.as_ref().map_or(0, answer_bytes))
        .sum();
    while total > RETIRED_ANSWER_BYTES {
        let Some((_, entry)) = retired.iter_mut().find(|(_, entry)| entry.answer.is_some()) else {
            break;
        };
        if let Some(answer) = entry.answer.take() {
            total = total.saturating_sub(answer_bytes(&answer));
        }
    }
}

/// Removes a handle no caller can address again (the one-shot `exec`), without
/// a tombstone or a retained answer.
fn forget(id: &str) {
    lock(&HANDLES).remove(id);
    lock(&LIVE_ORDER).retain(|key| key != id);
}

/// Retires the oldest terminated, settled handles until the live map is within
/// its capacity. A live process is never evicted.
fn prune_live() {
    let candidates: Vec<String> = lock(&LIVE_ORDER).iter().cloned().collect();
    for id in candidates {
        if lock(&HANDLES).len() <= MAX_LIVE_HANDLES {
            return;
        }
        let Some(handle) = lookup(&id) else {
            continue;
        };
        if handle.core.terminated.load(Ordering::SeqCst) && handle.core.is_settled() {
            retire(&id, &handle);
        }
    }
}

fn retired_reader(id: &str) -> Option<Option<ReaderKind>> {
    lock(&RETIRED)
        .iter()
        .find(|(key, _)| key == id)
        .map(|(_, entry)| entry.reader)
}

fn has_retired(id: &str) -> bool {
    retired_reader(id).is_some()
}

fn retired_exit(id: &str) -> Option<TreeExit> {
    lock(&RETIRED)
        .iter()
        .find(|(key, _)| key == id)
        .and_then(|(_, entry)| entry.exit)
}

fn take_retired_answer(id: &str) -> Option<Value> {
    let mut retired = lock(&RETIRED);
    let entry = retired.iter_mut().find(|(key, _)| key == id)?;
    if entry.1.reader.is_some() {
        return None;
    }
    entry.1.answer.take()
}

/// Whether an id is still live; tests use it to prove a consumed handle is released.
#[cfg(test)]
pub(crate) fn handle_registered(id: &str) -> bool {
    lock(&HANDLES).contains_key(id)
}

/// Whether stdout already holds bytes; tests wait on the child's own output
/// instead of a wall clock before terminating it.
#[cfg(test)]
pub(crate) fn stdout_waiting(id: &str) -> bool {
    lookup(id).is_some_and(|state| state.stdout.has_bytes())
}

/// Whether the tree has settled; tests wait on it before exercising eviction.
#[cfg(test)]
pub(crate) fn handle_settled(id: &str) -> bool {
    lookup(id).is_some_and(|state| state.core.is_settled())
}

fn claim(handle: &Handle, kind: ReaderKind) -> bool {
    let mut reader = lock(&handle.reader);
    match *reader {
        None => {
            *reader = Some(kind);
            true
        }
        Some(current) => current == kind,
    }
}

fn raw_kill(pid: i32, signal: i32) -> io::Result<()> {
    let result = unsafe { libc::kill(pid, signal) };
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

fn os_code_name(error: &io::Error) -> String {
    match error.raw_os_error() {
        Some(code) if code == libc::ENOENT => "ENOENT".to_owned(),
        Some(code) if code == libc::EACCES => "EACCES".to_owned(),
        Some(code) if code == libc::EPERM => "EPERM".to_owned(),
        Some(code) if code == libc::ENOEXEC => "ENOEXEC".to_owned(),
        Some(code) if code == libc::ENOTDIR => "ENOTDIR".to_owned(),
        Some(code) if code == libc::ELOOP => "ELOOP".to_owned(),
        Some(code) => format!("E{code}"),
        None => "EUNKNOWN".to_owned(),
    }
}

/// Probes a group through an injectable kill seam: a refused probe is
/// `unverified`, never assumed gone.
pub(crate) fn group_state_with<F>(pgid: i32, kill: F) -> TreeState
where
    F: Fn(i32) -> io::Result<()>,
{
    if pgid <= 0 {
        return TreeState::Gone;
    }
    match kill(-pgid) {
        Ok(()) => TreeState::Alive,
        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => TreeState::Gone,
        Err(_) => TreeState::Unverified,
    }
}

fn group_state(pgid: i32) -> TreeState {
    group_state_with(pgid, |pid| raw_kill(pid, 0))
}

fn signal_number(name: Option<&str>) -> i32 {
    match name {
        Some("SIGTERM") => libc::SIGTERM,
        Some("SIGINT") => libc::SIGINT,
        _ => libc::SIGKILL,
    }
}

fn signal_name(signal: Option<i32>) -> Value {
    match signal {
        Some(value) if value == libc::SIGKILL => json!("SIGKILL"),
        Some(value) if value == libc::SIGTERM => json!("SIGTERM"),
        Some(value) if value == libc::SIGINT => json!("SIGINT"),
        Some(value) => json!(format!("SIG{value}")),
        None => Value::Null,
    }
}

fn tree_exit(status: ExitStatus) -> TreeExit {
    TreeExit {
        code: status.code(),
        signal: status.signal(),
    }
}

fn exit_json(exit: TreeExit) -> Value {
    json!({"code": exit.code, "signal": signal_name(exit.signal)})
}

/// Terminates the whole tree: a POSIX group signal, `ESRCH` meaning already
/// gone, any other refusal falling back to the leader. A bounded release
/// follows, so an escaped descendant holding the pipes cannot keep the exit open.
fn terminate_core(core: &Arc<Core>, signal: i32) {
    // The channel closes with the tree, even when the group is already gone.
    core.abort_channel();
    if core.pid <= 0 {
        return;
    }
    match raw_kill(-core.pid, signal) {
        Ok(()) => {}
        Err(error) if error.raw_os_error() == Some(libc::ESRCH) => return,
        Err(_) => {
            let _ = raw_kill(core.pid, signal);
        }
    }
    spawn_force_close(core.clone(), Duration::from_millis(STDIO_DRAIN_MS));
}

fn spawn_force_close(core: Arc<Core>, grace: Duration) {
    std::thread::Builder::new()
        .name("mstar-proc-drain".into())
        .spawn(move || {
            let deadline = Instant::now() + grace;
            loop {
                if core.is_settled() {
                    return;
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let seen = core.signal.current();
                if core.is_settled() {
                    return;
                }
                core.signal
                    .wait(seen, remaining.min(Duration::from_millis(20)));
            }
            if !core.is_settled() {
                core.settle(None, false, true);
            }
        })
        .ok();
}

fn spawn_deadline(core: Arc<Core>, deadline_ms: u64) {
    std::thread::Builder::new()
        .name("mstar-proc-deadline".into())
        .spawn(move || {
            let deadline = Instant::now() + Duration::from_millis(deadline_ms);
            loop {
                if core.is_settled() {
                    return;
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let seen = core.signal.current();
                if core.is_settled() {
                    return;
                }
                core.signal
                    .wait(seen, remaining.min(Duration::from_millis(20)));
            }
            if core.is_settled() {
                return;
            }
            terminate_core(&core, libc::SIGKILL);
        })
        .ok();
}

fn spawn_reader(
    mut pipe: Option<impl Read + Send + 'static>,
    capture: Arc<Capture>,
    core: Arc<Core>,
    terminate_on_overflow: bool,
) {
    std::thread::Builder::new()
        .name("mstar-proc-reader".into())
        .spawn(move || {
            if let Some(mut pipe) = pipe.take() {
                let mut buffer = [0u8; 64 * 1024];
                loop {
                    match pipe.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(n) => {
                            // Keep draining after an overflow: the tree is being
                            // killed, and an early close would let the child die
                            // on SIGPIPE instead of the termination it was given.
                            if capture.append(&buffer[..n]) && terminate_on_overflow {
                                terminate_core(&core, libc::SIGKILL);
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(_) => break,
                    }
                }
            }
            capture.finish();
        })
        .ok();
}

fn spawn_waiter(mut child: Child, core: Arc<Core>, stdout: Arc<Capture>, stderr: Arc<Capture>) {
    std::thread::Builder::new()
        .name("mstar-proc-waiter".into())
        .spawn(move || {
            let status = child.wait().ok();
            let exit = status.map(tree_exit).unwrap_or(TreeExit {
                code: None,
                signal: None,
            });
            // The leader was the run's reader: no further stdin write can
            // complete, and an escaped descendant must not keep the write open.
            drop(lock(&core.stdin).take());
            // The OS reaped the leader here; the group now proves only its
            // descendants, so this sample cannot be taken later.
            let group = group_state(core.pid);
            {
                let mut state = lock(&core.exit);
                state.last_status = Some(exit);
                state.exited_observed = true;
                state.descendants_at_leader_exit = group;
            }
            core.signal.bump();

            let deadline = Instant::now() + Duration::from_millis(STDIO_EXIT_GRACE_MS);
            loop {
                if stdout.eof() && stderr.eof() {
                    core.settle(Some(exit), true, false);
                    return;
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    break;
                }
                let seen = core.signal.current();
                if stdout.eof() && stderr.eof() {
                    core.settle(Some(exit), true, false);
                    return;
                }
                core.signal
                    .wait(seen, remaining.min(Duration::from_millis(20)));
            }
            core.settle(Some(exit), true, true);
        })
        .ok();
}

struct Limits {
    stdout_bytes: usize,
    stderr_bytes: usize,
    stdout_mode: Mode,
    stderr_mode: Mode,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            stdout_bytes: OUTPUT_LIMIT_BYTES,
            stderr_bytes: HEADLESS_STDERR_BYTES,
            stdout_mode: Mode::Capture,
            stderr_mode: Mode::Tail,
        }
    }
}

fn parse_limits(value: Option<&Value>) -> Result<Limits, Refusal> {
    let default = Limits::default();
    let Some(value) = value else {
        return Ok(default);
    };
    let Some(object) = value.as_object() else {
        return Err(Refusal::new(
            LAUNCH_REFUSED,
            "the request's limits are not an object.",
        ));
    };
    let bytes = |name: &str, fallback: usize| -> usize {
        object
            .get(name)
            .and_then(Value::as_u64)
            .map(|count| count as usize)
            .unwrap_or(fallback)
    };
    let mode = |name: &str, count: &str, tail: &str, fallback: Mode| -> Mode {
        match object.get(name).and_then(Value::as_str) {
            Some(value) if value == count => Mode::Count,
            Some(value) if value == tail => Mode::Tail,
            Some("capture") | Some("head") => Mode::Capture,
            _ => fallback,
        }
    };
    Ok(Limits {
        stdout_bytes: bytes("stdoutBytes", default.stdout_bytes),
        stderr_bytes: bytes("stderrBytes", default.stderr_bytes),
        stdout_mode: mode("stdoutMode", "count", "tail", default.stdout_mode),
        stderr_mode: mode("stderrMode", "count", "tail", default.stderr_mode),
    })
}

fn string_array(value: Option<&Value>) -> Result<Vec<String>, Refusal> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let Some(array) = value.as_array() else {
        return Err(Refusal::new(
            LAUNCH_REFUSED,
            "the request's args are not an array.",
        ));
    };
    array
        .iter()
        .map(|item| {
            item.as_str()
                .map(str::to_owned)
                .ok_or_else(|| Refusal::new(LAUNCH_REFUSED, "the request's args are not strings."))
        })
        .collect()
}

fn spawn(value: &Value) -> Result<(String, Arc<Handle>, Option<String>), Refusal> {
    let command = value
        .get("command")
        .and_then(Value::as_str)
        .ok_or_else(|| Refusal::new(LAUNCH_REFUSED, "the request names no command."))?;
    let args = string_array(value.get("args"))?;

    let mut command_line = Command::new(command);
    command_line.args(&args);
    // Exactly the caller's environment: the application's is never inherited.
    command_line.env_clear();
    if let Some(env) = value.get("env") {
        let Some(object) = env.as_object() else {
            return Err(Refusal::new(
                LAUNCH_REFUSED,
                "the request's env is not an object.",
            ));
        };
        for (name, entry) in object {
            let Some(entry) = entry.as_str() else {
                return Err(Refusal::new(
                    LAUNCH_REFUSED,
                    "the request's env values are not strings.",
                ));
            };
            command_line.env(name, entry);
        }
    }
    if let Some(cwd) = value.get("cwd").and_then(Value::as_str) {
        command_line.current_dir(cwd);
    }
    let stdin = value.get("stdin").and_then(Value::as_bool).unwrap_or(false);
    command_line.stdin(if stdin { Stdio::piped() } else { Stdio::null() });
    command_line.stdout(Stdio::piped());
    command_line.stderr(Stdio::piped());
    // A child leads its own group on POSIX, as `detached` does today.
    command_line.process_group(0);

    let deadline_ms = value.get("deadlineMs").and_then(Value::as_u64).unwrap_or(0);
    let limits = parse_limits(value.get("limits"))?;

    let channel_requested = value
        .get("channel")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut channel_ends = None;
    if channel_requested {
        let (parent, child_end) = UnixStream::pair()
            .map_err(|error| Refusal::with_os(LAUNCH_REFUSED, LAUNCH_REFUSED_COPY, &error))?;
        let child_fd = child_end.as_raw_fd();
        // The child gets the channel end as descriptor 3. This runs after the
        // standard descriptors are installed and before exec; no allocation here.
        unsafe {
            command_line.pre_exec(move || {
                if child_fd != 3 && libc::dup2(child_fd, 3) < 0 {
                    return Err(io::Error::last_os_error());
                }
                let flags = libc::fcntl(3, libc::F_GETFD);
                if flags < 0 {
                    return Err(io::Error::last_os_error());
                }
                if libc::fcntl(3, libc::F_SETFD, flags & !libc::FD_CLOEXEC) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        channel_ends = Some((parent, child_end));
    }

    let mut child = command_line
        .spawn()
        .map_err(|error| Refusal::with_os(LAUNCH_REFUSED, LAUNCH_REFUSED_COPY, &error))?;
    let pid = i32::try_from(child.id()).unwrap_or(0);
    let signal = Arc::new(Signal::new());
    let core = Arc::new(Core {
        pid,
        signal: signal.clone(),
        stdin: Mutex::new(child.stdin.take()),
        exit: Mutex::new(ExitState::default()),
        channel: Mutex::new(None),
        terminated: AtomicBool::new(false),
    });
    let stdout = Arc::new(Capture::new(
        limits.stdout_bytes,
        limits.stdout_mode,
        signal.clone(),
    ));
    let stderr = Arc::new(Capture::new(
        limits.stderr_bytes,
        limits.stderr_mode,
        signal,
    ));
    let handle = Arc::new(Handle {
        core: core.clone(),
        stdout: stdout.clone(),
        stderr: stderr.clone(),
        reader: Mutex::new(None),
    });

    spawn_reader(child.stdout.take(), stdout.clone(), core.clone(), true);
    spawn_reader(child.stderr.take(), stderr.clone(), core.clone(), false);
    spawn_waiter(child, core.clone(), stdout, stderr);
    if deadline_ms > 0 {
        spawn_deadline(core.clone(), deadline_ms);
    }

    let mut channel_id = None;
    if let Some((parent, child_end)) = channel_ends {
        // The parent must not hold the child's end, or its read side never sees EOF.
        drop(child_end);
        let channel_state = Arc::new(ChannelState::new(parent));
        *lock(&core.channel) = Some(channel_state.clone());
        channel_id = Some(channel::register(channel_state));
    }

    let id = register(handle.clone());
    Ok((id, handle, channel_id))
}

pub fn launch(request: &str) -> String {
    let Ok(value) = serde_json::from_str::<Value>(request) else {
        return refusal_json(LAUNCH_REFUSED, "the request is not JSON text.");
    };
    match spawn(&value) {
        Ok((handle, state, channel)) => {
            let mut answer = json!({"status": "launched", "handle": handle, "pid": state.core.pid});
            if let Some(channel) = channel {
                answer["channel"] = json!(channel);
            }
            answer.to_string()
        }
        Err(refusal) => refusal.json(),
    }
}

pub fn collect(handle: &str) -> String {
    let Some(state) = lookup(handle) else {
        let Some(reader) = retired_reader(handle) else {
            return refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY);
        };
        if reader.is_some() {
            return refusal_json(READER_EXISTS, READER_EXISTS_COPY);
        }
        return match take_retired_answer(handle) {
            Some(answer) => answer.to_string(),
            None => refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY),
        };
    };
    if !claim(&state, ReaderKind::Collect) {
        return refusal_json(READER_EXISTS, READER_EXISTS_COPY);
    }
    let answer = collect_value(&state);
    let text = answer.to_string();
    retire(handle, &state);
    text
}

fn collect_value(state: &Arc<Handle>) -> Value {
    let snapshot = state.core.wait_settled(None);
    let before = snapshot
        .map(|snapshot| snapshot.descendants_at_leader_exit)
        .unwrap_or(TreeState::Gone);
    let mut group = group_state(state.core.pid);
    if group != TreeState::Gone {
        // A descendant that outlived its leader is still ours to reap once.
        terminate_core(&state.core, libc::SIGKILL);
        group = poll_gone(state.core.pid, GONE_TIMEOUT_MS, GONE_POLL_MS);
    }
    let exit = snapshot.map(|snapshot| snapshot.exit).unwrap_or(TreeExit {
        code: None,
        signal: None,
    });
    json!({
        "exit": exit_json(exit),
        "stdout": state.stdout.take_text(),
        "stderr": state.stderr.take_text(),
        "stdoutOversized": state.stdout.oversized(),
        "forced": snapshot.map(|snapshot| snapshot.forced).unwrap_or(false),
        "exitedObserved": snapshot.map(|snapshot| snapshot.exited_observed).unwrap_or(false),
        "aborted": false,
        "descendants": group.as_str(),
        "descendantsBeforeReclaim": before.as_str(),
    })
}

pub fn read(handle: &str, options: Option<&str>) -> String {
    let Some(state) = lookup(handle) else {
        let Some(reader) = retired_reader(handle) else {
            return refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY);
        };
        if reader.is_some() {
            return refusal_json(READER_EXISTS, READER_EXISTS_COPY);
        }
        return match take_retired_answer(handle) {
            Some(answer) => json!({
                "stdout": answer.get("stdout").cloned().unwrap_or_else(|| json!("")),
                "stderr": answer.get("stderr").cloned().unwrap_or_else(|| json!("")),
                "eof": true,
                "stdoutOversized": answer.get("stdoutOversized").cloned().unwrap_or_else(|| json!(false)),
            })
            .to_string(),
            None => refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY),
        };
    };
    if !claim(&state, ReaderKind::Read) {
        return refusal_json(READER_EXISTS, READER_EXISTS_COPY);
    }
    let timeout_ms = options
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|value| value.get("timeoutMs").and_then(Value::as_u64))
        .unwrap_or(0);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if state.stdout.has_bytes() || state.stderr.has_bytes() || state.core.is_settled() {
            break;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        let seen = state.core.signal.current();
        if state.stdout.has_bytes() || state.stderr.has_bytes() || state.core.is_settled() {
            break;
        }
        state
            .core
            .signal
            .wait(seen, remaining.min(Duration::from_millis(20)));
    }
    let stdout = state.stdout.take_decoded();
    let stderr = state.stderr.take_decoded();
    let eof = state.core.is_settled() && !state.stdout.has_bytes() && !state.stderr.has_bytes();
    json!({
        "stdout": stdout,
        "stderr": stderr,
        "eof": eof,
        "stdoutOversized": state.stdout.oversized(),
    })
    .to_string()
}

pub fn write_stdin(handle: &str, text: &str) -> String {
    let Some(state) = lookup(handle) else {
        return refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY);
    };
    let mut slot = lock(&state.core.stdin);
    let Some(mut stdin) = slot.take() else {
        return refusal_json(STDIN_CLOSED, STDIN_CLOSED_COPY);
    };
    match stdin.write_all(text.as_bytes()).and_then(|_| stdin.flush()) {
        Ok(()) => {
            *slot = Some(stdin);
            json!({"written": text.len()}).to_string()
        }
        Err(_) => refusal_json(STDIN_CLOSED, STDIN_CLOSED_COPY),
    }
}

pub fn end_stdin(handle: &str) -> String {
    let Some(state) = lookup(handle) else {
        return refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY);
    };
    drop(lock(&state.core.stdin).take());
    json!({}).to_string()
}

pub fn exited(handle: &str) -> String {
    let Some(state) = lookup(handle) else {
        if let Some(exit) = retired_exit(handle) {
            return exit_json(exit).to_string();
        }
        return refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY);
    };
    let snapshot = state.core.wait_settled(None);
    let exit = snapshot.map(|snapshot| snapshot.exit).unwrap_or(TreeExit {
        code: None,
        signal: None,
    });
    // A terminated tree is finished once its exit is observed: the exit stays
    // answerable and, until a reader claims it, so does the captured output.
    if snapshot.is_some() && state.core.terminated.load(Ordering::SeqCst) {
        retire(handle, &state);
    }
    exit_json(exit).to_string()
}

pub fn terminate(handle: &str, signal: Option<&str>) -> String {
    let Some(state) = lookup(handle) else {
        if has_retired(handle) {
            return json!({}).to_string();
        }
        return refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY);
    };
    state.core.terminated.store(true, Ordering::SeqCst);
    // Retirement waits for an observable event (collect, exited, awaitExit,
    // terminateAndReclaim) or the bounded live-handle eviction of an abandoned
    // terminated run: a sequential terminate then collect keeps its captured
    // output instead of racing a timer.
    terminate_core(&state.core, signal_number(signal));
    json!({}).to_string()
}

pub fn tree_state(pgid: i32) -> String {
    json!({"state": group_state(pgid).as_str()}).to_string()
}

fn poll_gone(pgid: i32, timeout_ms: u64, poll_ms: u64) -> TreeState {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let poll = Duration::from_millis(poll_ms.max(1));
    loop {
        let state = group_state(pgid);
        if state == TreeState::Gone {
            return state;
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return state;
        }
        std::thread::sleep(poll.min(remaining));
    }
}

pub fn await_tree_gone(pgid: i32, options: Option<&str>) -> String {
    let value = options.and_then(|raw| serde_json::from_str::<Value>(raw).ok());
    let timeout_ms = value
        .as_ref()
        .and_then(|value| value.get("timeoutMs"))
        .and_then(Value::as_u64)
        .unwrap_or(GONE_TIMEOUT_MS);
    let poll_ms = value
        .as_ref()
        .and_then(|value| value.get("pollMs"))
        .and_then(Value::as_u64)
        .unwrap_or(GONE_POLL_MS);
    json!({"state": poll_gone(pgid, timeout_ms, poll_ms).as_str()}).to_string()
}

pub fn terminate_and_reclaim(handle: &str) -> String {
    let Some(state) = lookup(handle) else {
        return refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY);
    };
    // terminateAndReclaim closes the channel even when the group is already gone.
    state.core.abort_channel();
    // The initial observation is final: a group already released may be reused,
    // so a gone group is awaited, never re-probed or signalled.
    if group_state(state.core.pid) == TreeState::Gone {
        let _ = state.core.wait_settled(None);
        retire(handle, &state);
        return json!({"state": TreeState::Gone.as_str()}).to_string();
    }
    terminate_core(&state.core, libc::SIGKILL);
    let _ = state.core.wait_settled(None);
    let mut group = poll_gone(state.core.pid, GONE_TIMEOUT_MS, GONE_POLL_MS);
    if group != TreeState::Gone {
        terminate_core(&state.core, libc::SIGKILL);
        group = poll_gone(state.core.pid, GONE_TIMEOUT_MS, GONE_POLL_MS);
    }
    // A survivor stays addressable so the caller can retry the reclaim.
    if group == TreeState::Gone {
        retire(handle, &state);
    }
    json!({"state": group.as_str()}).to_string()
}

pub fn await_exit(handle: &str, wait: &str) -> String {
    let Some(state) = lookup(handle) else {
        return refusal_json(HANDLE_UNKNOWN, HANDLE_UNKNOWN_COPY);
    };
    let value = serde_json::from_str::<Value>(wait).unwrap_or(Value::Null);
    let exit_ms = value
        .get("exitMs")
        .and_then(Value::as_u64)
        .unwrap_or(GONE_TIMEOUT_MS);
    let kill_ms = value
        .get("killMs")
        .and_then(Value::as_u64)
        .unwrap_or(GONE_TIMEOUT_MS);

    if let Some(snapshot) = state
        .core
        .wait_settled(Some(Duration::from_millis(exit_ms)))
    {
        let answer = exit_result(snapshot, false);
        retire(handle, &state);
        return answer;
    }
    terminate_core(&state.core, libc::SIGKILL);
    if let Some(snapshot) = state
        .core
        .wait_settled(Some(Duration::from_millis(kill_ms)))
    {
        let answer = exit_result(snapshot, true);
        retire(handle, &state);
        return answer;
    }
    json!({
        "code": null,
        "signal": null,
        "escalated": true,
        "forced": state.core.snapshot().map(|snapshot| snapshot.forced).unwrap_or(false),
    })
    .to_string()
}

fn exit_result(snapshot: ExitSnapshot, escalated: bool) -> String {
    json!({
        "code": snapshot.exit.code,
        "signal": signal_name(snapshot.exit.signal),
        "escalated": escalated,
        "forced": snapshot.forced,
    })
    .to_string()
}

pub fn exec(request: &str) -> String {
    let Ok(value) = serde_json::from_str::<Value>(request) else {
        return refusal_json(LAUNCH_REFUSED, "the request is not JSON text.");
    };
    let (id, state, _) = match spawn(&value) {
        Ok(spawned) => spawned,
        Err(refusal) => return refusal.json(),
    };
    let collected = collect_value(&state);
    let answer = json!({
        "exit": collected["exit"],
        "stdout": collected["stdout"],
        "stderr": collected["stderr"],
    })
    .to_string();
    forget(&id);
    answer
}

pub fn pid() -> String {
    json!({"pid": std::process::id()}).to_string()
}

pub fn now_ns() -> String {
    // The system's monotonic clock: the same base as a Node child's
    // `process.hrtime.bigint()`, so P43 can compare landing times across processes.
    let mut reading = libc::timespec {
        tv_sec: 0,
        tv_nsec: 0,
    };
    let result = unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut reading) };
    let nanos: u128 = if result == 0 {
        (reading.tv_sec as u128) * 1_000_000_000 + (reading.tv_nsec as u128)
    } else {
        0
    };
    json!({"nowNs": nanos.to_string()}).to_string()
}

pub fn cwd() -> String {
    let cwd = std::env::current_dir()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_default();
    json!({"cwd": cwd}).to_string()
}
