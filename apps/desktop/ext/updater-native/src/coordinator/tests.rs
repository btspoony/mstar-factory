//! The coordinator's tests: fake Hubs (in this process and in a real signalled child), real
//! throwaway app bundles and the real rollback helper.
//!
//! Every test owns its temp tree and the processes it starts through [`Temp`] and [`HubChild`],
//! whose drops stop what is left: an early assertion failure leaves neither a helper nor a child
//! behind, and no test removes a directory another process is still writing in.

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

// --- Fixtures -----------------------------------------------------------------------

fn temp(name: &str) -> Temp {
    let path = std::env::temp_dir().join(format!("mstar-updater-{name}-{}", unique_stamp()));
    fs::create_dir_all(&path).unwrap();
    Temp { path }
}

/// The directory and app of one test, with a drop that stops the attempt's helper first.
struct Temp {
    path: PathBuf,
}

impl Temp {
    fn path(&self) -> &Path {
        &self.path
    }

    fn locator(&self, app: &Path) -> Locator {
        let support = self.path.join("support");
        let hub_state = support.join("hub-state");
        // A Hub that has run leaves its state directory behind; a test that needs the association
        // absent removes this directory first.
        fs::create_dir_all(&hub_state).unwrap();
        Locator {
            hub_state,
            hub_state_configured: false,
            support,
            app: app.to_path_buf(),
        }
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let marker = self.path.join("support/updates/pending.json");
        if let Some(pid) = read_json(&marker)
            .ok()
            .flatten()
            .and_then(|marker| marker.get("helper").and_then(Value::as_u64))
        {
            stop(pid as u32);
        }
        let _ = fs::remove_dir_all(&self.path);
    }
}

/// A bundle shaped like the packaged app: `Contents/Info.plist` and one executable.
fn app_at(root: &Temp, version: &str, build: u64) -> PathBuf {
    let app = root.path().join("Morning Star Factory.app");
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

/// Production bounds, shortened: the health window is two seconds, so the suite stays quick. The
/// loopback bound is deliberately above production's one second: a loaded CI runner can take longer
/// than that to answer a fresh listener, and the bound only limits how long a failure waits.
fn limits() -> Limits {
    Limits {
        http: Duration::from_secs(5),
        drain: Duration::from_secs(10),
        settle: Duration::from_secs(10),
        install: 60,
        health: 2,
        relaunch: false,
    }
}

fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(25);
    while Instant::now() < deadline {
        if done() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("timed out waiting for {what}");
}

/// Stops a helper or a child and waits for it, so no test leaves a process behind.
fn stop(pid: u32) {
    if alive(pid) {
        let _ = Command::new(KILL)
            .arg("-TERM")
            .arg(pid.to_string())
            .status();
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    while alive(pid) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn a_pid_that_is_gone() -> u32 {
    let mut child = Command::new("/usr/bin/true")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    child.wait().unwrap();
    pid
}

/// The `/status` body a Hub answers with: the work in flight, and the cells it lists.
fn hub_body(cells: &[&str], pending: u64, active_cells: u64, episodes: u64) -> String {
    let cells: Vec<Value> = cells
        .iter()
        .enumerate()
        .map(|(index, state)| json!({ "id": format!("c{index}"), "state": state }))
        .collect();
    let pending: Vec<Value> = (0..pending)
        .map(|index| json!({ "factoryId": "f", "cellId": format!("p{index}"), "residue": "lease" }))
        .collect();
    json!({
        "factories": [],
        "cells": cells,
        "pending": pending,
        "active": { "cells": active_cells, "pending": pending.len(), "episodes": episodes },
    })
    .to_string()
}

/// A Hub that answers in this process: enough for every deferral and every refusal that never
/// reaches a signal.
struct FakeHub {
    port: u16,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl FakeHub {
    fn start(status: String) -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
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
                            status.clone()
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

/// A Hub in this process, its port where the coordinator reads it. No pid: every test that uses
/// it stops at the deferral, which is decided before a pid is trusted.
///
/// The port is published only after the listener answers `/health`: the OS accepts a connection on
/// a bound socket before the accept loop runs, so a caller that probes immediately can see
/// `listening=true` with no answer and refuse `HUB_CONTROL_UNVERIFIED` on a loaded machine.
fn fake_hub(locator: &Locator, status: String) -> FakeHub {
    let hub = FakeHub::start(status);
    fs::create_dir_all(&locator.hub_state).unwrap();
    fs::write(locator.hub_state.join("hub.port"), format!("{}\n", hub.port)).unwrap();
    wait_for("the fake Hub's health answer", || {
        get_json(hub.port, "/health", &limits()).is_ok()
    });
    hub
}

/// A Hub of its own process: it holds the port, writes its pid, and a SIGINT ends it, so the
/// drain test signals and waits for something real.
struct HubChild {
    child: Child,
    port: u16,
}

impl HubChild {
    fn start(locator: &Locator, status: &str) -> Self {
        fs::create_dir_all(&locator.hub_state).unwrap();
        fs::write(locator.hub_state.join("status.json"), status).unwrap();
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
        let port = read_trimmed(&locator.hub_state.join("hub.port"))
            .unwrap()
            .parse()
            .unwrap();
        Self { child, port }
    }

    fn exited(&mut self) -> bool {
        self.child.try_wait().unwrap().is_some()
    }
}

impl Drop for HubChild {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[test]
#[ignore = "the drain tests re-run this binary as their fake Hub"]
fn hub_child() {
    let Ok(dir) = std::env::var("MSTAR_UPDATER_HUB_CHILD") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let default =
        r#"{"factories":[],"cells":[],"pending":[],"active":{"cells":0,"pending":0}}"#.to_owned();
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
            r#"{"ok":true}"#.to_owned()
        } else {
            fs::read_to_string(dir.join("status.json")).unwrap_or_else(|_| default.clone())
        };
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
            answer.len()
        );
    }
}

/// A marker the way a prepared attempt leaves one, for the settlement paths that need one.
fn write_marker(locator: &Locator, app: &Path, target: &str, build: Option<u64>) {
    private_dir(&locator.updates()).unwrap();
    write_json(
        &locator.marker(),
        &json!({
            "target": target,
            "targetBuild": build,
            "previousVersion": "0.0.9",
            "previousBuild": 1,
            "app": app.to_string_lossy(),
            "backup": locator.backups().join("1-1-Morning Star Factory.app").to_string_lossy(),
            "health": locator.health().to_string_lossy(),
            "helper": Value::Null,
        }),
    )
    .unwrap();
}

fn history_records(locator: &Locator) -> Vec<PathBuf> {
    match fs::read_dir(locator.history()) {
        Ok(entries) => entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).collect(),
        Err(_) => Vec::new(),
    }
}

fn backups(locator: &Locator) -> Vec<PathBuf> {
    match fs::read_dir(locator.backups()) {
        Ok(entries) => entries.filter_map(|entry| entry.ok()).map(|entry| entry.path()).collect(),
        Err(_) => Vec::new(),
    }
}

// --- The release lock ---------------------------------------------------------------

#[test]
fn release_lock_is_the_owning_lock() {
    let lock = release_lock().unwrap();
    let owning: Value = serde_json::from_str(RELEASE_LOCK).unwrap();

    assert_eq!(lock["appVersion"], owning["appVersion"]);
    assert_eq!(lock["node"], owning["node"]);
    assert_eq!(lock["dsh"], owning["dsh"]);
    // The app the lock ships with declares the same release.
    let manifest: Value = serde_json::from_str(
        &fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../nsh.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(manifest["version"], owning["appVersion"]);
    assert_eq!(manifest["build"], 2);
}

// --- Deferral -----------------------------------------------------------------------

#[test]
fn active_cell_defers_before_any_side_effect() {
    let root = temp("active-cell");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let _hub = fake_hub(&locator, hub_body(&["QUEUED"], 0, 1, 0));

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "deferred");
    assert_eq!(answer["code"], "HUB_ACTIVE_WORK");
    assert!(!locator.updates().exists(), "no backup, marker or helper");
}

#[test]
fn pending_landing_defers() {
    let root = temp("pending-landing");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let _hub = fake_hub(&locator, hub_body(&[], 1, 0, 0));

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "deferred");
    assert_eq!(
        answer["reason"],
        "the Hub has 0 active cell(s), 1 pending landing(s) and 0 episode(s) in flight"
    );
    assert!(!locator.updates().exists());
}

#[test]
fn landed_cells_do_not_defer() {
    let root = temp("landed-cells");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let _hub = HubChild::start(&locator, &hub_body(&["READY", "SHIPPED"], 0, 0, 0));

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "prepared", "{answer}");
}

