use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

use crate::error::ShellError;
use crate::hub;
use crate::signin;
use crate::signin::await_subscription_ready;
use crate::signin::required_token;
pub use crate::hub::HubEventFrame;
use crate::subscriptions::SubscriptionRegistry;

/// The token lives here after `read_hub_token`; managed by `run()`. `ping_hub`
/// and `probe_env` read it from this cell, never from disk, so one refresh is
/// `read_hub_token` → `ping_hub` → `probe_env` and cannot mix two tokens.
#[derive(Default)]
pub struct TokenCell(Mutex<Option<String>>);

#[derive(Debug, Serialize)]
pub struct TokenState {
    pub configured: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PingOk {
    pub origin: String,
    pub latency_ms: u64,
}

/// The cached bearer, or `None` when no refresh has configured one.
pub fn current_token(cell: &TokenCell) -> Option<String> {
    // A poisoned mutex still holds the last good token; recover it rather than
    // dropping the header on every later call.
    cell.0.lock().unwrap_or_else(PoisonError::into_inner).clone()
}

fn store_token(cell: &TokenCell, value: String) {
    *cell.0.lock().unwrap_or_else(PoisonError::into_inner) = Some(value);
}

fn clear_token(cell: &TokenCell) {
    *cell.0.lock().unwrap_or_else(PoisonError::into_inner) = None;
}

fn read_token_at(path: Option<PathBuf>, cell: &TokenCell) -> Result<TokenState, ShellError> {
    // A refresh whose token vanished or cannot be read must also retire the
    // bearer still in the cell, or the next GET would send a revoked token.
    let Some(path) = path else {
        clear_token(cell);
        return Ok(TokenState { configured: false });
    };
    match std::fs::read_to_string(&path) {
        Ok(value) => {
            let trimmed = value.trim().to_string();
            if trimmed.is_empty() {
                // An empty or whitespace-only file is an unconfigured shell,
                // never `Authorization: Bearer ` with an empty value.
                clear_token(cell);
                Ok(TokenState { configured: false })
            } else {
                store_token(cell, trimmed);
                Ok(TokenState { configured: true })
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            clear_token(cell);
            Ok(TokenState { configured: false })
        }
        Err(error) => {
            clear_token(cell);
            Err(ShellError::new(
                "TOKEN_UNREADABLE",
                format!("cannot read {}: {error}", path.display()),
            ))
        }
    }
}

/// Ok carries only `{ configured }`; the token value never crosses the IPC boundary.
#[tauri::command]
pub async fn read_hub_token(cell: State<'_, TokenCell>) -> Result<TokenState, ShellError> {
    read_token_at(hub::token_path(), cell.inner())
}

fn ping_result(status: u16, body: &str, latency_ms: u64) -> Result<PingOk, ShellError> {
    if status / 100 != 2 {
        return Err(ShellError::new(
            "HUB_UNREACHABLE",
            format!("GET /health answered HTTP {status}"),
        ));
    }
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    let healthy = parsed
        .as_ref()
        .and_then(|value| value.get("ok"))
        .and_then(serde_json::Value::as_bool)
        == Some(true);
    if !healthy {
        return Err(ShellError::new(
            "HUB_UNREACHABLE",
            "GET /health returned a body of another shape",
        ));
    }
    Ok(PingOk {
        origin: hub::ORIGIN.to_string(),
        latency_ms,
    })
}

#[tauri::command]
pub async fn ping_hub(cell: State<'_, TokenCell>) -> Result<PingOk, ShellError> {
    let token = current_token(&cell);
    let start = Instant::now();
    let (status, body) = hub::get_health(token.as_deref()).await?;
    let latency_ms = start.elapsed().as_millis() as u64;
    ping_result(status, &body, latency_ms)
}

/// The fields the renderer reads from a probe row: a non-empty `id`, a status
/// the table has a label for (`status.ts` `STATUS_LABELS`), and `version` /
/// `required` that are a string or null — the cells render `-` for null or
/// absent, so anything else would reach the DOM unrendered or throwing.
fn probe_row_renderable(probe: &serde_json::Value) -> bool {
    let nullable_string = |field: &str| {
        probe
            .get(field)
            .map_or(true, |value| value.is_null() || value.is_string())
    };
    probe
        .get("id")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|id| !id.is_empty())
        && probe
            .get("status")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|status| matches!(status, "pass" | "fail" | "reported"))
        && nullable_string("version")
        && nullable_string("required")
}

fn probe_result(status: u16, body: &str) -> Result<serde_json::Value, ShellError> {
    let parsed = serde_json::from_str::<serde_json::Value>(body).ok();
    if status / 100 != 2 {
        // The message carries the Hub's `error.code` when the body has one.
        let code = parsed
            .as_ref()
            .and_then(|value| value.get("error"))
            .and_then(|error| error.get("code"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("unknown");
        return Err(ShellError::new(
            "ENV_UNAVAILABLE",
            format!("environment probe unavailable: {code}"),
        ));
    }
    let Some(probes) = parsed
        .as_ref()
        .and_then(|value| value.get("probes"))
        .and_then(serde_json::Value::as_array)
    else {
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /env returned 200 without a probes array",
        ));
    };
    if !probes.iter().all(probe_row_renderable) {
        // A malformed row must not reach the webview: the table would render
        // `undefined` cells or throw mid-render with no failure message. A 200
        // with unreadable entries is a bad response; `ENV_UNAVAILABLE` stays
        // reserved for non-2xx Hub answers.
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /env returned 200 with a malformed probe entry",
        ));
    }
    Ok(parsed.expect("parsed above"))
}

#[tauri::command]
pub async fn probe_env(cell: State<'_, TokenCell>) -> Result<serde_json::Value, ShellError> {
    let token = current_token(&cell);
    let (status, body) = hub::get_env(token.as_deref()).await?;
    probe_result(status, &body)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TimelineKind {
    Event,
    Reply,
    Outcome,
    Human,
}

/// The one outcome the carrier failure result may carry; the Hub never emits another.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CarrierOutcomeKind {
    Aborted,
}

/// The one reason the carrier failure result may carry.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CarrierOutcomeReason {
    CarrierUnavailable,
}

