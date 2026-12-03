import { resolve } from "node:path";
import { err, ok, type CellId, type FactoryId, type Result } from "../domain/index.ts";
import type { LeaseDb } from "./lease.ts";
import { worktreeRootFor } from "./worktree.ts";

/** A-24: one row per factory+repository; a repository is shared, so there is no exclusivity column. */
export interface MountRow {
  readonly factoryId: FactoryId;
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly declaredPaths: readonly string[];
}

/**
 * One landing attempt's hold on a mount. `attemptId` is the ownership token: only the attempt
 * that took the hold may release it, so two attempts on the same cell cannot strip each other.
 */
export interface MountHold {
  readonly factoryId: FactoryId;
  readonly repoPath: string;
  readonly cellId: CellId;
  readonly attemptId: string;
}

interface MountDbRow {
  readonly factory_id: string;
  readonly repo_path: string;
  readonly worktree_root: string;
  readonly declared_paths: string;
}

interface HoldDbRow {
  readonly attempt_id: string;
}

const COLUMNS = "factory_id, repo_path, worktree_root, declared_paths";

function toRow(row: MountDbRow): MountRow {
  return {
    factoryId: row.factory_id as FactoryId,
    repoPath: row.repo_path,
    worktreeRoot: row.worktree_root,
    declaredPaths: JSON.parse(row.declared_paths) as readonly string[],
  };
}

/**
 * Every mount mutation is one `BEGIN IMMEDIATE` … `COMMIT` block: the row lookup, the row write
 * and the hold/claim write commit together, so no writer observes or leaves a half-applied state
 * (`mount_holds` and `mount_claims` are created by the carrier schema in `lease.ts`).
 */
function transaction<T>(db: LeaseDb, body: () => Result<T>): Result<T> {
  try {
    db.connection.exec("BEGIN IMMEDIATE");
  } catch (cause) {
    return err("LANDING_FAILED", "mount registry write failed", {
      reason: "mount_store_failed",
      cause: String(cause),
    });
  }
  try {
    const outcome = body();
    db.connection.exec(outcome.ok ? "COMMIT" : "ROLLBACK");
    return outcome;
  } catch (cause) {
    if (db.connection.isTransaction) db.connection.exec("ROLLBACK");
    return err("LANDING_FAILED", "mount registry write failed", {
      reason: "mount_store_failed",
      cause: String(cause),
    });
  }
}

function readMount(db: LeaseDb, factoryId: FactoryId, repoPath: string): MountRow | undefined {
  const row = db.connection
    .prepare(`SELECT ${COLUMNS} FROM mounts WHERE factory_id = ? AND repo_path = ?`)
    .get(factoryId, repoPath) as unknown as MountDbRow | undefined;
  return row === undefined ? undefined : toRow(row);
}

function writeMount(db: LeaseDb, row: MountRow): void {
  db.connection
    .prepare(`INSERT OR IGNORE INTO mounts (${COLUMNS}) VALUES (?, ?, ?, ?)`)
    .run(row.factoryId, row.repoPath, row.worktreeRoot, JSON.stringify(row.declaredPaths));
}

function holdAttempt(
  db: LeaseDb,
  factoryId: FactoryId,
  repoPath: string,
  cellId: CellId,
): string | undefined {
  const row = db.connection
    .prepare(
      "SELECT attempt_id FROM mount_holds WHERE factory_id = ? AND repo_path = ? AND cell_id = ?",
    )
    .get(factoryId, repoPath, cellId) as unknown as HoldDbRow | undefined;
  return row?.attempt_id;
}

function anyoneHolds(db: LeaseDb, factoryId: FactoryId, repoPath: string): boolean {
  return (
    db.connection
      .prepare("SELECT 1 AS found FROM mount_holds WHERE factory_id = ? AND repo_path = ?")
      .get(factoryId, repoPath) !== undefined
  );
}

function claimed(db: LeaseDb, factoryId: FactoryId, repoPath: string): boolean {
  return (
    db.connection
      .prepare("SELECT 1 AS found FROM mount_claims WHERE factory_id = ? AND repo_path = ?")
      .get(factoryId, repoPath) !== undefined
  );
}

/** The row as this factory registers it; `declaredPaths` is only read back from an existing row. */
function rowFor(
  repoPath: string,
  factoryId: FactoryId,
  declaredPaths: readonly string[],
): MountRow {
  return {
    factoryId,
    repoPath,
    worktreeRoot: worktreeRootFor(repoPath, factoryId),
    declaredPaths,
  };
}

/**
 * A-24 operator path: registers the repository durably for this factory. Idempotent — a repeat
 * call returns the existing row — and the registration is a *claim*, so no cell's teardown can
 * remove it; only an explicit `unmountRepo` does.
 */
