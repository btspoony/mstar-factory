import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { listAlarms, recordAlarm } from "./alarm-log.js";
import { openFactoryNotepad, type FactoryNotepadOwner } from "./factory-notepad.js";
import { resolveFactoryRuntimeContext } from "./factory-runtime-context.js";
import type { EscalationResult } from "./factory-tools.js";
import { listPendingIntents, markIntentCommitted, recordIntent } from "./intent-log.js";
import { openStore } from "./store-runtime.js";

const CHILD_PATH = fileURLToPath(new URL("../../test/fixtures/factory-tools.concurrency-child.ts", import.meta.url));
const MIGRATION_CHILD_PATH = fileURLToPath(new URL("../../test/fixtures/intent-migration-child.ts", import.meta.url));

const dirs: string[] = [];
const owners: FactoryNotepadOwner[] = [];

function newStateDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "mstar-factory-tools-race-")));
  dirs.push(dir);
  return dir;
}

function openOwner(stateDir: string): FactoryNotepadOwner {
  const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });
  if (!resolved.ok) throw new Error(resolved.error.message);
  const owner = openFactoryNotepad(resolved.value, openStore);
  owners.push(owner);
  return owner;
}

/** The pre-claim notepad shape: claim columns absent, so every open must add them. */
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

function seedPreClaimNotepad(stateDir: string): void {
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
      "escalate_to_human:req-legacy-pending",
      "2026-01-01T00:00:00.000Z",
    );
  legacy.close();
}

interface RunningEscalation {
  readonly done: Promise<EscalationResult>;
  /** Resolves once the child announced it read the live pending claim and is waiting. */
  readonly observed: Promise<void>;
  readonly running: () => boolean;
  stop(): void;
}