/// The closed carrier failure result; the Hub supplies these fields, never free-form text. Every
/// literal is part of the closed shape: the whole point of the outcome is to testify that no action
/// was taken and no model request was sent, so a response claiming otherwise is malformed.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CarrierOutcome {
    pub outcome: CarrierOutcomeKind,
    pub reason: CarrierOutcomeReason,
    /// Always `false`: the outcome exists to report that nothing ran.
    #[serde(deserialize_with = "deserialize_false")]
    pub action_taken: bool,
    #[serde(deserialize_with = "deserialize_false")]
    pub provider_requested: bool,
    pub alarm: Option<CarrierAlarm>,
    pub message: String,
}

/// Accepts only the JSON literal `false`, so `actionTaken: true` cannot deserialise.
fn deserialize_false<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    match bool::deserialize(deserializer)? {
        false => Ok(false),
        true => Err(serde::de::Error::custom("the carrier outcome never takes an action")),
    }
}

/// The operator alarm read projection inside a carrier outcome.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CarrierAlarm {
    pub alarm_id: String,
    pub factory_id: String,
    #[serde(rename = "type")]
    pub alarm_type: String,
    pub code: String,
    pub reason_code: String,
    pub message: String,
    pub state: String,
    pub occurrence_id: String,
    pub intent_id: Option<String>,
    pub created_at: String,
    pub acknowledged_at: Option<String>,
    pub acknowledged_by: Option<String>,
}

/// One record exactly as the presentation contract names it, plus the closed carrier result on the
/// one outcome row that carries it. The webview renders the summary; the result stays structured.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TimelineRecord {
    pub sequence: u64,
    pub occurred_at: String,
    pub kind: TimelineKind,
    pub summary: String,
    #[serde(
        default,
        rename = "carrierOutcome",
        skip_serializing_if = "Option::is_none"
    )]
    pub carrier_outcome: Option<CarrierOutcome>,
}

/// The webview's whole timeline payload. `TimelineRecord` keeps its own field names,
/// so this rename reaches `factory_name` only.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TimelineSnapshot {
    pub factory_name: String,
    pub records: Vec<TimelineRecord>,
}

/// The Hub's offset shape, checked before `chrono` sees the value: chrono also
/// accepts a lowercase `t`/`z` and leap seconds, which the webview's
/// `Date.parse` contract does not.
fn occurred_at_has_offset_shape(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 20 {
        return false;
    }
    let fixed_digits = [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18]
        .iter()
        .all(|&index| bytes[index].is_ascii_digit());
    if !fixed_digits
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return false;
    }
    // RFC 3339 allows `:60` for a leap second and chrono accepts it, but the
    // webview's `Date.parse` does not; the Hub never projects one either.
    let seconds = (bytes[17] - b'0') * 10 + (bytes[18] - b'0');
    if seconds > 59 {
        return false;
    }
    let mut rest = &bytes[19..];
    if rest[0] == b'.' {
        let fraction = rest[1..]
            .iter()
            .take_while(|byte| byte.is_ascii_digit())
            .count();
        if fraction == 0 {
            return false;
        }
        rest = &rest[1 + fraction..];
    }
    match rest {
        [b'Z'] => true,
        [sign, hour, minute, b':', offset_hour, offset_minute] => {
            (*sign == b'+' || *sign == b'-')
                && [*hour, *minute, *offset_hour, *offset_minute]
                    .iter()
                    .all(u8::is_ascii_digit)
        }
        _ => false,
    }
}

fn timeline_result(status: u16, body: &str) -> Result<TimelineSnapshot, ShellError> {
    if status / 100 != 2 {
        // The refusal is fixed: the body's `error.code` is untrusted text and
        // never crosses IPC, not even inside a message; the message names only
        // the code this shell owns.
        return Err(ShellError::new(
            "TIMELINE_UNAVAILABLE",
            "foreman timeline unavailable: TIMELINE_UNAVAILABLE",
        ));
    }
    let Ok(snapshot) = serde_json::from_str::<TimelineSnapshot>(body) else {
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /foreman/timeline returned 200 with a malformed timeline snapshot",
        ));
    };
    // The list renders in the archive's write order, so a sequence that repeats
    // or reverses would reorder it silently.
    if snapshot.factory_name.is_empty()
        || !snapshot
            .records
            .windows(2)
            .all(|pair| pair[0].sequence < pair[1].sequence)
    {
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /foreman/timeline returned 200 with an empty factory name or an out-of-order sequence",
        ));
    }
    // A shape-valid string that names no real instant would make the webview's
    // `Date.parse` throw after it replaced its last-good records.
    if snapshot.records.iter().any(|record| {
        !occurred_at_has_offset_shape(&record.occurred_at)
            || chrono::DateTime::parse_from_rfc3339(&record.occurred_at).is_err()
    }) {
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /foreman/timeline returned 200 with a timestamp that is not a real instant",
        ));
    }
    Ok(snapshot)
}

/// Ok carries the snapshot alone; the bearer stays in `hub::send`.
#[tauri::command]
pub async fn read_foreman_timeline(
    cell: State<'_, TokenCell>,
) -> Result<TimelineSnapshot, ShellError> {
    let token = current_token(&cell);
    let (status, body) = hub::get_foreman_timeline(token.as_deref()).await?;
    timeline_result(status, &body)
}

/// The Hub's answer to an admission, minus the caller's own `turnId`: nothing
/// the webview did not already hold crosses back.
#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum MessageOutcome {
    Admitted { human_sequence: u64 },
    Duplicate { human_sequence: u64 },
    Busy,
    Refused { reason: RefusalReason },
}

/// `TurnRefusal` in `foreman-resident.ts`: the closed pre-admission list.
#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum RefusalReason {
    Unmeasurable,
    OverBound,
    /// Retained for older Hubs: no current Hub emits `sdk-unavailable`; carrier gaps are
    /// `carrier-unavailable`.
    SdkUnavailable,
    CarrierUnavailable,
    Latched,
    HubStopping,
}