#[test]
fn an_episode_in_flight_defers_the_update() {
    let root = temp("episodes");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    // The cell is READY, but the episode it woke is still running: only the Hub's own count knows.
    let _hub = fake_hub(&locator, hub_body(&["READY"], 0, 0, 1));

    let status = hub_status(&locator, &limits());
    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(status["activeEpisodes"], 1, "{status}");
    assert_eq!(answer["status"], "deferred");
    assert_eq!(answer["code"], "HUB_ACTIVE_WORK");
    assert_eq!(
        answer["reason"],
        "the Hub has 0 active cell(s), 0 pending landing(s) and 1 episode(s) in flight"
    );
    assert!(!locator.updates().exists(), "a running episode never installs an update");
}

// --- The Hub's state directory ------------------------------------------------------

#[test]
fn the_operator_hub_state_dir_wins_over_the_managed_default() {
    let custom = hub_state_dir(Path::new("/managed"), Some("/operator/hub".to_owned())).unwrap();
    assert_eq!(custom, (PathBuf::from("/operator/hub"), true));
    let managed = hub_state_dir(Path::new("/managed"), None).unwrap();
    assert_eq!(managed, (PathBuf::from("/managed/hub-state"), false));
    // An empty or whitespace-only value is the Hub's own startup error, not "use the default".
    for value in [String::new(), "  ".to_owned()] {
        assert_eq!(
            hub_state_dir(Path::new("/managed"), Some(value.clone()))
                .unwrap_err()
                .code,
            "HUB_STATE_DIR_INVALID",
            "{value:?}"
        );
    }
    // A relative value is the Hub's own startup error, never a silent fallback.
    assert_eq!(
        hub_state_dir(Path::new("/managed"), Some("hub-state".to_owned()))
            .unwrap_err()
            .code,
        "HUB_STATE_DIR_INVALID"
    );
}

#[test]
fn a_hub_serving_from_the_configured_state_dir_defers_the_update() {
    let root = temp("configured-hub");
    let app = app_at(&root, "0.0.9", 1);
    let mut locator = root.locator(&app);
    // The Hub was started with the operator's absolute state directory, not the managed one.
    locator.hub_state = root.path().join("operator/hub");
    locator.hub_state_configured = true;
    let _hub = fake_hub(&locator, hub_body(&["QUEUED"], 0, 1, 0));

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "deferred", "{answer}");
    assert_eq!(answer["code"], "HUB_ACTIVE_WORK");
    assert!(!locator.updates().exists());
}

#[test]
fn a_configured_but_missing_hub_state_dir_refuses_instead_of_absent() {
    let root = temp("configured-missing");
    let app = app_at(&root, "0.0.9", 1);
    let mut locator = root.locator(&app);
    locator.hub_state = root.path().join("operator/hub");
    locator.hub_state_configured = true;

    let answer = prepare(&locator, &limits(), "0.1.0", None);
    let status = hub_status(&locator, &limits());

    assert_eq!(answer["status"], "unavailable");
    assert_eq!(answer["code"], "HUB_STATE_UNVERIFIED");
    assert!(!locator.updates().exists(), "nothing is created");
    assert_eq!(status["status"], "refused");
    assert_eq!(status["code"], "HUB_STATE_UNVERIFIED");
}

#[test]
fn a_configured_hub_state_dir_that_is_not_a_directory_refuses() {
    let root = temp("configured-file");
    let app = app_at(&root, "0.0.9", 1);
    let mut locator = root.locator(&app);
    locator.hub_state = root.path().join("operator/hub");
    locator.hub_state_configured = true;
    fs::create_dir_all(locator.hub_state.parent().unwrap()).unwrap();
    fs::write(&locator.hub_state, "not a directory").unwrap();

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["code"], "HUB_STATE_UNVERIFIED");
    assert!(!locator.updates().exists());
}

