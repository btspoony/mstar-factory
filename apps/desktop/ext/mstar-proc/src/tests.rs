//! Rust evidence for the supervision contract, against the fixture
//! executables in `tests/fixtures/`.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::channel::{CHANNEL_FRAME_BYTES, channel_read, channel_registered, channel_write};
use crate::supervision::{
    HEADLESS_STDERR_BYTES, OUTPUT_LIMIT_BYTES, TreeState, await_exit, await_tree_gone, collect,
    cwd, end_stdin, exec, exited, group_state_with, handle_registered, launch, now_ns, pid, read,
    tail_from_codepoint, terminate, terminate_and_reclaim, tree_state, write_stdin,
};

fn fixture(name: &str) -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join(name)
        .to_str()
        .expect("fixture path")
        .to_owned()
}

fn json(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|error| panic!("JSON text: {error}: {raw}"))
}

fn launched(request: Value) -> (String, i32) {
    let (handle, pid, _) = launched_channel(request);
    (handle, pid)
}

fn launched_channel(request: Value) -> (String, i32, Option<String>) {
    let answer = json(&launch(&request.to_string()));
    assert_eq!(answer["status"], "launched", "{answer}");
    let handle = answer["handle"].as_str().expect("handle").to_owned();
    let pid = answer["pid"].as_i64().expect("pid") as i32;
    let channel = answer["channel"].as_str().map(str::to_owned);
    (handle, pid, channel)
}

fn collected(handle: &str) -> Value {
    json(&collect(handle))
}

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("mstar-proc-{label}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    dir
}

#[test]
fn a_child_gets_exactly_the_environment_it_was_given() {
    let dir = temp_dir("env");
    let expected = std::fs::canonicalize(&dir).expect("canonical temp dir");
    let (handle, _) = launched(json!({
        "command": fixture("env-echo.sh"),
        "env": {"A": "1", "B": "2"},
        "cwd": dir.to_str().expect("temp dir path"),
        "deadlineMs": 5_000,
    }));
    let answer = collected(&handle);
    let stdout = answer["stdout"].as_str().expect("stdout");
    let lines: Vec<&str> = stdout.lines().collect();
    assert_eq!(lines.len(), 4, "only the printed lines: {stdout}");
    assert_eq!(lines[0], "A=1", "{stdout}");
    assert_eq!(lines[1], "B=2", "{stdout}");
    assert_eq!(
        lines[2], "HOME=<unset>",
        "the application's environment leaked: {stdout}"
    );
    let reported = lines[3].strip_prefix("cwd=").expect("cwd line");
    assert_eq!(
        Path::new(reported),
        expected.as_path(),
        "the child's cwd is the requested one: {stdout}"
    );
    assert_eq!(answer["exit"]["code"], 0, "{answer}");
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn a_deadline_terminates_the_tree() {
    let (handle, _) = launched(json!({
        "command": fixture("sleep-30.sh"),
        "deadlineMs": 100,
    }));
    let started = Instant::now();
    let answer = collected(&handle);
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "the deadline released the tree"
    );
    assert_eq!(answer["exit"]["signal"], "SIGKILL", "{answer}");
    assert_eq!(answer["exitedObserved"], true, "{answer}");
    assert_eq!(answer["aborted"], false, "{answer}");
}

#[test]
fn a_mid_flight_termination_kills_the_group() {
    let (handle, _) = launched(json!({
        "command": fixture("sleep-30.sh"),
        "deadlineMs": 10_000,
    }));
    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(json(&terminate(&handle, Some("SIGKILL"))), json!({}));
    let exit = json(&exited(&handle));
    assert_eq!(exit["code"], Value::Null, "{exit}");
    assert_eq!(exit["signal"], "SIGKILL", "{exit}");
}

