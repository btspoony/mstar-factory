//! CP-3 tests: unfiltered `hc events` snapshots and the external terminal boundary.

use std::io::BufReader;

use serde_json::json;

use super::*;

fn with_bin<T>(bin: &Path, f: impl FnOnce() -> T) -> T {
    let _timeout = TimeoutOverride::set(Duration::from_secs(5));
    let _path = EnrichedPathOverride::set(bin.as_os_str().to_os_string());
    f()
}

fn hc_bin(dir: &Path, body: &str) -> PathBuf {
    let bin = dir.join("bin");
    write_script(&bin, "hc", body);
    bin
}

fn args_of(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

fn wait_args(path: &Path, expected: &str) {
    let matched = wait_for(Duration::from_secs(2), || {
        std::fs::read_to_string(path).ok().as_deref() == Some(expected)
    });
    assert!(matched, "argv mismatch: expected {expected:?}, got {:?}", std::fs::read_to_string(path));
}

#[test]
fn events_unfiltered_validates_and_records_argv() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("events-unfiltered");
    let _env = HcEnvGuard::install(&dir.path);
    let args_file = dir.path.join("args.txt");
    let script = format!(
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nprintf '%s\\n' '{{}}\n'\n",
        args_file.display()
    );
    let bin = hc_bin(&dir.path, &script);

    with_bin(&bin, || {
        for bad in [json!({"unfiltered": "yes"}), json!({"unfiltered": 1}), json!({"unfiltered": []})] {
            assert_eq!(code_of(events::start_hc_events(&bad.to_string())), "INVALID_INPUT", "{bad}");
        }

        let started = value_of(events::start_hc_events(&json!({}).to_string()));
        wait_args(&args_file, "events\n--json\n--label\nowner_app=mstar-factory\n");
        events::stop_hc_events(&json!({"subscriptionId": started["subscriptionId"]}).to_string()).unwrap();

        let _ = std::fs::remove_file(&args_file);
        let started = value_of(events::start_hc_events(&json!({"unfiltered": false, "factoryId": "f1"}).to_string()));
        wait_args(&args_file, "events\n--json\n--label\nowner_app=mstar-factory\n--label\nfactory_id=f1\n");
        events::stop_hc_events(&json!({"subscriptionId": started["subscriptionId"]}).to_string()).unwrap();

        let _ = std::fs::remove_file(&args_file);
        let started = value_of(events::start_hc_events(
            &json!({"unfiltered": true, "factoryId": "f1", "terminal": "t1"}).to_string(),
        ));
        wait_args(&args_file, "events\n--json\n--label\nfactory_id=f1\n--terminal\nt1\n");
        events::stop_hc_events(&json!({"subscriptionId": started["subscriptionId"]}).to_string()).unwrap();

        let _ = std::fs::remove_file(&args_file);
        let started = value_of(events::start_hc_events(&json!({"unfiltered": true}).to_string()));
        wait_args(&args_file, "events\n--json\n");
        events::stop_hc_events(&json!({"subscriptionId": started["subscriptionId"]}).to_string()).unwrap();
    });
}

#[test]
fn read_bounded_line_accepts_large_snapshot_and_drops_oversized() {
    let mut snapshot = b"{\"type\":\"snapshot\",\"pad\":\"".to_vec();
    snapshot.extend(std::iter::repeat_n(b'x', 2 * 1024 * 1024 + 512 * 1024));
    snapshot.extend_from_slice(b"\"}\n");
    let mut reader = BufReader::new(&snapshot[..]);
    let mut buf = Vec::new();
    assert_eq!(events::read_bounded_line(&mut reader, &mut buf).unwrap(), Some(false));
    assert!(buf.len() > 2 * 1024 * 1024);

    let mut oversized = vec![b'x'; 4 * 1024 * 1024 + 1];
    oversized.push(b'\n');
    let mut reader = BufReader::new(&oversized[..]);
    let mut buf = Vec::new();
    assert_eq!(events::read_bounded_line(&mut reader, &mut buf).unwrap(), Some(true));
    assert!(buf.is_empty());
}