#[test]
fn an_absent_managed_hub_state_dir_refuses_instead_of_absent() {
    let root = temp("managed-absent");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    // The Hub has never published a control directory here: the association is unverified, so
    // this app cannot prove no Hub is running.
    fs::remove_dir_all(&locator.hub_state).unwrap();

    let answer = prepare(&locator, &limits(), "0.1.0", None);
    let status = hub_status(&locator, &limits());

    assert_eq!(answer["status"], "unavailable");
    assert_eq!(answer["code"], "HUB_STATE_UNVERIFIED");
    assert!(!locator.updates().exists(), "nothing is created");
    assert_eq!(status["status"], "refused");
    assert_eq!(status["code"], "HUB_STATE_UNVERIFIED");
}

#[test]
fn a_managed_hub_state_dir_without_control_files_is_no_hub() {
    let root = temp("managed-empty");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    assert!(locator.hub_state.is_dir());
    assert!(!locator.hub_state.join("hub.pid").exists());

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "prepared", "{answer}");
    assert_eq!(cancel(&locator, &limits())["status"], "cancelled");
}

// --- The drain and the refusals -----------------------------------------------------

#[test]
fn idle_hub_is_signalled_and_the_update_prepares() {
    let root = temp("drain");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let mut hub = HubChild::start(&locator, &hub_body(&[], 0, 0, 0));
    assert!(!port_closed(hub.port), "the fake Hub holds its port");

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "prepared", "{answer}");
    assert!(port_closed(hub.port), "the drain waited for the port");
    assert!(hub.exited(), "the SIGINT ended the recorded pid");
    let marker = read_json(&locator.marker()).unwrap().unwrap();
    assert_eq!(marker["target"], "0.1.0");
    assert_eq!(marker["targetBuild"], Value::Null);
    assert_eq!(marker["previousVersion"], "0.0.9");
    let backup = PathBuf::from(marker["backup"].as_str().unwrap());
    assert!(backup.starts_with(locator.backups()), "the backup is anchored");
    assert_eq!(
        bundle_version(&backup).unwrap(),
        ("0.0.9".to_owned(), 1),
        "the backup is the app the install replaces"
    );
    assert!(alive(marker["helper"].as_u64().unwrap() as u32), "the helper supervises");
}

#[test]
fn a_hub_whose_pid_is_not_the_listener_is_refused() {
    let root = temp("unverified-hub");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let mut hub = HubChild::start(&locator, &hub_body(&[], 0, 0, 0));
    // A pid that holds nothing: the port belongs to the child, the file to this test.
    fs::write(
        locator.hub_state.join("hub.pid"),
        format!("{}\n", std::process::id()),
    )
    .unwrap();

    let status = hub_status(&locator, &limits());
    assert_eq!(status["code"], "HUB_CONTROL_UNVERIFIED", "{status}");
    assert_eq!(status["pid"], Value::Null, "an unverified pid is not reported");

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "unavailable");
    assert_eq!(answer["code"], "HUB_CONTROL_UNVERIFIED");
    assert!(!locator.updates().exists(), "no backup after a refused drain");
    assert!(!hub.exited(), "a pair that does not agree is never signalled");
}

#[test]
fn a_live_hub_that_does_not_answer_is_refused() {
    let root = temp("mute-hub");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    // A listener that never answers, beside the pid of a live process: the Hub may still be
    // working, so its silence is not evidence that it is gone.
    let mute = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = mute.local_addr().unwrap().port();
    fs::create_dir_all(&locator.hub_state).unwrap();
    fs::write(locator.hub_state.join("hub.port"), format!("{port}\n")).unwrap();
    fs::write(
        locator.hub_state.join("hub.pid"),
        format!("{}\n", std::process::id()),
    )
    .unwrap();

    let status = hub_status(&locator, &limits());
    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(status["status"], "refused", "{status}");
    assert_eq!(status["code"], "HUB_CONTROL_UNVERIFIED");
    assert_eq!(answer["status"], "unavailable");
    assert_eq!(answer["code"], "HUB_CONTROL_UNVERIFIED");
    assert!(!locator.updates().exists(), "a silent Hub never installs an update");
    drop(mute);
}

#[test]
fn a_hub_status_without_active_work_is_refused() {
    let root = temp("invalid-status");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let _hub = fake_hub(&locator, json!({ "cells": [] }).to_string());

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "unavailable");
    assert_eq!(answer["code"], "HUB_CONTROL_UNVERIFIED");
    assert!(!locator.updates().exists());
}

#[test]
fn a_demonstrably_dead_hub_lets_the_update_through() {
    let root = temp("dead-hub");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let port = {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        listener.local_addr().unwrap().port()
    };
    fs::create_dir_all(&locator.hub_state).unwrap();
    fs::write(locator.hub_state.join("hub.port"), format!("{port}\n")).unwrap();
    fs::write(
        locator.hub_state.join("hub.pid"),
        format!("{}\n", a_pid_that_is_gone()),
    )
    .unwrap();

    let status = hub_status(&locator, &limits());
    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(status["reachable"], false);
    assert_eq!(status["pid"], Value::Null, "a dead pair has no trusted pid");
    assert_eq!(answer["status"], "prepared", "{answer}");
}

// --- Backup, settlement and rollback -------------------------------------------------

#[test]
fn a_healthy_update_removes_its_backup() {
    let root = temp("healthy");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);

    let answer = prepare(&locator, &limits(), "0.1.0", None);
    assert_eq!(answer["status"], "prepared", "{answer}");
    let marker = read_json(&locator.marker()).unwrap().unwrap();
    let helper = marker["helper"].as_u64().unwrap() as u32;
    assert!(alive(helper), "the helper waits for the new app");
    assert_eq!(update_status(&locator)["status"], "pending");

    // The install replaced the app; the new version mounts and settles it.
    write_version(&app, "0.1.0", 2);
    let settled = complete(&locator, &limits());

    assert_eq!(settled["status"], "cleared", "{settled}");
    assert!(!locator.marker().exists());
    assert!(!locator.health().exists());
    assert!(backups(&locator).is_empty(), "the settled backup is removed");
    assert!(!alive(helper), "the helper exited on the health file");
    assert_eq!(update_status(&locator)["status"], "idle");
}

