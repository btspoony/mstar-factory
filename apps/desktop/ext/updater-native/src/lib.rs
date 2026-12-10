//! The desktop host's native Rust, an nshm of its own (`nsh.json` `"dependencies"`): what
//! `App.tsx` and `src/updater.ts` import from `updater-native`.
//!
//! It is the whole-app update coordinator's native half — the release lock, the Hub drain, the
//! backup and the rollback helper — because TSX keeps no filesystem, process or network grants.
//! Each function answers with JSON text that `src/updater.ts` parses: a refusal is a named `code`
//! beside a `reason` a person can read, never a thrown surprise. The work itself runs off the
//! engine thread ([`coordinator::off_thread`]), so the console keeps painting through a drain or a
//! backup.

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
    /// The release lock this build carries: `{ appVersion, node, dsh }`, the versions the app, the
    /// Hub and the runtimes it installs are one release of.
    pub async fn release_lock() -> Result<String, String> {
        match coordinator::release_lock() {
            Ok(lock) => Ok(lock.to_string()),
            Err(refusal) => Err(format!("{}: {}", refusal.code, refusal.reason)),
        }
    }

    /// What the Hub this machine runs is doing: `{ status, reachable, port, pid, activeCells,
    /// pendingLandings, code, reason }`. Active work is why an update defers; a Hub that cannot be
    /// proven gone refuses with `HUB_CONTROL_UNVERIFIED` instead of being treated as absent, and a
    /// Hub state directory this process cannot inspect — the managed default included — refuses
    /// `HUB_STATE_UNVERIFIED`. A relative or empty `MSTAR_HUB_STATE_DIR` refuses
    /// `HUB_STATE_DIR_INVALID`.
    pub async fn hub_status() -> String {
        off_locator(|locator| coordinator::hub_status(&locator, &Limits::default())).await
    }

    /// Prepares one install of `target` (and `build` when the update names one): refuses while
    /// another attempt or the Hub is live, then copies the app aside and starts the rollback
    /// helper. Answers `{ status: "prepared" | "deferred" | "unavailable", code, reason }`; a
    /// deferred or unavailable answer leaves the app, the state directory and the Hub untouched.
    pub async fn prepare_update(target: String, build: Option<u64>) -> String {
        off_locator(move |locator| {
            coordinator::prepare(&locator, &Limits::default(), &target, build)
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

    /// Settles a started update from the app that started: writes the health file that keeps the
    /// helper from restoring, then moves the backup into `updates/settled` and clears the attempt.
    /// Answers `{ status: "cleared" | "idle" | "waiting" | "unavailable", code, reason }`.
    pub async fn complete_update() -> String {
        off_locator(|locator| coordinator::complete(&locator, &Limits::default())).await
    }

    /// Withdraws an attempt whose install never happened — `installAndRestart` refused, the app
    /// was quit before the replacement, or the user changed their mind: the helper stops
    /// supervising and the state is settled. Only this app's own marker is withdrawable:
    /// another bundle's attempt answers `PENDING_APP_MISMATCH` untouched. Answers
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
