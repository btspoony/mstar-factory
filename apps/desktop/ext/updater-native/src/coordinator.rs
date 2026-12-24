//! The native side of the signed whole-app updater: the release lock, the active-work gate, the
//! backup every install keeps and the rollback helper that restores it when the new app never
//! starts.
//!
//! TSX keeps no filesystem or process grants: this module owns the state under the app's data
//! directory and the helper process. It answers with JSON text (`src/updater.ts` parses it) and
//! refuses with a named code rather than a bare message, so the console can say what happened and
//! the update stays a decision the user can take again.

use std::{
    fs,
    io::Write,
    os::unix::{
        fs::{MetadataExt, PermissionsExt},
        process::CommandExt,
    },
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Value};

/// The rollback helper, written into the update state directory before each install.
const ROLLBACK_SH: &str = include_str!("rollback.sh");

/// The one app release lock (`packages/hub/src/release-lock.json`): read at build time, so the
/// app cannot drift from its release without a compile.
const RELEASE_LOCK: &str = include_str!("../../../../../packages/hub/src/release-lock.json");

/// The system tools the coordinator runs, by absolute path: a PATH the app did not choose must
/// never decide which `ditto` or `kill` runs.
const DITTO: &str = "/usr/bin/ditto";
const PLUTIL: &str = "/usr/bin/plutil";
const KILL: &str = "/bin/kill";
const PS: &str = "/bin/ps";
const SH: &str = "/bin/sh";

/// The rights and bounds of one attempt. Production uses [`Limits::default`]; the tests shorten
/// the waits and turn the relaunch off.
#[derive(Debug, Clone)]
pub(crate) struct Limits {
    /// How long the rollback helper may take to exit once it sees the health file.
    pub settle: Duration,
    /// How long the helper waits for the install to replace the app, in seconds.
    pub install: u32,
    /// The helper's patience for a starting app's health file, in seconds.
    pub health: u32,
    /// Whether the helper relaunches the restored app (the tests restore a throwaway bundle).
    pub relaunch: bool,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            settle: Duration::from_secs(5),
            install: 600,
            health: 60,
            relaunch: true,
        }
    }
}

/// Where this app keeps its state: the data directory itself and the app bundle an update
/// replaces.
#[derive(Debug, Clone)]
pub(crate) struct Locator {
    pub support: PathBuf,
    pub app: PathBuf,
}

impl Locator {
    /// This app's directories and bundle, or the named refusal when it runs outside them.
    pub(crate) fn detect() -> Result<Self, Refusal> {
        let support = nsh_core::data_dir()
            .ok_or_else(|| Refusal::new("UPDATE_UNAVAILABLE", "this build has no data directory"))?;
        let app = std::env::current_exe()
            .ok()
            .and_then(|exe| bundle_of(&exe))
            .ok_or_else(|| {
                Refusal::new(
                    "UPDATE_UNAVAILABLE",
                    "this build runs outside an installed app bundle",
                )
            })?;
        Ok(Self { support, app })
    }

    fn updates(&self) -> PathBuf {
        self.support.join("updates")
    }

    fn backups(&self) -> PathBuf {
        self.updates().join("backups")
    }

    fn history(&self) -> PathBuf {
        self.updates().join("history")
    }

    fn marker(&self) -> PathBuf {
        self.updates().join("pending.json")
    }

    fn health(&self) -> PathBuf {
        self.updates().join("health.json")
    }

    fn rollback(&self) -> PathBuf {
        self.updates().join("rollback.json")
    }

    fn cancel(&self) -> PathBuf {
        self.updates().join("cancel.json")
    }

    fn install_started(&self) -> PathBuf {
        self.updates().join("install-started.json")
    }

    fn expired(&self) -> PathBuf {
        self.updates().join("expired.json")
    }

    fn helper(&self) -> PathBuf {
        self.updates().join("rollback.sh")
    }
}

/// A refusal: the code TSX switches on, and what a person is told.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Refusal {
    pub code: &'static str,
    pub reason: String,
}

