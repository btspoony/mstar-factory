import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { factoryId } from "../domain/index.js";
import {
  appendArchiveEntries,
  appendArchiveEntry,
  appendEpisodeTransition,
  appendModelCall,
  claimHumanTurn,
  claimWake,
  findHumanTurn,
  listArchiveEntries,
  listArchiveTail,
  listEpisodeEntries,
  listOpenEpisodes,
  listRecordedFactories,
  migrateForemanArchive,
  openEpisode,
  recordEpisodeProcess,
  replayProjection,
  type EpisodeTransition,
} from "./foreman-archive.js";
import { openLeaseDb, type LeaseDb } from "./lease.js";
import { openStore } from "./store-runtime.js";

const dirs: string[] = [];
const openDbs: LeaseDb[] = [];

async function newDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-foreman-archive-"));
  dirs.push(dir);
  return dir;
}

async function openDbAt(dir: string): Promise<LeaseDb> {
  const db = await openLeaseDb(dir, openStore);
  openDbs.push(db);
  return db;
}

async function newDb(): Promise<LeaseDb> {
  return await openDbAt(await newDir());
}

/** Closes a handle before `afterEach` would close it again. */
function closeDb(db: LeaseDb): void {
  openDbs.splice(openDbs.indexOf(db), 1);
  db.close();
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
  "foreman_turn_claims",
  "foreman_episode_processes",
  "foreman_model_calls",
] as const;

/** One mutable column per table, so the append-only probes never touch a primary key. */
const MUTABLE_COLUMN = {
  foreman_wake_claims: "claimed_at",
  foreman_identity_versions: "created_at",
  foreman_episode_transitions: "at",
  foreman_archive: "text",
  foreman_turn_claims: "claimed_at",
  foreman_episode_processes: "launched_at",
  foreman_model_calls: "recorded_at",
} as const;

const DECLARED_COLUMNS: Record<(typeof TABLES)[number], readonly string[]> = {
  foreman_wake_claims: ["factory_id", "wake_id", "identity_version", "claimed_at"],
  foreman_identity_versions: ["factory_id", "version", "archive_after", "snapshot", "created_at"],
  foreman_episode_transitions: ["factory_id", "wake_id", "attempt", "step", "transition", "at"],
  foreman_archive: ["factory_id", "sequence", "wake_id", "attempt", "kind", "occurred_at", "text"],
  foreman_turn_claims: ["factory_id", "turn_id", "episode_id", "human_sequence", "claimed_at"],
  foreman_episode_processes: ["factory_id", "episode_id", "pgid", "launched_at"],
  foreman_model_calls: [
    "factory_id",
    "episode_id",
    "turn_id",
    "call_index",
    "input_tokens",
    "cache_read_tokens",
    "cache_write_tokens",
    "output_tokens",
    "recorded_at",
  ],
};

function columnsOf(db: LeaseDb, table: (typeof TABLES)[number]): string[] {
  return (
    db.connection.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]
  ).map((column) => column.name);
}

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

/** The Archive as it was before the `human` kind existed, for the upgrade cases. */
const LEGACY_ARCHIVE = `
CREATE TABLE foreman_archive (
  factory_id TEXT NOT NULL,
  sequence   INTEGER NOT NULL,
  wake_id    TEXT NOT NULL,
  attempt    INTEGER NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('event', 'reply', 'outcome')),
  occurred_at TEXT NOT NULL,
  text       TEXT NOT NULL,
  PRIMARY KEY (factory_id, sequence)
);
CREATE TRIGGER foreman_archive_no_update BEFORE UPDATE ON foreman_archive
BEGIN SELECT RAISE(ABORT, 'foreman_archive is append-only'); END;
CREATE TRIGGER foreman_archive_no_delete BEFORE DELETE ON foreman_archive
BEGIN SELECT RAISE(ABORT, 'foreman_archive is append-only'); END;
CREATE TRIGGER foreman_archive_no_replace BEFORE INSERT ON foreman_archive
WHEN EXISTS (SELECT 1 FROM foreman_archive WHERE factory_id = NEW.factory_id AND sequence = NEW.sequence)
BEGIN SELECT RAISE(ABORT, 'foreman_archive is append-only'); END;
`;

/** A pre-`openLeaseDb` file: no lease schema, no triggers, one legacy Archive table. */
async function legacyDb(): Promise<{ readonly dir: string; readonly db: LeaseDb }> {
  const dir = await newDir();
  const path = join(dir, "hub-state.sqlite");
  const connection = openStore(path);
  const db: LeaseDb = { path, connection, close: () => connection.close() };
  openDbs.push(db);
  connection.exec(LEGACY_ARCHIVE);
  return { dir, db };
}

function tableSql(db: LeaseDb, table: string): string {
  const row = db.connection
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as unknown as { readonly sql: string };
  return row.sql;
}

function rootpageOf(db: LeaseDb, table: string): number {
  const row = db.connection
    .prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as unknown as { readonly rootpage: number };
  return row.rootpage;
}