#[test]
fn a_failed_start_restores_the_previous_app_and_reports_it() {
    let root = temp("rollback");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let answer = prepare(&locator, &limits(), "0.1.0", None);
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
    assert_eq!(status["status"], "rolled-back", "{status}");
    assert_eq!(status["failedCopy"], rollback["failedCopy"]);
    assert_eq!(status["restored"], true);
}

#[test]
fn a_delayed_install_is_still_supervised() {
    let root = temp("delayed");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let mut short = limits();
    short.health = 1;
    let answer = prepare(&locator, &short, "0.1.0", None);
    assert_eq!(answer["status"], "prepared", "{answer}");
    let helper = read_json(&locator.marker()).unwrap().unwrap()["helper"]
        .as_u64()
        .unwrap() as u32;

    // Nothing is installed for longer than the health window: the helper keeps waiting.
    std::thread::sleep(Duration::from_secs(2));
    assert!(alive(helper), "the helper outlives the health window before an install");
    assert!(!locator.rollback().exists());

    // The install lands late, and the new app still never starts healthy.
    write_version(&app, "0.1.0", 2);
    wait_for("the late rollback", || locator.rollback().exists());

    assert_eq!(
        read_json(&locator.rollback()).unwrap().unwrap()["restored"],
        true
    );
    assert_eq!(bundle_version(&app).unwrap(), ("0.0.9".to_owned(), 1));
    assert_eq!(update_status(&locator)["status"], "rolled-back");
}

#[test]
fn cancelling_settles_an_attempt_that_never_installed() {
    let root = temp("cancel");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let answer = prepare(&locator, &limits(), "0.1.0", None);
    assert_eq!(answer["status"], "prepared", "{answer}");
    let helper = read_json(&locator.marker()).unwrap().unwrap()["helper"]
        .as_u64()
        .unwrap() as u32;

    let cancelled = cancel(&locator, &limits());

    assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
    assert!(!alive(helper), "the helper stopped supervising");
    assert!(!locator.marker().exists());
    assert!(!locator.cancel().exists(), "the cancellation left no request behind");
    assert!(backups(&locator).is_empty(), "the cancelled backup is removed");
    assert_eq!(update_status(&locator)["status"], "idle");
    assert_eq!(bundle_version(&app).unwrap(), ("0.0.9".to_owned(), 1));

    // Nothing supervises the state any more, so the next attempt may start.
    let again = prepare(&locator, &limits(), "0.1.0", None);
    assert_eq!(again["status"], "prepared", "{again}");
}

#[test]
fn a_preparation_does_not_abandon_another_app_s_attempt() {
    let root = temp("abandon-other-app");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    write_marker(&locator, &root.path().join("Other.app"), "0.1.0", None);
    // The foreign attempt's backup is a real tree this app must not remove.
    let backup = locator.backups().join("1-1-Morning Star Factory.app");
    fs::create_dir_all(&backup).unwrap();
    let marker = read_json(&locator.marker()).unwrap().unwrap();

    let refused = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(refused["status"], "unavailable", "{refused}");
    assert_eq!(refused["code"], "PENDING_APP_MISMATCH");
    assert_eq!(
        read_json(&locator.marker()).unwrap().unwrap(),
        marker,
        "the other bundle's marker is untouched"
    );
    assert!(backup.is_dir(), "the other bundle's backup is untouched");
}

#[test]
fn a_live_attempt_refuses_a_retry() {
    let root = temp("retry");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let first = prepare(&locator, &limits(), "0.1.0", None);
    assert_eq!(first["status"], "prepared", "{first}");
    let marker = read_json(&locator.marker()).unwrap().unwrap();

    let second = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(second["status"], "unavailable");
    assert_eq!(second["code"], "UPDATE_IN_PROGRESS");
    assert_eq!(
        read_json(&locator.marker()).unwrap().unwrap(),
        marker,
        "the running attempt keeps its marker"
    );
    assert_eq!(backups(&locator).len(), 1, "one attempt, one copy");
}

#[test]
fn an_abandoned_attempt_is_settled_by_the_next_one() {
    let root = temp("abandoned");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let mut impatient = limits();
    impatient.install = 1;
    let first = prepare(&locator, &impatient, "0.1.0", None);
    assert_eq!(first["status"], "prepared", "{first}");
    let helper = read_json(&locator.marker()).unwrap().unwrap()["helper"]
        .as_u64()
        .unwrap() as u32;
    // The install never came, and the helper gave up supervising.
    wait_for("the helper to give up", || !alive(helper));

    let second = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(second["status"], "prepared", "{second}");
    assert_eq!(backups(&locator).len(), 1, "one copy per attempt");
    let marker = read_json(&locator.marker()).unwrap().unwrap();
    assert_eq!(marker["backup"], second["backup"]);
}

#[test]
fn settlement_requires_the_exact_target() {
    let root = temp("target");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    write_marker(&locator, &app, "0.1.0", Some(3));

    // The bundle the attempt started from: an interrupted install, not a third bundle.
    let old = complete(&locator, &limits());
    assert_eq!(old["code"], "PENDING_TARGET_MISMATCH");
    assert!(locator.marker().exists(), "the rollback path survives a mismatch");

    // Another version, and the same version with another build, are neither the update nor the
    // bundle it replaces: the attempt does not describe them.
    write_version(&app, "0.1.1", 3);
    assert_eq!(complete(&locator, &limits())["code"], "PENDING_BUNDLE_MISMATCH");
    write_version(&app, "0.1.0", 2);
    assert_eq!(complete(&locator, &limits())["code"], "PENDING_BUNDLE_MISMATCH");
    assert!(locator.marker().exists());
    assert!(!locator.health().exists(), "no health file for an undescribed bundle");

    write_version(&app, "0.1.0", 3);
    assert_eq!(complete(&locator, &limits())["status"], "cleared");
}