/// `ConversationRole` in `foreman-conversation.ts`, on the wire as `turn-failed`.
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case", deny_unknown_fields)]
pub enum ConversationRole {
    Human,
    Foreman,
    TurnFailed,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversationEntry {
    pub sequence: u64,
    pub occurred_at: String,
    pub role: ConversationRole,
    pub text: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TurnState {
    pub in_flight: bool,
    pub human_sequence: Option<u64>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversationSnapshot {
    pub factory_name: String,
    pub entries: Vec<ConversationEntry>,
    pub turn: TurnState,
}

/// The two 2xx admission bodies. `turnId` is the caller's own and is ignored;
/// any other `status` is not an admission answer.
#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum TurnAnswer {
    Admitted { human_sequence: u64 },
    Duplicate { human_sequence: u64 },
}

/// The 422 `TURN_REFUSED` envelope; only the closed reason is read.
#[derive(Deserialize)]
struct RefusalEnvelope {
    error: RefusalError,
}

#[derive(Deserialize)]
struct RefusalError {
    details: RefusalDetails,
}

#[derive(Deserialize)]
struct RefusalDetails {
    reason: RefusalReason,
}

fn message_outcome(status: u16, body: &str) -> Result<MessageOutcome, ShellError> {
    let unavailable = || {
        ShellError::new(
            "CONVERSATION_UNAVAILABLE",
            "foreman message unavailable: CONVERSATION_UNAVAILABLE",
        )
    };
    // 409 is decided before any claim or row, so its body carries nothing the
    // panel may use: it is never parsed and its text never crosses IPC.
    if status == 409 {
        return Ok(MessageOutcome::Busy);
    }
    // A 422 is the closed pre-admission list; a reason outside it means the
    // answer is another shape, not that the Hub is gone.
    if status == 422 {
        return match serde_json::from_str::<RefusalEnvelope>(body) {
            Ok(refused) => Ok(MessageOutcome::Refused {
                reason: refused.error.details.reason,
            }),
            Err(_) => Err(ShellError::new(
                "HUB_BAD_RESPONSE",
                "POST /foreman/messages returned 422 without a recognised refusal reason",
            )),
        };
    }
    let answer = match serde_json::from_str::<TurnAnswer>(body) {
        Ok(answer) => answer,
        Err(_) => return Err(unavailable()),
    };
    match (status, answer) {
        (202, TurnAnswer::Admitted { human_sequence }) => Ok(MessageOutcome::Admitted {
            human_sequence,
        }),
        (200, TurnAnswer::Duplicate { human_sequence }) => Ok(MessageOutcome::Duplicate {
            human_sequence,
        }),
        // A body that names the other status is not an answer to this request,
        // and every other status is one fixed refusal that interpolates nothing.
        _ => Err(unavailable()),
    }
}

fn conversation_result(status: u16, body: &str) -> Result<ConversationSnapshot, ShellError> {
    if status / 100 != 2 {
        // As for the timeline read: the body's text is untrusted and never
        // crosses IPC, not even inside a message.
        return Err(ShellError::new(
            "CONVERSATION_UNAVAILABLE",
            "foreman conversation unavailable: CONVERSATION_UNAVAILABLE",
        ));
    }
    let Ok(snapshot) = serde_json::from_str::<ConversationSnapshot>(body) else {
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /foreman/conversation returned 200 with a malformed conversation snapshot",
        ));
    };
    // The panel renders in the archive's write order, so a sequence that repeats
    // or reverses would reorder it silently.
    if snapshot.factory_name.is_empty()
        || !snapshot
            .entries
            .windows(2)
            .all(|pair| pair[0].sequence < pair[1].sequence)
    {
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /foreman/conversation returned 200 with an empty factory name or an out-of-order sequence",
        ));
    }
    // A shape-valid string that names no real instant would make the webview's
    // `Date.parse` throw after it replaced its last-good entries.
    if snapshot.entries.iter().any(|entry| {
        !occurred_at_has_offset_shape(&entry.occurred_at)
            || chrono::DateTime::parse_from_rfc3339(&entry.occurred_at).is_err()
    }) {
        return Err(ShellError::new(
            "HUB_BAD_RESPONSE",
            "GET /foreman/conversation returned 200 with a timestamp that is not a real instant",
        ));
    }
    Ok(snapshot)
}

/// Ok carries the judged answer alone; the bearer stays in `hub::send`.
#[tauri::command]
pub async fn send_foreman_message(
    cell: State<'_, TokenCell>,
    turn_id: String,
    text: String,
) -> Result<MessageOutcome, ShellError> {
    let token = current_token(&cell);
    let body = serde_json::json!({ "turnId": turn_id, "text": text });
    let (status, body) = hub::post_foreman_message(&body, token.as_deref()).await?;
    message_outcome(status, &body)
}

/// Ok carries the snapshot alone; the bearer stays in `hub::send`.
#[tauri::command]
pub async fn read_foreman_conversation(
    cell: State<'_, TokenCell>,
) -> Result<ConversationSnapshot, ShellError> {
    let token = current_token(&cell);
    let (status, body) = hub::get_foreman_conversation(token.as_deref()).await?;
    conversation_result(status, &body)
}

/// Thin IPC entry points for the sign-in state machine in `signin.rs`; the
/// public names, signatures and error contract are unchanged.
#[tauri::command]
pub async fn signin_start(
    attempt_id: String,
    cell: State<'_, TokenCell>,
    record: State<'_, Arc<signin::SigninAttemptCell>>,
) -> Result<signin::SigninStartResult, ShellError> {
    signin::start(attempt_id, current_token(&cell), record.inner()).await
}

#[tauri::command]
pub async fn signin_cancel(
    attempt_id: String,
    cell: State<'_, TokenCell>,
    record: State<'_, Arc<signin::SigninAttemptCell>>,
) -> Result<serde_json::Value, ShellError> {
    signin::cancel(attempt_id, current_token(&cell), record.inner()).await
}

#[tauri::command]
pub async fn signin_status(
    cell: State<'_, TokenCell>,
    record: State<'_, Arc<signin::SigninAttemptCell>>,
) -> Result<serde_json::Value, ShellError> {
    signin::status(current_token(&cell), record.inner()).await
}

