import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as TimersPromises from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The wait polls through `node:timers/promises`, which the global fake timers do not intercept, so a
// controlled clock would otherwise race the real poll: route it through the fakeable global timer.
vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof TimersPromises>();
  return {
    ...actual,
    // The repo's lib target predates `Promise.withResolvers`.
    setTimeout: (delayMs: number) => new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
  };
});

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
  type CarrierAttempt,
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
  clientLandingPath,
  readLandingNs,
  serverLandingPath,
  serverReadyReceiptPath,
  writeClientReadyReceipt,
  writeClosedReceipt,
  writeServerReadyReceipt,
  type ClosedReason,
  type ReadyReceipt,
} from "./factory-mcp/readiness.ts";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";

let base: string;
let context: FactoryRuntimeContext;
let owner: FactoryNotepadOwner;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "mstar-carrier-"));
  const resolved = resolveFactoryRuntimeContext({ stateDir: base, factoryId: "factory-1" });
  if (!resolved.ok) throw new Error(resolved.error.message);
  context = resolved.value;
  owner = openFactoryNotepad(context, openStore);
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
      anchorNs: expect.stringMatching(/^[0-9]+$/),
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

  it("resets a crashed attempt's receipt and landing proof before a new launch", () => {
    const stale = carrier().attempt("episode-1:1");
    writeFileSync(serverReadyReceiptPath(stale.readyDir), JSON.stringify(receipt("episode-1:1")));
    writeFileSync(serverLandingPath(stale.readyDir), JSON.stringify({ landedNs: "1" }));
    writeFileSync(clientReadyReceiptPath(stale.readyDir), JSON.stringify(receipt("episode-1:1")));
    writeFileSync(clientLandingPath(stale.readyDir), JSON.stringify({ landedNs: "1" }));
    writeFileSync(closedReceiptPath(stale.readyDir), JSON.stringify({ stale: true }));

    const fresh = carrier().attempt("episode-1:1");

    expect(readFileSync(join(fresh.readyDir, "attempt.json"), "utf8")).toContain("episode-1:1");
    expect(() => readFileSync(serverReadyReceiptPath(fresh.readyDir), "utf8")).toThrow();
    expect(() => readFileSync(serverLandingPath(fresh.readyDir), "utf8")).toThrow();
    expect(() => readFileSync(clientReadyReceiptPath(fresh.readyDir), "utf8")).toThrow();
    expect(() => readFileSync(clientLandingPath(fresh.readyDir), "utf8")).toThrow();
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

  /** Pins the launch anchor so a landing proof is compared against a known budget start. */
  function anchored(anchorNs: bigint): CarrierAttempt {
    const attempt = carrier().attempt("episode-1:1");
    writeFileSync(
      join(attempt.readyDir, "attempt.json"),
      JSON.stringify({ attemptId: "episode-1:1", anchorNs: anchorNs.toString() }),
    );
    return attempt;
  }

  /** Publishes both receipts and their landing proofs at `landedNs`, as the real writers do after link. */
  function land(attempt: CarrierAttempt, landedNs: bigint, readyAt = new Date().toISOString()): void {
    const proof = JSON.stringify({
      factoryId: attempt.expected.factoryId,
      attemptId: attempt.expected.attemptId,
      serverName: attempt.expected.serverName,
      protocolVersion: attempt.expected.protocolVersion,
      landedNs: landedNs.toString(),
    });
    for (const receiptPath of [serverReadyReceiptPath(attempt.readyDir), clientReadyReceiptPath(attempt.readyDir)]) {
      writeFileSync(receiptPath, JSON.stringify(receipt("episode-1:1", { readyAt })));
    }
    writeFileSync(serverLandingPath(attempt.readyDir), proof);
    writeFileSync(clientLandingPath(attempt.readyDir), proof);
  }

  it("accepts a receipt landed inside the budget when it is first observed at the bound", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => anchorNs,
      });
      // Landed 990 ms after the anchor; the first poll that can observe it is the one at the bound.
      await vi.advanceTimersByTimeAsync(990);
      land(attempt, anchorNs + 990_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true, admittedAfterDeadline: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a receipt landed after the budget even when it is observed at the bound", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      let landedAtBound = false;
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => anchorNs,
        readCarrier: () => {
          // Publish the late proof inside the first read at or past the bound, so the verdict the
          // waiter judges is the real receipt verdict and never an absent receipt.
          if (!landedAtBound && performance.now() >= 1_000) {
            landedAtBound = true;
            land(attempt, anchorNs + 1_001_000_000n);
          }
          return acceptCarrierReady(attempt.readyDir, attempt.expected);
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(performance.now()).toBeGreaterThanOrEqual(1_000);
      // The seam publishes the late landing inside the first read at the bound, so no poll can
      // observe it while `seenAt < deadline`; the case stays deterministic under load.
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
      // The bound read happened, and both receipts and their landing proofs were actually read.
      expect(landedAtBound).toBe(true);
      expect(acceptCarrierReady(attempt.readyDir, attempt.expected).ok).toBe(true);
      expect(readLandingNs(serverLandingPath(attempt.readyDir), attempt.expected)).not.toBeNull();
      expect(readLandingNs(clientLandingPath(attempt.readyDir), attempt.expected)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a writer paused after sampling and linked past the budget", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => anchorNs,
      });
      const started = Date.now();
      await vi.advanceTimersByTimeAsync(990);
      // The writer sampled before pausing and the receipt claims an in-budget `readyAt`; the
      // post-link proof records the real landing 900 ms later, so the receipt is refused.
      land(attempt, anchorNs + 1_900_000_000n, new Date(started).toISOString());
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a late receipt whose readyAt is backdated into the window", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const started = Date.now();
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => anchorNs,
      });
      await vi.advanceTimersByTimeAsync(990);
      // The wall-clock copy is backdated a minute, but the landing time is 1.5 s past the anchor.
      land(attempt, anchorNs + 1_500_000_000n, new Date(started - 60_000).toISOString());
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps its verdict when the wall clock rolls back during the wait", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const started = Date.now();
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => anchorNs,
      });
      await vi.advanceTimersByTimeAsync(990);
      // The wall clock jumps back 30 s; the monotonic proof is untouched, so the in-budget receipt
      // is still admitted.
      vi.setSystemTime(started - 30_000);
      land(attempt, anchorNs + 990_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true, admittedAfterDeadline: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed at the bound without a landing proof", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => anchorNs,
      });
      await vi.advanceTimersByTimeAsync(990);
      // The receipt is published but the writer never recorded its landing time.
      for (const receiptPath of [serverReadyReceiptPath(attempt.readyDir), clientReadyReceiptPath(attempt.readyDir)]) {
        writeFileSync(receiptPath, JSON.stringify(receipt("episode-1:1")));
      }
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed at the bound on a partial or foreign landing proof", async () => {
    const anchorNs = 5_000_000_000n;
    for (const proof of [
      { attemptId: "episode-1:1", landedNs: (anchorNs + 990_000_000n).toString() },
      {
        factoryId: "factory-1",
        attemptId: "episode-1:2",
        serverName: MCP_SERVER_NAME,
        protocolVersion: MCP_PROTOCOL_VERSION,
        landedNs: (anchorNs + 990_000_000n).toString(),
      },
      {
        factoryId: "factory-1",
        attemptId: "episode-1:1",
        serverName: MCP_SERVER_NAME,
        protocolVersion: MCP_PROTOCOL_VERSION,
        landedNs: "12.5",
      },
    ]) {
      const attempt = anchored(anchorNs);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
      try {
        const waiting = awaitCarrierReceipt({
          readyDir: attempt.readyDir,
          expected: attempt.expected,
          timeoutMs: 1_000,
          pollMs: 10,
          nowNs: () => anchorNs,
        });
        await vi.advanceTimersByTimeAsync(990);
        for (const receiptPath of [serverReadyReceiptPath(attempt.readyDir), clientReadyReceiptPath(attempt.readyDir)]) {
          writeFileSync(receiptPath, JSON.stringify(receipt("episode-1:1")));
        }
        writeFileSync(serverLandingPath(attempt.readyDir), JSON.stringify(proof));
        writeFileSync(clientLandingPath(attempt.readyDir), JSON.stringify(proof));
        await vi.advanceTimersByTimeAsync(10);
        await expect(waiting, JSON.stringify(proof)).resolves.toEqual({ ok: false, reason: "expired" });
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("fails closed at the bound when a launch-wide budget has no attempt anchor", async () => {
    const attempt = carrier().attempt("episode-1:1");
    writeFileSync(join(attempt.readyDir, "attempt.json"), JSON.stringify({ attemptId: "episode-1:1" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        budgetMs: 15_000,
        pollMs: 10,
      });
      await vi.advanceTimersByTimeAsync(990);
      land(attempt, 5_990_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("anchors a plain wait at its own start and never reads the attempt anchor", async () => {
    // The attempt anchor is far in the past, so an attempt-anchored budget would refuse this
    // receipt; the headless channel measures its own wait instead.
    const attempt = anchored(0n);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => 5_000_000_000n,
      });
      await vi.advanceTimersByTimeAsync(990);
      land(attempt, 5_990_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true, admittedAfterDeadline: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a proof landed past the absolute deadline a late-starting wait was handed", async () => {
    // The headless channel hands its own absolute deadline and no launch-wide budget. The wait
    // starts 8 s in, so it must bound the proof by what is left of its own window, never by a fresh
    // `timeoutMs` re-anchored at this start.
    const attempt = anchored(5_000_000_000n);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 7_000,
        pollMs: 10,
        nowNs: () => 5_000_000_000n,
      });
      await vi.advanceTimersByTimeAsync(6_990);
      // 7.5 s after the anchored start: past the 7 s the handed deadline allows.
      land(attempt, 12_500_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("admits a proof landed inside the absolute deadline a late-starting wait was handed", async () => {
    const attempt = anchored(5_000_000_000n);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 7_000,
        pollMs: 10,
        nowNs: () => 5_000_000_000n,
      });
      await vi.advanceTimersByTimeAsync(6_990);
      // 6.9 s after the anchored start: inside the handed 7 s window.
      land(attempt, 11_900_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true, admittedAfterDeadline: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires the wait at the explicit deadline after an anchor sample pause", async () => {
    // The wait's start sample and its proof anchor are two clock reads. A pause between them shifts
    // the proof window unless the cutoff comes from the performance sample taken beside the anchor:
    // the pause consumes that window and the following polls then expire at the explicit deadline.
    // The anchor sample itself does not cross the deadline, and this case does not evaluate a late
    // landing — "refuses a receipt landed after the budget even when it is observed at the bound"
    // covers that through the read seam and fails if the landing bound is broken.
    const attempt = anchored(5_000_000_000n);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      const nowNs = (): bigint => {
        vi.advanceTimersByTime(2_000);
        return 5_000_000_000n;
      };
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 7_000,
        pollMs: 10,
        nowNs,
      });
      await vi.advanceTimersByTimeAsync(4_990);
      // 5.5 s after the anchor: inside the un-adjusted 7 s window, past the 5 s the deadline leaves
      // once the 2 s pause is charged to the proof window.
      land(attempt, 10_500_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed when the anchor sample itself lands past the handed deadline", async () => {
    const attempt = anchored(5_000_000_000n);
    land(attempt, 6_000_000_000n);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      const nowNs = (): bigint => {
        // The 9 s pause exceeds the 7 s the deadline allows: no proof window is left at all.
        vi.advanceTimersByTime(9_000);
        return 5_000_000_000n;
      };
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 7_000,
        pollMs: 10,
        nowNs,
      });
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a zero-window landing at the anchor once the anchor sample crossed the deadline", async () => {
    const attempt = anchored(5_000_000_000n);
    land(attempt, 5_000_000_000n);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      const nowNs = (): bigint => {
        // The 9 s pause leaves nothing of the 7 s deadline, so the window is zero.
        vi.advanceTimersByTime(9_000);
        return 5_000_000_000n;
      };
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 7_000,
        pollMs: 10,
        nowNs,
      });
      // Nothing is left of the window, so even a landing exactly at the anchor is not inside it.
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("judges a stalled read by when it finishes, not by the sample before it", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      let first = true;
      const readCarrier = () => {
        if (first) {
          first = false;
          // The receipts are linked and the read itself takes 200 ms of a 150 ms budget, so a sample
          // taken before the read would have called this admission in-window.
          land(attempt, anchorNs + 1_400_000_000n);
          vi.advanceTimersByTime(200);
        }
        return acceptCarrierReady(attempt.readyDir, attempt.expected);
      };
      const verdict = await awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 150,
        pollMs: 10,
        nowNs: () => anchorNs,
        readCarrier,
      });

      await expect(verdict).toEqual({ ok: false, reason: "expired" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts a late-starting SDK wait whose receipt landed inside the full budget", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      // `initialize` spent 8 s; the wait stops at the shared 15 s deadline but the proof is judged
      // against the whole 15 s budget from the launch anchor, so a 14 s landing is still in time.
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 7_000,
        budgetMs: 15_000,
        pollMs: 10,
      });
      land(attempt, anchorNs + 14_000_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the landing-proof branch at the shared SDK deadline and admits the in-budget landing", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 7_000,
        budgetMs: 15_000,
        pollMs: 10,
      });
      await vi.advanceTimersByTimeAsync(6_990);
      // Landed 14 s after the launch anchor: inside the whole budget, but the only poll that can
      // see it runs at the shared deadline, so the verdict must come from the landing proof.
      // A wait anchored budget (the remaining 7 s, or the ~10 ms left) would refuse it.
      land(attempt, anchorNs + 14_000_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true, admittedAfterDeadline: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("admits a real post-link landing first observed at the shared deadline, in the full budget", async () => {
    // The production writer publishes through its real atomic link and then samples the monotonic
    // clock; that clock is pinned, so the landing is a fixed 700 ms after the launch anchor: inside
    // the 2 s factory budget, but outside the 500 ms the wait had left.
    const attempt = anchored(5_000_000_000n);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const clock = vi.spyOn(process.hrtime, "bigint").mockReturnValue(5_700_000_000n);
    try {
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 500,
        budgetMs: 2_000,
        pollMs: 50,
      });
      // Every read before the deadline sees an empty directory.
      await vi.advanceTimersByTimeAsync(490);
      expect(existsSync(serverReadyReceiptPath(attempt.readyDir))).toBe(false);
      // Both writers publish through the production path: atomic link, then their own clock sample.
      const write = {
        readyDir: attempt.readyDir,
        factoryId: attempt.expected.factoryId,
        protocolVersion: attempt.expected.protocolVersion,
        tools: attempt.expected.tools,
      };
      expect(writeServerReadyReceipt(write)).toBe("written");
      expect(writeClientReadyReceipt(write)).toBe("written");
      expect(readLandingNs(serverLandingPath(attempt.readyDir), attempt.expected)).toBe(5_700_000_000n);
      expect(readLandingNs(clientLandingPath(attempt.readyDir), attempt.expected)).toBe(5_700_000_000n);
      // The only poll left falls due exactly at the shared deadline, so the verdict is the proof.
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true, admittedAfterDeadline: true });
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it("refuses a landing past the full budget at the shared SDK deadline", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      await vi.advanceTimersByTimeAsync(8_000);
      const waiting = awaitCarrierReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadline: performance.now() + 7_000,
        budgetMs: 15_000,
        pollMs: 10,
      });
      await vi.advanceTimersByTimeAsync(6_990);
      // The landing is 1 ms past the 15 s factory budget, so the shared deadline refuses it.
      land(attempt, anchorNs + 15_001_000_000n);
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
    // Every sample reads the bound as crossed, so the accepted read must be rejected by the resample
    // rather than returned as readiness; the writers recorded no landing proof to admit it.
    const spy = vi.spyOn(performance, "now").mockImplementation(() => {
      samples += 1;
      return deadline;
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
    expect(samples).toBeGreaterThanOrEqual(1);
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
