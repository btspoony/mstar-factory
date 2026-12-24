import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ALARM_MESSAGES,
  appendArchiveEntry,
  cellId,
  escalateToHuman,
  factoryId,
  listAlarms,
  listPendingIntents,
  MAX_ALARM_READ_LIMIT,
  ok,
  openFactoryNotepad,
  openLeaseDb,
  recordAlarm,
  recordIntent,
  resolveFactoryRuntimeContext,
  type FactoryId,
  type FactoryNotepadOwner,
  type LeaseDb,
} from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import type { Bus } from "./bus.ts";
import type { ExternalBrainPort, ExternalBrainTarget } from "./external-brain-port.ts";
import {
  EVENT_TEXT,
  OUTCOME_SEALED,
  type ForemanEpisodeEvent,
  type ForemanEpisodeService,
} from "./foreman-episode.js";
import { startServer, type ServerHandle } from "./server.js";
import { CONTROL_LOCK, HUB_PID_FILE, HUB_PORT_FILE } from "./control-lease.js";
import {
  factoryAlarms,
  residentAlarm,
  serveMain,
  startListener,
  stop,
  stopFactoryEpisodes,
  type ListenerSeams,
  type RunningHub,
  type ServeOptions,
  validatedOperatorId,
} from "./serve.js";
import { readToken } from "./token.js";

/** Every lease handle the listener opened, so a failed start can be checked for closing it. */
const opened: LeaseDb[] = [];

const dirs: string[] = [];

/** Signal handlers a successful start installed; removed so none survives into the next test. */
const signalCleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of signalCleanups.splice(0)) cleanup();
  for (const db of opened.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function stateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mstar-serve-"));
  dirs.push(dir);
  return dir;
}

/** A closed handle refuses every statement, whichever engine opened it. */
function expectClosed(db: LeaseDb | undefined): void {
  expect(() => db?.connection.exec("SELECT 1")).toThrow(/database is not open/);
}

