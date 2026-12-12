import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeAlarm,
  ALARM_MESSAGES,
  listAlarms,
  recordAlarm,
  MAX_ALARM_READ_LIMIT,
  type AlarmClaim,
  type AlarmProjection,
  type CallerReasonCode,
} from "./alarm-log.js";
import { factoryId } from "../domain/ids.js";
import { resolveFactoryRuntimeContext } from "./factory-runtime-context.js";
import { openFactoryNotepad, type FactoryNotepadOwner } from "./factory-notepad.js";
import { listPendingIntents, recordIntent } from "./intent-log.js";
import { openStore } from "./store-runtime.js";

const OWNER_URL = new URL("./factory-notepad.ts", import.meta.url).href;
const ALARM_URL = new URL("./alarm-log.ts", import.meta.url).href;
const STORE_URL = new URL("./store-runtime.ts", import.meta.url).href;

const dirs: string[] = [];
const owners: FactoryNotepadOwner[] = [];
const children: ChildProcess[] = [];

function newDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

/** Opens through the process registry and tracks the owner for cleanup. */
function open(stateDir: string, id = "factory-1"): FactoryNotepadOwner {
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId: id });
  if (!resolved.ok) throw new Error(resolved.error.message);
  const owner = openFactoryNotepad(resolved.value, openStore);
  owners.push(owner);
  return owner;
}

function record(
  owner: FactoryNotepadOwner,
  intentId: string,
  reasonCode: CallerReasonCode = "ACTION_REQUIRED",
): AlarmProjection {
  const result = recordAlarm(owner.db, {
    factoryId: owner.factoryId,
    source: { code: "HUMAN_ACTION_REQUIRED", intentId, reasonCode },
  });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.alarm;
}

function rowCount(owner: FactoryNotepadOwner): number {
  const row = owner.db.connection
    .prepare("SELECT COUNT(*) AS count FROM factory_alarm_log")
    .get() as unknown as { readonly count: number };
  return row.count;
}

/** The projection's exact key set; a field added to the read shape must be deliberate. */
const PROJECTION_KEYS = [
  "acknowledgedAt",
  "acknowledgedBy",
  "alarmId",
  "code",
  "createdAt",
  "factoryId",
  "intentId",
  "message",
  "occurrenceId",
  "reasonCode",
  "state",
  "type",
];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface ChildRun {
  readonly child: ChildProcess;
  readonly stdout: string[];
  readonly done: Promise<void>;
}

function startChild(script: string, args: readonly string[]): ChildRun {
  const child = spawn(process.execPath, [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  const stdout: string[] = [];
  let buffer = "";
  const out = child.stdout;
  if (out !== null) {
    out.setEncoding("utf8");
    out.on("data", (chunk: string) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        stdout.push(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    });
  }
  // The ES2023 lib here has no `Promise.withResolvers`; the child's own exit settles this.
  const done = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => {
      if (buffer.length > 0) stdout.push(buffer);
      resolve();
    });
  });
  return { child, stdout, done };
}

async function waitForLine(run: ChildRun, line: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (run.stdout.includes(line)) return;
    await sleep(20);
  }
  throw new Error(`the fixture child never printed ${JSON.stringify(line)}`);
}

/** A child script always lives in its own directory, never inside the factory root. */
function writeScript(source: string): string {
  const path = join(newDir("mstar-alarm-fixture-"), "child.mjs");
  writeFileSync(path, source);
  return path;
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const owner of owners.splice(0)) if (!owner.closed) owner.close();
  await Promise.all(dirs.splice(0).map(async (dir) => rmSync(dir, { recursive: true, force: true })));
});

