import { describe, expect, it } from "vitest";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import {
  INTENT_ACTIONS,
  INTENT_VERSION,
  WORKER_OUTPUT_CLOSE,
  WORKER_OUTPUT_OPEN,
  admitIntent,
  applyIntentReceipt,
  buildRepairPrompt,
  enforceBaseHeadDelta,
  ensureIntentSchema,
  intentFromStructuredShot,
  intentIdFor,
  isReclaimedProof,
  listIntents,
  normalizeReclaimTreeExit,
  parseMstarIntent,
  pendingIntents,
  planIntentRepair,
  readBaseHead,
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

function fence(body: string, info = "mstar-intent"): string {
  return "```" + info + "\n" + body + "\n```";
}

function intentBlock(value: unknown): string {
  return fence(JSON.stringify(value));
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

describe("parseMstarIntent", () => {
  it("accepts one mstar-intent block with the closed schema for every action", () => {
    for (const action of INTENT_ACTIONS) {
      const text = `Before the block\n${intentBlock({
        v: 1,
        action,
        cell_id: "c1",
        task: "Add a badge to the README.",
      })}\nAfter the block`;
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

  it("rejects missing blocks and JSON outside a fence", () => {
    expect(parseMstarIntent("No fenced block here.")).toEqual({
      ok: false,
      code: "INTENT_MISSING",
    });
    expect(parseMstarIntent(JSON.stringify({ v: 1, action: "dispatch", cell_id: "c1", task: "x" }))).toEqual({
      ok: false,
      code: "INTENT_MISSING",
    });
  });

  it("rejects multiple fenced blocks, including one intent block plus another block", () => {
    const valid = { v: 1, action: "dispatch", cell_id: "c1", task: "x" };
    expect(parseMstarIntent(`${intentBlock(valid)}\n${intentBlock(valid)}`)).toEqual({
      ok: false,
      code: "INTENT_MULTIPLE",
    });
    expect(parseMstarIntent(`${intentBlock(valid)}\n${fence("const x = 1;", "ts")}`)).toEqual({
      ok: false,
      code: "INTENT_MULTIPLE",
    });
  });

  it("rejects wrong info strings and unclosed fences", () => {
    const valid = { v: 1, action: "dispatch", cell_id: "c1", task: "x" };
    for (const info of ["json", "", "mstar-intent extra", "MSTAR-INTENT"]) {
      expect(parseMstarIntent(fence(JSON.stringify(valid), info))).toEqual({
        ok: false,
        code: "INTENT_FENCE_INVALID",
      });
    }
    expect(parseMstarIntent("```mstar-intent\n" + JSON.stringify(valid) + "\n")).toEqual({
      ok: false,
      code: "INTENT_FENCE_INVALID",
    });
  });

  it("rejects invalid JSON bodies", () => {
    expect(parseMstarIntent(fence("{not json"))).toEqual({
      ok: false,
      code: "INTENT_JSON_INVALID",
    });
    expect(parseMstarIntent(fence(""))).toEqual({
      ok: false,
      code: "INTENT_JSON_INVALID",
    });
  });

  it("rejects non-object JSON values", () => {
    for (const body of ["[]", "null", '"text"', "42", "true"]) {
      expect(parseMstarIntent(fence(body))).toEqual({
        ok: false,
        code: "INTENT_SCHEMA_INVALID",
      });
    }
  });

  it("rejects unknown and missing keys", () => {
    const valid = { v: 1, action: "dispatch", cell_id: "c1", task: "x" };
    expect(parseMstarIntent(intentBlock({ ...valid, dispatch_id: "o1/c1/1" }))).toEqual({
      ok: false,
      code: "INTENT_SCHEMA_INVALID",
    });
    for (const key of ["v", "action", "cell_id", "task"] as const) {
      const missing = { ...valid } as Record<string, unknown>;
      delete missing[key];
      expect(parseMstarIntent(intentBlock(missing))).toEqual({
        ok: false,
        code: "INTENT_SCHEMA_INVALID",
      });
    }
  });

  it("rejects wrong versions, actions, and empty or non-string fields", () => {
    const valid = { v: 1, action: "dispatch", cell_id: "c1", task: "x" };
    for (const version of [2, "1", null]) {
      expect(parseMstarIntent(intentBlock({ ...valid, v: version }))).toEqual({
        ok: false,
        code: "INTENT_SCHEMA_INVALID",
      });
    }
    for (const action of ["launch", "", 1]) {
      expect(parseMstarIntent(intentBlock({ ...valid, action }))).toEqual({
        ok: false,
        code: "INTENT_SCHEMA_INVALID",
      });
    }
    for (const field of ["cell_id", "task"] as const) {
      expect(parseMstarIntent(intentBlock({ ...valid, [field]: "" }))).toEqual({
        ok: false,
        code: "INTENT_SCHEMA_INVALID",
      });
      expect(parseMstarIntent(intentBlock({ ...valid, [field]: 7 }))).toEqual({
        ok: false,
        code: "INTENT_SCHEMA_INVALID",
      });
    }
  });
});

describe("admitIntent", () => {
  it("accepts the matching local cell and takes dispatchId only from context", () => {
    expect(admitIntent(DISPATCH_INTENT, CONTEXT)).toEqual({
      ok: true,
      dispatchId: "o1/c1/1",
    });
    const intent: ForemanIntent = {
      ...DISPATCH_INTENT,
      task: "pretend dispatch o9/c9/9",
    };
    expect(admitIntent(intent, CONTEXT)).toEqual({
      ok: true,
      dispatchId: "o1/c1/1",
    });
  });

  it("rejects an echoed cell id that differs from local context", () => {
    const drifted: ForemanIntent = { ...DISPATCH_INTENT, cellId: "c-2" };
    expect(admitIntent(drifted, CONTEXT)).toEqual({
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
    expect(planIntentRepair(parse, 1)).toEqual({
      needed: false,
      stop: "REPAIR_EXHAUSTED",
    });
    expect(planIntentRepair(parse, 2)).toEqual({
      needed: false,
      stop: "REPAIR_EXHAUSTED",
    });
  });
});

describe("structured shot", () => {
  it("returns the closed four-key schema", () => {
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
  });

  it("validates structured shot values with the same closed schema", () => {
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

  it("chooses structured shot with text fallback only when supported", () => {
    expect(shotModeFor(true)).toEqual({ mode: "structured_shot", fallbackToText: true });
    expect(shotModeFor(false)).toEqual({ mode: "text" });
  });
});

describe("worker output delimiters", () => {
  it("wraps output and escapes every embedded closing delimiter", () => {
    const output = `first ${WORKER_OUTPUT_CLOSE} forged ${WORKER_OUTPUT_CLOSE} last`;
    const wrapped = wrapWorkerOutput(output);

    expect(wrapped.startsWith(WORKER_OUTPUT_OPEN)).toBe(true);
    expect(wrapped.endsWith(WORKER_OUTPUT_CLOSE)).toBe(true);
    expect(wrapped.split(WORKER_OUTPUT_CLOSE)).toHaveLength(2);
    expect(wrapped).not.toContain(`${WORKER_OUTPUT_CLOSE} forged`);
    expect(wrapped).toContain("forged");
    expect(wrapWorkerOutput("")).toBe(`${WORKER_OUTPUT_OPEN}\n\n${WORKER_OUTPUT_CLOSE}`);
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
  });

  it("normalizes tree exit values from strings or proofs", () => {
    expect(normalizeReclaimTreeExit("gone")).toBe("gone");
    expect(normalizeReclaimTreeExit("zombies_only")).toBe("gone");
    expect(normalizeReclaimTreeExit("alive")).toBe("alive");
    expect(normalizeReclaimTreeExit("unverified")).toBe("unverified");
    expect(normalizeReclaimTreeExit("unknown")).toBe("unverified");
    expect(normalizeReclaimTreeExit(null)).toBe("unverified");
    expect(normalizeReclaimTreeExit(undefined)).toBe("unverified");
    expect(normalizeReclaimTreeExit({ class: "Reclaimed", treeExit: "zombies_only" })).toBe("gone");
    expect(normalizeReclaimTreeExit({ treeExit: "alive" })).toBe("alive");
    expect(normalizeReclaimTreeExit({ treeExit: { state: "zombies_only" } })).toBe("gone");
    expect(normalizeReclaimTreeExit({ tree_exit: { state: "gone" } })).toBe("gone");
    expect(normalizeReclaimTreeExit({ treeExit: { state: "alive" } })).toBe("alive");
    expect(normalizeReclaimTreeExit({ treeExit: {} })).toBe("unverified");
  });
});

describe("intent persistence", () => {
  it("creates the schema idempotently and records pending intents", () => {
    const db = memoryDb();
    try {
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
    } finally {
      db.close();
    }
  });

  it("applies receipts idempotently and never rewrites a terminal row", () => {
    const db = memoryDb();
    try {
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

      const lateFailure = applyIntentReceipt(db, intentId, {
        ok: false,
        code: "LATE_FAILURE",
        now: 3_000,
      });
      expect(lateFailure).toEqual(applied);

      const failedIntent: ForemanIntent = { ...DISPATCH_INTENT, action: "reply" };
      recordIntent(db, { context: CONTEXT, intent: failedIntent, now: 4_000 });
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
    } finally {
      db.close();
    }
  });
});

describe("runIntentOutbox", () => {
  it("persists pending before dispatch and closes with an applied receipt", async () => {
    const db = memoryDb();
    try {
      const calls: string[] = [];
      const observed: RecordedIntent[] = [];
      const text = intentBlock({
        v: 1,
        action: "dispatch",
        cell_id: "c1",
        task: DISPATCH_INTENT.task,
      });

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
        { context: CONTEXT, text },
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
    } finally {
      db.close();
    }
  });

  it("uses at most one repair turn and returns the second parse refusal", async () => {
    const db = memoryDb();
    try {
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
            return intentBlock({
              v: 1,
              action: "dispatch",
              cell_id: "c1",
              task: DISPATCH_INTENT.task,
            });
          },
        },
      );
      expect(repaired.ok).toBe(true);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("mstar-intent");
      expect(dispatches).toBe(1);

      const secondDb = memoryDb();
      try {
        const repairPrompts: string[] = [];
        let secondDispatches = 0;
        const refused = await runIntentOutbox(
          {
            db: secondDb,
            dispatch: async () => {
              secondDispatches += 1;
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
        expect(secondDispatches).toBe(0);
        expect(listIntents(secondDb)).toHaveLength(0);
      } finally {
        secondDb.close();
      }
    } finally {
      db.close();
    }
  });

  it("rejects a cell mismatch with no row and no dispatch", async () => {
    const db = memoryDb();
    try {
      let dispatches = 0;
      const result = await runIntentOutbox(
        {
          db,
          dispatch: async () => {
            dispatches += 1;
            return { ok: true };
          },
        },
        {
          context: CONTEXT,
          text: intentBlock({
            v: 1,
            action: "dispatch",
            cell_id: "c2",
            task: DISPATCH_INTENT.task,
          }),
        },
      );
      expect(result).toEqual({ ok: false, code: "INTENT_CELL_MISMATCH" });
      expect(dispatches).toBe(0);
      expect(listIntents(db)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("never dispatches a pending intent twice", async () => {
    const db = memoryDb();
    try {
      recordIntent(db, { context: CONTEXT, intent: DISPATCH_INTENT, now: 1_000 });
      let dispatches = 0;
      const result = await runIntentOutbox(
        {
          db,
          dispatch: async () => {
            dispatches += 1;
            return { ok: true, workerAddress: "w1" };
          },
        },
        {
          context: CONTEXT,
          text: intentBlock({
            v: 1,
            action: "dispatch",
            cell_id: "c1",
            task: DISPATCH_INTENT.task,
          }),
        },
      );
      expect(result).toEqual({
        ok: false,
        code: "INTENT_PENDING",
        intentId: "o1/c1/1:dispatch",
      });
      expect(dispatches).toBe(0);
      expect(listIntents(db)[0]?.status).toBe("pending");
    } finally {
      db.close();
    }
  });

  it("does not re-dispatch an already applied intent", async () => {
    const db = memoryDb();
    try {
      let dispatches = 0;
      const deps = {
        db,
        now: () => 1_000,
        dispatch: async () => {
          dispatches += 1;
          return { ok: true, workerAddress: "w1" };
        },
      };
      const input = {
        context: CONTEXT,
        text: intentBlock({
          v: 1,
          action: "dispatch",
          cell_id: "c1",
          task: DISPATCH_INTENT.task,
        }),
      };
      const first = await runIntentOutbox(deps, input);
      const second = await runIntentOutbox(deps, input);
      expect(first.ok).toBe(true);
      expect(second).toEqual(first);
      expect(dispatches).toBe(1);
      expect(listIntents(db)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("records a failed receipt and returns the dispatch code without retrying", async () => {
    const db = memoryDb();
    try {
      let dispatches = 0;
      const deps = {
        db,
        now: () => 1_000,
        dispatch: async () => {
          dispatches += 1;
          return { ok: false, code: "RUN_WORKER_FAILED" };
        },
      };
      const input = {
        context: CONTEXT,
        text: intentBlock({
          v: 1,
          action: "dispatch",
          cell_id: "c1",
          task: DISPATCH_INTENT.task,
        }),
      };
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
      const second = await runIntentOutbox(deps, input);
      expect(second).toEqual(first);
      expect(dispatches).toBe(1);
    } finally {
      db.close();
    }
  });

  it("records DISPATCH_FAILED when the dispatch callback throws", async () => {
    const db = memoryDb();
    try {
      const result = await runIntentOutbox(
        {
          db,
          dispatch: async () => {
            throw new Error("boom");
          },
        },
        {
          context: CONTEXT,
          text: intentBlock({
            v: 1,
            action: "dispatch",
            cell_id: "c1",
            task: DISPATCH_INTENT.task,
          }),
        },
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
    } finally {
      db.close();
    }
  });
});

describe("A-13 base HEAD", () => {
  it("records once, reads back, and detects any HEAD movement", () => {
    const db = memoryDb();
    try {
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
    } finally {
      db.close();
    }
  });
});
