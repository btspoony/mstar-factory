import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cellId } from "../domain/ids.js";
import {
  listPendingIntents,
  markIntentCommitted,
  markIntentRolledBack,
  openFactoryNotepadDb,
  recordIntent,
  withBusyTimeout,
  type FactoryNotepadDb,
  type IntentType,
} from "./intent-log.js";
import { openStore } from "./store-runtime.js";

const dirs: string[] = [];
const openDbs: FactoryNotepadDb[] = [];

async function newFactoryDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-factory-notepad-"));
  dirs.push(dir);
  return dir;
}

function open(dir: string): FactoryNotepadDb {
  const db = openFactoryNotepadDb(dir, openStore);
  openDbs.push(db);
  return db;
}

function intent(overrides: Record<string, unknown> = {}) {
  return {
    cellId: cellId("cell-1"),
    intentType: "create_worktree" as const,
    resourceRef: "worktree:/repos/one/cell-1",
    idempotencyKey: "key-1",
    ...overrides,
  };
}

function recordedIntent(db: FactoryNotepadDb, overrides: Record<string, unknown> = {}) {
  const result = recordIntent(db, intent(overrides));
  if (!result.ok || result.value.outcome !== "recorded") {
    throw new Error(`recordIntent did not record: ${JSON.stringify(result)}`);
  }
  return result.value;
}

const domainIntentTypes: readonly IntentType[] = [
  "create_worktree",
  "spawn_hc_session",
  "mindcore_settle",
  "teardown_cell",
];

afterEach(async () => {
  vi.useRealTimers();
  for (const db of openDbs.splice(0)) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("openFactoryNotepadDb", () => {
  it("creates only notepad.sqlite and leaves hub-state.sqlite untouched", async () => {
    const dir = await newFactoryDir();
    const hubPath = join(dir, "hub-state.sqlite");
    await writeFile(hubPath, "hub-owned");

    const db = open(dir);
    expect(db.path).toBe(join(dir, "notepad.sqlite"));
    expect(
      recordIntent(db, {
        cellId: null, intentType: "tool_call", resourceRef: "tool:read:abc", idempotencyKey: "key-tool",
      }).ok,
    ).toBe(true);
    db.close();

    expect(await readFile(hubPath, "utf8")).toBe("hub-owned");
    expect((await readdir(dir)).sort()).toEqual(["hub-state.sqlite", "notepad.sqlite"]);
  });
});

describe("recordIntent", () => {
  it("records a pending intent and replays an identical one without re-recording it", async () => {
    const db = open(await newFactoryDir());

    const first = recordedIntent(db, intent());
    expect(first.intent).toMatchObject({ state: "pending", idempotencyKey: "key-1" });

    const duplicate = recordIntent(db, intent());

    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) return;
    expect(duplicate.value.outcome).toBe("duplicate");
    expect(duplicate.value.intent).toEqual(first.intent);
  });

  it("keeps the original state when a duplicate arrives after a terminal transition", async () => {
    const db = open(await newFactoryDir());
    const first = recordedIntent(db);
    expect(markIntentCommitted(db, first.intent.intentId, first.claimToken).ok).toBe(true);

    const duplicate = recordIntent(db, intent());

    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) return;
    expect(duplicate.value.outcome).toBe("duplicate");
    expect(duplicate.value.intent.state).toBe("committed");
    expect(duplicate.value.intent.intentId).toBe(first.intent.intentId);
  });

  it("refuses a changed identity behind the same key", async () => {
    const db = open(await newFactoryDir());
    recordedIntent(db);

    const conflicts = [
      intent({ cellId: cellId("cell-2") }),
      intent({ intentType: "teardown_cell" }),
      intent({ resourceRef: "worktree:/repos/one/cell-2" }),
    ];

    for (const conflicting of conflicts) {
      const result = recordIntent(db, conflicting);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("INTENT_IDEMPOTENCY_CONFLICT");
    }
  });

  it("accepts a null cell only for a factory-level tool_call", async () => {
    const db = open(await newFactoryDir());

    const toolCall = recordedIntent(db, {
      cellId: null, intentType: "tool_call", resourceRef: "tool:read:abc", idempotencyKey: "key-tool",
    });
    expect(toolCall.intent.cellId).toBeNull();

    for (const intentType of domainIntentTypes) {
      const result = recordIntent(db, {
        cellId: null, intentType, resourceRef: "resource", idempotencyKey: `key-${intentType}`,
      });
      expect(result.ok, intentType).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("INTENT_INVALID");
    }
  });
});

