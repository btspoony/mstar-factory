import { createHash, randomUUID } from "node:crypto";
import { err, ok, type FactoryId, type Result } from "../domain/index.ts";
import type { FactoryNotepadDb } from "./intent-log.ts";

export type AlarmType = "ESCALATE_ALARM";

export type AlarmCode = "HUMAN_ACTION_REQUIRED" | "CARRIER_UNAVAILABLE" | "PENDING_TOOL_CALL";

export type AlarmState = "open" | "acknowledged";

/**
 * The only alarm shape that crosses a boundary. The row keeps a digest and these fields; the
 * projection is what an operator read, a bus event, or a tool result may carry.
 */
export interface AlarmProjection {
  readonly alarmId: string;
  readonly factoryId: FactoryId;
  readonly type: AlarmType;
  readonly code: AlarmCode;
  readonly state: AlarmState;
  readonly summary: string;
  readonly occurrenceId: string;
  readonly intentId: string | null;
  readonly createdAt: string;
  readonly acknowledgedAt: string | null;
  readonly acknowledgedBy: string | null;
}

/**
 * The alarm's source identity decides its occurrence id: an action or pending alarm is keyed by
 * its intent id, a carrier alarm by the claimed episode attempt id. Alarm identity is still its
 * own `(factoryId, type, code, occurrenceId)` key, never the intent's state.
 */
export type AlarmSource =
  | { readonly code: "HUMAN_ACTION_REQUIRED"; readonly intentId: string }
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

export const MAX_ALARM_SUMMARY_CODE_POINTS = 500;
export const MAX_ACKNOWLEDGED_BY_CODE_POINTS = 128;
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
  readonly source_digest: string;
  readonly state: AlarmState;
  readonly summary: string;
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
  source_digest    TEXT NOT NULL,
  state            TEXT NOT NULL CHECK (
    state IN ('open', 'acknowledged')
  ) DEFAULT 'open',
  summary          TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  acknowledged_at  TEXT,
  acknowledged_by  TEXT,
  UNIQUE (factory_id, alarm_type, code, occurrence_id),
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
  "alarm_id, factory_id, alarm_type, code, occurrence_id, intent_id, source_digest, state, summary, created_at, acknowledged_at, acknowledged_by";

/** Credential shapes that must never persist in an alarm summary or actor. */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /Bearer\s+\S+/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
];

/** `password=short` is a secret too: value length does not make a credential safe. */
const SECRET_PAIR =
  /(\b(?:api[_-]?key|access[_-]?key|client[_-]?secret|token|secret|password|passwd|pwd)\b\s*["']?\s*[:=]\s*["']?)([^\s"']+)/gi;

