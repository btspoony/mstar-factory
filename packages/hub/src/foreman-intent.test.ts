import { describe, expect, it } from "vitest";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import {
  CRASH_RECOVERY_STALE_PENDING,
  INTENT_ACTIONS,
  INTENT_PROTOCOL_INSTRUCTION,
  INTENT_VERSION,
  WORKER_OUTPUT_CLOSE,
  WORKER_OUTPUT_OPEN,
  admitIntent,
  applyIntentReceipt,
  buildRepairPrompt,
  enforceBaseHeadDelta,
  ensureIntentSchema,
  formatDispatchId,
  formatWorkerReportBlock,
  intentFromStructuredShot,
  intentIdFor,
  isReclaimedProof,
  listIntents,
  normalizeLegacyIntentRow,
  normalizeReclaimTreeExit,
  parseDispatchId,
  parseMstarIntent,
  pendingIntents,
  planIntentRepair,
  readBaseHead,
  reconcileIntentViews,
  reconcileStalePendingIntents,
  recordBaseHead,
  recordIntent,
  runIntentOutbox,
  shotModeFor,
  structuredShotSchema,
  wrapWorkerOutput,
  type ForemanIntent,
  type IntentContext,
  type IntentParseFailure,
  type ReclaimProofLike,
  type RecordedIntent,
} from "./foreman-intent.js";

const CONTEXT: IntentContext = {
  factoryId: "f1",
  orderId: "o1",
  cellId: "c1",
  attemptNo: 1,
  dispatchId: "o1/c1/1",
};

const DISPATCH_INTENT: ForemanIntent = {
  v: INTENT_VERSION,
  action: "dispatch",
  cellId: "c1",
  task: "Add a badge to the README.",
};

const DISPATCH_TEXT = intentBlock({
  v: 1,
  action: "dispatch",
  cell_id: "c1",
  task: DISPATCH_INTENT.task,
});

function fence(body: string, info = "mstar-intent"): string {
  return "```" + info + "\n" + body + "\n```";
}

function intentBlock(value: unknown): string {
  return fence(JSON.stringify(value));
}

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, action: "dispatch", cell_id: "c1", task: "x", ...overrides };
}

function legacyRow(
  overrides: Partial<Parameters<typeof normalizeLegacyIntentRow>[0]> = {},
): Parameters<typeof normalizeLegacyIntentRow>[0] {
  return {
    intent_id: "leg",
    cell_id: null,
    intent_type: "tool_call",
    resource_ref: "tool:status",
    idempotency_key: "key-1",
    state: "pending",
    created_at: "2026-12-25T10:00:00.000Z",
    ...overrides,
  };
}

function failureOf(text: string): IntentParseFailure {
  const parsed = parseMstarIntent(text);
  if (parsed.ok) throw new Error("expected parse failure");
  return parsed;
}

function memoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  ensureIntentSchema(db);
  return db;
}

function withDb(run: (db: LeaseDb) => void): void {
  const db = memoryDb();
  try {
    run(db);
  } finally {
    db.close();
  }
}

async function withAsyncDb(run: (db: LeaseDb) => Promise<void>): Promise<void> {
  const db = memoryDb();
  try {
    await run(db);
  } finally {
    db.close();
  }
}

