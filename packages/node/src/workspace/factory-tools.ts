import { err, ok, type FactoryId, type Result } from "../domain/index.ts";
import {
  CALLER_REASON_CODES,
  findAlarm,
  recordAlarm,
  type AlarmProjection,
  type CallerReasonCode,
} from "./alarm-log.ts";
import type { FactoryNotepadOwner } from "./factory-notepad.ts";
import {
  listPendingIntents,
  markIntentCommitted,
  markIntentRolledBack,
  recordIntent,
  type FactoryNotepadDb,
  type IntentRecord,
} from "./intent-log.ts";

/** The one operation name, and the prefix of every identity this core owns. */
export const ESCALATE_OPERATION = "escalate_to_human";

export type EscalationStatus =
  | "escalated"
  | "duplicate"
  | "refused"
  | "reconciliation_required"
  | "failed";

/** The exact Stage-2A logical envelope; MCP and CLI project this without reshaping it. */
export interface EscalationResult {
  readonly operation: typeof ESCALATE_OPERATION;
  readonly status: EscalationStatus;
  readonly code: "INTENT_IDEMPOTENCY_CONFLICT" | "PENDING_TOOL_CALL" | null;
  readonly factoryId: FactoryId;
  readonly requestId: string;
  readonly intentId: string | null;
  readonly alarm: AlarmProjection | null;
  readonly message: string;
}

/** The contract's operator-visible copy. Only durable opaque ids are interpolated. */
const COPY = {
  escalated: (alarmId: string) =>
    `Human action requested. Alarm ${alarmId} is open; acknowledgement is not resolution.`,
  duplicate: (alarmId: string) =>
    `This escalation was already recorded as alarm ${alarmId}; no second alarm was created.`,
  refused: "The escalation was refused. No new alarm was recorded.",
  conflict: (requestId: string) =>
    `Request ${requestId} was already used for a different escalation. No new alarm was recorded.`,
  reconciliation:
    "A previous escalation is pending reconciliation. It was not replayed and still blocks sleep.",
  failed: "The escalation could not be confirmed. Operator investigation is required.",
} as const;

const MAX_REQUEST_ID = 128;
// A control character in a request id is untrusted input, not a regex mistake.
// oxlint-disable-next-line no-control-regex -- the boundary rejects exactly these code points
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const IDENTITY_PREFIX = `${ESCALATE_OPERATION}:`;

export interface EscalationInput {
  readonly requestId: string;
  readonly reasonCode: CallerReasonCode;
}

/** `requestId` is an opaque token: 1–128 characters, no control characters, no padding. */
function validRequestId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_REQUEST_ID &&
    value === value.trim() &&
    !CONTROL_CHARS.test(value)
  );
}

function callerReasonCode(value: unknown): value is CallerReasonCode {
  return typeof value === "string" && (CALLER_REASON_CODES as readonly string[]).includes(value);
}

/**
 * The whole input is exactly `{requestId, reasonCode}`; any legacy or unknown field refuses. Both
 * adapters call this before touching a factory directory, so one validator decides the boundary.
 */
export function escalationInput(args: unknown): EscalationInput | null {
  if (args === null || typeof args !== "object" || Array.isArray(args)) return null;
  const keys = Object.keys(args);
  if (keys.length !== 2 || !keys.includes("requestId") || !keys.includes("reasonCode")) return null;
  const { requestId, reasonCode } = args as Record<string, unknown>;
  if (!validRequestId(requestId) || !callerReasonCode(reasonCode)) return null;
  return { requestId, reasonCode };
}

/** The validated request id, or `""` when input is invalid: a raw value is never echoed. */
function rawRequestId(args: unknown): string {
  const value =
    typeof args === "object" && args !== null
      ? (args as Record<string, unknown>).requestId
      : undefined;
  return validRequestId(value) ? value : "";
}

function envelope(
  factoryId: FactoryId,
  status: EscalationStatus,
  requestId: string,
  code: EscalationResult["code"],
  intentId: string | null,
  alarm: AlarmProjection | null,
  message: string,
): EscalationResult {
  return { operation: ESCALATE_OPERATION, status, code, factoryId, requestId, intentId, alarm, message };
}

