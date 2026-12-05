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
});
