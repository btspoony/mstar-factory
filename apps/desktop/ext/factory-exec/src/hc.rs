//! `hc` worker control: version probe, start, send, list, read and kill.
//!
//! Production never reads, sets or passes isolation environment variables; only the test module
//! installs a scratch socket on the commands it builds. Every `hc` call is a `Command` argument
//! array — never a shell string — and every label is validated against the closed seven-key set
//! before `hc` sees it, because the CLI itself accepts `herdr.*`.

use std::process::Command;

use serde_json::{Map, Value, json};

use crate::{Code, Outcome, RunFailure, worktree};

/// The oldest `hc` that carries the terminal API this module drives.
pub(crate) const MIN_HC_VERSION: &str = "0.1.22";

/// The `hc schema` methods the worker lifecycle needs.
pub(crate) const TERMINAL_CAPABILITIES: [&str; 5] = [
    "terminal.run",
    "terminal.list",
    "terminal.read",
    "terminal.send",
    "terminal.kill",
];

const LABEL_KEYS: [&str; 7] = [
    "factory_id",
    "order_id",
    "cell_id",
    "dispatch_id",
    "session_role",
    "attempt_no",
    "owner_app",
];

const REQUIRED_LABELS: [&str; 6] = [
    "factory_id",
    "order_id",
    "cell_id",
    "dispatch_id",
    "session_role",
    "attempt_no",
];

const OWNER_APP: &str = "mstar-factory";

/// Control responses (`get`, `ls`, `run`, `kill`) are small; 1 MiB is plenty.
const HC_LIMIT: usize = 1024 * 1024;

/// The largest model-authored task accepted for one worker argv element.
const TASK_LIMIT: usize = 64 * 1024;

/// The schema document is a few hundred KiB; 16 MiB leaves headroom.
const SCHEMA_LIMIT: usize = 16 * 1024 * 1024;

/// Test-only environment applied to every `hc` command this module builds. Production leaves
/// this `None` and inherits the caller's environment untouched.
#[cfg(test)]
pub(crate) static TEST_ENV: std::sync::Mutex<Option<HcEnv>> = std::sync::Mutex::new(None);

#[cfg(test)]
#[derive(Debug, Clone, Default)]
pub(crate) struct HcEnv {
    pub(crate) vars: Vec<(String, String)>,
    pub(crate) remove: Vec<String>,
}

/// Builds one `hc` command from an argument array, never through a shell.
pub(crate) fn command(args: &[&str]) -> Command {
    let mut cmd = Command::new("hc");
    cmd.args(args);
    #[cfg(test)]
    {
        let guard = TEST_ENV.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(env) = guard.as_ref() {
            for key in &env.remove {
                cmd.env_remove(key);
            }
            for (key, value) in &env.vars {
                cmd.env(key, value);
            }
        }
    }
    cmd
}

fn run_hc(args: &[&str], limit: usize) -> Result<(bool, Vec<u8>, Vec<u8>), Code> {
    match crate::run_capture_with_err(command(args), limit) {
        Ok(triple) => Ok(triple),
        Err(RunFailure::NotFound) => Err(Code::HcNotInstalled),
        Err(RunFailure::Truncated) => Err(Code::OutputTruncated),
        Err(RunFailure::Failed) => Err(Code::HcUnavailable),
    }
}

fn error_code(map: &Map<String, Value>) -> Option<Code> {
    let kind = map.get("error")?.get("kind")?.as_str()?;
    Some(match kind {
        "not_found" => Code::WorkerNotFound,
        _ => Code::HcUnavailable,
    })
}

/// Parses one `hc --json` answer; an `error` object wins even when the exit was zero. `hc`
/// prints that error object on stderr, so both streams are inspected and neither is echoed.
fn hc_json(success: bool, stdout: &[u8], stderr: &[u8]) -> Result<Map<String, Value>, Code> {
    if let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(stdout) {
        if let Some(code) = error_code(&map) {
            return Err(code);
        }
        if !success {
            return Err(Code::HcUnavailable);
        }
        return Ok(map);
    }
    if let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(stderr) {
        if let Some(code) = error_code(&map) {
            return Err(code);
        }
    }
    Err(Code::HcUnavailable)
}

pub(crate) fn get(address: &str) -> Result<Map<String, Value>, Code> {
    let (success, stdout, stderr) = run_hc(&["get", address, "--json"], HC_LIMIT)?;
    hc_json(success, &stdout, &stderr)
}

