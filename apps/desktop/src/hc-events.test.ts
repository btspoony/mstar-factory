import { expect, test } from "nsh/test";
import type { AttentionEventInput, AttentionGate } from "../../../packages/hub/src/hub-events.ts";
import type { FactoryExecPort } from "./factory-exec";
import {
  CODEX_READINESS_WAIT_MS,
  NEGATIVE_CACHE_TTL_MS,
  createHcEventConsumer,
  isShellFallbackArgv,
  isTerminalActivityEvent,
  isTitleSpinnerNoise,
  resolveReadinessWaitMs,
  verifyInitialDispatch,
} from "./hc-events";

function fakeGate() {
  const ingested: AttentionEventInput[] = [];
  const gate: AttentionGate = {
    ingest(input) {
      ingested.push(input);
      return {
        tier: input.explicitTier ?? "L1",
        disposition: input.explicitTier === "L0" ? "projected" : "queued",
        dedupeKey: input.dedupeKey ?? "d",
        reason: "fake",
      };
    },
    readyToFlush: () => false,
    flush: () => ({ flushedAt: 0, l0Projections: [], l1Feed: [], l2Interrupts: [], suppressedCount: 0 }),
    pendingCount: () => 0,
    stats: () => ({
      received: ingested.length, l0: 0, l1: 0, l2: 0, suppressed: 0, coalesced: 0, modelCalls: 0,
    }),
  };
  return { gate, ingested };
}

function fakeExec(overrides: Partial<FactoryExecPort> = {}): FactoryExecPort {
  const failed = async () => ({ ok: false as const, code: "IO_FAILED" as const });
  return {
    attachRepo: failed, rehydrateRepos: failed, verifyRepo: failed, detachRepo: failed,
    createWorktree: failed, openWorktree: failed, worktreeStatus: failed, diffSummary: failed,
    worktreeHead: failed, removeWorktree: failed, probeHcVersion: failed, sendToWorker: failed,
    listWorkers: failed, readWorker: failed, killWorker: failed,
    ...overrides,
  };
}

test("isShellFallbackArgv detects bare login shells and env-wrapped shells", () => {
  const shells = [
    ["/bin/zsh", "-l"], ["-zsh"], ["bash"], ["sh", "-c"], ["fish"], ["dash"], ["pwsh", "-NoLogo"],
    ["powershell"], ["cmd.exe"], ["env", "FOO=bar", "/bin/zsh", "-l"],
  ];
  const agents = [
    ["codex", "--no-daemon"], ["omp"], ["claude"], ["env", "MINDCORE_TENANT=t1", "codex", "--no-daemon"], [],
  ];
  for (const argv of shells) expect(isShellFallbackArgv(argv)).toBe(true);
  for (const argv of agents) expect(isShellFallbackArgv(argv)).toBe(false);
});

test("isTitleSpinnerNoise filters Codex/OMP title and spinner churn without dropping foreground/restarted", () => {
  const noise = [
    { type: "title", title: "⠋ working" }, { type: "terminal.title", title: "Codex" },
    { type: "spinner", text: "⠹" }, { type: "output", text: "\u001b[2K⠋⠙⠹" },
  ];
  const significant = [
    { type: "foreground", address: "t1" }, { type: "restarted", address: "t1", argv: ["/bin/zsh", "-l"] },
    { type: "idle", address: "t1" }, { type: "exited", address: "t1" },
  ];
  for (const event of noise) expect(isTitleSpinnerNoise(event)).toBe(true);
  for (const event of significant) expect(isTitleSpinnerNoise(event)).toBe(false);
});

test("resolveReadinessWaitMs enforces default >= 2s and Codex >= 10s floors", () => {
  expect(resolveReadinessWaitMs("omp")).toBe(2_000);
  expect(resolveReadinessWaitMs("claude", 100)).toBe(2_000);
  expect(resolveReadinessWaitMs("omp", 5_000)).toBe(5_000);
  expect(resolveReadinessWaitMs("codex", 500)).toBe(10_000);
  expect(resolveReadinessWaitMs("Codex")).toBe(10_000);
});