#[test]
fn cancellation_refuses_a_bundle_neither_the_target_nor_the_previous() {
    let root = temp("cancel-bundle-mismatch");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    write_marker(&locator, &app, "0.1.0", Some(3));
    // A different build at the same path: not the pending target, not the recorded previous.
    write_version(&app, "0.0.9", 2);
    let backup = locator.backups().join("1-1-Morning Star Factory.app");
    fs::create_dir_all(&backup).unwrap();

    let refused = cancel(&locator, &limits());

    assert_eq!(refused["status"], "unavailable", "{refused}");
    assert_eq!(refused["code"], "PENDING_BUNDLE_MISMATCH");
    assert!(locator.marker().exists(), "the attempt keeps its marker");
    assert!(backup.is_dir(), "the attempt keeps its backup");
    assert!(!locator.cancel().exists(), "no cancellation request was written");
}

#[test]
fn settlement_refuses_another_app_s_pending_update() {
    let root = temp("other-app");
    let app = app_at(&root, "0.1.0", 2);
    let locator = root.locator(&app);
    write_marker(&locator, &root.path().join("Other.app"), "0.1.0", None);

    let refused = complete(&locator, &limits());

    assert_eq!(refused["status"], "unavailable");
    assert_eq!(refused["code"], "PENDING_APP_MISMATCH");
    assert!(locator.marker().exists());
}

#[test]
fn cancellation_refuses_another_app_s_pending_update() {
    let root = temp("cancel-other-app");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    write_marker(&locator, &root.path().join("Other.app"), "0.1.0", None);

    let refused = cancel(&locator, &limits());

    assert_eq!(refused["status"], "unavailable", "{refused}");
    assert_eq!(refused["code"], "PENDING_APP_MISMATCH");
    assert!(locator.marker().exists(), "another bundle's marker is untouched");
    assert!(!locator.cancel().exists(), "no cancellation request was written");
}

#[test]
fn an_update_without_a_target_is_refused() {
    let root = temp("no-target");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);

    let answer = prepare(&locator, &limits(), "   ", None);

    assert_eq!(answer["status"], "unavailable");
    assert_eq!(answer["code"], "TARGET_REQUIRED");
    assert!(!locator.updates().exists());
}

#[test]
fn settling_a_foreign_path_is_refused() {
    let root = temp("anchor");
    let locator = root.locator(&root.path().join("Morning Star Factory.app"));
    private_dir(&locator.backups()).unwrap();
    let outside = root.path().join("1-1-precious.app");
    fs::create_dir_all(&outside).unwrap();

    let refused = remove_backup(&locator, &outside);

    assert_eq!(refused.unwrap_err().code, "BACKUP_ANCHOR_UNSAFE");
    assert!(outside.is_dir(), "a path outside the anchor is untouched");
}

// --- The install phase ---------------------------------------------------------------

#[test]
fn an_expired_helper_refuses_begin_install() {
    let root = temp("expired");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let mut impatient = limits();
    impatient.install = 0;
    let answer = prepare(&locator, &impatient, "0.1.0", None);
    assert_eq!(answer["status"], "prepared", "{answer}");
    // No install ever came: the helper records the expiry and stops supervising.
    wait_for("the helper's expiry", || locator.expired().exists());

    let begun = begin_install(&locator);

    assert_eq!(begun["status"], "unavailable", "{begun}");
    assert_eq!(begun["code"], "UPDATE_EXPIRED");
    assert!(!locator.install_started().exists(), "a refused begin writes nothing");
}

#[test]
fn begin_install_keeps_a_delayed_replacement_supervised() {
    let root = temp("begun");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let mut prompt = limits();
    prompt.install = 1;
    prompt.health = 1;
    let answer = prepare(&locator, &prompt, "0.1.0", None);
    assert_eq!(answer["status"], "prepared", "{answer}");
    let helper = read_json(&locator.marker()).unwrap().unwrap()["helper"]
        .as_u64()
        .unwrap() as u32;

    let begun = begin_install(&locator);
    assert_eq!(begun["status"], "begun", "{begun}");

    // Past the pre-install deadline the helper must still be supervising.
    std::thread::sleep(Duration::from_secs(2));
    assert!(alive(helper), "a begun install has no pre-install deadline");
    assert!(!locator.expired().exists());
    assert!(!locator.rollback().exists());

    // The install lands late and the new app never starts healthy.
    write_version(&app, "0.1.0", 2);
    wait_for("the late rollback", || locator.rollback().exists());
    assert_eq!(read_json(&locator.rollback()).unwrap().unwrap()["restored"], true);
    assert_eq!(bundle_version(&app).unwrap(), ("0.0.9".to_owned(), 1));
    assert_eq!(update_status(&locator)["status"], "rolled-back");
}

#[test]
fn a_relaunched_app_withdraws_an_interrupted_install_and_prepares_again() {
    let root = temp("interrupted");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    let prepared = prepare(&locator, &limits(), "0.1.0", None);
    assert_eq!(prepared["status"], "prepared", "{prepared}");
    let helper = read_json(&locator.marker()).unwrap().unwrap()["helper"]
        .as_u64()
        .unwrap() as u32;
    assert_eq!(begin_install(&locator)["status"], "begun");

    // The app quit between beginInstall and the replacement: the previous bundle runs again and
    // the helper waits with no deadline. Settlement refuses and leaves the attempt live.
    let refused = complete(&locator, &limits());
    assert_eq!(refused["code"], "PENDING_TARGET_MISMATCH", "{refused}");
    assert!(locator.marker().exists());
    assert!(alive(helper), "the begun helper still supervises the attempt");

    // The interrupted attempt is withdrawn: the helper stops and the attempt is settled.
    let withdrawn = cancel(&locator, &limits());
    assert_eq!(withdrawn["status"], "cancelled", "{withdrawn}");
    assert!(!alive(helper));
    assert!(!locator.marker().exists());
    assert!(backups(&locator).is_empty(), "the withdrawn copy is removed");
    assert_eq!(bundle_version(&app).unwrap(), ("0.0.9".to_owned(), 1));

    // Nothing of the interrupted attempt blocks the next one.
    let again = prepare(&locator, &limits(), "0.1.0", None);
    assert_eq!(again["status"], "prepared", "{again}");
    assert_eq!(backups(&locator).len(), 1, "one attempt, one copy");
    assert_eq!(cancel(&locator, &limits())["status"], "cancelled");
}

