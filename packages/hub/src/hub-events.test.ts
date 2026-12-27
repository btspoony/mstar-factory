import { describe, expect, it } from "vitest";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import { createBus } from "./bus.js";
import {
  acknowledgeOutboxCard,
  appendChiefMessage,
  appendOutboxCard,
  claimNextInboxEvent,
  completeInboxEvent,
  createAttentionGate,
  createSessionScheduler,
  deleteTrackedDispatch,
  enqueueInboxEvent,
  ensureHubEventSchema,
  failInboxEvent,
  hasInboxDedupeKey,
  L2_MAX_CHARS,
  listChiefMessages,
  listInboxEvents,
  listTrackedDispatches,
  listUnacknowledgedOutboxCards,
  markOutboxDelivered,
  readOutboxFromCursor,
  reclaimExpiredInboxClaims,
  releaseInboxEvent,
  upsertTrackedDispatch,
  type AttentionEventInput,
  type EnqueueInboxEventInput,
  type OutboxOption,
} from "./hub-events.js";

function memoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  ensureHubEventSchema(db);
  return db;
}

function withDb(run: (db: LeaseDb) => void): void {
  const db = memoryDb();
  try {
    run(db);
  } finally {
    db.close();
  }
}

function enqueue(db: LeaseDb, overrides: Partial<EnqueueInboxEventInput> = {}) {
  return enqueueInboxEvent(db, {
    dedupeKey: "key-1",
    sessionKey: "s-1",
    source: "worker",
    eventType: "step",
    tier: "L1",
    payload: null,
    now: 1_000,
    ...overrides,
  });
}

function event(db: LeaseDb, overrides: Partial<EnqueueInboxEventInput> = {}) {
  return enqueue(db, overrides).event;
}

