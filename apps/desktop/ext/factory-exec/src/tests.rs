//! Unit, TempGit and Scratch-HC tests for `factory-exec`.
//!
//! Scratch-HC tests share one static mutex and a scratch core under a short `/tmp` path; they
//! skip with an explicit message only when `hc` is not installed, and always stop the core and
//! remove the directory on drop.

use std::collections::HashSet;
use std::future::Future;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Poll, Waker};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::*;

static NEXT: AtomicU64 = AtomicU64::new(0);
static SCRATCH: Mutex<()> = Mutex::new(());

fn block_on<F: Future>(future: F) -> F::Output {
    let mut context = Context::from_waker(Waker::noop());
    let mut future = std::pin::pin!(future);
    loop {
        match future.as_mut().poll(&mut context) {
            Poll::Ready(value) => return value,
            Poll::Pending => std::thread::sleep(Duration::from_millis(1)),
        }
    }
}

fn value_of(result: Outcome) -> Value {
    match result {
        Ok(value) => value,
        Err(code) => panic!("expected ok, got {}", code.as_str()),
    }
}

fn code_of(result: Outcome) -> &'static str {
    match result {
        Ok(value) => panic!("expected an error, got {value}"),
        Err(code) => code.as_str(),
    }
}

fn parse(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_else(|error| panic!("not JSON ({error}): {text}"))
}

fn err_code(text: &str) -> String {
    let value = parse(text);
    assert_eq!(value["ok"], false, "expected failure envelope, got {value}");
    assert_eq!(value.as_object().unwrap().len(), 2, "failure carries only ok/code: {value}");
    value["code"].as_str().unwrap().to_string()
}

fn valid_labels() -> Value {
    json!({
        "factory_id": "f1",
        "order_id": "o1",
        "cell_id": "c1",
        "dispatch_id": "o1/c1/1",
        "session_role": "worker",
        "attempt_no": "1",
    })
}

fn scratch_lock() -> std::sync::MutexGuard<'static, ()> {
    SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn assert_ordered(entries: &[PathBuf], ordered: &[PathBuf]) {
    let position = |needle: &PathBuf| {
        entries
            .iter()
            .position(|entry| entry == needle)
            .unwrap_or_else(|| panic!("missing {}", needle.display()))
    };
    for pair in ordered.windows(2) {
        assert!(
            position(&pair[0]) < position(&pair[1]),
            "{} should precede {}",
            pair[0].display(),
            pair[1].display()
        );
    }
}

fn run_kind(kind: u8, cmd: Command, timeout: Duration) -> Result<(), RunFailure> {
    match kind {
        0 => run_capture_with_timeout(cmd, 1024, timeout).map(|_| ()),
        1 => run_capture_with_err_timeout(cmd, 1024, timeout).map(|_| ()),
        _ => run_status_with_timeout(cmd, timeout).map(|_| ()),
    }
}

fn pid_of(path: &Path) -> u32 {
    std::fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("missing pid file {}: {error}", path.display()))
        .trim()
        .parse()
        .unwrap()
}

fn helper_info(path: &Path) -> (u32, u32) {
    let text = std::fs::read_to_string(path)
        .unwrap_or_else(|error| panic!("missing helper info {}: {error}", path.display()));
    let mut parts = text.split_whitespace();
    let pid = parts.next().unwrap().parse().unwrap();
    let pgid = parts.next().unwrap().parse().unwrap();
    (pid, pgid)
}

fn wait_dead(label: &str, pid: u32) {
    let gone = wait_for(Duration::from_secs(2), || !process_alive(pid));
    if !gone {
        let _ = Command::new("/bin/kill").args(["-KILL", &pid.to_string()]).status();
    }
    assert!(gone, "{label} left helper {pid} alive");
}

fn with_overrides<T>(bin: &Path, f: impl FnOnce() -> T) -> T {
    let _timeout = TimeoutOverride::set(Duration::from_millis(1500));
    let _path = InheritedPathOverride::set(bin.as_os_str().to_os_string());
    f()
}

// --- Unit tests ---------------------------------------------------------------------

#[test]
fn single_segment_regex_accepts_and_rejects() {
    for good in ["f1", "a.b_c-1", "A", "0", &format!("a{}", "b".repeat(63))] {
        assert!(is_single_segment(good), "expected accept: {good:?}");
    }
    let overlong = "a".repeat(65);
    for bad in [
        "",
        "..",
        ".",
        "a/b",
        "/a",
        "a\\b",
        "a\0b",
        "-lead",
        ".lead",
        "_lead",
        "a b",
        "a..b",
        "x.lock",
        "a.lock",
        "é",
        overlong.as_str(),
    ] {
        assert!(!is_single_segment(bad), "expected reject: {bad:?}");
    }
}

#[test]
fn base_ref_worker_name_and_address_validation() {
    for good in ["HEAD", "main", "refs/heads/factory/f1/c1", "v1.2.3", "a/b-c_d"] {
        assert!(is_base_ref(good), "expected accept: {good:?}");
    }
    let overlong = "a".repeat(129);
    for bad in [
        "",
        "-x",
        "--all",
        "a..b",
        "a b",
        "a~1",
        "a^",
        "a:b",
        "a@{1}",
        overlong.as_str(),
    ] {
        assert!(!is_base_ref(bad), "expected reject: {bad:?}");
    }
    for good in ["abc", "a-b_c", "0", &"m".repeat(32)] {
        assert!(is_worker_name(good), "expected accept: {good:?}");
    }
    let overlong_name = "m".repeat(33);
    for bad in ["", "Upper", "a b", "a/b", "a.b", "é", overlong_name.as_str()] {
        assert!(!is_worker_name(bad), "expected reject: {bad:?}");
    }
    for good in ["t1b", "p1", "machine/t7", "a:b"] {
        assert!(is_address(good), "expected accept: {good:?}");
    }
    let overlong_address = "a".repeat(129);
    for bad in ["", "-t1", "t 1", "t\n1", overlong_address.as_str()] {
        assert!(!is_address(bad), "expected reject: {bad:?}");
    }
}

#[test]
fn label_validation_enforces_closed_set_and_consistency() {
    let labels = hc::validated_labels(&valid_labels()).unwrap();
    assert_eq!(
        labels,
        vec![
            ("factory_id".to_string(), "f1".to_string()),
            ("order_id".to_string(), "o1".to_string()),
            ("cell_id".to_string(), "c1".to_string()),
            ("dispatch_id".to_string(), "o1/c1/1".to_string()),
            ("session_role".to_string(), "worker".to_string()),
            ("attempt_no".to_string(), "1".to_string()),
            ("owner_app".to_string(), "mstar-factory".to_string()),
        ]
    );
    let invalid = |label: &str, value: Value| {
        let mut labels = valid_labels();
        labels[label] = value;
        assert_eq!(
            hc::validated_labels(&labels).unwrap_err(),
            Code::LabelInvalid,
            "label {label}"
        );
    };

    let mut with_owner = valid_labels();
    with_owner["owner_app"] = json!("mstar-factory");
    assert!(hc::validated_labels(&with_owner).is_ok());
    invalid("owner_app", json!("someone-else"));
    invalid("herdr.space", json!("x"));
    invalid("dispatch_id", json!("o1/c1/2"));
    invalid("attempt_no", json!("x"));
    invalid("attempt_no", json!("-1"));
    invalid("attempt_no", json!(1));
    invalid("session_role", json!("admin"));

    let mut extra = valid_labels();
    extra["extra"] = json!("x");
    assert_eq!(hc::validated_labels(&extra).unwrap_err(), Code::LabelInvalid);
    let mut missing = valid_labels();
    missing.as_object_mut().unwrap().remove("cell_id");
    assert_eq!(hc::validated_labels(&missing).unwrap_err(), Code::LabelInvalid);

    for role in ["orche", "pm", "mgr", "drt", "worker", "gate", "inspector"] {
        let mut role_labels = valid_labels();
        role_labels["session_role"] = json!(role);
        assert!(hc::validated_labels(&role_labels).is_ok(), "role {role}");
    }
    for bad_value in ["f1\n", "f1\r", "f1\0", ""] {
        invalid("factory_id", json!(bad_value));
    }
    assert_eq!(hc::validated_labels(&json!("not-an-object")).unwrap_err(), Code::LabelInvalid);

    // Canonical four-segment dispatch ids and the legacy three-segment form both stay valid.
    let mut canonical = valid_labels();
    canonical["dispatch_id"] = json!("f1/o1/c1/1");
    let labels = hc::validated_labels(&canonical).unwrap();
    assert_eq!(labels[3], ("dispatch_id".to_string(), "f1/o1/c1/1".to_string()));
    assert_eq!(labels[6], ("owner_app".to_string(), "mstar-factory".to_string()));
    for bad in [
        "f2/o1/c1/1",
        "f1/o2/c1/1",
        "f1/o1/c2/1",
        "f1/o1/c1/2",
        "f1/o1/c1",
        "o1/c1/1/extra",
        "f1/o1/c1/1/1",
    ] {
        invalid("dispatch_id", json!(bad));
    }
}