describe("parseMstarIntent", () => {
  it("accepts one mstar-intent block with the closed schema for every action", () => {
    for (const action of INTENT_ACTIONS) {
      const text = `Before the block\n${intentBlock(validBody({ action, task: "Add a badge to the README." }))}\nAfter the block`;
      expect(parseMstarIntent(text)).toEqual({
        ok: true,
        intent: {
          v: 1,
          action,
          cellId: "c1",
          task: "Add a badge to the README.",
        },
      });
    }
  });

  it("rejects missing, multiple, or malformed fences and JSON bodies", () => {
    const validText = intentBlock(validBody());
    const cases: readonly (readonly [string, string])[] = [
      ["No fenced block here.", "INTENT_MISSING"],
      [JSON.stringify(validBody()), "INTENT_MISSING"],
      [`${validText}\n${validText}`, "INTENT_MULTIPLE"],
      [`${validText}\n${fence("const x = 1;", "ts")}`, "INTENT_MULTIPLE"],
      ...["json", "", "mstar-intent extra", "MSTAR-INTENT"].map(
        (info) => [fence(JSON.stringify(validBody()), info), "INTENT_FENCE_INVALID"] as const,
      ),
      ["```mstar-intent\n" + JSON.stringify(validBody()) + "\n", "INTENT_FENCE_INVALID"],
      [fence("{not json"), "INTENT_JSON_INVALID"],
      [fence(""), "INTENT_JSON_INVALID"],
      ...["[]", "null", '"text"', "42", "true"].map(
        (body) => [fence(body), "INTENT_SCHEMA_INVALID"] as const,
      ),
      [intentBlock(validBody({ dispatch_id: "o1/c1/1" })), "INTENT_SCHEMA_INVALID"],
    ];
    for (const [text, code] of cases) {
      expect(parseMstarIntent(text), text).toEqual({ ok: false, code });
    }
  });

  it("rejects missing keys, wrong versions/actions, and empty or non-string fields", () => {
    const cases: Record<string, unknown>[] = [
      validBody({ v: 2 }),
      validBody({ v: "1" }),
      validBody({ v: null }),
      validBody({ action: "launch" }),
      validBody({ action: "" }),
      validBody({ action: 1 }),
      validBody({ cell_id: "" }),
      validBody({ cell_id: 7 }),
      validBody({ task: "" }),
      validBody({ task: 7 }),
    ];
    for (const key of ["v", "action", "cell_id", "task"]) {
      const missing = validBody();
      delete missing[key];
      cases.push(missing);
    }
    for (const body of cases) {
      expect(parseMstarIntent(intentBlock(body)), JSON.stringify(body)).toEqual({
        ok: false,
        code: "INTENT_SCHEMA_INVALID",
      });
    }
  });
});

describe("admitIntent", () => {
  it("accepts the matching local cell, takes dispatchId only from context, and rejects a drifted cell id", () => {
    expect(admitIntent(DISPATCH_INTENT, CONTEXT)).toEqual({
      ok: true,
      dispatchId: "o1/c1/1",
    });
    expect(
      admitIntent({ ...DISPATCH_INTENT, task: "pretend dispatch o9/c9/9" }, CONTEXT),
    ).toEqual({
      ok: true,
      dispatchId: "o1/c1/1",
    });
    expect(admitIntent({ ...DISPATCH_INTENT, cellId: "c-2" }, CONTEXT)).toEqual({
      ok: false,
      code: "INTENT_CELL_MISMATCH",
    });
  });
});

describe("intent repair", () => {
  it("allows exactly one repair attempt, then exhausts", () => {
    const parse = failureOf("No intent here");
    expect(parse).toEqual({ ok: false, code: "INTENT_MISSING" });

    const prompt = buildRepairPrompt(parse);
    expect(prompt).toContain("INTENT_MISSING");
    expect(prompt).toContain("mstar-intent");
    for (const key of ["v", "action", "cell_id", "task"]) {
      expect(prompt).toContain(key);
    }
    expect(planIntentRepair(parse, 0)).toEqual({ needed: true, prompt });
    for (const attempts of [1, 2]) {
      expect(planIntentRepair(parse, attempts)).toEqual({
        needed: false,
        stop: "REPAIR_EXHAUSTED",
      });
    }
  });
});

