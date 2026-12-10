//! The coordinator's tests: a fake Hub, real child processes and throwaway app bundles.
//!
//! They are integration-shaped on purpose — the coordinator's job is what the filesystem, a
//! listener and a rollback helper do — so each test drives a real temp bundle under a temp
//! support directory and never the developer's own app.

use std::{
    fs,
    io::Read,
    net::TcpListener,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread::JoinHandle,
};

use super::*;

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("mstar-updater-{name}-{}", unique_stamp()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

/// A bundle shaped like the packaged app: `Contents/Info.plist` and one executable.
fn app_at(root: &Path, version: &str, build: u64) -> PathBuf {
    let app = root.join("Morning Star Factory.app");
    fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
    fs::write(app.join("Contents/MacOS/mstar-factory"), "#!/bin/sh\nexit 0\n").unwrap();
    write_version(&app, version, build);
    app
}

fn write_version(app: &Path, version: &str, build: u64) {
    let plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleShortVersionString</key><string>{version}</string>
<key>CFBundleVersion</key><string>{build}</string>
</dict></plist>
"#
    );
    fs::write(app.join("Contents/Info.plist"), plist).unwrap();
}

fn locator(root: &Path, app: &Path) -> Locator {
    let support = root.join("support");
    Locator {
        hub_state: support.join("hub-state"),
        support,
        app: app.to_path_buf(),
    }
}

/// Production bounds, shortened: a two-second helper patience keeps the suite quick.
fn limits() -> Limits {
    Limits {
        http: Duration::from_secs(1),
        drain: Duration::from_secs(10),
        settle: Duration::from_secs(10),
        restore: 2,
        relaunch: false,
    }
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("timed out waiting for {what}");
}

/// A Hub that answers `/health` and `/status` in this process: enough for every deferral, which
/// is decided before any pid is trusted.
struct FakeHub {
    port: u16,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl FakeHub {
    fn start(status: Value) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let body = status.to_string();
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let thread = std::thread::spawn(move || {
            while !flag.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream
                            .set_read_timeout(Some(Duration::from_millis(500)))
                            .unwrap();
                        let mut request = [0u8; 256];
                        let read = stream.read(&mut request).unwrap_or(0);
                        let line = String::from_utf8_lossy(&request[..read]);
                        let answer = if line.contains("/health") {
                            r#"{"ok":true}"#.to_owned()
                        } else {
                            body.clone()
                        };
                        let _ = write!(
                            stream,
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
                            answer.len()
                        );
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(5)),
                }
            }
        });
        Self {
            port,
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for FakeHub {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// A Hub in this process, its control files where the coordinator reads them.
fn fake_hub(locator: &Locator, status: Value) -> FakeHub {
    let hub = FakeHub::start(status);
    fs::create_dir_all(&locator.hub_state).unwrap();
    fs::write(locator.hub_state.join("hub.port"), format!("{}\n", hub.port)).unwrap();
    hub
}

/// The fake Hub the drain test needs: a process of its own, holding the port, which the SIGINT
/// ends — so the recorded pid, `lsof`'s answer and the port's closure are all real.
fn spawn_hub_child(locator: &Locator) -> Child {
    fs::create_dir_all(&locator.hub_state).unwrap();
    let child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "coordinator::tests::hub_child",
            "--ignored",
            "--nocapture",
        ])
        .env("MSTAR_UPDATER_HUB_CHILD", &locator.hub_state)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_for("the fake Hub's port file", || {
        locator.hub_state.join("hub.port").exists()
    });
    child
}