function deferred<T = void>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe("hub event schema and inbox", () => {
  it("keeps schema creation idempotent, enqueues idempotently by dedupeKey, and reports key existence", () => {
    withDb((db) => {
      ensureHubEventSchema(db);
      expect(hasInboxDedupeKey(db, "missing")).toBe(false);
      const first = enqueue(db, {
        eventId: "evt-fixed-1",
        dedupeKey: "dedupe-1",
        factoryId: "factory-1",
        eventType: "task.done",
        payload: { step: 1 },
        now: 1_000,
      });
      const second = enqueue(db, {
        eventId: "evt-fixed-2",
        dedupeKey: "dedupe-1",
        factoryId: "factory-1",
        eventType: "task.done",
        payload: { step: 2 },
        now: 2_000,
      });

      expect(first.outcome).toBe("enqueued");
      expect(second.outcome).toBe("duplicate");
      expect(second.event).toEqual(first.event);
      expect(JSON.parse(second.event.payloadJson)).toEqual({ step: 1 });
      expect(hasInboxDedupeKey(db, "dedupe-1")).toBe(true);
      expect(hasInboxDedupeKey(db, "other-key")).toBe(false);
      expect(listInboxEvents(db)).toHaveLength(1);
    });
  });

  it("claims newest pending event per session atomically and completes only with matching token", () => {
    withDb((db) => {
      const a1 = event(db, { dedupeKey: "a-1", sessionKey: "session-a", payload: { n: 1 }, now: 1_000 });
      const a2 = event(db, { dedupeKey: "a-2", sessionKey: "session-a", payload: { n: 2 }, now: 2_000 });
      event(db, { dedupeKey: "b-1", sessionKey: "session-b", payload: { n: 1 }, now: 500 });

      const claimed = claimNextInboxEvent(db, { sessionKey: "session-a", now: 3_000, leaseMs: 5_000 });
      expect(claimed).not.toBeNull();
      expect(claimed?.eventId).toBe(a2.eventId);
      expect(claimed?.attempts).toBe(1);
      expect(claimed?.claimExpiresAt).toBe(8_000);
      expect(claimed?.status).toBe("claimed");

      // Wrong token cannot complete the claimed row.
      expect(completeInboxEvent(db, a2.eventId, "wrong-token", 3_500)).toBe(false);
      // Matching token transitions claimed -> done once.
      expect(completeInboxEvent(db, a2.eventId, claimed!.claimToken!, 4_000)).toBe(true);
      expect(completeInboxEvent(db, a2.eventId, claimed!.claimToken!, 4_500)).toBe(false);

      expect(claimNextInboxEvent(db, { sessionKey: "session-a", now: 5_000 })?.eventId).toBe(a1.eventId);
      expect(listInboxEvents(db, { status: "done", sessionKey: "session-a" })).toHaveLength(1);
      expect(listInboxEvents(db, { status: "pending", sessionKey: "session-b" })).toHaveLength(1);
    });
  });

  it("reclaims expired claims on claimNextInboxEvent and restart recovery, retiring exhausted attempts", () => {
    withDb((db) => {
      const evt = event(db, { dedupeKey: "expire-1", eventType: "job", now: 1_000 });

      const c1 = claimNextInboxEvent(db, { now: 1_000, leaseMs: 500, maxAttempts: 2 });
      expect(c1?.attempts).toBe(1);

      // Still leased at t=1499.
      expect(claimNextInboxEvent(db, { now: 1_499, leaseMs: 500, maxAttempts: 2 })).toBeNull();

      // Restart recovery resets expired row to pending.
      expect(reclaimExpiredInboxClaims(db, 1_500, 2)).toBe(1);
      expect(listInboxEvents(db)[0]).toMatchObject({
        eventId: evt.eventId,
        status: "pending",
        claimToken: null,
        claimExpiresAt: null,
        attempts: 1,
      });

      // Second claim uses attempt 2.
      const c2 = claimNextInboxEvent(db, { now: 2_000, leaseMs: 500, maxAttempts: 2 });
      expect(c2?.attempts).toBe(2);

      // Stale token from c1 cannot complete or fail c2.
      expect(completeInboxEvent(db, evt.eventId, c1!.claimToken!, 2_100)).toBe(false);
      expect(failInboxEvent(db, evt.eventId, c1!.claimToken!, { error: "stale", maxAttempts: 2 })).toBeNull();

      // Once c2 expires with attempts >= maxAttempts, recovery marks it dead.
      expect(reclaimExpiredInboxClaims(db, 2_500, 2)).toBe(1);
      expect(listInboxEvents(db)[0]).toMatchObject({
        eventId: evt.eventId,
        status: "dead",
        claimToken: null,
        claimExpiresAt: null,
        attempts: 2,
      });
      expect(claimNextInboxEvent(db, { now: 3_000, leaseMs: 500, maxAttempts: 2 })).toBeNull();
    });

    withDb((db) => {
      const healthy = event(db, { dedupeKey: "healthy", eventType: "job", now: 1_000 });
      const poison = event(db, { dedupeKey: "poison", eventType: "job", now: 1_100 });

      // Newest eligible event (the poison) is claimed first.
      const c1 = claimNextInboxEvent(db, { now: 1_000, leaseMs: 100, maxAttempts: 1 });
      expect(c1?.eventId).toBe(poison.eventId);

      // Next claim retires expired poison event (attempts=1 >= maxAttempts=1) and claims healthy.
      const c2 = claimNextInboxEvent(db, { now: 1_200, leaseMs: 100, maxAttempts: 1 });
      expect(c2?.eventId).toBe(healthy.eventId);
      expect(listInboxEvents(db, { status: "dead" }).map((e) => e.eventId)).toEqual([poison.eventId]);
    });
  });

  it("returns failed events to pending until maxAttempts, then marks them dead", () => {
    withDb((db) => {
      const evt = event(db, { dedupeKey: "fail-1", eventType: "job", tier: "L2", payload: { x: 1 } });

      const c1 = claimNextInboxEvent(db, { now: 1_000, maxAttempts: 2 });
      expect(
        failInboxEvent(db, evt.eventId, c1!.claimToken!, {
          error: "transient timeout",
          maxAttempts: 2,
          now: 1_200,
        }),
      ).toMatchObject({
        status: "pending",
        attempts: 1,
        claimToken: null,
        lastError: "transient timeout",
      });

      const c2 = claimNextInboxEvent(db, { now: 2_000, maxAttempts: 2 });
      expect(
        failInboxEvent(db, evt.eventId, c2!.claimToken!, {
          error: "permanent failure",
          maxAttempts: 2,
          now: 2_200,
        }),
      ).toMatchObject({
        status: "dead",
        attempts: 2,
        claimToken: null,
        lastError: "permanent failure",
      });
      expect(claimNextInboxEvent(db, { now: 3_000, maxAttempts: 2 })).toBeNull();
    });
  });

  it("releaseInboxEvent returns a claimed event to pending without incrementing attempts", () => {
    withDb((db) => {
      const evt = event(db, {
        dedupeKey: "release-1",
        factoryId: "factory-1",
        eventType: "decision.required",
        tier: "L2",
        payload: { summary: "Deferred during takeover" },
      });
      const claimed = claimNextInboxEvent(db, { now: 1_000, leaseMs: 5_000 });
      expect(claimed?.eventId).toBe(evt.eventId);
      expect(claimed?.attempts).toBe(1);
      expect(releaseInboxEvent(db, evt.eventId, claimed!.claimToken!, 1_100)).toBe(true);
      expect(releaseInboxEvent(db, evt.eventId, "stale-token", 1_200)).toBe(false);
      expect(listInboxEvents(db)[0]).toMatchObject({
        eventId: evt.eventId,
        status: "pending",
        claimToken: null,
        claimExpiresAt: null,
        attempts: 1,
      });
      const reclaimed = claimNextInboxEvent(db, { now: 2_000, leaseMs: 5_000 });
      expect(reclaimed?.eventId).toBe(evt.eventId);
      expect(reclaimed?.attempts).toBe(2);
    });
  });

  it("filters inbox events and limit-windows the newest rows while claiming newest eligible event first", () => {
    withDb((db) => {
      enqueue(db, { dedupeKey: "f1-l1", factoryId: "factory-1", eventType: "e", now: 1_000 });
      enqueue(db, { dedupeKey: "f1-l2", factoryId: "factory-1", eventType: "e", tier: "L2", now: 2_000 });
      enqueue(db, { dedupeKey: "f2-l2", factoryId: "factory-2", eventType: "e", tier: "L2", now: 3_000 });

      expect(listInboxEvents(db, { factoryId: "factory-1", tier: "L2" })).toHaveLength(1);
      // A limit selects the newest window and keeps chronological order inside it.
      expect(listInboxEvents(db, { limit: 2 }).map((row) => row.dedupeKey)).toEqual([
        "f1-l2",
        "f2-l2",
      ]);
      expect(listInboxEvents(db).map((row) => row.dedupeKey)).toEqual([
        "f1-l1",
        "f1-l2",
        "f2-l2",
      ]);
    });

    withDb((db) => {
      for (let index = 1; index <= 4; index += 1) {
        enqueue(db, { dedupeKey: `window-${index}`, payload: { index }, now: index * 1_000 });
      }
      expect(claimNextInboxEvent(db, { now: 10_000, leaseMs: 5_000 })?.dedupeKey).toBe("window-4");
      expect(listInboxEvents(db, { limit: 2 }).map((row) => row.dedupeKey)).toEqual([
        "window-3",
        "window-4",
      ]);
      expect(listInboxEvents(db).map((row) => row.dedupeKey)).toEqual([
        "window-1",
        "window-2",
        "window-3",
        "window-4",
      ]);
    });
  });
});

