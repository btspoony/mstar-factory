import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requestSleep } from "../domain/pipeline.js";
import type { Factory } from "../domain/factory.js";
import {
  acknowledgeAlarm,
  ALARM_MESSAGES,
  listAlarms,
  recordAlarm,
  recordRecoveryMarker,
  type AlarmProjection,
} from "./alarm-log.js";
import { openFactoryNotepad, type FactoryNotepadOwner } from "./factory-notepad.js";
import { resolveFactoryRuntimeContext } from "./factory-runtime-context.js";
import {
  escalateToHuman,
  reconcilePendingEscalations,
  type EscalationClock,
  type EscalationResult,
  type ReconciliationSummary,
} from "./factory-tools.js";
import {
  INTENT_CLAIM_TTL_MS,
  listPendingIntents,
  markIntentCommitted,
  recordIntent,
} from "./intent-log.js";
import { openStore } from "./store-runtime.js";

const dirs: string[] = [];
const owners: FactoryNotepadOwner[] = [];

function newDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mstar-factory-tools-")));
  dirs.push(dir);
  return dir;
}

function open(): FactoryNotepadOwner {
  const resolved = resolveFactoryRuntimeContext({ stateDir: newDir(), factoryId: "factory-1" });
  if (!resolved.ok) throw new Error(resolved.error.message);
  const owner = openFactoryNotepad(resolved.value, openStore);
  owners.push(owner);
  return owner;
}

function rowCount(owner: FactoryNotepadOwner, table: "factory_intent_log" | "factory_alarm_log"): number {
  const row = owner.db.connection
    .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
    .get() as unknown as { readonly count: number };
  return row.count;
}

function intentStates(owner: FactoryNotepadOwner): readonly string[] {
  const rows = owner.db.connection
    .prepare("SELECT state FROM factory_intent_log ORDER BY created_at")
    .all() as unknown as { readonly state: string }[];
  return rows.map((row) => row.state);
}

function alarms(owner: FactoryNotepadOwner): readonly AlarmProjection[] {
  return listAlarms(owner.db, owner.factoryId).alarms;
}

const ENVELOPE_KEYS = [
  "operation",
  "status",
  "code",
  "factoryId",
  "requestId",
  "intentId",
  "alarm",
  "message",
];

const REFUSED_COPY = "The escalation was refused. No new alarm was recorded.";
const RECONCILIATION_COPY =
  "A previous escalation is pending reconciliation. It was not replayed and still blocks sleep.";

/**
 * Produces the crash window this core must reconcile: the intent is pending and the action alarm is
 * durable, but the commit cannot complete. The trigger is the only fault injection; no hook exists
 * in production code. The lapsed lease is then injected, so recovery tests never sleep a real one.
 */
function unconfirmedCommit(owner: FactoryNotepadOwner, requestId: string): EscalationResult {
  owner.db.connection.exec(
    "CREATE TRIGGER block_commit BEFORE UPDATE ON factory_intent_log BEGIN SELECT RAISE(ABORT, 'commit blocked'); END",
  );
  try {
    return escalateToHuman(owner, { requestId, reasonCode: "BLOCKED" });
  } finally {
    owner.db.connection.exec("DROP TRIGGER block_commit");
    expireClaims(owner);
  }
}

/** Injects a lapsed claim, so a crash test does not wait a real lease. */
function expireClaims(owner: FactoryNotepadOwner): void {
  owner.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
}

/** Injected settlement time; `sleep` advances the clock instead of blocking the test process. */
function manualClock(start = Date.now()): EscalationClock {
  let time = start;
  return { now: () => time, sleep: (ms) => { time += ms; } };
}

/** The pre-claim notepad shape: claim columns absent, every other column and check preserved. */
const PRE_CLAIM_SCHEMA = `
CREATE TABLE factory_intent_log (
  intent_id        TEXT PRIMARY KEY,
  cell_id          TEXT,
  intent_type      TEXT NOT NULL CHECK (
    intent_type IN (
      'tool_call', 'create_worktree', 'spawn_hc_session', 'mindcore_settle', 'teardown_cell'
    )
  ),
  resource_ref     TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL UNIQUE,
  state            TEXT NOT NULL CHECK (
    state IN ('pending', 'committed', 'rolled_back')
  ) DEFAULT 'pending',
  created_at       TEXT NOT NULL,
  CHECK (cell_id IS NOT NULL OR intent_type = 'tool_call')
);
`;

/** Seeds an old-shape notepad with one pending escalation, then opens it through the owner. */
function openLegacy() {
  const stateDir = newDir();
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });
  if (!resolved.ok) throw new Error(resolved.error.message);
  const legacy = openStore(join(resolved.value.factoryDir, "notepad.sqlite"));
  legacy.exec(PRE_CLAIM_SCHEMA);
  legacy
    .prepare(
      `INSERT INTO factory_intent_log
         (intent_id, cell_id, intent_type, resource_ref, idempotency_key, state, created_at)
       VALUES (?, NULL, 'tool_call', ?, ?, 'pending', ?)`,
    )
    .run(
      "legacy-intent",
      "escalate_to_human:BLOCKED",
      "escalate_to_human:req-legacy",
      "2026-01-01T00:00:00.000Z",
    );
  legacy.close();
  const owner = openFactoryNotepad(resolved.value, openStore);
  owners.push(owner);
  return { owner, context: resolved.value };
}