/// The closed seven labels carried by one `hc get` answer.
pub(crate) fn labels_of(map: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(Value::Object(labels)) = map.get("labels") {
        for key in LABEL_KEYS {
            if let Some(Value::String(value)) = labels.get(key) {
                out.insert(key.to_string(), Value::String(value.clone()));
            }
        }
    }
    out
}

fn require_labels(labels: &Map<String, Value>, checks: &[(&str, &str)]) -> Result<(), Code> {
    for (key, expected) in checks {
        match labels.get(*key).and_then(Value::as_str) {
            Some(actual) if actual == *expected => {}
            _ => return Err(Code::LabelMismatch),
        }
    }
    Ok(())
}

/// Validates the caller's labels against the closed seven-key set and injects `owner_app`.
/// Answers the seven pairs in a stable order.
pub(crate) fn validated_labels(input: &Value) -> Result<Vec<(String, String)>, Code> {
    let object = input.as_object().ok_or(Code::LabelInvalid)?;
    for (key, value) in object {
        if key.starts_with("herdr.") {
            return Err(Code::LabelInvalid);
        }
        if !LABEL_KEYS.contains(&key.as_str()) {
            return Err(Code::LabelInvalid);
        }
        let Some(value) = value.as_str() else {
            return Err(Code::LabelInvalid);
        };
        if !crate::is_safe_value(value) {
            return Err(Code::LabelInvalid);
        }
    }
    for key in REQUIRED_LABELS {
        if !object.contains_key(key) {
            return Err(Code::LabelInvalid);
        }
    }
    if let Some(owner) = object.get("owner_app") {
        if owner.as_str() != Some(OWNER_APP) {
            return Err(Code::LabelInvalid);
        }
    }
    let value = |key: &str| object.get(key).and_then(Value::as_str).unwrap_or("");
    let factory_id = value("factory_id");
    let order_id = value("order_id");
    let cell_id = value("cell_id");
    let dispatch_id = value("dispatch_id");
    let session_role = value("session_role");
    let attempt_no = value("attempt_no");
    if !matches!(session_role, "worker" | "gate" | "inspector") {
        return Err(Code::LabelInvalid);
    }
    if attempt_no.is_empty() || !attempt_no.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(Code::LabelInvalid);
    }
    if attempt_no.parse::<u64>().is_err() {
        return Err(Code::LabelInvalid);
    }
    if dispatch_id != format!("{order_id}/{cell_id}/{attempt_no}") {
        return Err(Code::LabelInvalid);
    }
    Ok(vec![
        ("factory_id".into(), factory_id.into()),
        ("order_id".into(), order_id.into()),
        ("cell_id".into(), cell_id.into()),
        ("dispatch_id".into(), dispatch_id.into()),
        ("session_role".into(), session_role.into()),
        ("attempt_no".into(), attempt_no.into()),
        ("owner_app".into(), OWNER_APP.into()),
    ])
}

/// The closed profile whitelist and each profile's argv array.
pub(crate) fn profile_argv(profile: &str, task: &str) -> Result<Vec<String>, Code> {
    let (program, mode) = match profile {
        "codex" => ("codex", "exec"),
        "claude" => ("claude", "-p"),
        "opencode" => ("opencode", "run"),
        "dsh" => ("dsh", "headless"),
        "pi" => ("pi", "-p"),
        "omp" => ("omp", "-p"),
        _ => return Err(Code::WorkerProfileUnsupported),
    };
    Ok(vec![program.to_string(), mode.to_string(), task.to_string()])
}

/// The full `hc run` argument array: flags, seven labels, `--`, then the profile argv.
pub(crate) fn run_args(
    cwd: &str,
    name: &str,
    labels: &[(String, String)],
    keep: bool,
    parent: Option<&str>,
    argv: &[String],
) -> Vec<String> {
    let mut args = vec![
        "run".to_string(),
        "--bg".to_string(),
        "--json".to_string(),
        "--name".to_string(),
        name.to_string(),
        "--cwd".to_string(),
        cwd.to_string(),
        "--no-parent".to_string(),
        "--no-notify".to_string(),
    ];
    if keep {
        args.push("--keep".to_string());
    }
    if let Some(parent) = parent {
        args.push("--parent".to_string());
        args.push(parent.to_string());
    }
    for (key, value) in labels {
        args.push("--label".to_string());
        args.push(format!("{key}={value}"));
    }
    args.push("--".to_string());
    args.extend(argv.iter().cloned());
    args
}

