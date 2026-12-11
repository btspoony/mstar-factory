import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  acknowledgeAlarm,
  ALARM_MESSAGES,
  CALLER_REASON_CODES,
  escalateToHuman,
  listAlarms,
  openFactoryNotepad,
  resolveFactoryRuntimeContext,
  type FactoryId,
} from "@mstar-factory/node";
import {
  acceptReadyReceipt,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  serverLandingPath,
  serverReadyReceiptPath,
} from "./receipt-codec.js";
import { createAttemptReadyDir } from "./readiness.js";
import { readServerReadyReceipt, writeServerReadyReceipt } from "./receipts.js";
import { activateFactoryMcpServer } from "./server.js";

const SERVER_ENTRY = fileURLToPath(new URL("./server.ts", import.meta.url));
// Real-timeout integration test: a child process cannot be driven by fake timers. Both bounds only
// break a hang (a request answer or an EOF exit) and never stand in for an awaited signal.
const REQUEST_TIMEOUT_MS = 10_000;
const EXIT_TIMEOUT_MS = 5_000;

interface Envelope {
  readonly operation: string;
  readonly status: string;
  readonly code: string | null;
  readonly factoryId: string;
  readonly requestId: string;
  readonly intentId: string | null;
  readonly alarm: {
    readonly alarmId: string;
    readonly code: string;
    readonly reasonCode: string;
    readonly message: string;
    readonly state: string;
    readonly acknowledgedAt?: string | null;
    readonly acknowledgedBy?: string | null;
  } | null;
  readonly message: string;
}

interface ToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

interface ToolReply {
  readonly content: readonly { readonly type: string; readonly text: string }[];
  readonly isError?: boolean;
}

interface Frame {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly message?: string };
}

interface Pending {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

function newFactory(): { readonly factoryId: FactoryId; readonly factoryDir: string } {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "mstar-factory-mcp-")));
  dirs.push(stateDir);
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });
  if (!resolved.ok) throw new Error(resolved.error.message);
  return resolved.value;
}

function counts(factoryDir: string): { readonly alarms: number; readonly intents: number } {
  const db = new DatabaseSync(join(factoryDir, "notepad.sqlite"), { readOnly: true });
  try {
    const alarms = db.prepare("SELECT COUNT(*) AS n FROM factory_alarm_log").get();
    const intents = db.prepare("SELECT COUNT(*) AS n FROM factory_intent_log").get();
    return { alarms: Number(alarms?.["n"] ?? 0), intents: Number(intents?.["n"] ?? 0) };
  } finally {
    db.close();
  }
}

/** A minimal line-delimited JSON-RPC client over the real stdio transport. */
function startServer(
  readyDir: string,
  factory: { factoryId: string; factoryDir: string },
  overrides: NodeJS.ProcessEnv = {},
) {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: factory.factoryDir,
    env: {
      MSTAR_FACTORY_ID: factory.factoryId,
      MSTAR_FACTORY_DIR: factory.factoryDir,
      MSTAR_FACTORY_READY_DIR: readyDir,
      ...overrides,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  servers.push(child);

  const pending = new Map<number, Pending>();
  let buffer = "";
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim().length === 0) continue;
      const frame = JSON.parse(line) as Frame;
      if (typeof frame.id !== "number") continue;
      const entry = pending.get(frame.id);
      if (entry === undefined) continue;
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.error !== undefined) entry.reject(new Error(frame.error.message ?? "json-rpc error"));
      else entry.resolve(frame.result);
    }
  });

  // ES2023 target: `Promise.withResolvers` is not in this repo's lib, so the executor stays.
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
  });
  let nextId = 0;

  function send(message: unknown): void {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function request(method: string, params?: unknown): Promise<unknown> {
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async function initialize(): Promise<{ protocolVersion?: string; serverInfo?: { name?: string } }> {
    const result = await request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "factory-mcp-test", version: "0.0.0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    return result as { protocolVersion?: string; serverInfo?: { name?: string } };
  }

  async function listTools(): Promise<readonly ToolDescriptor[]> {
    const result = (await request("tools/list")) as { tools?: readonly ToolDescriptor[] };
    return result.tools ?? [];
  }

  async function rawCall(name: string, args: unknown): Promise<ToolReply> {
    return (await request("tools/call", { name, arguments: args })) as ToolReply;
  }

  async function call(args: unknown): Promise<Envelope> {
    const reply = await rawCall(MCP_TOOL_NAME, args);
    const block = reply.content[0];
    if (block === undefined) throw new Error("tool result carried no content");
    return JSON.parse(block.text) as Envelope;
  }

  async function close(): Promise<number | null> {
    child.stdin.end();
    const timedOut = new Promise<"timeout">((resolve) => {
      setTimeout(() => resolve("timeout"), EXIT_TIMEOUT_MS).unref();
    });
    const result = await Promise.race([exited, timedOut]);
    if (result === "timeout") {
      child.kill("SIGKILL");
      return exited;
    }
    return result;
  }

  async function kill(): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      await exited;
      return;
    }
    child.kill("SIGKILL");
    await exited;
  }

  return { initialize, listTools, rawCall, call, close, kill, exited, stderr: () => stderr };
}

