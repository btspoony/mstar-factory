import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openLeaseDb, type LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { createBus } from "./bus.js";
import { installShutdown, stop } from "./dev.js";
import { startServer, type ServerHandle } from "./server.js";
import { createStore } from "./store.js";

const dirs: string[] = [];
const servers: ServerHandle[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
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

describe("hub dev shutdown", () => {
  it("closes the listener and the lease handle when nothing is pending", async () => {
    const state = await mkdtemp(join(tmpdir(), "mstar-dev-state-"));
    dirs.push(state);
    const server = await startServer({
      port: 0,
      deps: {
        store: createStore(),
        bus: createBus(),
        db: openLeaseDb(state),
        slotCap: 1,
        ttlMs: 60_000,
      },
    });
    const db = fakeDb();

    expect(await stop(server, db)).toBe(true);
    expect(db.closed()).toBe(true);
    await expect(fetch(`http://127.0.0.1:${server.port}/health`)).rejects.toThrow();
  });

  it("reports a refusal and lets the same signal retry until it closes", async () => {
    const db = fakeDb();
    let refuse = true;
    const server: ServerHandle = {
      port: 0,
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

  it("does not run two shutdowns at once", async () => {
    const db = fakeDb();
    // `Promise.withResolvers` is es2024; the workspace targets es2023.
    const gate = deferred<void>();
    const server: ServerHandle = { port: 0, close: () => gate.promise };

    const first = stop(server, db);
    expect(await stop(server, db)).toBe(false);
    gate.resolve();
    expect(await first).toBe(true);
  });

  it("retries on a second signal after a refused shutdown", async () => {
    const db = fakeDb();
    let closeCalls = 0;
    const server: ServerHandle = {
      port: 0,
      close: () => {
        closeCalls += 1;
        return Promise.reject(new Error("HUB_PENDING_LANDINGS: f1/c1"));
      },
    };
    const exit = vi.fn();
    const owned = ["SIGINT", "SIGTERM"] as const;
    const before = owned.map((signal) => process.listeners(signal));

    try {
      installShutdown(server, db, exit);
      // `once` removes the handler after the refusal, so the second signal would do nothing.
      process.emit("SIGTERM", "SIGTERM");
      process.emit("SIGTERM", "SIGTERM");
      await vi.waitFor(() => expect(closeCalls).toBe(2));
      expect(exit).not.toHaveBeenCalled();
    } finally {
      // Remove only the handlers this test installed; vitest keeps its own.
      owned.forEach((signal, index) => {
        for (const listener of process.listeners(signal)) {
          if (!before[index]?.includes(listener)) process.removeListener(signal, listener);
        }
      });
    }
  });
});
