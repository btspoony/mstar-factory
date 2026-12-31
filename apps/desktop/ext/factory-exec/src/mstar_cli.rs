//! Morning Star CLI wrappers (`mstar status snapshot`, `view list`, `view decisions`,
//! `view serve`, `view decide`).
//!
//! Every call is a `Command` argument array — never a shell string. `view_decide` enforces
//! `humanConfirmed === true`, `source === "owner_click"`, and an exact non-wildcard bundle id
//! before spawning the CLI.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{LazyLock, Mutex, mpsc};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::{Code, Outcome, RunFailure, field_str, fnv1a64, optional_str, parse_object, repo};

const CLI_LIMIT: usize = 2 * 1024 * 1024;
const SERVE_START_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_NOTE_BYTES: usize = 16 * 1024;

#[cfg(test)]
pub(crate) static TEST_ENV: Mutex<Option<MstarEnv>> = Mutex::new(None);

#[cfg(test)]
#[derive(Debug, Clone, Default)]
pub(crate) struct MstarEnv {
    pub(crate) vars: Vec<(String, String)>,
}

struct ViewServer {
    child: Child,
    reaper: crate::OrphanReaper,
    origin: String,
    token: Option<String>,
}

impl ViewServer {
    fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    fn stop(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.reaper.stop();
    }
}

static SERVERS: LazyLock<Mutex<HashMap<String, ViewServer>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn is_exec_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Resolves `mstar-harness` ahead of `mstar` across `search_path`, falling back to bare `"mstar"`.
pub(crate) fn resolve_cli_binary(search_path: &OsStr) -> PathBuf {
    for candidate_name in ["mstar-harness", "mstar"] {
        for dir in std::env::split_paths(search_path) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join(candidate_name);
            if is_exec_file(&candidate) {
                return candidate;
            }
        }
    }
    PathBuf::from("mstar")
}

pub(crate) fn command(args: &[&str]) -> Command {
    let enriched = crate::enriched_path();
    #[cfg(test)]
    let (search_path, test_vars): (std::ffi::OsString, Vec<(String, String)>) = {
        let guard = TEST_ENV
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(env) = guard.as_ref() {
            let override_path = env
                .vars
                .iter()
                .rev()
                .find(|(k, _)| k == "PATH")
                .map(|(_, v)| std::ffi::OsString::from(v));
            (override_path.unwrap_or_else(|| enriched.clone()), env.vars.clone())
        } else {
            (enriched.clone(), Vec::new())
        }
    };
    #[cfg(not(test))]
    let search_path = enriched.clone();

    let binary = resolve_cli_binary(&search_path);
    let mut cmd = Command::new(binary);
    cmd.args(args);
    cmd.env("PATH", enriched);
    #[cfg(test)]
    {
        for (k, v) in test_vars {
            cmd.env(k, v);
        }
    }
    cmd
}

fn resolve_harness(map: &Map<String, Value>) -> Result<Option<PathBuf>, Code> {
    if let Some(raw) = optional_str(map, "harnessPath")? {
        if !crate::is_safe_value(raw) {
            return Err(Code::InvalidInput);
        }
        let path = PathBuf::from(raw);
        if !path.is_absolute() {
            return Err(Code::InvalidInput);
        }
        return Ok(Some(path));
    }
    if let Some(repo_handle) = optional_str(map, "repoHandle")? {
        let mount = repo::lookup(repo_handle).ok_or(Code::RepoNotAttached)?;
        return Ok(Some(mount.path.join(".mstar")));
    }
    Ok(None)
}

fn server_key_for(harness: Option<&Path>) -> String {
    match harness {
        Some(path) => {
            let canon = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
            use std::os::unix::ffi::OsStrExt;
            format!("view_{:016x}", fnv1a64(canon.as_os_str().as_bytes()))
        }
        None => "view_default".to_string(),
    }
}