describe("recordAlarm", () => {
  it("persists only the closed reason code and derives the fixed message", () => {
    const owner = open(newDir("mstar-alarm-"));

    const action = record(owner, "intent-1");
    const carrier = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "CARRIER_UNAVAILABLE", attemptId: "attempt-1" },
    });
    const pending = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "PENDING_TOOL_CALL", intentId: "intent-2" },
    });
    if (!carrier.ok || !pending.ok) throw new Error("fixture alarm was refused");

    expect(action.type).toBe("ESCALATE_ALARM");
    expect(action.code).toBe("HUMAN_ACTION_REQUIRED");
    expect(action.reasonCode).toBe("ACTION_REQUIRED");
    expect(action.message).toBe(ALARM_MESSAGES.ACTION_REQUIRED);
    expect(action.occurrenceId).toBe("intent-1");
    expect(action.intentId).toBe("intent-1");
    expect(carrier.value.alarm.reasonCode).toBe("CARRIER_UNAVAILABLE");
    expect(carrier.value.alarm.message).toBe(ALARM_MESSAGES.CARRIER_UNAVAILABLE);
    expect(carrier.value.alarm.occurrenceId).toBe("attempt-1");
    expect(carrier.value.alarm.intentId).toBeNull();
    expect(pending.value.alarm.reasonCode).toBe("RECONCILIATION_REQUIRED");
    expect(pending.value.alarm.message).toBe(ALARM_MESSAGES.RECONCILIATION_REQUIRED);
    expect(pending.value.alarm.occurrenceId).toBe("intent-2");
    expect(Object.keys(action).sort()).toEqual(PROJECTION_KEYS);

    // The row persists the code only: no message, summary, or other derived text column.
    const row = owner.db.connection
      .prepare("SELECT * FROM factory_alarm_log WHERE alarm_id = ?")
      .get(action.alarmId) as unknown as Record<string, unknown>;
    expect(row["reason_code"]).toBe("ACTION_REQUIRED");
    expect(Object.keys(row)).not.toContain("message");
    expect(Object.keys(row)).not.toContain("summary");
    expect(Object.values(row)).not.toContain(ALARM_MESSAGES.ACTION_REQUIRED);
  });

  it("accepts every caller-selectable reason code and derives each message", () => {
    const owner = open(newDir("mstar-alarm-"));
    const codes: readonly CallerReasonCode[] = [
      "ACTION_REQUIRED",
      "CLARIFICATION_REQUIRED",
      "REVIEW_REQUIRED",
      "BLOCKED",
      "OTHER",
    ];

    for (const [index, code] of codes.entries()) {
      const alarm = record(owner, `intent-${index}`, code);
      expect(alarm.reasonCode, code).toBe(code);
      expect(alarm.message, code).toBe(ALARM_MESSAGES[code]);
    }
  });

  it("refuses unknown, alias, case-variant, and system-only reason codes before any row", () => {
    const owner = open(newDir("mstar-alarm-"));
    const invalid = [
      "ACTION",
      "action_required",
      "ACTION-REQUIRED",
      " action_required ",
      "CARRIER_UNAVAILABLE",
      "RECONCILIATION_REQUIRED",
      "",
    ];

    for (const [index, reasonCode] of invalid.entries()) {
      const result = recordAlarm(owner.db, {
        factoryId: owner.factoryId,
        source: {
          code: "HUMAN_ACTION_REQUIRED",
          intentId: `intent-${index}`,
          reasonCode: reasonCode as CallerReasonCode,
        },
      });
      expect(result.ok, reasonCode).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("ALARM_INVALID");
    }
    expect(rowCount(owner)).toBe(0);
  });

  it("refuses legacy summary/message/detail and unknown fields before any row", () => {
    const owner = open(newDir("mstar-alarm-"));
    const legacy = [
      { factoryId: owner.factoryId, source: { code: "HUMAN_ACTION_REQUIRED", intentId: "i", reasonCode: "OTHER" }, summary: "free text" },
      { factoryId: owner.factoryId, source: { code: "HUMAN_ACTION_REQUIRED", intentId: "i", reasonCode: "OTHER" }, message: "free text" },
      { factoryId: owner.factoryId, source: { code: "HUMAN_ACTION_REQUIRED", intentId: "i", reasonCode: "OTHER" }, detail: "free text" },
      { factoryId: owner.factoryId, source: { code: "HUMAN_ACTION_REQUIRED", intentId: "i", reasonCode: "OTHER" }, actor: "free text" },
      { factoryId: owner.factoryId, source: { code: "HUMAN_ACTION_REQUIRED", intentId: "i", reasonCode: "OTHER", message: "free text" } },
      { factoryId: owner.factoryId, source: { code: "HUMAN_ACTION_REQUIRED", intentId: "i", reasonCode: "OTHER", summary: "free text" } },
      { factoryId: owner.factoryId, source: { code: "CARRIER_UNAVAILABLE", attemptId: "a", reasonCode: "CARRIER_UNAVAILABLE" } },
    ];

    for (const input of legacy) {
      const result = recordAlarm(owner.db, input as unknown as Parameters<typeof recordAlarm>[1]);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("ALARM_INVALID");
    }
    expect(rowCount(owner)).toBe(0);
  });

  it("records nothing on the console: the durable row is the authority", () => {
    const owner = open(newDir("mstar-alarm-"));
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logs = vi.spyOn(console, "log").mockImplementation(() => undefined);

    record(owner, "intent-1");

    expect(listAlarms(owner.db, owner.factoryId).alarms).toHaveLength(1);
    expect(errors).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
  });

  it("returns the original record on identical redelivery and conflicts on a changed reason", () => {
    const owner = open(newDir("mstar-alarm-"));
    const original = record(owner, "intent-1", "ACTION_REQUIRED");

    const duplicate = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1", reasonCode: "ACTION_REQUIRED" },
    });
    const conflict = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1", reasonCode: "CLARIFICATION_REQUIRED" },
    });
    if (!duplicate.ok) throw new Error(duplicate.error.message);

    expect(duplicate.value.outcome).toBe("duplicate");
    expect(duplicate.value.alarm).toEqual(original);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe("ALARM_IDENTITY_CONFLICT");
    expect(conflict.error.details["alarmId"]).toBe(original.alarmId);
    const listed = listAlarms(owner.db, owner.factoryId).alarms;
    expect(listed.map((alarm) => alarm.reasonCode)).toEqual(["ACTION_REQUIRED"]);
    expect(listed[0]?.message).toBe(ALARM_MESSAGES.ACTION_REQUIRED);
    expect(rowCount(owner)).toBe(1);
  });

  it("records an action alarm only under the current unexpired claim of its intent", () => {
    const owner = open(newDir("mstar-alarm-"));
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-claim",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the claim fixture was not recorded");
    }
    const { intent, claimToken } = recorded.value;
    const claim = (overrides: Partial<AlarmClaim> = {}): AlarmClaim => ({
      intentId: intent.intentId,
      claimToken,
      resourceRef: "escalate_to_human:BLOCKED",
      ...overrides,
    });
    const input = (claimOverride: AlarmClaim = claim()) => ({
      factoryId: owner.factoryId,
      source: {
        code: "HUMAN_ACTION_REQUIRED" as const,
        intentId: intent.intentId,
        reasonCode: "BLOCKED" as const,
      },
      claim: claimOverride,
    });

    // The live matching claim records the one action alarm.
    expect(recordAlarm(owner.db, input()).ok).toBe(true);

    // A replaced token and a changed intent resource both refuse inside the alarm transaction.
    for (const stale of [
      claim({ claimToken: "other-token" }),
      claim({ resourceRef: "escalate_to_human:OTHER" }),
    ]) {
      const refused = recordAlarm(owner.db, input(stale));
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.error.code).toBe("CLAIM_LOST");
    }

    // A lapsed expiry is equally fenced: no second row and no new effect.
    owner.db.connection
      .prepare("UPDATE factory_intent_log SET claim_expires_at = 0 WHERE intent_id = ?")
      .run(intent.intentId);
    const lapsed = recordAlarm(owner.db, input());
    expect(lapsed.ok).toBe(false);
    if (!lapsed.ok) expect(lapsed.error.code).toBe("CLAIM_LOST");
    expect(rowCount(owner)).toBe(1);
  });

  it("keeps alarm rows across close and reopen", () => {
    const state = newDir("mstar-alarm-");
    const first = open(state);
    const alarm = record(first, "intent-1");
    first.close();

    const reopened = open(state);

    expect(listAlarms(reopened.db, reopened.factoryId).alarms.map((row) => row.alarmId)).toEqual([
      alarm.alarmId,
    ]);
  });
});

