//! The desktop host's native boundary for the autonomous factory: an opaque nshm of its own in
//! `nsh.json` `"dependencies"` (`factory-exec`).
//!
//! It owns three things TSX cannot reach: mounting a local Git repository by opaque handle,
//! managing the locked A-24 worktrees anchored beside that repository, and driving `hc` workers
//! with the closed seven-label set. There is no generic `exec`, no shell, no arbitrary file
//! read or write; every answer is JSON text (`{ ok: true, value } | { ok: false, code }`) and
//! every failure is one of the closed seventeen codes in [`error`].
//!
//! Every process and disk call runs off the engine thread ([`off_thread`]) so the console keeps
//! painting.

use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;

use nsh_core::prelude::*;
use serde_json::{Map, Value, json};

mod error;
mod events;
mod hc;
mod mstar_cli;
mod repo;
mod watch;
mod worktree;

#[cfg(test)]
mod tests;

pub(crate) use error::{Code, Outcome};

#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
pub(crate) const O_NOFOLLOW: i32 = 0x0100;
#[cfg(any(target_os = "linux", target_os = "android"))]
pub(crate) const O_NOFOLLOW: i32 = 0o400000;

/// Output bounds: `worktree_status` 256 KiB, `diff_summary`/`read_worker`/`send_to_worker` 64 KiB.
pub(crate) const LIMIT_STATUS: usize = 256 * 1024;
pub(crate) const LIMIT_DIFF: usize = 64 * 1024;
pub(crate) const LIMIT_READ: usize = 64 * 1024;
pub(crate) const LIMIT_SEND: usize = 64 * 1024;

/// What the nshm exports to TSX, imported from `factory-exec`.
#[native_module("factory-exec")]
fn native(registry: &mut Registry) {
    registry.module::<FactoryExec>();
}

/// The opaque repository, worktree and worker boundary.
#[module]
pub struct FactoryExec;

#[module]
impl FactoryExec {
    /// Mounts a local Git repository: `{ repoHandle, displayName, defaultBranch, ignoresMstar,
    /// headCommit }`.
    pub async fn attach_repo(repo_path: String) -> String {
        off(move || repo::attach(&repo_path)).await
    }

    /// Re-validates persisted mounts after a restart: `{ results: [{ repoHandle, status, ... }] }`.
    pub async fn rehydrate_repos(entries_json: String) -> String {
        off(move || repo::rehydrate(&entries_json)).await
    }

    /// Re-validates one mounted repository and answers its attach shape.
    pub async fn verify_repo(repo_handle: String) -> String {
        off(move || repo::verify(&repo_handle)).await
    }

    /// Removes a mount: `{ detached: true }`.
    pub async fn detach_repo(repo_handle: String) -> String {
        off(move || repo::detach(&repo_handle)).await
    }

    /// Creates one locked worktree under the repository's anchor and answers its opaque handle,
    /// branch, base HEAD and directory identity.
    pub async fn create_worktree(request_json: String) -> String {
        off(move || worktree::create(&request_json)).await
    }

    /// Re-attaches one existing anchored worktree after a restart, verifying registration,
    /// branch and lock reason.
    pub async fn open_worktree(request_json: String) -> String {
        off(move || worktree::open(&request_json)).await
    }

    /// Bounded `git status --porcelain=v2 --branch` text of a worktree: `{ text }`.
    pub async fn worktree_status(worktree_handle: String) -> String {
        off(move || worktree::status(&worktree_handle)).await
    }

    /// Bounded `git diff --stat` text against `base_ref` or `HEAD`: `{ statText }`.
    pub async fn diff_summary(worktree_handle: String, base_ref: Option<String>) -> String {
        off(move || worktree::diff(&worktree_handle, base_ref)).await
    }

    /// The worktree's current HEAD commit: `{ head }`.
    pub async fn worktree_head(worktree_handle: String) -> String {
        off(move || worktree::head(&worktree_handle)).await
    }

    /// Removes one owned worktree in A-24 order without touching its branch: `{ removed: true }`.
    pub async fn remove_worktree(request_json: String) -> String {
        off(move || worktree::remove(&request_json)).await
    }

    /// Checks `hc` version and terminal capabilities: `{ version, minVersion, capabilities }`.
    pub async fn probe_hc_version() -> String {
        off(hc::probe_hc_version).await
    }