fn is_snapshot_unavailable(stdout: &[u8], stderr: &[u8]) -> bool {
    for stream in [stdout, stderr] {
        if let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(stream) {
            let exit_code = map.get("exitCode").and_then(Value::as_i64);
            let msg = map
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            if msg.contains("unknown command") && msg.contains("snapshot") {
                return true;
            }
            if exit_code == Some(2)
                && map
                    .get("details")
                    .and_then(|d| d.get("diagnostics"))
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter().any(|item| {
                            item.get("code").and_then(Value::as_str)
                                == Some("commander.unknownCommand")
                        })
                    })
                    .unwrap_or(false)
            {
                return true;
            }
        }
        let text = String::from_utf8_lossy(stream).to_ascii_lowercase();
        if text.contains("unknown command") && text.contains("snapshot") {
            return true;
        }
    }
    false
}

fn parse_cli_json(stdout: &[u8]) -> Result<Value, Code> {
    serde_json::from_slice::<Value>(stdout).map_err(|_| Code::IoFailed)
}

fn is_safe_cli_arg(value: &str) -> bool {
    crate::is_safe_value(value) && !value.starts_with('-')
}

/// Calls `mstar status snapshot` (no `--json` flag). Gracefully reports `supported: false` when
/// the installed `mstar` does not expose `status snapshot`.
pub(crate) fn status_snapshot(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let harness = resolve_harness(&object)?;
    let root = optional_str(&object, "root")?;
    if let Some(r) = root {
        if !crate::is_single_segment(r) {
            return Err(Code::InvalidInput);
        }
    }
    let pending = match object.get("pending") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(v)) => *v,
        Some(_) => return Err(Code::InvalidInput),
    };

    let mut args: Vec<String> = vec!["status".into(), "snapshot".into()];
    if let Some(ref h) = harness {
        args.push("--harness".into());
        args.push(h.to_str().ok_or(Code::InvalidInput)?.into());
    }
    if let Some(r) = root {
        args.push("--root".into());
        args.push(r.into());
    }
    if pending {
        args.push("--pending".into());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (success, stdout, stderr) = match crate::run_capture_with_err(command(&refs), CLI_LIMIT) {
        Ok(triple) => triple,
        Err(RunFailure::Truncated) => return Err(Code::OutputTruncated),
        Err(RunFailure::Timeout) => return Err(Code::Timeout),
        Err(RunFailure::NotFound | RunFailure::Failed) => return Err(Code::IoFailed),
    };
    if !success {
        if is_snapshot_unavailable(&stdout, &stderr) {
            return Ok(json!({
                "supported": false,
                "fallbackRequired": true,
                "reason": "snapshot_unavailable",
            }));
        }
        return Err(Code::IoFailed);
    }
    let data = parse_cli_json(&stdout)?;
    Ok(json!({
        "supported": true,
        "fallbackRequired": false,
        "data": data,
    }))
}

/// Calls `mstar view list [--harness <p>] [--root <r>] [--pending]`.
pub(crate) fn view_list(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let harness = resolve_harness(&object)?;
    let root = optional_str(&object, "root")?;
    if let Some(r) = root {
        if !matches!(r, "notes" | "iterations" | "evidence") {
            return Err(Code::InvalidInput);
        }
    }
    let pending = match object.get("pending") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(v)) => *v,
        Some(_) => return Err(Code::InvalidInput),
    };

    let mut args: Vec<String> = vec!["view".into(), "list".into()];
    if let Some(ref h) = harness {
        args.push("--harness".into());
        args.push(h.to_str().ok_or(Code::InvalidInput)?.into());
    }
    if let Some(r) = root {
        args.push("--root".into());
        args.push(r.into());
    }
    if pending {
        args.push("--pending".into());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (success, stdout, _stderr) = match crate::run_capture_with_err(command(&refs), CLI_LIMIT) {
        Ok(triple) => triple,
        Err(RunFailure::Truncated) => return Err(Code::OutputTruncated),
        Err(RunFailure::Timeout) => return Err(Code::Timeout),
        Err(RunFailure::NotFound | RunFailure::Failed) => return Err(Code::IoFailed),
    };
    if !success {
        return Err(Code::IoFailed);
    }
    let data = parse_cli_json(&stdout)?;
    Ok(json!({ "data": data }))
}

