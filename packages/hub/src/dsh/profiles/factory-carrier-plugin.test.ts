/**
 * The carrier plugin's lifecycle contract against a fake host: acknowledgement ordering, the
 * rejecting pre-step gate, the monotonic closed receipt, and bounded exit. The fake reproduces the
 * pinned host's shape (`ready`, `current()`, `onChange()`, `registers()`, `dispose()`), so every case
 * here is deterministic and no child process, provider, or device is involved.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_PROTOCOL_VERSION, MCP_SERVER_NAME, MCP_TOOL_NAME } from "../../factory-mcp/receipt-codec.ts";
import { createAttemptReadyDir } from "../../factory-mcp/readiness.ts";
import { apply, type FactoryCarrierPluginContext } from "./factory-carrier-plugin.ts";

const TOOL = `mcp__${MCP_SERVER_NAME}__${MCP_TOOL_NAME}`;

/** The one definition this fake host exports for the factory tool. */
const EXPORTED_DEFINITION = { name: TOOL, definition: true };

type Status = { state: string; toolCount?: number; reason?: string; attempt?: number; maxAttempts?: number; nextRetryAtMs?: number; lastError?: string };
type Decision = { kind: "reject" } | { kind: "enter"; messages: readonly unknown[] };

let dirs: string[];
let readyDir: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  dirs = [];
  const root = mkdtempSync(join(tmpdir(), "mstar-carrier-plugin-"));
  dirs.push(root);
  readyDir = createAttemptReadyDir(root, "episode-1:1");
  saved = {
    MSTAR_FACTORY_READY_DIR: process.env["MSTAR_FACTORY_READY_DIR"],
    MSTAR_FACTORY_ID: process.env["MSTAR_FACTORY_ID"],
    MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY: process.env["MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY"],
  };
  process.env["MSTAR_FACTORY_READY_DIR"] = readyDir;
  process.env["MSTAR_FACTORY_ID"] = "factory-1";
  process.env["MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY"] = fakeClientEntry();
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.restoreAllMocks();
});

/** A module that exports the same `McpClientHost` shape the pinned package does. */
function fakeClientEntry(): string {
  const file = join(mkdtempSync(join(tmpdir(), "mstar-fake-client-")), "index.mjs");
  dirs.push(join(file, ".."));
  writeFileSync(
    file,
    `export class McpClientHost {
  validate(input, path) { return { ...input, __path: path }; }
  mount(config) { return globalThis.__fakeMount(config); }
}
`,
  );
  return file;
}

interface Activation {
  readonly status?: Status;
  readonly registered?: boolean;
  readonly definition?: boolean;
  readonly serverProof?: boolean;
}

interface FakeHost {
  readonly ctx: FactoryCarrierPluginContext;
  /** Invoke the registered pre-step listener the way dsh's waterfall does. */
  preStep(): Promise<Decision>;
  /** Resolve the mount's `ready` with the given status; registration is decided by `registered`. */
  activate(options?: Activation): Promise<void>;
  /** Publish a status transition through every observer. */
  publish(status: Status): void;
  /** Run the effect disposer the plugin registered. */
  dispose(): Promise<void>;
  /** Reject the pending activation, as a failed mount/ready would. */
  rejectActivation(error: Error): Promise<void>;
  readonly exits: number[];
  readonly mounted: unknown[];
  readonly disposed: number;
  /** Resolves once the plugin's effect has imported the client and called `mount`. */
  readonly mountedAt: Promise<void>;
  /** Register `appExit` after the plugin was evaluated, as a later host service would. */
  registerExit(): void;
}