describe("pending lifecycle", () => {
  it("keeps pending rows across reopen in created_at then intent_id order", async () => {
    const dir = await newFactoryDir();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const first = open(dir);
    const sameTimeIds = [0, 1, 2].map((index) =>
      recordedIntent(first, { idempotencyKey: `same-time-${index}`, resourceRef: `resource-${index}` }).intent.intentId,
    );

    vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
    const later = recordedIntent(first, { idempotencyKey: "later", resourceRef: "resource-later" });

    const expected = [...sameTimeIds].sort().concat(later.intent.intentId);
    const pending = listPendingIntents(first);
    expect(pending.map((row) => row.intentId)).toEqual(expected);
    expect(pending.slice(0, 3).every((row) => row.createdAt === "2026-01-01T00:00:00.000Z")).toBe(true);
    first.close();

    const reopened = open(dir);
    expect(listPendingIntents(reopened).map((row) => row.intentId)).toEqual(expected);
    const finalized = markIntentCommitted(reopened, later.intent.intentId, later.claimToken);
    expect(finalized.ok).toBe(true);
    expect(listPendingIntents(reopened).map((row) => row.intentId)).toEqual(expected.slice(0, -1));
  });

  it("allows only pending to committed or rolled_back and replays a terminal state idempotently", async () => {
    const db = open(await newFactoryDir());
    const toCommit = recordedIntent(db, { idempotencyKey: "commit" });
    const toRollBack = recordedIntent(db, { idempotencyKey: "rollback" });

    const committed = markIntentCommitted(db, toCommit.intent.intentId, toCommit.claimToken);
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(committed.value.state).toBe("committed");

    const committedAgain = markIntentCommitted(db, toCommit.intent.intentId, toCommit.claimToken);
    expect(committedAgain.ok).toBe(true);
    if (!committedAgain.ok) return;
    expect(committedAgain.value).toEqual(committed.value);

    const reversed = markIntentRolledBack(db, toCommit.intent.intentId, toCommit.claimToken);
    expect(reversed.ok).toBe(false);
    if (reversed.ok) return;
    expect(reversed.error.code).toBe("INVALID_TRANSITION");

    const rolledBack = markIntentRolledBack(db, toRollBack.intent.intentId, toRollBack.claimToken);
    expect(rolledBack.ok).toBe(true);
    if (!rolledBack.ok) return;
    expect(rolledBack.value.state).toBe("rolled_back");
    expect(markIntentRolledBack(db, toRollBack.intent.intentId, toRollBack.claimToken).ok).toBe(true);
    expect(markIntentCommitted(db, toRollBack.intent.intentId, toRollBack.claimToken).ok).toBe(false);

    const unknown = markIntentCommitted(db, "missing-intent", "missing-claim");
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error.code).toBe("NOT_FOUND");

    expect(listPendingIntents(db)).toEqual([]);
  });
});

describe("schema boundary", () => {
  function insertDirect(
    db: FactoryNotepadDb,
    row: {
      readonly intentId: string;
      readonly cellId: string | null;
      readonly intentType: IntentType;
      readonly resourceRef: string;
      readonly idempotencyKey: string;
    },
  ): void {
    db.connection
      .prepare(
        `INSERT INTO factory_intent_log
           (intent_id, cell_id, intent_type, resource_ref, idempotency_key, state, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', '2026-01-01T00:00:00.000Z')`,
      )
      .run(row.intentId, row.cellId, row.intentType, row.resourceRef, row.idempotencyKey);
  }

  it("refuses a null cell for a domain intent in SQLite but allows a factory-level tool_call", async () => {
    const db = open(await newFactoryDir());

    expect(() =>
      insertDirect(db, {
        intentId: "raw-domain",
        cellId: null,
        intentType: "create_worktree",
        resourceRef: "resource",
        idempotencyKey: "raw-domain-key",
      }),
    ).toThrow(/CHECK constraint failed/);

    insertDirect(db, {
      intentId: "raw-tool",
      cellId: null,
      intentType: "tool_call",
      resourceRef: "tool:read:abc",
      idempotencyKey: "raw-tool-key",
    });

    expect(listPendingIntents(db).map((row) => row.intentId)).toEqual(["raw-tool"]);
  });
});

describe("openFactoryNotepadDb setup failure", () => {
  it("rethrows a conflicting schema and closes the failed connection", async () => {
    const dir = await newFactoryDir();
    const conflicting = openStore(join(dir, "notepad.sqlite"));
    conflicting.exec("CREATE TABLE factory_intent_log (id TEXT)");
    conflicting.close();

    expect(() => openFactoryNotepadDb(dir, openStore)).toThrow(/no such column: state/);
    // A leaked connection would keep its WAL sidecars; a closed one removes them.
    expect((await readdir(dir)).sort()).toEqual(["notepad.sqlite"]);
  });
});

describe("writer lock budget", () => {
  it("never raises SQLite's per-write timeout above the configured 5 s", async () => {
    const db = open(await newFactoryDir());
    const read = (): unknown => {
      const row = db.connection.prepare("PRAGMA busy_timeout").get() as unknown as {
        readonly timeout: number;
      };
      return row.timeout;
    };

    // Startup recovery passes its ~30.5 s window; one write may still wait only the 5 s bound.
    expect(withBusyTimeout(db, 30_500, read)).toBe(5_000);
    expect(read()).toBe(5_000);
    // A tighter remaining budget is honored, and the configured value is restored afterwards.
    expect(withBusyTimeout(db, 120, read)).toBe(120);
    expect(read()).toBe(5_000);
  });
});
