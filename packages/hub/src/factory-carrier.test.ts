import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  factoryId,
  findAlarm,
  listAlarms,
  openFactoryNotepad,
  resolveFactoryRuntimeContext,
  type FactoryNotepadOwner,
  type FactoryRuntimeContext,
} from "@mstar-factory/node";
import {
  awaitCarrierReceipt,
  CARRIER_UNAVAILABLE_OUTCOME,
  CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM,
  createFactoryCarrier,
  type FactoryCarrier,
} from "./factory-carrier.ts";
import { projectTimeline } from "./foreman-timeline.ts";
import { OUTCOME_CARRIER_UNAVAILABLE } from "./foreman-episode.ts";
import {
  acceptCarrierReady,
  acceptClosedReceipt,
  acceptReadyReceipt,
  clientReadyReceiptPath,
  closedReceiptPath,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  serverReadyReceiptPath,
  writeClientReadyReceipt,
  writeClosedReceipt,
  type ClosedReason,
  type ReadyReceipt,
} from "./factory-mcp/readiness.ts";

let base: string;
let context: FactoryRuntimeContext;
let owner: FactoryNotepadOwner;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "mstar-carrier-"));
  const resolved = resolveFactoryRuntimeContext({ stateDir: base, factoryId: "factory-1" });
  if (!resolved.ok) throw new Error(resolved.error.message);
  context = resolved.value;
  owner = openFactoryNotepad(context);
});

afterEach(() => {
  try {
    owner.close();
  } catch {
    // Already closed by a case that proved the failure copy.
  }
  rmSync(base, { recursive: true, force: true });
});

const MCP_ENTRY = "/hub/factory-mcp/server.ts";
const PLUGIN_ENTRY = "/hub/dsh/profiles/factory-carrier-plugin.ts";
const MCP_CLIENT_ENTRY = "/managed/runtime/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js";

function carrier(): FactoryCarrier {
  return createFactoryCarrier({
    context,
    db: owner.db,
    mcpEntry: MCP_ENTRY,
    pluginEntry: PLUGIN_ENTRY,
    mcpClientEntry: MCP_CLIENT_ENTRY,
  });
}

/** The client receipt the plugin writes; the server receipt alone is never admission. */
function writeClient(readyDir: string, attemptId: string, overrides: Partial<ReadyReceipt> = {}): void {
  writeFileSync(clientReadyReceiptPath(readyDir), JSON.stringify(receipt(attemptId, overrides)));
}

function writeServer(readyDir: string, attemptId: string, overrides: Partial<ReadyReceipt> = {}): void {
  writeFileSync(serverReadyReceiptPath(readyDir), JSON.stringify(receipt(attemptId, overrides)));
}

function writeClosed(readyDir: string, reason: ClosedReason = "connection-lost"): void {
  const written = writeClosedReceipt({ readyDir, factoryId: context.factoryId, reason });
  expect(written).toBe("written");
}

