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

function rawMemoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  return { path: ":memory:", connection, close: () => connection.close() };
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
        factoryId: null,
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
        factoryId: null,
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
      ensureRepoMountSchema(db);
      upsertRepoMount(db, { repoHandle: "repo_kept", path: "/repos/kept", now: 1_000 });
      expect(listRepoMounts(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("migrates a legacy repo_mounts table without factory_id and keeps old rows NULL", () => {
    const db = rawMemoryDb();
    try {
      db.connection.exec(`
        CREATE TABLE repo_mounts (
          repo_handle TEXT PRIMARY KEY,
          path        TEXT NOT NULL,
          updated_at  TEXT NOT NULL
        );
        INSERT INTO repo_mounts (repo_handle, path, updated_at)
        VALUES ('repo_legacy', '/repos/legacy', '${new Date(1_000).toISOString()}');
      `);

      ensureRepoMountSchema(db);
      const columns = db.connection
        .prepare("PRAGMA table_info(repo_mounts)")
        .all() as unknown as { readonly name: string }[];
      expect(columns.some((column) => column.name === "factory_id")).toBe(true);
      expect(listRepoMounts(db)).toEqual([
        {
          repoHandle: "repo_legacy",
          path: "/repos/legacy",
          factoryId: null,
          updatedAt: new Date(1_000).toISOString(),
        },
      ]);
    } finally {
      db.close();
    }
  });

  it("upserts factory bindings and lists by factory while including legacy NULL rows", () => {
    const db = memoryDb();
    try {
      upsertRepoMount(db, {
        repoHandle: "repo_legacy",
        path: "/repos/legacy",
        now: 1_000,
      });
      upsertRepoMount(db, {
        repoHandle: "repo_a",
        path: "/repos/a",
        factoryId: "factory-1",
        now: 2_000,
      });
      upsertRepoMount(db, {
        repoHandle: "repo_b",
        path: "/repos/b",
        factoryId: "factory-2",
        now: 3_000,
      });

      expect(listRepoMounts(db).map((mount) => mount.repoHandle)).toEqual([
        "repo_a",
        "repo_b",
        "repo_legacy",
      ]);
      expect(listRepoMounts(db, "factory-1").map((mount) => mount.repoHandle)).toEqual([
        "repo_a",
        "repo_legacy",
      ]);
      expect(listRepoMounts(db, "factory-2").map((mount) => mount.repoHandle)).toEqual([
        "repo_b",
        "repo_legacy",
      ]);

      const rebound = upsertRepoMount(db, {
        repoHandle: "repo_a",
        path: "/repos/a",
        factoryId: "factory-2",
        now: 4_000,
      });
      expect(rebound.factoryId).toBe("factory-2");
      expect(listRepoMounts(db, "factory-1").map((mount) => mount.repoHandle)).toEqual([
        "repo_legacy",
      ]);
      expect(listRepoMounts(db, "factory-2").map((mount) => mount.repoHandle)).toEqual([
        "repo_a",
        "repo_b",
        "repo_legacy",
      ]);
    } finally {
      db.close();
    }
  });

  it("orders exact factory-bound mounts before legacy NULL mounts even when their handles sort later", () => {
    const db = memoryDb();
    try {
      upsertRepoMount(db, { repoHandle: "repo_a", path: "/repos/a", now: 1_000 });
      upsertRepoMount(db, {
        repoHandle: "repo_z",
        path: "/repos/z",
        factoryId: "factory-1",
        now: 2_000,
      });
      upsertRepoMount(db, {
        repoHandle: "repo_m",
        path: "/repos/m",
        factoryId: "factory-1",
        now: 3_000,
      });

      expect(listRepoMounts(db, "factory-1").map((mount) => mount.repoHandle)).toEqual([
        "repo_m",
        "repo_z",
        "repo_a",
      ]);
    } finally {
      db.close();
    }
  });
});
