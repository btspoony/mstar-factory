//! The desktop host's fixed runtime probe, a native module of its own (`nsh.json` `"dependencies"`).
//!
//! `HostProof` asks this module to check the user's environment. The native side selects the OS
//! user's default shell, loads a fresh login/interactive shell with fixed input in a neutral
//! directory, and resolves the external `node` and `dsh` executables in the resulting PATH order.
//! TypeScript never supplies a command, argument, path, environment variable or URL: an attempt
//! name is the only input, and it is only a correlation token.
//!
//! The check answers with allowlisted observations and, for one verification cycle, an opaque
//! [`RuntimeIdentity`] handle. `dsh_check` and `account_check` consume that handle, revalidate the
//! canonical executables and their interpreters, and run only fixed invocations against the
//! dedicated `<data dir>/foreman` target. Canonical paths and the selected PATH stay native; a
//! later environment check, cancellation or process exit invalidates the handle. Nothing survives
//! a launch.

use std::ffi::{CStr, OsStr, OsString};
use std::fs;
use std::io::Read;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::os::unix::io::{AsRawFd, RawFd};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU8, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use nsh_core::prelude::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// What the nshm exports to TSX, imported from `runtime-probe`.
/// The engine's data directory, captured by [`Registry::setup`] when the core takes its sets.
/// `nsh_core::data_dir()` is thread-local engine context; a module task may not run on that
/// thread, but the setup function does.
static DATA_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