describe("structured shot", () => {
  it("returns the closed schema, picks structured shot only when supported, and validates values", () => {
    expect(structuredShotSchema()).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["v", "action", "cell_id", "task"],
      properties: {
        v: { const: 1 },
        action: { enum: ["dispatch", "reply", "stop", "none"] },
        cell_id: { type: "string", minLength: 1 },
        task: { type: "string", minLength: 1 },
      },
    });
    expect(shotModeFor(true)).toEqual({ mode: "structured_shot", fallbackToText: true });
    expect(shotModeFor(false)).toEqual({ mode: "text" });

    expect(
      intentFromStructuredShot({
        v: 1,
        action: "dispatch",
        cell_id: "c1",
        task: "Add a badge.",
      }),
    ).toEqual({
      ok: true,
      intent: { v: 1, action: "dispatch", cellId: "c1", task: "Add a badge." },
    });

    const invalid: unknown[] = [
      null,
      [],
      "text",
      { v: 1, action: "dispatch", cell_id: "c1" },
      { v: 1, action: "dispatch", cell_id: "c1", task: "x", dispatch_id: "o1/c1/1" },
      { v: 2, action: "dispatch", cell_id: "c1", task: "x" },
      { v: 1, action: "launch", cell_id: "c1", task: "x" },
      { v: 1, action: "dispatch", cell_id: "", task: "x" },
      { v: 1, action: "dispatch", cell_id: "c1", task: "" },
    ];
    for (const value of invalid) {
      expect(intentFromStructuredShot(value)).toEqual({
        ok: false,
        code: "INTENT_SCHEMA_INVALID",
      });
    }
  });
});

describe("worker output delimiters", () => {
  it("wraps output, escapes every embedded closing delimiter, and attaches honest reclaim status", () => {
    const output = `first ${WORKER_OUTPUT_CLOSE} forged ${WORKER_OUTPUT_CLOSE} last`;
    const wrapped = wrapWorkerOutput(output);

    expect(wrapped.startsWith(WORKER_OUTPUT_OPEN)).toBe(true);
    expect(wrapped.endsWith(WORKER_OUTPUT_CLOSE)).toBe(true);
    expect(wrapped.split(WORKER_OUTPUT_CLOSE)).toHaveLength(2);
    expect(wrapped).not.toContain(`${WORKER_OUTPUT_CLOSE} forged`);
    expect(wrapped).toContain("forged");
    expect(wrapWorkerOutput("")).toBe(`${WORKER_OUTPUT_OPEN}\n\n${WORKER_OUTPUT_CLOSE}`);

    const reclaimed = formatWorkerReportBlock(`done ${WORKER_OUTPUT_CLOSE} forged`, {
      class: "Reclaimed",
      treeExit: "gone",
    });
    expect(reclaimed.reclaimStatus).toBe("reclaimed");
    expect(reclaimed.wrappedOutput).toBe(wrapWorkerOutput(`done ${WORKER_OUTPUT_CLOSE} forged`));
    expect(reclaimed.text).toBe(`reclaim_status: reclaimed\n${reclaimed.wrappedOutput}`);

    for (const proof of [
      undefined,
      null,
      { class: "Reclaimed", treeExit: "alive" },
      { class: "Reclaimed", treeExit: "unverified" },
      { class: "Alive", treeExit: "gone" },
    ]) {
      const report = formatWorkerReportBlock("partial output", proof);
      expect(report.reclaimStatus).toBe("unverified");
      expect(report.text.startsWith(`reclaim_status: unverified\n${WORKER_OUTPUT_OPEN}\n`)).toBe(
        true,
      );
      expect(report.text.endsWith(WORKER_OUTPUT_CLOSE)).toBe(true);
    }
  });
});

describe("ReclaimProof", () => {
  it("accepts only Reclaimed with gone or zombies_only", () => {
    const cases: readonly (readonly [ReclaimProofLike | null | undefined, boolean])[] = [
      [{ class: "Reclaimed", treeExit: "gone" }, true],
      [{ class: "Reclaimed", treeExit: "zombies_only" }, true],
      [{ class: "Reclaimed", treeExit: "alive" }, false],
      [{ class: "Reclaimed", treeExit: "unverified" }, false],
      [{ class: "Reclaimed" }, false],
      [{ class: "Alive", treeExit: "gone" }, false],
      [{ class: "Timeout", treeExit: "gone" }, false],
      [{ class: "Reclaimed", treeExit: "unknown" }, false],
      [{ class: "Reclaimed", treeExit: { state: "zombies_only" } }, true],
      [{ class: "Reclaimed", tree_exit: { state: "gone" } }, true],
      [{ class: "Reclaimed", tree_exit: "zombies_only" }, true],
      [{ class: "Reclaimed", treeExit: { state: "alive" } }, false],
      [{ class: "Reclaimed", treeExit: { state: "unverified" } }, false],
      [{ class: "Reclaimed", treeExit: {} }, false],
      [{ class: "Reclaimed", treeExit: null }, false],
      [null, false],
      [undefined, false],
    ];
    for (const [proof, expected] of cases) {
      expect(isReclaimedProof(proof)).toBe(expected);
    }

    const normalizeCases: readonly (readonly [ReclaimProofLike | string | null | undefined, string])[] = [
      ["gone", "gone"],
      ["zombies_only", "gone"],
      ["alive", "alive"],
      ["unverified", "unverified"],
      ["unknown", "unverified"],
      [null, "unverified"],
      [undefined, "unverified"],
      [{ class: "Reclaimed", treeExit: "zombies_only" }, "gone"],
      [{ treeExit: "alive" }, "alive"],
      [{ treeExit: { state: "zombies_only" } }, "gone"],
      [{ tree_exit: { state: "gone" } }, "gone"],
      [{ treeExit: { state: "alive" } }, "alive"],
      [{ treeExit: {} }, "unverified"],
    ];
    for (const [proof, expected] of normalizeCases) {
      expect(normalizeReclaimTreeExit(proof)).toBe(expected);
    }
  });
});