#[test]
#[ignore = "the drain test re-runs this binary as its fake Hub"]
fn hub_child() {
    let Ok(dir) = std::env::var("MSTAR_UPDATER_HUB_CHILD") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    fs::write(dir.join("hub.port"), format!("{port}\n")).unwrap();
    fs::write(dir.join("hub.pid"), format!("{}\n", std::process::id())).unwrap();
    // A plain SIGINT ends this process: no handler is installed, so the default action applies.
    for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        let mut request = [0u8; 256];
        let read = stream.read(&mut request).unwrap_or(0);
        let line = String::from_utf8_lossy(&request[..read]);
        let answer = if line.contains("/health") {
            r#"{"ok":true}"#
        } else {
            r#"{"factories":[],"cells":[],"pending":[]}"#
        };
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
            answer.len()
        );
    }
}

fn marker(locator: &Locator, app: &Path, target: Option<&str>) -> Value {
    json!({
        "target": target,
        "previousVersion": "0.0.9",
        "previousBuild": 1,
        "app": app.to_string_lossy(),
        "backup": locator.backups().join("1-1-Morning Star Factory.app").to_string_lossy(),
        "health": locator.health().to_string_lossy(),
        "helper": Value::Null,
    })
}

// --- The release lock ---------------------------------------------------------------

#[test]
fn release_lock_is_the_hub_lock() {
    let lock = release_lock().unwrap();
    assert_eq!(lock["appVersion"], "0.1.0");
    assert_eq!(lock["node"], "24.23.0");
    assert_eq!(lock["dsh"], "0.2.3-alpha.3");
    let file: Value = serde_json::from_str(RELEASE_LOCK).unwrap();
    assert_eq!(lock["appVersion"], file["appVersion"]);
    assert_eq!(lock["node"], file["node"]);
    assert_eq!(lock["dsh"], file["dsh"]);
}

// --- Deferral -----------------------------------------------------------------------