/** Build the fake host, install its `mount`, then apply the plugin. */
function startPlugin(options: {
  readonly config?: Record<string, unknown>;
  readonly appExit?: boolean;
  readonly lateAppExit?: boolean;
} = {}): FakeHost {
  const exits: number[] = [];
  const mounted: unknown[] = [];
  let openMountGate: () => void = () => undefined;
  const mountGate = new Promise<void>((resolve) => {
    openMountGate = resolve;
  });
  let resolveReady!: (status: FakeStatusHandle) => void;
  let rejectReady!: (error: Error) => void;
  const observers: ((status: Status) => void | Promise<void>)[] = [];
  let current: Status = { state: "connected", toolCount: 1 };
  let registered = true;
  let disposed = 0;
  let exitRegistered = options.lateAppExit !== true;

  const statusHandle = {
    current: () => current,
    onChange: (callback: (status: Status) => void | Promise<void>) => {
      observers.push(callback);
      return () => {
        const index = observers.indexOf(callback);
        if (index >= 0) observers.splice(index, 1);
      };
    },
    // The host acknowledges exactly the definition the tool registry exports, never another object.
    registers: (definition: unknown) => registered && definition === EXPORTED_DEFINITION,
  };

  (globalThis as Record<string, unknown>)["__fakeMount"] = () => {
    const instance = {
      ready: new Promise<FakeStatusHandle>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      }),
      dispose: async () => {
        disposed += 1;
        return { closeConfirmed: true };
      },
    };
    mounted.push(instance);
    openMountGate();
    return instance;
  };

  const listeners: ((payload: { signal: AbortSignal }, next: () => Promise<Decision>) => Promise<Decision>)[] = [];
  let effectCleanup: (() => void) | undefined;
  const ctx: FactoryCarrierPluginContext = {
    tools: { get: (name: string) => (name === TOOL && registered ? EXPORTED_DEFINITION : undefined) },
    get: (name) =>
      name === "appExit" && options.appExit !== false && exitRegistered
        ? (code: number) => exits.push(code)
        : undefined,
    on: (name, listener) => {
      if (name === "agent/pre-step") listeners.push(listener);
      return () => undefined;
    },
    effect: (effect) => {
      effectCleanup = effect() as (() => void) | undefined;
      return { dispose: () => undefined };
    },
  };

  apply(ctx, { serverName: MCP_SERVER_NAME, command: "/node", args: [], ...options.config });

  return {
    ctx,
    preStep: () => listeners[0]?.({ signal: new AbortController().signal }, async () => ({ kind: "enter", messages: [] })) ??
      Promise.resolve({ kind: "reject" }),
    activate: async (activation: Activation = {}) => {
      // The plugin mounts from inside its effect, after the dynamic import resolves.
      await mountGate;
      // Activation proves the client generation; the server's health proof must already exist.
      if (activation.serverProof !== false) writeServerProof();
      current = activation.status ?? { state: "connected", toolCount: 1 };
      registered = activation.registered ?? true;
      if (activation.definition === false) {
        ctx.tools.get = () => undefined;
      }
      resolveReady(statusHandle as unknown as FakeStatusHandle);
      // A macrotask boundary: the plugin's continuation after `await instance.ready` runs here.
      await new Promise((resolve) => setImmediate(resolve));
    },
    publish: (status) => {
      current = status;
      for (const observer of observers) void observer(status);
    },
    dispose: async () => {
      effectCleanup?.();
      await new Promise((resolve) => setImmediate(resolve));
    },
    rejectActivation: async (error: Error) => {
      await mountGate;
      rejectReady(error);
      await new Promise((resolve) => setImmediate(resolve));
    },
    exits,
    mounted,
    mountedAt: mountGate,
    registerExit: () => {
      exitRegistered = true;
    },
    get disposed() {
      return disposed;
    },
  };
}

type FakeStatusHandle = unknown;

function receiptPath(name: string): string {
  return join(readyDir, name);
}

/** A valid server health proof: the other half of admission the plugin must see before acknowledging. */
function writeServerProof(): void {
  writeFileSync(
    receiptPath("mcp-ready.json"),
    JSON.stringify({
      factoryId: "factory-1",
      attemptId: "episode-1:1",
      serverName: MCP_SERVER_NAME,
      protocolVersion: MCP_PROTOCOL_VERSION,
      tools: [MCP_TOOL_NAME],
      readyAt: new Date().toISOString(),
    }),
  );
}