#[test]
fn run_args_is_a_multi_argument_argv_array() {
    let labels = hc::validated_labels(&valid_labels()).unwrap();
    let argv = hc::interactive_profile_argv("omp", &["say hi".to_string()]).unwrap();
    let args = hc::run_args("/anchor/wt", "mf-0123456789abcdef", &labels, false, None, &argv);
    let expected: Vec<String> = vec![
        "run",
        "--bg",
        "--json",
        "--name",
        "mf-0123456789abcdef",
        "--cwd",
        "/anchor/wt",
        "--no-parent",
        "--no-notify",
        "--label",
        "factory_id=f1",
        "--label",
        "order_id=o1",
        "--label",
        "cell_id=c1",
        "--label",
        "dispatch_id=o1/c1/1",
        "--label",
        "session_role=worker",
        "--label",
        "attempt_no=1",
        "--label",
        "owner_app=mstar-factory",
        "--",
        "omp",
        "say hi",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();
    assert_eq!(args, expected);

    let extra = hc::run_args("/anchor/wt", "n1", &labels, true, Some("t2"), &argv);
    let keep_at = extra.iter().position(|arg| arg == "--keep").unwrap();
    let parent_at = extra.iter().position(|arg| arg == "--parent").unwrap();
    let label_at = extra.iter().position(|arg| arg == "--label").unwrap();
    let dash_at = extra.iter().position(|arg| arg == "--").unwrap();
    assert!(keep_at < parent_at && parent_at < label_at && label_at < dash_at);
    assert_eq!(extra[parent_at + 1], "t2");
}

#[test]
fn run_session_template_rejects_dash_and_oversized_task() {
    let repo = TempRepo::new(true);
    let repo_handle = value_of(repo::attach(repo.repo.to_str().unwrap()))["repoHandle"]
        .as_str()
        .unwrap()
        .to_string();
    let mut labels = valid_labels();
    labels["session_role"] = json!("orche");
    let request = |task: String| {
        json!({
            "repoHandle": repo_handle,
            "templateName": "reviewer",
            "task": task,
            "labels": labels.clone(),
        })
        .to_string()
    };
    let oversized = "a".repeat(64 * 1024 + 1);
    for bad in [
        "- Add a badge".to_string(),
        "  - Add a badge".to_string(),
        "\t-dash".to_string(),
        oversized,
    ] {
        assert_eq!(
            code_of(hc::run_session(&request(bad.clone()))),
            "INVALID_INPUT",
            "task {:?}",
            &bad[..bad.len().min(32)]
        );
    }
}

#[test]
fn semver_floor_and_version_parsing() {
    assert_eq!(hc::parse_version("hc 0.1.23\n").as_deref(), Some("0.1.23"));
    assert_eq!(hc::parse_version("hc v0.1.22").as_deref(), Some("0.1.22"));
    assert_eq!(hc::parse_version("herdr 0.1.23-rc.1").as_deref(), Some("0.1.23"));
    assert_eq!(hc::parse_version("no version here"), None);
    assert!(!hc::version_supported("0.1.21"));
    assert!(hc::version_supported("0.1.22"));
    assert!(hc::version_supported("0.1.23"));
    assert!(hc::version_supported("0.2.0"));
    assert!(hc::version_supported("1.0.0"));
    assert!(!hc::version_supported("0.0.99"));
    assert!(!hc::version_supported(""));
    assert!(!hc::version_supported("x.y.z"));
}

#[test]
fn error_codes_are_closed_and_redacted() {
    assert_eq!(Code::ALL.len(), 20);
    let names: HashSet<&str> = Code::ALL.iter().map(|code| code.as_str()).collect();
    assert_eq!(names.len(), 20);
    assert!(names.contains("TIMEOUT"));
    assert!(names.contains("HERDR_NOT_INSTALLED"));
    assert!(names.contains("HERDR_UNAVAILABLE"));

    let failure = parse(&error::fail(Code::InvalidInput));
    assert_eq!(failure, json!({"ok": false, "code": "INVALID_INPUT"}));
    assert_eq!(failure.as_object().unwrap().len(), 2);

    let success = parse(&error::ok(json!({"a": 1})));
    assert_eq!(success, json!({"ok": true, "value": {"a": 1}}));

    let missing = std::env::temp_dir().join("mstar-fe-no-such-repo-path");
    let text = error::render(repo::attach(missing.to_str().unwrap()));
    assert_eq!(err_code(&text), "REPO_INVALID");
    assert!(!text.contains("mstar-fe-no-such-repo-path"));
    assert!(!text.contains("stderr"));
    assert!(!text.contains("message"));
}

#[test]
fn companion_binary_resolution_checks_executable_sibling_and_explicit_paths() {
    let dir = std::env::temp_dir().join(format!("mstar-fe-companion-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("mkdir");
    assert!(companion_binary_in(&dir).is_none());
    let sibling = dir.join("mstar-factory-mind");
    std::fs::write(&sibling, "#!/bin/sh\n").expect("write");
    assert!(companion_binary_in(&dir).is_none(), "non-executable sibling is rejected");
    std::fs::set_permissions(&sibling, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    assert_eq!(companion_binary_in(&dir), Some(sibling.clone()));

    let requested = resolve_mcp_binary(&json!({ "path": sibling.to_string_lossy() }).to_string()).expect("request");
    assert_eq!(requested["path"], json!(sibling.to_string_lossy()));
    let missing = resolve_mcp_binary(&json!({ "path": dir.join("missing").to_string_lossy() }).to_string()).expect("missing");
    assert_eq!(missing["path"], Value::Null);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn handle_derivation_is_deterministic_fnv1a64() {
    assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
    assert_eq!(fnv1a64(b"a"), 0xaf63_dc4c_8601_ec8c);
    let first = handle("repo", Path::new("/a/b"));
    assert_eq!(first, handle("repo", Path::new("/a/b")));
    assert_ne!(first, handle("repo", Path::new("/a/c")));
    assert!(first.starts_with("repo_"));
    assert_eq!(first.len(), 21);
    assert!(first[5..].bytes().all(|byte| byte.is_ascii_hexdigit()));
    let worktree_handle = handle("wt", Path::new("/a/b"));
    assert!(worktree_handle.starts_with("wt_"));
    assert_eq!(first[5..], worktree_handle[3..]);
    assert_ne!(first, worktree_handle);
}

#[test]
fn output_bounds_and_line_clamping() {
    let mut small = Command::new("echo");
    small.arg("hello");
    assert_eq!(run_bounded(small, 2).unwrap_err(), RunFailure::Truncated);
    let mut roomy = Command::new("echo");
    roomy.arg("hello");
    assert_eq!(run_bounded(roomy, 64).unwrap(), b"hello\n");

    for (input, expected) in [
        (None, Ok(0)),
        (Some(json!(null)), Ok(0)),
        (Some(json!(-5)), Ok(0)),
        (Some(json!(0)), Ok(0)),
        (Some(json!(42)), Ok(42)),
        (Some(json!(500)), Ok(500)),
        (Some(json!(501)), Ok(500)),
        (Some(json!(999_999)), Ok(500)),
        (Some(json!("x")), Err(Code::InvalidInput)),
        (Some(json!(1.5)), Err(Code::InvalidInput)),
    ] {
        assert_eq!(hc::clamp_lines(input.as_ref()), expected);
    }
    assert_eq!(
        code_of(hc::read(
            &json!({"address": "t1", "expectedFactoryId": "f1", "lines": "x"}).to_string()
        )),
        "INVALID_INPUT"
    );

    let send = |text: Value, only_if: Option<&str>| {
        let mut request = json!({
            "address": "t1",
            "expectedFactoryId": "f1",
            "expectedDispatchId": "o1/c1/1",
            "text": text,
        });
        if let Some(status) = only_if {
            request["onlyIfStatus"] = json!(status);
        }
        code_of(hc::send(&request.to_string()))
    };
    assert_eq!(send(json!("a".repeat(LIMIT_SEND + 1)), None), "OUTPUT_TRUNCATED");
    assert_eq!(send(json!(""), None), "INVALID_INPUT");
    assert_eq!(send(json!("hi"), Some("busy")), "INVALID_INPUT");
}

#[test]
fn run_capture_truncates_promptly_when_output_exceeds_bound() {
    let yes = if Path::new("/usr/bin/yes").exists() {
        "/usr/bin/yes"
    } else {
        "yes"
    };
    let limit = 1024;
    let check = |label: &str, result: Result<(), RunFailure>, started: Instant| {
        assert_eq!(result.unwrap_err(), RunFailure::Truncated, "{label}");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "{label} truncation took {:?}",
            started.elapsed()
        );
    };
    let started = Instant::now();
    let result = run_capture(Command::new(yes), limit).map(|_| ());
    check("stdout", result, started);

    let started = Instant::now();
    let result = run_capture_with_err(Command::new(yes), limit).map(|_| ());
    check("concurrent", result, started);

    let mut stderr_cmd = Command::new("/bin/sh");
    stderr_cmd.args(["-c", &format!("exec {yes} 1>&2")]);
    let started = Instant::now();
    let result = run_capture_with_err(stderr_cmd, limit).map(|_| ());
    check("stderr", result, started);
}

fn write_script(dir: &Path, name: &str, body: &str) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    let path = dir.join(name);
    std::fs::write(&path, body).unwrap();
    let mut permissions = std::fs::metadata(&path).unwrap().permissions();
    permissions.set_mode(0o755);
    std::fs::set_permissions(&path, permissions).unwrap();
    path
}

/// Writes a fake `git -C <repo> <subcommand> ...` script; `repo` is `$2`, the subcommand `$3`,
/// and its first argument `$4`. The original arguments stay intact for delegation.
fn write_fake_git(dir: &Path, body: &str) {
    write_script(dir, "git", &format!("#!/bin/sh\nrepo=\"$2\"\n{body}\n"));
}

fn real_git_path() -> String {
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|dir| dir.join("git"))
        .find(|candidate| candidate.is_file())
        .expect("git must be on PATH")
        .to_string_lossy()
        .into_owned()
}

#[test]
fn path_enrichment_resolves_standard_dirs_in_order_and_dedups() {
    let dir = TempDir::new("path-enrichment");
    let home = dir.path.join("home");
    for rel in [
        ".local/bin",
        ".bun/bin",
        ".volta/bin",
        ".asdf/shims",
        ".local/share/mise/shims",
        ".local/share/fnm/aliases/default/bin",
        ".nvm/versions/node/v20.11.0/bin",
        ".nvm/versions/node/v18.20.0/bin",
    ] {
        std::fs::create_dir_all(home.join(rel)).unwrap();
    }
    let current = OsStr::new("/usr/bin:/usr/bin:/nonexistent-mstar-dir");
    let path = build_enriched_path(Some(current), Some(&home), None);
    let entries: Vec<PathBuf> = std::env::split_paths(&path).collect();
    let unique: HashSet<&PathBuf> = entries.iter().collect();
    assert_eq!(unique.len(), entries.len(), "duplicate PATH entries: {entries:?}");
    assert!(!entries.contains(&PathBuf::from("/nonexistent-mstar-dir")));
    assert!(!entries.contains(&home.join(".cargo/bin")));
    let ordered = [
        PathBuf::from("/usr/bin"),
        home.join(".local/bin"),
        home.join(".bun/bin"),
        home.join(".volta/bin"),
        home.join(".local/share/mise/shims"),
        home.join(".asdf/shims"),
        home.join(".local/share/fnm/aliases/default/bin"),
        home.join(".nvm/versions/node/v18.20.0/bin"),
        home.join(".nvm/versions/node/v20.11.0/bin"),
    ];
    assert_ordered(&entries, &ordered);

    let custom = dir.path.join("custom-nvm");
    std::fs::create_dir_all(custom.join("versions/node/v22.0.0/bin")).unwrap();
    let overridden = build_enriched_path(Some(OsStr::new("/usr/bin")), Some(&home), Some(&custom));
    let overridden_entries: Vec<PathBuf> = std::env::split_paths(&overridden).collect();
    assert!(overridden_entries.contains(&custom.join("versions/node/v22.0.0/bin")));
    assert!(!overridden_entries.contains(&home.join(".nvm/versions/node/v20.11.0/bin")));
}

#[test]
fn path_enrichment_places_node_shims_before_homebrew_and_usr_local() {
    let dir = TempDir::new("path-enrichment-node-shims");
    let home = dir.path.join("home");
    for rel in [
        ".local/bin",
        ".bun/bin",
        ".volta/bin",
        ".local/share/mise/shims",
        ".asdf/shims",
        ".local/share/fnm/aliases/default/bin",
        ".local/share/fnm/node-versions/v22.1.0/installation/bin",
        ".nvm/versions/node/v20.11.0/bin",
        ".cargo/bin",
    ] {
        std::fs::create_dir_all(home.join(rel)).unwrap();
    }
    let current = OsStr::new("/usr/bin:/bin");
    let path = build_enriched_path(Some(current), Some(&home), None);
    let entries: Vec<PathBuf> = std::env::split_paths(&path).collect();
    let user_order = [
        home.join(".local/bin"),
        home.join(".bun/bin"),
        home.join(".volta/bin"),
        home.join(".local/share/mise/shims"),
        home.join(".asdf/shims"),
        home.join(".local/share/fnm/aliases/default/bin"),
        home.join(".local/share/fnm/node-versions/v22.1.0/installation/bin"),
        home.join(".nvm/versions/node/v20.11.0/bin"),
        home.join(".cargo/bin"),
    ];
    assert_ordered(&entries, &user_order);
    let mut checked_system_dirs = 0;
    for system in ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin"] {
        if !Path::new(system).is_dir() {
            continue;
        }
        checked_system_dirs += 1;
        let mut with_system = user_order.to_vec();
        with_system.push(PathBuf::from(system));
        assert_ordered(&entries, &with_system);
    }
    assert!(
        checked_system_dirs > 0,
        "expected at least one standard system install directory on this host"
    );
}

#[test]
fn path_enrichment_clean_path_discovers_installed_tools() {
    let dir = TempDir::new("path-enrichment-tools");
    let home = dir.path.join("home");
    let fixtures = [
        (".local/bin", "hc"),
        (".bun/bin", "mstar"),
        (".local/share/mise/shims", "herdr-app"),
    ];
    for (rel, tool) in fixtures {
        write_script(&home.join(rel), tool, "#!/bin/sh\nexit 0\n");
    }
    let clean = OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin");
    let path = build_enriched_path(Some(clean), Some(&home), None);
    let entries: Vec<PathBuf> = std::env::split_paths(&path).collect();
    for (rel, tool) in fixtures {
        let fixture_dir = home.join(rel);
        assert!(
            entries.contains(&fixture_dir),
            "{tool} fixture dir {} missing from enriched PATH",
            fixture_dir.display()
        );
        let found = entries
            .iter()
            .map(|dir| dir.join(tool))
            .find(|candidate| candidate.is_file());
        assert_eq!(found, Some(fixture_dir.join(tool)), "{tool} not discoverable via {}", path.to_string_lossy());
    }
}

#[test]
fn path_enrichment_command_builders_select_temporary_executables() {
    let _lock = scratch_lock();
    let dir = TempDir::new("path-select");
    let bin = dir.path.join("bin");
    for (name, marker) in [
        ("git", "fake-git"),
        ("hc", "fake-hc"),
        ("mstar", "fake-mstar"),
        ("mstar-harness", "fake-mstar"),
    ] {
        write_script(&bin, name, &format!("#!/bin/sh\necho {marker}\n"));
    }
    let _path = InheritedPathOverride::set(bin.as_os_str().to_os_string());
    let check = |label: &str, cmd: Command| {
        let (success, bytes) = run_capture_with_timeout(cmd, 1024, Duration::from_secs(5))
            .unwrap_or_else(|failure| panic!("{label} command failed: {failure:?}"));
        assert!(success, "{label} command exited non-zero");
        assert_eq!(
            String::from_utf8_lossy(&bytes).trim(),
            format!("fake-{label}")
        );
    };
    check("git", git_command(Path::new("."), &["--version"]));
    check("hc", hc::command(&["--version"]));
    check("mstar", mstar_cli::command(&["--version"]));
}

#[test]
fn run_capture_timeout_kills_and_reaps_hung_children() {
    let dir = TempDir::new("timeout");
    let script = write_script(
        &dir.path,
        "hang.sh",
        "#!/bin/sh\necho $$ > \"$1\"\nexec /bin/sleep 30\n",
    );
    // Generous enough for host scheduling jitter, still far below the 30s sleep.
    let timeout = Duration::from_millis(5000);
    for (label, kind) in [("capture", 0), ("capture_with_err", 1), ("status", 2)] {
        let pid_file = dir.path.join(format!("{label}.pid"));
        let mut cmd = Command::new(&script);
        cmd.arg(&pid_file);
        let started = Instant::now();
        assert_eq!(
            run_kind(kind, cmd, timeout).unwrap_err(),
            RunFailure::Timeout,
            "{label}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "{label} timeout took {:?}",
            started.elapsed()
        );
        let pid = pid_of(&pid_file);
        assert!(!process_alive(pid), "{label} left child {pid} alive");
    }
}

#[test]
fn run_capture_timeout_kills_wrapper_descendants_holding_pipes() {
    let dir = TempDir::new("timeout-wrapper");
    let hanging = write_script(
        &dir.path,
        "wrap-hang.sh",
        "#!/bin/sh\necho $$ > \"$1\"\n/bin/sleep 30 &\necho $! > \"$2\"\nwait\n",
    );
    let exiting = write_script(
        &dir.path,
        "wrap-exit.sh",
        "#!/bin/sh\n/bin/sleep 30 &\necho $! > \"$1\"\nexit 0\n",
    );
    // Generous enough for host scheduling jitter, still far below the 30s sleep.
    let timeout = Duration::from_millis(5000);

    for (label, kind) in [("capture", 0), ("capture_with_err", 1), ("status", 2)] {
        let wrapper_pid = dir.path.join(format!("{label}.wrapper.pid"));
        let helper_pid = dir.path.join(format!("{label}.helper.pid"));
        let mut cmd = Command::new(&hanging);
        cmd.arg(&wrapper_pid).arg(&helper_pid);
        let started = Instant::now();
        assert_eq!(
            run_kind(kind, cmd, timeout).unwrap_err(),
            RunFailure::Timeout,
            "{label}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "{label} timeout took {:?}",
            started.elapsed()
        );
        let wrapper = pid_of(&wrapper_pid);
        let helper = pid_of(&helper_pid);
        assert!(!process_alive(wrapper), "{label} left wrapper {wrapper} alive");
        wait_dead(&format!("{label} wrapper"), helper);
    }

    // A wrapper that exits while its helper still holds stdout/stderr must time out at the
    // deadline instead of blocking in reader joins.
    for (label, kind) in [("capture", 0), ("capture_with_err", 1)] {
        let helper_pid = dir.path.join(format!("{label}-exit.helper.pid"));
        let mut cmd = Command::new(&exiting);
        cmd.arg(&helper_pid);
        let started = Instant::now();
        assert_eq!(
            run_kind(kind, cmd, timeout).unwrap_err(),
            RunFailure::Timeout,
            "{label} exit"
        );
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "{label} exit timeout took {:?}",
            started.elapsed()
        );
        let helper = pid_of(&helper_pid);
        wait_dead(&format!("{label} exit"), helper);
    }
}

#[test]
fn run_capture_timeout_kills_detached_setsid_descendants() {
    let dir = TempDir::new("timeout-detached");
    let hanging = write_script(
        &dir.path,
        "detach-hang.sh",
        r#"#!/bin/sh
echo $$ > "$1"
/usr/bin/perl -MPOSIX=setsid -e 'setsid(); open my $out, ">", $ARGV[0] . ".tmp" or exit 1; print $out "$$ ", getpgrp(); close $out; rename($ARGV[0] . ".tmp", $ARGV[0]) or exit 1; exec "/bin/sleep", "30"' "$2" &
i=0
while [ ! -s "$2" ] && [ "$i" -lt 30 ]; do
sleep 0.1
i=$((i + 1))
done
wait
"#,
    );
    // Generous enough for host scheduling jitter, still far below the 30s sleep.
    let timeout = Duration::from_millis(5000);

    for (label, kind) in [("capture", 0), ("capture_with_err", 1), ("status", 2)] {
        let wrapper_pid_file = dir.path.join(format!("{label}.wrapper.pid"));
        let helper_info_file = dir.path.join(format!("{label}.helper.info"));
        let mut cmd = Command::new(&hanging);
        cmd.arg(&wrapper_pid_file).arg(&helper_info_file);
        let started = Instant::now();
        assert_eq!(
            run_kind(kind, cmd, timeout).unwrap_err(),
            RunFailure::Timeout,
            "{label}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "{label} timeout took {:?}",
            started.elapsed()
        );
        let wrapper = pid_of(&wrapper_pid_file);
        let (helper, helper_pgid) = helper_info(&helper_info_file);
        // The wrapper leads its own process group, so a different pgid proves the helper
        // detached with setsid and cannot be reached by process-group signalling.
        assert_ne!(
            helper_pgid, wrapper,
            "{label} helper did not leave the wrapper's process group"
        );
        assert!(!process_alive(wrapper), "{label} left wrapper {wrapper} alive");
        wait_dead(&format!("{label} detached helper"), helper);
    }
}

#[test]
fn wrapper_exit_leaves_detached_orphan_with_bounded_caller() {
    let dir = TempDir::new("timeout-detached-orphan");
    let exiting = write_script(
        &dir.path,
        "detach-exit.sh",
        r#"#!/bin/sh
/usr/bin/perl -MPOSIX=setsid -e 'setsid(); open my $out, ">", $ARGV[0] . ".tmp" or exit 1; print $out "$$ ", getpgrp(); close $out; rename($ARGV[0] . ".tmp", $ARGV[0]) or exit 1; exec "/bin/sleep", "30"' "$1" &
i=0
while [ ! -s "$1" ] && [ "$i" -lt 30 ]; do
sleep 0.1
i=$((i + 1))
done
exit 0
"#,
    );
    // Generous enough for host scheduling jitter, still far below the 30s sleep.
    let timeout = Duration::from_millis(5000);
    for (label, kind) in [("capture", 0), ("status", 2)] {
        let helper_info_file = dir.path.join(format!("{label}.helper.info"));
        let mut cmd = Command::new(&exiting);
        cmd.arg(&helper_info_file);
        let started = Instant::now();
        let result = run_kind(kind, cmd, timeout);
        let elapsed = started.elapsed();
        match kind {
            0 => assert_eq!(result.unwrap_err(), RunFailure::Timeout, "{label}"),
            _ => assert_eq!(result, Ok(()), "{label}"),
        }
        assert!(
            elapsed < Duration::from_secs(8),
            "{label} caller was not bounded: {elapsed:?}"
        );
        assert!(
            wait_for(Duration::from_secs(2), || helper_info_file.is_file()),
            "{label} helper never wrote its pid"
        );
        let (helper, _) = helper_info(&helper_info_file);
        let alive = process_alive(helper);
        let _ = Command::new("/bin/kill").args(["-KILL", &helper.to_string()]).status();
        let gone = wait_for(Duration::from_secs(2), || !process_alive(helper));
        // Documented OS-level limit: once the wrapper exits on its own, a setsid helper is
        // reparented and can no longer be attributed safely via the ppid chain.
        assert!(alive, "{label}: detached orphan was unexpectedly reaped");
        assert!(gone, "{label}: detached orphan {helper} survived cleanup");
    }
}