#[test]
fn tree_state_is_alive_for_a_live_group_and_gone_after_it_finishes() {
    let (handle, pgid) = launched(json!({
        "command": fixture("sleep-30.sh"),
        "deadlineMs": 10_000,
    }));
    assert_eq!(json(&tree_state(pgid))["state"], "alive");
    assert_eq!(json(&await_tree_gone(pgid, None))["state"], "alive");
    let reclaimed = json(&terminate_and_reclaim(&handle));
    assert_eq!(reclaimed["state"], "gone", "{reclaimed}");

    let (faded, pgid) = launched(json!({"command": fixture("exit-3.sh"), "deadlineMs": 5_000}));
    assert_eq!(collected(&faded)["exit"]["code"], 3);
    assert_eq!(json(&tree_state(pgid))["state"], "gone");
}

#[test]
fn a_descendant_that_outlives_its_leader_is_reported_and_reclaimed_once() {
    let (handle, _) = launched(json!({
        "command": fixture("descendant.sh"),
        "deadlineMs": 10_000,
    }));
    let answer = collected(&handle);
    assert_eq!(answer["descendantsBeforeReclaim"], "alive", "{answer}");
    assert_eq!(answer["descendants"], "gone", "{answer}");
    assert_eq!(answer["exitedObserved"], true, "{answer}");
    assert_eq!(
        answer["forced"], true,
        "the escaped descendant held the pipes: {answer}"
    );
}

#[test]
fn the_stdout_bound_terminates_the_tree_while_reading() {
    let (handle, _) = launched(json!({
        "command": fixture("flood.sh"),
        "limits": {"stdoutBytes": 65536, "stderrBytes": 65536, "stderrMode": "tail"},
        "deadlineMs": 20_000,
    }));
    let answer = collected(&handle);
    assert_eq!(answer["stdoutOversized"], true, "the bound crossed");
    let stdout = answer["stdout"].as_str().expect("stdout");
    assert_eq!(stdout.len(), 65536, "the head is kept up to the bound");
    assert_eq!(answer["exit"]["signal"], "SIGKILL", "{answer}");
}

#[test]
fn the_stderr_tail_starts_at_a_code_point_boundary() {
    let (handle, _) = launched(json!({
        "command": fixture("stderr-tail.sh"),
        "limits": {"stdoutBytes": 65536, "stderrBytes": 65536, "stderrMode": "tail"},
        "deadlineMs": 20_000,
    }));
    let answer = collected(&handle);
    let stderr = answer["stderr"].as_str().expect("stderr");
    assert!(!stderr.is_empty(), "the tail window is filled");
    assert!(stderr.len() <= 65536, "{} bytes", stderr.len());
    assert!(
        !stderr.contains('\u{FFFD}'),
        "no split code point is decoded"
    );
    assert!(
        stderr.chars().all(|character| character == '中'),
        "the window starts on a boundary"
    );
    assert_eq!(answer["exit"]["code"], 0, "{answer}");
}

#[test]
fn the_constants_are_the_frozen_bounds() {
    assert_eq!(OUTPUT_LIMIT_BYTES, 64 * 1024 * 1024);
    assert_eq!(HEADLESS_STDERR_BYTES, 64 * 1024);
    let tail = "中".as_bytes();
    assert_eq!(tail_from_codepoint(tail), tail);
    assert_eq!(tail_from_codepoint(&[0x80, 0x80, b'a']), &[b'a']);
}

