//! Anchored A-24 worktrees: create, reopen, observe and remove.
//!
//! The anchor is always derived from the mounted repository's canonical path as
//! `<parent>/<repo>.worktrees/factory/<factoryId>/<cellId>`; the caller only holds an opaque
//! `wt_<16hex>` handle. Removal follows the A-24 order — identity, registration, branch, unlock,
//! `git worktree remove --force --force`, re-stat absent — and never deletes the branch or runs a
//! repository-wide `git worktree prune`.

use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use serde_json::{Value, json};

use crate::{Code, Identity, Outcome, field_str, handle, optional_str, parse_object, repo};

/// One worktree this process created or opened.
#[derive(Debug, Clone)]
pub(crate) struct WorktreeMount {
    pub(crate) repo: PathBuf,
    pub(crate) factory_id: String,
    pub(crate) cell_id: String,
    pub(crate) anchor: PathBuf,
    pub(crate) base_head: String,
    pub(crate) identity: Identity,
}

static WORKTREES: LazyLock<Mutex<HashMap<String, WorktreeMount>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The mounted worktree behind a handle, if this process owns it.
pub(crate) fn lookup(worktree_handle: &str) -> Option<WorktreeMount> {
    let guard = WORKTREES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.get(worktree_handle).cloned()
}

fn register(worktree_handle: &str, mount: WorktreeMount) {
    let mut guard = WORKTREES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.insert(worktree_handle.to_string(), mount);
}

fn unregister(worktree_handle: &str) {
    let mut guard = WORKTREES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    guard.remove(worktree_handle);
}

fn branch_for(factory_id: &str, cell_id: &str) -> String {
    format!("factory/{factory_id}/{cell_id}")
}

fn lock_reason(factory_id: &str, cell_id: &str) -> String {
    format!("mstar-factory:{factory_id}/{cell_id}")
}

/// Maps a git failure to `IO_FAILED` unless the command timed out.
fn io_failed_unless_timeout(code: Code) -> Code {
    if code == Code::Timeout {
        Code::Timeout
    } else {
        Code::IoFailed
    }
}

/// The lexical anchor and its worktree root, built only from the canonical repository path.
fn anchor_paths(repo: &Path, factory_id: &str, cell_id: &str) -> Result<(PathBuf, PathBuf), Code> {
    if !crate::is_single_segment(factory_id) || !crate::is_single_segment(cell_id) {
        return Err(Code::InvalidInput);
    }
    let parent = repo.parent().ok_or(Code::RepoInvalid)?;
    let name = repo
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(Code::RepoInvalid)?;
    let root = parent.join(format!("{name}.worktrees"));
    let anchor = root.join("factory").join(factory_id).join(cell_id);
    Ok((root, anchor))
}

/// Creates missing anchor directories only after proving every existing component resolves to
/// its expected place, so a symlinked root or factory directory cannot redirect the anchor.
fn fence_directory(dir: &Path, expected: &Path) -> Result<(), Code> {
    match dir.canonicalize() {
        Ok(canon) => {
            if canon == expected {
                Ok(())
            } else {
                Err(Code::PathOutsideAnchor)
            }
        }
        Err(_) => {
            std::fs::create_dir_all(dir).map_err(|_| Code::IoFailed)?;
            let canon = dir.canonicalize().map_err(|_| Code::PathOutsideAnchor)?;
            if canon == expected {
                Ok(())
            } else {
                Err(Code::PathOutsideAnchor)
            }
        }
    }
}