impl Refusal {
    fn new(code: &'static str, reason: impl Into<String>) -> Self {
        Self {
            code,
            reason: reason.into(),
        }
    }
}

// --- The release lock ---------------------------------------------------------------

/// The release lock as TSX reads it: `{ appVersion }`.
pub(crate) fn release_lock() -> Result<Value, Refusal> {
    let lock: Value = serde_json::from_str(RELEASE_LOCK)
        .map_err(|e| Refusal::new("RELEASE_LOCK_INVALID", format!("release lock: {e}")))?;
    let app_version = lock
        .get("appVersion")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            Refusal::new(
                "RELEASE_LOCK_INVALID",
                "release lock: appVersion is not a string",
            )
        })?;
    Ok(json!({ "appVersion": app_version }))
}

// --- The update ---------------------------------------------------------------------

/// Prepares one install of `target`: defers while the in-process Hub has active work or another
/// attempt is live, then keeps the rollback path the new app settles or the helper restores.
///
/// Nothing is copied, marked or started when the answer is `deferred` or `unavailable`.
pub(crate) fn prepare(
    locator: &Locator,
    limits: &Limits,
    target: &str,
    build: Option<u64>,
    active_work: u64,
) -> Value {
    match prepare_inner(locator, limits, target, build, active_work) {
        Ok(value) => value,
        Err(refusal) => unavailable(&refusal),
    }
}

fn prepare_inner(
    locator: &Locator,
    limits: &Limits,
    target: &str,
    build: Option<u64>,
    active_work: u64,
) -> Result<Value, Refusal> {
    if active_work > 0 {
        return Ok(json!({
            "status": "deferred",
            "code": "HUB_ACTIVE_WORK",
            "reason": format!("the Hub has {active_work} active task(s) in flight"),
        }));
    }
    let target = target.trim();
    if target.is_empty() {
        return Err(Refusal::new(
            "TARGET_REQUIRED",
            "an update names the version it installs",
        ));
    }
    if !locator.app.is_dir() || locator.app.extension() != Some("app".as_ref()) {
        return Err(Refusal::new(
            "UPDATE_UNAVAILABLE",
            format!("{} is not an app bundle", locator.app.display()),
        ));
    }
    // One attempt at a time: a live helper owns the marker, the health file and the backup it
    // restores, and a second attempt would share all three with it.
    if let Some(marker) = read_json(&locator.marker())? {
        // Another bundle's marker is not this app's to abandon: its backup and helper belong to a
        // copy of this bundle id that owns them, so refuse before any read is turned into a
        // mutation of that attempt.
        let pending_app = marker.get("app").and_then(Value::as_str).unwrap_or_default();
        if !same_path(pending_app, &locator.app) {
            return Err(Refusal::new(
                "PENDING_APP_MISMATCH",
                format!(
                    "the pending update belongs to {pending_app}, not {}",
                    locator.app.display()
                ),
            ));
        }
        let helper = marker.get("helper").and_then(Value::as_u64).map(|pid| pid as u32);
        if helper.is_some_and(alive) {
            return Err(Refusal::new(
                "UPDATE_IN_PROGRESS",
                format!("a rollback helper ({}) still supervises an update", helper.unwrap_or(0)),
            ));
        }
        if locator.health().exists() {
            return Err(Refusal::new(
                "UPDATE_IN_PROGRESS",
                "an installed update has not been settled",
            ));
        }
        abandon(locator, &marker)?;
    }
    let running = bundle_version(&locator.app)?;
    private_dir(&locator.updates())?;
    private_dir(&locator.backups())?;
    let stamp = unique_stamp();
    let name = locator
        .app
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "app.app".to_owned());
    let backup = locator.backups().join(format!("{stamp}-{name}"));
    if let Err(refusal) = copy_tree(&locator.app, &backup) {
        // A failed copy can leave a partial tree behind — free space the retry needs. Remove
        // exactly the destination this attempt created, through the settlement's anchor, and
        // keep the original refusal with the previous rollback record untouched.
        let _ = remove_backup(locator, &backup);
        return Err(refusal);
    }
    let marker = locator.marker();
    let previous = version_key(&running.0, running.1);
    let pending = json!({
        "target": target,
        "targetBuild": build,
        "previousVersion": running.0,
        "previousBuild": running.1,
        "app": locator.app.to_string_lossy(),
        "backup": backup.to_string_lossy(),
        "health": locator.health().to_string_lossy(),
        "helper": Value::Null,
    });
    // Nothing between the first marker write and the commit point may leave that marker — or the
    // copy beside it — behind: a preparation that never started a helper must read as if it never
    // ran, and the previous rollback record must stay the live outcome.
    let failed = failed_copy(&locator.app, &stamp);
    let mut helper: Option<u32> = None;
    let setup = (|| -> Result<(), Refusal> {
        write_json(&marker, &pending)?;
        // The script and the marker exist before the helper starts: the helper reads both.
        fs::write(locator.helper(), ROLLBACK_SH)
            .map_err(|e| Refusal::new("HELPER_UNWRITABLE", format!("rollback helper: {e}")))?;
        let child = Command::new(SH)
            .arg(locator.helper())
            .arg(&locator.app)
            .arg(&backup)
            .arg(locator.health())
            .arg(locator.rollback())
            .arg(&failed)
            .arg(&previous)
            .arg(&marker)
            .arg(target)
            .arg(limits.install.to_string())
            .arg(limits.health.to_string())
            .arg(if limits.relaunch { "yes" } else { "no" })
            // Its own process group: the app's quit, and the install that follows, must not end it.
            .process_group(0)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| Refusal::new("HELPER_UNSPAWNABLE", format!("rollback helper: {e}")))?;
        helper = Some(child.id());
        let mut committed = pending.clone();
        committed["helper"] = json!(child.id());
        write_json(&marker, &committed)
    })();
    if let Err(refusal) = setup {
        if let Some(pid) = helper {
            terminate(pid, limits.settle);
        }
        let _ = settle(locator, &pending);
        return Err(refusal);
    }
    // The attempt is committed: only now does the previous outcome leave the live slot, so a
    // preparation that failed at any earlier step still reports the rollback it came from.
    if let Err(refusal) = archive_rollback(locator) {
        if let Some(pid) = helper {
            terminate(pid, limits.settle);
        }
        let _ = settle(locator, &pending);
        return Err(refusal);
    }
    Ok(json!({
        "status": "prepared",
        "code": Value::Null,
        "reason": Value::Null,
        "target": target,
        "backup": backup.to_string_lossy(),
    }))
}