#[test]
fn begin_install_refuses_without_a_supervised_attempt() {
    let root = temp("no-attempt");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);

    let idle = begin_install(&locator);
    assert_eq!(idle["status"], "idle", "{idle}");

    // A marker whose helper is gone: nothing would restore a failed start.
    write_marker(&locator, &app, "0.1.0", None);
    let unsupervised = begin_install(&locator);
    assert_eq!(unsupervised["status"], "unavailable");
    assert_eq!(unsupervised["code"], "ROLLBACK_UNAVAILABLE");
}

#[test]
fn begin_install_refuses_another_app_s_pending_update() {
    let root = temp("begin-other-app");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    write_marker(&locator, &root.path().join("Other.app"), "0.1.0", None);

    let refused = begin_install(&locator);

    assert_eq!(refused["status"], "unavailable", "{refused}");
    assert_eq!(refused["code"], "PENDING_APP_MISMATCH");
    assert!(locator.marker().exists(), "the other bundle's marker is untouched");
    assert!(!locator.install_started().exists(), "no install switch was written");
}

// --- Outcomes that replace each other ------------------------------------------------

/// Drives a real rollback: prepare, replace the app without health, wait for the restore.
fn roll_back(locator: &Locator, app: &Path) {
    let answer = prepare(locator, &limits(), "0.1.0", None);
    assert_eq!(answer["status"], "prepared", "{answer}");
    write_version(app, "0.1.0", 2);
    wait_for("the rollback record", || locator.rollback().exists());
    // The helper removes the marker once the record is in place: only then is the rollback settled.
    wait_for("the settled rollback", || !locator.marker().exists());
    assert_eq!(update_status(locator)["status"], "rolled-back");
}

#[test]
fn a_rollback_record_is_archived_by_the_next_update() {
    let root = temp("after-rollback");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    roll_back(&locator, &app);

    let answer = prepare(&locator, &limits(), "0.1.1", None);

    assert_eq!(answer["status"], "prepared", "{answer}");
    assert!(!locator.rollback().exists(), "the old outcome left the live slot");
    assert_eq!(history_records(&locator).len(), 1, "it is kept in history");
    write_version(&app, "0.1.1", 3);
    assert_eq!(complete(&locator, &limits())["status"], "cleared");
    assert_eq!(update_status(&locator)["status"], "idle", "not the superseded rollback");
}

#[test]
fn a_failed_preparation_keeps_the_previous_rollback_visible() {
    let root = temp("failed-prepare");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    roll_back(&locator, &app);
    let restored = read_json(&locator.rollback()).unwrap().unwrap();

    // A preparation that cannot read the app bundle fails before it commits anything.
    fs::remove_file(app.join("Contents/Info.plist")).unwrap();
    let failed = prepare(&locator, &limits(), "0.1.1", None);

    assert_eq!(failed["status"], "unavailable", "{failed}");
    assert_eq!(failed["code"], "UPDATE_UNAVAILABLE");
    assert!(locator.rollback().exists(), "the last outcome stays visible");
    assert!(history_records(&locator).is_empty(), "a failed attempt archives nothing");
    let status = update_status(&locator);
    assert_eq!(status["status"], "rolled-back", "{status}");
    assert_eq!(status["failedCopy"], restored["failedCopy"]);
    assert_eq!(status["restored"], true);

    // Once a preparation succeeds, the record moves to history and the live slot is the attempt.
    write_version(&app, "0.0.9", 1);
    let prepared = prepare(&locator, &limits(), "0.1.1", None);

    assert_eq!(prepared["status"], "prepared", "{prepared}");
    assert!(!locator.rollback().exists());
    assert_eq!(history_records(&locator).len(), 1);
    assert_eq!(update_status(&locator)["status"], "pending");
    assert_eq!(cancel(&locator, &limits())["status"], "cancelled");
}

#[test]
fn a_failed_helper_setup_withdraws_the_uncommitted_attempt() {
    let root = temp("failed-setup");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    roll_back(&locator, &app);
    let restored = read_json(&locator.rollback()).unwrap().unwrap();
    // The restored attempt keeps its copy for the operator; a failed preparation adds none.
    let kept: Vec<PathBuf> = backups(&locator);
    assert_eq!(kept.len(), 1, "the rollback kept its backup");
    // The helper's script cannot be written where a directory already sits.
    let obstacle = locator.helper();
    fs::remove_file(&obstacle).unwrap();
    fs::create_dir(&obstacle).unwrap();

    let failed = prepare(&locator, &limits(), "0.1.1", None);

    assert_eq!(failed["status"], "unavailable", "{failed}");
    assert_eq!(failed["code"], "HELPER_UNWRITABLE");
    assert!(!locator.marker().exists(), "no false pending marker");
    assert_eq!(backups(&locator), kept, "no copy for an attempt that never started");
    assert!(locator.rollback().exists(), "the last outcome stays visible");
    assert!(history_records(&locator).is_empty(), "a failed attempt archives nothing");
    let status = update_status(&locator);
    assert_eq!(status["status"], "rolled-back", "{status}");
    assert_eq!(status["failedCopy"], restored["failedCopy"]);

    // The obstacle gone, the same preparation commits and archives the record.
    fs::remove_dir(&obstacle).unwrap();
    let prepared = prepare(&locator, &limits(), "0.1.1", None);

    assert_eq!(prepared["status"], "prepared", "{prepared}");
    assert!(!locator.rollback().exists());
    assert_eq!(history_records(&locator).len(), 1);
    assert_eq!(update_status(&locator)["status"], "pending");
    assert_eq!(cancel(&locator, &limits())["status"], "cancelled");
    assert_eq!(backups(&locator), kept, "the cancelled attempt added no copy either");
}

