import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { factoryId } from "../domain/index.js";
import { appendArchiveEntry, listArchiveEntries } from "./foreman-archive.js";
import { openLeaseDb, type LeaseDb } from "./lease.js";

const dirs: string[] = [];
const openDbs: LeaseDb[] = [];

async function newDb(): Promise<LeaseDb> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-foreman-archive-"));
  dirs.push(dir);
  const db = openLeaseDb(dir);
  openDbs.push(db);
  return db;
}

afterEach(async () => {
  for (const db of openDbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const TABLES = [
  "foreman_wake_claims",
  "foreman_identity_versions",
  "foreman_episode_transitions",
  "foreman_archive",
] as const;

/** One mutable column per table, so the append-only probes never touch a primary key. */
const MUTABLE_COLUMN = {
  foreman_wake_claims: "claimed_at",
  foreman_identity_versions: "created_at",
  foreman_episode_transitions: "at",
  foreman_archive: "text",
} as const;

const at = (n: number): string => `2026-01-01T00:00:0${n}.000Z`;

function entryFor(factory: string, n: number) {
  return {
    factoryId: factoryId(factory),
    wakeId: "wake-1",
    attempt: 1,
    kind: "event" as const,
    occurredAt: at(n),
    text: `entry ${n}`,
  };
}

describe("foreman archive schema", () => {
  it("openLeaseDb creates the four foreman tables", async () => {
    const db = await newDb();
    const names = (
      db.connection
        .prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger')")
        .all() as unknown as { name: string }[]
    ).map((row) => row.name);

    for (const table of TABLES) {
      expect(names).toContain(table);
      expect(names).toContain(`${table}_no_update`);
      expect(names).toContain(`${table}_no_delete`);
    }
  });
});

describe("foreman archive append", () => {
  it("appendArchiveEntry numbers sequences 1..n per factory", async () => {
    const db = await newDb();

    const a = [1, 2, 3].map((n) => appendArchiveEntry(db, entryFor("factory-a", n)));
    const b = [1, 2].map((n) => appendArchiveEntry(db, entryFor("factory-b", n)));

    expect(a.map((entry) => entry.sequence)).toEqual([1, 2, 3]);
    expect(b.map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(a[2]).toMatchObject(entryFor("factory-a", 3));
  });
});

describe("foreman archive read", () => {
  it("listArchiveEntries returns one factory's entries in ascending sequence order", async () => {
    const db = await newDb();

    // Interleaved writers: each factory's own sequence stays dense and ascending.
    appendArchiveEntry(db, entryFor("factory-a", 1));
    appendArchiveEntry(db, entryFor("factory-b", 1));
    appendArchiveEntry(db, entryFor("factory-a", 2));
    appendArchiveEntry(db, entryFor("factory-b", 2));

    const listed = listArchiveEntries(db, factoryId("factory-a"));

    expect(listed.map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(listed.map((entry) => entry.text)).toEqual(["entry 1", "entry 2"]);
    expect(listed[0]).toEqual({
      factoryId: factoryId("factory-a"),
      sequence: 1,
      wakeId: "wake-1",
      attempt: 1,
      kind: "event",
      occurredAt: at(1),
      text: "entry 1",
    });
  });
});

describe("foreman archive append-only", () => {
  it("UPDATE and DELETE abort on every foreman table", async () => {
    const db = await newDb();
    db.connection.exec(`
      INSERT INTO foreman_wake_claims VALUES ('factory-a', 'wake-1', 1, '${at(1)}');
      INSERT INTO foreman_identity_versions VALUES ('factory-a', 1, 0, '{}', '${at(1)}');
      INSERT INTO foreman_episode_transitions VALUES ('factory-a', 'wake-1', 1, 1, 'opened', '${at(1)}');
      INSERT INTO foreman_archive VALUES ('factory-a', 1, 'wake-1', 1, 'event', '${at(1)}', 'entry 1');
    `);

    for (const table of TABLES) {
      const column = MUTABLE_COLUMN[table];
      expect(() => db.connection.exec(`UPDATE ${table} SET ${column} = ${column}`)).toThrow(
        /append-only/,
      );
      expect(() => db.connection.exec(`DELETE FROM ${table}`)).toThrow(/append-only/);

      const { live } = db.connection
        .prepare(`SELECT COUNT(*) AS live FROM ${table}`)
        .get() as unknown as { live: number };
      expect(live).toBe(1);
    }
  });
});