#[native_module("runtime-probe")]
fn native(registry: &mut Registry) {
    registry.setup(|| {
        if let Ok(mut slot) = DATA_DIR.lock() {
            *slot = nsh_core::data_dir();
        }
    });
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
    /// code, reason, attempt, runtimeId, shell, tools, nodeVersion, nodeVersionCode }`. `found`
    /// means only that both executables resolved safely; it is not onboarding success. A
    /// `runtimeId` is issued only for `found`; a later environment check, a matching cancellation
    /// or process exit invalidates it, while `dsh_check` and `account_check` consume it without
    /// clearing it. A `missing` answer still carries the lone discovered node's own bounded
    /// version, and no runtime identity, so one absent partner never hides the other's evidence.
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

    /// Verifies the previously discovered pair at use: both canonical executables and their
    /// interpreters are unchanged, the DSH installation reports the locked version through the
    /// resolved node, and the dedicated Factory profile's **effective** composition (including the
    /// `$DSH_HOME/cordis.patch.yml` home layer) is exactly the query-only four-row tree. The
    /// official plugin must be the shipped manifest and source bytes. `runtimeId` is the opaque
    /// handle a `found` environment check issued. Answers `{ status: "verified" | "incompatible" |
    /// "unverified" | "cancelled", code, reason, attempt, runtimeId, version, nodeVersion,
    /// profileId, dshHome, workspaceDir }`; the last three are the dedicated target's opaque
    /// identities, never a path.
    pub fn dsh_check(attempt: String, runtime_id: String) -> Later<String> {
        // A synchronous module call runs in the JS call on the engine thread; `Later` starts the
        // task afterwards. Capturing the engine-context data directory here is what keeps it
        // available: `nsh_core::data_dir()` is `None` off that thread.
        let options = Options::production_with_data_dir();
        Later::new(async move {
            match off_thread(move || inspect_target(&options, &attempt, &runtime_id, Inspect::Composition)).await {
                Some(value) => Ok::<String, JsError>(value.to_string()),
                None => Ok::<String, JsError>(failed()),
            }
        })
    }

    /// Starts the dedicated query-only profile in one fresh DSH process and accepts the official
    /// plugin's single report: one process, exactly one `getProfile` call, no prefetch. `runtimeId`
    /// is revalidated before use and the whole child is bounded and cancellable. Answers
    /// `{ status: "verified" | "unauthenticated" | "unverified" | "cancelled", code, reason,
    /// attempt, runtimeId, target, profile, plugin, pluginVersion, processes, getProfileCalls,
    /// prefetched, profileId, dshHome, workspaceDir }`; the last three are the dedicated target's
    /// opaque identities, never a path.
    pub fn account_check(attempt: String, runtime_id: String) -> Later<String> {
        let options = Options::production_with_data_dir();
        Later::new(async move {
            match off_thread(move || inspect_target(&options, &attempt, &runtime_id, Inspect::Account)).await {
                Some(value) => Ok::<String, JsError>(value.to_string()),
                None => Ok::<String, JsError>(failed()),
            }
        })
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
    /// The bounded `<node> --version` read of the discovered runtime.
    version_deadline: Duration,
    /// The most result bytes retained from the shell's standard output.
    output_cap: usize,
    /// The dedicated Foreman root instead of `<data dir>/foreman` (tests only).
    foreman_root: Option<PathBuf>,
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
            version_deadline: VERSION_DEADLINE,
            output_cap: 64 * 1024,
            foreman_root: None,
        }
    }

    /// [`Options::production`] plus the engine's data directory captured on the caller's thread.
    /// `nsh_core::data_dir()` reads the engine's thread-local context and returns `None` inside
    /// `off_thread`; `updater-native` likewise resolves its locator before moving the work.
    fn production_with_data_dir() -> Self {
        let mut options = Self::production();
        let captured = DATA_DIR
            .lock()
            .ok()
            .and_then(|slot| slot.clone());
        options.foreman_root = nsh_core::data_dir().or(captured);
        options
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
    Incompatible,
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

    fn incompatible(code: &'static str, reason: impl Into<String>) -> Self {
        Self {
            kind: RefusalKind::Incompatible,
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
    let (generation, stop) = begin(attempt, true);
    match discover(options, &stop, generation) {
        Ok(Discovery::Found(identity)) => {
            let shell = identity.shell;
            // One bounded version read of the discovered node, outside the active lock so a cancel
            // still reaches it: the allowlisted observation the node check reports.
            let version = match node_version(
                &identity.node.canonical,
                &identity.path,
                &stop,
                generation,
                options.version_deadline,
            ) {
                Ok(version) => version,
                Err(failure) => {
                    return match settle(generation) {
                        Some(RUNNING) => refusal_json(attempt, &failure),
                        Some(code) => stopped_json(attempt, code),
                        None => stopped_json(attempt, REPLACED),
                    };
                }
            };
            let mut active = active_lock();
            match active.as_mut() {
                Some(live) if live.generation == generation => {
                    let code = live.stop.load(Ordering::SeqCst);
                    if code == RUNNING {
                        let id = register_identity(attempt, identity, runtime_id);
                        *active = None;
                        found_json(attempt, shell, &id, &version)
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
            node,
            dsh_found,
            path,
        }) => {
            let node_found = node.is_some();
            // A lone discovered node is independent evidence: read the same bounded version the
            // full pair gets, so a missing partner never hides a version a person can act on.
            let version = match node {
                Some(node) => match node_version(
                    &node.canonical,
                    &path,
                    &stop,
                    generation,
                    options.version_deadline,
                ) {
                    Ok(version) => Some(version),
                    Err(failure) => {
                        return match settle(generation) {
                            Some(RUNNING) => refusal_json(attempt, &failure),
                            Some(code) => stopped_json(attempt, code),
                            None => stopped_json(attempt, REPLACED),
                        };
                    }
                },
                None => None,
            };
            match settle(generation) {
                Some(RUNNING) => missing_json(attempt, shell, node_found, dsh_found, version.as_ref()),
                Some(code) => stopped_json(attempt, code),
                None => stopped_json(attempt, REPLACED),
            }
        }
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

fn begin(attempt: &str, clear_identity: bool) -> (u64, Arc<AtomicU8>) {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst);
    let stop = Arc::new(AtomicU8::new(RUNNING));
    let mut active = active_lock();
    // A follow-up check consumes the handle; only a new environment pass invalidates it.
    if clear_identity {
        *identity_lock() = None;
    }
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
    let search = validate_path(&payload, uid)?;
    let node = resolve_tool("node", &search.directories, &options.standard_paths, uid, 0)?;
    let dsh = resolve_tool("dsh", &search.directories, &options.standard_paths, uid, 0)?;
    // A relative entry selected no directory here. It only refuses the answer when it actually
    // holds a candidate, so a stale relative entry cannot block a clean absolute PATH and a
    // relative entry can never be silently resolved from another directory.
    let shell_cwd = std::env::temp_dir();
    for entry in &search.relative {
        for name in ["node", "dsh"] {
            if fs::symlink_metadata(shell_cwd.join(entry).join(name)).is_ok() {
                return Err(Failure::unverified(
                    "PATH_UNTRUSTED",
                    "a relative PATH entry holds an executable candidate",
                ));
            }
        }
    }
    let code = stop.load(Ordering::SeqCst);
    if code != RUNNING {
        return Err(stopped_failure(code));
    }
    match (node, dsh) {
        (Some(node), Some(dsh)) => Ok(Discovery::Found(RuntimeIdentity {
            shell,
            node,
            dsh,
            path: search.directories,
        })),
        (node, dsh) => Ok(Discovery::Missing {
            shell,
            node,
            dsh_found: dsh.is_some(),
            path: search.directories,
        }),
    }
}

const BASELINE_PATH: &str = "/usr/bin:/bin";
const PRINTF: &str = "/usr/bin/printf";
const PRINTENV: &str = "/usr/bin/printenv";
const KILL: &str = "/bin/kill";
const PS: &str = "/bin/ps";
const POLL: Duration = Duration::from_millis(20);
const GRACE: Duration = Duration::from_millis(500);
const KILL_GRACE: Duration = Duration::from_millis(250);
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
        // attach_pid stores the pid before it reports a concurrent stop: remove it before the
        // child is reaped so no later cancel can signal a recycled pid.
        detach_pid(generation);
        terminate_child(&mut child, pid, GRACE)?;
        return Err(stopped_failure(stop.load(Ordering::SeqCst)));
    }
    let Some(mut stdout) = child.stdout.take() else {
        detach_pid(generation);
        terminate_child(&mut child, pid, GRACE)?;
        return Err(Failure::unverified(
            "SHELL_UNAVAILABLE",
            "the default shell's result stream is unavailable",
        ));
    };
    if let Err(failure) = nonblocking(stdout.as_raw_fd()) {
        detach_pid(generation);
        terminate_child(&mut child, pid, GRACE)?;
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
    terminate_child(&mut child, pid, grace)?;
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

/// How many live processes the owned process group still has. Zombies are terminated but not
/// yet reaped by their parent or launchd; they are not a reason to keep waiting.
#[derive(PartialEq, Eq)]
enum GroupState {
    Gone,
    ZombiesOnly,
    Alive,
}

fn group_state(pgid: u32) -> GroupState {
    // The process table distinguishes zombies; `kill(-pgid, 0)` alone reports EPERM for a
    // zombie-only group in a sandboxed host, which would read as "alive" forever. When the
    // table shows members, trust it. When it shows none (or cannot be read), fall back to the
    // signal probe: only ESRCH is proof the group is gone.
    match process_group_states(pgid) {
        Some(states) if !states.is_empty() => {
            if states.iter().all(|state| state.starts_with('Z')) {
                GroupState::ZombiesOnly
            } else {
                GroupState::Alive
            }
        }
        _ => {
            let result = unsafe { libc::kill(-(pgid as libc::pid_t), 0) };
            if result == -1 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
                GroupState::Gone
            } else {
                GroupState::Alive
            }
        }
    }
}

/// The process states of `pgid`'s members, or `None` when the process table cannot be read.
/// Only the group id and state are read; no command line or personal path is retained.
fn process_group_states(pgid: u32) -> Option<Vec<String>> {
    let output = Command::new(PS)
        .args(["-axo", "pgid=,stat="])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut states = Vec::new();
    for line in text.lines() {
        let mut fields = line.split_whitespace();
        let Some(group) = fields.next() else {
            continue;
        };
        let Some(state) = fields.next() else {
            continue;
        };
        if group.parse::<u32>().ok() == Some(pgid) {
            states.push(state.to_string());
        }
    }
    Some(states)
}

/// Terminates and reaps the shell's whole process group. The leader stays unreaped until the
/// group is gone (or only zombies remain), so its pid cannot be recycled while signals are
/// being sent. A TERM-ignoring descendant is escalated to KILL within the grace; if any live
/// member remains, the check reports a cleanup failure rather than an unclean success.
fn terminate_child(child: &mut Child, pid: u32, grace: Duration) -> Result<(), Failure> {
    signal_group(pid, "-TERM");
    let start = Instant::now();
    loop {
        match group_state(pid) {
            GroupState::Gone | GroupState::ZombiesOnly => {
                return if reap_leader(child) {
                    Ok(())
                } else {
                    Err(Failure::unverified(
                        "CLEANUP_FAILED",
                        "the default shell's process could not be reaped",
                    ))
                };
            }
            GroupState::Alive => {
                if start.elapsed() >= grace {
                    break;
                }
                thread::sleep(POLL);
            }
        }
    }

    signal_group(pid, "-KILL");
    let killed = Instant::now();
    loop {
        match group_state(pid) {
            GroupState::Gone | GroupState::ZombiesOnly => {
                return if reap_leader(child) {
                    Ok(())
                } else {
                    Err(Failure::unverified(
                        "CLEANUP_FAILED",
                        "the default shell's process could not be reaped",
                    ))
                };
            }
            GroupState::Alive => {
                if killed.elapsed() >= KILL_GRACE {
                    break;
                }
                thread::sleep(POLL);
            }
        }
    }

    // The leader must not be left running or unreaped: wait for it, but never without a bound.
    let reaped = reap_leader(child);
    if reaped {
        Err(Failure::unverified(
            "CLEANUP_FAILED",
            "an owned process in the shell's process group survived termination",
        ))
    } else {
        Err(Failure::unverified(
            "CLEANUP_FAILED",
            "the default shell's process group could not be reaped",
        ))
    }
}

/// Reaps the shell leader within the kill grace; false when it is still not waitable.
fn reap_leader(child: &mut Child) -> bool {
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => {
                if start.elapsed() >= KILL_GRACE {
                    return false;
                }
                thread::sleep(POLL);
            }
            Err(_) => return false,
        }
    }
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

/// The PATH a discovery may resolve through, and the relative entries it may not resolve
/// through: a relative entry names no trusted directory, so it is deferred until the answer
/// knows whether it would have contributed a candidate.
struct SearchPath {
    directories: Vec<PathBuf>,
    relative: Vec<PathBuf>,
}

fn validate_path(payload: &str, uid: u32) -> Result<SearchPath, Failure> {
    let untrusted = |reason: &'static str| Failure::unverified("PATH_UNTRUSTED", reason);
    let mut directories = Vec::new();
    let mut relative = Vec::new();
    for entry in payload.split(':') {
        if entry.is_empty() {
            return Err(untrusted("the default shell's PATH has an empty entry"));
        }
        if entry.bytes().any(|byte| byte.is_ascii_control()) {
            return Err(untrusted(
                "the default shell's PATH has a control character",
            ));
        }
        let path = Path::new(entry);
        if !entry.starts_with('/') {
            // Selected by nobody here; the candidate check in `discover` decides whether it
            // makes the answer ambiguous.
            relative.push(path.to_path_buf());
            continue;
        }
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
                // The owner's own directory is trusted: a group that can write it is a group the
                // owner already belongs to. Any other writer, including another user's group, is
                // not, and a world-writable entry is never trusted.
                if metadata.mode() & 0o002 != 0 {
                    return Err(untrusted("a PATH entry is writable by any user"));
                }
                if metadata.mode() & 0o020 != 0 && metadata.uid() != uid {
                    return Err(untrusted(
                        "a PATH entry is writable by another user's group",
                    ));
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
    Ok(SearchPath {
        directories,
        relative,
    })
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
    let fingerprint = file_id(&canonical)?;
    let interpreter_fingerprint = match &interpreter {
        Some(path) => Some(file_id(path)?),
        None => None,
    };
    Ok(ToolIdentity {
        canonical,
        interpreter,
        fingerprint,
        interpreter_fingerprint,
    })
}

/// The file identity observed at discovery. A later check must find the same one: a replaced
/// executable or a changed interpreter is a new target, never a silent substitution.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileId {
    dev: u64,
    ino: u64,
    size: u64,
    mtime: i64,
    mtime_nsec: i64,
}

fn file_id(path: &Path) -> Result<FileId, Failure> {
    let metadata = fs::metadata(path).map_err(|_| {
        Failure::unverified(
            "CANDIDATE_UNRESOLVED",
            "an executable candidate cannot be revalidated",
        )
    })?;
    Ok(FileId {
        dev: metadata.dev(),
        ino: metadata.ino(),
        size: metadata.size(),
        mtime: metadata.mtime(),
        mtime_nsec: metadata.mtime_nsec(),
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
        RefusalKind::Incompatible => "incompatible",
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

fn found_json(
    attempt: &str,
    shell: Shell,
    runtime_id: &str,
    observation: &NodeVersion,
) -> Value {
    json!({
        "status": "found",
        "code": Value::Null,
        "reason": "discovery only: both executables resolved in the default shell PATH order",
        "attempt": attempt,
        "runtimeId": runtime_id,
        "shell": shell.name(),
        "tools": { "node": "found", "dsh": "found" },
        // The discovered node's own report; `null` when the read yielded no version, beside a
        // safe classification of why (never the raw output).
        "nodeVersion": observation.version,
        "nodeVersionCode": observation.code,
    })
}

struct NodeVersion {
    version: Option<String>,
    code: Option<&'static str>,
}

/// One bounded, cancellable `<node> --version` read of a discovered node. Only a `vX.Y.Z`-shaped
/// answer is returned; anything else stays `None`, so a caller can never read a claim it did not see.
fn node_version(
    node: &Path,
    path: &[PathBuf],
    stop: &AtomicU8,
    generation: u64,
    deadline: Duration,
) -> Result<NodeVersion, Failure> {
    let output = run_child(
        node,
        &[OsString::from("--version")],
        &[
            ("PATH".into(), OsString::from(search_path(path))),
            ("NO_COLOR".into(), OsString::from("1")),
            ("TERM".into(), OsString::from("dumb")),
        ],
        &std::env::temp_dir(),
        stop,
        generation,
        deadline,
        4096,
        true,
        |_| false,
    )?;
    let text = match std::str::from_utf8(&output) {
        Ok(text) => text.trim().to_string(),
        Err(_) => {
            return Ok(NodeVersion {
                version: None,
                code: Some("VERSION_NON_TEXT"),
            });
        }
    };
    if text.is_empty() {
        return Ok(NodeVersion {
            version: None,
            code: Some("VERSION_EMPTY"),
        });
    }
    let digits = text.strip_prefix('v').unwrap_or(&text);
    let parts: Vec<&str> = digits.split('.').collect();
    let shaped = parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()));
    if shaped {
        Ok(NodeVersion {
            version: Some(text),
            code: None,
        })
    } else {
        Ok(NodeVersion {
            version: None,
            code: Some("VERSION_MALFORMED"),
        })
    }
}

fn missing_json(
    attempt: &str,
    shell: Shell,
    node_found: bool,
    dsh_found: bool,
    version: Option<&NodeVersion>,
) -> Value {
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
        // The lone node's own bounded report, null when the search found no node or the read
        // yielded no version-shaped answer.
        "nodeVersion": version.and_then(|version| version.version.clone()),
        "nodeVersionCode": version.and_then(|version| version.code),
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

// --- The dedicated DSH target and its fixed checks --------------------------------------

/// The one app release lock (`packages/hub/src/release-lock.json`): read at build time, so the
/// desktop can never accept a DSH release the Hub does not ship. The version is derived from it.
const RELEASE_LOCK: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../../packages/hub/src/release-lock.json"
));

/// The one DSH release the desktop accepts; the Hub lock is the only handwriting, never a copy.
static PINNED_DSH: LazyLock<String> = LazyLock::new(|| {
    serde_json::from_str::<Value>(RELEASE_LOCK)
        .ok()
        .and_then(|lock| lock.get("dsh").and_then(Value::as_str).map(str::to_owned))
        .expect("release-lock.json must name the dsh version")
});

/// The supported Node range, from the same lock and the same `^X.Y.Z` / `>=X.Y.Z` alternatives
/// `release-lock.ts` evaluates. A re-pin edits the lock only.
static NODE_RANGE: LazyLock<String> = LazyLock::new(|| {
    serde_json::from_str::<Value>(RELEASE_LOCK)
        .ok()
        .and_then(|lock| lock.get("nodeRange").and_then(Value::as_str).map(str::to_owned))
        .expect("release-lock.json must name the supported node range")
});
/// The query-only profile external setup installs under the dedicated DSH home.
const PROFILE: &str = "factory-brain";
const PLUGIN_NAME: &str = "@mstar-factory/dsh-brain-check";
const PLUGIN_VERSION: &str = "0.1.0";
/// SHA-256 of the shipped `index.js`; the installed plugin must be those bytes, not only that
/// manifest. A user-installed package may replace it, and that answer is not this plugin's.
const PLUGIN_INDEX_SHA256: &str =
    "f3aea1be224272906e4e613af9c9066f6429f1b47b0c82739fa00f245debd0c9";
/// The exact effective four-row tree `--dump-config` must print, in order.
const ROWS: [(&str, &str); 4] = [
    ("credentials", "@deepseek-ai/dsh-credentials-local"),
    ("authorization", "@deepseek-ai/dsh-authorization"),
    ("deepseek-account", "@deepseek-ai/dsh-deepseek-account"),
    ("factory-brain-check", "@mstar-factory/dsh-brain-check"),
];
const BRAIN_MARKER: &str = "__MSTAR_BRAIN__";
const VERSION_DEADLINE: Duration = Duration::from_secs(20);
const ACCOUNT_DEADLINE: Duration = Duration::from_secs(30);

/// The exact composition the dedicated profile must carry: four rows, no model, turn, tool or
/// webserver row. The external setup copies this text; any other bytes are a different profile.
const COMPOSITION: &str = r#"# The Factory brain-check profile: exactly four rows, no model, turn, tool or webserver row.
# Installed by the user's external setup as $DSH_HOME/profiles/factory-brain/cordis.patch.yml.
- insert:
    - id: credentials
      name: '@deepseek-ai/dsh-credentials-local'

    - id: authorization
      name: '@deepseek-ai/dsh-authorization'

    - id: deepseek-account
      name: '@deepseek-ai/dsh-deepseek-account'

    - id: factory-brain-check
      name: '@mstar-factory/dsh-brain-check'
"#;

#[derive(Clone, Copy)]
enum Inspect {
    Composition,
    Account,
}

fn valid_runtime_id(runtime_id: &str) -> bool {
    runtime_id.len() == 32
        && runtime_id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn registered_identity(runtime_id: &str) -> Option<RuntimeIdentity> {
    identity_lock()
        .as_ref()
        .filter(|registered| registered.id == runtime_id)
        .map(|registered| registered.identity.clone())
}

fn inspect_target(options: &Options, attempt: &str, runtime_id: &str, mode: Inspect) -> Value {
    if !valid_attempt(attempt) {
        return invalid_json();
    }
    if !valid_runtime_id(runtime_id) {
        return target_refusal(
            attempt,
            runtime_id,
            &Failure::unverified(
                "RUNTIME_INVALID",
                "a runtime identity is 32 lowercase hexadecimal characters",
            ),
            None,
        );
    }
    let Some(identity) = registered_identity(runtime_id) else {
        return target_refusal(
            attempt,
            runtime_id,
            &Failure::unverified(
                "RUNTIME_STALE",
                "the runtime identity is not one this process discovered",
            ),
            None,
        );
    };
    let (generation, stop) = begin(attempt, false);
    // Once the dedicated target resolves, even a refusal names it by the same opaque identities.
    let mut ids: Option<TargetIds> = None;
    match run_inspection(
        options, &identity, attempt, runtime_id, mode, &stop, generation, &mut ids,
    ) {
        Ok(value) => match settle(generation) {
            Some(RUNNING) => value,
            Some(code) => target_cancelled(attempt, code),
            None => target_cancelled(attempt, REPLACED),
        },
        Err(failure) => match settle(generation) {
            Some(RUNNING) => target_refusal(attempt, runtime_id, &failure, ids.as_ref()),
            Some(code) => target_cancelled(attempt, code),
            None => target_cancelled(attempt, REPLACED),
        },
    }
}

fn run_inspection(
    options: &Options,
    identity: &RuntimeIdentity,
    attempt: &str,
    runtime_id: &str,
    mode: Inspect,
    stop: &AtomicU8,
    generation: u64,
    ids: &mut Option<TargetIds>,
) -> Result<Value, Failure> {
    let uid = unsafe { libc::getuid() };
    revalidate(identity, uid)?;
    let target = foreman_target(options, uid)?;
    *ids = Some(target_ids(&target));
    validate_composition(&target, uid)?;
    validate_effective_composition(identity, &target, stop, generation)?;
    let (node_version, dsh_version) =
        locked_versions(identity, &target, options.version_deadline, stop, generation)?;
    let opaque = target_ids(&target);
    if matches!(mode, Inspect::Composition) {
        return Ok(json!({
            "status": "verified",
            "code": Value::Null,
            "reason": "the locked DSH release reports its version through the resolved node, and the dedicated profile is the exact query-only composition",
            "attempt": attempt,
            "runtimeId": runtime_id,
            "version": dsh_version,
            "nodeVersion": node_version,
            "profileId": opaque.profile,
            "dshHome": opaque.dsh_home,
            "workspaceDir": opaque.workspace,
        }));
    }
    let output = run_account(identity, &target, attempt, runtime_id, stop, generation)?;
    let report = brain_report(&output, attempt, runtime_id)?;
    let status = match report["status"].as_str() {
        Some("verified") => "verified",
        Some("unauthenticated") => "unauthenticated",
        _ => {
            let malformed_correlation =
                report["code"].as_str() == Some("ACCOUNT_ROUTE_MALFORMED");
            let (code, reason) = if malformed_correlation {
                (
                    "ACCOUNT_ROUTE_MALFORMED",
                    "the official plugin refused the correlation environment",
                )
            } else {
                (
                    "ACCOUNT_QUERY_FAILED",
                    "the official plugin reported no current account evidence",
                )
            };
            return Err(Failure::unverified(code, reason));
        }
    };
    Ok(json!({
        "status": status,
        "code": Value::Null,
        "reason": if status == "verified" {
            "one fresh DSH process answered the single getProfile call for this runtime"
        } else {
            "one fresh DSH process answered without an account grant; this proves connectivity only"
        },
        "attempt": attempt,
        "runtimeId": runtime_id,
        "target": target_identity(&target),
        "profileId": opaque.profile,
        "dshHome": opaque.dsh_home,
        "workspaceDir": opaque.workspace,
        "profile": PROFILE,
        "plugin": PLUGIN_NAME,
        "pluginVersion": PLUGIN_VERSION,
        "processes": 1,
        "getProfileCalls": 1,
        "prefetched": false,
    }))
}

fn target_refusal(
    attempt: &str,
    runtime_id: &str,
    failure: &Failure,
    ids: Option<&TargetIds>,
) -> Value {
    let status = match failure.kind {
        RefusalKind::Unverified => "unverified",
        RefusalKind::Incompatible => "incompatible",
        RefusalKind::Cancelled => "cancelled",
    };
    let mut value = json!({
        "status": status,
        "code": failure.code,
        "reason": failure.reason,
        "attempt": attempt,
        "runtimeId": if failure.kind == RefusalKind::Cancelled { Value::Null } else { Value::String(runtime_id.to_string()) },
        // A refusal before the target resolves names no target; the fields stay present and null.
        "profileId": Value::Null,
        "dshHome": Value::Null,
        "workspaceDir": Value::Null,
    });
    if let Some(ids) = ids {
        value["profileId"] = Value::String(ids.profile.to_string());
        value["dshHome"] = Value::String(ids.dsh_home.clone());
        value["workspaceDir"] = Value::String(ids.workspace.clone());
    }
    value
}

fn target_cancelled(attempt: &str, code: u8) -> Value {
    target_refusal(attempt, "", &stopped_failure(code), None)
}

/// Revalidation is part of the check, not the discovery: a replaced executable, a changed
/// interpreter or a vanished file invalidates the handle instead of being used.
fn revalidate(identity: &RuntimeIdentity, uid: u32) -> Result<(), Failure> {
    let stale = || {
        Failure::unverified(
            "RUNTIME_STALE",
            "the resolved runtime changed since the environment check",
        )
    };
    for tool in [&identity.node, &identity.dsh] {
        let canonical = fs::canonicalize(&tool.canonical).map_err(|_| stale())?;
        if canonical != tool.canonical
            || file_id(&canonical)? != tool.fingerprint
            || validate_file(&tool.canonical, uid)? != tool.canonical
        {
            return Err(stale());
        }
        if let Some(interpreter) = &tool.interpreter {
            let canonical = fs::canonicalize(interpreter).map_err(|_| stale())?;
            if canonical != *interpreter
                || Some(file_id(interpreter)?) != tool.interpreter_fingerprint
            {
                return Err(stale());
            }
        }
    }
    Ok(())
}

struct ForemanTarget {
    root: PathBuf,
    home: PathBuf,
    workspace: PathBuf,
    profile: PathBuf,
}

fn foreman_target(options: &Options, uid: u32) -> Result<ForemanTarget, Failure> {
    let data = match &options.foreman_root {
        Some(root) => root.clone(),
        None => nsh_core::data_dir()
            .or_else(|| DATA_DIR.lock().ok().and_then(|slot| slot.clone()))
            .ok_or_else(data_dir_unavailable)?,
    };
    let root = data.join("foreman");
    let home = root.join("dsh-home");
    let workspace = root.join("workspace");
    let profile = home.join("profiles").join(PROFILE);
    for path in [&root, &home, &workspace, &profile] {
        safe_dir(path, uid)?;
    }
    let canonical = fs::canonicalize(&root).map_err(|_| target_missing())?;
    for path in [&home, &workspace, &profile] {
        if !fs::canonicalize(path)
            .map_err(|_| target_missing())?
            .starts_with(&canonical)
        {
            return Err(Failure::unverified(
                "FOREMAN_TARGET_UNSAFE",
                "the dedicated Foreman target resolves outside its own root",
            ));
        }
    }
    Ok(ForemanTarget {
        root,
        home,
        workspace,
        profile,
    })
}

fn data_dir_unavailable() -> Failure {
    Failure::unverified(
        "DATA_DIR_UNAVAILABLE",
        "the native module has no engine data directory",
    )
}

fn target_missing() -> Failure {
    Failure::unverified(
        "FOREMAN_TARGET_MISSING",
        "the dedicated Foreman target is not prepared",
    )
}

fn safe_dir(path: &Path, uid: u32) -> Result<(), Failure> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(target_missing());
        }
        Err(_) => {
            return Err(Failure::unverified(
                "FOREMAN_TARGET_UNSAFE",
                "the dedicated Foreman target cannot be inspected",
            ));
        }
    };
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata.mode() & 0o022 != 0
        || metadata.uid() != uid
    {
        return Err(Failure::unverified(
            "FOREMAN_TARGET_UNSAFE",
            "the dedicated Foreman target is not an owned, non-writable directory",
        ));
    }
    Ok(())
}

fn read_manifest(path: &Path) -> Result<Value, Failure> {
    let metadata = fs::metadata(path).map_err(|_| target_missing())?;
    if metadata.len() > 64 * 1024 {
        return Err(composition_mismatch());
    }
    let bytes = fs::read(path).map_err(|_| target_missing())?;
    serde_json::from_slice(&bytes).map_err(|_| composition_mismatch())
}

fn composition_mismatch() -> Failure {
    Failure::incompatible(
        "COMPOSITION_MISMATCH",
        "the dedicated profile is not the exact query-only Factory composition",
    )
}

fn validate_composition(target: &ForemanTarget, uid: u32) -> Result<(), Failure> {
    let patch =
        fs::read(target.profile.join("cordis.patch.yml")).map_err(|_| composition_mismatch())?;
    if patch != COMPOSITION.as_bytes() {
        return Err(composition_mismatch());
    }
    let profile = read_manifest(&target.profile.join("package.json"))?;
    let bundles = profile
        .get("dsh")
        .and_then(|dsh| dsh.get("profile"))
        .and_then(|profile| profile.get("bundles"));
    if !matches!(bundles, Some(Value::Array(rows)) if rows.is_empty()) {
        return Err(composition_mismatch());
    }
    let package = target
        .profile
        .join("node_modules")
        .join("@mstar-factory")
        .join("dsh-brain-check");
    let plugin = read_manifest(&package.join("package.json"))?;
    if plugin.get("name").and_then(Value::as_str) != Some(PLUGIN_NAME)
        || plugin.get("version").and_then(Value::as_str) != Some(PLUGIN_VERSION)
        || plugin
            .get("engines")
            .and_then(|engines| engines.get("dsh"))
            .and_then(Value::as_str)
            != Some(PINNED_DSH.as_str())
    {
        return Err(Failure::incompatible(
            "PLUGIN_MISMATCH",
            "the official plugin is not the declared name, version and dsh engine",
        ));
    }
    validate_plugin_source(&package.join("index.js"), uid)
}

/// The loaded marker proves the plugin that ran; the source digest proves it is the shipped
/// plugin, not another package that kept the manifest. The package directory may be a link
/// created by the user's installer; the entry file itself must be an owned, non-writable regular
/// file with exactly the shipped bytes.
fn validate_plugin_source(path: &Path, uid: u32) -> Result<(), Failure> {
    let metadata = fs::symlink_metadata(path).map_err(|_| plugin_mismatch())?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.mode() & 0o022 != 0
        || (metadata.uid() != 0 && metadata.uid() != uid)
        || metadata.len() > 64 * 1024
    {
        return Err(plugin_mismatch());
    }
    let bytes = fs::read(path).map_err(|_| plugin_mismatch())?;
    if sha256_hex(&bytes) != PLUGIN_INDEX_SHA256 {
        return Err(plugin_mismatch());
    }
    Ok(())
}

fn plugin_mismatch() -> Failure {
    Failure::incompatible(
        "PLUGIN_MISMATCH",
        "the official plugin is not the declared name, version and source",
    )
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// The profile files are only the layer external setup installs. DSH also applies the
/// `$DSH_HOME/cordis.patch.yml` home layer over every profile, so the check composes the
/// effective tree with the fixed `--dump-config` and accepts exactly four allowlisted rows in
/// order. `--dump-config` prints the composed entry list and exits without mounting a plugin or
/// starting a model.
fn validate_effective_composition(
    identity: &RuntimeIdentity,
    target: &ForemanTarget,
    stop: &AtomicU8,
    generation: u64,
) -> Result<(), Failure> {
    let output = run_child(
        &identity.node.canonical,
        &[
            identity.dsh.canonical.as_os_str().to_owned(),
            OsString::from("--profile"),
            OsString::from(PROFILE),
            OsString::from("--dump-config"),
        ],
        &base_env(target, &identity.path),
        &target.workspace,
        stop,
        generation,
        VERSION_DEADLINE,
        16 * 1024,
        true,
        |_| false,
    )?;
    let text = std::str::from_utf8(&output).map_err(|_| composition_mismatch())?;
    parse_dump(text)
}

fn yaml_scalar(value: &str) -> &str {
    let value = value.trim();
    if let Some(inner) = value
        .strip_prefix('\'')
        .and_then(|inner| inner.strip_suffix('\''))
    {
        return inner;
    }
    if let Some(inner) = value
        .strip_prefix('"')
        .and_then(|inner| inner.strip_suffix('"'))
    {
        return inner;
    }
    value
}

/// One YAML list entry is `- id: <id>` followed by `  name: <name>`. Comments and blank lines
/// are the dump's own framing. Any config field, duplicate id, missing row, extra row (including
/// one from the home layer) or reordered pair is a different composition.
fn parse_dump(text: &str) -> Result<(), Failure> {
    let mut rows: Vec<(&str, &str)> = Vec::new();
    let mut pending: Option<&str> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("- id: ") {
            if pending.is_some() || rows.iter().any(|(id, _)| *id == yaml_scalar(rest)) {
                return Err(composition_mismatch());
            }
            pending = Some(yaml_scalar(rest));
            continue;
        }
        if let Some(rest) = line.strip_prefix("name: ") {
            let Some(id) = pending.take() else {
                return Err(composition_mismatch());
            };
            rows.push((id, yaml_scalar(rest)));
            continue;
        }
        return Err(composition_mismatch());
    }
    if pending.is_some() || rows.len() != ROWS.len() {
        return Err(composition_mismatch());
    }
    for (index, (id, name)) in ROWS.iter().enumerate() {
        if rows[index].0 != *id || rows[index].1 != *name {
            return Err(composition_mismatch());
        }
    }
    Ok(())
}

fn locked_versions(
    identity: &RuntimeIdentity,
    target: &ForemanTarget,
    deadline: Duration,
    stop: &AtomicU8,
    generation: u64,
) -> Result<(String, String), Failure> {
    let node = text_of(&run_child(
        &identity.node.canonical,
        &[OsString::from("--version")],
        &base_env(target, &identity.path),
        &target.root,
        stop,
        generation,
        deadline,
        4096,
        true,
        |_| false,
    )?)?;
    let node = node.trim();
    if !node_supported(node, &node_range_alternatives(NODE_RANGE.as_str())?) {
        return Err(Failure::incompatible(
            "NODE_VERSION_MISMATCH",
            "the resolved node is outside the locked range",
        ));
    }
    let dsh = text_of(&run_child(
        &identity.node.canonical,
        &[
            identity.dsh.canonical.as_os_str().to_owned(),
            OsString::from("--version"),
        ],
        &base_env(target, &identity.path),
        &target.root,
        stop,
        generation,
        deadline,
        4096,
        true,
        |_| false,
    )?)?;
    if dsh.trim() != PINNED_DSH.as_str() {
        return Err(Failure::incompatible(
            "DSH_VERSION_MISMATCH",
            "the resolved dsh does not report the locked release",
        ));
    }
    Ok((node.to_string(), dsh.trim().to_string()))
}

/// One `^X.Y.Z` or `>=X.Y.Z` alternative of the lock's Node range.
#[derive(Clone, Copy, Debug)]
enum NodeAlternative {
    Caret((u64, u64, u64)),
    AtLeast((u64, u64, u64)),
}

/// The lock's range as alternatives. An alternative this build cannot read is a named refusal:
/// skipping it would refuse a Node the lock accepts, or accept one it refuses, with no trace.
fn node_range_alternatives(range: &str) -> Result<Vec<NodeAlternative>, Failure> {
    let unsupported = || {
        Failure::unverified(
            "NODE_RANGE_UNSUPPORTED",
            "the lock's node range is not ^X.Y.Z or >=X.Y.Z alternatives",
        )
    };
    let mut alternatives = Vec::new();
    for alternative in range.split("||").map(str::trim) {
        if let Some(rest) = alternative.strip_prefix('^') {
            alternatives.push(NodeAlternative::Caret(
                parse_version(rest).ok_or_else(unsupported)?,
            ));
        } else if let Some(rest) = alternative.strip_prefix(">=") {
            alternatives.push(NodeAlternative::AtLeast(
                parse_version(rest).ok_or_else(unsupported)?,
            ));
        } else {
            return Err(unsupported());
        }
    }
    if alternatives.is_empty() {
        return Err(unsupported());
    }
    Ok(alternatives)
}

fn node_supported(version: &str, alternatives: &[NodeAlternative]) -> bool {
    let Some(tuple) = parse_version(version.strip_prefix('v').unwrap_or(version)) else {
        return false;
    };
    alternatives.iter().any(|alternative| match *alternative {
        NodeAlternative::Caret(floor) => tuple >= floor && tuple < (floor.0 + 1, 0, 0),
        NodeAlternative::AtLeast(floor) => tuple >= floor,
    })
}

fn parse_version(version: &str) -> Option<(u64, u64, u64)> {
    let mut parts = version.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next()?.parse().ok()?;
    let patch = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}


/// The child PATH: the directories discovery accepted, then the fixed baseline for system tools.
fn search_path(directories: &[PathBuf]) -> String {
    let mut path = directories
        .iter()
        .map(|directory| directory.to_string_lossy().into_owned())
        .collect::<Vec<_>>()
        .join(":");
    if !path.is_empty() {
        path.push(':');
    }
    path.push_str(BASELINE_PATH);
    path
}

fn base_env(target: &ForemanTarget, path: &[PathBuf]) -> Vec<(String, OsString)> {
    vec![
        ("HOME".into(), target.root.as_os_str().to_owned()),
        ("DSH_HOME".into(), target.home.as_os_str().to_owned()),
        ("PATH".into(), OsString::from(search_path(path))),
        ("TERM".into(), OsString::from("dumb")),
        ("LANG".into(), OsString::from("en_US.UTF-8")),
        ("NO_COLOR".into(), OsString::from("1")),
    ]
}

fn run_account(
    identity: &RuntimeIdentity,
    target: &ForemanTarget,
    attempt: &str,
    runtime_id: &str,
    stop: &AtomicU8,
    generation: u64,
) -> Result<Vec<u8>, Failure> {
    let mut env = base_env(target, &identity.path);
    env.push(("MSTAR_BRAIN_ATTEMPT".into(), OsString::from(attempt)));
    env.push(("MSTAR_BRAIN_RUNTIME".into(), OsString::from(runtime_id)));
    run_child(
        &identity.node.canonical,
        &[
            identity.dsh.canonical.as_os_str().to_owned(),
            OsString::from("--profile"),
            OsString::from(PROFILE),
        ],
        &env,
        &target.workspace,
        stop,
        generation,
        ACCOUNT_DEADLINE,
        64 * 1024,
        false,
        brain_complete,
    )
}

fn text_of(output: &[u8]) -> Result<String, Failure> {
    std::str::from_utf8(output)
        .map(str::to_string)
        .map_err(|_| {
            Failure::unverified(
                "RUNTIME_OUTPUT_MALFORMED",
                "a fixed runtime check answered with non-text output",
            )
        })
}

#[allow(clippy::too_many_arguments)]
fn run_child(
    program: &Path,
    args: &[OsString],
    env: &[(String, OsString)],
    cwd: &Path,
    stop: &AtomicU8,
    generation: u64,
    deadline: Duration,
    cap: usize,
    eof_ok: bool,
    done: impl Fn(&[u8]) -> bool,
) -> Result<Vec<u8>, Failure> {
    let mut command = Command::new(program);
    command
        .args(args)
        .env_clear()
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);
    for (key, value) in env {
        command.env(key, value);
    }
    let mut child = command.spawn().map_err(|_| {
        Failure::unverified(
            "RUNTIME_UNAVAILABLE",
            "a fixed runtime check could not be started",
        )
    })?;
    let pid = child.id();
    if !attach_pid(generation, pid) {
        // attach_pid stores the pid before it reports a concurrent stop: remove it before the
        // child is reaped so no later cancel can signal a recycled pid.
        detach_pid(generation);
        terminate_child(&mut child, pid, GRACE)?;
        return Err(stopped_failure(stop.load(Ordering::SeqCst)));
    }
    let Some(mut stdout) = child.stdout.take() else {
        detach_pid(generation);
        terminate_child(&mut child, pid, GRACE)?;
        return Err(Failure::unverified(
            "RUNTIME_UNAVAILABLE",
            "a fixed runtime check has no result stream",
        ));
    };
    if let Err(failure) = nonblocking(stdout.as_raw_fd()) {
        detach_pid(generation);
        terminate_child(&mut child, pid, GRACE)?;
        return Err(failure);
    }
    let start = Instant::now();
    let mut output = Vec::new();
    let outcome = loop {
        match drain(&mut stdout, &mut output, cap) {
            Drain::Full => break ChildOutcome::Overflow,
            Drain::Error => break ChildOutcome::ReadError,
            Drain::Eof => {
                if eof_ok || done(&output) {
                    break ChildOutcome::Complete;
                }
                break ChildOutcome::Eof;
            }
            Drain::More | Drain::Blocked => {}
        }
        if output.len() > cap {
            break ChildOutcome::Overflow;
        }
        if done(&output) {
            break ChildOutcome::Complete;
        }
        let code = stop.load(Ordering::SeqCst);
        if code != RUNNING {
            break ChildOutcome::Stopped(code);
        }
        let elapsed = start.elapsed();
        if elapsed >= deadline {
            break ChildOutcome::Timeout;
        }
        poll_readable(stdout.as_raw_fd(), (deadline - elapsed).min(POLL));
    };
    detach_pid(generation);
    let code = stop.load(Ordering::SeqCst);
    let grace = deadline
        .saturating_sub(start.elapsed())
        .min(GRACE)
        .max(POLL);
    terminate_child(&mut child, pid, grace)?;
    if code != RUNNING {
        return Err(stopped_failure(code));
    }
    match outcome {
        ChildOutcome::Complete => Ok(output),
        ChildOutcome::Overflow => Err(Failure::unverified(
            "OUTPUT_OVERFLOW",
            "a fixed runtime check wrote more than the probe retains",
        )),
        ChildOutcome::Timeout => {
            let _ = stop.compare_exchange(RUNNING, TIMEOUT, Ordering::SeqCst, Ordering::SeqCst);
            Err(Failure::unverified(
                "TIMEOUT",
                "a fixed runtime check did not finish within the deadline",
            ))
        }
        ChildOutcome::Stopped(code) => Err(stopped_failure(code)),
        ChildOutcome::Eof | ChildOutcome::ReadError => Err(Failure::unverified(
            "RUNTIME_OUTPUT_MALFORMED",
            "a fixed runtime check ended without a complete result",
        )),
    }
}

enum ChildOutcome {
    Complete,
    Overflow,
    Timeout,
    Stopped(u8),
    Eof,
    ReadError,
}

fn brain_complete(output: &[u8]) -> bool {
    let marker = BRAIN_MARKER.as_bytes();
    output
        .windows(marker.len())
        .position(|window| window == marker)
        .is_some_and(|at| output[at..].contains(&b'\n'))
}

fn brain_report(output: &[u8], attempt: &str, runtime_id: &str) -> Result<Value, Failure> {
    let malformed = || {
        Failure::unverified(
            "ACCOUNT_ROUTE_MALFORMED",
            "the official plugin did not answer one allowlisted report",
        )
    };
    let text = std::str::from_utf8(output).map_err(|_| malformed())?;
    let mut found: Option<&str> = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix(BRAIN_MARKER) {
            if found.replace(rest.trim()).is_some() {
                return Err(malformed());
            }
        }
    }
    let report: Value =
        serde_json::from_str(found.ok_or_else(malformed)?).map_err(|_| malformed())?;
    if report["attempt"].as_str() != Some(attempt)
        || report["runtimeId"].as_str() != Some(runtime_id)
        || report["profile"].as_str() != Some(PROFILE)
        || report["plugin"].as_str() != Some(PLUGIN_NAME)
        || report["pluginVersion"].as_str() != Some(PLUGIN_VERSION)
        || report["processes"].as_u64() != Some(1)
        || report["prefetched"].as_bool() != Some(false)
    {
        return Err(malformed());
    }
    let status = report["status"].as_str().ok_or_else(malformed)?;
    if !matches!(status, "verified" | "unauthenticated" | "unverified") {
        return Err(malformed());
    }
    // The plugin's one explicit correlation refusal made no profile call; every other report
    // must be exactly one fresh call.
    let malformed_correlation = status == "unverified"
        && report["code"].as_str() == Some("ACCOUNT_ROUTE_MALFORMED");
    let expected_calls = if malformed_correlation { 0 } else { 1 };
    if report["getProfileCalls"].as_u64() != Some(expected_calls) {
        return Err(malformed());
    }
    Ok(report)
}