describe("listAlarms", () => {
  it("is factory-scoped, bounded, and stable by (createdAt, alarmId)", () => {
    const owner = open(newDir("mstar-alarm-"));
    for (const intentId of ["intent-3", "intent-1", "intent-2"]) record(owner, intentId);

    const all = listAlarms(owner.db, owner.factoryId).alarms;
    const sorted = [...all].sort((left, right) =>
      left.createdAt === right.createdAt
        ? left.alarmId < right.alarmId
          ? -1
          : left.alarmId > right.alarmId
            ? 1
            : 0
        : left.createdAt < right.createdAt
          ? -1
          : 1,
    );

    expect(all).toHaveLength(3);
    expect(all).toEqual(sorted);
    expect(listAlarms(owner.db, owner.factoryId, { limit: 2 }).alarms).toEqual(all.slice(0, 2));
    expect(listAlarms(owner.db, owner.factoryId, { limit: 0 }).alarms).toEqual(all.slice(0, 1));
    expect(listAlarms(owner.db, owner.factoryId, { limit: MAX_ALARM_READ_LIMIT + 10 }).alarms).toEqual(all);
    // Another factory's identity on this handle sees nothing, so a route cannot widen its scope.
    expect(listAlarms(owner.db, factoryId("factory-b")).alarms).toEqual([]);
  });

  it("reads an empty list when the notepad has no alarm rows", () => {
    const owner = open(newDir("mstar-alarm-"));

    expect(listAlarms(owner.db, owner.factoryId).alarms).toEqual([]);
    expect(listAlarms(owner.db, owner.factoryId).next).toBeNull();
  });

  it("traverses past the read bound with a keyset cursor and acknowledges the last alarm", () => {
    const owner = open(newDir("mstar-alarm-"));
    const recorded: AlarmProjection[] = [];
    for (let index = 0; index < MAX_ALARM_READ_LIMIT + 5; index += 1) {
      recorded.push(record(owner, `intent-${index}`));
    }
    const expected = [...recorded]
      .sort((left, right) =>
        left.createdAt === right.createdAt
          ? left.alarmId < right.alarmId
            ? -1
            : left.alarmId > right.alarmId
              ? 1
              : 0
          : left.createdAt < right.createdAt
            ? -1
            : 1,
      )
      .map((alarm) => alarm.alarmId);

    const first = listAlarms(owner.db, owner.factoryId, { limit: MAX_ALARM_READ_LIMIT });
    expect(first.alarms).toHaveLength(MAX_ALARM_READ_LIMIT);
    expect(first.next).not.toBeNull();
    const second = listAlarms(owner.db, owner.factoryId, {
      limit: MAX_ALARM_READ_LIMIT,
      ...(first.next === null ? {} : { after: first.next }),
    });
    expect(second.alarms).toHaveLength(5);
    expect(second.next).toBeNull();

    // The traversal is complete, ordered, and gap-free across the page bound.
    expect([...first.alarms, ...second.alarms].map((alarm) => alarm.alarmId)).toEqual(expected);
    const last = second.alarms[second.alarms.length - 1];
    expect(last?.alarmId).toBe(expected[expected.length - 1]);

    // The row beyond the old bound is discoverable and acknowledgeable by its durable id.
    const acknowledged = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: last?.alarmId ?? "",
      operatorId: "operator-a",
    });
    expect(acknowledged.ok).toBe(true);
    if (!acknowledged.ok) return;
    expect(acknowledged.value.state).toBe("acknowledged");
  }, 15_000);
});

