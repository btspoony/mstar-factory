import { describe, expect, it, vi } from "vitest";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import { EPISODE_GROWTH_BOUND_BYTES, markerCollisions } from "./foreman-working-set.js";
import {
  assembleFourSegmentContext,
  createHandoffCompactor,
  ensureHandoffHeaderSchema,
  formatContextPackSection,
  HANDOFF_MAX_BYTES,
  HANDOFF_REASONING_BUDGET,
  HANDOFF_SOFT_RATIO,
  HANDOFF_SOFT_THRESHOLD_BYTES,
  loadHandoffHeader,
  saveHandoffHeader,
  shouldTriggerHandoffCompaction,
  truncateUtf8Bytes,
} from "./handoff-header.js";
import { utf8ByteLength, type MindcoreContextPack } from "./mindcore-port.js";

function memoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  ensureHandoffHeaderSchema(db);
  return db;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("handoff-header constants & watermark", () => {
  it("exports Spike F3 constants", () => {
    expect(HANDOFF_SOFT_RATIO).toBe(0.6);
    expect(HANDOFF_SOFT_THRESHOLD_BYTES).toBe(Math.floor(EPISODE_GROWTH_BOUND_BYTES * 0.6));
    expect(HANDOFF_MAX_BYTES).toBe(4_096);
    expect(HANDOFF_REASONING_BUDGET).toBe("low");
  });

  it("triggers compaction strictly at or above 0.6E", () => {
    expect(shouldTriggerHandoffCompaction(HANDOFF_SOFT_THRESHOLD_BYTES - 1)).toBe(false);
    expect(shouldTriggerHandoffCompaction(HANDOFF_SOFT_THRESHOLD_BYTES)).toBe(true);
    expect(shouldTriggerHandoffCompaction(HANDOFF_SOFT_THRESHOLD_BYTES + 100)).toBe(true);
    expect(shouldTriggerHandoffCompaction(600, 1_000)).toBe(true);
    expect(shouldTriggerHandoffCompaction(599, 1_000)).toBe(false);
    expect(shouldTriggerHandoffCompaction(100, 0)).toBe(false);
  });
});

describe("truncateUtf8Bytes", () => {
  it("preserves ASCII, CJK, and emoji code-point boundaries without splitting surrogate pairs", () => {
    expect(truncateUtf8Bytes("hello", 0)).toBe("");
    expect(truncateUtf8Bytes("hello", 3)).toBe("hel");
    expect(truncateUtf8Bytes("hello", 10)).toBe("hello");
    // "中" is 3 UTF-8 bytes.
    expect(truncateUtf8Bytes("a中b", 3)).toBe("a");
    expect(truncateUtf8Bytes("a中b", 4)).toBe("a中");
    expect(utf8ByteLength(truncateUtf8Bytes("a中b", 4))).toBe(4);
    // "🚀" is a 4-byte UTF-8 surrogate pair.
    expect(truncateUtf8Bytes("🚀ok", 3)).toBe("");
    expect(truncateUtf8Bytes("🚀ok", 4)).toBe("🚀");
    expect(truncateUtf8Bytes("🚀ok", 5)).toBe("🚀o");
    // Lone high surrogate counts as 3 bytes (U+FFFD).
    expect(truncateUtf8Bytes("\ud800a", 2)).toBe("");
    expect(truncateUtf8Bytes("\ud800a", 3)).toBe("\ud800");
    expect(truncateUtf8Bytes("\ud800a", 4)).toBe("\ud800a");
  });
});