function reconcile(owner: FactoryNotepadOwner): ReconciliationSummary {
  const result = reconcilePendingEscalations(owner);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("escalateToHuman", () => {
  it("records the pending intent before the alarm and returns the contract envelope", () => {
    const owner = open();
    const result = escalateToHuman(owner, { requestId: "req-1", reasonCode: "ACTION_REQUIRED" });

    expect(Object.keys(result).sort()).toEqual([...ENVELOPE_KEYS].sort());
    expect(result.operation).toBe("escalate_to_human");
    expect(result.status).toBe("escalated");
    expect(result.code).toBeNull();
    expect(result.factoryId).toBe(owner.factoryId);
    expect(result.requestId).toBe("req-1");
    expect(result.intentId).not.toBeNull();
    expect(result.alarm).toMatchObject({
      factoryId: owner.factoryId,
      type: "ESCALATE_ALARM",
      code: "HUMAN_ACTION_REQUIRED",
      reasonCode: "ACTION_REQUIRED",
      message: ALARM_MESSAGES.ACTION_REQUIRED,
      state: "open",
      occurrenceId: result.intentId,
      intentId: result.intentId,
    });
    expect(result.message).toBe(
      `Human action requested. Alarm ${result.alarm?.alarmId} is open; acknowledgement is not resolution.`,
    );

    const intent = owner.db.connection
      .prepare(
        "SELECT intent_type, cell_id, idempotency_key, resource_ref, state FROM factory_intent_log",
      )
      .get() as unknown as Record<string, unknown>;
    expect(intent).toMatchObject({
      intent_type: "tool_call",
      cell_id: null,
      idempotency_key: "escalate_to_human:req-1",
      resource_ref: "escalate_to_human:ACTION_REQUIRED",
      state: "committed",
    });
    expect(rowCount(owner, "factory_alarm_log")).toBe(1);
    expect(listPendingIntents(owner.db)).toEqual([]);
  });

  it("returns the original ids and current alarm state on identical redelivery", () => {
    const owner = open();
    const first = escalateToHuman(owner, { requestId: "req-2", reasonCode: "OTHER" });
    const second = escalateToHuman(owner, { requestId: "req-2", reasonCode: "OTHER" });

    expect(second.status).toBe("duplicate");
    expect(second.code).toBeNull();
    expect(second.intentId).toBe(first.intentId);
    expect(second.alarm).toEqual(first.alarm);
    expect(second.message).toBe(
      `This escalation was already recorded as alarm ${first.alarm?.alarmId}; no second alarm was created.`,
    );
    expect(rowCount(owner, "factory_intent_log")).toBe(1);
    expect(rowCount(owner, "factory_alarm_log")).toBe(1);

    const acknowledged = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: first.alarm?.alarmId ?? "",
      operatorId: "operator-a",
    });
    expect(acknowledged.ok).toBe(true);

    const third = escalateToHuman(owner, { requestId: "req-2", reasonCode: "OTHER" });
    expect(third.status).toBe("duplicate");
    expect(third.alarm).toMatchObject({ state: "acknowledged", acknowledgedBy: "operator-a" });
    expect(third.intentId).toBe(first.intentId);
    expect(third.alarm?.createdAt).toBe(first.alarm?.createdAt);
    expect(rowCount(owner, "factory_alarm_log")).toBe(1);
  });

  it("refuses a changed reason code under the same request id and writes nothing", () => {
    const owner = open();
    const first = escalateToHuman(owner, { requestId: "req-3", reasonCode: "ACTION_REQUIRED" });
    const conflict = escalateToHuman(owner, { requestId: "req-3", reasonCode: "BLOCKED" });

    expect(conflict.status).toBe("refused");
    expect(conflict.code).toBe("INTENT_IDEMPOTENCY_CONFLICT");
    expect(conflict.requestId).toBe("req-3");
    expect(conflict.intentId).toBeNull();
    expect(conflict.alarm).toBeNull();
    expect(conflict.message).toBe(
      "Request req-3 was already used for a different escalation. No new alarm was recorded.",
    );
    expect(rowCount(owner, "factory_intent_log")).toBe(1);
    expect(rowCount(owner, "factory_alarm_log")).toBe(1);
    expect(alarms(owner)).toEqual([first.alarm]);
  });

  it("refuses legacy, unknown, system-only, alias, and case-variant input before any write", () => {
    const owner = open();
    const invalid: readonly unknown[] = [
      {},
      { requestId: "req-invalid" },
      { reasonCode: "ACTION_REQUIRED" },
      { requestId: "req-invalid", reasonCode: "ACTION_REQUIRED", summary: "legacy summary" },
      { requestId: "req-invalid", reasonCode: "ACTION_REQUIRED", message: "caller message" },
      { requestId: "req-invalid", reasonCode: "ACTION_REQUIRED", detail: "caller detail" },
      { requestId: "req-invalid", reasonCode: "ACTION_REQUIRED", factoryId: "factory-2" },
      { requestId: "req-invalid", reasonCode: "ACTION_REQUIRED", factoryDir: "/tmp/other" },
      { requestId: "req-invalid", reasonCode: "ACTION_REQUIRED", reason_code: "BLOCKED" },
      { requestId: "req-invalid", reasonCode: "CARRIER_UNAVAILABLE" },
      { requestId: "req-invalid", reasonCode: "RECONCILIATION_REQUIRED" },
      { requestId: "req-invalid", reasonCode: "action_required" },
      { requestId: "req-invalid", reasonCode: " ACTION_REQUIRED" },
      { requestId: "req-invalid", reasonCode: "ACTION_REQUIRED " },
      { requestId: "req-invalid", reasonCode: "UNKNOWN" },
      { requestId: "req-invalid", reasonCode: 7 },
      { requestId: 7, reasonCode: "ACTION_REQUIRED" },
      null,
      [],
      "ACTION_REQUIRED",
    ];

    for (const args of invalid) {
      const result = escalateToHuman(owner, args);
      expect(result.status, JSON.stringify(args)).toBe("refused");
      expect(result.code, JSON.stringify(args)).toBeNull();
      expect(result.intentId, JSON.stringify(args)).toBeNull();
      expect(result.alarm, JSON.stringify(args)).toBeNull();
      expect(result.message, JSON.stringify(args)).toBe(REFUSED_COPY);
    }
    expect(rowCount(owner, "factory_intent_log")).toBe(0);
    expect(rowCount(owner, "factory_alarm_log")).toBe(0);
  });

  it("accepts only a 1-128 character opaque request id", () => {
    const owner = open();
    const invalid = ["", " req", "req ", "a\u0000b", "a\nb", "x".repeat(129), 123, null];
    for (const requestId of invalid) {
      const result = escalateToHuman(owner, { requestId, reasonCode: "REVIEW_REQUIRED" });
      expect(result.status).toBe("refused");
      expect(result.requestId).toBe("");
      expect(result.message).toBe(REFUSED_COPY);
    }
    expect(rowCount(owner, "factory_alarm_log")).toBe(0);

    const accepted = escalateToHuman(owner, {
      requestId: "x".repeat(128),
      reasonCode: "REVIEW_REQUIRED",
    });
    expect(accepted.status).toBe("escalated");
    expect(rowCount(owner, "factory_alarm_log")).toBe(1);
  });

  it("refuses after its owner is closed without opening a second handle", () => {
    const owner = open();
    owner.close();
    const result = escalateToHuman(owner, { requestId: "req-closed", reasonCode: "OTHER" });
    expect(result.status).toBe("refused");
    expect(result.message).toBe(REFUSED_COPY);
    expect(result.intentId).toBeNull();
    expect(result.alarm).toBeNull();
  });

  it("rolls the intent back when the alarm cannot be written", () => {
    const owner = open();
    // The intent write precedes the alarm write: with the alarm table absent the intent is already
    // durable and pending, but no action was performed, so the terminal write failure rolls it back
    // instead of leaving an unreconcilable pending row that blocks sleep.
    owner.db.connection.exec("ALTER TABLE factory_alarm_log RENAME TO factory_alarm_log_hidden");
    const result = escalateToHuman(owner, { requestId: "req-order", reasonCode: "BLOCKED" });
    expect(result.status).toBe("failed");
    expect(result.intentId).toBeNull();
    expect(result.alarm).toBeNull();
    expect(result.message).toBe(
      "The escalation could not be confirmed. Operator investigation is required.",
    );
    expect(intentStates(owner)).toEqual(["rolled_back"]);
    expect(listPendingIntents(owner.db)).toEqual([]);
    const hidden = owner.db.connection
      .prepare("SELECT COUNT(*) AS count FROM factory_alarm_log_hidden")
      .get() as unknown as { readonly count: number };
    expect(hidden.count).toBe(0);
    owner.db.connection.exec("ALTER TABLE factory_alarm_log_hidden RENAME TO factory_alarm_log");

    // The identity recorded no effect, so a redelivery is refused rather than reported as pending.
    const redelivered = escalateToHuman(owner, { requestId: "req-order", reasonCode: "BLOCKED" });
    expect(redelivered.status).toBe("refused");
    expect(redelivered.intentId).toBeNull();
    expect(redelivered.message).toBe(REFUSED_COPY);
    expect(intentStates(owner)).toEqual(["rolled_back"]);
    expect(rowCount(owner, "factory_alarm_log")).toBe(0);
  });

  it("retries a transient alarm write and records exactly one action alarm", () => {
    const owner = open();
    // The first insert aborts only; the durable state is untouched, so the in-attempt retry lands
    // one alarm and the escalation succeeds.
    let inserts = 0;
    const prepare = owner.db.connection.prepare.bind(owner.db.connection);
    owner.db.connection.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith("INSERT INTO factory_alarm_log")) return statement;
      return {
        ...statement,
        run: (...params: Parameters<typeof statement.run>) => {
          inserts += 1;
          if (inserts === 1) throw new Error("transient");
          return statement.run(...params);
        },
      };
    };
    const result = escalateToHuman(owner, { requestId: "req-transient", reasonCode: "BLOCKED" });
    expect(result.status).toBe("escalated");
    expect(result.intentId).not.toBeNull();
    expect(result.alarm).toMatchObject({
      code: "HUMAN_ACTION_REQUIRED",
      reasonCode: "BLOCKED",
      intentId: result.intentId,
    });
    expect(inserts).toBe(2);
    const recorded = alarms(owner).filter((alarm) => alarm.code === "HUMAN_ACTION_REQUIRED");
    expect(recorded).toHaveLength(1);
    expect(rowCount(owner, "factory_intent_log")).toBe(1);
    expect(intentStates(owner)).toEqual(["committed"]);
    expect(listPendingIntents(owner.db)).toEqual([]);
  });
});