#[test]
fn stdin_writes_ends_and_reports_a_closed_pipe() {
    let (handle, _) = launched(json!({
        "command": fixture("stdin-echo.sh"),
        "stdin": true,
        "deadlineMs": 10_000,
    }));
    let written = json(&write_stdin(&handle, "hello\n"));
    assert_eq!(written["written"].as_u64(), Some(6), "{written}");
    let answer = json(&read(&handle, Some("{\"timeoutMs\":3000}")));
    assert_eq!(answer["stdout"], "hello\n", "{answer}");
    assert_eq!(json(&end_stdin(&handle)), json!({}));
    let exit = json(&exited(&handle));
    assert_eq!(exit["code"], 0, "{exit}");
    let closed = json(&write_stdin(&handle, "x"));
    assert_eq!(closed["code"], "STDIN_CLOSED", "{closed}");

    let (handle, _) = launched(json!({
        "command": fixture("sleep-30.sh"),
        "stdin": false,
        "deadlineMs": 10_000,
    }));
    let closed = json(&write_stdin(&handle, "x"));
    assert_eq!(closed["code"], "STDIN_CLOSED", "{closed}");
    terminate(&handle, None);
}

#[test]
fn read_decodes_a_split_code_point_on_the_next_call() {
    let (handle, _) = launched(json!({
        "command": fixture("split-codepoint.sh"),
        "deadlineMs": 10_000,
    }));
    let mut text = String::new();
    let first = json(&read(&handle, Some("{\"timeoutMs\":300}")));
    text.push_str(first["stdout"].as_str().expect("stdout"));
    assert!(
        !text.contains('\u{FFFD}'),
        "an incomplete sequence is held, not replaced: {first}"
    );
    let deadline = Instant::now() + Duration::from_secs(8);
    while text != "中" && Instant::now() < deadline {
        let next = json(&read(&handle, Some("{\"timeoutMs\":1000}")));
        text.push_str(next["stdout"].as_str().expect("stdout"));
        if next["eof"] == true {
            break;
        }
    }
    assert_eq!(text, "中", "the split character is decoded whole");
}

#[test]
fn one_handle_has_one_reader() {
    let (handle, _) = launched(json!({"command": fixture("exit-3.sh"), "deadlineMs": 5_000}));
    let _ = json(&read(&handle, None));
    let refused = json(&collect(&handle));
    assert_eq!(refused["status"], "refused", "{refused}");
    assert_eq!(refused["code"], "READER_EXISTS", "{refused}");

    let (handle, _) = launched(json!({"command": fixture("exit-3.sh"), "deadlineMs": 5_000}));
    let _ = collected(&handle);
    let refused = json(&read(&handle, None));
    assert_eq!(refused["code"], "READER_EXISTS", "{refused}");
}

#[test]
fn exec_runs_one_command_to_completion() {
    let answer = json(&exec(
        &json!({
            "command": "/bin/sh",
            "args": ["-c", "printf out; printf err >&2; exit 3"],
            "deadlineMs": 5_000,
        })
        .to_string(),
    ));
    assert_eq!(answer["exit"]["code"], 3, "{answer}");
    assert_eq!(answer["stdout"], "out", "{answer}");
    assert_eq!(answer["stderr"], "err", "{answer}");
}

#[test]
fn await_exit_escalates_after_the_exit_bound() {
    let (handle, _) = launched(json!({"command": fixture("sleep-30.sh"), "deadlineMs": 10_000}));
    let answer = json(&await_exit(
        &handle,
        &json!({"exitMs": 100, "killMs": 2_000}).to_string(),
    ));
    assert_eq!(answer["escalated"], true, "{answer}");
    assert_eq!(answer["signal"], "SIGKILL", "{answer}");
    assert!(
        !handle_registered(&handle),
        "awaitExit retires a handle it has answered for"
    );
    let collected = collected(&handle);
    assert_eq!(
        collected["exit"]["signal"], "SIGKILL",
        "the retired answer keeps the exit: {collected}"
    );
}

#[test]
fn await_exit_keeps_a_natural_exits_output_collectable() {
    let (handle, _) = launched(json!({"command": fixture("exit-3.sh"), "deadlineMs": 5_000}));
    let answer = json(&await_exit(
        &handle,
        &json!({"exitMs": 5_000, "killMs": 2_000}).to_string(),
    ));
    assert_eq!(answer["escalated"], false, "{answer}");
    assert_eq!(answer["code"], 3, "{answer}");
    assert!(!handle_registered(&handle), "awaitExit retires the handle");
    let collected = collected(&handle);
    assert_eq!(
        collected["stdout"], "out",
        "a retired natural exit keeps its captured output: {collected}"
    );
    assert_eq!(collected["exit"]["code"], 3, "{collected}");
}

