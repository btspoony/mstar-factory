import type { FactoryId } from "../domain/index.ts";
import type { LeaseDb } from "./lease.ts";

export type ArchiveKind = "event" | "reply" | "outcome";

export interface ArchiveEntry {
  readonly factoryId: FactoryId;
  readonly sequence: number;
  readonly wakeId: string;
  readonly attempt: number;
  readonly kind: ArchiveKind;
  readonly occurredAt: string;
  readonly text: string;
}

/** `node:sqlite` returns untyped rows; these shapes are fixed by this module's own SQL. */
interface ArchiveRow {
  readonly factory_id: string;
  readonly sequence: number;
  readonly wake_id: string;
  readonly attempt: number;
  readonly kind: ArchiveKind;
  readonly occurred_at: string;
  readonly text: string;
}

interface NextSequenceRow {
  readonly next: number;
}

const COLUMNS = "factory_id, sequence, wake_id, attempt, kind, occurred_at, text";

const TABLES = `
CREATE TABLE IF NOT EXISTS foreman_wake_claims (
  factory_id       TEXT NOT NULL,
  wake_id          TEXT NOT NULL,
  identity_version INTEGER NOT NULL,
  claimed_at       TEXT NOT NULL,
  PRIMARY KEY (factory_id, wake_id)
);
CREATE TABLE IF NOT EXISTS foreman_identity_versions (
  factory_id    TEXT NOT NULL,
  version       INTEGER NOT NULL,
  archive_after INTEGER NOT NULL,
  snapshot      TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (factory_id, version)
);
CREATE TABLE IF NOT EXISTS foreman_episode_transitions (
  factory_id TEXT NOT NULL,
  wake_id    TEXT NOT NULL,
  attempt    INTEGER NOT NULL,
  step       INTEGER NOT NULL,
  transition TEXT NOT NULL CHECK (transition IN ('opened', 'admitted', 'refused', 'sealed', 'reclaimed')),
  at         TEXT NOT NULL,
  PRIMARY KEY (factory_id, wake_id, attempt, step)
);
CREATE TABLE IF NOT EXISTS foreman_archive (
  factory_id TEXT NOT NULL,
  sequence   INTEGER NOT NULL,
  wake_id    TEXT NOT NULL,
  attempt    INTEGER NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('event', 'reply', 'outcome')),
  occurred_at TEXT NOT NULL,
  text       TEXT NOT NULL,
  PRIMARY KEY (factory_id, sequence)
);
`;

const APPEND_ONLY_TABLES = [
  "foreman_wake_claims",
  "foreman_identity_versions",
  "foreman_episode_transitions",
  "foreman_archive",
] as const;

/** History is never rewritten: an UPDATE or DELETE aborts, and a correction is a new row. */
const TRIGGERS = APPEND_ONLY_TABLES.map(
  (table) => `CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
`,
).join("");

export const FOREMAN_ARCHIVE_SCHEMA = `${TABLES}${TRIGGERS}`;

function toEntry(row: ArchiveRow): ArchiveEntry {
  return {
    factoryId: row.factory_id as FactoryId,
    sequence: row.sequence,
    wakeId: row.wake_id,
    attempt: row.attempt,
    kind: row.kind,
    occurredAt: row.occurred_at,
    text: row.text,
  };
}

/**
 * One `BEGIN IMMEDIATE` transaction: the sequence read and the INSERT commit together, so two
 * concurrent appends for one factory cannot both take the same number.
 */
export function appendArchiveEntry(
  db: LeaseDb,
  input: {
    readonly factoryId: FactoryId;
    readonly wakeId: string;
    readonly attempt: number;
    readonly kind: ArchiveKind;
    readonly occurredAt: string;
    readonly text: string;
  },
): ArchiveEntry {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const row = db.connection
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM foreman_archive WHERE factory_id = ?",
      )
      .get(input.factoryId) as unknown as NextSequenceRow;

    db.connection
      .prepare(`INSERT INTO foreman_archive (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.factoryId,
        row.next,
        input.wakeId,
        input.attempt,
        input.kind,
        input.occurredAt,
        input.text,
      );
    db.connection.exec("COMMIT");

    return {
      factoryId: input.factoryId,
      sequence: row.next,
      wakeId: input.wakeId,
      attempt: input.attempt,
      kind: input.kind,
      occurredAt: input.occurredAt,
      text: input.text,
    };
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

export function listArchiveEntries(db: LeaseDb, factoryId: FactoryId): readonly ArchiveEntry[] {
  const rows = db.connection
    .prepare(`SELECT ${COLUMNS} FROM foreman_archive WHERE factory_id = ? ORDER BY sequence`)
    .all(factoryId) as unknown as ArchiveRow[];
  return rows.map(toEntry);
}