#[test]
fn active_cell_defers_before_any_side_effect() {
    let root = temp("active-cell");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    let _hub = fake_hub(
        &locator,
        json!({ "factories": [], "cells": [{ "id": "c1", "state": "QUEUED" }], "pending": [] }),
    );

    let answer = prepare(&locator, &limits(), Some("0.1.0".to_owned()));

    assert_eq!(answer["status"], "deferred");
    assert_eq!(answer["code"], "HUB_ACTIVE_WORK");
    assert!(!locator.updates().exists(), "no backup, marker or helper");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn pending_landing_defers() {
    let root = temp("pending-landing");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    let _hub = fake_hub(
        &locator,
        json!({
            "factories": [],
            "cells": [],
            "pending": [{ "factoryId": "f1", "cellId": "c1", "residue": "worktree" }],
        }),
    );

    let answer = prepare(&locator, &limits(), Some("0.1.0".to_owned()));

    assert_eq!(answer["status"], "deferred");
    assert_eq!(answer["reason"], "the Hub has 0 active cell(s) and 1 pending landing(s)");
    assert!(!locator.updates().exists());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a_shipped_cell_is_not_active_work() {
    let root = temp("shipped-cell");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    let _hub = fake_hub(
        &locator,
        json!({ "factories": [], "cells": [{ "id": "c1", "state": "SHIPPED" }], "pending": [] }),
    );

    let status = hub_status(&locator, &limits());

    assert_eq!(status["reachable"], true);
    assert_eq!(status["activeCells"], 0, "{status}");
    assert_eq!(status["pendingLandings"], 0);
    let _ = fs::remove_dir_all(&root);
}

// --- The drain ----------------------------------------------------------------------

#[test]
fn idle_hub_is_signalled_and_the_update_prepares() {
    let root = temp("drain");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    let mut child = spawn_hub_child(&locator);
    let port: u16 = fs::read_to_string(locator.hub_state.join("hub.port"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(!port_closed(port), "the fake Hub holds its port");

    let answer = prepare(&locator, &limits(), Some("0.1.0".to_owned()));

    assert_eq!(answer["status"], "prepared", "{answer}");
    assert!(port_closed(port), "the drain waited for the port");
    assert!(
        child.try_wait().unwrap().is_some(),
        "the SIGINT ended the recorded pid"
    );
    let marker = read_json(&locator.marker()).unwrap().unwrap();
    assert_eq!(marker["target"], "0.1.0");
    assert_eq!(marker["previousVersion"], "0.0.9");
    let backup = PathBuf::from(marker["backup"].as_str().unwrap());
    assert!(backup.starts_with(locator.backups()), "the backup is anchored");
    assert_eq!(
        bundle_version(&backup).unwrap(),
        ("0.0.9".to_owned(), 1),
        "the backup is the app the install replaces"
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a_hub_whose_pid_is_not_the_listener_is_refused() {
    let root = temp("unverified-hub");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    let mut child = spawn_hub_child(&locator);
    // A pid that answers nothing: the port belongs to the child, the file to this test.
    fs::write(
        locator.hub_state.join("hub.pid"),
        format!("{}\n", std::process::id()),
    )
    .unwrap();

    let status = hub_status(&locator, &limits());
    assert_eq!(status["code"], "HUB_CONTROL_UNVERIFIED", "{status}");
    assert_eq!(status["pid"], Value::Null, "an unverified pid is not reported");

    let answer = prepare(&locator, &limits(), Some("0.1.0".to_owned()));

    assert_eq!(answer["status"], "unavailable");
    assert_eq!(answer["code"], "HUB_CONTROL_UNVERIFIED");
    assert!(!locator.updates().exists(), "no backup after a refused drain");
    assert!(
        child.try_wait().unwrap().is_none(),
        "a pair that does not agree is never signalled"
    );
    let _ = child.kill();
    let _ = child.wait();
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a_stale_pair_is_not_trusted() {
    let root = temp("stale-pair");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    fs::create_dir_all(&locator.hub_state).unwrap();
    // A port nothing listens on, and a pid that must never be trusted beside it.
    let port = {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.local_addr().unwrap().port()
    };
    fs::write(locator.hub_state.join("hub.port"), format!("{port}\n")).unwrap();
    fs::write(locator.hub_state.join("hub.pid"), "1\n").unwrap();

    let status = hub_status(&locator, &limits());

    assert_eq!(status["status"], "ok");
    assert_eq!(status["reachable"], false);
    assert_eq!(status["pid"], Value::Null, "an unreachable Hub has no trusted pid");
    assert_eq!(status["port"], port);
    let answer = prepare(&locator, &limits(), None);
    assert_eq!(answer["status"], "prepared", "{answer}");
    let _ = fs::remove_dir_all(&root);
}

// --- Backup, settlement and rollback -------------------------------------------------

#[test]
fn a_healthy_update_clears_the_rollback_state() {
    let root = temp("healthy");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);

    let answer = prepare(&locator, &limits(), Some("0.1.0".to_owned()));
    assert_eq!(answer["status"], "prepared", "{answer}");
    let marker = read_json(&locator.marker()).unwrap().unwrap();
    let backup = PathBuf::from(marker["backup"].as_str().unwrap());
    assert!(backup.starts_with(locator.backups()));
    assert!(backup.is_dir(), "the app was copied before the install");
    let helper = marker["helper"].as_u64().unwrap() as u32;
    assert!(alive(helper), "the helper waits for the new app");
    assert_eq!(update_status(&locator)["status"], "pending");

    // The install replaced the app; the new version mounts and settles it.
    write_version(&app, "0.1.0", 2);
    let settled = complete(&locator, &limits());

    assert_eq!(settled["status"], "cleared", "{settled}");
    assert!(!locator.marker().exists());
    assert!(!locator.health().exists());
    assert!(!backup.exists(), "the settled backup is removed");
    assert!(!alive(helper), "the helper exited on the health file");
    assert_eq!(update_status(&locator)["status"], "idle");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a_failed_start_restores_the_previous_app() {
    let root = temp("rollback");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    let answer = prepare(&locator, &limits(), Some("0.1.0".to_owned()));
    assert_eq!(answer["status"], "prepared", "{answer}");

    // The install landed the new app, which never reports health.
    write_version(&app, "0.1.0", 2);
    wait_for("the rollback record", || locator.rollback().exists());

    let rollback = read_json(&locator.rollback()).unwrap().unwrap();
    assert_eq!(rollback["restored"], true, "{rollback}");
    assert_eq!(bundle_version(&app).unwrap(), ("0.0.9".to_owned(), 1));
    let failed = PathBuf::from(rollback["failedCopy"].as_str().unwrap());
    assert!(failed.is_dir(), "the failed app is kept, not deleted");
    assert_eq!(bundle_version(&failed).unwrap(), ("0.1.0".to_owned(), 2));
    assert!(
        failed.join("Contents/MacOS/mstar-factory").is_file(),
        "nothing was removed recursively"
    );
    let status = update_status(&locator);
    assert_eq!(status["status"], "pending", "the marker still reports the attempt");
    assert_eq!(status["failedCopy"], rollback["failedCopy"]);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn settlement_refuses_an_app_it_did_not_install() {
    let root = temp("mismatch");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    private_dir(&locator.updates()).unwrap();
    write_json(&locator.marker(), &marker(&locator, &app, Some("0.1.0"))).unwrap();

    let refused = complete(&locator, &limits());

    assert_eq!(refused["status"], "unavailable");
    assert_eq!(refused["code"], "PENDING_TARGET_MISMATCH");
    assert!(locator.marker().exists(), "the rollback path survives a refusal");
    assert!(!locator.health().exists(), "an old app never reports health");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn settlement_refuses_another_app_s_pending_update() {
    let root = temp("other-app");
    let app = app_at(&root, "0.1.0", 2);
    let locator = locator(&root, &app);
    private_dir(&locator.updates()).unwrap();
    let other = root.join("Other.app");
    write_json(&locator.marker(), &marker(&locator, &other, Some("0.1.0"))).unwrap();

    let refused = complete(&locator, &limits());

    assert_eq!(refused["status"], "unavailable");
    assert_eq!(refused["code"], "PENDING_APP_MISMATCH");
    assert!(locator.marker().exists());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a_new_attempt_replaces_an_abandoned_one_instead_of_keeping_both() {
    let root = temp("abandoned");
    let app = app_at(&root, "0.0.9", 1);
    let locator = locator(&root, &app);
    let first = prepare(&locator, &limits(), Some("0.1.0".to_owned()));
    assert_eq!(first["status"], "prepared", "{first}");
    let abandoned = PathBuf::from(first["backup"].as_str().unwrap());
    // The attempt never installed and its helper gave up: nothing owns the copy any more.
    let helper = read_json(&locator.marker()).unwrap().unwrap()["helper"]
        .as_u64()
        .unwrap() as u32;
    wait_for("the abandoned helper to exit", || !alive(helper));

    let second = prepare(&locator, &limits(), Some("0.1.0".to_owned()));

    assert_eq!(second["status"], "prepared", "{second}");
    assert!(!abandoned.exists(), "the abandoned copy is gone");
    let entries: Vec<_> = fs::read_dir(locator.backups()).unwrap().collect();
    assert_eq!(entries.len(), 1, "one copy per attempt");
    let marker = read_json(&locator.marker()).unwrap().unwrap();
    assert_eq!(marker["backup"], second["backup"]);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a_backup_outside_the_backups_directory_is_never_removed() {
    let root = temp("anchor");
    let locator = locator(&root, &root.join("Morning Star Factory.app"));
    private_dir(&locator.backups()).unwrap();
    let outside = root.join("1-1-precious.app");
    fs::create_dir_all(&outside).unwrap();

    let refused = remove_backup(&locator.backups(), &outside);

    assert_eq!(refused.unwrap_err().code, "BACKUP_ANCHOR_UNSAFE");
    assert!(outside.is_dir(), "a path outside the anchor is untouched");
    let _ = fs::remove_dir_all(&root);
}