/// Prepares the anchor's parents for a create and answers the canonical anchor path. An anchor
/// that already exists (or is a symlink) is refused: `WORKTREE_EXISTS` or `PATH_OUTSIDE_ANCHOR`.
fn fenced_create_anchor(
    repo: &Path,
    factory_id: &str,
    cell_id: &str,
) -> Result<PathBuf, Code> {
    let (root, anchor) = anchor_paths(repo, factory_id, cell_id)?;
    let parent = repo.parent().ok_or(Code::RepoInvalid)?;
    let name = repo
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(Code::RepoInvalid)?;
    let expected_parent = parent.canonicalize().map_err(|_| Code::RepoInvalid)?;
    let expected_root = expected_parent.join(format!("{name}.worktrees"));
    fence_directory(&root, &expected_root)?;
    let factory_dir = root.join("factory").join(factory_id);
    let expected_factory = expected_root.join("factory").join(factory_id);
    fence_directory(&factory_dir, &expected_factory)?;
    let expected_anchor = expected_factory.join(cell_id);
    if std::fs::symlink_metadata(&anchor).is_ok() {
        match anchor.canonicalize() {
            Ok(canon) if canon == expected_anchor => return Err(Code::WorktreeExists),
            _ => return Err(Code::PathOutsideAnchor),
        }
    }
    Ok(expected_anchor)
}

/// Canonicalizes an existing anchor and proves it still sits at its expected place.
fn fenced_existing_anchor(repo: &Path, factory_id: &str, cell_id: &str) -> Result<PathBuf, Code> {
    let (_, anchor) = anchor_paths(repo, factory_id, cell_id)?;
    let parent = repo.parent().ok_or(Code::RepoInvalid)?;
    let name = repo
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(Code::RepoInvalid)?;
    let expected_parent = parent.canonicalize().map_err(|_| Code::RepoInvalid)?;
    let expected_anchor = expected_parent
        .join(format!("{name}.worktrees"))
        .join("factory")
        .join(factory_id)
        .join(cell_id);
    let canon = anchor.canonicalize().map_err(|_| Code::WorktreeNotOwned)?;
    if canon != expected_anchor {
        return Err(Code::PathOutsideAnchor);
    }
    Ok(canon)
}

/// One registration line group from `git worktree list --porcelain`.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Registration {
    path: PathBuf,
    branch: Option<String>,
    locked: Option<String>,
}

fn registrations(repo: &Path) -> Result<Vec<Registration>, Code> {
    let text = crate::git_text(repo, &["worktree", "list", "--porcelain"])?;
    let mut out = Vec::new();
    let mut current: Option<Registration> = None;
    for line in text.lines() {
        if line.is_empty() {
            if let Some(registration) = current.take() {
                out.push(registration);
            }
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            if let Some(registration) = current.take() {
                out.push(registration);
            }
            current = Some(Registration {
                path: PathBuf::from(rest),
                branch: None,
                locked: None,
            });
        } else if let Some(registration) = current.as_mut() {
            if let Some(rest) = line.strip_prefix("branch ") {
                registration.branch = Some(rest.trim().to_string());
            } else if let Some(rest) = line.strip_prefix("locked") {
                registration.locked = Some(rest.trim().to_string());
            }
        }
    }
    if let Some(registration) = current.take() {
        out.push(registration);
    }
    Ok(out)
}

fn registration_for(repo: &Path, anchor: &Path) -> Result<Option<Registration>, Code> {
    for registration in registrations(repo)? {
        if registration.path == anchor
            || registration
                .path
                .canonicalize()
                .map(|path| path == anchor)
                .unwrap_or(false)
        {
            return Ok(Some(registration));
        }
    }
    Ok(None)
}

fn worktree_value(worktree_handle: &str, mount: &WorktreeMount) -> Value {
    json!({
        "worktreeHandle": worktree_handle,
        "factoryId": mount.factory_id,
        "cellId": mount.cell_id,
        "branch": branch_for(&mount.factory_id, &mount.cell_id),
        "baseHead": mount.base_head,
        "identity": mount.identity.to_json(),
    })
}

fn read_head(anchor: &Path) -> Result<String, Code> {
    let head = crate::git_text(anchor, &["rev-parse", "HEAD"])?
        .trim()
        .to_string();
    if crate::is_sha(&head) {
        Ok(head)
    } else {
        Err(Code::IoFailed)
    }
}