/// Settles a started update: the health file that keeps the helper from restoring, then the
/// marker and the backup it guarded.
///
/// The health file is written only for the app this update installed. The bundle the attempt
/// started from answers `PENDING_TARGET_MISMATCH` — the interrupted install the console may
/// withdraw — and a third bundle at this path answers `PENDING_BUNDLE_MISMATCH`; both leave the
/// rollback state alone.
pub(crate) fn complete(locator: &Locator, limits: &Limits) -> Value {
    match complete_inner(locator, limits) {
        Ok(value) => value,
        Err(refusal) => unavailable(&refusal),
    }
}

fn complete_inner(locator: &Locator, limits: &Limits) -> Result<Value, Refusal> {
    let Some(marker) = read_json(&locator.marker())? else {
        return Ok(json!({ "status": "idle", "code": "NO_PENDING_UPDATE" }));
    };
    let pending_app = marker.get("app").and_then(Value::as_str).unwrap_or_default();
    if !same_path(pending_app, &locator.app) {
        return Err(Refusal::new(
            "PENDING_APP_MISMATCH",
            format!(
                "the pending update belongs to {pending_app}, not {}",
                locator.app.display()
            ),
        ));
    }
    let running = bundle_version(&locator.app)?;
    match running_against(&marker, &running) {
        Running::Target => {}
        // The bundle the attempt started from: the install never happened. Settlement cannot
        // confirm it, so the answer names the mismatch the console's withdrawal acts on.
        Running::Previous => return Err(target_mismatch(&marker, &running)),
        // A third bundle at this path: the attempt describes neither it nor its own target, so
        // neither settlement nor withdrawal owns it.
        Running::Other => return Err(other_bundle(&marker, &running)),
    }
    write_json(
        &locator.health(),
        &json!({
            "version": running.0,
            "build": running.1,
            "pid": std::process::id(),
            "at": unix_seconds(),
        }),
    )?;
    if let Some(pid) = marker.get("helper").and_then(Value::as_u64).map(|pid| pid as u32) {
        let deadline = Instant::now() + limits.settle;
        while alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        if alive(pid) {
            return Ok(json!({
                "status": "waiting",
                "code": "HELPER_STILL_RUNNING",
                "reason": format!("the rollback helper ({pid}) has not exited"),
            }));
        }
    }
    settle(locator, &marker)?;
    Ok(json!({ "status": "cleared", "code": Value::Null }))
}

