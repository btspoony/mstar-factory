/**
 * Legacy per-factory notepad intent log (`<factoryDir>/notepad.sqlite`, table `factory_intent_log`).
 *
 * Intent log contract: the Hub's single-writer `foreman_intents` table
 * (`packages/hub/src/foreman-intent.ts`) is the authoritative turn-intent log. `factory_intent_log`
 * is preserved unchanged for backwards compatibility until existing per-factory callers migrate.
 * Do not drop or alter this table's schema here; read-only reconciliation uses
 * `normalizeLegacyIntentRow` and `parseDispatchId` in `@mstar-factory/hub`.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { err, ok, type Result } from "../domain/errors.ts";
import type { CellId } from "../domain/ids.ts";
import type { StoreConnection, StoreOpener } from "./store-contract.ts";

export type IntentType =
  | "tool_call"
  | "create_worktree"
  | "spawn_hc_session"
  | "mindcore_settle"
  | "teardown_cell";

export type IntentState = "pending" | "committed" | "rolled_back";

export interface IntentRecord {
  readonly intentId: string;
  readonly cellId: CellId | null;
  readonly intentType: IntentType;
  readonly resourceRef: string;
  readonly idempotencyKey: string;
  readonly state: IntentState;
  readonly createdAt: string;
}

/** Opaque handle over the factory-owned `notepad.sqlite` file. */
export interface FactoryNotepadDb {
  readonly path: string;
  readonly connection: StoreConnection;
  close(): void;
}

