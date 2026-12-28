//! `hc` worker control: version probe, start, send, list, read and kill.
//!
//! Production never reads, sets or passes isolation environment variables; only the test module
//! installs a scratch socket on the commands it builds. Every `hc` call is a `Command` argument
//! array — never a shell string — and every label is validated against the closed seven-key set
//! before `hc` sees it, because the CLI itself accepts `herdr.*`.

use std::process::Command;

use serde_json::{Map, Value, json};

use crate::{Code, Outcome, RunFailure, repo, worktree};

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

/// Optional v0.3 `hc schema` capabilities probed opportunistically.
pub(crate) const OPTIONAL_CAPABILITIES: [&str; 4] = [
    "events.subscribe",
    "terminal.get",
    "terminal.keep",
    "terminal.rm",
];

/// Closed allowlist of Mindcore environment variables permitted on interactive sessions.
pub(crate) const MINDCORE_ENV_KEYS: [&str; 5] = [
    "MINDCORE_AUTHORITY_ROOT",
    "MINDCORE_JOURNAL_DIR",
    "MINDCORE_TENANT",
    "MINDCORE_MIND_ID",
    "MINDCORE_PRINCIPAL_ID",
];

const MAX_EXTRA_ARGS: usize = 32;
const MAX_EXTRA_ARG_LEN: usize = 512;
const MAX_ENV_VALUE_LEN: usize = 4096;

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