#[test]
fn identity_answers_are_this_process() {
    let answer = json(&pid());
    assert_eq!(answer["pid"].as_u64(), Some(std::process::id() as u64));

    let first = json(&now_ns());
    let second = json(&now_ns());
    let first = first["nowNs"]
        .as_str()
        .expect("nowNs")
        .parse::<u128>()
        .expect("decimal");
    let second = second["nowNs"]
        .as_str()
        .expect("nowNs")
        .parse::<u128>()
        .expect("decimal");
    assert!(second >= first, "the clock does not run backwards");

    let answer = json(&cwd());
    let expected = std::env::current_dir().expect("cwd");
    assert_eq!(
        answer["cwd"].as_str(),
        Some(expected.to_string_lossy().as_ref())
    );
}

#[test]
fn a_missing_command_refuses_with_the_os_code() {
    let answer = json(&launch(
        &json!({"command": "/nonexistent/mstar-proc-fixture", "deadlineMs": 0}).to_string(),
    ));
    assert_eq!(answer["status"], "refused", "{answer}");
    assert_eq!(answer["code"], "LAUNCH_REFUSED", "{answer}");
    assert_eq!(answer["osCode"], "ENOENT", "{answer}");
    assert!(
        answer["reason"]
            .as_str()
            .is_some_and(|reason| !reason.is_empty()),
        "{answer}"
    );
}

#[test]
fn a_refused_probe_is_unverified_not_gone() {
    let refused = group_state_with(4242, |_| {
        Err(std::io::Error::from_raw_os_error(libc::EPERM))
    });
    assert_eq!(refused, TreeState::Unverified);
    assert_eq!(
        group_state_with(4242, |_| Err(std::io::Error::from_raw_os_error(
            libc::ESRCH
        ))),
        TreeState::Gone
    );
    assert_eq!(group_state_with(4242, |_| Ok(())), TreeState::Alive);
    assert_eq!(group_state_with(0, |_| Ok(())), TreeState::Gone);
}

#[test]
fn a_channel_frame_crosses_both_ways() {
    let (handle, _, channel) = launched_channel(json!({
        "command": fixture("channel-echo.sh"),
        "channel": true,
        "deadlineMs": 10_000,
    }));
    let channel = channel.expect("a channel handle");
    assert_eq!(json(&channel_write(&channel, "ping")), json!({}));
    let answer = json(&channel_read(&channel, Some(5_000)));
    assert_eq!(answer, json!({"text": "ping"}), "{answer}");
    let exit = json(&exited(&handle));
    assert_eq!(exit["code"], 0, "{exit}");
}

#[test]
fn a_channel_frame_is_bounded_in_each_direction() {
    // Exactly the frame bound crosses each way; one byte more is refused.
    let line = "a".repeat(CHANNEL_FRAME_BYTES);
    let (handle, _, channel) = launched_channel(json!({
        "command": fixture("channel-echo.sh"),
        "channel": true,
        "deadlineMs": 20_000,
    }));
    let channel = channel.expect("a channel handle");
    assert_eq!(json(&channel_write(&channel, &line)), json!({}));
    let answer = json(&channel_read(&channel, Some(20_000)));
    assert_eq!(
        answer["text"].as_str().map(str::len),
        Some(CHANNEL_FRAME_BYTES),
        "{answer}"
    );
    let _ = exited(&handle);

    let (handle, _, channel) = launched_channel(json!({
        "command": fixture("sleep-30.sh"),
        "channel": true,
        "deadlineMs": 10_000,
    }));
    let channel = channel.expect("a channel handle");
    let over = "a".repeat(CHANNEL_FRAME_BYTES + 1);
    let refused = json(&channel_write(&channel, &over));
    assert_eq!(refused["closed"], true, "{refused}");
    assert_eq!(refused["reason"], "FRAME_TOO_LARGE", "{refused}");
    terminate(&handle, None);
}