    /// Starts one `hc` worker with the closed seven-label set and profile argv array.
    pub async fn run_worker(request_json: String) -> String {
        off(move || hc::run_worker(&request_json)).await
    }

    /// Sends text to a worker after re-checking its live labels: `{ sent: true }`.
    pub async fn send_to_worker(request_json: String) -> String {
        off(move || hc::send(&request_json)).await
    }

    /// Lists this app's workers for one factory: `{ workers: [...] }`.
    pub async fn list_workers(request_json: String) -> String {
        off(move || hc::list(&request_json)).await
    }

    /// Bounded worker output: `{ text }`.
    pub async fn read_worker(request_json: String) -> String {
        off(move || hc::read(&request_json)).await
    }

    /// Kills a worker after re-checking factory, cell and dispatch labels: `{ killed: true,
    /// state: "finished" }`.
    pub async fn kill_worker(request_json: String) -> String {
        off(move || hc::kill(&request_json)).await
    }

    /// Starts one interactive or template `hc` session (defaults `keep: true`).
    pub async fn run_session(request_json: String) -> String {
        off(move || hc::run_session(&request_json)).await
    }

    /// Inspects one worker after verifying its `factory_id` label.
    pub async fn get_worker(request_json: String) -> String {
        off(move || hc::get_worker(&request_json)).await
    }

    /// Removes a finished worker after verifying factory, cell and dispatch labels.
    pub async fn rm_worker(request_json: String) -> String {
        off(move || hc::rm_worker(&request_json)).await
    }

    /// Starts a bounded `hc events --json` subscription scoped to `owner_app=mstar-factory`.
    pub async fn start_hc_events(request_json: String) -> String {
        off(move || events::start_hc_events(&request_json)).await
    }

    /// Drains buffered JSON events from an `hc events` subscription.
    pub async fn drain_hc_events(request_json: String) -> String {
        off(move || events::drain_hc_events(&request_json)).await
    }

    /// Stops an `hc events` subscription (or all when omitted) and reaps its child.
    pub async fn stop_hc_events(request_json: String) -> String {
        off(move || events::stop_hc_events(&request_json)).await
    }

    /// Starts a non-recursive outbox directory watcher filtering dotfiles and `*.tmp`.
    pub async fn start_outbox_watch(request_json: String) -> String {
        off(move || watch::start_outbox_watch(&request_json)).await
    }

    /// Starts a recursive watcher on existing `<harness>/{notes,evidence}` directories.
    pub async fn start_mstar_watch(request_json: String) -> String {
        off(move || watch::start_mstar_watch(&request_json)).await
    }

    /// Drains coalesced filesystem events from a watcher queue.
    pub async fn drain_watch_events(request_json: String) -> String {
        off(move || watch::drain_watch_events(&request_json)).await
    }

    /// Stops a filesystem watcher (or all when omitted).
    pub async fn stop_watch(request_json: String) -> String {
        off(move || watch::stop_watch(&request_json)).await
    }

    /// Reads bounded regular `*.json` files from an outbox directory.
    pub async fn scan_outbox(request_json: String) -> String {
        off(move || watch::scan_outbox(&request_json)).await
    }

    /// Removes acknowledged regular `*.json` files from an outbox directory.
    pub async fn ack_outbox(request_json: String) -> String {
        off(move || watch::ack_outbox(&request_json)).await
    }

    /// Runs `mstar status snapshot` without `--json`; reports unsupported gracefully.
    pub async fn mstar_status_snapshot(request_json: String) -> String {
        off(move || mstar_cli::status_snapshot(&request_json)).await
    }

    /// Runs `mstar view list`.
    pub async fn mstar_view_list(request_json: String) -> String {
        off(move || mstar_cli::view_list(&request_json)).await
    }

    /// Runs `mstar view decisions`.
    pub async fn mstar_view_decisions(request_json: String) -> String {
        off(move || mstar_cli::view_decisions(&request_json)).await
    }

    /// Lazily starts or reuses `mstar view serve` per canonical harness path.
    pub async fn mstar_view_serve_start(request_json: String) -> String {
        off(move || mstar_cli::view_serve_start(&request_json)).await
    }

