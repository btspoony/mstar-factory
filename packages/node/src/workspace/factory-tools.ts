import { err, ok, validSegment, type FactoryId, type Result } from "../domain/index.ts";
import {
  CALLER_REASON_CODES,
  findAlarm,
  recordAlarm,
  recordRecoveryMarker,
  type AlarmProjection,
  type CallerReasonCode,
  type RecoveryMarkerOutcome,
} from "./alarm-log.ts";
import type { FactoryNotepadOwner } from "./factory-notepad.ts";
import {
  INTENT_CLAIM_TTL_MS,
  listPendingIntents,
  markIntentCommitted,
  markIntentRolledBack,
  probePendingIntent,
  readIntentByKey,
  recordIntent,
  releasePendingIntentClaim,
  withBusyTimeout,
  type FactoryNotepadDb,
  type IntentProbe,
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
  readonly code:
    | "INTENT_IDEMPOTENCY_CONFLICT"
    | "PENDING_TOOL_CALL"
    | "FACTORY_NOT_REGISTERED"
    | "FACTORY_ROOT_UNSAFE"
    | "FACTORY_REGISTRY_UNAVAILABLE"
    | "FACTORY_NOTEPAD_OPEN_FAILED"
    | null;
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
  registryUnavailable:
    "The factory registry could not be read. The escalation was refused and no new alarm was recorded.",
  conflict: (requestId: string) =>
    `Request ${requestId} was already used for a different escalation. No new alarm was recorded.`,
  reconciliation:
    "A previous escalation is pending reconciliation. It was not replayed and still blocks sleep.",
  failed: "The escalation could not be confirmed. Operator investigation is required.",
} as const;

