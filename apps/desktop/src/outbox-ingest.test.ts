import { expect, test } from "nsh/test";
import type { AttentionEventInput, AttentionGate } from "../../../packages/hub/src/hub-events.ts";
import type { FactoryExecPort } from "./factory-exec";
import {
  createOutboxIngestor,
  DEFAULT_OUTBOX_POLL_MS,
  parseOutboxEnvelope,
} from "./outbox-ingest";

function fakeGate(options: { readonly throwOnEventId?: string; readonly throwOnFlush?: () => boolean; readonly dropL2?: boolean } = {}) {
  const ingested: AttentionEventInput[] = [];
  const queued: AttentionEventInput[] = [];
  let flushCount = 0;
  const gate: AttentionGate = {
    ingest(input) {
      if (options.throwOnEventId && input.dedupeKey?.includes(options.throwOnEventId)) {
        throw new Error("simulated gate crash");
      }
      ingested.push(input);
      queued.push(input);
      return {
        tier: input.explicitTier ?? "L1",
        disposition: "queued",
        dedupeKey: input.dedupeKey ?? "d",
        reason: "fake",
      };
    },
    readyToFlush: () => queued.length > 0,
    flush: (at) => {
      flushCount += 1;
      const batch = queued.splice(0, queued.length);
      if (options.throwOnFlush?.()) {
        throw new Error("simulated flush crash before hub_inbox commit");
      }
      const l1Feed = batch
        .filter((i) => (i.explicitTier ?? "L1") === "L1")
        .map((i) => ({
          eventId: i.dedupeKey ?? "e",
          cardId: i.cardId ?? i.dedupeKey ?? "c",
          dedupeKey: i.dedupeKey ?? "d",
          sessionKey: i.sessionKey,
          factoryId: i.factoryId ?? null,
          source: i.source,
          eventType: i.eventType,
          tier: "L1" as const,
          summary: i.summary ?? "",
          count: 1,
          firstAt: at ?? 0,
          lastAt: at ?? 0,
        }));
      const l2Interrupts = options.dropL2
        ? []
        : batch
            .filter((i) => i.explicitTier === "L2")
            .map((i) => ({
              eventId: i.dedupeKey ?? "e",
              cardId: i.cardId ?? i.dedupeKey ?? "c",
              dedupeKey: i.dedupeKey ?? "d",
              sessionKey: i.sessionKey,
              factoryId: i.factoryId ?? null,
              source: i.source,
              eventType: i.eventType,
              tier: "L2" as const,
              summary: i.summary ?? "",
              count: 1,
              firstAt: at ?? 0,
              lastAt: at ?? 0,
            }));
      return {
        flushedAt: at ?? 0,
        l0Projections: [],
        l1Feed,
        l2Interrupts,
        suppressedCount: 0,
      };
    },
    pendingCount: () => queued.length,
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
  return { gate, ingested, getFlushCount: () => flushCount };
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
    runWorker: async () => ({ ok: false, code: "IO_FAILED" }),
    sendToWorker: async () => ({ ok: false, code: "IO_FAILED" }),
    listWorkers: async () => ({ ok: false, code: "IO_FAILED" }),
    readWorker: async () => ({ ok: false, code: "IO_FAILED" }),
    killWorker: async () => ({ ok: false, code: "IO_FAILED" }),
    ...overrides,
  };
}

