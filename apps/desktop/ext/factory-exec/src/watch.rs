//! Cross-platform filesystem watchers and bounded outbox scanning/acking.
//!
//! Watchers use `notify::recommended_watcher` and emit coalesced events into a bounded queue.
//! Outbox reads and acks reject symlinks, dotfiles, `*.tmp`, and path traversal segments.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::{Value, json};

use crate::{Code, Outcome, field_str, optional_str, parse_object, repo};

const DEFAULT_WATCH_BUFFER: usize = 256;
const MIN_WATCH_BUFFER: usize = 16;
const MAX_WATCH_BUFFER: usize = 4096;
const DEFAULT_OUTBOX_MAX_BYTES: usize = 64 * 1024;
const CAP_OUTBOX_MAX_BYTES: usize = 256 * 1024;

static NEXT_WATCH: AtomicU64 = AtomicU64::new(1);

struct WatchEventQueue {
    events: VecDeque<Value>,
    pending_paths: HashSet<String>,
    dropped: u64,
    max: usize,
}

impl WatchEventQueue {
    fn new(max: usize) -> Self {
        Self {
            events: VecDeque::with_capacity(max.min(256)),
            pending_paths: HashSet::new(),
            dropped: 0,
            max,
        }
    }

    fn push_coalesced(&mut self, path: String, file_name: Option<String>, kind: &str) {
        if self.pending_paths.contains(&path) {
            return;
        }
        if self.events.len() >= self.max {
            if let Some(evicted) = self.events.pop_front() {
                if let Some(old_path) = evicted.get("path").and_then(Value::as_str) {
                    self.pending_paths.remove(old_path);
                }
            }
            self.dropped = self.dropped.saturating_add(1);
        }
        self.pending_paths.insert(path.clone());
        let mut entry = serde_json::Map::new();
        entry.insert("path".into(), Value::String(path));
        if let Some(name) = file_name {
            entry.insert("fileName".into(), Value::String(name));
        }
        entry.insert("kind".into(), Value::String(kind.into()));
        self.events.push_back(Value::Object(entry));
    }

    fn drain(&mut self, limit: usize) -> (Vec<Value>, u64) {
        let count = limit.min(self.events.len());
        let events: Vec<Value> = self.events.drain(..count).collect();
        for ev in &events {
            if let Some(path) = ev.get("path").and_then(Value::as_str) {
                self.pending_paths.remove(path);
            }
        }
        let dropped = self.dropped;
        self.dropped = 0;
        (events, dropped)
    }
}

struct WatchHandle {
    _watcher: RecommendedWatcher,
    queue: Arc<Mutex<WatchEventQueue>>,
}

static WATCHERS: LazyLock<Mutex<HashMap<String, WatchHandle>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn clamp_watch_buffer(value: Option<&Value>) -> Result<usize, Code> {
    match value {
        None | Some(Value::Null) => Ok(DEFAULT_WATCH_BUFFER),
        Some(value) => match value.as_u64() {
            Some(n) => Ok((n as usize).clamp(MIN_WATCH_BUFFER, MAX_WATCH_BUFFER)),
            None => Err(Code::InvalidInput),
        },
    }
}

fn clamp_drain_limit(value: Option<&Value>) -> Result<usize, Code> {
    match value {
        None | Some(Value::Null) => Ok(MAX_WATCH_BUFFER),
        Some(value) => match value.as_u64() {
            Some(n) if n >= 1 => Ok((n as usize).min(MAX_WATCH_BUFFER)),
            _ => Err(Code::InvalidInput),
        },
    }
}

fn event_kind_str(kind: &EventKind) -> Option<&'static str> {
    match kind {
        EventKind::Create(_) => Some("create"),
        EventKind::Modify(_) => Some("modify"),
        EventKind::Remove(_) => Some("remove"),
        _ => None,
    }
}

fn is_ignored_name(name: &str) -> bool {
    name.starts_with('.') || name.ends_with(".tmp")
}

fn validate_abs_dir_arg(raw: &str) -> Result<PathBuf, Code> {
    if !crate::is_safe_value(raw) {
        return Err(Code::InvalidInput);
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(Code::InvalidInput);
    }
    Ok(path)
}

fn ensure_real_dir(path: &Path) -> Result<(), Code> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                Err(Code::PathOutsideAnchor)
            } else {
                Ok(())
            }
        }
        Err(_) => Err(Code::IoFailed),
    }
}