#[test]
fn unfiltered_subscription_keeps_large_snapshot_and_counts_oversized_lines() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("events-large");

    let mut snapshot = b"{\"type\":\"snapshot\",\"pad\":\"".to_vec();
    snapshot.extend(std::iter::repeat_n(b'x', 2 * 1024 * 1024 + 512 * 1024));
    snapshot.extend_from_slice(b"\"}\n");
    let snapshot_file = dir.path.join("snapshot.jsonl");
    std::fs::write(&snapshot_file, &snapshot).unwrap();
    let bin = hc_bin(
        &dir.path,
        &format!("#!/bin/sh\n/bin/cat \"{}\"\n", snapshot_file.display()),
    );
    let started = with_bin(&bin, || {
        value_of(events::start_hc_events(&json!({"unfiltered": true}).to_string()))
    });
    let sub_id = started["subscriptionId"].as_str().unwrap().to_string();
    let mut saw_snapshot = false;
    let mut dropped = 0;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        let drained = value_of(events::drain_hc_events(&json!({"subscriptionId": sub_id}).to_string()));
        dropped += drained["dropped"].as_u64().unwrap();
        if drained["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "snapshot")
        {
            saw_snapshot = true;
        }
        if drained["closed"] == true {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(saw_snapshot, "2.5 MiB snapshot line should be delivered");
    assert_eq!(dropped, 0, "snapshot line must not be dropped");
    events::stop_hc_events(&json!({"subscriptionId": sub_id}).to_string()).ok();

    let mut oversized = vec![b'x'; 4 * 1024 * 1024 + 1];
    oversized.push(b'\n');
    oversized.extend_from_slice(b"{\"type\":\"small\"}\n");
    let oversized_file = dir.path.join("oversized.jsonl");
    std::fs::write(&oversized_file, &oversized).unwrap();
    let bin = hc_bin(
        &dir.path,
        &format!("#!/bin/sh\n/bin/cat \"{}\"\n", oversized_file.display()),
    );
    let started = with_bin(&bin, || {
        value_of(events::start_hc_events(&json!({"unfiltered": true}).to_string()))
    });
    let sub_id = started["subscriptionId"].as_str().unwrap().to_string();
    let mut dropped = 0;
    let mut saw_small = false;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        let drained = value_of(events::drain_hc_events(&json!({"subscriptionId": sub_id}).to_string()));
        dropped += drained["dropped"].as_u64().unwrap();
        if drained["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|event| event["type"] == "small")
        {
            saw_small = true;
        }
        if drained["closed"] == true {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(saw_small, "line after oversized must still be delivered");
    assert_eq!(dropped, 1, "oversized line must be counted as dropped");
}

#[test]
fn read_hc_terminal_tail_defaults_clamps_and_maps_errors() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("hc-tail");
    let args_file = dir.path.join("args.txt");
    let bin = hc_bin(
        &dir.path,
        &format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nprintf '%s\\n' '{{\"text\":\"tail-text\"}}'\n",
            args_file.display()
        ),
    );
    with_bin(&bin, || {
        let value = value_of(hc::read_hc_terminal_tail(&json!({"address": "t7"}).to_string()));
        assert_eq!(value, json!({"address": "t7", "text": "tail-text"}));
        assert_eq!(args_of(&args_file), "read\nt7\n--lines\n120\n--json\n");

        value_of(hc::read_hc_terminal_tail(&json!({"address": "machine/t7", "lines": 200}).to_string()));
        assert_eq!(args_of(&args_file), "read\nmachine/t7\n--lines\n200\n--json\n");

        value_of(hc::read_hc_terminal_tail(&json!({"address": "t7", "lines": 201}).to_string()));
        assert_eq!(args_of(&args_file), "read\nt7\n--lines\n200\n--json\n");

        for bad in [
            json!({"address": "t7", "lines": 0}),
            json!({"address": "t7", "lines": -1}),
            json!({"address": "t7", "lines": "x"}),
            json!({"address": "t7", "lines": 1.5}),
            json!({"address": "", "lines": 5}),
            json!({"address": "-t7", "lines": 5}),
        ] {
            assert_eq!(code_of(hc::read_hc_terminal_tail(&bad.to_string())), "INVALID_INPUT", "{bad}");
        }
    });

    let bin = hc_bin(&dir.path, "#!/bin/sh\nprintf '%s\\n' '{\"error\":{\"kind\":\"not_found\"}}' >&2\nexit 1\n");
    assert_eq!(
        with_bin(&bin, || code_of(hc::read_hc_terminal_tail(&json!({"address": "t7"}).to_string()))),
        "WORKER_NOT_FOUND"
    );
    let bin = hc_bin(&dir.path, "#!/bin/sh\nexit 1\n");
    assert_eq!(
        with_bin(&bin, || code_of(hc::read_hc_terminal_tail(&json!({"address": "t7"}).to_string()))),
        "HC_UNAVAILABLE"
    );
    let bin = hc_bin(&dir.path, "#!/bin/sh\nprintf '%s\\n' '{}'\n");
    assert_eq!(
        with_bin(&bin, || code_of(hc::read_hc_terminal_tail(&json!({"address": "t7"}).to_string()))),
        "HC_UNAVAILABLE"
    );
    let empty = dir.path.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    assert_eq!(
        with_bin(&empty, || code_of(hc::read_hc_terminal_tail(&json!({"address": "t7"}).to_string()))),
        "HC_NOT_INSTALLED"
    );
}

#[test]
fn read_hc_terminal_tail_uses_the_four_mebibyte_bound() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("hc-tail-bounds");
    let large_text = "a".repeat(70 * 1024);
    let large_file = dir.path.join("large.json");
    std::fs::write(&large_file, json!({"text": large_text}).to_string()).unwrap();
    let bin = hc_bin(
        &dir.path,
        &format!("#!/bin/sh\n/bin/cat \"{}\"\n", large_file.display()),
    );
    with_bin(&bin, || {
        let value = value_of(hc::read_hc_terminal_tail(&json!({"address": "t7"}).to_string()));
        assert_eq!(value["text"].as_str().unwrap().len(), 70 * 1024);
    });

    let oversized_text = "a".repeat(4 * 1024 * 1024);
    let oversized_file = dir.path.join("oversized.json");
    std::fs::write(&oversized_file, json!({"text": oversized_text}).to_string()).unwrap();
    let bin = hc_bin(
        &dir.path,
        &format!("#!/bin/sh\n/bin/cat \"{}\"\n", oversized_file.display()),
    );
    assert_eq!(
        with_bin(&bin, || code_of(hc::read_hc_terminal_tail(&json!({"address": "t7"}).to_string()))),
        "OUTPUT_TRUNCATED"
    );
}