describe("hub chief messages", () => {
  it("keeps the chief message schema idempotent and appends every role in ascending sequence order", () => {
    withDb((db) => {
      ensureHubEventSchema(db);
      ensureHubEventSchema(db);
      expect(listChiefMessages(db)).toEqual([]);
      const roles = ["human", "foreman", "turn-failed"] as const;
      const messages = roles.map((role, index) =>
        appendChiefMessage(db, {
          role,
          text: role === "turn-failed" ? "" : `role-${role}`,
          occurredAt: `2026-12-26T00:00:0${index + 1}.000Z`,
        }),
      );
      expect(messages[0]!.sequence).toBeGreaterThan(0);
      expect(messages[0]!.sequence).toBeLessThan(messages[1]!.sequence);
      expect(messages[1]!.sequence).toBeLessThan(messages[2]!.sequence);
      expect(listChiefMessages(db)).toEqual(messages);
      expect(listChiefMessages(db).map((entry) => entry.role)).toEqual([...roles]);
    });
  });
});

describe("hub tracked dispatches", () => {
  it("persists, upserts and deletes tracked dispatch rows", () => {
    withDb((db) => {
      upsertTrackedDispatch(db, {
        dispatchId: "o1/c1/1",
        factoryId: "factory-1",
        worktreeHandle: "wt-1",
        workerAddress: "local/t1",
        now: 1_000,
      });
      upsertTrackedDispatch(db, {
        dispatchId: "o1/c1/2",
        factoryId: "factory-1",
        worktreeHandle: "wt-2",
        now: 2_000,
      });
      expect(listTrackedDispatches(db)).toEqual([
        {
          dispatchId: "o1/c1/1",
          factoryId: "factory-1",
          worktreeHandle: "wt-1",
          workerAddress: "local/t1",
          createdAt: 1_000,
        },
        {
          dispatchId: "o1/c1/2",
          factoryId: "factory-1",
          worktreeHandle: "wt-2",
          workerAddress: null,
          createdAt: 2_000,
        },
      ]);

      const updated = upsertTrackedDispatch(db, {
        dispatchId: "o1/c1/1",
        factoryId: "factory-1",
        worktreeHandle: "wt-1b",
        workerAddress: null,
        now: 3_000,
      });
      expect(updated).toEqual({
        dispatchId: "o1/c1/1",
        factoryId: "factory-1",
        worktreeHandle: "wt-1b",
        workerAddress: null,
        createdAt: 1_000,
      });
      expect(listTrackedDispatches(db)[0]).toEqual(updated);

      expect(deleteTrackedDispatch(db, "o1/c1/1")).toBe(true);
      expect(deleteTrackedDispatch(db, "o1/c1/1")).toBe(false);
      expect(listTrackedDispatches(db).map((row) => row.dispatchId)).toEqual(["o1/c1/2"]);
    });
  });
});