/// Writes the charter only inside the canonical anchor, after re-checking the A-15 ignore rule.
/// Every `.mstar`/`runtime` component must be a real directory and `charter.md` a regular file
/// opened without following a final symlink.
pub(crate) fn write_charter(anchor: &Path, text: &str) -> Result<(), Code> {
    let anchor_canon = anchor.canonicalize().map_err(|_| Code::PathOutsideAnchor)?;
    let component_ok = |path: &Path| -> Result<bool, Code> {
        match std::fs::symlink_metadata(path) {
            Ok(metadata) if !metadata.is_dir() => Err(Code::PathOutsideAnchor),
            Ok(_) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err(Code::IoFailed),
        }
    };
    // Prove every existing component is a real directory before any write or mkdir.
    let mut dir = anchor_canon.clone();
    for component in [".mstar", "runtime"] {
        dir.push(component);
        if !component_ok(&dir)? {
            break;
        }
    }
    match crate::git_ok(anchor, &["check-ignore", "-q", ".mstar/runtime/charter.md"]) {
        Ok(true) => {}
        Ok(false) => return Err(Code::GitignoreMissingMstar),
        Err(Code::Timeout) => return Err(Code::Timeout),
        Err(_) => return Err(Code::IoFailed),
    }
    let mut dir = anchor_canon;
    for component in [".mstar", "runtime"] {
        dir.push(component);
        if !component_ok(&dir)? {
            std::fs::create_dir(&dir).map_err(|_| Code::IoFailed)?;
        }
        let canon = dir.canonicalize().map_err(|_| Code::PathOutsideAnchor)?;
        if canon != dir {
            return Err(Code::PathOutsideAnchor);
        }
    }
    let charter_path = dir.join("charter.md");
    match std::fs::symlink_metadata(&charter_path) {
        Ok(metadata) if !metadata.file_type().is_file() => return Err(Code::PathOutsideAnchor),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(Code::IoFailed),
    }
    let mut options = std::fs::OpenOptions::new();
    options
        .write(true)
        .create(true)
        .truncate(true)
        .custom_flags(crate::O_NOFOLLOW);
    let mut file = match options.open(&charter_path) {
        Ok(file) => file,
        Err(_) => {
            return Err(match std::fs::symlink_metadata(&charter_path) {
                Ok(metadata) if !metadata.file_type().is_file() => Code::PathOutsideAnchor,
                _ => Code::IoFailed,
            });
        }
    };
    file.write_all(text.as_bytes()).map_err(|_| Code::IoFailed)?;
    Ok(())
}