test("verifyInitialDispatch enforces first_message.sent ONLY for template runs", () => {
  expect(verifyInitialDispatch({ first_message: { sent: true } }, true)).toEqual({
    ok: true,
    source: "first_message.sent",
    reason: "template_first_message_sent",
    sent: true,
  });
  expect(verifyInitialDispatch({ first_message: { sent: false } }, true).ok).toBe(false);
  expect(verifyInitialDispatch({ sent: true, started: true }, true).ok).toBe(false);

  // Raw runs MUST ignore first_message.sent and inspect SendResult.
  expect(verifyInitialDispatch({ first_message: { sent: true } }, false).ok).toBe(false);
  expect(verifyInitialDispatch({ sent: true, started: false }, false).ok).toBe(false);
  expect(verifyInitialDispatch({ sent: true, started: true, status: "working", turn: 1 }, false)).toEqual({
    ok: true,
    source: "send_result",
    reason: "send_result_confirmed",
    sent: true,
    started: true,
    status: "working",
    turn: 1,
  });
});

test("consumer drops title churn before AttentionGate, handles foreground as L0, and escalates shell fallback", async () => {
  const { gate, ingested } = fakeGate();
  const foregrounds: string[] = [];
  const fallbacks: string[] = [];
  let stoppedSub = "";
  let nowMs = 1_000;
  let cleared = 0;

  const exec = fakeExec({
    startHcEvents: async () => ({ ok: true, value: { subscriptionId: "sub_9", maxBuffer: 256 } }),
    drainHcEvents: async () => ({
      ok: true,
      value: {
        subscriptionId: "sub_9",
        closed: false,
        dropped: 2,
        events: [
          { type: "title", title: "⠋" },
          { type: "terminal.title", title: "⠙" },
          { type: "foreground", address: "t5" },
          { type: "restarted", address: "t5" },
          { type: "status", address: "t5", status: "working" },
        ],
      },
    }),
    getWorker: async () => ({
      ok: true,
      value: {
        address: "t5",
        name: "mf-orche",
        state: "live",
        status: "idle",
        turn: 0,
        argv: ["/bin/zsh", "-l"],
        shellFallback: true,
        labels: {},
      },
    }),
    stopHcEvents: async (req) => {
      stoppedSub = req?.subscriptionId ?? "";
      return { ok: true, value: { stopped: true, count: 1 } };
    },
  });

  const consumer = createHcEventConsumer({
    factoryExec: exec,
    factoryId: "f1",
    attentionGate: gate,
    now: () => nowMs,
    onForeground: (ev) => foregrounds.push(ev.address),
    onShellFallback: (ev) => fallbacks.push(ev.address),
    setIntervalFn: () => 123 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {
      cleared += 1;
    },
  });

  expect(CODEX_READINESS_WAIT_MS).toBe(10_000);
  const started = await consumer.start();
  expect(started).toEqual({ ok: true, value: { subscriptionId: "sub_9" } });
  expect(consumer.isRunning()).toBe(true);

  // Register Codex readiness with a too-small wait override; consumer enforces >= 10_000 ms.
  consumer.registerPendingReadiness({ address: "t-codex", profile: "codex", startedAt: 1_000, waitMs: 500 });
  // Non-Codex also enforces the 2_000 ms default floor even when a smaller wait is requested.
  consumer.registerPendingReadiness({ address: "t-omp", profile: "omp", startedAt: 9_000, waitMs: 500 });

  const poll = await consumer.pollOnce();
  expect(poll).toEqual({ drainedCount: 3, dropped: 2 });

  expect(foregrounds).toEqual(["t5"]);
  expect(fallbacks).toEqual(["t5"]);

  expect(ingested.some((e) => e.eventType === "title" || e.eventType === "terminal.title")).toBe(false);
  expect(ingested.find((e) => e.eventType === "foreground")?.explicitTier).toBe("L0");
  expect(ingested.find((e) => e.eventType === "session.shell_fallback")?.explicitTier).toBe("L2");

  // Not yet timed out at 9_999 ms elapsed.
  nowMs = 10_999;
  expect(consumer.checkReadiness()).toHaveLength(0);
  // Times out at 10_000 ms elapsed.
  nowMs = 11_000;
  const timeouts = consumer.checkReadiness();
  expect(timeouts).toHaveLength(2);
  expect(timeouts.find((event) => event.address === "t-codex")?.requiredWaitMs).toBe(10_000);
  expect(timeouts.find((event) => event.address === "t-omp")?.requiredWaitMs).toBe(2_000);

  expect(consumer.stats()).toMatchObject({
    totalEvents: 5,
    titleNoiseFiltered: 2,
    foregroundSeen: 1,
    shellFallbacks: 1,
    forwarded: 1,
    dropped: 2,
    readinessTimeouts: 2,
    modelCalls: 0,
  });

  await consumer.stop();
  await consumer.stop();
  expect(consumer.isRunning()).toBe(false);
  expect(stoppedSub).toBe("sub_9");
  expect(cleared).toBe(1);
});