#[test]
fn a_channel_frame_times_out_and_closes_with_the_tree() {
    let (handle, _, channel) = launched_channel(json!({
        "command": fixture("sleep-30.sh"),
        "channel": true,
        "deadlineMs": 10_000,
    }));
    let channel = channel.expect("a channel handle");
    let answer = json(&channel_read(&channel, Some(100)));
    assert_eq!(answer, json!({"timeout": true}), "{answer}");
    assert_eq!(json(&terminate(&handle, None)), json!({}));
    let closed = json(&channel_read(&channel, Some(1_000)));
    assert_eq!(closed["closed"], true, "{closed}");
    assert_eq!(json(&channel_write(&channel, "x"))["closed"], true);
}

#[test]
fn a_settled_exit_closes_the_channel() {
    let (handle, _, channel) = launched_channel(json!({
        "command": fixture("exit-3.sh"),
        "channel": true,
        "deadlineMs": 5_000,
    }));
    let channel = channel.expect("a channel handle");
    let exit = json(&exited(&handle));
    assert_eq!(exit["code"], 3, "{exit}");
    let closed = json(&channel_read(&channel, Some(1_000)));
    assert_eq!(closed, json!({"closed": true}), "{closed}");
    assert_eq!(json(&channel_write(&channel, "x"))["closed"], true);
}

#[test]
fn a_longer_channel_line_closes_the_channel() {
    let (handle, _, channel) = launched_channel(json!({
        "command": fixture("channel-flood.sh"),
        "channel": true,
        "deadlineMs": 20_000,
    }));
    let channel = channel.expect("a channel handle");
    let answer = json(&channel_read(&channel, Some(20_000)));
    assert_eq!(answer["closed"], true, "{answer}");
    assert_eq!(answer["reason"], "FRAME_TOO_LARGE", "{answer}");
    terminate(&handle, None);
}

#[test]
fn a_collected_handle_is_retired_but_keeps_the_reader_gate() {
    let (handle, _) = launched(json!({"command": fixture("exit-3.sh"), "deadlineMs": 5_000}));
    assert_eq!(collected(&handle)["exit"]["code"], 3);
    assert!(
        !handle_registered(&handle),
        "a collected handle releases its captures"
    );
    let again = json(&read(&handle, None));
    assert_eq!(again["status"], "refused", "{again}");
    assert_eq!(again["code"], "READER_EXISTS", "{again}");
}

#[test]
fn a_terminated_handle_is_retired_and_keeps_its_exit() {
    let (handle, _) = launched(json!({"command": fixture("sleep-30.sh"), "deadlineMs": 10_000}));
    assert_eq!(json(&terminate(&handle, Some("SIGKILL"))), json!({}));
    let exit = json(&exited(&handle));
    assert_eq!(exit["signal"], "SIGKILL", "{exit}");
    assert!(
        !handle_registered(&handle),
        "an observed terminated handle is retired"
    );
    assert_eq!(
        json(&exited(&handle))["signal"],
        "SIGKILL",
        "the tombstone keeps the exit answerable"
    );

    let (handle, _) = launched(json!({"command": fixture("sleep-30.sh"), "deadlineMs": 10_000}));
    let reclaimed = json(&terminate_and_reclaim(&handle));
    assert_eq!(reclaimed["state"], "gone", "{reclaimed}");
    assert!(!handle_registered(&handle), "a reclaimed handle is retired");
}