/// Calls `mstar view decisions [--harness <p>] [--bundle <b>] [--pending] [--since <id>]`.
pub(crate) fn view_decisions(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let harness = resolve_harness(&object)?;
    let bundle = optional_str(&object, "bundle")?;
    if let Some(b) = bundle {
        if !is_safe_cli_arg(b) {
            return Err(Code::InvalidInput);
        }
    }
    let since = optional_str(&object, "since")?;
    if let Some(s) = since {
        if !is_safe_cli_arg(s) {
            return Err(Code::InvalidInput);
        }
    }
    let pending = match object.get("pending") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(v)) => *v,
        Some(_) => return Err(Code::InvalidInput),
    };

    let mut args: Vec<String> = vec!["view".into(), "decisions".into()];
    if let Some(ref h) = harness {
        args.push("--harness".into());
        args.push(h.to_str().ok_or(Code::InvalidInput)?.into());
    }
    if let Some(b) = bundle {
        args.push("--bundle".into());
        args.push(b.into());
    }
    if pending {
        args.push("--pending".into());
    }
    if let Some(s) = since {
        args.push("--since".into());
        args.push(s.into());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (success, stdout, _stderr) = match crate::run_capture_with_err(command(&refs), CLI_LIMIT) {
        Ok(triple) => triple,
        Err(RunFailure::Truncated) => return Err(Code::OutputTruncated),
        Err(RunFailure::Timeout) => return Err(Code::Timeout),
        Err(RunFailure::NotFound | RunFailure::Failed) => return Err(Code::IoFailed),
    };
    if !success {
        return Err(Code::IoFailed);
    }
    let data = parse_cli_json(&stdout)?;
    Ok(json!({ "data": data }))
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn hex_val(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn is_loopback_origin(origin: &str) -> bool {
    let Some(rest) = origin.strip_prefix("http://127.0.0.1") else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    let Some(port) = rest.strip_prefix(':') else {
        return false;
    };
    !port.is_empty() && port.len() <= 5 && port.bytes().all(|b| b.is_ascii_digit())
}

fn extract_serve_info(line: &str) -> Option<(String, Option<String>)> {
    let value = serde_json::from_str::<Value>(line.trim()).ok()?;
    let obj = value.as_object()?;
    let source = obj
        .get("data")
        .and_then(Value::as_object)
        .unwrap_or(obj);
    let raw_origin = source
        .get("origin")
        .and_then(Value::as_str)
        .or_else(|| source.get("url").and_then(Value::as_str))?;
    if raw_origin.is_empty() {
        return None;
    }
    // Strip any URL fragment before splitting query parameters.
    let without_fragment = raw_origin.split('#').next().unwrap_or(raw_origin);
    let (base, query) = match without_fragment.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (without_fragment, None),
    };
    let origin = base.trim_end_matches('/');
    if !is_loopback_origin(origin) {
        return None;
    }
    let token = source
        .get("token")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            query?.split('&').find_map(|pair| {
                let (k, v) = pair.split_once('=')?;
                if k == "token" && !v.is_empty() {
                    Some(percent_decode(v))
                } else {
                    None
                }
            })
        });
    Some((origin.to_string(), token))
}

