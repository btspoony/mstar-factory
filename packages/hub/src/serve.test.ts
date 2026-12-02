import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as NodeModule from "@mstar-factory/node";
import type { LeaseDb } from "@mstar-factory/node";
import { startListener, stop } from "./serve.js";
import { readToken } from "./token.js";

/** Every lease handle `startListener` opened, so a failed start can be checked for closing it. */
const opened = vi.hoisted(() => [] as LeaseDb[]);

vi.mock("@mstar-factory/node", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeModule>();
  return {
    ...actual,
    openLeaseDb: (dir: string) => {
      const db = actual.openLeaseDb(dir);
      opened.push(db);
      return db;
    },
  };
});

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

async function boundPort(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : 0;
}

/** A port nothing owns right now, for a start whose listener must be checked to be gone. */
async function freePort(): Promise<number> {
  const probe = createServer();
  const port = await boundPort(probe);
  await new Promise<void>((resolve, reject) =>
    probe.close((cause) => (cause === undefined ? resolve() : reject(cause))),
  );
  return port;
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
      await expect(startListener({ dir }, port)).rejects.toThrow(/^HUB_PORT_OCCUPIED/);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }

    expect(readToken(dir)).toBeUndefined();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.connection.isOpen).toBe(false);
  });

  it("rejects an unwritable token directory and closes the listener and lease database", async () => {
    const dir = stateDir();
    // A directory in the token's place fails the rename after the listener has already bound.
    mkdirSync(join(dir, "hub.token"));
    const port = await freePort();

    await expect(startListener({ dir }, port)).rejects.toThrow(/^HUB_TOKEN_UNWRITABLE: /);

    expect(opened).toHaveLength(1);
    expect(opened[0]?.connection.isOpen).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
  });
});
