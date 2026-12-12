//! The desktop host's fixed runtime probe, a native module of its own (`nsh.json` `"dependencies"`).
//!
//! `HostProof` asks this module to check the user's environment. The native side selects the OS
//! user's default shell, loads a fresh login/interactive shell with fixed input in a neutral
//! directory, and resolves the external `node` and `dsh` executables in the resulting PATH order.
//! TypeScript never supplies a command, argument, path, environment variable or URL: an attempt
//! name is the only input, and it is only a correlation token.
//!
//! The check answers with allowlisted observations and, for one verification cycle, an opaque
//! [`RuntimeIdentity`] handle. Canonical executable paths and the selected PATH stay native; a
//! later check, cancellation or process exit invalidates the handle. Nothing survives a launch.

use std::ffi::{CStr, OsStr};
use std::fs;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::io::{AsRawFd, RawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use nsh_core::prelude::*;
use serde_json::{Value, json};

/// What the nshm exports to TSX, imported from `runtime-probe`.
#[native_module("runtime-probe")]
fn native(registry: &mut Registry) {
    registry.module::<RuntimeProbe>();
}

/// The app's fixed environment discovery and the lifetime of its one probe.
#[module]
pub struct RuntimeProbe;

#[module]
impl RuntimeProbe {
    /// Checks the user's environment for the external `node` and `dsh` executables: the OS user's
    /// default zsh or bash is loaded fresh with fixed input, and both tools are resolved in the
    /// order that shell's startup files select. `attempt` is a caller correlation token of at
    /// most 64 ASCII letters, digits, `-` or `_`; it cannot select a shell, command, path,
    /// environment or URL. Answers `{ status: "found" | "missing" | "unverified" | "cancelled",
    /// code, reason, attempt, runtimeId, shell, tools }`. `found` means only that both executables
    /// resolved safely; it is not onboarding success. A `runtimeId` is issued only for `found` and
    /// is invalidated by the next check, cancellation or process exit.
    pub async fn environment_check(attempt: String) -> String {
        match off_thread(move || check(&Options::production(), &attempt)).await {
            Some(value) => value.to_string(),
            None => failed(),
        }
    }

    /// Stops the environment check started with this `attempt`, when it is still live. The owned
    /// shell process group is terminated and reaped; the check answers `cancelled`. Answers
    /// `{ status: "cancelled" | "idle", code, reason, attempt }`; an unknown, finished or invalid
    /// attempt is `idle` and never names another attempt's probe.
    pub async fn cancel_environment_check(attempt: String) -> String {
        match off_thread(move || cancel(&attempt)).await {
            Some(value) => value.to_string(),
            None => failed(),
        }
    }
}

// --- One attempt ------------------------------------------------------------------------

/// The rights and bounds of one discovery. Production uses [`Options::production`]; the tests
/// override the shell, home, standard locations and waits.
struct Options {
    /// The shell to load instead of the OS user's default (tests only).
    shell: Option<PathBuf>,
    /// `HOME` for the fresh shell instead of the OS user's home (tests only).
    home: Option<PathBuf>,
    /// The fixed locations consulted only after a conclusive PATH miss.
    standard_paths: Vec<PathBuf>,
    /// The whole shell attempt, startup files included.
    deadline: Duration,
    /// The most result bytes retained from the shell's standard output.
    output_cap: usize,
}

impl Options {
    fn production() -> Self {
        Self {
            shell: None,
            home: None,
            standard_paths: ["/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin"]
                .into_iter()
                .map(PathBuf::from)
                .collect(),
            deadline: Duration::from_secs(10),
            output_cap: 64 * 1024,
        }
    }
}

/// The code TSX switches on and the reason a person is told. Neither carries a path, the selected
/// PATH or raw shell output.
#[derive(Debug)]
struct Failure {
    kind: RefusalKind,
    code: &'static str,
    reason: String,
}

#[derive(Debug, PartialEq, Eq)]
enum RefusalKind {
    Unverified,
    Cancelled,
}

impl Failure {
    fn unverified(code: &'static str, reason: impl Into<String>) -> Self {
        Self {
            kind: RefusalKind::Unverified,
            code,
            reason: reason.into(),
        }
    }

    fn cancelled(code: &'static str, reason: impl Into<String>) -> Self {
        Self {
            kind: RefusalKind::Cancelled,
            code,
            reason: reason.into(),
        }
    }
}

const RUNNING: u8 = 0;
const STOPPED_BY_USER: u8 = 1;
const REPLACED: u8 = 2;
const TIMEOUT: u8 = 3;

/// The live check: the only one this process runs, its cancellation identity and its owned
/// process group.
struct ActiveCheck {
    attempt: String,
    generation: u64,
    stop: Arc<AtomicU8>,
    pid: Option<u32>,
}

static ACTIVE: Mutex<Option<ActiveCheck>> = Mutex::new(None);
static IDENTITY: Mutex<Option<Registered>> = Mutex::new(None);
static GENERATION: AtomicU64 = AtomicU64::new(1);

fn active_lock() -> MutexGuard<'static, Option<ActiveCheck>> {
    ACTIVE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn identity_lock() -> MutexGuard<'static, Option<Registered>> {
    IDENTITY
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn check(options: &Options, attempt: &str) -> Value {
    if !valid_attempt(attempt) {
        return invalid_json();
    }
    let runtime_id = match random_hex(16) {
        Ok(id) => id,
        Err(failure) => return refusal_json(attempt, &failure),
    };
    let (generation, stop) = begin(attempt);
    match discover(options, &stop, generation) {
        Ok(Discovery::Found(identity)) => {
            let shell = identity.shell;
            let mut active = active_lock();
            match active.as_mut() {
                Some(live) if live.generation == generation => {
                    let code = live.stop.load(Ordering::SeqCst);
                    if code == RUNNING {
                        let id = register_identity(attempt, identity, runtime_id);
                        *active = None;
                        found_json(attempt, shell, &id)
                    } else {
                        *active = None;
                        stopped_json(attempt, code)
                    }
                }
                _ => stopped_json(attempt, REPLACED),
            }
        }
        Ok(Discovery::Missing {
            shell,
            node_found,
            dsh_found,
        }) => match settle(generation) {
            Some(RUNNING) => missing_json(attempt, shell, node_found, dsh_found),
            Some(code) => stopped_json(attempt, code),
            None => stopped_json(attempt, REPLACED),
        },
        Err(failure) => match settle(generation) {
            Some(RUNNING) => refusal_json(attempt, &failure),
            Some(code) => stopped_json(attempt, code),
            None => stopped_json(attempt, REPLACED),
        },
    }
}

fn cancel(attempt: &str) -> Value {
    if !valid_attempt(attempt) {
        return invalid_json();
    }
    let live = {
        let mut active = active_lock();
        match active.as_mut().filter(|active| active.attempt == attempt) {
            Some(active) => {
                let _ = active.stop.compare_exchange(
                    RUNNING,
                    STOPPED_BY_USER,
                    Ordering::SeqCst,
                    Ordering::SeqCst,
                );
                if let Some(pid) = active.pid {
                    signal_group(pid, "-TERM");
                }
                true
            }
            None => false,
        }
    };
    if live {
        return refusal_json(
            attempt,
            &Failure::cancelled("STOPPED_BY_USER", "the environment check was stopped"),
        );
    }
    let mut identity = identity_lock();
    if identity
        .as_ref()
        .is_some_and(|registered| registered.attempt == attempt)
    {
        *identity = None;
    }
    idle_json(attempt)
}

/// A parsed PATH frame, or the refusal that keeps ambiguous shell output from being read as a
/// PATH.
fn frame_path(output: &[u8], begin: &str, end: &str) -> Result<String, Failure> {
    let text = std::str::from_utf8(output).map_err(|_| {
        Failure::unverified(
            "SHELL_OUTPUT_MALFORMED",
            "the default shell's output is not text",
        )
    })?;
    let starts: Vec<usize> = text.match_indices(begin).map(|(at, _)| at).collect();
    let ends: Vec<usize> = text.match_indices(end).map(|(at, _)| at).collect();
    if starts.len() != 1 || ends.len() != 1 {
        return Err(ambiguous_frame());
    }
    let body_start = starts[0] + begin.len();
    let body_end = ends[0];
    if body_end < body_start {
        return Err(ambiguous_frame());
    }
    let body = &text[body_start..body_end];
    let body = body
        .strip_prefix('\n')
        .and_then(|body| body.strip_suffix('\n'))
        .ok_or_else(ambiguous_frame)?;
    if body.is_empty() || body.contains('\n') || body.contains('\r') {
        return Err(Failure::unverified(
            "SHELL_OUTPUT_MALFORMED",
            "the default shell's PATH result is not one clean line",
        ));
    }
    let trailing = &text[body_end + end.len()..];
    if !trailing
        .chars()
        .all(|character| matches!(character, '\n' | '\r' | ' '))
    {
        return Err(ambiguous_frame());
    }
    Ok(body.to_string())
}

fn valid_attempt(attempt: &str) -> bool {
    !attempt.is_empty()
        && attempt.len() <= 64
        && !attempt.starts_with('-')
        && attempt
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn begin(attempt: &str) -> (u64, Arc<AtomicU8>) {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst);
    let stop = Arc::new(AtomicU8::new(RUNNING));
    let mut active = active_lock();
    *identity_lock() = None;
    let old = active.replace(ActiveCheck {
        attempt: attempt.to_string(),
        generation,
        stop: stop.clone(),
        pid: None,
    });
    if let Some(old) = old {
        old.stop.store(REPLACED, Ordering::SeqCst);
        // Signal while the lock still protects the pid: the old check detaches its pid before
        // reaping, so a pid read here cannot have been freed and reused yet.
        if let Some(pid) = old.pid {
            signal_group(pid, "-TERM");
        }
    }
    (generation, stop)
}

fn settle(generation: u64) -> Option<u8> {
    let mut active = active_lock();
    if active
        .as_ref()
        .is_some_and(|active| active.generation == generation)
    {
        let code = active
            .as_ref()
            .map(|active| active.stop.load(Ordering::SeqCst));
        *active = None;
        code
    } else {
        None
    }
}

fn attach_pid(generation: u64, pid: u32) -> bool {
    let mut active = active_lock();
    match active.as_mut() {
        Some(active) if active.generation == generation => {
            active.pid = Some(pid);
            active.stop.load(Ordering::SeqCst) == RUNNING
        }
        _ => false,
    }
}

fn detach_pid(generation: u64) {
    let mut active = active_lock();
    if let Some(active) = active
        .as_mut()
        .filter(|active| active.generation == generation)
    {
        active.pid = None;
    }
}

fn register_identity(attempt: &str, identity: RuntimeIdentity, id: String) -> String {
    *identity_lock() = Some(Registered {
        id: id.clone(),
        attempt: attempt.to_string(),
        identity,
    });
    id
}

fn random_hex(bytes: usize) -> Result<String, Failure> {
    let mut buffer = vec![0u8; bytes];
    fs::File::open("/dev/urandom")
        .and_then(|mut file| file.read_exact(&mut buffer))
        .map_err(|_| {
            Failure::unverified(
                "IDENTITY_UNAVAILABLE",
                "the system random source is unavailable",
            )
        })?;
    let mut out = String::with_capacity(bytes * 2);
    for byte in buffer {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    Ok(out)
}

fn account() -> Result<Account, Failure> {
    let uid = unsafe { libc::getuid() };
    let mut buffer = vec![0u8; 16 * 1024];
    let mut record: libc::passwd = unsafe { std::mem::zeroed() };
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    let code = unsafe {
        libc::getpwuid_r(
            uid,
            &mut record,
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut found,
        )
    };
    if code != 0 || found.is_null() {
        return Err(Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the account database did not report the user's default shell",
        ));
    }
    let copy = |pointer: *const libc::c_char| -> Option<PathBuf> {
        if pointer.is_null() {
            return None;
        }
        let bytes = unsafe { CStr::from_ptr(pointer) }.to_bytes();
        Some(PathBuf::from(OsStr::from_bytes(bytes)))
    };
    let shell = copy(record.pw_shell).ok_or_else(|| {
        Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the account database did not report the user's default shell",
        )
    })?;
    let home = copy(record.pw_dir).ok_or_else(|| {
        Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the account database did not report the user's home directory",
        )
    })?;
    Ok(Account { shell, home })
}