#[test]
fn a_failed_backup_copy_removes_its_partial_tree_and_keeps_the_previous_record() {
    let root = temp("failed-copy");
    let app = app_at(&root, "0.0.9", 1);
    // A directory the copy cannot read part-way through: ditto creates the destination, copies
    // what it reaches and then fails, which is exactly the partial tree this test is about.
    let unreadable = app.join("Contents/Resources/private");
    fs::create_dir_all(&unreadable).unwrap();
    fs::write(unreadable.join("secret"), "x").unwrap();
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o000)).unwrap();
    let locator = root.locator(&app);
    private_dir(&locator.updates()).unwrap();
    let kept = json!({ "failedCopy": "/kept/app.app.failed-1", "restored": true });
    write_json(&locator.rollback(), &kept).unwrap();

    let answer = prepare(&locator, &limits(), "0.1.0", None);

    assert_eq!(answer["status"], "unavailable", "{answer}");
    assert_eq!(answer["code"], "BACKUP_FAILED");
    assert!(!locator.marker().exists(), "no marker for a copy that never finished");
    assert!(backups(&locator).is_empty(), "the partial copy is removed");
    assert_eq!(
        read_json(&locator.rollback()).unwrap().unwrap(),
        kept,
        "the previous rollback record stays the live outcome"
    );
    fs::set_permissions(&unreadable, fs::Permissions::from_mode(0o700)).unwrap();
}

#[test]
fn a_rollback_record_is_archived_by_a_cancel() {
    let root = temp("rollback-cancel");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    roll_back(&locator, &app);

    let answer = prepare(&locator, &limits(), "0.1.1", None);
    assert_eq!(answer["status"], "prepared", "{answer}");
    let cancelled = cancel(&locator, &limits());

    assert_eq!(cancelled["status"], "cancelled", "{cancelled}");
    let status = update_status(&locator);
    assert_eq!(status["status"], "idle", "{status}");
    assert_eq!(status["failedCopy"], Value::Null, "no old rollback is reported");
    assert_eq!(history_records(&locator).len(), 1);
}

#[test]
fn repeated_healthy_updates_leave_no_backups() {
    let root = temp("repeated-healthy");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    for (version, build) in [("0.1.0", 2), ("0.1.1", 3)] {
        assert_eq!(prepare(&locator, &limits(), version, None)["status"], "prepared");
        write_version(&app, version, build);
        assert_eq!(complete(&locator, &limits())["status"], "cleared");
        assert!(backups(&locator).is_empty(), "settled backups do not accumulate");
    }
}

#[test]
fn repeated_cancels_leave_no_backups() {
    let root = temp("repeated-cancel");
    let app = app_at(&root, "0.0.9", 1);
    let locator = root.locator(&app);
    for _ in 0..2 {
        assert_eq!(prepare(&locator, &limits(), "0.1.0", None)["status"], "prepared");
        assert_eq!(cancel(&locator, &limits())["status"], "cancelled");
        assert!(backups(&locator).is_empty(), "cancelled backups do not accumulate");
    }
}

// --- A restore that cannot finish ---------------------------------------------------

/// Runs the helper the way the coordinator starts it, with no install and no health window, so it
/// goes straight to its restore.
fn run_helper(root: &Temp, locator: &Locator, app: &Path, backup: &Path, failed: &Path) -> std::process::Output {
    let script = root.path().join("rollback.sh");
    fs::write(&script, ROLLBACK_SH).unwrap();
    Command::new(SH)
        .arg(&script)
        .arg(app)
        .arg(backup)
        .arg(locator.health())
        .arg(locator.rollback())
        .arg(failed)
        .arg("0.0.9 1")
        .arg(locator.marker())
        .arg("0.1.0")
        .arg("0")
        .arg("0")
        .arg("no")
        .output()
        .unwrap()
}

/// A backup of the app a previous version left behind, for the tests that restore by hand.
fn a_backup(locator: &Locator, version: &str, build: u64) -> PathBuf {
    private_dir(&locator.backups()).unwrap();
    let backup = locator.backups().join("1-1-Morning Star Factory.app");
    fs::create_dir_all(backup.join("Contents/MacOS")).unwrap();
    fs::write(backup.join("Contents/MacOS/mstar-factory"), "#!/bin/sh\n").unwrap();
    write_version(&backup, version, build);
    backup
}

fn staging_dirs(app: &Path) -> Vec<PathBuf> {
    let parent = app.parent().unwrap();
    let prefix = format!("{}.restoring-", app.file_name().unwrap().to_string_lossy());
    fs::read_dir(parent)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(&prefix))
        })
        .collect()
}

#[test]
fn an_unverifiable_backup_never_reaches_the_app() {
    let root = temp("bad-backup");
    let app = app_at(&root, "0.1.0", 2);
    let locator = root.locator(&app);
    write_marker(&locator, &app, "0.1.0", None);
    // The copy is not the app the marker came from: it must not be switched in.
    let backup = a_backup(&locator, "0.0.8", 7);
    let failed = app.with_file_name("Morning Star Factory.app.failed-1");

    let out = run_helper(&root, &locator, &app, &backup, &failed);

    assert!(!out.status.success());
    let rollback = read_json(&locator.rollback()).unwrap().unwrap();
    assert_eq!(rollback["restored"], false, "{rollback}");
    assert_eq!(bundle_version(&app).unwrap(), ("0.1.0".to_owned(), 2), "the app is untouched");
    assert!(!failed.exists(), "nothing was moved aside for a copy that failed its check");
    assert_eq!(staging_dirs(&app).len(), 1, "the rejected copy stays for diagnosis");
    assert!(locator.marker().exists(), "an unresolved restore keeps the attempt");
}

#[test]
fn the_rollback_record_escapes_a_quote_and_a_backslash() {
    let root = temp("escape");
    let app = app_at(&root, "0.1.0", 2);
    let locator = root.locator(&app);
    write_marker(&locator, &app, "0.1.0", None);
    // A backup whose version is not the marker's: the restore records its refusal, which is the
    // record path this test parses. Both characters are legal in a macOS path and both are JSON
    // metacharacters, so a second escape level would make the record unreadable.
    let backup = a_backup(&locator, "0.0.8", 7);
    let failed = app.with_file_name("quote\"and\\backslash.app.failed-1");

    let out = run_helper(&root, &locator, &app, &backup, &failed);

    assert!(!out.status.success());
    // The same reader the coordinator uses: a malformed record is an error, not a silent null.
    let record = read_json(&locator.rollback())
        .expect("the record is valid JSON")
        .expect("the helper wrote a record");
    assert_eq!(record["failedCopy"], failed.to_string_lossy().as_ref());
    assert_eq!(record["restored"], false);
}