#[test]
fn orphan_reap_helper_entry() {
    let Ok(mode) = std::env::var("FACTORY_EXEC_ORPHAN_MODE") else {
        return;
    };
    let dir = PathBuf::from(std::env::var("FACTORY_EXEC_ORPHAN_DIR").unwrap());
    let inherited = std::env::var("PATH").unwrap_or_default();
    let path = format!("{}:{inherited}", dir.join("bin").display());
    let pid_file = dir.join("pid").to_string_lossy().to_string();
    match mode.as_str() {
        "events" => {
            *hc::TEST_ENV
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(hc::HcEnv {
                vars: vec![("PATH".into(), path), ("FACTORY_TEST_PIDFILE".into(), pid_file)],
                remove: vec![],
            });
            value_of(events::start_hc_events(&json!({"factoryId": "f1"}).to_string()));
        }
        "view" => {
            *mstar_cli::TEST_ENV
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(mstar_cli::MstarEnv {
                vars: vec![("PATH".into(), path), ("FACTORY_TEST_PIDFILE".into(), pid_file)],
            });
            value_of(mstar_cli::view_serve_start(&json!({"lang": "en"}).to_string()));
        }
        "view-startup" => {
            *mstar_cli::TEST_ENV
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(mstar_cli::MstarEnv {
                vars: vec![("PATH".into(), path), ("FACTORY_TEST_PIDFILE".into(), pid_file)],
            });
            let _ = mstar_cli::view_serve_start(&json!({"lang": "en"}).to_string());
        }
        other => panic!("unknown orphan mode {other}"),
    }
    std::fs::write(dir.join("ready"), b"ready").unwrap();
    loop {
        std::thread::sleep(Duration::from_secs(60));
    }
}

fn spawn_orphan_helper(mode: &str, dir: &Path) -> std::process::Child {
    Command::new(std::env::current_exe().unwrap())
        .arg("orphan_reap_helper_entry")
        .arg("--nocapture")
        .env("FACTORY_EXEC_ORPHAN_MODE", mode)
        .env("FACTORY_EXEC_ORPHAN_DIR", dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap()
}

fn await_orphan_pid(
    child: &mut std::process::Child,
    pid_file: &Path,
    ready: Option<&Path>,
    message: &str,
) -> u32 {
    let mut target_pid = None;
    let started = wait_for(Duration::from_secs(10), || {
        if ready.is_some_and(|path| !path.exists()) {
            return false;
        }
        if let Ok(text) = std::fs::read_to_string(pid_file) {
            if let Ok(pid) = text.trim().parse::<u32>() {
                target_pid = Some(pid);
                return true;
            }
        }
        false
    });
    if !started {
        let _ = child.kill();
        let _ = child.wait();
        panic!("{message}");
    }
    target_pid.unwrap()
}

fn await_reaped(pid: u32) -> bool {
    let reaped = wait_for(Duration::from_secs(5), || !process_alive(pid));
    if !reaped {
        let _ = Command::new("/bin/kill").args(["-KILL", &pid.to_string()]).status();
    }
    reaped
}

#[test]
fn orphan_reap_kills_long_lived_children_after_parent_sigkill() {
    let view_script = "#!/bin/sh\necho $$ > \"$FACTORY_TEST_PIDFILE\"\necho '{\"version\":1,\"command\":\"view.serve\",\"status\":\"ok\",\"code\":\"view.started\",\"exitCode\":0,\"data\":{\"url\":\"http://127.0.0.1:45678/?token=tok-123\",\"lifetime\":\"connection\"}}'\nexec /bin/sleep 60\n";
    let events_script = "#!/bin/sh\necho $$ > \"$FACTORY_TEST_PIDFILE\"\nexec /bin/sleep 60\n";
    for (mode, name, script) in [
        ("events", "hc", events_script),
        ("view", "mstar", view_script),
    ] {
        let dir = TempDir::new(&format!("orphan-{mode}"));
        write_script(&dir.path.join("bin"), name, script);
        if mode == "view" {
            write_script(&dir.path.join("bin"), "mstar-harness", script);
        }
        let mut child = spawn_orphan_helper(mode, &dir.path);
        let pid_file = dir.path.join("pid");
        let ready = dir.path.join("ready");
        let target_pid = await_orphan_pid(&mut child, &pid_file, Some(&ready), &format!("{mode} helper did not start"));
        assert!(process_alive(target_pid), "{mode} target {target_pid} should be alive");
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(
            await_reaped(target_pid),
            "{mode} grandchild {target_pid} survived parent SIGKILL"
        );
    }
}

#[test]
fn orphan_reap_kills_view_server_started_before_ready_line_after_parent_sigkill() {
    let script = "#!/bin/sh\necho $$ > \"$FACTORY_TEST_PIDFILE\"\nexec /bin/sleep 60\n";
    let dir = TempDir::new("orphan-view-startup");
    write_script(&dir.path.join("bin"), "mstar", script);
    write_script(&dir.path.join("bin"), "mstar-harness", script);
    let mut child = spawn_orphan_helper("view-startup", &dir.path);
    let pid_file = dir.path.join("pid");
    let target_pid = await_orphan_pid(
        &mut child,
        &pid_file,
        None,
        "view-startup helper did not spawn its server",
    );
    // The helper is still waiting for the ready line (which never comes); wait until the reaper
    // is spawned beside the server, then SIGKILL the helper during startup.
    let helper_pid = child.id();
    let reaper_ready = wait_for(Duration::from_secs(5), || {
        let Ok(output) = Command::new("/bin/ps").args(["-axo", "pid=,ppid="]).output() else {
            return false;
        };
        let children = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter_map(|line| {
                let mut fields = line.split_whitespace();
                fields.next()?;
                fields.next()?.parse::<u32>().ok()
            })
            .filter(|&ppid| ppid == helper_pid)
            .count();
        children >= 2
    });
    assert!(reaper_ready, "view-startup helper never spawned its reaper");
    assert!(
        process_alive(target_pid),
        "view server {target_pid} should be alive during startup"
    );
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(
        await_reaped(target_pid),
        "view server {target_pid} survived parent SIGKILL before its ready line"
    );
}

#[test]
fn hc_probe_consumers_propagate_timeout() {
    let _lock = scratch_lock();
    let dir = TempDir::new("hc-timeout");
    let bin = dir.path.join("bin");

    write_script(&bin, "hc", "#!/bin/sh\nexec /bin/sleep 30\n");
    assert_eq!(
        with_overrides(&bin, || code_of(hc::probe_hc_version())),
        "TIMEOUT",
        "--version timeout"
    );

    let events_script = r#"#!/bin/sh
case "$1 $2" in
  "--version ") echo 'hc 0.1.23' ;;
  "schema ") exit 1 ;;
  "run --help") echo 'usage: --keep' ;;
  "events --help") exec /bin/sleep 30 ;;
  "get --help"|"rm --help"|"ls --help"|"read --help"|"send --help"|"kill --help") exit 0 ;;
  *) exit 1 ;;
esac
"#;
    write_script(&bin, "hc", events_script);
    assert_eq!(
        with_overrides(&bin, || code_of(hc::probe_hc_version())),
        "TIMEOUT",
        "optional events --help timeout"
    );

    let counter = dir.path.join("run-help-count");
    let keep_script = format!(
        r#"#!/bin/sh
case "$1 $2" in
  "--version ") echo 'hc 0.1.23' ;;
  "schema ") exit 1 ;;
  "run --help")
    n=$(/bin/cat "{counter}" 2>/dev/null || echo 0)
    if [ "$n" = 0 ]; then echo 1 > "{counter}"; echo 'usage: --keep'; exit 0; fi
    exec /bin/sleep 30 ;;
  "ls --help"|"read --help"|"send --help"|"kill --help"|"events --help"|"get --help"|"rm --help") exit 0 ;;
  *) exit 1 ;;
esac
"#,
        counter = counter.display()
    );
    write_script(&bin, "hc", &keep_script);
    assert_eq!(
        with_overrides(&bin, || code_of(hc::probe_hc_version())),
        "TIMEOUT",
        "optional --keep probe timeout"
    );
}

#[test]
fn repo_validate_propagates_timeout_and_never_fabricates_main() {
    let dir = TempDir::new("repo-timeout");
    let repo = dir.path.join("repo");
    std::fs::create_dir_all(repo.join(".git")).unwrap();
    let bin = dir.path.join("bin");
    let cases = [
        (
            "toplevel",
            "case \"$3 $4\" in\n  \"rev-parse --show-toplevel\") exec /bin/sleep 30 ;;\n  *) exit 1 ;;\nesac",
        ),
        (
            "check-ignore",
            "case \"$3 $4\" in\n  \"rev-parse --show-toplevel\") cd \"$repo\" && pwd -P ;;\n  \"check-ignore -q\") exec /bin/sleep 30 ;;\n  *) exit 1 ;;\nesac",
        ),
        (
            "origin-head",
            "case \"$3 $4\" in\n  \"rev-parse --show-toplevel\") cd \"$repo\" && pwd -P ;;\n  \"check-ignore -q\") exit 0 ;;\n  \"symbolic-ref --short\") exec /bin/sleep 30 ;;\n  *) exit 1 ;;\nesac",
        ),
        (
            "head-branch",
            "case \"$3 $4\" in\n  \"rev-parse --show-toplevel\") cd \"$repo\" && pwd -P ;;\n  \"check-ignore -q\") exit 0 ;;\n  \"symbolic-ref --short\") exit 1 ;;\n  \"rev-parse --abbrev-ref\") exec /bin/sleep 30 ;;\n  *) exit 1 ;;\nesac",
        ),
        (
            "head-commit",
            "case \"$3 $4\" in\n  \"rev-parse --show-toplevel\") cd \"$repo\" && pwd -P ;;\n  \"check-ignore -q\") exit 0 ;;\n  \"symbolic-ref --short\") echo origin/main ;;\n  \"rev-parse HEAD\") exec /bin/sleep 30 ;;\n  *) exit 1 ;;\nesac",
        ),
    ];
    for (label, body) in cases {
        write_fake_git(&bin, body);
        let started = Instant::now();
        assert_eq!(
            with_overrides(&bin, || code_of(repo::attach(repo.to_str().unwrap()))),
            "TIMEOUT",
            "repo attach case {label}"
        );
        assert!(
            started.elapsed() < Duration::from_secs(4),
            "{label} timeout took {:?}",
            started.elapsed()
        );
    }
}

#[test]
fn worktree_consumers_propagate_timeout() {
    let real_git = real_git_path();
    let quoted_git = format!("'{}'", real_git.replace('\'', "'\\''"));

    let charter_dir = TempDir::new("charter-timeout");
    let charter_bin = charter_dir.path.join("bin");
    write_fake_git(
        &charter_bin,
        "case \"$3 $4\" in\n  \"check-ignore -q\") exec /bin/sleep 30 ;;\n  *) exit 1 ;;\nesac",
    );
    assert_eq!(
        with_overrides(&charter_bin, || {
            worktree::write_charter(&charter_dir.path, "# charter\n").unwrap_err()
        }),
        Code::Timeout
    );
    assert!(!charter_dir.path.join(".mstar").exists());

    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);

    let fake = TempDir::new("worktree-timeout");
    let bin = fake.path.join("bin");
    let delegating = |target: &str| {
        write_fake_git(
            &bin,
            &format!(
                "if [ \"$3 $4\" = \"{target}\" ]; then exec /bin/sleep 30; fi\nexec {quoted_git} \"$@\""
            ),
        );
    };

    for (label, target, cell) in [
        ("create check-ignore", "check-ignore -q", "c1"),
        ("create show-ref", "show-ref --verify", "c2"),
        ("create worktree add", "worktree add", "c3"),
    ] {
        delegating(target);
        let request = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": cell})
            .to_string();
        assert_eq!(
            with_overrides(&bin, || code_of(worktree::create(&request))),
            "TIMEOUT",
            "{label}"
        );
        assert!(!repo.anchor("f1", cell).exists());
    }

    let (worktree_handle, identity, anchor) = create_cell(&repo, &repo_handle, "c4");
    let remove_request =
        json!({"worktreeHandle": worktree_handle, "expectIdentity": identity}).to_string();
    delegating("worktree remove");
    assert_eq!(
        with_overrides(&bin, || code_of(worktree::remove(&remove_request))),
        "TIMEOUT",
        "remove worktree remove"
    );
    assert!(anchor.is_dir());
    assert_eq!(
        value_of(worktree::remove(&remove_request)),
        json!({"removed": true})
    );
    assert!(!repo.anchor("f1", "c4").exists());
}

#[test]
fn requests_validate_before_touching_host_state() {
    let unknown = "repo_0000000000000000";
    assert_eq!(code_of(worktree::create(&json!({"repoHandle": unknown, "factoryId": "f1", "cellId": "c1"}).to_string())), "REPO_NOT_ATTACHED");
    assert_eq!(code_of(worktree::create(&json!({"repoHandle": unknown, "factoryId": "../x", "cellId": "c1"}).to_string())), "INVALID_INPUT");
    assert_eq!(code_of(worktree::create("not json")), "INVALID_INPUT");
    assert_eq!(code_of(worktree::open(&json!({"repoHandle": unknown, "factoryId": "f1", "cellId": "c1"}).to_string())), "REPO_NOT_ATTACHED");
    let missing = "wt_0000000000000000";
    assert_eq!(code_of(worktree::status(missing)), "WORKTREE_NOT_OWNED");
    assert_eq!(code_of(worktree::diff(missing, None)), "WORKTREE_NOT_OWNED");
    assert_eq!(code_of(worktree::head(missing)), "WORKTREE_NOT_OWNED");
    assert_eq!(code_of(worktree::remove(&json!({"worktreeHandle": missing, "expectIdentity": {"dev": 1, "ino": 2, "birthtimeMs": 3}}).to_string())), "WORKTREE_NOT_OWNED");
    assert_eq!(code_of(worktree::remove(&json!({"worktreeHandle": missing, "expectIdentity": {"dev": 1}}).to_string())), "INVALID_INPUT");
    assert_eq!(code_of(hc::read(&json!({"address": "-t1", "expectedFactoryId": "f1"}).to_string())), "INVALID_INPUT");
    assert_eq!(code_of(hc::list(&json!({"factoryId": "../f"}).to_string())), "INVALID_INPUT");
    assert_eq!(code_of(hc::kill(&json!({"address": "t1", "expectedFactoryId": "f1", "expectedCellId": "c1", "expectedDispatchId": "o1/c1/1\n"}).to_string())), "INVALID_INPUT");
}

#[test]
fn async_module_answers_with_json_envelopes() {
    let text = block_on(FactoryExec::detach_repo("repo_0000000000000000".into()));
    assert_eq!(err_code(&text), "REPO_NOT_ATTACHED");
    let text = block_on(FactoryExec::attach_repo(String::new()));
    assert_eq!(err_code(&text), "INVALID_INPUT");
    let text = block_on(FactoryExec::diff_summary("wt_0000000000000000".into(), None));
    assert_eq!(err_code(&text), "WORKTREE_NOT_OWNED");
    let text = block_on(FactoryExec::get_hc_terminal_detail("-bad".into()));
    assert_eq!(err_code(&text), "INVALID_INPUT");
    let text = block_on(FactoryExec::herdr_focus("bad address".into()));
    assert_eq!(err_code(&text), "INVALID_INPUT");
}

mod cp2;
mod cp3;