/// Lazily starts (or reuses) one `mstar view serve --bind 127.0.0.1 --port 0 --lang <lang>` per
/// canonical harness path. Never passes `--target` or `--focus`.
pub(crate) fn view_serve_start(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let harness = resolve_harness(&object)?;
    let lang = optional_str(&object, "lang")?.unwrap_or("zh");
    if !matches!(lang, "zh" | "en" | "auto") {
        return Err(Code::InvalidInput);
    }
    let key = server_key_for(harness.as_deref());

    {
        let mut servers = SERVERS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(existing) = servers.get_mut(&key) {
            if existing.is_alive() {
                return Ok(json!({
                    "serverKey": key,
                    "origin": existing.origin,
                    "token": existing.token,
                    "reused": true,
                }));
            }
            if let Some(stale) = servers.remove(&key) {
                stale.stop();
            }
        }
    }

    let mut args: Vec<String> = vec![
        "view".into(),
        "serve".into(),
        "--bind".into(),
        "127.0.0.1".into(),
        "--port".into(),
        "0".into(),
        "--lang".into(),
        lang.into(),
    ];
    if let Some(ref h) = harness {
        args.push("--harness".into());
        args.push(h.to_str().ok_or(Code::InvalidInput)?.into());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut cmd = command(&refs);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|_| Code::IoFailed)?;
    // Reap the server as soon as it exists, before the readiness wait, so a parent crash or
    // quit during startup cannot orphan it.
    let Some(reaper) = crate::OrphanReaper::spawn(child.id()) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(Code::IoFailed);
    };
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        let _ = child.kill();
        let _ = child.wait();
        reaper.stop();
        return Err(Code::IoFailed);
    };

    let (tx, rx) = mpsc::channel::<String>();
    let spawn_pipe = |stream: Box<dyn std::io::Read + Send>, name: &str, sender: mpsc::Sender<String>| {
        let _ = std::thread::Builder::new()
            .name(name.into())
            .spawn(move || {
                let reader = BufReader::new(stream);
                for line in reader.lines() {
                    let Ok(line) = line else { break };
                    let _ = sender.send(line);
                }
            });
    };
    spawn_pipe(Box::new(stdout), "factory-exec-view-out", tx.clone());
    spawn_pipe(Box::new(stderr), "factory-exec-view-err", tx);

    let deadline = Instant::now() + SERVE_START_TIMEOUT;
    let parsed = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break None;
        }
        match rx.recv_timeout(remaining) {
            Ok(line) => {
                if let Some(info) = extract_serve_info(&line) {
                    break Some(info);
                }
            }
            Err(_) => break None,
        }
    };

    let Some((origin, token)) = parsed else {
        let _ = child.kill();
        let _ = child.wait();
        reaper.stop();
        return Err(Code::IoFailed);
    };

    let mut servers = SERVERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // In case a concurrent call started one while we were waiting, keep the earlier live one.
    if let Some(existing) = servers.get_mut(&key) {
        if existing.is_alive() {
            let _ = child.kill();
            let _ = child.wait();
            reaper.stop();
            return Ok(json!({
                "serverKey": key,
                "origin": existing.origin,
                "token": existing.token,
                "reused": true,
            }));
        }
    }
    if let Some(stale) = servers.remove(&key) {
        stale.stop();
    }
    servers.insert(
        key.clone(),
        ViewServer {
            child,
            reaper,
            origin: origin.clone(),
            token: token.clone(),
        },
    );

    Ok(json!({
        "serverKey": key,
        "origin": origin,
        "token": token,
        "reused": false,
    }))
}

/// Stops one view server by `serverKey`, `repoHandle`, or `harnessPath`, or all if omitted.
pub(crate) fn view_serve_stop(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let target_key = if let Some(key) = optional_str(&object, "serverKey")? {
        if !crate::is_single_segment(key) {
            return Err(Code::InvalidInput);
        }
        Some(key.to_string())
    } else {
        let harness = resolve_harness(&object)?;
        harness.map(|path| server_key_for(Some(&path)))
    };

    let count = match target_key {
        Some(key) => {
            let removed = SERVERS
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&key);
            if let Some(server) = removed {
                server.stop();
                1
            } else {
                0
            }
        }
        None => stop_all(),
    };
    Ok(json!({ "stopped": true, "count": count }))
}

