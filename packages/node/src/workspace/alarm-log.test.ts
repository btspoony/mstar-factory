import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  acknowledgeAlarm,
  listAlarms,
  recordAlarm,
  MAX_ALARM_READ_LIMIT,
  MAX_ALARM_SUMMARY_CODE_POINTS,
  type AlarmProjection,
} from "./alarm-log.js";
import { factoryId } from "../domain/ids.js";
import { resolveFactoryRuntimeContext } from "./factory-runtime-context.js";
import { openFactoryNotepad, type FactoryNotepadOwner } from "./factory-notepad.js";
import { listPendingIntents, recordIntent } from "./intent-log.js";

const OWNER_URL = new URL("./factory-notepad.ts", import.meta.url).href;
const ALARM_URL = new URL("./alarm-log.ts", import.meta.url).href;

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
  const owner = openFactoryNotepad(resolved.value);
  owners.push(owner);
  return owner;
}

function record(owner: FactoryNotepadOwner, intentId: string, summary = "Human action requested"): AlarmProjection {
  const result = recordAlarm(owner.db, {
    factoryId: owner.factoryId,
    source: { code: "HUMAN_ACTION_REQUIRED", intentId },
    summary,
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

/** The projection's exact key set; a field added to the read shape must be a deliberate change. */
const PROJECTION_KEYS = [
  "acknowledgedAt",
  "acknowledgedBy",
  "alarmId",
  "code",
  "createdAt",
  "factoryId",
  "intentId",
  "occurrenceId",
  "state",
  "summary",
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
  it("maps each code to its source identity and returns the controlled projection", () => {
    const owner = open(newDir("mstar-alarm-"));

    const action = record(owner, "intent-1");
    const carrier = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "CARRIER_UNAVAILABLE", attemptId: "attempt-1" },
      summary: "Factory action carrier unavailable before provider request",
    });
    const pending = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "PENDING_TOOL_CALL", intentId: "intent-2" },
      summary: "A previous escalation is pending reconciliation",
    });
    if (!carrier.ok || !pending.ok) throw new Error("fixture alarm was refused");

    expect(action.type).toBe("ESCALATE_ALARM");
    expect(action.occurrenceId).toBe("intent-1");
    expect(action.intentId).toBe("intent-1");
    expect(carrier.value.alarm.code).toBe("CARRIER_UNAVAILABLE");
    expect(carrier.value.alarm.occurrenceId).toBe("attempt-1");
    expect(carrier.value.alarm.intentId).toBeNull();
    expect(pending.value.alarm.occurrenceId).toBe("intent-2");
    expect(pending.value.alarm.intentId).toBe("intent-2");
    expect(action.state).toBe("open");
    expect(action.acknowledgedAt).toBeNull();
    expect(action.acknowledgedBy).toBeNull();
    expect(Object.keys(action).sort()).toEqual(PROJECTION_KEYS);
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

  it("returns the original record on identical redelivery", () => {
    const owner = open(newDir("mstar-alarm-"));

    const first = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1" },
      summary: "Human action requested",
    });
    const second = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1" },
      summary: "Human action requested",
    });
    if (!first.ok || !second.ok) throw new Error("fixture alarm was refused");

    expect(first.value.outcome).toBe("recorded");
    expect(second.value.outcome).toBe("duplicate");
    expect(second.value.alarm).toEqual(first.value.alarm);
    expect(rowCount(owner)).toBe(1);
  });

  it("treats whitespace-equivalent plain summaries as duplicates", () => {
    const owner = open(newDir("mstar-alarm-"));
    const source = { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1" } as const;

    const first = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source,
      summary: "Factory unavailable",
    });
    const second = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source,
      summary: "  Factory\t  unavailable \n",
    });
    if (!first.ok || !second.ok) throw new Error("fixture alarm was refused");

    expect(first.value.outcome).toBe("recorded");
    expect(second.value.outcome).toBe("duplicate");
    expect(second.value.alarm).toEqual(first.value.alarm);
    expect(second.value.alarm.summary).toBe("Factory unavailable");
    expect(rowCount(owner)).toBe(1);
  });

  it("refuses a changed payload under the same key and preserves the original", () => {
    const owner = open(newDir("mstar-alarm-"));
    const original = record(owner, "intent-1", "First summary");

    const conflict = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1" },
      summary: "Second summary",
    });

    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe("ALARM_IDENTITY_CONFLICT");
    expect(conflict.error.details["alarmId"]).toBe(original.alarmId);
    const listed = listAlarms(owner.db, owner.factoryId);
    expect(listed.alarms.map((alarm) => alarm.summary)).toEqual(["First summary"]);
    expect(rowCount(owner)).toBe(1);
  });

  it("conflicts on two different sensitive summaries under the same key", () => {
    const owner = open(newDir("mstar-alarm-"));
    const original = record(owner, "intent-1", "password=first-secret");
    const duplicate = record(owner, "intent-1", "  password=first-secret \n");
    const conflict = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1" },
      summary: "password=second-secret",
    });

    expect(original.summary).toBe("[summary withheld: sensitive detail]");
    expect(duplicate.alarmId).toBe(original.alarmId);
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error.code).toBe("ALARM_IDENTITY_CONFLICT");
    // Both originals are gone from storage; only the withheld text and the row remain.
    const listed = listAlarms(owner.db, owner.factoryId).alarms;
    expect(listed).toHaveLength(1);
    expect(listed[0]?.summary).toBe("[summary withheld: sensitive detail]");
    expect(JSON.stringify(listed)).not.toContain("first-secret");
    expect(JSON.stringify(listed)).not.toContain("second-secret");
    expect(rowCount(owner)).toBe(1);
  });

  it("withholds the whole summary when any sensitive form appears, before SQL and node reads", () => {
    const owner = open(newDir("mstar-alarm-"));
    const cases = [
      "/Users/alice/private financial report.txt",
      "private/notes",
      "carrier failed for /Users/alice/private notes.txt",
      "password=short",
      `sk-${"a".repeat(20)}`,
      `Bearer ${"b".repeat(12)}`,
      "https://api.provider.example/v1/chat",
      "~/.ssh/alarm-key",
      "C:\\Users\\alice\\private notes.txt",
    ];

    for (const [index, summary] of cases.entries()) {
      const alarm = record(owner, `intent-${index}`, summary);
      const stored = owner.db.connection
        .prepare("SELECT summary FROM factory_alarm_log WHERE alarm_id = ?")
        .get(alarm.alarmId) as unknown as { readonly summary: string };
      const exposed = JSON.stringify(
        listAlarms(owner.db, owner.factoryId, { limit: MAX_ALARM_READ_LIMIT }).alarms,
      );

      expect(alarm.summary).toBe("[summary withheld: sensitive detail]");
      expect(stored.summary).toBe(alarm.summary);
      for (const fragment of ["alice", "private", "notes", "financial", "short", "sk-", "provider", "ssh"]) {
        expect(exposed).not.toContain(fragment);
      }
    }
  });

  it("keeps ordinary prose unchanged, including slash prose", () => {
    const owner = open(newDir("mstar-alarm-"));

    for (const [index, prose] of [
      "ready/not ready and/or tokenizer untouched",
      "Factory action carrier unavailable before provider request",
      "alpha/beta",
    ].entries()) {
      const alarm = record(owner, `intent-${index}`, prose);
      expect(alarm.summary, prose).toBe(prose);
    }
  });

  it("bounds the summary by code points and refuses an empty one", () => {
    const owner = open(newDir("mstar-alarm-"));
    const source = { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-1" } as const;
    const rejected = ["", "   ", "a".repeat(MAX_ALARM_SUMMARY_CODE_POINTS + 1), "😀".repeat(MAX_ALARM_SUMMARY_CODE_POINTS + 1)];

    for (const summary of rejected) {
      const result = recordAlarm(owner.db, { factoryId: owner.factoryId, source, summary });
      expect(result.ok, JSON.stringify(summary.slice(0, 12))).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("ALARM_INVALID");
    }
    // 500 code points of a surrogate pair is still inside the bound.
    expect(
      recordAlarm(owner.db, {
        factoryId: owner.factoryId,
        source,
        summary: "😀".repeat(MAX_ALARM_SUMMARY_CODE_POINTS),
      }).ok,
    ).toBe(true);
  });

  it("refuses an invalid source identity", () => {
    const owner = open(newDir("mstar-alarm-"));

    const empty = recordAlarm(owner.db, {
      factoryId: owner.factoryId,
      source: { code: "PENDING_TOOL_CALL", intentId: "" },
      summary: "A previous escalation is pending reconciliation",
    });

    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.code).toBe("ALARM_INVALID");
  });

  it("keeps alarm rows across close and reopen", () => {
    const state = newDir("mstar-alarm-");
    const first = open(state);
    const alarm = record(first, "intent-1");
    first.close();

    const reopened = open(state);

    expect(listAlarms(reopened.db, reopened.factoryId).alarms.map((row) => row.alarmId)).toEqual([alarm.alarmId]);
  });
});