function receipt(attemptId: string, overrides: Partial<ReadyReceipt> = {}): ReadyReceipt {
  return {
    factoryId: context.factoryId,
    attemptId,
    serverName: MCP_SERVER_NAME,
    protocolVersion: MCP_PROTOCOL_VERSION,
    tools: [MCP_TOOL_NAME],
    readyAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("createFactoryCarrier", () => {
  it("creates the attempt directory with the exact attempt id and no receipt", () => {
    const attempt = carrier().attempt("episode-1:1");

    expect(JSON.parse(readFileSync(join(attempt.readyDir, "attempt.json"), "utf8"))).toEqual({
      attemptId: "episode-1:1",
    });
    expect(attempt.expected).toEqual({
      factoryId: factoryId("factory-1"),
      attemptId: "episode-1:1",
      serverName: MCP_SERVER_NAME,
      protocolVersion: MCP_PROTOCOL_VERSION,
      tools: [MCP_TOOL_NAME],
    });
    expect(attempt.mcpEntry).toBe(MCP_ENTRY);
    expect(attempt.pluginEntry).toBe(PLUGIN_ENTRY);
    expect(attempt.mcpClientEntry).toBe(MCP_CLIENT_ENTRY);
    expect(() => readFileSync(serverReadyReceiptPath(attempt.readyDir), "utf8")).toThrow();
    expect(() => readFileSync(clientReadyReceiptPath(attempt.readyDir), "utf8")).toThrow();
  });

  it("resets a crashed attempt's receipt before a new launch", () => {
    const stale = carrier().attempt("episode-1:1");
    writeFileSync(serverReadyReceiptPath(stale.readyDir), JSON.stringify(receipt("episode-1:1")));
    writeFileSync(clientReadyReceiptPath(stale.readyDir), JSON.stringify(receipt("episode-1:1")));
    writeFileSync(closedReceiptPath(stale.readyDir), JSON.stringify({ stale: true }));

    const fresh = carrier().attempt("episode-1:1");

    expect(readFileSync(join(fresh.readyDir, "attempt.json"), "utf8")).toContain("episode-1:1");
    expect(() => readFileSync(serverReadyReceiptPath(fresh.readyDir), "utf8")).toThrow();
    expect(() => readFileSync(clientReadyReceiptPath(fresh.readyDir), "utf8")).toThrow();
    expect(() => readFileSync(closedReceiptPath(fresh.readyDir), "utf8")).toThrow();
  });

  it("records one deduplicated CARRIER_UNAVAILABLE alarm with the fixed copy", () => {
    const first = carrier().unavailable("episode-1:1");
    const second = carrier().unavailable("episode-1:1");

    expect(first).toMatchObject({
      outcome: "aborted",
      reason: "carrier-unavailable",
      actionTaken: false,
      providerRequested: false,
      message: CARRIER_UNAVAILABLE_OUTCOME,
    });
    expect(first.alarm).toMatchObject({
      factoryId: "factory-1",
      type: "ESCALATE_ALARM",
      code: "CARRIER_UNAVAILABLE",
      reasonCode: "CARRIER_UNAVAILABLE",
      message: "The factory action carrier is unavailable.",
      occurrenceId: "episode-1:1",
      intentId: null,
    });
    expect(second.alarm?.alarmId).toBe(first.alarm?.alarmId);
    expect(listAlarms(owner.db, context.factoryId).alarms).toHaveLength(1);
  });

  it("takes the no-alarm copy when persistence is unconfirmed", () => {
    const composed = carrier();
    owner.close();

    const outcome = composed.unavailable("episode-1:1");

    expect(outcome.alarm).toBeNull();
    expect(outcome.message).toBe(CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM);
    expect(outcome.message.endsWith("The operator alarm could not be durably recorded.")).toBe(true);
  });

  it("projects the persisted alarm for the attempt's outcome row", () => {
    const recorded = carrier().unavailable("wake-1:1");
    const entry = {
      factoryId: context.factoryId,
      sequence: 1,
      wakeId: "wake-1",
      attempt: 1,
      kind: "outcome" as const,
      occurredAt: new Date().toISOString(),
      text: OUTCOME_CARRIER_UNAVAILABLE,
    };

    const projected = projectTimeline([entry], (attemptId) =>
      findAlarm(owner.db, context.factoryId, "CARRIER_UNAVAILABLE", attemptId),
    );

    expect(projected.ok && projected.records[0]?.carrierOutcome).toEqual(recorded);
  });
});

describe("awaitCarrierReceipt", () => {
  it("accepts only the exact attempt, protocol, and roster", async () => {
    const attempt = carrier().attempt("episode-1:1");
    writeServer(attempt.readyDir, "episode-1:1");
    writeClient(attempt.readyDir, "episode-1:1");

    await expect(
      awaitCarrierReceipt({ readyDir: attempt.readyDir, expected: attempt.expected, timeoutMs: 0 }),
    ).resolves.toEqual({ ok: true });
  });

  it.each([
    ["wrong roster", { tools: ["other_tool"] }],
    ["wrong protocol", { protocolVersion: "2026-07-28" }],
    ["wrong attempt", { attemptId: "episode-2:1" }],
    ["wrong factory", { factoryId: factoryId("factory-2") }],
  ])("refuses a %s receipt", async (_label, overrides: Partial<ReadyReceipt>) => {
    const attempt = carrier().attempt("episode-1:1");
    const value = receipt("episode-1:1", overrides);
    writeServer(attempt.readyDir, "episode-1:1", overrides);
    writeClient(attempt.readyDir, "episode-1:1", overrides);

    const verdict = await awaitCarrierReceipt({ readyDir: attempt.readyDir, expected: attempt.expected, timeoutMs: 0 });

    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(acceptReadyReceipt(value, attempt.expected)).toEqual(verdict);
  });

  it("keeps waiting until the receipt arrives", async () => {
    const attempt = carrier().attempt("episode-1:1");
    // Fake time drives the poll loop; the receipt is written between polls.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 2_000,
        pollMs: 10,
      });
      writeServer(attempt.readyDir, "episode-1:1");
      writeClient(attempt.readyDir, "episode-1:1");
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops on a dead channel without waiting out the deadline", async () => {
    const attempt = carrier().attempt("episode-1:1");
    const started = Date.now();

    const verdict = await awaitCarrierReceipt({
      readyDir: attempt.readyDir,
      expected: attempt.expected,
      timeoutMs: 10_000,
      pollMs: 5,
      stop: () => true,
    });

    expect(verdict.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("refuses an exact receipt first observed after the deadline", async () => {
    const attempt = carrier().attempt("episode-1:1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
      });
      // The receipt appears inside the final poll interval, so the first poll that can observe it
      // is the one at the bound; the deadline check wins over that exact receipt.
      await vi.advanceTimersByTimeAsync(990);
      writeServer(attempt.readyDir, "episode-1:1");
      writeClient(attempt.readyDir, "episode-1:1");
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an exact receipt first observed after the channel stopped", async () => {
    const attempt = carrier().attempt("episode-1:1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      let stopped = false;
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        stop: () => stopped,
      });
      stopped = true;
      writeServer(attempt.readyDir, "episode-1:1");
      writeClient(attempt.readyDir, "episode-1:1");
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "stopped" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses an exact receipt first observed after cancellation", async () => {
    const attempt = carrier().attempt("episode-1:1");
    const controller = new AbortController();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        signal: controller.signal,
      });
      controller.abort();
      writeServer(attempt.readyDir, "episode-1:1");
      writeClient(attempt.readyDir, "episode-1:1");
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "cancelled" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("dual-proof admission", () => {
  it("refuses the server health receipt alone and accepts only with the client acknowledgement", async () => {
    const attempt = carrier().attempt("episode-1:1");
    writeServer(attempt.readyDir, "episode-1:1");

    expect(acceptCarrierReady(attempt.readyDir, attempt.expected)).toEqual({ ok: false, reason: "absent" });
    await expect(
      awaitCarrierReceipt({ readyDir: attempt.readyDir, expected: attempt.expected, timeoutMs: 0 }),
    ).resolves.toEqual({ ok: false, reason: "absent" });

    writeClient(attempt.readyDir, "episode-1:1");

    expect(acceptCarrierReady(attempt.readyDir, attempt.expected)).toEqual({ ok: true });
    await expect(
      awaitCarrierReceipt({ readyDir: attempt.readyDir, expected: attempt.expected, timeoutMs: 0 }),
    ).resolves.toEqual({ ok: true });
  });

  it("refuses the client acknowledgement alone", () => {
    const attempt = carrier().attempt("episode-1:1");
    writeClient(attempt.readyDir, "episode-1:1");

    expect(acceptCarrierReady(attempt.readyDir, attempt.expected)).toEqual({ ok: false, reason: "absent" });
  });

  it("refuses a mismatched client acknowledgement even when the server proof is exact", () => {
    const attempt = carrier().attempt("episode-1:1");
    writeServer(attempt.readyDir, "episode-1:1");
    writeClient(attempt.readyDir, "episode-1:1", { tools: ["other_tool"] });

    expect(acceptCarrierReady(attempt.readyDir, attempt.expected)).toEqual({ ok: false, reason: "wrong-roster" });
    expect(carrier().health("episode-1:1").ready()).toBe(false);
  });

  it("refuses both ready proofs once a matching closed receipt exists", async () => {
    const attempt = carrier().attempt("episode-1:1");
    writeServer(attempt.readyDir, "episode-1:1");
    writeClient(attempt.readyDir, "episode-1:1");
    writeClosed(attempt.readyDir);

    expect(acceptCarrierReady(attempt.readyDir, attempt.expected)).toEqual({ ok: false, reason: "closed" });
    await expect(
      awaitCarrierReceipt({ readyDir: attempt.readyDir, expected: attempt.expected, timeoutMs: 0 }),
    ).resolves.toEqual({ ok: false, reason: "closed" });
    expect(carrier().health("episode-1:1").ready()).toBe(false);
  });

  it("stops a wait on the closed receipt before the deadline", async () => {
    const attempt = carrier().attempt("episode-1:1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 10_000,
        pollMs: 10,
      });
      writeClosed(attempt.readyDir);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "closed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("never reopens an attempt after its closed receipt, even when a later plugin writes ready", () => {
    const attempt = carrier().attempt("episode-1:1");
    writeClosed(attempt.readyDir, "startup-failed");

    // A replacement plugin in the same attempt must not publish a client acknowledgement.
    expect(
      writeClientReadyReceipt({
        readyDir: attempt.readyDir,
        factoryId: context.factoryId,
        protocolVersion: MCP_PROTOCOL_VERSION,
        tools: [MCP_TOOL_NAME],
      }),
    ).toBe("refused");
    expect(acceptCarrierReady(attempt.readyDir, attempt.expected)).toEqual({ ok: false, reason: "closed" });
  });

  it("refuses a proof whose closed marker lands during the receipt read", async () => {
    const attempt = carrier().attempt("episode-1:1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 10_000,
        pollMs: 10,
      });
      // Both proofs and the invalidation are written between two polls: the poll that reads the
      // proofs must resample and see the closed marker instead of returning success.
      writeServer(attempt.readyDir, "episode-1:1");
      writeClient(attempt.readyDir, "episode-1:1");
      writeClosed(attempt.readyDir);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "closed" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a proof read at the deadline boundary", async () => {
    const attempt = carrier().attempt("episode-1:1");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
      });
      // Both proofs appear inside the last poll interval; the deadline outranks the read.
      await vi.advanceTimersByTimeAsync(1_000);
      writeServer(attempt.readyDir, "episode-1:1");
      writeClient(attempt.readyDir, "episode-1:1");
      await vi.advanceTimersByTimeAsync(0);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses valid proofs when the explicit deadline has expired, even at timeoutMs 0", async () => {
    const attempt = carrier().attempt("episode-1:1");
    writeServer(attempt.readyDir, "episode-1:1");
    writeClient(attempt.readyDir, "episode-1:1");

    // A zero or negative timeout cannot turn an expired absolute bound into an immediate accept.
    for (const timeoutMs of [0, -1]) {
      await expect(
        awaitCarrierReceipt({
          readyDir: attempt.readyDir,
          expected: attempt.expected,
          timeoutMs,
          deadline: performance.now() - 1,
        }),
      ).resolves.toEqual({ ok: false, reason: "expired" });
    }
    // The proofs themselves are valid: only the bound refused them.
    expect(acceptCarrierReady(attempt.readyDir, attempt.expected)).toEqual({ ok: true });
    // A timeout-only immediate check keeps its meaning; no deadline is supplied here.
    await expect(
      awaitCarrierReceipt({ readyDir: attempt.readyDir, expected: attempt.expected, timeoutMs: 0 }),
    ).resolves.toEqual({ ok: true });
  });

  it("rejects valid proofs first read across the absolute deadline", async () => {
    const attempt = carrier().attempt("episode-1:1");
    writeServer(attempt.readyDir, "episode-1:1");
    writeClient(attempt.readyDir, "episode-1:1");
    const deadline = performance.now() + 1_000;
    let samples = 0;
    // The entry sample sees a live bound; the sample taken after the proof read sees it crossed, so
    // the accepted read must be rejected by the resample rather than returned as readiness.
    const spy = vi.spyOn(performance, "now").mockImplementation(() => {
      samples += 1;
      return samples === 1 ? deadline - 1 : deadline;
    });
    try {
      await expect(
        awaitCarrierReceipt({
          readyDir: attempt.readyDir,
          expected: attempt.expected,
          timeoutMs: 500,
          deadline,
          pollMs: 10,
        }),
      ).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      spy.mockRestore();
    }
    expect(samples).toBeGreaterThanOrEqual(2);
    expect(acceptCarrierReady(attempt.readyDir, attempt.expected)).toEqual({ ok: true });
  });

  it("writes the closed receipt once and refuses to replace it with another reason", () => {
    const attempt = carrier().attempt("episode-1:1");

    writeClosed(attempt.readyDir, "connection-lost");
    const first = readFileSync(closedReceiptPath(attempt.readyDir), "utf8");

    expect(writeClosedReceipt({ readyDir: attempt.readyDir, factoryId: context.factoryId, reason: "disposed" })).toBe(
      "refused",
    );
    expect(writeClosedReceipt({ readyDir: attempt.readyDir, factoryId: context.factoryId, reason: "connection-lost" })).toBe(
      "kept",
    );
    expect(readFileSync(closedReceiptPath(attempt.readyDir), "utf8")).toBe(first);
    expect(statSync(closedReceiptPath(attempt.readyDir)).mode & 0o777).toBe(0o600);
  });

  it("carries no error text, path, or credential in the closed receipt", () => {
    const attempt = carrier().attempt("episode-1:1");
    writeClosed(attempt.readyDir, "connection-lost");

    const raw = readFileSync(closedReceiptPath(attempt.readyDir), "utf8");
    expect(JSON.parse(raw)).toEqual({
      factoryId: context.factoryId,
      attemptId: "episode-1:1",
      serverName: MCP_SERVER_NAME,
      state: "closed",
      reason: "connection-lost",
      closedAt: expect.any(String),
    });
    expect(raw).not.toContain("/");
  });

  it("accepts only the three closed reasons and never a foreign attempt", () => {
    const expected = carrier().attempt("episode-1:1").expected;
    const valid = {
      factoryId: context.factoryId,
      attemptId: "episode-1:1",
      serverName: MCP_SERVER_NAME,
      state: "closed",
      reason: "connection-lost",
      closedAt: new Date().toISOString(),
    };

    expect(acceptClosedReceipt(valid, expected)).toEqual({ ok: true });
    expect(acceptClosedReceipt({ ...valid, reason: "boom" }, expected)).toEqual({ ok: false, reason: "malformed" });
    expect(acceptClosedReceipt({ ...valid, state: "open" }, expected)).toEqual({ ok: false, reason: "malformed" });
    expect(acceptClosedReceipt({ ...valid, attemptId: "episode-1:2" }, expected)).toEqual({
      ok: false,
      reason: "wrong-attempt",
    });
    expect(acceptClosedReceipt(null, expected)).toEqual({ ok: false, reason: "absent" });
  });
});

describe("between-turn invalidation alarm", () => {
  it("records one deduplicated alarm without constructing a pre-provider outcome", () => {
    const composed = carrier();

    const first = composed.recordUnavailableAlarm("episode-1:1");
    const second = composed.recordUnavailableAlarm("episode-1:1");

    expect(first).not.toBeNull();
    expect(second?.alarmId).toBe(first?.alarmId);
    expect(listAlarms(owner.db, context.factoryId).alarms).toHaveLength(1);
  });

  it("reports null when the alarm cannot be persisted instead of fabricating one", () => {
    const composed = carrier();
    owner.close();

    expect(composed.recordUnavailableAlarm("episode-1:1")).toBeNull();
    // The pre-provider outcome copy is never produced by this path.
    expect(composed.recordUnavailableAlarm("episode-1:1")).toBeNull();
  });
});