fn target_identity(target: &ForemanTarget) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in target
        .home
        .as_os_str()
        .as_bytes()
        .iter()
        .chain(b"/".iter())
        .chain(target.workspace.as_os_str().as_bytes())
    {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// One dedicated target's opaque identities: the profile the checks run and a 16-hex hash of each
/// directory. No path leaves the process, so a caller can correlate a cycle without learning one.
struct TargetIds {
    profile: &'static str,
    dsh_home: String,
    workspace: String,
}

fn target_ids(target: &ForemanTarget) -> TargetIds {
    TargetIds {
        profile: PROFILE,
        dsh_home: path_identity(&target.home),
        workspace: path_identity(&target.workspace),
    }
}

/// One path as a 16-hex opaque identity: FNV-1a 64 of its own bytes, never the path itself.
fn path_identity(path: &Path) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in path.as_os_str().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

// --- Discovery result ------------------------------------------------------------------

enum Discovery {
    Found(RuntimeIdentity),
    Missing {
        shell: Shell,
        /// The discovered node when only its partner was missing: its own version is
        /// independent evidence, still bounded by this attempt.
        node: Option<ToolIdentity>,
        dsh_found: bool,
        /// The validated directories the search resolved through, for the node's own read.
        path: Vec<PathBuf>,
    },
}

/// The bound executables of one verification cycle. Paths are canonical and stay in this process.
#[derive(Clone)]
#[allow(dead_code)]
struct RuntimeIdentity {
    shell: Shell,
    node: ToolIdentity,
    dsh: ToolIdentity,
    /// The validated directories the pair was resolved through.
    path: Vec<PathBuf>,
}

#[derive(Clone)]
#[allow(dead_code)]
struct ToolIdentity {
    canonical: PathBuf,
    interpreter: Option<PathBuf>,
    fingerprint: FileId,
    interpreter_fingerprint: Option<FileId>,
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
            version_deadline: VERSION_DEADLINE,
            output_cap: 64 * 1024,
            foreman_root: None,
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

    /// A node shim and a dsh whose shebang resolves to it; both answer the fixed probes.
    fn versioned_runtime(
        sandbox: &Sandbox,
        dir: &Path,
        status: &str,
        calls: u64,
        processes: u64,
    ) -> (PathBuf, PathBuf) {
        let node = sandbox.script(
            &format!("{}/node", dir.display()),
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'v24.23.0\\n'; exit 0; fi\nexec /bin/sh \"$@\"\n",
        );
        let code = if status == "unverified" {
            "\"ACCOUNT_QUERY_FAILED\""
        } else {
            "null"
        };
        let pinned = PINNED_DSH.as_str();
        let body = format!(
            "#!/usr/bin/env node\n\
if [ \"$1\" = \"--version\" ]; then printf '{pinned}\\n'; exit 0; fi\n\
if [ \"$1\" = \"--profile\" ] && [ \"$3\" = \"--dump-config\" ]; then\n\
  if [ -f \"$DSH_HOME/dump.txt\" ]; then cat \"$DSH_HOME/dump.txt\"; exit 0; fi\n\
  printf '# == %s\\n' \"$DSH_HOME/profiles/factory-brain/cordis.patch.yml\"\n\
  printf -- \"- id: credentials\\n  name: '@deepseek-ai/dsh-credentials-local'\\n\"\n\
  printf -- \"- id: authorization\\n  name: '@deepseek-ai/dsh-authorization'\\n\"\n\
  printf -- \"- id: deepseek-account\\n  name: '@deepseek-ai/dsh-deepseek-account'\\n\"\n\
  printf -- \"- id: factory-brain-check\\n  name: '@mstar-factory/dsh-brain-check'\\n\"\n\
  if [ -f \"$DSH_HOME/cordis.patch.yml\" ]; then printf -- \"- id: webserver\\n  name: '@deepseek-ai/dsh-host-webserver'\\n\"; fi\n\
  exit 0\n\
fi\n\
if [ \"$1\" = \"--profile\" ]; then printf '__MSTAR_BRAIN__ {{\"attempt\":\"%s\",\"runtimeId\":\"%s\",\"profile\":\"factory-brain\",\"plugin\":\"@mstar-factory/dsh-brain-check\",\"pluginVersion\":\"0.1.0\",\"processes\":{processes},\"getProfileCalls\":{calls},\"prefetched\":false,\"status\":\"{status}\",\"code\":{code}}}\\n' \"$MSTAR_BRAIN_ATTEMPT\" \"$MSTAR_BRAIN_RUNTIME\"; exit 0; fi\n\
exit 1\n"
        );
        let dsh = sandbox.script(&format!("{}/dsh", dir.display()), &body);
        (node, dsh)
    }

    /// The dedicated target as the external setup would leave it.
    fn foreman_fixture(sandbox: &Sandbox) -> PathBuf {
        let data = sandbox.dir("data");
        let root = data.join("foreman");
        let profile = root.join("dsh-home/profiles/factory-brain");
        let plugin = profile.join("node_modules/@mstar-factory/dsh-brain-check");
        for dir in [root.join("workspace"), plugin.clone()] {
            fs::create_dir_all(&dir).unwrap();
        }
        fs::write(
            profile.join("package.json"),
            "{\"name\":\"dsh-profile-factory-brain\",\"private\":true,\"dependencies\":{},\"dsh\":{\"profile\":{\"bundles\":[]}}}\n",
        )
        .unwrap();
        fs::write(profile.join("cordis.patch.yml"), COMPOSITION).unwrap();
        fs::write(
            plugin.join("package.json"),
            &format!(
                "{{\"name\":\"@mstar-factory/dsh-brain-check\",\"version\":\"0.1.0\",\"type\":\"module\",\"main\":\"index.js\",\"engines\":{{\"dsh\":\"{}\"}}}}\n",
                PINNED_DSH.as_str()
            ),
        )
        .unwrap();
        let shipped = shipped_plugin();
        fs::copy(shipped.join("index.js"), plugin.join("index.js")).unwrap();
        data
    }

    fn shipped_plugin() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../../../packages/hub/src/dsh/profiles/factory-official-plugin")
    }

    fn found_runtime(sandbox: &Sandbox, dir: &Path, tag: &str) -> (Options, String) {
        let (_, _) = versioned_runtime(sandbox, dir, "unauthenticated", 1, 1);
        let home = home_with(sandbox, &path_of(&[&dir.to_path_buf()]), "");
        let mut options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);
        options.foreman_root = Some(foreman_fixture(sandbox));
        let found = check(&options, tag);
        assert_eq!(status(&found), "found");
        let runtime_id = found["runtimeId"].as_str().unwrap().to_string();
        (options, runtime_id)
    }

    #[test]
    fn the_shipped_composition_and_plugin_match_the_native_expectation() {
        let shipped = shipped_plugin();
        assert_eq!(
            fs::read(shipped.join("cordis.patch.yml")).unwrap(),
            COMPOSITION.as_bytes()
        );
        assert_eq!(
            sha256_hex(&fs::read(shipped.join("index.js")).unwrap()),
            PLUGIN_INDEX_SHA256
        );
        let manifest: Value =
            serde_json::from_slice(&fs::read(shipped.join("package.json")).unwrap()).unwrap();
        assert_eq!(manifest["name"], PLUGIN_NAME);
        assert_eq!(manifest["version"], PLUGIN_VERSION);
        assert_eq!(manifest["engines"]["dsh"], PINNED_DSH.as_str());
    }

    #[test]
    fn the_node_range_is_the_locked_caret_or_at_least() {
        let alternatives = node_range_alternatives(NODE_RANGE.as_str()).unwrap();
        assert!(node_supported("v24.23.0", &alternatives));
        assert!(node_supported("24.22.3", &alternatives));
        assert!(!node_supported("v24.22.2", &alternatives));
        assert!(!node_supported("v25.0.0", &alternatives));
        assert!(!node_supported("v26.13.0", &alternatives));
        assert!(node_supported("v26.13.1", &alternatives));
        assert!(node_supported("v27.0.0", &alternatives));
        assert!(!node_supported("v23.9.0", &alternatives));
        assert!(!node_supported("24.x", &alternatives));
    }

    #[test]
    fn an_unreadable_node_range_is_a_named_refusal() {
        let alternatives = node_range_alternatives("^1.2.3 || >=2.0.0").unwrap();
        assert!(node_supported("1.2.3", &alternatives));
        assert!(node_supported("1.9.9", &alternatives));
        assert!(node_supported("2.0.0", &alternatives));
        assert!(!node_supported("1.2.2", &alternatives));

        for range in ["~24.22.3", "^24.x", "24.22.3", "", "^24.22.3 || ~26.0.0"] {
            let failure = node_range_alternatives(range).expect_err(range);
            assert_eq!(failure.code, "NODE_RANGE_UNSUPPORTED", "{range}");
        }
    }

    #[test]
    fn the_fixed_dsh_check_verifies_the_locked_pair_and_composition() {
        let _serial = serial();
        let sandbox = Sandbox::new("dsh-check");
        let bin = sandbox.dir("bin");
        let (options, runtime_id) = found_runtime(&sandbox, &bin, "dsh-check-env");

        let value = inspect_target(
            &options,
            "dsh-check-attempt",
            &runtime_id,
            Inspect::Composition,
        );

        assert_eq!(status(&value), "verified", "{value}");
        assert_eq!(value["version"], PINNED_DSH.as_str());
        assert_eq!(value["nodeVersion"], "v24.23.0");
        assert_eq!(value["runtimeId"], runtime_id);
        // The dedicated target's opaque identities: a profile id and two 16-hex path hashes.
        assert_eq!(value["profileId"], "factory-brain");
        assert_eq!(value["dshHome"].as_str().unwrap().len(), 16);
        assert_eq!(value["workspaceDir"].as_str().unwrap().len(), 16);
        assert_ne!(value["dshHome"], value["workspaceDir"]);
    }

    #[test]
    fn production_options_capture_the_entered_engine_data_dir() {
        let _serial = serial();
        let sandbox = Sandbox::new("data-dir");
        let mut dirs = nsh_core::element::AppDirs::default();
        dirs.data_dir = Some(sandbox.root.clone());
        let context = nsh_core::element::EngineContext::default().with(dirs);
        let _entered = context.enter();

        let options = Options::production_with_data_dir();

        assert_eq!(options.foreman_root, Some(sandbox.root.clone()));
    }

    #[test]
    fn production_options_use_the_registry_setup_data_dir() {
        let _serial = serial();
        let sandbox = Sandbox::new("setup-data-dir");
        *DATA_DIR.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) =
            Some(sandbox.root.clone());

        let options = Options::production_with_data_dir();

        *DATA_DIR.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        assert_eq!(options.foreman_root, Some(sandbox.root.clone()));
    }

    #[test]
    fn a_node_version_timeout_is_unverified_without_an_identity() {
        let _serial = serial();
        let sandbox = Sandbox::new("version-stall");
        let bin = sandbox.dir("bin");
        sandbox.script(
            "bin/node",
            "#!/bin/sh\ntrap '' TERM\nwhile :; do /bin/sleep 0.2; done\n",
        );
        fake_dsh_in(&sandbox, &bin);
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let mut options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);
        options.version_deadline = Duration::from_millis(300);
        let started = Instant::now();

        let handle = thread::spawn(move || check(&options, "version-stall-attempt"));
        let mut last_pid = None;
        while !handle.is_finished() {
            if let Some(pid) = active_pid("version-stall-attempt") {
                last_pid = Some(pid);
            }
            thread::sleep(Duration::from_millis(5));
        }
        let value = handle.join().unwrap();
        let elapsed = started.elapsed();

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "TIMEOUT");
        assert!(value["runtimeId"].is_null());
        assert!(active_pid("version-stall-attempt").is_none());
        assert!(elapsed < Duration::from_secs(3), "timeout read took {elapsed:?}");
        let pid = last_pid.expect("the version read owned a child");
        assert!(
            !process_alive(pid),
            "the version-read child survived the bounded cleanup"
        );
    }

    #[test]
    fn the_found_result_carries_the_discovered_node_version() {
        let _serial = serial();
        let sandbox = Sandbox::new("node-version");
        let bin = sandbox.dir("bin");
        versioned_runtime(&sandbox, &bin, "unauthenticated", 1, 1);
        let home = home_with(&sandbox, &path_of(&[&bin]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "node-version-env");

        assert_eq!(status(&value), "found", "{value}");
        assert_eq!(value["nodeVersion"], "v24.23.0");
        assert!(value["nodeVersionCode"].is_null(), "{value}");
    }

    #[test]
    fn a_node_that_reports_no_version_is_discovery_only() {
        let _serial = serial();
        let sandbox = Sandbox::new("node-unversioned");
        let bin = sandbox.dir("bin");
        fake_node_in(&sandbox, &bin);
        fake_dsh_in(&sandbox, &bin);
        let home = home_with(&sandbox, &path_of(&[&bin]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "node-unversioned-env");

        assert_eq!(status(&value), "found", "{value}");
        assert!(value["nodeVersion"].is_null(), "{value}");
        assert_eq!(value["nodeVersionCode"], "VERSION_EMPTY", "{value}");
    }

    #[test]
    fn a_malformed_node_version_is_discovery_only() {
        let _serial = serial();
        let sandbox = Sandbox::new("node-malformed");
        let bin = sandbox.dir("bin");
        sandbox.script("bin/node", "#!/bin/sh\necho not-a-version\n");
        fake_dsh_in(&sandbox, &bin);
        let home = home_with(&sandbox, &path_of(&[&bin]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "node-malformed-env");

        assert_eq!(status(&value), "found", "{value}");
        assert!(value["nodeVersion"].is_null(), "{value}");
        assert_eq!(value["nodeVersionCode"], "VERSION_MALFORMED", "{value}");
    }

    #[test]
    fn a_lone_discovered_node_reports_its_own_version() {
        let _serial = serial();
        let sandbox = Sandbox::new("lone-node-version");
        let bin = sandbox.dir("bin");
        sandbox.script(
            "bin/node",
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then printf 'v24.23.0\\n'; exit 0; fi\nexit 1\n",
        );
        let home = home_with(&sandbox, &path_of(&[&bin]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "lone-node-version-env");

        assert_eq!(status(&value), "missing", "{value}");
        assert_eq!(code(&value), "MISSING_TOOL", "{value}");
        assert_eq!(tool(&value, "node"), "found", "{value}");
        assert_eq!(tool(&value, "dsh"), "missing", "{value}");
        assert_eq!(value["nodeVersion"], "v24.23.0", "{value}");
        assert!(value["nodeVersionCode"].is_null(), "{value}");
        assert!(value["runtimeId"].is_null(), "{value}");
    }

    #[test]
    fn a_lone_discovered_node_without_a_version_keeps_the_missing_answer() {
        let _serial = serial();
        let sandbox = Sandbox::new("lone-node-malformed");
        let bin = sandbox.dir("bin");
        sandbox.script("bin/node", "#!/bin/sh\necho not-a-version\n");
        let home = home_with(&sandbox, &path_of(&[&bin]), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "lone-node-malformed-env");

        assert_eq!(status(&value), "missing", "{value}");
        assert_eq!(tool(&value, "node"), "found", "{value}");
        assert_eq!(tool(&value, "dsh"), "missing", "{value}");
        assert!(value["nodeVersion"].is_null(), "{value}");
        assert_eq!(value["nodeVersionCode"], "VERSION_MALFORMED", "{value}");
        assert!(value["runtimeId"].is_null(), "{value}");
    }

    #[test]
    fn a_lone_node_version_timeout_drops_the_tool_attribution() {
        let _serial = serial();
        let sandbox = Sandbox::new("lone-node-stall");
        let bin = sandbox.dir("bin");
        sandbox.script(
            "bin/node",
            "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then trap '' TERM; while :; do /bin/sleep 0.2; done; fi\nexit 1\n",
        );
        let home = home_with(&sandbox, &path_of(&[&bin]), "");
        let mut options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);
        options.version_deadline = Duration::from_millis(300);
        let started = Instant::now();

        let handle = thread::spawn(move || check(&options, "lone-node-stall-attempt"));
        let mut last_pid = None;
        while !handle.is_finished() {
            if let Some(pid) = active_pid("lone-node-stall-attempt") {
                last_pid = Some(pid);
            }
            thread::sleep(Duration::from_millis(5));
        }
        let value = handle.join().unwrap();
        let elapsed = started.elapsed();

        // A hanging version read cannot leave a missing-pair answer behind: the tools that were
        // discovered with it are dropped too, so the console never guides from stale attribution.
        assert_eq!(status(&value), "unverified", "{value}");
        assert_eq!(code(&value), "TIMEOUT", "{value}");
        assert!(value["tools"].is_null(), "{value}");
        assert!(value["nodeVersion"].is_null(), "{value}");
        assert!(value["runtimeId"].is_null(), "{value}");
        assert!(active_pid("lone-node-stall-attempt").is_none());
        assert!(elapsed < Duration::from_secs(3), "timeout read took {elapsed:?}");
        let pid = last_pid.expect("the version read owned a child");
        assert!(
            !process_alive(pid),
            "the version-read child survived the bounded cleanup"
        );
    }

    #[test]
    fn a_home_level_patch_cannot_add_rows_to_the_effective_composition() {
        let _serial = serial();
        let sandbox = Sandbox::new("home-patch");
        let bin = sandbox.dir("bin");
        let (options, runtime_id) = found_runtime(&sandbox, &bin, "home-patch-env");
        let home = options
            .foreman_root
            .as_ref()
            .unwrap()
            .join("foreman/dsh-home");
        fs::write(home.join("cordis.patch.yml"), "- insert: []\n").unwrap();

        let value = inspect_target(
            &options,
            "home-patch-attempt",
            &runtime_id,
            Inspect::Composition,
        );

        assert_eq!(status(&value), "incompatible", "{value}");
        assert_eq!(code(&value), "COMPOSITION_MISMATCH");
    }

    #[test]
    fn a_reordered_or_extra_dump_row_is_not_the_factory_composition() {
        let _serial = serial();
        let sandbox = Sandbox::new("dump-order");
        let bin = sandbox.dir("bin");
        let (options, runtime_id) = found_runtime(&sandbox, &bin, "dump-order-env");
        let home = options
            .foreman_root
            .as_ref()
            .unwrap()
            .join("foreman/dsh-home");
        fs::write(
            home.join("dump.txt"),
            "# reordered\n- id: authorization\n  name: '@deepseek-ai/dsh-authorization'\n- id: credentials\n  name: '@deepseek-ai/dsh-credentials-local'\n- id: deepseek-account\n  name: '@deepseek-ai/dsh-deepseek-account'\n- id: factory-brain-check\n  name: '@mstar-factory/dsh-brain-check'\n",
        )
        .unwrap();

        let value = inspect_target(
            &options,
            "dump-order-attempt",
            &runtime_id,
            Inspect::Composition,
        );

        assert_eq!(status(&value), "incompatible", "{value}");
        assert_eq!(code(&value), "COMPOSITION_MISMATCH");
    }

    #[test]
    fn a_replaced_executable_invalidates_the_runtime_identity() {
        let _serial = serial();
        let sandbox = Sandbox::new("dsh-replaced");
        let bin = sandbox.dir("bin");
        let (options, runtime_id) = found_runtime(&sandbox, &bin, "dsh-replaced-env");
        // A different, longer script at the same canonical path is a new target.
        sandbox.script(
            &format!("{}/dsh", bin.display()),
            "#!/usr/bin/env node\n# replaced after discovery\nexit 0\n",
        );

        let value = inspect_target(
            &options,
            "dsh-replaced-attempt",
            &runtime_id,
            Inspect::Composition,
        );

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "RUNTIME_STALE");
    }

    #[test]
    fn the_malformed_correlation_refusal_is_the_only_zero_call_report() {
        let attempt = "a1-cycle-1";
        let runtime = "0123456789abcdef0123456789abcdef";
        let report = |calls: u64, code: &str| {
            let value = serde_json::json!({
                "attempt": attempt,
                "runtimeId": runtime,
                "profile": PROFILE,
                "plugin": PLUGIN_NAME,
                "pluginVersion": PLUGIN_VERSION,
                "processes": 1,
                "getProfileCalls": calls,
                "prefetched": false,
                "status": "unverified",
                "code": code,
            });
            format!("{BRAIN_MARKER} {value}\n").into_bytes()
        };

        assert!(brain_report(&report(0, "ACCOUNT_ROUTE_MALFORMED"), attempt, runtime).is_ok());
        assert!(brain_report(&report(1, "ACCOUNT_ROUTE_MALFORMED"), attempt, runtime).is_err());
        assert!(brain_report(&report(0, "ACCOUNT_QUERY_FAILED"), attempt, runtime).is_err());
        assert!(brain_report(&report(1, "ACCOUNT_QUERY_FAILED"), attempt, runtime).is_ok());
    }

    #[test]
    fn the_account_check_accepts_one_fresh_plugin_answer() {
        let _serial = serial();
        let sandbox = Sandbox::new("account-fresh");
        let bin = sandbox.dir("bin");
        let (options, runtime_id) = found_runtime(&sandbox, &bin, "account-env");

        let value = inspect_target(&options, "account-attempt", &runtime_id, Inspect::Account);

        assert_eq!(status(&value), "unauthenticated");
        assert_eq!(value["processes"], 1);
        assert_eq!(value["getProfileCalls"], 1);
        assert_eq!(value["prefetched"], false);
        assert_eq!(value["profile"], "factory-brain");
        assert_eq!(value["target"].as_str().unwrap().len(), 16);
        assert_eq!(value["profileId"], "factory-brain");
        assert_eq!(value["dshHome"].as_str().unwrap().len(), 16);
        assert_eq!(value["workspaceDir"].as_str().unwrap().len(), 16);
    }

    #[test]
    fn a_second_profile_call_in_one_process_is_not_current_evidence() {
        let _serial = serial();
        let sandbox = Sandbox::new("account-twice");
        let bin = sandbox.dir("bin");
        let home = home_with(&sandbox, &path_of(&[&bin]), "");
        versioned_runtime(&sandbox, &bin, "verified", 2, 1);
        let mut options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);
        options.foreman_root = Some(foreman_fixture(&sandbox));
        let found = check(&options, "account-twice-env");
        let runtime_id = found["runtimeId"].as_str().unwrap().to_string();

        let value = inspect_target(
            &options,
            "account-twice-attempt",
            &runtime_id,
            Inspect::Account,
        );

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "ACCOUNT_ROUTE_MALFORMED");
    }

    #[test]
    fn a_target_without_a_data_dir_is_named_unavailable() {
        let _serial = serial();
        *DATA_DIR
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        let options = Options::production();

        let failure = foreman_target(&options, unsafe { libc::getuid() })
            .err()
            .expect("the target must refuse");

        assert_eq!(failure.code, "DATA_DIR_UNAVAILABLE");
    }

    #[test]
    fn an_unsafe_foreman_target_is_named_unsafe() {
        let _serial = serial();
        let sandbox = Sandbox::new("target-unsafe");
        let foreman = sandbox.dir("foreman");
        fs::set_permissions(&foreman, fs::Permissions::from_mode(0o777)).unwrap();
        let mut options = Options::production();
        options.foreman_root = Some(sandbox.root.clone());

        let failure = foreman_target(&options, unsafe { libc::getuid() })
            .err()
            .expect("the target must refuse");

        assert_eq!(failure.code, "FOREMAN_TARGET_UNSAFE");
    }

    #[test]
    fn a_missing_dedicated_target_is_unverified_not_missing() {
        let _serial = serial();
        let sandbox = Sandbox::new("target-missing");
        let bin = sandbox.dir("bin");
        let (mut options, runtime_id) = found_runtime(&sandbox, &bin, "target-missing-env");
        options.foreman_root = Some(sandbox.dir("empty"));

        let value = inspect_target(
            &options,
            "target-missing-attempt",
            &runtime_id,
            Inspect::Composition,
        );

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "FOREMAN_TARGET_MISSING");
    }

    #[test]
    fn an_unknown_runtime_identity_is_refused() {
        let _serial = serial();
        let sandbox = Sandbox::new("stale-runtime");
        let bin = sandbox.dir("bin");
        let (options, _) = found_runtime(&sandbox, &bin, "stale-runtime-env");

        let value = inspect_target(
            &options,
            "stale-runtime-attempt",
            "0123456789abcdef0123456789abcdef",
            Inspect::Composition,
        );

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "RUNTIME_STALE");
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
        assert!(value["nodeVersion"].is_null(), "{value}");
        assert!(value["nodeVersionCode"].is_null(), "{value}");
        assert!(value["runtimeId"].is_null());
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
    fn a_relative_path_entry_without_a_candidate_is_skipped() {
        let _serial = serial();
        let sandbox = Sandbox::new("relative-entry");
        sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        // The entry resolves inside the shell's working directory but holds no candidate of its
        // own, so it selects nothing and must not block a completed search.
        let relative = sandbox
            .root
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let home = home_with(&sandbox, &format!("{relative}:/usr/bin"), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "relative-entry-attempt");

        assert_eq!(status(&value), "missing");
        assert_eq!(code(&value), "MISSING_TOOL");
    }

    #[test]
    fn a_relative_path_entry_that_holds_a_candidate_is_unverified() {
        let _serial = serial();
        let sandbox = Sandbox::new("relative-candidate");
        sandbox.binary("node", "/bin/echo");
        sandbox.script("dsh", "#!/usr/bin/env node\nexit 0\n");
        let relative = sandbox
            .root
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let home = home_with(&sandbox, &format!("{relative}:/usr/bin"), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "relative-candidate-attempt");

        assert_eq!(status(&value), "unverified");
        assert_eq!(code(&value), "PATH_UNTRUSTED");
        assert!(value["runtimeId"].is_null());
    }

    #[test]
    fn a_group_writable_path_entry_owned_by_the_user_is_trusted() {
        let _serial = serial();
        let sandbox = Sandbox::new("owner-group-writable");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o775)).unwrap();
        let home = home_with(&sandbox, &bin.to_string_lossy(), "");
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);

        let value = check(&options, "owner-group-writable-attempt");

        assert_eq!(status(&value), "found");
        assert_eq!(tool(&value, "node"), "found");
        assert_eq!(tool(&value, "dsh"), "found");
        assert!(value["runtimeId"].as_str().is_some());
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
    fn a_term_ignoring_descendant_is_killed_within_the_bounded_cleanup() {
        let _serial = serial();
        let sandbox = Sandbox::new("stubborn");
        let bin = sandbox.dir("bin");
        fake_node(&sandbox, "bin");
        fake_dsh(&sandbox, "bin");
        let home = home_with(
            &sandbox,
            &bin.to_string_lossy(),
            "sh -c 'trap \"\" TERM; while :; do sleep 1; done' & echo $! > \"$HOME/stubborn.pid\"",
        );
        let options = probe_options(Path::new("/bin/zsh"), &home, &[], 10_000);
        let started = Instant::now();

        let value = check(&options, "stubborn-attempt");
        let elapsed = started.elapsed();

        assert_eq!(status(&value), "found");
        assert!(
            elapsed < Duration::from_secs(5),
            "cleanup must stay bounded: {elapsed:?}"
        );
        let stubborn = fs::read_to_string(home.join("stubborn.pid"))
            .unwrap()
            .trim()
            .parse::<u32>()
            .unwrap();
        assert!(
            !process_alive(stubborn),
            "a TERM-ignoring descendant must be killed before the check returns"
        );
        assert!(active_pid("stubborn-attempt").is_none());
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
