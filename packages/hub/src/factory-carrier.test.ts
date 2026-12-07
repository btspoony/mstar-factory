import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  awaitReadyReceipt,
  CARRIER_UNAVAILABLE_OUTCOME,
  CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM,
  createFactoryCarrier,
  type FactoryCarrier,
} from "./factory-carrier.ts";
import { projectTimeline } from "./foreman-timeline.ts";
import { OUTCOME_CARRIER_UNAVAILABLE } from "./foreman-episode.ts";
import {
  acceptReadyReceipt,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  readyReceiptPath,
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

function carrier(): FactoryCarrier {
  return createFactoryCarrier({ context, db: owner.db, mcpEntry: "/hub/factory-mcp/server.ts" });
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
    expect(attempt.mcpEntry).toBe("/hub/factory-mcp/server.ts");
    expect(() => readFileSync(readyReceiptPath(attempt.readyDir), "utf8")).toThrow();
  });

  it("resets a crashed attempt's receipt before a new launch", () => {
    const stale = carrier().attempt("episode-1:1");
    writeFileSync(readyReceiptPath(stale.readyDir), JSON.stringify(receipt("episode-1:1")));

    const fresh = carrier().attempt("episode-1:1");

    expect(readFileSync(join(fresh.readyDir, "attempt.json"), "utf8")).toContain("episode-1:1");
    expect(() => readFileSync(readyReceiptPath(fresh.readyDir), "utf8")).toThrow();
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

describe("awaitReadyReceipt", () => {
  it("accepts only the exact attempt, protocol, and roster", async () => {
    const attempt = carrier().attempt("episode-1:1");
    writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(receipt("episode-1:1")));

    await expect(
      awaitReadyReceipt({ readyDir: attempt.readyDir, expected: attempt.expected, timeoutMs: 0 }),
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
    writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(value));

    const verdict = await awaitReadyReceipt({ readyDir: attempt.readyDir, expected: attempt.expected, timeoutMs: 0 });

    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(acceptReadyReceipt(value, attempt.expected)).toEqual(verdict);
  });

  it("keeps waiting until the receipt arrives", async () => {
    const attempt = carrier().attempt("episode-1:1");
    // Fake time drives the poll loop; the receipt is written between polls.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 2_000,
        pollMs: 10,
      });
      writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(receipt("episode-1:1")));
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops on a dead channel without waiting out the deadline", async () => {
    const attempt = carrier().attempt("episode-1:1");
    const started = Date.now();

    const verdict = await awaitReadyReceipt({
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
      });
      // The receipt appears inside the final poll interval, so the first poll that can observe it
      // is the one at the bound; the deadline check wins over that exact receipt.
      await vi.advanceTimersByTimeAsync(990);
      writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(receipt("episode-1:1")));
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        stop: () => stopped,
      });
      stopped = true;
      writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(receipt("episode-1:1")));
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        signal: controller.signal,
      });
      controller.abort();
      writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(receipt("episode-1:1")));
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "cancelled" });
    } finally {
      vi.useRealTimers();
    }
  });
});
