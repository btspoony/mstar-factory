import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { factoryId, type Factory } from "../domain/index.js";
import { isRegisteredFactory, readFactories, writeFactory } from "./factory-registry.js";
import { openLeaseDb, type LeaseDb } from "./lease.js";
import { openStore, type StoreConnection } from "./store-runtime.js";

const dirs: string[] = [];
const openDbs: LeaseDb[] = [];

async function newStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-factory-registry-"));
  dirs.push(dir);
  return dir;
}

/** Opens a raw hub-state handle outside the lease and registry modules. */
function rawStore(dir: string): StoreConnection {
  return openStore(join(dir, "hub-state.sqlite"));
}

async function captureFailure(run: () => Promise<unknown>): Promise<Error | undefined> {
  try {
    await run();
  } catch (cause) {
    return cause as Error;
  }
  return undefined;
}

async function open(dir: string): Promise<LeaseDb> {
  const db = await openLeaseDb(dir, openStore);
  openDbs.push(db);
  return db;
}

/** The registry as a released build wrote it: `factory_id` keyed, and no creation order column. */
const LEGACY_SCHEMA = `
CREATE TABLE factories (
  factory_id   TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  charter_path TEXT,
  run_state    TEXT NOT NULL CHECK (run_state IN ('running', 'sleeping'))
);
`;

function writeLegacyRegistry(
  dir: string,
  rows: readonly (readonly [string, string, string | null, "running" | "sleeping"])[],
): void {
  const connection = rawStore(dir);
  connection.exec(LEGACY_SCHEMA);
  const insert = connection.prepare(
    "INSERT INTO factories (factory_id, name, charter_path, run_state) VALUES (?, ?, ?, ?)",
  );
  for (const [id, name, charterPath, runState] of rows) insert.run(id, name, charterPath, runState);
  connection.close();
}