test("parseOutboxEnvelope validates schema, defaults dedupeKey, and extracts nested prRef", () => {
  const valid = parseOutboxEnvelope(
    JSON.stringify({
      eventId: "e1",
      factoryId: "f1",
      kind: "pr_update",
      summary: "PR opened",
      payload: { pr_ref: "org/repo#42" },
    }),
  );
  expect(valid.ok).toBe(true);
  if (valid.ok) {
    expect(valid.value.prRef).toBe("org/repo#42");
    expect(valid.value.dedupeKey).toBe("outbox:f1:e1");
  }

  expect(parseOutboxEnvelope("not json")).toMatchObject({ ok: false, code: "INVALID_JSON" });
  expect(
    parseOutboxEnvelope(JSON.stringify({ eventId: "e1", factoryId: "f1", kind: "unknown", summary: "x" })),
  ).toMatchObject({ ok: false, code: "INVALID_KIND" });
  expect(
    parseOutboxEnvelope(
      JSON.stringify({ eventId: "e1", factoryId: "f1", kind: "report", summary: "x", tier: "L9" }),
    ),
  ).toMatchObject({ ok: false, code: "INVALID_TIER" });
  expect(
    parseOutboxEnvelope(
      JSON.stringify({ eventId: "e1", factoryId: "f1", kind: "report", summary: "x", prRef: "bad\nref" }),
    ),
  ).toMatchObject({ ok: false, code: "INVALID_PR_REF" });
});

test("ingestor enforces crash-safety ack invariant, quarantines malformed JSON, and deduplicates", async () => {
  expect(DEFAULT_OUTBOX_POLL_MS).toBeLessThan(5_000);
  const { gate, ingested, getFlushCount } = fakeGate({ throwOnEventId: "e-crash" });
  const ackedBatches: string[][] = [];
  const quarantined: string[] = [];
  const committed: string[] = [];
  let stoppedWatch = "";
  let cleared = 0;

  let files = [
    {
      fileName: "good.json",
      content: JSON.stringify({
        eventId: "e1",
        factoryId: "f1",
        kind: "report",
        summary: "Phase done",
        prRef: "org/repo#7",
      }),
      bytes: 100,
    },
    {
      fileName: "bad.json",
      content: "{broken",
      bytes: 7,
    },
    {
      fileName: "callback-fail.json",
      content: JSON.stringify({
        eventId: "e-cb-fail",
        factoryId: "f1",
        kind: "milestone",
        summary: "Retry me",
      }),
      bytes: 80,
    },
    {
      fileName: "gate-crash.json",
      content: JSON.stringify({
        eventId: "e-crash",
        factoryId: "f1",
        kind: "blocked",
        summary: "Gate throws",
      }),
      bytes: 80,
    },
  ];

  const exec = fakeExec({
    startOutboxWatch: async () => ({
      ok: true,
      value: { watchId: "w_out", kind: "outbox", factoryId: "f1" },
    }),
    drainWatchEvents: async () => ({
      ok: true,
      value: {
        watchId: "w_out",
        events: [{ path: "/outbox/good.json", fileName: "good.json", kind: "create" }],
        dropped: 0,
      },
    }),
    scanOutbox: async () => ({ ok: true, value: { files } }),
    ackOutbox: async (req) => {
      ackedBatches.push([...req.fileNames]);
      return { ok: true, value: { acked: req.fileNames } };
    },
    stopWatch: async (req) => {
      stoppedWatch = req?.watchId ?? "";
      return { ok: true, value: { stopped: true, count: 1 } };
    },
  });

  const ingestor = createOutboxIngestor({
    factoryExec: exec,
    factoryId: "f1",
    outboxDir: "/outbox",
    pollIntervalMs: 9_999, // clamped below 5_000 ms
    attentionGate: gate,
    onEnvelope: async (envelope) => {
      if (envelope.eventId === "e-cb-fail") return false;
      committed.push(envelope.eventId);
      return true;
    },
    onQuarantine: (rec) => quarantined.push(rec.fileName),
    setIntervalFn: () => 456 as unknown as ReturnType<typeof setInterval>,
    clearIntervalFn: () => {
      cleared += 1;
    },
  });

  const started = await ingestor.start();
  expect(started.watchId).toBe("w_out");
  expect(started.pollIntervalMs).toBeLessThan(5_000);

  const summary1 = await ingestor.scanOnce();
  expect(summary1).toEqual({
    scanned: 4,
    ingested: 1,
    duplicates: 0,
    quarantined: 1,
    failed: 2,
    acked: 1,
  });
  expect(ackedBatches).toEqual([["good.json"]]);
  expect(quarantined).toEqual(["bad.json"]);
  expect(ingested[0]?.deliverableRef).toBe("org/repo#7");

  // Re-delivering good.json deduplicates cleanly and acks without re-ingesting.
  files = [files[0]!];
  const summary2 = await ingestor.scanOnce();
  expect(summary2).toEqual({
    scanned: 1,
    ingested: 0,
    duplicates: 1,
    quarantined: 0,
    failed: 0,
    acked: 1,
  });
  expect(committed.filter((id) => id === "e1")).toHaveLength(1);

  await ingestor.stop();
  expect(ingestor.isRunning()).toBe(false);
  expect(stoppedWatch).toBe("w_out");
  expect(cleared).toBe(1);
  expect(getFlushCount()).toBe(1);
});

