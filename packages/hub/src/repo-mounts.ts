/**
 * Durable repository mounts over the Hub's single-writer store: one row per attached
 * repository handle, persisted across Hub restarts for startup rehydration.
 */
import type { LeaseDb } from "@mstar-factory/node";

export interface PersistedRepoMount {
  readonly repoHandle: string;
  readonly path: string;
  readonly factoryId: string | null;
  readonly updatedAt: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repo_mounts (
  repo_handle TEXT PRIMARY KEY,
  path        TEXT NOT NULL,
  factory_id  TEXT,
  updated_at  TEXT NOT NULL
)`;

export function ensureRepoMountSchema(db: LeaseDb): void {
  db.connection.exec(SCHEMA);
  const columns = db.connection
    .prepare("PRAGMA table_info(repo_mounts)")
    .all() as unknown as { readonly name: string }[];
  if (!columns.some((column) => column.name === "factory_id")) {
    db.connection.exec("ALTER TABLE repo_mounts ADD COLUMN factory_id TEXT");
  }
}

interface RepoMountRow {
  readonly repo_handle: string;
  readonly path: string;
  readonly factory_id: string | null;
  readonly updated_at: string;
}

function toRepoMount(row: RepoMountRow): PersistedRepoMount {
  return {
    repoHandle: row.repo_handle,
    path: row.path,
    factoryId: row.factory_id ?? null,
    updatedAt: row.updated_at,
  };
}

export function upsertRepoMount(
  db: LeaseDb,
  input: {
    readonly repoHandle: string;
    readonly path: string;
    readonly factoryId?: string | null;
    readonly now?: number;
  },
): PersistedRepoMount {
  const mount: PersistedRepoMount = {
    repoHandle: input.repoHandle,
    path: input.path,
    factoryId: input.factoryId ?? null,
    updatedAt: new Date(input.now ?? Date.now()).toISOString(),
  };
  db.connection
    .prepare(
      `INSERT INTO repo_mounts (repo_handle, path, factory_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(repo_handle) DO UPDATE SET
         path = excluded.path,
         factory_id = excluded.factory_id,
         updated_at = excluded.updated_at`,
    )
    .run(mount.repoHandle, mount.path, mount.factoryId, mount.updatedAt);
  return mount;
}

export function deleteRepoMount(db: LeaseDb, repoHandle: string): boolean {
  const result = db.connection
    .prepare("DELETE FROM repo_mounts WHERE repo_handle = ?")
    .run(repoHandle);
  return result.changes > 0;
}

export function listRepoMounts(db: LeaseDb, factoryId?: string): readonly PersistedRepoMount[] {
  const rows =
    factoryId === undefined
      ? (db.connection
          .prepare(
            "SELECT repo_handle, path, factory_id, updated_at FROM repo_mounts ORDER BY repo_handle ASC",
          )
          .all() as unknown as RepoMountRow[])
      : (db.connection
          .prepare(
            `SELECT repo_handle, path, factory_id, updated_at FROM repo_mounts
             WHERE factory_id = ? OR factory_id IS NULL
             ORDER BY (factory_id IS NULL) ASC, repo_handle ASC`,
          )
          .all(factoryId) as unknown as RepoMountRow[]);
  return rows.map(toRepoMount);
}