describe("hub outbox and L2 invariants", () => {
  it("appends idempotently by cardId and delivers strictly monotonically from cursor", () => {
    withDb((db) => {
      const r1 = appendOutboxCard(db, {
        cardId: "card-1",
        factoryId: "factory-1",
        tier: "L2",
        conclusion: "Approve deploy to staging",
        deliverableRef: "pr-42",
        body: "All checks green.",
        options: [
          { id: "approve", label: "Approve", action: "deploy", risk: "low" },
          { id: "hold", label: "Hold", reversibleAlternative: "Keep current build" },
        ],
        now: 1_000,
      });
      const dup = appendOutboxCard(db, {
        cardId: "card-1",
        factoryId: "factory-1",
        tier: "L2",
        conclusion: "Different text ignored",
        body: "Ignored",
        now: 2_000,
      });
      const r2 = appendOutboxCard(db, {
        cardId: "card-2",
        tier: "L1",
        conclusion: "Build finished",
        body: "Artifact uploaded.",
        now: 3_000,
      });

      expect(r1.ok && r1.outcome).toBe("appended");
      expect(dup.ok && dup.outcome).toBe("duplicate");
      expect(r1.ok && dup.ok && dup.card.seq === r1.card.seq).toBe(true);
      expect(r2.ok && r2.outcome).toBe("appended");

      const firstBatch = readOutboxFromCursor(db, 0);
      expect(firstBatch).toHaveLength(2);
      expect(firstBatch[0]!.seq).toBeLessThan(firstBatch[1]!.seq);
      expect(readOutboxFromCursor(db, firstBatch[0]!.seq).map((c) => c.cardId)).toEqual(["card-2"]);

      expect(markOutboxDelivered(db, firstBatch[0]!.seq, 4_000)).toBe(true);
      expect(markOutboxDelivered(db, firstBatch[0]!.seq, 4_100)).toBe(false);
      expect(acknowledgeOutboxCard(db, "card-1", 5_000)).toBe(true);
      expect(acknowledgeOutboxCard(db, "card-1", 5_100)).toBe(false);

      const updated = readOutboxFromCursor(db, 0)[0]!;
      expect(updated.status).toBe("acknowledged");
      expect(updated.deliveredAt).toBe(new Date(4_000).toISOString());
      expect(updated.acknowledgedAt).toBe(new Date(5_000).toISOString());
    });
  });

  it("enforces the L2 Unicode code-point cap, non-empty conclusion, and no preselected options", () => {
    withDb((db) => {
      const exact450Emoji = "🚀".repeat(L2_MAX_CHARS);
      const over451Emoji = "🚀".repeat(L2_MAX_CHARS + 1);
      // Verify surrogate pair length > 450 while code-point length === 450.
      expect(exact450Emoji.length).toBe(L2_MAX_CHARS * 2);

      const ok = appendOutboxCard(db, {
        cardId: "l2-exact",
        tier: "L2",
        conclusion: "Unicode boundary passes",
        body: exact450Emoji,
      });
      expect(ok.ok).toBe(true);
      expect(
        appendOutboxCard(db, {
          cardId: "l2-over",
          tier: "L2",
          conclusion: "Unicode boundary fails",
          body: over451Emoji,
        }),
      ).toEqual({ ok: false, code: "L2_BODY_TOO_LONG" });
      expect(readOutboxFromCursor(db, 0).map((c) => c.cardId)).toEqual(["l2-exact"]);
    });

    withDb((db) => {
      expect(
        appendOutboxCard(db, {
          cardId: "l2-empty-conclusion",
          tier: "L2",
          conclusion: "   ",
          body: "Needs decision",
        }),
      ).toEqual({ ok: false, code: "L2_CONCLUSION_REQUIRED" });
      expect(readOutboxFromCursor(db, 0)).toHaveLength(0);

      for (const flag of ["preselected", "default", "selected"] as const) {
        const option = { id: flag, label: flag, [flag]: true } as unknown as OutboxOption;
        expect(
          appendOutboxCard(db, {
            cardId: `p-${flag}`,
            tier: "L2",
            conclusion: "Choose one",
            body: "No default allowed",
            options: [option],
          }),
        ).toEqual({ ok: false, code: "L2_PRESELECTION_FORBIDDEN" });
      }
      expect(readOutboxFromCursor(db, 0)).toHaveLength(0);
    });
  });

  it("reads outbox cards forward from a cursor with an ascending limit and windows unacknowledged cards newest-first", () => {
    withDb((db) => {
      for (let index = 1; index <= 5; index += 1) {
        appendOutboxCard(db, {
          cardId: `cursor-${index}`,
          tier: "L2",
          conclusion: `Decision ${index}`,
          body: `Body ${index}`,
          now: index * 1_000,
        });
      }
      const firstPage = readOutboxFromCursor(db, 0, 2);
      expect(firstPage.map((card) => card.cardId)).toEqual(["cursor-1", "cursor-2"]);
      const secondPage = readOutboxFromCursor(db, firstPage[1]!.seq, 2);
      expect(secondPage.map((card) => card.cardId)).toEqual(["cursor-3", "cursor-4"]);
      const lastPage = readOutboxFromCursor(db, secondPage[1]!.seq, 2);
      expect(lastPage.map((card) => card.cardId)).toEqual(["cursor-5"]);
      expect(readOutboxFromCursor(db, lastPage[0]!.seq, 2)).toEqual([]);

      // listUnacknowledgedOutboxCards keeps the latest window, oldest-first within it.
      expect(listUnacknowledgedOutboxCards(db, 2).map((card) => card.cardId)).toEqual([
        "cursor-4",
        "cursor-5",
      ]);
      expect(acknowledgeOutboxCard(db, "cursor-5", 6_000)).toBe(true);
      expect(listUnacknowledgedOutboxCards(db, 2).map((card) => card.cardId)).toEqual([
        "cursor-3",
        "cursor-4",
      ]);
      expect(listUnacknowledgedOutboxCards(db).map((card) => card.cardId)).toEqual([
        "cursor-1",
        "cursor-2",
        "cursor-3",
        "cursor-4",
      ]);
    });
  });

  it("persists bundle_id on hub_outbox and migrates legacy tables idempotently", () => {
    withDb((db) => {
      const appended = appendOutboxCard(db, {
        cardId: "card-bundle",
        factoryId: "factory-1",
        tier: "L2",
        conclusion: "Ship v0.5?",
        deliverableRef: "org/repo#405",
        bundleId: "bundle-405",
        body: "Review bundle attached.",
        now: 1_000,
      });
      expect(appended.ok && appended.card.bundleId).toBe("bundle-405");
      const listed = listUnacknowledgedOutboxCards(db);
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        cardId: "card-bundle",
        deliverableRef: "org/repo#405",
        bundleId: "bundle-405",
      });
    });

    // Legacy table without bundle_id: ensureHubEventSchema migrates and is idempotent.
    const legacy = openStore(":memory:");
    const legacyDb: LeaseDb = { path: ":memory:", connection: legacy, close: () => legacy.close() };
    try {
      legacy.exec(`
        CREATE TABLE hub_outbox (
          seq              INTEGER PRIMARY KEY AUTOINCREMENT,
          card_id          TEXT NOT NULL UNIQUE,
          factory_id       TEXT,
          tier             TEXT NOT NULL CHECK (tier IN ('L0','L1','L2')),
          conclusion       TEXT NOT NULL,
          deliverable_ref  TEXT,
          body             TEXT NOT NULL,
          options_json     TEXT,
          status           TEXT NOT NULL CHECK (status IN ('pending','delivered','acknowledged')) DEFAULT 'pending',
          created_at       TEXT NOT NULL,
          delivered_at     TEXT,
          acknowledged_at  TEXT
        );
        INSERT INTO hub_outbox (card_id, tier, conclusion, body, status, created_at)
        VALUES ('legacy-card', 'L2', 'Legacy decision', 'Old body', 'pending', '2026-01-01T00:00:00.000Z');
      `);
      ensureHubEventSchema(legacyDb);
      ensureHubEventSchema(legacyDb);
      const columns = legacy.prepare("PRAGMA table_info(hub_outbox)").all() as unknown as readonly {
        readonly name: string;
      }[];
      expect(columns.filter((column) => column.name === "bundle_id")).toHaveLength(1);
      expect(readOutboxFromCursor(legacyDb, 0)).toMatchObject([
        { cardId: "legacy-card", bundleId: null, conclusion: "Legacy decision" },
      ]);
      const appended = appendOutboxCard(legacyDb, {
        cardId: "card-after-migration",
        tier: "L2",
        conclusion: "New decision",
        bundleId: "bundle-new",
        body: "New body",
        now: 2_000,
      });
      expect(appended.ok && appended.card.bundleId).toBe("bundle-new");
    } finally {
      legacyDb.close();
    }
  });
});