describe("pending escalation reconciliation", () => {
  it("returns reconciliation_required when the alarm is durable but the commit is unconfirmed", () => {
    const owner = open();
    const result = unconfirmedCommit(owner, "req-crash");

    expect(result.status).toBe("reconciliation_required");
    expect(result.code).toBe("PENDING_TOOL_CALL");
    expect(result.message).toBe(RECONCILIATION_COPY);
    expect(result.intentId).not.toBeNull();
    expect(result.alarm).toMatchObject({
      code: "HUMAN_ACTION_REQUIRED",
      reasonCode: "BLOCKED",
      intentId: result.intentId,
    });
    expect(intentStates(owner)).toEqual(["pending"]);
    expect(alarms(owner)).toHaveLength(1);
    expect(listPendingIntents(owner.db)[0]?.intentId).toBe(result.intentId);
  });

  it("reports the pending intent after restart without replaying it", () => {
    const owner = open();
    const crashed = unconfirmedCommit(owner, "req-restart");
    const originalAlarm = crashed.alarm;
    expect(originalAlarm).not.toBeNull();

    expect(reconcile(owner)).toEqual({ confirmed: 1, written: 1 });
    const reported = alarms(owner).find((alarm) => alarm.code === "PENDING_TOOL_CALL");
    expect(reported).toMatchObject({
      code: "PENDING_TOOL_CALL",
      reasonCode: "RECONCILIATION_REQUIRED",
      intentId: crashed.intentId,
    });
    expect(alarms(owner)).toHaveLength(2);
    expect(alarms(owner).find((alarm) => alarm.alarmId === originalAlarm?.alarmId)).toEqual(originalAlarm);

    // A second pass reads the same marker and never writes another one.
    expect(reconcile(owner)).toEqual({ confirmed: 1, written: 0 });
    expect(alarms(owner)).toHaveLength(2);

    // A redelivery of the same request id is reported, never replayed into a second effect.
    const redelivered = escalateToHuman(owner, { requestId: "req-restart", reasonCode: "BLOCKED" });
    expect(redelivered.status).toBe("reconciliation_required");
    expect(redelivered.intentId).toBe(crashed.intentId);
    expect(redelivered.alarm?.alarmId).toBe(reported?.alarmId);
    expect(rowCount(owner, "factory_intent_log")).toBe(1);
    expect(rowCount(owner, "factory_alarm_log")).toBe(2);
    expect(intentStates(owner)).toEqual(["pending"]);
  });

  it("keeps blocking sleep after the alarms are acknowledged", () => {
    const owner = open();
    const crashed = unconfirmedCommit(owner, "req-sleep");
    reconcile(owner);

    const factory: Factory = {
      id: owner.factoryId,
      name: "factory-1",
      charterPath: null,
      runState: "running",
    };
    const blocked = requestSleep(factory, [], listPendingIntents(owner.db));
    expect(blocked.ok).toBe(false);
    if (blocked.ok) throw new Error("sleep must be blocked while an intent is pending");
    expect(blocked.error.code).toBe("SLEEP_PRECONDITION");
    expect(blocked.error.details.pendingIntentIds).toEqual([crashed.intentId]);

    for (const alarm of alarms(owner)) {
      const acknowledged = acknowledgeAlarm(owner.db, {
        factoryId: owner.factoryId,
        alarmId: alarm.alarmId,
        operatorId: "operator-a",
      });
      expect(acknowledged.ok).toBe(true);
    }
    expect(intentStates(owner)).toEqual(["pending"]);
    expect(listPendingIntents(owner.db)).toHaveLength(1);
    expect(requestSleep(factory, [], listPendingIntents(owner.db)).ok).toBe(false);

    expect(reconcile(owner)).toEqual({ confirmed: 1, written: 0 });
    expect(alarms(owner)).toHaveLength(2);
  });

  it("leaves pending intents of other operations to their own owners", () => {
    const owner = open();
    const other = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "other:fixture",
      idempotencyKey: "other-key",
    });
    expect(other.ok).toBe(true);

    expect(reconcile(owner)).toEqual({ confirmed: 0, written: 0 });
    expect(rowCount(owner, "factory_alarm_log")).toBe(0);
    expect(listPendingIntents(owner.db)).toHaveLength(1);
  });

  it("reports a controlled failure when the reconciliation marker cannot be written", () => {
    const owner = open();
    const crashed = unconfirmedCommit(owner, "req-unmarked");
    expect(crashed.status).toBe("reconciliation_required");

    owner.db.connection.exec(
      "CREATE TRIGGER block_marker BEFORE INSERT ON factory_alarm_log BEGIN SELECT RAISE(ABORT, 'marker blocked'); END",
    );
    const redelivered = escalateToHuman(owner, { requestId: "req-unmarked", reasonCode: "BLOCKED" });
    expect(redelivered.status).toBe("failed");
    expect(redelivered.code).toBeNull();
    expect(redelivered.intentId).toBe(crashed.intentId);
    expect(redelivered.alarm).toBeNull();
    expect(redelivered.message).toBe(
      "The escalation could not be confirmed. Operator investigation is required.",
    );

    const discovered = reconcilePendingEscalations(owner);
    expect(discovered.ok).toBe(false);
    if (discovered.ok) throw new Error("a missing marker must not report reconciliation as done");
    expect(discovered.error.code).toBe("FACTORY_NOTEPAD_UNAVAILABLE");

    owner.db.connection.exec("DROP TRIGGER block_marker");
    expect(alarms(owner)).toHaveLength(1);
    expect(intentStates(owner)).toEqual(["pending"]);
  });

  it("returns a controlled error when pending discovery cannot be read", () => {
    const owner = open();
    owner.db.connection.exec("ALTER TABLE factory_intent_log RENAME TO factory_intent_log_hidden");
    const failed = reconcilePendingEscalations(owner);
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("an unreadable intent set must not report an empty queue");
    expect(failed.error.code).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
    expect(rowCount(owner, "factory_alarm_log")).toBe(0);
    owner.db.connection.exec("ALTER TABLE factory_intent_log_hidden RENAME TO factory_intent_log");
  });

  it("returns a controlled error once the owner is closed", () => {
    const owner = open();
    owner.close();
    const result = reconcilePendingEscalations(owner);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("a closed owner must not report an empty queue");
    expect(result.error.code).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
  });

  it("confirms an existing marker by read without starting a write transaction", () => {
    const owner = open();
    const crashed = unconfirmedCommit(owner, "req-confirmed");
    expect(crashed.status).toBe("reconciliation_required");
    expect(reconcile(owner)).toEqual({ confirmed: 1, written: 1 });
    const alarmId = alarms(owner).find((alarm) => alarm.code === "PENDING_TOOL_CALL")?.alarmId;

    // A second open only reads: with writes impossible, a write transaction would fail here.
    owner.db.connection.exec("PRAGMA query_only = ON");
    try {
      expect(reconcile(owner)).toEqual({ confirmed: 1, written: 0 });
      expect(alarms(owner).find((alarm) => alarm.code === "PENDING_TOOL_CALL")?.alarmId).toBe(alarmId);
    } finally {
      owner.db.connection.exec("PRAGMA query_only = OFF");
    }
    expect(alarms(owner)).toHaveLength(2);
  });

  it("refuses a stored marker whose source does not match the pending intent", () => {
    const owner = open();
    const crashed = unconfirmedCommit(owner, "req-mismatch");
    if (crashed.intentId === null) throw new Error("the escalation has no intent id");
    // The marker key matches the pending intent, but the stored source names another intent.
    owner.db.connection
      .prepare(
        `INSERT INTO factory_alarm_log
           (alarm_id, factory_id, alarm_type, code, occurrence_id, intent_id, reason_code, state,
            created_at, acknowledged_at, acknowledged_by)
         VALUES (?, ?, 'ESCALATE_ALARM', 'PENDING_TOOL_CALL', ?, 'foreign-intent',
                 'RECONCILIATION_REQUIRED', 'open', ?, NULL, NULL)`,
      )
      .run("alarm-mismatch", owner.factoryId, crashed.intentId, new Date().toISOString());

    const result = reconcilePendingEscalations(owner);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("a mismatched marker must not confirm reconciliation");
    expect(result.error.code).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
    expect(alarms(owner)).toHaveLength(2);
  });

  it("reconciles a backlog larger than one batch in bounded keyset batches", () => {
    const owner = open();
    // Larger than the 50-row reconciliation batch, so the cursor must advance once.
    const count = 60;
    for (let index = 0; index < count; index += 1) {
      const crashed = unconfirmedCommit(owner, `req-batch-${index}`);
      if (crashed.status !== "reconciliation_required") {
        throw new Error(`fixture ${index} did not reach the crash window`);
      }
    }

    expect(reconcile(owner)).toEqual({ confirmed: count, written: count });
    expect(rowCount(owner, "factory_alarm_log")).toBe(count * 2);

    // The next pass reads every confirmed marker instead of writing one per escalation.
    owner.db.connection.exec("PRAGMA query_only = ON");
    try {
      expect(reconcile(owner)).toEqual({ confirmed: count, written: 0 });
    } finally {
      owner.db.connection.exec("PRAGMA query_only = OFF");
    }
  });

  it("refuses the old owner's action alarm after recovery fenced its claim", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-stale-owner",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the paused owner's pending intent was not recorded");
    }
    const { intent, claimToken } = recorded.value;
    const action = {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED" as const, intentId: intent.intentId, reasonCode: "BLOCKED" as const },
      claim: { intentId: intent.intentId, claimToken, resourceRef: "escalate_to_human:BLOCKED" },
    };
    // The original owner writes its action alarm, then pauses before the terminal commit.
    expect(recordAlarm(owner.db, action).ok).toBe(true);

    // Its lease lapses; a recovery duplicate fences the claim and writes the pending marker.
    owner.db.connection
      .prepare("UPDATE factory_intent_log SET claim_expires_at = 0 WHERE intent_id = ?")
      .run(intent.intentId);
    const recovered = escalateToHuman(owner, {
      requestId: "req-stale-owner",
      reasonCode: "BLOCKED",
    });
    expect(recovered.status).toBe("reconciliation_required");
    expect(recovered.alarm?.code).toBe("PENDING_TOOL_CALL");

    // The paused owner resumes: its alarm transaction must refuse the stale claim.
    const stale = recordAlarm(owner.db, action);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe("CLAIM_LOST");
    expect(
      alarms(owner)
        .map((alarm) => alarm.code)
        .sort(),
    ).toEqual(["HUMAN_ACTION_REQUIRED", "PENDING_TOOL_CALL"]);
  });

  it("migrates pre-claim pending rows with a live claim and settles them only after it lapses", () => {
    const { owner, context } = openLegacy();
    const columns = owner.db.connection
      .prepare("PRAGMA table_info('factory_intent_log')")
      .all() as unknown as { readonly name: string; readonly type: string }[];
    expect(columns.find((column) => column.name === "claim_token")?.type).toBe("TEXT");
    expect(columns.find((column) => column.name === "claim_expires_at")?.type).toBe("INTEGER");

    // The migrated row keeps its claim grace: it is not takeover-eligible on arrival.
    const readClaim = () =>
      owner.db.connection
        .prepare(
          "SELECT claim_token, claim_expires_at FROM factory_intent_log WHERE intent_id = 'legacy-intent'",
        )
        .get() as unknown as {
        readonly claim_token: string | null;
        readonly claim_expires_at: number | null;
      };
    const migrated = readClaim();
    expect(migrated.claim_token).toEqual(expect.any(String));
    expect(migrated.claim_expires_at).toBeGreaterThan(Date.now());
    expect(listPendingIntents(owner.db).map((intent) => intent.intentId)).toEqual(["legacy-intent"]);

    // A request path refuses instead of marking a live migrated claim.
    const noSleep: EscalationClock = {
      now: Date.now,
      sleep: () => {
        throw new Error("a request path must not wait on a migrated claim");
      },
    };
    const refused = reconcilePendingEscalations(owner, "refuse", noSleep);
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("a live migrated claim must not be reconciled at once");
    expect(refused.error.code).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
    expect(alarms(owner)).toEqual([]);

    // Startup waits: the first wait lapses the injected claim, and only then is one marker written.
    let sleeps = 0;
    const clock: EscalationClock = {
      now: Date.now,
      sleep: () => {
        sleeps += 1;
        owner.db.connection.exec(
          "UPDATE factory_intent_log SET claim_expires_at = 0 WHERE state = 'pending'",
        );
      },
    };
    const settled = reconcilePendingEscalations(owner, "wait", clock);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.value).toEqual({ confirmed: 1, written: 1 });
    expect(sleeps).toBeGreaterThan(0);
    expect(alarms(owner).map((alarm) => alarm.code)).toEqual(["PENDING_TOOL_CALL"]);
    expect(intentStates(owner)).toEqual(["pending"]);

    // The upgraded table accepts claim-bearing work and settles it normally.
    const escalated = escalateToHuman(owner, { requestId: "req-after-upgrade", reasonCode: "BLOCKED" });
    expect(escalated.status).toBe("escalated");
    expect(alarms(owner).map((alarm) => alarm.code).sort()).toEqual([
      "HUMAN_ACTION_REQUIRED",
      "PENDING_TOOL_CALL",
    ]);

    // A later open finds the current shape and changes nothing.
    owner.close();
    const reopened = openFactoryNotepad(context, openStore);
    owners.push(reopened);
    const reopenedColumns = (
      reopened.db.connection.prepare("PRAGMA table_info('factory_intent_log')").all() as unknown as {
        readonly name: string;
      }[]
    ).map((column) => column.name);
    expect(reopenedColumns).toEqual(
      expect.arrayContaining(["claim_token", "claim_expires_at", "intent_id", "idempotency_key"]),
    );
    expect(rowCount(reopened, "factory_intent_log")).toBe(2);
    expect(rowCount(reopened, "factory_alarm_log")).toBe(2);
  });

  it("counts a marker written during the takeover as confirmed, not written", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-raced-marker",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the pending intent was not recorded");
    }
    owner.db.connection
      .prepare("UPDATE factory_intent_log SET claim_expires_at = 0 WHERE intent_id = ?")
      .run(recorded.value.intent.intentId);

    // A rival writes the marker between this pass's confirming read and its takeover. The trigger
    // fires on the takeover fence itself, so the row exists before that transaction looks it up,
    // exercising the "found after takeover" branch without timing.
    owner.db.connection.exec(`
      CREATE TRIGGER write_marker_during_takeover BEFORE UPDATE ON factory_intent_log
      WHEN NEW.claim_token IS NOT NULL
      BEGIN
        INSERT INTO factory_alarm_log
          (alarm_id, factory_id, alarm_type, code, occurrence_id, intent_id,
           reason_code, state, created_at, acknowledged_at, acknowledged_by)
        VALUES
          ('raced-marker', '${owner.factoryId}', 'ESCALATE_ALARM', 'PENDING_TOOL_CALL',
           NEW.intent_id, NEW.intent_id, 'RECONCILIATION_REQUIRED', 'open',
           '2026-01-01T00:00:00.000Z', NULL, NULL);
      END
    `);
    try {
      const result = reconcilePendingEscalations(owner);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      // The takeover's own write path found a marker already there: nothing was inserted this pass.
      expect(result.value).toEqual({ confirmed: 1, written: 0 });
    } finally {
      owner.db.connection.exec("DROP TRIGGER write_marker_during_takeover");
    }
    expect(alarms(owner).map((alarm) => alarm.alarmId)).toEqual(["raced-marker"]);
    expect(intentStates(owner)).toEqual(["pending"]);
  });

  it("refuses a live claim from the request path without sleeping, then settles it after expiry", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-live-claim",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the live-claim intent was not recorded");
    }
    const noSleep: EscalationClock = {
      now: Date.now,
      sleep: () => {
        throw new Error("a request path must not sleep on a live claim");
      },
    };

    const refused = reconcilePendingEscalations(owner, "refuse", noSleep);
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("a live claim must not report reconciliation as done");
    expect(refused.error.code).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
    expect(rowCount(owner, "factory_alarm_log")).toBe(0);
    expect(intentStates(owner)).toEqual(["pending"]);

    // The claim lapses; the same non-blocking path takes it over without replaying the escalation.
    owner.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
    const settled = reconcilePendingEscalations(owner, "refuse", noSleep);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.value).toEqual({ confirmed: 1, written: 1 });
    expect(intentStates(owner)).toEqual(["pending"]);

    owner.db.connection.exec("PRAGMA query_only = ON");
    try {
      expect(reconcilePendingEscalations(owner, "refuse", noSleep)).toEqual({
        ok: true,
        value: { confirmed: 1, written: 0 },
      });
    } finally {
      owner.db.connection.exec("PRAGMA query_only = OFF");
    }
  });

  it("waits out a live claim at startup and settles it once the claim lapses", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-startup-wait",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the live-claim intent was not recorded");
    }
    let time = Date.now();
    let sleeps = 0;
    const clock: EscalationClock = {
      now: () => time,
      sleep: (ms) => {
        sleeps += 1;
        time += ms;
        // The crashed owner's claim lapses while this caller waits it out.
        owner.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
      },
    };

    const settled = reconcilePendingEscalations(owner, "wait", clock);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.value).toEqual({ confirmed: 1, written: 1 });
    expect(sleeps).toBe(1);
    expect(intentStates(owner)).toEqual(["pending"]);
    expect(alarms(owner).map((alarm) => alarm.code)).toEqual(["PENDING_TOOL_CALL"]);
  });
});