/// Creates one locked worktree under the anchored path.
pub(crate) fn create(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let repo_handle = field_str(&object, "repoHandle")?;
    let factory_id = field_str(&object, "factoryId")?;
    let cell_id = field_str(&object, "cellId")?;
    let base_ref = optional_str(&object, "baseRef")?;
    let charter = optional_str(&object, "charterText")?;
    if !crate::is_single_segment(factory_id) || !crate::is_single_segment(cell_id) {
        return Err(Code::InvalidInput);
    }
    let base = base_ref.unwrap_or("HEAD");
    if !crate::is_base_ref(base) {
        return Err(Code::InvalidInput);
    }
    let mount = repo::lookup(repo_handle).ok_or(Code::RepoNotAttached)?;
    let repo_path = mount.path.canonicalize().map_err(|_| Code::RepoInvalid)?;
    match crate::git_ok(&repo_path, &["check-ignore", "-q", ".mstar/runtime/charter.md"]) {
        Ok(true) => {}
        Ok(false) => return Err(Code::GitignoreMissingMstar),
        Err(Code::Timeout) => return Err(Code::Timeout),
        Err(_) => return Err(Code::IoFailed),
    }
    let anchor = fenced_create_anchor(&repo_path, factory_id, cell_id)?;
    let branch = branch_for(factory_id, cell_id);
    let reason = lock_reason(factory_id, cell_id);
    let anchor_str = anchor.to_str().ok_or(Code::IoFailed)?;
    // A reclaimed attempt keeps its branch, so a re-dispatch attaches the existing branch
    // instead of failing on `-b`.
    let branch_exists = crate::git_ok(
        &repo_path,
        &[
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ],
    )
    .map_err(io_failed_unless_timeout)?;
    let added = if branch_exists {
        crate::git_ok(
            &repo_path,
            &[
                "worktree",
                "add",
                "--lock",
                "--reason",
                &reason,
                anchor_str,
                &branch,
            ],
        )
    } else {
        crate::git_ok(
            &repo_path,
            &[
                "worktree",
                "add",
                "--lock",
                "--reason",
                &reason,
                "-b",
                &branch,
                anchor_str,
                base,
            ],
        )
    }
    .map_err(io_failed_unless_timeout)?;
    if !added {
        return Err(Code::IoFailed);
    }
    let prepared = (|| -> Result<(String, Identity), Code> {
        let base_head = read_head(&anchor)?;
        if let Some(text) = charter {
            write_charter(&anchor, text)?;
        }
        let identity = crate::stat_identity(&anchor).ok_or(Code::IoFailed)?;
        Ok((base_head, identity))
    })();
    let (base_head, identity) = match prepared {
        Ok(values) => values,
        Err(code) => {
            let _ = crate::git_ok(&repo_path, &["worktree", "unlock", anchor_str]);
            let _ = crate::git_ok(
                &repo_path,
                &["worktree", "remove", "--force", "--force", anchor_str],
            );
            if !branch_exists {
                let _ = crate::git_ok(&repo_path, &["branch", "-D", &branch]);
            }
            return Err(code);
        }
    };
    let worktree_handle = handle("wt", &anchor);
    let mount = WorktreeMount {
        repo: repo_path,
        factory_id: factory_id.to_string(),
        cell_id: cell_id.to_string(),
        anchor,
        base_head,
        identity,
    };
    register(&worktree_handle, mount.clone());
    Ok(worktree_value(&worktree_handle, &mount))
}

/// Re-attaches one existing anchored worktree after a restart.
pub(crate) fn open(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let repo_handle = field_str(&object, "repoHandle")?;
    let factory_id = field_str(&object, "factoryId")?;
    let cell_id = field_str(&object, "cellId")?;
    if !crate::is_single_segment(factory_id) || !crate::is_single_segment(cell_id) {
        return Err(Code::InvalidInput);
    }
    let mount = repo::lookup(repo_handle).ok_or(Code::RepoNotAttached)?;
    let repo_path = mount.path.canonicalize().map_err(|_| Code::RepoInvalid)?;
    let anchor = fenced_existing_anchor(&repo_path, factory_id, cell_id)?;
    let branch = branch_for(factory_id, cell_id);
    let reason = lock_reason(factory_id, cell_id);
    let registration =
        registration_for(&repo_path, &anchor)?.ok_or(Code::WorktreeNotOwned)?;
    if registration.branch.as_deref() != Some(format!("refs/heads/{branch}").as_str()) {
        return Err(Code::WorktreeNotOwned);
    }
    if registration.locked.as_deref() != Some(reason.as_str()) {
        return Err(Code::WorktreeNotOwned);
    }
    let base_head = read_head(&anchor)?;
    let identity = crate::stat_identity(&anchor).ok_or(Code::WorktreeNotOwned)?;
    let worktree_handle = handle("wt", &anchor);
    let mount = WorktreeMount {
        repo: repo_path,
        factory_id: factory_id.to_string(),
        cell_id: cell_id.to_string(),
        anchor,
        base_head,
        identity,
    };
    register(&worktree_handle, mount.clone());
    Ok(worktree_value(&worktree_handle, &mount))
}

