import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openLeaseDb, type LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { createBus } from "./bus.js";
import { installShutdown, portFromEnv, stop } from "./serve.js";
import { startServer, type ServerHandle } from "./server.js";
import { createStore } from "./store.js";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";

const dirs: string[] = [];
const servers: ServerHandle[] = [];
const dbs: LeaseDb[] = [];
/** Signal handlers a test installed; removed in `afterEach` so none survives into the next test. */
const signalCleanups: (() => void)[] = [];

/** Takes over SIGINT/SIGTERM for one test and restores the previous listener set on cleanup. */
function ownSignals(): () => void {
  const signals = ["SIGINT", "SIGTERM"] as const;
  const before = signals.map((signal) => process.listeners(signal));
  const cleanup = (): void => {
    signals.forEach((signal, index) => {
      for (const listener of process.listeners(signal)) {
        if (!before[index]?.includes(listener)) process.removeListener(signal, listener);
      }
    });
  };
  signalCleanups.push(cleanup);
  return cleanup;
}

afterEach(async () => {
  for (const cleanup of signalCleanups.splice(0)) cleanup();
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** `Promise.withResolvers` is es2024; the workspace targets es2023. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function fakeDb(): Pick<LeaseDb, "close"> & { closed: () => boolean } {
  let closed = false;
  return {
    close: () => {
      closed = true;
    },
    closed: () => closed,
  };
}

async function openDb(): Promise<LeaseDb> {
  const state = await mkdtemp(join(tmpdir(), "mstar-dev-state-"));
  dirs.push(state);
  const db = await openLeaseDb(state, openStore);
  dbs.push(db);
  return db;
}

/** A live server whose deps use `db`; registered so `afterEach` closes it even after a failure. */
async function openServer(db: LeaseDb): Promise<ServerHandle> {
  const server = await startServer({
    port: 0,
    deps: { store: createStore(), bus: createBus(), token: "dev-test-token", db, slotCap: 1, ttlMs: 60_000 },
  });
  servers.push(server);
  return server;
}

describe("hub dev port", () => {
  it("takes MSTAR_HUB_PORT, defaulting to 4270 and allowing 0 for the OS", () => {
    expect(portFromEnv(undefined)).toBe(4270);
    expect(portFromEnv("0")).toBe(0);
    expect(portFromEnv("4270")).toBe(4270);
    expect(portFromEnv("65535")).toBe(65_535);
  });

  it("refuses anything that is not a port instead of binding another one", () => {
    for (const value of ["", "abc", "-1", "1.5", "65536", "0x10", "4270 "]) {
      expect(() => portFromEnv(value)).toThrow(/^HUB_PORT_INVALID: /);
    }
  });
});

describe("hub dev shutdown", () => {
  it("closes the listener and the lease handle when nothing is pending", async () => {
    const db = await openDb();
    const server = await openServer(db);

    expect(await stop(server, db)).toBe(true);
    expect(() => db.connection.exec("SELECT 1")).toThrow(/database is not open/);
    await expect(fetch(`http://127.0.0.1:${server.port}/health`)).rejects.toThrow();
  });

  it("reports a refusal and lets the same signal retry until it closes", async () => {
    ownSignals();
    const db = fakeDb();
    let refuse = true;
    const server: ServerHandle = {
      port: 0,
      address: "127.0.0.1",
      close: () =>
        refuse ? Promise.reject(new Error("HUB_PENDING_LANDINGS: f1/c1")) : Promise.resolve(),
    };

    const exit = vi.fn();
    const attempt = installShutdown(server, db, exit);

    expect(await attempt()).toBe(false);
    expect(exit).not.toHaveBeenCalled();
    expect(db.closed()).toBe(false);

    // The pending landing was recovered, so the same signal now closes the Hub.
    refuse = false;
    expect(await attempt()).toBe(true);
    expect(exit).toHaveBeenCalledWith(0);
    expect(db.closed()).toBe(true);
  });

  it("joins one shutdown instead of starting a second", async () => {
    const db = fakeDb();
    const gate = deferred<boolean>();
    let calls = 0;
    const server: ServerHandle = {
      port: 0,
      address: "127.0.0.1",
      close: () => {
        calls += 1;
        return gate.promise.then(() => undefined);
      },
    };

    const first = stop(server, db);
    // The same attempt answers every graceful caller: one close, one outcome, one DB close.
    expect(stop(server, db)).toBe(first);
    gate.resolve(true);
    expect(await first).toBe(true);
    expect(calls).toBe(1);
    expect(db.closed()).toBe(true);
  });

  it("escalates a stuck graceful close on the second signal instead of waiting", async () => {
    const cleanup = ownSignals();
    const db = fakeDb();
    const closes: boolean[] = [];
    // Mirrors `ServerHandle.close`: both calls share one attempt, parked until force upgrades it.
    const parked = deferred<void>();
    let forced = false;
    const shared = parked.promise;
    const server: ServerHandle = {
      port: 0,
      address: "127.0.0.1",
      close: (force = false) => {
        closes.push(force);
        if (force) {
          forced = true;
          parked.resolve();
        }
        return shared;
      },
    };
    const exit = vi.fn();

    try {
      installShutdown(server, db, exit);
      process.emit("SIGTERM", "SIGTERM");
      await vi.waitFor(() => expect(closes).toEqual([false]));
      process.emit("SIGTERM", "SIGTERM");

      // The second signal upgrades the parked attempt and settles it; nothing waits for the gate.
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
      expect(forced).toBe(true);
      expect(db.closed()).toBe(true);
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      parked.resolve();
      cleanup();
    }
  });

  it("exits non-zero when the forced stop does not report success", async () => {
    const cleanup = ownSignals();
    const db = fakeDb();
    let calls = 0;
    const server: ServerHandle = {
      port: 0,
      address: "127.0.0.1",
      close: (force = false) => {
        calls += 1;
        // Graceful attempts refused; the forced attempt also fails to report success.
        return force ? Promise.reject(new Error("drain failed")) : Promise.reject(new Error("HUB_PENDING_LANDINGS: f1/c1"));
      },
    };
    const exit = vi.fn();

    try {
      installShutdown(server, db, exit);
      for (let index = 0; index < 3; index += 1) process.emit("SIGTERM", "SIGTERM");
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
      expect(calls).toBe(3);
      // A failed forced stop must not claim a clean exit.
      expect(exit).not.toHaveBeenCalledWith(0);
      expect(db.closed()).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("retries on a second signal after a refused shutdown", async () => {
    const cleanup = ownSignals();
    const db = fakeDb();
    let closeCalls = 0;
    const server: ServerHandle = {
      port: 0,
      address: "127.0.0.1",
      close: () => {
        closeCalls += 1;
        return Promise.reject(new Error("HUB_PENDING_LANDINGS: f1/c1"));
      },
    };
    const exit = vi.fn();
    const before = ["SIGINT", "SIGTERM"].map((signal) => process.listenerCount(signal));

    installShutdown(server, db, exit);
    // `once` removes the handler after the refusal, so the second signal would do nothing.
    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGTERM", "SIGTERM");
    await vi.waitFor(() => expect(closeCalls).toBe(2));
    expect(exit).not.toHaveBeenCalled();
    // Two handlers are installed while the Hub runs.
    expect(process.listenerCount("SIGTERM")).toBe(before[1]! + 1);

    cleanup();
    // Observable restoration: the handlers `installShutdown` added are gone again.
    expect(["SIGINT", "SIGTERM"].map((signal) => process.listenerCount(signal))).toEqual(before);
  });
});