describe("listAlarms", () => {
  it("is factory-scoped, bounded, and stable by (createdAt, alarmId)", () => {
    const owner = open(newDir("mstar-alarm-"));
    for (const intentId of ["intent-3", "intent-1", "intent-2"]) record(owner, intentId, `summary ${intentId}`);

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
      recorded.push(record(owner, `intent-${index}`, `summary ${index}`));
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
      actor: "operator-a",
    });
    expect(acknowledged.ok).toBe(true);
    if (!acknowledged.ok) return;
    expect(acknowledged.value.state).toBe("acknowledged");
  });
});

describe("acknowledgeAlarm", () => {
  it("transitions only open -> acknowledged and preserves the first actor and time", () => {
    const owner = open(newDir("mstar-alarm-"));
    const original = record(owner, "intent-1", "First summary");

    const first = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: original.alarmId,
      actor: "operator-a",
    });
    const second = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: original.alarmId,
      actor: "operator-b",
    });
    if (!first.ok || !second.ok) throw new Error("fixture acknowledgement was refused");

    expect(first.value.state).toBe("acknowledged");
    expect(first.value.acknowledgedBy).toBe("operator-a");
    expect(first.value.acknowledgedAt).not.toBeNull();
    expect(second.value).toEqual(first.value);
    // Nothing but the acknowledgement fields moved.
    expect({ ...first.value, state: "open", acknowledgedAt: null, acknowledgedBy: null }).toEqual(original);
    expect(rowCount(owner)).toBe(1);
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
    const alarm = record(owner, intent.value.intent.intentId);

    const acknowledged = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: alarm.alarmId,
      actor: "operator-a",
    });
    acknowledgeAlarm(owner.db, { factoryId: owner.factoryId, alarmId: alarm.alarmId, actor: "operator-a" });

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
      actor: "operator-a",
    });
    const crossFactory = acknowledgeAlarm(alpha.db, {
      factoryId: beta.factoryId,
      alarmId: alarm.alarmId,
      actor: "operator-a",
    });

    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error.code).toBe("NOT_FOUND");
    expect(crossFactory.ok).toBe(false);
    if (!crossFactory.ok) expect(crossFactory.error.code).toBe("NOT_FOUND");
    expect(listAlarms(alpha.db, alpha.factoryId).alarms[0]?.state).toBe("open");
  });

  it("refuses an invalid actor and stores no credential-shaped identity", () => {
    const owner = open(newDir("mstar-alarm-"));
    const alarm = record(owner, "intent-1");
    const secret = `sk-${"b".repeat(20)}`;

    const empty = acknowledgeAlarm(owner.db, { factoryId: owner.factoryId, alarmId: alarm.alarmId, actor: "" });
    const tooLong = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: alarm.alarmId,
      actor: "a".repeat(129),
    });
    const redacted = acknowledgeAlarm(owner.db, {
      factoryId: owner.factoryId,
      alarmId: alarm.alarmId,
      actor: `operator ${secret}`,
    });
    if (!redacted.ok) throw new Error(redacted.error.message);

    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error.code).toBe("ALARM_INVALID");
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.error.code).toBe("ALARM_INVALID");
    expect(redacted.value.acknowledgedBy).toBe("[withheld: sensitive detail]");
    expect(JSON.stringify(redacted.value)).not.toContain(secret);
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
import { openFactoryNotepad } from ${JSON.stringify(OWNER_URL)};
import { recordAlarm } from ${JSON.stringify(ALARM_URL)};
const [factoryDir, barrierPath] = process.argv.slice(2);
const owner = openFactoryNotepad({ factoryId: "factory-1", factoryDir });
process.stdout.write("ready\\n");
while (!existsSync(barrierPath)) await new Promise((resolve) => setTimeout(resolve, 5));
const result = recordAlarm(owner.db, {
  factoryId: "factory-1",
  source: { code: "HUMAN_ACTION_REQUIRED", intentId: "intent-shared" },
  summary: "Human action requested",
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
