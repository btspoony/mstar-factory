import { resolve } from "node:path";
import { err, ok, type FactoryId, type Result } from "../domain/index.js";
import type { LeaseDb } from "./lease.js";
import { worktreeRootFor } from "./worktree.js";

/** A-24: one row per mount; a repository is shared, so there is no exclusivity column. */
export interface MountRow {
  readonly factoryId: FactoryId;
  readonly repoPath: string;
  readonly worktreeRoot: string;
  readonly declaredPaths: readonly string[];
}

interface MountDbRow {
  readonly factory_id: string;
  readonly repo_path: string;
  readonly worktree_root: string;
  readonly declared_paths: string;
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

function selectMounts(db: LeaseDb, where: string, value: string): readonly MountDbRow[] {
  return db.connection
    .prepare(`SELECT ${COLUMNS} FROM mounts WHERE ${where} = ? ORDER BY rowid`)
    .all(value) as unknown as MountDbRow[];
}

function findMount(db: LeaseDb, factoryId: FactoryId, repoPath: string): MountRow | undefined {
  const row = db.connection
    .prepare(`SELECT ${COLUMNS} FROM mounts WHERE factory_id = ? AND repo_path = ? ORDER BY rowid`)
    .get(factoryId, repoPath) as unknown as MountDbRow | undefined;
  return row === undefined ? undefined : toRow(row);
}

/** A-24: always appends; the same factory mounting the same repository is already mounted. */
export function mountRepo(
  db: LeaseDb,
  input: { factoryId: FactoryId; repo: string; declaredPaths?: readonly string[] },
): Result<MountRow> {
  const repoPath = resolve(input.repo);
  const existing = findMount(db, input.factoryId, repoPath);
  if (existing !== undefined) return ok(existing);

  const row: MountRow = {
    factoryId: input.factoryId,
    repoPath,
    worktreeRoot: worktreeRootFor(repoPath, input.factoryId),
    declaredPaths: input.declaredPaths ?? [],
  };
  db.connection
    .prepare(`INSERT INTO mounts (${COLUMNS}) VALUES (?, ?, ?, ?)`)
    .run(row.factoryId, row.repoPath, row.worktreeRoot, JSON.stringify(row.declaredPaths));
  return ok(row);
}

/** Removes this factory's row only; another factory's mount of the same repository stays. */
export function unmountRepo(db: LeaseDb, factoryId: FactoryId, repo: string): Result<void> {
  const repoPath = resolve(repo);
  const { changes } = db.connection
    .prepare("DELETE FROM mounts WHERE factory_id = ? AND repo_path = ?")
    .run(factoryId, repoPath);
  if (Number(changes) === 0) return err("NOT_FOUND", "mount not found", { factoryId, repoPath });
  return ok(undefined);
}

export function listMounts(db: LeaseDb, repo: string): readonly MountRow[] {
  return selectMounts(db, "repo_path", resolve(repo)).map(toRow);
}
