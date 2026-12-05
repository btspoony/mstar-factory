import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { factoryId, type Factory } from "../domain/index.js";
import { readFactories, writeFactory } from "./factory-registry.js";
import { openLeaseDb, type LeaseDb } from "./lease.js";

const dirs: string[] = [];
const openDbs: LeaseDb[] = [];

async function newStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-factory-registry-"));
  dirs.push(dir);
  return dir;
}

function open(dir: string): LeaseDb {
  const db = openLeaseDb(dir);
  openDbs.push(db);
  return db;
}

afterEach(async () => {
  for (const db of openDbs.splice(0)) if (db.connection.isOpen) db.close();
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
    const first = open(dir);
    expect(readFactories(first)).toEqual([]);
    writeFactory(first, factory({ charterPath: "/charters/cell-one.md" }));
    first.close();

    const restarted = open(dir);

    expect(readFactories(restarted)).toEqual([
      { id: "factory-1", name: "Cell One", charterPath: "/charters/cell-one.md", runState: "running" },
    ]);
  });

  it("replaces one factory's row and keeps creation order", async () => {
    const db = open(await newStateDir());
    writeFactory(db, factory({ name: "Cell One" }));
    writeFactory(db, factory({ id: factoryId("factory-2"), name: "Cell Two" }));
    writeFactory(db, factory({ name: "Cell One renamed", runState: "sleeping" }));

    expect(readFactories(db)).toEqual([
      { id: "factory-1", name: "Cell One renamed", charterPath: null, runState: "sleeping" },
      { id: "factory-2", name: "Cell Two", charterPath: null, runState: "running" },
    ]);
  });

  it("keeps creation order when a rebuild renumbers the physical rows", async () => {
    const db = open(await newStateDir());
    writeFactory(db, factory({ name: "Cell One" }));
    writeFactory(db, factory({ id: factoryId("factory-2"), name: "Cell Two" }));
    writeFactory(db, factory({ id: factoryId("factory-3"), name: "Cell Three" }));

    // A compaction that copies the columns into a table without the creation key: the rows land
    // in reverse physical order and take fresh rowids, while `seq` alone says when they were made.
    db.connection.exec(`
      CREATE TABLE factories_rebuilt (
        factory_id   TEXT NOT NULL UNIQUE,
        name         TEXT NOT NULL,
        charter_path TEXT,
        run_state    TEXT NOT NULL CHECK (run_state IN ('running', 'sleeping')),
        seq          INTEGER NOT NULL
      );
      INSERT INTO factories_rebuilt (factory_id, name, charter_path, run_state, seq)
        SELECT factory_id, name, charter_path, run_state, seq FROM factories ORDER BY factory_id DESC;
      DROP TABLE factories;
      ALTER TABLE factories_rebuilt RENAME TO factories;
    `);

    expect(readFactories(db)).toEqual([
      { id: "factory-1", name: "Cell One", charterPath: null, runState: "running" },
      { id: "factory-2", name: "Cell Two", charterPath: null, runState: "running" },
      { id: "factory-3", name: "Cell Three", charterPath: null, runState: "running" },
    ]);
  });
});