describe("foreman archive schema", () => {
  it("openLeaseDb creates the seven foreman tables", async () => {
    const db = await newDb();
    const names = (
      db.connection
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as unknown as { name: string }[]
    ).map((row) => row.name);

    for (const table of TABLES) {
      expect(names).toContain(table);
    }
  });

  it("each foreman table has exactly its declared columns", async () => {
    const db = await newDb();

    for (const table of TABLES) {
      expect(columnsOf(db, table).sort()).toEqual([...DECLARED_COLUMNS[table]].sort());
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

  it("commits no row when the second insert of one batch fails", async () => {
    const db = await newDb();
    // A trigger aborts the second row of the batch: the first must not survive with it.
    db.connection.exec(`
      CREATE TRIGGER refuse_second BEFORE INSERT ON foreman_archive
      WHEN NEW.text = 'second'
      BEGIN SELECT RAISE(ABORT, 'refused'); END;
    `);

    expect(() =>
      appendArchiveEntries(db, [
        { ...entryFor("factory-a", 1), text: "first" },
        { ...entryFor("factory-a", 2), text: "second" },
      ]),
    ).toThrow(/refused/);
    expect(listArchiveEntries(db, factoryId("factory-a"))).toEqual([]);
    expect(db.connection.isTransaction).toBe(false);
  });

  it("inserts a human row", async () => {
    const db = await newDb();

    const entry = appendArchiveEntry(db, {
      factoryId: factoryId("factory-a"),
      wakeId: "episode-1",
      attempt: 1,
      kind: "human",
      occurredAt: at(1),
      text: "hello foreman",
    });

    expect(entry).toMatchObject({ kind: "human", text: "hello foreman" });
    expect(listArchiveEntries(db, factoryId("factory-a"))).toEqual([entry]);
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

  it("listEpisodeEntries returns one episode's rows in sequence order", async () => {
    const db = await newDb();

    appendArchiveEntry(db, { ...entryFor("factory-a", 1), wakeId: "episode-1" });
    appendArchiveEntry(db, { ...entryFor("factory-a", 2), wakeId: "episode-2" });
    appendArchiveEntry(db, { ...entryFor("factory-a", 3), wakeId: "episode-1" });
    appendArchiveEntry(db, { ...entryFor("factory-b", 1), wakeId: "episode-1" });

    const listed = listEpisodeEntries(db, factoryId("factory-a"), "episode-1");

    expect(listed.map((entry) => entry.text)).toEqual(["entry 1", "entry 3"]);
    expect(listEpisodeEntries(db, factoryId("factory-a"), "episode-9")).toEqual([]);
  });
});

function claimFor(factory: string, wakeId: string, snapshot = "snap-1") {
  return { factoryId: factoryId(factory), wakeId, snapshot };
}

/** Full row contents, so the reopen case compares values and not just counts. */
function episodeRows(db: LeaseDb) {
  return db.connection
    .prepare(
      "SELECT factory_id, wake_id, attempt, step, transition, at FROM foreman_episode_transitions ORDER BY attempt, step",
    )
    .all();
}

function countRows(db: LeaseDb, table: (typeof TABLES)[number]): number {
  return (
    db.connection.prepare(`SELECT COUNT(*) AS rows FROM ${table}`).get() as unknown as {
      rows: number;
    }
  ).rows;
}

describe("foreman wake claim", () => {
  it("claimWake claims once and freezes identity version 1 with the current archive mark", async () => {
    const db = await newDb();
    appendArchiveEntry(db, entryFor("factory-a", 1));
    appendArchiveEntry(db, entryFor("factory-a", 2));

    const result = claimWake(db, claimFor("factory-a", "wake-1", '{"charter":"v1"}'));

    expect(result.outcome).toBe("claimed");
    expect(result.claim).toMatchObject({
      factoryId: factoryId("factory-a"),
      wakeId: "wake-1",
      identityVersion: 1,
      archiveAfter: 2,
    });

    const identity = db.connection
      .prepare(
        "SELECT version, archive_after, snapshot, created_at FROM foreman_identity_versions WHERE factory_id = ?",
      )
      .get("factory-a") as unknown as {
      version: number;
      archive_after: number;
      snapshot: string;
      created_at: string;
    };
    expect(identity).toEqual({
      version: 1,
      archive_after: 2,
      snapshot: '{"charter":"v1"}',
      created_at: result.claim.claimedAt,
    });
  });

  it("claimWake on a claimed wake returns duplicate with the original claim and writes no row", async () => {
    const db = await newDb();
    const first = claimWake(db, claimFor("factory-a", "wake-1", "snap-1"));

    const second = claimWake(db, claimFor("factory-a", "wake-1", "snap-2"));

    expect(second.outcome).toBe("duplicate");
    expect(second.claim).toEqual(first.claim);
    expect(countRows(db, "foreman_identity_versions")).toBe(1);
    expect(countRows(db, "foreman_wake_claims")).toBe(1);
    const identity = db.connection
      .prepare(
        "SELECT snapshot FROM foreman_identity_versions WHERE factory_id = ? AND version = 1",
      )
      .get("factory-a") as unknown as { snapshot: string };
    expect(identity.snapshot).toBe("snap-1");
    // A redelivery rolls back, so the next write must still be able to start a transaction.
    expect(db.connection.isTransaction).toBe(false);
    expect(claimWake(db, claimFor("factory-a", "wake-2")).outcome).toBe("claimed");
  });

  it("claimWake for a second wake freezes identity version 2", async () => {
    const db = await newDb();
    claimWake(db, claimFor("factory-a", "wake-1"));
    appendArchiveEntry(db, entryFor("factory-a", 1));

    const result = claimWake(db, claimFor("factory-a", "wake-2"));

    expect(result.outcome).toBe("claimed");
    expect(result.claim.identityVersion).toBe(2);
    expect(result.claim.archiveAfter).toBe(1);
  });
});

describe("foreman episode transitions", () => {
  it("appendEpisodeTransition numbers steps 1..n per episode", async () => {
    const db = await newDb();
    const append = (attempt: number): number[] =>
      (["opened", "admitted", "sealed"] as const).map(
        (transition) =>
          appendEpisodeTransition(db, {
            factoryId: factoryId("factory-a"),
            wakeId: "wake-1",
            attempt,
            transition,
            at: at(1),
          }).step,
      );

    expect(append(1)).toEqual([1, 2, 3]);
    expect(append(2)).toEqual([1, 2, 3]);
    expect(append(1)).toEqual([4, 5, 6]);
  });

  it("listRecordedFactories lists each factory with a transition row once, in id order", async () => {
    const db = await newDb();
    const append = (factory: string, wakeId: string): void => {
      appendEpisodeTransition(db, {
        factoryId: factoryId(factory),
        wakeId,
        attempt: 0,
        transition: "opened",
        at: at(1),
      });
    };

    append("factory-b", "wake-1");
    append("factory-a", "wake-1");
    append("factory-a", "wake-2");

    expect(listRecordedFactories(db)).toEqual([factoryId("factory-a"), factoryId("factory-b")]);
  });
});

describe("foreman replay projection", () => {
  it("replayProjection returns the frozen snapshot and only entries after the freeze mark", async () => {
    const db = await newDb();
    appendArchiveEntry(db, entryFor("factory-a", 1));
    appendArchiveEntry(db, entryFor("factory-a", 2));
    const claim = claimWake(db, claimFor("factory-a", "wake-1", "snap-1"));
    appendArchiveEntry(db, entryFor("factory-a", 3));

    const result = replayProjection(db, {
      factoryId: factoryId("factory-a"),
      identityVersion: claim.claim.identityVersion,
      throughSequence: 3,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.identity).toMatchObject({
      version: 1,
      archiveAfter: 2,
      snapshot: "snap-1",
    });
    expect(result.value.entries.map((entry) => entry.text)).toEqual(["entry 3"]);
  });

  it("replayProjection cuts at throughSequence: cutoff 0 drops the row cutoff 3 returns", async () => {
    const db = await newDb();
    const claim = claimWake(db, claimFor("factory-a", "wake-1", "snap-1"));
    appendArchiveEntry(db, entryFor("factory-a", 3));
    const input = {
      factoryId: factoryId("factory-a"),
      identityVersion: claim.claim.identityVersion,
    };

    const atZero = replayProjection(db, { ...input, throughSequence: 0 });
    const atThree = replayProjection(db, { ...input, throughSequence: 3 });

    if (!atZero.ok) throw new Error(atZero.error.code);
    if (!atThree.ok) throw new Error(atThree.error.code);
    // One store, two cutoffs: the row exists either way and the bound is what decides.
    expect(atZero.value.entries).toEqual([]);
    expect(atThree.value.entries.map((entry) => entry.text)).toEqual(["entry 3"]);
  });

  it("returns only entries up to throughSequence", async () => {
    const db = await newDb();
    appendArchiveEntry(db, entryFor("factory-a", 1));
    appendArchiveEntry(db, entryFor("factory-a", 2));
    const claim = claimWake(db, claimFor("factory-a", "wake-1", "snap-1"));
    appendArchiveEntry(db, entryFor("factory-a", 3));
    appendArchiveEntry(db, entryFor("factory-a", 4));

    const result = replayProjection(db, {
      factoryId: factoryId("factory-a"),
      identityVersion: claim.claim.identityVersion,
      throughSequence: 3,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.entries.map((entry) => entry.text)).toEqual(["entry 3"]);
  });

  it("a later archive append does not change the replay at the recorded cutoff", async () => {
    const db = await newDb();
    const claim = claimWake(db, claimFor("factory-a", "wake-1", "snap-1"));
    appendArchiveEntry(db, entryFor("factory-a", 1));
    const input = {
      factoryId: factoryId("factory-a"),
      identityVersion: claim.claim.identityVersion,
      throughSequence: 1,
    };

    const before = replayProjection(db, input);
    appendArchiveEntry(db, entryFor("factory-a", 2));
    const after = replayProjection(db, input);

    if (!before.ok) throw new Error(before.error.code);
    if (!after.ok) throw new Error(after.error.code);
    expect(after.value.entries).toEqual(before.value.entries);
    expect(after.value.entries.map((entry) => entry.text)).toEqual(["entry 1"]);
  });

  it("replayProjection for an unknown version returns NOT_FOUND", async () => {
    const db = await newDb();

    const result = replayProjection(db, {
      factoryId: factoryId("factory-a"),
      identityVersion: 9,
      throughSequence: 0,
    });

    expect(result).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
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
      INSERT INTO foreman_turn_claims VALUES ('factory-a', 'turn-1', 'episode-1', 1, '${at(1)}');
      INSERT INTO foreman_episode_processes VALUES ('factory-a', 'episode-1', 4242, '${at(1)}');
      INSERT INTO foreman_model_calls VALUES ('factory-a', 'episode-1', 'turn-1', 1, NULL, NULL, NULL, NULL, '${at(1)}');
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

  it("same-key INSERT OR REPLACE/IGNORE aborts, keeps the row, and a fresh key still inserts", async () => {
    const db = await newDb();
    db.connection.exec(`
      INSERT INTO foreman_wake_claims VALUES ('factory-a', 'wake-1', 1, '${at(1)}');
      INSERT INTO foreman_identity_versions VALUES ('factory-a', 1, 0, '{}', '${at(1)}');
      INSERT INTO foreman_episode_transitions VALUES ('factory-a', 'wake-1', 1, 1, 'opened', '${at(1)}');
      INSERT INTO foreman_archive VALUES ('factory-a', 1, 'wake-1', 1, 'event', '${at(1)}', 'entry 1');
      INSERT INTO foreman_turn_claims VALUES ('factory-a', 'turn-1', 'episode-1', 1, '${at(1)}');
      INSERT INTO foreman_episode_processes VALUES ('factory-a', 'episode-1', 4242, '${at(1)}');
      INSERT INTO foreman_model_calls VALUES ('factory-a', 'episode-1', 'turn-1', 1, NULL, NULL, NULL, NULL, '${at(1)}');
    `);
    const stored: Record<(typeof TABLES)[number], string> = {
      foreman_wake_claims: `'factory-a', 'wake-1', 2, '${at(2)}'`,
      foreman_identity_versions: `'factory-a', 1, 9, '{"rewritten":true}', '${at(2)}'`,
      foreman_episode_transitions: `'factory-a', 'wake-1', 1, 1, 'refused', '${at(2)}'`,
      foreman_archive: `'factory-a', 1, 'wake-1', 1, 'outcome', '${at(2)}', 'rewritten'`,
      foreman_turn_claims: `'factory-a', 'turn-1', 'episode-9', 9, '${at(2)}'`,
      foreman_episode_processes: `'factory-a', 'episode-1', 9999, '${at(2)}'`,
      foreman_model_calls: `'factory-a', 'episode-1', 'turn-1', 1, 5, 5, 5, 5, '${at(2)}'`,
    };
    const fresh: Record<(typeof TABLES)[number], string> = {
      foreman_wake_claims: `'factory-a', 'wake-2', 2, '${at(2)}'`,
      foreman_identity_versions: `'factory-a', 2, 9, '{"fresh":true}', '${at(2)}'`,
      foreman_episode_transitions: `'factory-a', 'wake-1', 1, 2, 'sealed', '${at(2)}'`,
      foreman_archive: `'factory-a', 2, 'wake-1', 1, 'outcome', '${at(2)}', 'entry 2'`,
      foreman_turn_claims: `'factory-a', 'turn-2', 'episode-1', 2, '${at(2)}'`,
      foreman_episode_processes: `'factory-a', 'episode-2', 4242, '${at(2)}'`,
      foreman_model_calls: `'factory-a', 'episode-1', 'turn-1', 2, 1, NULL, NULL, 1, '${at(2)}'`,
    };

    for (const table of TABLES) {
      const before = db.connection.prepare(`SELECT * FROM ${table}`).all();
      for (const verb of ["REPLACE", "IGNORE"] as const) {
        expect(() =>
          db.connection.exec(`INSERT OR ${verb} INTO ${table} VALUES (${stored[table]})`),
        ).toThrow(/append-only/);
        expect(db.connection.prepare(`SELECT * FROM ${table}`).all()).toEqual(before);
      }

      expect(() =>
        db.connection.exec(`INSERT INTO ${table} VALUES (${fresh[table]})`),
      ).not.toThrow();
      expect(countRows(db, table)).toBe(2);
    }
  });
});

describe("foreman archive durability", () => {
  it("reopen keeps every row and turns the same wake into duplicate", async () => {
    const dir = await newDir();
    let db = await openDbAt(dir);
    appendArchiveEntry(db, entryFor("factory-a", 1));
    const first = claimWake(db, claimFor("factory-a", "wake-1", "snap-1"));
    const episode = (attempt: number, transition: EpisodeTransition, n: number) =>
      appendEpisodeTransition(db, {
        factoryId: factoryId("factory-a"),
        wakeId: "wake-1",
        attempt,
        transition,
        at: at(n),
      });
    episode(1, "opened", 1);
    episode(1, "admitted", 2);
    episode(2, "opened", 3);
    appendArchiveEntry(db, entryFor("factory-a", 2));

    const entries = listArchiveEntries(db, factoryId("factory-a"));
    const episodes = episodeRows(db);
    expect(episodes).toEqual([
      { factory_id: "factory-a", wake_id: "wake-1", attempt: 1, step: 1, transition: "opened", at: at(1) },
      { factory_id: "factory-a", wake_id: "wake-1", attempt: 1, step: 2, transition: "admitted", at: at(2) },
      { factory_id: "factory-a", wake_id: "wake-1", attempt: 2, step: 1, transition: "opened", at: at(3) },
    ]);
    const rows = TABLES.map((table) => countRows(db, table));
    expect(rows).toEqual([1, 1, 3, 2, 0, 0, 0]);
    closeDb(db);

    db = await openDbAt(dir);
    expect(listArchiveEntries(db, factoryId("factory-a"))).toEqual(entries);
    expect(episodeRows(db)).toEqual(episodes);
    const again = claimWake(db, claimFor("factory-a", "wake-1"));
    expect(again).toEqual({ outcome: "duplicate", claim: first.claim });
    expect(TABLES.map((table) => countRows(db, table))).toEqual(rows);
  });

  it("replayProjection is identical before and after reopen", async () => {
    const dir = await newDir();
    let db = await openDbAt(dir);
    appendArchiveEntry(db, entryFor("factory-a", 1));
    const claim = claimWake(db, claimFor("factory-a", "wake-1", "snap-1"));
    appendArchiveEntry(db, entryFor("factory-a", 2));
    const input = {
      factoryId: factoryId("factory-a"),
      identityVersion: claim.claim.identityVersion,
      throughSequence: 2,
    };

    const before = replayProjection(db, input);
    closeDb(db);

    db = await openDbAt(dir);
    expect(replayProjection(db, input)).toEqual(before);
    if (!before.ok) throw new Error(before.error.code);
    expect(before.value.entries.map((entry) => entry.text)).toEqual(["entry 2"]);
  });

  it("two connections on one state dir never share a sequence", async () => {
    const dir = await newDir();
    const first = await openDbAt(dir);
    const second = await openDbAt(dir);

    const sequences = [1, 2, 3, 4, 5, 6].map(
      (n) => appendArchiveEntry(n % 2 === 0 ? second : first, entryFor("factory-a", n)).sequence,
    );

    expect(sequences).toEqual([1, 2, 3, 4, 5, 6]);
    expect(listArchiveEntries(second, factoryId("factory-a"))).toEqual(
      listArchiveEntries(first, factoryId("factory-a")),
    );

    // A rival write transaction on the same file: with no busy waiting, the competing append
    // must refuse rather than read the sequence the rival is about to reuse.
    first.connection.exec("BEGIN IMMEDIATE");
    second.connection.exec("PRAGMA busy_timeout = 0");
    let refusal: number | undefined;
    try {
      appendArchiveEntry(second, entryFor("factory-a", 7));
    } catch (cause) {
      const code = cause instanceof Error && "errcode" in cause ? cause.errcode : undefined;
      refusal = typeof code === "number" ? code : undefined;
    } finally {
      first.connection.exec("COMMIT");
    }
    // SQLITE_BUSY / SQLITE_LOCKED: the contender is refused, not queued behind the rival.
    expect([5, 6]).toContain(refusal);

    // The lock is gone, so the next append is numbered after the rival's committed rows.
    expect(appendArchiveEntry(second, entryFor("factory-a", 7)).sequence).toBe(7);
    expect(listArchiveEntries(second, factoryId("factory-a"))).toEqual(
      listArchiveEntries(first, factoryId("factory-a")),
    );
  });

  it("snapshot and text round-trip verbatim", async () => {
    const snapshot = '{"charter":"v1","note":"line 1\\nline 2","quote":"\\"x\\"","check":"✓"}';
    const text = 'BEGIN\n  "quoted" — ✓\nEND';
    const dir = await newDir();
    let db = await openDbAt(dir);
    claimWake(db, claimFor("factory-a", "wake-1", snapshot));
    appendArchiveEntry(db, { ...entryFor("factory-a", 1), text });
    closeDb(db);

    db = await openDbAt(dir);
    const projection = replayProjection(db, {
      factoryId: factoryId("factory-a"),
      identityVersion: 1,
      throughSequence: 1,
    });
    if (!projection.ok) throw new Error(projection.error.code);
    expect(projection.value.identity.snapshot).toBe(snapshot);
    expect(projection.value.entries.map((entry) => entry.text)).toEqual([text]);
  });
});

describe("foreman human turn claim", () => {
  const human = (turnId: string, episodeId = "episode-1", text = "hello foreman", n = 1) => ({
    factoryId: factoryId("factory-a"),
    turnId,
    episodeId,
    occurredAt: at(n),
    text,
  });

  it("claims a human turn once and answers duplicate with the first claim", async () => {
    const db = await newDb();

    const first = claimHumanTurn(db, human("turn-1", "episode-1", "first text", 1));
    const duplicate = claimHumanTurn(db, human("turn-1", "episode-1", "second text", 2));

    expect(first.outcome).toBe("claimed");
    expect(first.claim).toEqual({
      factoryId: factoryId("factory-a"),
      turnId: "turn-1",
      episodeId: "episode-1",
      humanSequence: 1,
      ordinal: 1,
      claimedAt: at(1),
    });
    expect(duplicate).toEqual({ outcome: "duplicate", claim: first.claim });
    expect(findHumanTurn(db, { factoryId: factoryId("factory-a"), turnId: "turn-1" })).toEqual(
      first.claim,
    );
    expect(findHumanTurn(db, { factoryId: factoryId("factory-a"), turnId: "turn-9" })).toBeUndefined();
    expect(countRows(db, "foreman_turn_claims")).toBe(1);

    const rows = db.connection
      .prepare("SELECT sequence, attempt, kind, text FROM foreman_archive")
      .all() as unknown as { sequence: number; attempt: number; kind: string; text: string }[];
    expect(rows).toEqual([
      { sequence: 1, attempt: 1, kind: "human", text: "first text" },
    ]);
  });

  it("numbers each human turn of an episode with its own attempt", async () => {
    const db = await newDb();

    claimHumanTurn(db, human("turn-1", "episode-1", "one", 1));
    const second = claimHumanTurn(db, human("turn-2", "episode-1", "two", 2));

    expect(second.claim.humanSequence).toBe(2);
    expect(second.claim.ordinal).toBe(2);
    expect(claimHumanTurn(db, human("turn-2", "episode-1", "two", 2)).claim.ordinal).toBe(2);
    expect(
      db.connection
        .prepare("SELECT attempt FROM foreman_archive WHERE kind = 'human' ORDER BY sequence")
        .all(),
    ).toEqual([{ attempt: 1 }, { attempt: 2 }]);
  });

  it("writes the human row in the same transaction as its claim", async () => {
    const db = await newDb();
    // The claim insert fails after the human row insert has already run, so only a rollback can
    // leave neither row behind.
    db.connection.exec(
      "CREATE TRIGGER reject_claim BEFORE INSERT ON foreman_turn_claims BEGIN SELECT RAISE(ABORT, 'rejected'); END",
    );

    expect(() => claimHumanTurn(db, human("turn-1"))).toThrow(/rejected/);

    expect(countRows(db, "foreman_turn_claims")).toBe(0);
    expect(countRows(db, "foreman_archive")).toBe(0);
    expect(db.connection.isTransaction).toBe(false);

    db.connection.exec("DROP TRIGGER reject_claim");
    expect(claimHumanTurn(db, human("turn-1"))).toMatchObject({
      outcome: "claimed",
      claim: { humanSequence: 1 },
    });
  });
});

describe("foreman episode open", () => {
  const snapshot = '{"standing":"standing text"}';
  const open = (db: LeaseDb, episodeId: string) =>
    openEpisode(db, { factoryId: factoryId("factory-a"), episodeId, snapshot });

  it("opens one episode and freezes its identity version and cutoff", async () => {
    const db = await newDb();
    appendArchiveEntry(db, entryFor("factory-a", 1));
    appendArchiveEntry(db, entryFor("factory-a", 2));

    const record = open(db, "episode-1");

    expect(record).toMatchObject({
      factoryId: factoryId("factory-a"),
      episodeId: "episode-1",
      identityVersion: 1,
      archiveAfter: 2,
    });
    expect(Date.parse(record.openedAt)).not.toBeNaN();
    expect(
      db.connection
        .prepare(
          "SELECT version, archive_after, snapshot, created_at FROM foreman_identity_versions WHERE factory_id = ?",
        )
        .get("factory-a"),
    ).toEqual({
      version: 1,
      archive_after: 2,
      snapshot,
      created_at: record.openedAt,
    });
    expect(
      db.connection
        .prepare(
          "SELECT attempt, step, transition, at FROM foreman_episode_transitions WHERE factory_id = ? AND wake_id = ?",
        )
        .all("factory-a", "episode-1"),
    ).toEqual([{ attempt: 0, step: 1, transition: "opened", at: record.openedAt }]);

    appendArchiveEntry(db, entryFor("factory-a", 3));
    expect(open(db, "episode-2")).toMatchObject({ identityVersion: 2, archiveAfter: 3 });
  });

  it("lists open episodes with their pgid", async () => {
    const db = await newDb();
    const first = open(db, "episode-a");
    const second = open(db, "episode-b");
    recordEpisodeProcess(db, {
      factoryId: factoryId("factory-a"),
      episodeId: "episode-a",
      pgid: 4242,
    });

    expect(listOpenEpisodes(db, factoryId("factory-a"))).toEqual([
      { ...first, pgid: 4242 },
      { ...second, pgid: null },
    ]);

    appendEpisodeTransition(db, {
      factoryId: factoryId("factory-a"),
      wakeId: "episode-a",
      attempt: 0,
      transition: "reclaimed",
      at: at(5),
    });
    expect(listOpenEpisodes(db, factoryId("factory-a"))).toEqual([{ ...second, pgid: null }]);
  });
});

describe("foreman model calls", () => {
  it("stores an absent count as null and a reported one as its number", async () => {
    const db = await newDb();

    appendModelCall(db, {
      factoryId: factoryId("factory-a"),
      episodeId: "episode-1",
      turnId: "turn-1",
      callIndex: 1,
      inputTokens: null,
      cacheReadTokens: 120,
      cacheWriteTokens: null,
      outputTokens: 30,
    });
    appendModelCall(db, {
      factoryId: factoryId("factory-a"),
      episodeId: "episode-1",
      turnId: "turn-1",
      callIndex: 2,
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
    });

    expect(
      db.connection
        .prepare(
          "SELECT call_index, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens FROM foreman_model_calls ORDER BY call_index",
        )
        .all(),
    ).toEqual([
      {
        call_index: 1,
        input_tokens: null,
        cache_read_tokens: 120,
        cache_write_tokens: null,
        output_tokens: 30,
      },
      {
        call_index: 2,
        input_tokens: null,
        cache_read_tokens: null,
        cache_write_tokens: null,
        output_tokens: null,
      },
    ]);
  });
});

describe("foreman archive tail", () => {
  const tailEntry = (n: number) => ({
    factoryId: factoryId("factory-a"),
    wakeId: "wake-1",
    attempt: 1,
    kind: "reply" as const,
    occurredAt: at(n),
    text: `row${n}`,
  });

  it("selects whole rows newest first under the byte budget and returns them oldest first", async () => {
    const db = await newDb();
    for (const n of [1, 2, 3, 4, 5, 6]) appendArchiveEntry(db, tailEntry(n));

    const tail = listArchiveTail(db, {
      factoryId: factoryId("factory-a"),
      beforeSequence: 6,
      byteBudget: 8,
    });

    expect(tail.map((entry) => entry.sequence)).toEqual([4, 5]);
    expect(tail.map((entry) => entry.text)).toEqual(["row4", "row5"]);
  });

  it("excludes the crossing row and every older row", async () => {
    const db = await newDb();
    for (const n of [1, 2, 3, 4, 5]) appendArchiveEntry(db, tailEntry(n));

    // 8 selected bytes plus a 4-byte row is 12, so row3 crosses and rows 1 and 2 stay out too.
    expect(
      listArchiveTail(db, {
        factoryId: factoryId("factory-a"),
        beforeSequence: 6,
        byteBudget: 11,
      }).map((entry) => entry.text),
    ).toEqual(["row4", "row5"]);
  });

  it("returns nothing when a row alone exceeds the budget", async () => {
    const db = await newDb();
    for (const n of [1, 2, 3]) appendArchiveEntry(db, tailEntry(n));

    expect(
      listArchiveTail(db, {
        factoryId: factoryId("factory-a"),
        beforeSequence: 100,
        byteBudget: 3,
      }),
    ).toEqual([]);
  });

  it("returns nothing for an empty archive, a zero budget or a negative budget", async () => {
    const empty = await newDb();
    expect(
      listArchiveTail(empty, {
        factoryId: factoryId("factory-a"),
        beforeSequence: 100,
        byteBudget: 100,
      }),
    ).toEqual([]);

    const db = await newDb();
    for (const n of [1, 2]) appendArchiveEntry(db, tailEntry(n));
    for (const byteBudget of [0, -8]) {
      expect(
        listArchiveTail(db, { factoryId: factoryId("factory-a"), beforeSequence: 100, byteBudget }),
      ).toEqual([]);
    }
  });

  it("returns nothing for a zero budget even when every row's text is empty", async () => {
    const db = await newDb();
    // Empty texts cost no bytes, but a zero budget still admits nothing.
    for (const _ of [1, 2]) appendArchiveEntry(db, { ...tailEntry(1), text: "" });

    expect(
      listArchiveTail(db, {
        factoryId: factoryId("factory-a"),
        beforeSequence: 100,
        byteBudget: 0,
      }),
    ).toEqual([]);
  });

  it("stops at beforeSequence", async () => {
    const db = await newDb();
    for (const n of [1, 2, 3, 4]) appendArchiveEntry(db, tailEntry(n));

    expect(
      listArchiveTail(db, {
        factoryId: factoryId("factory-a"),
        beforeSequence: 4,
        byteBudget: 100,
      }).map((entry) => entry.sequence),
    ).toEqual([1, 2, 3]);
    expect(
      listArchiveTail(db, {
        factoryId: factoryId("factory-a"),
        beforeSequence: 1,
        byteBudget: 100,
      }),
    ).toEqual([]);
  });

  it("counts UTF-8 bytes rather than characters", async () => {
    const db = await newDb();
    // Appended oldest first: "a" (1 byte), "中文" (6 bytes), "é" (2 bytes).
    for (const text of ["a", "\u4e2d\u6587", "\u00e9"]) {
      appendArchiveEntry(db, { ...tailEntry(1), text });
    }

    // 2 + 6 bytes fit exactly; a character count would have admitted the older "a" as well.
    expect(
      listArchiveTail(db, {
        factoryId: factoryId("factory-a"),
        beforeSequence: 100,
        byteBudget: 8,
      }).map((entry) => entry.text),
    ).toEqual(["\u4e2d\u6587", "\u00e9"]);
  });

  it("returns only the newest whole rows the budget admits from a large history", async () => {
    const db = await newDb();
    const values = Array.from({ length: 5_000 }, (_, index) => {
      const sequence = index + 1;
      return `('factory-a', ${sequence}, 'wake-1', 1, 'reply', '${at(1)}', '${String(sequence).padStart(4, "0")}')`;
    }).join(",");
    db.connection.exec(`INSERT INTO foreman_archive VALUES ${values}`);

    const tail = listArchiveTail(db, {
      factoryId: factoryId("factory-a"),
      beforeSequence: 5_001,
      byteBudget: 40,
    });

    // Ten 4-byte rows fit under 40 bytes; the eleventh would cross, so the other 4,990 stay out.
    expect(tail.map((entry) => entry.sequence)).toEqual([
      4_991, 4_992, 4_993, 4_994, 4_995, 4_996, 4_997, 4_998, 4_999, 5_000,
    ]);
  });
});

describe("foreman archive migration", () => {
  const legacyEntry = (n: number): string =>
    `('factory-a', ${n}, 'wake-1', 1, 'event', '${at(n)}', 'entry ${n}')`;

  it("rebuilds a pre-human table and keeps every row, its sequence and its triggers", async () => {
    const { db } = await legacyDb();
    db.connection.exec(`
      INSERT INTO foreman_archive VALUES ${legacyEntry(1)}, ${legacyEntry(2)};
    `);
    const before = db.connection
      .prepare("SELECT * FROM foreman_archive ORDER BY sequence")
      .all();

    migrateForemanArchive(db);

    expect(db.connection.prepare("SELECT * FROM foreman_archive ORDER BY sequence").all()).toEqual(
      before,
    );
    expect(tableSql(db, "foreman_archive")).toMatch(/human/u);
    expect(() =>
      appendArchiveEntry(db, {
        factoryId: factoryId("factory-a"),
        wakeId: "episode-1",
        attempt: 1,
        kind: "human",
        occurredAt: at(3),
        text: "hello",
      }),
    ).not.toThrow();

    expect(() => db.connection.exec("UPDATE foreman_archive SET text = text")).toThrow(/append-only/);
    expect(() => db.connection.exec("DELETE FROM foreman_archive")).toThrow(/append-only/);
    expect(() =>
      db.connection.exec(
        `INSERT OR REPLACE INTO foreman_archive VALUES ('factory-a', 1, 'wake-1', 1, 'outcome', '${at(1)}', 'rewritten')`,
      ),
    ).toThrow(/append-only/);
  });

  it("leaves a current table untouched", async () => {
    const db = await newDb();
    appendArchiveEntry(db, entryFor("factory-a", 1));
    const rootpage = rootpageOf(db, "foreman_archive");
    const sql = tableSql(db, "foreman_archive");

    migrateForemanArchive(db);

    expect(rootpageOf(db, "foreman_archive")).toBe(rootpage);
    expect(tableSql(db, "foreman_archive")).toBe(sql);
    expect(listArchiveEntries(db, factoryId("factory-a")).map((entry) => entry.text)).toEqual([
      "entry 1",
    ]);
  });

  it("rolls back to the old table, rows and triggers when the rebuild fails after its drop", async () => {
    const { db } = await legacyDb();
    db.connection.exec(`INSERT INTO foreman_archive VALUES ${legacyEntry(1)}`);
    const sql = tableSql(db, "foreman_archive");
    const rows = db.connection.prepare("SELECT * FROM foreman_archive").all();
    // An index named like one of the new tables survives the drop and makes the schema re-creation
    // after the drop and rename fail, so the rollback must restore the table that was already gone.
    db.connection.exec(
      "CREATE TABLE probe (x TEXT); CREATE INDEX foreman_turn_claims ON probe (x)",
    );

    expect(() => migrateForemanArchive(db)).toThrow(/already an index named foreman_turn_claims/u);

    expect(db.connection.isTransaction).toBe(false);
    expect(tableSql(db, "foreman_archive")).toBe(sql);
    expect(db.connection.prepare("SELECT * FROM foreman_archive").all()).toEqual(rows);
    expect(() => db.connection.exec("UPDATE foreman_archive SET text = text")).toThrow(/append-only/u);
    expect(() => db.connection.exec("DELETE FROM foreman_archive")).toThrow(/append-only/u);
    expect(() =>
      db.connection.exec(
        `INSERT OR REPLACE INTO foreman_archive VALUES ('factory-a', 1, 'wake-1', 1, 'outcome', '${at(1)}', 'rewritten')`,
      ),
    ).toThrow(/append-only/u);
    expect(() =>
      db.connection.exec(
        `INSERT INTO foreman_archive VALUES ('factory-a', 2, 'wake-1', 1, 'human', '${at(2)}', 'hello')`,
      ),
    ).toThrow(/CHECK/u);
  });

  it("still refuses update, delete and same-key insert after a rebuild and a reopen", async () => {
    const { dir, db } = await legacyDb();
    db.connection.exec(`INSERT INTO foreman_archive VALUES ${legacyEntry(1)}`);
    migrateForemanArchive(db);
    closeDb(db);

    const reopened = await openDbAt(dir);

    expect(() => reopened.connection.exec("UPDATE foreman_archive SET text = text")).toThrow(
      /append-only/u,
    );
    expect(() => reopened.connection.exec("DELETE FROM foreman_archive")).toThrow(/append-only/u);
    expect(() =>
      reopened.connection.exec(
        `INSERT OR REPLACE INTO foreman_archive VALUES ('factory-a', 1, 'wake-1', 1, 'outcome', '${at(1)}', 'rewritten')`,
      ),
    ).toThrow(/append-only/u);
    expect(tableSql(reopened, "foreman_archive")).toMatch(/human/u);
  });
});
