//! The sign-in attempt's state machine, Hub projections and shutdown/readiness
//! helpers. `commands` keeps the thin `tauri::command` entry points; everything a
//! close, a retry or a page restore reasons about lives here.

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use serde::Serialize;

use crate::error::ShellError;
use crate::hub;
use crate::subscriptions::SubscriptionRegistry;

/// The attempt a successful `signin_start` returned — the one it started, or
/// the active one a busy Hub named — plus the shutdown admission and the state a
/// close/exit must see. One lock over one state: a decision can never read it on
/// both sides of a transition.
#[derive(Default)]
pub struct SigninAttemptCell {
    state: Mutex<SigninState>,
    /// One sign-in transition at a time: a queued start, a start in transport
    /// and a shutdown cancellation never run together.
    flight: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct SigninState {
    /// Set by the first close/exit hook; queued and new starts stop on it.
    shutting_down: bool,
    /// The shutdown sequence has ended — completed or cut by its deadline — so
    /// the hook's own `close`/`exit` passes instead of cancelling again.
    completed: bool,
    /// The last confirmed attempt a shutdown cancels.
    attempt: Option<Attempt>,
    /// The start that has not settled yet: its own id, and whether its request
    /// is already out. Kept apart from `attempt`, so a refused start never
    /// overwrites the live attempt a close must still cancel.
    pending: Option<PendingStart>,
    /// The attempt id whose request was handed to transport and has not settled.
    /// Kept outside `PendingStart`: a shutdown timeout clears the marker, but a
    /// late answer must still know that the request was posted.
    posted: Option<String>,
    /// Bumped on every ownership mutation: a read captured at an older revision
    /// must not publish its answer over a newer record.
    revision: u64,
    /// True while one start/adoption is unresolved. Only then may streamed
    /// terminals become evidence for its reply.
    window_open: bool,
    /// Terminal ids the stream reported during that window, so a reply that
    /// names one of them records a non-live attempt. Cleared when the window
    /// settles, so unrelated attempts can never evict the evidence.
    terminated: HashSet<String>,
}

/// Records one ownership mutation so an in-flight observation is fenced.
fn touch(state: &mut SigninState) {
    state.revision = state.revision.wrapping_add(1);
}

/// Ends the unresolved window: its evidence must not reach a later start.
fn end_window(state: &mut SigninState) {
    state.window_open = false;
    state.terminated.clear();
}

enum Attempt {
    /// The last confirmed attempt: its id, and whether its phase still waits on
    /// the Hub. A terminal phase is not work a close must cancel.
    Recorded { attempt_id: String, live: bool },
    /// A shutdown flight owns the confirmed attempt.
    Cancelling,
}

struct PendingStart {
    attempt_id: String,
    /// The request is out: admission must prevent the shutdown and wait for the
    /// answer, because the Hub may already own this attempt.
    posting: bool,
    /// The answer was lost after posting: the Hub may own this attempt, so a
    /// shutdown asks `/signin` before cancelling.
    reconcile: bool,
}

/// What one shutdown took out of the state.
struct Shutdown {
    /// The confirmed attempt, cancelled when the Hub cannot be asked.
    confirmed: Option<String>,
    /// The request whose answer was lost; the Hub's snapshot decides.
    ambiguous: Option<String>,
}

impl SigninAttemptCell {
    /// Admits one close/exit: the first hook marks the cell shutting down, so a
    /// queued or new start never runs, and reports whether it has work to wait
    /// for — a confirmed attempt or a request already out. Every later hook — a
    /// Cmd-Q during the flight, and the `CloseRequested` this hook's own `close`
    /// raises — reads the same state under the same lock, and a completed
    /// shutdown passes straight through.
    pub fn admit_shutdown(&self) -> bool {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.shutting_down = true;
        if state.completed {
            return false;
        }
        // A completed sign-in or a page cancel the Hub already settled is not
        // work: only a live recorded attempt may hold the close open.
        if matches!(&state.attempt, Some(Attempt::Recorded { live: false, .. })) {
            state.attempt = None;
            touch(&mut state);
        }
        state.attempt.is_some()
            || state
                .pending
                .as_ref()
                .is_some_and(|pending| pending.posting || pending.reconcile)
    }

    /// The pending marker that still owns a request whose answer was lost. It is
    /// left in place while the Hub is asked, so a shutdown admitted during the
    /// reconciliation still sees ownership and waits for this flight.
    fn ambiguous(&self) -> Option<String> {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state
            .pending
            .as_ref()
            .filter(|pending| pending.posting || pending.reconcile)
            .map(|pending| pending.attempt_id.clone())
    }

    fn clear_pending(&self, attempt_id: &str) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.pending.as_ref().is_some_and(|pending| pending.attempt_id == attempt_id) {
            state.pending = None;
            touch(&mut state);
        }
    }

    /// Keeps ownership when the Hub could not be asked: the next retry or the
    /// shutdown reconciles it again.
    fn keep_ambiguous(&self, attempt_id: &str) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.pending = Some(PendingStart {
            attempt_id: attempt_id.to_string(),
            posting: false,
            reconcile: true,
        });
        state.posted = None;
        end_window(&mut state);
        touch(&mut state);
    }

    /// The attempt the Hub named becomes the confirmed one and the slot is clear.
    fn record_attempt(&self, attempt_id: &str, status: Option<&str>) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        // A reply without a phase cannot be proven terminal, so it stays owned;
        // a terminal the stream already reported for this id settles it first.
        let terminated = state.terminated.contains(attempt_id);
        state.attempt = Some(Attempt::Recorded {
            attempt_id: attempt_id.to_string(),
            live: !terminated && status.is_none_or(live_status),
        });
        state.pending = None;
        state.posted = None;
        end_window(&mut state);
        touch(&mut state);
    }

    /// The admitted start's transition to an actual request, in one critical
    /// section with the admission: either the shutdown wins and nothing is
    /// posted, or `posting` is visible to it and it waits for this flight.
    fn begin_post(&self, attempt_id: &str) -> Result<(), ShellError> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.shutting_down {
            if state.pending.as_ref().is_some_and(|pending| pending.attempt_id == attempt_id) {
                state.pending = None;
            }
            // No request was built: nothing about this start can be posted, and
            // the window it opened has no reply left to settle.
            state.posted = None;
            end_window(&mut state);
            touch(&mut state);
            return Err(shutdown_refused());
        }
        state.pending = Some(PendingStart {
            attempt_id: attempt_id.to_string(),
            posting: true,
            reconcile: false,
        });
        state.posted = Some(attempt_id.to_string());
        touch(&mut state);
        Ok(())
    }

    /// Settles a start's answer under one lock: the attempt the Hub named —
    /// minted or adopted — replaces the confirmed one; a refusal that proves
    /// nothing was created drops only this start's marker; a lost answer keeps
    /// the request named for reconciliation.
    fn settle_start(&self, requested: &str, result: &Result<SigninStartResult, ShellError>) {
        match result {
            Ok(started) => {
                let attempt_id = started
                    .attempt
                    .get("attemptId")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or(requested);
                let status = started.attempt.get("status").and_then(serde_json::Value::as_str);
                self.record_attempt(attempt_id, status);
            }
            Err(error) if self.start_proved_nothing(requested, error) => {
                let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                if state.pending.as_ref().is_some_and(|pending| pending.attempt_id == requested) {
                    state.pending = None;
                }
                state.posted = None;
                end_window(&mut state);
                touch(&mut state);
            }
            Err(_) => self.keep_ambiguous(requested),
        }
    }

    /// Whether a start's refusal proves the Hub created nothing. A malformed id
    /// or an absent bearer is refused before any request is built, and the local
    /// shutdown refusal clears its marker in `begin_post` before a request
    /// exists. A `SIGNIN_UNAVAILABLE` answer on a posted request is the Hub's own
    /// 5xx — the code is flattened there — and it may have created the attempt,
    /// so that request stays the target for a shutdown to reconcile through
    /// `/signin`.
    fn start_proved_nothing(&self, requested: &str, error: &ShellError) -> bool {
        match error.code.as_str() {
            "BAD_REQUEST" | "HUB_TOKEN_UNCONFIGURED" => true,
            "SIGNIN_UNAVAILABLE" => {
                // The posted fact outlives the pending marker, which a shutdown
                // timeout clears: a late 5xx for this request is still ambiguous
                // rather than proof that the Hub created nothing.
                let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
                state.posted.as_deref() != Some(requested)
            }
            _ => false,
        }
    }

    /// Takes what one shutdown owns, marking the flight in the same critical
    /// section so no decision can observe the gap.
    fn begin_cancel(&self) -> Option<Shutdown> {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let confirmed = match state.attempt.take() {
            Some(Attempt::Recorded { attempt_id, live: true }) => Some(attempt_id),
            // A terminal phase and a stale marker belong to no live flight:
            // drop them rather than leaving the cell un-exitable.
            Some(Attempt::Recorded { live: false, .. })
            | Some(Attempt::Cancelling)
            | None => None,
        };
        let ambiguous = state
            .pending
            .take()
            .filter(|pending| pending.posting || pending.reconcile)
            .map(|pending| pending.attempt_id);
        end_window(&mut state);
        touch(&mut state);
        if confirmed.is_none() && ambiguous.is_none() {
            return None;
        }
        state.attempt = Some(Attempt::Cancelling);
        Some(Shutdown { confirmed, ambiguous })
    }

    /// Ends the shutdown decision: the hook's own `close`/`exit` now passes, and
    /// nothing is left for a second cancellation.
    fn finish_cancel(&self) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.completed = true;
        state.attempt = None;
        state.pending = None;
        end_window(&mut state);
        touch(&mut state);
    }

    /// The record's ownership revision: a read captured at this revision may
    /// publish its answer only while the record is unchanged.
    pub fn observation(&self) -> u64 {
        self.state.lock().unwrap_or_else(PoisonError::into_inner).revision
    }

    /// Ends the record when the page's restore read proves the attempt terminal
    /// (or gone), and keeps it live when the Hub still shows the same attempt.
    /// An answer captured at an older revision is stale and changes nothing.
    pub fn observe_status(&self, snapshot: &serde_json::Value, observed_at: u64) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        if state.revision != observed_at {
            return;
        }
        let recorded = match &state.attempt {
            Some(Attempt::Recorded { attempt_id, .. }) => Some(attempt_id.clone()),
            _ => None,
        };
        let Some(recorded) = recorded else {
            return;
        };
        let live = snapshot
            .get("attempt")
            .filter(|attempt| !attempt.is_null())
            .filter(|attempt| {
                attempt.get("attemptId").and_then(serde_json::Value::as_str)
                    == Some(recorded.as_str())
            })
            .and_then(|attempt| attempt.get("status").and_then(serde_json::Value::as_str))
            .is_some_and(live_status);
        state.attempt = live.then_some(Attempt::Recorded {
            attempt_id: recorded,
            live: true,
        });
        touch(&mut state);
    }

    /// Ends the record when the page's cancel settled this attempt; a cancel the
    /// Hub still reports as `cancelling` keeps it owned for the shutdown.
    pub fn observe_cancel(&self, attempt_id: &str, answer: Option<&serde_json::Value>) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        let recorded = match &state.attempt {
            Some(Attempt::Recorded { attempt_id, .. }) => Some(attempt_id.clone()),
            _ => None,
        };
        if recorded.as_deref() != Some(attempt_id) {
            return;
        }
        // Only an authoritative answer settles the record: a terminal phase, or
        // the Hub's own 409 (no active attempt). `cancelling` and unreadable
        // answers keep it owned.
        let terminal = match answer {
            None => true,
            Some(attempt) => matches!(
                attempt.get("status").and_then(serde_json::Value::as_str),
                Some("succeeded" | "cancelled" | "expired" | "failed")
            ),
        };
        if terminal {
            state.attempt = None;
            touch(&mut state);
        }
    }

    /// Opens the evidence window for one unresolved start/adoption: a new window
    /// starts with no evidence.
    fn open_window(&self) {
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.window_open = true;
        state.terminated.clear();
    }

    /// Applies one streamed frame: a terminal `signin.attempt` for the recorded
    /// attempt ends its ownership before the webview sees it, so a close after a
    /// purely streamed terminal does not cancel it again. No await, and the lock
    /// is released before the frame is handed on.
    pub fn observe_event(&self, event: &serde_json::Value) {
        if event.get("type").and_then(serde_json::Value::as_str) != Some("signin.attempt") {
            return;
        }
        let Some(attempt_id) = event.get("attemptId").and_then(serde_json::Value::as_str) else {
            return;
        };
        let terminal = event
            .get("status")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|status| !live_status(status));
        if !terminal {
            return;
        }
        let mut state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        // Only an unresolved start/adoption may keep evidence for a reply that
        // has not named the attempt yet.
        if state.window_open {
            state.terminated.insert(attempt_id.to_string());
        }
        // A matching recorded terminal ends ownership at any time.
        if matches!(
            &state.attempt,
            Some(Attempt::Recorded { attempt_id: recorded, .. }) if recorded.as_str() == attempt_id
        ) {
            state.attempt = None;
            touch(&mut state);
        }
    }

    /// One start under the flight slot. The flight serializes every actual start
    /// and every shutdown, so a second start waits for the first instead of
    /// overwriting it, and a start admitted during a shutdown never posts. A
    /// request whose answer was lost is reconciled first: the Hub's active
    /// attempt is adopted, a Hub with nothing active lets the retry proceed, and
    /// an unanswerable Hub keeps the ownership for the next try.
    async fn start_with<P, PF, S, SF>(
        &self,
        attempt_id: &str,
        token: Option<&str>,
        post: P,
        active: S,
    ) -> Result<SigninStartResult, ShellError>
    where
        P: FnOnce(serde_json::Value, String) -> PF,
        PF: Future<Output = Result<(u16, String), ShellError>>,
        S: FnOnce() -> SF,
        SF: Future<Output = Result<Option<serde_json::Value>, ShellError>>,
    {
        let _flight = self.flight.lock().await;
        // The unresolved window this start owns: terminals seen before it are
        // about attempts this window does not own.
        self.open_window();
        if let Some(ambiguous) = self.ambiguous() {
            match active().await {
                Ok(Some(attempt)) => {
                    let found = attempt
                        .get("attemptId")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or(&ambiguous)
                        .to_string();
                    self.record_attempt(
                        &found,
                        attempt.get("status").and_then(serde_json::Value::as_str),
                    );
                    return Ok(SigninStartResult {
                        started: false,
                        attempt,
                    });
                }
                // Nothing is active: the lost request owns nothing after all.
                Ok(None) => self.clear_pending(&ambiguous),
                // The Hub cannot be asked: the marker stays for the next try,
                // but this window has no reply left to settle.
                Err(error) => {
                    end_window(&mut self.state.lock().unwrap_or_else(PoisonError::into_inner));
                    return Err(error);
                }
            }
        }
        self.begin_post(attempt_id)?;
        let result = signin_start_via(attempt_id, token, post).await;
        self.settle_start(attempt_id, &result);
        result
    }

    /// A start with no prior ambiguous request, for the tests that are not about
    /// reconciliation.
    #[cfg(test)]
    async fn start<P, PF>(
        &self,
        attempt_id: &str,
        token: Option<&str>,
        post: P,
    ) -> Result<SigninStartResult, ShellError>
    where
        P: FnOnce(serde_json::Value, String) -> PF,
        PF: Future<Output = Result<(u16, String), ShellError>>,
    {
        self.start_with(attempt_id, token, post, || async { Ok(None) })
            .await
    }

    #[cfg(test)]
    fn record(&self, attempt_id: &str) {
        self.record_attempt(attempt_id, Some("starting"));
    }

    #[cfg(test)]
    fn busy(&self) -> bool {
        let state = self.state.lock().unwrap_or_else(PoisonError::into_inner);
        state.attempt.is_some()
            || state
                .pending
                .as_ref()
                .is_some_and(|pending| pending.posting || pending.reconcile)
    }
}

