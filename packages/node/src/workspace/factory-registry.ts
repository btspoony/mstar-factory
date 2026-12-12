import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { err, ok, type Factory, type FactoryId, type FactoryRunState, type Result } from "../domain/index.ts";
import type { LeaseDb } from "./lease.ts";
import type { StoreConnection, StoreOpener } from "./store-contract.ts";

/** Shared by the table's own DDL and the pre-`seq` upgrade, so the two shapes cannot drift. */
const COLUMN_DDL = `
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  factory_id   TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  charter_path TEXT,
  run_state    TEXT NOT NULL CHECK (run_state IN ('running', 'sleeping'))
`;

/** `openLeaseDb` creates it, so a Hub that never registered a factory reads an empty registry. */
export const FACTORY_REGISTRY_SCHEMA = `
CREATE TABLE IF NOT EXISTS factories (${COLUMN_DDL});
`;

/** The store returns untyped rows; this shape is fixed by this module's own SQL. */
interface FactoryRow {
  readonly factory_id: string;
  readonly name: string;
  readonly charter_path: string | null;
  readonly run_state: FactoryRunState;
}

const COLUMNS = "factory_id, name, charter_path, run_state";

/**
 * A registry written before `seq` keyed rows by `factory_id` alone, so its order was the physical
 * row order. Rebuilding keeps the rows in that order and renumbers them; a current registry is
 * already the current shape and is left untouched.
 */
export function migrateFactoryRegistry(db: LeaseDb): void {
  const columns = db.connection
    .prepare("SELECT name FROM pragma_table_info('factories')")
    .all() as unknown as { readonly name: string }[];
  if (columns.length === 0 || columns.some((column) => column.name === "seq")) return;

  const connection = db.connection;
  connection.exec("BEGIN IMMEDIATE");
  try {
    connection.exec(`
      CREATE TABLE factories_upgraded (${COLUMN_DDL});
      INSERT INTO factories_upgraded (${COLUMNS})
        SELECT ${COLUMNS} FROM factories ORDER BY rowid;
      DROP TABLE factories;
      ALTER TABLE factories_upgraded RENAME TO factories;
    `);
    connection.exec("COMMIT");
  } catch (cause) {
    // SQLite auto-rolls back some failures (full disk, I/O error); a second ROLLBACK would
    // replace the real cause with "cannot rollback - no transaction is active".
    if (connection.isTransaction) connection.exec("ROLLBACK");
    throw cause;
  }
}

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

// shortcut: mirrors the lease DB filename because this plan must not edit `lease.ts`; move the
// constant there when that constraint lifts.
const HUB_STATE_DB = "hub-state.sqlite";

/**
 * Read-only registry membership for an adapter with no Hub DB write authority (the CLI). A missing
 * database, table or row proves no registration; any other read failure is reported as an
 * unavailable registry, because "not registered" would send the operator to create a duplicate.
 */
export function isRegisteredFactory(
  stateDir: string,
  factoryId: string,
  open: StoreOpener,
): Result<boolean> {
  if (typeof stateDir !== "string" || stateDir === "" || !isAbsolute(stateDir)) {
    return err("FACTORY_ROOT_UNSAFE", "The Hub state directory must be an absolute path");
  }
  let canonical: string;
  try {
    canonical = realpathSync(stateDir);
  } catch {
    return err("FACTORY_ROOT_UNSAFE", "The Hub state directory does not resolve");
  }
  // Only a genuinely absent database proves no registration; any other filesystem error (a regular
  // file where the state dir should be, a permission failure) is an unreadable registry, not absence.
  try {
    statSync(join(canonical, HUB_STATE_DB));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return ok(false);
    return err("FACTORY_REGISTRY_UNAVAILABLE", "The Hub registry could not be read");
  }
  let db: StoreConnection;
  try {
    db = open(join(canonical, HUB_STATE_DB), { readOnly: true, timeoutMs: 5_000 });
  } catch {
    return err("FACTORY_REGISTRY_UNAVAILABLE", "The Hub registry could not be opened");
  }
  try {
    // No registry table: nothing was ever registered in this database.
    const table = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'factories'")
      .get();
    if (table === undefined) return ok(false);
    return ok(db.prepare("SELECT 1 FROM factories WHERE factory_id = ?").get(factoryId) !== undefined);
  } catch {
    return err("FACTORY_REGISTRY_UNAVAILABLE", "The Hub registry could not be read");
  } finally {
    db.close();
  }
}