/// How the running bundle stands against one attempt's marker: exactly the update it installs,
/// exactly the bundle it started from, or a third bundle at the same path that the attempt does
/// not describe. Only the second may be withdrawn; the first is settled; the third belongs to
/// neither operation.
#[derive(Debug, PartialEq, Eq)]
enum Running {
    Target,
    Previous,
    Other,
}

fn running_against(marker: &Value, running: &(String, u64)) -> Running {
    let names = |version: Option<&str>, build: Option<u64>| {
        version.is_some_and(|version| version == running.0)
            && build.is_none_or(|build| build == running.1)
    };
    if names(
        marker.get("target").and_then(Value::as_str),
        marker.get("targetBuild").and_then(Value::as_u64),
    ) {
        return Running::Target;
    }
    if names(
        marker.get("previousVersion").and_then(Value::as_str),
        marker.get("previousBuild").and_then(Value::as_u64),
    ) {
        return Running::Previous;
    }
    Running::Other
}

/// The refusal settlement answers for the bundle the attempt started from: the install never
/// happened, and the console's withdrawal recovery acts on that answer.
fn target_mismatch(marker: &Value, running: &(String, u64)) -> Refusal {
    let target = marker
        .get("target")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let build = marker.get("targetBuild").and_then(Value::as_u64);
    Refusal::new(
        "PENDING_TARGET_MISMATCH",
        format!(
            "the pending update is {target} build {build:?}, but {} build {} runs",
            running.0, running.1
        ),
    )
}

/// The refusal for a same-path bundle the attempt does not describe — neither the update nor the
/// bundle it started from. Neither settlement nor withdrawal owns it.
fn other_bundle(marker: &Value, running: &(String, u64)) -> Refusal {
    let target = marker
        .get("target")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let previous = marker
        .get("previousVersion")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    Refusal::new(
        "PENDING_BUNDLE_MISMATCH",
        format!(
            "the running bundle {} build {} is neither the pending update {target} nor the bundle it started from {previous}",
            running.0, running.1
        ),
    )
}

/// Cancels an attempt whose install never happened: the helper stops supervising, and the marker
/// and its copy are settled instead of waiting for the next attempt.
///
/// Only the bundle the attempt started from is withdrawable. Another bundle's attempt refuses
/// `PENDING_APP_MISMATCH`, the installed update refuses `PENDING_TARGET_ALREADY_RUNNING`, and a
/// third bundle at this path refuses `PENDING_BUNDLE_MISMATCH` — all before any state is written.
pub(crate) fn cancel(locator: &Locator, limits: &Limits) -> Value {
    match cancel_inner(locator, limits) {
        Ok(value) => value,
        Err(refusal) => unavailable(&refusal),
    }
}

