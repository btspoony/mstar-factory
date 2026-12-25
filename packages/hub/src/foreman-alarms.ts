/**
 * Durable Foreman alarms over the Hub's single-writer store: one row per operator alarm,
 * acknowledged once and listed newest first.
 */
import type { LeaseDb } from "@mstar-factory/node";

export interface ForemanAlarm {
  readonly alarmId: string;
  readonly factoryId: string | null;
  readonly reason: string;
  readonly createdAt: string;
  readonly acknowledgedAt: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS foreman_alarms (
  alarm_id        TEXT PRIMARY KEY,
  factory_id      TEXT,
  reason          TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  acknowledged_at TEXT
)`;

export function ensureForemanAlarmSchema(db: LeaseDb): void {
  db.connection.exec(SCHEMA);
}

interface AlarmRow {
  readonly alarm_id: string;
  readonly factory_id: string | null;
  readonly reason: string;
  readonly created_at: string;
  readonly acknowledged_at: string | null;
}

/** Module-local suffix so two alarms recorded in the same millisecond stay distinct. */
let counter = 0;

function toAlarm(row: AlarmRow): ForemanAlarm {
  return {
    alarmId: row.alarm_id,
    factoryId: row.factory_id,
    reason: row.reason,
    createdAt: row.created_at,
    acknowledgedAt: row.acknowledged_at,
  };
}

export function recordForemanAlarm(
  db: LeaseDb,
  input: { readonly factoryId?: string | null; readonly reason: string; readonly now?: number },
): ForemanAlarm {
  const at = input.now ?? Date.now();
  counter += 1;
  const alarm: ForemanAlarm = {
    alarmId: `alarm-${at}-${counter}`,
    factoryId: input.factoryId ?? null,
    reason: input.reason,
    createdAt: new Date(at).toISOString(),
    acknowledgedAt: null,
  };
  db.connection
    .prepare(
      "INSERT INTO foreman_alarms (alarm_id, factory_id, reason, created_at, acknowledged_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(alarm.alarmId, alarm.factoryId, alarm.reason, alarm.createdAt, alarm.acknowledgedAt);
  return alarm;
}

export function listForemanAlarms(db: LeaseDb): readonly ForemanAlarm[] {
  const rows = db.connection
    .prepare(
      "SELECT alarm_id, factory_id, reason, created_at, acknowledged_at FROM foreman_alarms ORDER BY created_at DESC, rowid DESC",
    )
    .all() as unknown as AlarmRow[];
  return rows.map(toAlarm);
}

export function acknowledgeForemanAlarm(db: LeaseDb, alarmId: string, now?: number): boolean {
  const result = db.connection
    .prepare("UPDATE foreman_alarms SET acknowledged_at = ? WHERE alarm_id = ? AND acknowledged_at IS NULL")
    .run(new Date(now ?? Date.now()).toISOString(), alarmId);
  return result.changes > 0;
}