function refused(
  factoryId: FactoryId,
  requestId: string,
  code: EscalationResult["code"],
  message: string,
): EscalationResult {
  return envelope(factoryId, "refused", requestId, code, null, null, message);
}

function failed(
  factoryId: FactoryId,
  requestId: string,
  intentId: string | null,
): EscalationResult {
  return envelope(factoryId, "failed", requestId, null, intentId, null, COPY.failed);
}

function reconciliation(
  factoryId: FactoryId,
  requestId: string,
  intentId: string,
  alarm: AlarmProjection | null,
): EscalationResult {
  return envelope(
    factoryId,
    "reconciliation_required",
    requestId,
    "PENDING_TOOL_CALL",
    intentId,
    alarm,
    COPY.reconciliation,
  );
}

/** One in-attempt retry of the alarm write; a later failure is the terminal one. */
const ACTION_ALARM_ATTEMPTS = 2;

/** Writes the action alarm, or reports that no durable alarm could be returned. */
function writeActionAlarm(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  intentId: string,
  reasonCode: CallerReasonCode,
): AlarmProjection | null {
  try {
    const written = recordAlarm(db, {
      factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId, reasonCode },
    });
    return written.ok ? written.value.alarm : null;
  } catch {
    return null;
  }
}

/**
 * The action alarm with one retry inside the same no-effect attempt: a transient insert failure
 * (busy past the timeout, a concurrent writer) is recoverable because no effect has landed yet.
 * `recordAlarm` dedupes on `(factoryId, code, occurrenceId)` with the same reason code, so a retry
 * after a successful insert can never produce a second alarm; a durable alarm is never replayed.
 */
function writeActionAlarmWithRetry(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  intentId: string,
  reasonCode: CallerReasonCode,
): AlarmProjection | null {
  for (let attempt = 0; attempt < ACTION_ALARM_ATTEMPTS; attempt += 1) {
    const alarm = writeActionAlarm(db, factoryId, intentId, reasonCode);
    if (alarm !== null) return alarm;
  }
  return null;
}

function rollbackIntent(db: FactoryNotepadDb, intentId: string): boolean {
  try {
    return markIntentRolledBack(db, intentId).ok;
  } catch {
    return false;
  }
}

function commitIntent(db: FactoryNotepadDb, intentId: string): boolean {
  try {
    return markIntentCommitted(db, intentId).ok;
  } catch {
    return false;
  }
}

function readAlarm(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  intentId: string,
): AlarmProjection | null {
  try {
    return findAlarm(db, factoryId, "HUMAN_ACTION_REQUIRED", intentId);
  } catch {
    return null;
  }
}

/**
 * Reports a pending intent only when its reconciliation marker is durable. A marker write that
 * fails or conflicts is not success: the caller reports a controlled failure (and the production
 * owner open refuses this factory) rather than pretending a pending escalation is covered.
 */
function pendingReconciliation(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  requestId: string,
  intentId: string,
): EscalationResult | null {
  let marker: AlarmProjection;
  try {
    const written = recordAlarm(db, {
      factoryId,
      source: { code: "PENDING_TOOL_CALL", intentId },
    });
    if (!written.ok) return null;
    marker = written.value.alarm;
  } catch {
    return null;
  }
  // The reported alarm is the reconciliation marker itself; any original action alarm stays
  // untouched and discoverable through the operator read.
  return reconciliation(factoryId, requestId, intentId, marker);
}

/** Redelivery under an existing `(factoryId, operation, requestId)` identity. */
function existingIntent(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  requestId: string,
  intent: IntentRecord,
): EscalationResult {
  if (intent.state === "pending") {
    return (
      pendingReconciliation(db, factoryId, requestId, intent.intentId) ??
      failed(factoryId, requestId, intent.intentId)
    );
  }
  if (intent.state === "committed") {
    const alarm = readAlarm(db, factoryId, intent.intentId);
    return alarm === null
      ? failed(factoryId, requestId, intent.intentId)
      : envelope(
          factoryId,
          "duplicate",
          requestId,
          null,
          intent.intentId,
          alarm,
          COPY.duplicate(alarm.alarmId),
        );
  }
  // A rolled-back identity recorded no effect; the request id is not reusable.
  return refused(factoryId, requestId, null, COPY.refused);
}

