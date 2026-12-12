import { err, ok, type FactoryId, type Result } from "../domain/index.ts";
import type { LeaseDb } from "./lease.ts";

export type ArchiveKind = "event" | "reply" | "outcome" | "human";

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

export interface HumanTurnClaim {
  readonly factoryId: FactoryId;
  readonly turnId: string;
  readonly episodeId: string;
  readonly humanSequence: number;
  /** The turn's ordinal in its episode, as written to the row's `attempt`: 1 for the first human turn. */
  readonly ordinal: number;
  readonly claimedAt: string;
}

/** `duplicate` carries the first claim, so a redelivered turn reconciles to its stored row. */
export type HumanTurnClaimResult =
  | { readonly outcome: "claimed"; readonly claim: HumanTurnClaim }
  | { readonly outcome: "duplicate"; readonly claim: HumanTurnClaim };

export interface EpisodeRecord {
  readonly factoryId: FactoryId;
  readonly episodeId: string;
  readonly identityVersion: number;
  readonly archiveAfter: number;
  readonly openedAt: string;
}

export interface ArchiveEntry {
  readonly factoryId: FactoryId;
  readonly sequence: number;
  readonly wakeId: string;
  readonly attempt: number;
  readonly kind: ArchiveKind;
  readonly occurredAt: string;
  readonly text: string;
}

/** The store returns untyped rows; these shapes are fixed by this module's own SQL. */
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

interface HumanTurnClaimRow {
  readonly factory_id: string;
  readonly turn_id: string;
  readonly episode_id: string;
  readonly human_sequence: number;
  readonly attempt: number;
  readonly claimed_at: string;
}

interface OpenEpisodeRow {
  readonly factory_id: string;
  readonly episode_id: string;
  readonly identity_version: number;
  readonly archive_after: number;
  readonly opened_at: string;
  readonly pgid: number | null;
}

const COLUMNS = "factory_id, sequence, wake_id, attempt, kind, occurred_at, text";

/** Shared by the table's own DDL and the pre-`human` upgrade, so the two shapes cannot drift. */
const ARCHIVE_COLUMN_DDL = `
  factory_id  TEXT NOT NULL,
  sequence    INTEGER NOT NULL,
  wake_id     TEXT NOT NULL,
  attempt     INTEGER NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('event', 'reply', 'outcome', 'human')),
  occurred_at TEXT NOT NULL,
  text        TEXT NOT NULL,
  PRIMARY KEY (factory_id, sequence)
`;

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
CREATE TABLE IF NOT EXISTS foreman_archive (${ARCHIVE_COLUMN_DDL});
CREATE TABLE IF NOT EXISTS foreman_turn_claims (
  factory_id     TEXT NOT NULL,
  turn_id        TEXT NOT NULL,
  episode_id     TEXT NOT NULL,
  human_sequence INTEGER NOT NULL,
  claimed_at     TEXT NOT NULL,
  PRIMARY KEY (factory_id, turn_id)
);
CREATE TABLE IF NOT EXISTS foreman_episode_processes (
  factory_id  TEXT NOT NULL,
  episode_id  TEXT NOT NULL,
  pgid        INTEGER NOT NULL,
  launched_at TEXT NOT NULL,
  PRIMARY KEY (factory_id, episode_id)
);
CREATE TABLE IF NOT EXISTS foreman_model_calls (
  factory_id         TEXT NOT NULL,
  episode_id         TEXT NOT NULL,
  turn_id            TEXT NOT NULL,
  call_index         INTEGER NOT NULL,
  input_tokens       INTEGER,
  cache_read_tokens  INTEGER,
  cache_write_tokens INTEGER,
  output_tokens      INTEGER,
  recorded_at        TEXT NOT NULL,
  PRIMARY KEY (factory_id, episode_id, turn_id, call_index)
);
`;

const APPEND_ONLY_TABLES = [
  ["foreman_wake_claims", ["factory_id", "wake_id"]],
  ["foreman_identity_versions", ["factory_id", "version"]],
  ["foreman_episode_transitions", ["factory_id", "wake_id", "attempt", "step"]],
  ["foreman_archive", ["factory_id", "sequence"]],
  ["foreman_turn_claims", ["factory_id", "turn_id"]],
  ["foreman_episode_processes", ["factory_id", "episode_id"]],
  ["foreman_model_calls", ["factory_id", "episode_id", "turn_id", "call_index"]],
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

/**
 * An Archive written before `human` keeps its rows, sequences and order through one rebuild: the
 * current table is created beside it, every row is copied and the old table is dropped and
 * renamed inside a single transaction, so a failure leaves the old table exactly as it was.
 */
export function migrateForemanArchive(db: LeaseDb): void {
  const table = db.connection
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'foreman_archive'")
    .get() as unknown as { readonly sql: string } | undefined;
  if (table === undefined || /\bhuman\b/u.test(table.sql)) return;

  const connection = db.connection;
  connection.exec("BEGIN IMMEDIATE");
  try {
    connection.exec(`
      CREATE TABLE foreman_archive_upgraded (${ARCHIVE_COLUMN_DDL});
      INSERT INTO foreman_archive_upgraded (${COLUMNS})
        SELECT ${COLUMNS} FROM foreman_archive ORDER BY sequence;
      DROP TABLE foreman_archive;
      ALTER TABLE foreman_archive_upgraded RENAME TO foreman_archive;
    `);
    // The drop took the old table's triggers with it; the current set goes back in the same transaction.
    connection.exec(FOREMAN_ARCHIVE_SCHEMA);
    connection.exec("COMMIT");
  } catch (cause) {
    if (connection.isTransaction) connection.exec("ROLLBACK");
    throw cause;
  }
}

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

/**
 * Writes several rows for one attempt in a single transaction, in the given order: a partial reply
 * and the aborted outcome it explains become durable together, so a crash cannot leave a reply row
 * that reads as a completed answer.
 */
export function appendArchiveEntries(
  db: LeaseDb,
  inputs: readonly {
    readonly factoryId: FactoryId;
    readonly wakeId: string;
    readonly attempt: number;
    readonly kind: ArchiveKind;
    readonly occurredAt: string;
    readonly text: string;
  }[],
): readonly ArchiveEntry[] {
  if (inputs.length === 0) return [];
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const written: ArchiveEntry[] = [];
    for (const input of inputs) {
      const row = db.connection
        .prepare(
          "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM foreman_archive WHERE factory_id = ?",
        )
        .get(input.factoryId) as unknown as NextSequenceRow;
      db.connection
        .prepare(`INSERT INTO foreman_archive (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(input.factoryId, row.next, input.wakeId, input.attempt, input.kind, input.occurredAt, input.text);
      written.push({
        factoryId: input.factoryId,
        sequence: row.next,
        wakeId: input.wakeId,
        attempt: input.attempt,
        kind: input.kind,
        occurredAt: input.occurredAt,
        text: input.text,
      });
    }
    db.connection.exec("COMMIT");
    return written;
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

