/**
 * Durable pinned OpenUI dynamic canvas boards (`canvas_surfaces`) over the Hub's
 * single-writer SQLite store. First-version generation authority is strictly limited
 * to `source === "assistant"`; Factory `orche` / `outbox` writers are denied.
 */
import type { LeaseDb } from "@mstar-factory/node";

/** Hard UTF-8 byte cap for persisted OpenUI DSL payloads (32 KiB). */
export const CANVAS_SURFACE_MAX_DSL_BYTES = 32_768;

/** Maximum length (in UTF-16 code units) for a canvas surface title. */
export const CANVAS_SURFACE_MAX_TITLE_LENGTH = 120;

/** Maximum number of concurrently pinned canvas surfaces. */
export const CANVAS_SURFACE_MAX_PINNED = 12;

export type CanvasSurfaceSource = "assistant";

export type CanvasSurfaceErrorCode =
  | "CANVAS_SURFACE_AUTHORITY_DENIED"
  | "CANVAS_SURFACE_INVALID_INPUT"
  | "CANVAS_SURFACE_DSL_TOO_LARGE"
  | "CANVAS_SURFACE_LIMIT_REACHED"
  | "CANVAS_SURFACE_NOT_FOUND"
  | "CANVAS_SURFACE_UNAVAILABLE";

