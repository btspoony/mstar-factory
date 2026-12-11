//! The read-only port's contract, against the fake core in `tests/fake-core/`.
//!
//! Each success case also proves no other method was sent: the fixture exits 3
//! on anything but `hello` followed by `terminal.list`, so a parsed answer is
//! only possible when those two requests were the whole conversation.

use std::collections::BTreeMap;
use std::path::Path;

use mstar_hc::protocol::{list, version};
use serde_json::Value;

fn fixture(name: &str) -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fake-core")
        .join(name)
        .to_str()
        .expect("fixture path")
        .to_owned()
}

fn labels(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs
        .iter()
        .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
        .collect()
}

fn json(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|error| panic!("JSON text: {error}: {raw}"))
}

fn refused(raw: &str, code: &str) -> Value {
    let value = json(raw);
    assert_eq!(value["status"], "unavailable", "{value}");
    assert_eq!(value["code"], code, "{value}");
    assert!(
        value.get("terminals").is_none(),
        "a refusal is never an empty list: {value}"
    );
    assert!(
        value["reason"]
            .as_str()
            .is_some_and(|reason| !reason.is_empty()),
        "a refusal names fixed copy: {value}"
    );
    value
}

#[test]
fn a_missing_binary_is_named() {
    refused(&version("/nonexistent/mstar-hc"), "HC_BINARY_NOT_FOUND");
    refused(
        &list("/nonexistent/mstar-hc", &labels(&[])),
        "HC_BINARY_NOT_FOUND",
    );
}

#[test]
fn a_relative_or_bare_binary_is_not_found() {
    let relative = "./tests/fake-core/ok.sh";
    assert!(Path::new(relative).is_file(), "the fixture is present");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(relative)
            .expect("fixture")
            .permissions()
            .mode();
        assert!(mode & 0o111 != 0, "the fixture is executable");
    }
    refused(&version(relative), "HC_BINARY_NOT_FOUND");
    refused(&list(relative, &labels(&[])), "HC_BINARY_NOT_FOUND");
    refused(&version("hc"), "HC_BINARY_NOT_FOUND");
}

#[test]
fn a_core_that_exits_is_unreachable() {
    refused(&version(&fixture("exit.sh")), "HC_CORE_UNREACHABLE");
    refused(
        &list(&fixture("exit.sh"), &labels(&[])),
        "HC_CORE_UNREACHABLE",
    );
}

#[test]
fn a_core_that_stays_silent_is_unreachable() {
    refused(&version(&fixture("silent.sh")), "HC_CORE_UNREACHABLE");
}

#[test]
fn an_old_core_is_unsupported() {
    let value = refused(&version(&fixture("old.sh")), "HC_CORE_UNSUPPORTED");
    assert!(value.get("detail").is_none(), "{value}");
}

#[test]
fn a_prerelease_below_the_floor_is_unsupported() {
    refused(&version(&fixture("prerelease.sh")), "HC_CORE_UNSUPPORTED");
}

#[test]
fn a_version_with_a_trailing_suffix_is_unsupported() {
    refused(&version(&fixture("garbage.sh")), "HC_CORE_UNSUPPORTED");
}

#[test]
fn the_floor_version_is_answered() {
    let value = json(&version(&fixture("floor.sh")));
    assert_eq!(value["status"], "ok", "{value}");
    assert_eq!(value["version"], "0.1.22", "{value}");
}

#[test]
fn an_unsupported_generation_is_unsupported() {
    let value = refused(&version(&fixture("unsupported.sh")), "HC_CORE_UNSUPPORTED");
    assert_eq!(value["detail"], "unsupported_generation", "{value}");
}

#[test]
fn the_current_version_is_answered() {
    let value = json(&version(&fixture("ok.sh")));
    assert_eq!(value["status"], "ok", "{value}");
    assert_eq!(value["version"], "0.1.23", "{value}");
    let methods = value["methods"].as_array().expect("methods");
    assert!(
        methods.iter().any(|method| method == "terminal.list"),
        "{value}"
    );
}

#[test]
fn a_malformed_line_is_refused() {
    refused(
        &list(&fixture("malformed.sh"), &labels(&[])),
        "HC_RESPONSE_MALFORMED",
    );
}

