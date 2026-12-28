import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import {
  CANVAS_SURFACE_MAX_DSL_BYTES,
  CANVAS_SURFACE_MAX_PINNED,
  CANVAS_SURFACE_MAX_TITLE_LENGTH,
  deleteCanvasSurface,
  ensureCanvasSurfaceSchema,
  getCanvasSurface,
  listCanvasSurfaces,
  setCanvasSurfacePinned,
  upsertCanvasSurface,
} from "./canvas-surfaces.js";

type SurfaceInput = Parameters<typeof upsertCanvasSurface>[1];

function openSchemaDb(filePath?: string): LeaseDb {
  const connection = openStore(filePath ?? ":memory:");
  const db: LeaseDb = { path: filePath ?? ":memory:", connection, close: () => connection.close() };
  ensureCanvasSurfaceSchema(db);
  return db;
}

function withMemoryDb(run: (db: LeaseDb) => void): void {
  const db = openSchemaDb();
  try {
    run(db);
  } finally {
    db.close();
  }
}

function surface(
  db: LeaseDb,
  surfaceId: string,
  overrides: Partial<SurfaceInput> = {},
) {
  return upsertCanvasSurface(db, {
    surfaceId,
    title: surfaceId,
    dsl: "root = Text('ok')",
    source: "assistant",
    now: 1_000,
    ...overrides,
  });
}