const MAX_REQUEST_ID = 128;
// A duplicate waits only for a live winner's short local writes. This deadline is independent of
// the 30 s claim lease and may be shorter: when it expires first the duplicate fails and the live
// claim is neither fenced nor consumed.
const DUPLICATE_WAIT_MS = 5_000;
// Recovery waits out a crashed owner's lease once, then fences the expired claim.
const RECOVERY_WAIT_MS = INTENT_CLAIM_TTL_MS + 500;
const SETTLE_POLL_MS = 50;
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
  code: EscalationResult["code"] = null,
  message: string = COPY.failed,
): EscalationResult {
  return envelope(factoryId, "failed", requestId, code, intentId, null, message);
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
  claimToken: string,
): AlarmProjection | null {
  try {
    const written = recordAlarm(db, {
      factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId, reasonCode },
      // The alarm's own transaction refuses a claim that is no longer current and unexpired.
      claim: { intentId, claimToken, resourceRef: `${IDENTITY_PREFIX}${reasonCode}` },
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
 * Each attempt is fenced by the same claim, so a lapsed claim fails the write, not the retry.
 */
function writeActionAlarmWithRetry(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  intentId: string,
  reasonCode: CallerReasonCode,
  claimToken: string,
): AlarmProjection | null {
  for (let attempt = 0; attempt < ACTION_ALARM_ATTEMPTS; attempt += 1) {
    const alarm = writeActionAlarm(db, factoryId, intentId, reasonCode, claimToken);
    if (alarm !== null) return alarm;
  }
  return null;
}

/** Fenced by the claim: only the owner still holding the pending row can roll it back. */
function rollbackIntent(db: FactoryNotepadDb, intentId: string, claimToken: string): boolean {
  try {
    return markIntentRolledBack(db, intentId, claimToken).ok;
  } catch {
    return false;
  }
}

function commitIntent(db: FactoryNotepadDb, intentId: string, claimToken: string): boolean {
  try {
    return markIntentCommitted(db, intentId, claimToken).ok;
  } catch {
    return false;
  }
}

/** Best effort: a release that fails is covered by the claim expiry. */
function releaseClaim(db: FactoryNotepadDb, intentId: string, claimToken: string): void {
  try {
    releasePendingIntentClaim(db, intentId, claimToken);
  } catch {
    // The claim lapses on its own; nothing here is worth failing the caller over.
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

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** The core is synchronous (`node:sqlite`); this is how a caller waits on another process. */
function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

/** Injectable settlement time, so timing tests advance a clock instead of sleeping a lease. */
export interface EscalationClock {
  readonly now: () => number;
  readonly sleep: (ms: number) => void;
}

/**
 * What a caller does with a live claim. `wait` polls until the caller's deadline (the startup gate);
 * `refuse` reports the claim immediately, so a request path never blocks on another process.
 */
export type SettlementMode = "wait" | "refuse";

const REAL_CLOCK: EscalationClock = { now: Date.now, sleep: sleepSync };

type PendingOutcome =
  | { readonly kind: "duplicate"; readonly alarm: AlarmProjection }
  | { readonly kind: "marker"; readonly marker: AlarmProjection; readonly inserted: boolean }
  | { readonly kind: "refused" }
  | { readonly kind: "unconfirmed" };

/**
 * Second-caller settlement for a pending intent under this operation's identity. A live claim
 * belongs to the winning process: a read-only probe waits up to the caller's deadline in `wait`
 * mode and reports that process's original alarm, so a concurrent duplicate never takes a writer
 * lock and never marks a live escalation as abandoned. `refuse` mode reports the live claim at
 * once instead, so a request path never blocks the thread waiting for another process. Only a
 * lapsed claim is taken over, and the takeover and its marker share one transaction whose lock
 * wait and under-lock check stay inside the remaining budget. No settlement is interpreted once
 * the deadline has passed.
 */
function settlePendingEscalation(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  intentId: string,
  deadline: number,
  clock: EscalationClock,
  mode: SettlementMode,
): PendingOutcome {
  for (;;) {
    // Checked before the read and before any write: a winner that settles after this caller's
    // deadline never turns its controlled failure into a late duplicate.
    const now = clock.now();
    if (now >= deadline) return { kind: "unconfirmed" };

    // A read-only probe: no writer lock, so a contended writer cannot consume this budget here.
    let probe: Result<IntentProbe>;
    try {
      probe = probePendingIntent(db, intentId);
    } catch {
      return { kind: "unconfirmed" };
    }
    if (!probe.ok) return { kind: "unconfirmed" };

    // The probe is work: sample fresh time before interpreting its result, sleeping, or budgeting
    // the takeover lock. A result observed after the deadline is unconfirmed, never a duplicate.
    const fresh = clock.now();
    if (fresh >= deadline) return { kind: "unconfirmed" };

    const { intent, claimExpiresAt } = probe.value;
    if (intent.state === "rolled_back") return { kind: "refused" };
    if (intent.state === "committed") {
      const alarm = readAlarm(db, factoryId, intentId);
      // A duplicate may not be read from an alarm found after the caller's deadline.
      if (clock.now() >= deadline) return { kind: "unconfirmed" };
      return alarm === null ? { kind: "unconfirmed" } : { kind: "duplicate", alarm };
    }

    if (claimExpiresAt !== null && claimExpiresAt > fresh) {
      // A live owner holds the claim; a request path reports it now and never sleeps on it.
      if (mode === "refuse") return { kind: "unconfirmed" };
      clock.sleep(Math.min(SETTLE_POLL_MS, deadline - fresh));
      continue;
    }

    // The takeover and its marker are one transaction: the lock wait is capped by the remaining
    // budget, and the transaction re-checks the deadline under the lock before writing anything.
    let recovered: Result<RecoveryMarkerOutcome>;
    try {
      recovered = withBusyTimeout(db, deadline - fresh, () =>
        recordRecoveryMarker(db, { factoryId, intentId, deadlineMs: deadline }, clock.now),
      );
    } catch {
      // SQLITE_BUSY after the bounded wait is a controlled failure, not a marker.
      return { kind: "unconfirmed" };
    }
    if (!recovered.ok) return { kind: "unconfirmed" };
    if (recovered.value.outcome === "marker") {
      return {
        kind: "marker",
        marker: recovered.value.alarm,
        inserted: recovered.value.inserted,
      };
    }
    if (recovered.value.outcome === "expired") return { kind: "unconfirmed" };
    // A live claim appeared, or another writer settled the row: the next probe decides.
  }
}

/** Redelivery under an existing `(factoryId, operation, requestId)` identity. */
function existingIntent(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  requestId: string,
  intent: IntentRecord,
  clock: EscalationClock,
  deadline: number,
): EscalationResult {
  // A redelivery is settled only while its duplicate deadline is open; a later read is a failure.
  if (clock.now() >= deadline) return failed(factoryId, requestId, intent.intentId);
  if (intent.state === "committed") {
    const alarm = readAlarm(db, factoryId, intent.intentId);
    if (clock.now() >= deadline) return failed(factoryId, requestId, intent.intentId);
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
  if (intent.state === "rolled_back") {
    // A rolled-back identity recorded no effect; the request id is not reusable.
    return refused(factoryId, requestId, null, COPY.refused);
  }
  const settled = settlePendingEscalation(db, factoryId, intent.intentId, deadline, clock, "wait");
  if (settled.kind === "duplicate") {
    return envelope(
      factoryId,
      "duplicate",
      requestId,
      null,
      intent.intentId,
      settled.alarm,
      COPY.duplicate(settled.alarm.alarmId),
    );
  }
  if (settled.kind === "marker") {
    // The reported alarm is the reconciliation marker itself; any original action alarm stays
    // untouched and discoverable through the operator read.
    return reconciliation(factoryId, requestId, intent.intentId, settled.marker);
  }
  if (settled.kind === "refused") return refused(factoryId, requestId, null, COPY.refused);
  return failed(factoryId, requestId, intent.intentId);
}

/**
 * Intent-before-effect: the pending `tool_call` intent and its claim are durable before the alarm
 * write, and success is returned only after the alarm is durable and the fenced commit is confirmed.
 */
function execute(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  input: EscalationInput,
  clock: EscalationClock,
): EscalationResult {
  // Measured before the first writer lock, so an initial same-key lock wait also counts.
  const duplicateDeadline = clock.now() + DUPLICATE_WAIT_MS;
  const idempotencyKey = `${IDENTITY_PREFIX}${input.requestId}`;
  // A redelivery settles from a read-only probe; only a new identity enters a writer transaction.
  const resourceRef = `${IDENTITY_PREFIX}${input.reasonCode}`;
  const existing = readIntentByKey(db, idempotencyKey);
  if (existing !== null) {
    const same =
      existing.intentType === "tool_call" &&
      existing.cellId === null &&
      existing.resourceRef === resourceRef;
    if (!same) {
      return refused(
        factoryId,
        input.requestId,
        "INTENT_IDEMPOTENCY_CONFLICT",
        COPY.conflict(input.requestId),
      );
    }
    return existingIntent(db, factoryId, input.requestId, existing, clock, duplicateDeadline);
  }
  // The first same-key insert is a contended writer too, so its lock wait is charged to the same
  // duplicate budget: a caller that misses the read must not start another full busy timeout. An
  // already-spent budget refuses before the lock, and the insert re-checks the deadline under it.
  const remaining = duplicateDeadline - clock.now();
  if (remaining <= 0) return failed(factoryId, input.requestId, null);
  const recorded = recordIntent(db, {
    cellId: null,
    intentType: "tool_call",
    resourceRef,
    idempotencyKey,
    busyTimeoutMs: remaining,
    deadline: { at: duplicateDeadline, now: clock.now },
  });
  if (!recorded.ok) {
    if (recorded.error.code === "INTENT_IDEMPOTENCY_CONFLICT") {
      return refused(factoryId, input.requestId, "INTENT_IDEMPOTENCY_CONFLICT", COPY.conflict(input.requestId));
    }
    if (recorded.error.code === "DEADLINE_EXPIRED") {
      return failed(factoryId, input.requestId, null);
    }
    return refused(factoryId, input.requestId, null, COPY.refused);
  }
  if (recorded.value.outcome === "duplicate") {
    return existingIntent(
      db,
      factoryId,
      input.requestId,
      recorded.value.intent,
      clock,
      duplicateDeadline,
    );
  }
  const { intent, claimToken } = recorded.value;

  const alarm = writeActionAlarmWithRetry(db, factoryId, intent.intentId, input.reasonCode, claimToken);
  if (alarm === null) {
    // No action alarm is durable after the in-attempt retry, so nothing was performed: the row must
    // not masquerade as a reconcilable intent, block sleep, or make a redelivery report
    // `reconciliation_required`. A rollback that itself fails leaves the pending row as the only
    // handle, so it is reported and its claim is released for another owner.
    const rolledBack = rollbackIntent(db, intent.intentId, claimToken);
    if (!rolledBack) releaseClaim(db, intent.intentId, claimToken);
    return failed(factoryId, input.requestId, rolledBack ? null : intent.intentId);
  }
  if (!commitIntent(db, intent.intentId, claimToken)) {
    // Either this owner's claim lapsed or another process holds it: never report success here.
    releaseClaim(db, intent.intentId, claimToken);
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
export function escalateToHuman(
  owner: FactoryNotepadOwner,
  args: unknown,
  clock: EscalationClock = REAL_CLOCK,
): EscalationResult {
  const factoryId = owner.factoryId;
  const input = escalationInput(args);
  if (input === null) return refused(factoryId, rawRequestId(args), null, COPY.refused);
  if (owner.closed) return refused(factoryId, input.requestId, null, COPY.refused);
  try {
    return execute(owner.db, factoryId, input, clock);
  } catch {
    return failed(factoryId, input.requestId, null);
  }
}

/**
 * A raw operator selection is never echoed. This returns it only when it is a path-safe segment;
 * anything else becomes the empty placeholder, which also reads as "invalid".
 */
export function publicFactoryId(value: unknown): string {
  try {
    validSegment(value, "factoryId");
    return value as string;
  } catch {
    return "";
  }
}

/**
 * The controlled receipt for an adapter that must refuse before the core runs. `args` is the raw
 * invocation, so an invalid request id is reported as `""` and never echoed. `factoryId` is the
 * operator-selected id: nothing was opened or created for it. `message` lets an adapter that owns
 * the failure carry its own cause; the contract copy stays the default.
 */
export function refusedEscalation(
  factoryId: string,
  args: unknown,
  code: EscalationResult["code"] = null,
  message: string = code === "FACTORY_REGISTRY_UNAVAILABLE" ? COPY.registryUnavailable : COPY.refused,
): EscalationResult {
  return refused(publicFactoryId(factoryId) as FactoryId, rawRequestId(args), code, message);
}

/** The controlled receipt for an adapter whose effect could not be confirmed before the core ran. */
export function failedEscalation(
  factoryId: string,
  args: unknown,
  code: EscalationResult["code"] = null,
  message: string = COPY.failed,
): EscalationResult {
  return failed(publicFactoryId(factoryId) as FactoryId, rawRequestId(args), null, code, message);
}

function escalationRequestId(intent: IntentRecord): string | null {
  if (!intent.idempotencyKey.startsWith(IDENTITY_PREFIX)) return null;
  const requestId = intent.idempotencyKey.slice(IDENTITY_PREFIX.length);
  return validRequestId(requestId) ? requestId : null;
}

/**
 * Restart discovery: every pending intent of this operation is reported as
 * `reconciliation_required` with one deduplicated `PENDING_TOOL_CALL` alarm. Nothing is replayed,
 * and the pending rows keep blocking sleep through `listPendingIntents`. The backlog is read in
 * bounded keyset batches, and an already-confirmed marker is satisfied by a read, so reopening a
 * notepad repeats no write. A row another live process is finishing is waited for and then
 * reported as committed, never marked as abandoned; a request-path pass (`refuse`) reports it at
 * once instead, so the request is answered without blocking on the other process. A discovery read
 * that fails is a controlled error, never an empty queue; the adapter must refuse admission rather
 * than continue as if nothing were pending.
 */
const RECONCILE_BATCH = 50;

/** The bounded result of a restart pass: counts only, never one receipt per pending intent. */
export interface ReconciliationSummary {
  /** Pending escalations whose durable marker was confirmed in this pass. */
  readonly confirmed: number;
  /** Markers this pass actually inserted; a marker found after takeover was read, not written. */
  readonly written: number;
}

/** A stored marker confirms its intent only when its own source identity matches exactly. */
function confirmsIntent(marker: AlarmProjection | null, intentId: string): boolean {
  return (
    marker !== null && marker.intentId === intentId && marker.reasonCode === "RECONCILIATION_REQUIRED"
  );
}

export function reconcilePendingEscalations(
  owner: FactoryNotepadOwner,
  settlement: SettlementMode = "wait",
  clock: EscalationClock = REAL_CLOCK,
): Result<ReconciliationSummary> {
  if (owner.closed) {
    return err("FACTORY_NOTEPAD_UNAVAILABLE", "The factory notepad owner is closed");
  }
  let db: FactoryNotepadDb;
  let confirmed = 0;
  let written = 0;
  let after: { readonly createdAt: string; readonly intentId: string } | undefined;
  try {
    db = owner.db;
    for (;;) {
      // Each batch is validated and counted as it arrives; no batch keeps its receipts.
      const pending = listPendingIntents(db, {
        limit: RECONCILE_BATCH,
        ...(after === undefined ? {} : { after }),
      });
      for (const intent of pending) {
        if (intent.intentType !== "tool_call") continue;
        const requestId = escalationRequestId(intent);
        if (requestId === null) continue;
        // A confirmed matching marker is read-confirmed and never enters another write transaction.
        const existing = findAlarm(db, owner.factoryId, "PENDING_TOOL_CALL", intent.intentId);
        if (existing !== null) {
          if (!confirmsIntent(existing, intent.intentId)) {
            return err(
              "FACTORY_NOTEPAD_UNAVAILABLE",
              "A stored reconciliation marker does not match its pending intent",
            );
          }
          confirmed += 1;
          continue;
        }
        const settled = settlePendingEscalation(
          db,
          owner.factoryId,
          intent.intentId,
          clock.now() + RECOVERY_WAIT_MS,
          clock,
          settlement,
        );
        if (settled.kind === "unconfirmed") {
          return err(
            "FACTORY_NOTEPAD_UNAVAILABLE",
            "A pending escalation could not be given a durable reconciliation marker",
          );
        }
        // A row that finished under another live owner, or was rolled back, no longer blocks anything.
        if (settled.kind !== "marker") continue;
        if (!confirmsIntent(settled.marker, intent.intentId)) {
          return err(
            "FACTORY_NOTEPAD_UNAVAILABLE",
            "A stored reconciliation marker does not match its pending intent",
          );
        }
        confirmed += 1;
        if (settled.inserted) written += 1;
      }
      if (pending.length < RECONCILE_BATCH) break;
      const last = pending[pending.length - 1];
      if (last === undefined) break;
      after = { createdAt: last.createdAt, intentId: last.intentId };
    }
  } catch {
    return err("FACTORY_NOTEPAD_UNAVAILABLE", "The pending factory intents could not be read");
  }
  return ok({ confirmed, written });
}