describe("zero-LLM attention gate", () => {
  const base = { sessionKey: "s-1", factoryId: "f-1", source: "worker" } as const;
  type IngestInput = Omit<AttentionEventInput, "sessionKey" | "factoryId" | "source"> & {
    readonly source?: string;
  };

  it("filters title/spinner/heartbeat churn as L0 Canvas projections with zero model calls", () => {
    const bus = createBus();
    const canvasEvents: { factoryId: string; nodeKey: string; state: string }[] = [];
    const inboxEvents: { tier: string; sessionKey: string }[] = [];
    const outboxEvents: { seq: number; cardId: string; tier: string }[] = [];
    bus.on("canvas.state", (event) =>
      canvasEvents.push({ factoryId: event.factoryId, nodeKey: event.nodeKey, state: event.state }),
    );
    bus.on("hub.inbox", (event) =>
      inboxEvents.push({ tier: event.tier, sessionKey: event.sessionKey }),
    );
    bus.on("hub.outbox", (event) =>
      outboxEvents.push({ seq: event.seq, cardId: event.cardId, tier: event.tier }),
    );

    let nowMs = 1_000;
    const gate = createAttentionGate({
      bus,
      cooldownMs: 5_000,
      batchWindowMs: 2_000,
      now: () => nowMs,
    });
    const ingest = (overrides: IngestInput) => gate.ingest({ ...base, ...overrides });

    // Churn events (title, spinner, heartbeat, ANSI spinner text) stay L0 and coalesce in cooldown.
    const churnCases: readonly [IngestInput, "projected" | "coalesced"][] = [
      [{ nodeKey: "w-1", source: "pty", eventType: "terminal.title", summary: "⠋ building" }, "projected"],
      [{ nodeKey: "w-1", source: "pty", eventType: "output", text: "\u001b[2K⠙" }, "coalesced"],
      [{ nodeKey: "w-1", eventType: "worker.heartbeat", summary: "alive" }, "coalesced"],
    ];
    for (const [input, disposition] of churnCases) {
      const result = ingest(input);
      expect(result.tier).toBe("L0");
      expect(result.disposition).toBe(disposition);
    }
    expect(canvasEvents).toHaveLength(1);
    expect(inboxEvents).toHaveLength(0);

    // L1 feed event & coalesced duplicate.
    ingest({ eventType: "task.completed", summary: "Unit tests passed" });
    expect(ingest({ eventType: "task.completed", summary: "Unit tests passed" }).disposition).toBe(
      "coalesced",
    );

    // L2 interrupt event.
    ingest({
      cardId: "card-auth-1",
      eventType: "approval.required",
      summary: "Deploy confirmation needed",
    });

    // QC W-1: hub.inbox must NOT fire during ingest() before flush().
    expect(inboxEvents).toHaveLength(0);

    // Rejected L2 card in no-DB mode must NOT enter l2Interrupts or emit hub.outbox.
    ingest({
      cardId: "card-nodb-rejected",
      eventType: "decision.required",
      summary: "Rejected preselection",
      options: [{ id: "a", label: "A", preselected: true } as unknown as OutboxOption],
    });

    expect(gate.readyToFlush(nowMs + 1_000)).toBe(false);
    expect(gate.readyToFlush(nowMs + 2_000)).toBe(true);

    nowMs += 2_000;
    const flushed = gate.flush(nowMs);
    expect(flushed.l0Projections).toHaveLength(1);
    expect(flushed.l0Projections[0]?.count).toBe(3);
    expect(flushed.l1Feed).toHaveLength(1);
    expect(flushed.l1Feed[0]?.count).toBe(2);
    expect(flushed.l2Interrupts).toHaveLength(1);
    expect(flushed.l2Interrupts[0]?.cardId).toBe("card-auth-1");
    expect(flushed.suppressedCount).toBe(2);
    expect(inboxEvents).toHaveLength(2);
    expect(outboxEvents).toEqual([{ seq: 1, cardId: "card-auth-1", tier: "L2" }]);

    // After flush, identical L1 event inside cooldownMs is suppressed.
    nowMs += 1_000;
    expect(ingest({ eventType: "task.completed", summary: "Unit tests passed" }).disposition).toBe(
      "suppressed",
    );

    // After cooldown expires, identical L1 event queues again.
    nowMs += 5_000;
    expect(ingest({ eventType: "task.completed", summary: "Unit tests passed" }).disposition).toBe(
      "queued",
    );

    expect(gate.stats()).toMatchObject({
      received: 9,
      l0: 3,
      l1: 4,
      l2: 2,
      modelCalls: 0,
    });
  });

  it("durably persists L1/L2 events to hub_inbox and L2 cards to hub_outbox when getDb resolves a store", () => {
    const bus = createBus();
    const outboxEvents: { seq: number; cardId: string; tier: string }[] = [];
    bus.on("hub.outbox", (event) =>
      outboxEvents.push({ seq: event.seq, cardId: event.cardId, tier: event.tier }),
    );
    let currentDb: LeaseDb | null = null;
    let nowMs = 1_000;
    const gate = createAttentionGate({
      bus,
      getDb: () => currentDb,
      cooldownMs: 5_000,
      batchWindowMs: 1_000,
      now: () => nowMs,
    });

    // Before db is mounted, flush remains pure in-memory without throwing.
    gate.ingest({
      sessionKey: "s-pre",
      factoryId: "f-pre",
      source: "worker",
      eventType: "task.completed",
      summary: "Pre-mount event",
    });
    gate.flush(nowMs + 1_000);

    const db = memoryDb();
    try {
      currentDb = db;
      nowMs = 10_000;
      const longSummary = "⚠️".repeat(L2_MAX_CHARS + 20);
      gate.ingest({
        ...base,
        eventType: "task.completed",
        summary: "Tests green",
        payload: { passed: 12 },
      });
      gate.ingest({
        ...base,
        cardId: "card-persist-1",
        eventType: "approval.required",
        summary: longSummary,
        deliverableRef: "pr-99",
      });
      gate.ingest({
        ...base,
        cardId: "card-rejected",
        eventType: "decision.required",
        summary: "Should be rejected for preselection",
        options: [{ id: "a", label: "A", preselected: true } as unknown as OutboxOption],
      });

      const flushed = gate.flush(nowMs + 1_000);
      expect(flushed.l1Feed).toHaveLength(1);
      // Rejected card must NOT enter l2Interrupts or emit hub.outbox.
      expect(flushed.l2Interrupts.map((item) => item.cardId)).toEqual(["card-persist-1"]);

      const inboxRows = listInboxEvents(db);
      expect(inboxRows).toHaveLength(2);
      expect(inboxRows.find((r) => r.eventType === "decision.required")).toBeUndefined();
      expect(inboxRows.find((r) => r.eventType === "task.completed")).toMatchObject({
        tier: "L1",
        factoryId: "f-1",
        sessionKey: "s-1",
        status: "pending",
      });
      expect(JSON.parse(inboxRows.find((r) => r.eventType === "task.completed")!.payloadJson)).toEqual({
        passed: 12,
        summary: "Tests green",
        count: 1,
        firstAt: 10_000,
        lastAt: 10_000,
      });

      const outboxRows = readOutboxFromCursor(db, 0);
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]).toMatchObject({
        cardId: "card-persist-1",
        factoryId: "f-1",
        tier: "L2",
        deliverableRef: "pr-99",
        status: "pending",
      });
      expect(Array.from(outboxRows[0]!.body)).toHaveLength(L2_MAX_CHARS);
      expect(outboxEvents).toEqual([
        { seq: outboxRows[0]!.seq, cardId: "card-persist-1", tier: "L2" },
      ]);
    } finally {
      db.close();
    }
  });

  it("persistInbox retains summary alongside an object payload", () => {
    withDb((db) => {
      const gate = createAttentionGate({ db, cooldownMs: 0, batchWindowMs: 0, now: () => 1_000 });
      const input: AttentionEventInput = {
        ...base,
        cardId: "card-summary-1",
        eventType: "decision.required",
        summary: "Ship v0.4?",
        payload: { ticket: "REL-1", nested: { ok: true } },
        options: [{ id: "yes", label: "Ship" }],
        at: 1_000,
      };
      gate.ingest(input);
      const flushed = gate.flush(1_000);
      expect(flushed.l2Interrupts.map((item) => item.cardId)).toEqual(["card-summary-1"]);
      const row = listInboxEvents(db)[0];
      expect(row?.tier).toBe("L2");
      expect(JSON.parse(row!.payloadJson)).toEqual({
        ticket: "REL-1",
        nested: { ok: true },
        summary: "Ship v0.4?",
        count: 1,
        firstAt: 1_000,
        lastAt: 1_000,
      });
      expect(readOutboxFromCursor(db, 0)[0]).toMatchObject({
        cardId: "card-summary-1",
        conclusion: "Ship v0.4?",
        bundleId: null,
      });
    });
  });
});

