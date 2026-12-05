import type { Factory, FactoryId, FactoryRunState } from "../domain/index.ts";
import type { LeaseDb } from "./lease.ts";

/** `openLeaseDb` creates it, so a Hub that never registered a factory reads an empty registry. */
export const FACTORY_REGISTRY_SCHEMA = `
CREATE TABLE IF NOT EXISTS factories (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  factory_id   TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  charter_path TEXT,
  run_state    TEXT NOT NULL CHECK (run_state IN ('running', 'sleeping'))
);
`;

/** `node:sqlite` returns untyped rows; this shape is fixed by this module's own SQL. */
interface FactoryRow {
  readonly factory_id: string;
  readonly name: string;
  readonly charter_path: string | null;
  readonly run_state: FactoryRunState;
}

const COLUMNS = "factory_id, name, charter_path, run_state";

/**
 * Creation order is the order the Hub published them in; the view's single factory comes first.
 * `seq` is written once per factory and survives an upsert, so a rebuild that renumbers physical
 * rows cannot reorder the registry.
 */
export function readFactories(db: LeaseDb): readonly Factory[] {
  const rows = db.connection
    .prepare(`SELECT ${COLUMNS} FROM factories ORDER BY seq`)
    .all() as unknown as FactoryRow[];
  return rows.map((row) => ({
    id: row.factory_id as FactoryId,
    name: row.name,
    charterPath: row.charter_path,
    runState: row.run_state,
  }));
}

/** A factory is durable before it is published: the caller writes here first, then its memory map. */
export function writeFactory(db: LeaseDb, factory: Factory): void {
  db.connection
    .prepare(
      `INSERT INTO factories (${COLUMNS}) VALUES (?, ?, ?, ?)
       ON CONFLICT(factory_id) DO UPDATE SET
         name = excluded.name,
         charter_path = excluded.charter_path,
         run_state = excluded.run_state`,
    )
    .run(factory.id, factory.name, factory.charterPath, factory.runState);
}