/** The store returns untyped rows; this shape is fixed by this module's own SQL. */
interface IntentRow {
  readonly intent_id: string;
  readonly cell_id: string | null;
  readonly intent_type: IntentType;
  readonly resource_ref: string;
  readonly idempotency_key: string;
  readonly state: IntentState;
  readonly created_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS factory_intent_log (
  intent_id        TEXT PRIMARY KEY,
  cell_id          TEXT,
  claim_token      TEXT,
  claim_expires_at INTEGER,
  intent_type      TEXT NOT NULL CHECK (
    intent_type IN (
      'tool_call',
      'create_worktree',
      'spawn_hc_session',
      'mindcore_settle',
      'teardown_cell'
    )
  ),
  resource_ref     TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL UNIQUE,
  state            TEXT NOT NULL CHECK (
    state IN ('pending', 'committed', 'rolled_back')
  ) DEFAULT 'pending',
  created_at       TEXT NOT NULL,
  CHECK (cell_id IS NOT NULL OR intent_type = 'tool_call')
);

CREATE INDEX IF NOT EXISTS factory_intent_log_pending
ON factory_intent_log(state, created_at, intent_id)
WHERE state = 'pending';
`;

const COLUMNS =
  "intent_id, cell_id, intent_type, resource_ref, idempotency_key, state, created_at";

const BUSY_TIMEOUT_MS = 5_000;

/** Claim columns a notepad written before claims existed lacks; both are nullable additions. */
const CLAIM_COLUMNS = [
  ["claim_token", "TEXT"],
  ["claim_expires_at", "INTEGER"],
] as const;

/** The current column names of `factory_intent_log`; empty only if the table is somehow absent. */
function intentColumns(connection: StoreConnection): ReadonlySet<string> {
  const rows = connection.prepare("PRAGMA table_info('factory_intent_log')").all() as unknown as {
    readonly name: string;
  }[];
  return new Set(rows.map((row) => row.name));
}

/**
 * Adds the claim columns to an older notepad in place and gives its pending rows a fresh claim.
 * Existing rows survive because both columns are nullable, so no rebuild is needed. The backfill
 * runs only when this transaction actually adds a column: it keeps a pre-claim pending row from
 * being takeover-eligible the moment the columns appear, while an opener that finds the current
 * schema must not re-claim a row whose claim was released after migration. The transaction and its
 * under-lock recheck make concurrent first opens idempotent: a second process that waited on the
 * writer lock re-reads the columns and changes nothing.
 */
function upgradeIntentClaims(connection: StoreConnection): void {
  const present = intentColumns(connection);
  if (CLAIM_COLUMNS.every(([name]) => present.has(name))) return;
  connection.exec("BEGIN IMMEDIATE");
  try {
    const locked = intentColumns(connection);
    let added = false;
    for (const [name, type] of CLAIM_COLUMNS) {
      if (!locked.has(name)) {
        connection.exec(`ALTER TABLE factory_intent_log ADD COLUMN ${name} ${type}`);
        added = true;
      }
    }
    // Only the pre-claim -> current migration backfills; a later opener that finds the columns
    // already present leaves released claims for the recovery path to take over normally.
    if (added) {
      connection
        .prepare(
          `UPDATE factory_intent_log SET claim_token = ?, claim_expires_at = ?
            WHERE state = 'pending' AND claim_token IS NULL AND claim_expires_at IS NULL`,
        )
        .run(randomUUID(), Date.now() + INTENT_CLAIM_TTL_MS);
    }
    connection.exec("COMMIT");
  } catch (cause) {
    if (connection.isTransaction) connection.exec("ROLLBACK");
    throw cause;
  }
}

/**
 * Safety margin over one full busy-timeout wait: a stalled holder may spend the whole timeout on a
 * single protected write and still needs room to finish its remaining writes before it is fenced.
 */
const CLAIM_SAFETY_MARGIN_MS = 25_000;

/**
 * How long a pending claim stays valid: the 5 s protected busy timeout plus a 25 s margin, so an
 * owner stalled on a lock is never expired or fenced while its write may still legitimately wait.
 * Once it lapses, another process may fence the claim and reconcile the intent.
 */
export const INTENT_CLAIM_TTL_MS = BUSY_TIMEOUT_MS + CLAIM_SAFETY_MARGIN_MS;

/** Creates `<factoryDir>/notepad.sqlite`; the Hub-owned `hub-state.sqlite` is never touched. */
export function openFactoryNotepadDb(factoryDir: string, open: StoreOpener): FactoryNotepadDb {
  mkdirSync(factoryDir, { recursive: true });
  const path = join(factoryDir, "notepad.sqlite");
  const connection = open(path);
  try {
    connection.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    connection.exec("PRAGMA journal_mode = WAL");
    connection.exec(SCHEMA);
    upgradeIntentClaims(connection);
  } catch (cause) {
    // The caller gets no handle, so it cannot close this connection itself.
    connection.close();
    throw cause;
  }
  return { path, connection, close: () => connection.close() };
}

function toRecord(row: IntentRow): IntentRecord {
  return {
    intentId: row.intent_id,
    cellId: row.cell_id === null ? null : (row.cell_id as CellId),
    intentType: row.intent_type,
    resourceRef: row.resource_ref,
    idempotencyKey: row.idempotency_key,
    state: row.state,
    createdAt: row.created_at,
  };
}

function findByKey(db: FactoryNotepadDb, idempotencyKey: string): IntentRow | undefined {
  return db.connection
    .prepare(`SELECT ${COLUMNS} FROM factory_intent_log WHERE idempotency_key = ?`)
    .get(idempotencyKey) as unknown as IntentRow | undefined;
}

function findById(db: FactoryNotepadDb, intentId: string): IntentRow | undefined {
  return db.connection
    .prepare(`SELECT ${COLUMNS} FROM factory_intent_log WHERE intent_id = ?`)
    .get(intentId) as unknown as IntentRow | undefined;
}

/** Read-only same-key lookup, so a duplicate settles without entering a writer transaction. */
export function readIntentByKey(
  db: FactoryNotepadDb,
  idempotencyKey: string,
): IntentRecord | null {
  const row = findByKey(db, idempotencyKey);
  return row === undefined ? null : toRecord(row);
}

/** A freshly recorded intent is owned by the recording caller until the claim lapses. */
type RecordedIntent =
  | { readonly outcome: "recorded"; readonly intent: IntentRecord; readonly claimToken: string }
  | { readonly outcome: "duplicate"; readonly intent: IntentRecord };

/** The read-only state a waiting duplicate needs: no transaction, so no writer lock is taken. */
export interface IntentProbe {
  readonly intent: IntentRecord;
  readonly claimExpiresAt: number | null;
}

/** Reads one intent and its claim expiry without starting a transaction or taking a lock. */
export function probePendingIntent(db: FactoryNotepadDb, intentId: string): Result<IntentProbe> {
  const row = db.connection
    .prepare(
      `SELECT ${COLUMNS}, claim_expires_at FROM factory_intent_log WHERE intent_id = ?`,
    )
    .get(intentId) as unknown as (IntentRow & { readonly claim_expires_at: number | null }) | undefined;
  if (row === undefined) return err("NOT_FOUND", "No intent with that id", { intentId });
  return ok({ intent: toRecord(row), claimExpiresAt: row.claim_expires_at });
}

/**
 * Runs one write under the smaller of the configured per-write timeout and the caller's remaining
 * budget. A duplicate's deadline caps how long SQLite may wait for the writer lock, while no caller
 * (recovery included) may extend the 5 s bound a live claim is sized against.
 */
export function withBusyTimeout<T>(
  db: FactoryNotepadDb,
  busyTimeoutMs: number,
  run: () => T,
): T {
  const wait = Math.max(0, Math.min(BUSY_TIMEOUT_MS, Math.floor(busyTimeoutMs)));
  db.connection.exec(`PRAGMA busy_timeout = ${wait}`);
  try {
    return run();
  } finally {
    db.connection.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  }
}

/**
 * Commits a `pending` row before returning; the caller performs the side effect only after this
 * succeeds. The transaction holds the write lock, so the duplicate check and the insert cannot
 * interleave with another writer. The new row carries the caller's claim, so a concurrent same-key
 * caller can tell a live owner from an abandoned one.
 */
export function recordIntent(
  db: FactoryNotepadDb,
  input: {
    readonly cellId: CellId | null;
    readonly intentType: IntentType;
    readonly resourceRef: string;
    readonly idempotencyKey: string;
    /** Caps this insertion's writer-lock wait; omitted means the configured per-write timeout. */
    readonly busyTimeoutMs?: number;
    /**
     * Absolute duplicate deadline, re-read under the writer lock: a caller whose wait consumed the
     * remaining budget rolls back instead of inserting, claiming, or returning a late duplicate.
     */
    readonly deadline?: { readonly at: number; readonly now: () => number };
  },
): Result<RecordedIntent> {
  if (input.cellId === null && input.intentType !== "tool_call") {
    return err("INTENT_INVALID", "Only a factory-level tool_call may omit a cell", {
      intentType: input.intentType,
    });
  }

  const write = (): Result<RecordedIntent> => {
    db.connection.exec("BEGIN IMMEDIATE");
    try {
      // Fresh time under the lock: the acquisition may itself have spent the caller's budget.
      if (input.deadline !== undefined && input.deadline.now() >= input.deadline.at) {
        db.connection.exec("ROLLBACK");
        return err(
          "DEADLINE_EXPIRED",
          "The duplicate deadline passed before the intent could be recorded",
        );
      }
      const existing = findByKey(db, input.idempotencyKey);
      if (existing !== undefined) {
        db.connection.exec("COMMIT");
        const intent = toRecord(existing);
        const same =
          intent.intentType === input.intentType &&
          intent.cellId === input.cellId &&
          intent.resourceRef === input.resourceRef;
        return same
          ? ok({ outcome: "duplicate", intent })
          : err("INTENT_IDEMPOTENCY_CONFLICT", "That idempotency key belongs to another intent", {
              idempotencyKey: input.idempotencyKey,
              intentId: intent.intentId,
            });
      }

      const intent: IntentRecord = {
        intentId: randomUUID(),
        cellId: input.cellId,
        intentType: input.intentType,
        resourceRef: input.resourceRef,
        idempotencyKey: input.idempotencyKey,
        state: "pending",
        createdAt: new Date().toISOString(),
      };
      const claimToken = randomUUID();
      db.connection
        .prepare(
          `INSERT INTO factory_intent_log (${COLUMNS}, claim_token, claim_expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          intent.intentId,
          intent.cellId,
          intent.intentType,
          intent.resourceRef,
          intent.idempotencyKey,
          intent.state,
          intent.createdAt,
          claimToken,
          Date.now() + INTENT_CLAIM_TTL_MS,
        );
      db.connection.exec("COMMIT");
      return ok({ outcome: "recorded", intent, claimToken });
    } catch (cause) {
      if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
      throw cause;
    }
  };

  return input.busyTimeoutMs === undefined
    ? write()
    : withBusyTimeout(db, input.busyTimeoutMs, write);
}

