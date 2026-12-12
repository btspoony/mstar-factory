import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { factoryId } from "../domain/index.js";
import { listAlarms, type AlarmProjection } from "../workspace/alarm-log.js";
import { openFactoryNotepad, type FactoryNotepadOwner } from "../workspace/factory-notepad.js";
import { readFactories, writeFactory } from "../workspace/factory-registry.js";
import { resolveFactoryRuntimeContext } from "../workspace/factory-runtime-context.js";
import { escalateToHuman, type EscalationResult } from "../workspace/factory-tools.js";
import { listPendingIntents } from "../workspace/intent-log.js";
import { openLeaseDb } from "../workspace/lease.js";
import { cli } from "./factory-tools.js";
import { openStore } from "../workspace/store-runtime.js";

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL("./factory-tools.ts", import.meta.url));

const dirs: string[] = [];
const owners: FactoryNotepadOwner[] = [];

function newStateDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mstar-factory-tools-cli-")));
  dirs.push(dir);
  return dir;
}

/** A factory the CLI admits: the registry entry it reads and the root on disk it requires. */
async function seedFactory(stateDir: string, factoryId = "factory-1"): Promise<void> {
  await registerFactory(stateDir, factoryId);
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
  if (!resolved.ok) throw new Error(resolved.error.message);
}

function openOwner(stateDir: string, factoryId = "factory-1"): FactoryNotepadOwner {
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
  if (!resolved.ok) throw new Error(resolved.error.message);
  const owner = openFactoryNotepad(resolved.value, openStore);
  owners.push(owner);
  return owner;
}

/** The Hub's durable registry entry; the CLI only reads this file. */
async function registerFactory(stateDir: string, id = "factory-1"): Promise<void> {
  const db = await openLeaseDb(stateDir, openStore);
  try {
    writeFactory(db, { id: factoryId(id), name: "Cell One", charterPath: null, runState: "running" });
  } finally {
    db.close();
  }
}

function argvFor(stateDir: string, requestId: string, reasonCode: string): string[] {
  return [
    "--state-dir",
    stateDir,
    "--factory-id",
    "factory-1",
    "--request-id",
    requestId,
    "--reason-code",
    reasonCode,
  ];
}

interface Run {
  readonly code: number;
  readonly raw: string;
  readonly body: Record<string, unknown>;
}

function run(argv: readonly string[]): Run {
  let raw = "";
  const code = cli(argv, (text) => {
    raw += text;
  });
  return {
    code,
    raw,
    // Usage output is not JSON; reading the body on a usage run is a test bug, not a CLI state.
    get body(): Record<string, unknown> {
      return JSON.parse(raw) as Record<string, unknown>;
    },
  };
}

function count(owner: FactoryNotepadOwner, table: "factory_intent_log" | "factory_alarm_log"): number {
  const row = owner.db.connection
    .prepare(`SELECT COUNT(*) AS count FROM ${table}`)
    .get() as unknown as { readonly count: number };
  return row.count;
}

/**
 * The intent states as a multiset. Two rows written in the same millisecond share a `created_at`, so
 * neither row order nor `ORDER BY created_at` names a stable sequence; only membership is asserted.
 */
function intentStates(owner: FactoryNotepadOwner): readonly string[] {
  const rows = owner.db.connection
    .prepare("SELECT state FROM factory_intent_log")
    .all() as unknown as { readonly state: string }[];
  return rows.map((row) => row.state).sort();
}

function alarms(owner: FactoryNotepadOwner): readonly AlarmProjection[] {
  return listAlarms(owner.db, owner.factoryId).alarms;
}

/** The receipt shape both adapters must share; ids/timestamps stay per record. */
function logical(result: EscalationResult): Record<string, unknown> {
  return {
    operation: result.operation,
    status: result.status,
    code: result.code,
    factoryId: result.factoryId,
    requestId: result.requestId,
    hasIntent: result.intentId !== null,
    alarm:
      result.alarm === null
        ? null
        : {
            type: result.alarm.type,
            code: result.alarm.code,
            reasonCode: result.alarm.reasonCode,
            message: result.alarm.message,
            state: result.alarm.state,
            intentBound: result.alarm.intentId === result.intentId,
            occurrenceBound: result.alarm.occurrenceId === result.intentId,
          },
  };
}