    /// Stops one or all running `mstar view serve` instances.
    pub async fn mstar_view_serve_stop(request_json: String) -> String {
        off(move || mstar_cli::view_serve_stop(&request_json)).await
    }

    /// Records one owner decision via `mstar view decide` after verifying the human guard.
    pub async fn mstar_view_decide(request_json: String) -> String {
        off(move || mstar_cli::view_decide(&request_json)).await
    }
}

/// Runs one operation off the engine thread and renders its JSON answer.
async fn off(work: impl FnOnce() -> Outcome + Send + 'static) -> String {
    match off_thread(work).await {
        Some(outcome) => error::render(outcome),
        None => error::fail(Code::IoFailed),
    }
}

/// Runs `work` off the engine thread. A module's future is polled on the engine's own thread, so
/// every process and disk call goes through here.
pub(crate) async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return tokio::task::spawn_blocking(work).await.ok();
    }
    fallback(work).await
}

/// The same off the caller's thread without an engine runtime: a thread of its own, awaited
/// through a oneshot, so the caller's future yields instead of parking its thread on a channel.
async fn fallback<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (sender, receiver) = futures_channel::oneshot::channel();
    std::thread::Builder::new()
        .name("factory-exec".into())
        .spawn(move || {
            let _ = sender.send(work());
        })
        .ok()?;
    receiver.await.ok()
}

// --- Bounded process calls ----------------------------------------------------------

/// Why a bounded subprocess call did not produce a complete answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RunFailure {
    NotFound,
    Truncated,
    Failed,
}

/// Shared overflow state of the concurrent pipe readers.
struct StreamState {
    truncated: AtomicBool,
    failed: AtomicBool,
}

fn spawn_child(cmd: &mut Command) -> Result<Child, RunFailure> {
    cmd.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            RunFailure::NotFound
        } else {
            RunFailure::Failed
        }
    })
}

/// Drains one pipe on a reader thread, keeping at most `limit` bytes and discarding the rest so
/// the child never blocks on a full pipe; sets the shared overflow flags as soon as the bound is
/// crossed.
fn spawn_drain<R: Read + Send + 'static>(
    mut reader: R,
    limit: usize,
    state: Arc<StreamState>,
    name: &str,
) -> std::io::Result<JoinHandle<Vec<u8>>> {
    std::thread::Builder::new()
        .name(name.into())
        .spawn(move || {
            let mut kept = Vec::new();
            let mut total: usize = 0;
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(read) => {
                        total = total.saturating_add(read);
                        if kept.len() < limit {
                            let take = (limit - kept.len()).min(read);
                            kept.extend_from_slice(&buf[..take]);
                        }
                        if total > limit {
                            state.truncated.store(true, Ordering::Release);
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => {
                        state.failed.store(true, Ordering::Release);
                        break;
                    }
                }
            }
            kept
        })
}

/// Waits for the child while watching the readers; an overflow kills and reaps the child before
/// joining the readers, so a child blocked on a full pipe can never hang the call.
fn wait_bounded(
    mut child: Child,
    state: &StreamState,
    readers: Vec<JoinHandle<Vec<u8>>>,
) -> Result<(bool, Vec<Vec<u8>>), RunFailure> {
    let overflow = || {
        state.truncated.load(Ordering::Acquire) || state.failed.load(Ordering::Acquire)
    };
    let status = loop {
        if overflow() {
            let _ = child.kill();
            let _ = child.wait();
            for reader in readers {
                let _ = reader.join();
            }
            return Err(if state.truncated.load(Ordering::Acquire) {
                RunFailure::Truncated
            } else {
                RunFailure::Failed
            });
        }
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(1)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                for reader in readers {
                    let _ = reader.join();
                }
                return Err(RunFailure::Failed);
            }
        }
    };
    let mut outputs = Vec::with_capacity(readers.len());
    for reader in readers {
        match reader.join() {
            Ok(bytes) => outputs.push(bytes),
            Err(_) => return Err(RunFailure::Failed),
        }
    }
    if state.truncated.load(Ordering::Acquire) {
        return Err(RunFailure::Truncated);
    }
    if state.failed.load(Ordering::Acquire) {
        return Err(RunFailure::Failed);
    }
    Ok((status.success(), outputs))
}