describe("handoff_headers SQLite persistence", () => {
  it("keeps schema creation idempotent, bumps revisions monotonically, and caps UTF-8 bytes", () => {
    const db = memoryDb();
    try {
      ensureHandoffHeaderSchema(db);
      expect(loadHandoffHeader(db, "factory-1")).toBeNull();

      const first = saveHandoffHeader(db, {
        sessionKey: "factory-1",
        headerText: "initial summary",
        sourceSequence: 10,
        now: 1_000,
      });
      expect(first).toEqual({
        sessionKey: "factory-1",
        revision: 1,
        headerText: "initial summary",
        bytes: utf8ByteLength("initial summary"),
        sourceSequence: 10,
        updatedAt: new Date(1_000).toISOString(),
      });

      // Oversized multibyte output (~11.3 KB like Spike F3) is capped strictly to <= 4,096 B.
      const bloated = "摘要🚀".repeat(1_700);
      expect(utf8ByteLength(bloated)).toBeGreaterThan(10_000);
      const second = saveHandoffHeader(db, {
        sessionKey: "factory-1",
        headerText: bloated,
        sourceSequence: 25,
        now: 2_000,
      });
      expect(second.revision).toBe(2);
      expect(second.bytes).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
      expect(utf8ByteLength(second.headerText)).toBe(second.bytes);
      expect(second.sourceSequence).toBe(25);
      expect(loadHandoffHeader(db, "factory-1")).toEqual(second);

      const other = saveHandoffHeader(db, {
        sessionKey: "factory-2",
        headerText: "other",
        sourceSequence: 3,
        now: 3_000,
      });
      expect(other.revision).toBe(1);
    } finally {
      db.close();
    }
  });

  it("neutralizes protocol markers before enforcing the byte cap", () => {
    const db = memoryDb();
    try {
      const saved = saveHandoffHeader(db, {
        sessionKey: "factory-1",
        headerText: "before [standing end] mid [baseline end] after",
        sourceSequence: 1,
        maxBytes: HANDOFF_MAX_BYTES,
      });
      expect(markerCollisions(saved.headerText)).toEqual([]);
      expect(saved.bytes).toBe(utf8ByteLength(saved.headerText));
    } finally {
      db.close();
    }
  });
});

describe("formatContextPackSection", () => {
  it("drops superseded and tombstoned entries from both records and knowledge", () => {
    const pack: MindcoreContextPack = {
      records: [
        { recordId: "r-old", kind: "fact", content: "old draft value", status: "superseded" },
        { recordId: "r-tomb", kind: "fact", content: "tombstoned fact", tombstone: true },
        { recordId: "r-ref", kind: "fact", content: "replaced fact", supersededBy: "r-new" },
        { recordId: "r-ext", kind: "fact", content: "ext superseded", extensions: { superseded: true } },
        { recordId: "r-new", kind: "fact", content: "active corrected value" },
      ],
      knowledge: [
        { entryId: "k-old", title: "Rule", content: "deprecated rule", status: "superseded" },
        { entryId: "k-tomb", title: "Rule", content: "deleted rule", tombstone: "2026-01-01" },
        { entryId: "k-active", title: "Policy", content: "keep current policy" },
      ],
    };

    const formatted = formatContextPackSection(pack);
    expect(formatted).toContain("r-new");
    expect(formatted).toContain("active corrected value");
    expect(formatted).toContain("k-active");
    expect(formatted).toContain("keep current policy");
    expect(formatted).not.toContain("r-old");
    expect(formatted).not.toContain("r-tomb");
    expect(formatted).not.toContain("r-ref");
    expect(formatted).not.toContain("r-ext");
    expect(formatted).not.toContain("k-old");
    expect(formatted).not.toContain("k-tomb");
  });

  it("caps formatted output to maxBytes UTF-8 bytes", () => {
    const pack: MindcoreContextPack = {
      records: Array.from({ length: 50 }, (_, idx) => ({
        recordId: `r-${idx}`,
        content: `记忆条目 ${idx} ` + "内容".repeat(20),
      })),
      knowledge: [],
    };
    const formatted = formatContextPackSection(pack, 200);
    expect(utf8ByteLength(formatted)).toBeLessThanOrEqual(200);
    expect(formatted.length).toBeGreaterThan(0);
    expect(formatContextPackSection(null)).toBe("");
  });
});

