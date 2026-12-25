/**
 * Durable repository mounts over the Hub's single-writer store: one row per attached
 * repository handle, persisted across Hub restarts for startup rehydration.
 */
import type { LeaseDb } from "@mstar-factory/node";

export interface PersistedRepoMount {
  readonly repoHandle: string;
  readonly path: string;
  readonly updatedAt: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS repo_mounts (
  repo_handle TEXT PRIMARY KEY,
  path        TEXT NOT NULL,
  updated_at  TEXT NOT NULL
)`;

export function ensureRepoMountSchema(db: LeaseDb): void {
  db.connection.exec(SCHEMA);
}

interface RepoMountRow {
  readonly repo_handle: string;
  readonly path: string;
  readonly updated_at: string;
}

function toRepoMount(row: RepoMountRow): PersistedRepoMount {
  return {
    repoHandle: row.repo_handle,
    path: row.path,
    updatedAt: row.updated_at,
  };
}

export function upsertRepoMount(
  db: LeaseDb,
  input: { readonly repoHandle: string; readonly path: string; readonly now?: number },
): PersistedRepoMount {
  const mount: PersistedRepoMount = {
    repoHandle: input.repoHandle,
    path: input.path,
    updatedAt: new Date(input.now ?? Date.now()).toISOString(),
  };
  db.connection
    .prepare(
      `INSERT INTO repo_mounts (repo_handle, path, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(repo_handle) DO UPDATE SET
         path = excluded.path,
         updated_at = excluded.updated_at`,
    )
    .run(mount.repoHandle, mount.path, mount.updatedAt);
  return mount;
}

export function deleteRepoMount(db: LeaseDb, repoHandle: string): boolean {
  const result = db.connection
    .prepare("DELETE FROM repo_mounts WHERE repo_handle = ?")
    .run(repoHandle);
  return result.changes > 0;
}

export function listRepoMounts(db: LeaseDb): readonly PersistedRepoMount[] {
  const rows = db.connection
    .prepare(
      "SELECT repo_handle, path, updated_at FROM repo_mounts ORDER BY repo_handle ASC",
    )
    .all() as unknown as RepoMountRow[];
  return rows.map(toRepoMount);
}
