//! CP-2 tests: multi-machine `hc` observation, terminal detail and Herdr control.

use serde_json::json;

use super::*;

#[test]
fn list_all_hc_terminals_returns_machines_and_remote_terminals() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("hc-all-terminals");
    let bin = dir.path.join("bin");
    let args_file = dir.path.join("args.txt");
    let script = format!(
        r#"#!/bin/sh
printf '%s\n' "$@" > "{}"
printf '%s\n' '{{"hidden_finished":2,"machines":[{{"name":"local-mini","state":"connected"}},{{"name":"gcp-vps","state":"connected"}}],"terminals":[{{"address":"t2fb","agent":"omp","cwd":"/repo","exit_code":0,"name":"mf-worker","parent":null,"reason":"done","state":"finished","status":"done","turn":3,"where":"gcp-vps","rows":40}},{{"address":"local-mini/t4c","agent":"codex","cwd":"/w","exit_code":null,"name":"orche","parent":"t2fb","reason":null,"state":"live","status":"working","turn":1,"where":"local-mini"}},{{"name":"no-address"}}]}}'
"#,
        args_file.display()
    );
    write_script(&bin, "hc", &script);
    let _path = EnrichedPathOverride::set(bin.as_os_str().to_os_string());
    let value = value_of(hc::list_all_hc_terminals());
    assert_eq!(
        value["machines"],
        json!([
            {"name": "local-mini", "state": "connected"},
            {"name": "gcp-vps", "state": "connected"}
        ])
    );
    let terminals = value["terminals"].as_array().unwrap();
    assert_eq!(terminals.len(), 2);
    assert_eq!(
        terminals[0],
        json!({
            "address": "t2fb",
            "agent": "omp",
            "cwd": "/repo",
            "exit_code": 0,
            "name": "mf-worker",
            "parent": null,
            "reason": "done",
            "state": "finished",
            "status": "done",
            "turn": 3,
            "where": "gcp-vps"
        })
    );
    assert_eq!(terminals[1]["address"], "local-mini/t4c");
    assert_eq!(terminals[1]["status"], "working");
    assert_eq!(terminals[1]["where"], "local-mini");
    assert_eq!(
        std::fs::read_to_string(&args_file).unwrap(),
        "ls\n--all\n--json\n"
    );
}

#[test]
fn list_all_hc_terminals_maps_error_codes() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("hc-all-errors");
    let empty = dir.path.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    {
        let _path = EnrichedPathOverride::set(empty.as_os_str().to_os_string());
        assert_eq!(code_of(hc::list_all_hc_terminals()), "HC_NOT_INSTALLED");
    }

    let bin = dir.path.join("bin");
    let cases = [
        (
            "#!/bin/sh\nprintf '%s\\n' '{\"error\":{\"kind\":\"boom\"}}' >&2\nexit 1\n",
            "HC_UNAVAILABLE",
        ),
        ("#!/bin/sh\nprintf '%s\\n' 'not-json'\n", "HC_UNAVAILABLE"),
        (
            "#!/bin/sh\nprintf '%s\\n' '{\"terminals\":[]}'\n",
            "HC_UNAVAILABLE",
        ),
    ];
    for (body, expected) in cases {
        write_script(&bin, "hc", body);
        let _path = EnrichedPathOverride::set(bin.as_os_str().to_os_string());
        assert_eq!(code_of(hc::list_all_hc_terminals()), expected);
    }

    write_script(&bin, "hc", "#!/bin/sh\nexec /bin/sleep 30\n");
    {
        let _timeout = TimeoutOverride::set(Duration::from_millis(1500));
        let _path = EnrichedPathOverride::set(bin.as_os_str().to_os_string());
        assert_eq!(code_of(hc::list_all_hc_terminals()), "TIMEOUT");
    }
}