/** The copy with its durable id replaced, so two records can be compared as one receipt. */
function withoutAlarmId(result: EscalationResult): string {
  return result.alarm === null ? result.message : result.message.replace(result.alarm.alarmId, "{alarmId}");
}

afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("factory-tools cli", () => {
  it("accepts exactly the four operator flags and nothing else", async () => {
    const stateDir = newStateDir();
    const base = argvFor(stateDir, "req-usage", "ACTION_REQUIRED");
    const usageCases: readonly (readonly string[])[] = [
      [],
      base.slice(0, -1),
      [...base, "--summary", "legacy"],
      [...base, "--message", "legacy"],
      [...base, "--detail", "legacy"],
      [...base, "--factory-dir", "/tmp/elsewhere"],
      [...base, "--reason-code", "BLOCKED"],
      // A known flag in value position is a value, so this is refused only because `--state-dir`
      // then appears twice and the four-flag set can no longer be completed.
      ["--state-dir", "--factory-id", ...base],
      ["positional", ...base],
      ["--help", ...base],
    ];
    for (const argv of usageCases) {
      const { code, raw } = run(argv);
      expect(code, JSON.stringify(argv)).toBe(2);
      expect(raw).toContain("usage: factory-tools");
    }
    expect(existsSync(join(stateDir, "factories"))).toBe(false);
  });

  it("refuses invalid operation input with the shared receipt before creating any factory state", async () => {
    const stateDir = newStateDir();
    const cases: readonly (readonly [string, string])[] = [
      ["req-fresh", "CARRIER_UNAVAILABLE"],
      ["req-fresh", "RECONCILIATION_REQUIRED"],
      ["req-fresh", "action_required"],
      ["req-fresh", "ACTION_REQUIRED "],
      ["x".repeat(129), "ACTION_REQUIRED"],
      [" req-fresh", "ACTION_REQUIRED"],
    ];
    for (const [requestId, reasonCode] of cases) {
      const { code, body } = run(argvFor(stateDir, requestId, reasonCode));
      expect(code, `${requestId}/${reasonCode}`).toBe(1);
      expect(body).toEqual({
        operation: "escalate_to_human",
        status: "refused",
        code: null,
        factoryId: "factory-1",
        requestId: requestId.length <= 128 && requestId === requestId.trim() ? requestId : "",
        intentId: null,
        alarm: null,
        message: "The escalation was refused. No new alarm was recorded.",
      });
    }
    expect(existsSync(join(stateDir, "factories"))).toBe(false);
  });

  it("accepts a request id that starts with -- because the core owns the value boundary", async () => {
    const stateDir = newStateDir();
    await seedFactory(stateDir);
    const { code, body } = run(argvFor(stateDir, "--req-1", "ACTION_REQUIRED"));
    expect(code).toBe(0);
    expect(body.status).toBe("escalated");
    expect(body.requestId).toBe("--req-1");
    expect(count(openOwner(stateDir), "factory_alarm_log")).toBe(1);
  });

  it("accepts a request id equal to a flag literal and still refuses a truly missing value", async () => {
    const stateDir = newStateDir();
    await seedFactory(stateDir);
    // `--reason-code` is a core-valid opaque request id; only an absent value is a missing value.
    const { code, body } = run(argvFor(stateDir, "--reason-code", "ACTION_REQUIRED"));
    expect(code).toBe(0);
    expect(body.status).toBe("escalated");
    expect(body.requestId).toBe("--reason-code");

    // A value position with no following token stays a usage error.
    expect(run(["--state-dir", stateDir, "--factory-id", "factory-1", "--request-id"]).code).toBe(2);
  });

  it("prints the usage for --help and writes nothing", async () => {
    const { code, raw } = run(["--help"]);
    expect(code).toBe(0);
    expect(raw.trim()).toBe(
      "usage: factory-tools --state-dir <dir> --factory-id <id> --request-id <id> --reason-code <code>",
    );
  });

  it("escalates once, reports the duplicate, and refuses a changed reason code", async () => {
    const stateDir = newStateDir();
    await seedFactory(stateDir);
    const first = run(argvFor(stateDir, "req-cli", "ACTION_REQUIRED"));
    expect(first.code).toBe(0);
    expect(first.body.status).toBe("escalated");
    expect(first.body.factoryId).toBe("factory-1");
    expect(first.body.requestId).toBe("req-cli");
    const alarm = first.body.alarm as AlarmProjection;

    const second = run(argvFor(stateDir, "req-cli", "ACTION_REQUIRED"));
    expect(second.code).toBe(0);
    expect(second.body.status).toBe("duplicate");
    expect(second.body.intentId).toBe(first.body.intentId);
    expect(second.body.alarm).toEqual(first.body.alarm);

    const conflict = run(argvFor(stateDir, "req-cli", "BLOCKED"));
    expect(conflict.code).toBe(1);
    expect(conflict.body.status).toBe("refused");
    expect(conflict.body.code).toBe("INTENT_IDEMPOTENCY_CONFLICT");
    expect(conflict.body.message).toBe(
      "Request req-cli was already used for a different escalation. No new alarm was recorded.",
    );

    const invalid = run(argvFor(stateDir, "req-cli-2", "CARRIER_UNAVAILABLE"));
    expect(invalid.code).toBe(1);
    expect(invalid.body.status).toBe("refused");
    expect(invalid.body.code).toBeNull();

    const owner = openOwner(stateDir);
    expect(count(owner, "factory_intent_log")).toBe(1);
    expect(count(owner, "factory_alarm_log")).toBe(1);
    expect(listPendingIntents(owner.db)).toEqual([]);
    expect(alarms(owner)[0]?.alarmId).toBe(alarm.alarmId);
  });

  it("refuses an unregistered factory id before creating any state", async () => {
    const stateDir = newStateDir();
    await registerFactory(stateDir, "factory-1");
    const argv = argvFor(stateDir, "req-unknown", "ACTION_REQUIRED");
    argv[3] = "factory-2";

    const { code, body } = run(argv);
    expect(code).toBe(1);
    expect(body).toEqual({
      operation: "escalate_to_human",
      status: "refused",
      code: "FACTORY_NOT_REGISTERED",
      factoryId: "factory-2",
      requestId: "req-unknown",
      intentId: null,
      alarm: null,
      message: "The escalation was refused. No new alarm was recorded.",
    });
    // The CLI read the registry; it did not create the factory or write the Hub database.
    expect(existsSync(join(stateDir, "factories"))).toBe(false);
    const db = await openLeaseDb(stateDir, openStore);
    try {
      expect(readFactories(db).map((factory) => factory.id)).toEqual(["factory-1"]);
    } finally {
      db.close();
    }
  });

  it("refuses a registered factory id with no existing root without creating one", async () => {
    const stateDir = newStateDir();
    await registerFactory(stateDir);
    const { code, body } = run(argvFor(stateDir, "req-unknown", "ACTION_REQUIRED"));
    expect(code).toBe(1);
    // The root check runs after the registry read and refuses before either component exists.
    expect(body).toMatchObject({ status: "refused", code: "FACTORY_ROOT_UNSAFE" });
    expect(existsSync(join(stateDir, "factories"))).toBe(false);
  });

  it("reconciles a crashed escalation before recording a new one", async () => {
    const stateDir = newStateDir();
    await registerFactory(stateDir);
    const owner = openOwner(stateDir);
    // The reachable crash window: a pending escalate_to_human intent with its durable alarm, uncommitted.
    owner.db.connection.exec(
      "CREATE TRIGGER block_commit BEFORE UPDATE ON factory_intent_log BEGIN SELECT RAISE(ABORT, 'commit blocked'); END",
    );
    const crashed = escalateToHuman(owner, { requestId: "req-crash", reasonCode: "BLOCKED" });
    owner.db.connection.exec("DROP TRIGGER block_commit");
    // The lapsed lease is injected, so the CLI's restart pass settles at once instead of waiting.
    owner.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
    expect(crashed.status).toBe("reconciliation_required");
    owner.close();

    const result = run(argvFor(stateDir, "req-after-crash", "ACTION_REQUIRED"));
    expect(result.code).toBe(0);
    expect(result.body.status).toBe("escalated");

    const reopened = openOwner(stateDir);
    // The prior pending escalation now carries its deduplicated PENDING_TOOL_CALL marker.
    const codes = alarms(reopened).map((alarm) => [alarm.code, alarm.state]);
    expect(codes).toContainEqual(["PENDING_TOOL_CALL", "open"]);
    expect(codes).toContainEqual(["HUMAN_ACTION_REQUIRED", "open"]);
    expect(intentStates(reopened)).toEqual(["committed", "pending"]);
  });

  it("refuses and closes the owner when restart reconciliation fails", async () => {
    const stateDir = newStateDir();
    await registerFactory(stateDir);
    const owner = openOwner(stateDir);
    owner.db.connection.exec(
      "CREATE TRIGGER block_commit BEFORE UPDATE ON factory_intent_log BEGIN SELECT RAISE(ABORT, 'commit blocked'); END",
    );
    escalateToHuman(owner, { requestId: "req-crash", reasonCode: "BLOCKED" });
    owner.db.connection.exec("DROP TRIGGER block_commit");
    owner.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");
    // Every later alarm insert fails, so the pending escalation cannot be given its marker.
    owner.db.connection.exec(
      "CREATE TRIGGER block_marker BEFORE INSERT ON factory_alarm_log BEGIN SELECT RAISE(ABORT, 'marker blocked'); END",
    );
    owner.close();

    const result = run(argvFor(stateDir, "req-blocked", "ACTION_REQUIRED"));
    expect(result.code).toBe(1);
    // The refusal names the notepad surface, not the pending escalation: nothing was attempted.
    expect(result.body).toMatchObject({ status: "refused", code: "FACTORY_NOTEPAD_OPEN_FAILED" });
    expect(result.body.message).toContain("could not be reconciled");

    const reopened = openOwner(stateDir);
    expect(intentStates(reopened)).toEqual(["pending"]);
    // The refused call wrote no new intent or alarm.
    expect(count(reopened, "factory_intent_log")).toBe(1);
    expect(count(reopened, "factory_alarm_log")).toBe(1);
  });

  it("reports an unreadable registry as unavailable instead of unregistered", async () => {
    const stateDir = newStateDir();
    const db = openStore(join(stateDir, "hub-state.sqlite"));
    db.exec("CREATE TABLE factories (junk TEXT)");
    db.close();

    const { code, body } = run(argvFor(stateDir, "req-unreadable", "ACTION_REQUIRED"));
    expect(code).toBe(1);
    expect(body).toEqual({
      operation: "escalate_to_human",
      status: "refused",
      code: "FACTORY_REGISTRY_UNAVAILABLE",
      factoryId: "factory-1",
      requestId: "req-unreadable",
      intentId: null,
      alarm: null,
      message:
        "The factory registry could not be read. The escalation was refused and no new alarm was recorded.",
    });
    expect(existsSync(join(stateDir, "factories"))).toBe(false);

    // No registry database at all still means nothing was registered, not that it is unreadable.
    const absent = run(argvFor(newStateDir(), "req-absent", "ACTION_REQUIRED"));
    expect(absent.body).toMatchObject({ status: "refused", code: "FACTORY_NOT_REGISTERED" });
  });

  it("reports an inaccessible registry path as unavailable without a raw diagnostic", async () => {
    const stateFile = join(newStateDir(), "state-file");
    writeFileSync(stateFile, "");

    const { code, raw, body } = run(argvFor(stateFile, "req-file-state", "ACTION_REQUIRED"));
    expect(code).toBe(1);
    expect(body).toEqual({
      operation: "escalate_to_human",
      status: "refused",
      code: "FACTORY_REGISTRY_UNAVAILABLE",
      factoryId: "factory-1",
      requestId: "req-file-state",
      intentId: null,
      alarm: null,
      message:
        "The factory registry could not be read. The escalation was refused and no new alarm was recorded.",
    });
    expect(raw).not.toContain(stateFile);
    expect(raw).not.toContain("ENOTDIR");
  });

  it("refuses an unresolvable state dir and an unsafe registered factory root", async () => {
    const relative = run(argvFor("relative/state", "req-rel", "ACTION_REQUIRED"));
    expect(relative.code).toBe(1);
    expect(relative.body).toMatchObject({ status: "refused", code: "FACTORY_ROOT_UNSAFE" });
    expect(relative.body).not.toHaveProperty("error");
    expect(relative.body).not.toHaveProperty("details");

    const stateDir = newStateDir();
    await registerFactory(stateDir);
    mkdirSync(join(stateDir, "elsewhere"), { recursive: true });
    mkdirSync(join(stateDir, "factories"), { recursive: true });
    symlinkSync(join(stateDir, "elsewhere"), join(stateDir, "factories", "factory-1"));

    const unsafe = run(argvFor(stateDir, "req-id", "ACTION_REQUIRED"));
    expect(unsafe.code).toBe(1);
    expect(unsafe.body).toMatchObject({ status: "refused", code: "FACTORY_ROOT_UNSAFE" });
    expect(existsSync(join(stateDir, "factories", "factory-1", "notepad.sqlite"))).toBe(false);
  });

  it("reports a notepad that cannot be opened as a controlled failure", async () => {
    const stateDir = newStateDir();
    await registerFactory(stateDir);
    const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });
    if (!resolved.ok) throw new Error(resolved.error.message);
    mkdirSync(join(resolved.value.factoryDir, "notepad.sqlite"));

    const { code, body } = run(argvFor(stateDir, "req-bad-db", "ACTION_REQUIRED"));
    expect(code).toBe(1);
    // The receipt names the notepad surface and still carries the opener's own cause.
    expect(body).toMatchObject({ status: "failed", code: "FACTORY_NOTEPAD_OPEN_FAILED" });
    expect(body.error).toBeUndefined();
    expect(body.message).toContain("The factory notepad could not be opened: ");
    expect(body.message).toContain("notepad.sqlite");
  });

  it("refuses a path-shaped factory selection without echoing it", async () => {
    const stateDir = newStateDir();
    await registerFactory(stateDir);
    const selection = join(stateDir, "factories", "factory-1");
    const argv = argvFor(stateDir, "req-path", "ACTION_REQUIRED");
    argv[3] = selection;

    const { code, raw, body } = run(argv);
    expect(code).toBe(1);
    expect(body).toEqual({
      operation: "escalate_to_human",
      status: "refused",
      code: "FACTORY_NOT_REGISTERED",
      factoryId: "",
      requestId: "req-path",
      intentId: null,
      alarm: null,
      message: "The escalation was refused. No new alarm was recorded.",
    });
    expect(raw).not.toContain(stateDir);
    expect(raw).not.toContain("factories");
  });
});