struct Account {
    shell: PathBuf,
    home: PathBuf,
}

fn trusted_shell(path: &Path) -> Result<Shell, Failure> {
    let canonical = fs::canonicalize(path).map_err(|_| {
        Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the user's default shell cannot be resolved",
        )
    })?;
    let shell = match canonical.as_path() {
        path if path == Path::new("/bin/zsh") || path == Path::new("/usr/bin/zsh") => Shell::Zsh,
        path if path == Path::new("/bin/bash") || path == Path::new("/usr/bin/bash") => Shell::Bash,
        _ => {
            return Err(Failure::unverified(
                "SHELL_UNSUPPORTED",
                "the user's default shell is not a trusted system zsh or bash",
            ));
        }
    };
    let metadata = fs::metadata(&canonical).map_err(|_| {
        Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the user's default shell cannot be inspected",
        )
    })?;
    if !metadata.is_file()
        || metadata.mode() & 0o111 == 0
        || metadata.mode() & 0o022 != 0
        || metadata.uid() != 0
    {
        return Err(Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the user's default shell is not a safe system executable",
        ));
    }
    Ok(shell)
}

fn discover(options: &Options, stop: &AtomicU8, generation: u64) -> Result<Discovery, Failure> {
    let needs_account = options.shell.is_none() || options.home.is_none();
    let account = if needs_account {
        Some(account()?)
    } else {
        None
    };
    let shell_path = options
        .shell
        .clone()
        .or_else(|| account.as_ref().map(|account| account.shell.clone()))
        .ok_or_else(|| Failure::unverified("SHELL_UNAVAILABLE", "no default shell was found"))?;
    let home = options
        .home
        .clone()
        .or_else(|| account.as_ref().map(|account| account.home.clone()))
        .ok_or_else(|| Failure::unverified("SHELL_UNAVAILABLE", "no home directory was found"))?;
    let shell = trusted_shell(&shell_path)?;
    let uid = unsafe { libc::getuid() };
    let nonce = random_hex(16)?;
    let begin = format!("__MSTAR_PATH_{nonce}_BEGIN__");
    let end = format!("__MSTAR_PATH_{nonce}_END__");
    let output = run_shell(options, &shell_path, &home, &begin, &end, stop, generation)?;
    let code = stop.load(Ordering::SeqCst);
    if code != RUNNING {
        return Err(stopped_failure(code));
    }
    if output.len() > options.output_cap {
        return Err(Failure::unverified(
            "OUTPUT_OVERFLOW",
            "the default shell wrote more result than the probe retains",
        ));
    }
    let payload = frame_path(&output, &begin, &end)?;
    let directories = validate_path(&payload, uid)?;
    let node = resolve_tool("node", &directories, &options.standard_paths, uid, 0)?;
    let dsh = resolve_tool("dsh", &directories, &options.standard_paths, uid, 0)?;
    let code = stop.load(Ordering::SeqCst);
    if code != RUNNING {
        return Err(stopped_failure(code));
    }
    match (node, dsh) {
        (Some(node), Some(dsh)) => Ok(Discovery::Found(RuntimeIdentity { shell, node, dsh })),
        (node, dsh) => Ok(Discovery::Missing {
            shell,
            node_found: node.is_some(),
            dsh_found: dsh.is_some(),
        }),
    }
}