describe("intent persistence", () => {
  it("creates the schema idempotently and records pending intents", () => {
    withDb((db) => {
      ensureIntentSchema(db);
      const recorded = recordIntent(db, {
        context: CONTEXT,
        intent: DISPATCH_INTENT,
        now: 1_000,
      });
      expect(recorded.intentId).toBe("o1/c1/1:dispatch");
      expect(intentIdFor(CONTEXT, "dispatch")).toBe("o1/c1/1:dispatch");
      expect(recorded).toMatchObject({
        factoryId: "f1",
        orderId: "o1",
        cellId: "c1",
        dispatchId: "o1/c1/1",
        action: "dispatch",
        task: DISPATCH_INTENT.task,
        status: "pending",
        receipt: null,
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(1_000).toISOString(),
      });

      const second = recordIntent(db, {
        context: { ...CONTEXT, cellId: "c2", dispatchId: "o1/c2/2" },
        intent: { ...DISPATCH_INTENT, cellId: "c2" },
        now: 2_000,
      });
      expect(listIntents(db).map((intent) => intent.intentId)).toEqual([
        second.intentId,
        recorded.intentId,
      ]);
      expect(listIntents(db, "f1")).toHaveLength(2);
      expect(listIntents(db, "other")).toHaveLength(0);
      expect(pendingIntents(db).map((intent) => intent.intentId)).toEqual([
        recorded.intentId,
        second.intentId,
      ]);

      expect(recordIntent(db, { context: CONTEXT, intent: DISPATCH_INTENT, now: 9_000 })).toEqual(
        recorded,
      );
    });
  });

  it("applies receipts idempotently and never rewrites a terminal row", () => {
    withDb((db) => {
      recordIntent(db, { context: CONTEXT, intent: DISPATCH_INTENT, now: 1_000 });
      const intentId = intentIdFor(CONTEXT, "dispatch");

      const applied = applyIntentReceipt(db, intentId, {
        ok: true,
        workerAddress: "w1",
        now: 2_000,
      });
      expect(applied).toMatchObject({
        status: "applied",
        receipt: { ok: true, workerAddress: "w1" },
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(2_000).toISOString(),
      });
      expect(pendingIntents(db)).toHaveLength(0);

      expect(
        applyIntentReceipt(db, intentId, { ok: false, code: "LATE_FAILURE", now: 3_000 }),
      ).toEqual(applied);

      recordIntent(db, {
        context: CONTEXT,
        intent: { ...DISPATCH_INTENT, action: "reply" },
        now: 4_000,
      });
      const failedId = intentIdFor(CONTEXT, "reply");
      const failed = applyIntentReceipt(db, failedId, {
        ok: false,
        code: "RUN_WORKER_FAILED",
        now: 5_000,
      });
      expect(failed).toMatchObject({
        status: "failed",
        receipt: { ok: false, code: "RUN_WORKER_FAILED" },
      });
      expect(
        applyIntentReceipt(db, failedId, { ok: true, workerAddress: "late", now: 6_000 }),
      ).toEqual(failed);

      expect(() => applyIntentReceipt(db, "missing", { ok: true })).toThrow();
    });
  });
});