export function listPendingIntents(
  db: FactoryNotepadDb,
  options: {
    readonly limit?: number;
    readonly after?: { readonly createdAt: string; readonly intentId: string };
  } = {},
): readonly IntentRecord[] {
  const { after, limit } = options;
  const keyset =
    after === undefined ? "" : "AND (created_at > ? OR (created_at = ? AND intent_id > ?))";
  const rows = db.connection
    .prepare(
      `SELECT ${COLUMNS} FROM factory_intent_log
       WHERE state = 'pending' ${keyset}
       ORDER BY created_at, intent_id${limit === undefined ? "" : " LIMIT ?"}`,
    )
    .all(
      ...(after === undefined ? [] : [after.createdAt, after.createdAt, after.intentId]),
      ...(limit === undefined ? [] : [limit]),
    ) as unknown as IntentRow[];
  return rows.map(toRecord);
}

/** Gives a pending intent back to the next observer; a failed release is covered by the expiry. */
export function releasePendingIntentClaim(
  db: FactoryNotepadDb,
  intentId: string,
  claimToken: string,
): void {
  db.connection
    .prepare(
      `UPDATE factory_intent_log SET claim_token = NULL, claim_expires_at = NULL
        WHERE intent_id = ? AND state = 'pending' AND claim_token = ?`,
    )
    .run(intentId, claimToken);
}

