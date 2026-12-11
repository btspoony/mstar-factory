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
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
import type { GuardReport } from "./dsh/guard.js";
import { openManagedHome, resolveManagedHome, type ManagedHome } from "./dsh/managed-home.js";
import { createRunner } from "./dsh/runner.js";
import { configureLockRoot, openHome, PROFILE_PATCHES } from "./dsh/snapshot.js";
import {
  createForemanEpisodeService,
  EVENT_TEXT,
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_SEALED,
  type ForemanEpisodeService,
} from "./foreman-episode.js";
import { startServer, type ServerHandle } from "./server.js";
import { installNodeRuntime } from "./node-runtime.js";
import { CONTROL_LOCK, HUB_PID_FILE, HUB_PORT_FILE } from "./control-lease.js";
import { APP_RELEASE_LOCK } from "./release-lock.js";
import { createSigninService, type SigninRuntime, type SigninService } from "./signin.js";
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

/** The suite's one explicit lock root: the host passes this in production, never the environment. */
let suiteLockRoot: string;
let suiteValidationRoot: string;

beforeAll(() => {
  suiteLockRoot = mkdtempSync(join(tmpdir(), "mstar-serve-locks-"));
  suiteValidationRoot = mkdtempSync(join(tmpdir(), "mstar-serve-validation-"));
  configureLockRoot(suiteLockRoot);
});

afterAll(() => {
  rmSync(suiteLockRoot, { recursive: true, force: true });
  rmSync(suiteValidationRoot, { recursive: true, force: true });
});

/** Every lease handle the listener opened, so a failed start can be checked for closing it. */
const opened: LeaseDb[] = [];

const dirs: string[] = [];

