//! The desktop host's process-tree supervisor, an nshm of its own (`nsh.json`
//! `"dependencies"`): what P43's typed `process.ts` surface imports from
//! `mstar-proc`.
//!
//! Every child is started by this crate with `std::process::Command` and leads
//! its own process group on POSIX, so a descendant cannot outlive the tree it
//! belongs to. The child gets exactly the environment the caller passes (the
//! application's environment is never inherited), stdout is bounded while it is
//! read, and every operation answers JSON text. Starting a process, waiting on
//! pipes and signalling a group all run off the engine thread.

use nsh_core::prelude::*;

pub mod channel;
pub mod supervision;

/// What the nshm exports to TSX, imported from `mstar-proc`.
#[native_module("mstar-proc")]
fn native(registry: &mut Registry) {
    registry.module::<Proc>();
}

/// Process-tree supervision.
#[module]
pub struct Proc;

#[module]
impl Proc {
    /// Starts one child as its own process-group leader:
    /// `{ status: "launched", handle, pid }`, or `LAUNCH_REFUSED` carrying the
    /// OS code. The request is JSON text: `{ command, args, env?, cwd?, stdin?,
    /// deadlineMs, limits? }`.
    pub async fn launch(request: String) -> String {
        off_thread(move || supervision::launch(&request))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Waits for the tree and answers `Collected`: `{ exit, stdout, stderr,
    /// stdoutOversized, forced, exitedObserved, aborted, descendants,
    /// descendantsBeforeReclaim }`. A descendant that outlived its leader is
    /// reclaimed once. The first of `collect` or `read` owns the pipes.
    pub async fn collect(handle: String) -> String {
        off_thread(move || supervision::collect(&handle))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Reads what stdout and stderr currently hold: `{ stdout, stderr, eof,
    /// stdoutOversized }`, waiting up to `options.timeoutMs` (default 0) for the
    /// first byte. A split code point is decoded on the next call.
    pub async fn read(handle: String, options: Option<String>) -> String {
        off_thread(move || supervision::read(&handle, options.as_deref()))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Writes text to the child's stdin: `{ written }` or `STDIN_CLOSED`.
    pub async fn write_stdin(handle: String, text: String) -> String {
        off_thread(move || supervision::write_stdin(&handle, &text))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Closes the child's stdin: `{}`.
    pub async fn end_stdin(handle: String) -> String {
        off_thread(move || supervision::end_stdin(&handle))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// The leader's own exit: `{ code, signal }`.
    pub async fn exited(handle: String) -> String {
        off_thread(move || supervision::exited(&handle))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Terminates the whole tree with `signal` (`SIGKILL` by default;
    /// `SIGTERM` and `SIGINT` are accepted): `{}`.
    pub async fn terminate(handle: String, signal: Option<String>) -> String {
        off_thread(move || supervision::terminate(&handle, signal.as_deref()))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Probes a process group: `{ state: "alive" | "gone" | "unverified" }`.
    /// `ESRCH` is the only proof of `gone`; a refused probe is `unverified`.
    pub async fn tree_state(pgid: i32) -> String {
        off_thread(move || supervision::tree_state(pgid))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Polls a process group for at most `options.timeoutMs` (default 2 000,
    /// `pollMs` default 50): `{ state }`. `unverified` keeps sampling to the
    /// bound and is then reported, never assumed gone.
    pub async fn await_tree_gone(pgid: i32, options: Option<String>) -> String {
        off_thread(move || supervision::await_tree_gone(pgid, options.as_deref()))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Stops a tree whose run ended outside the collector and proves its group
    /// gone: `{ state }`.
    pub async fn terminate_and_reclaim(handle: String) -> String {
        off_thread(move || supervision::terminate_and_reclaim(&handle))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// The bounded wait-then-escalate: `{ code, signal, escalated, forced }`.
    /// `wait` is JSON text: `{ exitMs, killMs }`.
    pub async fn await_exit(handle: String, wait: String) -> String {
        off_thread(move || supervision::await_exit(&handle, &wait))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Runs one command to completion: `{ exit, stdout, stderr }`. The request
    /// is the same JSON text `launch` takes.
    pub async fn exec(request: String) -> String {
        off_thread(move || supervision::exec(&request))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Reads one frame from the private channel: `{ text }`, `{ timeout }` when
    /// no full line arrived within `timeout_ms` (the default waits), or
    /// `{ closed }`. A line longer than the frame bound closes the channel and
    /// answers `{ closed, reason: "FRAME_TOO_LARGE" }`.
    pub async fn channel_read(handle: String, timeout_ms: Option<u64>) -> String {
        off_thread(move || channel::channel_read(&handle, timeout_ms))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// Writes one frame to the private channel: `{}` or `{ closed }`.
    pub async fn channel_write(handle: String, text: String) -> String {
        off_thread(move || channel::channel_write(&handle, &text))
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// This process's pid: `{ pid }`.
    pub async fn pid() -> String {
        off_thread(supervision::pid)
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// A monotonic nanosecond clock as a decimal string: `{ nowNs }`.
    pub async fn now_ns() -> String {
        off_thread(supervision::now_ns)
            .await
            .unwrap_or_else(supervision::failed)
    }

    /// This process's working directory: `{ cwd }`.
    pub async fn cwd() -> String {
        off_thread(supervision::cwd)
            .await
            .unwrap_or_else(supervision::failed)
    }
}

/// Runs one call off the engine thread, with this crate's own fallback when no
/// engine runtime is present (as `updater-native` does).
async fn off_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return tokio::task::spawn_blocking(work).await.ok();
    }
    fallback(work).await
}

/// The same off the caller's thread without an engine runtime: a thread of its
/// own, awaited through a oneshot, so the caller's future yields instead of
/// parking its thread on the channel.
async fn fallback<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (sender, receiver) = futures_channel::oneshot::channel();
    std::thread::Builder::new()
        .name("mstar-proc".into())
        .spawn(move || {
            let _ = sender.send(work());
        })
        .ok()?;
    receiver.await.ok()
}

#[cfg(test)]
mod tests;