/** One episode's rows in `sequence` order, without reading the factory's other episodes. */
export function listEpisodeEntries(
  db: LeaseDb,
  factoryId: FactoryId,
  episodeId: string,
): readonly ArchiveEntry[] {
  const rows = db.connection
    .prepare(
      `SELECT ${COLUMNS} FROM foreman_archive
       WHERE factory_id = ? AND wake_id = ? ORDER BY sequence`,
    )
    .all(factoryId, episodeId) as unknown as ArchiveRow[];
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

function toClaim(row: HumanTurnClaimRow): HumanTurnClaim {
  return {
    factoryId: row.factory_id as FactoryId,
    turnId: row.turn_id,
    episodeId: row.episode_id,
    humanSequence: row.human_sequence,
    ordinal: row.attempt,
    claimedAt: row.claimed_at,
  };
}

/**
 * The claim and its `human` row are one `BEGIN IMMEDIATE`: a redelivered `turnId` sees the stored
 * claim and writes nothing, and a failed insert leaves neither row. `text` is written as supplied;
 * the Hub screens and marker-neutralizes it before this call.
 */
export function claimHumanTurn(
  db: LeaseDb,
  input: {
    readonly factoryId: FactoryId;
    readonly turnId: string;
    readonly episodeId: string;
    readonly occurredAt: string;
    readonly text: string;
  },
): HumanTurnClaimResult {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.connection
      .prepare(
        `SELECT c.factory_id, c.turn_id, c.episode_id, c.human_sequence, a.attempt, c.claimed_at
         FROM foreman_turn_claims c
         JOIN foreman_archive a ON a.factory_id = c.factory_id AND a.sequence = c.human_sequence
         WHERE c.factory_id = ? AND c.turn_id = ?`,
      )
      .get(input.factoryId, input.turnId) as unknown as HumanTurnClaimRow | undefined;

    if (existing !== undefined) {
      db.connection.exec("ROLLBACK");
      return { outcome: "duplicate", claim: toClaim(existing) };
    }

    const sequence = db.connection
      .prepare(
        "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM foreman_archive WHERE factory_id = ?",
      )
      .get(input.factoryId) as unknown as NextSequenceRow;
    // `attempt` is the turn's ordinal in its episode: 1 for the first human turn.
    const prior = db.connection
      .prepare(
        "SELECT COUNT(*) AS rows FROM foreman_archive WHERE factory_id = ? AND wake_id = ? AND kind = 'human'",
      )
      .get(input.factoryId, input.episodeId) as unknown as { readonly rows: number };

    db.connection
      .prepare(
        `INSERT INTO foreman_archive (${COLUMNS}) VALUES (?, ?, ?, ?, 'human', ?, ?)`,
      )
      .run(
        input.factoryId,
        sequence.next,
        input.episodeId,
        prior.rows + 1,
        input.occurredAt,
        input.text,
      );
    db.connection
      .prepare(
        "INSERT INTO foreman_turn_claims (factory_id, turn_id, episode_id, human_sequence, claimed_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.factoryId, input.turnId, input.episodeId, sequence.next, input.occurredAt);
    db.connection.exec("COMMIT");

    return {
      outcome: "claimed",
      claim: {
        factoryId: input.factoryId,
        turnId: input.turnId,
        episodeId: input.episodeId,
        humanSequence: sequence.next,
        ordinal: prior.rows + 1,
        claimedAt: input.occurredAt,
      },
    };
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

export function findHumanTurn(
  db: LeaseDb,
  input: { readonly factoryId: FactoryId; readonly turnId: string },
): HumanTurnClaim | undefined {
  const row = db.connection
    .prepare(
      `SELECT c.factory_id, c.turn_id, c.episode_id, c.human_sequence, a.attempt, c.claimed_at
       FROM foreman_turn_claims c
       JOIN foreman_archive a ON a.factory_id = c.factory_id AND a.sequence = c.human_sequence
       WHERE c.factory_id = ? AND c.turn_id = ?`,
    )
    .get(input.factoryId, input.turnId) as unknown as HumanTurnClaimRow | undefined;
  return row === undefined ? undefined : toClaim(row);
}

/**
 * Identity versions are paired with their episode by the open instant, so each open takes one
 * strictly after every recorded version; two opens cannot share it.
 */
function nextOpenedAt(db: LeaseDb, factoryId: FactoryId): string {
  const last = db.connection
    .prepare(
      "SELECT MAX(created_at) AS last FROM foreman_identity_versions WHERE factory_id = ?",
    )
    .get(factoryId) as unknown as { readonly last: string | null };
  return new Date(Math.max(Date.now(), last.last === null ? 0 : Date.parse(last.last) + 1)).toISOString();
}

/** One `BEGIN IMMEDIATE`: the frozen Identity version and the episode's `opened` transition. */
export function openEpisode(
  db: LeaseDb,
  input: { readonly factoryId: FactoryId; readonly episodeId: string; readonly snapshot: string },
): EpisodeRecord {
  db.connection.exec("BEGIN IMMEDIATE");
  try {
    const version = db.connection
      .prepare(
        "SELECT COALESCE(MAX(version), 0) + 1 AS next FROM foreman_identity_versions WHERE factory_id = ?",
      )
      .get(input.factoryId) as unknown as NextSequenceRow;
    const mark = db.connection
      .prepare("SELECT COALESCE(MAX(sequence), 0) AS next FROM foreman_archive WHERE factory_id = ?")
      .get(input.factoryId) as unknown as NextSequenceRow;
    const openedAt = nextOpenedAt(db, input.factoryId);

    db.connection
      .prepare(
        "INSERT INTO foreman_identity_versions (factory_id, version, archive_after, snapshot, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(input.factoryId, version.next, mark.next, input.snapshot, openedAt);
    db.connection
      .prepare(
        "INSERT INTO foreman_episode_transitions (factory_id, wake_id, attempt, step, transition, at) VALUES (?, ?, 0, 1, 'opened', ?)",
      )
      .run(input.factoryId, input.episodeId, openedAt);
    db.connection.exec("COMMIT");

    return {
      factoryId: input.factoryId,
      episodeId: input.episodeId,
      identityVersion: version.next,
      archiveAfter: mark.next,
      openedAt,
    };
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    throw cause;
  }
}

/** The launched tree's pgid, written once; restart accounting reads it back. */
export function recordEpisodeProcess(
  db: LeaseDb,
  input: { readonly factoryId: FactoryId; readonly episodeId: string; readonly pgid: number },
): void {
  db.connection
    .prepare(
      "INSERT INTO foreman_episode_processes (factory_id, episode_id, pgid, launched_at) VALUES (?, ?, ?, ?)",
    )
    .run(input.factoryId, input.episodeId, input.pgid, new Date().toISOString());
}

/** Every factory with an episode row, in id order: the restart gate's candidate list. */
export function listRecordedFactories(db: LeaseDb): readonly FactoryId[] {
  const rows = db.connection
    .prepare("SELECT DISTINCT factory_id FROM foreman_episode_transitions ORDER BY factory_id")
    .all() as unknown as { readonly factory_id: string }[];
  return rows.map((row) => row.factory_id as FactoryId);
}

/** Every resident episode with `opened` and no `reclaimed`, each with its recorded pgid or `null`. */
export function listOpenEpisodes(
  db: LeaseDb,
  factoryId: FactoryId,
): readonly (EpisodeRecord & { readonly pgid: number | null })[] {
  const rows = db.connection
    .prepare(
      `SELECT t.factory_id, t.wake_id AS episode_id, i.version AS identity_version,
              i.archive_after, t.at AS opened_at, p.pgid
       FROM foreman_episode_transitions t
       JOIN foreman_identity_versions i
         ON i.factory_id = t.factory_id
        AND i.version = (
          SELECT MIN(i2.version) FROM foreman_identity_versions i2
          WHERE i2.factory_id = t.factory_id AND i2.created_at = t.at
        )
       LEFT JOIN foreman_episode_processes p
         ON p.factory_id = t.factory_id AND p.episode_id = t.wake_id
       WHERE t.factory_id = ? AND t.attempt = 0 AND t.transition = 'opened'
         AND NOT EXISTS (
           SELECT 1 FROM foreman_episode_transitions r
           WHERE r.factory_id = t.factory_id AND r.wake_id = t.wake_id AND r.transition = 'reclaimed'
         )
       ORDER BY t.at, t.wake_id`,
    )
    .all(factoryId) as unknown as OpenEpisodeRow[];
  return rows.map((row) => ({
    factoryId: row.factory_id as FactoryId,
    episodeId: row.episode_id,
    identityVersion: row.identity_version,
    archiveAfter: row.archive_after,
    openedAt: row.opened_at,
    pgid: row.pgid,
  }));
}

/** An absent count is stored as NULL, never as zero; a reported one is its number. */
export function appendModelCall(
  db: LeaseDb,
  input: {
    readonly factoryId: FactoryId;
    readonly episodeId: string;
    readonly turnId: string;
    readonly callIndex: number;
    readonly inputTokens: number | null;
    readonly cacheReadTokens: number | null;
    readonly cacheWriteTokens: number | null;
    readonly outputTokens: number | null;
  },
): void {
  db.connection
    .prepare(
      `INSERT INTO foreman_model_calls
         (factory_id, episode_id, turn_id, call_index, input_tokens, cache_read_tokens,
          cache_write_tokens, output_tokens, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.factoryId,
      input.episodeId,
      input.turnId,
      input.callIndex,
      input.inputTokens,
      input.cacheReadTokens,
      input.cacheWriteTokens,
      input.outputTokens,
      new Date().toISOString(),
    );
}

/**
 * Whole rows before `beforeSequence`, newest first under `byteBudget`, returned oldest first.
 *
 * The recursion starts at the newest eligible row and steps one row older at a time through the
 * primary-key index, carrying the running UTF-8 byte total; the step that would cross the budget
 * produces no row, so the recursion ends there and no older row is read. A zero or negative budget
 * admits nothing, not even a row whose text is empty.
 */
export function listArchiveTail(
  db: LeaseDb,
  input: { readonly factoryId: FactoryId; readonly beforeSequence: number; readonly byteBudget: number },
): readonly ArchiveEntry[] {
  if (input.byteBudget <= 0) return [];

  const rows = db.connection
    .prepare(
      `WITH RECURSIVE tail(factory_id, sequence, wake_id, attempt, kind, occurred_at, text, bytes) AS (
         SELECT factory_id, sequence, wake_id, attempt, kind, occurred_at, text,
                length(CAST(text AS BLOB))
         FROM foreman_archive
         WHERE factory_id = ?1 AND sequence = (
           SELECT MAX(sequence) FROM foreman_archive WHERE factory_id = ?1 AND sequence < ?2
         )
           AND length(CAST(text AS BLOB)) <= ?3
         UNION ALL
         SELECT older.factory_id, older.sequence, older.wake_id, older.attempt, older.kind,
                older.occurred_at, older.text, tail.bytes + length(CAST(older.text AS BLOB))
         FROM tail
         JOIN foreman_archive AS older
           ON older.factory_id = ?1
          AND older.sequence = (
            SELECT MAX(sequence) FROM foreman_archive WHERE factory_id = ?1 AND sequence < tail.sequence
          )
         WHERE tail.bytes + length(CAST(older.text AS BLOB)) <= ?3
       )
       SELECT ${COLUMNS} FROM tail ORDER BY sequence ASC`,
    )
    .all(input.factoryId, input.beforeSequence, input.byteBudget) as unknown as ArchiveRow[];

  return rows.map(toEntry);
}