/// Ends the shutdown decision on every path — completion, a refusal and a
/// dropped (timed-out) future alike — so the hook's own `close`/`exit` passes
/// instead of starting a second cancellation.
struct ShutdownGuard<'a>(&'a SigninAttemptCell);

impl Drop for ShutdownGuard<'_> {
    fn drop(&mut self) {
        self.0.finish_cancel();
    }
}

fn shutdown_refused() -> ShellError {
    ShellError::new("SIGNIN_UNAVAILABLE", "the app is shutting down")
}

/// `signin_start`'s answer: `started: true` for the id the page minted,
/// `started: false` with the active attempt a busy Hub named.
#[derive(Debug, Serialize)]
pub struct SigninStartResult {
    pub started: bool,
    pub attempt: serde_json::Value,
}

/// `ATTEMPT_ID` in `packages/hub/src/signin.ts`: the Hub refuses anything else,
/// so a malformed id never becomes a request.
fn attempt_id_valid(value: &str) -> bool {
    (8..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn bad_response(message: impl Into<String>) -> ShellError {
    ShellError::new("SIGNIN_BAD_RESPONSE", message)
}

/// The Hub's `error.code`, when the body carries one; never the body itself.
fn error_label(parsed: Option<&serde_json::Value>) -> &str {
    parsed
        .and_then(|value| value.get("error"))
        .and_then(|error| error.get("code"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("unknown")
}

/// Whether a `SigninAttempt` names its attempt: anything else would reach the
/// webview as `undefined.attemptId` and throw mid-render.
fn names_an_attempt(attempt: &serde_json::Value) -> bool {
    attempt
        .get("attemptId")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|id| !id.is_empty())
}

/// The `SigninAttempt` contract the card renders: only these fields cross the
/// IPC boundary, each with its declared type or enum value. A token, a
/// credential path or a bearer never does.
const ATTEMPT_STATUSES: [&str; 7] = [
    "starting",
    "awaiting_browser",
    "cancelling",
    "succeeded",
    "cancelled",
    "expired",
    "failed",
];

const SIGNIN_REASONS: [&str; 12] = [
    "ASSERT_FAILED",
    "LAUNCH_FAILED",
    "EXECUTABLE_MISSING",
    "HOME_CHANGED",
    "TIMEOUT",
    "BAD_FRAME",
    "BAD_OUTPUT",
    "ABNORMAL_EXIT",
    "DESCENDANTS_ALIVE",
    "STDIN_FAILED",
    "BROWSER_OPEN_FAILED",
    "SIGNIN_TREE_UNRECLAIMED",
];

const SIGNIN_ERROR_CODES: [&str; 5] = ["no-response", "network", "protocol", "expired", "storage"];

/// `SigninStatus.reason` in `packages/hub/src/signin.ts`: the runtime can be
/// unavailable, and a stopping Hub reports `SHUTTING_DOWN` with its last attempt.
const SNAPSHOT_REASONS: [&str; 2] = ["RUNTIME_UNAVAILABLE", "SHUTTING_DOWN"];

fn project_attempt(
    attempt: &serde_json::Value,
    what: &str,
) -> Result<serde_json::Value, ShellError> {
    if !names_an_attempt(attempt) {
        return Err(bad_response(format!("{what} without a readable attempt")));
    }
    let malformed = |field: &str| bad_response(format!("{what} with a malformed attempt {field}"));
    let status = attempt
        .get("status")
        .and_then(serde_json::Value::as_str)
        .filter(|status| ATTEMPT_STATUSES.contains(status))
        .ok_or_else(|| malformed("status"))?;
    let mut projected = serde_json::Map::new();
    projected.insert("attemptId".to_string(), attempt["attemptId"].clone());
    projected.insert("status".to_string(), serde_json::Value::from(status));
    if let Some(value) = attempt.get("authorizeUrl") {
        let url = value.as_str().ok_or_else(|| malformed("authorizeUrl"))?;
        projected.insert("authorizeUrl".to_string(), serde_json::Value::from(url));
    }
    if let Some(value) = attempt.get("expiresAt") {
        // Epoch milliseconds: the card renders a time, so a negative or
        // fractional value is malformed rather than a time in the past.
        let at = value
            .as_i64()
            .filter(|at| *at >= 0)
            .ok_or_else(|| malformed("expiresAt"))?;
        projected.insert("expiresAt".to_string(), serde_json::Value::from(at));
    }
    if let Some(value) = attempt.get("errorCode") {
        let code = value
            .as_str()
            .filter(|code| SIGNIN_ERROR_CODES.contains(code))
            .ok_or_else(|| malformed("errorCode"))?;
        projected.insert("errorCode".to_string(), serde_json::Value::from(code));
    }
    if let Some(value) = attempt.get("reason") {
        let reason = value
            .as_str()
            .filter(|reason| SIGNIN_REASONS.contains(reason))
            .ok_or_else(|| malformed("reason"))?;
        projected.insert("reason".to_string(), serde_json::Value::from(reason));
    }
    Ok(serde_json::Value::Object(projected))
}

fn readable_attempt(
    attempt: Option<&serde_json::Value>,
    what: &str,
) -> Result<serde_json::Value, ShellError> {
    let attempt =
        attempt.ok_or_else(|| bad_response(format!("{what} without a readable attempt")))?;
    project_attempt(attempt, what)
}

fn start_result(status: u16, body: &str) -> Result<SigninStartResult, ShellError> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    if (200..300).contains(&status) {
        let attempt = parsed.as_ref().and_then(|value| value.get("attempt"));
        return Ok(SigninStartResult {
            started: true,
            attempt: readable_attempt(attempt, "POST /signin answered 2xx")?,
        });
    }
    let error = parsed.as_ref().and_then(|value| value.get("error"));
    let label = error_label(parsed.as_ref());
    if status == 409 && label == "SIGNIN_BUSY" {
        // Not an error: the card adopts the active attempt instead of painting one.
        let attempt = error
            .and_then(|error| error.get("details"))
            .and_then(|details| details.get("attempt"));
        return Ok(SigninStartResult {
            started: false,
            attempt: readable_attempt(attempt, "POST /signin answered 409 SIGNIN_BUSY")?,
        });
    }
    Err(if status / 100 == 5 {
        ShellError::new(
            "SIGNIN_UNAVAILABLE",
            format!("POST /signin answered HTTP {status} ({label})"),
        )
    } else {
        ShellError::new(
            "BAD_REQUEST",
            format!("POST /signin answered HTTP {status} ({label})"),
        )
    })
}

/// The Hub's answer, read against the `signin_cancel` rejection contract: an
/// attempt comes back on success, `BAD_REQUEST` for a malformed id, and every
/// other refusal — including a success body that names no attempt — is
/// `SIGNIN_NOT_ACTIVE`, the only other code the command may reject with.
fn cancel_result(status: u16, body: &str) -> Result<serde_json::Value, ShellError> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    let label = error_label(parsed.as_ref());
    if (200..300).contains(&status) {
        // The command's refusal set has no SIGNIN_BAD_RESPONSE: an answer that
        // names no valid attempt is still "no active attempt", and the value
        // never crosses IPC either way.
        let attempt = parsed
            .as_ref()
            .and_then(|value| value.get("attempt"))
            .and_then(|attempt| project_attempt(attempt, "POST /signin/cancel answered 2xx").ok());
        return attempt.ok_or_else(|| {
            ShellError::new(
                "SIGNIN_NOT_ACTIVE",
                format!("POST /signin/cancel answered HTTP {status} ({label})"),
            )
        });
    }
    Err(if status / 100 == 5 {
        // A stopping or failing Hub has no active attempt either, but the answer
        // is the shared unavailable transport failure, not a cancellation verdict.
        ShellError::new(
            "SIGNIN_UNAVAILABLE",
            format!("POST /signin/cancel answered HTTP {status} ({label})"),
        )
    } else if status == 400 {
        ShellError::new("BAD_REQUEST", format!("POST /signin/cancel answered HTTP 400 ({label})"))
    } else {
        // 409 SIGNIN_NOT_ACTIVE is the expected refusal; every other non-5xx
        // answer stays in the command's not-active set, with the Hub's own code
        // in the message.
        ShellError::new(
            "SIGNIN_NOT_ACTIVE",
            format!("POST /signin/cancel answered HTTP {status} ({label})"),
        )
    })
}

fn status_result(status: u16, body: &str) -> Result<serde_json::Value, ShellError> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    if !(200..300).contains(&status) {
        let label = error_label(parsed.as_ref());
        return Err(bad_response(format!("GET /signin answered HTTP {status} ({label})")));
    }
    let Some(parsed) = parsed else {
        return Err(bad_response("GET /signin answered 2xx without JSON"));
    };
    let available = parsed
        .get("available")
        .and_then(serde_json::Value::as_bool)
        .ok_or_else(|| bad_response("GET /signin answered without an available flag"))?;
    let reason = match parsed.get("reason") {
        None => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|reason| SNAPSHOT_REASONS.contains(reason))
                .ok_or_else(|| bad_response("GET /signin answered with a malformed reason"))?,
        ),
    };
    let attempt = match parsed.get("attempt") {
        Some(serde_json::Value::Null) => serde_json::Value::Null,
        Some(attempt) => project_attempt(attempt, "GET /signin")?,
        None => return Err(bad_response("GET /signin answered without a readable attempt")),
    };
    let mut projected = serde_json::Map::new();
    projected.insert("available".to_string(), serde_json::Value::Bool(available));
    if let Some(reason) = reason {
        projected.insert("reason".to_string(), serde_json::Value::from(reason));
    }
    projected.insert("attempt".to_string(), attempt);
    Ok(serde_json::Value::Object(projected))
}