describe("runIntentOutbox", () => {
  it("persists pending before dispatch and closes with an applied receipt", async () => {
    await withAsyncDb(async (db) => {
      const calls: string[] = [];
      const observed: RecordedIntent[] = [];

      const result = await runIntentOutbox(
        {
          db,
          now: () => 1_000,
          dispatch: async (intent, context) => {
            calls.push(`${intent.action}:${intent.cellId}:${context.dispatchId}`);
            observed.push(...pendingIntents(db));
            expect(listIntents(db).map((row) => row.status)).toEqual(["pending"]);
            return { ok: true, workerAddress: "w1" };
          },
        },
        { context: CONTEXT, text: DISPATCH_TEXT },
      );

      expect(calls).toEqual(["dispatch:c1:o1/c1/1"]);
      expect(observed).toHaveLength(1);
      expect(observed[0]?.status).toBe("pending");
      expect(result).toEqual({
        ok: true,
        intent: DISPATCH_INTENT,
        intentId: "o1/c1/1:dispatch",
        receipt: { ok: true, workerAddress: "w1" },
      });
      expect(listIntents(db)[0]).toMatchObject({
        status: "applied",
        receipt: { ok: true, workerAddress: "w1" },
      });
      expect(pendingIntents(db)).toHaveLength(0);
    });
  });

  it("uses at most one repair turn and returns the second parse refusal", async () => {
    await withAsyncDb(async (db) => {
      const prompts: string[] = [];
      let dispatches = 0;
      const repaired = await runIntentOutbox(
        {
          db,
          dispatch: async () => {
            dispatches += 1;
            return { ok: true, workerAddress: "w1" };
          },
        },
        {
          context: CONTEXT,
          text: "not an intent",
          repair: async (prompt) => {
            prompts.push(prompt);
            return DISPATCH_TEXT;
          },
        },
      );
      expect(repaired.ok).toBe(true);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("mstar-intent");
      expect(dispatches).toBe(1);
    });

    await withAsyncDb(async (db) => {
      const repairPrompts: string[] = [];
      let dispatches = 0;
      const refused = await runIntentOutbox(
        {
          db,
          dispatch: async () => {
            dispatches += 1;
            return { ok: true };
          },
        },
        {
          context: CONTEXT,
          text: "not an intent",
          repair: async (prompt) => {
            repairPrompts.push(prompt);
            return "still not an intent";
          },
        },
      );
      expect(refused).toEqual({ ok: false, code: "INTENT_MISSING" });
      expect(repairPrompts).toHaveLength(1);
      expect(dispatches).toBe(0);
      expect(listIntents(db)).toHaveLength(0);
    });
  });

  it("rejects a cell mismatch or an existing pending intent with no dispatch and no row change", async () => {
    await withAsyncDb(async (db) => {
      const cases = [
        {
          text: intentBlock({ v: 1, action: "dispatch", cell_id: "c2", task: DISPATCH_INTENT.task }),
          seedPending: false,
          expected: { ok: false, code: "INTENT_CELL_MISMATCH" },
          statuses: [] as string[],
        },
        {
          text: DISPATCH_TEXT,
          seedPending: true,
          expected: { ok: false, code: "INTENT_PENDING", intentId: "o1/c1/1:dispatch" },
          statuses: ["pending"],
        },
      ] as const;
      for (const item of cases) {
        if (item.seedPending) recordIntent(db, { context: CONTEXT, intent: DISPATCH_INTENT, now: 1_000 });
        let dispatches = 0;
        const result = await runIntentOutbox(
          {
            db,
            dispatch: async () => {
              dispatches += 1;
              return { ok: true, workerAddress: "w1" };
            },
          },
          { context: CONTEXT, text: item.text },
        );
        expect(result, item.text).toEqual(item.expected);
        expect(dispatches).toBe(0);
        expect(listIntents(db).map((row) => row.status)).toEqual(item.statuses);
      }
    });
  });

  it("does not re-dispatch applied or failed intents and records DISPATCH_FAILED without retrying", async () => {
    await withAsyncDb(async (db) => {
      let dispatches = 0;
      const deps = {
        db,
        now: () => 1_000,
        dispatch: async () => {
          dispatches += 1;
          return { ok: true, workerAddress: "w1" };
        },
      };
      const input = { context: CONTEXT, text: DISPATCH_TEXT };
      const first = await runIntentOutbox(deps, input);
      const second = await runIntentOutbox(deps, input);
      expect(first.ok).toBe(true);
      expect(second).toEqual(first);
      expect(dispatches).toBe(1);
      expect(listIntents(db)).toHaveLength(1);
    });

    await withAsyncDb(async (db) => {
      let dispatches = 0;
      const deps = {
        db,
        now: () => 1_000,
        dispatch: async () => {
          dispatches += 1;
          return { ok: false as const, code: "RUN_WORKER_FAILED" };
        },
      };
      const input = { context: CONTEXT, text: DISPATCH_TEXT };
      const first = await runIntentOutbox(deps, input);
      expect(first).toEqual({
        ok: false,
        code: "RUN_WORKER_FAILED",
        intentId: "o1/c1/1:dispatch",
      });
      expect(listIntents(db)[0]).toMatchObject({
        status: "failed",
        receipt: { ok: false, code: "RUN_WORKER_FAILED" },
      });
      expect(await runIntentOutbox(deps, input)).toEqual(first);
      expect(dispatches).toBe(1);
    });

    await withAsyncDb(async (db) => {
      const result = await runIntentOutbox(
        {
          db,
          dispatch: async () => {
            throw new Error("boom");
          },
        },
        { context: CONTEXT, text: DISPATCH_TEXT },
      );
      expect(result).toEqual({
        ok: false,
        code: "DISPATCH_FAILED",
        intentId: "o1/c1/1:dispatch",
      });
      expect(listIntents(db)[0]).toMatchObject({
        status: "failed",
        receipt: { ok: false, code: "DISPATCH_FAILED" },
      });
    });
  });
});