/// Runs `cmd` with no stdin or stderr, capturing at most `limit` bytes of stdout. Answers the
/// exit success flag beside the captured bytes, so a JSON error printed on a non-zero exit stays
/// readable; over the bound the child is killed and the call is `Truncated`.
pub(crate) fn run_capture(mut cmd: Command, limit: usize) -> Result<(bool, Vec<u8>), RunFailure> {
    cmd.stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped());
    let mut child = spawn_child(&mut cmd)?;
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(RunFailure::Failed);
    };
    let state = Arc::new(StreamState {
        truncated: AtomicBool::new(false),
        failed: AtomicBool::new(false),
    });
    let reader = match spawn_drain(
        stdout,
        limit,
        Arc::clone(&state),
        "factory-exec-stdout",
    ) {
        Ok(reader) => reader,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RunFailure::Failed);
        }
    };
    let (success, mut outputs) = wait_bounded(child, &state, vec![reader])?;
    Ok((success, outputs.pop().unwrap_or_default()))
}

/// Like [`run_capture`] but keeps bounded stderr too. `hc` prints its JSON error object on
/// stderr, so callers that map error kinds need it; the bytes are parsed, never echoed.
pub(crate) fn run_capture_with_err(
    mut cmd: Command,
    limit: usize,
) -> Result<(bool, Vec<u8>, Vec<u8>), RunFailure> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = spawn_child(&mut cmd)?;
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(RunFailure::Failed);
    };
    let state = Arc::new(StreamState {
        truncated: AtomicBool::new(false),
        failed: AtomicBool::new(false),
    });
    let stdout_reader = match spawn_drain(
        stdout,
        limit,
        Arc::clone(&state),
        "factory-exec-stdout",
    ) {
        Ok(reader) => reader,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(RunFailure::Failed);
        }
    };
    let stderr_reader = match spawn_drain(stderr, limit, Arc::clone(&state), "factory-exec-stderr") {
        Ok(reader) => reader,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout_reader.join();
            return Err(RunFailure::Failed);
        }
    };
    let (success, outputs) = wait_bounded(child, &state, vec![stdout_reader, stderr_reader])?;
    let mut outputs = outputs.into_iter();
    Ok((
        success,
        outputs.next().unwrap_or_default(),
        outputs.next().unwrap_or_default(),
    ))
}

/// [`run_capture`] that treats a non-zero exit as `Failed`.
pub(crate) fn run_bounded(cmd: Command, limit: usize) -> Result<Vec<u8>, RunFailure> {
    let (success, bytes) = run_capture(cmd, limit)?;
    if success {
        Ok(bytes)
    } else {
        Err(RunFailure::Failed)
    }
}

/// Runs `cmd` discarding all output and answers whether it exited zero.
pub(crate) fn run_status(mut cmd: Command) -> Result<bool, RunFailure> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let mut child = cmd.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            RunFailure::NotFound
        } else {
            RunFailure::Failed
        }
    })?;
    child.wait().map(|status| status.success()).map_err(|_| RunFailure::Failed)
}

/// Builds a `git -C <repo>` command from an argument array, never a shell.
pub(crate) fn git_command(repo: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo);
    cmd.args(args);
    cmd
}

/// Whether one `git` command exits zero.
pub(crate) fn git_ok(repo: &Path, args: &[&str]) -> Result<bool, Code> {
    run_status(git_command(repo, args)).map_err(|_| Code::IoFailed)
}

/// Stdout of one `git` command, bounded at 1 MiB for small plumbing answers.
pub(crate) fn git_text(repo: &Path, args: &[&str]) -> Result<String, Code> {
    match run_bounded(git_command(repo, args), 1024 * 1024) {
        Ok(bytes) => String::from_utf8(bytes).map_err(|_| Code::IoFailed),
        Err(_) => Err(Code::IoFailed),
    }
}

/// Stdout of one `git` command bounded at `limit`; over the bound is `OUTPUT_TRUNCATED`.
pub(crate) fn git_text_limited(repo: &Path, args: &[&str], limit: usize) -> Result<String, Code> {
    match run_bounded(git_command(repo, args), limit) {
        Ok(bytes) => String::from_utf8(bytes).map_err(|_| Code::IoFailed),
        Err(RunFailure::Truncated) => Err(Code::OutputTruncated),
        Err(_) => Err(Code::IoFailed),
    }
}

