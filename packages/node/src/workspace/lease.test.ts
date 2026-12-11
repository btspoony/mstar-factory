import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { cellId, factoryId, type CellId, type FactoryId } from "../domain/index.js";
import {
  acquireLease,
  listLeases,
  openLeaseDb,
  readLease,
  releaseLease,
  type LeaseDb,
  type LeaseRecord,
} from "./lease.js";

const dirs: string[] = [];
const openDbs: LeaseDb[] = [];

async function newStateDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-lease-"));
  dirs.push(dir);
  return dir;
}

async function newDb(): Promise<LeaseDb> {
  const db = await openLeaseDb(await newStateDir());
  openDbs.push(db);
  return db;
}

afterEach(async () => {
  for (const db of openDbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const cell = (n: number): { factoryId: FactoryId; cellId: CellId; pid: number } => ({
  factoryId: factoryId("factory-1"),
  cellId: cellId(`cell-${n}`),
  pid: 4000 + n,
});

/**
 * Second connection holding the write lock. `acquireLease` is synchronous, so the holder must
 * release itself from its own thread; the parent decides when by starting the countdown.
 */
async function holdWriteLock(
  pathName: string,
  holdMs: number,
): Promise<{ startCountdown: () => void; released: Promise<void>; stop: () => Promise<void> }> {
  const { promise: locked, resolve: onLocked } = deferred<void>();
  const { promise: released, resolve: onReleased } = deferred<void>();
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const { DatabaseSync } = require("node:sqlite");
     const db = new DatabaseSync(workerData.path);
     db.exec("BEGIN IMMEDIATE");
     parentPort.postMessage("locked");
     parentPort.once("message", () => {
       setTimeout(() => { db.exec("ROLLBACK"); db.close(); parentPort.postMessage("released"); },
         workerData.holdMs);
     });`,
    { eval: true, workerData: { path: pathName, holdMs } },
  );
  // `on` not `once`: the helper waits for two messages (locked, then released).
  worker.on("message", (message: string) => {
    if (message === "locked") onLocked();
    else onReleased();
  });
  await locked;
  return {
    startCountdown: () => worker.postMessage("begin"),
    released,
    stop: async () => {
      await worker.terminate();
    },
  };
}

/** `Promise.withResolvers` is es2024; this package targets es2023. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const granted = (result: { ok: true; value: LeaseRecord } | { ok: false }): LeaseRecord => {
  if (!result.ok) throw new Error("expected a granted lease");
  return result.value;
};

describe("openLeaseDb", () => {
  it("creates hub-state.sqlite with the leases and mounts tables", async () => {
    const dir = await newStateDir();
    const db = await openLeaseDb(dir);
    openDbs.push(db);

    const raw = new DatabaseSync(join(dir, "hub-state.sqlite"));
    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    raw.close();

    expect(tables).toEqual(expect.arrayContaining(["leases", "mounts"]));
  });

  it("upgrades a pre-human Archive file on open and keeps its rows", async () => {
    const dir = await newStateDir();
    const raw = new DatabaseSync(join(dir, "hub-state.sqlite"));
    raw.exec(`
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
      INSERT INTO foreman_archive VALUES
        ('factory-1', 1, 'wake-1', 1, 'event', '2026-01-01T00:00:01.000Z', 'entry 1'),
        ('factory-1', 2, 'wake-1', 1, 'reply', '2026-01-01T00:00:02.000Z', 'entry 2');
    `);
    raw.close();

    const db = await openLeaseDb(dir);
    openDbs.push(db);

    expect(
      db.connection
        .prepare("SELECT sequence, kind, text FROM foreman_archive ORDER BY sequence")
        .all(),
    ).toEqual([
      { sequence: 1, kind: "event", text: "entry 1" },
      { sequence: 2, kind: "reply", text: "entry 2" },
    ]);
    // `node:sqlite` returns untyped rows; the shape is fixed by this query.
    const table = db.connection
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'foreman_archive'")
      .get() as unknown as { readonly sql: string };
    expect(table.sql).toContain("human");
    expect(() => db.connection.exec("UPDATE foreman_archive SET text = text")).toThrow(/append-only/);
  });
});

describe("acquireLease slots", () => {
  it("grants the first slot and refuses a second at slotCap 1", async () => {
    const db = await newDb();
    const first = acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 60_000 });
    expect(first.ok).toBe(true);

    const second = acquireLease(db, { kind: "slot", ...cell(2), slotCap: 1, ttlMs: 60_000 });
    expect(second).toMatchObject({
      ok: false,
      error: { code: "LEASE_REFUSED", details: { reason: "waiting_global_slot" } },
    });
  });

  it("frees the slot on release and grants the next with a strictly higher epoch", async () => {
    const db = await newDb();
    const first = granted(acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 60_000 }));

    expect(releaseLease(db, first.leaseId).ok).toBe(true);
    expect(readLease(db, first.leaseId)).toEqual({ ok: true, value: undefined });

    const second = granted(acquireLease(db, { kind: "slot", ...cell(2), slotCap: 1, ttlMs: 60_000 }));
    expect(second.epoch).toBeGreaterThan(first.epoch);
  });
});

describe("acquireLease port slices", () => {
  it("refuses an overlapping slice and grants disjoint ranges", async () => {
    const db = await newDb();
    granted(
      acquireLease(db, {
        kind: "port_slice",
        ...cell(1),
        basePort: 4100,
        portCount: 10,
        ttlMs: 60_000,
      }),
    );

    const overlap = acquireLease(db, {
      kind: "port_slice",
      ...cell(2),
      basePort: 4105,
      portCount: 10,
      ttlMs: 60_000,
    });
    expect(overlap).toMatchObject({
      ok: false,
      error: { code: "LEASE_REFUSED", details: { reason: "waiting_port_slice" } },
    });

    const disjoint = granted(
      acquireLease(db, {
        kind: "port_slice",
        ...cell(3),
        basePort: 4110,
        portCount: 10,
        ttlMs: 60_000,
      }),
    );
    expect(disjoint.basePort).toBe(4110);
    expect(disjoint.portCount).toBe(10);
  });
});

describe("acquireLease validation", () => {
  it("refuses a NaN basePort and leaves the table unchanged", async () => {
    const db = await newDb();
    const kept = granted(acquireLease(db, { kind: "slot", ...cell(1), slotCap: 5, ttlMs: 60_000 }));

    const refused = acquireLease(db, {
      kind: "port_slice",
      ...cell(9),
      basePort: Number.NaN,
      portCount: 2,
      ttlMs: 60_000,
    });
    expect(refused.ok).toBe(false);

    expect(listLeases(db, cellId("cell-9"))).toEqual([]);
    expect(readLease(db, kept.leaseId)).toMatchObject({ ok: true, value: { leaseId: kept.leaseId } });
  });

  it("refuses a sub-millisecond TTL instead of granting an already-dead lease", async () => {
    const db = await newDb();

    const grant = acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 0.5 });
    expect(grant).toMatchObject({
      ok: false,
      error: { code: "LEASE_REFUSED", details: { reason: "invalid_request", field: "ttlMs" } },
    });

    // Nothing was written, so the same slot is still free for the next caller.
    const live = granted(acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 60_000 }));
    expect(new Date(live.expiresAt).getTime()).toBeGreaterThan(
      new Date(live.lastHeartbeat).getTime(),
    );

    // An immediately following acquire on the same slot is refused: the grant is live.
    expect(acquireLease(db, { kind: "slot", ...cell(2), slotCap: 1, ttlMs: 60_000 })).toMatchObject({
      ok: false,
      error: { code: "LEASE_REFUSED", details: { reason: "waiting_global_slot" } },
    });
  });
});

describe("acquireLease contention", () => {
  it("returns LEASE_REFUSED instead of throwing when another connection holds the write lock", async () => {
    const dir = await newStateDir();
    const db = await openLeaseDb(dir);
    openDbs.push(db);

    const rival = new DatabaseSync(join(dir, "hub-state.sqlite"));
    rival.exec("BEGIN IMMEDIATE");
    db.connection.exec("PRAGMA busy_timeout = 10");
    try {
      expect(acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 60_000 })).toMatchObject({
        ok: false,
        error: { code: "LEASE_REFUSED", details: { busy: true } },
      });
    } finally {
      rival.exec("ROLLBACK");
      rival.close();
    }

    expect(acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 60_000 }).ok).toBe(true);
  });

  it("never grants a lease whose deadline already passed while waiting for the lock", async () => {
    const dir = await newStateDir();
    const db = await openLeaseDb(dir);
    openDbs.push(db);
    const lock = await holdWriteLock(join(dir, "hub-state.sqlite"), 250);

    try {
      // The holder releases 250 ms after the countdown starts, which the 50 ms TTL cannot outlast.
      // Whether the grant is refused or granted, the contract is checked against the real clock
      // at the moment of return — not against the record's own two timestamps.
      lock.startCountdown();
      const grant = acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 50 });
      await lock.released;
      if (grant.ok) {
        expect(Date.parse(grant.value.expiresAt)).toBeGreaterThan(Date.now());
        expect(Date.parse(grant.value.lastHeartbeat)).toBeLessThanOrEqual(Date.now());
      } else {
        // The lock was released in time (busy_timeout 5 s), so this is the deadline refusal,
        // not a busy shortcut.
        expect(grant.error.details.busy).toBeUndefined();
        expect(grant.error.details).toMatchObject({ reason: "invalid_request", field: "ttlMs" });
      }

      // Whatever happened, the slot is free again for a normal grant that stays live.
      if (grant.ok) releaseLease(db, grant.value.leaseId);
      const live = granted(acquireLease(db, { kind: "slot", ...cell(2), slotCap: 1, ttlMs: 60_000 }));
      expect(new Date(live.expiresAt).getTime()).toBeGreaterThan(Date.now());
      expect(acquireLease(db, { kind: "slot", ...cell(3), slotCap: 1, ttlMs: 60_000 })).toMatchObject({
        ok: false,
        error: { code: "LEASE_REFUSED", details: { reason: "waiting_global_slot" } },
      });
    } finally {
      await lock.stop();
    }
  });
});

describe("acquireLease return contract", () => {
  it("never returns success for a lease that expired during insert/commit", async () => {
    const db = await newDb();
    // A test-owned slow function inside the trigger stalls the write after the pre-commit
    // check, so the 5 ms deadline passes before COMMIT returns.
    // One declared parameter: node:sqlite infers the SQL arity from the function length.
    db.connection.function("stall", (value) => {
      const until = Date.now() + 40;
      while (Date.now() < until) {
        // busy-wait: the transaction is the only writer, so this cannot deadlock
      }
      return value;
    });
    db.connection.exec(
      "CREATE TRIGGER stall_insert BEFORE INSERT ON leases BEGIN SELECT stall(NEW.pid); END",
    );

    // The 40 ms stall is spent many times over by a 5 ms TTL, so this must be refused:
    // returning ok here would hand back a lease that was already dead at the return.
    expect(acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 5 })).toMatchObject({
      ok: false,
      error: { code: "LEASE_REFUSED", details: { reason: "invalid_request", field: "ttlMs" } },
    });

    // The dead row was expired in place, so the slot is free again and no row stays live.
    expect(listLeases(db, cellId("cell-1"))).toEqual([]);
    expect(acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 60_000 }).ok).toBe(true);
  });
});

describe("acquireLease rollback", () => {
  it("leaves no partial row when a write fails inside the transaction", async () => {
    const db = await newDb();
    // Test-owned trigger: the insert fails after BEGIN IMMEDIATE has taken the write lock.
    db.connection.exec(
      "CREATE TRIGGER boom BEFORE INSERT ON leases WHEN NEW.pid = 4009 BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );

    expect(() =>
      acquireLease(db, { kind: "slot", ...cell(9), slotCap: 5, ttlMs: 60_000 }),
    ).toThrow();

    expect(db.connection.isTransaction).toBe(false);
    expect(listLeases(db, cellId("cell-9"))).toEqual([]);
    expect(granted(acquireLease(db, { kind: "slot", ...cell(1), slotCap: 5, ttlMs: 60_000 })).epoch).toBe(1);
  });
});