describe("acknowledgeAlarm", () => {
  it("records the validated operator id and preserves the first actor and time", () => {
    const owner = open(newDir("mstar-alarm-"));
    const original = record(owner, "intent-1");

    const first = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: original.alarmId,
      operatorId: "operator-a",
    });
    const second = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: original.alarmId,
      operatorId: "operator-b",
    });
    if (!first.ok || !second.ok) throw new Error("fixture acknowledgement was refused");

    expect(first.value.state).toBe("acknowledged");
    expect(first.value.acknowledgedBy).toBe("operator-a");
    expect(first.value.acknowledgedAt).not.toBeNull();
    expect(second.value).toEqual(first.value);
    // Nothing but the acknowledgement fields moved, including the derived message.
    expect({ ...first.value, state: "open", acknowledgedAt: null, acknowledgedBy: null }).toEqual(original);
    expect(rowCount(owner)).toBe(1);
  });

  it("refuses a missing, invalid, or request-body operator identity before any state change", () => {
    const owner = open(newDir("mstar-alarm-"));
    const alarm = record(owner, "intent-1");
    const invalid = [
      undefined,
      "",
      " leading",
      "trailing ",
      "with space",
      "/slash",
      "back\\slash",
      "-leading-dash",
      "a".repeat(129),
      "emoji🙂",
    ];

    for (const operatorId of invalid) {
      const result = acknowledgeAlarm(owner.db, {
        factoryId: owner.factoryId,
        alarmId: alarm.alarmId,
        operatorId: operatorId as unknown as string,
      });
      expect(result.ok, String(operatorId)).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("ALARM_INVALID");
    }
    // The request-body `actor` is not an accepted field at all.
    const actor = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: alarm.alarmId,
      actor: "operator-a",
    } as unknown as Parameters<typeof acknowledgeAlarm>[1]);
    expect(actor.ok).toBe(false);
    if (!actor.ok) expect(actor.error.code).toBe("ALARM_INVALID");

    expect(listAlarms(owner.db, owner.factoryId).alarms[0]?.state).toBe("open");
  });

  it("changes no intent or pending state", () => {
    const owner = open(newDir("mstar-alarm-"));
    const intent = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "tool:escalate_to_human",
      idempotencyKey: "factory-1:escalate_to_human:request-1",
    });
    if (!intent.ok) throw new Error(intent.error.message);
    const alarm = record(owner, intent.value.intent.intentId, "REVIEW_REQUIRED");

    const acknowledged = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: alarm.alarmId,
      operatorId: "operator-a",
    });
    acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: alarm.alarmId,
      operatorId: "operator-a",
    });

    expect(acknowledged.ok).toBe(true);
    const pending = listPendingIntents(owner.db);
    expect(pending.map((row) => row.intentId)).toEqual([intent.value.intent.intentId]);
    expect(pending[0]?.state).toBe("pending");
    expect(rowCount(owner)).toBe(1);
  });

  it("answers NOT_FOUND for an unknown alarm and never crosses a factory scope", () => {
    const state = newDir("mstar-alarm-");
    const alpha = open(state, "factory-a");
    const beta = open(state, "factory-b");
    const alarm = record(alpha, "intent-1");

    const unknown = acknowledgeAlarm(alpha.db, {
      factoryId: alpha.factoryId,
      alarmId: "no-such-alarm",
      operatorId: "operator-a",
    });
    const crossFactory = acknowledgeAlarm(alpha.db, {
      factoryId: beta.factoryId,
      alarmId: alarm.alarmId,
      operatorId: "operator-a",
    });

    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("NOT_FOUND");
    expect(crossFactory.ok).toBe(false);
    if (!crossFactory.ok) expect(crossFactory.error.code).toBe("NOT_FOUND");
    expect(listAlarms(alpha.db, alpha.factoryId).alarms[0]?.state).toBe("open");
  });
});