/** Bounded poll for an asynchronous plugin step; the assertion still decides the outcome. */
async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("factory carrier plugin acknowledgement", () => {
  it("writes no client acknowledgement while activation is pending", async () => {
    // A valid server health receipt does not stand in for the client's proof.
    writeFileSync(
      receiptPath("mcp-ready.json"),
      JSON.stringify({
        factoryId: "factory-1",
        attemptId: "episode-1:1",
        serverName: MCP_SERVER_NAME,
        protocolVersion: MCP_PROTOCOL_VERSION,
        tools: [MCP_TOOL_NAME],
        readyAt: new Date().toISOString(),
      }),
    );
    const host = startPlugin();

    await host.mountedAt;
    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(host.mounted).toHaveLength(1);
  });

  it("acknowledges only after activation proves the exact registered generation", async () => {
    const host = startPlugin();
    await host.activate();

    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(true);
    const receipt = JSON.parse(readFileSync(receiptPath("dsh-ready.json"), "utf8")) as Record<string, unknown>;
    expect(receipt).toMatchObject({
      factoryId: "factory-1",
      attemptId: "episode-1:1",
      serverName: MCP_SERVER_NAME,
      protocolVersion: MCP_PROTOCOL_VERSION,
      tools: [MCP_TOOL_NAME],
    });
  });

  it.each([
    ["toolCount 2", { status: { state: "connected", toolCount: 2 } }],
    ["not connected", { status: { state: "connecting" } }],
    ["registration missing", { registered: false }],
    ["definition missing", { definition: false }],
  ] as const)("refuses %s and writes a startup-failed receipt", async (_label, activation) => {
    const host = startPlugin();
    await host.activate(activation);

    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    const closed = JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8")) as Record<string, unknown>;
    expect(closed["reason"]).toBe("startup-failed");
    expect(host.exits).toEqual([1]);
  });

  it("writes a startup-failed receipt and requests exit when the client entry is unreadable", async () => {
    process.env["MSTAR_FACTORY_DSH_MCP_CLIENT_ENTRY"] = join(readyDir, "missing-entry.mjs");
    const host = startPlugin();
    // The import fails before any mount, so the plugin's own failure path is what settles.
    await until(() => existsSync(receiptPath("dsh-closed.json")));

    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "startup-failed",
    });
    expect(host.exits).toEqual([1]);
  });
});

describe("factory carrier plugin server proof", () => {
  it("refuses to acknowledge without the server health receipt", async () => {
    const host = startPlugin();
    await host.activate({ serverProof: false });

    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "startup-failed",
    });
    expect(host.exits).toEqual([1]);
    expect(await host.preStep()).toEqual({ kind: "reject" });
  });

  it("refuses to acknowledge a mismatched server health receipt", async () => {
    // A server proof for another attempt is written first; activation then proves the client.
    writeFileSync(
      receiptPath("mcp-ready.json"),
      JSON.stringify({
        factoryId: "factory-1",
        attemptId: "episode-1:2",
        serverName: MCP_SERVER_NAME,
        protocolVersion: MCP_PROTOCOL_VERSION,
        tools: [MCP_TOOL_NAME],
        readyAt: new Date().toISOString(),
      }),
    );
    const host = startPlugin();
    await host.activate({ serverProof: false });

    // The plugin saw a server proof, but not this attempt's: no acknowledgement, closed, exit.
    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "startup-failed",
    });
    expect(host.exits).toEqual([1]);
    expect(await host.preStep()).toEqual({ kind: "reject" });
  });
});