/// One socket per webview window, owned by the managed registry: a new call
/// replaces the window's prior task, the `Destroyed` listener installed at
/// setup or a generation-scoped `unsubscribe_hub_events` aborts it, and a failed
/// `channel.send` ends it. There is no reconnect (A-22). The returned id is the
/// subscription's generation, the only handle a later teardown may use.
#[tauri::command]
pub async fn subscribe_hub_events(
    window: WebviewWindow,
    epoch: u64,
    kind: String,
    factory_id: Option<String>,
    channel: Channel<HubEventFrame>,
    cell: State<'_, TokenCell>,
    record: State<'_, Arc<signin::SigninAttemptCell>>,
    registry: State<'_, Arc<SubscriptionRegistry>>,
) -> Result<u64, ShellError> {
    let url = match kind.as_str() {
        "summary" => hub::summary_url(),
        "stage" => hub::stage_url(factory_id.as_deref().ok_or_else(|| {
            ShellError::new("BAD_REQUEST", "a stage subscription requires a factory id")
        })?),
        other => {
            return Err(ShellError::new(
                "BAD_REQUEST",
                format!("unknown subscription kind: {other}"),
            ))
        }
    };
    // The bearer is added inside `hub::connect` and nowhere else.
    let token = current_token(&cell);
    let token = required_token(token.as_deref())?.to_string();
    let label = window.label().to_string();
    let registry = Arc::clone(registry.inner());

    // Prologue without an await: a command carrying a stale document epoch is
    // refused before anything is created or replaced, the `Pending` entry
    // exists, the task is spawned behind a start barrier and its handle is
    // attached before the barrier opens.
    let generation = registry.begin(&label, epoch)?;
    let (start, waiting) = tokio::sync::oneshot::channel::<()>();
    let (ready, ready_rx) = tokio::sync::oneshot::channel::<()>();
    let task = {
        let registry = Arc::clone(&registry);
        let record = Arc::clone(record.inner());
        let task_label = label.clone();
        tauri::async_runtime::spawn(async move {
            registry
                .drive(
                    &task_label,
                    generation,
                    waiting,
                    hub::connect(&url, &token),
                    ready,
                    |frame| {
                        // The recorded attempt follows the stream before the page
                        // does: a purely streamed terminal must not hold a close.
                        record.observe_event(&frame.event);
                        // A closed window leaves nothing to send to; the task ends with it.
                        channel.send(frame).map_err(|error| error.to_string())
                    },
                )
                .await;
        })
    };
    // A refused attach (the entry was replaced or destroyed in between) drops
    // `start` with the task, so it ends without ever connecting.
    if registry.attach(&label, generation, task) {
        let _ = start.send(());
    }
    // The generation is handed to the webview only once the socket is attached.
    // A failed, dropped or timed-out handshake retires this generation and fails
    // instead, so the page never treats a streaming gap as a complete handoff
    // and its next refresh retries with a fresh generation.
    await_subscription_ready(&registry, &label, generation, hub::CONNECT_TIMEOUT, ready_rx).await?;
    Ok(generation)
}