/// An absent bearer is refused before any request is built, the way
/// `subscribe_hub_events` already refuses it.
pub(crate) fn required_token(token: Option<&str>) -> Result<&str, ShellError> {
    token.ok_or_else(|| {
        ShellError::new("HUB_TOKEN_UNCONFIGURED", "the Hub token is not configured")
    })
}

/// The Hub's sign-in start with the transport injected: the id is checked
/// first, then the bearer, so neither a malformed id nor an absent token
/// reaches the network.
async fn signin_start_via<F, Fut>(
    attempt_id: &str,
    token: Option<&str>,
    post: F,
) -> Result<SigninStartResult, ShellError>
where
    F: FnOnce(serde_json::Value, String) -> Fut,
    Fut: Future<Output = Result<(u16, String), ShellError>>,
{
    if !attempt_id_valid(attempt_id) {
        return Err(ShellError::new("BAD_REQUEST", "attempt id is malformed"));
    }
    let token = required_token(token)?.to_string();
    let body = serde_json::json!({ "attemptId": attempt_id });
    let (status, body) = post(body, token).await?;
    start_result(status, &body)
}

/// Runs one start against the Hub: the argument checks before any await, then
/// the cell's flight and settlement so a close or exit waits for the attempt the
/// Hub names.
pub async fn start(
    attempt_id: String,
    token: Option<String>,
    record: &SigninAttemptCell,
) -> Result<SigninStartResult, ShellError> {
    if !attempt_id_valid(&attempt_id) {
        return Err(ShellError::new("BAD_REQUEST", "attempt id is malformed"));
    }
    required_token(token.as_deref())?;
    let status_token = token.clone();
    record
        .start_with(
            &attempt_id,
            token.as_deref(),
            |body, token| async move {
                hub::post(hub::ORIGIN, "/signin", &body, hub::SIGNIN_TIMEOUT, Some(&token)).await
            },
            move || async move { active_attempt(status_token.as_deref()).await },
        )
        .await
}

/// One cancel answer before the public mapping: its status class differs even
/// where the public code does not.
struct CancelAnswer {
    status: u16,
    result: Result<serde_json::Value, ShellError>,
}

async fn cancel_attempt(
    attempt_id: &str,
    token: Option<&str>,
) -> Result<CancelAnswer, ShellError> {
    let token = required_token(token)?;
    let body = serde_json::json!({ "attemptId": attempt_id });
    let (status, body) =
        hub::post(hub::ORIGIN, "/signin/cancel", &body, hub::SIGNIN_TIMEOUT, Some(token)).await?;
    Ok(CancelAnswer {
        status,
        result: cancel_result(status, &body),
    })
}

/// Whether a cancel answer authoritatively settles this attempt: a 2xx naming a
/// terminal phase, or the Hub's own 409. A 401/404 or an unreadable 2xx share the
/// public `SIGNIN_NOT_ACTIVE` code but keep the record owned.
fn cancel_settles(status: u16, result: &Result<serde_json::Value, ShellError>) -> bool {
    match result {
        Ok(attempt) => matches!(
            attempt.get("status").and_then(serde_json::Value::as_str),
            Some("succeeded" | "cancelled" | "expired" | "failed")
        ),
        Err(error) if error.code == "SIGNIN_NOT_ACTIVE" => status == 409,
        Err(_) => false,
    }
}

/// Cancels one attempt the Hub still owns.
pub async fn cancel(
    attempt_id: String,
    token: Option<String>,
    record: &SigninAttemptCell,
) -> Result<serde_json::Value, ShellError> {
    let answer = cancel_attempt(&attempt_id, token.as_deref()).await?;
    if cancel_settles(answer.status, &answer.result) {
        match &answer.result {
            Ok(attempt) => record.observe_cancel(&attempt_id, Some(attempt)),
            // Only the Hub's own 409 reaches here with an error.
            Err(_) => record.observe_cancel(&attempt_id, None),
        }
    }
    answer.result
}

/// The Hub's sign-in snapshot, projected onto the card's contract.
pub async fn status(
    token: Option<String>,
    record: &SigninAttemptCell,
) -> Result<serde_json::Value, ShellError> {
    // Captured before the read: a record that moved on while it was in flight
    // must not be cleared by this older answer.
    let observed_at = record.observation();
    let token = required_token(token.as_deref())?;
    let (status, body) = hub::get_signin(Some(token)).await?;
    let snapshot = status_result(status, &body)?;
    record.observe_status(&snapshot, observed_at);
    Ok(snapshot)
}

/// A phase that still waits on the Hub, so a retry blocks and a close cancels it.
fn live_status(status: &str) -> bool {
    matches!(status, "starting" | "awaiting_browser" | "cancelling")
}

/// The attempt a retry or a shutdown may act on. The Hub keeps terminal attempts
/// in its snapshot, so only a live one blocks a retry or is cancelled.
fn live_attempt(attempt: Option<&serde_json::Value>) -> Option<serde_json::Value> {
    attempt
        .filter(|attempt| {
            attempt
                .get("status")
                .and_then(serde_json::Value::as_str)
                .is_some_and(live_status)
        })
        .cloned()
}

/// The attempt the Hub reports as active, for a retry or a shutdown reconciling
/// a start whose answer never arrived.
async fn active_attempt(token: Option<&str>) -> Result<Option<serde_json::Value>, ShellError> {
    let token = required_token(token)?;
    let (status, body) = hub::get_signin(Some(token)).await?;
    let snapshot = status_result(status, &body)?;
    Ok(live_attempt(snapshot.get("attempt")))
}

/// The whole shutdown: wait for the flight (a queued or in-transport start, or
/// another shutdown), ask `/signin` when a start's answer was lost, cancel the
/// attempt that is active — the confirmed attempt and the lost request are the
/// fallback when the Hub cannot be asked — and let `ShutdownGuard` end the
/// decision. A refused, unreachable or stalled Hub still closes the window, and
/// dsh's own expiry plus the Hub's deadline are the backstop.
async fn shutdown_with<C, CF, S, SF>(record: &SigninAttemptCell, cancel: C, active: S)
where
    C: FnOnce(Vec<String>) -> CF,
    CF: Future<Output = Result<(), ShellError>>,
    S: FnOnce() -> SF,
    SF: Future<Output = Result<Option<serde_json::Value>, ShellError>>,
{
    let _flight = record.flight.lock().await;
    let Some(shutdown) = record.begin_cancel() else {
        return;
    };
    let mut targets: Vec<String> = Vec::new();
    if shutdown.ambiguous.is_some() {
        // The Hub's snapshot is the truth; without it, every target we know is
        // cancelled once, because either the request or the confirmed attempt
        // may be the live one.
        match active().await {
            Ok(found) => {
                // The Hub names the attempt that is actually active.
                if let Some(attempt_id) = found.and_then(|attempt| {
                    attempt
                        .get("attemptId")
                        .and_then(serde_json::Value::as_str)
                        .map(str::to_string)
                }) {
                    targets.push(attempt_id);
                }
            }
            Err(_) => {
                if let Some(attempt_id) = shutdown.confirmed {
                    targets.push(attempt_id);
                }
                if let Some(attempt_id) = shutdown.ambiguous {
                    if !targets.contains(&attempt_id) {
                        targets.push(attempt_id);
                    }
                }
            }
        }
    } else if let Some(attempt_id) = shutdown.confirmed {
        targets.push(attempt_id);
    }
    if !targets.is_empty() {
        let _ = cancel(targets).await;
    }
}

/// One deadline for the whole sequence: flight acquisition, waiting for a start,
/// reconciliation, cancellation and the state clear never restart it. The guard
/// exists before the flight is awaited, so a deadline that expires while the
/// flight is still held still ends the decision.
async fn shutdown_within<C, CF, S, SF>(
    record: &SigninAttemptCell,
    deadline: Duration,
    cancel: C,
    active: S,
) where
    C: FnOnce(Vec<String>) -> CF,
    CF: Future<Output = Result<(), ShellError>>,
    S: FnOnce() -> SF,
    SF: Future<Output = Result<Option<serde_json::Value>, ShellError>>,
{
    let _done = ShutdownGuard(record);
    let _ = tokio::time::timeout(deadline, shutdown_with(record, cancel, active)).await;
}

/// The window-close and exit hooks' whole body.
pub async fn cancel_recorded(record: &SigninAttemptCell, token: Option<String>) {
    let status_token = token.clone();
    shutdown_within(
        record,
        hub::SIGNIN_TIMEOUT,
        move |attempt_ids: Vec<String>| async move {
            for attempt_id in attempt_ids {
                let _ = cancel_attempt(&attempt_id, token.as_deref()).await;
            }
            Ok(())
        },
        move || async move { active_attempt(status_token.as_deref()).await },
    )
    .await;
}