#[test]
fn get_hc_terminal_detail_returns_fields_and_validates_address() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("hc-detail");
    let empty = dir.path.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    let overlong = "a".repeat(129);
    {
        let _path = EnrichedPathOverride::set(empty.as_os_str().to_os_string());
        for bad in ["", "-t1", "t 1", "t\n1", overlong.as_str()] {
            assert_eq!(
                code_of(hc::get_hc_terminal_detail(bad)),
                "INVALID_INPUT",
                "{bad:?}"
            );
        }
    }

    let bin = dir.path.join("bin");
    let args_file = dir.path.join("args.txt");
    let detail_script = format!(
        r#"#!/bin/sh
printf '%s\n' "$@" > "{}"
printf '%s\n' '{{"address":"local-mini/t4c","created_ms":1700000000000,"finished_ms":null,"status_ms":1700000000001,"foreground":{{"argv":["omp"],"cwd":"/w","name":"omp","pid":42}},"labels":{{"factory_id":"f1","herdr.space":"mindcore","herdr.tab":"tab-2","herdr.seen":"1","where":"local-mini"}},"keep":true,"title":"worker"}}'
"#,
        args_file.display()
    );
    write_script(&bin, "hc", &detail_script);
    let _path = EnrichedPathOverride::set(bin.as_os_str().to_os_string());
    let detail = value_of(hc::get_hc_terminal_detail("local-mini/t4c"));
    assert_eq!(
        detail,
        json!({
            "address": "local-mini/t4c",
            "created_ms": 1700000000000_i64,
            "finished_ms": null,
            "status_ms": 1700000000001_i64,
            "foreground": {"argv": ["omp"], "cwd": "/w", "name": "omp", "pid": 42},
            "labels": {
                "factory_id": "f1",
                "herdr.space": "mindcore",
                "herdr.tab": "tab-2",
                "herdr.seen": "1",
                "where": "local-mini"
            },
            "keep": true,
            "title": "worker"
        })
    );
    assert_eq!(
        std::fs::read_to_string(&args_file).unwrap(),
        "get\nlocal-mini/t4c\n--json\n"
    );

    write_script(
        &bin,
        "hc",
        "#!/bin/sh\nprintf '%s\\n' '{\"address\":\"local-mini/t4c\",\"state\":\"live\"}'\n",
    );
    let sparse = value_of(hc::get_hc_terminal_detail("local-mini/t4c"));
    assert_eq!(
        sparse,
        json!({
            "address": "local-mini/t4c",
            "created_ms": null,
            "finished_ms": null,
            "status_ms": null,
            "foreground": null,
            "labels": {},
            "keep": null,
            "title": null
        })
    );

    write_script(
        &bin,
        "hc",
        "#!/bin/sh\nprintf '%s\\n' '{\"error\":{\"kind\":\"not_found\"}}' >&2\nexit 1\n",
    );
    assert_eq!(
        code_of(hc::get_hc_terminal_detail("local-mini/t4c")),
        "WORKER_NOT_FOUND"
    );
    write_script(&bin, "hc", "#!/bin/sh\nexit 1\n");
    assert_eq!(
        code_of(hc::get_hc_terminal_detail("local-mini/t4c")),
        "HC_UNAVAILABLE"
    );
}

#[test]
fn herdr_focus_invokes_closed_argv_and_maps_failures() {
    let _lock = SCRATCH.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let dir = TempDir::new("herdr-focus");
    let bin = dir.path.join("bin");
    let args_file = dir.path.join("args.txt");
    write_script(
        &bin,
        "herdr-app",
        &format!(
            "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"{}\"\n",
            args_file.display()
        ),
    );
    {
        let _path = EnrichedPathOverride::set(bin.as_os_str().to_os_string());
        assert_eq!(
            value_of(herdr::herdr_focus("local-mini/t4c")),
            json!({"focused": true, "address": "local-mini/t4c"})
        );
        assert_eq!(
            std::fs::read_to_string(&args_file).unwrap(),
            "do\nagent.focus\n--terminal\nlocal-mini/t4c\n"
        );

        std::fs::remove_file(&args_file).unwrap();
        for bad in ["", "-t1", "t 1", "t\n1"] {
            assert_eq!(code_of(herdr::herdr_focus(bad)), "INVALID_INPUT", "{bad:?}");
        }
        assert!(
            !args_file.exists(),
            "invalid address must not invoke herdr-app"
        );

        write_script(&bin, "herdr-app", "#!/bin/sh\nexit 1\n");
        assert_eq!(code_of(herdr::herdr_focus("t7")), "HERDR_UNAVAILABLE");

        write_script(&bin, "herdr-app", "#!/bin/sh\nexec /bin/sleep 30\n");
        let _timeout = TimeoutOverride::set(Duration::from_millis(1500));
        assert_eq!(code_of(herdr::herdr_focus("t7")), "TIMEOUT");
    }

    let empty = dir.path.join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    let _empty_path = EnrichedPathOverride::set(empty.as_os_str().to_os_string());
    assert_eq!(
        code_of(herdr::herdr_focus("local-mini/t4c")),
        "HERDR_NOT_INSTALLED"
    );
}