const BASELINE_PATH: &str = "/usr/bin:/bin";
const PRINTF: &str = "/usr/bin/printf";
const PRINTENV: &str = "/usr/bin/printenv";
const KILL: &str = "/bin/kill";
const POLL: Duration = Duration::from_millis(20);
const GRACE: Duration = Duration::from_millis(500);
const MAX_SHIM: usize = 4;

fn run_shell(
    options: &Options,
    shell: &Path,
    home: &Path,
    begin: &str,
    end: &str,
    stop: &AtomicU8,
    generation: u64,
) -> Result<Vec<u8>, Failure> {
    let script =
        format!("{PRINTF} '\\n%s\\n' '{begin}'\n{PRINTENV} PATH\n{PRINTF} '%s\\n' '{end}'\n");
    let mut command = Command::new(shell);
    command
        .args(["-l", "-i", "-c", &script])
        .env_clear()
        .env("HOME", home)
        .env("PATH", BASELINE_PATH)
        .env("TERM", "dumb")
        .env("LANG", "en_US.UTF-8")
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    let mut child = command.spawn().map_err(|_| {
        Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the default shell could not be started",
        )
    })?;
    let pid = child.id();
    if !attach_pid(generation, pid) {
        terminate_child(&mut child, pid, GRACE);
        return Err(stopped_failure(stop.load(Ordering::SeqCst)));
    }
    let Some(mut stdout) = child.stdout.take() else {
        detach_pid(generation);
        terminate_child(&mut child, pid, GRACE);
        return Err(Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the default shell's result stream is unavailable",
        ));
    };
    if let Err(failure) = nonblocking(stdout.as_raw_fd()) {
        detach_pid(generation);
        terminate_child(&mut child, pid, GRACE);
        return Err(failure);
    }

    let cap = options.output_cap;
    let start = Instant::now();
    let mut output = Vec::new();
    let outcome = loop {
        match drain(&mut stdout, &mut output, cap) {
            Drain::Full => break ShellOutcome::Overflow,
            Drain::Error => break ShellOutcome::ReadError,
            Drain::Eof => break ShellOutcome::Eof,
            Drain::More | Drain::Blocked => {}
        }
        if output.len() > cap {
            break ShellOutcome::Overflow;
        }
        // The fixed script writes END and its newline last: once both are in the buffer the
        // result is complete, even when a startup background process still holds the pipe.
        if frame_complete(&output, end) {
            break ShellOutcome::Frame;
        }
        let code = stop.load(Ordering::SeqCst);
        if code != RUNNING {
            break ShellOutcome::Stopped(code);
        }
        let elapsed = start.elapsed();
        if elapsed >= options.deadline {
            break ShellOutcome::Timeout;
        }
        poll_readable(stdout.as_raw_fd(), (options.deadline - elapsed).min(POLL));
    };

    // The pid stays in the active check until every signal has been sent: a cancel reads it
    // under the same lock, and the child is not reaped before this point. Cleanup keeps its
    // own slice of the deadline: at expiry the group is killed without another 500 ms grace.
    detach_pid(generation);
    let code = stop.load(Ordering::SeqCst);
    let grace = options
        .deadline
        .saturating_sub(start.elapsed())
        .min(GRACE)
        .max(POLL);
    terminate_child(&mut child, pid, grace);
    if code != RUNNING {
        return Err(stopped_failure(code));
    }
    match outcome {
        ShellOutcome::Frame => Ok(output),
        ShellOutcome::Overflow => Err(Failure::unverified(
            "OUTPUT_OVERFLOW",
            "the default shell wrote more result than the probe retains",
        )),
        ShellOutcome::Timeout => Err(stopped_failure(TIMEOUT)),
        ShellOutcome::Stopped(code) => Err(stopped_failure(code)),
        ShellOutcome::Eof | ShellOutcome::ReadError => Err(Failure::unverified(
            "SHELL_STARTUP_FAILED",
            "the default shell ended before the fixed result was complete",
        )),
    }
}

enum ShellOutcome {
    Frame,
    Overflow,
    Timeout,
    Stopped(u8),
    Eof,
    ReadError,
}

enum Drain {
    More,
    Blocked,
    Eof,
    Full,
    Error,
}