test("unwraps hc 0.1.23 JSON-RPC 2.0 event envelopes and ignores snapshot/heartbeat frames", async () => {
  const { gate, ingested } = fakeGate();
  const foregrounds: string[] = [];
  const consumer = createHcEventConsumer({
    factoryExec: fakeExec(),
    factoryId: "f1",
    attentionGate: gate,
    onForeground: (ev) => foregrounds.push(ev.address),
  });

  const processed = await consumer.processEvents([
    { jsonrpc: "2.0", method: "snapshot", params: { terminals: [] } },
    { jsonrpc: "2.0", method: "heartbeat", params: {} },
    { jsonrpc: "2.0", method: "event", params: { terminal: "t1", type: "title", data: "π ⠙ proj" } },
    { jsonrpc: "2.0", method: "event", params: { terminal: "t1", type: "foreground", data: { name: "omp" } } },
    { jsonrpc: "2.0", method: "event", params: { terminal: "t1", type: "turn", data: { turn: 1 } } },
  ]);

  expect(processed).toBe(2);
  expect(foregrounds).toEqual(["t1"]);
  expect(ingested.some((e) => e.eventType === "title")).toBe(false);
  expect(ingested.find((e) => e.eventType === "foreground")?.nodeKey).toBe("t1");
  expect(ingested.find((e) => e.eventType === "turn")?.nodeKey).toBe("t1");
  expect(consumer.stats().titleNoiseFiltered).toBe(1);
  expect(consumer.stats().totalEvents).toBe(3);
});

test("resolveFactoryForAddress attaches factoryId and sessionKey to L2 events for an address (I-000402)", async () => {
  const { gate, ingested } = fakeGate();
  const consumer = createHcEventConsumer({
    factoryExec: fakeExec(),
    attentionGate: gate,
    now: () => 5_000,
    resolveFactoryForAddress: (address) => (address === "local/t1" ? "factory-7" : null),
  });
  const processed = await consumer.processEvents([
    { type: "restarted", address: "local/t1", argv: ["/bin/zsh", "-l"] },
    { type: "status", address: "local/t1", status: "working" },
    { type: "restarted", address: "local/unknown", argv: ["/bin/zsh", "-l"] },
  ]);
  expect(processed).toBe(3);
  expect(
    ingested.find(
      (item) => item.eventType === "session.shell_fallback" && item.nodeKey === "local/t1",
    ),
  ).toMatchObject({
    sessionKey: "factory-7",
    factoryId: "factory-7",
    nodeKey: "local/t1",
    explicitTier: "L2",
  });
  expect(
    ingested.find((item) => item.eventType === "status" && item.nodeKey === "local/t1"),
  ).toMatchObject({ sessionKey: "factory-7", factoryId: "factory-7" });
  const unresolved = ingested.find((item) => item.nodeKey === "local/unknown");
  expect(unresolved).toMatchObject({ sessionKey: "default" });
  expect(unresolved?.factoryId).toBeUndefined();
});

test("caches unresolved addresses so repeated events resolve once and evicts the oldest entry past capacity", async () => {
  const { gate } = fakeGate();
  const calls = new Map<string, number>();
  const consumer = createHcEventConsumer({
    factoryExec: fakeExec(),
    attentionGate: gate,
    resolveFactoryForAddress: (address) => {
      calls.set(address, (calls.get(address) ?? 0) + 1);
      if (address === "local/boom") throw new Error("fixture resolver failure");
      return address === "local/known" ? "factory-7" : null;
    },
  });
  await consumer.processEvents([
    { type: "status", address: "local/unknown", status: "working" },
    { type: "status", address: "local/unknown", status: "working" },
    { type: "status", address: "local/boom", status: "working" },
    { type: "status", address: "local/boom", status: "working" },
    { type: "status", address: "local/known", status: "working" },
    { type: "status", address: "local/known", status: "working" },
  ]);
  expect(calls.get("local/unknown")).toBe(1);
  expect(calls.get("local/boom")).toBe(1);
  expect(calls.get("local/known")).toBe(1);

  // Fill the bounded cache past capacity, then prove the oldest entry was evicted.
  const fill = Array.from({ length: 257 }, (_, index) => ({
    type: "status",
    address: `local/fill-${index}`,
    status: "working",
  }));
  await consumer.processEvents(fill);
  expect(calls.get("local/fill-256")).toBe(1);
  await consumer.processEvents([{ type: "status", address: "local/fill-0", status: "working" }]);
  expect(calls.get("local/fill-0")).toBe(2);
  await consumer.processEvents([{ type: "status", address: "local/fill-256", status: "working" }]);
  expect(calls.get("local/fill-256")).toBe(1);
});