test("leaves files unacked on disk when flush fails before DB commit and retries cleanly (memo-001)", async () => {
  let failFlush = true;
  const { gate, getFlushCount } = fakeGate({ throwOnFlush: () => failFlush });
  const ackedBatches: string[][] = [];
  const files = [
    {
      fileName: "pending.json",
      content: JSON.stringify({
        eventId: "e-retry",
        factoryId: "f1",
        kind: "report",
        summary: "Must survive flush crash",
      }),
      bytes: 90,
    },
  ];
  const exec = fakeExec({
    scanOutbox: async () => ({ ok: true, value: { files } }),
    ackOutbox: async (req) => {
      ackedBatches.push([...req.fileNames]);
      return { ok: true, value: { acked: req.fileNames } };
    },
  });
  const ingestor = createOutboxIngestor({
    factoryExec: exec,
    factoryId: "f1",
    outboxDir: "/outbox",
    attentionGate: gate,
  });

  // First scan: flush throws -> ZERO acks, file stays on disk, dedupeKey NOT poisoned.
  const first = await ingestor.scanOnce();
  expect(first).toEqual({
    scanned: 1,
    ingested: 0,
    duplicates: 0,
    quarantined: 0,
    failed: 1,
    acked: 0,
  });
  expect(ackedBatches).toEqual([]);
  expect(getFlushCount()).toBe(1);

  // Second scan: flush succeeds -> now acked once.
  failFlush = false;
  const second = await ingestor.scanOnce();
  expect(second).toEqual({
    scanned: 1,
    ingested: 1,
    duplicates: 0,
    quarantined: 0,
    failed: 0,
    acked: 1,
  });
  expect(ackedBatches).toEqual([["pending.json"]]);
  expect(getFlushCount()).toBe(2);
});

test("does not ack unconfirmed L2 items dropped by flush and honors persistent isDuplicate", async () => {
  const { gate } = fakeGate({ dropL2: true });
  const ackedBatches: string[][] = [];
  const exec = fakeExec({
    scanOutbox: async () => ({
      ok: true,
      value: {
        files: [
          {
            fileName: "l2.json",
            content: JSON.stringify({
              eventId: "e-l2",
              factoryId: "f1",
              kind: "blocked",
              summary: "Needs human",
            }),
            bytes: 80,
          },
          {
            fileName: "seen.json",
            content: JSON.stringify({
              eventId: "e-seen",
              factoryId: "f1",
              kind: "report",
              summary: "Already in hub_inbox before restart",
            }),
            bytes: 90,
          },
        ],
      },
    }),
    ackOutbox: async (req) => {
      ackedBatches.push([...req.fileNames]);
      return { ok: true, value: { acked: req.fileNames } };
    },
  });
  const ingestor = createOutboxIngestor({
    factoryExec: exec,
    factoryId: "f1",
    outboxDir: "/outbox",
    attentionGate: gate,
    isDuplicate: (key) => key === "outbox:f1:e-seen",
  });
  const summary = await ingestor.scanOnce();
  expect(summary).toEqual({
    scanned: 2,
    ingested: 0,
    duplicates: 1,
    quarantined: 0,
    failed: 1,
    acked: 1,
  });
  expect(ackedBatches).toEqual([["seen.json"]]);
});