describe("factory carrier plugin live startup failure", () => {
  it.each([
    ["a registration mismatch", { registered: false }],
    ["a missing server proof", { serverProof: false }],
    ["a refused client receipt", null],
  ] as const)("disposes the mount without an appExit after %s", async (_label, activation) => {
    // A foreign receipt is what makes the client write refuse instead of land.
    if (activation === null) {
      writeFileSync(receiptPath("dsh-ready.json"), JSON.stringify({ factoryId: "other" }));
    }
    const host = startPlugin({ appExit: false });
    await host.activate(activation ?? {});

    expect(host.disposed).toBe(1);
    expect(host.exits).toEqual([]);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "startup-failed",
    });
  });
});

describe("factory carrier plugin closed-write failure", () => {
  it("still requests exit and disposes when the closed write throws at staging", async () => {
    const host = startPlugin();
    await host.activate();
    // The codec stages at `<target>.<pid>.tmp`; a directory there makes that write throw (EISDIR),
    // so the failure is a real exception, not the "refused" branch.
    mkdirSync(`${receiptPath("dsh-closed.json")}.${process.pid}.tmp`);
    host.publish({ state: "failed", reason: "reconnect-disabled" });
    await host.dispose();

    // The exit is not suppressed by the thrown evidence write, and cleanup still ran.
    expect(host.exits).toEqual([1]);
    expect(host.disposed).toBe(1);
    expect(existsSync(receiptPath("dsh-closed.json"))).toBe(false);
  });
});

describe("factory carrier plugin disposal during activation", () => {
  it("disposes the instance and writes no closed receipt when discarded before readiness", async () => {
    const host = startPlugin();
    // Dispose before `activate`: the mount exists but the generation never became ready.
    await host.mountedAt;
    await host.dispose();

    expect(host.disposed).toBe(1);
    expect(host.exits).toEqual([]);
    // No readiness was ever published, so there is nothing to invalidate and no receipt to write.
    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(existsSync(receiptPath("dsh-closed.json"))).toBe(false);
    // A discarded generation can never admit a step.
    expect(await host.preStep()).toEqual({ kind: "reject" });
  });

  it("disposes an instance mounted after the fiber was discarded during the import", async () => {
    const host = startPlugin();
    // Discard before the client import resolves: the cleanup ran with no instance to dispose.
    await host.dispose();
    // The resumed body still mounts; that instance belongs to a dead fiber and must be disposed.
    expect(await host.mountedAt.then(() => true)).toBe(true);
    await until(() => host.mounted.length === 1);
    await until(() => host.disposed === 1);

    expect(host.disposed).toBe(1);
    expect(host.exits).toEqual([]);
    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(existsSync(receiptPath("dsh-closed.json"))).toBe(false);
    expect(await host.preStep()).toEqual({ kind: "reject" });
  });

  it("does not acknowledge a generation that resolves after disposal", async () => {
    const host = startPlugin();
    await host.mountedAt;
    await host.dispose();
    // The activation settles after disposal: it must not publish readiness for a dead fiber.
    await host.activate();

    expect(host.disposed).toBe(1);
    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(await host.preStep()).toEqual({ kind: "reject" });
  });
});

describe("factory carrier plugin late rejection", () => {
  it("writes no receipt and requests no exit when activation rejects after disposal", async () => {
    const host = startPlugin();
    await host.mountedAt;
    await host.dispose();
    // The fiber is gone; the activation rejection arrives with nowhere to publish.
    await host.rejectActivation(new Error("activation failed after disposal"));

    expect(host.disposed).toBe(1);
    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(existsSync(receiptPath("dsh-closed.json"))).toBe(false);
    expect(host.exits).toEqual([]);
    expect(await host.preStep()).toEqual({ kind: "reject" });
  });

  it("still fails closed when activation rejects while the fiber is live", async () => {
    const host = startPlugin();
    await host.mountedAt;
    await host.rejectActivation(new Error("activation failed while live"));

    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "startup-failed",
    });
    expect(host.exits).toEqual([1]);
  });
});