#[test]
fn a_failed_switch_keeps_the_installed_app() {
    let root = temp("failed-move");
    let app = app_at(&root, "0.1.0", 2);
    let locator = root.locator(&app);
    write_marker(&locator, &app, "0.1.0", None);
    let backup = a_backup(&locator, "0.0.9", 1);
    // A file where the failed copy would go: the move cannot succeed.
    let failed = app.with_file_name("Morning Star Factory.app.failed-1");
    fs::write(&failed, "not a directory\n").unwrap();

    let out = run_helper(&root, &locator, &app, &backup, &failed);

    assert!(!out.status.success());
    let rollback = read_json(&locator.rollback()).unwrap().unwrap();
    assert_eq!(rollback["restored"], false, "{rollback}");
    assert_eq!(bundle_version(&app).unwrap(), ("0.1.0".to_owned(), 2), "the app stays installed");
    assert!(failed.is_file(), "the obstacle is untouched");
    assert_eq!(staging_dirs(&app).len(), 1, "the checked copy is kept beside it");
    assert!(locator.marker().exists());
    assert!(backup.is_dir(), "the backup is never consumed by a failed restore");
}

// --- The installed app's whole update life ------------------------------------------

/// One app's updates in sequence, as the console drives them: an active cell defers, the same
/// Hub then drains for a healthy install, and an install whose app never starts is restored.
///
/// The release side is not repeated here: the signed manifest, its patch and the signature are
/// proven by `tests/release/update-manifest.test.ts`. This test starts from the version the
/// release lock and `nsh.json` publish, so the versions it installs are the ones a release names.
#[test]
fn the_update_lifecycle_defers_drains_settles_and_rolls_back() {
    let manifest: Value = serde_json::from_str(
        &fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../nsh.json")).unwrap(),
    )
    .unwrap();
    let version = manifest["version"].as_str().unwrap();
    let build = manifest["build"].as_u64().unwrap();
    let root = temp("lifecycle");
    let app = app_at(&root, version, build);
    let locator = root.locator(&app);

    // An active cell defers the update before anything is copied, marked or signalled.
    let mut hub = HubChild::start(&locator, &hub_body(&["QUEUED"], 0, 1, 0));
    let deferred = prepare(&locator, &limits(), "0.2.0", Some(3));
    assert_eq!(deferred["status"], "deferred", "{deferred}");
    assert_eq!(deferred["code"], "HUB_ACTIVE_WORK");
    assert!(!hub.exited(), "a deferring Hub is never signalled");
    assert!(!locator.updates().exists(), "a deferred update touches no state");

    // The work finished: the same Hub drains and the install is prepared.
    fs::write(locator.hub_state.join("status.json"), hub_body(&[], 0, 0, 0)).unwrap();
    let prepared = prepare(&locator, &limits(), "0.2.0", Some(3));
    assert_eq!(prepared["status"], "prepared", "{prepared}");
    wait_for("the drained Hub to exit", || hub.exited());
    let pending = update_status(&locator);
    assert_eq!(pending["status"], "pending", "{pending}");
    assert_eq!(pending["previousVersion"], version);
    assert_eq!(pending["helperRunning"], true);

    // The install lands 0.2.0, whose app starts and settles the attempt.
    assert_eq!(begin_install(&locator)["status"], "begun");
    write_version(&app, "0.2.0", 3);
    let settled = complete(&locator, &limits());
    assert_eq!(settled["status"], "cleared", "{settled}");
    assert!(backups(&locator).is_empty(), "the settled backup is removed");
    assert_eq!(update_status(&locator)["status"], "idle");

    // 0.3.0 installs but never reports health: the helper restores 0.2.0 and keeps the failed app.
    let prepared = prepare(&locator, &limits(), "0.3.0", Some(4));
    assert_eq!(prepared["status"], "prepared", "{prepared}");
    assert_eq!(begin_install(&locator)["status"], "begun");
    write_version(&app, "0.3.0", 4);
    wait_for("the rollback record", || locator.rollback().exists());

    let rollback = read_json(&locator.rollback()).unwrap().unwrap();
    assert_eq!(rollback["restored"], true, "{rollback}");
    assert_eq!(bundle_version(&app).unwrap(), ("0.2.0".to_owned(), 3));
    assert_eq!(
        bundle_version(Path::new(rollback["failedCopy"].as_str().unwrap())).unwrap(),
        ("0.3.0".to_owned(), 4)
    );
    let rolled_back = update_status(&locator);
    assert_eq!(rolled_back["status"], "rolled-back", "{rolled_back}");
    assert_eq!(rolled_back["failedCopy"], rollback["failedCopy"]);
    assert_eq!(rolled_back["restored"], true);
}

#[test]
fn the_fallback_future_is_pending_until_its_work_returns() {
    let (release, released) = std::sync::mpsc::channel::<()>();
    let mut future = Box::pin(fallback(move || {
        let _ = released.recv();
        7
    }));
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());

    assert!(
        future.as_mut().poll(&mut context).is_pending(),
        "the caller yields while its work is blocked"
    );

    release.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let value = loop {
        if let std::task::Poll::Ready(value) = future.as_mut().poll(&mut context) {
            break value;
        }
        assert!(Instant::now() < deadline, "the work never completed");
        std::thread::sleep(Duration::from_millis(5));
    };
    assert_eq!(value, Some(7));
}

// --- The thread boundary ------------------------------------------------------------

#[test]
fn the_coordinator_runs_off_the_calling_thread() {
    let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();
    let caller = std::thread::current().id();

    let worker = runtime
        .block_on(off_thread(|| std::thread::current().id()))
        .unwrap();

    assert_ne!(worker, caller, "the work left the engine thread");
}
