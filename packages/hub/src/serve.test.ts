import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openLeaseDb, type LeaseDb } from "@mstar-factory/node";
import { startServer, type ServerHandle } from "./server.js";
import { startListener, stop, type ListenerSeams } from "./serve.js";
import { readToken } from "./token.js";

/** Every lease handle the listener opened, so a failed start can be checked for closing it. */
const opened: LeaseDb[] = [];

const dirs: string[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) if (db.connection.isOpen) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mstar-serve-"));
  dirs.push(dir);
  return dir;
}

/** Seams carrying the real calls plus a recorder for every lease handle opened. */
function trackingSeams(overrides: ListenerSeams = {}): ListenerSeams {
  return {
    ...overrides,
    openDb: (dir) => {
      const db = (overrides.openDb ?? openLeaseDb)(dir);
      opened.push(db);
      return db;
    },
  };
}

async function boundPort(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

describe("hub startListener", () => {
  it("binds a free port, publishes the token after the bind and prints the ready line", async () => {
    const dir = stateDir();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const hub = await startListener({ dir }, 0);
    try {
      expect(hub.port).toBeGreaterThan(0);
      expect(hub.port).toBe(hub.server.port);
      // Published only once the listener owns the port; the file answers with the live bearer.
      expect(readToken(dir)).toBe(hub.token);
      expect(hub.db.connection.isOpen).toBe(true);
      expect(log).toHaveBeenCalledWith(
        `hub: listening on http://127.0.0.1:${hub.port} (state ${dir})`,
      );
      const health = await fetch(`http://127.0.0.1:${hub.port}/health`);
      expect(health.status).toBe(200);
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("rejects an occupied port, writes no token and closes the lease database", async () => {
    const dir = stateDir();
    const blocker = createServer();
    const port = await boundPort(blocker);
    try {
      await expect(startListener({ dir }, port, trackingSeams())).rejects.toThrow(
        /^HUB_PORT_OCCUPIED/,
      );
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    expect(readToken(dir)).toBeUndefined();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.connection.isOpen).toBe(false);
  });

  it("closes the lease database and opens no listener when token generation fails", async () => {
    const dir = stateDir();
    let binds = 0;
    const start: NonNullable<ListenerSeams["startServer"]> = async () => {
      binds += 1;
      throw new Error("must not bind");
    };

    await expect(
      startListener(
        { dir },
        0,
        trackingSeams({
          generateToken: () => {
            throw new Error("ENTROPY_UNAVAILABLE");
          },
          startServer: start,
        }),
      ),
    ).rejects.toThrow("ENTROPY_UNAVAILABLE");

    expect(binds).toBe(0);
    expect(readToken(dir)).toBeUndefined();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.connection.isOpen).toBe(false);
  });

  it("rejects an unwritable token directory and closes the listener and lease database", async () => {
    const dir = stateDir();
    // A directory in the token's place fails the rename after the listener has already bound.
    mkdirSync(join(dir, "hub.token"));
    let bound: ServerHandle | undefined;
    let closed = false;
    const start: NonNullable<ListenerSeams["startServer"]> = async (input) => {
      const handle = await startServer(input);
      bound = handle;
      return {
        ...handle,
        close: (force?: boolean) => {
          closed = true;
          return handle.close(force);
        },
      };
    };

    await expect(
      startListener({ dir }, 0, trackingSeams({ startServer: start })),
    ).rejects.toThrow(/^HUB_TOKEN_UNWRITABLE: /);

    expect(bound?.port).toBeGreaterThan(0);
    expect(closed).toBe(true);
    // The publication never replaced the directory and left no staging file behind.
    expect(statSync(join(dir, "hub.token")).isDirectory()).toBe(true);
    expect(readdirSync(dir).filter((entry) => entry.startsWith("hub.token.new-"))).toEqual([]);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.connection.isOpen).toBe(false);
  });
});
