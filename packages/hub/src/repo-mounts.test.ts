import { describe, expect, it } from "vitest";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import {
  deleteRepoMount,
  ensureRepoMountSchema,
  listRepoMounts,
  upsertRepoMount,
} from "./repo-mounts.js";

function rawMemoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  return { path: ":memory:", connection, close: () => connection.close() };
}

function memoryDb(): LeaseDb {
  const db = rawMemoryDb();
  ensureRepoMountSchema(db);
  return db;
}

function withDb(run: (db: LeaseDb) => void): void {
  const db = memoryDb();
  try {
    run(db);
  } finally {
    db.close();
  }
}

function mount(db: LeaseDb, repoHandle: string, overrides: Partial<Parameters<typeof upsertRepoMount>[1]> = {}) {
  return upsertRepoMount(db, { repoHandle, path: `/repos/${repoHandle}`, now: 1_000, ...overrides });
}

function handles(db: LeaseDb, factoryId?: string): string[] {
  return listRepoMounts(db, factoryId).map((row) => row.repoHandle);
}

describe("repo mounts", () => {
  it("upserts a mount and updates path and timestamp on conflict", () => {
    withDb((db) => {
      const inserted = mount(db, "repo_a", { path: "/repos/a-v1", now: 1_000 });
      expect(inserted).toEqual({
        repoHandle: "repo_a",
        path: "/repos/a-v1",
        factoryId: null,
        updatedAt: new Date(1_000).toISOString(),
      });

      const updated = mount(db, "repo_a", { path: "/repos/a-v2", now: 5_000 });
      expect(updated).toEqual({
        repoHandle: "repo_a",
        path: "/repos/a-v2",
        factoryId: null,
        updatedAt: new Date(5_000).toISOString(),
      });
      expect(listRepoMounts(db)).toEqual([updated]);
    });
  });

  it("lists mounts ordered by repoHandle", () => {
    withDb((db) => {
      mount(db, "repo_z", { now: 1_000 });
      mount(db, "repo_a", { now: 2_000 });
      mount(db, "repo_m", { now: 3_000 });
      expect(handles(db)).toEqual(["repo_a", "repo_m", "repo_z"]);
    });
  });

  it("deletes an existing mount once and answers false when missing", () => {
    withDb((db) => {
      mount(db, "repo_a");
      expect(deleteRepoMount(db, "repo_a")).toBe(true);
      expect(deleteRepoMount(db, "repo_a")).toBe(false);
      expect(deleteRepoMount(db, "repo_missing")).toBe(false);
      expect(listRepoMounts(db)).toEqual([]);
    });
  });

  it("keeps schema creation idempotent", () => {
    withDb((db) => {
      ensureRepoMountSchema(db);
      ensureRepoMountSchema(db);
      mount(db, "repo_kept");
      expect(listRepoMounts(db)).toHaveLength(1);
    });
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
    withDb((db) => {
      mount(db, "repo_legacy", { now: 1_000 });
      mount(db, "repo_a", { factoryId: "factory-1", now: 2_000 });
      mount(db, "repo_b", { factoryId: "factory-2", now: 3_000 });

      expect(handles(db)).toEqual(["repo_a", "repo_b", "repo_legacy"]);
      expect(handles(db, "factory-1")).toEqual(["repo_a", "repo_legacy"]);
      expect(handles(db, "factory-2")).toEqual(["repo_b", "repo_legacy"]);

      expect(mount(db, "repo_a", { factoryId: "factory-2", now: 4_000 }).factoryId).toBe("factory-2");
      expect(handles(db, "factory-1")).toEqual(["repo_legacy"]);
      expect(handles(db, "factory-2")).toEqual(["repo_a", "repo_b", "repo_legacy"]);
    });
  });

  it("orders exact factory-bound mounts before legacy NULL mounts even when their handles sort later", () => {
    withDb((db) => {
      mount(db, "repo_a", { now: 1_000 });
      mount(db, "repo_z", { factoryId: "factory-1", now: 2_000 });
      mount(db, "repo_m", { factoryId: "factory-1", now: 3_000 });

      expect(handles(db, "factory-1")).toEqual(["repo_m", "repo_z", "repo_a"]);
    });
  });

  it("binds multiple repositories to one factory and keeps the remaining mounts after one detaches", () => {
    withDb((db) => {
      mount(db, "repo_one", { factoryId: "factory-1", now: 1_000 });
      mount(db, "repo_two", { factoryId: "factory-1", now: 2_000 });
      mount(db, "repo_other", { factoryId: "factory-2", now: 3_000 });

      expect(handles(db, "factory-1")).toEqual(["repo_one", "repo_two"]);
      expect(deleteRepoMount(db, "repo_one")).toBe(true);
      expect(handles(db, "factory-1")).toEqual(["repo_two"]);
      expect(handles(db, "factory-2")).toEqual(["repo_other"]);
    });
  });
});