const URL_SHAPE = /\bhttps?:\/\/[^\s"'<>]+/g;

/**
 * An absolute or drive-letter path, plus the whitespace-separated fragments that continue it
 * (`/Users/alice/private notes.txt` is one path whose directory name contains a space).
 */
const ABSOLUTE_PATH = /(^|[\s"'(=:])((?:\/(?!\/)|[A-Za-z]:\\|\.{1,2}[\\/])\S*)((?:[ \t]+\S*[./\\]\S+)*)/g;

/** A token that may be a relative path: one or more separators between path-like segments. */
const RELATIVE_PATH = /(^|[\s"'(=:])(\S*[\\/]\S*)/g;

// A control character in an opaque id or a summary is untrusted input, not a regex mistake.
// oxlint-disable-next-line no-control-regex -- the boundary rejects exactly these code points
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

/** One-line, shape-redacted text: the alarm boundary for every free-text field it persists. */
function redactAlarmText(text: string): string {
  // oxlint-disable-next-line no-control-regex -- a persisted summary is one printable line
  let result = text.replace(/[\u0000-\u001F\u007F]/g, " ");
  result = result.replace(URL_SHAPE, "[redacted]");
  result = result.replace(ABSOLUTE_PATH, "$1[redacted]");
  result = result.replace(RELATIVE_PATH, (match, lead: string, token: string) => {
    if (token.includes("://")) return match;
    const segments = token.split(/[\\/]/);
    const segmentsOk = segments.every((segment) => /^[A-Za-z0-9_.-]+$/.test(segment));
    const separators = segments.length - 1;
    const looksLikeFile = /\.[A-Za-z0-9]{1,8}[.,;:!?)\]]*$/.test(token);
    // `and/or` stays prose; a path-like token, a dotted file, or an unusual segment never does.
    return separators >= 2 || looksLikeFile || !segmentsOk ? `${lead}[redacted]` : match;
  });
  for (const shape of CREDENTIAL_SHAPES) result = result.replace(shape, "[redacted]");
  result = result.replace(SECRET_PAIR, "$1[redacted]");
  return result.replace(/\s+/g, " ").trim();
}

function digestOf(fields: readonly (string | null)[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

function opaqueId(value: unknown, field: string): Result<string> {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 200 ||
    value !== value.trim() ||
    CONTROL_CHARS.test(value)
  ) {
    return err("ALARM_INVALID", `${field} must be a non-empty opaque id`, { field });
  }
  return ok(value);
}

function boundedText(value: unknown, field: string, max: number): Result<string> {
  if (typeof value !== "string") {
    return err("ALARM_INVALID", `${field} must be a string`, { field });
  }
  const redacted = redactAlarmText(value);
  const length = [...redacted].length;
  if (length === 0 || length > max) {
    return err("ALARM_INVALID", `${field} must be 1-${max} code points after redaction`, { field });
  }
  return ok(redacted);
}

function sourceIdentity(source: AlarmSource): Result<{
  readonly code: AlarmCode;
  readonly occurrenceId: string;
  readonly intentId: string | null;
}> {
  switch (source?.code) {
    case "HUMAN_ACTION_REQUIRED":
    case "PENDING_TOOL_CALL": {
      const intentId = opaqueId(source.intentId, "intentId");
      if (!intentId.ok) return intentId;
      return ok({ code: source.code, occurrenceId: intentId.value, intentId: intentId.value });
    }
    case "CARRIER_UNAVAILABLE": {
      const attemptId = opaqueId(source.attemptId, "attemptId");
      if (!attemptId.ok) return attemptId;
      return ok({ code: source.code, occurrenceId: attemptId.value, intentId: null });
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
    state: row.state,
    summary: row.summary,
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
 * Adds the alarm table to a freshly opened notepad. The notepad owner calls this once per open, so
 * every reader and writer in every process sees the same schema beside `factory_intent_log`.
 */
export function ensureAlarmLogSchema(db: FactoryNotepadDb): void {
  db.connection.exec(SCHEMA);
}

/**
 * Appends one alarm and reports the row that owns its key. The duplicate check and the insert hold
 * the write lock together, so two processes racing one key record once; a changed payload under
 * that key is refused and the original row is untouched.
 */
export function recordAlarm(
  db: FactoryNotepadDb,
  input: {
    readonly factoryId: FactoryId;
    readonly source: AlarmSource;
    readonly summary: string;
  },
): Result<{ readonly outcome: "recorded" | "duplicate"; readonly alarm: AlarmProjection }> {
  const factoryId = opaqueId(input.factoryId, "factoryId");
  if (!factoryId.ok) return factoryId;
  const source = sourceIdentity(input.source);
  if (!source.ok) return source;
  const summary = boundedText(input.summary, "summary", MAX_ALARM_SUMMARY_CODE_POINTS);
  if (!summary.ok) return summary;

  const { code, occurrenceId, intentId } = source.value;
  const digest = digestOf(["ESCALATE_ALARM", code, occurrenceId, intentId, summary.value]);

  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const existing = findByKey(db, factoryId.value as FactoryId, code, occurrenceId);
    if (existing !== undefined) {
      db.connection.exec("COMMIT");
      const alarm = toProjection(existing);
      return existing.source_digest === digest
        ? ok({ outcome: "duplicate", alarm })
        : err("ALARM_IDENTITY_CONFLICT", "That alarm key belongs to a different alarm", {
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
      state: "open",
      summary: summary.value,
      occurrenceId,
      intentId,
      createdAt: new Date().toISOString(),
      acknowledgedAt: null,
      acknowledgedBy: null,
    };
    db.connection
      .prepare(`INSERT INTO factory_alarm_log (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        alarm.alarmId,
        alarm.factoryId,
        alarm.type,
        alarm.code,
        alarm.occurrenceId,
        alarm.intentId,
        digest,
        alarm.state,
        alarm.summary,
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
 * `open -> acknowledged`, operator-only and idempotent: the first acknowledgement fixes the actor
 * and time, and nothing else about the alarm, its intent, or any replay/sleep state changes.
 */
export function acknowledgeAlarm(
  db: FactoryNotepadDb,
  input: {
    readonly factoryId: FactoryId;
    readonly alarmId: string;
    readonly actor: string;
  },
): Result<AlarmProjection> {
  const factoryId = opaqueId(input.factoryId, "factoryId");
  if (!factoryId.ok) return factoryId;
  const alarmId = opaqueId(input.alarmId, "alarmId");
  if (!alarmId.ok) return alarmId;
  const actor = boundedText(input.actor, "actor", MAX_ACKNOWLEDGED_BY_CODE_POINTS);
  if (!actor.ok) return actor;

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
      .run(acknowledgedAt, actor.value, alarmId.value, factoryId.value);
    db.connection.exec("COMMIT");
    return ok({ ...alarm, state: "acknowledged", acknowledgedAt, acknowledgedBy: actor.value });
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}