/** Signal handlers a successful start installed; removed so none survives into the next test. */
const signalCleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of signalCleanups.splice(0)) cleanup();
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
    openDb: async (dir) => {
      const db = await (overrides.openDb ?? openLeaseDb)(dir);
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
        assertRuntime: false,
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
    expect(opened[0]?.connection.isOpen).toBe(false);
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
    expect(opened[0]?.connection.isOpen).toBe(false);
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
    expect(opened[0]?.connection.isOpen).toBe(false);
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
    expect(opened[0]?.connection.isOpen).toBe(false);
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

/** The owned interpreter identity every production step receives after the Node preflight. */
const NODE_PATH = "/managed/node/bin/node";
function nodeRuntime(): {
  version: string;
  target: "darwin-arm64";
  platform: string;
  arch: string;
  root: string;
  executable: string;
  archiveSha256: string;
} {
  return {
    version: "24.23.0",
    target: "darwin-arm64",
    platform: "darwin",
    arch: "arm64",
    root: "/managed/node",
    executable: NODE_PATH,
    archiveSha256: "0".repeat(64),
  };
}

const fakeHome = {
  identity: { path: "/managed", dev: 1, ino: 2 },
  handle: { identity: { path: "/managed", dev: 1, ino: 2 }, fd: 3, close: () => undefined },
  verify: () => undefined,
  close: () => undefined,
} as unknown as ManagedHome;

/** Recording runtime seams: each call appends its name, so the startup order is observable. */
function runtimeSeams(
  calls: string[],
  overrides: Partial<Pick<ServeOptions, "resolveHome" | "openHome" | "installNode" | "install" | "assert" | "start">> = {},
): Pick<ServeOptions, "resolveHome" | "openHome" | "installNode" | "install" | "assert" | "start" | "validationHomeRoot" | "lockDir"> {
  return {
    lockDir: suiteLockRoot,
    validationHomeRoot: suiteValidationRoot,
    resolveHome: () => {
      calls.push("resolveHome");
      return { ok: true, path: "/managed", ownership: "absent" };
    },
    installNode: async () => {
      calls.push("installNode");
      return { ok: true, status: "installed", runtime: nodeRuntime() };
    },
    openHome: async () => {
      calls.push("openHome");
      return fakeHome;
    },
    install: async () => {
      calls.push("install");
      return {
        ok: true,
        status: "installed",
        runtime: { executable: "/managed/runtime/bin.js", node: NODE_PATH, version: "0.2.3-alpha.3" },
      };
    },
    assert: async () => {
      calls.push("assert");
      return { ok: true, version: "0.2.3-alpha.3", profiles: [], violations: [] };
    },
    start: async () => {
      calls.push("start");
      return fakeHub;
    },
    ...overrides,
  };
}

describe("hub serveMain", () => {
  it("runs resolveHome, openHome, install, assert and start in order", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls),
      });
      expect(code).toBe(0);
      expect(exits).toEqual([]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert", "start"]);
    } finally {
      cleanup();
    }
  });

  it("refuses VERSION_LOCK_MISMATCH before any runtime work when the lock and pins disagree", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
    const cleanup = ownSignals();
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        lockPins: { node: "0.0.0-wrong" },
        ...runtimeSeams(calls),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual([]);
      expect(errors).toEqual([
        `hub: VERSION_LOCK_MISMATCH: node: lock ${APP_RELEASE_LOCK.node} != pin 0.0.0-wrong`,
      ]);
    } finally {
      cleanup();
    }
  });

  it("refuses a stale snapshot generation before any runtime seam runs", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
    const cleanup = ownSignals();
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        snapshotPins: [
          { file: "headless.json", pin: APP_RELEASE_LOCK.dsh },
          { file: "sdk.json", pin: "0.0.1-stale" },
        ],
        ...runtimeSeams(calls),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual([]);
      expect(errors).toEqual([
        `hub: VERSION_LOCK_MISMATCH: sdk.json: lock dsh ${APP_RELEASE_LOCK.dsh} != snapshot pin 0.0.1-stale`,
      ]);
    } finally {
      cleanup();
    }
  });

  it("hands the owned Node executable to the dsh install and the guard", async () => {
    const calls: string[] = [];
    const seen: { install?: string; assert?: string } = {};
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: () => undefined,
        ...runtimeSeams(calls, {
          install: async (_home, installOptions) => {
            seen.install = installOptions?.node;
            expect(installOptions?.node).toBe(NODE_PATH);
            return {
              ok: true,
              status: "satisfied",
              runtime: { executable: "/managed/runtime/bin.js", node: NODE_PATH, version: "0.2.3-alpha.3" },
            };
          },
          assert: async (target) => {
            seen.assert = target.node;
            return { ok: true, version: "0.2.3-alpha.3", profiles: [], violations: [] };
          },
        }),
      });

      expect(code).toBe(0);
      expect(seen).toEqual({ install: NODE_PATH, assert: NODE_PATH });
    } finally {
      cleanup();
    }
  });

  it("exits 1 on a Node preflight refusal and never opens or installs dsh", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const code = await serveMain({
      assertRuntime: true,
      stateDir: stateDir(), dshHome: "/managed",
      exit: (value) => exits.push(value),
      ...runtimeSeams(calls, {
        installNode: async () => ({
          ok: false,
          code: "NODE_RUNTIME_CHECKSUM_MISMATCH",
          message: "NODE_RUNTIME_CHECKSUM_MISMATCH: the archive digest did not match",
          cleanup: ["/state/runtime/.node-staging-1"],
          recovery: ["/state/runtime/node.old-1"],
        }),
      }),
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(calls).toEqual(["resolveHome"]);
    const lines = error.mock.calls.map((call) => String(call[0]));
    expect(lines[0]).toBe("hub: NODE_RUNTIME_CHECKSUM_MISMATCH: the archive digest did not match");
    expect(lines).toContain("hub: cleanup: /state/runtime/.node-staging-1");
    expect(lines).toContain("hub: recovery: /state/runtime/node.old-1");
  });

  it("exits 1 on an install refusal and never asserts or starts", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const code = await serveMain({
      assertRuntime: true,
      stateDir: stateDir(), dshHome: "/managed",
      exit: (value) => exits.push(value),
      ...runtimeSeams(calls, {
        install: async () => ({ ok: false, code: "DSH_INSTALL_FAILED", message: "DSH_INSTALL_FAILED: boom" }),
      }),
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(error).toHaveBeenCalledWith("hub: DSH_INSTALL_FAILED: boom");
    expect(calls).toEqual(["resolveHome", "installNode", "openHome"]);
  });

  it("renders install refusal cleanup and recovery as separate redacted hub lines", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const code = await serveMain({
      assertRuntime: true,
      stateDir: stateDir(), dshHome: "/managed",
      exit: (value) => exits.push(value),
      ...runtimeSeams(calls, {
        install: async () => ({
          ok: false,
          code: "DSH_INSTALL_PUBLISH_FAILED",
          message: "DSH_INSTALL_PUBLISH_FAILED: publication refused",
          cleanup: ["/managed/.staging-leftover"],
          recovery: ["/managed/runtime.old-1 sk-live-abcdefghijklmnopqrstuvwx"],
        }),
      }),
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(calls).toEqual(["resolveHome", "installNode", "openHome"]);
    const lines = error.mock.calls.map((call) => String(call[0]));
    expect(lines[0]).toBe("hub: DSH_INSTALL_PUBLISH_FAILED: publication refused");
    expect(lines).toContain("hub: cleanup: /managed/.staging-leftover");
    expect(lines).toContain("hub: recovery: /managed/runtime.old-1 [redacted]");
    for (const line of lines) expect(line).not.toMatch(/sk-[A-Za-z0-9_-]{16,}/);
  });

  it("reports install and home cleanup residue while keeping a usable start", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const home = { ...fakeHome, cleanup: ["/managed/.marker.tmp"] } as unknown as ManagedHome;
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls, {
          openHome: async () => {
            calls.push("openHome");
            return home;
          },
          install: async () => {
            calls.push("install");
            return {
              ok: true,
              status: "installed",
              runtime: { executable: "/managed/runtime/bin.js", node: NODE_PATH, version: "0.2.3-alpha.3" },
              cleanup: ["/managed/.install.lock"],
            };
          },
        }),
      });

      expect(code).toBe(0);
      expect(exits).toEqual([]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert", "start"]);
      const lines = error.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain("hub: cleanup: /managed/.marker.tmp");
      expect(lines).toContain("hub: cleanup: /managed/.install.lock");
    } finally {
      cleanup();
    }
  });

  it("closes the managed home before the listener starts", async () => {
    const calls: string[] = [];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const home = { ...fakeHome, close: () => calls.push("closeHome") } as unknown as ManagedHome;
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: () => undefined,
        ...runtimeSeams(calls, {
          openHome: async () => {
            calls.push("openHome");
            return home;
          },
        }),
      });

      expect(code).toBe(0);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "closeHome", "assert", "start"]);
    } finally {
      cleanup();
    }
  });

  it("closes the managed home before a non-returning install refusal exits", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const home = { ...fakeHome, close: () => calls.push("closeHome") } as unknown as ManagedHome;

    const code = await serveMain({
      assertRuntime: true,
      stateDir: stateDir(), dshHome: "/managed",
      exit: (value) => {
        calls.push(`exit:${value}`);
        exits.push(value);
      },
      ...runtimeSeams(calls, {
        openHome: async () => {
          calls.push("openHome");
          return home;
        },
        install: async () => {
          calls.push("install");
          return { ok: false, code: "DSH_INSTALL_FAILED", message: "DSH_INSTALL_FAILED: boom" };
        },
      }),
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "closeHome", "exit:1"]);
    expect(error).toHaveBeenCalledWith("hub: DSH_INSTALL_FAILED: boom");
  });

  it("prints exactly one redacted line per assert violation, even with multiline messages", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failing: GuardReport = {
      ok: false,
      version: null,
      profiles: [],
      violations: [
        {
          kind: "launch",
          stage: "version",
          code: "BAD_OUTPUT",
          message: "failed sk-live-abcdefghijklmnopqrstuvwx\ndsh stderr: second line\r\nthird\u001b[2K\u2028fourth",
        },
        { kind: "version", expected: "0.2.3-alpha.3", found: null },
        { kind: "boundary", profile: "console", rule: "provider-key", message: "first line\nsecond line" },
      ],
    };

    const code = await serveMain({
      assertRuntime: true,
      stateDir: stateDir(), dshHome: "/managed",
      exit: (value) => exits.push(value),
      ...runtimeSeams(calls, {
        assert: async () => {
          calls.push("assert");
          return failing;
        },
      }),
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert"]);
    expect(error.mock.calls.length).toBe(4);
    const lines = error.mock.calls.map((call) => String(call[0]));
    expect(lines.some((line) => line.includes("DSH_ASSERT_FAILED"))).toBe(true);
    expect(lines).toContain("version  expected 0.2.3-alpha.3 found -");
    for (const line of lines) {
      expect(line).not.toMatch(/[\r\n]/);
      // oxlint-disable-next-line no-control-regex -- the assertion is that none survived
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
      expect(line).not.toMatch(/sk-[A-Za-z0-9_-]{16,}/);
    }
    expect(lines.join("\n")).toContain("dsh stderr: second line");
    expect(lines.join("\n")).toContain("\\u001b[2K");
    expect(lines.join("\n")).toContain("\\u2028");
  });

  it("fails through DSH_ASSERT_FAILED without opening a listener when the validation home cannot be created", () => {
    const work = mkdtempSync(join(tmpdir(), "mstar-serve-tmp-"));
    dirs.push(work);
    // Never created: `mkdtempSync` cannot use this TMPDIR.
    const missing = join(work, "missing-tmp");
    const marker = join(work, "started");
    const script = join(work, "child.mjs");
    const serveUrl = new URL("./serve.ts", import.meta.url).href;
    writeFileSync(
      script,
      `
import { writeFileSync } from "node:fs";
import { serveMain } from ${JSON.stringify(serveUrl)};

const home = {
  identity: { path: "/managed", dev: 1, ino: 2 },
  handle: { identity: { path: "/managed", dev: 1, ino: 2 }, fd: 3, close: () => undefined },
  verify: () => undefined,
  close: () => undefined,
};

await serveMain({
  assertRuntime: true,
  stateDir: process.env.MSTAR_HUB_STATE_DIR,
  dshHome: "/managed",
  lockDir: process.env.MSTAR_TEST_LOCK_ROOT,
  validationHomeRoot: process.env.MSTAR_TEST_VALIDATION_ROOT,
  resolveHome: () => ({ ok: true, path: "/managed", ownership: "absent" }),
  openHome: async () => home,
  installNode: async () => ({ ok: true, status: "installed", runtime: { version: "24.23.0", target: "darwin-arm64", platform: "darwin", arch: "arm64", root: "/managed/node", executable: "/managed/node/bin/node", archiveSha256: "0000000000000000000000000000000000000000000000000000000000000000" } }),
  install: async () => ({
    ok: true,
    status: "installed",
    runtime: { executable: "/managed/runtime/bin.js", node: "/managed/node/bin/node", version: "0.2.3-alpha.3" },
  }),
  assert: async () => {
    throw new Error("the guard must not run without a validation home");
  },
  start: async () => {
    writeFileSync(process.env.MSTAR_TEST_STARTED, "started");
    throw new Error("the listener must not start");
  },
});

// Reaching this line means the named assertion route did not fire.
process.exit(9);
`,
    );

    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        TMPDIR: missing,
        MSTAR_HUB_STATE_DIR: join(work, "state"),
        MSTAR_TEST_LOCK_ROOT: suiteLockRoot,
        MSTAR_TEST_VALIDATION_ROOT: missing,
        MSTAR_TEST_STARTED: marker,
      },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DSH_ASSERT_FAILED");
    expect(result.stderr).toContain("validation home unavailable");
    expect(existsSync(marker)).toBe(false);
  });

  it("preserves the guard report when the validation home cannot be removed", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let leaked: string | undefined;
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls, {
          assert: async (target) => {
            calls.push("assert");
            writeFileSync(join(target.dshHome, "kept"), "x");
            // Without write permission on the directory, `rmSync` cannot remove the entry.
            chmodSync(target.dshHome, 0o500);
            leaked = target.dshHome;
            return {
              ok: false,
              version: null,
              profiles: [],
              violations: [{ kind: "version", expected: "0.2.3-alpha.3", found: null }],
            };
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert"]);
      const lines = error.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain("hub: DSH_ASSERT_FAILED: 2 violations");
      // The guard's own report is preserved beside the cleanup failure.
      expect(lines).toContain("version  expected 0.2.3-alpha.3 found -");
      expect(lines.some((line) => line.includes("validation home not removed"))).toBe(true);
    } finally {
      if (leaked !== undefined) {
        chmodSync(leaked, 0o700);
        rmSync(leaked, { recursive: true, force: true });
      }
    }
  });

  it("retains the validation home and renders guard cleanup and recovery without changing the verdict", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let retained: string | undefined;
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls, {
          assert: async (target) => {
            calls.push("assert");
            retained = target.dshHome;
            // The artifact the guard retained while it could not prove the writer gone.
            writeFileSync(join(target.dshHome, ".guard-materialize.lock"), "kept");
            return {
              ok: false,
              version: null,
              profiles: [],
              violations: [
                {
                  kind: "launch",
                  stage: "dump",
                  code: "TARGET_INVALID",
                  profile: "console",
                  message: "TARGET_INVALID: MATERIALIZE_FAILED: the console materialization was not confirmed reaped",
                },
              ],
              cleanup: [`${target.dshHome}/.guard-materialize.lock.<owner>: not this run's acquisition; retained`],
              recovery: [target.dshHome],
            };
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert"]);
      const lines = error.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain("hub: DSH_ASSERT_FAILED: 1 violation");
      expect(lines).toContain(
        `hub: cleanup: ${retained}/.guard-materialize.lock.<owner>: not this run's acquisition; retained`,
      );
      expect(lines).toContain(`hub: recovery: ${retained}`);
      // A recovery home is evidence: it is retained with its artifact instead of being deleted.
      expect(existsSync(join(retained!, ".guard-materialize.lock"))).toBe(true);
      expect(statSync(retained!).isDirectory()).toBe(true);
    } finally {
      if (retained !== undefined) rmSync(retained, { recursive: true, force: true });
    }
  });

  it("retains the validation home when only retained ownership evidence is reported", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let retained: string | undefined;
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls, {
          assert: async (target) => {
            calls.push("assert");
            retained = target.dshHome;
            // A foreign entry the guard refused to touch: no recovery path, only cleanup evidence.
            writeFileSync(join(target.dshHome, ".guard-materialize.lock.foreign"), "another-run");
            return {
              ok: false,
              version: null,
              profiles: [],
              violations: [
                {
                  kind: "launch",
                  stage: "dump",
                  code: "TARGET_INVALID",
                  profile: "console",
                  message: "TARGET_INVALID: HOME_BUSY: a foreign lock is present",
                },
              ],
              cleanup: [`${target.dshHome}/.guard-materialize.lock.foreign: not this run's acquisition; retained`],
              retainHome: true,
            };
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      const lines = error.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain("hub: DSH_ASSERT_FAILED: 1 violation");
      expect(lines.some((line) => line.startsWith("hub: cleanup: ") && line.includes(".guard-materialize.lock.foreign"))).toBe(true);
      // The retained veto outranks this start's disposal authority; the foreign entry is untouched.
      expect(existsSync(join(retained!, ".guard-materialize.lock.foreign"))).toBe(true);
      expect(readFileSync(join(retained!, ".guard-materialize.lock.foreign"), "utf8")).toBe("another-run");
      // The home is reported as recovery evidence so the operator knows what was kept.
      expect(lines).toContain(`hub: recovery: ${retained}`);
    } finally {
      if (retained !== undefined) rmSync(retained, { recursive: true, force: true });
    }
  });

  it("retains a rejected home identity and the replacement it protects", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let retained: string | undefined;
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls, {
          assert: async (target) => {
            calls.push("assert");
            retained = target.dshHome;
            // The guard's own post-copy revalidation found a replacement at the approved name; its
            // refusal carries the veto and no recovery path of its own.
            writeFileSync(join(target.dshHome, "replacement.txt"), "not the approved home\n");
            return {
              ok: false,
              version: null,
              profiles: [],
              violations: [
                {
                  kind: "launch",
                  stage: "dump",
                  code: "TARGET_INVALID",
                  profile: "console",
                  message: `TARGET_INVALID: HOME_CHANGED: ${target.dshHome}`,
                },
              ],
              cleanup: [`TARGET_INVALID: HOME_CHANGED: ${target.dshHome}`],
              retainHome: true,
            };
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      const lines = error.mock.calls.map((call) => String(call[0]));
      expect(lines).toContain("hub: DSH_ASSERT_FAILED: 1 violation");
      expect(lines).toContain(`hub: cleanup: TARGET_INVALID: HOME_CHANGED: ${retained}`);
      // The veto outranks this start's disposal authority: the name it refused is not deleted.
      expect(readFileSync(join(retained!, "replacement.txt"), "utf8")).toBe("not the approved home\n");
      expect(lines).toContain(`hub: recovery: ${retained}`);
    } finally {
      if (retained !== undefined) rmSync(retained, { recursive: true, force: true });
    }
  });

  it("removes the validation home before the real exit terminates the process", () => {
    const work = mkdtempSync(join(tmpdir(), "mstar-serve-exit-"));
    dirs.push(work);
    const childTmp = join(work, "tmp");
    mkdirSync(childTmp);
    const marker = join(work, "home");
    const script = join(work, "child.mjs");
    const serveUrl = new URL("./serve.ts", import.meta.url).href;
    writeFileSync(
      script,
      `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { serveMain } from ${JSON.stringify(serveUrl)};

const home = {
  identity: { path: "/managed", dev: 1, ino: 2 },
  handle: { identity: { path: "/managed", dev: 1, ino: 2 }, fd: 3, close: () => undefined },
  verify: () => undefined,
  close: () => undefined,
};

await serveMain({
  assertRuntime: true,
  stateDir: process.env.MSTAR_HUB_STATE_DIR,
  dshHome: "/managed",
  lockDir: process.env.MSTAR_TEST_LOCK_ROOT,
  validationHomeRoot: process.env.MSTAR_TEST_VALIDATION_ROOT,
  resolveHome: () => ({ ok: true, path: "/managed", ownership: "absent" }),
  openHome: async () => home,
  installNode: async () => ({ ok: true, status: "installed", runtime: { version: "24.23.0", target: "darwin-arm64", platform: "darwin", arch: "arm64", root: "/managed/node", executable: "/managed/node/bin/node", archiveSha256: "0000000000000000000000000000000000000000000000000000000000000000" } }),
  install: async () => ({
    ok: true,
    status: "installed",
    runtime: { executable: "/managed/runtime/bin.js", node: "/managed/node/bin/node", version: "0.2.3-alpha.3" },
  }),
  assert: async (target) => {
    writeFileSync(join(target.dshHome, "guard-output.txt"), "guard");
    writeFileSync(process.env.MSTAR_TEST_HOME_MARKER, target.dshHome);
    return { ok: false, version: null, profiles: [], violations: [] };
  },
});

// Reaching this line means the real exit did not fire.
process.exit(9);
`,
    );

    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        ...process.env,
        TMPDIR: childTmp,
        MSTAR_HUB_STATE_DIR: join(work, "state"),
        MSTAR_TEST_LOCK_ROOT: suiteLockRoot,
        MSTAR_TEST_VALIDATION_ROOT: childTmp,
        MSTAR_TEST_HOME_MARKER: marker,
      },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DSH_ASSERT_FAILED");
    // The child asserted against this isolated home, and it is gone after the non-returning exit.
    const created = readFileSync(marker, "utf8");
    expect(dirname(created)).toBe(childTmp);
    expect(existsSync(created)).toBe(false);
    expect(readdirSync(childTmp).filter((entry) => entry.startsWith("mstar-dsh-assert-"))).toEqual([]);
  });

  it("starts the listener, prints the ready line and returns 0", async () => {
    const dir = stateDir();
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const calls: string[] = [];
    const exits: number[] = [];
    let hub: RunningHub | undefined;
    const start: NonNullable<ServeOptions["start"]> = async (state, port) => {
      hub = await startListener(state, port);
      return hub;
    };
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: dir, dshHome: "/managed", env: { MSTAR_HUB_PORT: "0" },
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls, { start }),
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

  it("skips the runtime steps and starts when assertRuntime is false", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const cleanup = ownSignals();
    try {
      const code = await serveMain({
        assertRuntime: false,
        stateDir: stateDir(),
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls),
      });
      expect(code).toBe(0);
      expect(exits).toEqual([]);
      expect(calls).toEqual(["start"]);
    } finally {
      cleanup();
    }
  });

  it("exits 1 before any runtime step when MSTAR_HUB_STATE_DIR is missing", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const code = await serveMain({
      assertRuntime: true,
      env: {},
      exit: (value) => exits.push(value),
      ...runtimeSeams(calls),
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(calls).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("HUB_STATE_DIR_INVALID"));
  });

  it("refuses a linked state directory, including a trailing separator, without touching its referent", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const referent = stateDir();
    chmodSync(referent, 0o755);
    const linked = join(stateDir(), "state");
    symlinkSync(referent, linked);

    try {
      // Both spellings name the same entry: normalization must not change which one is refused.
      for (const spelling of [linked, `${linked}${sep}`]) {
        calls.length = 0;
        const code = await serveMain({
          assertRuntime: true,
          stateDir: spelling, dshHome: "/managed",
          exit: (value) => exits.push(value),
          ...runtimeSeams(calls, { installNode: (options) => installNodeRuntime(options) }),
        });

        expect(code).toBe(1);
        // The owned installer, not `ensureStateDir`, owns production state preparation.
        expect(error).toHaveBeenCalledWith(expect.stringContaining("NODE_RUNTIME_PATH_UNSAFE"));
        expect(statSync(referent).mode & 0o777).toBe(0o755);
        expect(readdirSync(referent)).toEqual([]);
        // The refusal precedes every later dsh step.
        expect(calls).toEqual(["resolveHome"]);
      }
      expect(exits).toEqual([1, 1]);
    } finally {
      cleanup();
    }
  });

  it("rejects the filesystem root as the state directory before any runtime step", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const code = await serveMain({
      assertRuntime: true,
      stateDir: "/tmp/..", dshHome: "/managed",
      exit: (value) => exits.push(value),
      ...runtimeSeams(calls),
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(calls).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("HUB_STATE_DIR_INVALID"));
  });

  it("exits 1 before opening anything when MSTAR_DSH_HOME is missing", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const code = await serveMain({
      assertRuntime: true,
      stateDir: stateDir(),
      exit: (value) => exits.push(value),
      ...runtimeSeams(calls, { resolveHome: resolveManagedHome }),
    });

    expect(code).toBe(1);
    expect(exits).toEqual([1]);
    expect(calls).toEqual([]);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("DSH_HOME_INVALID"));
  });

  it("cancels an in-flight install through HUB_STARTUP_CANCELLED after closing the home", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const before = new Set(process.listeners("SIGINT"));
    const home = { ...fakeHome, close: () => calls.push("closeHome") } as unknown as ManagedHome;
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => {
          calls.push(`exit:${value}`);
          exits.push(value);
        },
        ...runtimeSeams(calls, {
          openHome: async () => {
            calls.push("openHome");
            return home;
          },
          install: async (_home, installOptions) => {
            calls.push("install");
            expect(installOptions?.signal).toBeInstanceOf(AbortSignal);
            // The npm child is in flight; the operator's SIGINT reaches the startup's own handler.
            for (const listener of process.listeners("SIGINT")) if (!before.has(listener)) listener("SIGINT");
            return {
              ok: false,
              code: "DSH_INSTALL_CANCELLED",
              message: "DSH_INSTALL_CANCELLED: cancelled",
              cleanup: ["/managed/.staging-1"],
              recovery: ["/managed/runtime.old-1"],
            };
          },
          start: async () => {
            calls.push("start");
            return fakeHub;
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "closeHome", "exit:1"]);
      const lines = error.mock.calls.map((call) => String(call[0]));
      expect(lines[0]).toBe("hub: HUB_STARTUP_CANCELLED: startup signalled");
      expect(lines).toContain("hub: cleanup: /managed/.staging-1");
      expect(lines).toContain("hub: recovery: /managed/runtime.old-1");
    } finally {
      cleanup();
    }
  });

  it("cancels a signal-aborted guard through HUB_STARTUP_CANCELLED without starting", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const before = new Set(process.listeners("SIGINT"));
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => {
          calls.push(`exit:${value}`);
          exits.push(value);
        },
        ...runtimeSeams(calls, {
          assert: async (_target, guardOptions) => {
            calls.push("assert");
            expect(guardOptions?.signal).toBeInstanceOf(AbortSignal);
            for (const listener of process.listeners("SIGINT")) if (!before.has(listener)) listener("SIGINT");
            return {
              ok: false,
              version: null,
              profiles: [],
              violations: [
                { kind: "launch", stage: "version", code: "CANCELLED", message: "CANCELLED: the version stage was cancelled" },
              ],
            };
          },
          start: async () => {
            calls.push("start");
            return fakeHub;
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert", "exit:1"]);
      const lines = error.mock.calls.map((call) => String(call[0]));
      expect(lines[0]).toBe("hub: HUB_STARTUP_CANCELLED: startup signalled");
      expect(lines.some((line) => line.includes("DSH_ASSERT_FAILED"))).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("cancels a listener start through HUB_STARTUP_CANCELLED", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const before = new Set(process.listeners("SIGINT"));
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => {
          calls.push(`exit:${value}`);
          exits.push(value);
        },
        ...runtimeSeams(calls, {
          start: async (_state, _port, seams) => {
            calls.push("start");
            for (const listener of process.listeners("SIGINT")) if (!before.has(listener)) listener("SIGINT");
            expect(seams?.signal?.aborted).toBe(true);
            throw new Error("HUB_STARTUP_CANCELLED: startup signalled");
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert", "start", "exit:1"]);
      expect(error.mock.calls.map((call) => String(call[0]))).toEqual([
        "hub: HUB_STARTUP_CANCELLED: startup signalled",
      ]);
    } finally {
      cleanup();
    }
  });

  it("keeps a cancelled start's validation-home removal failure as cleanup evidence", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const before = new Set(process.listeners("SIGINT"));
    let leaked: string | undefined;
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => {
          calls.push(`exit:${value}`);
          exits.push(value);
        },
        ...runtimeSeams(calls, {
          assert: async (target) => {
            calls.push("assert");
            writeFileSync(join(target.dshHome, "kept"), "x");
            // Without write permission on the directory, `rmSync` cannot remove the entry.
            chmodSync(target.dshHome, 0o500);
            leaked = target.dshHome;
            for (const listener of process.listeners("SIGINT")) if (!before.has(listener)) listener("SIGINT");
            return {
              ok: false,
              version: null,
              profiles: [],
              violations: [
                { kind: "launch", stage: "version", code: "CANCELLED", message: "CANCELLED: the version stage was cancelled" },
              ],
            };
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert", "exit:1"]);
      const lines = error.mock.calls.map((call) => String(call[0]));
      expect(lines[0]).toBe("hub: HUB_STARTUP_CANCELLED: startup signalled");
      const residue = lines.find((line) => line.startsWith("hub: cleanup: validation home not removed: "));
      expect(residue).toBeDefined();
      expect(residue).toContain(leaked!);
    } finally {
      if (leaked !== undefined) {
        chmodSync(leaked, 0o700);
        rmSync(leaked, { recursive: true, force: true });
      }
      cleanup();
    }
  });

  it("releases both startup signal handlers after an ordinary guard refusal with a returning exit", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    const beforeInt = new Set(process.listeners("SIGINT"));
    const beforeTerm = new Set(process.listeners("SIGTERM"));
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls, {
          assert: async () => {
            calls.push("assert");
            return {
              ok: false,
              version: null,
              profiles: [],
              violations: [{ kind: "launch", stage: "version", code: "BAD_OUTPUT", message: "BAD_OUTPUT: boom" }],
            };
          },
        }),
      });

      expect(code).toBe(1);
      expect(exits).toEqual([1]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert"]);
      expect(process.listeners("SIGINT").filter((listener) => !beforeInt.has(listener))).toEqual([]);
      expect(process.listeners("SIGTERM").filter((listener) => !beforeTerm.has(listener))).toEqual([]);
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
        assertRuntime: true,
        stateDir: stateDir(), dshHome: "/managed",
        exit: (value) => exits.push(value),
        ...runtimeSeams([], {
          start: async () => {
            // Still the startup's own handler while the listener is not yet ready.
            startupHandlers = process.listeners("SIGINT").filter((listener) => !beforeInt.has(listener));
            return fakeHub;
          },
        }),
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

describe("hub sign-in hand-off", () => {
  const runtime: SigninRuntime = { executable: "/managed/runtime/bin.js", node: NODE_PATH, dshHome: { path: "/managed", dev: 1, ino: 2 } };

  it("builds the sign-in service from the managed runtime and exposes it on the running hub", async () => {
    const dir = stateDir();
    let received: SigninRuntime | undefined;
    const stops: boolean[] = [];
    const service = {
      start: () => ({ ok: false, code: "BAD_REQUEST" }),
      cancel: () => ({ ok: false, code: "BAD_REQUEST" }),
      current: () => null,
      stop: async (force?: boolean) => {
        stops.push(force === true);
      },
    } as unknown as SigninService;

    const hub = await startListener(
      { dir },
      0,
      trackingSeams({
        runtime,
        // The episode service is the case under test elsewhere; this fake home cannot be re-opened.
        createEpisodes: () => undefined,
        createSignin: (given) => {
          received = given;
          return service;
        },
      }),
    );
    try {
      expect(received).toEqual(runtime);
      // The hand-off is the managed runtime alone: no bearer and no credential path cross it.
      expect(Object.keys(received ?? {}).sort()).toEqual(["dshHome", "executable", "node"]);
      expect(JSON.stringify(received)).not.toContain(hub.token);
      expect(hub.signin).toBe(service);
    } finally {
      await hub.signin?.stop(true);
      await stop(hub.server, hub.db);
    }
    // The explicit force, then the graceful close's own stop of the same service.
    expect(stops).toEqual([true, false]);
  });

  it("releases the sign-in home pin when the listener start refuses", async () => {
    const path = realpathSync(mkdtempSync(join(tmpdir(), "mstar-signin-")));
    dirs.push(path);
    mkdirSync(join(path, "runtime"));
    const executable = join(path, "runtime", "bin.js");
    writeFileSync(executable, "");
    const stats = statSync(path);
    const runtime: SigninRuntime = { executable, node: process.execPath, dshHome: { path, dev: stats.dev, ino: stats.ino } };
    let closes = 0;
    let service: SigninService | undefined;

    await expect(
      startListener(
        { dir: stateDir() },
        0,
        trackingSeams({
          runtime,
          createEpisodes: () => undefined,
          createSignin: (given) => {
            service = createSigninService({
              ...given,
              open: (approved) => {
                const handle = openHome(approved);
                return {
                  ...handle,
                  close: () => {
                    closes += 1;
                    handle.close();
                  },
                };
              },
            });
            return service;
          },
          startServer: async () => {
            throw new Error("HUB_PORT_OCCUPIED");
          },
        }),
      ),
    ).rejects.toThrow("HUB_PORT_OCCUPIED");

    // The bind error stays the reported cause, and the service is stopped with its pin released.
    expect(service?.isStopped()).toBe(true);
    expect(closes).toBe(1);
  });

  it("closes the listener and lease without a token when the sign-in service cannot be built", async () => {
    const dir = stateDir();
    await expect(
      startListener(
        { dir },
        0,
        trackingSeams({
          runtime,
          createEpisodes: () => undefined,
          createSignin: () => {
            throw new Error("SIGNIN_BUILD_FAILED");
          },
        }),
      ),
    ).rejects.toThrow("SIGNIN_BUILD_FAILED");
    expect(readToken(dir)).toBeUndefined();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.connection.isOpen).toBe(false);
  });

  it("stops the acquired service when a later startup step refuses", async () => {
    const dir = stateDir();
    const stops: boolean[] = [];
    const service = {
      start: () => ({ ok: false, code: "BAD_REQUEST" }),
      cancel: () => ({ ok: false, code: "BAD_REQUEST" }),
      current: () => null,
      stop: async (force?: boolean) => {
        stops.push(force === true);
      },
    } as unknown as SigninService;

    await expect(
      startListener(
        { dir },
        0,
        trackingSeams({
          runtime,
          createEpisodes: () => undefined,
          createSignin: () => service,
          publishToken: () => {
            throw new Error("EPERM");
          },
        }),
      ),
    ).rejects.toThrow(/^HUB_TOKEN_UNWRITABLE: EPERM/);
    expect(stops).toEqual([true]);
    expect(readToken(dir)).toBeUndefined();
    expect(opened).toHaveLength(1);
    expect(opened[0]?.connection.isOpen).toBe(false);
  });

  it("leaves sign-in unavailable when no runtime is handed over", async () => {
    const dir = stateDir();
    const hub = await startListener({ dir }, 0);
    try {
      expect(hub.signin).toBeUndefined();
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("hands the installed executable and the managed home identity to the listener", async () => {
    const calls: string[] = [];
    const exits: number[] = [];
    let received: ListenerSeams | undefined;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cleanup = ownSignals();
    try {
      const code = await serveMain({
        assertRuntime: true,
        stateDir: stateDir(),
        dshHome: "/managed",
        env: { MSTAR_OPERATOR_ID: "operator-a" },
        exit: (value) => exits.push(value),
        ...runtimeSeams(calls, {
          start: async (_state, _port, seams) => {
            received = seams;
            calls.push("start");
            return fakeHub;
          },
        }),
      });
      expect(code).toBe(0);
      expect(exits).toEqual([]);
      expect(calls).toEqual(["resolveHome", "installNode", "openHome", "install", "assert", "start"]);
      expect(received?.runtime).toEqual({
        executable: "/managed/runtime/bin.js",
        node: NODE_PATH,
        dshHome: { path: "/managed", dev: 1, ino: 2 },
      });
      // The raw startup value crosses only to the listener, which validates it once.
      expect(received?.operatorId).toBe("operator-a");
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
  const runtime: SigninRuntime = { executable: "/managed/runtime/bin.js", node: NODE_PATH, dshHome: { path: "/managed", dev: 1, ino: 2 } };

  /** A sign-in stub: these cases observe the episode lifecycle, not sign-in. */
  function stubSignin(): SigninService {
    return {
      start: () => ({ ok: false, code: "BAD_REQUEST" }),
      cancel: () => ({ ok: false, code: "BAD_REQUEST" }),
      current: () => null,
      stop: async () => undefined,
    } as unknown as SigninService;
  }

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
      const db = await openLeaseDb(dir);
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

  /** The runtime production hands over: a real managed home, released again before the listener. */
  async function managedRuntime(): Promise<SigninRuntime> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mstar-episode-home-")));
    dirs.push(root);
    const path = join(root, "dsh");
    const resolved = resolveManagedHome(path, join(root, "state"));
    if (!resolved.ok) throw new Error(resolved.message);
    const home = await openManagedHome(resolved);
    try {
      return { executable: join(path, "bin.js"), node: process.execPath, dshHome: home.identity };
    } finally {
      home.close();
    }
  }

  /**
   * The pinned client entry the managed runtime provides. The plugin cannot be proven without it, so
   * a fixture home gets the one readable file the Hub resolves and containment-checks.
   */
  function fakeMcpClientEntry(runtime: SigninRuntime): string {
    // A resolvable package entry inside the home that handed the runtime over.
    const dir = join(runtime.dshHome.path, "node_modules", "@deepseek-ai", "dsh-mcp-client");
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-mcp-client", main: "lib/index.js" }));
    writeFileSync(join(dir, "lib", "index.js"), "export class McpClientHost {}\n");
    return join(dir, "lib", "index.js");
  }

  it("builds the resident turn surface over the managed runtime", async () => {
    const handedOver = await managedRuntime();
    const state = stateDir();
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        mcpClientEntry: fakeMcpClientEntry(handedOver),
      }),
    );
    try {
      expect(hub.episodes?.turn).toBeTypeOf("function");
      const factory = factoryId("factory-1");
      const result = await hub.episodes!.turn!({ factoryId: factory, turnId: "turn-1", text: "hello" });

      // The runtime file does not exist, so the SDK open fails after the claim. The claim is
      // admission: the turn is admitted and its failure is durable, never reported as a refusal.
      expect(result).toEqual({ status: "admitted", turnId: "turn-1", humanSequence: 1 });
      const archiveRows = () =>
        hub.db.connection
          .prepare("SELECT kind, text FROM foreman_archive WHERE factory_id = ? ORDER BY sequence")
          .all(factory) as unknown as { readonly kind: string; readonly text: string }[];
      // Admission answers before the open settles: the failure's rows arrive on a later tick.
      await vi.waitFor(
        () => expect(archiveRows().map((row) => row.kind)).toEqual(["human", "outcome", "outcome"]),
        { timeout: 5_000 },
      );
      expect(archiveRows().slice(1).map((row) => row.text)).toEqual([
        OUTCOME_CARRIER_UNAVAILABLE,
        "episode sealed (turn-failed), child reclaimed",
      ]);
      await vi.waitFor(
        () => expect(hub.episodes?.conversationState?.(factory)).toEqual({ inFlight: false, humanSequence: 1 }),
        { timeout: 5_000 },
      );
      // Production composition opened the factory's own notepad through the trusted resolver.
      expect(existsSync(join(state, "factories", factory, "notepad.sqlite"))).toBe(true);
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("refuses a resident turn before the claim when the factory context is unsafe", async () => {
    const handedOver = await managedRuntime();
    const state = stateDir();
    // A symlinked `factories` parent is a root-safety refusal the resolver reports, so the
    // resident path must refuse before the turn claim instead of launching a child.
    symlinkSync(stateDir(), join(state, "factories"));
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        mcpClientEntry: fakeMcpClientEntry(handedOver),
      }),
    );
    try {
      const factory = factoryId("factory-1");
      const result = await hub.episodes!.turn!({ factoryId: factory, turnId: "turn-1", text: "hello" });

      expect(result).toEqual({ status: "refused", reason: "carrier-unavailable" });
      const count = (table: string): number => {
        // node:sqlite returns an untyped row; the aggregate alias is fixed by this query.
        const row = hub.db.connection
          .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE factory_id = ?`)
          .get(factory) as unknown as { readonly count: number };
        return row.count;
      };
      expect(count("foreman_turn_claims")).toBe(0);
      expect(count("foreman_archive")).toBe(0);
      expect(count("foreman_episode_transitions")).toBe(0);
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("refuses admission when the managed client target moves out of the home after construction", async () => {
    const handedOver = await managedRuntime();
    const state = stateDir();
    const entry = fakeMcpClientEntry(handedOver);
    // `entry` is `<package>/lib/index.js`; `dirname(entry)` is the `lib` directory.
    expect(entry.endsWith(join("lib", "index.js"))).toBe(true);
    // No `mcpClientEntry` seam: the production resolver is the code under test.
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin() }),
    );
    try {
      const factory = factoryId("factory-1");
      const home = realpathSync(handedOver.dshHome.path);
      expect(realpathSync(entry).startsWith(`${home}${sep}`)).toBe(true);
      const claims = (): number =>
        (
          hub.db.connection
            .prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims WHERE factory_id = ?")
            .get(factory) as unknown as { readonly count: number }
        ).count;

      // Positive control through the same production path: with the in-home entry intact, admission
      // passes and the turn is claimed before any launch is attempted.
      const first = await hub.episodes!.turn!({ factoryId: factory, turnId: "turn-0", text: "hello" });
      expect(first).toEqual({ status: "admitted", turnId: "turn-0", humanSequence: 1 });
      expect(claims()).toBe(1);
      // The launch then fails (the fixture runtime has no executable); let the episode settle first.
      await vi.waitFor(() => expect(hub.episodes?.conversationState?.(factory)?.inFlight).toBe(false), {
        timeout: 10_000,
      });

      // Replace `lib` with a link to an out-of-home directory that exposes that same file name.
      const outside = join(stateDir(), "outside-client");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "index.js"), "export class McpClientHost {}\n");
      const lib = dirname(entry);
      rmSync(lib, { recursive: true, force: true });
      symlinkSync(outside, lib, "dir");
      // The real entry is now the outside file, still readable through the link.
      const linked = join(lib, "index.js");
      expect(readFileSync(linked, "utf8")).toContain("McpClientHost");
      expect(realpathSync(linked).startsWith(`${home}${sep}`)).toBe(false);

      // The same admission path now refuses before a claim: no new claim row exists.
      const turn = await hub.episodes!.turn!({ factoryId: factory, turnId: "turn-1", text: "hello" });
      expect(turn).toEqual({ status: "refused", reason: "carrier-unavailable" });
      expect(claims()).toBe(1);
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it("refuses both admissions before the claim when the MCP entrypoint is missing", async () => {
    const handedOver = await managedRuntime();
    const state = stateDir();
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        mcpEntry: join(state, "missing-factory-mcp.ts"),
      }),
    );
    try {
      const factory = factoryId("factory-1");
      const wake = await hub.episodes!.wake!({
        factoryId: factory,
        cellId: cellId("cell-1"),
        event: "cell.ready",
      });
      expect(wake).toEqual({ status: "refused", reason: "carrier-unavailable" });

      const turn = await hub.episodes!.turn!({ factoryId: factory, turnId: "turn-1", text: "hello" });
      expect(turn).toEqual({ status: "refused", reason: "carrier-unavailable" });

      const count = (table: string): number => {
        const row = hub.db.connection
          .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE factory_id = ?`)
          .get(factory) as unknown as { readonly count: number };
        return row.count;
      };
      expect(count("foreman_wake_claims")).toBe(0);
      expect(count("foreman_turn_claims")).toBe(0);
      expect(count("foreman_archive")).toBe(0);
      expect(count("foreman_episode_transitions")).toBe(0);
      // The prerequisite refused before tenancy resolution: no factory state was created.
      expect(existsSync(join(state, "factories", factory, "notepad.sqlite"))).toBe(false);
    } finally {
      await stop(hub.server, hub.db);
    }
  });

  it.each([
    ["headless", "missing"],
    ["headless", "invalid"],
    ["sdk", "missing"],
    ["sdk", "invalid"],
  ] as const)(
    "refuses %s admission before the claim when the %s YAML profile cannot load",
    async (profile, kind) => {
      const handedOver = await managedRuntime();
      const state = stateDir();
      const broken =
        kind === "missing"
          ? join(state, `missing-${profile}.yml`)
          : join(state, `invalid-${profile}.yml`);
      if (kind === "invalid") writeFileSync(broken, "- id: [\n");
      const profiles =
        profile === "headless"
          ? { headless: broken, sdk: PROFILE_PATCHES.sdk }
          : { headless: PROFILE_PATCHES.headless, sdk: broken };
      const hub = await startListener(
        { dir: state },
        0,
        trackingSeams({
          runtime: handedOver,
          createSignin: () => stubSignin(),
          profiles,
        }),
      );
      try {
        const factory = factoryId("factory-1");
        if (profile === "headless") {
          const wake = await hub.episodes!.wake!({
            factoryId: factory,
            cellId: cellId("cell-1"),
            event: "cell.ready",
          });
          expect(wake).toEqual({ status: "refused", reason: "carrier-unavailable" });
        } else {
          const turn = await hub.episodes!.turn!({ factoryId: factory, turnId: "turn-1", text: "hello" });
          expect(turn).toEqual({ status: "refused", reason: "carrier-unavailable" });
        }

        const count = (table: string): number => {
          const row = hub.db.connection
            .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE factory_id = ?`)
            .get(factory) as unknown as { readonly count: number };
          return row.count;
        };
        expect(count("foreman_wake_claims")).toBe(0);
        expect(count("foreman_turn_claims")).toBe(0);
        expect(count("foreman_archive")).toBe(0);
        expect(count("foreman_episode_transitions")).toBe(0);
        expect(existsSync(join(state, "factories", factory, "notepad.sqlite"))).toBe(false);
      } finally {
        await stop(hub.server, hub.db);
      }
    },
  );

  it("treats an explicit null overlay as no overlay, not as the tracked default", async () => {
    const headless = PROFILE_PATCHES.headless;
    const sdk = PROFILE_PATCHES.sdk;
    if (headless === null || sdk === null) throw new Error("the tracked profiles are missing");
    const handedOver = await managedRuntime();
    const state = stateDir();
    // A null headless seam names "no overlay": no episode service is built at all, so the tracked
    // `foreman-headless.yml` can never be substituted behind the caller's back.
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        profiles: { headless: null, sdk },
      }),
    );
    try {
      expect(hub.episodes).toBeUndefined();
    } finally {
      await stop(hub.server, hub.db);
    }

    // A null SDK seam keeps the service but disables its channel: every turn refuses pre-claim
    // instead of launching the tracked `foreman-sdk.yml`.
    const sdkDisabled = await startListener(
      { dir: stateDir() },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        profiles: { headless, sdk: null },
      }),
    );
    try {
      const turn = await sdkDisabled.episodes!.turn!({
        factoryId: factoryId("factory-2"),
        turnId: "turn-1",
        text: "hello",
      });
      expect(turn).toEqual({ status: "refused", reason: "carrier-unavailable" });
    } finally {
      await stop(sdkDisabled.server, sdkDisabled.db);
    }
  });

  /** Moves the carrier row out of its `insert:` wrapper into a normal patch position. */
  function moveCarrierToPatch(text: string): string {
    const start = text.indexOf("- insert:");
    const end = text.indexOf("- id: mcp-resources");
    if (start < 0 || end <= start) throw new Error("the carrier insert block is missing");
    const moved = text
      .slice(start, end)
      .replace("- insert:\n", "")
      .split("\n")
      .map((line) => (line.startsWith("    ") ? line.slice(4) : line))
      .join("\n");
    return `${text.slice(0, start)}${text.slice(end)}${moved}`;
  }

  it("refuses parseable overlays that break the full launch boundary", async () => {
    const headless = PROFILE_PATCHES.headless;
    const sdk = PROFILE_PATCHES.sdk;
    if (headless === null || sdk === null) throw new Error("the tracked profiles are missing");
    const headlessText = readFileSync(headless, "utf8");
    const sdkText = readFileSync(sdk, "utf8");
    const cases = [
      {
        profile: "headless" as const,
        name: "missing args",
        text: headlessText.replace(
          "        args:\n          - !!js process.env.MSTAR_FACTORY_MCP_ENTRY\n",
          "",
        ),
      },
      {
        profile: "headless" as const,
        name: "disabled carrier row",
        text: headlessText.replace(
          "    - id: mcp-factory\n",
          "    - id: mcp-factory\n      disabled: true\n",
        ),
      },
      {
        profile: "headless" as const,
        name: "extra enabled MCP row",
        text: `${headlessText}\n- id: mcp-extra\n  name: '@deepseek-ai/dsh-mcp-extra'\n`,
      },
      {
        profile: "headless" as const,
        name: "re-enabled shell row",
        text: headlessText.replace("- id: tool-bash\n  disabled: true", "- id: tool-bash\n  disabled: false"),
      },
      {
        profile: "headless" as const,
        name: "removed shell closure",
        text: headlessText.replace("- id: tool-bash\n  disabled: true\n", ""),
      },
      {
        profile: "headless" as const,
        name: "removed carrier insert",
        text: headlessText.replace("- insert:", "- inserted:"),
      },
      {
        profile: "headless" as const,
        name: "dropped shell disabled flag",
        text: headlessText.replace("- id: tool-bash\n  disabled: true\n", "- id: tool-bash\n"),
      },
      {
        profile: "headless" as const,
        name: "dropped carrier config field",
        text: headlessText.replace("        failOnStartupError: true\n", ""),
      },
      {
        profile: "headless" as const,
        name: "carrier moved to patch position",
        text: moveCarrierToPatch(headlessText),
      },
      {
        profile: "headless" as const,
        name: "nonexistent insert target",
        text: headlessText.replace("- insert:\n", "- id: missing-group\n  insert:\n"),
      },
      {
        profile: "headless" as const,
        name: "mismatched insert target",
        text: headlessText.replace("- insert:\n", "- id: mcp-resources\n  insert:\n"),
      },
      {
        profile: "headless" as const,
        name: "extra insert with a missing target",
        text: `${headlessText}\n- id: missing-group\n  insert:\n    - id: extra-row\n      name: '@deepseek-ai/dsh-extra'\n`,
      },
      {
        profile: "headless" as const,
        name: "extra insert with a non-group target",
        text: `${headlessText}\n- id: mcp-resources\n  insert:\n    - id: extra-row\n      name: '@deepseek-ai/dsh-extra'\n`,
      },
      {
        profile: "headless" as const,
        name: "forward-referenced insert target",
        text: `${headlessText}\n- id: late-group\n  insert:\n    - id: forward-row\n      name: '@deepseek-ai/dsh-forward'\n\n- insert:\n    - id: late-group\n      group: true\n      config: []\n`,
      },
      {
        profile: "headless" as const,
        name: "empty overlay",
        text: "[]\n",
      },
      {
        profile: "headless" as const,
        name: "drifted permission default",
        text: headlessText.replace(
          "    defaultPreset: factory-workspace-write",
          "    defaultPreset: workspace-write",
        ),
      },
      {
        profile: "sdk" as const,
        name: "enabled manager",
        text: sdkText.replace("- id: mcp-manager\n  disabled: true", "- id: mcp-manager\n  disabled: false"),
      },
      {
        profile: "sdk" as const,
        name: "wrong startup wait",
        text: sdkText.replace("startupWaitMs: 0", "startupWaitMs: 5000"),
      },
      {
        profile: "sdk" as const,
        name: "re-enabled native file row",
        text: sdkText.replace("- id: tool-fs\n  disabled: true", "- id: tool-fs\n  disabled: false"),
      },
      {
        profile: "sdk" as const,
        name: "removed native closure",
        text: sdkText.replace("- id: tool-fs\n  disabled: true\n", ""),
      },
      {
        profile: "sdk" as const,
        name: "removed carrier insert",
        text: sdkText.replace("- insert:", "- inserted:"),
      },
      {
        profile: "sdk" as const,
        name: "dropped native disabled flag",
        text: sdkText.replace("- id: tool-fs\n  disabled: true\n", "- id: tool-fs\n"),
      },
      {
        profile: "sdk" as const,
        name: "dropped carrier config field",
        text: sdkText.replace("        closeTimeoutMs: 5000\n", ""),
      },
      {
        profile: "sdk" as const,
        name: "carrier moved to patch position",
        text: moveCarrierToPatch(sdkText),
      },
      {
        profile: "sdk" as const,
        name: "nonexistent insert target",
        text: sdkText.replace("- insert:\n", "- id: missing-group\n  insert:\n"),
      },
      {
        profile: "sdk" as const,
        name: "mismatched insert target",
        text: sdkText.replace("- insert:\n", "- id: mcp-resources\n  insert:\n"),
      },
      {
        profile: "sdk" as const,
        name: "extra insert with a missing target",
        text: `${sdkText}\n- id: missing-group\n  insert:\n    - id: extra-row\n      name: '@deepseek-ai/dsh-extra'\n`,
      },
      {
        profile: "sdk" as const,
        name: "extra insert with a non-group target",
        text: `${sdkText}\n- id: mcp-resources\n  insert:\n    - id: extra-row\n      name: '@deepseek-ai/dsh-extra'\n`,
      },
      {
        profile: "sdk" as const,
        name: "forward-referenced insert target",
        text: `${sdkText}\n- id: late-group\n  insert:\n    - id: forward-row\n      name: '@deepseek-ai/dsh-forward'\n\n- insert:\n    - id: late-group\n      group: true\n      config: []\n`,
      },
      {
        profile: "sdk" as const,
        name: "empty overlay",
        text: "[]\n",
      },
      {
        profile: "sdk" as const,
        name: "drifted approval policy",
        text: sdkText.replace(
          "- id: approval\n  config:\n    policy: never",
          "- id: approval\n  config:\n    policy: ask",
        ),
      },
      {
        profile: "sdk" as const,
        name: "reopened condensation row",
        text: sdkText.replace(
          "- id: compaction-basic\n  disabled: true",
          "- id: compaction-basic\n  disabled: false",
        ),
      },
      {
        profile: "headless" as const,
        name: "enabled insert outside the pinned boundary",
        text: `${headlessText}\n- insert:\n    - id: plugin-extra\n      name: '@deepseek-ai/dsh-extra'\n`,
      },
      {
        profile: "headless" as const,
        name: "field added to a normative row",
        text: headlessText.replace("- id: system-prompt\n  config:", "- id: system-prompt\n  disabled: false\n  config:"),
      },
      {
        profile: "sdk" as const,
        name: "enabled row outside the pinned boundary",
        text: `${sdkText}\n- id: timer\n  config:\n    tickMs: 1\n`,
      },
      {
        profile: "headless" as const,
        name: "model row names another plugin",
        text: `${headlessText}\n- id: llm-pi-ai\n  name: '@deepseek-ai/dsh-extra'\n`,
      },
      {
        profile: "sdk" as const,
        name: "model row names another plugin",
        text: `${sdkText}\n- id: llm-pi-ai\n  name: '@deepseek-ai/dsh-extra'\n`,
      },
    ];
    for (const item of cases) {
      const source = item.profile === "headless" ? headlessText : sdkText;
      expect(item.text, item.name).not.toBe(source);
    }

    for (const item of cases) {
      const handedOver = await managedRuntime();
      const state = stateDir();
      const broken = join(state, `broken-${item.profile}-${item.name.replaceAll(" ", "-")}.yml`);
      writeFileSync(broken, item.text);
      const profiles =
        item.profile === "headless"
          ? { headless: broken, sdk }
          : { headless, sdk: broken };
      const hub = await startListener(
        { dir: state },
        0,
        trackingSeams({
          runtime: handedOver,
          createSignin: () => stubSignin(),
          profiles,
          // Without a resolvable client entry readiness fails first and the overlay guard would
          // never be reached; the rejection below must be the overlay, not readiness.
          mcpClientEntry: fakeMcpClientEntry(handedOver),
        }),
      );
      try {
        const factory = factoryId("factory-1");
        if (item.profile === "headless") {
          const wake = await hub.episodes!.wake!({
            factoryId: factory,
            cellId: cellId("cell-1"),
            event: "cell.ready",
          });
          expect(wake, item.name).toEqual({ status: "refused", reason: "carrier-unavailable" });
        } else {
          const turn = await hub.episodes!.turn!({ factoryId: factory, turnId: "turn-1", text: "hello" });
          expect(turn, item.name).toEqual({ status: "refused", reason: "carrier-unavailable" });
        }
        const count = (table: string): number => {
          const row = hub.db.connection
            .prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE factory_id = ?`)
            .get(factory) as unknown as { readonly count: number };
          return row.count;
        };
        expect(count("foreman_wake_claims"), item.name).toBe(0);
        expect(count("foreman_turn_claims"), item.name).toBe(0);
        expect(count("foreman_archive"), item.name).toBe(0);
        expect(count("foreman_episode_transitions"), item.name).toBe(0);
        expect(existsSync(join(state, "factories", factory, "notepad.sqlite")), item.name).toBe(false);
        // No attempt directory exists, so no child, prompt, or carrier alarm path was reached.
        expect(existsSync(join(state, "factories", factory, "runtime")), item.name).toBe(false);
      } finally {
        await stop(hub.server, hub.db);
      }
    }
  });

  it("admits a claim under the same seams when the overlay is valid", async () => {
    // Positive control for the rejection cases above: identical seams, valid profiles. If readiness
    // were the refusing stage, this would refuse too; a claim proves the overlay guard is the
    // discriminator there and that the valid composition still admits.
    const handedOver = await managedRuntime();
    const state = stateDir();
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        mcpClientEntry: fakeMcpClientEntry(handedOver),
      }),
    );
    try {
      const factory = factoryId("factory-1");
      const turn = await hub.episodes!.turn!({ factoryId: factory, turnId: "turn-1", text: "hello" });
      expect(turn.status).toBe("admitted");
      const claims = hub.db.connection
        .prepare("SELECT COUNT(*) AS count FROM foreman_turn_claims WHERE factory_id = ?")
        .get(factory) as unknown as { readonly count: number };
      expect(claims.count).toBe(1);
    } finally {
      await stop(hub.server, hub.db);
    }
  }, 30_000);

  it("passes the episode service to the server when a runtime is handed over", async () => {
    const handedOver = await managedRuntime();
    let received: ForemanEpisodeService | undefined;
    const hub = await startListener(
      { dir: stateDir() },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        startServer: async (input) => {
          received = input.deps.episodes;
          return startServer(input);
        },
      }),
    );
    try {
      expect(received).toBeDefined();
      expect(hub.episodes).toBe(received);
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
          runtime,
          createEpisodes: () => stubEpisodes(order),
          createSignin: () => stubSignin(),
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
          runtime,
          createEpisodes: stuckEpisodes,
          createSignin: () => stubSignin(),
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
        runtime,
        createEpisodes: stuckEpisodes,
        createSignin: () => stubSignin(),
        openDb: orderedDb(order),
      }),
    );

    await expect(stop(hub.server, hub.db)).resolves.toBe(true);
    expect(order).toEqual(["db.close"]);
    expect(log).toHaveBeenCalledWith("hub: episode stop failed: CHILD_STUCK");
  });

  it("stops the episode service on shutdown before the lease db closes", async () => {
    const order: string[] = [];
    const hub = await startListener(
      { dir: stateDir() },
      0,
      trackingSeams({
        runtime,
        createEpisodes: () => stubEpisodes(order),
        createSignin: () => stubSignin(),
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
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
    );
    let notepad: FactoryNotepadOwner | undefined;
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "alarm factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);
      notepad = openFactoryNotepad(context.value);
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
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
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
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
    );
    let notepad: FactoryNotepadOwner | undefined;
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "escalating factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);
      notepad = openFactoryNotepad(context.value);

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
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    // First start only registers the factory in the lease DB; its notepad outlives the process.
    const first = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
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
    const crashedOwner = openFactoryNotepad(context.value);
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
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
    );
    try {
      // Startup reconciliation ran before the listener reported ready: the durable marker is
      // already there, before this factory's first HTTP request.
      const live = openFactoryNotepad(context.value);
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
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
    );
    let notepad: FactoryNotepadOwner | undefined;
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "live claim factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);

      // Added at runtime, so this factory's first request is what finds the live claim.
      notepad = openFactoryNotepad(context.value);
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
      notepad = openFactoryNotepad(context.value);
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
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const first = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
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
    const broken = openFactoryNotepad(context.value);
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
        trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
      ),
    ).rejects.toThrow(
      /HUB_FACTORY_PREPARE_FAILED: FACTORY_NOTEPAD_OPEN_FAILED: .*: The factory notepad could not be opened/,
    );
    // The refused start never bound a listener and left the previous token untouched.
    expect(readToken(state)).toBe(before);
  }, 30_000);

  it("refuses startup when the restart marker cannot be written", async () => {
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const first = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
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
    const unmarked = openFactoryNotepad(context.value);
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
        trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
      ),
    ).rejects.toThrow(
      /HUB_FACTORY_PREPARE_FAILED: FACTORY_NOTEPAD_OPEN_FAILED: .*: The factory notepad could not be reconciled: A pending escalation could not be given a durable reconciliation marker/,
    );
    // The unmarked escalation keeps admission closed: no listener, no published token.
    expect(readToken(state)).toBe(before);
  }, 30_000);

  it("refuses startup when a stored reconciliation marker names another intent", async () => {
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const first = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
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
    const crashedOwner = openFactoryNotepad(context.value);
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
        trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
      ),
    ).rejects.toThrow(/HUB_FACTORY_PREPARE_FAILED: FACTORY_NOTEPAD_OPEN_FAILED/);
    // A mismatched marker keeps admission closed and leaves the previous bearer untouched.
    expect(readToken(state)).toBe(before);
  }, 30_000);

  it("closes the startup handle when registry hydration throws", async () => {
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const before = readToken(state);
    await expect(
      startListener(
        { dir: state },
        0,
        trackingSeams({
          runtime: handedOver,
          createSignin: () => stubSignin(),
          operatorId: "operator-a",
          openDb: async (dir) => {
            const db = await openLeaseDb(dir);
            // A registry read that throws, rather than returning an empty list, must still refuse.
            db.connection.exec("DROP TABLE factories; CREATE TABLE factories (junk TEXT)");
            return db;
          },
        }),
      ),
    ).rejects.toThrow(/HUB_FACTORY_PREPARE_FAILED: FACTORY_NOTEPAD_OPEN_FAILED/);
    expect(readToken(state)).toBe(before);
    // The same cleanup path closes the lease handle the failed start opened.
    expect(opened.at(-1)?.connection.isOpen).toBe(false);
  }, 30_000);

  it("projects resolver refusals over HTTP without paths or filesystem details", async () => {
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        mcpClientEntry: fakeMcpClientEntry(handedOver),
      }),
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
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({
        runtime: handedOver,
        createSignin: () => stubSignin(),
        mcpClientEntry: fakeMcpClientEntry(handedOver),
      }),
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
      const handedOver = await managedRuntime();
      const state = stateDir();
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      const hub = await startListener(
        { dir: state },
        0,
        trackingSeams({
          runtime: handedOver,
          createSignin: () => stubSignin(),
          ...(operatorId === undefined ? {} : { operatorId }),
        }),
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
    const handedOver = await managedRuntime();
    const state = stateDir();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const hub = await startListener(
      { dir: state },
      0,
      trackingSeams({ runtime: handedOver, createSignin: () => stubSignin(), operatorId: "operator-a" }),
    );
    let notepad: FactoryNotepadOwner | undefined;
    try {
      const created = await callHub(hub, "POST", "/factories", { name: "paged alarm factory" });
      expect(created.status).toBe(201);
      const id = factoryId(created.body["id"] as string);
      const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: id });
      if (!context.ok) throw new Error(context.error.message);
      notepad = openFactoryNotepad(context.value);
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
  it("awaits child reclamation before closing notepad owners and the home", async () => {
    const order: string[] = [];

    await stopFactoryEpisodes(
      {
        stop: async () => {
          order.push("children");
        },
      },
      [{ close: () => order.push("notepad") }],
      { close: () => order.push("home") },
    );

    expect(order).toEqual(["children", "notepad", "home"]);
  });

  it("still releases notepad owners and the home when child reclamation fails", async () => {
    const order: string[] = [];

    await expect(
      stopFactoryEpisodes(
        { stop: () => Promise.reject(new Error("CHILD_STUCK")) },
        [{ close: () => order.push("notepad") }],
        { close: () => order.push("home") },
      ),
    ).rejects.toThrow("CHILD_STUCK");

    expect(order).toEqual(["notepad", "home"]);
  });

  it("closes the notepad owner only after the real child has left the process table", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "mstar-teardown-")));
    dirs.push(root);
    const state = join(root, "state");
    mkdirSync(state);
    const resolved = resolveManagedHome(join(root, "home"), state);
    if (!resolved.ok) throw new Error(resolved.message);
    const home = await openManagedHome(resolved);
    const pidFile = join(root, "child.pid");
    const executable = join(home.identity.path, "bin", "slow.mjs");
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(
      executable,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(process.argv[3], String(process.pid));\nsetInterval(() => {}, 1_000);`,
    );

    const db = await openLeaseDb(state);
    opened.push(db);
    const factory = factoryId("factory-1");
    const context = resolveFactoryRuntimeContext({ stateDir: state, factoryId: factory });
    if (!context.ok) throw new Error(context.error.message);
    const notepad = openFactoryNotepad(context.value);
    const episodes = createForemanEpisodeService({
      db,
      runner: createRunner({ home, executable, node: process.execPath }),
      headlessArgs: ["--pid-file", pidFile],
    });

    let wake: Promise<unknown> | undefined;
    try {
      wake = episodes.wake({ factoryId: factory, cellId: cellId("cell-1"), event: "cell.ready" });
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      // The child is genuinely running when the teardown starts, so the close-time check is meaningful.
      expect(() => process.kill(pid, 0)).not.toThrow();

      let aliveAtOwnerClose: boolean | undefined;
      await stopFactoryEpisodes(
        episodes,
        [
          {
            close: () => {
              // The fixed production order is children first: a live pid here would be the defect.
              try {
                process.kill(pid, 0);
                aliveAtOwnerClose = true;
              } catch {
                aliveAtOwnerClose = false;
              }
              notepad.close();
            },
          },
        ],
        { close: () => home.close() },
      );
      await wake.catch(() => undefined);

      expect(aliveAtOwnerClose).toBe(false);
      expect(notepad.closed).toBe(true);
      expect(existsSync(join(context.value.factoryDir, "notepad.sqlite"))).toBe(true);
    } finally {
      // A readiness timeout or failed assertion precedes the teardown call: stop the child first,
      // then settle the wake and release the owner and home (each close is idempotent).
      await episodes.stop().catch(() => undefined);
      await wake?.catch(() => undefined);
      if (!notepad.closed) notepad.close();
      home.close();
    }
  }, 20_000);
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
          assertRuntime: false,
          stateDir: stateDir(), env: { MSTAR_OPERATOR_ID: operatorId },
          exit: () => undefined,
          ...runtimeSeams([]),
        });
        expect(code).toBe(0);
        const lines = error.mock.calls.map((call) => String(call[0]));
        expect(lines.some((line) => line.includes("MSTAR_OPERATOR_ID"))).toBe(true);
      }

      error.mockClear();
      await serveMain({
        assertRuntime: false,
        stateDir: stateDir(),
        exit: () => undefined,
        ...runtimeSeams([]),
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
    const owner = openFactoryNotepad(resolved.value);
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
    const owner = openFactoryNotepad(resolved.value);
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