/// Waits for a subscription's readiness signal within `timeout`. A ready socket
/// keeps the generation; a failed, dropped or timed-out handshake retires it and
/// refuses the command, so the webview can never take its restore snapshot for a
/// stream that did not attach.
pub(crate) async fn await_subscription_ready(
    registry: &SubscriptionRegistry,
    label: &str,
    generation: u64,
    timeout: Duration,
    ready: tokio::sync::oneshot::Receiver<()>,
) -> Result<(), ShellError> {
    match tokio::time::timeout(timeout, ready).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => {
            registry.remove_if(label, generation);
            Err(ShellError::new(
                "HUB_UNREACHABLE",
                "the subscription ended before its socket was ready",
            ))
        }
        Err(_) => {
            registry.remove_if(label, generation);
            Err(ShellError::new(
                "HUB_UNREACHABLE",
                "the subscription socket did not become ready in time",
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Instant;

    use super::*;

    /// `ATTEMPT_ID` in `packages/hub/src/signin.ts`: the same set of ids is
    /// accepted and refused on both sides of the boundary.
    #[test]
    fn signin_attempt_ids_follow_the_hub_pattern() {
        for good in ["abcdefgh", "a1b2c3d4-e5f6-7890-abcd-ef0123456789", "A_b-1234"] {
            assert!(attempt_id_valid(good), "{good}");
        }
        let longest = "a".repeat(64);
        assert!(attempt_id_valid(&longest), "64 characters is the inclusive bound");
        let too_long = "a".repeat(65);
        for bad in [
            "",
            "short",
            too_long.as_str(),
            "spaces in id",
            "slash/id",
            "dot.id",
            "plus+id",
            "attempt-1234\n",
        ] {
            assert!(!attempt_id_valid(bad), "{bad:?}");
        }
    }

    /// A malformed id and an absent token are both decided before the transport
    /// is built: the closure below marks any request as a failure.
    #[tokio::test]
    async fn signin_start_refuses_a_malformed_id_or_an_absent_token_without_a_request() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let called = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&called);
        let refused = signin_start_via("not an id", Some("token"), move |_body, _token| {
            flag.store(true, Ordering::SeqCst);
            async {
                Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-1234","status":"starting"}}"#)))
            }
        })
        .await
        .unwrap_err();
        assert_eq!(refused.code, "BAD_REQUEST");
        assert!(!called.load(Ordering::SeqCst), "no request for a malformed id");

        let flag = Arc::clone(&called);
        let refused = signin_start_via("attempt-1234", None, move |_body, _token| {
            flag.store(true, Ordering::SeqCst);
            async {
                Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-1234","status":"starting"}}"#)))
            }
        })
        .await
        .unwrap_err();
        assert_eq!(refused.code, "HUB_TOKEN_UNCONFIGURED");
        assert!(!called.load(Ordering::SeqCst), "no request without a bearer");
    }

    /// The bearer and the page's id are what the transport receives, and the
    /// 202 attempt is passed through unchanged.
    #[tokio::test]
    async fn signin_start_sends_the_minted_id_with_the_bearer() {
        let started = signin_start_via("attempt-1234", Some("test-token"), |body, token| {
            assert_eq!(body, serde_json::json!({ "attemptId": "attempt-1234" }));
            assert_eq!(token, "test-token");
            async {
                Ok((
                    202,
                    String::from(
                        r#"{"attempt":{"attemptId":"attempt-1234","status":"starting"}}"#,
                    ),
                ))
            }
        })
        .await
        .unwrap();
        assert!(started.started);
        assert_eq!(started.attempt["attemptId"], "attempt-1234");
        assert_eq!(started.attempt["status"], "starting");
    }

    #[test]
    fn signin_start_adopts_a_busy_hub_and_maps_refusals() {
        let busy = r#"{"error":{"code":"SIGNIN_BUSY","message":"another sign-in attempt is active","details":{"attempt":{"attemptId":"attempt-9999","status":"awaiting_browser"}}}}"#;
        let adopted = start_result(409, busy).unwrap();
        assert!(!adopted.started);
        assert_eq!(adopted.attempt["attemptId"], "attempt-9999");
        assert_eq!(adopted.attempt["status"], "awaiting_browser");

        // The Hub's own code reaches the message; the body never does.
        let unavailable = start_result(503, r#"{"error":{"code":"SHUTTING_DOWN"}}"#).unwrap_err();
        assert_eq!(unavailable.code, "SIGNIN_UNAVAILABLE");
        assert!(unavailable.message.contains("SHUTTING_DOWN"));

        for (status, body, code) in [
            (400, r#"{"error":{"code":"BAD_REQUEST"}}"#, "BAD_REQUEST"),
            (401, r#"{"error":{"code":"UNAUTHORIZED"}}"#, "BAD_REQUEST"),
            (409, r#"{"error":{"code":"SIGNIN_NOT_ACTIVE"}}"#, "BAD_REQUEST"),
            (503, r#"{"error":{"code":"SIGNIN_UNAVAILABLE"}}"#, "SIGNIN_UNAVAILABLE"),
            (500, "not json", "SIGNIN_UNAVAILABLE"),
        ] {
            assert_eq!(start_result(status, body).unwrap_err().code, code, "{body}");
        }

        // A success or a busy answer without a readable attempt cannot be adopted.
        assert_eq!(
            start_result(202, r#"{"attempt":null}"#).unwrap_err().code,
            "SIGNIN_BAD_RESPONSE"
        );
        assert_eq!(start_result(202, "not json").unwrap_err().code, "SIGNIN_BAD_RESPONSE");
        assert_eq!(
            start_result(409, r#"{"error":{"code":"SIGNIN_BUSY","details":{}}}"#)
                .unwrap_err()
                .code,
            "SIGNIN_BAD_RESPONSE"
        );
    }

    #[test]
    fn signin_cancel_answers_the_attempt_and_maps_refusals() {
        let attempt = cancel_result(
            202,
            r#"{"attempt":{"attemptId":"attempt-1234","status":"cancelling"}}"#,
        )
        .unwrap();
        assert_eq!(attempt["status"], "cancelling");

        assert_eq!(
            cancel_result(
                409,
                r#"{"error":{"code":"SIGNIN_NOT_ACTIVE","details":{"attemptId":"attempt-1234"}}}"#
            )
            .unwrap_err()
            .code,
            "SIGNIN_NOT_ACTIVE"
        );
        assert_eq!(
            cancel_result(400, r#"{"error":{"code":"BAD_REQUEST"}}"#).unwrap_err().code,
            "BAD_REQUEST"
        );
        // A stopping or failing Hub has no active attempt either, but the answer
        // is a transport failure, not a cancellation verdict.
        for status in [500u16, 503] {
            let refused =
                cancel_result(status, r#"{"error":{"code":"SHUTTING_DOWN"}}"#).unwrap_err();
            assert_eq!(refused.code, "SIGNIN_UNAVAILABLE", "{status}");
            assert!(refused.message.contains("SHUTTING_DOWN"), "{status}");
        }
        // A 202 that names no attempt cannot be reported as one: it stays inside
        // the command's rejection contract instead of inventing a third code.
        assert_eq!(
            cancel_result(202, r#"{"attempt":null}"#).unwrap_err().code,
            "SIGNIN_NOT_ACTIVE"
        );
        assert_eq!(
            cancel_result(202, r#"{"attempt":{"status":"cancelling"}}"#).unwrap_err().code,
            "SIGNIN_NOT_ACTIVE"
        );
        assert_eq!(cancel_result(202, "not json").unwrap_err().code, "SIGNIN_NOT_ACTIVE");
        // Every other non-5xx answer keeps the command's established not-active
        // classification; only status classes the contract names are remapped.
        for status in [401u16, 404] {
            assert_eq!(
                cancel_result(status, "not json").unwrap_err().code,
                "SIGNIN_NOT_ACTIVE",
                "{status}"
            );
        }
    }

    #[test]
    fn signin_status_passes_the_snapshot_and_refuses_unreadable_ones() {
        let snapshot = serde_json::json!({
            "available": true,
            "attempt": { "attemptId": "attempt-1234", "status": "succeeded" }
        });
        assert_eq!(status_result(200, &snapshot.to_string()).unwrap(), snapshot);

        let idle = r#"{"available":false,"reason":"RUNTIME_UNAVAILABLE","attempt":null}"#;
        assert_eq!(status_result(200, idle).unwrap()["available"], false);

        // The Hub reports a shutdown through the snapshot too, not only 503.
        let stopping = r#"{"available":false,"reason":"SHUTTING_DOWN","attempt":null}"#;
        assert_eq!(status_result(200, stopping).unwrap()["reason"], "SHUTTING_DOWN");
        assert_eq!(
            status_result(200, r#"{"available":false,"reason":"STOPPING","attempt":null}"#)
                .unwrap_err()
                .code,
            "SIGNIN_BAD_RESPONSE",
            "an unknown snapshot reason is still malformed"
        );

        for body in [
            r#"{"available":true}"#,
            r#"{"attempt":null}"#,
            r#"{"available":"yes","attempt":null}"#,
            r#"{"available":true,"attempt":{"status":"failed"}}"#,
            r#"{"available":true,"attempt":{"attemptId":"","status":"failed"}}"#,
            "not json",
        ] {
            assert_eq!(status_result(200, body).unwrap_err().code, "SIGNIN_BAD_RESPONSE", "{body}");
        }
        assert_eq!(
            status_result(503, r#"{"error":{"code":"SHUTTING_DOWN"}}"#).unwrap_err().code,
            "SIGNIN_BAD_RESPONSE"
        );
    }

    /// The IPC answers carry the card's own fields: a Hub body with an extra
    /// token-shaped field never forwards it to the webview.
    #[test]
    fn signin_answers_forward_only_the_contract_fields() {
        const LEAK: &str = "token-9f3c2a7-secret";
        let attempt = serde_json::json!({
            "attemptId": "attempt-1234",
            "status": "awaiting_browser",
            "authorizeUrl": "https://accounts.example.com/authorize?x=1",
            "expiresAt": 1_735_689_600_000i64,
            "accessToken": LEAK,
            "hubBearer": LEAK,
            "credentialsPath": "/home/operator/.dsh/credentials.yaml",
        });
        fn fields(value: &serde_json::Value) -> Vec<&str> {
            let mut fields: Vec<&str> = value
                .as_object()
                .expect("an object")
                .keys()
                .map(String::as_str)
                .collect();
            fields.sort_unstable();
            fields
        }

        let started = serde_json::to_value(
            start_result(202, &serde_json::json!({ "attempt": attempt }).to_string()).unwrap(),
        )
        .unwrap();
        assert_eq!(
            fields(&started["attempt"]),
            ["attemptId", "authorizeUrl", "expiresAt", "status"]
        );
        assert!(!started.to_string().contains(LEAK));

        let busy = serde_json::to_value(
            start_result(
                409,
                &serde_json::json!({
                    "error": { "code": "SIGNIN_BUSY", "details": { "attempt": attempt } }
                })
                .to_string(),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(busy["started"], false);
        assert_eq!(
            fields(&busy["attempt"]),
            ["attemptId", "authorizeUrl", "expiresAt", "status"]
        );
        assert!(!busy.to_string().contains(LEAK));

        let cancelled =
            cancel_result(202, &serde_json::json!({ "attempt": attempt }).to_string()).unwrap();
        assert_eq!(
            fields(&cancelled),
            ["attemptId", "authorizeUrl", "expiresAt", "status"]
        );
        assert!(!cancelled.to_string().contains(LEAK));

        let status = status_result(
            200,
            &serde_json::json!({
                "available": true,
                "reason": "RUNTIME_UNAVAILABLE",
                "attempt": attempt,
                "hubBearer": LEAK,
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(fields(&status), ["attempt", "available", "reason"]);
        assert_eq!(
            fields(&status["attempt"]),
            ["attemptId", "authorizeUrl", "expiresAt", "status"]
        );
        assert!(!status.to_string().contains(LEAK));
    }

    /// A failed run that could not reap its tree reaches the card as its own
    /// reason, not as an unreadable-answer error that hides the cause.
    #[test]
    fn signin_forwards_the_unreclaimed_tree_reason() {
        let failed = serde_json::to_value(
            start_result(
                202,
                r#"{"attempt":{"attemptId":"attempt-1234","status":"failed","reason":"SIGNIN_TREE_UNRECLAIMED"}}"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(failed["attempt"]["reason"], "SIGNIN_TREE_UNRECLAIMED");
        assert_eq!(failed["attempt"]["status"], "failed");
    }

    /// The projection enforces the contract, not only the key set: a field with
    /// the wrong type or an unknown enum value is refused instead of crossing IPC.
    #[test]
    fn signin_answers_refuse_malformed_contract_values() {
        let valid = serde_json::json!({
            "attemptId": "attempt-1234",
            "status": "failed",
            "reason": "TIMEOUT",
            "errorCode": "network",
            "expiresAt": 1_735_689_600_000i64,
            "authorizeUrl": "https://accounts.example.com/authorize?x=1",
        });
        // Control: the well-formed body is accepted with every optional field.
        let accepted =
            start_result(202, &serde_json::json!({ "attempt": valid }).to_string()).unwrap();
        assert_eq!(accepted.attempt["reason"], "TIMEOUT");
        assert_eq!(accepted.attempt["errorCode"], "network");

        for (field, malformed) in [
            ("status", serde_json::json!("credential-stored")),
            ("status", serde_json::json!(["failed"])),
            ("reason", serde_json::json!("token-shaped")),
            ("reason", serde_json::json!(7)),
            ("errorCode", serde_json::json!("bearer")),
            ("authorizeUrl", serde_json::json!({ "url": "https://accounts.example.com" })),
            ("expiresAt", serde_json::json!("soon")),
            ("expiresAt", serde_json::json!(-1)),
            ("attemptId", serde_json::json!("")),
        ] {
            let mut hostile = valid.clone();
            hostile[field] = malformed.clone();
            let what = format!("{field} {malformed}");
            let body = serde_json::json!({ "attempt": hostile }).to_string();
            assert_eq!(
                start_result(202, &body).unwrap_err().code,
                "SIGNIN_BAD_RESPONSE",
                "{what}"
            );
            let snapshot =
                serde_json::json!({ "available": true, "attempt": hostile }).to_string();
            assert_eq!(
                status_result(200, &snapshot).unwrap_err().code,
                "SIGNIN_BAD_RESPONSE",
                "{what}"
            );
        }

        // The snapshot's own reason is an enum too, and an attempt is required.
        for reason in [
            serde_json::json!("token-shaped"),
            serde_json::json!("UNAVAILABLE"),
            serde_json::json!(3),
        ] {
            let body = serde_json::json!({
                "available": false,
                "reason": reason,
                "attempt": null
            })
            .to_string();
            assert_eq!(
                status_result(200, &body).unwrap_err().code,
                "SIGNIN_BAD_RESPONSE",
                "{reason}"
            );
        }
        assert_eq!(
            status_result(
                200,
                r#"{"available":false,"reason":"RUNTIME_UNAVAILABLE","attempt":null}"#
            )
            .unwrap()["reason"],
            "RUNTIME_UNAVAILABLE"
        );

        // The cancel command's refusal set has no SIGNIN_BAD_RESPONSE: a
        // malformed answer is still "no active attempt", and never crosses IPC.
        let hostile = serde_json::json!({
            "attempt": { "attemptId": "attempt-1234", "status": "token-shaped" }
        });
        assert_eq!(
            cancel_result(202, &hostile.to_string()).unwrap_err().code,
            "SIGNIN_NOT_ACTIVE"
        );
    }

    /// A start's answer owns exactly the attempt the Hub named: the minted id,
    /// or the different id a busy Hub adopts.
    #[tokio::test]
    async fn a_busy_answer_owns_the_attempt_it_adopted() {
        let cell = SigninAttemptCell::default();
        let started = cell
            .start("attempt-1234", Some("token"), |_body, _token| async {
                Ok((
                    202,
                    String::from(r#"{"attempt":{"attemptId":"attempt-1234","status":"starting"}}"#),
                ))
            })
            .await
            .unwrap();
        assert!(started.started);
        let taken = cell.begin_cancel().expect("the started attempt is owned");
        assert_eq!(taken.confirmed, Some("attempt-1234".to_string()));
        assert!(taken.ambiguous.is_none());
        cell.finish_cancel();

        let adopted = cell
            .start("attempt-5678", Some("token"), |_body, _token| async {
                Ok((
                    409,
                    String::from(
                        r#"{"error":{"code":"SIGNIN_BUSY","details":{"attempt":{"attemptId":"attempt-9999","status":"awaiting_browser"}}}}"#,
                    ),
                ))
            })
            .await
            .unwrap();
        assert!(!adopted.started);
        let taken = cell.begin_cancel().expect("the adopted attempt is owned");
        assert_eq!(
            taken.confirmed,
            Some("attempt-9999".to_string()),
            "the adopted id replaces the requested one and needs no reconciliation"
        );
        assert!(taken.ambiguous.is_none());
        cell.finish_cancel();
        assert!(!cell.busy());
    }

    /// Closing cancels the recorded attempt once, forgets it, and leaves nothing
    /// for the next close — the sequence the window and exit hooks rely on.
    #[tokio::test]
    async fn closing_cancels_the_recorded_attempt_once_and_forgets_it() {
        let record = SigninAttemptCell::default();
        record.record("attempt-1234");

        let mut sent = Vec::new();
        shutdown_within(
            &record,
            Duration::from_secs(1),
            |attempt_ids: Vec<String>| {
                sent.extend(attempt_ids);
                async { Ok(()) }
            },
            || async { Ok(None) },
        )
        .await;
        assert_eq!(sent, vec!["attempt-1234".to_string()]);
        assert!(!record.busy(), "the record is cleared before the close");

        shutdown_within(
            &record,
            Duration::from_secs(1),
            |attempt_ids: Vec<String>| {
                sent.extend(attempt_ids);
                async { Ok(()) }
            },
            || async { Ok(None) },
        )
        .await;
        assert_eq!(sent, vec!["attempt-1234".to_string()], "one cancel per recorded attempt");
    }

    /// A refused, unreachable or stalled shutdown still closes: the record is
    /// cleared on a refusal, and a stalled transport is cut by the deadline.
    #[tokio::test]
    async fn an_unreachable_or_stalled_cancel_still_closes() {
        let record = SigninAttemptCell::default();
        record.record("attempt-1234");
        shutdown_within(
            &record,
            Duration::from_secs(1),
            |_attempt_id| async {
                Err(ShellError::new("HUB_UNREACHABLE", "Hub unreachable: connection refused"))
            },
            || async { Ok(None) },
        )
        .await;
        assert!(!record.busy(), "an unreachable Hub still clears the record");

        record.record("attempt-5678");
        let started = Instant::now();
        shutdown_within(
            &record,
            Duration::from_millis(50),
            |_attempt_id| async { std::future::pending::<Result<(), ShellError>>().await },
            || async { Ok(None) },
        )
        .await;
        assert!(started.elapsed() < Duration::from_secs(5), "the wait is bounded");
    }

    /// A Cmd-Q while the close hook is cancelling must not exit under the
    /// flight: the exit waits for it, sends no second cancellation, and runs
    /// only after the attempt is cleared.
    #[tokio::test]
    async fn an_exit_during_a_close_cancellation_waits_for_it() {
        let cell = Arc::new(SigninAttemptCell::default());
        cell.record("attempt-1234");
        let log: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));

        let (started_tx, started) = tokio::sync::oneshot::channel::<()>();
        let (release, parked) = tokio::sync::oneshot::channel::<()>();
        let close = {
            let cell = Arc::clone(&cell);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                shutdown_within(
                    &cell,
                    Duration::from_secs(1),
                    |_attempt_id| async move {
                        log.lock().unwrap_or_else(PoisonError::into_inner).push("close-cancel");
                        let _ = started_tx.send(());
                        let _ = parked.await;
                        log.lock().unwrap_or_else(PoisonError::into_inner).push("close-cancel-end");
                        Ok(())
                    },
                    || async { Ok(None) },
                )
                .await;
            })
        };
        started.await.expect("the close flight reaches its transport");
        assert!(
            cell.admit_shutdown(),
            "an in-flight cancellation still prevents the exit from passing through"
        );

        let exit = {
            let cell = Arc::clone(&cell);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                let transport_log = Arc::clone(&log);
                shutdown_within(
                    &cell,
                    Duration::from_secs(1),
                    move |_attempt_id| async move {
                        transport_log
                            .lock()
                            .unwrap_or_else(PoisonError::into_inner)
                            .push("exit-cancel");
                        Ok(())
                    },
                    || async { Ok(None) },
                )
                .await;
                log.lock().unwrap_or_else(PoisonError::into_inner).push("exit");
            })
        };
        tokio::task::yield_now().await;
        assert!(!exit.is_finished(), "the exit waits for the close cancellation");

        release.send(()).expect("the close flight is still parked");
        close.await.unwrap();
        exit.await.unwrap();
        assert_eq!(
            *log.lock().unwrap_or_else(PoisonError::into_inner),
            vec!["close-cancel", "close-cancel-end", "exit"],
            "one cancellation, and the exit only after it finished"
        );
        assert!(!cell.busy(), "the attempt is cleared before the exit runs");
        assert!(!cell.admit_shutdown(), "the cleared state lets the hook's own exit pass");
    }

    /// The hook's decision and the cancellation's transition are one state: the
    /// decision below runs *inside* the transition, the interleaving the split
    /// fields allowed (`active` read before it was raised, the record read after
    /// it was taken) and it must still prevent the shutdown.
    #[test]
    fn a_shutdown_decision_cannot_slip_into_a_cancellation_transition() {
        let cell = Arc::new(SigninAttemptCell::default());
        cell.record("attempt-1234");

        // Hold the one state exactly as the transition does; the other hook's
        // decision now blocks on that lock instead of reading a second field.
        let mut state = cell.state.lock().unwrap_or_else(PoisonError::into_inner);
        let decision = {
            let cell = Arc::clone(&cell);
            std::thread::spawn(move || cell.admit_shutdown())
        };
        // The transition, in one critical section: the attempt leaves the record
        // and joins the flight before any decision can look.
        let taken = state.attempt.take();
        state.attempt = Some(Attempt::Cancelling);
        drop(state);

        assert!(taken.is_some());
        assert!(
            decision.join().unwrap(),
            "a decision inside the transition still prevents the shutdown"
        );
        assert!(cell.admit_shutdown(), "the flight owns the attempt until it finishes");
        cell.finish_cancel();
        assert!(!cell.admit_shutdown(), "only the end of the flight makes the cell idle");
    }

    /// A close or exit that lands while a start is unanswered must still cancel
    /// the attempt the Hub then names — including the different id a busy answer
    /// adopts: the shutdown waits for the start instead of cancelling nothing.
    #[tokio::test]
    async fn a_shutdown_waits_for_a_start_and_cancels_the_attempt_it_adopted() {
        let cell = Arc::new(SigninAttemptCell::default());
        let (started_tx, started) = tokio::sync::oneshot::channel::<()>();
        let (release, parked) = tokio::sync::oneshot::channel::<()>();
        let start = {
            let cell = Arc::clone(&cell);
            tokio::spawn(async move {
                cell.start("attempt-1234", Some("token"), move |_body, _token| async move {
                    let _ = started_tx.send(());
                    let _ = parked.await;
                    // The Hub accepted and named the attempt it keeps active.
                    Ok((
                        409,
                        String::from(
                            r#"{"error":{"code":"SIGNIN_BUSY","details":{"attempt":{"attemptId":"attempt-9999","status":"awaiting_browser"}}}}"#,
                        ),
                    ))
                })
                .await
            })
        };
        started.await.expect("the start reaches its transport");
        assert!(cell.busy(), "an unanswered start is not idle");
        assert!(cell.admit_shutdown(), "the start registers its attempt before the answer");

        let log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let close = {
            let cell = Arc::clone(&cell);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                shutdown_within(
                    &cell,
                    Duration::from_secs(1),
                    move |attempt_ids: Vec<String>| async move {
                        log.lock().unwrap_or_else(PoisonError::into_inner).extend(attempt_ids);
                        Ok(())
                    },
                    || async { Ok(None) },
                )
                .await;
            })
        };
        tokio::task::yield_now().await;
        assert!(
            log.lock().unwrap_or_else(PoisonError::into_inner).is_empty(),
            "the shutdown waits for the answer instead of cancelling nothing"
        );

        release.send(()).expect("the start is still parked");
        let adopted = start.await.unwrap().expect("a busy answer is not an error");
        assert!(!adopted.started);
        assert_eq!(adopted.attempt["attemptId"], "attempt-9999");
        close.await.unwrap();
        assert_eq!(
            *log.lock().unwrap_or_else(PoisonError::into_inner),
            vec!["attempt-9999".to_string()],
            "the adopted attempt is cancelled before the exit"
        );
        assert!(!cell.busy());
    }

    /// A start queued behind another transition re-checks the admission after
    /// acquiring the flight: no POST may follow a close or exit.
    #[tokio::test]
    async fn a_queued_start_never_posts_after_shutdown_admission() {
        let cell = Arc::new(SigninAttemptCell::default());
        cell.record("attempt-0001");
        let (started_tx, started) = tokio::sync::oneshot::channel::<()>();
        let (release, parked) = tokio::sync::oneshot::channel::<()>();
        let blocker = {
            let cell = Arc::clone(&cell);
            tokio::spawn(async move {
                shutdown_within(
                    &cell,
                    Duration::from_secs(1),
                    move |_attempt_id| async move {
                        let _ = started_tx.send(());
                        let _ = parked.await;
                        Ok(())
                    },
                    || async { Ok(None) },
                )
                .await;
            })
        };
        started.await.expect("the cancellation holds the flight");

        // The close is admitted while the cancellation still holds the flight.
        assert!(cell.admit_shutdown(), "the running cancellation holds the flight");

        let posted = Arc::new(Mutex::new(false));
        let start = {
            let cell = Arc::clone(&cell);
            let posted = Arc::clone(&posted);
            tokio::spawn(async move {
                cell.start("attempt-1234", Some("token"), move |_body, _token| {
                    *posted.lock().unwrap_or_else(PoisonError::into_inner) = true;
                    async {
                        Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-1234","status":"starting"}}"#)))
                    }
                })
                .await
            })
        };
        tokio::task::yield_now().await;
        assert!(!*posted.lock().unwrap_or_else(PoisonError::into_inner), "no POST while queued");

        release.send(()).expect("the cancellation is still parked");
        blocker.await.unwrap();
        let refused = start.await.unwrap().expect_err("the queued start is refused");
        assert_eq!(refused.code, "SIGNIN_UNAVAILABLE");
        assert!(
            !*posted.lock().unwrap_or_else(PoisonError::into_inner),
            "no POST after shutdown admission"
        );
    }

    /// A remote 5xx is flattened to `SIGNIN_UNAVAILABLE`, but the Hub may have
    /// created the attempt: the posted request stays owned so a close can
    /// reconcile it through `/signin` before cancelling.
    #[tokio::test]
    async fn a_remote_5xx_start_keeps_its_pending_ownership() {
        for status in [500u16, 503] {
            let cell = SigninAttemptCell::default();
            let refused = cell
                .start("attempt-1234", Some("token"), move |_body, _token| async move {
                    Ok((status, String::from(r#"{"error":{"code":"SIGNIN_UNAVAILABLE"}}"#)))
                })
                .await
                .unwrap_err();
            assert_eq!(refused.code, "SIGNIN_UNAVAILABLE", "the public code is unchanged");
            assert!(cell.busy(), "the posted request is still owned ({status})");
            assert!(cell.admit_shutdown(), "a close must wait for and reconcile it");
            let taken = cell.begin_cancel().expect("the posted request is work to wait for");
            assert_eq!(
                taken.ambiguous,
                Some("attempt-1234".to_string()),
                "the request is reconciled through /signin ({status})"
            );
            cell.finish_cancel();
        }
    }

    /// A shutdown that times out while the posted request is still in transport
    /// clears the pending marker; the late 5xx must still know it was posted and
    /// keep its reconciliation ownership for the next start.
    #[tokio::test]
    async fn a_late_5xx_after_a_timed_out_shutdown_keeps_its_ownership() {
        let cell = Arc::new(SigninAttemptCell::default());
        let (posted_tx, posted) = tokio::sync::oneshot::channel::<()>();
        let (release_tx, release) = tokio::sync::oneshot::channel::<()>();
        let starting = {
            let cell = Arc::clone(&cell);
            tokio::spawn(async move {
                cell.start("attempt-1234", Some("token"), move |_body, _token| async move {
                    let _ = posted_tx.send(());
                    let _ = release.await;
                    Ok((500, String::from(r#"{"error":{"code":"SIGNIN_UNAVAILABLE"}}"#)))
                })
                .await
            })
        };
        posted.await.expect("the request is in transport");
        assert!(cell.admit_shutdown());

        // The deadline expires while the posted request still holds the flight:
        // the decision completes and clears the pending marker.
        shutdown_within(
            &cell,
            Duration::from_millis(50),
            |_attempt_ids| async { Ok(()) },
            || async { Ok(None) },
        )
        .await;
        assert!(!cell.admit_shutdown(), "the timed-out decision is completed");

        release_tx.send(()).expect("the request is parked");
        let refused = starting.await.unwrap().unwrap_err();
        assert_eq!(refused.code, "SIGNIN_UNAVAILABLE", "the public code is unchanged");
        // The posted fact survived the timeout: the late answer stays the
        // reconcile target instead of proving nothing.
        assert!(cell.busy(), "the late 5xx keeps its ownership");
    }

    /// The local admission refusal is decided before a request exists: nothing
    /// is posted, the marker is cleared and a close has nothing to wait for.
    #[tokio::test]
    async fn a_local_shutdown_refusal_clears_the_pending_start() {
        let cell = SigninAttemptCell::default();
        assert!(!cell.admit_shutdown(), "nothing is owned yet");
        let refused = cell
            .start("attempt-1234", Some("token"), |_body, _token| async {
                panic!("a refused admission must not post")
            })
            .await
            .unwrap_err();
        assert_eq!(refused.code, "SIGNIN_UNAVAILABLE");
        assert!(!cell.busy(), "no request was sent");
        assert!(!cell.admit_shutdown(), "nothing to wait for");
    }

    /// A start whose answer never arrived keeps the request as the target, and
    /// the shutdown asks `/signin` before cancelling: the active attempt wins,
    /// the request is the fallback when the Hub cannot be asked, and a Hub with
    /// nothing active cancels nothing. A refusal that created nothing clears it.
    #[tokio::test]
    async fn a_lost_start_answer_is_reconciled_before_the_shutdown_cancels() {
        let reconciled = SigninAttemptCell::default();
        assert_eq!(
            reconciled
                .start("attempt-1234", Some("token"), |_body, _token| async {
                    Err(ShellError::new("HUB_UNREACHABLE", "the answer never arrived"))
                })
                .await
                .unwrap_err()
                .code,
            "HUB_UNREACHABLE"
        );
        assert!(reconciled.admit_shutdown(), "the lost request is still a target");
        let mut cancelled = Vec::new();
        shutdown_within(
            &reconciled,
            Duration::from_secs(1),
            |attempt_ids: Vec<String>| {
                cancelled.extend(attempt_ids);
                async { Ok(()) }
            },
            || async { Ok(Some(serde_json::json!({ "attemptId": "attempt-9999" }))) },
        )
        .await;
        assert_eq!(cancelled, vec!["attempt-9999".to_string()], "the active attempt wins");
        assert!(!reconciled.busy());

        let fallback = SigninAttemptCell::default();
        assert_eq!(
            fallback
                .start("attempt-2345", Some("token"), |_body, _token| async {
                    Err(ShellError::new("HUB_UNREACHABLE", "the answer never arrived"))
                })
                .await
                .unwrap_err()
                .code,
            "HUB_UNREACHABLE"
        );
        assert!(fallback.admit_shutdown());
        let mut cancelled = Vec::new();
        shutdown_within(
            &fallback,
            Duration::from_secs(1),
            |attempt_ids: Vec<String>| {
                cancelled.extend(attempt_ids);
                async { Ok(()) }
            },
            || async { Err(ShellError::new("HUB_UNREACHABLE", "status unavailable")) },
        )
        .await;
        assert_eq!(cancelled, vec!["attempt-2345".to_string()], "the request is the fallback");

        let nothing = SigninAttemptCell::default();
        assert_eq!(
            nothing
                .start("attempt-3456", Some("token"), |_body, _token| async {
                    Err(ShellError::new("SIGNIN_BAD_RESPONSE", "unreadable success"))
                })
                .await
                .unwrap_err()
                .code,
            "SIGNIN_BAD_RESPONSE"
        );
        assert!(nothing.admit_shutdown());
        let mut cancelled = Vec::new();
        shutdown_within(
            &nothing,
            Duration::from_secs(1),
            |attempt_ids: Vec<String>| {
                cancelled.extend(attempt_ids);
                async { Ok(()) }
            },
            || async { Ok(None) },
        )
        .await;
        assert!(cancelled.is_empty(), "nothing active means nothing to cancel");

        let refused = SigninAttemptCell::default();
        assert_eq!(
            refused
                .start("attempt-4567", Some("token"), |_body, _token| async {
                    Ok((400, String::from(r#"{"error":{"code":"BAD_REQUEST"}}"#)))
                })
                .await
                .unwrap_err()
                .code,
            "BAD_REQUEST"
        );
        assert!(!refused.admit_shutdown(), "a request the Hub refused created nothing");
    }

    /// A flight another hook still holds cannot extend the shutdown: the single
    /// deadline bounds the wait for it, and the waiting shutdown sends nothing.
    #[tokio::test]
    async fn a_locked_flight_cannot_extend_the_shutdown_past_its_deadline() {
        let cell = Arc::new(SigninAttemptCell::default());
        cell.record("attempt-0001");
        let (started_tx, started) = tokio::sync::oneshot::channel::<()>();
        let (_release, parked) = tokio::sync::oneshot::channel::<()>();
        let blocker = {
            let cell = Arc::clone(&cell);
            tokio::spawn(async move {
                shutdown_within(
                    &cell,
                    Duration::from_secs(30),
                    move |_attempt_id| async move {
                        let _ = started_tx.send(());
                        let _ = parked.await;
                        Ok(())
                    },
                    || async { Ok(None) },
                )
                .await;
            })
        };
        started.await.expect("the other shutdown holds the flight");

        let mut cancelled = false;
        let started = Instant::now();
        shutdown_within(
            &cell,
            Duration::from_millis(60),
            |_attempt_id| {
                cancelled = true;
                async { Ok(()) }
            },
            || async { Ok(None) },
        )
        .await;
        assert!(started.elapsed() < Duration::from_secs(5), "the deadline bounds the wait");
        assert!(!cancelled, "the waiting shutdown sends nothing");
        drop(blocker);
    }

    /// One deadline covers reconciliation *and* cancellation: the reconciliation
    /// consumes most of the budget, the cancellation is dispatched against the
    /// live snapshot, and that very transport is cut by the original deadline
    /// rather than a fresh one.
    #[tokio::test]
    async fn the_shutdown_deadline_covers_reconciliation_and_cancellation() {
        const DEADLINE: Duration = Duration::from_millis(500);
        let cell = Arc::new(SigninAttemptCell::default());
        assert_eq!(
            cell.start("attempt-1234", Some("token"), |_body, _token| async {
                Err(ShellError::new("HUB_UNREACHABLE", "the answer never arrived"))
            })
            .await
            .unwrap_err()
            .code,
            "HUB_UNREACHABLE"
        );
        assert!(cell.admit_shutdown());

        let (reconciled_tx, reconciled) = tokio::sync::oneshot::channel::<()>();
        let (reconcile_tx, reconcile_gate) = tokio::sync::oneshot::channel::<()>();
        let (cancel_tx, cancel_gate) = tokio::sync::oneshot::channel::<()>();
        let (entered_tx, mut entered) = tokio::sync::oneshot::channel::<Vec<String>>();
        let started = Instant::now();
        let shutdown = {
            let cell = Arc::clone(&cell);
            tokio::spawn(async move {
                shutdown_within(
                    &cell,
                    DEADLINE,
                    move |attempt_ids: Vec<String>| async move {
                        // The transport is entered and then never completes: only
                        // the deadline can end it.
                        let _ = entered_tx.send(attempt_ids);
                        let _ = cancel_gate.await;
                        Ok(())
                    },
                    move || async move {
                        // The snapshot answers late, so the cancellation gets
                        // only the remainder of the shared budget.
                        let _ = reconciled_tx.send(());
                        let _ = reconcile_gate.await;
                        Ok(Some(serde_json::json!({
                            "attemptId": "attempt-9999",
                            "status": "awaiting_browser",
                        })))
                    },
                )
                .await;
            })
        };

        tokio::time::timeout(Duration::from_secs(5), reconciled)
            .await
            .expect("the reconciliation is asked within the deadline")
            .expect("the reconciliation reports itself");
        assert!(
            tokio::time::timeout(Duration::from_millis(100), &mut entered)
                .await
                .is_err(),
            "no cancellation is dispatched while reconciliation still holds the budget"
        );

        // Three fifths into the budget the snapshot answers; the cancel transport
        // is entered and parked, so only the deadline can stop it.
        tokio::time::sleep(DEADLINE * 3 / 5).await;
        let _ = reconcile_tx.send(());
        let targets = tokio::time::timeout(Duration::from_secs(5), entered)
            .await
            .expect("the cancellation is dispatched once the attempt is known")
            .expect("the cancellation reports its targets");
        assert_eq!(targets, vec!["attempt-9999".to_string()]);

        shutdown.await.expect("the shutdown task ends");
        let elapsed = started.elapsed();
        assert!(
            elapsed >= DEADLINE,
            "the shared deadline, not completion, ends the sequence: {elapsed:?}"
        );
        assert!(
            elapsed < DEADLINE + Duration::from_millis(250),
            "the cancellation is cut by the original deadline, not a fresh one: {elapsed:?}"
        );
        assert!(
            cancel_tx.is_closed(),
            "the cancel transport was dropped mid-await by the deadline"
        );
    }

    /// A live attempt A and a refused start B: only B's pending marker goes, so
    /// the close still cancels A.
    #[tokio::test]
    async fn a_refused_start_preserves_the_live_attempt_a_close_cancels() {
        let cell = SigninAttemptCell::default();
        assert!(
            cell.start("attempt-aaaa", Some("token"), |_body, _token| async {
                Ok((
                    202,
                    String::from(
                        r#"{"attempt":{"attemptId":"attempt-aaaa","status":"awaiting_browser"}}"#,
                    ),
                ))
            })
            .await
            .unwrap()
            .started
        );

        assert_eq!(
            cell.start("attempt-bbbb", Some("token"), |_body, _token| async {
                Ok((400, String::from(r#"{"error":{"code":"BAD_REQUEST"}}"#)))
            })
            .await
            .unwrap_err()
            .code,
            "BAD_REQUEST"
        );

        assert!(cell.admit_shutdown(), "A is still live");
        let mut cancelled = Vec::new();
        shutdown_within(
            &cell,
            Duration::from_secs(1),
            |attempt_ids| {
                cancelled.extend(attempt_ids);
                async { Ok(()) }
            },
            || async { Ok(None) },
        )
        .await;
        assert_eq!(
            cancelled,
            vec!["attempt-aaaa".to_string()],
            "the live attempt survives B's refusal"
        );
    }

    /// The admission-to-POST boundary: an admission that lands after the start
    /// is marked posting sees it and waits, so the answered attempt stays owned
    /// and is cancelled; an admission before it stops the request outright.
    #[tokio::test]
    async fn an_admission_at_the_request_boundary_decides_the_attempt() {
        // Admission inside the transport: the request is out, so the hook must
        // prevent and wait for the answer, which then stays owned.
        let cell = Arc::new(SigninAttemptCell::default());
        let admitting = Arc::clone(&cell);
        let started = cell
            .start("attempt-1234", Some("token"), move |_body, _token| {
                assert!(
                    admitting.admit_shutdown(),
                    "admission at the request boundary must observe the posting start"
                );
                async {
                    Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-1234","status":"starting"}}"#)))
                }
            })
            .await
            .unwrap();
        assert!(started.started);
        let mut cancelled = Vec::new();
        shutdown_within(
            &cell,
            Duration::from_secs(1),
            |attempt_ids| {
                cancelled.extend(attempt_ids);
                async { Ok(()) }
            },
            || async { Ok(None) },
        )
        .await;
        assert_eq!(
            cancelled,
            vec!["attempt-1234".to_string()],
            "the attempt the answered start left owned is cancelled"
        );

        // Admission before the boundary: the request never goes out.
        let cell = SigninAttemptCell::default();
        assert!(!cell.admit_shutdown(), "a registered start has not posted yet");
        let mut posted = false;
        let refused = cell
            .start("attempt-2345", Some("token"), |_body, _token| {
                posted = true;
                async {
                    Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-2345","status":"starting"}}"#)))
                }
            })
            .await
            .unwrap_err();
        assert_eq!(refused.code, "SIGNIN_UNAVAILABLE");
        assert!(!posted, "no request may follow the admission");
    }

    /// The hook's own `close`/`exit` must pass after a stalled shutdown: the
    /// deadline completes the decision instead of leaving a target armed, so no
    /// second 5 s cancellation runs — even with a start left posting.
    #[tokio::test]
    async fn the_hooks_own_close_passes_after_a_stalled_shutdown() {
        let cell = SigninAttemptCell::default();
        cell.record("attempt-1234");
        assert!(cell.admit_shutdown(), "the close is admitted");

        let started = Instant::now();
        shutdown_within(
            &cell,
            Duration::from_millis(50),
            |_attempt_ids| async { std::future::pending::<Result<(), ShellError>>().await },
            || async { Ok(None) },
        )
        .await;
        assert!(started.elapsed() < Duration::from_secs(5), "one deadline");
        assert!(
            !cell.admit_shutdown(),
            "the hook's own close is not a second shutdown"
        );

        let cell = SigninAttemptCell::default();
        cell.begin_post("attempt-5678").unwrap();
        assert!(cell.admit_shutdown(), "a posting start is work to wait for");
        shutdown_within(
            &cell,
            Duration::from_millis(50),
            |_attempt_ids| async { std::future::pending::<Result<(), ShellError>>().await },
            || async { std::future::pending::<Result<Option<serde_json::Value>, ShellError>>().await },
        )
        .await;
        assert!(
            !cell.admit_shutdown(),
            "the timed-out decision is completed, with the posting start left to the backstop"
        );
    }

    /// Two overlapping starts: the second waits on the flight instead of
    /// overwriting the first, and a shutdown admitted meanwhile refuses it while
    /// still cancelling A.
    #[tokio::test]
    async fn a_second_start_waits_and_never_destroys_the_first() {
        let cell = Arc::new(SigninAttemptCell::default());
        let (started_tx, started) = tokio::sync::oneshot::channel::<()>();
        let (release, parked) = tokio::sync::oneshot::channel::<()>();
        let first = {
            let cell = Arc::clone(&cell);
            tokio::spawn(async move {
                cell.start("attempt-aaaa", Some("token"), move |_body, _token| async move {
                    let _ = started_tx.send(());
                    let _ = parked.await;
                    Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-aaaa","status":"starting"}}"#)))
                })
                .await
            })
        };
        started.await.expect("A's request is out");

        // B waits for the flight: it cannot post or replace A's marker.
        let b_posted = Arc::new(Mutex::new(false));
        let second = {
            let cell = Arc::clone(&cell);
            let b_posted = Arc::clone(&b_posted);
            tokio::spawn(async move {
                cell.start("attempt-bbbb", Some("token"), move |_body, _token| {
                    *b_posted.lock().unwrap_or_else(PoisonError::into_inner) = true;
                    async {
                        Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-bbbb","status":"starting"}}"#)))
                    }
                })
                .await
            })
        };
        tokio::task::yield_now().await;
        assert!(
            !*b_posted.lock().unwrap_or_else(PoisonError::into_inner),
            "B waits instead of posting over A"
        );
        assert!(!second.is_finished(), "B is queued on the flight");

        // A shutdown admitted while B waits still owns A, and B never posts.
        assert!(cell.admit_shutdown(), "A owns the slot while B waits");
        let log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let close = {
            let cell = Arc::clone(&cell);
            let log = Arc::clone(&log);
            tokio::spawn(async move {
                shutdown_within(
                    &cell,
                    Duration::from_secs(1),
                    move |attempt_ids| {
                        log.lock().unwrap_or_else(PoisonError::into_inner).extend(attempt_ids);
                        async { Ok(()) }
                    },
                    || async { Ok(None) },
                )
                .await;
            })
        };

        release.send(()).expect("A is still parked");
        assert!(first.await.unwrap().unwrap().started);
        let refused = second.await.unwrap().expect_err("B never posts after admission");
        assert_eq!(refused.code, "SIGNIN_UNAVAILABLE");
        assert!(
            !*b_posted.lock().unwrap_or_else(PoisonError::into_inner),
            "B never reached the Hub"
        );
        close.await.unwrap();
        assert_eq!(
            *log.lock().unwrap_or_else(PoisonError::into_inner),
            vec!["attempt-aaaa".to_string()],
            "A is the attempt the close cancels"
        );
    }

    /// A retry after a lost answer asks the Hub first: with nothing active the
    /// new start proceeds, instead of being refused forever.
    #[tokio::test]
    async fn a_retry_proceeds_when_the_hub_reports_no_active_attempt() {
        let cell = SigninAttemptCell::default();
        let lost = cell
            .start("attempt-aaaa", Some("token"), |_body, _token| async {
                Err(ShellError::new("HUB_UNREACHABLE", "the answer never arrived"))
            })
            .await
            .unwrap_err();
        assert_eq!(lost.code, "HUB_UNREACHABLE");
        assert!(cell.busy(), "the lost request is still owned");

        let mut asked = 0;
        let retried = cell
            .start_with(
                "attempt-bbbb",
                Some("token"),
                |_body, _token| async {
                    Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-bbbb","status":"starting"}}"#)))
                },
                || {
                    asked += 1;
                    async { Ok(None) }
                },
            )
            .await
            .unwrap();
        assert_eq!(asked, 1, "the lost request is reconciled before the retry");
        assert!(retried.started, "nothing active at the Hub lets the retry run");
        assert_eq!(retried.attempt["attemptId"], "attempt-bbbb");
    }

    /// A retry after a lost answer adopts the attempt the Hub still owns, and
    /// sends no second request.
    #[tokio::test]
    async fn a_retry_adopts_the_attempt_the_hub_still_owns() {
        let cell = SigninAttemptCell::default();
        let _ = cell
            .start("attempt-aaaa", Some("token"), |_body, _token| async {
                Err(ShellError::new("HUB_UNREACHABLE", "the answer never arrived"))
            })
            .await;
        let mut posted = false;
        let adopted = cell
            .start_with(
                "attempt-bbbb",
                Some("token"),
                |_body, _token| {
                    posted = true;
                    async {
                        Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-bbbb","status":"starting"}}"#)))
                    }
                },
                || async {
                    Ok(Some(serde_json::json!({
                        "attemptId": "attempt-9999",
                        "status": "awaiting_browser"
                    })))
                },
            )
            .await
            .unwrap();
        assert!(!posted, "no second request while the first attempt is active");
        assert!(!adopted.started);
        assert_eq!(adopted.attempt["attemptId"], "attempt-9999");
        let taken = cell.begin_cancel().expect("the adopted attempt is owned");
        assert_eq!(taken.confirmed, Some("attempt-9999".to_string()));
        assert!(taken.ambiguous.is_none());
        cell.finish_cancel();
    }

    /// An unanswerable Hub keeps the lost request owned for the next try, and a
    /// later retry with the Hub reachable proceeds.
    #[tokio::test]
    async fn an_unanswerable_hub_keeps_the_lost_request_for_a_later_retry() {
        let cell = SigninAttemptCell::default();
        let _ = cell
            .start("attempt-aaaa", Some("token"), |_body, _token| async {
                Err(ShellError::new("HUB_UNREACHABLE", "the answer never arrived"))
            })
            .await;
        let mut posted = false;
        let refused = cell
            .start_with(
                "attempt-bbbb",
                Some("token"),
                |_body, _token| {
                    posted = true;
                    async {
                        Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-bbbb","status":"starting"}}"#)))
                    }
                },
                || async { Err(ShellError::new("HUB_UNREACHABLE", "status unavailable")) },
            )
            .await
            .unwrap_err();
        assert_eq!(refused.code, "HUB_UNREACHABLE");
        assert!(!posted, "no request while the ownership is unresolved");
        assert!(cell.busy(), "ownership is kept for the next try");

        let retried = cell
            .start_with(
                "attempt-cccc",
                Some("token"),
                |_body, _token| async {
                    Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-cccc","status":"starting"}}"#)))
                },
                || async { Ok(None) },
            )
            .await
            .unwrap();
        assert!(retried.started, "a later retry proceeds once the Hub answers");
        assert_eq!(retried.attempt["attemptId"], "attempt-cccc");
    }

    /// The Hub keeps terminal attempts in its snapshot. A retry that finds only
    /// a terminal one treats it as no active attempt and sends its own request.
    #[tokio::test]
    async fn a_retry_after_a_lost_answer_posts_past_a_terminal_attempt() {
        for terminal in ["succeeded", "failed", "expired", "cancelled"] {
            let cell = SigninAttemptCell::default();
            let _ = cell
                .start("attempt-aaaa", Some("token"), |_body, _token| async {
                    Err(ShellError::new("HUB_UNREACHABLE", "the answer never arrived"))
                })
                .await;
            let snapshot = serde_json::json!({
                "available": true,
                "attempt": { "attemptId": "attempt-9999", "status": terminal }
            });

            let mut posted = false;
            let retried = cell
                .start_with(
                    "attempt-bbbb",
                    Some("token"),
                    |_body, _token| {
                        posted = true;
                        async {
                            Ok((
                                202,
                                String::from(
                                    r#"{"attempt":{"attemptId":"attempt-bbbb","status":"starting"}}"#,
                                ),
                            ))
                        }
                    },
                    move || {
                        let attempt = snapshot.get("attempt").cloned();
                        async move { Ok(live_attempt(attempt.as_ref())) }
                    },
                )
                .await
                .unwrap();
            assert!(posted, "{terminal}: a terminal attempt does not block the retry");
            assert!(retried.started, "{terminal}");
            assert_eq!(retried.attempt["attemptId"], "attempt-bbbb");
        }
    }

    /// Only a live attempt is reconciliation's answer; a terminal one is not.
    #[test]
    fn only_a_live_attempt_counts_as_active() {
        for live in ["starting", "awaiting_browser", "cancelling"] {
            let attempt = serde_json::json!({ "attemptId": "attempt-1234", "status": live });
            assert_eq!(
                live_attempt(Some(&attempt)),
                Some(attempt),
                "{live} is active"
            );
        }
        for terminal in ["succeeded", "failed", "expired", "cancelled"] {
            let attempt = serde_json::json!({ "attemptId": "attempt-1234", "status": terminal });
            assert_eq!(live_attempt(Some(&attempt)), None, "{terminal} is not active");
        }
        assert_eq!(live_attempt(None), None);
    }

    /// A shutdown admitted while a retry is reconciling still sees the ownership:
    /// it waits for the flight, and the retry posts nothing afterwards.
    #[tokio::test]
    async fn an_admission_during_reconciliation_keeps_the_ownership_visible() {
        let cell = Arc::new(SigninAttemptCell::default());
        let _ = cell
            .start("attempt-aaaa", Some("token"), |_body, _token| async {
                Err(ShellError::new("HUB_UNREACHABLE", "the answer never arrived"))
            })
            .await;
        let (asked_tx, asked) = tokio::sync::oneshot::channel::<()>();
        let (release, parked) = tokio::sync::oneshot::channel::<()>();
        let retrying = Arc::clone(&cell);
        let retry = tokio::spawn(async move {
            retrying
                .start_with(
                    "attempt-bbbb",
                    Some("token"),
                    |_body, _token| async {
                        Ok((202, String::from(r#"{"attempt":{"attemptId":"attempt-bbbb","status":"starting"}}"#)))
                    },
                    move || async move {
                        let _ = asked_tx.send(());
                        let _ = parked.await;
                        Ok(None)
                    },
                )
                .await
        });
        asked.await.expect("the retry is reconciling");
        assert!(
            cell.admit_shutdown(),
            "the reconcile marker still owns the request"
        );

        release.send(()).expect("the reconciliation is still parked");
        let refused = retry.await.unwrap().expect_err("no request after admission");
        assert_eq!(refused.code, "SIGNIN_UNAVAILABLE");
        assert!(!cell.busy(), "nothing is active and nothing was posted");
    }

    /// A terminal success in the page's restore read ends the record: a later
    /// close has nothing to cancel.
    #[test]
    fn a_terminal_success_ends_the_recorded_attempt() {
        let cell = SigninAttemptCell::default();
        cell.record("attempt-1234");
        let observed_at = cell.observation();
        cell.observe_status(
            &serde_json::json!({
                "available": true,
                "attempt": { "attemptId": "attempt-1234", "status": "succeeded" },
            }),
            observed_at,
        );
        assert!(
            !cell.admit_shutdown(),
            "a completed sign-in does not hold the close open"
        );
    }

    /// A terminal delivered only by the stream ends the record, so a close after
    /// it neither waits nor cancels; live and foreign frames change nothing.
    #[test]
    fn a_streamed_terminal_ends_the_recorded_attempt() {
        let ended = SigninAttemptCell::default();
        ended.record("attempt-1234");
        ended.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-1234",
            "status": "succeeded",
        }));
        assert!(!ended.admit_shutdown(), "a purely streamed terminal is not work");

        let live = SigninAttemptCell::default();
        live.record("attempt-1234");
        live.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-1234",
            "status": "awaiting_browser",
        }));
        assert!(live.admit_shutdown(), "a live frame keeps its ownership");

        let foreign = SigninAttemptCell::default();
        foreign.record("attempt-1234");
        foreign.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "other-attempt",
            "status": "succeeded",
        }));
        assert!(foreign.admit_shutdown(), "another attempt's terminal is not ours");
    }

    /// A status read captured before a newer start must not clear that start.
    #[test]
    fn an_older_status_read_cannot_clear_a_newer_start() {
        let cell = SigninAttemptCell::default();
        let observed_at = cell.observation();
        // A new start lands while the page's read is in flight.
        cell.record("attempt-new");
        cell.observe_status(
            &serde_json::json!({ "available": true, "attempt": null }),
            observed_at,
        );
        assert!(
            cell.admit_shutdown(),
            "the stale answer does not clear the newer start"
        );
    }

    /// A streamed terminal that names the attempt before its start reply (or a
    /// busy adoption) makes that record non-live from the start.
    #[test]
    fn a_streamed_terminal_before_the_reply_keeps_the_attempt_terminal() {
        let delayed = SigninAttemptCell::default();
        delayed.open_window();
        delayed.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-late",
            "status": "cancelled",
        }));
        delayed.record_attempt("attempt-late", Some("starting"));
        assert!(!delayed.admit_shutdown(), "the delayed reply is not work");

        let adopted = SigninAttemptCell::default();
        adopted.open_window();
        adopted.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-busy",
            "status": "succeeded",
        }));
        adopted.record_attempt("attempt-busy", Some("awaiting_browser"));
        assert!(!adopted.admit_shutdown(), "the adopted attempt is not work");
    }

    /// A shutdown admitted before the start closes the window its refused post
    /// opened, so no evidence survives that start.
    #[tokio::test]
    async fn an_admission_before_the_start_leaves_no_window_behind() {
        let cell = SigninAttemptCell::default();
        assert!(!cell.admit_shutdown(), "nothing is owned yet");
        let refused = cell
            .start("attempt-1234", Some("token"), |_body, _token| async {
                panic!("a refused admission must not post")
            })
            .await
            .unwrap_err();
        assert_eq!(refused.code, "SIGNIN_UNAVAILABLE");
        cell.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-x",
            "status": "succeeded",
        }));
        cell.record_attempt("attempt-x", Some("starting"));
        assert!(cell.admit_shutdown(), "no window was left open");
    }

    /// A shutdown admitted between opening the window and posting closes it: the
    /// abandoned start leaves no evidence for a later reply.
    #[test]
    fn a_shutdown_between_open_and_post_closes_the_window() {
        let cell = SigninAttemptCell::default();
        cell.open_window();
        cell.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-late",
            "status": "succeeded",
        }));
        assert!(!cell.admit_shutdown(), "no work is owned yet");
        assert_eq!(cell.begin_post("attempt-1234").unwrap_err().code, "SIGNIN_UNAVAILABLE");
        // The refused post ended the window, so the evidence is gone.
        cell.record_attempt("attempt-late", Some("starting"));
        assert!(
            cell.admit_shutdown(),
            "the abandoned window left no evidence"
        );
    }

    /// Outside an unresolved start window a terminal is only good for clearing
    /// an existing record; it is not kept as evidence for a later reply.
    #[test]
    fn terminals_outside_the_window_are_not_retained() {
        let cell = SigninAttemptCell::default();
        cell.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-x",
            "status": "succeeded",
        }));
        cell.record_attempt("attempt-x", Some("starting"));
        assert!(
            cell.admit_shutdown(),
            "no window is open, so nothing is unsettled"
        );
    }

    /// Inside the window, the evidence survives unrelated terminals.
    #[test]
    fn terminals_inside_the_window_are_retained() {
        let cell = SigninAttemptCell::default();
        cell.open_window();
        cell.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-busy",
            "status": "succeeded",
        }));
        cell.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-late",
            "status": "cancelled",
        }));
        cell.record_attempt("attempt-busy", Some("awaiting_browser"));
        assert!(
            !cell.admit_shutdown(),
            "the window's evidence settles the adoption"
        );
    }

    /// A matching recorded terminal clears the record even outside a window.
    #[test]
    fn a_matching_terminal_clears_the_record_outside_the_window() {
        let cell = SigninAttemptCell::default();
        cell.record("attempt-a");
        cell.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-a",
            "status": "succeeded",
        }));
        assert!(!cell.admit_shutdown());
    }

    /// Unrelated terminals during the window never evict the busy attempt's
    /// evidence, and a settled window's evidence does not reach the next start.
    #[test]
    fn unrelated_terminals_cannot_evict_the_busy_attempts_evidence() {
        let cell = SigninAttemptCell::default();
        cell.open_window();
        cell.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-busy",
            "status": "succeeded",
        }));
        for index in 0..8u32 {
            cell.observe_event(&serde_json::json!({
                "type": "signin.attempt",
                "attemptId": format!("attempt-{index}"),
                "status": "failed",
            }));
        }
        cell.record_attempt("attempt-busy", Some("awaiting_browser"));
        assert!(
            !cell.admit_shutdown(),
            "the busy attempt's terminal survived unrelated frames"
        );

        let reused = SigninAttemptCell::default();
        reused.observe_event(&serde_json::json!({
            "type": "signin.attempt",
            "attemptId": "attempt-a",
            "status": "cancelled",
        }));
        reused.record_attempt("attempt-a", Some("starting"));
        reused.record_attempt("attempt-b", Some("starting"));
        assert!(
            reused.admit_shutdown(),
            "a settled window's evidence does not reach the next start"
        );
    }

    /// Only an authoritative cancel answer settles the record: a terminal phase
    /// or the Hub's own 409. A 401/404/unreadable 2xx keeps it owned.
    #[test]
    fn a_cancel_settles_only_an_authoritative_answer() {
        let not_active = || ShellError::new("SIGNIN_NOT_ACTIVE", "no active attempt");
        assert!(cancel_settles(409, &Err(not_active())));
        assert!(!cancel_settles(401, &Err(not_active())));
        assert!(!cancel_settles(404, &Err(not_active())));
        assert!(!cancel_settles(202, &Err(not_active())));
        assert!(cancel_settles(
            202,
            &Ok(serde_json::json!({ "attemptId": "attempt-a", "status": "cancelled" }))
        ));
        assert!(!cancel_settles(
            202,
            &Ok(serde_json::json!({ "attemptId": "attempt-a", "status": "cancelling" }))
        ));

        let kept = SigninAttemptCell::default();
        kept.record("attempt-a");
        kept.observe_cancel(
            "attempt-a",
            Some(&serde_json::json!({ "attemptId": "attempt-a", "status": "cancelling" })),
        );
        assert!(kept.admit_shutdown(), "an in-flight cancel keeps ownership");
    }

    /// A page cancel the Hub already settled clears the record; one still
    /// cancelling keeps it owned for the shutdown.
    #[test]
    fn a_page_cancel_settles_or_keeps_the_recorded_attempt() {
        let settled = SigninAttemptCell::default();
        settled.record("attempt-1234");
        settled.observe_cancel(
            "attempt-1234",
            Some(&serde_json::json!({ "attemptId": "attempt-1234", "status": "cancelled" })),
        );
        assert!(!settled.admit_shutdown(), "a settled page cancel is not work");

        let cancelling = SigninAttemptCell::default();
        cancelling.record("attempt-1234");
        cancelling.observe_cancel(
            "attempt-1234",
            Some(&serde_json::json!({ "attemptId": "attempt-1234", "status": "cancelling" })),
        );
        assert!(
            cancelling.admit_shutdown(),
            "an in-flight page cancel stays owned"
        );
    }

    /// A subscription whose socket never attaches is retired and refused: the
    /// page must not take a restore snapshot for a stream that is not there.
    #[tokio::test]
    async fn a_subscription_that_never_becomes_ready_is_retired_and_refused() {
        use crate::subscriptions::SubscriptionRegistry;

        let registry = SubscriptionRegistry::default();
        let generation = registry.begin("main", registry.epoch("main")).unwrap();
        // The task keeps the sender alive but never reports a socket.
        let (_ready, waiting) = tokio::sync::oneshot::channel::<()>();
        let refused = await_subscription_ready(
            &registry,
            "main",
            generation,
            Duration::from_millis(50),
            waiting,
        )
        .await;
        assert_eq!(refused.unwrap_err().code, "HUB_UNREACHABLE");
        assert!(registry.get("main").is_none(), "the pending generation is retired");
    }

    /// A handshake that ended without a socket (failed connect, refused attach,
    /// teardown) is refused and retired the same way.
    #[tokio::test]
    async fn a_subscription_that_dies_before_ready_is_retired_and_refused() {
        use crate::subscriptions::SubscriptionRegistry;

        let registry = SubscriptionRegistry::default();
        let generation = registry.begin("main", registry.epoch("main")).unwrap();
        let (ready, waiting) = tokio::sync::oneshot::channel::<()>();
        drop(ready);
        let refused = await_subscription_ready(
            &registry,
            "main",
            generation,
            Duration::from_millis(50),
            waiting,
        )
        .await;
        assert_eq!(refused.unwrap_err().code, "HUB_UNREACHABLE");
        assert!(registry.get("main").is_none());
    }

    /// A ready socket keeps its generation.
    #[tokio::test]
    async fn a_ready_subscription_keeps_its_generation() {
        use crate::subscriptions::{Phase, SubscriptionRegistry};

        let registry = SubscriptionRegistry::default();
        let generation = registry.begin("main", registry.epoch("main")).unwrap();
        assert!(registry.install("main", generation));
        let (ready, waiting) = tokio::sync::oneshot::channel::<()>();
        ready.send(()).unwrap();
        await_subscription_ready(
            &registry,
            "main",
            generation,
            Duration::from_millis(50),
            waiting,
        )
        .await
        .unwrap();
        assert_eq!(
            registry.get("main").map(|active| active.phase),
            Some(Phase::Live)
        );
    }
}
