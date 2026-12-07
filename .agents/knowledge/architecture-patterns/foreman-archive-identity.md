---
module: packages/node/src/workspace
date: 2026-12-05
last_updated: 2026-12-07
problem_type: architecture_pattern
category: architecture-patterns
severity: high
applies_when:
  - a durable table is a history whose rows may never be edited or removed
  - a retried request must be deduplicated while a derived snapshot is frozen
  - a replay must return exactly the history that existed at a recorded point, while the table keeps growing
  - several modules share one SQLite connection that a single process opens
plan_id: 18-foreman-archive-identity
tags:
  - sqlite
  - append-only
  - triggers
  - archive
  - identity-version
  - transaction-boundary
related_components:
  - packages/node/src/workspace/foreman-archive.ts
  - packages/node/src/workspace/lease.ts
  - packages/node/src/workspace/foreman-archive.test.ts
  - packages/hub/src/foreman-episode.ts
  - packages/hub/src/serve.ts
---

# Make archive history append-only in the schema, freeze Identity inside the claim, and bound replay explicitly

## Context

The Foreman episode model needs two facts that survive restarts: an Archive of what a factory did (event, reply and outcome rows read in sequence order) and immutable Identity versions that pin the archive mark a wake started from (`.agents/adr/proposed/architecture/2026-12-03-foreman-continuous-timeline-and-cache-episodes.md`). The rows live in the Hub's existing `hub-state.sqlite`, which the Hub opens through `openLeaseDb` (`packages/node/src/workspace/lease.ts`); one process owns the connection and is the only writer (`packages/hub/src/serve.ts`).

Callers can be wrong — a correction, a retried write, a future module. Immutability therefore cannot be a convention in the write helpers: it has to be a storage invariant that also holds for direct SQL on the connection. Likewise, "claim this wake once and freeze the Identity it will replay from" is one fact, not two. Splitting it into a dedupe write and a snapshot write creates states a retry cannot repair: a claimed wake with no Identity, or two Identities for one wake.

## Guidance

1. **Keep the contract in one module that opens no connection.** `packages/node/src/workspace/foreman-archive.ts` exports `FOREMAN_ARCHIVE_SCHEMA` as one SQL string; `openLeaseDb` runs it immediately after the lease `SCHEMA`, so every opener gets the tables and modules stay consumers of a `LeaseDb` rather than owners of a connection. Every statement is idempotent (`IF NOT EXISTS`), matching the lease schema's shape.

2. **Declare append-only on every history table.** Each table gets `BEFORE UPDATE` and `BEFORE DELETE` triggers that `RAISE(ABORT, '<table> is append-only')`. A correction is a new row, never an edit, and the abort happens at the storage layer regardless of which code path issued the statement.

3. **Guard the same-key insert too.** `INSERT OR REPLACE` deletes the conflicting row before inserting, and with `recursive_triggers` off — the `hub-state.sqlite` default — that implicit delete does not fire `BEFORE DELETE`. UPDATE and DELETE triggers alone therefore leave a rewrite path open. Add one `BEFORE INSERT ... WHEN EXISTS (SELECT 1 FROM <table> WHERE <pk> = NEW.<pk>)` trigger per table; it also rejects `INSERT OR IGNORE` on an existing key while a fresh key still inserts.

4. **Generate the three triggers from one tuple of table and primary-key columns.** Each `WHEN` clause must compare its own table's key (`(factory_id, wake_id)`, `(factory_id, version)`, `(factory_id, wake_id, attempt, step)`, `(factory_id, sequence)`). One tuple list feeds the SQL builder, so key columns cannot drift from the declared primary keys and the schema stays one exported string.

5. **Fix the hole in the schema, not in the connection.** Do not enable `recursive_triggers` or change a pragma to make the guard work. The invariant belongs to these tables; a connection-level setting would change the lease database's behaviour and depend on every future opener repeating it. A schema-local guard also holds for connections this module never opens, including direct SQL.

6. **Allocate the key inside the transaction.** Every append runs `BEGIN IMMEDIATE` … `COMMIT`, computes `MAX(...) + 1` for its own scope (per factory for the archive sequence and Identity version, per `(factory, wake, attempt)` for the episode step), and rolls back on throw. Because the module always allocates a fresh key, its writes never meet the insert guard; the guard exists for direct SQL on the connection.

7. **Make the claim the transaction that freezes Identity.** `claimWake` opens `BEGIN IMMEDIATE`; when `(factory_id, wake_id)` already exists it rolls back and returns `{ outcome: "duplicate", claim }` with the stored row. Otherwise it inserts `MAX(version) + 1` with `archive_after = MAX(sequence)`, the caller's snapshot, and one instant used for both `created_at` and `claimed_at`, then commits. `duplicate` is a terminal successful result, not an error: it adds no domain error code, and it tells the caller not to start another attempt.