/// Terminal tails may be a few hundred lines; align with the 4 MiB event-line bound.
const LIMIT_READ_TAIL: usize = 4 * 1024 * 1024;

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
    crate::apply_enriched_path(&mut cmd);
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
        Err(RunFailure::Timeout) => Err(Code::Timeout),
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
    if !matches!(
        session_role,
        "orche" | "pm" | "mgr" | "drt" | "worker" | "gate" | "inspector"
    ) {
        return Err(Code::LabelInvalid);
    }
    if attempt_no.is_empty() || !attempt_no.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(Code::LabelInvalid);
    }
    if attempt_no.parse::<u64>().is_err() {
        return Err(Code::LabelInvalid);
    }
    if dispatch_id != format!("{factory_id}/{order_id}/{cell_id}/{attempt_no}")
        && dispatch_id != format!("{order_id}/{cell_id}/{attempt_no}")
    {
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

/// Interactive profile argv with NO `-p`/`exec`/`headless`/`run` print flags.
/// Automatically appends `--no-daemon` for `codex`.
pub(crate) fn interactive_profile_argv(
    profile: &str,
    extra_args: &[String],
) -> Result<Vec<String>, Code> {
    let program = match profile {
        "codex" => "codex",
        "claude" => "claude",
        "opencode" => "opencode",
        "dsh" => "dsh",
        "pi" => "pi",
        "omp" => "omp",
        _ => return Err(Code::WorkerProfileUnsupported),
    };
    if extra_args.len() > MAX_EXTRA_ARGS {
        return Err(Code::InvalidInput);
    }
    for (idx, arg) in extra_args.iter().enumerate() {
        if arg.is_empty()
            || arg.len() > MAX_EXTRA_ARG_LEN
            || arg.contains('\0')
            || arg.contains('\n')
            || arg.contains('\r')
        {
            return Err(Code::InvalidInput);
        }
        if matches!(arg.as_str(), "-p" | "--print" | "--headless") {
            return Err(Code::InvalidInput);
        }
        if idx == 0 && matches!(arg.as_str(), "exec" | "headless" | "run") {
            return Err(Code::InvalidInput);
        }
    }
    let mut argv = vec![program.to_string()];
    if profile == "codex" && !extra_args.iter().any(|arg| arg == "--no-daemon") {
        argv.push("--no-daemon".to_string());
    }
    argv.extend(extra_args.iter().cloned());
    Ok(argv)
}

/// Validates an optional `mindcoreEnv` JSON object against the closed five-key allowlist.
pub(crate) fn validated_mindcore_env(input: Option<&Value>) -> Result<Vec<(String, String)>, Code> {
    let Some(value) = input else {
        return Ok(Vec::new());
    };
    if value.is_null() {
        return Ok(Vec::new());
    }
    let map = value.as_object().ok_or(Code::InvalidInput)?;
    for (key, val) in map {
        if !MINDCORE_ENV_KEYS.contains(&key.as_str()) {
            return Err(Code::InvalidInput);
        }
        let Some(s) = val.as_str() else {
            return Err(Code::InvalidInput);
        };
        if !crate::is_safe_value(s) || s.len() > MAX_ENV_VALUE_LEN {
            return Err(Code::InvalidInput);
        }
    }
    let mut out = Vec::with_capacity(map.len());
    for key in MINDCORE_ENV_KEYS {
        if let Some(s) = map.get(key).and_then(Value::as_str) {
            out.push((key.to_string(), s.to_string()));
        }
    }
    Ok(out)
}

/// Wraps an argv array with `["env", "K=V", ...]` when env pairs are present (never a shell).
pub(crate) fn wrap_env_argv(env: &[(String, String)], argv: Vec<String>) -> Vec<String> {
    if env.is_empty() {
        return argv;
    }
    let mut out = Vec::with_capacity(1 + env.len() + argv.len());
    out.push("env".to_string());
    for (k, v) in env {
        out.push(format!("{k}={v}"));
    }
    out.extend(argv);
    out
}

/// Detects when `hc --keep` restarted a terminal into a bare shell without OSC 7577.
pub(crate) fn is_shell_fallback_argv(argv: &[String]) -> bool {
    let Some(first) = argv.first() else {
        return false;
    };
    let basename = first.rsplit(['/', '\\']).next().unwrap_or(first);
    let stripped = basename.strip_prefix('-').unwrap_or(basename);
    matches!(
        stripped.to_ascii_lowercase().as_str(),
        "zsh"
            | "bash"
            | "sh"
            | "fish"
            | "dash"
            | "pwsh"
            | "pwsh.exe"
            | "powershell"
            | "powershell.exe"
            | "cmd"
            | "cmd.exe"
    )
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
    ];
    if let Some(parent) = parent {
        args.push("--no-notify".to_string());
        if keep {
            args.push("--keep".to_string());
        }
        args.push("--parent".to_string());
        args.push(parent.to_string());
    } else {
        args.push("--no-parent".to_string());
        args.push("--no-notify".to_string());
        if keep {
            args.push("--keep".to_string());
        }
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

fn probe_capabilities() -> Result<(Vec<&'static str>, Vec<&'static str>), Code> {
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
                        let optional: Vec<&'static str> = OPTIONAL_CAPABILITIES
                            .iter()
                            .copied()
                            .filter(|cap| names.contains(cap))
                            .collect();
                        let mut capabilities = TERMINAL_CAPABILITIES.to_vec();
                        capabilities.extend(optional.iter().copied());
                        return Ok((capabilities, optional));
                    }
                    return Err(Code::HcVersionUnsupported);
                }
            }
        }
        Err(RunFailure::NotFound) => return Err(Code::HcNotInstalled),
        Err(RunFailure::Truncated) => return Err(Code::OutputTruncated),
        Err(RunFailure::Timeout) => return Err(Code::Timeout),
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
    let mut capabilities = Vec::with_capacity(fallback.len() + OPTIONAL_CAPABILITIES.len());
    for (subcommand, capability) in fallback {
        match crate::run_status(command(&[subcommand, "--help"])) {
            Ok(true) => capabilities.push(capability),
            Ok(false) => return Err(Code::HcVersionUnsupported),
            Err(RunFailure::NotFound) => return Err(Code::HcNotInstalled),
            Err(RunFailure::Timeout) => return Err(Code::Timeout),
            Err(_) => return Err(Code::HcUnavailable),
        }
    }
    let mut optional = Vec::new();
    for (subcommand, capability) in [
        ("events", "events.subscribe"),
        ("get", "terminal.get"),
        ("rm", "terminal.rm"),
    ] {
        match crate::run_status(command(&[subcommand, "--help"])) {
            Ok(true) => {
                optional.push(capability);
                capabilities.push(capability);
            }
            Err(RunFailure::Timeout) => return Err(Code::Timeout),
            _ => {}
        }
    }
    match crate::run_capture(command(&["run", "--help"]), 64 * 1024) {
        Ok((true, bytes)) => {
            if String::from_utf8_lossy(&bytes).contains("--keep") {
                optional.push("terminal.keep");
                capabilities.push("terminal.keep");
            }
        }
        Err(RunFailure::Timeout) => return Err(Code::Timeout),
        _ => {}
    }
    Ok((capabilities, optional))
}

