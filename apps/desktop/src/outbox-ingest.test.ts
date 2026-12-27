import { expect, test } from "nsh/test";
import type { AttentionEventInput, AttentionGate } from "../../../packages/hub/src/hub-events.ts";
import type { FactoryExecPort } from "./factory-exec";
import {
  createOutboxIngestor,
  DEFAULT_OUTBOX_POLL_MS,
  parseOutboxEnvelope,
  type OutboxIngestor,
  type OutboxIngestorOptions,
} from "./outbox-ingest";

function fakeGate(options: { readonly throwOnEventId?: string; readonly throwOnFlush?: () => boolean; readonly dropL2?: boolean } = {}) {
  const ingested: AttentionEventInput[] = [];
  const queued: AttentionEventInput[] = [];
  let flushCount = 0;
  const card = (i: AttentionEventInput, tier: "L1" | "L2", at?: number) => ({
    eventId: i.dedupeKey ?? "e", cardId: i.cardId ?? i.dedupeKey ?? "c", dedupeKey: i.dedupeKey ?? "d",
    sessionKey: i.sessionKey, factoryId: i.factoryId ?? null, source: i.source, eventType: i.eventType,
    tier, summary: i.summary ?? "", count: 1, firstAt: at ?? 0, lastAt: at ?? 0,
  });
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
      return {
        flushedAt: at ?? 0,
        l0Projections: [],
        l1Feed: batch
          .filter((i) => (i.explicitTier ?? "L1") === "L1")
          .map((i) => card(i, "L1", at)),
        l2Interrupts: options.dropL2
          ? []
          : batch.filter((i) => i.explicitTier === "L2").map((i) => card(i, "L2", at)),
        suppressedCount: 0,
      };
    },
    pendingCount: () => queued.length,
    stats: () => ({
      received: ingested.length, l0: 0, l1: 0, l2: 0, suppressed: 0, coalesced: 0, modelCalls: 0,
    }),
  };
  return { gate, ingested, getFlushCount: () => flushCount };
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

interface OutboxFile {
  readonly fileName: string;
  readonly content: string;
  readonly bytes: number;
}

function outboxFile(fileName: string, envelope: Record<string, unknown>, bytes = 80): OutboxFile {
  return { fileName, content: JSON.stringify(envelope), bytes };
}

function scanExec(
  files: () => readonly OutboxFile[],
  acked: string[][],
  overrides: Partial<FactoryExecPort> = {},
): FactoryExecPort {
  return fakeExec({
    scanOutbox: async () => ({ ok: true, value: { files: files() } }),
    ackOutbox: async (req) => {
      acked.push([...req.fileNames]);
      return { ok: true, value: { acked: req.fileNames } };
    },
    ...overrides,
  });
}

function ingestorOn(
  exec: FactoryExecPort,
  gate: AttentionGate,
  extra: Partial<OutboxIngestorOptions> = {},
): OutboxIngestor {
  return createOutboxIngestor({
    factoryExec: exec,
    factoryId: "f1",
    outboxDir: "/outbox",
    attentionGate: gate,
    ...extra,
  });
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

  for (const [raw, code] of [
    ["not json", "INVALID_JSON"],
    [JSON.stringify({ eventId: "e1", factoryId: "f1", kind: "unknown", summary: "x" }), "INVALID_KIND"],
    [JSON.stringify({ eventId: "e1", factoryId: "f1", kind: "report", summary: "x", tier: "L9" }), "INVALID_TIER"],
    [JSON.stringify({ eventId: "e1", factoryId: "f1", kind: "report", summary: "x", prRef: "bad\nref" }), "INVALID_PR_REF"],
  ] as const) {
    expect(parseOutboxEnvelope(raw)).toMatchObject({ ok: false, code });
  }
});

