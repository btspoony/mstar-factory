import { describe, expect, it } from "vitest";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import {
  deleteRepoMount,
  ensureRepoMountSchema,
  listRepoMounts,
  upsertRepoMount,
} from "./repo-mounts.js";

function memoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  ensureRepoMountSchema(db);
  return db;
}

describe("repo mounts", () => {
  it("upserts a mount and updates path and timestamp on conflict", () => {
    const db = memoryDb();
    try {
      const inserted = upsertRepoMount(db, {
        repoHandle: "repo_a",
        path: "/repos/a-v1",
        now: 1_000,
      });
      expect(inserted).toEqual({
        repoHandle: "repo_a",
        path: "/repos/a-v1",
        updatedAt: new Date(1_000).toISOString(),
      });

      const updated = upsertRepoMount(db, {
        repoHandle: "repo_a",
        path: "/repos/a-v2",
        now: 5_000,
      });
      expect(updated).toEqual({
        repoHandle: "repo_a",
        path: "/repos/a-v2",
        updatedAt: new Date(5_000).toISOString(),
      });
      expect(listRepoMounts(db)).toEqual([updated]);
    } finally {
      db.close();
    }
  });

  it("lists mounts ordered by repoHandle", () => {
    const db = memoryDb();
    try {
      upsertRepoMount(db, { repoHandle: "repo_z", path: "/repos/z", now: 1_000 });
      upsertRepoMount(db, { repoHandle: "repo_a", path: "/repos/a", now: 2_000 });
      upsertRepoMount(db, { repoHandle: "repo_m", path: "/repos/m", now: 3_000 });

      expect(listRepoMounts(db).map((mount) => mount.repoHandle)).toEqual([
        "repo_a",
        "repo_m",
        "repo_z",
      ]);
    } finally {
      db.close();
    }
  });

  it("deletes an existing mount once and answers false when missing", () => {
    const db = memoryDb();
    try {
      upsertRepoMount(db, { repoHandle: "repo_a", path: "/repos/a", now: 1_000 });

      expect(deleteRepoMount(db, "repo_a")).toBe(true);
      expect(deleteRepoMount(db, "repo_a")).toBe(false);
      expect(deleteRepoMount(db, "repo_missing")).toBe(false);
      expect(listRepoMounts(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps schema creation idempotent", () => {
    const db = memoryDb();
    try {
      ensureRepoMountSchema(db);
      upsertRepoMount(db, { repoHandle: "repo_kept", path: "/repos/kept", now: 1_000 });
      expect(listRepoMounts(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