// --- TempGit integration ------------------------------------------------------------

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new(label: &str) -> TempDir {
        let path = std::env::temp_dir().join(format!(
            "mstar-fe-{}-{}-{}",
            label,
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        TempDir { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

fn git(args: &[&str], cwd: &Path) -> std::process::Output {
    Command::new("git")
        .args([
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=Mstar Test",
            "-c",
            "user.email=mstar@example.invalid",
            "-C",
        ])
        .arg(cwd)
        .args(args)
        .output()
        .unwrap()
}

fn git_ok_text(args: &[&str], cwd: &Path) -> String {
    let output = git(args, cwd);
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).to_string()
}

struct TempRepo {
    root: TempDir,
    repo: PathBuf,
}

impl TempRepo {
    fn new(ignore_mstar: bool) -> TempRepo {
        TempRepo::with_files(ignore_mstar, 0)
    }

    fn with_files(ignore_mstar: bool, extra_files: usize) -> TempRepo {
        let root = TempDir::new("repo");
        let repo = root.path.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git_ok_text(&["init", "-q", "-b", "main"], &repo);
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        let ignore = if ignore_mstar { ".mstar/\n" } else { "*.log\n" };
        std::fs::write(repo.join(".gitignore"), ignore).unwrap();
        if extra_files > 0 {
            let long = "x".repeat(80);
            for index in 0..extra_files {
                let dir = repo.join(format!("dir-{index:04}"));
                std::fs::create_dir_all(&dir).unwrap();
                std::fs::write(dir.join(format!("file-{index:04}-{long}.txt")), "x\n").unwrap();
            }
        }
        git_ok_text(&["add", "-A"], &repo);
        git_ok_text(&["commit", "-q", "-m", "init"], &repo);
        TempRepo { root, repo }
    }

    fn head(&self) -> String {
        git_ok_text(&["rev-parse", "HEAD"], &self.repo).trim().to_string()
    }

    fn anchor(&self, factory_id: &str, cell_id: &str) -> PathBuf {
        self.root
            .path
            .join("repo.worktrees")
            .join("factory")
            .join(factory_id)
            .join(cell_id)
    }
}

fn admin_dir_for(anchor: &Path) -> PathBuf {
    let text = std::fs::read_to_string(anchor.join(".git")).unwrap();
    let line = text.trim().strip_prefix("gitdir:").unwrap().trim();
    PathBuf::from(line)
}

fn attach_repo(repo: &TempRepo) -> String {
    let attached = value_of(repo::attach(repo.repo.to_str().unwrap()));
    attached["repoHandle"].as_str().unwrap().to_string()
}

fn create_cell(repo: &TempRepo, repo_handle: &str, cell: &str) -> (String, Value, PathBuf) {
    let created = value_of(worktree::create(
        &json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": cell}).to_string(),
    ));
    (
        created["worktreeHandle"].as_str().unwrap().to_string(),
        created["identity"].clone(),
        repo.anchor("f1", cell),
    )
}

#[test]
fn attach_repo_validates_toplevel_and_gitignore() {
    let repo = TempRepo::new(true);
    let value = value_of(repo::attach(repo.repo.to_str().unwrap()));
    let repo_handle = value["repoHandle"].as_str().unwrap();
    assert!(repo_handle.starts_with("repo_"));
    assert_eq!(repo_handle.len(), 21);
    assert_eq!(value["displayName"], "repo");
    assert_eq!(value["defaultBranch"], "main");
    assert_eq!(value["ignoresMstar"], true);
    assert_eq!(value["headCommit"], repo.head());
    assert!(value.get("path").is_none());

    let non_git = TempDir::new("nongit");
    assert_eq!(code_of(repo::attach(non_git.path.to_str().unwrap())), "REPO_INVALID");

    let subdir = repo.repo.join("sub");
    std::fs::create_dir_all(&subdir).unwrap();
    assert_eq!(code_of(repo::attach(subdir.to_str().unwrap())), "REPO_INVALID");

    let missing = repo.root.path.join("missing");
    assert_eq!(code_of(repo::attach(missing.to_str().unwrap())), "REPO_INVALID");
    assert_eq!(code_of(repo::attach("")), "INVALID_INPUT");

    let unignored = TempRepo::new(false);
    let value = value_of(repo::attach(unignored.repo.to_str().unwrap()));
    assert_eq!(value["ignoresMstar"], false);
}

#[test]
fn verify_detach_and_rehydrate() {
    let repo = TempRepo::new(true);
    let attached = value_of(repo::attach(repo.repo.to_str().unwrap()));
    let repo_handle = attached["repoHandle"].as_str().unwrap().to_string();
    let verified = value_of(repo::verify(&repo_handle));
    assert_eq!(verified, attached);
    assert_eq!(code_of(repo::verify("repo_0000000000000000")), "REPO_NOT_ATTACHED");
    assert_eq!(value_of(repo::detach(&repo_handle)), json!({"detached": true}));
    assert_eq!(code_of(repo::verify(&repo_handle)), "REPO_NOT_ATTACHED");
    assert_eq!(code_of(repo::detach(&repo_handle)), "REPO_NOT_ATTACHED");

    let gone = repo.root.path.join("gone");
    let entries = json!([
        {"repoHandle": repo_handle, "path": repo.repo.to_str().unwrap()},
        {"repoHandle": "repo_ffffffffffffffff", "path": repo.repo.to_str().unwrap()},
        {"repoHandle": "repo_0000000000000000", "path": gone.to_str().unwrap()},
    ]).to_string();
    let rehydrated = value_of(repo::rehydrate(&entries));
    let results = rehydrated["results"].as_array().unwrap();
    assert_eq!(results.len(), 3);
    assert_eq!(results[0]["status"], "active");
    assert_eq!(results[0]["repoHandle"], repo_handle.as_str());
    assert_eq!(results[0]["headCommit"], repo.head());
    assert_eq!(results[0]["ignoresMstar"], true);
    assert_eq!(results[1]["status"], "stale");
    assert_eq!(results[2]["status"], "stale");
    assert_eq!(value_of(repo::verify(&repo_handle))["repoHandle"], repo_handle.as_str());
    assert_eq!(code_of(repo::rehydrate("not json")), "INVALID_INPUT");
    assert_eq!(code_of(repo::rehydrate("{}")), "INVALID_INPUT");
}

#[test]
fn rehydrate_preserves_timeout_and_keeps_mount_registered() {
    let repo = TempRepo::new(true);
    let attached = value_of(repo::attach(repo.repo.to_str().unwrap()));
    let repo_handle = attached["repoHandle"].as_str().unwrap().to_string();

    let fake = TempDir::new("rehydrate-timeout");
    let bin = fake.path.join("bin");
    write_fake_git(&bin, "exec /bin/sleep 30");
    let entries = json!([{"repoHandle": repo_handle, "path": repo.repo.to_str().unwrap()}]).to_string();
    let started = Instant::now();
    let rehydrated = with_overrides(&bin, || value_of(repo::rehydrate(&entries)));
    assert!(started.elapsed() < Duration::from_secs(4), "rehydrate timeout took {:?}", started.elapsed());
    let results = rehydrated["results"].as_array().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0]["repoHandle"], repo_handle.as_str());
    assert_eq!(results[0]["status"], "timeout");
    assert_eq!(results[0]["code"], "TIMEOUT");
    // The timed-out probe is not evidence of staleness: the live mount stays registered.
    assert_eq!(value_of(repo::verify(&repo_handle)), attached);
}

#[test]
fn create_worktree_requires_gitignore_and_valid_ids() {
    let unignored = TempRepo::new(false);
    let handle = attach_repo(&unignored);
    let request = json!({"repoHandle": handle, "factoryId": "f1", "cellId": "c1"}).to_string();
    assert_eq!(code_of(worktree::create(&request)), "GITIGNORE_MISSING_MSTAR");
    assert!(!unignored.anchor("f1", "c1").exists());

    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    let overlong = "a".repeat(65);
    for bad in ["..", "a/b", "a\\b", "", "-x", "a\0b", overlong.as_str()] {
        let factory_request = json!({"repoHandle": repo_handle, "factoryId": bad, "cellId": "c1"}).to_string();
        assert_eq!(code_of(worktree::create(&factory_request)), "INVALID_INPUT", "factoryId {bad:?}");
        let cell_request = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": bad}).to_string();
        assert_eq!(code_of(worktree::create(&cell_request)), "INVALID_INPUT", "cellId {bad:?}");
    }
    let unknown = json!({"repoHandle": "repo_0000000000000000", "factoryId": "f1", "cellId": "c1"}).to_string();
    assert_eq!(code_of(worktree::create(&unknown)), "REPO_NOT_ATTACHED");
    for base in ["-x", "a..b"] {
        let bad_base = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c1", "baseRef": base}).to_string();
        assert_eq!(code_of(worktree::create(&bad_base)), "INVALID_INPUT", "baseRef {base}");
    }

    let outside = TempDir::new("outside");
    let root = repo.root.path.join("repo.worktrees");
    std::os::unix::fs::symlink(&outside.path, &root).unwrap();
    let symlinked = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c1"}).to_string();
    assert_eq!(code_of(worktree::create(&symlinked)), "PATH_OUTSIDE_ANCHOR");
    std::fs::remove_file(&root).unwrap();
}

#[test]
fn create_worktree_rolls_back_anchor_and_new_branch_after_post_add_failure() {
    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    // An older base commit whose tree does not ignore `.mstar/`: the repo checkout passes the
    // pre-add ignore check, while `write_charter` inside the new worktree fails.
    git_ok_text(&["checkout", "-q", "--orphan", "old"], &repo.repo);
    std::fs::write(repo.repo.join(".gitignore"), "*.log\n").unwrap();
    git_ok_text(&["add", "-A"], &repo.repo);
    git_ok_text(&["commit", "-q", "-m", "old base"], &repo.repo);
    git_ok_text(&["checkout", "-q", "main"], &repo.repo);

    let failing = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c1", "baseRef": "old", "charterText": "# charter in worktree\n"}).to_string();
    assert_eq!(code_of(worktree::create(&failing)), "GITIGNORE_MISSING_MSTAR");
    let anchor = repo.anchor("f1", "c1");
    assert!(!anchor.exists());
    let listed = git_ok_text(&["worktree", "list", "--porcelain"], &repo.repo);
    assert!(!listed.contains("factory/f1/c1"));
    assert!(!listed.contains(&anchor.display().to_string()));
    let branches = git_ok_text(&["branch", "--list", "factory/f1/c1"], &repo.repo);
    assert!(branches.trim().is_empty(), "newly created branch must be deleted: {branches}");

    let retry = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c1", "charterText": "# charter in worktree\n"}).to_string();
    let created = value_of(worktree::create(&retry));
    assert!(created["worktreeHandle"].as_str().unwrap().starts_with("wt_"));
    assert!(anchor.is_dir());

    // A pre-existing branch survives a failed create for a different cell.
    git_ok_text(&["branch", "factory/f1/c2", "old"], &repo.repo);
    let failing_existing = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c2", "charterText": "# charter in worktree\n"}).to_string();
    assert_eq!(code_of(worktree::create(&failing_existing)), "GITIGNORE_MISSING_MSTAR");
    assert!(!repo.anchor("f1", "c2").exists());
    let kept = git_ok_text(&["branch", "--list", "factory/f1/c2"], &repo.repo);
    assert!(kept.contains("factory/f1/c2"));
}

#[test]
fn worktree_lifecycle_status_diff_head() {
    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    let base_head = repo.head();
    let request = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c1", "charterText": "# charter in worktree\n"}).to_string();
    let created = value_of(worktree::create(&request));
    let handle = created["worktreeHandle"].as_str().unwrap().to_string();
    assert!(handle.starts_with("wt_"));
    assert_eq!(handle.len(), 19);
    assert_eq!(created["factoryId"], "f1");
    assert_eq!(created["cellId"], "c1");
    assert_eq!(created["branch"], "factory/f1/c1");
    assert_eq!(created["baseHead"], base_head);
    let identity = &created["identity"];
    assert!(identity["dev"].as_u64().is_some());
    assert!(identity["ino"].as_u64().unwrap() > 0);
    assert!(identity["birthtimeMs"].as_u64().is_some());
    assert!(created.get("path").is_none());
    assert!(created.get("anchor").is_none());

    let anchor = repo.anchor("f1", "c1");
    assert!(anchor.is_dir());
    assert_eq!(std::fs::read_to_string(anchor.join(".mstar/runtime/charter.md")).unwrap(), "# charter in worktree\n");
    let listed = git_ok_text(&["worktree", "list", "--porcelain"], &repo.repo);
    assert!(listed.contains("branch refs/heads/factory/f1/c1"));
    assert!(listed.contains("locked mstar-factory:f1/c1"));
    assert!(listed.contains(&anchor.canonicalize().unwrap().display().to_string()));
    let branches = git_ok_text(&["branch", "--list", "factory/f1/c1"], &repo.repo);
    assert!(branches.contains("factory/f1/c1"));

    assert_eq!(code_of(worktree::create(&request)), "WORKTREE_EXISTS");

    let open_request = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c1"});
    let opened = value_of(worktree::open(&open_request.to_string()));
    assert_eq!(opened["worktreeHandle"], handle.as_str());
    assert_eq!(opened["identity"], created["identity"]);
    assert_eq!(opened["baseHead"], base_head);
    let missing_request = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c2"});
    assert_eq!(code_of(worktree::open(&missing_request.to_string())), "WORKTREE_NOT_OWNED");

    assert_eq!(value_of(worktree::head(&handle))["head"], base_head);
    let status = value_of(worktree::status(&handle));
    let status_text = status["text"].as_str().unwrap();
    assert!(status_text.contains("# branch.head factory/f1/c1"));
    std::fs::write(anchor.join("work.txt"), "dirty\n").unwrap();
    let status = value_of(worktree::status(&handle));
    assert!(status["text"].as_str().unwrap().contains("? work.txt"));

    std::fs::write(anchor.join("README.md"), "hello changed\n").unwrap();
    let stat = value_of(worktree::diff(&handle, None));
    let stat_text = stat["statText"].as_str().unwrap();
    assert!(stat_text.contains("README.md"));
    let explicit = value_of(worktree::diff(&handle, Some("HEAD".into())));
    assert_eq!(explicit["statText"], stat_text);
    assert_eq!(code_of(worktree::diff(&handle, Some("-bad".into()))), "INVALID_INPUT");
    assert_eq!(code_of(worktree::diff(&handle, Some("a..b".into()))), "INVALID_INPUT");
}

#[test]
fn remove_worktree_refuses_mismatch_and_removes_cleanly() {
    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);

    let remove_req = |handle: &str, identity: &Value| json!({"worktreeHandle": handle, "expectIdentity": identity}).to_string();

    // Wrong identity is refused, then the recorded identity removes cleanly.
    let (handle, identity, anchor) = create_cell(&repo, &repo_handle, "c1");
    let mut wrong = identity.clone();
    wrong["ino"] = json!(identity["ino"].as_u64().unwrap() + 1);
    assert_eq!(code_of(worktree::remove(&remove_req(&handle, &wrong))), "WORKTREE_NOT_OWNED");
    assert!(anchor.is_dir());
    assert_eq!(code_of(worktree::remove(&json!({"worktreeHandle": handle, "expectIdentity": {"dev": 1}}).to_string())), "INVALID_INPUT");

    assert_eq!(value_of(worktree::remove(&remove_req(&handle, &identity))), json!({"removed": true}));
    assert!(!anchor.exists());
    let listed = git_ok_text(&["worktree", "list", "--porcelain"], &repo.repo);
    assert!(!listed.contains("factory/f1/c1"));
    assert_eq!(listed.matches("worktree ").count(), 1);
    assert!(git_ok_text(&["branch", "--list", "factory/f1/c1"], &repo.repo).contains("factory/f1/c1"));
    assert_eq!(code_of(worktree::head(&handle)), "WORKTREE_NOT_OWNED");
    assert_eq!(code_of(worktree::remove(&remove_req(&handle, &identity))), "WORKTREE_NOT_OWNED");

    // A registration on another branch is refused.
    let (handle, identity, anchor) = create_cell(&repo, &repo_handle, "c2");
    let head_file = admin_dir_for(&anchor).join("HEAD");
    let original = std::fs::read_to_string(&head_file).unwrap();
    std::fs::write(&head_file, "ref: refs/heads/other\n").unwrap();
    assert_eq!(code_of(worktree::remove(&remove_req(&handle, &identity))), "WORKTREE_NOT_OWNED");
    assert!(anchor.is_dir());
    std::fs::write(&head_file, original).unwrap();
    assert_eq!(value_of(worktree::remove(&remove_req(&handle, &identity))), json!({"removed": true}));
    assert!(!anchor.exists());

    // A directory without a registration is refused.
    let (handle, identity, anchor) = create_cell(&repo, &repo_handle, "c3");
    std::fs::remove_dir_all(admin_dir_for(&anchor)).unwrap();
    assert_eq!(code_of(worktree::remove(&remove_req(&handle, &identity))), "WORKTREE_NOT_OWNED");
    assert!(anchor.is_dir());
}