/// Validates a single safe `.json` filename for outbox operations.
pub(crate) fn is_safe_outbox_json_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && !name.contains("..")
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
        && !name.contains('\n')
        && !name.contains('\r')
        && !name.ends_with(".tmp")
        && name.ends_with(".json")
}

/// Starts a non-recursive outbox directory watcher filtering dotfiles and `*.tmp`.
pub(crate) fn start_outbox_watch(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let factory_id = field_str(&object, "factoryId")?;
    if !crate::is_single_segment(factory_id) {
        return Err(Code::InvalidInput);
    }
    let outbox_raw = field_str(&object, "outboxDir")?;
    let outbox_dir = validate_abs_dir_arg(outbox_raw)?;
    let max_buffer = clamp_watch_buffer(object.get("maxBuffer"))?;

    match std::fs::symlink_metadata(&outbox_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(Code::PathOutsideAnchor);
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let parent = outbox_dir.parent().ok_or(Code::InvalidInput)?;
            if !parent.is_dir() {
                return Err(Code::IoFailed);
            }
            std::fs::create_dir(&outbox_dir).map_err(|_| Code::IoFailed)?;
            ensure_real_dir(&outbox_dir)?;
        }
        Err(_) => return Err(Code::IoFailed),
    }

    let queue = Arc::new(Mutex::new(WatchEventQueue::new(max_buffer)));
    let callback_queue = Arc::clone(&queue);
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        let Ok(event) = res else { return };
        let Some(kind) = event_kind_str(&event.kind) else {
            return;
        };
        let mut guard = callback_queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for path in event.paths {
            let Some(name_os) = path.file_name() else {
                continue;
            };
            let name = name_os.to_string_lossy();
            if is_ignored_name(&name) {
                continue;
            }
            guard.push_coalesced(
                path.to_string_lossy().into_owned(),
                Some(name.into_owned()),
                kind,
            );
        }
    })
    .map_err(|_| Code::IoFailed)?;

    watcher
        .watch(&outbox_dir, RecursiveMode::NonRecursive)
        .map_err(|_| Code::IoFailed)?;

    let watch_id = format!("w_{:x}", NEXT_WATCH.fetch_add(1, Ordering::Relaxed));
    WATCHERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            watch_id.clone(),
            WatchHandle {
                _watcher: watcher,
                queue,
            },
        );

    Ok(json!({
        "watchId": watch_id,
        "kind": "outbox",
        "factoryId": factory_id,
    }))
}

/// Starts a recursive watcher on existing `<harness>/{notes,evidence,runs}` directories.
pub(crate) fn start_mstar_watch(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let harness_dir = if let Some(raw) = optional_str(&object, "harnessPath")? {
        validate_abs_dir_arg(raw)?
    } else if let Some(repo_handle) = optional_str(&object, "repoHandle")? {
        let mount = repo::lookup(repo_handle).ok_or(Code::RepoNotAttached)?;
        mount.path.join(".mstar")
    } else {
        return Err(Code::InvalidInput);
    };
    let max_buffer = clamp_watch_buffer(object.get("maxBuffer"))?;

    let queue = Arc::new(Mutex::new(WatchEventQueue::new(max_buffer)));
    let callback_queue = Arc::clone(&queue);
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
        let Ok(event) = res else { return };
        let Some(kind) = event_kind_str(&event.kind) else {
            return;
        };
        let mut guard = callback_queue
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for path in event.paths {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned());
            if let Some(ref n) = name {
                if is_ignored_name(n) {
                    continue;
                }
            }
            guard.push_coalesced(path.to_string_lossy().into_owned(), name, kind);
        }
    })
    .map_err(|_| Code::IoFailed)?;

    let mut watched_subdirs = Vec::new();
    for subdir in ["notes", "evidence", "runs"] {
        let path = harness_dir.join(subdir);
        if let Ok(meta) = std::fs::symlink_metadata(&path) {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                watcher
                    .watch(&path, RecursiveMode::Recursive)
                    .map_err(|_| Code::IoFailed)?;
                watched_subdirs.push(subdir);
            }
        }
    }

    let watch_id = format!("w_{:x}", NEXT_WATCH.fetch_add(1, Ordering::Relaxed));
    WATCHERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(
            watch_id.clone(),
            WatchHandle {
                _watcher: watcher,
                queue,
            },
        );

    Ok(json!({
        "watchId": watch_id,
        "kind": "mstar",
        "watchedSubdirs": watched_subdirs,
    }))
}