/// Stops every running `mstar view serve` instance.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn stop_all() -> usize {
    let drained: Vec<ViewServer> = {
        let mut servers = SERVERS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        servers.drain().map(|(_, s)| s).collect()
    };
    let count = drained.len();
    for server in drained {
        server.stop();
    }
    count
}

fn revision_string(object: &Map<String, Value>) -> Result<String, Code> {
    match object.get("revision") {
        Some(Value::String(s)) => Ok(s.clone()),
        Some(Value::Number(n)) if n.is_u64() || n.is_i64() => Ok(n.to_string()),
        _ => Err(Code::InvalidInput),
    }
}

/// Validates the hard human-confirmation guard for `mstar view decide`.
pub(crate) fn validate_decide_guard(object: &Map<String, Value>) -> Result<(), Code> {
    if object.get("humanConfirmed") != Some(&Value::Bool(true)) {
        return Err(Code::InvalidInput);
    }
    if object.get("source").and_then(Value::as_str) != Some("owner_click") {
        return Err(Code::InvalidInput);
    }
    let bundle = field_str(object, "bundle")?;
    if !is_safe_cli_arg(bundle)
        || bundle.contains('*')
        || bundle.contains('?')
        || bundle.contains('[')
        || bundle.contains(']')
        || bundle.contains('\\')
        || bundle.contains("..")
        || bundle.chars().any(char::is_whitespace)
    {
        return Err(Code::InvalidInput);
    }
    for required in ["key", "action"] {
        let value = field_str(object, required)?;
        if !is_safe_cli_arg(value) {
            return Err(Code::InvalidInput);
        }
    }
    let revision = revision_string(object)?;
    if !is_safe_cli_arg(&revision) {
        return Err(Code::InvalidInput);
    }
    Ok(())
}

/// Records one owner decision via `mstar view decide` after verifying the hard safety guard.
pub(crate) fn view_decide(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    validate_decide_guard(&object)?;
    let bundle = field_str(&object, "bundle")?;
    let key = field_str(&object, "key")?;
    let revision = revision_string(&object)?;
    let action = field_str(&object, "action")?;
    let option = optional_str(&object, "option")?;
    if let Some(o) = option {
        if !is_safe_cli_arg(o) {
            return Err(Code::InvalidInput);
        }
    }
    let note = optional_str(&object, "note")?;
    if let Some(n) = note {
        if n.contains('\0') || n.len() > MAX_NOTE_BYTES {
            return Err(Code::InvalidInput);
        }
    }
    let supersedes = optional_str(&object, "supersedes")?;
    if let Some(s) = supersedes {
        if !is_safe_cli_arg(s) {
            return Err(Code::InvalidInput);
        }
    }
    let harness = resolve_harness(&object)?;

    let mut args: Vec<String> = vec![
        "view".into(),
        "decide".into(),
        "--bundle".into(),
        bundle.into(),
        "--key".into(),
        key.into(),
        "--revision".into(),
        revision.into(),
        "--action".into(),
        action.into(),
    ];
    if let Some(o) = option {
        args.push("--option".into());
        args.push(o.into());
    }
    if let Some(n) = note {
        args.push("--note".into());
        args.push(n.into());
    }
    if let Some(s) = supersedes {
        args.push("--supersedes".into());
        args.push(s.into());
    }
    if let Some(ref h) = harness {
        args.push("--harness".into());
        args.push(h.to_str().ok_or(Code::InvalidInput)?.into());
    }
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (success, stdout, _stderr) = match crate::run_capture_with_err(command(&refs), CLI_LIMIT) {
        Ok(triple) => triple,
        Err(RunFailure::Truncated) => return Err(Code::OutputTruncated),
        Err(RunFailure::Timeout) => return Err(Code::Timeout),
        Err(RunFailure::NotFound | RunFailure::Failed) => return Err(Code::IoFailed),
    };
    if !success {
        return Err(Code::IoFailed);
    }
    let data = parse_cli_json(&stdout)?;
    Ok(json!({ "data": data }))
}
