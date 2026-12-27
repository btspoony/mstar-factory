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
  type OutboxOption,
} from "./hub-events.js";

function memoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  ensureHubEventSchema(db);
  return db;
}

describe("hub event schema and inbox", () => {
  it("keeps schema creation idempotent", () => {
    const db = memoryDb();
    try {
      ensureHubEventSchema(db);
      const enqueued = enqueueInboxEvent(db, {
        dedupeKey: "k-1",
        sessionKey: "s-1",
        source: "worker",
        eventType: "worker.started",
        tier: "L1",
        payload: { ok: true },
        now: 1_000,
      });
      expect(enqueued.outcome).toBe("enqueued");
      expect(listInboxEvents(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("enqueues idempotently by dedupeKey", () => {
    const db = memoryDb();
    try {
      const first = enqueueInboxEvent(db, {
        eventId: "evt-fixed-1",
        dedupeKey: "dedupe-1",
        sessionKey: "s-1",
        factoryId: "factory-1",
        source: "worker",
        eventType: "task.done",
        tier: "L1",
        payload: { step: 1 },
        now: 1_000,
      });
      const second = enqueueInboxEvent(db, {
        eventId: "evt-fixed-2",
        dedupeKey: "dedupe-1",
        sessionKey: "s-1",
        factoryId: "factory-1",
        source: "worker",
        eventType: "task.done",
        tier: "L1",
        payload: { step: 2 },
        now: 2_000,
      });

      expect(first.outcome).toBe("enqueued");
      expect(second.outcome).toBe("duplicate");
      expect(second.event).toEqual(first.event);
      expect(JSON.parse(second.event.payloadJson)).toEqual({ step: 1 });
      expect(listInboxEvents(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("claims newest pending event per session atomically and completes only with matching token", () => {
    const db = memoryDb();
    try {
      const a1 = enqueueInboxEvent(db, {
        dedupeKey: "a-1",
        sessionKey: "session-a",
        source: "worker",
        eventType: "step",
        tier: "L1",
        payload: { n: 1 },
        now: 1_000,
      }).event;
      const a2 = enqueueInboxEvent(db, {
        dedupeKey: "a-2",
        sessionKey: "session-a",
        source: "worker",
        eventType: "step",
        tier: "L1",
        payload: { n: 2 },
        now: 2_000,
      }).event;
      enqueueInboxEvent(db, {
        dedupeKey: "b-1",
        sessionKey: "session-b",
        source: "worker",
        eventType: "step",
        tier: "L1",
        payload: { n: 1 },
        now: 500,
      });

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

      const nextClaimed = claimNextInboxEvent(db, { sessionKey: "session-a", now: 5_000 });
      expect(nextClaimed?.eventId).toBe(a1.eventId);
      expect(listInboxEvents(db, { status: "done", sessionKey: "session-a" })).toHaveLength(1);
      expect(listInboxEvents(db, { status: "pending", sessionKey: "session-b" })).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("reclaims expired claims on claimNextInboxEvent and restart recovery, retiring exhausted attempts", () => {
    const db = memoryDb();
    try {
      const evt = enqueueInboxEvent(db, {
        dedupeKey: "expire-1",
        sessionKey: "s-1",
        source: "worker",
        eventType: "job",
        tier: "L1",
        payload: null,
        now: 1_000,
      }).event;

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
    } finally {
      db.close();
    }
  });

  it("returns failed events to pending until maxAttempts, then marks them dead", () => {
    const db = memoryDb();
    try {
      const evt = enqueueInboxEvent(db, {
        dedupeKey: "fail-1",
        sessionKey: "s-1",
        source: "worker",
        eventType: "job",
        tier: "L2",
        payload: { x: 1 },
        now: 1_000,
      }).event;

      const c1 = claimNextInboxEvent(db, { now: 1_000, maxAttempts: 2 });
      const f1 = failInboxEvent(db, evt.eventId, c1!.claimToken!, {
        error: "transient timeout",
        maxAttempts: 2,
        now: 1_200,
      });
      expect(f1).toMatchObject({
        status: "pending",
        attempts: 1,
        claimToken: null,
        lastError: "transient timeout",
      });

      const c2 = claimNextInboxEvent(db, { now: 2_000, maxAttempts: 2 });
      const f2 = failInboxEvent(db, evt.eventId, c2!.claimToken!, {
        error: "permanent failure",
        maxAttempts: 2,
        now: 2_200,
      });
      expect(f2).toMatchObject({
        status: "dead",
        attempts: 2,
        claimToken: null,
        lastError: "permanent failure",
      });
      expect(claimNextInboxEvent(db, { now: 3_000, maxAttempts: 2 })).toBeNull();
    } finally {
      db.close();
    }
  });

  it("auto-retires expired exhausted claims inside claimNextInboxEvent", () => {
    const db = memoryDb();
    try {
      const healthy = enqueueInboxEvent(db, {
        dedupeKey: "healthy",
        sessionKey: "s-1",
        source: "worker",
        eventType: "job",
        tier: "L1",
        payload: null,
        now: 1_000,
      }).event;
      const poison = enqueueInboxEvent(db, {
        dedupeKey: "poison",
        sessionKey: "s-1",
        source: "worker",
        eventType: "job",
        tier: "L1",
        payload: null,
        now: 1_100,
      }).event;

      // Newest eligible event (the poison) is claimed first.
      const c1 = claimNextInboxEvent(db, { now: 1_000, leaseMs: 100, maxAttempts: 1 });
      expect(c1?.eventId).toBe(poison.eventId);

      // Next claim retires expired poison event (attempts=1 >= maxAttempts=1) and claims healthy.
      const c2 = claimNextInboxEvent(db, { now: 1_200, leaseMs: 100, maxAttempts: 1 });
      expect(c2?.eventId).toBe(healthy.eventId);
      expect(listInboxEvents(db, { status: "dead" }).map((e) => e.eventId)).toEqual([poison.eventId]);
    } finally {
      db.close();
    }
  });

  it("releaseInboxEvent returns a claimed event to pending without incrementing attempts", () => {
    const db = memoryDb();
    try {
      const evt = enqueueInboxEvent(db, {
        dedupeKey: "release-1",
        sessionKey: "s-1",
        factoryId: "factory-1",
        source: "worker",
        eventType: "decision.required",
        tier: "L2",
        payload: { summary: "Deferred during takeover" },
        now: 1_000,
      }).event;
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
    } finally {
      db.close();
    }
  });

  it("reports whether a dedupe key already exists in hub_inbox", () => {
    const db = memoryDb();
    try {
      expect(hasInboxDedupeKey(db, "missing")).toBe(false);
      enqueueInboxEvent(db, {
        dedupeKey: "present-key",
        sessionKey: "s-1",
        source: "worker",
        eventType: "task.done",
        tier: "L1",
        payload: {},
      });
      expect(hasInboxDedupeKey(db, "present-key")).toBe(true);
      expect(hasInboxDedupeKey(db, "other-key")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("filters inbox events by factoryId, tier, sessionKey, status, and limit", () => {
    const db = memoryDb();
    try {
      enqueueInboxEvent(db, {
        dedupeKey: "f1-l1",
        sessionKey: "s-1",
        factoryId: "factory-1",
        source: "a",
        eventType: "e",
        tier: "L1",
        payload: null,
        now: 1_000,
      });
      enqueueInboxEvent(db, {
        dedupeKey: "f1-l2",
        sessionKey: "s-1",
        factoryId: "factory-1",
        source: "a",
        eventType: "e",
        tier: "L2",
        payload: null,
        now: 2_000,
      });
      enqueueInboxEvent(db, {
        dedupeKey: "f2-l2",
        sessionKey: "s-2",
        factoryId: "factory-2",
        source: "a",
        eventType: "e",
        tier: "L2",
        payload: null,
        now: 3_000,
      });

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
    } finally {
      db.close();
    }
  });

  it("claims newest eligible event first and listInboxEvents limit windows the newest rows", () => {
    const db = memoryDb();
    try {
      for (let index = 1; index <= 4; index += 1) {
        enqueueInboxEvent(db, {
          dedupeKey: `window-${index}`,
          sessionKey: "s-1",
          source: "worker",
          eventType: "step",
          tier: "L1",
          payload: { index },
          now: index * 1_000,
        });
      }
      const claimed = claimNextInboxEvent(db, { now: 10_000, leaseMs: 5_000 });
      expect(claimed?.dedupeKey).toBe("window-4");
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
    } finally {
      db.close();
    }
  });
});

describe("hub chief messages", () => {
  it("keeps the chief message schema idempotent when ensured twice", () => {
    const db = memoryDb();
    try {
      ensureHubEventSchema(db);
      ensureHubEventSchema(db);
      expect(listChiefMessages(db)).toEqual([]);
      const appended = appendChiefMessage(db, {
        role: "human",
        text: "status?",
        occurredAt: "2026-12-26T00:00:00.000Z",
      });
      expect(appended.sequence).toBeGreaterThan(0);
      expect(listChiefMessages(db)).toEqual([appended]);
    } finally {
      db.close();
    }
  });

  it("appends and lists chief messages in ascending sequence order", () => {
    const db = memoryDb();
    try {
      const first = appendChiefMessage(db, {
        role: "human",
        text: "帮我看看进度",
        occurredAt: "2026-12-26T00:00:01.000Z",
      });
      const second = appendChiefMessage(db, {
        role: "foreman",
        text: "一切正常",
        occurredAt: "2026-12-26T00:00:02.000Z",
      });
      const third = appendChiefMessage(db, {
        role: "turn-failed",
        text: "",
        occurredAt: "2026-12-26T00:00:03.000Z",
      });
      expect(first.sequence).toBeLessThan(second.sequence);
      expect(second.sequence).toBeLessThan(third.sequence);
      expect(listChiefMessages(db)).toEqual([first, second, third]);
    } finally {
      db.close();
    }
  });

  it("round-trips every chief message role", () => {
    const db = memoryDb();
    try {
      const roles = ["human", "foreman", "turn-failed"] as const;
      for (const role of roles) {
        appendChiefMessage(db, {
          role,
          text: `role-${role}`,
          occurredAt: "2026-12-26T00:00:00.000Z",
        });
      }
      expect(listChiefMessages(db).map((entry) => entry.role)).toEqual([...roles]);
    } finally {
      db.close();
    }
  });
});

describe("hub tracked dispatches", () => {
  it("persists, upserts and deletes tracked dispatch rows", () => {
    const db = memoryDb();
    try {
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
    } finally {
      db.close();
    }
  });
});

describe("hub outbox and L2 invariants", () => {
  it("appends idempotently by cardId and delivers strictly monotonically from cursor", () => {
    const db = memoryDb();
    try {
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

      const resumedBatch = readOutboxFromCursor(db, firstBatch[0]!.seq);
      expect(resumedBatch.map((c) => c.cardId)).toEqual(["card-2"]);

      expect(markOutboxDelivered(db, firstBatch[0]!.seq, 4_000)).toBe(true);
      expect(markOutboxDelivered(db, firstBatch[0]!.seq, 4_100)).toBe(false);
      expect(acknowledgeOutboxCard(db, "card-1", 5_000)).toBe(true);
      expect(acknowledgeOutboxCard(db, "card-1", 5_100)).toBe(false);

      const updated = readOutboxFromCursor(db, 0)[0]!;
      expect(updated.status).toBe("acknowledged");
      expect(updated.deliveredAt).toBe(new Date(4_000).toISOString());
      expect(updated.acknowledgedAt).toBe(new Date(5_000).toISOString());
    } finally {
      db.close();
    }
  });

  it("enforces L2 Unicode code-point cap of 450 characters", () => {
    const db = memoryDb();
    try {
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
      const rejected = appendOutboxCard(db, {
        cardId: "l2-over",
        tier: "L2",
        conclusion: "Unicode boundary fails",
        body: over451Emoji,
      });

      expect(ok.ok).toBe(true);
      expect(rejected).toEqual({ ok: false, code: "L2_BODY_TOO_LONG" });
      expect(readOutboxFromCursor(db, 0).map((c) => c.cardId)).toEqual(["l2-exact"]);
    } finally {
      db.close();
    }
  });

  it("requires non-empty conclusion for L2 cards", () => {
    const db = memoryDb();
    try {
      const res = appendOutboxCard(db, {
        cardId: "l2-empty-conclusion",
        tier: "L2",
        conclusion: "   ",
        body: "Needs decision",
      });
      expect(res).toEqual({ ok: false, code: "L2_CONCLUSION_REQUIRED" });
      expect(readOutboxFromCursor(db, 0)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("forbids preselected, default, or selected options", () => {
    const db = memoryDb();
    try {
      const preselected = { id: "a", label: "A", preselected: true } as unknown as OutboxOption;
      const defaulted = { id: "b", label: "B", default: true } as unknown as OutboxOption;
      const selected = { id: "c", label: "C", selected: true } as unknown as OutboxOption;

      expect(
        appendOutboxCard(db, {
          cardId: "p-1",
          tier: "L2",
          conclusion: "Choose one",
          body: "No default allowed",
          options: [preselected],
        }),
      ).toEqual({ ok: false, code: "L2_PRESELECTION_FORBIDDEN" });

      expect(
        appendOutboxCard(db, {
          cardId: "p-2",
          tier: "L2",
          conclusion: "Choose one",
          body: "No default allowed",
          options: [defaulted],
        }),
      ).toEqual({ ok: false, code: "L2_PRESELECTION_FORBIDDEN" });

      expect(
        appendOutboxCard(db, {
          cardId: "p-3",
          tier: "L2",
          conclusion: "Choose one",
          body: "No default allowed",
          options: [selected],
        }),
      ).toEqual({ ok: false, code: "L2_PRESELECTION_FORBIDDEN" });

      expect(readOutboxFromCursor(db, 0)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("reads outbox cards forward from a cursor with an ascending limit and windows unacknowledged cards newest-first", () => {
    const db = memoryDb();
    try {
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
    } finally {
      db.close();
    }
  });

  it("persists bundle_id on hub_outbox and migrates legacy tables idempotently", () => {
    const db = memoryDb();
    try {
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
    } finally {
      db.close();
    }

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
      const migrated = readOutboxFromCursor(legacyDb, 0);
      expect(migrated).toMatchObject([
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

    // Churn events (title, spinner, heartbeat, ANSI spinner text) stay L0 and coalesce in cooldown.
    const rTitle = gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      nodeKey: "w-1",
      source: "pty",
      eventType: "terminal.title",
      summary: "⠋ building",
    });
    const rSpinner = gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      nodeKey: "w-1",
      source: "pty",
      eventType: "output",
      text: "\u001b[2K⠙",
    });
    const rHeartbeat = gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      nodeKey: "w-1",
      source: "worker",
      eventType: "worker.heartbeat",
      summary: "alive",
    });

    expect(rTitle.tier).toBe("L0");
    expect(rTitle.disposition).toBe("projected");
    expect(rSpinner.tier).toBe("L0");
    expect(rSpinner.disposition).toBe("coalesced");
    expect(rHeartbeat.tier).toBe("L0");
    expect(rHeartbeat.disposition).toBe("coalesced");
    expect(canvasEvents).toHaveLength(1);
    expect(inboxEvents).toHaveLength(0);

    // L1 feed event & coalesced duplicate.
    gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      source: "worker",
      eventType: "task.completed",
      summary: "Unit tests passed",
    });
    const l1Dup = gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      source: "worker",
      eventType: "task.completed",
      summary: "Unit tests passed",
    });
    expect(l1Dup.disposition).toBe("coalesced");

    // L2 interrupt event.
    gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      cardId: "card-auth-1",
      source: "worker",
      eventType: "approval.required",
      summary: "Deploy confirmation needed",
    });

    // QC W-1: hub.inbox must NOT fire during ingest() before flush().
    expect(inboxEvents).toHaveLength(0);

    // Rejected L2 card in no-DB mode must NOT enter l2Interrupts or emit hub.outbox.
    gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      cardId: "card-nodb-rejected",
      source: "worker",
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
    const suppressedAfterFlush = gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      source: "worker",
      eventType: "task.completed",
      summary: "Unit tests passed",
    });
    expect(suppressedAfterFlush.disposition).toBe("suppressed");

    // After cooldown expires, identical L1 event queues again.
    nowMs += 5_000;
    const afterCooldown = gate.ingest({
      sessionKey: "s-1",
      factoryId: "f-1",
      source: "worker",
      eventType: "task.completed",
      summary: "Unit tests passed",
    });
    expect(afterCooldown.disposition).toBe("queued");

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
        sessionKey: "s-1",
        factoryId: "f-1",
        source: "worker",
        eventType: "task.completed",
        summary: "Tests green",
        payload: { passed: 12 },
      });
      gate.ingest({
        sessionKey: "s-1",
        factoryId: "f-1",
        cardId: "card-persist-1",
        source: "worker",
        eventType: "approval.required",
        summary: longSummary,
        deliverableRef: "pr-99",
      });
      gate.ingest({
        sessionKey: "s-1",
        factoryId: "f-1",
        cardId: "card-rejected",
        source: "worker",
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
    const db = memoryDb();
    try {
      const gate = createAttentionGate({ db, cooldownMs: 0, batchWindowMs: 0, now: () => 1_000 });
      gate.ingest({
        sessionKey: "s-1",
        factoryId: "f-1",
        cardId: "card-summary-1",
        source: "worker",
        eventType: "decision.required",
        summary: "Ship v0.4?",
        payload: { ticket: "REL-1", nested: { ok: true } },
        options: [{ id: "yes", label: "Ship" }],
        at: 1_000,
      });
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
    } finally {
      db.close();
    }
  });
});

describe("single per-session scheduler", () => {
  it("serializes jobs within one sessionKey and runs distinct sessionKeys in parallel", async () => {
    const scheduler = createSessionScheduler();
    const order: string[] = [];
    let sessionAActive = 0;
    let sessionAMaxActive = 0;
    let globalMaxActive = 0;

    let releaseA1!: () => void;
    let releaseB1!: () => void;
    const a1Gate = new Promise<void>((resolve) => {
      releaseA1 = resolve;
    });
    const b1Gate = new Promise<void>((resolve) => {
      releaseB1 = resolve;
    });

    const pA1 = scheduler.schedule("session-a", async () => {
      sessionAActive += 1;
      sessionAMaxActive = Math.max(sessionAMaxActive, sessionAActive);
      globalMaxActive = Math.max(globalMaxActive, scheduler.inFlight());
      order.push("a1-start");
      await a1Gate;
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
      await b1Gate;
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

    releaseB1();
    releaseA1();

    expect(await Promise.all([pA1, pA2, pB1])).toEqual(["a1", "a2", "b1"]);
    await scheduler.drain();

    expect(sessionAMaxActive).toBe(1);
    expect(globalMaxActive).toBe(2);
    expect(order.indexOf("a1-end")).toBeLessThan(order.indexOf("a2-start"));
    expect(scheduler.inFlight()).toBe(0);
  });

  it("isolates job failures so subsequent jobs on the same and other sessions still run", async () => {
    const scheduler = createSessionScheduler();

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

describe("hub bus event variants", () => {
  it("delivers hub.inbox, hub.outbox, and canvas.state events", () => {
    const bus = createBus();
    const seen: string[] = [];
    bus.onAny((event) => seen.push(event.type));

    bus.emit({
      type: "hub.inbox",
      eventId: "evt-1",
      sessionKey: "s-1",
      tier: "L1",
      status: "pending",
    });
    bus.emit({
      type: "hub.outbox",
      seq: 1,
      cardId: "card-1",
      tier: "L2",
      status: "pending",
    });
    bus.emit({
      type: "canvas.state",
      factoryId: "f-1",
      nodeKey: "w-1",
      state: "running",
      summary: "ok",
    });

    expect(seen).toEqual(["hub.inbox", "hub.outbox", "canvas.state"]);
  });
});