afterEach(async () => {
  for (const db of openDbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const factory = (overrides: Partial<Factory> = {}): Factory => ({
  id: factoryId("factory-1"),
  name: "Cell One",
  charterPath: null,
  runState: "running",
  ...overrides,
});

describe("factory registry", () => {
  it("hydrates a new handle over the same state directory", async () => {
    const dir = await newStateDir();
    const first = await open(dir);
    expect(readFactories(first)).toEqual([]);
    writeFactory(first, factory({ charterPath: "/charters/cell-one.md" }));
    first.close();

    const restarted = await open(dir);

    expect(readFactories(restarted)).toEqual([
      { id: "factory-1", name: "Cell One", charterPath: "/charters/cell-one.md", runState: "running" },
    ]);
  });

  it("upgrades a registry that predates seq, keeping every factory in its written order", async () => {
    const dir = await newStateDir();
    // Insertion order differs from `factory_id` order, so only a row-order copy can reproduce it.
    writeLegacyRegistry(dir, [
      ["factory-z", "Cell Zulu", null, "sleeping"],
      ["factory-a", "Cell Alpha", "/charters/alpha.md", "running"],
    ]);

    const upgraded = await open(dir);
    expect(readFactories(upgraded)).toEqual([
      { id: "factory-z", name: "Cell Zulu", charterPath: null, runState: "sleeping" },
      { id: "factory-a", name: "Cell Alpha", charterPath: "/charters/alpha.md", runState: "running" },
    ]);
    // The upgraded table carries the current key: later factories take their place after these.
    writeFactory(upgraded, factory({ id: factoryId("factory-0"), name: "Cell Zero" }));
    expect(readFactories(upgraded).map((entry) => entry.id)).toEqual(["factory-z", "factory-a", "factory-0"]);
    upgraded.close();

    // A second open finds the current shape and changes nothing.
    expect(readFactories(await open(dir)).map((entry) => entry.id)).toEqual(["factory-z", "factory-a", "factory-0"]);
  });

  it("replaces one factory's row and keeps creation order", async () => {
    const db = await open(await newStateDir());
    writeFactory(db, factory({ name: "Cell One" }));
    writeFactory(db, factory({ id: factoryId("factory-2"), name: "Cell Two" }));
    writeFactory(db, factory({ name: "Cell One renamed", runState: "sleeping" }));

    expect(readFactories(db)).toEqual([
      { id: "factory-1", name: "Cell One renamed", charterPath: null, runState: "sleeping" },
      { id: "factory-2", name: "Cell Two", charterPath: null, runState: "running" },
    ]);
  });

  it("closes the handle and keeps the original error when the upgrade cannot read the legacy table", async () => {
    const dir = await newStateDir();
    // Drifted from the four released columns: the rebuild's copy cannot resolve `charter_path`.
    const legacy = rawStore(dir);
    legacy.exec(`
      CREATE TABLE factories (factory_id TEXT PRIMARY KEY, name TEXT NOT NULL, run_state TEXT NOT NULL);
      INSERT INTO factories (factory_id, name, run_state) VALUES ('factory-a', 'Cell Alpha', 'running');
    `);
    legacy.close();

    const failure = await captureFailure(() => openLeaseDb(dir, openStore));
    expect(failure?.message).toMatch(/no such column: charter_path/);
    // Not the `cannot rollback - no transaction is active` an unguarded rollback would substitute.
    expect(failure?.message).not.toMatch(/rollback/);
    // A failed open returns no handle, so the connection must already be closed: SQLite deletes
    // its WAL sidecars only when the last connection closes.
    expect(await readdir(dir)).toEqual(["hub-state.sqlite"]);

    // The failed upgrade rolled back: the legacy table and its row are untouched.
    const kept = rawStore(dir);
    expect(kept.prepare("SELECT name FROM pragma_table_info('factories')").all().map((column) => column.name)).toEqual([
      "factory_id", "name", "run_state",
    ]);
    expect(kept.prepare("SELECT COUNT(*) AS rows FROM factories").get()).toEqual({ rows: 1 });
    kept.close();
  });

  it("keeps creation order when a rebuild renumbers the physical rows", async () => {
    const db = await open(await newStateDir());
    writeFactory(db, factory({ name: "Cell One" }));
    writeFactory(db, factory({ id: factoryId("factory-2"), name: "Cell Two" }));
    writeFactory(db, factory({ id: factoryId("factory-3"), name: "Cell Three" }));

    // A compaction that copies the columns into a table without the creation key: the rows land
    // in reverse physical order and take fresh rowids, while `seq` alone says when they were made.
    db.connection.exec(`
      CREATE TABLE factories_rebuilt (
        factory_id TEXT NOT NULL UNIQUE, name TEXT NOT NULL, charter_path TEXT,
        run_state TEXT NOT NULL CHECK (run_state IN ('running', 'sleeping')), seq INTEGER NOT NULL
      );
      INSERT INTO factories_rebuilt (factory_id, name, charter_path, run_state, seq)
        SELECT factory_id, name, charter_path, run_state, seq FROM factories ORDER BY factory_id DESC;
      DROP TABLE factories;
      ALTER TABLE factories_rebuilt RENAME TO factories;
    `);

    expect(readFactories(db).map((entry) => entry.name)).toEqual(["Cell One", "Cell Two", "Cell Three"]);
    expect(readFactories(db).map((entry) => entry.id)).toEqual(["factory-1", "factory-2", "factory-3"]);
    expect(readFactories(db).every((entry) => entry.charterPath === null && entry.runState === "running")).toBe(true);
  });
});

describe("registry membership", () => {
  it("reads a missing database, table or row as unregistered", async () => {
    const dir = await newStateDir();
    expect(isRegisteredFactory(dir, "factory-1", openStore)).toEqual({ ok: true, value: false });

    const unshaped = rawStore(dir);
    unshaped.exec("CREATE TABLE other (x TEXT)");
    unshaped.close();

    const db = await open(dir);
    expect(isRegisteredFactory(dir, "factory-1", openStore)).toEqual({ ok: true, value: false });
    writeFactory(db, factory());
    db.close();

    expect(isRegisteredFactory(dir, "factory-1", openStore)).toEqual({ ok: true, value: true });
    expect(isRegisteredFactory(dir, "factory-2", openStore)).toEqual({ ok: true, value: false });
  });

  it("reports a registry that cannot be opened or read as unavailable", async () => {
    const unopenable = await newStateDir();
    await mkdir(join(unopenable, "hub-state.sqlite"));
    const unopened = isRegisteredFactory(unopenable, "factory-1", openStore);
    expect(unopened.ok).toBe(false);
    if (!unopened.ok) expect(unopened.error.code).toBe("FACTORY_REGISTRY_UNAVAILABLE");

    // A regular file as the state directory resolves, but probing its database fails with ENOTDIR:
    // an access error, never proof that nothing is registered.
    const stateFile = join(await newStateDir(), "state-file");
    await writeFile(stateFile, "");
    const misdirected = isRegisteredFactory(stateFile, "factory-1", openStore);
    expect(misdirected.ok).toBe(false);
    if (!misdirected.ok) {
      expect(misdirected.error).toMatchObject({
        code: "FACTORY_REGISTRY_UNAVAILABLE", message: "The Hub registry could not be read",
      });
    }

    // A table whose columns drifted from the registry schema fails the membership query.
    const unreadable = await newStateDir();
    const drifted = rawStore(unreadable);
    drifted.exec("CREATE TABLE factories (junk TEXT)");
    drifted.close();
    const unread = isRegisteredFactory(unreadable, "factory-1", openStore);
    expect(unread).toMatchObject({ ok: false, error: { code: "FACTORY_REGISTRY_UNAVAILABLE" } });
  });
});