describe("claim lease timing", () => {
  it("fails a duplicate at its own deadline without fencing or consuming a live claim", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-stalled-winner",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the winner's pending intent was not recorded");
    }
    const intentId = recorded.value.intent.intentId;
    // The winner is already past the old 2 s lease but still inside the protected busy-timeout window.
    owner.db.connection
      .prepare("UPDATE factory_intent_log SET claim_expires_at = ? WHERE intent_id = ?")
      .run(Date.now() + INTENT_CLAIM_TTL_MS - 2_100, intentId);

    // The duplicate's own deadline advances on the injected clock: the test does not wait 5 s.
    const duplicate = escalateToHuman(
      owner,
      { requestId: "req-stalled-winner", reasonCode: "BLOCKED" },
      manualClock(),
    );
    expect(duplicate.status).toBe("failed");
    expect(duplicate.code).toBeNull();
    expect(duplicate.message).toBe(
      "The escalation could not be confirmed. Operator investigation is required.",
    );
    expect(alarms(owner)).toEqual([]);

    const claim = owner.db.connection
      .prepare("SELECT claim_token, claim_expires_at FROM factory_intent_log WHERE intent_id = ?")
      .get(intentId) as unknown as {
      readonly claim_token: string;
      readonly claim_expires_at: number;
    };
    expect(claim.claim_token).toBe(recorded.value.claimToken);
    expect(claim.claim_expires_at).toBeGreaterThan(Date.now());

    // The stalled winner still holds the claim and can commit; no marker was written for it.
    const committed = markIntentCommitted(owner.db, intentId, recorded.value.claimToken);
    expect(committed.ok).toBe(true);
  });

  it("probes a live claim read-only while another writer holds the SQLite lock", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-read-only-probe",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the winner's pending intent was not recorded");
    }
    const intentId = recorded.value.intent.intentId;

    // A concurrent writer holds the lock for the whole duplicate wait. A probe that took
    // `BEGIN IMMEDIATE` would block here for the full busy timeout on every poll.
    const blocker = openStore(owner.db.path);
    blocker.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    try {
      const duplicate = escalateToHuman(
        owner,
        { requestId: "req-read-only-probe", reasonCode: "BLOCKED" },
        manualClock(),
      );
      expect(duplicate.status).toBe("failed");
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }

    expect(alarms(owner)).toEqual([]);
    const claim = owner.db.connection
      .prepare("SELECT claim_token, claim_expires_at FROM factory_intent_log WHERE intent_id = ?")
      .get(intentId) as unknown as {
      readonly claim_token: string;
      readonly claim_expires_at: number;
    };
    expect(claim.claim_token).toBe(recorded.value.claimToken);
    expect(claim.claim_expires_at).toBeGreaterThan(Date.now());
  });

  it("caps a contended takeover at the remaining deadline without a marker", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-lock-budget",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the lapsed intent was not recorded");
    }
    const intentId = recorded.value.intent.intentId;
    // An orphaned claim is takeover-eligible; only the duplicate deadline may stop the takeover.
    owner.db.connection
      .prepare("UPDATE factory_intent_log SET claim_expires_at = 0 WHERE intent_id = ?")
      .run(intentId);

    const blocker = openStore(owner.db.path);
    blocker.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    // Each read advances 1.6 s, so the takeover sees ~200 ms of budget left when it must wait. The
    // held writer lock is what refuses this attempt (SQLITE_BUSY against that remaining budget);
    // the under-lock deadline check has its own uncontended test below in this suite.
    let virtual = 0;
    const clock: EscalationClock = {
      now: () => (virtual += 1_600),
      sleep: () => {
        throw new Error("an orphaned claim must be taken over or failed, never polled");
      },
    };
    try {
      const duplicate = escalateToHuman(
        owner,
        { requestId: "req-lock-budget", reasonCode: "BLOCKED" },
        clock,
      );
      expect(duplicate.status).toBe("failed");
      expect(duplicate.code).toBeNull();
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }

    expect(alarms(owner)).toEqual([]);
    const claim = owner.db.connection
      .prepare("SELECT claim_token, claim_expires_at FROM factory_intent_log WHERE intent_id = ?")
      .get(intentId) as unknown as {
      readonly claim_token: string;
      readonly claim_expires_at: number;
    };
    // The budget expired before the takeover committed: no marker, no claim consumption.
    expect(claim.claim_token).toBe(recorded.value.claimToken);
    expect(claim.claim_expires_at).toBe(0);
  });

  it("caps a first-read-miss insert at the remaining deadline", () => {
    const owner = open();
    // Both first deliveries read before the competing insert exists; this one is left ~200 ms.
    const blocker = openStore(owner.db.path);
    blocker.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    let virtual = 0;
    const clock: EscalationClock = {
      now: () => (virtual += 4_800),
      sleep: () => {
        throw new Error("a first-read miss must not poll");
      },
    };
    try {
      const duplicate = escalateToHuman(
        owner,
        { requestId: "req-first-read-miss", reasonCode: "BLOCKED" },
        clock,
      );
      expect(duplicate.status).toBe("failed");
      expect(duplicate.code).toBeNull();
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }

    // The capped acquisition refused: no intent row and no effect were written after the deadline.
    expect(rowCount(owner, "factory_intent_log")).toBe(0);
    expect(alarms(owner)).toEqual([]);
  });

  it("fails a pending settlement whose probe read crosses the deadline", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-probe-expiry",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the winner's pending intent was not recorded");
    }
    const start = Date.now();
    let reads = 0;
    const clock: EscalationClock = {
      // Deadline, redelivery entry, settle pre-read, then the post-probe sample crosses it.
      now: () => {
        reads += 1;
        return reads === 4 ? start + 5_000 : start;
      },
      sleep: () => {
        throw new Error("a settlement observed after the deadline must not poll");
      },
    };
    const duplicate = escalateToHuman(
      owner,
      { requestId: "req-probe-expiry", reasonCode: "BLOCKED" },
      clock,
    );

    expect(reads).toBe(4);
    expect(duplicate.status).toBe("failed");
    expect(duplicate.intentId).toBe(recorded.value.intent.intentId);
    expect(duplicate.alarm).toBeNull();
    expect(intentStates(owner)).toEqual(["pending"]);
    expect(alarms(owner)).toEqual([]);
  });

  it("fails a committed redelivery read after the deadline", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-late-direct",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the winner's intent was not recorded");
    }
    if (!markIntentCommitted(owner.db, recorded.value.intent.intentId, recorded.value.claimToken).ok) {
      throw new Error("the winner's intent was not committed");
    }
    let samples = 0;
    const clock: EscalationClock = {
      // The deadline sample is on time; the redelivery entry sample lands past it.
      now: () => (samples++ === 0 ? Date.now() : Date.now() + 5_001),
      sleep: () => {
        throw new Error("a committed redelivery must not poll");
      },
    };
    const duplicate = escalateToHuman(
      owner,
      { requestId: "req-late-direct", reasonCode: "BLOCKED" },
      clock,
    );

    expect(duplicate.status).toBe("failed");
    expect(duplicate.code).toBeNull();
    expect(duplicate.intentId).toBe(recorded.value.intent.intentId);
    expect(duplicate.alarm).toBeNull();
    expect(intentStates(owner)).toEqual(["committed"]);
    expect(alarms(owner)).toEqual([]);
  });

  it("fails a committed redelivery whose action alarm read crosses the deadline", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-late-alarm",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the winner's intent was not recorded");
    }
    const { intent, claimToken } = recorded.value;
    // The winner's action alarm is durable before the redelivery reads it.
    const written = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId: intent.intentId, reasonCode: "BLOCKED" },
      claim: { intentId: intent.intentId, claimToken, resourceRef: "escalate_to_human:BLOCKED" },
    });
    if (!written.ok) throw new Error("the winner's action alarm was not recorded");
    if (!markIntentCommitted(owner.db, intent.intentId, claimToken).ok) {
      throw new Error("the winner's intent was not committed");
    }
    const before = alarms(owner);
    const start = Date.now();
    let samples = 0;
    const clock: EscalationClock = {
      // Deadline and redelivery entry are on time; the sample after the alarm read crosses it.
      now: () => (samples++ < 2 ? start : start + 5_001),
      sleep: () => {
        throw new Error("a committed redelivery must not poll");
      },
    };
    const duplicate = escalateToHuman(
      owner,
      { requestId: "req-late-alarm", reasonCode: "BLOCKED" },
      clock,
    );

    expect(samples).toBe(3);
    expect(duplicate.status).toBe("failed");
    expect(duplicate.code).toBeNull();
    expect(duplicate.intentId).toBe(intent.intentId);
    expect(duplicate.alarm).toBeNull();
    expect(intentStates(owner)).toEqual(["committed"]);
    // The durable action alarm the late read found is untouched, not consumed or acknowledged.
    expect(before.map((alarm) => alarm.code)).toEqual(["HUMAN_ACTION_REQUIRED"]);
    expect(alarms(owner)).toEqual(before);
  });

  it("fails a first-read miss that meets a committed rival under the lock at expiry", () => {
    const owner = open();
    const start = Date.now();
    let reads = 0;
    const clock: EscalationClock = {
      // The rival commits between the first read and the lock; the under-lock sample is at expiry.
      now: () => {
        reads += 1;
        if (reads === 2) {
          const rival = recordIntent(owner.db, {
            cellId: null,
            intentType: "tool_call",
            resourceRef: "escalate_to_human:BLOCKED",
            idempotencyKey: "escalate_to_human:req-rival-at-expiry",
          });
          if (!rival.ok || rival.value.outcome !== "recorded") {
            throw new Error("the rival's intent was not recorded");
          }
          if (!markIntentCommitted(owner.db, rival.value.intent.intentId, rival.value.claimToken).ok) {
            throw new Error("the rival's intent was not committed");
          }
          return start;
        }
        return reads === 3 ? start + 5_000 : start;
      },
      sleep: () => {
        throw new Error("a first-read miss must not poll");
      },
    };
    const duplicate = escalateToHuman(
      owner,
      { requestId: "req-rival-at-expiry", reasonCode: "BLOCKED" },
      clock,
    );

    expect(reads).toBe(3);
    expect(duplicate.status).toBe("failed");
    expect(duplicate.code).toBeNull();
    expect(duplicate.alarm).toBeNull();
    // The committed rival is reported as a failure, not a late duplicate, and is left untouched.
    expect(intentStates(owner)).toEqual(["committed"]);
    expect(rowCount(owner, "factory_intent_log")).toBe(1);
    expect(alarms(owner)).toEqual([]);
  });

  it("refuses an expired first-read miss before inserting a claim", () => {
    const owner = open();
    const start = Date.now();
    let reads = 0;
    const clock: EscalationClock = {
      // Both pre-lock samples are on time; the fresh under-lock sample has spent the budget.
      now: () => {
        reads += 1;
        return reads === 3 ? start + 5_000 : start;
      },
      sleep: () => {
        throw new Error("a first-read miss must not poll");
      },
    };
    const duplicate = escalateToHuman(
      owner,
      { requestId: "req-expired-first-miss", reasonCode: "BLOCKED" },
      clock,
    );

    expect(reads).toBe(3);
    expect(duplicate.status).toBe("failed");
    expect(duplicate.code).toBeNull();
    expect(duplicate.alarm).toBeNull();
    expect(rowCount(owner, "factory_intent_log")).toBe(0);
    expect(alarms(owner)).toEqual([]);
  });

  it("refuses a first-read miss whose budget is spent before the lock", () => {
    const owner = open();
    const start = Date.now();
    let reads = 0;
    const clock: EscalationClock = {
      // The first read itself spends the budget; no writer attempt may follow on a zero remainder.
      now: () => {
        reads += 1;
        return reads === 2 ? start + 5_000 : start;
      },
      sleep: () => {
        throw new Error("a first-read miss must not poll");
      },
    };
    const duplicate = escalateToHuman(
      owner,
      { requestId: "req-spent-before-lock", reasonCode: "BLOCKED" },
      clock,
    );

    expect(reads).toBe(2);
    expect(duplicate.status).toBe("failed");
    expect(duplicate.code).toBeNull();
    expect(rowCount(owner, "factory_intent_log")).toBe(0);
    expect(alarms(owner)).toEqual([]);
  });

  it("caps its last poll at the deadline and fails a settlement observed after it", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-late-settlement",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the winner's pending intent was not recorded");
    }
    const { intent, claimToken } = recorded.value;
    // The winner's action alarm is durable; only its terminal commit is still outstanding.
    const action = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId: intent.intentId, reasonCode: "BLOCKED" },
      claim: { intentId: intent.intentId, claimToken, resourceRef: "escalate_to_human:BLOCKED" },
    });
    expect(action.ok).toBe(true);

    const start = Date.now();
    let time = start;
    let reads = 0;
    const slept: number[] = [];
    let committed = false;
    const clock: EscalationClock = {
      // Deadline, redelivery entry, settle pre-read, then the post-probe sample leaves 10 ms.
      now: () => {
        reads += 1;
        if (reads === 4) time = start + 4_990;
        return time;
      },
      sleep: (ms) => {
        slept.push(ms);
        time += ms;
        // The winner commits exactly as the duplicate's wait reaches its deadline.
        committed = markIntentCommitted(owner.db, intent.intentId, claimToken).ok;
      },
    };
    const duplicate = escalateToHuman(
      owner,
      { requestId: "req-late-settlement", reasonCode: "BLOCKED" },
      clock,
    );

    expect(slept).toEqual([10]);
    expect(committed).toBe(true);
    expect(duplicate.status).toBe("failed");
    expect(duplicate.code).toBeNull();
    expect(duplicate.alarm).toBeNull();
    expect(intentStates(owner)).toEqual(["committed"]);
  });

  it("refuses an expired virtual deadline under the lock without a marker", () => {
    const owner = open();
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-under-lock-expiry",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the live-claim intent was not recorded");
    }
    const { intent } = recorded.value;
    const readClaim = () =>
      owner.db.connection
        .prepare("SELECT claim_token, claim_expires_at FROM factory_intent_log WHERE intent_id = ?")
        .get(intent.intentId) as unknown as {
        readonly claim_token: string | null;
        readonly claim_expires_at: number | null;
      };
    const before = readClaim();

    // The lock is free and taken at once, and the claim is still live: only the under-lock deadline
    // check can refuse. Its virtual now is past the deadline while the wall clock is not, so a
    // regression back to `Date.now` would report the live claim instead of an expired deadline.
    const deadlineMs = Date.now() + 30_000;
    const recovered = recordRecoveryMarker(
      owner.db,
      { factoryId: owner.factoryId, intentId: intent.intentId, deadlineMs },
      () => deadlineMs + 1,
    );
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(recovered.value.outcome).toBe("expired");

    // No takeover, no marker, and no recovery token left behind.
    expect(readClaim()).toEqual(before);
    expect(alarms(owner)).toEqual([]);
  });

  it("keeps startup recovery's writer wait at the 5 s bound", () => {
    const owner = open();
    // A claim must outlive the longest protected write this process can wait on.
    expect(INTENT_CLAIM_TTL_MS).toBeGreaterThan(5_000);
    const crashed = unconfirmedCommit(owner, "req-startup-orphan");
    expect(crashed.status).toBe("reconciliation_required");

    // The recovery window is ~30.5 s, but one SQLite write may wait only the configured 5 s.
    const blocker = openStore(owner.db.path);
    blocker.exec("BEGIN IMMEDIATE");
    const started = Date.now();
    try {
      const result = reconcilePendingEscalations(owner);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("a held writer must not consume the whole recovery window");
      expect(result.error.code).toBe("FACTORY_NOTEPAD_UNAVAILABLE");
    } finally {
      blocker.exec("ROLLBACK");
      blocker.close();
    }
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 20_000);
});