// --- Handles, identity and validation -----------------------------------------------

/// FNV-1a 64-bit: the fixed hash behind every opaque handle.
pub(crate) fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// An opaque handle (`repo_<16hex>` or `wt_<16hex>`) derived from a canonical path.
pub(crate) fn handle(prefix: &str, path: &Path) -> String {
    use std::os::unix::ffi::OsStrExt;
    format!("{prefix}_{:016x}", fnv1a64(path.as_os_str().as_bytes()))
}

/// The `(dev, ino, birthtimeMs)` identity of one anchored directory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Identity {
    pub(crate) dev: u64,
    pub(crate) ino: u64,
    pub(crate) birthtime_ms: u64,
}

impl Identity {
    pub(crate) fn to_json(self) -> Value {
        json!({ "dev": self.dev, "ino": self.ino, "birthtimeMs": self.birthtime_ms })
    }

    pub(crate) fn from_json(value: &Value) -> Option<Identity> {
        let obj = value.as_object()?;
        Some(Identity {
            dev: obj.get("dev")?.as_u64()?,
            ino: obj.get("ino")?.as_u64()?,
            birthtime_ms: obj.get("birthtimeMs")?.as_u64()?,
        })
    }
}

/// Stats a real directory without following a final symlink; anything else is unreadable.
pub(crate) fn stat_identity(path: &Path) -> Option<Identity> {
    let metadata = std::fs::symlink_metadata(path).ok()?;
    if !metadata.is_dir() {
        return None;
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt as MacosMetadataExt;
        use std::os::unix::fs::MetadataExt;
        Some(Identity {
            dev: metadata.dev(),
            ino: metadata.ino(),
            birthtime_ms: (metadata.st_birthtime() as u64)
                .saturating_mul(1000)
                .saturating_add((metadata.st_birthtime_nsec() as u64) / 1_000_000),
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        use std::os::unix::fs::MetadataExt;
        // Linux has no birth time here, and ctime changes whenever worktree contents change,
        // so (dev, ino) alone is the stable directory identity.
        Some(Identity {
            dev: metadata.dev(),
            ino: metadata.ino(),
            birthtime_ms: 0,
        })
    }
}

/// `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`: one path segment, never `..`, `/`, `\`, NUL or a
/// Git-invalid `.lock` component.
pub(crate) fn is_single_segment(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    if value.contains("..") || value.ends_with(".lock") {
        return false;
    }
    bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'.' | b'_' | b'-'))
}

/// `^[a-z0-9_-]{1,32}$`: one `hc` terminal name.
pub(crate) fn is_worker_name(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(*byte, b'-' | b'_'))
}

/// `^[A-Za-z0-9._/-]{1,128}$` with no leading `-` and no `..`: one Git revision.
pub(crate) fn is_base_ref(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && !value.starts_with('-')
        && !value.contains("..")
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'.' | b'_' | b'-' | b'/'))
}

/// An `hc` terminal address (`t7`, a name, or `machine/t7`): no leading `-`, no whitespace.
pub(crate) fn is_address(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'.' | b'_' | b'-' | b':' | b'/'))
}

/// A label or identity value: non-empty, no NUL, no line break.
pub(crate) fn is_safe_value(value: &str) -> bool {
    !value.is_empty() && !value.contains('\0') && !value.contains('\n') && !value.contains('\r')
}

/// A full 40-hex Git object id.
pub(crate) fn is_sha(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Parses one JSON object request body; anything else is `INVALID_INPUT`.
pub(crate) fn parse_object(text: &str) -> Result<Map<String, Value>, Code> {
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => Ok(map),
        _ => Err(Code::InvalidInput),
    }
}

/// A required string field of a request body.
pub(crate) fn field_str<'a>(map: &'a Map<String, Value>, key: &str) -> Result<&'a str, Code> {
    match map.get(key) {
        Some(Value::String(value)) => Ok(value),
        _ => Err(Code::InvalidInput),
    }
}

/// An optional string field: absent or null is `None`, any other type is `INVALID_INPUT`.
pub(crate) fn optional_str<'a>(
    map: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, Code> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value)),
        Some(_) => Err(Code::InvalidInput),
    }
}
