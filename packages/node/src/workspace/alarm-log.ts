import { randomUUID } from "node:crypto";
import { err, ok, type FactoryId, type Result } from "../domain/index.ts";
import { INTENT_CLAIM_TTL_MS, type FactoryNotepadDb } from "./intent-log.ts";

export type AlarmType = "ESCALATE_ALARM";

export type AlarmCode = "HUMAN_ACTION_REQUIRED" | "CARRIER_UNAVAILABLE" | "PENDING_TOOL_CALL";

export type AlarmState = "open" | "acknowledged";

/** The reason codes a model or CLI caller may select. */
export type CallerReasonCode =
  | "ACTION_REQUIRED"
  | "CLARIFICATION_REQUIRED"
  | "REVIEW_REQUIRED"
  | "BLOCKED"
  | "OTHER";

/** The two reason codes only the system may produce. */
export type SystemReasonCode = "CARRIER_UNAVAILABLE" | "RECONCILIATION_REQUIRED";

export type ReasonCode = CallerReasonCode | SystemReasonCode;

/** The canonical fixed copy. Derived for every projection; never accepted or persisted. */
export const ALARM_MESSAGES: Readonly<Record<ReasonCode, string>> = {
  ACTION_REQUIRED: "A human action is required before work can continue.",
  CLARIFICATION_REQUIRED: "A human clarification is required before work can continue.",
  REVIEW_REQUIRED: "A human review is required before work can continue.",
  BLOCKED: "Work is blocked and requires human investigation.",
  OTHER: "A human is requested to review this escalation.",
  CARRIER_UNAVAILABLE: "The factory action carrier is unavailable.",
  RECONCILIATION_REQUIRED: "A previous escalation requires operator reconciliation.",
};

/** The five codes a model or operator CLI may select, in contract order. */
export const CALLER_REASON_CODES = [
  "ACTION_REQUIRED",
  "CLARIFICATION_REQUIRED",
  "REVIEW_REQUIRED",
  "BLOCKED",
  "OTHER",
] as const satisfies readonly CallerReasonCode[];

const CALLER_REASON_CODE_SET: ReadonlySet<string> = new Set(CALLER_REASON_CODES);

/** The one trusted operator identity shape; the Hub validates its startup value once. */
export const OPERATOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * The only alarm shape that crosses a boundary. `reasonCode` is the sole descriptive field; the
 * `message` beside it is derived from `ALARM_MESSAGES` on every projection and never persisted.
 */
export interface AlarmProjection {
  readonly alarmId: string;
  readonly factoryId: FactoryId;
  readonly type: AlarmType;
  readonly code: AlarmCode;
  readonly reasonCode: ReasonCode;
  readonly message: string;
  readonly state: AlarmState;
  readonly occurrenceId: string;
  readonly intentId: string | null;
  readonly createdAt: string;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedBy: string | null;
}

/**
 * The alarm's source identity decides its occurrence id and its reason code: an action alarm is
 * keyed by its intent id and carries the caller's closed reason code; a pending-intent alarm is
 * keyed by that intent id with the fixed reconciliation code; a carrier alarm is keyed by the
 * claimed episode attempt id with the fixed carrier code. Alarm identity is its own key, never the
 * intent's state.
 */
export type AlarmSource =
  | {
      readonly code: "HUMAN_ACTION_REQUIRED";
      readonly intentId: string;
      readonly reasonCode: CallerReasonCode;
    }
  | { readonly code: "PENDING_TOOL_CALL"; readonly intentId: string }
  | { readonly code: "CARRIER_UNAVAILABLE"; readonly attemptId: string };

/** The last row of a page; the next read continues strictly after it. */
export interface AlarmCursor {
  readonly createdAt: string;
  readonly alarmId: string;
}

/** One bounded page plus the cursor for the next, so every row stays discoverable. */
export interface AlarmPage {
  readonly alarms: readonly AlarmProjection[];
  readonly next: AlarmCursor | null;
}

export const DEFAULT_ALARM_READ_LIMIT = 50;
export const MAX_ALARM_READ_LIMIT = 200;