/**
 * Only the claim holder may finalize a pending row, and only while its claim is live. The token and
 * expiry check and the state change are one transaction, so a fenced owner cannot commit success
 * and the claim is consumed by the same write.
 */
function transition(
  db: FactoryNotepadDb,
  intentId: string,
  to: "committed" | "rolled_back",
  claimToken: string,
): Result<IntentRecord> {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const row = findById(db, intentId);
    if (row === undefined) {
      db.connection.exec("COMMIT");
      return err("NOT_FOUND", "No intent with that id", { intentId });
    }

    const intent = toRecord(row);
    // A retried terminal transition writes nothing and reports the row it already reached.
    if (intent.state === to) {
      db.connection.exec("COMMIT");
      return ok(intent);
    }
    if (intent.state !== "pending") {
      db.connection.exec("COMMIT");
      return err("INVALID_TRANSITION", "Only a pending intent can change state", {
        intentId,
        from: intent.state,
        to,
      });
    }

    const written = db.connection
      .prepare(
        `UPDATE factory_intent_log
            SET state = ?, claim_token = NULL, claim_expires_at = NULL
          WHERE intent_id = ? AND state = 'pending' AND claim_token = ? AND claim_expires_at > ?`,
      )
      .run(to, intentId, claimToken, Date.now());
    if (written.changes === 0) {
      db.connection.exec("COMMIT");
      return err("CLAIM_LOST", "The pending claim for this intent is no longer held", { intentId });
    }
    db.connection.exec("COMMIT");
    return ok({ ...intent, state: to });
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

export function markIntentCommitted(
  db: FactoryNotepadDb,
  intentId: string,
  claimToken: string,
): Result<IntentRecord> {
  return transition(db, intentId, "committed", claimToken);
}

export function markIntentRolledBack(
  db: FactoryNotepadDb,
  intentId: string,
  claimToken: string,
): Result<IntentRecord> {
  return transition(db, intentId, "rolled_back", claimToken);
}
