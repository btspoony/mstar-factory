//! The desktop host's native Rust, an nshm of its own (`nsh.json` `"dependencies"`): what
//! `App.tsx` and `src/updater.ts` import from `updater-native`.
//!
//! It is the whole-app update coordinator's native half — the release lock, the Hub drain, the
//! backup and the rollback helper — because TSX keeps no filesystem, process or network grants.
//! Each function answers with JSON text that `src/updater.ts` parses: a refusal is a named `code`
//! beside a `reason` a person can read, never a thrown surprise.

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
        encode(coordinator::release_lock())
    }

    /// What the Hub this machine runs is doing: `{ status, reachable, port, pid, activeCells,
    /// pendingLandings, code, reason }`. Active work is why an update defers.
    pub async fn hub_status() -> String {
        with_locator(|locator| coordinator::hub_status(locator, &Limits::default()))
    }

    /// Prepares one install: drains an idle Hub, copies the app aside and starts the rollback
    /// helper. Answers `{ status: "prepared" | "deferred" | "unavailable", code, reason }`; a
    /// deferred or unavailable answer leaves the app, the state directory and the Hub untouched.
    ///
    /// `target` is the version being installed, as `checkForUpdate` reported it: the started app
    /// settles the update only when it runs that version.
    pub async fn prepare_update(target: Option<String>) -> String {
        with_locator(|locator| coordinator::prepare(locator, &Limits::default(), target))
    }

    /// Settles a started update from the app that started: writes the health file that keeps the
    /// helper from restoring, then removes the marker and the backup. Answers `{ status:
    /// "cleared" | "idle" | "waiting" | "unavailable", code, reason }`.
    pub async fn complete_update() -> String {
        with_locator(|locator| coordinator::complete(locator, &Limits::default()))
    }

    /// The rollback state: `{ status: "idle" | "pending" | "rolled-back", target,
    /// previousVersion, previousBuild, backup, healthVersion, helperRunning, failedCopy,
    /// restored }`.
    pub async fn update_status() -> String {
        with_locator(coordinator::update_status)
    }
}

fn with_locator(answer: impl FnOnce(&Locator) -> serde_json::Value) -> String {
    match Locator::detect() {
        Ok(locator) => answer(&locator).to_string(),
        Err(refusal) => unavailable(&refusal),
    }
}

fn encode(answer: Result<serde_json::Value, Refusal>) -> Result<String, String> {
    match answer {
        Ok(value) => Ok(value.to_string()),
        Err(refusal) => Err(format!("{}: {}", refusal.code, refusal.reason)),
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
