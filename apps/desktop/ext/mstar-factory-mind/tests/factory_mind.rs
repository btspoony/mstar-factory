use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use mstar_factory_mind::{
    build_app, init_for_tests, run_factory_mind_ask, Connection, ContextBundle, Synthesis,
    Synthesizer, TOOL_NAME,
};
use mindcore_runtime::{OpenMode, SpiError};
use serde_json::{json, Value};
use tempfile::TempDir;

struct StubSynth;

impl Synthesizer for StubSynth {
    fn synthesize(&self, question: &str, context: &ContextBundle) -> Result<Synthesis, SpiError> {
        let cited = context
            .citations
            .first()
            .and_then(|c| c.get("id"))
            .and_then(Value::as_str)
            .map(|id| vec![id.to_owned()])
            .unwrap_or_default();
        Ok(Synthesis {
            answer: format!("stub answer to: {question}"),
            cited_ids: cited,
        })
    }
}

fn fixture() -> (TempDir, Connection) {
    let dir = TempDir::new().expect("tempdir");
    let root = dir.path().join("authority");
    let conn = Connection {
        authority_root: root,
        journal_dir: None,
        tenant: "mstar-factory".to_owned(),
        mind_id: "factory:test".to_owned(),
        principal_id: "factory:test".to_owned(),
    };
    init_for_tests(&conn, "subj_test").expect("init fixture mind");
    (dir, conn)
}

fn args_for(conn: &Connection, question: &str) -> Value {
    json!({
        "question": question,
        "authority_root": conn.authority_root.display().to_string(),
        "tenant": conn.tenant,
        "mind_id": conn.mind_id,
        "principal_id": conn.principal_id,
    })
}

// --- unit tests: builder, schema, env parsing, mode auto, per-call close, honesty ---

#[test]
fn builder_registers_factory_mind_ask_with_schema() {
    let app = build_app(std::sync::Arc::new(StubSynth));
    assert_eq!(app.server_name(), "mstar-factory-mind");
    assert_eq!(app.server_version(), env!("CARGO_PKG_VERSION"));
    assert_eq!(app.mcp_command(), "mstar-factory-mind");
    let registry = app.tool_registry();
    let tool = registry
        .iter()
        .find(|tool| tool.name == TOOL_NAME)
        .expect("factory_mind_ask registered");
    assert_eq!(tool.input_schema["required"], json!(["question"]));
    assert_eq!(tool.input_schema["properties"]["question"]["type"], "string");
    assert!(!tool.admin_only);
    // Built-in tools remain advertised.
    assert!(registry.iter().any(|tool| tool.name == "mind_frame"));
    assert!(registry.iter().any(|tool| tool.name == "mind_recall_context"));
}

#[test]
fn synthesis_payload_sends_m1_rules_and_never_the_m0_mind_id_as_rules() {
    let context = ContextBundle {
        frame: json!({
            "m0": "mind:factory-alpha",
            "m1": [{"entry_id": "k1", "collection": "rules", "section_id": "s1", "body": "ALWAYS-RUN-TARGETED-TESTS"}],
            "m1_proc": [{"entry_id": "k2", "collection": "rules", "body": "NEVER-COMMIT-SECRETS"}],
        }),
        recall: json!({}),
        search: json!({}),
        citations: vec![json!({"id": "knowledge:rules:k1", "source": "frame"})],
    };
    let payload = mstar_factory_mind::synthesis_payload("which rule applies?", &context);
    let rules_text = payload["frame_rules"].to_string();
    assert!(rules_text.contains("ALWAYS-RUN-TARGETED-TESTS"), "m1 rule body: {rules_text}");
    assert!(rules_text.contains("NEVER-COMMIT-SECRETS"), "m1_proc rule body: {rules_text}");
    assert!(!rules_text.contains("mind:factory-alpha"), "m0 Mind id must not be sent as rules: {rules_text}");
    assert_eq!(payload["question"], "which rule applies?");
    assert_eq!(payload["citations"][0]["id"], "knowledge:rules:k1");
}

#[test]
fn connection_resolution_prefers_explicit_arguments() {
    let args = json!({
        "authority_root": "/tmp/a",
        "tenant": "acme",
        "mind_id": "mind_1",
        "principal_id": "p1",
    });
    let conn = Connection::resolve(&args).expect("resolved");
    assert_eq!(conn.tenant, "acme");
    assert_eq!(conn.mind_id, "mind_1");
    assert_eq!(conn.principal_id, "p1");
    let config = conn.mind_config();
    assert_eq!(config.mode, OpenMode::Auto);
    assert!(config.journal_dir.is_none());
    assert!(!config.allow_admin_writes);
}

#[test]
fn connection_resolution_rejects_bad_tenant_and_missing_question() {
    let bad_tenant = json!({
        "authority_root": "/tmp/a",
        "tenant": "Bad Tenant",
        "mind_id": "m",
        "principal_id": "p",
    });
    let err = Connection::resolve(&bad_tenant).expect_err("bad tenant");
    assert_eq!(err.code, "INVALID_INPUT");

    let (dir, conn) = fixture();
    let _ = dir;
    let err = run_factory_mind_ask(&json!({"authority_root": conn.authority_root}), &StubSynth)
        .expect_err("missing question");
    assert_eq!(err.code, "INVALID_INPUT");
}