describe("cli and core parity", () => {
  it("produces identical logical receipts and state transitions", async () => {
    const coreStateDir = newStateDir();
    const cliStateDir = newStateDir();
    await seedFactory(cliStateDir);
    const coreOwner = openOwner(coreStateDir);

    const coreFirst = escalateToHuman(coreOwner, {
      requestId: "parity-1",
      reasonCode: "CLARIFICATION_REQUIRED",
    });
    const coreSecond = escalateToHuman(coreOwner, {
      requestId: "parity-1",
      reasonCode: "CLARIFICATION_REQUIRED",
    });

    const cliFirstRun = run(argvFor(cliStateDir, "parity-1", "CLARIFICATION_REQUIRED"));
    const cliSecondRun = run(argvFor(cliStateDir, "parity-1", "CLARIFICATION_REQUIRED"));
    const cliFirst = cliFirstRun.body as unknown as EscalationResult;
    const cliSecond = cliSecondRun.body as unknown as EscalationResult;

    expect([cliFirstRun.code, cliSecondRun.code]).toEqual([0, 0]);
    expect(logical(coreFirst)).toEqual(logical(cliFirst));
    expect(logical(coreSecond)).toEqual(logical(cliSecond));
    expect(coreFirst.status).toBe("escalated");
    expect(coreSecond.status).toBe("duplicate");
    expect(withoutAlarmId(coreFirst)).toBe(withoutAlarmId(cliFirst));
    expect(withoutAlarmId(coreSecond)).toBe(withoutAlarmId(cliSecond));

    const cliOwner = openOwner(cliStateDir);
    expect(count(coreOwner, "factory_intent_log")).toBe(count(cliOwner, "factory_intent_log"));
    expect(count(coreOwner, "factory_alarm_log")).toBe(count(cliOwner, "factory_alarm_log"));
    expect(intentStates(coreOwner)).toEqual(intentStates(cliOwner));
    expect(alarms(coreOwner).map((alarm) => [alarm.code, alarm.reasonCode, alarm.state])).toEqual(
      alarms(cliOwner).map((alarm) => [alarm.code, alarm.reasonCode, alarm.state]),
    );
  });

  it("represents an opaque request id through both flag forms", async () => {
    const stateDir = newStateDir();
    await seedFactory(stateDir);

    const equalForm = run([
      `--state-dir=${stateDir}`,
      "--factory-id=factory-1",
      "--request-id=--review-42",
      "--reason-code=ACTION_REQUIRED",
    ]);
    expect(equalForm.code).toBe(0);
    expect(equalForm.body.status).toBe("escalated");
    expect(equalForm.body.requestId).toBe("--review-42");

    const quotedValue = run([
      "--state-dir",
      stateDir,
      "--factory-id",
      "factory-1",
      "--request-id",
      "--review-42",
      "--reason-code",
      "ACTION_REQUIRED",
    ]);
    expect(quotedValue.code).toBe(0);
    expect(quotedValue.body.status).toBe("duplicate");
    expect(quotedValue.body.intentId).toBe(equalForm.body.intentId);
    expect(quotedValue.body.alarm).toEqual(equalForm.body.alarm);
  });

  it("runs through the package bin entry as an installed command", async () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { readonly bin?: Readonly<Record<string, string>> };
    const target = manifest.bin?.["factory-tools"];
    if (target === undefined) throw new Error("the package has no factory-tools bin entry");

    // What a package manager installs: a bin-directory command that runs the manifest's target.
    const executable = fileURLToPath(new URL(`../../${target}`, import.meta.url));
    const binDir = realpathSync(mkdtempSync(join(tmpdir(), "mstar-factory-tools-bin-")));
    dirs.push(binDir);
    const command = join(binDir, "factory-tools");
    symlinkSync(executable, command);

    const stateDir = newStateDir();
    await seedFactory(stateDir);
    const invoked = (args: readonly string[]) => execFileAsync(command, args, { encoding: "utf8" });

    const first = JSON.parse(
      (await invoked(argvFor(stateDir, "bin-1", "CLARIFICATION_REQUIRED"))).stdout,
    ) as EscalationResult;
    expect(first.status).toBe("escalated");
    const second = JSON.parse(
      (await invoked(argvFor(stateDir, "bin-1", "CLARIFICATION_REQUIRED"))).stdout,
    ) as EscalationResult;
    expect(second.status).toBe("duplicate");
    expect(second.intentId).toBe(first.intentId);

    await expect(invoked(argvFor(stateDir, "bin-1", "BLOCKED"))).rejects.toMatchObject({ code: 1 });
    await expect(invoked(["--summary", "legacy"])).rejects.toMatchObject({ code: 2 });
  });

  it("runs the real binary over the same core", async () => {
    const stateDir = newStateDir();
    await seedFactory(stateDir);
    const argv = argvFor(stateDir, "req-smoke", "REVIEW_REQUIRED");

    const first = await execFileAsync(process.execPath, [CLI_PATH, ...argv], { encoding: "utf8" });
    const firstBody = JSON.parse(first.stdout) as EscalationResult;
    expect(firstBody.status).toBe("escalated");
    expect(firstBody.alarm?.reasonCode).toBe("REVIEW_REQUIRED");

    const second = await execFileAsync(process.execPath, [CLI_PATH, ...argv], { encoding: "utf8" });
    const secondBody = JSON.parse(second.stdout) as EscalationResult;
    expect(secondBody.status).toBe("duplicate");
    expect(secondBody.intentId).toBe(firstBody.intentId);

    const owner = openOwner(stateDir);
    expect(count(owner, "factory_alarm_log")).toBe(1);
    expect(count(owner, "factory_intent_log")).toBe(1);

    await expect(
      execFileAsync(process.execPath, [CLI_PATH, ...argv, "--summary", "legacy"], {
        encoding: "utf8",
      }),
    ).rejects.toMatchObject({ code: 2 });
  });
});