export interface CanvasSurfaceRecord {
  readonly surfaceId: string;
  readonly title: string;
  readonly dsl: string;
  readonly pinned: boolean;
  readonly source: CanvasSurfaceSource;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpsertCanvasSurfaceInput {
  readonly surfaceId: string;
  readonly title: string;
  readonly dsl: string;
  readonly pinned?: boolean;
  readonly source: string;
  readonly createdBy?: string;
  readonly now?: number;
}

export type CanvasSurfaceResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: CanvasSurfaceErrorCode; readonly message: string };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS canvas_surfaces (
  surface_id TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  dsl        TEXT NOT NULL,
  pinned     INTEGER NOT NULL DEFAULT 1,
  source     TEXT NOT NULL CHECK (source = 'assistant'),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const utf8Encoder = new TextEncoder();

interface CanvasSurfaceRow {
  readonly surface_id: string;
  readonly title: string;
  readonly dsl: string;
  readonly pinned: number;
  readonly source: CanvasSurfaceSource;
  readonly created_by: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface CountRow {
  readonly count: number;
}

function toCanvasSurface(row: CanvasSurfaceRow): CanvasSurfaceRecord {
  return {
    surfaceId: row.surface_id,
    title: row.title,
    dsl: row.dsl,
    pinned: row.pinned !== 0,
    source: row.source,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function countPinnedSurfaces(db: LeaseDb): number {
  const row = db.connection
    .prepare("SELECT COUNT(*) AS count FROM canvas_surfaces WHERE pinned = 1")
    .get() as unknown as CountRow | undefined;
  return row?.count ?? 0;
}

function fail(
  code: CanvasSurfaceErrorCode,
  message: string,
): { readonly ok: false; readonly code: CanvasSurfaceErrorCode; readonly message: string } {
  return { ok: false, code, message };
}

export function ensureCanvasSurfaceSchema(db: LeaseDb): void {
  db.connection.exec(SCHEMA);
}

export function getCanvasSurface(db: LeaseDb, surfaceId: string): CanvasSurfaceRecord | null {
  const normalizedId = surfaceId.trim();
  if (normalizedId.length === 0) return null;
  const row = db.connection
    .prepare(
      `SELECT surface_id, title, dsl, pinned, source, created_by, created_at, updated_at
       FROM canvas_surfaces
       WHERE surface_id = ?`,
    )
    .get(normalizedId) as unknown as CanvasSurfaceRow | undefined;
  return row === undefined ? null : toCanvasSurface(row);
}

export function listCanvasSurfaces(
  db: LeaseDb,
  options?: { readonly pinnedOnly?: boolean },
): readonly CanvasSurfaceRecord[] {
  const where = options?.pinnedOnly === true ? " WHERE pinned = 1" : "";
  const rows = db.connection
    .prepare(
      `SELECT surface_id, title, dsl, pinned, source, created_by, created_at, updated_at
       FROM canvas_surfaces${where}
       ORDER BY updated_at DESC, surface_id ASC`,
    )
    .all() as unknown as CanvasSurfaceRow[];
  return rows.map(toCanvasSurface);
}

export function upsertCanvasSurface(
  db: LeaseDb,
  input: UpsertCanvasSurfaceInput,
): CanvasSurfaceResult<CanvasSurfaceRecord> {
  if (input.source !== "assistant") {
    return fail(
      "CANVAS_SURFACE_AUTHORITY_DENIED",
      "Only assistant-authored canvas surfaces may be persisted.",
    );
  }
  const surfaceId = input.surfaceId.trim();
  if (surfaceId.length === 0) {
    return fail("CANVAS_SURFACE_INVALID_INPUT", "Canvas surfaceId must not be empty.");
  }
  const title = input.title.trim();
  if (title.length === 0) {
    return fail("CANVAS_SURFACE_INVALID_INPUT", "Canvas surface title must not be empty.");
  }
  if (title.length > CANVAS_SURFACE_MAX_TITLE_LENGTH) {
    return fail(
      "CANVAS_SURFACE_INVALID_INPUT",
      `Canvas surface title exceeds ${CANVAS_SURFACE_MAX_TITLE_LENGTH} characters.`,
    );
  }
  if (input.dsl.trim().length === 0) {
    return fail("CANVAS_SURFACE_INVALID_INPUT", "Canvas surface DSL must not be empty.");
  }
  const dslBytes = utf8Encoder.encode(input.dsl).byteLength;
  if (dslBytes > CANVAS_SURFACE_MAX_DSL_BYTES) {
    return fail(
      "CANVAS_SURFACE_DSL_TOO_LARGE",
      `Canvas surface DSL exceeds ${CANVAS_SURFACE_MAX_DSL_BYTES} UTF-8 bytes.`,
    );
  }

  const pinned = input.pinned ?? true;
  const existing = getCanvasSurface(db, surfaceId);
  if (pinned && (existing === null || !existing.pinned)) {
    if (countPinnedSurfaces(db) >= CANVAS_SURFACE_MAX_PINNED) {
      return fail(
        "CANVAS_SURFACE_LIMIT_REACHED",
        `Cannot pin more than ${CANVAS_SURFACE_MAX_PINNED} canvas surfaces.`,
      );
    }
  }

  const timestamp = new Date(input.now ?? Date.now()).toISOString();
  const createdBy = (input.createdBy ?? "assistant").trim() || "assistant";
  const record: CanvasSurfaceRecord = {
    surfaceId,
    title,
    dsl: input.dsl,
    pinned,
    source: "assistant",
    createdBy: existing?.createdBy ?? createdBy,
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp,
  };

  db.connection
    .prepare(
      `INSERT INTO canvas_surfaces (
         surface_id, title, dsl, pinned, source, created_by, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(surface_id) DO UPDATE SET
         title = excluded.title,
         dsl = excluded.dsl,
         pinned = excluded.pinned,
         updated_at = excluded.updated_at`,
    )
    .run(
      record.surfaceId,
      record.title,
      record.dsl,
      record.pinned ? 1 : 0,
      record.source,
      record.createdBy,
      record.createdAt,
      record.updatedAt,
    );

  return { ok: true, value: record };
}

export function setCanvasSurfacePinned(
  db: LeaseDb,
  surfaceId: string,
  pinned: boolean,
  now?: number,
): CanvasSurfaceResult<CanvasSurfaceRecord> {
  const normalizedId = surfaceId.trim();
  if (normalizedId.length === 0) {
    return fail("CANVAS_SURFACE_INVALID_INPUT", "Canvas surfaceId must not be empty.");
  }
  const existing = getCanvasSurface(db, normalizedId);
  if (existing === null) {
    return fail("CANVAS_SURFACE_NOT_FOUND", `Canvas surface "${normalizedId}" was not found.`);
  }
  if (pinned && !existing.pinned && countPinnedSurfaces(db) >= CANVAS_SURFACE_MAX_PINNED) {
    return fail(
      "CANVAS_SURFACE_LIMIT_REACHED",
      `Cannot pin more than ${CANVAS_SURFACE_MAX_PINNED} canvas surfaces.`,
    );
  }
  const updatedAt = new Date(now ?? Date.now()).toISOString();
  db.connection
    .prepare("UPDATE canvas_surfaces SET pinned = ?, updated_at = ? WHERE surface_id = ?")
    .run(pinned ? 1 : 0, updatedAt, normalizedId);
  return {
    ok: true,
    value: {
      ...existing,
      pinned,
      updatedAt,
    },
  };
}

export function deleteCanvasSurface(db: LeaseDb, surfaceId: string): boolean {
  const normalizedId = surfaceId.trim();
  if (normalizedId.length === 0) return false;
  const result = db.connection
    .prepare("DELETE FROM canvas_surfaces WHERE surface_id = ?")
    .run(normalizedId);
  return result.changes > 0;
}