#[test]
fn a_null_error_is_malformed() {
    refused(&version(&fixture("null-error.sh")), "HC_RESPONSE_MALFORMED");
    refused(
        &list(&fixture("null-list-error.sh"), &labels(&[])),
        "HC_RESPONSE_MALFORMED",
    );
}

#[test]
fn an_error_without_an_integer_code_is_malformed() {
    refused(&version(&fixture("bad-error.sh")), "HC_RESPONSE_MALFORMED");
}

#[test]
fn excess_output_is_refused() {
    refused(
        &list(&fixture("flood.sh"), &labels(&[])),
        "HC_RESPONSE_MALFORMED",
    );
}

#[test]
fn a_blocked_request_still_answers_within_the_bound() {
    let huge = "x".repeat(1024 * 1024);
    let started = std::time::Instant::now();
    refused(
        &list(&fixture("noread.sh"), &labels(&[("factory_id", &huge)])),
        "HC_CORE_UNREACHABLE",
    );
    assert!(
        started.elapsed() < std::time::Duration::from_secs(10),
        "the reply deadline covers request delivery"
    );
}

#[test]
fn a_reply_before_delivery_is_not_success() {
    let huge = "x".repeat(1024 * 1024);
    // The core answers `terminal.list` before reading it, so the request is
    // still in the pipe when the matching reply arrives.
    refused(
        &list(&fixture("early.sh"), &labels(&[("factory_id", &huge)])),
        "HC_CORE_UNREACHABLE",
    );
}

#[test]
fn an_empty_list_stays_an_empty_list() {
    let value = json(&list(&fixture("empty.sh"), &labels(&[])));
    assert_eq!(value["status"], "ok", "{value}");
    assert_eq!(
        value["terminals"].as_array().map(Vec::len),
        Some(0),
        "{value}"
    );
}

#[test]
fn a_labelled_terminal_is_listed() {
    let value = json(&list(&fixture("ok.sh"), &labels(&[("factory_id", "f1")])));
    assert_eq!(value["status"], "ok", "{value}");
    let terminals = value["terminals"].as_array().expect("terminals");
    assert_eq!(terminals.len(), 1, "{value}");
    assert_eq!(terminals[0]["address"], "t7", "{value}");
    assert_eq!(terminals[0]["labels"]["factory_id"], "f1", "{value}");
    assert_eq!(terminals[0]["state"], "live", "{value}");
}

#[test]
fn the_labels_reach_the_core() {
    let value = json(&list(
        &fixture("labels.sh"),
        &labels(&[("factory_id", "f1")]),
    ));
    assert_eq!(value["status"], "ok", "{value}");
    refused(
        &list(&fixture("labels.sh"), &labels(&[("factory_id", "f2")])),
        "HC_LIST_REFUSED",
    );
}

#[test]
fn a_refused_list_keeps_its_kind() {
    let value = refused(
        &list(&fixture("refuse.sh"), &labels(&[])),
        "HC_LIST_REFUSED",
    );
    assert_eq!(value["detail"], "invalid_labels", "{value}");
}

#[test]
fn the_child_gets_an_explicit_environment() {
    let value = json(&list(&fixture("env.sh"), &labels(&[])));
    assert_eq!(value["status"], "ok", "{value}");
    let labels = &value["terminals"][0]["labels"];
    assert_ne!(labels["home"], "unset", "{value}");
    for key in ["hc_session", "hc_socket"] {
        assert_eq!(labels[key], "unset", "{key} reached the child: {value}");
    }
}

#[test]
fn only_hello_and_terminal_list_are_named() {
    let sources = [
        include_str!("../src/lib.rs"),
        include_str!("../src/protocol.rs"),
    ];
    let forbidden = [
        "terminal.run",
        "terminal.kill",
        "terminal.rm",
        "terminal.label",
        "terminal.keep",
        "terminal.send",
        "terminal.keys",
        "terminal.interrupt",
        "terminal.attach",
        "terminal.read",
        "terminal.put",
        "server.start",
        "server.stop",
        "server.restart",
        "machine.",
        "file.",
        "doc.",
        "events.subscribe",
    ];
    for source in sources {
        for name in forbidden {
            assert!(
                !source.contains(name),
                "the crate names {name}, which is not the read-only surface"
            );
        }
    }
}
