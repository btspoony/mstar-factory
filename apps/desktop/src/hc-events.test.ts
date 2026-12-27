import { expect, test } from "nsh/test";
import type { AttentionEventInput, AttentionGate } from "../../../packages/hub/src/hub-events.ts";
import type { FactoryExecPort } from "./factory-exec";
import {
  CODEX_READINESS_WAIT_MS,
  NEGATIVE_CACHE_TTL_MS,
  createHcEventConsumer,
  isShellFallbackArgv,
  isTitleSpinnerNoise,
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
    flush: () => ({
      flushedAt: 0,
      l0Projections: [],
      l1Feed: [],
      l2Interrupts: [],
      suppressedCount: 0,
    }),
    pendingCount: () => 0,
    stats: () => ({
      received: ingested.length,
      l0: 0,
      l1: 0,
      l2: 0,
      suppressed: 0,
      coalesced: 0,
      modelCalls: 0,
    }),
  };
  return { gate, ingested };
}

function fakeExec(overrides: Partial<FactoryExecPort> = {}): FactoryExecPort {
  return {
    attachRepo: async () => ({ ok: false, code: "IO_FAILED" }),
    rehydrateRepos: async () => ({ ok: false, code: "IO_FAILED" }),
    verifyRepo: async () => ({ ok: false, code: "IO_FAILED" }),
    detachRepo: async () => ({ ok: false, code: "IO_FAILED" }),
    createWorktree: async () => ({ ok: false, code: "IO_FAILED" }),
    openWorktree: async () => ({ ok: false, code: "IO_FAILED" }),
    worktreeStatus: async () => ({ ok: false, code: "IO_FAILED" }),
    diffSummary: async () => ({ ok: false, code: "IO_FAILED" }),
    worktreeHead: async () => ({ ok: false, code: "IO_FAILED" }),
    removeWorktree: async () => ({ ok: false, code: "IO_FAILED" }),
    probeHcVersion: async () => ({ ok: false, code: "IO_FAILED" }),
    sendToWorker: async () => ({ ok: false, code: "IO_FAILED" }),
    listWorkers: async () => ({ ok: false, code: "IO_FAILED" }),
    readWorker: async () => ({ ok: false, code: "IO_FAILED" }),
    killWorker: async () => ({ ok: false, code: "IO_FAILED" }),
    ...overrides,
  };
}

test("isShellFallbackArgv detects bare login shells and env-wrapped shells", () => {
  expect(isShellFallbackArgv(["/bin/zsh", "-l"])).toBe(true);
  expect(isShellFallbackArgv(["-zsh"])).toBe(true);
  expect(isShellFallbackArgv(["bash"])).toBe(true);
  expect(isShellFallbackArgv(["sh", "-c"])).toBe(true);
  expect(isShellFallbackArgv(["fish"])).toBe(true);
  expect(isShellFallbackArgv(["dash"])).toBe(true);
  expect(isShellFallbackArgv(["pwsh", "-NoLogo"])).toBe(true);
  expect(isShellFallbackArgv(["powershell"])).toBe(true);
  expect(isShellFallbackArgv(["cmd.exe"])).toBe(true);
  expect(isShellFallbackArgv(["env", "FOO=bar", "/bin/zsh", "-l"])).toBe(true);

  expect(isShellFallbackArgv(["codex", "--no-daemon"])).toBe(false);
  expect(isShellFallbackArgv(["omp"])).toBe(false);
  expect(isShellFallbackArgv(["claude"])).toBe(false);
  expect(isShellFallbackArgv(["env", "MINDCORE_TENANT=t1", "codex", "--no-daemon"])).toBe(false);
  expect(isShellFallbackArgv([])).toBe(false);
});

test("isTitleSpinnerNoise filters Codex/OMP title and spinner churn without dropping foreground/restarted", () => {
  expect(isTitleSpinnerNoise({ type: "title", title: "⠋ working" })).toBe(true);
  expect(isTitleSpinnerNoise({ type: "terminal.title", title: "Codex" })).toBe(true);
  expect(isTitleSpinnerNoise({ type: "spinner", text: "⠹" })).toBe(true);
  expect(isTitleSpinnerNoise({ type: "output", text: "\u001b[2K⠋⠙⠹" })).toBe(true);

  expect(isTitleSpinnerNoise({ type: "foreground", address: "t1" })).toBe(false);
  expect(isTitleSpinnerNoise({ type: "restarted", address: "t1", argv: ["/bin/zsh", "-l"] })).toBe(false);
  expect(isTitleSpinnerNoise({ type: "idle", address: "t1" })).toBe(false);
  expect(isTitleSpinnerNoise({ type: "exited", address: "t1" })).toBe(false);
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
  expect(timeouts).toHaveLength(1);
  expect(timeouts[0]?.requiredWaitMs).toBe(10_000);

  const stats = consumer.stats();
  expect(stats.totalEvents).toBe(5);
  expect(stats.titleNoiseFiltered).toBe(2);
  expect(stats.foregroundSeen).toBe(1);
  expect(stats.shellFallbacks).toBe(1);
  expect(stats.forwarded).toBe(1);
  expect(stats.dropped).toBe(2);
  expect(stats.readinessTimeouts).toBe(1);
  expect(stats.modelCalls).toBe(0);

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