fn cancel_inner(locator: &Locator, limits: &Limits) -> Result<Value, Refusal> {
    let Some(marker) = read_json(&locator.marker())? else {
        return Ok(json!({ "status": "idle", "code": "NO_PENDING_UPDATE" }));
    };
    // Another bundle's attempt is not this app's to withdraw: refuse before any cancel request,
    // backup or health state is written for an app this process does not own.
    let pending_app = marker.get("app").and_then(Value::as_str).unwrap_or_default();
    if !same_path(pending_app, &locator.app) {
        return Err(Refusal::new(
            "PENDING_APP_MISMATCH",
            format!(
                "the pending update belongs to {pending_app}, not {}",
                locator.app.display()
            ),
        ));
    }
    // Only the bundle the attempt started from is withdrawable: the installed update is settled
    // by completeUpdate, and a third bundle at this path is not described by the attempt. The
    // check runs before any cancel request, backup or health state is written.
    let running = bundle_version(&locator.app)?;
    match running_against(&marker, &running) {
        Running::Target => {
            return Err(Refusal::new(
                "PENDING_TARGET_ALREADY_RUNNING",
                "this app is the pending update: settling it is completeUpdate's",
            ));
        }
        Running::Previous => {}
        Running::Other => return Err(other_bundle(&marker, &running)),
    }
    private_dir(&locator.updates())?;
    write_json(&locator.cancel(), &json!({ "at": unix_seconds() }))?;
    if let Some(pid) = marker.get("helper").and_then(Value::as_u64).map(|pid| pid as u32) {
        let deadline = Instant::now() + limits.settle;
        while alive(pid) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(50));
        }
        if alive(pid) {
            return Ok(json!({
                "status": "unavailable",
                "code": "ROLLBACK_PENDING",
                "reason": format!("the rollback helper ({pid}) has not stopped"),
            }));
        }
    }
    settle(locator, &marker)?;
    Ok(json!({ "status": "cancelled", "code": Value::Null }))
}

/// The rollback state TSX reads: `{ status, target, previousVersion, previousBuild, backup,
/// healthVersion, helperRunning, cancelled, failedCopy, restored }`.
pub(crate) fn update_status(locator: &Locator) -> Value {
    let marker = read_json(&locator.marker()).ok().flatten();
    let rollback = read_json(&locator.rollback()).ok().flatten();
    let pending = marker.is_some();
    let rolled_back = !pending && rollback.is_some();
    let health = read_json(&locator.health()).ok().flatten();
    let helper = marker
        .as_ref()
        .and_then(|marker| marker.get("helper"))
        .and_then(Value::as_u64)
        .map(|pid| pid as u32);
    json!({
        "status": if pending {
            "pending"
        } else if rolled_back {
            "rolled-back"
        } else {
            "idle"
        },
        "target": marker.as_ref().and_then(|m| m.get("target").cloned()).unwrap_or(Value::Null),
        "previousVersion": marker.as_ref().and_then(|m| m.get("previousVersion").cloned()).unwrap_or(Value::Null),
        "previousBuild": marker.as_ref().and_then(|m| m.get("previousBuild").cloned()).unwrap_or(Value::Null),
        "backup": marker.as_ref().and_then(|m| m.get("backup").cloned()).unwrap_or(Value::Null),
        "healthVersion": if pending {
            health.as_ref().and_then(|h| h.get("version").cloned()).unwrap_or(Value::Null)
        } else {
            Value::Null
        },
        "helperRunning": helper.is_some_and(alive),
        "cancelled": pending && locator.cancel().exists(),
        "failedCopy": rollback.as_ref().and_then(|r| r.get("failedCopy").cloned()).unwrap_or(Value::Null),
        "restored": rollback.as_ref().and_then(|r| r.get("restored").cloned()).unwrap_or(Value::Null),
    })
}

/// Begins the install phase of a prepared attempt: from here the helper waits for the bundle to be
/// replaced instead of expiring, so a slow install keeps its rollback path.
pub(crate) fn begin_install(locator: &Locator) -> Value {
    match begin_install_inner(locator) {
        Ok(value) => value,
        Err(refusal) => unavailable(&refusal),
    }
}