/// Reads what the non-blocking pipe has now. `More` means bytes were appended and the caller
/// should read again; `Blocked` means the pipe is empty but still open.
fn drain(stream: &mut impl Read, output: &mut Vec<u8>, cap: usize) -> Drain {
    let mut buffer = [0u8; 8192];
    let mut appended = false;
    loop {
        match stream.read(&mut buffer) {
            // Let the caller inspect what was just appended before it learns the pipe closed:
            // the fixed frame may already be complete.
            Ok(0) => return if appended { Drain::More } else { Drain::Eof },
            Ok(read) => {
                let room = cap.saturating_add(1).saturating_sub(output.len());
                if room == 0 {
                    return Drain::Full;
                }
                output.extend_from_slice(&buffer[..read.min(room)]);
                appended = true;
                if output.len() > cap {
                    return Drain::Full;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                return if appended {
                    Drain::More
                } else {
                    Drain::Blocked
                };
            }
            Err(_) => return Drain::Error,
        }
    }
}

fn frame_complete(output: &[u8], end: &str) -> bool {
    let marker = end.as_bytes();
    output
        .windows(marker.len())
        .position(|window| window == marker)
        .is_some_and(|at| output.get(at + marker.len()) == Some(&b'\n'))
}

fn nonblocking(fd: RawFd) -> Result<(), Failure> {
    let unavailable = || {
        Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the default shell's result stream cannot be bounded",
        )
    };
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(unavailable());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(unavailable());
    }
    Ok(())
}

fn poll_readable(fd: RawFd, timeout: Duration) {
    let mut descriptor = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    let milliseconds = timeout.as_millis().clamp(1, i32::MAX as u128) as i32;
    let _ = unsafe { libc::poll(&mut descriptor, 1, milliseconds) };
}

/// Terminates and reaps the shell's process group. The pid is signalled before the child is
/// reaped, so a later cancel can never target a recycled pid.
fn terminate_child(child: &mut Child, pid: u32, grace: Duration) {
    signal_group(pid, "-TERM");
    let start = Instant::now();
    while start.elapsed() < grace {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) => thread::sleep(POLL),
            Err(_) => break,
        }
    }
    signal_group(pid, "-KILL");
    let _ = child.wait();
}

