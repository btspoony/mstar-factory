import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendArchiveEntry,
  factoryId,
  listArchiveEntries,
  openLeaseDb,
  type AlarmProjection,
  type ArchiveKind,
  type LeaseDb,
} from "@mstar-factory/node";
import {
  EVENT_TEXT,
  OUTCOME_CARRIER_UNAVAILABLE,
  OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
  OUTCOME_REFUSED,
  OUTCOME_ROTATED,
  OUTCOME_SEALED,
  OUTCOME_TURN_ABORTED,
  OUTCOME_UNSUCCESSFUL,
  SEAL_REASONS,
} from "./foreman-episode.js";
import { projectTimeline } from "./foreman-timeline.js";
import { redact } from "./foreman-redact.js";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";

const FACTORY = factoryId("factory-1");
const AT = "2026-12-05T09:00:00.000Z";
const LATER = "2026-12-05T09:00:05.500Z";

const dirs: string[] = [];
const dbs: LeaseDb[] = [];

async function newDb(): Promise<LeaseDb> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-hub-timeline-"));
  dirs.push(dir);
  const db = await openLeaseDb(dir, openStore);
  dbs.push(db);
  return db;
}

afterEach(async () => {
  for (const db of dbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

type Row = readonly [kind: ArchiveKind, text: string, occurredAt?: string];

function append(db: LeaseDb, kind: ArchiveKind, text: string, occurredAt = AT): void {
  appendArchiveEntry(db, {
    factoryId: FACTORY,
    wakeId: "wake-1",
    attempt: 1,
    kind,
    occurredAt,
    text,
  });
}

async function project(
  rows: readonly Row[],
  lookup?: (attemptId: string) => AlarmProjection | null | undefined,
) {
  const db = await newDb();
  for (const [kind, text, occurredAt] of rows) append(db, kind, text, occurredAt);
  return projectTimeline(listArchiveEntries(db, FACTORY), lookup);
}

function carrierOutcome(alarm: AlarmProjection | null, message: string) {
  return {
    outcome: "aborted",
    reason: "carrier-unavailable",
    actionTaken: false,
    providerRequested: false,
    alarm,
    message,
  };
}

describe("foreman timeline projection", () => {
  it("projects event, reply, human and outcome rows with their stored copy", async () => {
    expect(await project([["event", EVENT_TEXT]])).toEqual({
      ok: true,
      records: [{ sequence: 1, occurred_at: AT, kind: "event", summary: EVENT_TEXT }],
    });
    expect(await project([["reply", "the cell is ready"]])).toEqual({
      ok: true,
      records: [
        { sequence: 1, occurred_at: AT, kind: "reply", summary: 'foreman reply: "the cell is ready"' },
      ],
    });
    expect(await project([["human", "please check the cell"]])).toEqual({
      ok: true,
      records: [
        {
          sequence: 1,
          occurred_at: AT,
          kind: "human",
          summary: 'you wrote: "please check the cell"',
        },
      ],
    });

    const controlled = [OUTCOME_SEALED, OUTCOME_REFUSED, OUTCOME_UNSUCCESSFUL];
    const projectedControlled = await project(controlled.map((text) => ["outcome", text] as const));
    expect(projectedControlled.ok && projectedControlled.records.map((entry) => entry.summary)).toEqual(
      controlled,
    );

    const copies = [OUTCOME_TURN_ABORTED, ...SEAL_REASONS.map((reason) => OUTCOME_ROTATED[reason])];
    const projectedCopies = await project(copies.map((text) => ["outcome", text] as const));
    expect(projectedCopies.ok && projectedCopies.records.map((entry) => entry.summary)).toEqual(copies);

    const sentinel = `sk-${"a".repeat(20)}`;
    const sanitized = redact(sentinel);
    // The fixture is credential-shaped rather than an already-sanitized literal.
    expect(sanitized).not.toBe(sentinel);
    const projectedRedacted = await project([["reply", sanitized]]);
    expect(projectedRedacted).toEqual({
      ok: true,
      records: [
        { sequence: 1, occurred_at: AT, kind: "reply", summary: `foreman reply: "${sanitized}"` },
      ],
    });
    expect(JSON.stringify(projectedRedacted)).not.toContain(sentinel);
  });

  it("carries the closed carrier outcome with its durable alarm or an explicit null alarm", async () => {
    const alarm: AlarmProjection = {
      alarmId: "alarm-1",
      factoryId: FACTORY,
      type: "ESCALATE_ALARM",
      code: "CARRIER_UNAVAILABLE",
      reasonCode: "CARRIER_UNAVAILABLE",
      message: "The factory action carrier is unavailable.",
      state: "open",
      occurrenceId: "wake-1:1",
      intentId: null,
      createdAt: AT,
      acknowledgedAt: null,
      acknowledgedBy: null,
    };

    expect(
      await project([["outcome", OUTCOME_CARRIER_UNAVAILABLE]], (attemptId) =>
        attemptId === "wake-1:1" ? alarm : null,
      ),
    ).toEqual({
      ok: true,
      records: [
        {
          sequence: 1,
          occurred_at: AT,
          kind: "outcome",
          summary: OUTCOME_CARRIER_UNAVAILABLE,
          carrierOutcome: carrierOutcome(alarm, OUTCOME_CARRIER_UNAVAILABLE),
        },
      ],
    });
    expect(await project([["outcome", OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM]])).toEqual({
      ok: true,
      records: [
        {
          sequence: 1,
          occurred_at: AT,
          kind: "outcome",
          summary: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
          carrierOutcome: carrierOutcome(null, OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM),
        },
      ],
    });

    // An unreadable alarm is refused; a confirmed absence never claims an alarm.
    expect(await project([["outcome", OUTCOME_CARRIER_UNAVAILABLE]])).toEqual({
      ok: false,
      reason: "carrier-outcome-unavailable",
      sequence: 1,
    });
    expect(await project([["outcome", OUTCOME_CARRIER_UNAVAILABLE]], () => undefined)).toEqual({
      ok: false,
      reason: "carrier-outcome-unavailable",
      sequence: 1,
    });
    const absent = await project([["outcome", OUTCOME_CARRIER_UNAVAILABLE]], () => null);
    expect(absent.ok && absent.records[0]?.summary).toBe(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    expect(absent.ok && absent.records[0]?.carrierOutcome).toMatchObject({
      alarm: null,
      message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
    });
  });

  it("carries sequence and occurred_at unchanged, returns no rows when empty, and emits only the four keys", async () => {
    const db = await newDb();
    append(db, "event", EVENT_TEXT, AT);
    append(db, "reply", "the cell is ready", LATER);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));
    expect(projected.ok && projected.records.map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(projected.ok && projected.records.map((entry) => entry.occurred_at)).toEqual([AT, LATER]);
    expect(await project([])).toEqual({ ok: true, records: [] });
    const single = await project([["event", EVENT_TEXT]]);
    expect(single.ok && single.records.map((entry) => Object.keys(entry).sort())).toEqual([
      ["kind", "occurred_at", "sequence", "summary"],
    ]);
  });

  it("refuses malformed outcome/event copies, credential shapes, and bad timestamps", async () => {
    const malformed: readonly Row[] = [
      ["outcome", "episode ended somehow"],
      ["event", "other.event → episode opened"],
      ["event", "cell.ready → episode started"],
      ["outcome", "episode ended somehow"],
    ];
    for (const row of malformed) {
      expect(await project([row])).toEqual({ ok: false, reason: "malformed-store", sequence: 1 });
    }

    const eventSentinel = await project([["event", `sk-${"A".repeat(24)} → episode opened`]]);
    expect(eventSentinel).toEqual({ ok: false, reason: "malformed-store", sequence: 1 });
    expect(JSON.stringify(eventSentinel)).not.toContain(`sk-${"A".repeat(24)}`);

    expect(await project([["reply", "credential sk-abcdefghijklmnopqrst leaked"]])).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });

    const humanSentinel = `sk-${"b".repeat(20)}`;
    const humanProjection = await project([["human", humanSentinel]]);
    expect(humanProjection).toEqual({ ok: false, reason: "malformed-store", sequence: 1 });
    expect(JSON.stringify(humanProjection)).not.toContain(humanSentinel);

    expect(await project([["event", EVENT_TEXT, "2026-12-05T09:00:00"]])).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });

    for (const occurredAt of [
      "2026-02-30T09:41:00.000Z", // no 30 February
      "2026-13-05T09:41:00.000Z", // month 13
      "2026-12-05T25:41:00.000Z", // hour 25
      "2025-02-29T09:41:00Z", // 29 February outside a leap year
    ]) {
      expect(await project([["event", EVENT_TEXT, occurredAt]]), occurredAt).toEqual({
        ok: false,
        reason: "malformed-store",
        sequence: 1,
      });
    }

    // The same shape on a real leap day still projects.
    expect((await project([["event", EVENT_TEXT, "2024-02-29T09:41:00Z"]])).ok).toBe(true);

    // The first refusing row is named by sequence alone.
    expect(
      await project([
        ["event", "cell.ready → episode started"],
        ["outcome", "episode ended somehow"],
      ]),
    ).toEqual({ ok: false, reason: "malformed-store", sequence: 1 });
  });
});
