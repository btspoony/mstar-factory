//! Herdr window control and read-only template listing.
//!
//! `herdr_focus` runs a closed argv array with no shell. `list_herdr_templates` reads only
//! regular Markdown files directly inside `$HOME/.config/herdr-core/templates`, rejecting
//! symlinks, non-`.md` names, oversized files and anything canonicalized outside that directory.

use std::ffi::OsStr;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::process::Command;

use serde_json::{Map, Value, json};

use crate::{Code, Outcome, RunFailure};

/// One template file may hold at most 256 KiB; larger files are skipped.
const MAX_TEMPLATE_BYTES: usize = 256 * 1024;

/// At most 64 template files are returned, in filename order.
const MAX_TEMPLATES: usize = 64;

/// Focuses one `hc` terminal in the running Herdr window: `{ focused: true, address }`.
pub(crate) fn herdr_focus(address: &str) -> Outcome {
    if !crate::is_address(address) {
        return Err(Code::InvalidInput);
    }
    let mut cmd = Command::new("herdr-app");
    cmd.args(["do", "agent.focus", "--terminal", address]);
    crate::apply_enriched_path(&mut cmd);
    match crate::run_status(cmd) {
        Ok(true) => Ok(json!({ "focused": true, "address": address })),
        Ok(false) => Err(Code::HerdrUnavailable),
        Err(RunFailure::NotFound) => Err(Code::HerdrNotInstalled),
        Err(RunFailure::Timeout) => Err(Code::Timeout),
        Err(_) => Err(Code::HerdrUnavailable),
    }
}

/// Lists `$HOME/.config/herdr-core/templates/*.md` sorted by filename: `{ templates }`.
pub(crate) fn list_herdr_templates() -> Outcome {
    list_herdr_templates_in_home(std::env::var_os("HOME").as_deref())
}

/// Resolves `$HOME/.config/herdr-core/templates` from an explicit home value, rejecting a
/// symlink or non-directory at any anchor component before reading templates.
pub(crate) fn list_herdr_templates_in_home(home: Option<&OsStr>) -> Outcome {
    let Some(home) = home.filter(|value| !value.is_empty()) else {
        return Err(Code::IoFailed);
    };
    let home = Path::new(home);
    if !home.is_absolute() {
        return Err(Code::IoFailed);
    }
    let config = home.join(".config");
    let core = config.join("herdr-core");
    let templates = core.join("templates");
    for component in [home, config.as_path(), core.as_path(), templates.as_path()] {
        match std::fs::symlink_metadata(component) {
            Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
                return Err(Code::PathOutsideAnchor);
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(json!({ "templates": [] }));
            }
            Err(_) => return Err(Code::IoFailed),
        }
    }
    list_herdr_templates_in(&templates)
}

/// Reads bounded regular `.md` files directly inside `dir`, skipping any entry that is not a
/// regular file within the canonical template directory.
pub(crate) fn list_herdr_templates_in(dir: &Path) -> Outcome {
    match std::fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(Code::PathOutsideAnchor);
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({ "templates": [] }));
        }
        Err(_) => return Err(Code::IoFailed),
    }
    let canon_dir = dir.canonicalize().map_err(|_| Code::IoFailed)?;
    let entries = std::fs::read_dir(&canon_dir).map_err(|_| Code::IoFailed)?;
    let mut names = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.len() <= 3 || !name.ends_with(".md") {
            continue;
        }
        names.push(name);
    }
    names.sort();

    let mut templates = Vec::new();
    for name in names {
        if templates.len() >= MAX_TEMPLATES {
            break;
        }
        let path = canon_dir.join(&name);
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink()
            || !meta.is_file()
            || meta.len() > MAX_TEMPLATE_BYTES as u64
        {
            continue;
        }
        let Ok(canon) = path.canonicalize() else {
            continue;
        };
        if canon.parent() != Some(canon_dir.as_path()) {
            continue;
        }
        let Ok(mut file) = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(crate::O_NOFOLLOW)
            .open(&path)
        else {
            continue;
        };
        let mut buf = Vec::with_capacity((meta.len() as usize).min(MAX_TEMPLATE_BYTES));
        let mut limited = (&mut file).take((MAX_TEMPLATE_BYTES as u64).saturating_add(1));
        if limited.read_to_end(&mut buf).is_err() || buf.len() > MAX_TEMPLATE_BYTES {
            continue;
        }
        let Ok(content) = String::from_utf8(buf) else {
            continue;
        };
        let mut entry = Map::new();
        entry.insert("name".into(), json!(name));
        entry.insert("content".into(), json!(content));
        templates.push(Value::Object(entry));
    }

    Ok(json!({ "templates": templates }))
}