describe("canvas surfaces", () => {
  it("keeps schema creation idempotent and supports CRUD, preserves createdAt on update, and orders newest first", () => {
    withMemoryDb((db) => {
      ensureCanvasSurfaceSchema(db);
      expect(surface(db, "board-1", { title: "Release Board", dsl: "root = Card(title='Release')" }).ok).toBe(true);
      expect(listCanvasSurfaces(db)).toHaveLength(1);
      expect(deleteCanvasSurface(db, "board-1")).toBe(true);

      const first = surface(db, "board-a", {
        title: "Board A",
        dsl: "root = Text('v1')",
        createdBy: "foreman",
        now: 1_000,
      });
      expect(first).toEqual({
        ok: true,
        value: {
          surfaceId: "board-a",
          title: "Board A",
          dsl: "root = Text('v1')",
          pinned: true,
          source: "assistant",
          createdBy: "foreman",
          createdAt: new Date(1_000).toISOString(),
          updatedAt: new Date(1_000).toISOString(),
        },
      });

      expect(surface(db, "board-b", { title: "Board B", dsl: "root = Text('b')", now: 2_000 }).ok).toBe(true);
      const updated = surface(db, "board-a", {
        title: "Board A v2",
        dsl: "root = Text('v2')",
        createdBy: "other-author",
        now: 5_000,
      });
      expect(updated).toEqual({
        ok: true,
        value: {
          surfaceId: "board-a",
          title: "Board A v2",
          dsl: "root = Text('v2')",
          pinned: true,
          source: "assistant",
          createdBy: "foreman",
          createdAt: new Date(1_000).toISOString(),
          updatedAt: new Date(5_000).toISOString(),
        },
      });

      expect(getCanvasSurface(db, "board-a")).toEqual(updated.ok ? updated.value : null);
      expect(getCanvasSurface(db, "missing")).toBeNull();
      expect(getCanvasSurface(db, "   ")).toBeNull();

      expect(surface(db, "board-c", { title: "Board C", dsl: "root = Text('c')", now: 5_000 }).ok).toBe(true);
      expect(listCanvasSurfaces(db).map((row) => row.surfaceId)).toEqual([
        "board-a",
        "board-c",
        "board-b",
      ]);

      expect(deleteCanvasSurface(db, "board-b")).toBe(true);
      expect(deleteCanvasSurface(db, "board-b")).toBe(false);
      expect(deleteCanvasSurface(db, "   ")).toBe(false);
      expect(listCanvasSurfaces(db).map((row) => row.surfaceId)).toEqual(["board-a", "board-c"]);
    });
  });

  it("filters pinnedOnly and toggles pinned state cleanly", () => {
    withMemoryDb((db) => {
      expect(surface(db, "pinned-1", { title: "Pinned", now: 1_000 }).ok).toBe(true);
      expect(surface(db, "unpinned-1", { title: "Unpinned", pinned: false, now: 2_000 }).ok).toBe(true);

      expect(listCanvasSurfaces(db).map((row) => row.surfaceId)).toEqual([
        "unpinned-1",
        "pinned-1",
      ]);
      expect(listCanvasSurfaces(db, { pinnedOnly: true }).map((row) => row.surfaceId)).toEqual([
        "pinned-1",
      ]);

      expect(setCanvasSurfacePinned(db, "pinned-1", false, 3_000).ok).toBe(true);
      expect(listCanvasSurfaces(db, { pinnedOnly: true })).toEqual([]);

      const repinned = setCanvasSurfacePinned(db, "unpinned-1", true, 4_000);
      expect(repinned.ok).toBe(true);
      expect(repinned.ok && repinned.value.pinned).toBe(true);
      expect(listCanvasSurfaces(db, { pinnedOnly: true }).map((row) => row.surfaceId)).toEqual([
        "unpinned-1",
      ]);

      expect(setCanvasSurfacePinned(db, "does-not-exist", true, 5_000)).toMatchObject({
        ok: false,
        code: "CANVAS_SURFACE_NOT_FOUND",
      });
      expect(setCanvasSurfacePinned(db, "   ", true, 5_000)).toMatchObject({
        ok: false,
        code: "CANVAS_SURFACE_INVALID_INPUT",
      });
    });
  });

  it("persists surfaces across fresh DB handles on a temp SQLite file", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-canvas-surfaces-"));
    const dbPath = join(dir, "hub.sqlite");
    try {
      const firstHandle = openSchemaDb(dbPath);
      try {
        expect(
          surface(firstHandle, "persisted-board", {
            title: "Persisted Board",
            dsl: "root = Stack([Text('hello')])",
            now: 10_000,
          }).ok,
        ).toBe(true);
      } finally {
        firstHandle.close();
      }

      const secondHandle = openSchemaDb(dbPath);
      try {
        expect(listCanvasSurfaces(secondHandle, { pinnedOnly: true })).toEqual([
          {
            surfaceId: "persisted-board",
            title: "Persisted Board",
            dsl: "root = Stack([Text('hello')])",
            pinned: true,
            source: "assistant",
            createdBy: "assistant",
            createdAt: new Date(10_000).toISOString(),
            updatedAt: new Date(10_000).toISOString(),
          },
        ]);
      } finally {
        secondHandle.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("denies non-assistant sources and rejects blank or oversized inputs using UTF-8 byte length", () => {
    withMemoryDb((db) => {
      for (const source of ["orche", "outbox", ""]) {
        expect(surface(db, `denied-${source || "empty"}`, { title: "Denied", dsl: "root = Text('nope')", source })).toMatchObject({
          ok: false,
          code: "CANVAS_SURFACE_AUTHORITY_DENIED",
        });
      }
      expect(listCanvasSurfaces(db)).toEqual([]);

      const refused = [
        { surfaceId: "   ", title: "Valid", dsl: "root = Text('ok')" },
        { surfaceId: "id-1", title: "   ", dsl: "root = Text('ok')" },
        { surfaceId: "id-2", title: "t".repeat(CANVAS_SURFACE_MAX_TITLE_LENGTH + 1), dsl: "root = Text('ok')" },
        { surfaceId: "id-3", title: "Valid", dsl: "  \n\t " },
      ];
      for (const input of refused) {
        expect(upsertCanvasSurface(db, { ...input, source: "assistant" })).toMatchObject({
          ok: false,
          code: "CANVAS_SURFACE_INVALID_INPUT",
        });
      }

      // Multi-byte UTF-8 characters (3 bytes each) exceeding 32_768 bytes while under 32_768 chars.
      const multibyteOver = "中".repeat(Math.floor(CANVAS_SURFACE_MAX_DSL_BYTES / 3) + 1);
      expect(multibyteOver.length).toBeLessThan(CANVAS_SURFACE_MAX_DSL_BYTES);
      expect(surface(db, "id-4", { title: "Too large multibyte", dsl: multibyteOver })).toMatchObject({
        ok: false,
        code: "CANVAS_SURFACE_DSL_TOO_LARGE",
      });

      expect(surface(db, "id-exact", { title: "Exact cap", dsl: "a".repeat(CANVAS_SURFACE_MAX_DSL_BYTES) }).ok).toBe(true);
    });
  });

  it("enforces max pinned cap while allowing updates to existing pinned rows", () => {
    withMemoryDb((db) => {
      for (let i = 0; i < CANVAS_SURFACE_MAX_PINNED; i += 1) {
        expect(surface(db, `board-${i}`, { dsl: `root = Text('${i}')`, now: 1_000 + i }).ok).toBe(true);
      }

      // Inserting a 13th pinned row is refused.
      expect(surface(db, "board-overflow", { title: "Overflow", dsl: "root = Text('overflow')", now: 2_000 })).toMatchObject({
        ok: false,
        code: "CANVAS_SURFACE_LIMIT_REACHED",
      });

      // Inserting an unpinned row is still permitted.
      expect(surface(db, "board-unpinned", { title: "Unpinned", dsl: "root = Text('unpinned')", pinned: false, now: 2_001 }).ok).toBe(true);

      // Pinning that unpinned row while at capacity is refused.
      expect(setCanvasSurfacePinned(db, "board-unpinned", true, 2_002)).toMatchObject({
        ok: false,
        code: "CANVAS_SURFACE_LIMIT_REACHED",
      });
      expect(surface(db, "board-unpinned", { title: "Unpinned -> Pinned", dsl: "root = Text('unpinned')", pinned: true, now: 2_003 })).toMatchObject({
        ok: false,
        code: "CANVAS_SURFACE_LIMIT_REACHED",
      });

      // Updating an already-pinned row succeeds at capacity.
      const updated = surface(db, "board-0", { title: "Board 0 updated", dsl: "root = Text('0-v2')", now: 3_000 });
      expect(updated.ok).toBe(true);
      expect(updated.ok && updated.value.title).toBe("Board 0 updated");

      // Unpinning one frees a slot for the unpinned row.
      expect(setCanvasSurfacePinned(db, "board-1", false, 3_001).ok).toBe(true);
      expect(setCanvasSurfacePinned(db, "board-unpinned", true, 3_002).ok).toBe(true);
      expect(listCanvasSurfaces(db, { pinnedOnly: true })).toHaveLength(CANVAS_SURFACE_MAX_PINNED);
    });
  });
});