#[test]
fn per_call_auto_open_and_close_allows_repeated_calls() {
    let (dir, conn) = fixture();
    let _ = dir;
    for round in 0..3 {
        let value = run_factory_mind_ask(&args_for(&conn, &format!("q{round}")), &StubSynth)
            .expect("ask succeeds");
        assert_eq!(value["mode"], "auto");
        assert_eq!(value["opened_per_call"], true);
        assert_eq!(value["closed"], true);
        assert_eq!(value["mind_id"], conn.mind_id);
        assert!(value["answer"].as_str().expect("answer").contains(&format!("q{round}")));
    }
}

#[test]
fn failure_to_open_is_honest_structured_error() {
    let dir = TempDir::new().expect("tempdir");
    let conn = Connection {
        authority_root: dir.path().join("missing"),
        journal_dir: None,
        tenant: "mstar-factory".to_owned(),
        mind_id: "factory:missing".to_owned(),
        principal_id: "p".to_owned(),
    };
    let err = run_factory_mind_ask(&args_for(&conn, "anything"), &StubSynth)
        .expect_err("uninitialized authority is an error");
    assert!(!err.message.is_empty());
    assert_ne!(err.code, "INTERNAL_ERROR");
}

#[test]
fn citations_are_returned_and_unknown_ids_are_dropped() {
    struct CitesUnknown;
    impl Synthesizer for CitesUnknown {
        fn synthesize(
            &self,
            _question: &str,
            _context: &ContextBundle,
        ) -> Result<Synthesis, SpiError> {
            Ok(Synthesis {
                answer: "fabricated".to_owned(),
                cited_ids: vec!["does-not-exist".to_owned()],
            })
        }
    }
    let (dir, conn) = fixture();
    let _ = dir;
    let value = run_factory_mind_ask(&args_for(&conn, "q"), &CitesUnknown).expect("ask");
    assert_eq!(value["citations"], json!([]));
}

#[test]
fn reasoner_errors_are_structured_not_success() {
    struct Failing;
    impl Synthesizer for Failing {
        fn synthesize(
            &self,
            _question: &str,
            _context: &ContextBundle,
        ) -> Result<Synthesis, SpiError> {
            Err(SpiError::ReasonerFailed(
                "HARNESS_UNAVAILABLE: no installed harness supports structured reasoning".to_owned(),
            ))
        }
    }
    let (dir, conn) = fixture();
    let _ = dir;
    let err = run_factory_mind_ask(&args_for(&conn, "q"), &Failing).expect_err("honest failure");
    assert_eq!(err.code, "REASONER_FAILED");
    assert!(err.message.contains("HARNESS_UNAVAILABLE"));
}

// --- stdio MCP integration tests against the built binary ---

fn spawn_mcp(conn: &Connection, extra_args: &[&str], envs: &[(&str, &str)]) -> Child {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_mstar-factory-mind"));
    cmd.arg("--mode").arg("auto");
    for arg in extra_args {
        cmd.arg(arg);
    }
    cmd.arg("mcp")
        .env_remove("MSTAR_FACTORY_MIND_HARNESS")
        .env("MINDCORE_AUTHORITY_ROOT", &conn.authority_root)
        .env("MINDCORE_TENANT", &conn.tenant)
        .env("MINDCORE_MIND_ID", &conn.mind_id)
        .env("MINDCORE_PRINCIPAL_ID", &conn.principal_id)
        .env_remove("MINDCORE_JOURNAL_DIR")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in envs {
        cmd.env(key, value);
    }
    cmd.spawn().expect("spawn mstar-factory-mind")
}

fn send(stdin: &mut ChildStdin, value: &Value) {
    writeln!(stdin, "{}", serde_json::to_string(value).expect("json")).expect("write request");
    stdin.flush().expect("flush");
}

fn recv(reader: &mut BufReader<ChildStdout>) -> Value {
    let mut line = String::new();
    reader.read_line(&mut line).expect("read response");
    assert!(!line.trim().is_empty(), "server closed stdout without a response");
    serde_json::from_str(&line).expect("json-rpc response")
}

fn write_fake_harness(dir: &Path) -> std::path::PathBuf {
    let path = dir.join("fake-omp");
    std::fs::write(
        &path,
        "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{\"type\":\"tool_execution_end\",\"toolName\":\"yield\",\"isError\":false,\"result\":{\"details\":{\"status\":\"success\",\"data\":{\"answer\":\"stub harness answer\",\"cited_ids\":[]}}}}' '{\"type\":\"agent_end\"}'\n",
    )
    .expect("write fake harness");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("chmod");
    }
    path
}

