//! The desktop host's native Rust, an nshm of its own (`nsh.json` `"dependencies"`): what
//! `App.tsx` and `src/updater.ts` import from `updater-native`.
//!
//! It is the whole-app update coordinator's native half — the release lock, the active-work gate,
//! the backup and the rollback helper — because TSX keeps no filesystem or process grants.
//! Each function answers with JSON text that `src/updater.ts` parses: a refusal is a named `code`
//! beside a `reason` a person can read, never a thrown surprise. The work itself runs off the
//! engine thread ([`coordinator::off_thread`]), so the console keeps painting through a backup.

use nsh_core::prelude::*;
use serde_json::json;

mod coordinator;

use coordinator::{Limits, Locator, Refusal};

/// What the nshm exports to TSX, imported from `updater-native`.
#[native_module("updater-native")]
fn native(registry: &mut Registry) {
    registry.module::<Updater>();
}

/// The app's version lock and its whole-app update.
#[module]
pub struct Updater;

#[module]
impl Updater {
    /// The release lock this build carries: `{ appVersion }`, the version the app is released as.
    pub async fn release_lock() -> Result<String, String> {
        match coordinator::release_lock() {
            Ok(lock) => Ok(lock.to_string()),
            Err(refusal) => Err(format!("{}: {}", refusal.code, refusal.reason)),
        }
    }

    /// Prepares one install of `target` (and `build` when the update names one). Defers while the
    /// in-process Hub has `active_work` tasks in flight (`deferred`/`HUB_ACTIVE_WORK`); refuses
    /// `UPDATE_IN_PROGRESS` for another live attempt (helper alive or unsettled health file) and
    /// `PENDING_APP_MISMATCH` for a foreign marker. On success copies the app to `backups/`, writes
    /// the marker and starts the rollback helper. Answers `{ status: "prepared" | "deferred" |
    /// "unavailable", code, reason }` (`prepared` also carries `target` and `backup`); a deferred
    /// or unavailable answer leaves the app and state directory untouched.
    pub async fn prepare_update(target: String, build: Option<u64>, active_work: u64) -> String {
        off_locator(move |locator| {
            coordinator::prepare(&locator, &Limits::default(), &target, build, active_work)
        })
        .await
    }

    /// Begins the install phase of the prepared attempt, immediately before `installAndRestart`:
    /// the rollback helper stops counting its pre-install deadline and waits for the bundle to be
    /// replaced. Refuses `UPDATE_EXPIRED` when the helper already gave up, and
    /// `ROLLBACK_UNAVAILABLE` when nothing supervises the attempt. Answers `{ status: "begun" |
    /// "idle" | "unavailable", code, reason }`.
    pub async fn begin_install() -> String {
        off_locator(|locator| coordinator::begin_install(&locator)).await
    }

    /// Settles the running installed target: writes the health file (stopping the helper from
    /// restoring), waits for the helper to exit (timeout → `waiting`/`HELPER_STILL_RUNNING`), then
    /// removes the backup, marker, health file, `install_started`, `expired` and cancel files. No
    /// marker → `idle`/`NO_PENDING_UPDATE`; a foreign marker refuses `PENDING_APP_MISMATCH`; the
    /// previous bundle refuses `PENDING_TARGET_MISMATCH` (withdrawable via `cancel_update`) and a
    /// third bundle refuses `PENDING_BUNDLE_MISMATCH`.
    /// Answers `{ status: "cleared" | "idle" | "waiting" | "unavailable", code, reason }`.
    pub async fn complete_update() -> String {
        off_locator(|locator| coordinator::complete(&locator, &Limits::default())).await
    }

    /// Withdraws an attempt whose install never happened — `installAndRestart` refused, the app was
    /// quit before the replacement, or the user changed their mind — only while the running bundle
    /// is the attempt's previous bundle: writes the cancel request, waits for the helper to stop
    /// (timeout → `unavailable`/`ROLLBACK_PENDING`), then settles and answers `cancelled`. Before
    /// any state is written, a foreign marker refuses `PENDING_APP_MISMATCH`, the installed target
    /// refuses `PENDING_TARGET_ALREADY_RUNNING` and a third bundle refuses
    /// `PENDING_BUNDLE_MISMATCH`; no marker answers `idle`/`NO_PENDING_UPDATE`. Answers
    /// `{ status: "cancelled" | "idle" | "unavailable", code, reason }`.
    pub async fn cancel_update() -> String {
        off_locator(|locator| coordinator::cancel(&locator, &Limits::default())).await
    }

    /// The rollback state: `{ status: "idle" | "pending" | "rolled-back", target,
    /// previousVersion, previousBuild, backup, healthVersion, helperRunning, cancelled,
    /// failedCopy, restored }`.
    pub async fn update_status() -> String {
        off_locator(|locator| coordinator::update_status(&locator)).await
    }
}

/// Runs one coordinator call with this app's directories, off the engine thread.
async fn off_locator(work: impl FnOnce(Locator) -> serde_json::Value + Send + 'static) -> String {
    let locator = match Locator::detect() {
        Ok(locator) => locator,
        Err(refusal) => return unavailable(&refusal),
    };
    match coordinator::off_thread(move || work(locator)).await {
        Some(value) => value.to_string(),
        None => failed("the coordinator task did not finish"),
    }
}

fn unavailable(refusal: &Refusal) -> String {
    json!({
        "status": "unavailable",
        "code": refusal.code,
        "reason": refusal.reason,
    })
    .to_string()
}

fn failed(reason: &str) -> String {
    json!({
        "status": "unavailable",
        "code": "COORDINATOR_FAILED",
        "reason": reason,
    })
    .to_string()
}
