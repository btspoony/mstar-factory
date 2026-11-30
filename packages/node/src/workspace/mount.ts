import { resolve } from "node:path";
import { err, ok, type CellId, type FactoryId, type Result } from "../domain/index.js";
import type { LeaseDb } from "./lease.js";
import { worktreeRootFor } from "./worktree.js";

/** A-24: one row per factory+repository; a repository is shared, so there is no exclusivity column. */
export interface MountRow {
  readonly factoryId: FactoryId;
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly declaredPaths: readonly string[];
}

/** One cell holding a mount. */
export interface MountUse {
  readonly factoryId: FactoryId;
  readonly repoPath: string;
  readonly cellId: CellId;
}

interface MountDbRow {
  readonly factory_id: string;
  readonly repo_path: string;
  readonly worktree_root: string;
  readonly declared_paths: string;
}

interface UseDbRow {
  readonly cell_id: string;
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
 * (`mount_uses` and `mount_claims` are created by the carrier schema in `lease.ts`).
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

function holders(db: LeaseDb, factoryId: FactoryId, repoPath: string): readonly string[] {
  const rows = db.connection
    .prepare("SELECT cell_id FROM mount_uses WHERE factory_id = ? AND repo_path = ? ORDER BY rowid")
    .all(factoryId, repoPath) as unknown as UseDbRow[];
  return rows.map((row) => row.cell_id);
}

function claimed(db: LeaseDb, factoryId: FactoryId, repoPath: string): boolean {
  const row = db.connection
    .prepare("SELECT 1 AS found FROM mount_claims WHERE factory_id = ? AND repo_path = ?")
    .get(factoryId, repoPath);
  return row !== undefined;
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
 * The landing path: claims nothing. Atomically appends the row when absent and records this
 * cell's hold, so a concurrent landing of the same repository cannot create a second row or a
 * hold on a row that has just been removed.
 */
export function holdMount(db: LeaseDb, use: MountUse): Result<MountRow> {
  const repoPath = resolve(use.repoPath);
  return transaction(db, () => {
    const row = readMount(db, use.factoryId, repoPath) ?? rowFor(repoPath, use.factoryId, []);
    writeMount(db, row);
    db.connection
      .prepare("INSERT OR IGNORE INTO mount_uses (factory_id, repo_path, cell_id) VALUES (?, ?, ?)")
      .run(use.factoryId, repoPath, use.cellId);
    return ok(row);
  });
}

/**
 * Releases one cell's hold. Succeeds even when the row stays behind: it is removed only once
 * nothing else needs it — no other holder and no operator claim. So a failed landing never
 * unmounts someone else's mount, and repeating the release settles as done.
 */
export function releaseMount(db: LeaseDb, use: MountUse): Result<void> {
  const repoPath = resolve(use.repoPath);
  return transaction(db, () => {
    db.connection
      .prepare("DELETE FROM mount_uses WHERE factory_id = ? AND repo_path = ? AND cell_id = ?")
      .run(use.factoryId, repoPath, use.cellId);

    // Another holder or an operator claim keeps the row: that is the intended end state here.
    if (holders(db, use.factoryId, repoPath).length > 0) return ok(undefined);
    if (claimed(db, use.factoryId, repoPath)) return ok(undefined);

    db.connection
      .prepare("DELETE FROM mounts WHERE factory_id = ? AND repo_path = ?")
      .run(use.factoryId, repoPath);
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
    const remaining = holders(db, factoryId, repoPath);
    if (remaining.length > 0) {
      return err("LANDING_FAILED", "mount is still held by live cells", {
        reason: "mount_in_use",
        factoryId,
        repoPath,
        holders: remaining,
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

/** Cells that still hold one factory's mount of one repository. */
export function listMountHolders(db: LeaseDb, factoryId: FactoryId, repo: string): readonly CellId[] {
  return holders(db, factoryId, resolve(repo)).map((id) => id as CellId);
}
