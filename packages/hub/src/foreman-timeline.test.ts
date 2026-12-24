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

describe("foreman timeline projection", () => {
  it("projects an event row as its stored text", async () => {
    const db = await newDb();
    append(db, "event", EVENT_TEXT);

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({
      ok: true,
      records: [{ sequence: 1, occurred_at: AT, kind: "event", summary: EVENT_TEXT }],
    });
  });

  it("wraps a stored reply in the reply copy", async () => {
    const db = await newDb();
    append(db, "reply", "the cell is ready");

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({
      ok: true,
      records: [
        { sequence: 1, occurred_at: AT, kind: "reply", summary: 'foreman reply: "the cell is ready"' },
      ],
    });
  });

  it("passes the three controlled outcome copies unchanged", async () => {
    const db = await newDb();
    for (const text of [OUTCOME_SEALED, OUTCOME_REFUSED, OUTCOME_UNSUCCESSFUL]) append(db, "outcome", text);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));

    expect(projected.ok && projected.records.map((entry) => entry.summary)).toEqual([
      OUTCOME_SEALED,
      OUTCOME_REFUSED,
      OUTCOME_UNSUCCESSFUL,
    ]);
  });

  it("wraps a human row in the human copy", async () => {
    const db = await newDb();
    append(db, "human", "please check the cell");

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({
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
  });

  it("passes the aborted-turn and rotation outcome copies", async () => {
    const db = await newDb();
    const copies = [
      OUTCOME_TURN_ABORTED,
      ...SEAL_REASONS.map((reason) => OUTCOME_ROTATED[reason]),
    ];
    for (const text of copies) append(db, "outcome", text);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));

    expect(projected.ok && projected.records.map((entry) => entry.summary)).toEqual(copies);
  });

  it("carries the closed carrier outcome with its durable alarm", async () => {
    const db = await newDb();
    append(db, "outcome", OUTCOME_CARRIER_UNAVAILABLE);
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

    const projected = projectTimeline(listArchiveEntries(db, FACTORY), (attemptId) =>
      attemptId === "wake-1:1" ? alarm : null,
    );

    expect(projected).toEqual({
      ok: true,
      records: [
        {
          sequence: 1,
          occurred_at: AT,
          kind: "outcome",
          summary: OUTCOME_CARRIER_UNAVAILABLE,
          carrierOutcome: {
            outcome: "aborted",
            reason: "carrier-unavailable",
            actionTaken: false,
            providerRequested: false,
            alarm,
            message: OUTCOME_CARRIER_UNAVAILABLE,
          },
        },
      ],
    });
  });

  it("carries an explicit null alarm for the no-alarm copy without a lookup", async () => {
    const db = await newDb();
    append(db, "outcome", OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));

    expect(projected).toEqual({
      ok: true,
      records: [
        {
          sequence: 1,
          occurred_at: AT,
          kind: "outcome",
          summary: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
          carrierOutcome: {
            outcome: "aborted",
            reason: "carrier-unavailable",
            actionTaken: false,
            providerRequested: false,
            alarm: null,
            message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
          },
        },
      ],
    });
  });

  it("distinguishes an unreadable alarm from a successful absence", async () => {
    const db = await newDb();
    append(db, "outcome", OUTCOME_CARRIER_UNAVAILABLE);
    const entries = listArchiveEntries(db, FACTORY);

    expect(projectTimeline(entries)).toEqual({
      ok: false,
      reason: "carrier-outcome-unavailable",
      sequence: 1,
    });
    expect(projectTimeline(entries, () => undefined)).toEqual({
      ok: false,
      reason: "carrier-outcome-unavailable",
      sequence: 1,
    });

    const absent = projectTimeline(entries, () => null);

    // The visible row copy follows the resolved state: a confirmed absence never claims an alarm.
    expect(absent.ok && absent.records[0]?.summary).toBe(OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM);
    expect(absent.ok && absent.records[0]?.carrierOutcome).toMatchObject({
      alarm: null,
      message: OUTCOME_CARRIER_UNAVAILABLE_NO_ALARM,
    });
  });

  it("carries sequence and occurred_at unchanged", async () => {
    const db = await newDb();
    append(db, "event", EVENT_TEXT, AT);
    append(db, "reply", "the cell is ready", LATER);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));

    expect(projected.ok && projected.records.map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(projected.ok && projected.records.map((entry) => entry.occurred_at)).toEqual([AT, LATER]);
  });

  it("returns no records for a factory without rows", async () => {
    const db = await newDb();

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({ ok: true, records: [] });
  });

  it("emits only sequence, occurred_at, kind and summary", async () => {
    const db = await newDb();
    append(db, "event", EVENT_TEXT);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));

    expect(projected.ok && projected.records.map((entry) => Object.keys(entry).sort())).toEqual([
      ["kind", "occurred_at", "sequence", "summary"],
    ]);
  });

  it("refuses an outcome row whose text is not a controlled copy", async () => {
    const db = await newDb();
    append(db, "outcome", "episode ended somehow");

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });
  });

  it("refuses an event row whose text is not the controlled event copy", async () => {
    const db = await newDb();
    append(db, "event", "other.event → episode opened");

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });
  });

  it("refuses a credential-shaped event text and names only its sequence", async () => {
    const db = await newDb();
    const sentinel = `sk-${"A".repeat(24)}`;
    append(db, "event", `${sentinel} → episode opened`);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));

    expect(projected).toEqual({ ok: false, reason: "malformed-store", sequence: 1 });
    expect(JSON.stringify(projected)).not.toContain(sentinel);
  });

  it("refuses a reply row that still carries a credential shape", async () => {
    const db = await newDb();
    append(db, "reply", "credential sk-abcdefghijklmnopqrst leaked");

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });
  });

  it("refuses a human row that still carries a credential shape", async () => {
    const db = await newDb();
    const sentinel = `sk-${"b".repeat(20)}`;
    append(db, "human", sentinel);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));

    expect(projected).toEqual({ ok: false, reason: "malformed-store", sequence: 1 });
    expect(JSON.stringify(projected)).not.toContain(sentinel);
  });

  it("refuses a row whose timestamp has no explicit offset", async () => {
    const db = await newDb();
    append(db, "event", EVENT_TEXT, "2026-12-05T09:00:00");

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });
  });

  it("refuses a timestamp whose shape is valid but whose instant is not real", async () => {
    for (const occurredAt of [
      "2026-02-30T09:41:00.000Z", // no 30 February
      "2026-13-05T09:41:00.000Z", // month 13
      "2026-12-05T25:41:00.000Z", // hour 25
      "2025-02-29T09:41:00Z", // 29 February outside a leap year
    ]) {
      const db = await newDb();
      append(db, "event", EVENT_TEXT, occurredAt);

      expect(projectTimeline(listArchiveEntries(db, FACTORY)), occurredAt).toEqual({
        ok: false,
        reason: "malformed-store",
        sequence: 1,
      });
    }

    // The same shape on a real leap day still projects.
    const db = await newDb();
    append(db, "event", EVENT_TEXT, "2024-02-29T09:41:00Z");
    expect(projectTimeline(listArchiveEntries(db, FACTORY)).ok).toBe(true);
  });

  it("passes a redacted reply and its summary carries the redacted value, not the sentinel", async () => {
    const db = await newDb();
    const sentinel = `sk-${"a".repeat(20)}`;
    const sanitized = redact(sentinel);
    // The fixture is credential-shaped rather than an already-sanitized literal.
    expect(sanitized).not.toBe(sentinel);
    append(db, "reply", sanitized);

    const projected = projectTimeline(listArchiveEntries(db, FACTORY));

    expect(projected).toEqual({
      ok: true,
      records: [
        { sequence: 1, occurred_at: AT, kind: "reply", summary: `foreman reply: "${sanitized}"` },
      ],
    });
    expect(JSON.stringify(projected)).not.toContain(sentinel);
  });

  it("names the first refusing row by sequence alone", async () => {
    const db = await newDb();
    append(db, "event", "cell.ready → episode started");
    append(db, "outcome", "episode ended somehow");

    expect(projectTimeline(listArchiveEntries(db, FACTORY))).toEqual({
      ok: false,
      reason: "malformed-store",
      sequence: 1,
    });
  });
});