/** One real escalation in its own OS process; the same-user credentials are the test's own. */
function startEscalation(stateDir: string, requestId: string, reasonCode: string): RunningEscalation {
  const child = spawn(
    process.execPath,
    [CHILD_PATH, stateDir, "factory-1", requestId, reasonCode],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  let resolveObserved: () => void = () => undefined;
  const observed = new Promise<void>((resolve) => {
    resolveObserved = resolve;
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
    if (stderr.includes("observed-pending")) resolveObserved();
  });
  const done = new Promise<EscalationResult>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(`escalation process exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as EscalationResult);
      } catch {
        reject(new Error(`escalation process printed ${JSON.stringify(stdout)}`));
      }
    });
  });
  // A test that abandons the process must not turn its close into an unhandled rejection.
  void done.catch(() => undefined);
  return {
    done,
    observed,
    running: () => child.exitCode === null,
    stop: () => child.kill("SIGKILL"),
  };
}

function codes(owner: FactoryNotepadOwner): readonly string[] {
  return listAlarms(owner.db, owner.factoryId)
    .alarms.map((alarm) => alarm.code)
    .sort();
}

afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("same-key escalation across processes", () => {
  it("waits for a live winner and returns its committed alarm without a marker", async () => {
    const stateDir = newStateDir();
    const owner = openOwner(stateDir);
    const recorded = recordIntent(owner.db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "escalate_to_human:BLOCKED",
      idempotencyKey: "escalate_to_human:req-live",
    });
    if (!recorded.ok || recorded.value.outcome !== "recorded") {
      throw new Error("the winner's pending intent was not recorded");
    }
    const intentId = recorded.value.intent.intentId;

    const duplicate = startEscalation(stateDir, "req-live", "BLOCKED");
    try {
      // The child announces its first wait only after its read-only probe saw the live claim.
      await duplicate.observed;
      expect(duplicate.running()).toBe(true);
      expect(listAlarms(owner.db, owner.factoryId).alarms).toEqual([]);

      const written = recordAlarm(owner.db, {
        factoryId: owner.factoryId,
        source: { code: "HUMAN_ACTION_REQUIRED", intentId, reasonCode: "BLOCKED" },
        claim: {
          intentId,
          claimToken: recorded.value.claimToken,
          resourceRef: "escalate_to_human:BLOCKED",
        },
      });
      if (!written.ok) throw new Error(written.error.message);
      const committed = markIntentCommitted(owner.db, intentId, recorded.value.claimToken);
      expect(committed.ok).toBe(true);

      const result = await duplicate.done;
      expect(result.status).toBe("duplicate");
      expect(result.intentId).toBe(intentId);
      expect(result.alarm?.alarmId).toBe(written.value.alarm.alarmId);
      expect(result.message).toContain(written.value.alarm.alarmId);
      expect(codes(owner)).toEqual(["HUMAN_ACTION_REQUIRED"]);
      expect(listPendingIntents(owner.db)).toEqual([]);
    } finally {
      duplicate.stop();
    }
  }, 20_000);

  it("takes over a crashed owner's lapsed claim without replaying the escalation", async () => {
    const stateDir = newStateDir();
    const owner = openOwner(stateDir);
    // The crash window: the action alarm is durable and the fenced commit never completes.
    owner.db.connection.exec(
      "CREATE TRIGGER block_commit BEFORE UPDATE ON factory_intent_log BEGIN SELECT RAISE(ABORT, 'commit blocked'); END",
    );
    let crashed: EscalationResult;
    try {
      crashed = await startEscalation(stateDir, "req-crash", "BLOCKED").done;
    } finally {
      owner.db.connection.exec("DROP TRIGGER block_commit");
    }
    expect(crashed.status).toBe("reconciliation_required");
    const intentId = crashed.intentId;
    if (intentId === null) throw new Error("the crashed escalation has no intent");
    const original = crashed.alarm;
    expect(original?.code).toBe("HUMAN_ACTION_REQUIRED");

    // The crashed owner's lease is injected as lapsed: recovery must not sleep a real 30 s lease.
    owner.db.connection.exec("UPDATE factory_intent_log SET claim_expires_at = 0");

    // The next identical call finds the lapsed lease, fences it, and marks only: no replay.
    const survivor = await startEscalation(stateDir, "req-crash", "BLOCKED").done;
    expect(survivor.status).toBe("reconciliation_required");
    expect(survivor.code).toBe("PENDING_TOOL_CALL");
    expect(survivor.intentId).toBe(intentId);
    expect(survivor.alarm).toMatchObject({
      code: "PENDING_TOOL_CALL",
      reasonCode: "RECONCILIATION_REQUIRED",
      intentId,
      occurrenceId: intentId,
    });

    const open = listAlarms(owner.db, owner.factoryId).alarms;
    expect(codes(owner)).toEqual(["HUMAN_ACTION_REQUIRED", "PENDING_TOOL_CALL"]);
    expect(open.find((alarm) => alarm.code === "HUMAN_ACTION_REQUIRED")).toEqual(original);
    expect(open.find((alarm) => alarm.code === "PENDING_TOOL_CALL")?.alarmId).toBe(
      survivor.alarm?.alarmId,
    );
    expect(listPendingIntents(owner.db).map((intent) => intent.intentId)).toEqual([intentId]);
  }, 30_000);

  it("upgrades a pre-claim notepad when two processes open it at once", async () => {
    const stateDir = newStateDir();
    seedPreClaimNotepad(stateDir);

    const [first, second] = await Promise.all([
      startEscalation(stateDir, "req-legacy-a", "ACTION_REQUIRED").done,
      startEscalation(stateDir, "req-legacy-b", "ACTION_REQUIRED").done,
    ]);
    // Both processes found (or waited for) the claim-aware shape and wrote through it.
    expect(first.status).toBe("escalated");
    expect(second.status).toBe("escalated");

    const owner = openOwner(stateDir);
    const columns = (
      owner.db.connection.prepare("PRAGMA table_info('factory_intent_log')").all() as unknown as {
        readonly name: string;
      }[]
    ).map((column) => column.name);
    expect(columns).toEqual(expect.arrayContaining(["claim_token", "claim_expires_at"]));
    // The migrated row is not claim-less: it keeps its grace period and is not taken over here.
    const legacyClaim = owner.db.connection
      .prepare(
        "SELECT claim_token, claim_expires_at FROM factory_intent_log WHERE intent_id = 'legacy-intent'",
      )
      .get() as unknown as {
      readonly claim_token: string | null;
      readonly claim_expires_at: number | null;
    };
    expect(legacyClaim.claim_token).toEqual(expect.any(String));
    expect(legacyClaim.claim_expires_at).toBeGreaterThan(Date.now());
    expect(listPendingIntents(owner.db).map((intent) => intent.intentId)).toEqual(["legacy-intent"]);
    expect(codes(owner)).toEqual(["HUMAN_ACTION_REQUIRED", "HUMAN_ACTION_REQUIRED"]);
  }, 30_000);

  it("does not re-claim a released row when a waiting opener finds the migrated schema", async () => {
    const stateDir = newStateDir();
    seedPreClaimNotepad(stateDir);
    const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId: "factory-1" });
    if (!resolved.ok) throw new Error(resolved.error.message);

    // The child's outer probe sees the pre-claim schema; at its lock request a rival commits the
    // migration and releases the legacy claim, so its under-lock recheck finds a current schema.
    const child = spawn(process.execPath, [MIGRATION_CHILD_PATH, resolved.value.factoryDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    const [code] = (await once(child, "close")) as [number | null];
    expect(code, stderr).toBe(0);
    expect(stdout).toContain("opened");

    const check = openStore(join(resolved.value.factoryDir, "notepad.sqlite"), {
      readOnly: true,
    });
    try {
      const row = check
        .prepare(
          "SELECT claim_token, claim_expires_at FROM factory_intent_log WHERE intent_id = 'legacy-intent'",
        )
        .get();
      // Only the opener that added the columns may backfill; this one added none.
      expect(row).toEqual({ claim_token: null, claim_expires_at: null });
    } finally {
      check.close();
    }
  }, 20_000);
});
