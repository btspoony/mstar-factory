import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  awaitReadyReceipt,
  CARRIER_UNAVAILABLE_OUTCOME,
  CARRIER_UNAVAILABLE_OUTCOME_NO_ALARM,
  createFactoryCarrier,
  type CarrierAttempt,
  type FactoryCarrier,
} from "./factory-carrier.ts";
import { projectTimeline } from "./foreman-timeline.ts";
import { OUTCOME_CARRIER_UNAVAILABLE } from "./foreman-episode.ts";
import {
  acceptReadyReceipt,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_NAME,
  MCP_TOOL_NAME,
  readyLandingPath,
  readyReceiptPath,
  writeReadyReceipt,
  type ReadyReceipt,
  readReadyReceipt,
  readLandingNs,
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
      anchorNs: expect.stringMatching(/^[0-9]+$/),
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

  it("resets a crashed attempt's receipt and landing proof before a new launch", () => {
    const stale = carrier().attempt("episode-1:1");
    writeFileSync(readyReceiptPath(stale.readyDir), JSON.stringify(receipt("episode-1:1")));
    writeFileSync(readyLandingPath(stale.readyDir), JSON.stringify({ landedNs: "1" }));

    const fresh = carrier().attempt("episode-1:1");

    expect(readFileSync(join(fresh.readyDir, "attempt.json"), "utf8")).toContain("episode-1:1");
    expect(() => readFileSync(readyReceiptPath(fresh.readyDir), "utf8")).toThrow();
    expect(() => readFileSync(readyLandingPath(fresh.readyDir), "utf8")).toThrow();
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

  /** Pins the launch anchor so a landing proof is compared against a known budget start. */
  function anchored(anchorNs: bigint): CarrierAttempt {
    const attempt = carrier().attempt("episode-1:1");
    writeFileSync(
      join(attempt.readyDir, "attempt.json"),
      JSON.stringify({ attemptId: "episode-1:1", anchorNs: anchorNs.toString() }),
    );
    return attempt;
  }

  /** Publishes the receipt and its landing proof at `landedNs`, as the real writer does after link. */
  function land(attempt: CarrierAttempt, landedNs: bigint, readyAt = new Date().toISOString()): void {
    writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(receipt("episode-1:1", { readyAt })));
    writeFileSync(
      readyLandingPath(attempt.readyDir),
      JSON.stringify({
        factoryId: attempt.expected.factoryId,
        attemptId: attempt.expected.attemptId,
        serverName: attempt.expected.serverName,
        protocolVersion: attempt.expected.protocolVersion,
        landedNs: landedNs.toString(),
      }),
    );
  }

  it("accepts a receipt landed inside the budget when it is first observed at the bound", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const waiting = awaitReadyReceipt({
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
      await expect(waiting).resolves.toEqual({ ok: true });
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => anchorNs,
        readReceipt: (readyDir) => {
          // Publish the late proof inside the first read at or past the bound, so the verdict the
          // waiter judges is the real receipt verdict and never an absent receipt.
          if (!landedAtBound && performance.now() >= 1_000) {
            landedAtBound = true;
            land(attempt, anchorNs + 1_001_000_000n);
          }
          return readReadyReceipt(readyDir);
        },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(waiting).resolves.toEqual({ ok: false, reason: "expired" });
      // The bound read happened and both the receipt and its landing proof were actually read.
      expect(landedAtBound).toBe(true);
      expect(readReadyReceipt(attempt.readyDir)).not.toBeNull();
      expect(readLandingNs(attempt.readyDir, attempt.expected)).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a writer paused after sampling and linked past the budget", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const waiting = awaitReadyReceipt({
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
      const waiting = awaitReadyReceipt({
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
      const waiting = awaitReadyReceipt({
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
      await expect(waiting).resolves.toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails closed at the bound without a landing proof", async () => {
    const anchorNs = 5_000_000_000n;
    const attempt = anchored(anchorNs);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => anchorNs,
      });
      await vi.advanceTimersByTimeAsync(990);
      // The receipt is published but the writer never recorded its landing time.
      writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(receipt("episode-1:1")));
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
        const waiting = awaitReadyReceipt({
          readyDir: attempt.readyDir,
          expected: attempt.expected,
          timeoutMs: 1_000,
          pollMs: 10,
          nowNs: () => anchorNs,
        });
        await vi.advanceTimersByTimeAsync(990);
        writeFileSync(readyReceiptPath(attempt.readyDir), JSON.stringify(receipt("episode-1:1")));
        writeFileSync(readyLandingPath(attempt.readyDir), JSON.stringify(proof));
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
      const waiting = awaitReadyReceipt({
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 1_000,
        pollMs: 10,
        nowNs: () => 5_000_000_000n,
      });
      await vi.advanceTimersByTimeAsync(990);
      land(attempt, 5_990_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true });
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
      const readReceipt = (): unknown => {
        if (first) {
          first = false;
          // The receipt is linked and the read itself takes 200 ms of a 150 ms budget, so a sample
          // taken before the read would have called this receipt in-window.
          land(attempt, anchorNs + 1_400_000_000n);
          vi.advanceTimersByTime(200);
        }
        return JSON.parse(readFileSync(readyReceiptPath(attempt.readyDir), "utf8"));
      };
      const verdict = await awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        timeoutMs: 150,
        pollMs: 10,
        nowNs: () => anchorNs,
        readReceipt,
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadlineAt: performance.now() + 7_000,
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadlineAt: performance.now() + 7_000,
        budgetMs: 15_000,
        pollMs: 10,
      });
      await vi.advanceTimersByTimeAsync(6_990);
      // Landed 14 s after the launch anchor: inside the whole budget, but the only poll that can
      // see it runs at the shared deadline, so the verdict must come from the landing proof.
      // A wait anchored budget (the remaining 7 s, or the ~10 ms left) would refuse it.
      land(attempt, anchorNs + 14_000_000_000n);
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true });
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadlineAt: performance.now() + 500,
        budgetMs: 2_000,
        pollMs: 50,
      });
      // Every read before the deadline sees an empty directory.
      await vi.advanceTimersByTimeAsync(490);
      expect(existsSync(readyReceiptPath(attempt.readyDir))).toBe(false);
      // The writer publishes through the production path: atomic link, then its own clock sample.
      expect(
        writeReadyReceipt({
          readyDir: attempt.readyDir,
          factoryId: attempt.expected.factoryId,
          protocolVersion: attempt.expected.protocolVersion,
          tools: attempt.expected.tools,
        }),
      ).toBe("written");
      const landedNs = BigInt(
        (JSON.parse(readFileSync(readyLandingPath(attempt.readyDir), "utf8")) as { landedNs: string })
          .landedNs,
      );
      expect(landedNs).toBe(5_700_000_000n);
      // The only poll left falls due exactly at the shared deadline, so the verdict is the proof.
      await vi.advanceTimersByTimeAsync(10);
      await expect(waiting).resolves.toEqual({ ok: true });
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
      const waiting = awaitReadyReceipt({
        readyDir: attempt.readyDir,
        expected: attempt.expected,
        deadlineAt: performance.now() + 7_000,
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