8. **Keep replay a pure read over stored rows, bounded on both ends.** `replayProjection` requires the caller's `throughSequence` and returns one Identity version plus that factory's Archive rows with `archive_after < sequence <= throughSequence` in ascending order; an unknown version returns `NOT_FOUND`. The lower bound is the claim's own mark; the upper bound belongs to the caller — an episode passes the `sequence` of the opening `event` row it appended when it claimed the wake. Nothing on the read path writes, so the projection is identical before and after reopening the store, and a row appended later cannot enter a replay that was already bounded.

Wake claims freeze replay identity. Durable action claims use a different lifecycle for effect fencing, duplicate deadlines, and recovery; see [factory-action-claim-and-fenced-effect.md](factory-action-claim-and-fenced-effect.md).

## Why This Matters

- History rewrite is unrecoverable: a replaced or deleted row silently changes what replay produces, and no later read can detect that the archive was edited.
- Triggers are the only enforcement that covers direct SQL; validation inside the write helpers covers only their callers.
- The `INSERT OR REPLACE` path is a real SQLite hole, not a hypothetical: without the insert guard, an append-only test can pass while one replace statement rewrites the row.
- Claiming and freezing in one transaction removes the two failure states a retry cannot repair — claimed without Identity, or two Identities for one wake.
- An unbounded replay silently rewrites history: a projection rebuilt after later appends returns rows the consumer never saw, so the same mark composes two different inputs and the stored evidence stops explaining the stored result.
- One connection owner preserves the `BEGIN IMMEDIATE` transaction shape and the single-writer assumption the lease store already relies on.

## When to Apply

- A durable table is a history: rows are appended and never edited or removed.
- A dedupe key and a derived snapshot (version, sequence mark) must be written together.
- A consumer must replay exactly the history that existed when it started, while the same table keeps receiving rows.
- Several modules share one SQLite connection that a single process opens.
- A future consumer replays stored rows as the source of truth.

## Examples

### Before

```sql
-- Append-only declared only for UPDATE and DELETE; INSERT OR REPLACE slips through.
CREATE TRIGGER IF NOT EXISTS foreman_archive_no_update BEFORE UPDATE ON foreman_archive
BEGIN SELECT RAISE(ABORT, 'foreman_archive is append-only'); END;
CREATE TRIGGER IF NOT EXISTS foreman_archive_no_delete BEFORE DELETE ON foreman_archive
BEGIN SELECT RAISE(ABORT, 'foreman_archive is append-only'); END;
```

```ts
// Claim and freeze as two independent writes: a crash between them strands a version.
const version = nextIdentityVersion(db, factoryId);
insertIdentity(db, factoryId, version, snapshot);
insertClaim(db, factoryId, wakeId, version);
```

```ts
// Replay with a lower bound only: whatever the archive gained later joins the same rebuild.
const projection = replayProjection(db, { factoryId, identityVersion: claim.identityVersion });
```

### After

```ts
const APPEND_ONLY_TABLES = [
  ["foreman_wake_claims", ["factory_id", "wake_id"]],
  ["foreman_identity_versions", ["factory_id", "version"]],
  ["foreman_episode_transitions", ["factory_id", "wake_id", "attempt", "step"]],
  ["foreman_archive", ["factory_id", "sequence"]],
] as const;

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
```

```ts
// One transaction: a duplicate returns the stored claim and writes nothing.
db.connection.exec("BEGIN IMMEDIATE");
try {
  const existing = readClaim(db, factoryId, wakeId);
  if (existing !== undefined) {
    db.connection.exec("ROLLBACK");
    return { outcome: "duplicate", claim: existing };
  }
  const version = nextVersion(db, factoryId);
  const archiveAfter = maxArchiveSequence(db, factoryId);
  const claimedAt = new Date().toISOString();
  insertIdentity(db, factoryId, version, archiveAfter, snapshot, claimedAt);
  insertClaim(db, factoryId, wakeId, version, claimedAt);
  db.connection.exec("COMMIT");
  return {
    outcome: "claimed",
    claim: { factoryId, wakeId, identityVersion: version, archiveAfter, claimedAt },
  };
} catch (cause) {
  if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
  throw cause;
}
```

```ts
// The cutoff is the consumer's own opening row: a later append never enters this rebuild.
const projection = replayProjection(db, {
  factoryId,
  identityVersion: claim.identityVersion,
  throughSequence: openingSequence,
});
```

## Edit history

| Time (ISO-8601) | Seat | Model | Iteration | Scope |
| --- | --- | --- | --- | --- |
| 2026-12-05T03:54:27Z | writing-specialist | opencode-go/deepseek-v4.1-flash | iter-6 / 18-foreman-archive-identity | initial capture of the append-only trigger set, the same-key insert guard and the claim-time Identity freeze (observed attribution time; the exact edit time was not observed) |
| 2026-12-05T06:05:00Z | writing-specialist | opencode-go/deepseek-v4.1-flash | iter-6 / 19-foreman-headless-episode | replay is now bounded on both ends: `throughSequence` is required and returns only `archive_after < sequence <= throughSequence` (observed attribution time; the exact edit time was not observed) |
| 2026-12-07T04:49:10+08:00 | project-manager | stepfun-cn/step-5 | iter-8 / 32-factory-tools-core-and-context | distinguish wake claims from durable action claims and cross-link the action-claim pattern |