fn signal_group(pid: u32, signal: &str) {
    let _ = Command::new(KILL)
        .arg(signal)
        .arg(format!("-{pid}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn validate_path(payload: &str, uid: u32) -> Result<Vec<PathBuf>, Failure> {
    let untrusted = |reason: &'static str| Failure::unverified("PATH_UNTRUSTED", reason);
    let mut directories = Vec::new();
    for entry in payload.split(':') {
        if entry.is_empty() {
            return Err(untrusted("the default shell's PATH has an empty entry"));
        }
        if !entry.starts_with('/') {
            return Err(untrusted("the default shell's PATH has a relative entry"));
        }
        if entry.bytes().any(|byte| byte.is_ascii_control()) {
            return Err(untrusted(
                "the default shell's PATH has a control character",
            ));
        }
        let path = Path::new(entry);
        if path.components().any(|component| {
            matches!(
                component,
                std::path::Component::CurDir | std::path::Component::ParentDir
            )
        }) {
            return Err(untrusted("the default shell's PATH has a dot component"));
        }
        match fs::metadata(path) {
            Ok(metadata) => {
                if !metadata.is_dir() {
                    return Err(untrusted("a PATH entry is not a directory"));
                }
                if metadata.mode() & 0o022 != 0 {
                    return Err(untrusted("a PATH entry is writable by other users"));
                }
                if metadata.uid() != 0 && metadata.uid() != uid {
                    return Err(untrusted("a PATH entry belongs to another user"));
                }
                directories.push(path.to_path_buf());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(untrusted("a PATH entry cannot be inspected")),
        }
    }
    Ok(directories)
}

fn resolve_tool(
    name: &str,
    path_directories: &[PathBuf],
    standard_directories: &[PathBuf],
    uid: u32,
    depth: usize,
) -> Result<Option<ToolIdentity>, Failure> {
    if depth > MAX_SHIM {
        return Err(shim_unresolved());
    }
    for directory in path_directories {
        if let Some(candidate) = inspect(
            &directory.join(name),
            path_directories,
            standard_directories,
            uid,
            depth,
        )? {
            return Ok(Some(candidate));
        }
    }
    for directory in standard_directories {
        if let Some(candidate) = inspect(
            &directory.join(name),
            path_directories,
            standard_directories,
            uid,
            depth,
        )? {
            return Ok(Some(candidate));
        }
    }
    Ok(None)
}

fn inspect(
    path: &Path,
    path_directories: &[PathBuf],
    standard_directories: &[PathBuf],
    uid: u32,
    depth: usize,
) -> Result<Option<ToolIdentity>, Failure> {
    match fs::symlink_metadata(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(Failure::unverified(
                "CANDIDATE_UNRESOLVED",
                "an executable candidate cannot be inspected",
            ));
        }
        Ok(_) => {}
    }
    let metadata = fs::metadata(path).map_err(|_| {
        Failure::unverified(
            "CANDIDATE_UNRESOLVED",
            "an executable candidate cannot be resolved",
        )
    })?;
    if metadata.is_dir() {
        return Ok(None);
    }
    validate_candidate(path, path_directories, standard_directories, uid, depth).map(Some)
}

fn validate_candidate(
    path: &Path,
    path_directories: &[PathBuf],
    standard_directories: &[PathBuf],
    uid: u32,
    depth: usize,
) -> Result<ToolIdentity, Failure> {
    let canonical = validate_file(path, uid)?;
    let interpreter = interpreter_of(
        &canonical,
        path_directories,
        standard_directories,
        uid,
        depth,
    )?;
    Ok(ToolIdentity {
        canonical,
        interpreter,
    })
}

fn validate_file(path: &Path, uid: u32) -> Result<PathBuf, Failure> {
    let unresolved = || {
        Failure::unverified(
            "CANDIDATE_UNRESOLVED",
            "an executable candidate cannot be resolved",
        )
    };
    let metadata = fs::metadata(path).map_err(|_| unresolved())?;
    if !metadata.is_file()
        || metadata.mode() & 0o111 == 0
        || metadata.mode() & 0o022 != 0
        || (metadata.uid() != 0 && metadata.uid() != uid)
    {
        return Err(Failure::unverified(
            "CANDIDATE_UNSAFE",
            "an executable candidate is not a safe executable",
        ));
    }
    fs::canonicalize(path).map_err(|_| unresolved())
}

fn interpreter_of(
    path: &Path,
    path_directories: &[PathBuf],
    standard_directories: &[PathBuf],
    uid: u32,
    depth: usize,
) -> Result<Option<PathBuf>, Failure> {
    if depth > MAX_SHIM {
        return Err(shim_unresolved());
    }
    let header = read_header(path)?;
    let Some(line) = shebang(&header)? else {
        return Ok(None);
    };
    let mut words = line.split_whitespace();
    let program = words.next().ok_or_else(shim_unresolved)?;
    if !program.starts_with('/') {
        return Err(Failure::unverified(
            "CANDIDATE_UNSAFE",
            "an executable's interpreter is not an absolute path",
        ));
    }
    let program = validate_file(Path::new(program), uid)?;
    let arguments: Vec<&str> = words.collect();
    if program.file_name() == Some(OsStr::new("env")) {
        let name = arguments
            .iter()
            .find(|argument| !argument.starts_with('-'))
            .copied()
            .ok_or_else(shim_unresolved)?;
        if name.contains('/') {
            return Err(shim_unresolved());
        }
        let target = resolve_tool(name, path_directories, standard_directories, uid, depth + 1)?
            .ok_or_else(shim_unresolved)?;
        return Ok(Some(target.interpreter.unwrap_or(target.canonical)));
    }
    match interpreter_of(
        &program,
        path_directories,
        standard_directories,
        uid,
        depth + 1,
    )? {
        Some(actual) => Ok(Some(actual)),
        None => Ok(Some(program)),
    }
}

fn read_header(path: &Path) -> Result<Vec<u8>, Failure> {
    let mut file = fs::File::open(path).map_err(|_| {
        Failure::unverified(
            "CANDIDATE_UNRESOLVED",
            "an executable candidate cannot be read",
        )
    })?;
    let mut header = vec![0u8; 256];
    let mut read = 0;
    loop {
        match file.read(&mut header[read..]) {
            Ok(0) => break,
            Ok(got) => {
                read += got;
                if read == header.len() {
                    break;
                }
            }
            Err(_) => {
                return Err(Failure::unverified(
                    "CANDIDATE_UNRESOLVED",
                    "an executable candidate cannot be read",
                ));
            }
        }
    }
    header.truncate(read);
    Ok(header)
}

fn shebang(header: &[u8]) -> Result<Option<&str>, Failure> {
    if !header.starts_with(b"#!") {
        return Ok(None);
    }
    let end = header
        .iter()
        .position(|byte| *byte == b'\n')
        .unwrap_or(header.len());
    let line = std::str::from_utf8(&header[2..end]).map_err(|_| {
        Failure::unverified(
            "CANDIDATE_UNSAFE",
            "an executable's interpreter header is not text",
        )
    })?;
    let line = line.trim();
    if line.is_empty() {
        return Err(shim_unresolved());
    }
    Ok(Some(line))
}

fn shim_unresolved() -> Failure {
    Failure::unverified(
        "SHIM_UNRESOLVED",
        "an executable's interpreter chain cannot be resolved",
    )
}

fn ambiguous_frame() -> Failure {
    Failure::unverified(
        "AMBIGUOUS_FRAMING",
        "the default shell's result frame is missing, repeated or followed by output",
    )
}

fn stopped_failure(code: u8) -> Failure {
    match code {
        TIMEOUT => Failure::unverified(
            "TIMEOUT",
            "the default shell did not finish within the deadline",
        ),
        REPLACED => Failure::cancelled(
            "STALE_ATTEMPT",
            "a newer environment check replaced this one",
        ),
        _ => Failure::cancelled("STOPPED_BY_USER", "the environment check was stopped"),
    }
}

fn invalid_json() -> Value {
    refusal_json(
        "",
        &Failure::unverified(
            "INVALID_ATTEMPT",
            "an attempt name is 1 to 64 ASCII letters, digits, - or _",
        ),
    )
}

fn refusal_json(attempt: &str, failure: &Failure) -> Value {
    let status = match failure.kind {
        RefusalKind::Unverified => "unverified",
        RefusalKind::Cancelled => "cancelled",
    };
    let attempt = if attempt.is_empty() {
        Value::Null
    } else {
        Value::String(attempt.to_string())
    };
    json!({
        "status": status,
        "code": failure.code,
        "reason": failure.reason,
        "attempt": attempt,
        "runtimeId": Value::Null,
        "shell": Value::Null,
        "tools": Value::Null,
    })
}

fn stopped_json(attempt: &str, code: u8) -> Value {
    refusal_json(attempt, &stopped_failure(code))
}

fn idle_json(attempt: &str) -> Value {
    json!({
        "status": "idle",
        "code": Value::Null,
        "reason": Value::Null,
        "attempt": attempt,
    })
}

fn found_json(attempt: &str, shell: Shell, runtime_id: &str) -> Value {
    json!({
        "status": "found",
        "code": Value::Null,
        "reason": "discovery only: both executables resolved in the default shell PATH order",
        "attempt": attempt,
        "runtimeId": runtime_id,
        "shell": shell.name(),
        "tools": { "node": "found", "dsh": "found" },
    })
}

fn missing_json(attempt: &str, shell: Shell, node_found: bool, dsh_found: bool) -> Value {
    let reason = match (node_found, dsh_found) {
        (false, false) => {
            "node and dsh were not found in the discovered PATH or the trusted standard locations"
        }
        (false, true) => {
            "node was not found in the discovered PATH or the trusted standard locations"
        }
        (true, false) => {
            "dsh was not found in the discovered PATH or the trusted standard locations"
        }
        (true, true) => "both executables were found",
    };
    json!({
        "status": "missing",
        "code": "MISSING_TOOL",
        "reason": reason,
        "attempt": attempt,
        "runtimeId": Value::Null,
        "shell": shell.name(),
        "tools": {
            "node": if node_found { "found" } else { "missing" },
            "dsh": if dsh_found { "found" } else { "missing" },
        },
    })
}

fn failed() -> String {
    json!({
        "status": "unverified",
        "code": "PROBE_FAILED",
        "reason": "the environment probe task did not finish",
        "attempt": Value::Null,
        "runtimeId": Value::Null,
        "shell": Value::Null,
        "tools": Value::Null,
    })
    .to_string()
}

// --- Discovery result ------------------------------------------------------------------

enum Discovery {
    Found(RuntimeIdentity),
    Missing {
        shell: Shell,
        node_found: bool,
        dsh_found: bool,
    },
}

/// The bound executables of one verification cycle. Paths are canonical and stay in this process.
#[allow(dead_code)]
struct RuntimeIdentity {
    shell: Shell,
    node: ToolIdentity,
    dsh: ToolIdentity,
}

#[allow(dead_code)]
struct ToolIdentity {
    canonical: PathBuf,
    interpreter: Option<PathBuf>,
}

// The handle and canonical paths are read by the checks that follow discovery in the same
// cycle (P54-P56) and by the tests; nothing here is returned to TSX.
#[allow(dead_code)]
struct Registered {
    id: String,
    attempt: String,
    identity: RuntimeIdentity,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Shell {
    Zsh,
    Bash,
}

impl Shell {
    fn name(self) -> &'static str {
        match self {
            Self::Zsh => "zsh",
            Self::Bash => "bash",
        }
    }
}

/// Runs one discovery off the caller's thread. A module's future is polled on the engine thread,
/// so the shell, process and filesystem work goes through here.
async fn off_thread<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return tokio::task::spawn_blocking(work).await.ok();
    }
    let (sender, receiver) = futures_channel::oneshot::channel();
    thread::Builder::new()
        .name("runtime-probe".into())
        .spawn(move || {
            let _ = sender.send(work());
        })
        .ok()?;
    receiver.await.ok()
}

