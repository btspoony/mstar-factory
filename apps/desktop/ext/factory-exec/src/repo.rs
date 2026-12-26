//! Repository mounts: attach, verify, detach and restart rehydration.
//!
//! A caller only ever holds an opaque `repo_<16hex>` handle; the canonical path stays in this
//! process's registry and is never echoed back.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use serde_json::{Map, Value, json};

use crate::{Code, Outcome, field_str, git_ok, git_text, handle};

/// One mounted repository: its canonical top-level directory.
#[derive(Debug, Clone)]
pub(crate) struct RepoMount {
    pub(crate) path: PathBuf,
}

static REPOS: LazyLock<Mutex<HashMap<String, RepoMount>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The mounted repository behind a handle, if this process mounted it.
pub(crate) fn lookup(repo_handle: &str) -> Option<RepoMount> {
    let guard = REPOS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.get(repo_handle).cloned()
}

fn register(repo_handle: &str, path: PathBuf) {
    let mut guard = REPOS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.insert(repo_handle.to_string(), RepoMount { path });
}

fn unregister(repo_handle: &str) -> bool {
    let mut guard = REPOS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.remove(repo_handle).is_some()
}

/// What one validation pass learned about a repository directory.
struct RepoInfo {
    canon: PathBuf,
    display_name: String,
    default_branch: String,
    ignores_mstar: bool,
    head_commit: String,
}

/// Maps a git failure to `REPO_INVALID` unless the command timed out.
fn invalid_unless_timeout(code: Code) -> Code {
    if code == Code::Timeout {
        Code::Timeout
    } else {
        Code::RepoInvalid
    }
}

/// Canonicalizes `path` and proves it is a Git top-level with a commit and a readable ignore
/// state for `.mstar/runtime/charter.md`.
fn validate(path: &Path) -> Result<RepoInfo, Code> {
    let canon = path.canonicalize().map_err(|_| Code::RepoInvalid)?;
    if !canon.is_dir() || !canon.join(".git").exists() {
        return Err(Code::RepoInvalid);
    }
    let top = git_text(&canon, &["rev-parse", "--show-toplevel"])
        .map_err(invalid_unless_timeout)?;
    let top = PathBuf::from(top.trim())
        .canonicalize()
        .map_err(|_| Code::RepoInvalid)?;
    if top != canon {
        return Err(Code::RepoInvalid);
    }
    let ignores_mstar = git_ok(&canon, &["check-ignore", "-q", ".mstar/runtime/charter.md"])
        .map_err(invalid_unless_timeout)?;
    let origin_head = match git_text(&canon, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
        Ok(text) => text
            .trim()
            .strip_prefix("origin/")
            .filter(|name| !name.is_empty())
            .map(str::to_string),
        Err(Code::Timeout) => return Err(Code::Timeout),
        Err(_) => None,
    };
    let default_branch = match origin_head {
        Some(branch) => branch,
        None => match git_text(&canon, &["rev-parse", "--abbrev-ref", "HEAD"]) {
            Ok(text) => {
                let name = text.trim();
                if name.is_empty() || name == "HEAD" {
                    "main".to_string()
                } else {
                    name.to_string()
                }
            }
            Err(Code::Timeout) => return Err(Code::Timeout),
            Err(_) => "main".to_string(),
        },
    };
    let head_commit =
        git_text(&canon, &["rev-parse", "HEAD"]).map_err(invalid_unless_timeout)?;
    let head_commit = head_commit.trim().to_string();
    if !crate::is_sha(&head_commit) {
        return Err(Code::RepoInvalid);
    }
    let display_name = canon
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_string)
        .ok_or(Code::RepoInvalid)?;
    Ok(RepoInfo {
        canon,
        display_name,
        default_branch,
        ignores_mstar,
        head_commit,
    })
}

fn attach_value(repo_handle: &str, info: &RepoInfo) -> Value {
    json!({
        "repoHandle": repo_handle,
        "displayName": info.display_name,
        "defaultBranch": info.default_branch,
        "ignoresMstar": info.ignores_mstar,
        "headCommit": info.head_commit,
    })
}

fn active_value(repo_handle: &str, info: &RepoInfo) -> Value {
    let mut map = match attach_value(repo_handle, info) {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    map.insert("status".into(), Value::String("active".into()));
    Value::Object(map)
}

/// Mounts a repository and answers its handle and facts.
pub(crate) fn attach(repo_path: &str) -> Outcome {
    if repo_path.is_empty() || repo_path.contains('\0') {
        return Err(Code::InvalidInput);
    }
    let info = validate(Path::new(repo_path))?;
    let repo_handle = handle("repo", &info.canon);
    register(&repo_handle, info.canon.clone());
    Ok(attach_value(&repo_handle, &info))
}

/// Re-validates persisted mounts after a restart. A stale entry is reported, never thrown.
pub(crate) fn rehydrate(entries_json: &str) -> Outcome {
    let value: Value = serde_json::from_str(entries_json).map_err(|_| Code::InvalidInput)?;
    let entries = value.as_array().ok_or(Code::InvalidInput)?;
    let mut results = Vec::with_capacity(entries.len());
    for entry in entries {
        let object = entry.as_object().ok_or(Code::InvalidInput)?;
        let repo_handle = field_str(object, "repoHandle")?;
        let mut active = None;
        let mut timed_out = false;
        if let Some(path) = object.get("path").and_then(Value::as_str) {
            if !path.is_empty() && !path.contains('\0') {
                match validate(Path::new(path)) {
                    Ok(info) => {
                        if handle("repo", &info.canon) == repo_handle {
                            register(repo_handle, info.canon.clone());
                            active = Some(active_value(repo_handle, &info));
                        }
                    }
                    Err(Code::Timeout) => timed_out = true,
                    Err(_) => {}
                }
            }
        }
        if let Some(value) = active {
            results.push(value);
        } else if timed_out {
            // A timed-out probe is not evidence that the repository is stale: keep the live
            // mount registered and report the closed timeout outcome for this entry.
            results.push(json!({
                "repoHandle": repo_handle,
                "status": "timeout",
                "code": "TIMEOUT",
            }));
        } else {
            unregister(repo_handle);
            results.push(json!({ "repoHandle": repo_handle, "status": "stale" }));
        }
    }
    Ok(json!({ "results": results }))
}

/// Re-validates one mounted repository.
pub(crate) fn verify(repo_handle: &str) -> Outcome {
    let mount = lookup(repo_handle).ok_or(Code::RepoNotAttached)?;
    let info = validate(&mount.path)?;
    register(repo_handle, info.canon.clone());
    Ok(attach_value(repo_handle, &info))
}

/// Drops one mount.
pub(crate) fn detach(repo_handle: &str) -> Outcome {
    if unregister(repo_handle) {
        Ok(json!({ "detached": true }))
    } else {
        Err(Code::RepoNotAttached)
    }
}

