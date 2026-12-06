import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { err, ok, type Result } from "../domain/errors.ts";
import type { CellId } from "../domain/ids.ts";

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
  readonly connection: DatabaseSync;
  close(): void;
}

/** `node:sqlite` returns untyped rows; this shape is fixed by this module's own SQL. */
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

/** Creates `<factoryDir>/notepad.sqlite`; the Hub-owned `hub-state.sqlite` is never touched. */
export function openFactoryNotepadDb(factoryDir: string): FactoryNotepadDb {
  mkdirSync(factoryDir, { recursive: true });
  const path = join(factoryDir, "notepad.sqlite");
  const connection = new DatabaseSync(path);
  try {
    connection.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    connection.exec("PRAGMA journal_mode = WAL");
    connection.exec(SCHEMA);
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

/**
 * Commits a `pending` row before returning; the caller performs the side effect only after this
 * succeeds. The transaction holds the write lock, so the duplicate check and the insert cannot
 * interleave with another writer.
 */
export function recordIntent(
  db: FactoryNotepadDb,
  input: {
    readonly cellId: CellId | null;
    readonly intentType: IntentType;
    readonly resourceRef: string;
    readonly idempotencyKey: string;
  },
): Result<{ readonly outcome: "recorded" | "duplicate"; readonly intent: IntentRecord }> {
  if (input.cellId === null && input.intentType !== "tool_call") {
    return err("INTENT_INVALID", "Only a factory-level tool_call may omit a cell", {
      intentType: input.intentType,
    });
  }

  db.connection.exec("BEGIN IMMEDIATE");
  try {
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
    db.connection
      .prepare(`INSERT INTO factory_intent_log (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        intent.intentId,
        intent.cellId,
        intent.intentType,
        intent.resourceRef,
        intent.idempotencyKey,
        intent.state,
        intent.createdAt,
      );
    db.connection.exec("COMMIT");
    return ok({ outcome: "recorded", intent });
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

export function listPendingIntents(db: FactoryNotepadDb): readonly IntentRecord[] {
  const rows = db.connection
    .prepare(
      `SELECT ${COLUMNS} FROM factory_intent_log
       WHERE state = 'pending' ORDER BY created_at, intent_id`,
    )
    .all() as unknown as IntentRow[];
  return rows.map(toRecord);
}

function transition(
  db: FactoryNotepadDb,
  intentId: string,
  to: "committed" | "rolled_back",
): Result<IntentRecord> {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const row = db.connection
      .prepare(`SELECT ${COLUMNS} FROM factory_intent_log WHERE intent_id = ?`)
      .get(intentId) as unknown as IntentRow | undefined;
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

    db.connection
      .prepare("UPDATE factory_intent_log SET state = ? WHERE intent_id = ?")
      .run(to, intentId);
    db.connection.exec("COMMIT");
    return ok({ ...intent, state: to });
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

export function markIntentCommitted(db: FactoryNotepadDb, intentId: string): Result<IntentRecord> {
  return transition(db, intentId, "committed");
}

export function markIntentRolledBack(db: FactoryNotepadDb, intentId: string): Result<IntentRecord> {
  return transition(db, intentId, "rolled_back");
}