#[test]
fn a_terminated_handle_still_collects_its_output() {
    let (handle, _) = launched(json!({
        "command": fixture("stdout-then-sleep.sh"),
        "deadlineMs": 15_000,
    }));
    // Wait for the fixture's own output instead of a guessed delay: the
    // sequential terminate then collect must keep what was already captured.
    let deadline = Instant::now() + Duration::from_secs(5);
    while !crate::supervision::stdout_waiting(&handle) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        crate::supervision::stdout_waiting(&handle),
        "the fixture wrote before termination"
    );
    assert_eq!(json(&terminate(&handle, Some("SIGKILL"))), json!({}));
    let collected = collected(&handle);
    assert_eq!(collected["stdout"], "ready\n", "{collected}");
    assert_eq!(collected["exit"]["signal"], "SIGKILL", "{collected}");
    assert!(
        !handle_registered(&handle),
        "the collect retires the handle"
    );
}

#[test]
fn abandoned_terminated_handles_are_evicted_beyond_the_capacity() {
    let (first, _) = launched(json!({
        "command": fixture("stdout-then-sleep.sh"),
        "deadlineMs": 15_000,
    }));
    let deadline = Instant::now() + Duration::from_secs(5);
    while !crate::supervision::stdout_waiting(&first) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    terminate(&first, None);
    let deadline = Instant::now() + Duration::from_secs(2);
    while !crate::supervision::handle_settled(&first) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        crate::supervision::handle_settled(&first),
        "the first tree settled"
    );
    // The oldest settled terminated handle is evicted once the live map is over
    // capacity, so repeated cancellations cannot retain captures forever.
    for _ in 0..(crate::supervision::MAX_LIVE_HANDLES + 2) {
        let (handle, _) =
            launched(json!({"command": fixture("sleep-30.sh"), "deadlineMs": 10_000}));
        terminate(&handle, None);
    }
    assert!(
        !handle_registered(&first),
        "the oldest abandoned terminated handle is evicted"
    );
    let collected = collected(&first);
    assert_eq!(
        collected["stdout"], "ready\n",
        "eviction keeps the captured output collectable: {collected}"
    );
    assert_eq!(collected["exit"]["signal"], "SIGKILL", "{collected}");
}

#[test]
fn channel_read_with_zero_timeout_drains_a_waiting_frame() {
    let (handle, _, channel) = launched_channel(json!({
        "command": fixture("channel-greet.sh"),
        "channel": true,
        "deadlineMs": 15_000,
    }));
    let channel = channel.expect("a channel handle");
    let first = json(&channel_read(&channel, Some(5_000)));
    assert_eq!(first, json!({"text": "one"}), "{first}");
    let second = json(&channel_read(&channel, Some(0)));
    assert_eq!(
        second,
        json!({"text": "two"}),
        "a zero timeout drains the socket: {second}"
    );
    let third = json(&channel_read(&channel, Some(0)));
    assert_eq!(third, json!({"timeout": true}), "{third}");
    assert_eq!(json(&terminate(&handle, None)), json!({}));
    assert!(
        !channel_registered(&channel),
        "terminate releases the channel"
    );
    let closed = json(&channel_read(&channel, Some(0)));
    assert_eq!(closed, json!({"closed": true}), "{closed}");
}

#[test]
fn a_settled_exit_releases_a_blocked_channel_reader() {
    // The leader exits at once and its descendant holds descriptor 3, so only
    // the settled-exit release can end the blocked read.
    let (handle, _, channel) = launched_channel(json!({
        "command": fixture("descendant.sh"),
        "channel": true,
        "deadlineMs": 20_000,
    }));
    let channel = channel.expect("a channel handle");
    let started = Instant::now();
    let answer = json(&channel_read(&channel, Some(8_000)));
    assert_eq!(
        answer,
        json!({"closed": true}),
        "released after the settle grace: {answer}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(7),
        "the release is bounded"
    );
    assert!(
        !channel_registered(&channel),
        "the released channel is deregistered"
    );
    let _ = terminate_and_reclaim(&handle);
}
