import { resolve } from "node:path";
import { err, ok, type CellId, type FactoryId, type Result } from "../domain/index.js";
import type { LeaseDb } from "./lease.js";
import { worktreeRootFor } from "./worktree.js";

/** A-24: one row per mount; a repository is shared, so there is no exclusivity column. */
export interface MountRow {
  readonly factoryId: FactoryId;
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly declaredPaths: readonly string[];
}

/** One cell holding a mount: a mount row is shared, so it only goes away with its last user. */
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

/** Schema addition (A-24 lifetime): which cells still hold a mount row. */
const MOUNT_USES = `
CREATE TABLE IF NOT EXISTS mount_uses (
  factory_id TEXT NOT NULL,
  repo_path  TEXT NOT NULL,
  cell_id    TEXT NOT NULL,
  PRIMARY KEY (factory_id, repo_path, cell_id)
);
`;

function toRow(row: MountDbRow): MountRow {
  return {
    factoryId: row.factory_id as FactoryId,
    repoPath: row.repo_path,
    worktreeRoot: row.worktree_root,
    declaredPaths: JSON.parse(row.declared_paths) as readonly string[],
  };
}

/**
 * `node:sqlite` throws where every other workspace module returns `err` (a held write lock, a
 * constraint). A mount is the one step whose failure must feed the caller's rollback, so its
 * statements are contained here instead of escaping `landCell`.
 */
function guarded<T>(operation: () => T): Result<T> {
  try {
    return ok(operation());
  } catch (cause) {
    return err("LANDING_FAILED", "mount registry write failed", {
      reason: "mount_store_failed",
      cause: String(cause),
    });
  }
}

function ensureUses(db: LeaseDb): Result<void> {
  return guarded(() => {
    db.connection.exec(MOUNT_USES);
  });
}

function findMount(db: LeaseDb, factoryId: FactoryId, repoPath: string): MountRow | undefined {
  const row = db.connection
    .prepare(`SELECT ${COLUMNS} FROM mounts WHERE factory_id = ? AND repo_path = ? ORDER BY rowid`)
    .get(factoryId, repoPath) as unknown as MountDbRow | undefined;
  return row === undefined ? undefined : toRow(row);
}

function holders(db: LeaseDb, factoryId: FactoryId, repoPath: string): readonly string[] {
  const rows = db.connection
    .prepare("SELECT cell_id FROM mount_uses WHERE factory_id = ? AND repo_path = ? ORDER BY rowid")
    .all(factoryId, repoPath) as unknown as UseDbRow[];
  return rows.map((row) => row.cell_id);
}

/** A-24: always appends; the same factory mounting the same repository is already mounted. */
export function mountRepo(
  db: LeaseDb,
  input: { factoryId: FactoryId; repo: string; declaredPaths?: readonly string[] },
): Result<MountRow> {
  const repoPath = resolve(input.repo);
  const schema = ensureUses(db);
  if (!schema.ok) return schema;

  const existing = guarded(() => findMount(db, input.factoryId, repoPath));
  if (!existing.ok) return existing;
  if (existing.value !== undefined) return ok(existing.value);

  const row: MountRow = {
    factoryId: input.factoryId,
    repoPath,
    worktreeRoot: worktreeRootFor(repoPath, input.factoryId),
    declaredPaths: input.declaredPaths ?? [],
  };
  const inserted = guarded(() => {
    db.connection
      .prepare(`INSERT INTO mounts (${COLUMNS}) VALUES (?, ?, ?, ?)`)
      .run(row.factoryId, row.repoPath, row.worktreeRoot, JSON.stringify(row.declaredPaths));
  });
  return inserted.ok ? ok(row) : inserted;
}

/**
 * Records that `cellId` holds this factory's mount. A repeat call for the same cell is the same
 * hold: one cell landing twice must not need two releases.
 */
export function useMount(db: LeaseDb, use: MountUse): Result<void> {
  const repoPath = resolve(use.repoPath);
  const recorded = guarded(() => {
    db.connection
      .prepare("INSERT OR IGNORE INTO mount_uses (factory_id, repo_path, cell_id) VALUES (?, ?, ?)")
      .run(use.factoryId, repoPath, use.cellId);
  });
  return recorded.ok ? ok(undefined) : recorded;
}

/**
 * Releases one cell's hold and removes the row with its last user. Refuses while other cells
 * still hold it, so a teardown can never pull the row out from under a live cell; repeating a
 * release that already happened is `NOT_FOUND`, since the row is gone.
 */
export function releaseMount(db: LeaseDb, use: MountUse): Result<void> {
  const repoPath = resolve(use.repoPath);
  const existing = guarded(() => findMount(db, use.factoryId, repoPath));
  if (!existing.ok) return existing;
  if (existing.value === undefined) {
    return err("NOT_FOUND", "mount not found", { factoryId: use.factoryId, repoPath });
  }

  const remaining = guarded(() => {
    db.connection
      .prepare("DELETE FROM mount_uses WHERE factory_id = ? AND repo_path = ? AND cell_id = ?")
      .run(use.factoryId, repoPath, use.cellId);
    return holders(db, use.factoryId, repoPath);
  });
  if (!remaining.ok) return remaining;
  if (remaining.value.length > 0) {
    // The holder ids are the recovery path: the row outlives this cell on purpose.
    return err("LANDING_FAILED", "mount is still held by other cells", {
      reason: "mount_in_use",
      factoryId: use.factoryId,
      repoPath,
      holders: remaining.value,
    });
  }

  return guarded(() => {
    db.connection
      .prepare("DELETE FROM mounts WHERE factory_id = ? AND repo_path = ?")
      .run(use.factoryId, repoPath);
  });
}

/** Removes this factory's row and every hold on it, whatever cells still hold it. */
export function unmountRepo(db: LeaseDb, factoryId: FactoryId, repo: string): Result<void> {
  const repoPath = resolve(repo);
  const existing = guarded(() => findMount(db, factoryId, repoPath));
  if (!existing.ok) return existing;
  if (existing.value === undefined) {
    return err("NOT_FOUND", "mount not found", { factoryId, repoPath });
  }
  const cleared = guarded(() => {
    db.connection
      .prepare("DELETE FROM mounts WHERE factory_id = ? AND repo_path = ?")
      .run(factoryId, repoPath);
    db.connection
      .prepare("DELETE FROM mount_uses WHERE factory_id = ? AND repo_path = ?")
      .run(factoryId, repoPath);
  });
  return cleared.ok ? ok(undefined) : cleared;
}

export function listMounts(db: LeaseDb, repo: string): readonly MountRow[] {
  const repoPath = resolve(repo);
  const rows = db.connection
    .prepare(`SELECT ${COLUMNS} FROM mounts WHERE repo_path = ? ORDER BY rowid`)
    .all(repoPath) as unknown as MountDbRow[];
  return rows.map(toRow);
}