/** Seams carrying the real calls plus a recorder for every lease handle opened. */
function trackingSeams(overrides: ListenerSeams = {}): ListenerSeams {
  return {
    ...overrides,
    openDb: async (dir) => {
      const db = await (overrides.openDb ?? ((target: string) => openLeaseDb(target, openStore)))(dir);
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

/** One authenticated Hub request: the caller asserts on the status and the raw projection. */
async function callHub(
  hub: RunningHub,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${hub.port}${path}`, {
    method,
    headers: {
      connection: "close",
      authorization: `Bearer ${hub.token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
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
      expect(() => hub.db.connection.exec("SELECT 1")).not.toThrow();
      expect(log).toHaveBeenCalledWith(
        `hub: listening on http://127.0.0.1:${hub.port} (state ${dir})`,
      );
      const health = await fetch(`http://127.0.0.1:${hub.port}/health`);
      expect(health.status).toBe(200);
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("publishes hub.pid and hub.port after the bind with mode 0600 and removes them on shutdown", async () => {
    const dir = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const hub = await startListener({ dir }, 0);

    expect(readFileSync(join(dir, HUB_PID_FILE), "utf8")).toBe(`${process.pid}\n`);
    expect(readFileSync(join(dir, HUB_PORT_FILE), "utf8")).toBe(`${hub.port}\n`);
    for (const name of [HUB_PID_FILE, HUB_PORT_FILE, CONTROL_LOCK]) {
      expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
    }

    expect(await stop(hub.server, hub.db)).toBe(true);
    for (const name of [HUB_PID_FILE, HUB_PORT_FILE, CONTROL_LOCK]) {
      expect(existsSync(join(dir, name))).toBe(false);
    }
  });

  it("refuses a second live Hub on another port and keeps the first metadata until its own shutdown", async () => {
    const dir = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const first = await startListener({ dir }, 0);
    try {
      await expect(startListener({ dir }, 0, trackingSeams())).rejects.toThrow("HUB_METADATA_BUSY");

      expect(readFileSync(join(dir, HUB_PID_FILE), "utf8")).toBe(`${process.pid}\n`);
      expect(readFileSync(join(dir, HUB_PORT_FILE), "utf8")).toBe(`${first.port}\n`);
      expect(JSON.parse(readFileSync(join(dir, CONTROL_LOCK), "utf8"))).toMatchObject({ pid: process.pid });
    } finally {
      expect(await stop(first.server, first.db)).toBe(true);
    }
    for (const name of [HUB_PID_FILE, HUB_PORT_FILE, CONTROL_LOCK]) {
      expect(existsSync(join(dir, name))).toBe(false);
    }
  });

  it("refuses a state directory reached through a link before publishing control files", async () => {
    const target = stateDir();
    const link = join(stateDir(), "state-link");
    symlinkSync(target, link);

    await expect(startListener({ dir: link }, 0)).rejects.toThrow("HUB_STATE_DIR_UNSAFE");

    expect(readdirSync(target)).toEqual([]);
  });

  it("refuses a linked state directory in development before changing its target", async () => {
    const target = stateDir();
    chmodSync(target, 0o755);
    writeFileSync(join(target, "keep.txt"), "keep\n");
    const link = join(stateDir(), "state-link");
    symlinkSync(target, link);
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
    const cleanup = ownSignals();
    try {
      const code = await serveMain({
        stateDir: link,
        exit: () => undefined,
      });

      expect(code).toBe(1);
      expect(errors).toEqual([`hub: HUB_STATE_DIR_UNSAFE: ${link} is not a real directory`]);
      expect(statSync(target).mode & 0o777).toBe(0o755);
      expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("keep\n");
    } finally {
      cleanup();
    }
  });

  it("keeps the factory and its timeline rows across a restart of the same state directory", async () => {
    const dir = stateDir();
    const at = "2026-12-05T09:41:00.000Z";
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const call = (port: number, token: string, method: string, path: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          connection: "close",
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const first = await startListener({ dir }, 0, trackingSeams());
    let id = "";
    try {
      const created = await call(first.port, first.token, "POST", "/factories", { name: "factory-1" });
      expect(created.status).toBe(201);
      const factory = (await created.json()) as { id: string };
      id = factory.id;
      appendArchiveEntry(first.db, {
        factoryId: factoryId(id),
        wakeId: "wake-1",
        attempt: 1,
        kind: "event",
        occurredAt: at,
        text: EVENT_TEXT,
      });
      appendArchiveEntry(first.db, {
        factoryId: factoryId(id),
        wakeId: "wake-1",
        attempt: 1,
        kind: "outcome",
        occurredAt: at,
        text: OUTCOME_SEALED,
      });
    } finally {
      await stop(first.server, first.db);
    }

    const second = await startListener({ dir }, 0, trackingSeams());
    try {
      const read = await call(second.port, second.token, "GET", "/foreman/timeline");
      expect(read.status).toBe(200);
      expect(await read.json()).toEqual({
        factoryName: "factory-1",
        records: [
          { sequence: 1, occurred_at: at, kind: "event", summary: EVENT_TEXT },
          { sequence: 2, occurred_at: at, kind: "outcome", summary: OUTCOME_SEALED },
        ],
      });
      const status = await call(second.port, second.token, "GET", "/status");
      expect((await status.json()) as { factories: { id: string }[] }).toMatchObject({
        factories: [{ id }],
      });
    } finally {
      await stop(second.server, second.db);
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
    expectClosed(opened[0]);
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
    expectClosed(opened[0]);
  });

  it("rejects a pre-aborted signal before it opens the lease database", async () => {
    const dir = stateDir();
    const controller = new AbortController();
    controller.abort();
    let binds = 0;
    const start: NonNullable<ListenerSeams["startServer"]> = async () => {
      binds += 1;
      throw new Error("must not bind");
    };

    await expect(
      startListener({ dir }, 0, trackingSeams({ signal: controller.signal, startServer: start })),
    ).rejects.toThrow(/^HUB_STARTUP_CANCELLED: /);

    expect(binds).toBe(0);
    expect(opened).toHaveLength(0);
    expect(readToken(dir)).toBeUndefined();
  });

  it("closes a listener bound while the signal fired, without publishing a token", async () => {
    const dir = stateDir();
    const controller = new AbortController();
    const closed: (boolean | undefined)[] = [];
    const start: NonNullable<ListenerSeams["startServer"]> = async () => {
      // The abort lands while the bind is in flight; only the post-bind check can see it.
      controller.abort();
      return {
        port: 4280,
        address: "127.0.0.1",
        close: (force?: boolean) => {
          closed.push(force);
          return Promise.resolve();
        },
      } as unknown as ServerHandle;
    };

    await expect(
      startListener({ dir }, 0, trackingSeams({ signal: controller.signal, startServer: start })),
    ).rejects.toThrow(/^HUB_STARTUP_CANCELLED: /);

    expect(closed).toEqual([true]);
    expect(readToken(dir)).toBeUndefined();
    expect(opened).toHaveLength(1);
    expectClosed(opened[0]);
  });

  it("still closes the lease database when the aborted listener's close rejects", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dir = stateDir();
    const controller = new AbortController();
    const start: NonNullable<ListenerSeams["startServer"]> = async () => {
      // The abort lands while the bind is in flight; only the post-bind check can see it.
      controller.abort();
      return {
        port: 4280,
        address: "127.0.0.1",
        close: () => Promise.reject(new Error("CLOSE_REFUSED")),
      } as unknown as ServerHandle;
    };

    // A close failure is secondary: the cancellation stays the reported cause,
    // and the lease handle still closes.
    await expect(
      startListener({ dir }, 0, trackingSeams({ signal: controller.signal, startServer: start })),
    ).rejects.toThrow(/^HUB_STARTUP_CANCELLED: /);

    expect(readToken(dir)).toBeUndefined();
    expect(opened).toHaveLength(1);
    expectClosed(opened[0]);
    // The secondary close cause is observable even though it is not the thrown error.
    expect(error.mock.calls.map((call) => String(call[0])).join("\n")).toContain("CLOSE_REFUSED");
  });

  it("still closes the lease database when the unwritable-token close rejects", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dir = stateDir();
    // A directory in the token's place fails the rename after the listener has bound.
    mkdirSync(join(dir, "hub.token"));
    const start: NonNullable<ListenerSeams["startServer"]> = async () =>
      ({
        port: 4280,
        address: "127.0.0.1",
        close: () => Promise.reject(new Error("CLOSE_REFUSED")),
      }) as unknown as ServerHandle;

    // The token error stays the reported cause even when the forced close fails.
    await expect(
      startListener({ dir }, 0, trackingSeams({ startServer: start })),
    ).rejects.toThrow(/^HUB_TOKEN_UNWRITABLE: /);

    expect(opened).toHaveLength(1);
    expectClosed(opened[0]);
    expect(error.mock.calls.map((call) => String(call[0])).join("\n")).toContain("CLOSE_REFUSED");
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
    expectClosed(opened[0]);
  });
});

/** Removes the signal handlers a successful start installed, so none leaks into the next test. */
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

const fakeHub = {
  server: { port: 4270, address: "127.0.0.1", close: () => Promise.resolve() },
  db: { close: () => undefined },
  token: "serve-main-token",
  port: 4270,
} as unknown as RunningHub;

const TARGET: ExternalBrainTarget = { id: "fixture-brain", executable: "/opt/fixture-brain" };

/** An in-memory brain port: discovery yields `targets`; every session open refuses locally. */
function fakePort(targets: readonly ExternalBrainTarget[] = [TARGET]): ExternalBrainPort {
  return {
    discover: async () => ({ ok: true, value: targets }),
    probe: async () => ({ ok: true, value: undefined }),
    openSession: async () => ({ ok: false, code: "NOT_INSTALLED", message: "no session in this test" }),
  };
}

describe("hub serveMain", () => {
  it("starts the listener, prints the ready line and returns 0", async () => {
    const dir = stateDir();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const exits: number[] = [];
    let hub: RunningHub | undefined;
    const start: NonNullable<ServeOptions["start"]> = async (state, port) => {
      hub = await startListener(state, port);
      return hub;
    };
    try {
      const code = await serveMain({
        stateDir: dir,
        env: { MSTAR_HUB_PORT: "0" },
        exit: (value) => exits.push(value),
        start,
      });
      expect(code).toBe(0);
      expect(exits).toEqual([]);
      expect(hub).toBeDefined();
      expect(log).toHaveBeenCalledWith(`hub: listening on http://127.0.0.1:${hub!.port} (state ${dir})`);
      expect(readToken(dir)).toBe(hub!.token);
    } finally {
      if (hub !== undefined) await stop(hub.server, hub.db);
      cleanup();
    }
  });

  it("hands the injected external brain port to the listener", async () => {
    const port = fakePort();
    let received: ListenerSeams | undefined;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    try {
      const code = await serveMain({
        stateDir: stateDir(),
        env: { MSTAR_HUB_PORT: "0" },
        exit: () => undefined,
        port,
        start: async (_state, _port, seams) => {
          received = seams;
          return fakeHub;
        },
      });
      expect(code).toBe(0);
      expect(received?.port).toBe(port);
    } finally {
      cleanup();
    }
  });

  it("exits 1 before opening anything when MSTAR_HUB_STATE_DIR is missing", async () => {
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const start = vi.fn(async () => fakeHub);

    const code = await serveMain({ env: {}, exit: (value) => exits.push(value), start });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(start).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("HUB_STATE_DIR_INVALID"));
  });

  it("refuses a linked state directory, including a trailing separator, without touching its referent", async () => {
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const referent = stateDir();
    chmodSync(referent, 0o755);
    writeFileSync(join(referent, "keep.txt"), "keep\n");
    const linked = join(stateDir(), "state");
    symlinkSync(referent, linked);

    try {
      for (const spelling of [linked, `${linked}${sep}`]) {
        const start = vi.fn(async () => fakeHub);
        const code = await serveMain({
          stateDir: spelling,
          env: { MSTAR_HUB_PORT: "0" },
          exit: (value) => exits.push(value),
          start,
        });

        expect(code).toBe(1);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("HUB_STATE_DIR_UNSAFE"));
        expect(start).not.toHaveBeenCalled();
        expect(statSync(referent).mode & 0o777).toBe(0o755);
        expect(readdirSync(referent)).toEqual(["keep.txt"]);
      }
      expect(exits).toEqual([1, 1]);
    } finally {
      chmodSync(referent, 0o700);
    }
  });

  it("rejects the filesystem root as the state directory", async () => {
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const start = vi.fn(async () => fakeHub);

    const code = await serveMain({
      stateDir: "/tmp/..",
      exit: (value) => exits.push(value),
      start,
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(start).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("HUB_STATE_DIR_INVALID"));
  });

  it("cancels a listener start through HUB_STARTUP_CANCELLED", async () => {
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const before = new Set(process.listeners("SIGINT"));
    try {
      const code = await serveMain({
        stateDir: stateDir(),
        env: { MSTAR_HUB_PORT: "0" },
        exit: (value) => exits.push(value),
        start: async (_state, _port, seams) => {
          for (const listener of process.listeners("SIGINT")) if (!before.has(listener)) listener("SIGINT");
          expect(seams?.signal?.aborted).toBe(true);
          throw new Error("HUB_STARTUP_CANCELLED: startup signalled");
        },
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(error.mock.calls.map((call) => String(call[0]))).toEqual([
        "hub: HUB_STARTUP_CANCELLED: startup signalled",
      ]);
    } finally {
      cleanup();
    }
  });

  it("transfers signal handlers to installShutdown only after readiness", async () => {
    const exits: number[] = [];
    const cleanup = ownSignals();
    const beforeInt = new Set(process.listeners("SIGINT"));
    const beforeTerm = new Set(process.listeners("SIGTERM"));
    let startupHandlers: Function[] = [];
    try {
      const code = await serveMain({
        stateDir: stateDir(),
        env: { MSTAR_HUB_PORT: "0" },
        exit: (value) => exits.push(value),
        start: async () => {
          // Still the startup's own handler while the listener is not yet ready.
          startupHandlers = process.listeners("SIGINT").filter((listener) => !beforeInt.has(listener));
          return fakeHub;
        },
      });

      expect(code).toBe(0);
      expect(exits).toEqual([]);
      expect(startupHandlers).toHaveLength(1);
      const shutdownHandlers = process.listeners("SIGINT").filter((listener) => !beforeInt.has(listener));
      expect(shutdownHandlers).toHaveLength(1);
      expect(shutdownHandlers[0]).not.toBe(startupHandlers[0]);
      expect(process.listeners("SIGTERM").filter((listener) => !beforeTerm.has(listener))).toHaveLength(1);
    } finally {
      cleanup();
    }
  });
});

describe("resident alarm line", () => {
  it("redacts the reason before it reaches the log", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const sentinel = `sk-${"a".repeat(24)}`;

    residentAlarm(`restart recovery failed: open /managed/home/${sentinel}/hub.db`);

    const line = String(error.mock.calls[0]?.[0]);
    expect(line).toContain("hub: foreman resident alarm: restart recovery failed:");
    expect(line).not.toContain(sentinel);
  });
});

describe("hub episode wiring", () => {
  /** An episode service stub whose stop is observable, so the shutdown order is checkable. */
  function stubEpisodes(order: string[]): ForemanEpisodeService {
    return {
      wake: () => Promise.resolve({ status: "duplicate" }),
      inFlight: () => 0,
      stop: () => {
        order.push("episodes.stop");
        return Promise.resolve();
      },
    };
  }

  /** An episode service whose stop rejects: every startup failure and shutdown path must survive it. */
  function stuckEpisodes(): ForemanEpisodeService {
    return {
      wake: () => Promise.resolve({ status: "duplicate" }),
      inFlight: () => 0,
      stop: () => Promise.reject(new Error("CHILD_STUCK")),
    };
  }

  /** A lease handle whose close is observable: the episode service must stop before it. */
  function orderedDb(order: string[]): NonNullable<ListenerSeams["openDb"]> {
    return async (dir) => {
      const db = await openLeaseDb(dir, openStore);
      return {
        path: db.path,
        connection: db.connection,
        close: () => {
          order.push("db.close");
          db.close();
        },
      };
    };
  }

  it("keeps /foreman/* unavailable when no port is handed over", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener({ dir: stateDir() }, 0);
    try {
      expect(hub.episodes).toBeUndefined();
      const created = await callHub(hub, "POST", "/factories", { name: "factory-1" });
      expect(created.status).toBe(201);
      const read = await callHub(hub, "GET", "/foreman/conversation");
      expect(read.status).toBe(503);
      expect((read.body["error"] as Record<string, unknown>)["code"]).toBe("CONVERSATION_UNAVAILABLE");
      const sent = await callHub(hub, "POST", "/foreman/messages", { turnId: "turn-0001", text: "hi" });
      expect(sent.status).toBe(503);
      expect((sent.body["error"] as Record<string, unknown>)["code"]).toBe("CONVERSATION_UNAVAILABLE");
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("leaves episodes unbuilt when discovery finds no target", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: stateDir() },
      0,
      trackingSeams({ port: fakePort([]) }),
    );
    try {
      expect(hub.episodes).toBeUndefined();
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("passes the episode service to the server when a port is handed over", async () => {
    let received: ForemanEpisodeService | undefined;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: stateDir() },
      0,
      trackingSeams({
        port: fakePort(),
        startServer: async (input) => {
          received = input.deps.episodes;
          return startServer(input);
        },
      }),
    );
    try {
      expect(received).toBeDefined();
      expect(hub.episodes).toBe(received);
      const created = await callHub(hub, "POST", "/factories", { name: "factory-1" });
      expect(created.status).toBe(201);
      const conversation = await callHub(hub, "GET", "/foreman/conversation");
      expect(conversation.status).toBe(200);
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("publishes a foreman episode event on the HubBus through the serve wiring", async () => {
    let bus: Bus | undefined;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: stateDir() },
      0,
      trackingSeams({
        port: fakePort(),
        startServer: async (input) => {
          bus = input.deps.bus;
          return startServer(input);
        },
      }),
    );
    try {
      const received: ForemanEpisodeEvent[] = [];
      bus!.on("foreman.episode", (event) => received.push(event.event));
      expect(bus).toBeDefined();
      const created = await callHub(hub, "POST", "/factories", { name: "factory-1" });
      const id = factoryId(created.body["id"] as string);
      await hub.episodes!.wake({ factoryId: id, cellId: cellId("cell-1"), event: "cell.ready" });
      expect(received).toEqual([
        expect.objectContaining({ factoryId: id, cellId: cellId("cell-1") }),
      ]);
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("stops the episode service before the lease db closes on a failed start", async () => {
    const order: string[] = [];
    await expect(
      startListener(
        { dir: stateDir() },
        0,
        trackingSeams({
          port: fakePort(),
          createEpisodes: () => stubEpisodes(order),
          openDb: orderedDb(order),
          startServer: async () => {
            throw new Error("HUB_PORT_OCCUPIED");
          },
        }),
      ),
    ).rejects.toThrow("HUB_PORT_OCCUPIED");

    expect(order).toEqual(["episodes.stop", "db.close"]);
  });

  it("keeps the bind cause and closes the lease db when the episode stop fails", async () => {
    const order: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(
      startListener(
        { dir: stateDir() },
        0,
        trackingSeams({
          port: fakePort(),
          createEpisodes: stuckEpisodes,
          openDb: orderedDb(order),
          startServer: async () => {
            throw new Error("HUB_PORT_OCCUPIED");
          },
        }),
      ),
    ).rejects.toThrow("HUB_PORT_OCCUPIED");

    expect(order).toEqual(["db.close"]);
    expect(log).toHaveBeenCalledWith("hub: episode stop failed: CHILD_STUCK");
  });

  it("closes the lease db when the episode stop fails on shutdown", async () => {
    const order: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: stateDir() },
      0,
      trackingSeams({
        port: fakePort(),
        createEpisodes: stuckEpisodes,
        openDb: orderedDb(order),
      }),
    );

    await expect(stop(hub.server, hub.db)).resolves.toBe(true);
    expect(order).toEqual(["db.close"]);
    expect(log).toHaveBeenCalledWith("hub: episode stop failed: CHILD_STUCK");
  });

  it("stops the episode service on shutdown before the lease db closes", async () => {
    const order: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: stateDir() },
      0,
      trackingSeams({
        port: fakePort(),
        createEpisodes: () => stubEpisodes(order),
        openDb: orderedDb(order),
      }),
    );
    try {
      expect(hub.episodes).toBeDefined();
    } finally {
      await stop(hub.server, hub.db);
    }

    expect(order).toEqual(["episodes.stop", "db.close"]);
  });

  it("serves closed-reason alarm reads and operator acknowledgements from the production notepad owner", async () => {
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    let notepad: FactoryNotepadOwner | undefined;
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "alarm factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);
      notepad = openFactoryNotepad(context.value, openStore);
      const recorded = recordAlarm(notepad.db, {
        factoryId: id,
        source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1", reasonCode: "REVIEW_REQUIRED" },
      });
      if (!recorded.ok) throw new Error(recorded.error.message);
      const alarm = recorded.value.alarm;

      const read = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(read.status).toBe(200);
      expect(read.body["next"]).toBeNull();
      const alarms = read.body["alarms"] as readonly Record<string, unknown>[];
      expect(alarms).toEqual([
        {
          alarmId: alarm.alarmId,
          factoryId: id,
          type: "ESCALATE_ALARM",
          code: "HUMAN_ACTION_REQUIRED",
          reasonCode: "REVIEW_REQUIRED",
          message: ALARM_MESSAGES.REVIEW_REQUIRED,
          state: "open",
          occurrenceId: "intent-1",
          intentId: "intent-1",
          createdAt: alarm.createdAt,
          acknowledgedAt: null,
          acknowledgedBy: null,
        },
      ]);
      expect(Object.keys(alarms[0] ?? {})).not.toContain("summary");
      expect(Object.keys(alarms[0] ?? {})).not.toContain("detail");

      // A request-body actor is refused and changes nothing.
      const forged = await callHub(hub, "POST", `/factories/${id}/alarms/${alarm.alarmId}/acknowledge`, {
        actor: "operator-b",
      });
      expect(forged.status).toBe(400);
      const afterForged = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(afterForged.body["alarms"]).toMatchObject([{ state: "open", acknowledgedBy: null }]);

      const first = await callHub(hub, "POST", `/factories/${id}/alarms/${alarm.alarmId}/acknowledge`, {});
      const second = await callHub(hub, "POST", `/factories/${id}/alarms/${alarm.alarmId}/acknowledge`, {});
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const acknowledged = second.body["alarm"] as Record<string, unknown>;
      expect(acknowledged["state"]).toBe("acknowledged");
      expect(acknowledged["acknowledgedBy"]).toBe("operator-a");
      expect(acknowledged["acknowledgedAt"]).toBe(
        (first.body["alarm"] as Record<string, unknown>)["acknowledgedAt"],
      );

      // Another factory reads its own notepad only, and cannot acknowledge this alarm through it.
      const other = await callHub(hub, "POST", "/factories", { name: "other factory" });
      const otherId = other.body["id"] as string;
      const otherRead = await callHub(hub, "GET", `/factories/${otherId}/alarms`);
      expect(otherRead.status).toBe(200);
      expect(otherRead.body["alarms"]).toEqual([]);
      const crossAck = await callHub(hub, "POST", `/factories/${otherId}/alarms/${alarm.alarmId}/acknowledge`, {});
      expect(crossAck.status).toBe(404);
    } finally {
      await stop(hub.server, hub.db);
      notepad?.close();
    }
  }, 30_000);

  it("reads and acknowledges an alarm a registered-factory CLI wrote", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "cli factory" });
      expect(created.status).toBe(201);
      const id = created.body["id"] as string;
      // The CLI refuses a registered id whose root is not on disk, so the root exists before it runs.
      const prepared = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      expect(prepared.ok).toBe(true);

      // The operator CLI selects a registry id and expresses an opaque request id as a quoted value.
      const cli = fileURLToPath(new URL("../../node/src/cli/factory-tools.ts", import.meta.url));
      const run = spawnSync(
        process.execPath,
        [
          cli,
          "--state-dir",
          state,
          "--factory-id",
          id,
          "--request-id",
          "--review-42",
          "--reason-code",
          "REVIEW_REQUIRED",
        ],
        { encoding: "utf8" },
      );
      expect(run.status).toBe(0);
      const receipt = JSON.parse(run.stdout) as Record<string, unknown>;
      expect(receipt).toMatchObject({ status: "escalated", requestId: "--review-42", factoryId: id });

      const read = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(read.status).toBe(200);
      const alarms = read.body["alarms"] as readonly Record<string, unknown>[];
      expect(alarms).toHaveLength(1);
      expect(alarms[0]).toMatchObject({ reasonCode: "REVIEW_REQUIRED", state: "open" });
      const alarmId = String(alarms[0]?.["alarmId"]);

      const ack = await callHub(hub, "POST", `/factories/${id}/alarms/${alarmId}/acknowledge`, {});
      expect(ack.status).toBe(200);
      expect(ack.body["alarm"]).toMatchObject({ state: "acknowledged", acknowledgedBy: "operator-a" });
    } finally {
      await stop(hub.server, hub.db);
    }
  }, 30_000);

  it("serves a successful escalation to the operator read and acknowledgement routes", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    let notepad: FactoryNotepadOwner | undefined;
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "escalating factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);
      notepad = openFactoryNotepad(context.value, openStore);

      // The normal-path producer: one successful escalation, no crash window and no retry.
      const escalated = escalateToHuman(notepad, { requestId: "served-1", reasonCode: "ACTION_REQUIRED" });
      expect(escalated.status).toBe("escalated");
      expect(escalated.intentId).not.toBeNull();
      expect(escalated.alarm).toMatchObject({
        code: "HUMAN_ACTION_REQUIRED",
        reasonCode: "ACTION_REQUIRED",
        intentId: escalated.intentId,
        state: "open",
      });

      const read = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(read.status).toBe(200);
      expect(read.body["next"]).toBeNull();
      expect(read.body["alarms"]).toEqual([escalated.alarm]);

      const acknowledged = await callHub(
        hub,
        "POST",
        `/factories/${id}/alarms/${escalated.alarm?.alarmId ?? ""}/acknowledge`,
        {},
      );
      expect(acknowledged.status).toBe(200);
      expect(acknowledged.body["alarm"]).toMatchObject({
        alarmId: escalated.alarm?.alarmId,
        state: "acknowledged",
        acknowledgedBy: "operator-a",
      });
    } finally {
      await stop(hub.server, hub.db);
      notepad?.close();
    }
  }, 30_000);

  it("reconciles a pending escalation when the production owner reopens after a restart", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    // First start only registers the factory in the lease DB; its notepad outlives the process.
    const first = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    let id: FactoryId | undefined;
    try {
      const created = await callHub(first, "POST", "/factories", { name: "restart factory" });
      expect(created.status).toBe(201);
      id = factoryId(created.body["id"] as string);
    } finally {
      await stop(first.server, first.db);
    }
    if (id === undefined) throw new Error("the factory was not created");

    // The crash window a restart finds: a durable action alarm and a pending intent whose commit
    // never completed. The owner closes before the Hub starts again.
    const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
    if (!context.ok) throw new Error(context.error.message);
    const crashedOwner = openFactoryNotepad(context.value, openStore);
    crashedOwner.db.connection.exec(
      "CREATE TRIGGER block_commit BEFORE UPDATE ON factory_intent_log BEGIN SELECT RAISE(ABORT, 'commit blocked'); END",
    );
    const crashed = escalateToHuman(crashedOwner, { requestId: "restart-1", reasonCode: "ACTION_REQUIRED" });
    crashedOwner.db.connection.exec("DROP TRIGGER block_commit");
    // Injected expiry: startup reconciliation must not wait a real crashed-owner lease.
    crashedOwner.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
    crashedOwner.close();
    expect(crashed.status).toBe("reconciliation_required");

    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    try {
      // Startup reconciliation ran before the listener reported ready: the durable marker is
      // already there, before this factory's first HTTP request.
      const live = openFactoryNotepad(context.value, openStore);
      const startupAlarms = listAlarms(live.db, id).alarms;
      expect(startupAlarms).toHaveLength(2);
      const action = startupAlarms.find((alarm) => alarm.code === "HUMAN_ACTION_REQUIRED");
      const pending = startupAlarms.find((alarm) => alarm.code === "PENDING_TOOL_CALL");
      expect(action?.alarmId).toBe(crashed.alarm?.alarmId);
      expect(action?.reasonCode).toBe("ACTION_REQUIRED");
      expect(pending).toMatchObject({
        reasonCode: "RECONCILIATION_REQUIRED",
        intentId: crashed.intentId,
        occurrenceId: crashed.intentId,
        state: "open",
      });
      // The production composition holds this owner: the intent is still pending, never replayed.
      expect(listPendingIntents(live.db).map((intent) => intent.intentId)).toEqual([crashed.intentId]);

      const read = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(read.status).toBe(200);
      expect(read.body["alarms"]).toHaveLength(2);

      const ack = await callHub(
        hub,
        "POST",
        `/factories/${id}/alarms/${String(pending?.["alarmId"])}/acknowledge`,
        {},
      );
      expect(ack.status).toBe(200);
      expect(ack.body["alarm"]).toMatchObject({ state: "acknowledged", acknowledgedBy: "operator-a" });

      const after = await callHub(hub, "GET", `/factories/${id}/alarms`);
      const afterAlarms = after.body["alarms"] as readonly Record<string, unknown>[];
      expect(afterAlarms).toHaveLength(2);
      expect(afterAlarms.find((alarm) => alarm["code"] === "PENDING_TOOL_CALL")?.["state"]).toBe(
        "acknowledged",
      );
      // Acknowledgement neither replays the escalation nor clears the pending intent.
      expect(listPendingIntents(live.db).map((intent) => intent.intentId)).toEqual([crashed.intentId]);
    } finally {
      await stop(hub.server, hub.db);
    }
  }, 30_000);

  it("refuses a request-path reconciliation while a claim is live, then settles it after expiry", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    let notepad: FactoryNotepadOwner | undefined;
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "live claim factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);

      // Added at runtime, so this factory's first request is what finds the live claim.
      notepad = openFactoryNotepad(context.value, openStore);
      const recorded = recordIntent(notepad.db, {
        cellId: null,
        intentType: "tool_call",
        resourceRef: "escalate_to_human:ACTION_REQUIRED",
        idempotencyKey: "escalate_to_human:restart-live",
      });
      if (!recorded.ok || recorded.value.outcome !== "recorded") {
        throw new Error("the live-claim intent was not recorded");
      }
      const intentId = recorded.value.intent.intentId;

      // A live claim is reported at once: no request may stall the Hub for the claim TTL.
      const started = Date.now();
      const refused = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(refused.status).toBe(500);
      expect((refused.body["error"] as Record<string, unknown>)["code"]).toBe(
        "FACTORY_NOTEPAD_OPEN_FAILED",
      );

      // The refusal is not cached: once the claim lapses, the next request writes its marker.
      // The refused request closed its owner, so this process reopens the same factory's notepad.
      notepad = openFactoryNotepad(context.value, openStore);
      notepad.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
      const read = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(read.status).toBe(200);
      const listed = read.body["alarms"] as readonly Record<string, unknown>[];
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        code: "PENDING_TOOL_CALL",
        reasonCode: "RECONCILIATION_REQUIRED",
        intentId,
        state: "open",
      });
      // Marker only: the escalation is still pending and was never replayed.
      expect(listPendingIntents(notepad.db).map((intent) => intent.intentId)).toEqual([intentId]);
    } finally {
      notepad?.close();
      await stop(hub.server, hub.db);
    }
  }, 30_000);

  it("refuses startup when restart reconciliation cannot read the notepad", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const first = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    let id: FactoryId | undefined;
    try {
      const created = await callHub(first, "POST", "/factories", { name: "unreadable factory" });
      expect(created.status).toBe(201);
      id = factoryId(created.body["id"] as string);
    } finally {
      await stop(first.server, first.db);
    }
    if (id === undefined) throw new Error("the factory was not created");

    const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
    if (!context.ok) throw new Error(context.error.message);
    const broken = openFactoryNotepad(context.value, openStore);
    // The intent table is replaced by a same-named table with the wrong columns, so reopening cannot
    // recreate a usable schema and the pending read fails rather than reporting an empty queue.
    broken.db.connection.exec("ALTER TABLE factory_intent_log RENAME TO factory_intent_log_hidden");
    broken.db.connection.exec("CREATE TABLE factory_intent_log (junk TEXT)");
    broken.close();

    const before = readToken(state);
    await expect(
      startListener(
        { dir: state },
        0,
        trackingSeams({ operatorId: "operator-a" }),
      ),
    ).rejects.toThrow(
      /HUB_FACTORY_PREPARE_FAILED: FACTORY_NOTEPAD_OPEN_FAILED: .*: The factory notepad could not be opened/,
    );
    // The refused start never bound a listener and left the previous token untouched.
    expect(readToken(state)).toBe(before);
  }, 30_000);

  it("refuses startup when the restart marker cannot be written", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const first = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    let id: FactoryId | undefined;
    try {
      const created = await callHub(first, "POST", "/factories", { name: "unmarked factory" });
      expect(created.status).toBe(201);
      id = factoryId(created.body["id"] as string);
    } finally {
      await stop(first.server, first.db);
    }
    if (id === undefined) throw new Error("the factory was not created");

    const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
    if (!context.ok) throw new Error(context.error.message);
    const unmarked = openFactoryNotepad(context.value, openStore);
    unmarked.db.connection.exec(
      "CREATE TRIGGER block_commit BEFORE UPDATE ON factory_intent_log BEGIN SELECT RAISE(ABORT, 'commit blocked'); END",
    );
    const crashed = escalateToHuman(unmarked, { requestId: "unmarked-1", reasonCode: "ACTION_REQUIRED" });
    unmarked.db.connection.exec("DROP TRIGGER block_commit");
    unmarked.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
    expect(crashed.status).toBe("reconciliation_required");
    // Every later alarm insert fails: the pending escalation has no durable marker at owner open.
    unmarked.db.connection.exec(
      "CREATE TRIGGER block_marker BEFORE INSERT ON factory_alarm_log BEGIN SELECT RAISE(ABORT, 'marker blocked'); END",
    );
    unmarked.close();

    const before = readToken(state);
    await expect(
      startListener(
        { dir: state },
        0,
        trackingSeams({ operatorId: "operator-a" }),
      ),
    ).rejects.toThrow(
      /HUB_FACTORY_PREPARE_FAILED: FACTORY_NOTEPAD_OPEN_FAILED: .*: The factory notepad could not be reconciled: A pending escalation could not be given a durable reconciliation marker/,
    );
    // The unmarked escalation keeps admission closed: no listener, no published token.
    expect(readToken(state)).toBe(before);
  }, 30_000);

  it("refuses startup when a stored reconciliation marker names another intent", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const first = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    let id: FactoryId | undefined;
    try {
      const created = await callHub(first, "POST", "/factories", { name: "mismatched marker factory" });
      expect(created.status).toBe(201);
      id = factoryId(created.body["id"] as string);
    } finally {
      await stop(first.server, first.db);
    }
    if (id === undefined) throw new Error("the factory was not created");

    const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
    if (!context.ok) throw new Error(context.error.message);
    const crashedOwner = openFactoryNotepad(context.value, openStore);
    crashedOwner.db.connection.exec(
      "CREATE TRIGGER block_commit BEFORE UPDATE ON factory_intent_log BEGIN SELECT RAISE(ABORT, 'commit blocked'); END",
    );
    const crashed = escalateToHuman(crashedOwner, { requestId: "mismatch-1", reasonCode: "ACTION_REQUIRED" });
    crashedOwner.db.connection.exec("DROP TRIGGER block_commit");
    crashedOwner.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
    if (crashed.intentId === null) throw new Error("the pending escalation has no intent id");
    // The marker key matches the pending intent, but its stored source names another intent.
    crashedOwner.db.connection
      .prepare(
        `INSERT INTO factory_alarm_log
           (alarm_id, factory_id, alarm_type, code, occurrence_id, intent_id, reason_code, state,
            created_at, acknowledged_at, acknowledged_by)
         VALUES (?, ?, 'ESCALATE_ALARM', 'PENDING_TOOL_CALL', ?, 'foreign-intent',
                 'RECONCILIATION_REQUIRED', 'open', ?, NULL, NULL)`,
      )
      .run("alarm-mismatch", id, crashed.intentId, new Date().toISOString());
    crashedOwner.close();

    const before = readToken(state);
    await expect(
      startListener(
        { dir: state },
        0,
        trackingSeams({ operatorId: "operator-a" }),
      ),
    ).rejects.toThrow(/HUB_FACTORY_PREPARE_FAILED: FACTORY_NOTEPAD_OPEN_FAILED/);
    // A mismatched marker keeps admission closed and leaves the previous bearer untouched.
    expect(readToken(state)).toBe(before);
  }, 30_000);

  it("closes the startup handle when registry hydration throws", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const before = readToken(state);
    await expect(
      startListener(
        { dir: state },
        0,
        trackingSeams({
          operatorId: "operator-a",
          openDb: async (dir) => {
            const db = await openLeaseDb(dir, openStore);
            // A registry read that throws, rather than returning an empty list, must still refuse.
            db.connection.exec("DROP TABLE factories; CREATE TABLE factories (junk TEXT)");
            return db;
          },
        }),
      ),
    ).rejects.toThrow(/HUB_FACTORY_PREPARE_FAILED: FACTORY_NOTEPAD_OPEN_FAILED/);
    expect(readToken(state)).toBe(before);
    // The same cleanup path closes the lease handle the failed start opened.
    expectClosed(opened.at(-1));
  }, 30_000);

  it("projects resolver refusals over HTTP without paths or filesystem details", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams(),
    );
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "unsafe factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      // A runtime-added factory is prepared on first use; a symlinked root is a controlled refusal.
      mkdirSync(join(state, "factories"), { recursive: true, mode: 0o700 });
      mkdirSync(join(state, "outside"), { mode: 0o700 });
      symlinkSync(join(state, "outside"), join(state, "factories", id));

      const read = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(read.status).toBe(400);
      const error = read.body["error"] as Record<string, unknown>;
      expect(error["code"]).toBe("FACTORY_ROOT_UNSAFE");
      expect(error["message"]).toBe(
        "The factory directory must be a real directory, not a symlink or file",
      );
      expect(error["details"]).toEqual({});
      const wire = JSON.stringify(read.body);
      expect(wire).not.toContain(state);
      expect(wire).not.toContain("factories");
    } finally {
      await stop(hub.server, hub.db);
    }
  }, 30_000);

  it("projects notepad-open failures over HTTP without OS diagnostics", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams(),
    );
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "broken notepad factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);
      // A directory at the notepad path makes the owner open fail; SQLite's own error names paths.
      mkdirSync(join(context.value.factoryDir, "notepad.sqlite"));

      const read = await callHub(hub, "GET", `/factories/${id}/alarms`);
      expect(read.status).toBe(500);
      const error = read.body["error"] as Record<string, unknown>;
      expect(error["code"]).toBe("FACTORY_NOTEPAD_OPEN_FAILED");
      expect(error["message"]).toBe("The factory notepad could not be opened");
      expect(error["details"]).toEqual({});
      const wire = JSON.stringify(read.body);
      expect(wire).not.toContain(state);
      expect(wire).not.toContain(context.value.factoryDir);
    } finally {
      await stop(hub.server, hub.db);
    }
  }, 30_000);

  it("refuses acknowledgement when the startup operator id is missing or invalid", async () => {
    for (const operatorId of [undefined, "invalid id", "operator/one"]) {
      const state = stateDir();
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const hub = await startListener(
        { dir: state },
        0,
        trackingSeams(operatorId === undefined ? {} : { operatorId }),
      );
      try {
        const created = await callHub(hub, "POST", "/factories", { name: "operator factory" });
        const id = created.body["id"] as string;
        const refused = await callHub(hub, "POST", `/factories/${id}/alarms/whatever/acknowledge`, {});
        expect(refused.status, String(operatorId)).toBe(503);
        expect((refused.body["error"] as Record<string, unknown>)["code"]).toBe("OPERATOR_UNAVAILABLE");
      } finally {
        await stop(hub.server, hub.db);
      }
    }
  }, 30_000);

  it("pages past the read bound and acknowledges the last alarm over HTTP", async () => {

    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ operatorId: "operator-a" }),
    );
    let notepad: FactoryNotepadOwner | undefined;
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "paged alarm factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);
      notepad = openFactoryNotepad(context.value, openStore);
      const ids: string[] = [];
      for (let index = 0; index < MAX_ALARM_READ_LIMIT + 1; index += 1) {
        const recorded = recordAlarm(notepad.db, {
          factoryId: id,
          source: { code: "PENDING_TOOL_CALL", intentId: `intent-${index}` },
        });
        if (!recorded.ok) throw new Error(recorded.error.message);
        ids.push(recorded.value.alarm.alarmId);
      }

      const first = await callHub(hub, "GET", `/factories/${id}/alarms?limit=${MAX_ALARM_READ_LIMIT}`);
      expect(first.status).toBe(200);
      const firstPage = first.body["alarms"] as readonly Record<string, unknown>[];
      expect(firstPage).toHaveLength(MAX_ALARM_READ_LIMIT);
      const next = first.body["next"] as { readonly createdAt: string; readonly alarmId: string } | null;
      expect(next).not.toBeNull();
      if (next === null) return;

      const second = await callHub(
        hub,
        "GET",
        `/factories/${id}/alarms?afterCreatedAt=${encodeURIComponent(next.createdAt)}&afterAlarmId=${encodeURIComponent(next.alarmId)}`,
      );
      expect(second.status).toBe(200);
      expect(second.body["next"]).toBeNull();
      const secondPage = second.body["alarms"] as readonly Record<string, unknown>[];
      expect(secondPage).toHaveLength(1);
      const beyond = secondPage[0]?.["alarmId"] as string;
      expect(ids).toContain(beyond);
      expect(firstPage.map((entry) => entry["alarmId"])).not.toContain(beyond);
      expect(secondPage[0]?.["reasonCode"]).toBe("RECONCILIATION_REQUIRED");
      expect(secondPage[0]?.["message"]).toBe(ALARM_MESSAGES.RECONCILIATION_REQUIRED);

      // The row the first page could never reach is still acknowledgeable by its id.
      const acknowledged = await callHub(hub, "POST", `/factories/${id}/alarms/${beyond}/acknowledge`, {});
      expect(acknowledged.status).toBe(200);
      expect((acknowledged.body["alarm"] as Record<string, unknown>)["state"]).toBe("acknowledged");
      expect((acknowledged.body["alarm"] as Record<string, unknown>)["acknowledgedBy"]).toBe("operator-a");
    } finally {
      await stop(hub.server, hub.db);
      notepad?.close();
    }
  }, 30_000);
});