/// Starts one background `hc` terminal with an argv array and returns its parsed answer.
pub(crate) fn run_bg(
    cwd: &std::path::Path,
    name: &str,
    labels: &[(String, String)],
    keep: bool,
    parent: Option<&str>,
    argv: &[String],
) -> Result<Map<String, Value>, Code> {
    let cwd = cwd.to_str().ok_or(Code::IoFailed)?;
    let args = run_args(cwd, name, labels, keep, parent, argv);
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let (success, stdout, stderr) = run_hc(&refs, HC_LIMIT)?;
    hc_json(success, &stdout, &stderr)
}

/// Parses the first dotted-numeric version token (`hc 0.1.23` → `0.1.23`).
pub(crate) fn parse_version(text: &str) -> Option<String> {
    for token in text.split_whitespace() {
        let trimmed = token.trim_start_matches('v');
        let core = trimmed.split(['-', '+']).next().unwrap_or(trimmed);
        let mut parts = core.split('.');
        let (Some(major), Some(minor), Some(patch)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        if parts.next().is_some() {
            continue;
        }
        if [major, minor, patch]
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
        {
            return Some(format!("{major}.{minor}.{patch}"));
        }
    }
    None
}

/// Whether a dotted version is at least `0.1.22`.
pub(crate) fn version_supported(version: &str) -> bool {
    let mut parts = version.split('.');
    let parsed = (
        parts.next().and_then(|part| part.parse::<u64>().ok()),
        parts.next().and_then(|part| part.parse::<u64>().ok()),
        parts.next().and_then(|part| part.parse::<u64>().ok()),
    );
    let (Some(major), Some(minor), Some(patch)) = parsed else {
        return false;
    };
    (major, minor, patch) >= (0, 1, 22)
}

fn probe_capabilities() -> Result<Vec<&'static str>, Code> {
    match crate::run_capture(command(&["schema"]), SCHEMA_LIMIT) {
        Ok((true, bytes)) => {
            if let Ok(Value::Object(map)) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(methods) = map.get("methods").and_then(Value::as_array) {
                    let names: Vec<&str> = methods
                        .iter()
                        .filter_map(|method| method.get("name").and_then(Value::as_str))
                        .collect();
                    if TERMINAL_CAPABILITIES
                        .iter()
                        .all(|capability| names.contains(capability))
                    {
                        return Ok(TERMINAL_CAPABILITIES.to_vec());
                    }
                    return Err(Code::HcVersionUnsupported);
                }
            }
        }
        Err(RunFailure::NotFound) => return Err(Code::HcNotInstalled),
        Err(RunFailure::Truncated) => return Err(Code::OutputTruncated),
        Err(RunFailure::Failed) => {}
        Ok((false, _)) => {}
    }
    let fallback = [
        ("run", "terminal.run"),
        ("ls", "terminal.list"),
        ("read", "terminal.read"),
        ("send", "terminal.send"),
        ("kill", "terminal.kill"),
    ];
    let mut capabilities = Vec::with_capacity(fallback.len());
    for (subcommand, capability) in fallback {
        match crate::run_status(command(&[subcommand, "--help"])) {
            Ok(true) => capabilities.push(capability),
            Ok(false) => return Err(Code::HcVersionUnsupported),
            Err(RunFailure::NotFound) => return Err(Code::HcNotInstalled),
            Err(_) => return Err(Code::HcUnavailable),
        }
    }
    Ok(capabilities)
}

/// Checks `hc --version`, the `0.1.22` floor, and the five terminal capabilities.
pub(crate) fn probe_hc_version() -> Outcome {
    let (success, bytes) = match crate::run_capture(command(&["--version"]), 4096) {
        Ok(pair) => pair,
        Err(RunFailure::NotFound) => return Err(Code::HcNotInstalled),
        Err(_) => return Err(Code::HcUnavailable),
    };
    if !success {
        return Err(Code::HcUnavailable);
    }
    let text = String::from_utf8(bytes).map_err(|_| Code::HcUnavailable)?;
    let version = parse_version(&text).ok_or(Code::HcUnavailable)?;
    if !version_supported(&version) {
        return Err(Code::HcVersionUnsupported);
    }
    let capabilities = probe_capabilities()?;
    Ok(json!({
        "version": version,
        "minVersion": MIN_HC_VERSION,
        "capabilities": capabilities,
    }))
}