test("negative factory lookups stay cached within TTL and refresh after expiry", async () => {
  const { gate, ingested } = fakeGate();
  let clock = 10_000;
  let resolved = false;
  const calls: string[] = [];
  const consumer = createHcEventConsumer({
    factoryExec: fakeExec(),
    attentionGate: gate,
    now: () => clock,
    resolveFactoryForAddress: (address) => {
      calls.push(address);
      if (!resolved) {
        if (address === "local/boom") throw new Error("fixture resolver failure");
        return null;
      }
      return "factory-9";
    },
  });

  // (a) repeated misses and resolver failures within TTL resolve once.
  await consumer.processEvents([
    { type: "status", address: "local/unknown", status: "working" },
    { type: "status", address: "local/unknown", status: "working" },
    { type: "status", address: "local/boom", status: "working" },
    { type: "status", address: "local/boom", status: "working" },
  ]);
  clock += NEGATIVE_CACHE_TTL_MS - 1;
  await consumer.processEvents([
    { type: "status", address: "local/unknown", status: "working" },
    { type: "status", address: "local/boom", status: "working" },
  ]);
  expect(calls.filter((address) => address === "local/unknown")).toHaveLength(1);
  expect(calls.filter((address) => address === "local/boom")).toHaveLength(1);
  expect(ingested.find((item) => item.nodeKey === "local/unknown")).toMatchObject({
    sessionKey: "default",
  });

  // (b) past TTL the resolver runs again and the now-resolved factory is attached.
  clock += 1;
  resolved = true;
  ingested.length = 0;
  await consumer.processEvents([
    { type: "status", address: "local/unknown", status: "working" },
    { type: "status", address: "local/boom", status: "working" },
  ]);
  expect(calls.filter((address) => address === "local/unknown")).toHaveLength(2);
  expect(calls.filter((address) => address === "local/boom")).toHaveLength(2);
  expect(ingested.find((item) => item.nodeKey === "local/unknown")).toMatchObject({
    sessionKey: "factory-9",
    factoryId: "factory-9",
  });
  expect(ingested.find((item) => item.nodeKey === "local/boom")).toMatchObject({
    sessionKey: "factory-9",
    factoryId: "factory-9",
  });

  // Positive hits stay cached past the negative TTL.
  clock += NEGATIVE_CACHE_TTL_MS * 10;
  ingested.length = 0;
  await consumer.processEvents([{ type: "status", address: "local/unknown", status: "working" }]);
  expect(calls.filter((address) => address === "local/unknown")).toHaveLength(2);
  expect(ingested.find((item) => item.nodeKey === "local/unknown")).toMatchObject({
    sessionKey: "factory-9",
  });
});

test("pollOnce refreshes a previously-negative pending readiness address before TTL expiry", async () => {
  const { gate, ingested } = fakeGate();
  let clock = 20_000;
  let resolved = false;
  let calls = 0;
  const consumer = createHcEventConsumer({
    factoryExec: fakeExec(),
    attentionGate: gate,
    now: () => clock,
    resolveFactoryForAddress: () => {
      calls += 1;
      return resolved ? "factory-ready" : null;
    },
  });

  await consumer.processEvents([{ type: "status", address: "local/pending", status: "working" }]);
  expect(calls).toBe(1);
  expect(ingested.find((item) => item.nodeKey === "local/pending")).toMatchObject({
    sessionKey: "default",
  });
  consumer.registerPendingReadiness({ address: "local/pending", profile: "claude", waitMs: 5_000 });
  resolved = true;

  // (c) pollOnce force-refreshes the negative entry without waiting for the TTL.
  await consumer.pollOnce();
  expect(calls).toBe(2);

  clock += 6_000;
  ingested.length = 0;
  const timeouts = consumer.checkReadiness();
  expect(timeouts).toHaveLength(1);
  expect(
    ingested.find((item) => item.eventType === "session.readiness_timeout"),
  ).toMatchObject({
    sessionKey: "factory-ready",
    factoryId: "factory-ready",
  });

  ingested.length = 0;
  await consumer.processEvents([{ type: "custom", address: "local/pending", status: "busy" }]);
  expect(calls).toBe(2);
  expect(ingested.find((item) => item.nodeKey === "local/pending")).toMatchObject({
    sessionKey: "factory-ready",
    factoryId: "factory-ready",
  });
});

