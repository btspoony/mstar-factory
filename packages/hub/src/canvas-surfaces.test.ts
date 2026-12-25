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

function memoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  ensureCanvasSurfaceSchema(db);
  return db;
}

function fileDb(filePath: string): LeaseDb {
  const connection = openStore(filePath);
  const db: LeaseDb = { path: filePath, connection, close: () => connection.close() };
  ensureCanvasSurfaceSchema(db);
  return db;
}

describe("canvas surfaces", () => {
  it("keeps schema creation idempotent", () => {
    const db = memoryDb();
    try {
      ensureCanvasSurfaceSchema(db);
      const inserted = upsertCanvasSurface(db, {
        surfaceId: "board-1",
        title: "Release Board",
        dsl: "root = Card(title='Release')",
        source: "assistant",
        now: 1_000,
      });
      expect(inserted.ok).toBe(true);
      expect(listCanvasSurfaces(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("supports CRUD, preserves createdAt on update, and orders newest first", () => {
    const db = memoryDb();
    try {
      const first = upsertCanvasSurface(db, {
        surfaceId: "board-a",
        title: "Board A",
        dsl: "root = Text('v1')",
        source: "assistant",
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

      const second = upsertCanvasSurface(db, {
        surfaceId: "board-b",
        title: "Board B",
        dsl: "root = Text('b')",
        source: "assistant",
        now: 2_000,
      });
      expect(second.ok).toBe(true);

      const updated = upsertCanvasSurface(db, {
        surfaceId: "board-a",
        title: "Board A v2",
        dsl: "root = Text('v2')",
        source: "assistant",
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

      const third = upsertCanvasSurface(db, {
        surfaceId: "board-c",
        title: "Board C",
        dsl: "root = Text('c')",
        source: "assistant",
        now: 5_000,
      });
      expect(third.ok).toBe(true);

      expect(listCanvasSurfaces(db).map((row) => row.surfaceId)).toEqual([
        "board-a",
        "board-c",
        "board-b",
      ]);

      expect(deleteCanvasSurface(db, "board-b")).toBe(true);
      expect(deleteCanvasSurface(db, "board-b")).toBe(false);
      expect(deleteCanvasSurface(db, "   ")).toBe(false);
      expect(listCanvasSurfaces(db).map((row) => row.surfaceId)).toEqual(["board-a", "board-c"]);
    } finally {
      db.close();
    }
  });

  it("filters pinnedOnly and toggles pinned state cleanly", () => {
    const db = memoryDb();
    try {
      expect(
        upsertCanvasSurface(db, {
          surfaceId: "pinned-1",
          title: "Pinned",
          dsl: "root = Text('p')",
          source: "assistant",
          now: 1_000,
        }).ok,
      ).toBe(true);
      expect(
        upsertCanvasSurface(db, {
          surfaceId: "unpinned-1",
          title: "Unpinned",
          dsl: "root = Text('u')",
          pinned: false,
          source: "assistant",
          now: 2_000,
        }).ok,
      ).toBe(true);

      expect(listCanvasSurfaces(db).map((row) => row.surfaceId)).toEqual([
        "unpinned-1",
        "pinned-1",
      ]);
      expect(listCanvasSurfaces(db, { pinnedOnly: true }).map((row) => row.surfaceId)).toEqual([
        "pinned-1",
      ]);

      const unpinned = setCanvasSurfacePinned(db, "pinned-1", false, 3_000);
      expect(unpinned.ok).toBe(true);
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
    } finally {
      db.close();
    }
  });

  it("persists surfaces across fresh DB handles on a temp SQLite file", () => {
    const dir = mkdtempSync(join(tmpdir(), "mstar-canvas-surfaces-"));
    const dbPath = join(dir, "hub.sqlite");
    try {
      const firstHandle = fileDb(dbPath);
      try {
        const created = upsertCanvasSurface(firstHandle, {
          surfaceId: "persisted-board",
          title: "Persisted Board",
          dsl: "root = Stack([Text('hello')])",
          source: "assistant",
          now: 10_000,
        });
        expect(created.ok).toBe(true);
      } finally {
        firstHandle.close();
      }

      const secondHandle = fileDb(dbPath);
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

  it("denies non-assistant sources including orche and outbox", () => {
    const db = memoryDb();
    try {
      for (const source of ["orche", "outbox", ""]) {
        const result = upsertCanvasSurface(db, {
          surfaceId: `denied-${source || "empty"}`,
          title: "Denied",
          dsl: "root = Text('nope')",
          source,
          now: 1_000,
        });
        expect(result).toMatchObject({
          ok: false,
          code: "CANVAS_SURFACE_AUTHORITY_DENIED",
        });
      }
      expect(listCanvasSurfaces(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("rejects blank or oversized inputs using UTF-8 byte length", () => {
    const db = memoryDb();
    try {
      expect(
        upsertCanvasSurface(db, {
          surfaceId: "   ",
          title: "Valid",
          dsl: "root = Text('ok')",
          source: "assistant",
        }),
      ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_INVALID_INPUT" });

      expect(
        upsertCanvasSurface(db, {
          surfaceId: "id-1",
          title: "   ",
          dsl: "root = Text('ok')",
          source: "assistant",
        }),
      ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_INVALID_INPUT" });

      expect(
        upsertCanvasSurface(db, {
          surfaceId: "id-2",
          title: "t".repeat(CANVAS_SURFACE_MAX_TITLE_LENGTH + 1),
          dsl: "root = Text('ok')",
          source: "assistant",
        }),
      ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_INVALID_INPUT" });

      expect(
        upsertCanvasSurface(db, {
          surfaceId: "id-3",
          title: "Valid",
          dsl: "  \n\t ",
          source: "assistant",
        }),
      ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_INVALID_INPUT" });

      // Multi-byte UTF-8 characters (3 bytes each) exceeding 32_768 bytes while under 32_768 chars.
      const multibyteOver = "中".repeat(Math.floor(CANVAS_SURFACE_MAX_DSL_BYTES / 3) + 1);
      expect(multibyteOver.length).toBeLessThan(CANVAS_SURFACE_MAX_DSL_BYTES);
      expect(
        upsertCanvasSurface(db, {
          surfaceId: "id-4",
          title: "Too large multibyte",
          dsl: multibyteOver,
          source: "assistant",
        }),
      ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_DSL_TOO_LARGE" });

      const exactCap = "a".repeat(CANVAS_SURFACE_MAX_DSL_BYTES);
      expect(
        upsertCanvasSurface(db, {
          surfaceId: "id-exact",
          title: "Exact cap",
          dsl: exactCap,
          source: "assistant",
        }).ok,
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("enforces max pinned cap while allowing updates to existing pinned rows", () => {
    const db = memoryDb();
    try {
      for (let i = 0; i < CANVAS_SURFACE_MAX_PINNED; i += 1) {
        const result = upsertCanvasSurface(db, {
          surfaceId: `board-${i}`,
          title: `Board ${i}`,
          dsl: `root = Text('${i}')`,
          source: "assistant",
          now: 1_000 + i,
        });
        expect(result.ok).toBe(true);
      }

      // Inserting a 13th pinned row is refused.
      expect(
        upsertCanvasSurface(db, {
          surfaceId: "board-overflow",
          title: "Overflow",
          dsl: "root = Text('overflow')",
          source: "assistant",
          now: 2_000,
        }),
      ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_LIMIT_REACHED" });

      // Inserting an unpinned row is still permitted.
      expect(
        upsertCanvasSurface(db, {
          surfaceId: "board-unpinned",
          title: "Unpinned",
          dsl: "root = Text('unpinned')",
          pinned: false,
          source: "assistant",
          now: 2_001,
        }).ok,
      ).toBe(true);

      // Pinning that unpinned row while at capacity is refused.
      expect(setCanvasSurfacePinned(db, "board-unpinned", true, 2_002)).toMatchObject({
        ok: false,
        code: "CANVAS_SURFACE_LIMIT_REACHED",
      });
      expect(
        upsertCanvasSurface(db, {
          surfaceId: "board-unpinned",
          title: "Unpinned -> Pinned",
          dsl: "root = Text('unpinned')",
          pinned: true,
          source: "assistant",
          now: 2_003,
        }),
      ).toMatchObject({ ok: false, code: "CANVAS_SURFACE_LIMIT_REACHED" });

      // Updating an already-pinned row succeeds at capacity.
      const updated = upsertCanvasSurface(db, {
        surfaceId: "board-0",
        title: "Board 0 updated",
        dsl: "root = Text('0-v2')",
        source: "assistant",
        now: 3_000,
      });
      expect(updated.ok).toBe(true);
      expect(updated.ok && updated.value.title).toBe("Board 0 updated");

      // Unpinning one frees a slot for the unpinned row.
      expect(setCanvasSurfacePinned(db, "board-1", false, 3_001).ok).toBe(true);
      expect(setCanvasSurfacePinned(db, "board-unpinned", true, 3_002).ok).toBe(true);
      expect(listCanvasSurfaces(db, { pinnedOnly: true })).toHaveLength(CANVAS_SURFACE_MAX_PINNED);
    } finally {
      db.close();
    }
  });
});