/// Starts one worker through `hc run --bg --json` with the closed labels and profile argv.
pub(crate) fn run_worker(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let worktree_handle = crate::field_str(&object, "worktreeHandle")?;
    let profile = crate::field_str(&object, "workerProfile")?;
    let task = crate::field_str(&object, "task")?;
    if task.is_empty()
        || task.len() > TASK_LIMIT
        || task.contains('\0')
        || task.trim().starts_with('-')
    {
        return Err(Code::InvalidInput);
    }
    let labels_value = object.get("labels").ok_or(Code::LabelInvalid)?;
    let labels = validated_labels(labels_value)?;
    let argv = profile_argv(profile, task)?;
    let mount = worktree::lookup(worktree_handle).ok_or(Code::WorktreeNotOwned)?;
    let label_value = |key: &str| {
        labels
            .iter()
            .find(|(label_key, _)| label_key == key)
            .map(|(_, value)| value.as_str())
            .unwrap_or("")
    };
    if label_value("factory_id") != mount.factory_id.as_str()
        || label_value("cell_id") != mount.cell_id.as_str()
    {
        return Err(Code::LabelInvalid);
    }
    match crate::stat_identity(&mount.anchor) {
        Some(identity) if identity == mount.identity => {}
        _ => return Err(Code::WorktreeNotOwned),
    }
    let name = match crate::optional_str(&object, "name")? {
        Some(name) => {
            if !crate::is_worker_name(name) {
                return Err(Code::InvalidInput);
            }
            name.to_string()
        }
        None => {
            let dispatch_id = labels
                .iter()
                .find(|(key, _)| key == "dispatch_id")
                .map(|(_, value)| value.as_str())
                .unwrap_or("");
            format!("mf-{:016x}", crate::fnv1a64(dispatch_id.as_bytes()))
        }
    };
    let parent = crate::optional_str(&object, "parentAddress")?;
    if let Some(parent) = parent {
        if !crate::is_address(parent) {
            return Err(Code::InvalidInput);
        }
    }
    let keep = match object.get("keep") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(Code::InvalidInput),
    };
    let response = run_bg(&mount.anchor, &name, &labels, keep, parent, &argv)?;
    let address = response
        .get("address")
        .and_then(Value::as_str)
        .ok_or(Code::HcUnavailable)?;
    let state = response
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("live");
    let response_name = response
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or(&name);
    let mut labels_object = Map::new();
    for (key, value) in &labels {
        labels_object.insert(key.clone(), Value::String(value.clone()));
    }
    Ok(json!({
        "address": address,
        "name": response_name,
        "profile": profile,
        "state": state,
        "labels": Value::Object(labels_object),
    }))
}

/// Sends text to a worker after re-checking its live factory and dispatch labels.
pub(crate) fn send(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let address = crate::field_str(&object, "address")?;
    let expected_factory = crate::field_str(&object, "expectedFactoryId")?;
    let expected_dispatch = crate::field_str(&object, "expectedDispatchId")?;
    let text = crate::field_str(&object, "text")?;
    let only_if = crate::optional_str(&object, "onlyIfStatus")?;
    if !crate::is_address(address) {
        return Err(Code::InvalidInput);
    }
    if !crate::is_safe_value(expected_factory) || !crate::is_safe_value(expected_dispatch) {
        return Err(Code::InvalidInput);
    }
    if text.is_empty() || text.contains('\0') {
        return Err(Code::InvalidInput);
    }
    if text.len() > crate::LIMIT_SEND {
        return Err(Code::OutputTruncated);
    }
    if let Some(status) = only_if {
        if !matches!(status, "idle" | "working") {
            return Err(Code::InvalidInput);
        }
    }
    let worker = get(address)?;
    let labels = labels_of(&worker);
    require_labels(
        &labels,
        &[
            ("factory_id", expected_factory),
            ("dispatch_id", expected_dispatch),
        ],
    )?;
    let mut args: Vec<&str> = vec!["send", address, "--json"];
    if let Some(status) = only_if {
        args.push("--if");
        args.push(status);
    }
    args.push("--");
    args.push(text);
    let (success, stdout, stderr) = run_hc(&args, crate::LIMIT_SEND)?;
    hc_json(success, &stdout, &stderr)?;
    Ok(json!({ "sent": true }))
}