test("reaps closed hc-events subscription via stopHcEvents instead of dropping its id", async () => {
  const stopped: string[] = [];
  let cleared = 0;
  const consumer = createHcEventConsumer({
    factoryExec: fakeExec({
      startHcEvents: async () => ({ ok: true, value: { subscriptionId: "sub_closed", maxBuffer: 64 } }),
      drainHcEvents: async () => ({
        ok: true,
        value: { subscriptionId: "sub_closed", events: [], dropped: 0, closed: true },
      }),
      stopHcEvents: async (req) => {
        stopped.push(req?.subscriptionId ?? "");
        return { ok: true, value: { stopped: true, count: 1 } };
      },
    }),
    factoryId: "f1",
    setIntervalFn: () => 999 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {
      cleared += 1;
    },
  });

  expect((await consumer.start()).ok).toBe(true);
  await consumer.pollOnce();
  expect(consumer.isRunning()).toBe(false);
  expect(cleared).toBe(1);
  expect(stopped).toEqual(["sub_closed"]);
});

test("isTerminalActivityEvent accepts turn/status with a known address and rejects noise", () => {
  expect(isTerminalActivityEvent({ type: "turn", address: "t1" })).toBe(true);
  expect(isTerminalActivityEvent({ type: "status", address: "t1", status: "working" })).toBe(true);
  expect(
    isTerminalActivityEvent({
      jsonrpc: "2.0",
      method: "event",
      params: { terminal: "t1", type: "turn", data: { turn: 1 } },
    }),
  ).toBe(true);
  expect(isTerminalActivityEvent({ type: "title", address: "t1" })).toBe(false);
  expect(
    isTerminalActivityEvent({ jsonrpc: "2.0", method: "snapshot", params: { terminals: [] } }),
  ).toBe(false);
  expect(isTerminalActivityEvent({ type: "status" })).toBe(false);
  expect(isTerminalActivityEvent({ type: "turn", data: { turn: 1 } })).toBe(false);
});

test("unfiltered option passes through only when true and processEvents forwards turn/status with zero model calls", async () => {
  const requests: (Record<string, unknown> | undefined)[] = [];
  const events: Readonly<Record<string, unknown>>[] = [];
  const consumer = createHcEventConsumer({
    factoryExec: fakeExec({
      startHcEvents: async (req) => {
        requests.push(req as Record<string, unknown> | undefined);
        return { ok: true, value: { subscriptionId: "sub_u", maxBuffer: 512 } };
      },
      stopHcEvents: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    }),
    factoryId: "f1",
    unfiltered: true,
    onEvent: (ev) => events.push(ev),
    setIntervalFn: () => 1 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {},
  });
  expect((await consumer.start()).ok).toBe(true);
  expect(requests[0]).toEqual({ factoryId: "f1", unfiltered: true });
  await consumer.stop();

  const defaultRequests: (Record<string, unknown> | undefined)[] = [];
  const defaultConsumer = createHcEventConsumer({
    factoryExec: fakeExec({
      startHcEvents: async (req) => {
        defaultRequests.push(req as Record<string, unknown> | undefined);
        return { ok: true, value: { subscriptionId: "sub_d", maxBuffer: 512 } };
      },
      stopHcEvents: async () => ({ ok: true, value: { stopped: true, count: 1 } }),
    }),
    factoryId: "f1",
    setIntervalFn: () => 1 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {},
  });
  expect((await defaultConsumer.start()).ok).toBe(true);
  expect(defaultRequests[0]).toEqual({ factoryId: "f1" });
  expect(Object.hasOwn(defaultRequests[0] ?? {}, "unfiltered")).toBe(false);
  await defaultConsumer.stop();

  const forwarded = await consumer.processEvents([
    { jsonrpc: "2.0", method: "event", params: { terminal: "t1", type: "turn", data: { turn: 1 } } },
    { jsonrpc: "2.0", method: "event", params: { terminal: "t1", type: "status", data: { status: "idle" } } },
    { jsonrpc: "2.0", method: "snapshot", params: { terminals: [] } },
  ]);
  expect(forwarded).toBe(2);
  expect(events.map((ev) => ev.type)).toEqual(["turn", "status"]);
  expect(consumer.stats().modelCalls).toBe(0);
});