describe("INTENT_PROTOCOL_INSTRUCTION", () => {
  it("routes shell, test, edit and commit requests into dispatch task and stays marker-free", () => {
    expect(INTENT_PROTOCOL_INSTRUCTION).toContain("mstar-intent/v1");
    expect(INTENT_PROTOCOL_INSTRUCTION).toContain('"action":"dispatch"');
    expect(INTENT_PROTOCOL_INSTRUCTION).toContain("shell, test, edit or commit");
    expect(INTENT_PROTOCOL_INSTRUCTION).toContain("must not contain NUL");
    expect(INTENT_PROTOCOL_INSTRUCTION).toContain("must not start with -");
    expect(INTENT_PROTOCOL_INSTRUCTION).toContain("64 KiB");
    expect(INTENT_PROTOCOL_INSTRUCTION).not.toContain("[standing end]");
    expect(INTENT_PROTOCOL_INSTRUCTION).not.toContain("[baseline end]");
  });
});

describe("dispatch_id and legacy intent reconciliation", () => {
  it("formats and parses 4-part canonical dispatch ids, legacy 3-part ids, and opaque keys safely", () => {
    const id1 = formatDispatchId("f1", "o1", "c1", 2);
    const id2 = formatDispatchId("f2", "o1", "c1", 2);
    expect(id1).toBe("f1/o1/c1/2");
    expect(id2).toBe("f2/o1/c1/2");
    expect(id1).not.toBe(id2);

    expect(parseDispatchId(id1)).toEqual({
      kind: "canonical",
      factoryId: "f1",
      orderId: "o1",
      cellId: "c1",
      attemptNo: "2",
      dispatchId: "f1/o1/c1/2",
    });
    expect(parseDispatchId("o1/c1/2")).toEqual({
      kind: "legacy-3part",
      orderId: "o1",
      cellId: "c1",
      attemptNo: "2",
      dispatchId: "o1/c1/2",
    });

    for (const [factoryId, orderId, cellId, attemptNo] of [
      ["", "o1", "c1", 1],
      ["f1", "", "c1", 1],
      ["f1", "o1", "", 1],
      ["f1", "o1", "c1", ""],
      ["f/1", "o1", "c1", 1],
      ["f1", "o/1", "c1", 1],
      ["f1", "o1", "c/1", 1],
      ["f1", "o1", "c1", "1/2"],
    ] as const) {
      expect(() => formatDispatchId(factoryId, orderId, cellId, attemptNo)).toThrow();
    }

    for (const legacy of [
      "key-1",
      "uuid-1234",
      "a/b",
      "a/b/c/d/e",
      "/o1/c1/1",
      "f1//c1/1",
      "f1/o1//1",
      "f1/o1/c1/",
      "/c1/1",
      "o1//1",
      "",
    ]) {
      expect(parseDispatchId(legacy)).toEqual({ kind: "legacy", raw: legacy });
    }
  });

  it("normalizes legacy factory_intent_log rows and preserves optional factoryId", () => {
    const pending = normalizeLegacyIntentRow(
      legacyRow({
        intent_id: "leg-1",
        cell_id: "cell-1",
        intent_type: "create_worktree",
        resource_ref: "worktree:/repos/one/cell-1",
      }),
    );
    expect(pending).toEqual({
      source: "factory_intent_log",
      intentId: "leg-1",
      factoryId: null,
      orderId: null,
      cellId: "cell-1",
      dispatchId: "key-1",
      action: null,
      legacyIntentType: "create_worktree",
      task: "worktree:/repos/one/cell-1",
      status: "pending",
      receipt: null,
      createdAt: "2026-12-25T10:00:00.000Z",
      updatedAt: "2026-12-25T10:00:00.000Z",
    });

    const cases: readonly (readonly [Parameters<typeof normalizeLegacyIntentRow>[0], string | undefined, Record<string, unknown>])[] = [
      [
        legacyRow({ intent_id: "leg-2", idempotency_key: "o2/c2/3", state: "committed" }),
        "f2",
        {
          source: "factory_intent_log",
          factoryId: "f2",
          orderId: "o2",
          cellId: "c2",
          dispatchId: "o2/c2/3",
          status: "applied",
          receipt: { ok: true },
        },
      ],
      [
        legacyRow({ intent_id: "leg-2c", idempotency_key: "f9/o9/c9/5", state: "committed" }),
        undefined,
        {
          source: "factory_intent_log",
          factoryId: "f9",
          orderId: "o9",
          cellId: "c9",
          dispatchId: "f9/o9/c9/5",
          status: "applied",
        },
      ],
      [
        legacyRow({
          intent_id: "leg-2b",
          resource_ref: "tool:diff",
          idempotency_key: "f2/o2/c9/4",
          state: "committed",
        }),
        "f2",
        { factoryId: "f2", orderId: "o2", cellId: "c9", dispatchId: "f2/o2/c9/4" },
      ],
    ];
    for (const [row, inferredFactoryId, expected] of cases) {
      expect(normalizeLegacyIntentRow(row, inferredFactoryId)).toMatchObject(expected);
    }

    const rolledBack = normalizeLegacyIntentRow(
      legacyRow({
        intent_id: "leg-3",
        cell_id: "cell-3",
        intent_type: "teardown_cell",
        resource_ref: "cell:cell-3",
        idempotency_key: "key-3",
        state: "rolled_back",
        created_at: "2026-12-25T10:02:00.000Z",
      }),
    );
    expect(rolledBack).toMatchObject({
      factoryId: null,
      status: "failed",
      receipt: { ok: false, code: "LEGACY_ROLLED_BACK" },
    });
  });

  it("reconciles foreman_intents and legacy factory_intent_log rows newest-first", () => {
    withDb((db) => {
      const recorded = recordIntent(db, {
        context: {
          factoryId: "f1",
          orderId: "o1",
          cellId: "c1",
          attemptNo: 1,
          dispatchId: formatDispatchId("f1", "o1", "c1", 1),
        },
        intent: DISPATCH_INTENT,
        now: Date.parse("2026-12-25T10:05:00.000Z"),
      });
      const views = reconcileIntentViews(
        [recorded],
        [
          {
            intent_id: "leg-old",
            cell_id: "c1",
            intent_type: "create_worktree",
            resource_ref: "worktree:/repos/one/c1",
            idempotency_key: "o1/c1/0",
            state: "committed",
            created_at: "2026-12-25T10:00:00.000Z",
          },
          {
            intent_id: "leg-new",
            cell_id: null,
            intent_type: "tool_call",
            resource_ref: "tool:check",
            idempotency_key: "f1/o1/c1/2",
            state: "pending",
            created_at: "2026-12-25T10:10:00.000Z",
          },
        ],
        "f1",
      );
      expect(views.map((view) => [view.source, view.intentId, view.factoryId, view.cellId])).toEqual([
        ["factory_intent_log", "leg-new", "f1", "c1"],
        ["foreman_intents", recorded.intentId, "f1", "c1"],
        ["factory_intent_log", "leg-old", "f1", "c1"],
      ]);
    });
  });
});