/**
 * Intent-before-effect: the pending `tool_call` intent is durable before the alarm write, and
 * success is returned only after the alarm is durable and the intent commit is confirmed.
 */
function execute(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  input: EscalationInput,
): EscalationResult {
  const recorded = recordIntent(db, {
    cellId: null,
    intentType: "tool_call",
    resourceRef: `${IDENTITY_PREFIX}${input.reasonCode}`,
    idempotencyKey: `${IDENTITY_PREFIX}${input.requestId}`,
  });
  if (!recorded.ok) {
    return recorded.error.code === "INTENT_IDEMPOTENCY_CONFLICT"
      ? refused(factoryId, input.requestId, "INTENT_IDEMPOTENCY_CONFLICT", COPY.conflict(input.requestId))
      : refused(factoryId, input.requestId, null, COPY.refused);
  }
  const { outcome, intent } = recorded.value;
  if (outcome === "duplicate") {
    return existingIntent(db, factoryId, input.requestId, intent);
  }

  const alarm = writeActionAlarmWithRetry(db, factoryId, intent.intentId, input.reasonCode);
  if (alarm === null) {
    // No action alarm is durable, so nothing was performed: the row must not masquerade as a
    // reconcilable intent, block sleep, or make a redelivery report `reconciliation_required`.
    // A rollback that itself fails leaves the pending row as the only handle, so it is reported.
    const rolledBack = rollbackIntent(db, intent.intentId);
    return failed(factoryId, input.requestId, rolledBack ? null : intent.intentId);
  }
  if (!commitIntent(db, intent.intentId)) {
    return reconciliation(factoryId, input.requestId, intent.intentId, alarm);
  }
  return envelope(
    factoryId,
    "escalated",
    input.requestId,
    null,
    intent.intentId,
    alarm,
    COPY.escalated(alarm.alarmId),
  );
}

/**
 * The one `escalate_to_human` implementation. Factory identity comes only from `owner`; the
 * arguments are exactly `{requestId, reasonCode}`, so no tool argument can select a factory or
 * change the persisted identity. A refusal is reported, never thrown.
 */
export function escalateToHuman(owner: FactoryNotepadOwner, args: unknown): EscalationResult {
  const factoryId = owner.factoryId;
  const input = escalationInput(args);
  if (input === null) return refused(factoryId, rawRequestId(args), null, COPY.refused);
  if (owner.closed) return refused(factoryId, input.requestId, null, COPY.refused);
  try {
    return execute(owner.db, factoryId, input);
  } catch {
    return failed(factoryId, input.requestId, null);
  }
}

function escalationRequestId(intent: IntentRecord): string | null {
  if (!intent.idempotencyKey.startsWith(IDENTITY_PREFIX)) return null;
  const requestId = intent.idempotencyKey.slice(IDENTITY_PREFIX.length);
  return validRequestId(requestId) ? requestId : null;
}

/**
 * Restart discovery: every pending intent of this operation is reported as
 * `reconciliation_required` with one deduplicated `PENDING_TOOL_CALL` alarm. Nothing is replayed,
 * and the pending rows keep blocking sleep through `listPendingIntents`. A discovery read that fails
 * is a controlled error, never an empty queue; the adapter must refuse admission rather than
 * continue as if nothing were pending.
 */
export function reconcilePendingEscalations(
  owner: FactoryNotepadOwner,
): Result<readonly EscalationResult[]> {
  if (owner.closed) {
    return err("FACTORY_NOTEPAD_UNAVAILABLE", "The factory notepad owner is closed");
  }
  let pending: readonly IntentRecord[];
  let db: FactoryNotepadDb;
  try {
    db = owner.db;
    pending = listPendingIntents(db);
  } catch {
    return err("FACTORY_NOTEPAD_UNAVAILABLE", "The pending factory intents could not be read");
  }
  const results: EscalationResult[] = [];
  for (const intent of pending) {
    if (intent.intentType !== "tool_call") continue;
    const requestId = escalationRequestId(intent);
    if (requestId === null) continue;
    const reported = pendingReconciliation(db, owner.factoryId, requestId, intent.intentId);
    if (reported === null) {
      return err(
        "FACTORY_NOTEPAD_UNAVAILABLE",
        "A pending escalation could not be given a durable reconciliation marker",
      );
    }
    results.push(reported);
  }
  return ok(results);
}