describe("factory teardown order", () => {
  it("awaits child reclamation before closing notepad owners", async () => {
    const order: string[] = [];

    await stopFactoryEpisodes(
      {
        stop: async () => {
          order.push("children");
        },
      },
      [{ close: () => order.push("notepad") }],
    );

    expect(order).toEqual(["children", "notepad"]);
  });

  it("still releases notepad owners when child reclamation fails", async () => {
    const order: string[] = [];

    await expect(
      stopFactoryEpisodes(
        { stop: () => Promise.reject(new Error("CHILD_STUCK")) },
        [{ close: () => order.push("notepad") }],
      ),
    ).rejects.toThrow("CHILD_STUCK");

    expect(order).toEqual(["notepad"]);
  });
});

describe("operator identity", () => {
  it("validates the startup operator id through the one helper the routes receive", () => {
    expect(validatedOperatorId("operator-a")).toBe("operator-a");
    // Absent is the intentional no-operator Hub; a malformed value is refused, not coerced.
    expect(validatedOperatorId(undefined)).toBeUndefined();
    for (const raw of ["", "invalid id", " operator-a", "operator/one", "operator-a\n"]) {
      expect(validatedOperatorId(raw), JSON.stringify(raw)).toBeUndefined();
    }
  });
});

describe("operability diagnostics", () => {
  it("warns once at startup when MSTAR_OPERATOR_ID is present but invalid", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    try {
      for (const operatorId of ["invalid id", "operator/one"]) {
        error.mockClear();
        const code = await serveMain({
          stateDir: stateDir(), env: { MSTAR_OPERATOR_ID: operatorId },
          exit: () => undefined,
          start: async () => fakeHub,
        });
        expect(code).toBe(0);
        const lines = error.mock.calls.map((call) => String(call[0]));
        expect(lines.some((line) => line.includes("MSTAR_OPERATOR_ID"))).toBe(true);
      }

      error.mockClear();
      await serveMain({
        stateDir: stateDir(),
        exit: () => undefined,
        start: async () => fakeHub,
      });
      // Absent stays the intentional no-operator Hub: no warning names the key.
      expect(error.mock.calls.map((call) => String(call[0])).some((line) => line.includes("MSTAR_OPERATOR_ID"))).toBe(
        false,
      );
    } finally {
      cleanup();
    }
  });
});