describe("reconcileStalePendingIntents", () => {
  it("sweeps only stale pending intents idempotently and leaves fresh or terminal rows untouched", () => {
    withDb((db) => {
      const stale = recordIntent(db, { context: CONTEXT, intent: DISPATCH_INTENT, now: 1_000 });
      const boundary = recordIntent(db, {
        context: { ...CONTEXT, cellId: "c2", dispatchId: "o1/c2/1" },
        intent: { ...DISPATCH_INTENT, cellId: "c2" },
        now: 5_000,
      });
      const fresh = recordIntent(db, {
        context: { ...CONTEXT, cellId: "c3", dispatchId: "o1/c3/1" },
        intent: { ...DISPATCH_INTENT, cellId: "c3" },
        now: 9_000,
      });
      const applied = recordIntent(db, {
        context: { ...CONTEXT, cellId: "c4", dispatchId: "o1/c4/1" },
        intent: { ...DISPATCH_INTENT, cellId: "c4" },
        now: 500,
      });
      applyIntentReceipt(db, applied.intentId, { ok: true, workerAddress: "w4", now: 600 });

      expect(reconcileStalePendingIntents(db, { maxAgeMs: 5_000, now: 10_000 })).toEqual([
        stale.intentId,
      ]);

      const byId = new Map(listIntents(db).map((row) => [row.intentId, row]));
      expect(byId.get(stale.intentId)).toMatchObject({
        status: "failed",
        receipt: { ok: false, code: CRASH_RECOVERY_STALE_PENDING },
        updatedAt: new Date(10_000).toISOString(),
      });
      expect(byId.get(boundary.intentId)?.status).toBe("pending");
      expect(byId.get(fresh.intentId)?.status).toBe("pending");
      expect(byId.get(applied.intentId)).toMatchObject({
        status: "applied",
        receipt: { ok: true, workerAddress: "w4" },
      });

      expect(reconcileStalePendingIntents(db, { maxAgeMs: 5_000, now: 10_000 })).toEqual([]);
      expect(() => reconcileStalePendingIntents(db, { maxAgeMs: -1, now: 10_000 })).toThrow();
    });
  });
});

describe("A-13 base HEAD", () => {
  it("records once, reads back, and detects any HEAD movement", () => {
    withDb((db) => {
      expect(readBaseHead(db, "o1/c1/1")).toBeNull();
      const record = recordBaseHead(db, {
        factoryId: "f1",
        cellId: "c1",
        dispatchId: "o1/c1/1",
        baseHead: "abc123",
        now: 1_000,
      });
      expect(record).toEqual({
        dispatchId: "o1/c1/1",
        factoryId: "f1",
        cellId: "c1",
        baseHead: "abc123",
        recordedAt: new Date(1_000).toISOString(),
      });
      expect(readBaseHead(db, "o1/c1/1")).toEqual(record);

      const duplicate = recordBaseHead(db, {
        factoryId: "f1",
        cellId: "c1",
        dispatchId: "o1/c1/1",
        baseHead: "different",
        now: 2_000,
      });
      expect(duplicate).toEqual(record);

      expect(enforceBaseHeadDelta(record, "abc123")).toEqual({ ok: true });
      expect(enforceBaseHeadDelta(record, "def456")).toEqual({
        ok: false,
        code: "BASE_HEAD_CHANGED",
        baseHead: "abc123",
        observedHead: "def456",
      });
    });
  });
});