export function mountRepo(
  db: LeaseDb,
  input: { factoryId: FactoryId; repo: string; declaredPaths?: readonly string[] },
): Result<MountRow> {
  const repoPath = resolve(input.repo);
  return transaction(db, () => {
    const existing = readMount(db, input.factoryId, repoPath);
    const row = existing ?? rowFor(repoPath, input.factoryId, input.declaredPaths ?? []);
    writeMount(db, row);
    db.connection
      .prepare("INSERT OR IGNORE INTO mount_claims (factory_id, repo_path) VALUES (?, ?)")
      .run(input.factoryId, repoPath);
    return ok(row);
  });
}

/**
 * The landing path: claims nothing, and takes the hold for **this attempt** only. Atomically
 * appends the row when absent and compares-and-sets the cell's hold on `attemptId`, so two
 * attempts for the same cell cannot both believe they hold it: the loser is refused with
 * `mount_attempt_conflict` and cannot release the winner's hold.
 */
export function holdMount(db: LeaseDb, hold: MountHold): Result<MountRow> {
  const repoPath = resolve(hold.repoPath);
  return transaction(db, () => {
    const current = holdAttempt(db, hold.factoryId, repoPath, hold.cellId);
    if (current !== undefined && current !== hold.attemptId) {
      return err("LANDING_FAILED", "another attempt holds this cell", {
        reason: "mount_attempt_conflict",
        factoryId: hold.factoryId,
        repoPath,
        cellId: hold.cellId,
        holder: current,
      });
    }
    const row = readMount(db, hold.factoryId, repoPath) ?? rowFor(repoPath, hold.factoryId, []);
    writeMount(db, row);
    db.connection
      .prepare(
        `INSERT INTO mount_holds (factory_id, repo_path, cell_id, attempt_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (factory_id, repo_path, cell_id) DO UPDATE SET attempt_id = excluded.attempt_id`,
      )
      .run(hold.factoryId, repoPath, hold.cellId, hold.attemptId);
    return ok(row);
  });
}

/**
 * Releases **this attempt's** hold. Succeeds even when the hold is gone or already belongs to
 * another attempt (both mean this attempt no longer needs the row), and removes the row only once
 * no cell holds it and no operator claim covers it. Repeating the release settles as done.
 */
export function releaseMount(db: LeaseDb, hold: MountHold): Result<void> {
  const repoPath = resolve(hold.repoPath);
  return transaction(db, () => {
    const current = holdAttempt(db, hold.factoryId, repoPath, hold.cellId);
    if (current === hold.attemptId) {
      db.connection
        .prepare(
          "DELETE FROM mount_holds WHERE factory_id = ? AND repo_path = ? AND cell_id = ?",
        )
        .run(hold.factoryId, repoPath, hold.cellId);
    }
    // Another attempt's hold, another cell's hold, or a durable claim keeps the row: that is the
    // intended end state for this release.
    if (anyoneHolds(db, hold.factoryId, repoPath)) return ok(undefined);
    if (claimed(db, hold.factoryId, repoPath)) return ok(undefined);

    db.connection
      .prepare("DELETE FROM mounts WHERE factory_id = ? AND repo_path = ?")
      .run(hold.factoryId, repoPath);
    return ok(undefined);
  });
}

/**
 * Removes this factory's registration. Refuses while any cell still holds the mount, so the
 * shared resource cannot be pulled from under a live cell; the refusal names the holders. A
 * caller that really must drop a held mount has to park those cells first and release their
 * holds — there is no bypass flag, because a silent bypass is what this refusal exists to stop.
 */
export function unmountRepo(db: LeaseDb, factoryId: FactoryId, repo: string): Result<void> {
  const repoPath = resolve(repo);
  return transaction(db, () => {
    if (readMount(db, factoryId, repoPath) === undefined) {
      return err("NOT_FOUND", "mount not found", { factoryId, repoPath });
    }
    if (anyoneHolds(db, factoryId, repoPath)) {
      const holders = db.connection
        .prepare(
          "SELECT cell_id FROM mount_holds WHERE factory_id = ? AND repo_path = ? ORDER BY rowid",
        )
        .all(factoryId, repoPath) as unknown as { readonly cell_id: string }[];
      return err("LANDING_FAILED", "mount is still held by live cells", {
        reason: "mount_in_use",
        factoryId,
        repoPath,
        holders: holders.map((row) => row.cell_id),
      });
    }
    db.connection
      .prepare("DELETE FROM mount_claims WHERE factory_id = ? AND repo_path = ?")
      .run(factoryId, repoPath);
    db.connection
      .prepare("DELETE FROM mounts WHERE factory_id = ? AND repo_path = ?")
      .run(factoryId, repoPath);
    return ok(undefined);
  });
}

export function listMounts(db: LeaseDb, repo: string): readonly MountRow[] {
  const repoPath = resolve(repo);
  const rows = db.connection
    .prepare(`SELECT ${COLUMNS} FROM mounts WHERE repo_path = ? ORDER BY rowid`)
    .all(repoPath) as unknown as MountDbRow[];
  return rows.map(toRow);
}