fn begin_install_inner(locator: &Locator) -> Result<Value, Refusal> {
    let Some(marker) = read_json(&locator.marker())? else {
        return Ok(json!({ "status": "idle", "code": "NO_PENDING_UPDATE" }));
    };
    // Another bundle's attempt is not this app's to begin: writing its install switch would remove
    // the owning helper's pre-install deadline for a replacement that never comes. Refuse before
    // the state directory, the expiry file or the install switch is touched.
    let pending_app = marker.get("app").and_then(Value::as_str).unwrap_or_default();
    if !same_path(pending_app, &locator.app) {
        return Err(Refusal::new(
            "PENDING_APP_MISMATCH",
            format!(
                "the pending update belongs to {pending_app}, not {}",
                locator.app.display()
            ),
        ));
    }
    private_dir(&locator.updates())?;
    if locator.expired().exists() {
        remove_file(&locator.install_started())?;
        return Err(Refusal::new(
            "UPDATE_EXPIRED",
            "the rollback helper gave up waiting for the install: prepare the update again",
        ));
    }
    let helper = marker
        .get("helper")
        .and_then(Value::as_u64)
        .map(|pid| pid as u32);
    if !helper.is_some_and(alive) {
        return Err(Refusal::new(
            "ROLLBACK_UNAVAILABLE",
            "no rollback helper supervises this attempt",
        ));
    }
    if let Ok(running) = bundle_version(&locator.app)
        && running_against(&marker, &running) == Running::Target
    {
        return Err(Refusal::new(
            "PENDING_TARGET_ALREADY_RUNNING",
            "this app is the pending update: settling it is completeUpdate's",
        ));
    }
    write_json(
        &locator.install_started(),
        &json!({
            "target": marker.get("target").cloned().unwrap_or(Value::Null),
            "at": unix_seconds(),
        }),
    )?;
    // An expiry written while this began wins: the helper has already stopped supervising.
    if locator.expired().exists() {
        remove_file(&locator.install_started())?;
        return Err(Refusal::new(
            "UPDATE_EXPIRED",
            "the rollback helper gave up waiting for the install: prepare the update again",
        ));
    }
    Ok(json!({ "status": "begun", "code": Value::Null, "reason": Value::Null }))
}

// --- State, bundles and the small system calls --------------------------------------

/// Drops the attempt a marker describes: its private copy is removed, and its marker, health file
/// and install requests with it. Never touches the failed copy beside the app.
fn settle(locator: &Locator, marker: &Value) -> Result<(), Refusal> {
    if let Some(backup) = marker.get("backup").and_then(Value::as_str) {
        remove_backup(locator, Path::new(backup))?;
    }
    remove_file(&locator.health())?;
    remove_file(&locator.install_started())?;
    remove_file(&locator.expired())?;
    remove_file(&locator.cancel())?;
    remove_file(&locator.marker().with_extension("json.tmp"))?;
    remove_file(&locator.marker())
}

/// Keeps the previous outcome's record under `history/`: a diagnostic trail that a new attempt
/// never mistakes for its own.
fn archive_rollback(locator: &Locator) -> Result<(), Refusal> {
    if !locator.rollback().exists() {
        return Ok(());
    }
    let history = locator.history();
    private_dir(&history)?;
    let kept = history.join(format!("{}-rollback.json", unique_stamp()));
    fs::rename(locator.rollback(), &kept).map_err(|e| {
        Refusal::new(
            "UPDATE_STATE_UNWRITABLE",
            format!("{} → {}: {e}", locator.rollback().display(), kept.display()),
        )
    })
}

/// An attempt that never installed leaves a marker and a copy behind: a new attempt settles them
/// first, so a cancelled or failed install cannot leave one copy of the app per try.
fn abandon(locator: &Locator, marker: &Value) -> Result<(), Refusal> {
    settle(locator, marker)
}