#[test]
fn stdio_mcp_exposes_tools_and_returns_structured_receipt() {
    let (dir, conn) = fixture();
    let harness = write_fake_harness(dir.path());
    let mut child = spawn_mcp(&conn, &[], &[("MSTAR_FACTORY_MIND_HARNESS", harness.to_str().unwrap())]);
    let mut stdin = child.stdin.take().expect("stdin");
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));

    send(&mut stdin, &json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}
    }));
    let init = recv(&mut reader);
    assert_eq!(init["result"]["serverInfo"]["name"], "mstar-factory-mind");

    send(&mut stdin, &json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}));
    let list = recv(&mut reader);
    let names: Vec<&str> = list["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    assert!(names.contains(&TOOL_NAME), "tools: {names:?}");
    assert!(names.contains(&"mind_frame"));

    send(&mut stdin, &json!({
        "jsonrpc": "2.0", "id": 3, "method": "tools/call",
        "params": {"name": TOOL_NAME, "arguments": {"question": "What does this project remember?"}}
    }));
    let call = recv(&mut reader);
    assert_eq!(call["result"]["isError"], false, "call: {call:?}");
    let payload: Value = serde_json::from_str(
        call["result"]["content"][0]["text"].as_str().expect("text"),
    )
    .expect("structured payload");
    assert_eq!(payload["mode"], "auto");
    assert_eq!(payload["closed"], true);
    assert_eq!(payload["answer"], "stub harness answer");
    assert!(payload["citations"].is_array());

    drop(stdin);
    let status = child.wait().expect("child exit");
    assert!(status.success(), "exit status: {status:?}");
}

#[test]
fn stdio_mcp_reports_honest_structured_error_without_harness() {
    let (dir, conn) = fixture();
    let _ = dir;
    let mut child = spawn_mcp(
        &conn,
        &[],
        &[
            ("HOME", "/nonexistent-test-home"),
            ("PATH", "/nonexistent-test-bin"),
        ],
    );
    let mut stdin = child.stdin.take().expect("stdin");
    let mut reader = BufReader::new(child.stdout.take().expect("stdout"));
    send(&mut stdin, &json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}
    }));
    let _ = recv(&mut reader);
    send(&mut stdin, &json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/call",
        "params": {"name": TOOL_NAME, "arguments": {"question": "Anything?"}}
    }));
    let call = recv(&mut reader);
    let text = call["result"]["content"][0]["text"].as_str().expect("text");
    let payload: Value = serde_json::from_str(text).expect("error envelope");
    // A missing authority root or an unavailable harness both yield an honest structured error,
    // never a fabricated answer.
    assert_ne!(call["result"]["isError"], false, "call: {call:?}");
    assert!(payload.get("code").is_some(), "payload: {payload:?}");
    assert!(!text.contains("READ_ONLY_SECONDARY"), "text: {text}");
    drop(stdin);
    let status = child.wait().expect("child exit");
    assert!(status.success(), "exit status: {status:?}");
}

#[test]
fn two_concurrent_stdio_processes_see_no_read_only_secondary_and_leave_no_children() {
    let (dir, conn) = fixture();
    let harness = write_fake_harness(dir.path());
    let harness_arg = harness.to_str().unwrap().to_owned();
    let mut children = Vec::new();
    for id in 0..2u32 {
        let mut child = spawn_mcp(
            &conn,
            &[],
            &[
                ("MSTAR_FACTORY_MIND_HARNESS", harness_arg.as_str()),
                ("MSTAR_FACTORY_MIND_CONCURRENCY_ID", &id.to_string()),
            ],
        );
        let mut stdin = child.stdin.take().expect("stdin");
        let mut reader = BufReader::new(child.stdout.take().expect("stdout"));
        send(&mut stdin, &json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}}
        }));
        let _ = recv(&mut reader);
        send(&mut stdin, &json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": {"name": TOOL_NAME, "arguments": {"question": "concurrent question"}}
        }));
        children.push((child, stdin, reader));
    }
    let mut texts = Vec::new();
    for (mut child, stdin, mut reader) in children {
        let call = recv(&mut reader);
        texts.push(call["result"]["content"][0]["text"].as_str().expect("text").to_owned());
        drop(stdin);
        let status = child.wait().expect("child exit");
        assert!(status.success(), "exit status: {status:?}");
    }
    for text in &texts {
        assert!(!text.contains("READ_ONLY_SECONDARY"), "text: {text}");
    }
    // No residual fake-harness child survives: the harness path is unique to this test.
    let ps = Command::new("pgrep")
        .args(["-f", &harness_arg])
        .output()
        .expect("pgrep");
    assert!(
        !ps.status.success(),
        "residual harness processes: {}",
        String::from_utf8_lossy(&ps.stdout)
    );
}

#[test]
fn stdio_cli_reports_version_and_skill_without_starting_server() {
    let out = Command::new(env!("CARGO_BIN_EXE_mstar-factory-mind"))
        .arg("--version")
        .output()
        .expect("version");
    assert!(out.status.success());
    let text = String::from_utf8_lossy(&out.stdout);
    assert!(text.contains("0.4.0"), "version output: {text}");
    let skill = Command::new(env!("CARGO_BIN_EXE_mstar-factory-mind"))
        .arg("--skill")
        .output()
        .expect("skill");
    assert!(skill.status.success());
    let skill_text = String::from_utf8_lossy(&skill.stdout);
    assert!(skill_text.contains("factory_mind_ask"), "skill mentions custom tool");
}