test("deduplicates same-scan duplicate outbox envelopes after flush confirmation", async () => {
  let failFlush = true;
  const { gate, ingested } = fakeGate({ throwOnFlush: () => failFlush });
  const ackedBatches: string[][] = [];
  const files = [
    {
      fileName: "a.json",
      content: JSON.stringify({ eventId: "e-dup", factoryId: "f1", kind: "report", summary: "First" }),
      bytes: 70,
    },
    {
      fileName: "b.json",
      content: JSON.stringify({ eventId: "e-dup", factoryId: "f1", kind: "report", summary: "Second" }),
      bytes: 71,
    },
  ];
  const exec = fakeExec({
    scanOutbox: async () => ({ ok: true, value: { files } }),
    ackOutbox: async (req) => {
      ackedBatches.push([...req.fileNames]);
      return { ok: true, value: { acked: req.fileNames } };
    },
  });
  const ingestor = createOutboxIngestor({
    factoryExec: exec,
    factoryId: "f1",
    outboxDir: "/outbox",
    attentionGate: gate,
  });

  // Flush failure leaves BOTH files unacked.
  const first = await ingestor.scanOnce();
  expect(first).toEqual({
    scanned: 2,
    ingested: 0,
    duplicates: 0,
    quarantined: 0,
    failed: 2,
    acked: 0,
  });
  expect(ackedBatches).toEqual([]);
  expect(ingested).toHaveLength(1);
  expect(ingested[0]?.summary).toBe("First");

  // Retry succeeds: first is ingested, second is counted as duplicate, both acked.
  failFlush = false;
  const second = await ingestor.scanOnce();
  expect(second).toEqual({
    scanned: 2,
    ingested: 1,
    duplicates: 1,
    quarantined: 0,
    failed: 0,
    acked: 2,
  });
  expect(ackedBatches).toEqual([["a.json", "b.json"]]);
  expect(ingested).toHaveLength(2);
  expect(ingested[1]?.summary).toBe("First");
});

test("carries top-level bundleId, cardId and prRef through parse and gate ingest (I-000405)", async () => {
  const parsed = parseOutboxEnvelope(
    JSON.stringify({
      eventId: "evt-405",
      cardId: "card-405",
      factoryId: "f1",
      kind: "decision",
      summary: "Ship v0.5?",
      bundleId: "bundle-405",
      prRef: "org/repo#405",
    }),
  );
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;
  expect(parsed.value).toMatchObject({
    eventId: "evt-405",
    cardId: "card-405",
    bundleId: "bundle-405",
    prRef: "org/repo#405",
  });

  const { gate, ingested } = fakeGate();
  const acked: string[][] = [];
  const exec = fakeExec({
    scanOutbox: async () => ({
      ok: true,
      value: {
        files: [
          {
            fileName: "decision-405.json",
            content: JSON.stringify({
              eventId: "evt-405",
              cardId: "card-405",
              factoryId: "f1",
              kind: "decision",
              summary: "Ship v0.5?",
              bundleId: "bundle-405",
              prRef: "org/repo#405",
            }),
            bytes: 180,
          },
        ],
      },
    }),
    ackOutbox: async (request) => {
      acked.push([...request.fileNames]);
      return { ok: true, value: { acked: request.fileNames } };
    },
  });
  const ingestor = createOutboxIngestor({
    factoryExec: exec,
    factoryId: "f1",
    outboxDir: "/outbox",
    attentionGate: gate,
  });
  const summary = await ingestor.scanOnce();
  expect(summary).toEqual({
    scanned: 1,
    ingested: 1,
    duplicates: 0,
    quarantined: 0,
    failed: 0,
    acked: 1,
  });
  expect(acked).toEqual([["decision-405.json"]]);
  expect(ingested).toHaveLength(1);
  expect(ingested[0]).toMatchObject({
    sessionKey: "f1",
    factoryId: "f1",
    cardId: "card-405",
    deliverableRef: "org/repo#405",
    bundleId: "bundle-405",
    eventType: "outbox.decision",
    explicitTier: "L2",
    payload: {
      eventId: "evt-405",
      cardId: "card-405",
      kind: "decision",
      prRef: "org/repo#405",
      bundleId: "bundle-405",
    },
  });
});