/// Removes the backup this module made once its attempt is settled.
///
/// Recursive deletion is allowed for exactly this private tree: the path must be the `backups`
/// directory's own child, carry this module's name, be a real directory rather than a link, still
/// resolve inside `backups`, and be the same inode that was inspected. The failed installed app is
/// never touched here; the helper moves it aside and leaves it for the operator.
fn remove_backup(locator: &Locator, backup: &Path) -> Result<(), Refusal> {
    let name = backup
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ours = name.ends_with(".app")
        && name.starts_with(|c: char| c.is_ascii_digit())
        && name.matches('-').count() >= 2;
    let backups = locator.backups();
    if !ours || backup.parent().is_none_or(|parent| !same_path_dir(parent, &backups)) {
        return Err(Refusal::new(
            "BACKUP_ANCHOR_UNSAFE",
            format!(
                "{} is not a backup under {}",
                backup.display(),
                backups.display()
            ),
        ));
    }
    let entry = match fs::symlink_metadata(backup) {
        Ok(entry) => entry,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(Refusal::new(
                "UPDATE_STATE_UNREMOVABLE",
                format!("{}: {error}", backup.display()),
            ));
        }
    };
    if !entry.is_dir() || entry.file_type().is_symlink() {
        return Err(Refusal::new(
            "BACKUP_ANCHOR_UNSAFE",
            format!("{} is not a real directory", backup.display()),
        ));
    }
    let (dev, ino) = (entry.dev(), entry.ino());
    let real = backup.canonicalize().map_err(|e| {
        Refusal::new(
            "BACKUP_ANCHOR_UNSAFE",
            format!("{}: {e}", backup.display()),
        )
    })?;
    if real.parent().is_none_or(|parent| !same_path_dir(parent, &backups)) {
        return Err(Refusal::new(
            "BACKUP_ANCHOR_UNSAFE",
            format!("{} leads outside {}", backup.display(), backups.display()),
        ));
    }
    let again = fs::symlink_metadata(&real).map_err(|e| {
        Refusal::new(
            "UPDATE_STATE_UNREMOVABLE",
            format!("{}: {e}", real.display()),
        )
    })?;
    if !again.is_dir() || again.file_type().is_symlink() || again.dev() != dev || again.ino() != ino {
        return Err(Refusal::new(
            "BACKUP_ANCHOR_UNSAFE",
            format!("{} changed under the settlement", backup.display()),
        ));
    }
    fs::remove_dir_all(&real).map_err(|e| {
        Refusal::new(
            "UPDATE_STATE_UNREMOVABLE",
            format!("{}: {e}", real.display()),
        )
    })
}

/// `.../Name.app/Contents/MacOS/Name` → `.../Name.app`.
fn bundle_of(exe: &Path) -> Option<PathBuf> {
    let app = exe.parent()?.parent()?.parent()?;
    (app.extension()? == "app").then(|| app.to_path_buf())
}

/// The bundle's `CFBundleShortVersionString` and `CFBundleVersion`.
fn bundle_version(app: &Path) -> Result<(String, u64), Refusal> {
    let version = plist_value(app, "CFBundleShortVersionString").ok_or_else(|| {
        Refusal::new(
            "UPDATE_UNAVAILABLE",
            format!("{} carries no CFBundleShortVersionString", app.display()),
        )
    })?;
    let build = plist_value(app, "CFBundleVersion")
        .and_then(|build| build.parse().ok())
        .unwrap_or(0);
    Ok((version, build))
}

fn plist_value(app: &Path, key: &str) -> Option<String> {
    let out = Command::new(PLUTIL)
        .arg("-extract")
        .arg(key)
        .arg("raw")
        .arg(app.join("Contents/Info.plist"))
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    out.status.success().then_some(text)
}

fn version_key(version: &str, build: u64) -> String {
    format!("{version} {build}")
}

/// The app the install replaces, moved aside by the helper when the new one never starts.
fn failed_copy(app: &Path, stamp: &str) -> PathBuf {
    let name = app
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "app".to_owned());
    let parent = app.parent().unwrap_or(Path::new("/"));
    parent.join(format!("{name}.failed-{stamp}"))
}

/// Stops a helper this attempt started and waits, bounded, for it to be gone.
fn terminate(pid: u32, bound: Duration) {
    if !alive(pid) {
        return;
    }
    let _ = Command::new(KILL)
        .arg("-TERM")
        .arg(pid.to_string())
        .status();
    let deadline = Instant::now() + bound;
    while alive(pid) && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Whether `pid` still runs. A zombie has exited and waits only for its parent to reap it, which
/// is exactly what the helper is until this process quits.
fn alive(pid: u32) -> bool {
    let out = Command::new(PS)
        .arg("-o")
        .arg("stat=")
        .arg("-p")
        .arg(pid.to_string())
        .output();
    match out {
        Ok(out) if out.status.success() => {
            let stat = String::from_utf8_lossy(&out.stdout);
            let stat = stat.trim();
            !stat.is_empty() && !stat.starts_with('Z')
        }
        _ => false,
    }
}

fn read_json(path: &Path) -> Result<Option<Value>, Refusal> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| Refusal::new("UPDATE_STATE_INVALID", format!("{}: {e}", path.display()))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(Refusal::new(
            "UPDATE_STATE_UNREADABLE",
            format!("{}: {error}", path.display()),
        )),
    }
}