#[test]
fn create_after_remove_reattaches_existing_branch() {
    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    let request = json!({"repoHandle": repo_handle, "factoryId": "f1", "cellId": "c1"}).to_string();
    let (handle, identity, anchor) = create_cell(&repo, &repo_handle, "c1");
    std::fs::write(anchor.join("work.txt"), "kept on the branch\n").unwrap();
    git_ok_text(&["add", "work.txt"], &anchor);
    git_ok_text(&["commit", "-q", "-m", "attempt one"], &anchor);
    let branch_head = git_ok_text(&["rev-parse", "HEAD"], &anchor).trim().to_string();
    assert_eq!(stat_identity(&anchor).unwrap().to_json(), identity, "worktree identity must survive content changes");

    assert_eq!(value_of(worktree::remove(&json!({"worktreeHandle": handle, "expectIdentity": identity}).to_string())), json!({"removed": true}));
    assert!(!anchor.exists());
    assert!(git_ok_text(&["branch", "--list", "factory/f1/c1"], &repo.repo).contains("factory/f1/c1"));

    let recreated = value_of(worktree::create(&request));
    let new_handle = recreated["worktreeHandle"].as_str().unwrap().to_string();
    assert_eq!(new_handle, handle);
    assert_eq!(recreated["branch"], "factory/f1/c1");
    assert_eq!(recreated["baseHead"], branch_head);
    assert!(anchor.is_dir());
    assert_eq!(value_of(worktree::head(&new_handle))["head"], branch_head);
    let listed = git_ok_text(&["worktree", "list", "--porcelain"], &repo.repo);
    assert!(listed.contains("branch refs/heads/factory/f1/c1"));
    assert!(listed.contains("locked mstar-factory:f1/c1"));
    assert!(listed.contains(&anchor.canonicalize().unwrap().display().to_string()));
    let branches = git_ok_text(&["branch", "--list", "factory/f1/c1"], &repo.repo);
    assert_eq!(branches.lines().filter(|line| line.contains("factory/f1/c1")).count(), 1);
    let opened = value_of(worktree::open(&request));
    assert_eq!(opened["identity"], recreated["identity"]);
    assert_eq!(opened["baseHead"], branch_head);
}

#[test]
fn charter_write_refuses_symlink_components() {
    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    let outside = TempDir::new("outside");
    let target = outside.path.join("charter.md");
    std::fs::write(&target, "original\n").unwrap();
    let make_anchor = |cell: &str| -> PathBuf { create_cell(&repo, &repo_handle, cell).2 };

    let anchor = make_anchor("c1");
    let runtime = anchor.join(".mstar/runtime");
    std::fs::create_dir_all(&runtime).unwrap();
    std::os::unix::fs::symlink(&target, runtime.join("charter.md")).unwrap();
    assert_eq!(worktree::write_charter(&anchor, "evil\n").unwrap_err(), Code::PathOutsideAnchor);
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "original\n");

    let anchor = make_anchor("c2");
    std::os::unix::fs::symlink(&outside.path, anchor.join(".mstar")).unwrap();
    assert_eq!(worktree::write_charter(&anchor, "evil\n").unwrap_err(), Code::PathOutsideAnchor);
    assert!(!outside.path.join("runtime").exists());

    let anchor = make_anchor("c3");
    std::fs::create_dir(anchor.join(".mstar")).unwrap();
    std::os::unix::fs::symlink(&outside.path, anchor.join(".mstar/runtime")).unwrap();
    assert_eq!(worktree::write_charter(&anchor, "evil\n").unwrap_err(), Code::PathOutsideAnchor);
    assert_eq!(std::fs::read_to_string(&target).unwrap(), "original\n");

    let anchor = make_anchor("c4");
    std::fs::create_dir_all(anchor.join(".mstar/runtime/charter.md")).unwrap();
    assert_eq!(worktree::write_charter(&anchor, "evil\n").unwrap_err(), Code::PathOutsideAnchor);
    assert!(!outside.path.join("runtime").exists());
    assert!(!outside.path.join(".mstar").exists());
}

#[test]
fn run_session_rejects_mismatched_labels_and_identity() {
    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    let (worktree_handle, _, anchor) = create_cell(&repo, &repo_handle, "c1");
    let request = |labels: Value| json!({"worktreeHandle": worktree_handle, "workerProfile": "omp", "labels": labels}).to_string();
    let mut wrong_factory = valid_labels();
    wrong_factory["factory_id"] = json!("f2");
    assert_eq!(code_of(hc::run_session(&request(wrong_factory))), "LABEL_INVALID");
    let mut wrong_cell = valid_labels();
    wrong_cell["cell_id"] = json!("c2");
    assert_eq!(code_of(hc::run_session(&request(wrong_cell))), "LABEL_INVALID");

    let mount = worktree::lookup(&worktree_handle).unwrap();
    std::fs::remove_dir_all(&anchor).unwrap();
    loop {
        std::fs::create_dir_all(&anchor).unwrap();
        if stat_identity(&anchor) != Some(mount.identity) {
            break;
        }
        std::fs::remove_dir(&anchor).unwrap();
    }
    assert_eq!(code_of(hc::run_session(&request(valid_labels()))), "WORKTREE_NOT_OWNED");
}

#[test]
fn worktree_status_and_diff_summary_truncate_over_bound() {
    let repo = TempRepo::with_files(true, 2500);
    let repo_handle = attach_repo(&repo);
    let base_head = repo.head();
    let (handle, _, anchor) = create_cell(&repo, &repo_handle, "c1");
    let long = "x".repeat(80);
    for index in 0..2500 {
        let path = anchor
            .join(format!("dir-{index:04}"))
            .join(format!("file-{index:04}-{long}.txt"));
        std::fs::write(path, "x\ny\n").unwrap();
    }
    let status = worktree::status(&handle);
    assert_eq!(code_of(status), "OUTPUT_TRUNCATED");
    let diff = worktree::diff(&handle, None);
    assert_eq!(code_of(diff), "OUTPUT_TRUNCATED");
    assert_eq!(value_of(worktree::head(&handle))["head"], base_head);
}

// --- Scratch-HC integration ---------------------------------------------------------

struct HcEnvGuard;

impl HcEnvGuard {
    fn install(dir: &Path) -> HcEnvGuard {
        let at = |name: &str| dir.join(name).to_string_lossy().to_string();
        for name in ["state", "run", "data", "config", "bin"] {
            std::fs::create_dir_all(dir.join(name)).unwrap();
        }
        let inherited_path = std::env::var("PATH").unwrap_or_default();
        let env = hc::HcEnv {
            vars: vec![
                ("HC_SOCKET".into(), at("core.sock")),
                ("XDG_STATE_HOME".into(), at("state")),
                ("XDG_RUNTIME_DIR".into(), at("run")),
                ("XDG_DATA_HOME".into(), at("data")),
                ("XDG_CONFIG_HOME".into(), at("config")),
                ("PATH".into(), format!("{}:{inherited_path}", at("bin"))),
            ],
            remove: vec!["HC_SESSION".into(), "HC_TERMINAL_ID".into(), "HC_TERMINAL_SOCKET".into(), "HC_SCOPE".into()],
        };
        *hc::TEST_ENV.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(env);
        HcEnvGuard
    }
}

impl Drop for HcEnvGuard {
    fn drop(&mut self) {
        *hc::TEST_ENV.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }
}

struct ScratchCore { dir: PathBuf }

impl ScratchCore {
    fn start(dir: PathBuf) -> Option<ScratchCore> {
        if matches!(run_capture(hc::command(&["--version"]), 1024), Err(RunFailure::NotFound)) {
            let _ = std::fs::remove_dir_all(&dir);
            return None;
        }
        let core = ScratchCore { dir };
        let started = run_capture(hc::command(&["server", "start", "--json"]), 65536);
        assert!(matches!(started, Ok((true, _))), "scratch hc core did not start: {started:?}");
        Some(core)
    }

    fn bin(&self, name: &str, body: &str) -> PathBuf {
        let path = self.dir.join("bin").join(name);
        std::fs::write(&path, body).unwrap();
        let mut permissions = std::fs::metadata(&path).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&path, permissions).unwrap();
        path
    }
}