interface FrameQueue {
  readonly seen: Frame[];
  next(): Promise<Frame>;
}

/** Parses server output frames; a frame nobody is waiting for stays in `seen`. */
function frameQueue(output: PassThrough): FrameQueue {
  let buffer = "";
  const queued: Frame[] = [];
  const waiters: ((frame: Frame) => void)[] = [];
  output.setEncoding("utf8").on("data", (chunk: string) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim().length === 0) continue;
      const frame = JSON.parse(line) as Frame;
      const waiter = waiters.shift();
      if (waiter === undefined) queued.push(frame);
      else waiter(frame);
    }
  });
  return {
    seen: queued,
    next: () => {
      const frame = queued.shift();
      if (frame !== undefined) return Promise.resolve(frame);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

const dirs: string[] = [];
const servers: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of servers.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("factory MCP stdio server", () => {
  it("exposes exactly one closed tool and writes the receipt only after tools/list", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "episode-1:1");
    const server = startServer(readyDir, factory);

    expect(existsSync(serverReadyReceiptPath(readyDir))).toBe(false);
    const initialized = await server.initialize();
    expect(initialized.protocolVersion).toBe("2025-11-25");
    expect(initialized.serverInfo?.name).toBe(MCP_SERVER_NAME);
    expect(existsSync(serverReadyReceiptPath(readyDir))).toBe(false);

    const tools = await server.listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0]?.name).toBe("escalate_to_human");
    expect(tools[0]?.inputSchema).toEqual({
      type: "object",
      properties: {
        requestId: { type: "string", minLength: 1, maxLength: 128 },
        reasonCode: { type: "string", enum: [...CALLER_REASON_CODES] },
      },
      required: ["requestId", "reasonCode"],
      additionalProperties: false,
    });

    const receipt = JSON.parse(readFileSync(serverReadyReceiptPath(readyDir), "utf8")) as unknown;
    expect(acceptReadyReceipt(receipt, {
      factoryId: factory.factoryId,
      attemptId: "episode-1:1",
      serverName: "factory",
      protocolVersion: "2025-11-25",
      tools: ["escalate_to_human"],
    })).toEqual({ ok: true });
    expect(readdirSync(readyDir).sort()).toEqual([
      "attempt.json",
      "mcp-landed.json",
      "mcp-ready.json",
    ]);

    expect(await server.close()).toBe(0);
  });

  it("keeps requestId as the idempotency key and returns the core envelope unchanged", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "episode-1:1");
    const server = startServer(readyDir, factory);
    await server.initialize();

    const first = await server.call({ requestId: "req-1", reasonCode: "BLOCKED" });
    expect(Object.keys(first)).toEqual([
      "operation",
      "status",
      "code",
      "factoryId",
      "requestId",
      "intentId",
      "alarm",
      "message",
    ]);
    expect(first.status).toBe("escalated");
    expect(first.factoryId).toBe(factory.factoryId);
    expect(first.alarm).toMatchObject({
      factoryId: factory.factoryId,
      code: "HUMAN_ACTION_REQUIRED",
      reasonCode: "BLOCKED",
      message: ALARM_MESSAGES.BLOCKED,
      state: "open",
    });
    expect(first.message).toBe(
      `Human action requested. Alarm ${first.alarm?.alarmId ?? ""} is open; acknowledgement is not resolution.`,
    );

    const duplicate = await server.call({ requestId: "req-1", reasonCode: "BLOCKED" });
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.intentId).toBe(first.intentId);
    expect(duplicate.alarm?.alarmId).toBe(first.alarm?.alarmId);

    const conflict = await server.call({ requestId: "req-1", reasonCode: "OTHER" });
    expect(conflict.status).toBe("refused");
    expect(conflict.code).toBe("INTENT_IDEMPOTENCY_CONFLICT");
    expect(conflict.message).toBe(
      "Request req-1 was already used for a different escalation. No new alarm was recorded.",
    );

    // A new requestId on a new JSON-RPC id is a new effect; the transport id is never the key.
    const second = await server.call({ requestId: "req-2", reasonCode: "ACTION_REQUIRED" });
    expect(second.status).toBe("escalated");
    expect(second.requestId).toBe("req-2");
    expect(counts(factory.factoryDir)).toEqual({ alarms: 2, intents: 2 });

    expect(await server.close()).toBe(0);
  });

  it("keeps the operator identity off the model-visible redelivery after acknowledgement", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "episode-1:1");
    const server = startServer(readyDir, factory);
    await server.initialize();

    const first = await server.call({ requestId: "req-ack", reasonCode: "BLOCKED" });
    expect(first.status).toBe("escalated");
    const alarmId = first.alarm?.alarmId;
    if (alarmId === undefined) throw new Error("the escalation recorded no alarm id");

    // The authenticated operator acknowledges through the same core the Hub route uses; that read
    // keeps the audit actor.
    const owner = openFactoryNotepad(factory);
    try {
      const acknowledged = acknowledgeAlarm(owner.db, {
        factoryId: factory.factoryId,
        alarmId,
        operatorId: "operator-a",
      });
      expect(acknowledged.ok).toBe(true);
      if (!acknowledged.ok) return;
      expect(acknowledged.value.state).toBe("acknowledged");
      expect(acknowledged.value.acknowledgedBy).toBe("operator-a");
      expect(listAlarms(owner.db, factory.factoryId).alarms[0]?.acknowledgedBy).toBe("operator-a");
    } finally {
      owner.close();
    }

    const duplicate = await server.call({ requestId: "req-ack", reasonCode: "BLOCKED" });
    expect(duplicate.status).toBe("duplicate");
    expect(duplicate.alarm).toMatchObject({ alarmId, state: "acknowledged", acknowledgedBy: null });
    expect(duplicate.alarm?.acknowledgedAt).not.toBeNull();
    expect(counts(factory.factoryDir)).toEqual({ alarms: 1, intents: 1 });

    expect(await server.close()).toBe(0);
  });

  it("refuses closed input and unknown tools before any core side effect", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "episode-1:1");
    const server = startServer(readyDir, factory);
    await server.initialize();
    const baseline = await server.call({ requestId: "req-1", reasonCode: "BLOCKED" });
    expect(baseline.status).toBe("escalated");
    const before = counts(factory.factoryDir);

    const invalid: readonly [string, unknown][] = [
      ["summary", { requestId: "bad", reasonCode: "BLOCKED", summary: "legacy summary" }],
      ["caller message", { requestId: "bad", reasonCode: "BLOCKED", message: "caller message" }],
      ["detail", { requestId: "bad", reasonCode: "BLOCKED", detail: "caller detail" }],
      ["unknown field", { requestId: "bad", reasonCode: "BLOCKED", extra: 1 }],
      ["factoryId override", { requestId: "bad", reasonCode: "BLOCKED", factoryId: "factory-2" }],
      ["factoryDir override", { requestId: "bad", reasonCode: "BLOCKED", factoryDir: "/tmp/other" }],
      ["readyDir override", { requestId: "bad", reasonCode: "BLOCKED", readyDir: "/tmp/other" }],
      ["system carrier code", { requestId: "bad", reasonCode: "CARRIER_UNAVAILABLE" }],
      ["system reconciliation code", { requestId: "bad", reasonCode: "RECONCILIATION_REQUIRED" }],
      ["case variant", { requestId: "bad", reasonCode: "blocked" }],
      ["alias", { requestId: "bad", reasonCode: "ACTION" }],
      ["missing reasonCode", { requestId: "bad" }],
      ["empty requestId", { requestId: "", reasonCode: "BLOCKED" }],
      ["padded requestId", { requestId: " bad ", reasonCode: "BLOCKED" }],
      ["control character", { requestId: "bad\u0000id", reasonCode: "BLOCKED" }],
      ["oversized requestId", { requestId: "x".repeat(129), reasonCode: "BLOCKED" }],
      ["numeric requestId", { requestId: 7, reasonCode: "BLOCKED" }],
      ["empty arguments", {}],
    ];

    for (const [name, args] of invalid) {
      const reply = await server.rawCall(MCP_TOOL_NAME, args);
      expect(reply.isError, name).toBeUndefined();
      const block = reply.content[0];
      if (block === undefined) throw new Error(`${name}: no content`);
      const receipt = JSON.parse(block.text) as Envelope;
      expect(receipt.status, name).toBe("refused");
      expect(receipt.code, name).toBeNull();
      expect(receipt.intentId, name).toBeNull();
      expect(receipt.alarm, name).toBeNull();
    }
    expect(counts(factory.factoryDir)).toEqual(before);

    // The SDK validates the call params, so a non-object `arguments` never reaches the handler.
    const refusedArguments = server.rawCall(MCP_TOOL_NAME, []).then(
      () => "answered",
      () => "rejected",
    );
    expect(await refusedArguments).toBe("rejected");
    expect(counts(factory.factoryDir)).toEqual(before);

    const unknown = await server.rawCall("shell", { requestId: "req-1", reasonCode: "BLOCKED" });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]?.text).toBe("Unknown tool.");
    expect(counts(factory.factoryDir)).toEqual(before);

    expect(await server.close()).toBe(0);
  });

  it("settles a two-process same-key race as one escalated and one duplicate", async () => {
    const factory = newFactory();
    // Start sequentially: first-open WAL/schema contention is a startup concern, not the claim race
    // this test measures; both processes are alive and their calls run concurrently below.
    const first = startServer(createAttemptReadyDir(factory.factoryDir, "race:1"), factory);
    await first.initialize();
    const second = startServer(createAttemptReadyDir(factory.factoryDir, "race:2"), factory);
    await second.initialize();

    const [left, right] = await Promise.all([
      first.call({ requestId: "race-1", reasonCode: "REVIEW_REQUIRED" }),
      second.call({ requestId: "race-1", reasonCode: "REVIEW_REQUIRED" }),
    ]);
    expect([left.status, right.status].sort(), JSON.stringify([left, right])).toEqual([
      "duplicate",
      "escalated",
    ]);
    const winner = left.status === "escalated" ? left : right;
    const loser = left.status === "escalated" ? right : left;
    expect(winner.alarm?.reasonCode).toBe("REVIEW_REQUIRED");
    expect(loser.intentId).toBe(winner.intentId);
    expect(loser.alarm?.alarmId).toBe(winner.alarm?.alarmId);
    expect(counts(factory.factoryDir)).toEqual({ alarms: 1, intents: 1 });

    expect(await first.close()).toBe(0);
    expect(await second.close()).toBe(0);
  });

  it("logs the published receipt when only its landing proof could not be written", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "unproven:1");
    // A directory at the proof's path makes the link fail after the receipt is already published.
    mkdirSync(serverLandingPath(readyDir));
    const server = startServer(readyDir, factory);
    await server.initialize();

    expect(await server.listTools()).toHaveLength(1);
    expect(readServerReadyReceipt(readyDir)).not.toBeNull();
    expect(server.stderr()).toContain("the readiness receipt was written");
    expect(server.stderr()).not.toContain("the readiness receipt was not written");
    expect(await server.close()).toBe(0);
  });

  it("answers tools/list when an existing different receipt refuses the publish", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "receipt-refused:1");
    // A directory where the receipt belongs is an unreadable existing receipt: the publish refuses
    // rather than replacing it, uid-independently, and the request still answers.
    mkdirSync(serverReadyReceiptPath(readyDir));
    const server = startServer(readyDir, factory);
    try {
      await server.initialize();
      expect(await server.listTools()).toHaveLength(1);
      expect(server.stderr()).toContain("the readiness receipt was not written");
    } finally {
      await server.close();
    }
  });

  it("refuses to publish when the staging file cannot be written", () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "staging-eisdir:1");
    // A directory at the in-process staging path makes the staging write throw, the same branch a
    // real ENOSPC/EACCES fault takes; the publish reports `refused` and leaves no receipt behind.
    mkdirSync(`${serverReadyReceiptPath(readyDir)}.${process.pid}.tmp`);

    expect(
      writeServerReadyReceipt({
        readyDir,
        factoryId: factory.factoryId,
        protocolVersion: MCP_PROTOCOL_VERSION,
        tools: [MCP_TOOL_NAME],
      }),
    ).toBe("refused");
    expect(readServerReadyReceipt(readyDir)).toBeNull();
  });

  it("never overwrites another attempt's receipt and exits on stdio EOF", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "conflict:1");
    const firstServer = startServer(readyDir, factory);
    await firstServer.initialize();
    await firstServer.listTools();
    const stored = readFileSync(serverReadyReceiptPath(readyDir), "utf8");
    expect(await firstServer.close()).toBe(0);

    writeFileSync(join(readyDir, "attempt.json"), JSON.stringify({ attemptId: "conflict:2" }));
    const secondServer = startServer(readyDir, factory);
    await secondServer.initialize();
    expect(await secondServer.listTools()).toHaveLength(1);
    expect(readFileSync(serverReadyReceiptPath(readyDir), "utf8")).toBe(stored);
    expect(secondServer.stderr()).toContain("readiness receipt was not written");
    expect(await secondServer.close()).toBe(0);
  });

  it("serves the tool but writes no receipt when the attempt id is absent", async () => {
    const factory = newFactory();
    const readyDir = join(factory.factoryDir, "runtime", "unrecorded");
    mkdirSync(readyDir, { recursive: true, mode: 0o700 });
    const server = startServer(readyDir, factory);
    await server.initialize();

    expect(await server.listTools()).toHaveLength(1);
    expect(existsSync(serverReadyReceiptPath(readyDir))).toBe(false);
    expect(await server.close()).toBe(0);
  });

  it("registers the tool and returns a safe pre-open refusal when the context is invalid", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "pre-open:1");
    const server = startServer(readyDir, factory, { MSTAR_FACTORY_ID: "../factory-1" });

    await server.initialize();
    expect(await server.listTools()).toHaveLength(1);
    expect(existsSync(serverReadyReceiptPath(readyDir))).toBe(false);

    const invalid: readonly [string, unknown][] = [
      ["summary", { requestId: "bad", reasonCode: "BLOCKED", summary: "legacy summary" }],
      ["caller message", { requestId: "bad", reasonCode: "BLOCKED", message: "caller message" }],
      ["detail", { requestId: "bad", reasonCode: "BLOCKED", detail: "caller detail" }],
      ["factoryId override", { requestId: "bad", reasonCode: "BLOCKED", factoryId: "factory-2" }],
      ["factoryDir override", { requestId: "bad", reasonCode: "BLOCKED", factoryDir: "/tmp/other" }],
      ["readyDir override", { requestId: "bad", reasonCode: "BLOCKED", readyDir: "/tmp/other" }],
      ["system carrier code", { requestId: "bad", reasonCode: "CARRIER_UNAVAILABLE" }],
      ["system reconciliation code", { requestId: "bad", reasonCode: "RECONCILIATION_REQUIRED" }],
      ["alias", { requestId: "bad", reasonCode: "ACTION" }],
      ["case variant", { requestId: "bad", reasonCode: "blocked" }],
      ["missing reasonCode", { requestId: "bad" }],
      ["empty arguments", {}],
      ["empty requestId", { requestId: "", reasonCode: "BLOCKED" }],
      ["control character", { requestId: "bad\u0000id", reasonCode: "BLOCKED" }],
      ["numeric requestId", { requestId: 7, reasonCode: "BLOCKED" }],
    ];
    for (const [name, args] of invalid) {
      const refused = await server.call(args);
      expect(refused.status, name).toBe("refused");
      expect(refused.code, name).toBeNull();
      expect(refused.factoryId, name).toBe("");
      expect(refused.intentId, name).toBeNull();
      expect(refused.alarm, name).toBeNull();
      expect(refused.message, name).toBe("The escalation was refused. No new alarm was recorded.");
    }
    expect((await server.call({ requestId: "bad", reasonCode: "BLOCKED", summary: "x" })).requestId).toBe("bad");
    expect((await server.call({ requestId: "", reasonCode: "BLOCKED" })).requestId).toBe("");
    expect(existsSync(serverReadyReceiptPath(readyDir))).toBe(false);
    expect(existsSync(join(factory.factoryDir, "notepad.sqlite"))).toBe(false);
    expect(readdirSync(factory.factoryDir)).toEqual(["runtime"]);

    const receipt = await server.call({ requestId: "pre-1", reasonCode: "BLOCKED" });
    expect(receipt).toMatchObject({
      operation: "escalate_to_human",
      status: "refused",
      code: "FACTORY_ROOT_UNSAFE",
      factoryId: "",
      requestId: "pre-1",
      intentId: null,
      alarm: null,
    });
    expect(receipt.message).toBe("The escalation was refused. No new alarm was recorded.");
    expect(existsSync(join(factory.factoryDir, "notepad.sqlite"))).toBe(false);
    expect(readdirSync(factory.factoryDir)).toEqual(["runtime"]);
    expect(await server.close()).toBe(0);
  });

  it("serves the tool and fails closed when the notepad cannot open", async () => {
    const factory = newFactory();
    mkdirSync(join(factory.factoryDir, "notepad.sqlite"));
    const readyDir = createAttemptReadyDir(factory.factoryDir, "pre-open:2");
    const server = startServer(readyDir, factory);

    await server.initialize();
    expect(await server.listTools()).toHaveLength(1);
    expect(existsSync(serverReadyReceiptPath(readyDir))).toBe(false);

    const invalid: readonly [string, unknown][] = [
      ["summary", { requestId: "bad", reasonCode: "BLOCKED", summary: "legacy summary" }],
      ["caller message", { requestId: "bad", reasonCode: "BLOCKED", message: "caller message" }],
      ["detail", { requestId: "bad", reasonCode: "BLOCKED", detail: "caller detail" }],
      ["factoryId override", { requestId: "bad", reasonCode: "BLOCKED", factoryId: "factory-2" }],
      ["factoryDir override", { requestId: "bad", reasonCode: "BLOCKED", factoryDir: "/tmp/other" }],
      ["readyDir override", { requestId: "bad", reasonCode: "BLOCKED", readyDir: "/tmp/other" }],
      ["system carrier code", { requestId: "bad", reasonCode: "CARRIER_UNAVAILABLE" }],
      ["system reconciliation code", { requestId: "bad", reasonCode: "RECONCILIATION_REQUIRED" }],
      ["alias", { requestId: "bad", reasonCode: "ACTION" }],
      ["case variant", { requestId: "bad", reasonCode: "blocked" }],
      ["missing reasonCode", { requestId: "bad" }],
      ["empty arguments", {}],
      ["empty requestId", { requestId: "", reasonCode: "BLOCKED" }],
      ["control character", { requestId: "bad\u0000id", reasonCode: "BLOCKED" }],
      ["numeric requestId", { requestId: 7, reasonCode: "BLOCKED" }],
    ];
    for (const [name, args] of invalid) {
      const refused = await server.call(args);
      expect(refused.status, name).toBe("refused");
      expect(refused.code, name).toBeNull();
      expect(refused.factoryId, name).toBe(factory.factoryId);
      expect(refused.intentId, name).toBeNull();
      expect(refused.alarm, name).toBeNull();
      expect(refused.message, name).toBe("The escalation was refused. No new alarm was recorded.");
    }
    expect(existsSync(serverReadyReceiptPath(readyDir))).toBe(false);
    expect(readdirSync(factory.factoryDir).sort()).toEqual(["notepad.sqlite", "runtime"]);

    const receipt = await server.call({ requestId: "pre-2", reasonCode: "ACTION_REQUIRED" });
    expect(receipt).toMatchObject({
      status: "failed",
      code: "FACTORY_NOTEPAD_OPEN_FAILED",
      factoryId: factory.factoryId,
      requestId: "pre-2",
      intentId: null,
      alarm: null,
    });
    expect(receipt.message).toBe(
      "The escalation could not be confirmed. Operator investigation is required.",
    );
    expect(readdirSync(factory.factoryDir).sort()).toEqual(["notepad.sqlite", "runtime"]);
    expect(statSync(join(factory.factoryDir, "notepad.sqlite")).isDirectory()).toBe(true);
    expect(await server.close()).toBe(0);
  });

  it("closes the owner and aborts an in-flight call on stdio EOF", async () => {
    const factory = newFactory();
    const readyDir = createAttemptReadyDir(factory.factoryDir, "in-flight:1");
    const input = new PassThrough();
    const output = new PassThrough();
    const queue = frameQueue(output);

    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let stopped = 0;

    const handle = await activateFactoryMcpServer({
      env: {
        MSTAR_FACTORY_ID: factory.factoryId,
        MSTAR_FACTORY_DIR: factory.factoryDir,
        MSTAR_FACTORY_READY_DIR: readyDir,
      },
      input,
      output,
      toolTimeoutMs: 0,
      onStopped: () => {
        stopped += 1;
      },
      escalate: async (owner, args) => {
        entered();
        await gate;
        return escalateToHuman(owner, args);
      },
    });

    let nextId = 0;
    const send = (method: string, params?: unknown): number => {
      const id = ++nextId;
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      return id;
    };
    send("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "factory-mcp-test", version: "0.0.0" },
    });
    expect((await queue.next()).id).toBe(1);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

    const callId = send("tools/call", {
      name: MCP_TOOL_NAME,
      arguments: { requestId: "in-flight-1", reasonCode: "BLOCKED" },
    });
    await started;
    expect(handle.owner?.closed).toBe(false);

    input.end();
    await handle.closed;
    expect(handle.owner?.closed).toBe(true);
    expect(stopped).toBe(1);
    expect(counts(factory.factoryDir)).toEqual({ alarms: 0, intents: 0 });
    expect(queue.seen.filter((frame) => frame.id === callId)).toEqual([]);

    try {
      // The aborted call may still finish; a closed owner refuses it without creating state.
      release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(counts(factory.factoryDir)).toEqual({ alarms: 0, intents: 0 });
      expect(queue.seen.filter((frame) => frame.id === callId)).toEqual([]);
    } finally {
      release();
    }
  });
});