#[test]
fn list_herdr_templates_reads_only_regular_markdown_sorted() {
    let dir = TempDir::new("herdr-templates");
    let templates = dir.path.join("home/.config/herdr-core/templates");
    std::fs::create_dir_all(&templates).unwrap();
    std::fs::write(templates.join("b.md"), "# B\n").unwrap();
    std::fs::write(templates.join("a.md"), "# A\n").unwrap();
    std::fs::write(templates.join("notes.txt"), "ignore").unwrap();
    std::fs::write(templates.join("README"), "ignore").unwrap();
    std::fs::create_dir_all(templates.join("folder.md")).unwrap();
    let outside = dir.path.join("outside.md");
    std::fs::write(&outside, "# SECRET\n").unwrap();
    std::os::unix::fs::symlink(&outside, templates.join("escape.md")).unwrap();
    std::fs::write(templates.join("big.md"), vec![b'x'; 256 * 1024 + 1]).unwrap();
    std::fs::write(templates.join("max.md"), vec![b'y'; 256 * 1024]).unwrap();

    let value = value_of(herdr::list_herdr_templates_in(&templates));
    let list = value["templates"].as_array().unwrap();
    let names: Vec<&str> = list
        .iter()
        .map(|item| item["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, vec!["a.md", "b.md", "max.md"]);
    assert_eq!(list[0]["content"], "# A\n");
    assert_eq!(list[1]["content"], "# B\n");
    assert_eq!(list[2]["content"].as_str().unwrap().len(), 256 * 1024);
    for item in list {
        assert!(!item["content"].as_str().unwrap().contains("SECRET"));
    }
}

#[test]
fn list_herdr_templates_handles_missing_dir_symlink_root_and_home() {
    let dir = TempDir::new("herdr-templates-edge");
    let home = dir.path.join("home");
    std::fs::create_dir_all(&home).unwrap();
    assert_eq!(
        value_of(herdr::list_herdr_templates_in_home(Some(home.as_os_str()))),
        json!({"templates": []})
    );

    let outside = dir.path.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    std::fs::write(outside.join("secret.md"), "# SECRET\n").unwrap();
    let config = home.join(".config/herdr-core");
    std::fs::create_dir_all(&config).unwrap();
    std::os::unix::fs::symlink(&outside, config.join("templates")).unwrap();
    assert_eq!(
        code_of(herdr::list_herdr_templates_in_home(Some(home.as_os_str()))),
        "PATH_OUTSIDE_ANCHOR"
    );
    assert_eq!(code_of(herdr::list_herdr_templates_in_home(None)), "IO_FAILED");
    assert_eq!(
        code_of(herdr::list_herdr_templates_in_home(Some(
            std::ffi::OsStr::new("relative")
        ))),
        "IO_FAILED"
    );
}

#[test]
fn list_herdr_templates_rejects_symlinked_anchor_ancestors() {
    let dir = TempDir::new("herdr-templates-ancestors");
    let outside = dir.path.join("outside");
    std::fs::create_dir_all(outside.join("config/herdr-core/templates")).unwrap();
    std::fs::write(
        outside.join("config/herdr-core/templates/secret.md"),
        "# SECRET\n",
    )
    .unwrap();
    std::fs::create_dir_all(outside.join("templates")).unwrap();
    std::fs::write(outside.join("templates/secret.md"), "# SECRET\n").unwrap();

    let home_config = dir.path.join("home-config");
    std::fs::create_dir_all(&home_config).unwrap();
    std::os::unix::fs::symlink(outside.join("config"), home_config.join(".config")).unwrap();
    assert_eq!(
        code_of(herdr::list_herdr_templates_in_home(Some(
            home_config.as_os_str()
        ))),
        "PATH_OUTSIDE_ANCHOR"
    );

    let home_core = dir.path.join("home-core");
    std::fs::create_dir_all(home_core.join(".config")).unwrap();
    std::os::unix::fs::symlink(&outside, home_core.join(".config/herdr-core")).unwrap();
    assert_eq!(
        code_of(herdr::list_herdr_templates_in_home(Some(
            home_core.as_os_str()
        ))),
        "PATH_OUTSIDE_ANCHOR"
    );
}

#[test]
fn list_herdr_templates_caps_file_count_in_filename_order() {
    let dir = TempDir::new("herdr-templates-cap");
    let templates = dir.path.join("templates");
    std::fs::create_dir_all(&templates).unwrap();
    for index in 0..70 {
        std::fs::write(
            templates.join(format!("t{index:02}.md")),
            format!("body {index}"),
        )
        .unwrap();
    }
    let value = value_of(herdr::list_herdr_templates_in(&templates));
    let list = value["templates"].as_array().unwrap();
    assert_eq!(list.len(), 64);
    assert_eq!(list[0]["name"], "t00.md");
    assert_eq!(list[63]["name"], "t63.md");
    assert_eq!(list[63]["content"], "body 63");
}