impl Drop for ScratchCore {
    fn drop(&mut self) {
        let _ = run_capture(hc::command(&["server", "stop"]), 65536);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn scratch_dir() -> PathBuf {
    let dir = PathBuf::from("/tmp").join(format!("mf-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn wait_for(timeout: Duration, mut check: impl FnMut() -> bool) -> bool {
    let start = Instant::now();
    loop {
        if check() {
            return true;
        }
        if start.elapsed() >= timeout {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn process_alive(pid: u32) -> bool {
    Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "pid="])
        .output()
        .map(|output| output.status.success() && !String::from_utf8_lossy(&output.stdout).trim().is_empty())
        .unwrap_or(false)
}

fn scratch_begin() -> (std::sync::MutexGuard<'static, ()>, PathBuf, HcEnvGuard, Option<ScratchCore>) {
    let lock = scratch_lock();
    let dir = scratch_dir();
    let env = HcEnvGuard::install(&dir);
    let core = ScratchCore::start(dir.clone());
    (lock, dir, env, core)
}

#[test]
fn scratch_hc_probe_labels_list_read_send_kill() {
    let (_lock, dir, _env, core) = scratch_begin();
    let Some(_core) = core else {
        eprintln!("skipping scratch-hc test: hc is not installed");
        return;
    };

    let probe = value_of(hc::probe_hc_version());
    assert_eq!(probe["minVersion"], "0.1.22");
    let version = probe["version"].as_str().unwrap();
    assert!(hc::version_supported(version), "version {version}");
    let capabilities = probe["capabilities"].as_array().unwrap();
    assert!(capabilities.len() >= 5, "capabilities: {capabilities:?}");
    for capability in hc::TERMINAL_CAPABILITIES {
        assert!(capabilities.contains(&json!(capability)), "missing {capability}");
    }
    let optional = probe["optionalCapabilities"].as_array().unwrap();
    for cap in optional {
        assert!(capabilities.contains(cap), "optional cap missing from capabilities: {cap}");
    }

    let labels = hc::validated_labels(&valid_labels()).unwrap();
    let response = hc::run_bg(
        &dir,
        "sleep-test",
        &labels,
        false,
        None,
        &["/bin/sleep".to_string(), "600".to_string()],
    )
    .unwrap();
    let address = response.get("address").and_then(Value::as_str).unwrap().to_string();
    assert_eq!(response.get("state").and_then(Value::as_str), Some("live"));

    let detail = hc::get(&address).unwrap();
    let live_labels = hc::labels_of(&detail);
    assert_eq!(live_labels.len(), 7);
    assert_eq!(live_labels["owner_app"], "mstar-factory");
    assert_eq!(live_labels["dispatch_id"], "o1/c1/1");
    assert_eq!(live_labels["attempt_no"], "1");

    let foreign = run_bounded(
        hc::command(&[
            "run",
            "--bg",
            "--json",
            "--name",
            "foreign",
            "--cwd",
            dir.to_str().unwrap(),
            "--no-parent",
            "--no-notify",
            "--label",
            "factory_id=f1",
            "--label",
            "owner_app=other-app",
            "--",
            "/bin/sleep",
            "600",
        ]),
        65536,
    )
    .unwrap();
    let foreign: Value = serde_json::from_slice(&foreign).unwrap();
    let foreign_address = foreign["address"].as_str().unwrap().to_string();

    let listed = value_of(hc::list(&json!({"factoryId": "f1"}).to_string()));
    let workers = listed["workers"].as_array().unwrap();
    assert_eq!(workers.len(), 1);
    assert_eq!(workers[0]["address"], address.as_str());
    assert_eq!(workers[0]["name"], "sleep-test");
    assert_eq!(workers[0]["labels"]["cell_id"], "c1");
    assert_eq!(workers[0]["labels"]["owner_app"], "mstar-factory");
    assert_eq!(workers[0]["labels"].as_object().unwrap().len(), 7);
    assert!(workers[0].get("cwd").is_none());
    assert!(workers[0].get("pid").is_none());
    let other = value_of(hc::list(&json!({"factoryId": "f2"}).to_string()));
    assert!(other["workers"].as_array().unwrap().is_empty());

    let read = value_of(hc::read(
        &json!({"address": address, "expectedFactoryId": "f1", "lines": 5}).to_string(),
    ));
    assert!(read["text"].is_string());
    assert_eq!(
        code_of(hc::read(
            &json!({"address": address, "expectedFactoryId": "f2"}).to_string()
        )),
        "LABEL_MISMATCH"
    );

    let send_mismatch = |factory: &str, dispatch: &str| {
        code_of(hc::send(
            &json!({
                "address": address,
                "expectedFactoryId": factory,
                "expectedDispatchId": dispatch,
                "text": "hi",
            })
            .to_string(),
        ))
    };
    assert_eq!(send_mismatch("f2", "o1/c1/1"), "LABEL_MISMATCH");
    assert_eq!(send_mismatch("f1", "o1/c1/2"), "LABEL_MISMATCH");

    let kill_mismatch = |factory: &str, cell: &str, dispatch: &str| {
        code_of(hc::kill(
            &json!({
                "address": address,
                "expectedFactoryId": factory,
                "expectedCellId": cell,
                "expectedDispatchId": dispatch,
            })
            .to_string(),
        ))
    };
    assert_eq!(kill_mismatch("f1", "c2", "o1/c1/1"), "LABEL_MISMATCH");
    assert_eq!(kill_mismatch("f1", "c1", "o1/c1/2"), "LABEL_MISMATCH");
    assert_eq!(kill_mismatch("f2", "c1", "o1/c1/1"), "LABEL_MISMATCH");
    assert_eq!(
        hc::get(&address).unwrap().get("state").and_then(Value::as_str),
        Some("live")
    );

    let killed = value_of(hc::kill(
        &json!({
            "address": address,
            "expectedFactoryId": "f1",
            "expectedCellId": "c1",
            "expectedDispatchId": "o1/c1/1",
        })
        .to_string(),
    ));
    assert_eq!(killed, json!({"killed": true, "state": "finished"}));
    assert_eq!(
        hc::get(&address).unwrap().get("state").and_then(Value::as_str),
        Some("finished")
    );
    let finished = value_of(hc::list(
        &json!({"factoryId": "f1", "includeFinished": true}).to_string(),
    ));
    let finished_workers = finished["workers"].as_array().unwrap();
    assert_eq!(finished_workers.len(), 1);
    assert_eq!(finished_workers[0]["address"], address.as_str());
    assert_eq!(finished_workers[0]["state"], "finished");
    let live = value_of(hc::list(&json!({"factoryId": "f1"}).to_string()));
    assert!(live["workers"].as_array().unwrap().is_empty());
    let _ = run_bounded(hc::command(&["kill", &foreign_address, "--json"]), 65536);
    assert_eq!(
        code_of(hc::read(
            &json!({"address": "nope", "expectedFactoryId": "f1"}).to_string()
        )),
        "WORKER_NOT_FOUND"
    );
    assert_eq!(
        code_of(hc::kill(
            &json!({
                "address": "nope",
                "expectedFactoryId": "f1",
                "expectedCellId": "c1",
                "expectedDispatchId": "o1/c1/1",
            })
            .to_string()
        )),
        "WORKER_NOT_FOUND"
    );
}

#[test]
fn scratch_hc_run_session_tree_kill_and_canonical_dispatch() {
    let (_lock, dir, _env, core) = scratch_begin();
    let Some(core) = core else {
        eprintln!("skipping scratch-hc test: hc is not installed");
        return;
    };

    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    let (worktree_handle, _, _) = create_cell(&repo, &repo_handle, "c1");

    let pids = dir.join("omp.pids");
    core.bin(
        "omp",
        &format!(
            "#!/bin/sh\necho $$ > \"{}\"\n/bin/sleep 600 &\necho $! >> \"{}\"\nwait\n",
            pids.display(),
            pids.display()
        ),
    );

    let worker = value_of(hc::run_session(
        &json!({
            "worktreeHandle": worktree_handle.as_str(),
            "workerProfile": "omp",
            "labels": valid_labels(),
            "name": "w-omp-1",
        })
        .to_string(),
    ));
    let address = worker["address"].as_str().unwrap().to_string();
    assert_eq!(worker["name"], "w-omp-1");
    assert_eq!(worker["profile"], "omp");
    assert_eq!(worker["state"], "live");
    assert_eq!(worker["labels"]["owner_app"], "mstar-factory");
    assert_eq!(worker["labels"]["dispatch_id"], "o1/c1/1");
    assert_eq!(worker["labels"].as_object().unwrap().len(), 7);

    assert!(
        wait_for(Duration::from_secs(5), || {
            std::fs::read_to_string(&pids)
                .map(|text| text.lines().count() >= 2)
                .unwrap_or(false)
        }),
        "fake omp did not record parent and child pids"
    );
    let recorded = std::fs::read_to_string(&pids).unwrap();
    let pids: Vec<u32> = recorded
        .lines()
        .filter_map(|line| line.trim().parse().ok())
        .collect();
    assert_eq!(pids.len(), 2);
    let (parent_pid, child_pid) = (pids[0], pids[1]);
    assert!(process_alive(parent_pid), "parent worker not running");
    assert!(process_alive(child_pid), "child worker not running");

    assert_eq!(
        code_of(hc::kill(
            &json!({
                "address": address,
                "expectedFactoryId": "f1",
                "expectedCellId": "c9",
                "expectedDispatchId": "o1/c1/1",
            })
            .to_string()
        )),
        "LABEL_MISMATCH"
    );
    assert!(process_alive(parent_pid), "refused kill must leave the worker running");

    let killed = value_of(hc::kill(
        &json!({
            "address": address,
            "expectedFactoryId": "f1",
            "expectedCellId": "c1",
            "expectedDispatchId": "o1/c1/1",
        })
        .to_string(),
    ));
    assert_eq!(killed, json!({"killed": true, "state": "finished"}));
    assert!(
        wait_for(Duration::from_secs(5), || {
            !process_alive(parent_pid) && !process_alive(child_pid)
        }),
        "worker or child process survived kill"
    );

    core.bin("omp", "#!/bin/sh\nexec /bin/sleep 600\n");
    let mut labels = valid_labels();
    labels["dispatch_id"] = json!("f1/o1/c1/1");
    labels["session_role"] = json!("orche");
    let worker = value_of(hc::run_session(
        &json!({
            "worktreeHandle": worktree_handle.as_str(),
            "workerProfile": "omp",
            "labels": labels,
            "keep": true,
        })
        .to_string(),
    ));
    assert_eq!(worker["state"], "live");
    assert_eq!(worker["mode"], "interactive");
    assert_eq!(worker["keep"], true);
    assert_eq!(worker["labels"]["dispatch_id"], "f1/o1/c1/1");
    assert_eq!(worker["labels"]["session_role"], "orche");
    assert_eq!(worker["labels"]["owner_app"], "mstar-factory");

    let address = worker["address"].as_str().unwrap().to_string();
    let killed = value_of(hc::kill(
        &json!({
            "address": address,
            "expectedFactoryId": "f1",
            "expectedCellId": "c1",
            "expectedDispatchId": "f1/o1/c1/1",
        })
        .to_string(),
    ));
    assert_eq!(killed, json!({"killed": true, "state": "finished"}));
}

#[test]
fn scratch_hc_echo_send_read_and_label_mismatch() {
    let (_lock, _dir, _env, core) = scratch_begin();
    let Some(core) = core else {
        eprintln!("skipping scratch-hc test: hc is not installed");
        return;
    };

    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    let (worktree_handle, _, _) = create_cell(&repo, &repo_handle, "c1");

    core.bin("pi", "#!/bin/sh\nexec /bin/cat\n");
    let worker = value_of(hc::run_session(
        &json!({
            "worktreeHandle": worktree_handle,
            "workerProfile": "pi",
            "labels": valid_labels(),
        })
        .to_string(),
    ));
    let address = worker["address"].as_str().unwrap().to_string();
    let generated_name = worker["name"].as_str().unwrap();
    assert!(generated_name.starts_with("mf-"), "generated name {generated_name}");
    assert!(is_worker_name(generated_name));
    assert_eq!(worker["profile"], "pi");

    let sent = value_of(hc::send(
        &json!({
            "address": address,
            "expectedFactoryId": "f1",
            "expectedDispatchId": "o1/c1/1",
            "text": "echo-probe-123",
        })
        .to_string(),
    ));
    assert_eq!(sent["sent"], true);
    assert!(sent.get("turn").is_some(), "expected turn in SendResult: {sent}");

    let mut saw_echo = false;
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(5) {
        let read = value_of(hc::read(
            &json!({"address": address, "expectedFactoryId": "f1", "lines": 50}).to_string(),
        ));
        if read["text"].as_str().unwrap_or("").contains("echo-probe-123") {
            saw_echo = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(saw_echo, "echo worker output did not contain the sent text");

    let clamped_high = value_of(hc::read(
        &json!({"address": address, "expectedFactoryId": "f1", "lines": 999_999}).to_string(),
    ));
    assert!(clamped_high["text"].is_string());
    let clamped_low = value_of(hc::read(
        &json!({"address": address, "expectedFactoryId": "f1", "lines": -3}).to_string(),
    ));
    assert!(clamped_low["text"].is_string());

    let listed = value_of(hc::list(&json!({"factoryId": "f1"}).to_string()));
    let workers = listed["workers"].as_array().unwrap();
    assert_eq!(workers.len(), 1);
    assert_eq!(workers[0]["address"], address.as_str());
    assert_eq!(workers[0]["name"], generated_name);

    assert_eq!(
        code_of(hc::send(
            &json!({
                "address": address,
                "expectedFactoryId": "f2",
                "expectedDispatchId": "o1/c1/1",
                "text": "nope",
            })
            .to_string()
        )),
        "LABEL_MISMATCH"
    );

    let killed = value_of(hc::kill(
        &json!({
            "address": address,
            "expectedFactoryId": "f1",
            "expectedCellId": "c1",
            "expectedDispatchId": "o1/c1/1",
        })
        .to_string(),
    ));
    assert_eq!(killed, json!({"killed": true, "state": "finished"}));
}

#[test]
fn scratch_hc_interactive_orche_receives_composed_task_sections() {
    let (_lock, _dir, _env, core) = scratch_begin();
    let Some(core) = core else {
        eprintln!("skipping scratch-hc test: hc is not installed");
        return;
    };

    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    let (worktree_handle, _, _) = create_cell(&repo, &repo_handle, "c1");
    core.bin("pi", "#!/bin/sh\nexec /bin/cat\n");

    let mut labels = valid_labels();
    labels["session_role"] = json!("orche");
    let worker = value_of(hc::run_session(
        &json!({
            "worktreeHandle": worktree_handle,
            "workerProfile": "pi",
            "labels": labels,
            "keep": true,
        })
        .to_string(),
    ));
    let address = worker["address"].as_str().unwrap().to_string();
    assert_eq!(worker["mode"], "interactive");
    assert_eq!(worker["labels"]["session_role"], "orche");

    let composed = "ORIGINAL-TASK-MARKER: add a badge\n---\n## Factory Mindcore 规矩/决策摘要\n- MIND-RULE-MARKER: always run tests\n## 团队分工配置\n- TEAM-DIVISION-MARKER: pm=claude mgr=opencode\n## mstar-factory-mind stdio MCP\n- MCP-COMMAND-MARKER: mstar-factory-mind mcp";
    let sent = value_of(hc::send(
        &json!({
            "address": address,
            "expectedFactoryId": "f1",
            "expectedDispatchId": "o1/c1/1",
            "text": composed,
        })
        .to_string(),
    ));
    assert_eq!(sent["sent"], true);
    assert!(sent.get("turn").is_some(), "expected turn in SendResult: {sent}");

    let mut seen = String::new();
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(5) {
        let read = value_of(hc::read(
            &json!({"address": address, "expectedFactoryId": "f1", "lines": 200}).to_string(),
        ));
        seen = read["text"].as_str().unwrap_or("").to_string();
        if ["ORIGINAL-TASK-MARKER", "MIND-RULE-MARKER", "TEAM-DIVISION-MARKER", "MCP-COMMAND-MARKER"]
            .iter()
            .all(|marker| seen.contains(marker))
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    for marker in ["ORIGINAL-TASK-MARKER", "MIND-RULE-MARKER", "TEAM-DIVISION-MARKER", "MCP-COMMAND-MARKER"] {
        assert!(seen.contains(marker), "worker output missed {marker}:\n{seen}");
    }

    let killed = value_of(hc::kill(
        &json!({
            "address": address,
            "expectedFactoryId": "f1",
            "expectedCellId": "c1",
            "expectedDispatchId": "o1/c1/1",
        })
        .to_string(),
    ));
    assert_eq!(killed, json!({"killed": true, "state": "finished"}));
}

// --- V2 Track tests -----------------------------------------------------------------

#[test]
fn interactive_profile_argv_excludes_print_flags_and_adds_codex_no_daemon() {
    assert_eq!(
        hc::interactive_profile_argv("codex", &[]).unwrap(),
        vec!["codex", "--no-daemon"]
    );
    assert_eq!(
        hc::interactive_profile_argv("codex", &["--no-daemon".into(), "--model".into(), "o3".into()])
            .unwrap(),
        vec!["codex", "--no-daemon", "--model", "o3"]
    );
    for profile in ["claude", "opencode", "dsh", "pi", "omp"] {
        let argv = hc::interactive_profile_argv(profile, &[]).unwrap();
        assert_eq!(argv, vec![profile]);
        assert!(!argv.iter().any(|a| matches!(a.as_str(), "-p" | "exec" | "headless" | "run")));
    }
    assert_eq!(
        hc::interactive_profile_argv("gemini", &[]).unwrap_err(),
        Code::WorkerProfileUnsupported
    );
    for bad_arg in ["-p", "--print", "--headless", "exec", "headless", "run", "", "bad\0arg", "a\nb", "a\rb"] {
        assert_eq!(
            hc::interactive_profile_argv("claude", &[bad_arg.to_string()]).unwrap_err(),
            Code::InvalidInput,
            "extra arg {bad_arg:?}"
        );
    }
    let too_many: Vec<String> = (0..33).map(|i| format!("arg{i}")).collect();
    assert_eq!(
        hc::interactive_profile_argv("omp", &too_many).unwrap_err(),
        Code::InvalidInput
    );
    let overlong = vec!["a".repeat(513)];
    assert_eq!(
        hc::interactive_profile_argv("omp", &overlong).unwrap_err(),
        Code::InvalidInput
    );
    assert_eq!(
        hc::interactive_profile_argv("claude", &["--prompt".into(), "run".into()]).unwrap(),
        vec!["claude", "--prompt", "run"]
    );
}

#[test]
fn mindcore_env_allowlist_and_wrap_argv() {
    assert!(hc::validated_mindcore_env(None).unwrap().is_empty());
    assert!(hc::validated_mindcore_env(Some(&json!(null))).unwrap().is_empty());
    assert_eq!(
        hc::validated_mindcore_env(Some(&json!("not-obj"))).unwrap_err(),
        Code::InvalidInput
    );
    let valid = json!({
        "MINDCORE_PRINCIPAL_ID": "p1",
        "MINDCORE_AUTHORITY_ROOT": "/tmp/auth",
        "MINDCORE_JOURNAL_DIR": "/tmp/journal",
        "MINDCORE_TENANT": "t1",
        "MINDCORE_MIND_ID": "m1",
    });
    let pairs = hc::validated_mindcore_env(Some(&valid)).unwrap();
    assert_eq!(pairs.len(), 5);
    assert_eq!(pairs[0], ("MINDCORE_AUTHORITY_ROOT".into(), "/tmp/auth".into()));
    let wrapped = hc::wrap_env_argv(&pairs, vec!["codex".into(), "--no-daemon".into()]);
    assert_eq!(wrapped[0], "env");
    assert!(wrapped.contains(&"MINDCORE_TENANT=t1".to_string()));
    assert_eq!(&wrapped[wrapped.len() - 2..], &["codex", "--no-daemon"]);

    for bad in [
        json!({"PATH": "/evil"}),
        json!({"MINDCORE_TENANT": "bad\nval"}),
        json!({"MINDCORE_TENANT": "bad\0val"}),
        json!({"MINDCORE_TENANT": 123}),
    ] {
        assert_eq!(
            hc::validated_mindcore_env(Some(&bad)).unwrap_err(),
            Code::InvalidInput
        );
    }
}

#[test]
fn shell_fallback_detection_covers_posix_and_windows_shells() {
    for shell in [
        "zsh",
        "-zsh",
        "/bin/zsh",
        "bash",
        "-bash",
        "/usr/bin/bash",
        "sh",
        "-sh",
        "fish",
        "dash",
        "pwsh",
        "pwsh.exe",
        "powershell",
        "powershell.exe",
        "cmd",
        "cmd.exe",
        "C:\\Windows\\System32\\cmd.exe",
    ] {
        assert!(
            hc::is_shell_fallback_argv(&[shell.to_string()]),
            "expected shell fallback for {shell:?}"
        );
    }
    for agent in ["omp", "codex", "claude", "/usr/local/bin/pi", "env", "opencode", "dsh"] {
        assert!(
            !hc::is_shell_fallback_argv(&[agent.to_string()]),
            "did not expect shell fallback for {agent:?}"
        );
    }
    assert!(!hc::is_shell_fallback_argv(&[]));
}

#[test]
fn run_session_contract_for_interactive_and_template_modes() {
    let labels = hc::validated_labels(&valid_labels()).unwrap();

    // Interactive mode never fabricates firstMessageSent even if response had first_message.
    let raw_value = json!({"address": "t9", "name": "orche-1", "state": "live", "first_message": {"sent": true}});
    let raw_resp = raw_value.as_object().unwrap();
    let interactive = hc::build_session_result(false, "codex", "orche-1", true, &labels, raw_resp).unwrap();
    assert_eq!(interactive["mode"], "interactive");
    assert_eq!(interactive["keep"], true);
    assert_eq!(interactive["readyWaitMs"], 10_000);
    assert_eq!(interactive["isTemplateRun"], false);
    assert!(interactive["firstMessageSent"].is_null());
    let interactive_claude = hc::build_session_result(false, "claude", "orche-1", true, &labels, raw_resp).unwrap();
    assert_eq!(interactive_claude["readyWaitMs"], 2_000);

    // Template mode sets isTemplateRun/firstMessageSent ONLY when hc reports first_message.sent.
    let tpl_sent = hc::build_session_result(true, "reviewer", "rev-1", true, &labels, raw_resp).unwrap();
    assert_eq!(tpl_sent["mode"], "template");
    assert_eq!(tpl_sent["isTemplateRun"], true);
    assert_eq!(tpl_sent["firstMessageSent"], true);
    let mut tpl_unsent_resp = raw_resp.clone();
    tpl_unsent_resp.insert("first_message".into(), json!({"sent": false, "reason": "blocked"}));
    let tpl_unsent = hc::build_session_result(true, "reviewer", "rev-1", true, &labels, &tpl_unsent_resp).unwrap();
    assert_eq!(tpl_unsent["isTemplateRun"], true);
    assert_eq!(tpl_unsent["firstMessageSent"], false);
    let mut tpl_missing_resp = raw_resp.clone();
    tpl_missing_resp.remove("first_message");
    let tpl_missing = hc::build_session_result(true, "reviewer", "rev-1", true, &labels, &tpl_missing_resp).unwrap();
    assert_eq!(tpl_missing["isTemplateRun"], true);
    assert!(tpl_missing["firstMessageSent"].is_null());

    // Cell role with repoHandle only (no worktreeHandle) must be rejected.
    let repo = TempRepo::new(true);
    let repo_handle = attach_repo(&repo);
    assert_eq!(
        code_of(hc::run_session(
            &json!({
                "repoHandle": repo_handle,
                "workerProfile": "omp",
                "labels": valid_labels(),
            })
            .to_string()
        )),
        "INVALID_INPUT"
    );

    // Template mode rejects non-empty mindcoreEnv rather than dropping it silently.
    let mut orche_labels = valid_labels();
    orche_labels["session_role"] = json!("orche");
    assert_eq!(
        code_of(hc::run_session(
            &json!({
                "repoHandle": repo_handle,
                "templateName": "reviewer",
                "task": "review code",
                "mindcoreEnv": { "MINDCORE_TENANT": "t1" },
                "labels": orche_labels,
            })
            .to_string()
        )),
        "INVALID_INPUT"
    );
}

#[test]
fn send_result_formatting_and_worker_validation() {
    let full = json!({"started": true, "status": "working", "turn": 3, "wait": {"reason": "idle"}});
    assert_eq!(
        hc::format_send_result(full.as_object().unwrap()),
        json!({"sent": true, "started": true, "status": "working", "turn": 3, "wait": {"reason": "idle"}})
    );
    let sparse = json!({"started": null, "status": null, "turn": 0, "wait": null});
    assert_eq!(
        hc::format_send_result(sparse.as_object().unwrap()),
        json!({"sent": true, "turn": 0})
    );

    assert_eq!(
        code_of(hc::get_worker(&json!({"address": "-bad", "expectedFactoryId": "f1"}).to_string())),
        "INVALID_INPUT"
    );
    assert_eq!(
        code_of(hc::rm_worker(
            &json!({
                "address": "t1",
                "expectedFactoryId": "f1",
                "expectedCellId": "c1",
                "expectedDispatchId": "o1/c1/1\n",
            })
            .to_string()
        )),
        "INVALID_INPUT"
    );
}

#[test]
fn outbox_scan_and_ack_filter_unsafe_entries() {
    let dir = TempDir::new("outbox");
    let outbox = dir.path.join("outbox");
    std::fs::create_dir_all(&outbox).unwrap();
    let outside = dir.path.join("secret.json");
    std::fs::write(&outside, r#"{"secret":true}"#).unwrap();

    std::fs::write(outbox.join("msg-1.json"), r#"{"id":1}"#).unwrap();
    std::fs::write(outbox.join("msg-2.json"), r#"{"id":2}"#).unwrap();
    std::fs::write(outbox.join(".hidden.json"), r#"{"hidden":true}"#).unwrap();
    std::fs::write(outbox.join("partial.json.tmp"), r#"{"tmp":true}"#).unwrap();
    std::fs::write(outbox.join("notes.txt"), "not json").unwrap();
    std::fs::write(outbox.join("big.json"), "x".repeat(128)).unwrap();
    std::os::unix::fs::symlink(&outside, outbox.join("link.json")).unwrap();

    let scanned = value_of(watch::scan_outbox(
        &json!({
            "outboxDir": outbox.to_str().unwrap(),
            "maxBytes": 64,
        })
        .to_string(),
    ));
    let files = scanned["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0]["fileName"], "msg-1.json");
    assert_eq!(files[0]["content"], r#"{"id":1}"#);
    assert_eq!(files[0]["bytes"], 8);
    assert_eq!(files[1]["fileName"], "msg-2.json");

    for bad_name in ["../secret.json", "sub/a.json", ".hidden.json", "a.tmp", "a.txt", "a\0.json"] {
        assert_eq!(
            code_of(watch::ack_outbox(
                &json!({
                    "outboxDir": outbox.to_str().unwrap(),
                    "fileNames": [bad_name],
                })
                .to_string()
            )),
            "INVALID_INPUT",
            "bad_name {bad_name:?}"
        );
    }
    assert_eq!(
        code_of(watch::ack_outbox(
            &json!({
                "outboxDir": outbox.to_str().unwrap(),
                "fileNames": ["link.json"],
            })
            .to_string()
        )),
        "PATH_OUTSIDE_ANCHOR"
    );
    assert!(outside.exists(), "symlink target must not be deleted");

    let acked = value_of(watch::ack_outbox(
        &json!({
            "outboxDir": outbox.to_str().unwrap(),
            "fileNames": ["msg-1.json", "missing.json"],
        })
        .to_string(),
    ));
    assert_eq!(acked["acked"], json!(["msg-1.json"]));
    assert!(!outbox.join("msg-1.json").exists());
    assert!(outbox.join("msg-2.json").exists());
}

#[test]
fn watch_detects_atomic_write_within_five_seconds() {
    let dir = TempDir::new("watch");
    let outbox = dir.path.join("outbox");
    let started = value_of(watch::start_outbox_watch(
        &json!({
            "factoryId": "f1",
            "outboxDir": outbox.to_str().unwrap(),
        })
        .to_string(),
    ));
    let watch_id = started["watchId"].as_str().unwrap().to_string();
    assert!(outbox.is_dir());

    // Give the OS watcher a brief moment to register before writing.
    std::thread::sleep(Duration::from_millis(150));

    std::fs::write(outbox.join(".ignored.json"), "{}").unwrap();
    std::fs::write(outbox.join("atomic.json.tmp"), r#"{"ok":true}"#).unwrap();
    std::fs::rename(outbox.join("atomic.json.tmp"), outbox.join("atomic.json")).unwrap();

    let mut saw_atomic = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let drained = value_of(watch::drain_watch_events(
            &json!({"watchId": watch_id}).to_string(),
        ));
        let events = drained["events"].as_array().unwrap();
        for ev in events {
            let name = ev["fileName"].as_str().unwrap_or("");
            assert!(!name.starts_with('.'), "dotfile leaked: {ev}");
            assert!(!name.ends_with(".tmp"), "tmp file leaked: {ev}");
            if name == "atomic.json" {
                saw_atomic = true;
            }
        }
        if saw_atomic {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    let stopped = value_of(watch::stop_watch(&json!({"watchId": watch_id}).to_string()));
    assert_eq!(stopped, json!({"stopped": true, "count": 1}));
    assert!(saw_atomic, "notify watcher did not observe atomic.json within 5s");
}

#[test]
fn mstar_view_decide_guard_rejects_unconfirmed_or_wildcard() {
    let valid = json!({
        "humanConfirmed": true,
        "source": "owner_click",
        "bundle": "notes:2026-12-25/v03-attention-hub",
        "key": "d1",
        "revision": "1",
        "action": "approve",
    });
    assert!(mstar_cli::validate_decide_guard(valid.as_object().unwrap()).is_ok());

    let cases = [
        ("missing humanConfirmed", "humanConfirmed", None),
        ("false humanConfirmed", "humanConfirmed", Some(json!(false))),
        ("string humanConfirmed", "humanConfirmed", Some(json!("true"))),
        ("wrong source", "source", Some(json!("agent_auto"))),
        ("missing source", "source", None),
        ("empty bundle", "bundle", Some(json!(""))),
        ("wildcard star", "bundle", Some(json!("notes:*"))),
        ("wildcard question", "bundle", Some(json!("notes:?"))),
        ("dotdot bundle", "bundle", Some(json!("notes:../evil"))),
        ("flag bundle", "bundle", Some(json!("--all"))),
        ("empty key", "key", Some(json!(""))),
        ("newline revision", "revision", Some(json!("1\n"))),
    ];
    for (label, key, value) in cases {
        let mut case = valid.clone();
        match value {
            Some(value) => case[key] = value,
            None => {
                case.as_object_mut().unwrap().remove(key);
            }
        }
        assert_eq!(code_of(mstar_cli::view_decide(&case.to_string())), "INVALID_INPUT", "case {label}");
    }
}

#[test]
fn mstar_cli_snapshot_unavailable_and_view_serve_lifecycle() {
    let dir = TempDir::new("fake-mstar");
    let bin = dir.path.join("mstar");
    let script = r#"#!/bin/sh
case "$1 $2" in
  "status snapshot")
    echo '{"version":1,"command":"status.snapshot","status":"usage","code":"command.invalid-input","exitCode":2,"message":"error: unknown command '\''snapshot'\''","details":{"diagnostics":[{"code":"commander.unknownCommand"}]}}'
    exit 2
    ;;
  "view list")
    echo '{"version":1,"command":"view.list","status":"ok","data":{"bundles":[]}}'
    exit 0
    ;;
  "view decisions")
    echo '{"version":1,"command":"view.decisions","status":"ok","data":{"items":[]}}'
    exit 0
    ;;
  "view serve")
    echo '{"version":1,"command":"view.serve","status":"ok","code":"view.started","exitCode":0,"data":{"url":"http://127.0.0.1:45678/?token=tok-123","lifetime":"connection"}}'
    exec /bin/sleep 60
    ;;
  *)
    exit 1
    ;;
esac
"#;
    std::fs::write(&bin, script).unwrap();
    let mut perms = std::fs::metadata(&bin).unwrap().permissions();
    perms.set_mode(0o755);
    std::fs::set_permissions(&bin, perms).unwrap();

    let _guard = scratch_lock();
    *mstar_cli::TEST_ENV
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(mstar_cli::MstarEnv {
        vars: vec![("PATH".into(), format!("{}:/usr/bin:/bin", dir.path.display()))],
    });

    let snap = value_of(mstar_cli::status_snapshot("{}"));
    assert_eq!(snap["supported"], false);
    assert_eq!(snap["fallbackRequired"], true);
    assert_eq!(snap["reason"], "snapshot_unavailable");

    let list = value_of(mstar_cli::view_list(&json!({"root": "notes", "pending": true}).to_string()));
    assert_eq!(list["data"]["data"]["bundles"], json!([]));
    assert_eq!(
        code_of(mstar_cli::view_list(&json!({"root": "invalid"}).to_string())),
        "INVALID_INPUT"
    );

    let decisions = value_of(mstar_cli::view_decisions(&json!({"bundle": "notes:x"}).to_string()));
    assert_eq!(decisions["data"]["data"]["items"], json!([]));

    let harness = dir.path.join(".mstar");
    std::fs::create_dir_all(&harness).unwrap();
    let served = value_of(mstar_cli::view_serve_start(
        &json!({"harnessPath": harness.to_str().unwrap(), "lang": "en"}).to_string(),
    ));
    assert_eq!(served["origin"], "http://127.0.0.1:45678");
    assert_eq!(served["token"], "tok-123");
    assert_eq!(served["reused"], false);

    let reused = value_of(mstar_cli::view_serve_start(
        &json!({"harnessPath": harness.to_str().unwrap(), "lang": "en"}).to_string(),
    ));
    assert_eq!(reused["reused"], true);
    assert_eq!(reused["serverKey"], served["serverKey"]);

    assert_eq!(
        code_of(mstar_cli::view_serve_start(&json!({"lang": "fr"}).to_string())),
        "INVALID_INPUT"
    );

    let stopped = value_of(mstar_cli::view_serve_stop(
        &json!({"serverKey": served["serverKey"]}).to_string(),
    ));
    assert_eq!(stopped, json!({"stopped": true, "count": 1}));
    let stopped_again = value_of(mstar_cli::view_serve_stop("{}"));
    assert_eq!(stopped_again, json!({"stopped": true, "count": 0}));

    *mstar_cli::TEST_ENV
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

#[test]
fn mstar_cli_prefers_mstar_harness_and_falls_back_to_mstar() {
    struct TestEnvReset;
    impl Drop for TestEnvReset {
        fn drop(&mut self) {
            *mstar_cli::TEST_ENV
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        }
    }

    let _guard = scratch_lock();
    let _reset = TestEnvReset;
    let dir_a = TempDir::new("mstar-bin-a");
    let dir_b = TempDir::new("mstar-bin-b");

    // Only `mstar` exists in dir_a -> falls back to `mstar`.
    write_script(&dir_a.path, "mstar", "#!/bin/sh\necho from-mstar\n");
    *mstar_cli::TEST_ENV
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(mstar_cli::MstarEnv {
        vars: vec![("PATH".into(), format!("{}:/usr/bin:/bin", dir_a.path.display()))],
    });
    let (ok, out) = run_capture_with_timeout(mstar_cli::command(&["--version"]), 1024, Duration::from_secs(5))
        .expect("fallback command should run");
    assert!(ok);
    assert_eq!(String::from_utf8_lossy(&out).trim(), "from-mstar");

    // Both exist (even with `mstar` earlier in PATH) -> prefers `mstar-harness`.
    write_script(&dir_b.path, "mstar-harness", "#!/bin/sh\necho from-mstar-harness\n");
    *mstar_cli::TEST_ENV
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(mstar_cli::MstarEnv {
        vars: vec![(
            "PATH".into(),
            format!("{}:{}:/usr/bin:/bin", dir_a.path.display(), dir_b.path.display()),
        )],
    });
    let (ok, out) = run_capture_with_timeout(mstar_cli::command(&["--version"]), 1024, Duration::from_secs(5))
        .expect("preferred command should run");
    assert!(ok);
    assert_eq!(String::from_utf8_lossy(&out).trim(), "from-mstar-harness");
}

#[test]
fn start_mstar_watch_includes_runs_subdir_and_emits_events() {
    let dir = TempDir::new("mstar-watch-runs");
    let harness = dir.path.join(".mstar");
    let runs_dir = harness.join("runs").join("r1");
    std::fs::create_dir_all(&runs_dir).unwrap();
    std::fs::create_dir_all(harness.join("notes")).unwrap();
    std::fs::create_dir_all(harness.join("evidence")).unwrap();

    let started = value_of(watch::start_mstar_watch(
        &json!({ "harnessPath": harness.to_str().unwrap() }).to_string(),
    ));
    let watch_id = started["watchId"].as_str().unwrap().to_string();
    let watched = started["watchedSubdirs"].as_array().unwrap();
    assert!(
        watched.iter().any(|item| item.as_str() == Some("runs")),
        "expected runs in watchedSubdirs: {watched:?}"
    );

    std::thread::sleep(Duration::from_millis(150));
    std::fs::write(runs_dir.join("ledger.json"), r#"{"version":1,"id":"r1","status":"active"}"#).unwrap();

    let mut saw_ledger = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let drained = value_of(watch::drain_watch_events(
            &json!({"watchId": watch_id}).to_string(),
        ));
        let events = drained["events"].as_array().unwrap();
        if events.iter().any(|ev| ev["fileName"].as_str() == Some("ledger.json")) {
            saw_ledger = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    let _ = watch::stop_watch(&json!({"watchId": watch_id}).to_string());
    assert!(saw_ledger, "expected notify watcher to observe .mstar/runs/r1/ledger.json within 5s");
}

#[test]
#[ignore = "requires mstar-harness 7.0.0 binary on PATH; run with --ignored"]
fn real_mstar_harness_7_end_to_end_cli_watch_decide_and_dual_serve_isolation() {
    let enriched = enriched_path();
    let has_real_harness = std::env::split_paths(&enriched)
        .any(|dir| dir.join("mstar-harness").is_file());
    assert!(
        has_real_harness,
        "mstar-harness 7.0.0 binary must be installed on PATH when running this ignored E2E test"
    );

    struct ServeCleanup;
    impl Drop for ServeCleanup {
        fn drop(&mut self) {
            let _ = mstar_cli::stop_all();
        }
    }

    fn seed_project(root: &Path, marker: &str, rel_bundle: &str) -> PathBuf {
        let harness = root.join(".mstar");
        let bundle_dir = harness.join("notes").join(rel_bundle);
        std::fs::create_dir_all(harness.join("runs").join("r-active")).unwrap();
        std::fs::create_dir_all(harness.join("runs").join("r-stopped")).unwrap();
        std::fs::create_dir_all(harness.join("evidence")).unwrap();
        std::fs::create_dir_all(&bundle_dir).unwrap();

        std::fs::write(
            harness.join("runs").join("r-active").join("ledger.json"),
            serde_json::to_string(&json!({
                "version": 1,
                "id": "r-active",
                "createdAt": "2026-12-31T00:00:00.000Z",
                "updatedAt": "2026-12-31T00:00:00.000Z",
                "base": "deadbeef",
                "target": "main",
                "mode": "single",
                "plan": "p1",
                "status": "active",
                "archived": null,
                "tracks": [],
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            harness.join("runs").join("r-stopped").join("ledger.json"),
            serde_json::to_string(&json!({
                "version": 1,
                "id": "r-stopped",
                "createdAt": "2026-12-31T00:00:00.000Z",
                "updatedAt": "2026-12-31T00:00:00.000Z",
                "base": "deadbeef",
                "target": "main",
                "mode": "single",
                "plan": "p2",
                "status": "stopped",
                "archived": null,
                "tracks": [],
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(
            bundle_dir.join("goal-contract.md"),
            format!(
                "---\nrevision: r1\nprocess_lang: zh\ndecisions:\n  - key: lock-dir\n    kind: lock\n    title: Lock direction\n    prompt: Lock this direction?\n    status: open\n  - key: pick-one\n    kind: choice\n    title: Pick one option\n    prompt: Which option?\n    status: open\n    options:\n      - id: opt-a\n        label: Option A\n      - id: opt-b\n        label: Option B\n---\n# {marker}\nUnique marker: {marker}\n"
            ),
        )
        .unwrap();
        harness
    }

    fn http_get(
        origin: &str,
        path_and_query: &str,
        cookies: &mut std::collections::BTreeMap<String, String>,
    ) -> (u16, String) {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        let addr = origin.strip_prefix("http://").expect("http origin");
        let mut target = path_and_query.to_string();
        for _ in 0..3 {
            let mut stream = TcpStream::connect(addr).expect("connect loopback view server");
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let cookie_header = if cookies.is_empty() {
                String::new()
            } else {
                let joined = cookies
                    .iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect::<Vec<_>>()
                    .join("; ");
                format!("Cookie: {joined}\r\n")
            };
            let req = format!(
                "GET {target} HTTP/1.1\r\nHost: {addr}\r\n{cookie_header}Connection: close\r\n\r\n"
            );
            stream.write_all(req.as_bytes()).unwrap();
            let mut raw = String::new();
            stream.read_to_string(&mut raw).unwrap();
            let (head, body) = raw.split_once("\r\n\r\n").unwrap_or((raw.as_str(), ""));
            let status_line = head.lines().next().unwrap_or("");
            let code: u16 = status_line
                .split_whitespace()
                .nth(1)
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let mut next_loc: Option<String> = None;
            for line in head.lines().skip(1) {
                if let Some((k, v)) = line.split_once(':') {
                    let key = k.trim().to_ascii_lowercase();
                    let val = v.trim();
                    if key == "set-cookie" {
                        if let Some(pair) = val.split(';').next() {
                            if let Some((ck, cv)) = pair.trim().split_once('=') {
                                cookies.insert(ck.trim().to_string(), cv.trim().to_string());
                            }
                        }
                    } else if key == "location" {
                        next_loc = Some(val.to_string());
                    }
                }
            }
            if matches!(code, 301 | 302 | 303 | 307 | 308) {
                if let Some(loc) = next_loc {
                    target = loc;
                    continue;
                }
            }
            return (code, body.to_string());
        }
        panic!("too many redirects for {path_and_query}");
    }

    let _guard = scratch_lock();
    let _cleanup = ServeCleanup;
    let dir_a = TempDir::new("real-mstar-a");
    let dir_b = TempDir::new("real-mstar-b");
    let rel_a = "2026-12-31/demo-a";
    let rel_b = "2026-12-31/demo-b";
    let bundle_a = format!("notes:{rel_a}");
    let harness_a = seed_project(&dir_a.path, "PROJECT_A_MARKER", rel_a);
    let harness_b = seed_project(&dir_b.path, "PROJECT_B_MARKER", rel_b);

    // 1. Real status snapshot returns runs[] with active run and omits stopped run.
    let snap = value_of(mstar_cli::status_snapshot(
        &json!({ "harnessPath": harness_a.to_str().unwrap() }).to_string(),
    ));
    assert_eq!(snap["supported"], true);
    let runs = snap["data"]["data"]["runs"].as_array().expect("runs array");
    assert!(runs.iter().any(|r| r["id"] == "r-active" && r["status"] == "active"));
    assert!(!runs.iter().any(|r| r["id"] == "r-stopped"));

    // 2. Real start_mstar_watch includes `.mstar/runs/` and observes ledger writes.
    let started_watch = value_of(watch::start_mstar_watch(
        &json!({ "harnessPath": harness_a.to_str().unwrap() }).to_string(),
    ));
    let watch_id = started_watch["watchId"].as_str().unwrap().to_string();
    assert!(
        started_watch["watchedSubdirs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str() == Some("runs"))
    );
    std::thread::sleep(Duration::from_millis(150));
    let watch_run = harness_a.join("runs").join("r-watch");
    std::fs::create_dir_all(&watch_run).unwrap();
    std::fs::write(
        watch_run.join("ledger.json"),
        serde_json::to_string(&json!({
            "version": 1,
            "id": "r-watch",
            "createdAt": "2026-12-31T00:00:00.000Z",
            "updatedAt": "2026-12-31T00:00:00.000Z",
            "base": "deadbeef",
            "target": "main",
            "mode": "single",
            "plan": "p-watch",
            "status": "active",
            "archived": null,
            "tracks": [],
        }))
        .unwrap(),
    )
    .unwrap();
    let mut saw_watch = false;
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let drained = value_of(watch::drain_watch_events(
            &json!({ "watchId": watch_id }).to_string(),
        ));
        if drained["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|ev| ev["fileName"].as_str() == Some("ledger.json"))
        {
            saw_watch = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = watch::stop_watch(&json!({ "watchId": watch_id }).to_string());
    assert!(saw_watch, "real watch did not observe .mstar/runs/r-watch/ledger.json");

    // 3. Real fallback shape: view list + view decisions --pending.
    let list = value_of(mstar_cli::view_list(
        &json!({ "harnessPath": harness_a.to_str().unwrap() }).to_string(),
    ));
    let bundles = list["data"]["data"]["bundles"].as_array().expect("bundles");
    assert!(bundles.iter().any(|b| b["bundleId"] == bundle_a && b["deeplinkPath"] == format!("/p/notes/{rel_a}")));

    let decs = value_of(mstar_cli::view_decisions(
        &json!({ "harnessPath": harness_a.to_str().unwrap(), "pending": true }).to_string(),
    ));
    assert!(decs["data"]["data"]["decisions"].as_array().unwrap().len() >= 2);
    assert_eq!(decs["data"]["data"]["records"], json!([]));

    // 4. Real view decide: lock forbids --option, succeeds without --option; choice + supersedes.
    assert!(mstar_cli::view_decide(
        &json!({
            "harnessPath": harness_a.to_str().unwrap(),
            "bundle": bundle_a,
            "key": "lock-dir",
            "revision": "r1",
            "action": "lock-direction",
            "option": "lock-direction",
            "humanConfirmed": true,
            "source": "owner_click",
        })
        .to_string(),
    )
    .is_err());

    let lock_ok = value_of(mstar_cli::view_decide(
        &json!({
            "harnessPath": harness_a.to_str().unwrap(),
            "bundle": bundle_a,
            "key": "lock-dir",
            "revision": "r1",
            "action": "lock-direction",
            "humanConfirmed": true,
            "source": "owner_click",
        })
        .to_string(),
    ));
    assert_eq!(lock_ok["data"]["data"]["receipt"]["action"], "lock-direction");

    let choice_1 = value_of(mstar_cli::view_decide(
        &json!({
            "harnessPath": harness_a.to_str().unwrap(),
            "bundle": bundle_a,
            "key": "pick-one",
            "revision": "r1",
            "action": "select",
            "option": "opt-a",
            "humanConfirmed": true,
            "source": "owner_click",
        })
        .to_string(),
    ));
    let first_id = choice_1["data"]["data"]["receipt"]["decisionId"]
        .as_str()
        .expect("decisionId")
        .to_string();

    // Missing supersedes must fail on revision of active receipt.
    assert!(mstar_cli::view_decide(
        &json!({
            "harnessPath": harness_a.to_str().unwrap(),
            "bundle": bundle_a,
            "key": "pick-one",
            "revision": "r1",
            "action": "select",
            "option": "opt-b",
            "humanConfirmed": true,
            "source": "owner_click",
        })
        .to_string(),
    )
    .is_err());

    let choice_2 = value_of(mstar_cli::view_decide(
        &json!({
            "harnessPath": harness_a.to_str().unwrap(),
            "bundle": bundle_a,
            "key": "pick-one",
            "revision": "r1",
            "action": "select",
            "option": "opt-b",
            "supersedes": first_id,
            "humanConfirmed": true,
            "source": "owner_click",
        })
        .to_string(),
    ));
    assert_eq!(choice_2["data"]["data"]["receipt"]["selectedOption"], "opt-b");

    // 5. Real dual view serve isolation + HTTP 200 on /p/notes/... vs HTTP 404 on /p/f1/n1.
    let srv_a = value_of(mstar_cli::view_serve_start(
        &json!({ "harnessPath": harness_a.to_str().unwrap(), "lang": "zh" }).to_string(),
    ));
    let srv_b = value_of(mstar_cli::view_serve_start(
        &json!({ "harnessPath": harness_b.to_str().unwrap(), "lang": "zh" }).to_string(),
    ));
    assert_ne!(srv_a["serverKey"], srv_b["serverKey"]);
    assert_ne!(srv_a["origin"], srv_b["origin"]);

    let origin_a = srv_a["origin"].as_str().unwrap();
    let token_a = srv_a["token"].as_str().unwrap();
    let origin_b = srv_b["origin"].as_str().unwrap();
    let token_b = srv_b["token"].as_str().unwrap();

    let mut cookies_a = std::collections::BTreeMap::new();
    let (code_a, _) = http_get(
        origin_a,
        &format!("/p/notes/{rel_a}?token={token_a}"),
        &mut cookies_a,
    );
    assert_eq!(code_a, 200, "expected 200 on valid /p/notes path");
    let (code_packets_a, packets_a) = http_get(origin_a, "/api/packets", &mut cookies_a);
    assert_eq!(code_packets_a, 200, "expected 200 on /api/packets for Project A");
    assert!(packets_a.contains("demo-a"), "expected Project A bundle in /api/packets: {packets_a}");
    assert!(!packets_a.contains("demo-b"), "Project A must not leak Project B bundle");

    let (code_invalid, _) = http_get(origin_a, "/p/f1/n1", &mut cookies_a);
    assert!(
        code_invalid == 403 || code_invalid == 404,
        "expected 403 or 404 on invalid /p/f1/n1 path, got {code_invalid}"
    );

    let mut cookies_b = std::collections::BTreeMap::new();
    let (code_b, _) = http_get(
        origin_b,
        &format!("/p/notes/{rel_b}?token={token_b}"),
        &mut cookies_b,
    );
    assert_eq!(code_b, 200, "expected 200 on valid Project B /p/notes path");
    let (code_packets_b, packets_b) = http_get(origin_b, "/api/packets", &mut cookies_b);
    assert_eq!(code_packets_b, 200, "expected 200 on /api/packets for Project B");
    assert!(packets_b.contains("demo-b"), "expected Project B bundle in /api/packets: {packets_b}");
    assert!(!packets_b.contains("demo-a"), "Project B must not leak Project A bundle");

    let stopped_a = value_of(mstar_cli::view_serve_stop(
        &json!({ "serverKey": srv_a["serverKey"] }).to_string(),
    ));
    let stopped_b = value_of(mstar_cli::view_serve_stop(
        &json!({ "serverKey": srv_b["serverKey"] }).to_string(),
    ));
    assert_eq!(stopped_a["count"], 1);
    assert_eq!(stopped_b["count"], 1);
}

#[test]
fn events_validation_and_clean_stop() {
    assert_eq!(events::clamp_max_buffer(None), Ok(256));
    assert_eq!(events::clamp_max_buffer(Some(&json!(4))), Ok(16));
    assert_eq!(events::clamp_max_buffer(Some(&json!(10_000))), Ok(4096));
    assert_eq!(events::clamp_max_buffer(Some(&json!("x"))), Err(Code::InvalidInput));

    assert_eq!(
        code_of(events::start_hc_events(&json!({"factoryId": "../bad"}).to_string())),
        "INVALID_INPUT"
    );
    assert_eq!(
        code_of(events::start_hc_events(&json!({"terminal": "-t1"}).to_string())),
        "INVALID_INPUT"
    );
    assert_eq!(
        code_of(events::drain_hc_events(&json!({"subscriptionId": "ev_missing"}).to_string())),
        "INVALID_INPUT"
    );
    assert_eq!(
        value_of(events::stop_hc_events(&json!({"subscriptionId": "ev_missing"}).to_string())),
        json!({"stopped": true, "count": 0})
    );

    let (_lock, dir, _env, core) = scratch_begin();
    let Some(_core) = core else {
        eprintln!("skipping events scratch-hc test: hc is not installed");
        return;
    };

    let started = value_of(events::start_hc_events(
        &json!({"factoryId": "f1", "maxBuffer": 32}).to_string(),
    ));
    let sub_id = started["subscriptionId"].as_str().unwrap().to_string();
    assert_eq!(started["maxBuffer"], 32);

    // Spawn and remove a labeled worker to trigger live events and exercise get_worker/rm_worker.
    let mut labels = valid_labels();
    labels["session_role"] = json!("orche");
    let label_pairs = hc::validated_labels(&labels).unwrap();
    let run = hc::run_bg(
        &dir,
        "ev-test",
        &label_pairs,
        true,
        None,
        &["/bin/sleep".to_string(), "600".to_string()],
    )
    .unwrap();
    let addr = run["address"].as_str().unwrap().to_string();

    let info = value_of(hc::get_worker(
        &json!({"address": addr, "expectedFactoryId": "f1"}).to_string(),
    ));
    assert_eq!(info["address"], addr.as_str());
    assert_eq!(info["state"], "live");
    assert_eq!(info["shellFallback"], false);
    assert_eq!(info["labels"]["session_role"], "orche");
    assert_eq!(
        code_of(hc::get_worker(
            &json!({"address": addr, "expectedFactoryId": "f2"}).to_string()
        )),
        "LABEL_MISMATCH"
    );

    let mut saw_event = false;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        let drained = value_of(events::drain_hc_events(
            &json!({"subscriptionId": sub_id}).to_string(),
        ));
        if !drained["events"].as_array().unwrap().is_empty() {
            saw_event = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(saw_event, "expected at least one hc event for labeled terminal");

    let killed = value_of(hc::kill(
        &json!({
            "address": addr,
            "expectedFactoryId": "f1",
            "expectedCellId": "c1",
            "expectedDispatchId": "o1/c1/1",
        })
        .to_string(),
    ));
    assert_eq!(killed["killed"], true);

    let removed = value_of(hc::rm_worker(
        &json!({
            "address": addr,
            "expectedFactoryId": "f1",
            "expectedCellId": "c1",
            "expectedDispatchId": "o1/c1/1",
        })
        .to_string(),
    ));
    assert_eq!(removed, json!({"removed": true}));

    let stopped = value_of(events::stop_hc_events(
        &json!({"subscriptionId": sub_id}).to_string(),
    ));
    assert_eq!(stopped, json!({"stopped": true, "count": 1}));
    assert_eq!(events::stop_all(), 0);
}