// --- Test-only windows into the process state -------------------------------------------

#[cfg(test)]
fn active_pid(attempt: &str) -> Option<u32> {
    active_lock()
        .as_ref()
        .filter(|active| active.attempt == attempt)
        .and_then(|active| active.pid)
}

#[cfg(test)]
fn identity_current(id: &str) -> bool {
    identity_lock()
        .as_ref()
        .is_some_and(|registered| registered.id == id)
}

#[cfg(test)]
fn discovered_node(attempt: &str) -> Option<PathBuf> {
    identity_lock()
        .as_ref()
        .filter(|registered| registered.attempt == attempt)
        .map(|registered| registered.identity.node.canonical.clone())
}

// --- Tests ------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::sync::Mutex as StdMutex;

    static SERIAL: StdMutex<()> = StdMutex::new(());
    static SANDBOX: AtomicU64 = AtomicU64::new(0);

    fn serial() -> MutexGuard<'static, ()> {
        SERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    struct Sandbox {
        root: PathBuf,
    }

    impl Sandbox {
        fn new(tag: &str) -> Self {
            let n = SANDBOX.fetch_add(1, Ordering::SeqCst);
            let root = std::env::temp_dir().join(format!(
                "mstar-runtime-probe-{}-{n}-{tag}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&root);
            fs::create_dir_all(&root).unwrap();
            Self { root }
        }

        fn dir(&self, name: &str) -> PathBuf {
            let path = self.root.join(name);
            fs::create_dir_all(&path).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        fn binary(&self, name: &str, source: &str) -> PathBuf {
            let path = self.root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::copy(source, &path).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        fn script(&self, name: &str, body: &str) -> PathBuf {
            let path = self.root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn home_with(sandbox: &Sandbox, path: &str, extra: &str) -> PathBuf {
        let home = sandbox.dir("home");
        for file in [".zshrc", ".bash_profile"] {
            fs::write(
                home.join(file),
                format!("{extra}\nexport PATH=\"{path}\"\n"),
            )
            .unwrap();
        }
        home
    }

    fn probe_options(
        shell: &Path,
        home: &Path,
        standards: &[PathBuf],
        deadline_ms: u64,
    ) -> Options {
        Options {
            shell: Some(shell.to_path_buf()),
            home: Some(home.to_path_buf()),
            standard_paths: standards.to_vec(),
            deadline: Duration::from_millis(deadline_ms),
            output_cap: 64 * 1024,
        }
    }

    fn path_of(dirs: &[&PathBuf]) -> String {
        dirs.iter()
            .map(|dir| dir.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(":")
    }

    fn status(value: &Value) -> &str {
        value["status"].as_str().unwrap_or("")
    }

    fn code(value: &Value) -> &str {
        value["code"].as_str().unwrap_or("")
    }

    fn tool<'a>(value: &'a Value, name: &str) -> &'a str {
        value["tools"][name].as_str().unwrap_or("")
    }

    fn process_alive(pid: u32) -> bool {
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    fn wait_pid(attempt: &str) -> u32 {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(10) {
            if let Some(pid) = active_pid(attempt) {
                return pid;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("the probe for {attempt} never reported an owned process");
    }

    fn fake_node(sandbox: &Sandbox, dir: &str) -> PathBuf {
        sandbox.binary(&format!("{dir}/node"), "/bin/echo")
    }

    fn fake_dsh(sandbox: &Sandbox, dir: &str) -> PathBuf {
        sandbox.script(&format!("{dir}/dsh"), "#!/usr/bin/env node\nexit 0\n")
    }

    fn fake_node_in(sandbox: &Sandbox, dir: &Path) -> PathBuf {
        sandbox.binary(&format!("{}/node", dir.display()), "/bin/echo")
    }

    fn fake_dsh_in(sandbox: &Sandbox, dir: &Path) -> PathBuf {
        sandbox.script(
            &format!("{}/dsh", dir.display()),
            "#!/usr/bin/env node\nexit 0\n",
        )
    }

    #[test]
    fn zsh_prefers_the_nvm_node_over_homebrew_and_system() {
        let _serial = serial();
        let sandbox = Sandbox::new("zsh-order");
        let nvm = sandbox.dir("home/.nvm/versions/node/v24.23.0/bin");
        let homebrew = sandbox.dir("homebrew/bin");
        let system = sandbox.dir("system/bin");
        let node = fake_node_in(&sandbox, &nvm);
        fake_node_in(&sandbox, &homebrew);
        fake_node_in(&sandbox, &system);
        fake_dsh_in(&sandbox, &nvm);
        let home = home_with(&sandbox, &path_of(&[&nvm, &homebrew, &system]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "zsh-order-attempt");

        assert_eq!(status(&value), "found");
        assert_eq!(tool(&value, "node"), "found");
        assert_eq!(tool(&value, "dsh"), "found");
        assert_eq!(value["shell"], "zsh");
        assert_eq!(
            discovered_node("zsh-order-attempt"),
            Some(fs::canonicalize(node).unwrap())
        );
    }

    #[test]
    fn bash_prefers_the_nvm_node_over_homebrew_and_system() {
        let _serial = serial();
        let sandbox = Sandbox::new("bash-order");
        let nvm = sandbox.dir("home/.nvm/versions/node/v24.23.0/bin");
        let homebrew = sandbox.dir("homebrew/bin");
        let system = sandbox.dir("system/bin");
        let node = fake_node_in(&sandbox, &nvm);
        fake_node_in(&sandbox, &homebrew);
        fake_node_in(&sandbox, &system);
        fake_dsh_in(&sandbox, &nvm);
        let home = home_with(&sandbox, &path_of(&[&nvm, &homebrew, &system]), "");
        let options = probe_options(Path::new("/bin/bash"), &home, &[], 10_000);

        let value = check(&options, "bash-order-attempt");

        assert_eq!(status(&value), "found");
        assert_eq!(value["shell"], "bash");
        assert_eq!(
            discovered_node("bash-order-attempt"),
            Some(fs::canonicalize(node).unwrap())
        );
    }

    #[test]
    fn reversed_path_precedence_is_followed() {
        let _serial = serial();
        let sandbox = Sandbox::new("reversed");
        let nvm = sandbox.dir("home/.nvm/versions/node/v24.23.0/bin");
        let homebrew = sandbox.dir("homebrew/bin");
        fake_node_in(&sandbox, &nvm);
        let node = fake_node_in(&sandbox, &homebrew);
        fake_dsh_in(&sandbox, &homebrew);
        let home = home_with(&sandbox, &path_of(&[&homebrew, &nvm]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "reversed-attempt");

        assert_eq!(status(&value), "found");
        assert_eq!(
            discovered_node("reversed-attempt"),
            Some(fs::canonicalize(node).unwrap())
        );
    }

    #[test]
    fn standard_locations_are_consulted_only_after_a_path_miss() {
        let _serial = serial();
        let sandbox = Sandbox::new("fallback");
        let empty = sandbox.dir("empty");
        let standards = sandbox.dir("standard");
        let node = fake_node(&sandbox, "standard");
        fake_dsh(&sandbox, "standard");
        let home = home_with(&sandbox, &empty.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[standards], 10_000);

        let value = check(&options, "fallback-attempt");

        assert_eq!(status(&value), "found");
        assert_eq!(
            discovered_node("fallback-attempt"),
            Some(fs::canonicalize(node).unwrap())
        );
    }

    #[test]
    fn a_path_candidate_is_never_replaced_by_a_standard_one() {
        let _serial = serial();
        let sandbox = Sandbox::new("path-first");
        let bin = sandbox.dir("bin");
        let standards = sandbox.dir("standard");
        let node = fake_node(&sandbox, "bin");
        fake_node(&sandbox, "standard");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[standards], 10_000);

        let value = check(&options, "path-first-attempt");

        assert_eq!(status(&value), "found");
        assert_eq!(
            discovered_node("path-first-attempt"),
            Some(fs::canonicalize(node).unwrap())
        );
    }

    #[test]
    fn absent_tools_are_missing_not_unverified() {
        let _serial = serial();
        let sandbox = Sandbox::new("absent");
        let bin = sandbox.dir("bin");
        let standards = sandbox.dir("standard");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[standards], 10_000);

        let value = check(&options, "absent-attempt");

        assert_eq!(status(&value), "missing");
        assert_eq!(code(&value), "MISSING_TOOL");
        assert_eq!(tool(&value, "node"), "missing");
        assert_eq!(tool(&value, "dsh"), "missing");
        assert!(value["runtimeId"].is_null());
    }

    #[test]
    fn one_absent_tool_is_missing() {
        let _serial = serial();
        let sandbox = Sandbox::new("half");
        let bin = sandbox.dir("bin");
        let standards = sandbox.dir("standard");
        fake_node(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[standards], 10_000);

        let value = check(&options, "half-attempt");

        assert_eq!(status(&value), "missing");
        assert_eq!(tool(&value, "node"), "found");
        assert_eq!(tool(&value, "dsh"), "missing");
    }

    #[test]
    fn startup_chatter_is_not_read_as_the_path() {
        let _serial = serial();
        let sandbox = Sandbox::new("chatter");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "echo welcome back");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "chatter-attempt");

        assert_eq!(status(&value), "found");
    }

    #[test]
    fn an_empty_path_entry_is_unverified() {
        let _serial = serial();
        let sandbox = Sandbox::new("empty-entry");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(
            &sandbox,
            &format!("{}::{}", bin.display(), bin.display()),
            "",
        );
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "empty-entry-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "PATH_UNTRUSTED");
    }

    #[test]
    fn a_relative_path_entry_is_unverified() {
        let _serial = serial();
        let sandbox = Sandbox::new("relative-entry");
        sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, "bin:/usr/bin", "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "relative-entry-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "PATH_UNTRUSTED");
    }

    #[test]
    fn a_world_writable_path_entry_is_unverified() {
        let _serial = serial();
        let sandbox = Sandbox::new("open-dir");
        let bin = sandbox.dir("bin");
        let open = sandbox.dir("open");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        fs::set_permissions(&open, fs::Permissions::from_mode(0o777)).unwrap();
        let home = home_with(&sandbox, &path_of(&[&bin, &open]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "open-dir-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "PATH_UNTRUSTED");
    }

    #[test]
    fn an_unsafe_first_candidate_is_not_skipped() {
        let _serial = serial();
        let sandbox = Sandbox::new("unsafe");
        let first = sandbox.dir("first");
        let second = sandbox.dir("second");
        let unsafe_node = fake_node(&sandbox, "first");
        fs::set_permissions(&unsafe_node, fs::Permissions::from_mode(0o777)).unwrap();
        fake_node(&sandbox, "second");
        fake_dsh(&sandbox, "second");
        let home = home_with(&sandbox, &path_of(&[&first, &second]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "unsafe-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "CANDIDATE_UNSAFE");
        assert!(discovered_node("unsafe-attempt").is_none());
    }

    #[test]
    fn a_broken_symlink_is_not_skipped() {
        let _serial = serial();
        let sandbox = Sandbox::new("broken");
        let first = sandbox.dir("first");
        let second = sandbox.dir("second");
        std::os::unix::fs::symlink("../missing", first.join("node")).unwrap();
        fake_node(&sandbox, "second");
        fake_dsh(&sandbox, "second");
        let home = home_with(&sandbox, &path_of(&[&first, &second]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "broken-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "CANDIDATE_UNRESOLVED");
        assert!(discovered_node("broken-attempt").is_none());
    }

    #[test]
    fn an_unresolved_env_shim_is_unverified() {
        let _serial = serial();
        let sandbox = Sandbox::new("shim");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        sandbox.script("bin/dsh", "#!/usr/bin/env mystery-runtime\nexit 0\n");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "shim-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "SHIM_UNRESOLVED");
    }

    #[test]
    fn an_unsupported_shell_is_unverified() {
        let _serial = serial();
        let sandbox = Sandbox::new("shell");
        let bin = sandbox.dir("bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/sh"), &home, &[], 10_000);

        let value = check(&options, "shell-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "SHELL_UNSUPPORTED");
    }

    #[test]
    fn caller_input_is_rejected() {
        let _serial = serial();
        let sandbox = Sandbox::new("input");
        let bin = sandbox.dir("bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 250);

        for attempt in [
            "",
            "with space",
            "../escape",
            "$(id)",
            "a;b",
            "a\nb",
            "--flag",
            "quote'quote",
            &"x".repeat(65),
        ] {
            let value = check(&options, attempt);
            assert_eq!(status(&value), "unverified", "attempt {attempt:?}");
            assert_eq!(code(&value), "INVALID_ATTEMPT", "attempt {attempt:?}");
        }
        assert!(active_pid("with space").is_none());
    }

    #[test]
    fn timeout_terminates_the_owned_child() {
        let _serial = serial();
        let sandbox = Sandbox::new("timeout");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "sleep 5");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 400);

        let handle = thread::spawn(move || check(&options, "timeout-attempt"));
        let pid = wait_pid("timeout-attempt");
        let value = handle.join().unwrap();

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "TIMEOUT");
        assert!(!process_alive(pid));
        assert!(active_pid("timeout-attempt").is_none());
        assert!(
            !value.to_string().contains(sandbox.root.to_str().unwrap()),
            "the refusal retains no personal path"
        );
    }

    #[test]
    fn an_oversized_result_is_reported_as_overflow() {
        let _serial = serial();
        let sandbox = Sandbox::new("overflow");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "yes x | head -c 70000");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "overflow-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "OUTPUT_OVERFLOW");
    }

    #[test]
    fn a_background_descendant_holding_stdout_cannot_block_the_check() {
        let _serial = serial();
        let sandbox = Sandbox::new("descendant");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(
            &sandbox,
            &bin.to_string_lossy(),
            "sleep 60 & echo $! > \"$HOME/sleeper.pid\"",
        );
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);
        let started = Instant::now();

        let value = check(&options, "descendant-attempt");
        let elapsed = started.elapsed();

        assert_eq!(status(&value), "found");
        assert!(
            elapsed < Duration::from_secs(3),
            "the check must not wait for the background descendant: {elapsed:?}"
        );
        let sleeper = fs::read_to_string(home.join("sleeper.pid"))
            .unwrap()
            .trim()
            .parse::<u32>()
            .unwrap();
        assert!(
            !process_alive(sleeper),
            "the owned background process survived the check"
        );
        assert!(active_pid("descendant-attempt").is_none());
    }

    #[test]
    fn cancellation_terminates_the_owned_child() {
        let _serial = serial();
        let sandbox = Sandbox::new("cancel");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "sleep 5");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let handle = thread::spawn(move || check(&options, "cancel-attempt"));
        let pid = wait_pid("cancel-attempt");
        let cancelled = cancel("cancel-attempt");
        let value = handle.join().unwrap();

        assert_eq!(status(&cancelled), "cancelled");
        assert_eq!(status(&value), "cancelled");
        assert_eq!(code(&value), "STOPPED_BY_USER");
        assert!(!process_alive(pid));
        assert!(active_pid("cancel-attempt").is_none());
    }

    #[test]
    fn a_replacement_invalidates_the_earlier_attempt() {
        let _serial = serial();
        let sandbox = Sandbox::new("replace");
        let slow_bin = sandbox.dir("slow");
        let fast_bin = sandbox.dir("fast");
        fake_node(&sandbox, "slow");
        fake_dsh(&sandbox, "slow");
        fake_node(&sandbox, "fast");
        fake_dsh(&sandbox, "fast");
        let slow_home = home_with(&sandbox, &slow_bin.to_string_lossy(), "sleep 5");
        let fast_home = sandbox.dir("fast-home");
        for file in [".zshrc", ".bash_profile"] {
            fs::write(
                fast_home.join(file),
                format!("export PATH=\"{}\"\n", fast_bin.to_string_lossy()),
            )
            .unwrap();
        }
        let slow = probe_options(Path::new("/bin/zsh"), &slow_home, &[], 10_000);
        let fast = probe_options(Path::new("/bin/zsh"), &fast_home, &[], 10_000);

        let first = thread::spawn(move || check(&slow, "first-attempt"));
        let pid = wait_pid("first-attempt");
        let second = thread::spawn(move || check(&fast, "second-attempt"));
        let first_value = first.join().unwrap();
        let second_value = second.join().unwrap();

        assert_eq!(status(&first_value), "cancelled");
        assert_eq!(code(&first_value), "STALE_ATTEMPT");
        assert_eq!(status(&second_value), "found");
        assert!(!process_alive(pid));
        assert!(discovered_node("first-attempt").is_none());
        assert!(discovered_node("second-attempt").is_some());
    }

    #[test]
    fn a_runtime_id_is_bound_to_one_cycle() {
        let _serial = serial();
        let sandbox = Sandbox::new("identity");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "identity-attempt");
        let id = value["runtimeId"].as_str().unwrap().to_string();

        assert_eq!(status(&value), "found");
        assert_eq!(id.len(), 32);
        assert!(identity_current(&id));
        assert!(!identity_current("forged"));

        let empty = sandbox.dir("empty");
        let failing_home = home_with(&sandbox, &empty.to_string_lossy(), "");
        let failing = probe_options(Path::new("/bin/sh"), &failing_home, &[], 250);
        let failed = check(&failing, "identity-attempt");

        assert_eq!(status(&failed), "unverified");
        assert!(!identity_current(&id));
    }

    #[test]
    fn cancellation_invalidates_a_finished_cycle() {
        let _serial = serial();
        let sandbox = Sandbox::new("cancel-after");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "finished-attempt");
        let id = value["runtimeId"].as_str().unwrap().to_string();
        assert!(identity_current(&id));

        let cancelled = cancel("finished-attempt");

        assert_eq!(status(&cancelled), "idle");
        assert!(!identity_current(&id));
    }

    #[test]
    fn discovery_alone_never_claims_onboarding_success() {
        let _serial = serial();
        let sandbox = Sandbox::new("readiness");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "readiness-attempt");
        let text = value.to_string();

        assert_eq!(status(&value), "found");
        assert!(!text.contains("verified"));
        assert!(!text.contains("ready"));
        assert!(!text.contains("onboard"));
        assert_eq!(status(&value), "found");
    }

    #[test]
    fn ambiguous_frames_are_unverified() {
        assert_eq!(
            frame_path(b"noise\nBEGIN\n/usr/bin:/bin\nEND\n", "BEGIN", "END").unwrap(),
            "/usr/bin:/bin"
        );
        assert!(frame_path(b"BEGIN\n/usr/bin\n", "BEGIN", "END").is_err());
        assert!(frame_path(b"BEGIN\n/usr/bin\nEND\nBEGIN\n/bin\nEND\n", "BEGIN", "END").is_err());
        assert!(frame_path(b"BEGIN\n/usr/bin\nEND\ntrailing", "BEGIN", "END").is_err());
        assert!(frame_path(b"BEGIN\n/usr/bin\n/bin\nEND\n", "BEGIN", "END").is_err());
        assert!(frame_path(b"END\n/usr/bin\nBEGIN\n", "BEGIN", "END").is_err());
    }

    #[test]
    fn trusted_shells_are_limited_to_system_zsh_and_bash() {
        assert_eq!(trusted_shell(Path::new("/bin/zsh")).unwrap(), Shell::Zsh);
        assert_eq!(trusted_shell(Path::new("/bin/bash")).unwrap(), Shell::Bash);
        let refused = trusted_shell(Path::new("/bin/sh")).unwrap_err();
        assert_eq!(refused.code, "SHELL_UNSUPPORTED");
    }
}
