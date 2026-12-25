import { describe, expect, it } from "vitest";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import {
  acknowledgeForemanAlarm,
  ensureForemanAlarmSchema,
  listForemanAlarms,
  recordForemanAlarm,
} from "./foreman-alarms.js";

function memoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  ensureForemanAlarmSchema({ path: ":memory:", connection, close: () => connection.close() });
  return { path: ":memory:", connection, close: () => connection.close() };
}

describe("foreman alarms", () => {
  it("records an alarm with a unique id, ISO timestamp and open acknowledgment", () => {
    const db = memoryDb();
    try {
      const first = recordForemanAlarm(db, { reason: "first", now: 1_000 });
      const second = recordForemanAlarm(db, { factoryId: "factory-1", reason: "second", now: 1_000 });

      expect(first.alarmId).not.toBe(second.alarmId);
      expect(first).toMatchObject({
        factoryId: null,
        reason: "first",
        createdAt: new Date(1_000).toISOString(),
        acknowledgedAt: null,
      });
      expect(second.factoryId).toBe("factory-1");
      expect(listForemanAlarms(db)).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it("lists alarms newest first, keeping insertion order within one timestamp", () => {
    const db = memoryDb();
    try {
      const older = recordForemanAlarm(db, { reason: "older", now: 1_000 });
      const firstAtSame = recordForemanAlarm(db, { reason: "same-a", now: 2_000 });
      const secondAtSame = recordForemanAlarm(db, { reason: "same-b", now: 2_000 });

      expect(listForemanAlarms(db).map((alarm) => alarm.alarmId)).toEqual([
        secondAtSame.alarmId,
        firstAtSame.alarmId,
        older.alarmId,
      ]);
    } finally {
      db.close();
    }
  });

  it("acknowledges once, then refuses a second acknowledgment", () => {
    const db = memoryDb();
    try {
      const alarm = recordForemanAlarm(db, { reason: "needs a human", now: 1_000 });

      expect(acknowledgeForemanAlarm(db, alarm.alarmId, 5_000)).toBe(true);
      expect(acknowledgeForemanAlarm(db, alarm.alarmId, 6_000)).toBe(false);
      expect(listForemanAlarms(db)[0]).toEqual({
        ...alarm,
        acknowledgedAt: new Date(5_000).toISOString(),
      });
    } finally {
      db.close();
    }
  });

  it("answers false for an unknown alarm id", () => {
    const db = memoryDb();
    try {
      expect(acknowledgeForemanAlarm(db, "alarm-missing", 1_000)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("keeps the schema creation idempotent", () => {
    const db = memoryDb();
    try {
      ensureForemanAlarmSchema(db);
      recordForemanAlarm(db, { reason: "kept", now: 1_000 });
      expect(listForemanAlarms(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