describe("two-process alarm contention", () => {
  it(
    "records one winner when two processes race the same alarm key",
    async () => {
      const state = newDir("mstar-alarm-");
      // Create the WAL schema and alarm table before the race so both children open an existing file.
      open(state).close();
      const barrier = join(newDir("mstar-alarm-barrier-"), "go");
      const script = await writeScript(`
import { existsSync } from "node:fs";
import { openStore } from ${JSON.stringify(STORE_URL)};
import { openFactoryNotepad } from ${JSON.stringify(OWNER_URL)};
import { recordAlarm } from ${JSON.stringify(ALARM_URL)};
const [factoryDir, barrierPath] = process.argv.slice(2);
const owner = openFactoryNotepad({ factoryId: "factory-1", factoryDir }, openStore);
process.stdout.write("ready\\n");
while (!existsSync(barrierPath)) await new Promise((resolve) => setTimeout(resolve, 5));
const result = recordAlarm(owner.db, {
  factoryId: "factory-1",
  source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-shared", reasonCode: "OTHER" },
});
process.stdout.write("result: " + (result.ok ? result.value.outcome : result.error.code) + "\\n");
owner.close();
`);

      const left = startChild(script, [join(state, "factories", "factory-1"), barrier]);
      const right = startChild(script, [join(state, "factories", "factory-1"), barrier]);
      await Promise.all([waitForLine(left, "ready"), waitForLine(right, "ready")]);
      writeFileSync(barrier, "");
      await Promise.all([left.done, right.done]);

      const outcomes = [left, right]
        .flatMap((run) => run.stdout.filter((line) => line.startsWith("result: ")))
        .map((line) => line.slice("result: ".length))
        .sort();
      expect(outcomes).toEqual(["duplicate", "recorded"]);

      const reopened = open(state);
      expect(listAlarms(reopened.db, reopened.factoryId).alarms).toHaveLength(1);
    },
    20_000,
  );
});