/** `node:sqlite` returns untyped rows; this shape is fixed by this module's own SQL. */
interface AlarmRow {
  readonly alarm_id: string;
  readonly factory_id: string;
  readonly alarm_type: AlarmType;
  readonly code: AlarmCode;
  readonly occurrence_id: string;
  readonly intent_id: string | null;
  readonly reason_code: ReasonCode;
  readonly state: AlarmState;
  readonly created_at: string;
  readonly acknowledged_at: string | null;
  readonly acknowledged_by: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS factory_alarm_log (
  alarm_id         TEXT PRIMARY KEY,
  factory_id       TEXT NOT NULL,
  alarm_type       TEXT NOT NULL CHECK (alarm_type = 'ESCALATE_ALARM'),
  code             TEXT NOT NULL CHECK (
    code IN ('HUMAN_ACTION_REQUIRED', 'CARRIER_UNAVAILABLE', 'PENDING_TOOL_CALL')
  ),
  occurrence_id    TEXT NOT NULL,
  intent_id        TEXT,
  reason_code      TEXT NOT NULL CHECK (
    reason_code IN (
      'ACTION_REQUIRED',
      'CLARIFICATION_REQUIRED',
      'REVIEW_REQUIRED',
      'BLOCKED',
      'OTHER',
      'CARRIER_UNAVAILABLE',
      'RECONCILIATION_REQUIRED'
    )
  ),
  state            TEXT NOT NULL CHECK (
    state IN ('open', 'acknowledged')
  ) DEFAULT 'open',
  created_at       TEXT NOT NULL,
  acknowledged_at  TEXT,
  acknowledged_by  TEXT,
  UNIQUE (factory_id, alarm_type, code, occurrence_id),
  -- The alarm code fixes which reason-code family the row may carry.
  CHECK (
    (code = 'HUMAN_ACTION_REQUIRED' AND reason_code IN (
      'ACTION_REQUIRED', 'CLARIFICATION_REQUIRED', 'REVIEW_REQUIRED', 'BLOCKED', 'OTHER'
    ))
    OR (code = 'CARRIER_UNAVAILABLE' AND reason_code = 'CARRIER_UNAVAILABLE')
    OR (code = 'PENDING_TOOL_CALL' AND reason_code = 'RECONCILIATION_REQUIRED')
  ),
  -- Only an action or pending alarm carries an intent; a carrier alarm has none.
  CHECK (code = 'CARRIER_UNAVAILABLE' OR intent_id IS NOT NULL),
  CHECK (code <> 'CARRIER_UNAVAILABLE' OR intent_id IS NULL),
  CHECK (
    (state = 'open' AND acknowledged_at IS NULL AND acknowledged_by IS NULL)
    OR (state = 'acknowledged' AND acknowledged_at IS NOT NULL AND acknowledged_by IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS factory_alarm_log_read
ON factory_alarm_log(factory_id, created_at, alarm_id);
`;

const COLUMNS =
  "alarm_id, factory_id, alarm_type, code, occurrence_id, intent_id, reason_code, state, created_at, acknowledged_at, acknowledged_by";

// A control character in an opaque id is untrusted input, not a regex mistake.
// oxlint-disable-next-line no-control-regex -- the boundary rejects exactly these code points
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

/** A closed input object: the exact keys are the whole contract, extra detail is refused. */
function exactKeys(value: unknown, allowed: readonly string[]): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === allowed.length && keys.every((key) => allowed.includes(key));
}

/**
 * The closed opaque-id rule for the alarm and intent ids this log writes, and for an alarm cursor a
 * reader re-certifies: 1–200 characters with no surrounding whitespace and no control characters.
 * The Hub's alarm route reuses it for `afterAlarmId`.
 */
export function isOpaqueId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 200 &&
    value === value.trim() &&
    !CONTROL_CHARS.test(value)
  );
}

function opaqueId(value: unknown, field: string): Result<string> {
  if (!isOpaqueId(value)) {
    return err("ALARM_INVALID", `${field} must be a non-empty opaque id`, { field });
  }
  return ok(value);
}

function sourceIdentity(source: AlarmSource): Result<{
  readonly code: AlarmCode;
  readonly occurrenceId: string;
  readonly intentId: string | null;
  readonly reasonCode: ReasonCode;
}> {
  if (source === null || typeof source !== "object") {
    return err("ALARM_INVALID", "Unknown alarm source", { field: "source" });
  }
  switch (source.code) {
    case "HUMAN_ACTION_REQUIRED": {
      if (!exactKeys(source, ["code", "intentId", "reasonCode"])) {
        return err("ALARM_INVALID", "An action alarm accepts code, intentId, and reasonCode only", {
          field: "source",
        });
      }
      const intentId = opaqueId(source.intentId, "intentId");
      if (!intentId.ok) return intentId;
      if (typeof source.reasonCode !== "string" || !CALLER_REASON_CODE_SET.has(source.reasonCode)) {
        return err("ALARM_INVALID", "reasonCode must be a caller-selectable reason code", {
          field: "reasonCode",
        });
      }
      return ok({
        code: source.code,
        occurrenceId: intentId.value,
        intentId: intentId.value,
        reasonCode: source.reasonCode as CallerReasonCode,
      });
    }
    case "PENDING_TOOL_CALL": {
      if (!exactKeys(source, ["code", "intentId"])) {
        return err("ALARM_INVALID", "A pending alarm accepts code and intentId only", {
          field: "source",
        });
      }
      const intentId = opaqueId(source.intentId, "intentId");
      if (!intentId.ok) return intentId;
      return ok({
        code: source.code,
        occurrenceId: intentId.value,
        intentId: intentId.value,
        reasonCode: "RECONCILIATION_REQUIRED",
      });
    }
    case "CARRIER_UNAVAILABLE": {
      if (!exactKeys(source, ["code", "attemptId"])) {
        return err("ALARM_INVALID", "A carrier alarm accepts code and attemptId only", {
          field: "source",
        });
      }
      const attemptId = opaqueId(source.attemptId, "attemptId");
      if (!attemptId.ok) return attemptId;
      return ok({
        code: source.code,
        occurrenceId: attemptId.value,
        intentId: null,
        reasonCode: "CARRIER_UNAVAILABLE",
      });
    }
    default:
      return err("ALARM_INVALID", "Unknown alarm source", { field: "code" });
  }
}

function toProjection(row: AlarmRow): AlarmProjection {
  return {
    alarmId: row.alarm_id,
    factoryId: row.factory_id as FactoryId,
    type: row.alarm_type,
    code: row.code,
    reasonCode: row.reason_code,
    message: ALARM_MESSAGES[row.reason_code],
    state: row.state,
    occurrenceId: row.occurrence_id,
    intentId: row.intent_id,
    createdAt: row.created_at,
    acknowledgedAt: row.acknowledged_at,
    acknowledgedBy: row.acknowledged_by,
  };
}

function findByKey(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  code: AlarmCode,
  occurrenceId: string,
): AlarmRow | undefined {
  return db.connection
    .prepare(
      `SELECT ${COLUMNS} FROM factory_alarm_log
       WHERE factory_id = ? AND alarm_type = 'ESCALATE_ALARM' AND code = ? AND occurrence_id = ?`,
    )
    .get(factoryId, code, occurrenceId) as unknown as AlarmRow | undefined;
}

/**
 * Reads the row one alarm key owns, without writing; the escalation core uses it to report a
 * redelivery or a pending intent from the durable record instead of replaying the write.
 */
export function findAlarm(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  code: AlarmCode,
  occurrenceId: string,
): AlarmProjection | null {
  const row = findByKey(db, factoryId, code, occurrenceId);
  return row === undefined ? null : toProjection(row);
}

/**
 * Adds the alarm table to a freshly opened notepad. The notepad owner calls this once per open, so
 * every reader and writer in every process sees the same schema beside `factory_intent_log`.
 */
export function ensureAlarmLogSchema(db: FactoryNotepadDb): void {
  db.connection.exec(SCHEMA);
}

/**
 * The claim an action alarm must still own inside its own write transaction: the exact intent, the
 * current token, and the pending row's resource. A fenced or stale owner creates no effect.
 */
export interface AlarmClaim {
  readonly intentId: string;
  readonly claimToken: string;
  readonly resourceRef: string;
}

/**
 * Appends one alarm and reports the row that owns its key. The duplicate check and the insert hold
 * the write lock together, so two processes racing one key record once; the same key with a
 * different reason code is refused and the original row is untouched. With a `claim`, the same
 * transaction re-verifies that the caller still owns the pending, unexpired intent.
 */
export function recordAlarm(
  db: FactoryNotepadDb,
  input: {
    readonly factoryId: FactoryId;
    readonly source: AlarmSource;
    readonly claim?: AlarmClaim;
  },
): Result<{ readonly outcome: "recorded" | "duplicate"; readonly alarm: AlarmProjection }> {
  if (
    !exactKeys(
      input,
      input.claim === undefined ? ["factoryId", "source"] : ["factoryId", "source", "claim"],
    )
  ) {
    return err("ALARM_INVALID", "The alarm input accepts factoryId, source, and claim only", { field: "input" });
  }
  const factoryId = opaqueId(input.factoryId, "factoryId");
  if (!factoryId.ok) return factoryId;
  const source = sourceIdentity(input.source);
  if (!source.ok) return source;

  const { code, occurrenceId, intentId, reasonCode } = source.value;

  let claim: AlarmClaim | undefined;
  if (input.claim !== undefined) {
    if (!exactKeys(input.claim, ["intentId", "claimToken", "resourceRef"])) {
      return err("ALARM_INVALID", "An alarm claim accepts intentId, claimToken, and resourceRef only", {
        field: "claim",
      });
    }
    const claimIntentId = opaqueId(input.claim.intentId, "claim.intentId");
    if (!claimIntentId.ok) return claimIntentId;
    const claimToken = opaqueId(input.claim.claimToken, "claim.claimToken");
    if (!claimToken.ok) return claimToken;
    const resourceRef = opaqueId(input.claim.resourceRef, "claim.resourceRef");
    if (!resourceRef.ok) return resourceRef;
    if (intentId === null || claimIntentId.value !== intentId) {
      return err("ALARM_INVALID", "The claim must own the alarm's intent", { field: "claim" });
    }
    claim = {
      intentId: claimIntentId.value,
      claimToken: claimToken.value,
      resourceRef: resourceRef.value,
    };
  }

  db.connection.exec("BEGIN IMMEDIATE");
  try {
    if (claim !== undefined) {
      const owner = db.connection
        .prepare(
          `SELECT state, claim_token, claim_expires_at, resource_ref
             FROM factory_intent_log WHERE intent_id = ?`,
        )
        .get(claim.intentId) as unknown as
        | {
            readonly state: string;
            readonly claim_token: string | null;
            readonly claim_expires_at: number | null;
            readonly resource_ref: string;
          }
        | undefined;
      if (
        owner === undefined ||
        owner.state !== "pending" ||
        owner.claim_token !== claim.claimToken ||
        owner.claim_expires_at === null ||
        owner.claim_expires_at <= Date.now() ||
        owner.resource_ref !== claim.resourceRef
      ) {
        db.connection.exec("COMMIT");
        return err("CLAIM_LOST", "The action alarm requires the current live claim", {
          intentId: claim.intentId,
        });
      }
    }

    const existing = findByKey(db, factoryId.value as FactoryId, code, occurrenceId);
    if (existing !== undefined) {
      db.connection.exec("COMMIT");
      const alarm = toProjection(existing);
      return existing.reason_code === reasonCode
        ? ok({ outcome: "duplicate", alarm })
        : err("ALARM_IDENTITY_CONFLICT", "That alarm key belongs to a different reason code", {
            alarmId: alarm.alarmId,
            code: alarm.code,
            occurrenceId: alarm.occurrenceId,
          });
    }

    const alarm: AlarmProjection = {
      alarmId: randomUUID(),
      factoryId: factoryId.value as FactoryId,
      type: "ESCALATE_ALARM",
      code,
      reasonCode,
      message: ALARM_MESSAGES[reasonCode],
      state: "open",
      occurrenceId,
      intentId,
      createdAt: new Date().toISOString(),
      acknowledgedAt: null,
      acknowledgedBy: null,
    };
    db.connection
      .prepare(`INSERT INTO factory_alarm_log (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        alarm.alarmId,
        alarm.factoryId,
        alarm.type,
        alarm.code,
        alarm.occurrenceId,
        alarm.intentId,
        alarm.reasonCode,
        alarm.state,
        alarm.createdAt,
        alarm.acknowledgedAt,
        alarm.acknowledgedBy,
      );
    db.connection.exec("COMMIT");
    return ok({ outcome: "recorded", alarm });
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

/** What one recovery attempt wrote, or why it wrote nothing. */
export type RecoveryMarkerOutcome =
  | { readonly outcome: "marker"; readonly alarm: AlarmProjection; readonly inserted: boolean }
  | { readonly outcome: "live" }
  | { readonly outcome: "settled" }
  | { readonly outcome: "expired" };

/**
 * Takes over a pending intent whose claim is absent or lapsed and writes its `PENDING_TOOL_CALL`
 * marker in one transaction. The deadline is re-read under the lock with the caller's clock: a wait
 * that spent the caller's budget rolls back with no takeover, no marker, and no recovery token left
 * behind. The settlement path passes its escalation clock (`Date.now` in production); an injected
 * clock makes this check testable.
 */
export function recordRecoveryMarker(
  db: FactoryNotepadDb,
  input: {
    readonly factoryId: FactoryId;
    readonly intentId: string;
    readonly deadlineMs: number;
  },
  now: () => number = Date.now,
): Result<RecoveryMarkerOutcome> {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const at = now();
    if (at >= input.deadlineMs) {
      db.connection.exec("ROLLBACK");
      return ok({ outcome: "expired" });
    }

    const owner = db.connection
      .prepare(`SELECT state, claim_expires_at FROM factory_intent_log WHERE intent_id = ?`)
      .get(input.intentId) as unknown as
      | { readonly state: string; readonly claim_expires_at: number | null }
      | undefined;
    if (owner === undefined) {
      db.connection.exec("ROLLBACK");
      return err("NOT_FOUND", "No intent with that id", { intentId: input.intentId });
    }
    if (owner.state !== "pending") {
      db.connection.exec("ROLLBACK");
      return ok({ outcome: "settled" });
    }
    if (owner.claim_expires_at !== null && owner.claim_expires_at > at) {
      db.connection.exec("ROLLBACK");
      return ok({ outcome: "live" });
    }

    // The conditional update is the takeover fence: only an absent or lapsed claim is replaced.
    const claimToken = randomUUID();
    const taken = db.connection
      .prepare(
        `UPDATE factory_intent_log SET claim_token = ?, claim_expires_at = ?
          WHERE intent_id = ? AND state = 'pending'
            AND (claim_expires_at IS NULL OR claim_expires_at <= ?)`,
      )
      .run(claimToken, at + INTENT_CLAIM_TTL_MS, input.intentId, at);
    if (taken.changes === 0) {
      db.connection.exec("ROLLBACK");
      return ok({ outcome: "live" });
    }

    const existing = findByKey(db, input.factoryId, "PENDING_TOOL_CALL", input.intentId);
    let alarm: AlarmProjection;
    const inserted = existing === undefined;
    if (existing !== undefined) {
      if (existing.intent_id !== input.intentId) {
        db.connection.exec("ROLLBACK");
        return err("ALARM_IDENTITY_CONFLICT", "That pending-alarm key belongs to another intent", {
          alarmId: existing.alarm_id,
        });
      }
      alarm = toProjection(existing);
    } else {
      alarm = {
        alarmId: randomUUID(),
        factoryId: input.factoryId,
        type: "ESCALATE_ALARM",
        code: "PENDING_TOOL_CALL",
        reasonCode: "RECONCILIATION_REQUIRED",
        message: ALARM_MESSAGES.RECONCILIATION_REQUIRED,
        state: "open",
        occurrenceId: input.intentId,
        intentId: input.intentId,
        createdAt: new Date().toISOString(),
        acknowledgedAt: null,
        acknowledgedBy: null,
      };
      db.connection
        .prepare(`INSERT INTO factory_alarm_log (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          alarm.alarmId,
          alarm.factoryId,
          alarm.type,
          alarm.code,
          alarm.occurrenceId,
          alarm.intentId,
          alarm.reasonCode,
          alarm.state,
          alarm.createdAt,
          alarm.acknowledgedAt,
          alarm.acknowledgedBy,
        );
    }

    // The recovery claim is consumed by the marker it wrote: no token outlives this transaction.
    db.connection
      .prepare(
        `UPDATE factory_intent_log SET claim_token = NULL, claim_expires_at = NULL
          WHERE intent_id = ? AND state = 'pending' AND claim_token = ?`,
      )
      .run(input.intentId, claimToken);
    db.connection.exec("COMMIT");
    return ok({ outcome: "marker", alarm, inserted });
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

/**
 * A bounded, `(createdAt, alarmId)`-stable page of one factory's alarms. `next` is the keyset cursor
 * for the following page (or null at the end), so a read can cross the page bound without skipping
 * a row; acknowledgement is by alarm id and never depends on the page position.
 */
export function listAlarms(
  db: FactoryNotepadDb,
  factoryId: FactoryId,
  options: { readonly limit?: number; readonly after?: AlarmCursor } = {},
): AlarmPage {
  const requested =
    options.limit === undefined || !Number.isFinite(options.limit)
      ? DEFAULT_ALARM_READ_LIMIT
      : Math.trunc(options.limit);
  const limit = Math.min(Math.max(1, requested), MAX_ALARM_READ_LIMIT);
  const after = options.after;
  const rows = (
    after === undefined
      ? db.connection
          .prepare(
            `SELECT ${COLUMNS} FROM factory_alarm_log
             WHERE factory_id = ? ORDER BY created_at, alarm_id LIMIT ?`,
          )
          .all(factoryId, limit + 1)
      : db.connection
          .prepare(
            `SELECT ${COLUMNS} FROM factory_alarm_log
             WHERE factory_id = ? AND (created_at > ? OR (created_at = ? AND alarm_id > ?))
             ORDER BY created_at, alarm_id LIMIT ?`,
          )
          .all(factoryId, after.createdAt, after.createdAt, after.alarmId, limit + 1)
  ) as unknown as AlarmRow[];
  const alarms = rows.slice(0, limit).map(toProjection);
  const last = alarms[alarms.length - 1];
  return {
    alarms,
    next: rows.length > limit && last !== undefined ? { createdAt: last.createdAt, alarmId: last.alarmId } : null,
  };
}

/**
 * `open -> acknowledged`, operator-only and idempotent. `operatorId` is the Hub's already validated
 * startup identity — never a request value — and the first acknowledgement fixes it and its time.
 * Nothing about the alarm, its intent, or any replay/sleep state changes.
 */
export function acknowledgeAlarm(
  db: FactoryNotepadDb,
  input: {
    readonly factoryId: FactoryId;
    readonly alarmId: string;
    readonly operatorId: string;
  },
): Result<AlarmProjection> {
  if (!exactKeys(input, ["factoryId", "alarmId", "operatorId"])) {
    return err("ALARM_INVALID", "The acknowledgement accepts factoryId, alarmId, and operatorId only", {
      field: "input",
    });
  }
  const factoryId = opaqueId(input.factoryId, "factoryId");
  if (!factoryId.ok) return factoryId;
  const alarmId = opaqueId(input.alarmId, "alarmId");
  if (!alarmId.ok) return alarmId;
  if (typeof input.operatorId !== "string" || !OPERATOR_ID_PATTERN.test(input.operatorId)) {
    return err("ALARM_INVALID", "operatorId must be the validated Hub operator id", {
      field: "operatorId",
    });
  }
  const operatorId = input.operatorId;

  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const row = db.connection
      .prepare(`SELECT ${COLUMNS} FROM factory_alarm_log WHERE alarm_id = ? AND factory_id = ?`)
      .get(alarmId.value, factoryId.value) as unknown as AlarmRow | undefined;
    if (row === undefined) {
      db.connection.exec("COMMIT");
      return err("NOT_FOUND", "No alarm with that id", { alarmId: alarmId.value });
    }

    const alarm = toProjection(row);
    if (alarm.state === "acknowledged") {
      db.connection.exec("COMMIT");
      return ok(alarm);
    }

    const acknowledgedAt = new Date().toISOString();
    db.connection
      .prepare(
        `UPDATE factory_alarm_log
         SET state = 'acknowledged', acknowledged_at = ?, acknowledged_by = ?
         WHERE alarm_id = ? AND factory_id = ? AND state = 'open'`,
      )
      .run(acknowledgedAt, operatorId, alarmId.value, factoryId.value);
    db.connection.exec("COMMIT");
    return ok({ ...alarm, state: "acknowledged", acknowledgedAt, acknowledgedBy: operatorId });
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}