/// One rename: a reader sees the whole file or the previous one, never a half-written state.
fn write_json(path: &Path, value: &Value) -> Result<(), Refusal> {
    let staged = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(value)
        .map_err(|e| Refusal::new("UPDATE_STATE_UNWRITABLE", format!("{}: {e}", path.display())))?;
    let written = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&staged)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&staged, path)
    })();
    written.map_err(|e| {
        Refusal::new(
            "UPDATE_STATE_UNWRITABLE",
            format!("{}: {e}", path.display()),
        )
    })?;
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).ok();
    Ok(())
}

/// Nonrecursive: one file, and only its absence is not a failure.
fn remove_file(path: &Path) -> Result<(), Refusal> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(Refusal::new(
            "UPDATE_STATE_UNREMOVABLE",
            format!("{}: {error}", path.display()),
        )),
    }
}

/// Creates the directory private to this user, or tightens the one that exists.
fn private_dir(dir: &Path) -> Result<(), Refusal> {
    fs::create_dir_all(dir)
        .map_err(|e| Refusal::new("UPDATE_STATE_UNWRITABLE", format!("{}: {e}", dir.display())))?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| Refusal::new("UPDATE_STATE_UNWRITABLE", format!("{}: {e}", dir.display())))
}

/// `/usr/bin/ditto`, which keeps the bundle's signature, metadata and extended attributes.
fn copy_tree(from: &Path, to: &Path) -> Result<(), Refusal> {
    let out = Command::new(DITTO)
        .arg(from)
        .arg(to)
        .output()
        .map_err(|e| Refusal::new("BACKUP_FAILED", format!("ditto: {e}")))?;
    if out.status.success() {
        return Ok(());
    }
    Err(Refusal::new(
        "BACKUP_FAILED",
        format!(
            "ditto {}: {}",
            from.display(),
            String::from_utf8_lossy(&out.stderr).trim()
        ),
    ))
}

/// Seconds and nanoseconds since the epoch; unique for every attempt of this process.
fn unique_stamp() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}-{}", now.as_secs(), now.subsec_nanos())
}

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|now| now.as_secs())
        .unwrap_or_default()
}

fn same_path(left: &str, right: &Path) -> bool {
    same_path_dir(Path::new(left), right)
}

/// Two spellings of one directory: the canonical form when both resolve, the lexical one when a
/// side does not exist yet.
fn same_path_dir(left: &Path, right: &Path) -> bool {
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(left), Ok(right)) => left == right,
        _ => normalize(left) == normalize(right),
    }
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

fn unavailable(refusal: &Refusal) -> Value {
    json!({
        "status": "unavailable",
        "code": refusal.code,
        "reason": refusal.reason,
    })
}

/// Runs `work` off the engine thread. A module's future is polled on the engine's own thread, so
/// every process, socket and disk call goes through here: the console keeps painting while an
/// install is prepared.
pub(crate) async fn off_thread<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Option<T> {
    if tokio::runtime::Handle::try_current().is_ok() {
        return tokio::task::spawn_blocking(work).await.ok();
    }
    fallback(work).await
}

/// The same off the caller's thread without an engine runtime: a thread of its own, awaited
/// through a oneshot, so the caller's future yields instead of parking its thread on a channel.
async fn fallback<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (sender, receiver) = futures_channel::oneshot::channel();
    std::thread::Builder::new()
        .name("updater-native".into())
        .spawn(move || {
            let _ = sender.send(work());
        })
        .ok()?;
    receiver.await.ok()
}

#[cfg(test)]
mod tests;