/// Bounded porcelain v2 status text.
pub(crate) fn status(worktree_handle: &str) -> Outcome {
    let mount = lookup(worktree_handle).ok_or(Code::WorktreeNotOwned)?;
    let text = crate::git_text_limited(
        &mount.anchor,
        &["status", "--porcelain=v2", "--branch"],
        crate::LIMIT_STATUS,
    )?;
    Ok(json!({ "text": text }))
}

/// Bounded `git diff --stat` text against `base_ref` or `HEAD`.
pub(crate) fn diff(worktree_handle: &str, base_ref: Option<String>) -> Outcome {
    let mount = lookup(worktree_handle).ok_or(Code::WorktreeNotOwned)?;
    let base = match base_ref.as_deref() {
        Some(value) => {
            if !crate::is_base_ref(value) {
                return Err(Code::InvalidInput);
            }
            value
        }
        None => "HEAD",
    };
    let stat_text = crate::git_text_limited(
        &mount.anchor,
        &["diff", "--stat", base],
        crate::LIMIT_DIFF,
    )?;
    Ok(json!({ "statText": stat_text }))
}

/// The worktree's current HEAD commit.
pub(crate) fn head(worktree_handle: &str) -> Outcome {
    let mount = lookup(worktree_handle).ok_or(Code::WorktreeNotOwned)?;
    let head = read_head(&mount.anchor)?;
    Ok(json!({ "head": head }))
}

/// Removes one owned worktree in A-24 order, leaving its branch in place.
pub(crate) fn remove(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let worktree_handle = field_str(&object, "worktreeHandle")?;
    let expect_value = object.get("expectIdentity").ok_or(Code::InvalidInput)?;
    let expect = Identity::from_json(expect_value).ok_or(Code::InvalidInput)?;
    let mount = lookup(worktree_handle).ok_or(Code::WorktreeNotOwned)?;
    let repo_path = mount.repo.canonicalize().map_err(|_| Code::RepoInvalid)?;
    let (_, expected_anchor) = anchor_paths(&repo_path, &mount.factory_id, &mount.cell_id)?;
    if handle("wt", &expected_anchor) != worktree_handle {
        return Err(Code::WorktreeNotOwned);
    }
    if std::fs::symlink_metadata(&expected_anchor).is_err() {
        // Gone already: a leftover registration still needs an owner, otherwise this is done.
        if registration_for(&repo_path, &expected_anchor)?.is_some() {
            return Err(Code::WorktreeNotOwned);
        }
        unregister(worktree_handle);
        return Ok(json!({ "removed": true }));
    }
    let anchor = fenced_existing_anchor(&repo_path, &mount.factory_id, &mount.cell_id)?;
    let identity = crate::stat_identity(&anchor).ok_or(Code::WorktreeNotOwned)?;
    if identity != expect {
        return Err(Code::WorktreeNotOwned);
    }
    let registration = registration_for(&repo_path, &anchor)?.ok_or(Code::WorktreeNotOwned)?;
    let branch = branch_for(&mount.factory_id, &mount.cell_id);
    if registration.branch.as_deref() != Some(format!("refs/heads/{branch}").as_str()) {
        return Err(Code::WorktreeNotOwned);
    }
    let anchor_str = anchor.to_str().ok_or(Code::IoFailed)?;
    if registration.locked.is_some() {
        let _ = crate::git_ok(&repo_path, &["worktree", "unlock", anchor_str]);
    }
    let removed = match crate::git_ok(
        &repo_path,
        &["worktree", "remove", "--force", "--force", anchor_str],
    ) {
        Ok(removed) => removed,
        Err(Code::Timeout) => return Err(Code::Timeout),
        Err(_) => false,
    };
    if crate::stat_identity(&anchor).is_some() {
        return Err(Code::WorktreeRemoveFailed);
    }
    if !removed {
        return Err(Code::WorktreeRemoveFailed);
    }
    unregister(worktree_handle);
    Ok(json!({ "removed": true }))
}