test("ingestor enforces crash-safety ack invariant, quarantines malformed JSON, and deduplicates", async () => {
  expect(DEFAULT_OUTBOX_POLL_MS).toBeLessThan(5_000);
  const { gate, ingested, getFlushCount } = fakeGate({ throwOnEventId: "e-crash" });
  const ackedBatches: string[][] = [];
  const quarantined: string[] = [];
  const committed: string[] = [];
  let stoppedWatch = "";
  let cleared = 0;

  let files: OutboxFile[] = [
    outboxFile("good.json", { eventId: "e1", factoryId: "f1", kind: "report", summary: "Phase done", prRef: "org/repo#7" }, 100),
    { fileName: "bad.json", content: "{broken", bytes: 7 },
    outboxFile("callback-fail.json", { eventId: "e-cb-fail", factoryId: "f1", kind: "milestone", summary: "Retry me" }),
    outboxFile("gate-crash.json", { eventId: "e-crash", factoryId: "f1", kind: "blocked", summary: "Gate throws" }),
  ];

  const exec = scanExec(() => files, ackedBatches, {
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
    stopWatch: async (req) => {
      stoppedWatch = req?.watchId ?? "";
      return { ok: true, value: { stopped: true, count: 1 } };
    },
  });

  const ingestor = ingestorOn(exec, gate, {
    pollIntervalMs: 9_999, // clamped below 5_000 ms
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
  expect(summary1).toEqual({ scanned: 4, ingested: 1, duplicates: 0, quarantined: 1, failed: 2, acked: 1 });
  expect(ackedBatches).toEqual([["good.json"]]);
  expect(quarantined).toEqual(["bad.json"]);
  expect(ingested[0]?.deliverableRef).toBe("org/repo#7");

  // Re-delivering good.json deduplicates cleanly and acks without re-ingesting.
  files = [files[0]!];
  const summary2 = await ingestor.scanOnce();
  expect(summary2).toEqual({ scanned: 1, ingested: 0, duplicates: 1, quarantined: 0, failed: 0, acked: 1 });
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
    outboxFile("pending.json", { eventId: "e-retry", factoryId: "f1", kind: "report", summary: "Must survive flush crash" }, 90),
  ];
  const exec = scanExec(() => files, ackedBatches);
  const ingestor = ingestorOn(exec, gate);

  // First scan: flush throws -> ZERO acks, file stays on disk, dedupeKey NOT poisoned.
  const first = await ingestor.scanOnce();
  expect(first).toEqual({ scanned: 1, ingested: 0, duplicates: 0, quarantined: 0, failed: 1, acked: 0 });
  expect(ackedBatches).toEqual([]);
  expect(getFlushCount()).toBe(1);

  // Second scan: flush succeeds -> now acked once.
  failFlush = false;
  const second = await ingestor.scanOnce();
  expect(second).toEqual({ scanned: 1, ingested: 1, duplicates: 0, quarantined: 0, failed: 0, acked: 1 });
  expect(ackedBatches).toEqual([["pending.json"]]);
  expect(getFlushCount()).toBe(2);
});

test("does not ack unconfirmed L2 items dropped by flush and honors persistent isDuplicate", async () => {
  const { gate } = fakeGate({ dropL2: true });
  const ackedBatches: string[][] = [];
  const files = [
    outboxFile("l2.json", { eventId: "e-l2", factoryId: "f1", kind: "blocked", summary: "Needs human" }),
    outboxFile("seen.json", { eventId: "e-seen", factoryId: "f1", kind: "report", summary: "Already in hub_inbox before restart" }, 90),
  ];
  const exec = scanExec(() => files, ackedBatches);
  const ingestor = ingestorOn(exec, gate, {
    isDuplicate: (key) => key === "outbox:f1:e-seen",
  });
  const summary = await ingestor.scanOnce();
  expect(summary).toEqual({ scanned: 2, ingested: 0, duplicates: 1, quarantined: 0, failed: 1, acked: 1 });
  expect(ackedBatches).toEqual([["seen.json"]]);
});

test("deduplicates same-scan duplicate outbox envelopes after flush confirmation", async () => {
  let failFlush = true;
  const { gate, ingested } = fakeGate({ throwOnFlush: () => failFlush });
  const ackedBatches: string[][] = [];
  const files = [
    outboxFile("a.json", { eventId: "e-dup", factoryId: "f1", kind: "report", summary: "First" }, 70),
    outboxFile("b.json", { eventId: "e-dup", factoryId: "f1", kind: "report", summary: "Second" }, 71),
  ];
  const exec = scanExec(() => files, ackedBatches);
  const ingestor = ingestorOn(exec, gate);

  // Flush failure leaves BOTH files unacked.
  const first = await ingestor.scanOnce();
  expect(first).toEqual({ scanned: 2, ingested: 0, duplicates: 0, quarantined: 0, failed: 2, acked: 0 });
  expect(ackedBatches).toEqual([]);
  expect(ingested).toHaveLength(1);
  expect(ingested[0]?.summary).toBe("First");

  // Retry succeeds: first is ingested, second is counted as duplicate, both acked.
  failFlush = false;
  const second = await ingestor.scanOnce();
  expect(second).toEqual({ scanned: 2, ingested: 1, duplicates: 1, quarantined: 0, failed: 0, acked: 2 });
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
  const files = [
    outboxFile(
      "decision-405.json",
      {
        eventId: "evt-405",
        cardId: "card-405",
        factoryId: "f1",
        kind: "decision",
        summary: "Ship v0.5?",
        bundleId: "bundle-405",
        prRef: "org/repo#405",
      },
      180,
    ),
  ];
  const exec = scanExec(() => files, acked);
  const ingestor = ingestorOn(exec, gate);
  const summary = await ingestor.scanOnce();
  expect(summary).toEqual({ scanned: 1, ingested: 1, duplicates: 0, quarantined: 0, failed: 0, acked: 1 });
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
