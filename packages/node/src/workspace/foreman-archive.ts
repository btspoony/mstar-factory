import { err, ok, type FactoryId, type Result } from "../domain/index.ts";
import type { LeaseDb } from "./lease.ts";

export type ArchiveKind = "event" | "reply" | "outcome";

export type EpisodeTransition = "opened" | "admitted" | "refused" | "sealed" | "reclaimed";

export interface WakeClaim {
  readonly factoryId: FactoryId;
  readonly wakeId: string;
  readonly identityVersion: number;
  readonly archiveAfter: number;
  readonly claimedAt: string;
}

export interface IdentityVersion {
  readonly factoryId: FactoryId;
  readonly version: number;
  readonly archiveAfter: number;
  readonly snapshot: string;
  readonly createdAt: string;
}

export interface ReplayProjection {
  readonly identity: IdentityVersion;
  readonly entries: readonly ArchiveEntry[];
}

/** `duplicate` acknowledges the stored claim: the caller must not start another attempt. */
export type WakeClaimResult =
  | { readonly outcome: "claimed"; readonly claim: WakeClaim }
  | { readonly outcome: "duplicate"; readonly claim: WakeClaim };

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

interface WakeClaimRow {
  readonly identity_version: number;
  readonly archive_after: number;
  readonly claimed_at: string;
}

interface IdentityRow {
  readonly version: number;
  readonly archive_after: number;
  readonly snapshot: string;
  readonly created_at: string;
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
  ["foreman_wake_claims", ["factory_id", "wake_id"]],
  ["foreman_identity_versions", ["factory_id", "version"]],
  ["foreman_episode_transitions", ["factory_id", "wake_id", "attempt", "step"]],
  ["foreman_archive", ["factory_id", "sequence"]],
] as const;

/**
 * History is never rewritten: an UPDATE, DELETE or same-key INSERT aborts, and a correction is a
 * new row. The insert guard is schema-local because `INSERT OR REPLACE` skips the delete trigger
 * unless `recursive_triggers` is on.
 */
const TRIGGERS = APPEND_ONLY_TABLES.map(([table, key]) => {
  const match = key.map((column) => `${column} = NEW.${column}`).join(" AND ");
  return `CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${match})
BEGIN SELECT RAISE(ABORT, '${table} is append-only'); END;
`;
}).join("");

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

/**
 * Deduplication and Identity freezing are one transaction: a retried wake sees the first
 * claim and its Identity version, and a duplicate writes nothing.
 */
export function claimWake(
  db: LeaseDb,
  input: { readonly factoryId: FactoryId; readonly wakeId: string; readonly snapshot: string },
): WakeClaimResult {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.connection
      .prepare(
        `SELECT c.identity_version, i.archive_after, c.claimed_at
         FROM foreman_wake_claims c
         JOIN foreman_identity_versions i
           ON i.factory_id = c.factory_id AND i.version = c.identity_version
         WHERE c.factory_id = ? AND c.wake_id = ?`,
      )
      .get(input.factoryId, input.wakeId) as unknown as WakeClaimRow | undefined;

    if (existing !== undefined) {
      db.connection.exec("ROLLBACK");
      return {
        outcome: "duplicate",
        claim: {
          factoryId: input.factoryId,
          wakeId: input.wakeId,
          identityVersion: existing.identity_version,
          archiveAfter: existing.archive_after,
          claimedAt: existing.claimed_at,
        },
      };
    }

    const version = db.connection
      .prepare(
        "SELECT COALESCE(MAX(version), 0) + 1 AS next FROM foreman_identity_versions WHERE factory_id = ?",
      )
      .get(input.factoryId) as unknown as NextSequenceRow;
    const mark = db.connection
      .prepare("SELECT COALESCE(MAX(sequence), 0) AS next FROM foreman_archive WHERE factory_id = ?")
      .get(input.factoryId) as unknown as NextSequenceRow;
    const claimedAt = new Date().toISOString();

    db.connection
      .prepare(
        "INSERT INTO foreman_identity_versions (factory_id, version, archive_after, snapshot, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.factoryId, version.next, mark.next, input.snapshot, claimedAt);
    db.connection
      .prepare(
        "INSERT INTO foreman_wake_claims (factory_id, wake_id, identity_version, claimed_at) VALUES (?, ?, ?, ?)",
      )
      .run(input.factoryId, input.wakeId, version.next, claimedAt);
    db.connection.exec("COMMIT");

    return {
      outcome: "claimed",
      claim: {
        factoryId: input.factoryId,
        wakeId: input.wakeId,
        identityVersion: version.next,
        archiveAfter: mark.next,
        claimedAt,
      },
    };
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

export function appendEpisodeTransition(
  db: LeaseDb,
  input: {
    readonly factoryId: FactoryId;
    readonly wakeId: string;
    readonly attempt: number;
    readonly transition: EpisodeTransition;
    readonly at: string;
  },
): { readonly step: number } {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const step = db.connection
      .prepare(
        "SELECT COALESCE(MAX(step), 0) + 1 AS next FROM foreman_episode_transitions WHERE factory_id = ? AND wake_id = ? AND attempt = ?",
      )
      .get(input.factoryId, input.wakeId, input.attempt) as unknown as NextSequenceRow;

    db.connection
      .prepare(
        "INSERT INTO foreman_episode_transitions (factory_id, wake_id, attempt, step, transition, at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(input.factoryId, input.wakeId, input.attempt, step.next, input.transition, input.at);
    db.connection.exec("COMMIT");

    return { step: step.next };
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

export function replayProjection(
  db: LeaseDb,
  input: {
    readonly factoryId: FactoryId;
    readonly identityVersion: number;
    readonly throughSequence: number;
  },
): Result<ReplayProjection> {
  const identity = db.connection
    .prepare(
      "SELECT version, archive_after, snapshot, created_at FROM foreman_identity_versions WHERE factory_id = ? AND version = ?",
    )
    .get(input.factoryId, input.identityVersion) as unknown as IdentityRow | undefined;

  if (identity === undefined) {
    return err(
      "NOT_FOUND",
      `identity version ${input.identityVersion} not found for ${input.factoryId}`,
      { factoryId: input.factoryId, identityVersion: input.identityVersion },
    );
  }

  const rows = db.connection
    .prepare(
      `SELECT ${COLUMNS} FROM foreman_archive WHERE factory_id = ? AND sequence > ? AND sequence <= ? ORDER BY sequence`,
    )
    .all(input.factoryId, identity.archive_after, input.throughSequence) as unknown as ArchiveRow[];

  return ok({
    identity: {
      factoryId: input.factoryId,
      version: identity.version,
      archiveAfter: identity.archive_after,
      snapshot: identity.snapshot,
      createdAt: identity.created_at,
    },
    entries: rows.map(toEntry),
  });
}