/// Lists this app's workers for one factory.
pub(crate) fn list(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let factory_id = crate::field_str(&object, "factoryId")?;
    if !crate::is_single_segment(factory_id) {
        return Err(Code::InvalidInput);
    }
    let include_finished = match object.get("includeFinished") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(Code::InvalidInput),
    };
    let label_arg = format!("factory_id={factory_id}");
    let mut args: Vec<&str> = vec!["ls", "--json"];
    if include_finished {
        args.push("--all");
    }
    args.push("--label");
    args.push(&label_arg);
    let (success, stdout, stderr) = run_hc(&args, HC_LIMIT)?;
    let map = hc_json(success, &stdout, &stderr)?;
    let terminals = map
        .get("terminals")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut workers = Vec::new();
    for terminal in terminals {
        let Some(address) = terminal.get("address").and_then(Value::as_str) else {
            continue;
        };
        let detail = match get(address) {
            Ok(detail) => detail,
            Err(Code::WorkerNotFound) => continue,
            Err(code) => return Err(code),
        };
        let labels = labels_of(&detail);
        if labels.get("owner_app").and_then(Value::as_str) != Some(OWNER_APP) {
            continue;
        }
        if labels.get("factory_id").and_then(Value::as_str) != Some(factory_id) {
            continue;
        }
        let state = detail
            .get("state")
            .and_then(Value::as_str)
            .or_else(|| terminal.get("state").and_then(Value::as_str))
            .unwrap_or("unknown");
        let turn = detail
            .get("turn")
            .and_then(Value::as_i64)
            .or_else(|| terminal.get("turn").and_then(Value::as_i64))
            .unwrap_or(0);
        let mut entry = Map::new();
        entry.insert("address".into(), json!(address));
        let name = detail
            .get("name")
            .and_then(Value::as_str)
            .or_else(|| terminal.get("name").and_then(Value::as_str));
        if let Some(name) = name {
            if !name.is_empty() {
                entry.insert("name".into(), json!(name));
            }
        }
        entry.insert("state".into(), json!(state));
        entry.insert("turn".into(), json!(turn));
        entry.insert("labels".into(), Value::Object(labels));
        workers.push(Value::Object(entry));
    }
    Ok(json!({ "workers": workers }))
}

pub(crate) fn clamp_lines(value: Option<&Value>) -> Result<i64, Code> {
    match value {
        None | Some(Value::Null) => Ok(0),
        Some(value) => match value.as_i64() {
            Some(lines) => Ok(lines.clamp(0, 500)),
            None => Err(Code::InvalidInput),
        },
    }
}

/// Bounded worker output after re-checking the live factory label.
pub(crate) fn read(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let address = crate::field_str(&object, "address")?;
    let expected_factory = crate::field_str(&object, "expectedFactoryId")?;
    if !crate::is_address(address) || !crate::is_safe_value(expected_factory) {
        return Err(Code::InvalidInput);
    }
    let lines = clamp_lines(object.get("lines"))?;
    let worker = get(address)?;
    let labels = labels_of(&worker);
    require_labels(&labels, &[("factory_id", expected_factory)])?;
    let line_arg = lines.to_string();
    let (success, stdout, stderr) = run_hc(
        &["read", address, "--json", "--lines", &line_arg],
        crate::LIMIT_READ,
    )?;
    let map = hc_json(success, &stdout, &stderr)?;
    let text = map
        .get("text")
        .and_then(Value::as_str)
        .ok_or(Code::HcUnavailable)?;
    Ok(json!({ "text": text }))
}

/// Kills a worker only after re-checking its factory, cell and dispatch labels.
pub(crate) fn kill(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let address = crate::field_str(&object, "address")?;
    let expected_factory = crate::field_str(&object, "expectedFactoryId")?;
    let expected_cell = crate::field_str(&object, "expectedCellId")?;
    let expected_dispatch = crate::field_str(&object, "expectedDispatchId")?;
    if !crate::is_address(address)
        || !crate::is_safe_value(expected_factory)
        || !crate::is_safe_value(expected_cell)
        || !crate::is_safe_value(expected_dispatch)
    {
        return Err(Code::InvalidInput);
    }
    let worker = get(address)?;
    let labels = labels_of(&worker);
    require_labels(
        &labels,
        &[
            ("factory_id", expected_factory),
            ("cell_id", expected_cell),
            ("dispatch_id", expected_dispatch),
        ],
    )?;
    let (success, stdout, stderr) = run_hc(&["kill", address, "--json"], HC_LIMIT)?;
    hc_json(success, &stdout, &stderr)?;
    Ok(json!({ "killed": true, "state": "finished" }))
}