describe("factoryAlarms", () => {
  it("turns a throw from either core call into the controlled notepad refusal with its cause", () => {
    const resolved = resolveFactoryRuntimeContext({ stateDir: realpathSync(stateDir()), factoryId: "factory-1" });
    if (!resolved.ok) throw new Error(resolved.error.message);
    const owner = openFactoryNotepad(resolved.value, openStore);
    const db = owner.db;
    const alarms = factoryAlarms(() => ok(db));
    expect(alarms.list(owner.factoryId).ok).toBe(true);
    expect(alarms.acknowledge(owner.factoryId, { alarmId: "alarm-1", operatorId: "operator-a" }).ok).toBe(false);

    // The owner closes after resolution (Hub shutdown), so both calls over the held handle throw.
    owner.close();
    for (const [label, call] of [
      ["list", () => alarms.list(owner.factoryId)],
      [
        "acknowledge",
        () => alarms.acknowledge(owner.factoryId, { alarmId: "alarm-1", operatorId: "operator-a" }),
      ],
    ] as const) {
      const refused = call();
      expect(refused.ok, label).toBe(false);
      if (refused.ok) throw new Error(`${label} over a closed notepad must not report a result`);
      expect(refused.error.code, label).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
      // The core's own cause crosses; every failure does not collapse into one "closed" message.
      expect(refused.error.message, label).toContain("database is not open");
    }
  });

  it("turns a throw from the notepad carrier itself into the same controlled refusal", () => {
    const alarms = factoryAlarms(() => {
      throw new Error("owner registry unavailable");
    });
    for (const [label, call] of [
      ["list", () => alarms.list(factoryId("factory-1"))],
      ["acknowledge", () => alarms.acknowledge(factoryId("factory-1"), { alarmId: "a", operatorId: "op" })],
    ] as const) {
      const refused = call();
      expect(refused.ok, label).toBe(false);
      if (refused.ok) throw new Error(`${label} must not report a result when the carrier throws`);
      expect(refused.error.code, label).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
      expect(refused.error.message, label).toContain("owner registry unavailable");
    }
  });

  it("keeps a distinct message for a throw that is not a closed handle", () => {
    const resolved = resolveFactoryRuntimeContext({ stateDir: realpathSync(stateDir()), factoryId: "factory-1" });
    if (!resolved.ok) throw new Error(resolved.error.message);
    const owner = openFactoryNotepad(resolved.value, openStore);
    const alarms = factoryAlarms(() => ({ ok: true, value: owner.db }));

    owner.db.connection.exec("ALTER TABLE factory_alarm_log RENAME TO factory_alarm_log_hidden");
    const listed = alarms.list(owner.factoryId);
    expect(listed.ok).toBe(false);
    if (listed.ok) throw new Error("an unreadable alarm log must not report a page");
    expect(listed.error.code).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
    expect(listed.error.message).toContain("no such table");
    expect(listed.error.message).not.toBe("The factory notepad is closed");
  });
});