describe("single per-session scheduler", () => {
  it("serializes jobs within one sessionKey and runs distinct sessionKeys in parallel", async () => {
    const scheduler = createSessionScheduler();
    const order: string[] = [];
    let sessionAActive = 0;
    let sessionAMaxActive = 0;
    let globalMaxActive = 0;

    const a1Gate = deferred();
    const b1Gate = deferred();

    const pA1 = scheduler.schedule("session-a", async () => {
      sessionAActive += 1;
      sessionAMaxActive = Math.max(sessionAMaxActive, sessionAActive);
      globalMaxActive = Math.max(globalMaxActive, scheduler.inFlight());
      order.push("a1-start");
      await a1Gate.promise;
      order.push("a1-end");
      sessionAActive -= 1;
      return "a1";
    });
    const pA2 = scheduler.schedule("session-a", async () => {
      sessionAActive += 1;
      sessionAMaxActive = Math.max(sessionAMaxActive, sessionAActive);
      globalMaxActive = Math.max(globalMaxActive, scheduler.inFlight());
      order.push("a2-start");
      order.push("a2-end");
      sessionAActive -= 1;
      return "a2";
    });
    const pB1 = scheduler.schedule("session-b", async () => {
      globalMaxActive = Math.max(globalMaxActive, scheduler.inFlight());
      order.push("b1-start");
      await b1Gate.promise;
      order.push("b1-end");
      return "b1";
    });

    // Wait one tick so a1 and b1 enter execution.
    await Promise.resolve();
    await Promise.resolve();

    expect(scheduler.inFlight()).toBe(2);
    expect(order).toContain("a1-start");
    expect(order).toContain("b1-start");
    expect(order).not.toContain("a2-start");

    b1Gate.resolve(undefined);
    a1Gate.resolve(undefined);

    expect(await Promise.all([pA1, pA2, pB1])).toEqual(["a1", "a2", "b1"]);
    await scheduler.drain();

    expect(sessionAMaxActive).toBe(1);
    expect(globalMaxActive).toBe(2);
    expect(order.indexOf("a1-end")).toBeLessThan(order.indexOf("a2-start"));
    expect(scheduler.inFlight()).toBe(0);

    const failing = scheduler.schedule("session-x", async () => {
      throw new Error("boom");
    });
    const afterFailure = scheduler.schedule("session-x", async () => "recovered");
    const otherSession = scheduler.schedule("session-y", async () => "healthy");

    await expect(failing).rejects.toThrow("boom");
    expect(await afterFailure).toBe("recovered");
    expect(await otherSession).toBe("healthy");
    await scheduler.drain();
    expect(scheduler.inFlight()).toBe(0);
  });
});