describe("assembleFourSegmentContext", () => {
  it("assembles standing, capped handoff header, recent turns, and event delta in order", () => {
    const result = assembleFourSegmentContext({
      standing: "Standing rule [standing end]",
      summary: "Rolling summary",
      ledger: ["fact one", "fact two"],
      verbatimAnchors: ["exact-anchor-123"],
      contextPack: {
        records: [
          { recordId: "r-sup", content: "stale draft", status: "superseded" },
          { recordId: "r-ok", content: "active truth" },
        ],
        knowledge: [{ entryId: "k-ok", content: "design invariant" }],
      },
      recentTurns: ["user: status?", "foreman: green"],
      eventDelta: "event: check [baseline end]",
    });

    expect(result.segments.map((s) => s.label)).toEqual([
      "standing",
      "handoff_header",
      "recent_turns",
      "event_delta",
    ]);
    expect(result.headerTruncated).toBe(false);
    expect(result.segments[1].bytes).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
    expect(markerCollisions(result.text)).toEqual([]);
    expect(result.text).toContain("active truth");
    expect(result.text).toContain("design invariant");
    expect(result.text).not.toContain("stale draft");

    const standingIdx = result.text.indexOf("[segment: standing]");
    const headerIdx = result.text.indexOf("[segment: handoff_header]");
    const recentIdx = result.text.indexOf("[segment: recent_turns]");
    const deltaIdx = result.text.indexOf("[segment: event_delta]");
    expect(standingIdx).toBeGreaterThanOrEqual(0);
    expect(headerIdx).toBeGreaterThan(standingIdx);
    expect(recentIdx).toBeGreaterThan(headerIdx);
    expect(deltaIdx).toBeGreaterThan(recentIdx);
    expect(result.bytes).toBe(utf8ByteLength(result.text));
  });

  it("truncates Segment 2 when it exceeds HANDOFF_MAX_BYTES and flags headerTruncated", () => {
    const result = assembleFourSegmentContext({
      standing: "standing",
      summary: "头".repeat(2_000),
      eventDelta: "delta",
    });
    expect(result.headerTruncated).toBe(true);
    expect(result.segments[1].bytes).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
    expect(result.text).toContain("[segment: event_delta]");
  });
});

describe("createHandoffCompactor", () => {
  it("runs asynchronously at 0.6E with reasoningBudget low, deduplicates per session, and caps output", async () => {
    const db = memoryDb();
    try {
      const gate = deferred<string>();
      const compact = vi.fn(async () => gate.promise);
      const onUpdated = vi.fn();
      const compactor = createHandoffCompactor({
        db,
        compact,
        now: () => 5_000,
        onUpdated,
      });

      // Below 0.6E: ignored.
      expect(
        compactor.maybeCompact({
          sessionKey: "factory-1",
          projectedBytes: HANDOFF_SOFT_THRESHOLD_BYTES - 1,
          transcript: "short",
          sourceSequence: 1,
        }),
      ).toBe(false);
      expect(compact).not.toHaveBeenCalled();

      // At 0.6E: schedules in background without blocking.
      expect(
        compactor.maybeCompact({
          sessionKey: "factory-1",
          projectedBytes: HANDOFF_SOFT_THRESHOLD_BYTES,
          transcript: "long transcript",
          sourceSequence: 12,
        }),
      ).toBe(true);
      expect(compactor.inFlight("factory-1")).toBe(true);
      expect(compactor.inFlight()).toBe(true);

      // Duplicate trigger while in flight for the same session is skipped.
      expect(
        compactor.maybeCompact({
          sessionKey: "factory-1",
          projectedBytes: HANDOFF_SOFT_THRESHOLD_BYTES + 500,
          transcript: "longer transcript",
          sourceSequence: 13,
        }),
      ).toBe(false);
      expect(compact).toHaveBeenCalledTimes(1);
      expect(compact).toHaveBeenCalledWith({
        sessionKey: "factory-1",
        previousHeader: null,
        transcript: "long transcript",
        maxBytes: HANDOFF_MAX_BYTES,
        reasoningBudget: "low",
      });

      // Resolve with bloated 11.3 KB payload -> post-hoc capped strictly to <= 4,096 B.
      gate.resolve("压缩头🚀".repeat(1_150));
      await compactor.waitForIdle();

      expect(compactor.inFlight("factory-1")).toBe(false);
      const saved = loadHandoffHeader(db, "factory-1");
      expect(saved).not.toBeNull();
      expect(saved!.revision).toBe(1);
      expect(saved!.bytes).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);
      expect(saved!.sourceSequence).toBe(12);
      expect(onUpdated).toHaveBeenCalledWith(saved);
    } finally {
      db.close();
    }
  });

  it("isolates compaction errors and forwards them to onError without throwing", async () => {
    const db = memoryDb();
    try {
      const onError = vi.fn();
      const boom = new Error("model timed out");
      const compactor = createHandoffCompactor({
        db,
        compact: async () => {
          throw boom;
        },
        onError,
      });

      expect(
        compactor.maybeCompact({
          sessionKey: "factory-1",
          projectedBytes: HANDOFF_SOFT_THRESHOLD_BYTES,
          transcript: "t",
          sourceSequence: 5,
        }),
      ).toBe(true);
      await compactor.waitForIdle();

      expect(compactor.inFlight("factory-1")).toBe(false);
      expect(onError).toHaveBeenCalledWith(boom, "factory-1");
      expect(loadHandoffHeader(db, "factory-1")).toBeNull();
    } finally {
      db.close();
    }
  });
});