/// Drains coalesced filesystem events from a watcher queue.
pub(crate) fn drain_watch_events(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let watch_id = field_str(&object, "watchId")?;
    if !crate::is_single_segment(watch_id) {
        return Err(Code::InvalidInput);
    }
    let limit = clamp_drain_limit(object.get("maxEvents"))?;
    let queue = {
        let map = WATCHERS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        map.get(watch_id)
            .map(|handle| Arc::clone(&handle.queue))
            .ok_or(Code::InvalidInput)?
    };
    let (events, dropped) = queue
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .drain(limit);
    Ok(json!({
        "watchId": watch_id,
        "events": events,
        "dropped": dropped,
    }))
}

/// Stops one watcher (or all when `watchId` is omitted).
pub(crate) fn stop_watch(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let watch_id = optional_str(&object, "watchId")?;
    match watch_id {
        Some(id) => {
            if !crate::is_single_segment(id) {
                return Err(Code::InvalidInput);
            }
            let removed = WATCHERS
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(id);
            let count = if removed.is_some() { 1 } else { 0 };
            Ok(json!({ "stopped": true, "count": count }))
        }
        None => {
            let count = stop_all();
            Ok(json!({ "stopped": true, "count": count }))
        }
    }
}

/// Stops every active watcher.
pub(crate) fn stop_all() -> usize {
    let mut map = WATCHERS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let count = map.len();
    map.clear();
    count
}

/// Reads bounded regular `*.json` files from an outbox directory, skipping symlinks, dotfiles,
/// `*.tmp`, and oversized files.
pub(crate) fn scan_outbox(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let outbox_raw = field_str(&object, "outboxDir")?;
    let outbox_dir = validate_abs_dir_arg(outbox_raw)?;
    let max_bytes = match object.get("maxBytes") {
        None | Some(Value::Null) => DEFAULT_OUTBOX_MAX_BYTES,
        Some(v) => match v.as_u64() {
            Some(n) if n >= 1 => (n as usize).min(CAP_OUTBOX_MAX_BYTES),
            _ => return Err(Code::InvalidInput),
        },
    };

    match std::fs::symlink_metadata(&outbox_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(Code::PathOutsideAnchor);
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(json!({ "files": [] }));
        }
        Err(_) => return Err(Code::IoFailed),
    }

    let entries = std::fs::read_dir(&outbox_dir).map_err(|_| Code::IoFailed)?;
    let mut names = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { continue };
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !is_safe_outbox_json_name(&name) {
            continue;
        }
        names.push(name);
    }
    names.sort();

    let mut files = Vec::new();
    for name in names {
        let path = outbox_dir.join(&name);
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.len() > max_bytes as u64 {
            continue;
        }
        let Ok(mut file) = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(crate::O_NOFOLLOW)
            .open(&path)
        else {
            continue;
        };
        let mut buf = Vec::with_capacity((meta.len() as usize).min(max_bytes));
        let mut limited = (&mut file).take((max_bytes as u64).saturating_add(1));
        if limited.read_to_end(&mut buf).is_err() || buf.len() > max_bytes {
            continue;
        }
        let Ok(content) = String::from_utf8(buf) else {
            continue;
        };
        let bytes = content.len();
        files.push(json!({
            "fileName": name,
            "content": content,
            "bytes": bytes,
        }));
    }

    Ok(json!({ "files": files }))
}

/// Removes acknowledged regular `*.json` files from an outbox directory without following symlinks.
pub(crate) fn ack_outbox(request_json: &str) -> Outcome {
    let object = parse_object(request_json)?;
    let outbox_raw = field_str(&object, "outboxDir")?;
    let outbox_dir = validate_abs_dir_arg(outbox_raw)?;
    let file_names = object
        .get("fileNames")
        .and_then(Value::as_array)
        .ok_or(Code::InvalidInput)?;

    let mut validated = Vec::with_capacity(file_names.len());
    for item in file_names {
        let name = item.as_str().ok_or(Code::InvalidInput)?;
        if !is_safe_outbox_json_name(name) {
            return Err(Code::InvalidInput);
        }
        validated.push(name);
    }

    ensure_real_dir(&outbox_dir)?;

    let mut acked = Vec::new();
    for name in validated {
        let path = outbox_dir.join(name);
        match std::fs::symlink_metadata(&path) {
            Ok(meta) => {
                if !meta.file_type().is_file() {
                    return Err(Code::PathOutsideAnchor);
                }
                std::fs::remove_file(&path).map_err(|_| Code::IoFailed)?;
                acked.push(name);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(Code::IoFailed),
        }
    }

    Ok(json!({ "acked": acked }))
}