#[test]
fn set_hc_terminal_labels_whitelists_labels_and_records_argv() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("hc-labels");
    let args_file = dir.path.join("args.txt");
    let bin = hc_bin(
        &dir.path,
        &format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\nprintf '%s\\n' '{{\"address\":\"t7\"}}'\n",
            args_file.display()
        ),
    );
    with_bin(&bin, || {
        let value = value_of(hc::set_hc_terminal_labels(
            &json!({"address": "t7", "labels": {"mstar.duty": "review", "mstar.alias": "worker-a"}}).to_string(),
        ));
        assert_eq!(
            value,
            json!({"address": "t7", "labels": {"mstar.alias": "worker-a", "mstar.duty": "review"}})
        );
        assert_eq!(
            args_of(&args_file),
            "label\nt7\nmstar.alias=worker-a\nmstar.duty=review\n--json\n"
        );

        let value = value_of(hc::set_hc_terminal_labels(
            &json!({"address": "machine/t7", "labels": {"mstar.alias": "ops"}}).to_string(),
        ));
        assert_eq!(value, json!({"address": "machine/t7", "labels": {"mstar.alias": "ops"}}));
        assert_eq!(args_of(&args_file), "label\nmachine/t7\nmstar.alias=ops\n--json\n");

        let exact_alias = "a".repeat(64);
        let value = value_of(hc::set_hc_terminal_labels(
            &json!({"address": "t7", "labels": {"mstar.alias": exact_alias}}).to_string(),
        ));
        assert_eq!(value, json!({"address": "t7", "labels": {"mstar.alias": exact_alias}}));
        assert_eq!(args_of(&args_file), format!("label\nt7\nmstar.alias={exact_alias}\n--json\n"));
        let exact_duty = "d".repeat(200);
        let value = value_of(hc::set_hc_terminal_labels(
            &json!({"address": "t7", "labels": {"mstar.duty": exact_duty}}).to_string(),
        ));
        assert_eq!(value, json!({"address": "t7", "labels": {"mstar.duty": exact_duty}}));
        assert_eq!(args_of(&args_file), format!("label\nt7\nmstar.duty={exact_duty}\n--json\n"));

        let _ = std::fs::remove_file(&args_file);
        let long_alias = "a".repeat(65);
        let long_duty = "d".repeat(201);
        for labels in [
            json!({}),
            json!("not-an-object"),
            json!({"factory_id": "f1"}),
            json!({"owner_app": "mstar-factory"}),
            json!({"herdr.space": "x"}),
            json!({"mstar.alias": ""}),
            json!({"mstar.alias": long_alias}),
            json!({"mstar.duty": long_duty}),
            json!({"mstar.alias": "a\nb"}),
            json!({"mstar.duty": "a\u{1}b"}),
            json!({"mstar.alias": 5}),
        ] {
            assert_eq!(
                code_of(hc::set_hc_terminal_labels(&json!({"address": "t7", "labels": labels}).to_string())),
                "LABEL_INVALID",
                "{labels}"
            );
            assert!(!args_file.exists(), "rejected labels invoked hc: {labels}");
        }
        assert_eq!(
            code_of(hc::set_hc_terminal_labels(&json!({"labels": {"mstar.alias": "a"}}).to_string())),
            "INVALID_INPUT"
        );
        assert_eq!(
            code_of(hc::set_hc_terminal_labels(&json!({"address": "-t7", "labels": {"mstar.alias": "a"}}).to_string())),
            "INVALID_INPUT"
        );
        assert!(!args_file.exists(), "invalid input invoked hc");
    });

    let bin = hc_bin(&dir.path, "#!/bin/sh\nprintf '%s\\n' '{\"error\":{\"kind\":\"not_found\"}}' >&2\nexit 1\n");
    assert_eq!(
        with_bin(&bin, || code_of(hc::set_hc_terminal_labels(
            &json!({"address": "t7", "labels": {"mstar.alias": "a"}}).to_string()
        ))),
        "WORKER_NOT_FOUND"
    );
    let bin = hc_bin(&dir.path, "#!/bin/sh\nexit 1\n");
    assert_eq!(
        with_bin(&bin, || code_of(hc::set_hc_terminal_labels(
            &json!({"address": "t7", "labels": {"mstar.alias": "a"}}).to_string()
        ))),
        "HC_UNAVAILABLE"
    );
    let empty = dir.path.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    assert_eq!(
        with_bin(&empty, || code_of(hc::set_hc_terminal_labels(
            &json!({"address": "t7", "labels": {"mstar.alias": "a"}}).to_string()
        ))),
        "HC_NOT_INSTALLED"
    );
}

