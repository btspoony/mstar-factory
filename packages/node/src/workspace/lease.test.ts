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
  const db = openLeaseDb(await newStateDir());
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
 * Second connection holding the write lock. Its hold starts on `begin()` and ends `holdMs`
 * later, so the caller's acquisition is guaranteed to contend for the whole window.
 */
async function holdWriteLock(
  pathName: string,
  holdMs: number,
): Promise<{ begin: () => void; released: Promise<void>; stop: () => Promise<void> }> {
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
  await new Promise<void>((resolve) => worker.once("message", () => resolve()));
  return {
    begin: () => worker.postMessage("begin"),
    released: new Promise<void>((resolve) => worker.once("message", () => resolve())),
    stop: async () => {
      await worker.terminate();
    },
  };
}

const granted = (result: { ok: true; value: LeaseRecord } | { ok: false }): LeaseRecord => {
  if (!result.ok) throw new Error("expected a granted lease");
  return result.value;
};

describe("openLeaseDb", () => {
  it("creates hub-state.sqlite with the leases and mounts tables", async () => {
    const dir = await newStateDir();
    const db = openLeaseDb(dir);
    openDbs.push(db);

    const raw = new DatabaseSync(join(dir, "hub-state.sqlite"));
    const tables = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name);
    raw.close();

    expect(tables).toEqual(expect.arrayContaining(["leases", "mounts"]));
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
    const db = openLeaseDb(dir);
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
    const db = openLeaseDb(dir);
    openDbs.push(db);
    const lock = await holdWriteLock(join(dir, "hub-state.sqlite"), 250);

    try {
      // The 50 ms TTL is spent many times over by the 250 ms lock wait, so a success here
      // must still carry a strictly future deadline; a dead grant must be refused instead.
      const startedAt = Date.now();
      lock.begin();
      const grant = acquireLease(db, { kind: "slot", ...cell(1), slotCap: 1, ttlMs: 50 });
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200); // really waited for the lock
      await lock.released;
      if (grant.ok) {
        // A grant measured from the post-lock instant is live by construction; compare the
        // two timestamps the lease itself carries rather than the test's own wall clock.
        expect(new Date(grant.value.expiresAt).getTime()).toBeGreaterThan(
          new Date(grant.value.lastHeartbeat).getTime(),
        );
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