/// Checks `hc --version`, the `0.1.22` floor, required terminal capabilities, and optional v0.3
/// capabilities.
pub(crate) fn probe_hc_version() -> Outcome {
    let (success, bytes) = match crate::run_capture(command(&["--version"]), 4096) {
        Ok(pair) => pair,
        Err(RunFailure::NotFound) => return Err(Code::HcNotInstalled),
        Err(RunFailure::Timeout) => return Err(Code::Timeout),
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
    let (capabilities, optional_capabilities) = probe_capabilities()?;
    Ok(json!({
        "version": version,
        "minVersion": MIN_HC_VERSION,
        "capabilities": capabilities,
        "optionalCapabilities": optional_capabilities,
    }))
}

/// Formats `hc run --json` output into the `run_session` response shape.
///
/// Only reports `isTemplateRun: true` and `firstMessageSent: <bool>` when `templateName` was used
/// AND `hc` returned a boolean `first_message.sent`.
pub(crate) fn build_session_result(
    is_template: bool,
    profile: &str,
    name: &str,
    keep: bool,
    labels: &[(String, String)],
    response: &Map<String, Value>,
) -> Result<Value, Code> {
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
        .unwrap_or(name);
    let (is_template_run, first_message_sent) = if is_template {
        let sent = response
            .get("first_message")
            .and_then(Value::as_object)
            .and_then(|fm| fm.get("sent"))
            .and_then(Value::as_bool)
            .map_or(Value::Null, Value::Bool);
        (true, sent)
    } else {
        (false, Value::Null)
    };
    let mode = if is_template { "template" } else { "interactive" };
    let ready_wait_ms = if profile == "codex" { 10_000 } else { 2_000 };
    let mut labels_object = Map::new();
    for (key, value) in labels {
        labels_object.insert(key.clone(), Value::String(value.clone()));
    }
    Ok(json!({
        "address": address,
        "name": response_name,
        "profile": profile,
        "mode": mode,
        "state": state,
        "keep": keep,
        "readyWaitMs": ready_wait_ms,
        "isTemplateRun": is_template_run,
        "firstMessageSent": first_message_sent,
        "labels": Value::Object(labels_object),
    }))
}

/// Starts one interactive or template `hc` session (defaults `keep: true`).
/// Non-cell roles (`orche`, `pm`, `mgr`, `drt`) may pass `repoHandle` without `worktreeHandle`.
pub(crate) fn run_session(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let labels_value = object.get("labels").ok_or(Code::LabelInvalid)?;
    let labels = validated_labels(labels_value)?;
    let label_value = |key: &str| {
        labels
            .iter()
            .find(|(label_key, _)| label_key == key)
            .map(|(_, value)| value.as_str())
            .unwrap_or("")
    };
    let session_role = label_value("session_role");

    let worktree_handle = crate::optional_str(&object, "worktreeHandle")?;
    let repo_handle = crate::optional_str(&object, "repoHandle")?;
    let cwd = if let Some(wt_handle) = worktree_handle {
        let mount = worktree::lookup(wt_handle).ok_or(Code::WorktreeNotOwned)?;
        if label_value("factory_id") != mount.factory_id.as_str()
            || label_value("cell_id") != mount.cell_id.as_str()
        {
            return Err(Code::LabelInvalid);
        }
        match crate::stat_identity(&mount.anchor) {
            Some(identity) if identity == mount.identity => {}
            _ => return Err(Code::WorktreeNotOwned),
        }
        mount.anchor
    } else if let Some(r_handle) = repo_handle {
        if !matches!(session_role, "orche" | "pm" | "mgr" | "drt") {
            return Err(Code::InvalidInput);
        }
        let mount = repo::lookup(r_handle).ok_or(Code::RepoNotAttached)?;
        if !mount.path.is_dir() {
            return Err(Code::RepoInvalid);
        }
        mount.path
    } else {
        return Err(Code::InvalidInput);
    };

    let name = match crate::optional_str(&object, "name")? {
        Some(name) => {
            if !crate::is_worker_name(name) {
                return Err(Code::InvalidInput);
            }
            name.to_string()
        }
        None => {
            let dispatch_id = label_value("dispatch_id");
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
        None | Some(Value::Null) => true,
        Some(Value::Bool(value)) => *value,
        Some(_) => return Err(Code::InvalidInput),
    };

    let mindcore_env = validated_mindcore_env(object.get("mindcoreEnv"))?;
    let template_name = crate::optional_str(&object, "templateName")?;
    let profile_opt = crate::optional_str(&object, "workerProfile")?;

    let (is_template, profile_out, argv) = if let Some(tpl) = template_name {
        if !crate::is_single_segment(tpl) {
            return Err(Code::InvalidInput);
        }
        if !mindcore_env.is_empty() {
            return Err(Code::InvalidInput);
        }
        let task = crate::field_str(&object, "task")?;
        if task.is_empty()
            || task.len() > TASK_LIMIT
            || task.contains('\0')
            || task.trim().starts_with('-')
        {
            return Err(Code::InvalidInput);
        }
        let profile_out = profile_opt.unwrap_or(tpl).to_string();
        (true, profile_out, vec![tpl.to_string(), task.to_string()])
    } else {
        let profile = profile_opt.ok_or(Code::InvalidInput)?;
        let extra_args = match object.get("extraArgs") {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::Array(items)) => {
                let mut out = Vec::with_capacity(items.len());
                for item in items {
                    let s = item.as_str().ok_or(Code::InvalidInput)?;
                    out.push(s.to_string());
                }
                out
            }
            Some(_) => return Err(Code::InvalidInput),
        };
        let raw_argv = interactive_profile_argv(profile, &extra_args)?;
        let argv = wrap_env_argv(&mindcore_env, raw_argv);
        (false, profile.to_string(), argv)
    };

    let response = run_bg(&cwd, &name, &labels, keep, parent, &argv)?;
    build_session_result(is_template, &profile_out, &name, keep, &labels, &response)
}

/// Parses `hc send --json` into `{ sent: true, started?, status?, turn?, wait? }`.
pub(crate) fn format_send_result(map: &Map<String, Value>) -> Value {
    let mut out = Map::new();
    out.insert("sent".into(), Value::Bool(true));
    if let Some(Value::Bool(started)) = map.get("started") {
        out.insert("started".into(), Value::Bool(*started));
    }
    if let Some(Value::String(status)) = map.get("status") {
        out.insert("status".into(), Value::String(status.clone()));
    }
    if let Some(turn @ Value::Number(_)) = map.get("turn") {
        out.insert("turn".into(), turn.clone());
    }
    if let Some(wait) = map.get("wait") {
        if !wait.is_null() {
            out.insert("wait".into(), wait.clone());
        }
    }
    Value::Object(out)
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
    let map = hc_json(success, &stdout, &stderr)?;
    Ok(format_send_result(&map))
}

/// Gets detailed state for one worker after re-checking its live `factory_id` label.
pub(crate) fn get_worker(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let address = crate::field_str(&object, "address")?;
    let expected_factory = crate::field_str(&object, "expectedFactoryId")?;
    if !crate::is_address(address) || !crate::is_safe_value(expected_factory) {
        return Err(Code::InvalidInput);
    }
    let detail = get(address)?;
    let labels = labels_of(&detail);
    require_labels(&labels, &[("factory_id", expected_factory)])?;
    let argv: Vec<String> = detail
        .get("argv")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let shell_fallback = is_shell_fallback_argv(&argv);
    let state = detail
        .get("state")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let status = detail
        .get("status")
        .and_then(Value::as_str)
        .map(str::to_string);
    let name = detail
        .get("name")
        .and_then(Value::as_str)
        .map(str::to_string);
    let turn = detail.get("turn").and_then(Value::as_i64).unwrap_or(0);
    Ok(json!({
        "address": address,
        "name": name,
        "state": state,
        "status": status,
        "turn": turn,
        "argv": argv,
        "shellFallback": shell_fallback,
        "labels": Value::Object(labels),
    }))
}

/// Removes a finished worker after re-checking its factory, cell and dispatch labels.
pub(crate) fn rm_worker(request_json: &str) -> Outcome {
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
    let (success, stdout, stderr) = run_hc(&["rm", address, "--json"], HC_LIMIT)?;
    hc_json(success, &stdout, &stderr)?;
    Ok(json!({ "removed": true }))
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

/// Fields of one `hc ls --all --json` terminal retained for read-only observation.
const TERMINAL_FIELDS: [&str; 11] = [
    "address",
    "agent",
    "cwd",
    "exit_code",
    "name",
    "parent",
    "reason",
    "state",
    "status",
    "turn",
    "where",
];

/// Lists every `hc` terminal across machines without label filtering: `{ machines, terminals }`.
pub(crate) fn list_all_hc_terminals() -> Outcome {
    let (success, stdout, stderr) = run_hc(&["ls", "--all", "--json"], HC_LIMIT)?;
    let map = hc_json(success, &stdout, &stderr)?;
    let machines = match map.get("machines") {
        Some(Value::Array(items)) => items.clone(),
        _ => return Err(Code::HcUnavailable),
    };
    let raw_terminals = match map.get("terminals") {
        Some(Value::Array(items)) => items,
        _ => return Err(Code::HcUnavailable),
    };
    let mut terminals = Vec::with_capacity(raw_terminals.len());
    for terminal in raw_terminals {
        let Some(object) = terminal.as_object() else {
            continue;
        };
        if !object.get("address").is_some_and(Value::is_string) {
            continue;
        }
        let mut entry = Map::new();
        for key in TERMINAL_FIELDS {
            if let Some(value) = object.get(key) {
                entry.insert(key.to_string(), value.clone());
            }
        }
        terminals.push(Value::Object(entry));
    }
    Ok(json!({ "machines": machines, "terminals": terminals }))
}

/// Reads one terminal's detail by address; every listed field is present, missing as `null`,
/// and `labels` preserves the full `hc get` labels object (`{}` when absent).
pub(crate) fn get_hc_terminal_detail(address: &str) -> Outcome {
    if !crate::is_address(address) {
        return Err(Code::InvalidInput);
    }
    let detail = get(address)?;
    let field = |key: &str| detail.get(key).cloned().unwrap_or(Value::Null);
    let labels = match detail.get("labels") {
        Some(Value::Object(labels)) => Value::Object(labels.clone()),
        _ => json!({}),
    };
    Ok(json!({
        "address": address,
        "created_ms": field("created_ms"),
        "finished_ms": field("finished_ms"),
        "status_ms": field("status_ms"),
        "foreground": field("foreground"),
        "labels": labels,
        "keep": field("keep"),
        "title": field("title"),
    }))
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

/// Reads a bounded tail of one terminal with no factory label requirement.
/// `lines` defaults to 120, clamps to 200 and rejects values below 1.
pub(crate) fn read_hc_terminal_tail(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let address = crate::field_str(&object, "address")?;
    if !crate::is_address(address) {
        return Err(Code::InvalidInput);
    }
    let lines = match object.get("lines") {
        None | Some(Value::Null) => 120,
        Some(value) => match value.as_i64() {
            Some(lines) if lines >= 1 => lines.min(200),
            _ => return Err(Code::InvalidInput),
        },
    };
    let line_arg = lines.to_string();
    let (success, stdout, stderr) = run_hc(
        &["read", address, "--lines", &line_arg, "--json"],
        LIMIT_READ_TAIL,
    )?;
    let map = hc_json(success, &stdout, &stderr)?;
    let text = map
        .get("text")
        .and_then(Value::as_str)
        .ok_or(Code::HcUnavailable)?;
    Ok(json!({ "address": address, "text": text }))
}

/// Validates and sets only `mstar.alias`/`mstar.duty` labels on one terminal.
fn validated_terminal_labels(input: Option<&Value>) -> Result<Vec<(String, String)>, Code> {
    let object = input
        .and_then(Value::as_object)
        .ok_or(Code::LabelInvalid)?;
    if object.is_empty() {
        return Err(Code::LabelInvalid);
    }
    let mut pairs = Vec::with_capacity(object.len());
    for (key, value) in object {
        let max_len = match key.as_str() {
            "mstar.alias" => 64,
            "mstar.duty" => 200,
            _ => return Err(Code::LabelInvalid),
        };
        let Some(value) = value.as_str() else {
            return Err(Code::LabelInvalid);
        };
        if value.is_empty()
            || value.chars().any(char::is_control)
            || value.chars().count() > max_len
        {
            return Err(Code::LabelInvalid);
        }
        pairs.push((key.clone(), value.to_string()));
    }
    pairs.sort();
    Ok(pairs)
}

/// Sets only `mstar.alias`/`mstar.duty` labels on one terminal: `hc label <addr> k=v... --json`.
pub(crate) fn set_hc_terminal_labels(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let address = crate::field_str(&object, "address")?;
    if !crate::is_address(address) {
        return Err(Code::InvalidInput);
    }
    let pairs = validated_terminal_labels(object.get("labels"))?;
    let assignments: Vec<String> = pairs
        .iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect();
    let mut args: Vec<&str> = vec!["label", address];
    for assignment in &assignments {
        args.push(assignment);
    }
    args.push("--json");
    let (success, stdout, stderr) = run_hc(&args, HC_LIMIT)?;
    hc_json(success, &stdout, &stderr)?;
    let labels: Map<String, Value> = pairs
        .into_iter()
        .map(|(key, value)| (key, Value::String(value)))
        .collect();
    Ok(json!({ "address": address, "labels": Value::Object(labels) }))
}

/// Sends text to an adopted external terminal after checking its live identity: `state == "live"`
/// plus exact matches for `expectedAlias` (when the hc label is synced) and/or `expectedCwd`.
pub(crate) fn send_to_adopted_terminal(request_json: &str) -> Outcome {
    let object = crate::parse_object(request_json)?;
    let address = crate::field_str(&object, "address")?;
    let text = crate::field_str(&object, "text")?;
    let only_if = crate::optional_str(&object, "onlyIfStatus")?;
    let expected_alias = crate::optional_str(&object, "expectedAlias")?.filter(|value| !value.is_empty());
    let expected_cwd = crate::optional_str(&object, "expectedCwd")?.filter(|value| !value.is_empty());
    if !crate::is_address(address) {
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
    if let Some(alias) = expected_alias {
        if alias.chars().any(char::is_control) || alias.chars().count() > 64 {
            return Err(Code::InvalidInput);
        }
    }
    if let Some(cwd) = expected_cwd {
        if cwd.chars().any(char::is_control) || cwd.chars().count() > 4096 {
            return Err(Code::InvalidInput);
        }
    }
    if expected_alias.is_none() && expected_cwd.is_none() {
        return Err(Code::InvalidInput);
    }
    let terminal = get(address)?;
    if terminal.get("state").and_then(Value::as_str) != Some("live") {
        return Err(Code::WorkerNotFound);
    }
    if let Some(expected_alias) = expected_alias {
        let actual = terminal
            .get("labels")
            .and_then(Value::as_object)
            .and_then(|labels| labels.get("mstar.alias"))
            .and_then(Value::as_str);
        if actual != Some(expected_alias) {
            return Err(Code::LabelMismatch);
        }
    }
    if let Some(expected_cwd) = expected_cwd {
        if terminal.get("cwd").and_then(Value::as_str) != Some(expected_cwd) {
            return Err(Code::LabelMismatch);
        }
    }
    let mut args: Vec<&str> = vec!["send", address, "--json"];
    if let Some(status) = only_if {
        args.push("--if");
        args.push(status);
    }
    args.push("--");
    args.push(text);
    let (success, stdout, stderr) = run_hc(&args, crate::LIMIT_SEND)?;
    let map = hc_json(success, &stdout, &stderr)?;
    Ok(format_send_result(&map))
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