#[test]
fn send_to_adopted_terminal_requires_live_expected_identity_then_sends() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("hc-adopted-send");
    let log_file = dir.path.join("log.txt");
    let get_body_file = dir.path.join("get.json");
    std::fs::write(&get_body_file, "").unwrap();
    let script = format!(
        r#"#!/bin/sh
printf '%s\n' "cmd=$1" "$@" >> "{}"
if [ "$1" = "get" ]; then
  /bin/cat "{}"
  echo
  exit 0
fi
printf '%s\n' '{{"started":true,"status":"idle","turn":2}}'
"#,
        log_file.display(),
        get_body_file.display()
    );
    let bin = hc_bin(&dir.path, &script);
    let write_get = |body: Value| {
        std::fs::write(&get_body_file, body.to_string()).unwrap();
        std::fs::write(&log_file, "").unwrap();
    };

    with_bin(&bin, || {
        // syncHcLabels=false: live cwd matches, no mstar.alias label.
        write_get(json!({"state": "live", "cwd": "/repo/live", "labels": {"owner_app": "mstar-factory"}}));
        let sent = value_of(hc::send_to_adopted_terminal(
            &json!({"address": "machine/t9", "text": "hello there", "expectedCwd": "/repo/live"}).to_string(),
        ));
        assert_eq!(sent, json!({"sent": true, "started": true, "status": "idle", "turn": 2}));
        assert_eq!(
            args_of(&log_file),
            "cmd=get\nget\nmachine/t9\n--json\ncmd=send\nsend\nmachine/t9\n--json\n--\nhello there\n"
        );

        // Sync enabled: exact alias and cwd match.
        write_get(json!({"state": "live", "cwd": "/repo/live", "labels": {"mstar.alias": "ops"}}));
        let sent = value_of(hc::send_to_adopted_terminal(
            &json!({
                "address": "t9",
                "text": "later",
                "onlyIfStatus": "working",
                "expectedAlias": "ops",
                "expectedCwd": "/repo/live",
            })
            .to_string(),
        ));
        assert_eq!(sent["sent"], true);
        assert_eq!(
            args_of(&log_file),
            "cmd=get\nget\nt9\n--json\ncmd=send\nsend\nt9\n--json\n--if\nworking\n--\nlater\n"
        );

        for labels in [json!({}), json!({"mstar.alias": "other"})] {
            write_get(json!({"state": "live", "cwd": "/repo/live", "labels": labels}));
            assert_eq!(
                code_of(hc::send_to_adopted_terminal(
                    &json!({"address": "t9", "text": "hi", "expectedAlias": "ops"}).to_string()
                )),
                "LABEL_MISMATCH",
                "{labels}"
            );
            let log = args_of(&log_file);
            assert!(log.starts_with("cmd=get\n"), "expected only hc get: {log}");
            assert!(!log.contains("cmd=send"), "mismatched alias must not receive hc send: {log}");
        }

        for body in [
            json!({"state": "live", "cwd": "/repo/other", "labels": {}}),
            json!({"state": "live", "labels": {}}),
        ] {
            write_get(body.clone());
            assert_eq!(
                code_of(hc::send_to_adopted_terminal(
                    &json!({"address": "t9", "text": "hi", "expectedCwd": "/repo/live"}).to_string()
                )),
                "LABEL_MISMATCH",
                "{body}"
            );
            let log = args_of(&log_file);
            assert!(log.starts_with("cmd=get\n"), "expected only hc get: {log}");
            assert!(!log.contains("cmd=send"), "mismatched cwd must not receive hc send: {log}");
        }

        for body in [
            json!({"state": "finished", "cwd": "/repo/live", "labels": {"mstar.alias": "ops"}}),
            json!({"cwd": "/repo/live", "labels": {"mstar.alias": "ops"}}),
        ] {
            write_get(body.clone());
            assert_eq!(
                code_of(hc::send_to_adopted_terminal(
                    &json!({"address": "t9", "text": "hi", "expectedCwd": "/repo/live"}).to_string()
                )),
                "WORKER_NOT_FOUND",
                "{body}"
            );
            let log = args_of(&log_file);
            assert!(!log.contains("cmd=send"), "non-live terminal must not receive hc send: {log}");
        }

        for request in [
            json!({"address": "t9", "text": "hi"}),
            json!({"address": "t9", "text": "hi", "expectedAlias": null}),
            json!({"address": "t9", "text": "hi", "expectedAlias": "", "expectedCwd": ""}),
        ] {
            write_get(json!({"state": "live", "cwd": "/repo/live", "labels": {"mstar.alias": "ops"}}));
            assert_eq!(
                code_of(hc::send_to_adopted_terminal(&request.to_string())),
                "INVALID_INPUT",
                "{request}"
            );
            assert_eq!(args_of(&log_file), "", "invalid request must not call hc: {request}");
        }

        for request in [
            json!({"address": "t9", "text": "hi", "expectedAlias": "a".repeat(65)}),
            json!({"address": "t9", "text": "hi", "expectedAlias": "a\nb"}),
            json!({"address": "t9", "text": "hi", "expectedCwd": "a".repeat(4097)}),
            json!({"address": "t9", "text": "hi", "expectedCwd": "a\u{1}b"}),
            json!({"address": "t9", "text": "hi", "expectedCwd": 7}),
        ] {
            write_get(json!({"state": "live", "cwd": "/repo/live", "labels": {"mstar.alias": "ops"}}));
            assert_eq!(
                code_of(hc::send_to_adopted_terminal(&request.to_string())),
                "INVALID_INPUT",
                "{request}"
            );
            assert_eq!(args_of(&log_file), "", "invalid request must not call hc: {request}");
        }
    });

    let bin = hc_bin(&dir.path, "#!/bin/sh\nexit 1\n");
    let live_cwd = json!({"address": "t9", "text": "hi", "expectedCwd": "/repo/live"});
    with_bin(&bin, || {
        assert_eq!(code_of(hc::send_to_adopted_terminal(&live_cwd.to_string())), "HC_UNAVAILABLE");
    });
    let bin = hc_bin(&dir.path, "#!/bin/sh\nprintf '%s\\n' '{\"error\":{\"kind\":\"not_found\"}}' >&2\nexit 1\n");
    with_bin(&bin, || {
        assert_eq!(code_of(hc::send_to_adopted_terminal(&live_cwd.to_string())), "WORKER_NOT_FOUND");
    });
    let empty = dir.path.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    with_bin(&empty, || {
        assert_eq!(code_of(hc::send_to_adopted_terminal(&live_cwd.to_string())), "HC_NOT_INSTALLED");
        assert_eq!(
            code_of(hc::send_to_adopted_terminal(
                &json!({"address": "t9", "text": "", "expectedCwd": "/repo/live"}).to_string()
            )),
            "INVALID_INPUT"
        );
        assert_eq!(
            code_of(hc::send_to_adopted_terminal(
                &json!({"address": "t9", "text": "hi", "onlyIfStatus": "busy", "expectedCwd": "/repo/live"}).to_string()
            )),
            "INVALID_INPUT"
        );
        assert_eq!(
            code_of(hc::send_to_adopted_terminal(
                &json!({"address": "-t9", "text": "hi", "expectedCwd": "/repo/live"}).to_string()
            )),
            "INVALID_INPUT"
        );
        assert_eq!(
            code_of(hc::send_to_adopted_terminal(
                &json!({"address": "t9", "text": "a".repeat(LIMIT_SEND + 1), "expectedCwd": "/repo/live"}).to_string()
            )),
            "OUTPUT_TRUNCATED"
        );
    });
}