describe("factory carrier plugin waterfall boundary", () => {
  it("records reject after forced loss, and enter while ready (the control)", async () => {
    const host = startPlugin();
    await host.activate();
    // The recorded value is what an outer waterfall listener receives from `next()`, which is the
    // factory listener's own decision. A delegating or missing listener records `enter` instead.
    expect(await host.preStep()).toEqual({ kind: "enter", messages: [] });
    host.publish({ state: "failed", reason: "reconnect-disabled" });
    expect(await host.preStep()).toEqual({ kind: "reject" });
  });
});

describe("factory carrier plugin pre-step gate", () => {
  it("rejects every step until readiness, then delegates", async () => {
    const host = startPlugin();

    expect(await host.preStep()).toEqual({ kind: "reject" });
    await host.activate();
    expect(await host.preStep()).toEqual({ kind: "enter", messages: [] });
  });

  it("rejects a step that races the loss, requests one bounded exit, and never reopens", async () => {
    const host = startPlugin();
    await host.activate();
    expect(await host.preStep()).toEqual({ kind: "enter", messages: [] });

    host.publish({ state: "failed", reason: "reconnect-disabled" });

    expect(await host.preStep()).toEqual({ kind: "reject" });
    expect(host.exits).toEqual([1]);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "connection-lost",
    });

    // A later normal disposal cannot erase the loss, and requests no second exit.
    await host.dispose();
    expect(host.exits).toEqual([1]);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "connection-lost",
    });
  });

  it("records a normal disposal without any exit request", async () => {
    const host = startPlugin();
    await host.activate();

    await host.dispose();

    expect(host.exits).toEqual([]);
    expect(host.disposed).toBe(1);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "disposed",
    });
  });

  it("makes an attempt ready exactly once: a replacement in the same attempt cannot republish", async () => {
    const first = startPlugin();
    await first.activate();
    await first.dispose();
    const closed = readFileSync(receiptPath("dsh-closed.json"), "utf8");
    expect(JSON.parse(closed)).toMatchObject({ reason: "disposed" });
    // Withdraw the earlier acknowledgement so only a fresh publish could make the attempt ready.
    rmSync(receiptPath("dsh-ready.json"));

    // A replacement plugin sees the closed receipt, refuses its own acknowledgement, and fails closed.
    const second = startPlugin();
    await second.activate();

    expect(existsSync(receiptPath("dsh-ready.json"))).toBe(false);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({ reason: "disposed" });
    expect(second.exits).toEqual([1]);
  });

  it("requests exit only for an unexpected connection loss, never for a connecting transition", async () => {
    const host = startPlugin();
    await host.activate();

    host.publish({ state: "reconnecting", attempt: 1, maxAttempts: 3, nextRetryAtMs: Date.now(), lastError: "x" });
    expect(host.exits).toEqual([]);
    expect(await host.preStep()).toEqual({ kind: "enter", messages: [] });

    host.publish({ state: "failed", reason: "reconnect-disabled" });
    expect(host.exits).toEqual([1]);
  });

  it("records a spontaneous closed status as a loss, not as disposal", async () => {
    const host = startPlugin();
    await host.activate();

    // The listener is unsubscribed before this generation's own disposal, so a closed status
    // observed here is the server going away: the terminal evidence and the exit must say so.
    host.publish({ state: "closed" });

    expect(host.exits).toEqual([1]);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "connection-lost",
    });
    expect(await host.preStep()).toEqual({ kind: "reject" });
  });

  it("requests exit from an appExit service registered after this entry was evaluated", async () => {
    const host = startPlugin({ lateAppExit: true });
    await host.activate();

    host.registerExit();
    host.publish({ state: "failed", reason: "reconnect-disabled" });

    expect(host.exits).toEqual([1]);
    expect(JSON.parse(readFileSync(receiptPath("dsh-closed.json"), "utf8"))).toMatchObject({
      reason: "connection-lost",
    });
  });
});