/// Generation-scoped teardown from the webview: only the caller's own
/// subscription is removed, so a delayed pagehide from an older page can never
/// retire the page that replaced it. `true` when the generation was current.
#[tauri::command]
pub async fn unsubscribe_hub_events(
    window: WebviewWindow,
    generation: u64,
    registry: State<'_, Arc<SubscriptionRegistry>>,
) -> Result<bool, ShellError> {
    Ok(registry.remove_if(&window.label().to_string(), generation))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Unique marker nothing else in the output contains.
    const SECRET: &str = "hub-token-6b1f0e2-secret";

    // A uniquely allocated temporary directory that removes itself on unwind,
    // so an assertion failure cannot leak state into later runs.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            // mkdtemp semantics: exclusive `create_dir` — a directory a killed
            // earlier run left under the same pid is never adopted; the
            // counter moves to the next free name instead.
            for attempt in 0..1000u32 {
                let dir = std::env::temp_dir().join(format!(
                    "mstar-desktop-{name}-{}-{attempt}",
                    std::process::id()
                ));
                match std::fs::create_dir(&dir) {
                    Ok(()) => return Self(dir),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => panic!("cannot create {}: {error}", dir.display()),
                }
            }
            panic!("no free mstar-desktop-{name} directory for pid {}", std::process::id());
        }

        fn token_path(&self) -> PathBuf {
            self.0.join("hub.token")
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    // A refresh that loses the token — no state dir, deleted file, or a read
    // error — must retire the bearer in the cell, or the next GET would still
    // send the old token. The cell read here observes exactly that behavior;
    // asserting the outgoing header instead would need a live server on the
    // fixed Hub origin.
    #[test]
    fn refresh_clears_a_stale_token_when_the_file_is_missing_or_unreadable() {
        let dir = TempDir::new("token-clear");
        let path = dir.token_path();
        std::fs::write(&path, SECRET).unwrap();
        let cell = TokenCell::default();
        assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);

        // Deleted token file.
        std::fs::remove_file(&path).unwrap();
        assert!(!read_token_at(Some(path.clone()), &cell).unwrap().configured);
        assert_eq!(current_token(&cell), None, "deletion clears the bearer");

        // Unset state directory.
        std::fs::write(&path, SECRET).unwrap();
        assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);
        assert!(!read_token_at(None, &cell).unwrap().configured);
        assert_eq!(current_token(&cell), None, "no state dir clears the bearer");

        // A read error: invalid UTF-8 fails `read_to_string` deterministically,
        // on every platform, for privileged runners too — unlike `chmod 000`,
        // which a root process can still read through. The bearer is seeded
        // again right before the error, so the assertion cannot pass on an
        // already-empty cell.
        std::fs::write(&path, SECRET).unwrap();
        assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);
        std::fs::write(&path, [0xFF, 0xFE]).unwrap();
        let error = read_token_at(Some(path.clone()), &cell).unwrap_err();
        assert_eq!(error.code, "TOKEN_UNREADABLE");
        assert_eq!(current_token(&cell), None, "read error clears the bearer");
    }

    #[test]
    fn token_value_never_reaches_a_serialized_result() {
        let dir = TempDir::new("token-ok");
        let path = dir.token_path();
        let cell = TokenCell::default();

        // Configured: the result is the flag alone; the value never leaves Rust.
        std::fs::write(&path, format!("{SECRET}\n")).unwrap();
        let state = read_token_at(Some(path.clone()), &cell).unwrap();
        assert!(state.configured);
        assert!(!serde_json::to_string(&state).unwrap().contains(SECRET));

        // An empty or whitespace-only file is an unconfigured shell, never an
        // empty bearer.
        std::fs::write(&path, "  \n\t").unwrap();
        let state = read_token_at(Some(path.clone()), &cell).unwrap();
        assert!(!state.configured);
        assert_eq!(current_token(&cell), None, "empty file clears the bearer");
        assert!(!serde_json::to_string(&state).unwrap().contains(SECRET));

        // File absent: still only the flag.
        std::fs::remove_file(&path).unwrap();
        let state = read_token_at(Some(path.clone()), &cell).unwrap();
        assert!(!state.configured);
        assert!(!serde_json::to_string(&state).unwrap().contains(SECRET));
    }

    #[test]
    fn unreadable_token_is_token_unreadable_without_naming_the_value() {
        let dir = TempDir::new("token-denied");
        let path = dir.token_path();
        let cell = TokenCell::default();

        // Seed a previous bearer first: the read error below must retire a
        // cached token, not merely pass on an already-empty cell.
        std::fs::write(&path, SECRET).unwrap();
        assert!(read_token_at(Some(path.clone()), &cell).unwrap().configured);
        assert_eq!(current_token(&cell), Some(SECRET.to_string()));

        // Invalid UTF-8 forces a deterministic read error on every platform.
        std::fs::write(&path, [0xFF, 0xFE]).unwrap();
        let error = read_token_at(Some(path.clone()), &cell).unwrap_err();

        assert_eq!(error.code, "TOKEN_UNREADABLE");
        assert_eq!(current_token(&cell), None, "read error clears the seeded bearer");
        // The message names the path (not secret), never the value.
        assert!(!error.message.contains(SECRET));
    }

    #[test]
    fn ping_judges_status_and_body_shape() {
        let ok = ping_result(200, r#"{"ok":true}"#, 3).unwrap();
        assert_eq!(ok.origin, hub::ORIGIN);
        assert_eq!(ok.latency_ms, 3);
        assert_eq!(
            ping_result(500, r#"{"ok":true}"#, 3).unwrap_err().code,
            "HUB_UNREACHABLE"
        );
        // A redirect is not a healthy answer: the client does not follow one,
        // and the 3xx itself is judged here (QC3-01/QC1-2).
        assert_eq!(
            ping_result(302, r#"{"ok":true}"#, 3).unwrap_err().code,
            "HUB_UNREACHABLE"
        );
        assert_eq!(
            ping_result(200, r#"{"ok":false}"#, 3).unwrap_err().code,
            "HUB_UNREACHABLE"
        );
    }

    #[test]
    fn probe_judges_status_and_probes_array_per_contract() {
        let report = serde_json::json!({ "ok": true, "probes": [] });
        assert!(probe_result(200, &report.to_string()).is_ok());
        assert_eq!(
            probe_result(200, r#"{"hello":1}"#).unwrap_err().code,
            "HUB_BAD_RESPONSE"
        );

        // A populated report passes through intact.
        let report = serde_json::json!({
            "ok": true,
            "probes": [
                { "id": "node", "status": "pass", "version": "24.22.3", "found": true, "required": "24" },
                { "id": "dsh", "status": "reported", "version": null, "found": false, "required": null }
            ]
        });
        assert_eq!(probe_result(200, &report.to_string()).unwrap(), report);

        // A row the renderer cannot read — null element, missing id, unknown
        // status, or a non-string, non-null `version`/`required` (the two
        // remaining table cells) — refuses the whole 200 as `HUB_BAD_RESPONSE`;
        // `ENV_UNAVAILABLE` stays reserved for non-2xx Hub answers below.
        for body in [
            r#"{"probes":[null]}"#,
            r#"{"probes":[{"status":"pass"}]}"#,
            r#"{"probes":[{"id":"node","status":"exploded"}]}"#,
            r#"{"probes":[{"id":"","status":"pass"}]}"#,
            r#"{"probes":[{"id":"node","status":"pass","version":{"semver":"24"}}]}"#,
            r#"{"probes":[{"id":"node","status":"pass","required":24}]}"#,
        ] {
            let error = probe_result(200, body).unwrap_err();
            assert_eq!(error.code, "HUB_BAD_RESPONSE", "{body}");
        }

        let error = probe_result(503, r#"{"error":{"code":"PROBE_BUSY"}}"#).unwrap_err();
        assert_eq!(error.code, "ENV_UNAVAILABLE");
        assert!(error.message.contains("PROBE_BUSY"));
        assert_eq!(probe_result(503, "not json").unwrap_err().code, "ENV_UNAVAILABLE");
    }

    // Plan 20's read must keep a malformed or out-of-order snapshot in Rust
    // instead of handing the webview a list it cannot render in order.
    #[test]
    fn timeline_judges_status_and_snapshot_per_contract() {
        let snapshot = serde_json::json!({
            "factoryName": "acme",
            "records": [
                { "sequence": 7, "occurred_at": "2026-01-02T03:04:05Z", "kind": "event", "summary": "foreman event" },
                { "sequence": 8, "occurred_at": "2026-01-02T03:04:30Z", "kind": "human", "summary": "you wrote: \"hello\"" },
                { "sequence": 9, "occurred_at": "2026-01-02T03:05:00Z", "kind": "outcome", "summary": "sealed" }
            ]
        });
        let parsed = timeline_result(200, &snapshot.to_string()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), snapshot);

        // Every non-2xx answers this one code and message, byte for byte,
        // whatever the body holds; the body is never parsed or echoed.
        let secret = "sk-abcdefghijklmnopqrst";
        for (status, body) in [
            (503, r#"{"error":{"code":"TIMELINE_UNAVAILABLE"}}"#),
            (500, r#"{"error":{"code":"INTERNAL","message":"upstream said sk-abcdefghijklmnopqrst"}}"#),
            (502, "not json"),
        ] {
            let error = timeline_result(status, body).unwrap_err();
            assert_eq!(error.code, "TIMELINE_UNAVAILABLE");
            assert_eq!(
                error.message, "foreman timeline unavailable: TIMELINE_UNAVAILABLE",
                "{body}"
            );
            assert!(!error.message.contains(secret), "{body}");
        }

        for body in [
            // Missing `occurred_at`.
            r#"{"factoryName":"acme","records":[{"sequence":1,"kind":"event","summary":"s"}]}"#,
            // A fifth record field.
            r#"{"factoryName":"acme","records":[{"sequence":1,"occurred_at":"t","kind":"event","summary":"s","extra":1}]}"#,
            // A kind the contract does not name.
            r#"{"factoryName":"acme","records":[{"sequence":1,"occurred_at":"t","kind":"wake","summary":"s"}]}"#,
            // Unparseable body.
            "not json",
            // A top-level field the snapshot does not name.
            r#"{"factoryName":"acme","records":[],"extra":1}"#,
            // Empty factory name.
            r#"{"factoryName":"","records":[]}"#,
            // A sequence that does not strictly increase.
            r#"{"factoryName":"acme","records":[
                {"sequence":2,"occurred_at":"t","kind":"event","summary":"s"},
                {"sequence":2,"occurred_at":"t","kind":"reply","summary":"s"}
            ]}"#,
            // A timestamp outside the Hub's offset shape: no offset, then a
            // lowercase separator chrono would otherwise accept.
            r#"{"factoryName":"acme","records":[{"sequence":1,"occurred_at":"2026-12-05T09:41:00","kind":"event","summary":"s"}]}"#,
            r#"{"factoryName":"acme","records":[{"sequence":1,"occurred_at":"2026-12-05t09:41:00Z","kind":"event","summary":"s"}]}"#,
            // A leap second: chrono accepts `:60`, the webview's `Date.parse` does not.
            r#"{"factoryName":"acme","records":[{"sequence":1,"occurred_at":"2026-12-05T09:41:60Z","kind":"event","summary":"s"}]}"#,
        ] {
            let error = timeline_result(200, body).unwrap_err();
            assert_eq!(error.code, "HUB_BAD_RESPONSE", "{body}");
        }
    }

    // I-000270: the operator projection carries the closed carrier result and the
    // alarm it belongs to, or an explicit null, without becoming free-form text.
    #[test]
    fn timeline_carries_the_closed_carrier_outcome() {
        let record = |alarm: serde_json::Value| {
            serde_json::json!({
                "factoryName": "acme",
                "records": [{
                    "sequence": 1,
                    "occurred_at": "2026-01-02T03:04:05Z",
                    "kind": "outcome",
                    "summary": "The factory action carrier is unavailable.",
                    "carrierOutcome": {
                        "outcome": "aborted",
                        "reason": "carrier-unavailable",
                        "actionTaken": false,
                        "providerRequested": false,
                        "alarm": alarm,
                        "message": "The factory action carrier is unavailable."
                    }
                }]
            })
        };
        let alarm = serde_json::json!({
            "alarmId": "alarm-1",
            "factoryId": "factory-1",
            "type": "ESCALATE_ALARM",
            "code": "CARRIER_UNAVAILABLE",
            "reasonCode": "CARRIER_UNAVAILABLE",
            "message": "The factory action carrier is unavailable.",
            "state": "open",
            "occurrenceId": "wake-1:1",
            "intentId": null,
            "createdAt": "2026-01-02T03:04:05Z",
            "acknowledgedAt": null,
            "acknowledgedBy": null
        });
        for snapshot in [record(alarm), record(serde_json::Value::Null)] {
            let parsed = timeline_result(200, &snapshot.to_string()).unwrap();
            assert_eq!(serde_json::to_value(&parsed).unwrap(), snapshot);
        }

        // A carrier outcome outside the closed shape is refused, not forwarded.
        let malformed = r#"{"factoryName":"acme","records":[{"sequence":1,"occurred_at":"2026-01-02T03:04:05Z","kind":"outcome","summary":"s","carrierOutcome":{"outcome":"aborted","reason":"carrier-unavailable","actionTaken":false,"providerRequested":false,"alarm":null,"message":"s","extra":1}}]}"#;
        assert_eq!(
            timeline_result(200, malformed).unwrap_err().code,
            "HUB_BAD_RESPONSE"
        );

        // The fixed literals are part of the contract: the outcome exists to testify that nothing
        // ran, so a response claiming an action, a provider request, another outcome or another
        // reason is malformed even though every field name is right.
        let honest = record(serde_json::Value::Null).to_string();
        for (from, to) in [
            (r#""actionTaken":false"#, r#""actionTaken":true"#),
            (r#""providerRequested":false"#, r#""providerRequested":true"#),
            (r#""outcome":"aborted""#, r#""outcome":"ok""#),
            (r#""reason":"carrier-unavailable""#, r#""reason":"other""#),
        ] {
            let body = honest.replacen(from, to, 1);
            assert_ne!(body, honest, "{from}");
            assert_eq!(timeline_result(200, &body).unwrap_err().code, "HUB_BAD_RESPONSE", "{to}");
        }
    }

    // QC3-02: a shape-valid timestamp that names no real instant must not reach
    // the webview, where `Date.parse` would throw after the last-good records
    // were already replaced.
    #[test]
    fn timeline_refuses_a_shape_valid_row_whose_date_is_not_a_real_instant() {
        let one_row = |occurred_at: &str| {
            serde_json::json!({
                "factoryName": "acme",
                "records": [{
                    "sequence": 1,
                    "occurred_at": occurred_at,
                    "kind": "event",
                    "summary": "s"
                }]
            })
            .to_string()
        };
        for occurred_at in [
            "2026-02-30T09:41:00.000Z",
            "2026-13-05T09:41:00.000Z",
            "2026-12-05T25:41:00.000Z",
        ] {
            let error = timeline_result(200, &one_row(occurred_at)).unwrap_err();
            assert_eq!(error.code, "HUB_BAD_RESPONSE", "{occurred_at}");
            assert_eq!(
                error.message,
                "GET /foreman/timeline returned 200 with a timestamp that is not a real instant",
                "{occurred_at}"
            );
        }
        for occurred_at in ["2026-02-28T09:41:00.000Z", "2026-12-05T09:41:00+08:00"] {
            assert!(
                timeline_result(200, &one_row(occurred_at)).is_ok(),
                "{occurred_at}"
            );
        }
    }

    // A refusal body can carry anything the Hub wrote — even a leaked
    // credential in its message; the ShellError crossing IPC keeps the code
    // only, so neither that secret nor the bearer reaches the webview.
    #[test]
    fn timeline_errors_never_carry_the_bearer_or_the_body() {
        let secret = "sk-abcdefghijklmnopqrst";
        let refusal = format!(
            r#"{{"error":{{"code":"TIMELINE_UNAVAILABLE","message":"bearer {SECRET} rejected; upstream said {secret}"}}}}"#
        );
        let error = timeline_result(503, &refusal).unwrap_err();
        assert_eq!(error.code, "TIMELINE_UNAVAILABLE");
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains(secret), "the body's secret stays in Rust: {serialized}");
        assert!(!serialized.contains(SECRET), "the bearer stays in Rust: {serialized}");

        // A secret smuggled into the body's `error.code` never crosses either:
        // the refusal is the fixed code and message, with no body interpolation.
        let smuggled = format!(r#"{{"error":{{"code":"{secret}","message":"m"}}}}"#);
        let error = timeline_result(503, &smuggled).unwrap_err();
        assert_eq!(error.code, "TIMELINE_UNAVAILABLE");
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains(secret), "the body's code stays in Rust: {serialized}");
        assert!(!serialized.contains(SECRET), "the bearer stays in Rust: {serialized}");

        // A 200 whose malformed body carries a secret refuses the same way.
        let malformed = format!(r#"{{"factoryName":"acme","records":"{secret}"}}"#);
        let error = timeline_result(200, &malformed).unwrap_err();
        assert_eq!(error.code, "HUB_BAD_RESPONSE");
        let serialized = serde_json::to_string(&error).unwrap();
        assert!(!serialized.contains(secret), "the body's secret stays in Rust: {serialized}");
        assert!(!serialized.contains(SECRET), "the bearer stays in Rust: {serialized}");
    }

    /// The conversation commands' judging; `cargo test --lib foreman_conversation` selects this module.
    mod foreman_conversation {
        use super::*;

        const TURN: &str = "turn-1234";
        const SECRET_BODY: &str = "sk-abcdefghijklmnopqrst";

        #[test]
        fn send_foreman_message_judges_202_200_409_and_422_and_refuses_every_other_status_with_one_fixed_code()
        {
            assert_eq!(
                message_outcome(
                    202,
                    &format!(r#"{{"status":"admitted","turnId":"{TURN}","humanSequence":7}}"#),
                )
                .unwrap(),
                MessageOutcome::Admitted { human_sequence: 7 }
            );
            assert_eq!(
                message_outcome(
                    200,
                    &format!(r#"{{"status":"duplicate","turnId":"{TURN}","humanSequence":3}}"#),
                )
                .unwrap(),
                MessageOutcome::Duplicate { human_sequence: 3 }
            );
            // 409 is busy whatever the body holds: it is never parsed.
            assert_eq!(message_outcome(409, "not json").unwrap(), MessageOutcome::Busy);

            for (reason, expected) in [
                ("unmeasurable", RefusalReason::Unmeasurable),
                ("over-bound", RefusalReason::OverBound),
                ("sdk-unavailable", RefusalReason::SdkUnavailable),
                ("carrier-unavailable", RefusalReason::CarrierUnavailable),
                ("latched", RefusalReason::Latched),
                ("hub-stopping", RefusalReason::HubStopping),
            ] {
                let body = format!(
                    r#"{{"error":{{"code":"TURN_REFUSED","message":"m","details":{{"reason":"{reason}"}}}}}}"#
                );
                assert_eq!(
                    message_outcome(422, &body).unwrap(),
                    MessageOutcome::Refused { reason: expected },
                    "{reason}"
                );
            }

            // A 422 reason outside the closed list is a bad response, not an unavailable Hub.
            let unknown = r#"{"error":{"code":"TURN_REFUSED","details":{"reason":"truncated"}}}"#;
            assert_eq!(
                message_outcome(422, unknown).unwrap_err().code,
                "HUB_BAD_RESPONSE"
            );

            // Every other status is one fixed refusal, byte for byte; the body is never echoed.
            for (status, body) in [
                (400, r#"{"error":{"code":"BAD_REQUEST","message":"text must be a non-blank string"}}"#),
                (401, r#"{"error":{"code":"UNAUTHORIZED"}}"#),
                (403, r#"{"error":{"code":"ORIGIN_REFUSED"}}"#),
                (404, r#"{"error":{"code":"NOT_FOUND"}}"#),
                (500, r#"{"error":{"code":"INTERNAL"}}"#),
                (503, r#"{"error":{"code":"SHUTTING_DOWN"}}"#),
                (302, ""),
            ] {
                let error = message_outcome(status, body).unwrap_err();
                assert_eq!(error.code, "CONVERSATION_UNAVAILABLE", "{status}");
                assert_eq!(
                    error.message, "foreman message unavailable: CONVERSATION_UNAVAILABLE",
                    "{status}"
                );
            }

            // A 202 or 200 whose body does not name its own status is that same fixed refusal.
            for body in [
                "not json",
                r#"{"status":"admitted"}"#,
                r#"{"status":"busy"}"#,
                r#"{"status":"refused","reason":"latched"}"#,
            ] {
                let error = message_outcome(202, body).unwrap_err();
                assert_eq!(error.code, "CONVERSATION_UNAVAILABLE", "{body}");
                assert_eq!(
                    error.message, "foreman message unavailable: CONVERSATION_UNAVAILABLE",
                    "{body}"
                );
            }
            assert_eq!(
                message_outcome(200, r#"{"status":"admitted","humanSequence":7}"#)
                    .unwrap_err()
                    .code,
                "CONVERSATION_UNAVAILABLE"
            );
        }

        #[test]
        fn the_refusal_body_never_crosses_ipc() {
            let refusal = format!(
                r#"{{"error":{{"code":"TURN_REFUSED","message":"bearer {SECRET} rejected; upstream said {SECRET_BODY}","details":{{"reason":"bearer {SECRET}"}}}}}}"#
            );
            let error = message_outcome(422, &refusal).unwrap_err();
            assert_eq!(error.code, "HUB_BAD_RESPONSE");
            let serialized = serde_json::to_string(&error).unwrap();
            assert!(!serialized.contains(SECRET_BODY), "{serialized}");
            assert!(!serialized.contains(SECRET), "{serialized}");

            let unavailable =
                format!(r#"{{"error":{{"code":"{SECRET_BODY}","message":"{SECRET_BODY}"}}}}"#);
            let error = message_outcome(503, &unavailable).unwrap_err();
            assert_eq!(error.code, "CONVERSATION_UNAVAILABLE");
            let serialized = serde_json::to_string(&error).unwrap();
            assert_eq!(
                serialized,
                r#"{"code":"CONVERSATION_UNAVAILABLE","message":"foreman message unavailable: CONVERSATION_UNAVAILABLE"}"#
            );
            assert!(!serialized.contains(SECRET_BODY), "{serialized}");
            assert!(!serialized.contains(SECRET), "{serialized}");

            // A white-listed refusal crosses as its own closed reason, never the body text.
            let refused = message_outcome(
                422,
                r#"{"error":{"code":"TURN_REFUSED","message":"the turn was refused before admission","details":{"reason":"over-bound"}}}"#,
            )
            .unwrap();
            assert_eq!(
                serde_json::to_string(&refused).unwrap(),
                r#"{"status":"refused","reason":"over-bound"}"#
            );
        }

        #[test]
        fn read_foreman_conversation_judges_the_snapshot_and_refuses_an_unknown_role_or_a_reversed_sequence()
        {
            let snapshot = serde_json::json!({
                "factoryName": "acme",
                "entries": [
                    { "sequence": 1, "occurredAt": "2026-12-05T09:41:00Z", "role": "human", "text": "hello" },
                    { "sequence": 2, "occurredAt": "2026-12-05T09:41:05.250Z", "role": "foreman", "text": "hi" },
                    { "sequence": 3, "occurredAt": "2026-12-05T09:41:06+08:00", "role": "turn-failed", "text": "" }
                ],
                "turn": { "inFlight": true, "humanSequence": 1 }
            });
            let parsed = conversation_result(200, &snapshot.to_string()).unwrap();
            assert_eq!(serde_json::to_value(&parsed).unwrap(), snapshot);

            // A settled conversation is the same shape with no human sequence.
            let settled = serde_json::json!({
                "factoryName": "acme",
                "entries": [],
                "turn": { "inFlight": false, "humanSequence": null }
            });
            assert!(conversation_result(200, &settled.to_string()).is_ok());
            // The field is optional: an absent `humanSequence` is no turn to name.
            let absent = conversation_result(
                200,
                r#"{"factoryName":"acme","entries":[],"turn":{"inFlight":false}}"#,
            )
            .unwrap();
            assert_eq!(absent.turn.human_sequence, None);

            for body in [
                // Unparseable body.
                "not json",
                // A role the contract does not name.
                r#"{"factoryName":"acme","entries":[{"sequence":1,"occurredAt":"2026-12-05T09:41:00Z","role":"wake","text":"s"}],"turn":{"inFlight":false,"humanSequence":null}}"#,
                // The role in the other case rule the Hub never sends.
                r#"{"factoryName":"acme","entries":[{"sequence":1,"occurredAt":"2026-12-05T09:41:00Z","role":"turnFailed","text":"s"}],"turn":{"inFlight":false,"humanSequence":null}}"#,
                // A sequence that repeats, then one that reverses.
                r#"{"factoryName":"acme","entries":[
                    {"sequence":2,"occurredAt":"2026-12-05T09:41:00Z","role":"human","text":"s"},
                    {"sequence":2,"occurredAt":"2026-12-05T09:41:00Z","role":"foreman","text":"s"}
                ],"turn":{"inFlight":false,"humanSequence":null}}"#,
                r#"{"factoryName":"acme","entries":[
                    {"sequence":2,"occurredAt":"2026-12-05T09:41:00Z","role":"human","text":"s"},
                    {"sequence":1,"occurredAt":"2026-12-05T09:41:00Z","role":"foreman","text":"s"}
                ],"turn":{"inFlight":false,"humanSequence":null}}"#,
                // Empty factory name.
                r#"{"factoryName":"","entries":[],"turn":{"inFlight":false,"humanSequence":null}}"#,
                // A fifth entry field, a fourth turn field, a fourth top-level field.
                r#"{"factoryName":"acme","entries":[{"sequence":1,"occurredAt":"2026-12-05T09:41:00Z","role":"human","text":"s","extra":1}],"turn":{"inFlight":false,"humanSequence":null}}"#,
                r#"{"factoryName":"acme","entries":[],"turn":{"inFlight":false,"humanSequence":null,"extra":1}}"#,
                r#"{"factoryName":"acme","entries":[],"turn":{"inFlight":false,"humanSequence":null},"extra":1}"#,
                // Missing required fields.
                r#"{"factoryName":"acme","entries":[],"turn":{"humanSequence":null}}"#,
                r#"{"factoryName":"acme","entries":[]}"#,
                // A timestamp outside the Hub's offset shape, then a leap second `Date.parse` rejects.
                r#"{"factoryName":"acme","entries":[{"sequence":1,"occurredAt":"2026-12-05T09:41:00","role":"human","text":"s"}],"turn":{"inFlight":false,"humanSequence":null}}"#,
                r#"{"factoryName":"acme","entries":[{"sequence":1,"occurredAt":"2026-12-05t09:41:00Z","role":"human","text":"s"}],"turn":{"inFlight":false,"humanSequence":null}}"#,
                r#"{"factoryName":"acme","entries":[{"sequence":1,"occurredAt":"2026-12-05T09:41:60Z","role":"human","text":"s"}],"turn":{"inFlight":false,"humanSequence":null}}"#,
                // A shape-valid string that names no real instant.
                r#"{"factoryName":"acme","entries":[{"sequence":1,"occurredAt":"2026-02-30T09:41:00.000Z","role":"human","text":"s"}],"turn":{"inFlight":false,"humanSequence":null}}"#,
            ] {
                let error = conversation_result(200, body).unwrap_err();
                assert_eq!(error.code, "HUB_BAD_RESPONSE", "{body}");
            }

            // Every non-2xx is one fixed refusal that interpolates nothing.
            let refusal = format!(
                r#"{{"error":{{"code":"CONVERSATION_UNAVAILABLE","message":"bearer {SECRET} rejected; upstream said {SECRET_BODY}"}}}}"#
            );
            for (status, body) in [
                (401, refusal.as_str()),
                (503, r#"{"error":{"code":"CONVERSATION_UNAVAILABLE","message":"the conversation could not be projected"}}"#),
                (500, "not json"),
            ] {
                let error = conversation_result(status, body).unwrap_err();
                assert_eq!(error.code, "CONVERSATION_UNAVAILABLE", "{status}");
                assert_eq!(
                    error.message, "foreman conversation unavailable: CONVERSATION_UNAVAILABLE",
                    "{status}"
                );
                let serialized = serde_json::to_string(&error).unwrap();
                assert!(!serialized.contains(SECRET_BODY), "{serialized}");
                assert!(!serialized.contains(SECRET), "{serialized}");
            }
        }
    }
}