#[test]
fn send_to_worker_requires_seven_labels_and_refuses_mismatch() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("hc-send-worker");
    let log_file = dir.path.join("log.txt");
    let get_body_file = dir.path.join("get.json");
    std::fs::write(
        &get_body_file,
        json!({"labels": {
            "factory_id": "f1",
            "order_id": "o1",
            "cell_id": "c1",
            "dispatch_id": "o1/c1/1",
            "session_role": "worker",
            "attempt_no": "1",
            "owner_app": "mstar-factory",
        }})
        .to_string(),
    )
    .unwrap();
    let script = format!(
        r#"#!/bin/sh
printf '%s\n' "cmd=$1" "$@" >> "{}"
if [ "$1" = "get" ]; then
  /bin/cat "{}"
  echo
  exit 0
fi
printf '%s\n' '{{"started":true,"status":"working","turn":3}}'
"#,
        log_file.display(),
        get_body_file.display()
    );
    let bin = hc_bin(&dir.path, &script);
    with_bin(&bin, || {
        let sent = value_of(hc::send(
            &json!({
                "address": "t9",
                "expectedFactoryId": "f1",
                "expectedDispatchId": "o1/c1/1",
                "text": "hi",
            })
            .to_string(),
        ));
        assert_eq!(sent, json!({"sent": true, "started": true, "status": "working", "turn": 3}));
        assert_eq!(
            args_of(&log_file),
            "cmd=get\nget\nt9\n--json\ncmd=send\nsend\nt9\n--json\n--\nhi\n"
        );

        for request in [
            json!({"address": "t9", "expectedFactoryId": "f2", "expectedDispatchId": "o1/c1/1", "text": "nope"}),
            json!({"address": "t9", "expectedFactoryId": "f1", "expectedDispatchId": "o1/c1/2", "text": "nope"}),
        ] {
            std::fs::write(&log_file, "").unwrap();
            assert_eq!(code_of(hc::send(&request.to_string())), "LABEL_MISMATCH", "{request}");
            let log = args_of(&log_file);
            assert!(!log.contains("cmd=send"), "mismatched labels must not receive hc send: {log}");
        }
    });
}

#[test]
fn module_exposes_new_hc_boundary_methods() {
    assert_eq!(
        err_code(&block_on(FactoryExec::read_hc_terminal_tail(json!({"address": "-bad"}).to_string()))),
        "INVALID_INPUT"
    );
    assert_eq!(
        err_code(&block_on(FactoryExec::set_hc_terminal_labels(
            json!({"address": "t1", "labels": {"factory_id": "f1"}}).to_string()
        ))),
        "LABEL_INVALID"
    );
    assert_eq!(
        err_code(&block_on(FactoryExec::send_to_adopted_terminal(
            json!({"address": "t1", "text": ""}).to_string()
        ))),
        "INVALID_INPUT"
    );
    assert_eq!(
        err_code(&block_on(FactoryExec::send_to_adopted_terminal(
            json!({"address": "t1", "text": "hi"}).to_string()
        ))),
        "INVALID_INPUT"
    );
}
