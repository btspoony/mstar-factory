import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFactory } from "../domain/factory.js";
import { cellId } from "../domain/ids.js";
import { requestSleep } from "../domain/pipeline.js";
import {
  INTENT_CLAIM_TTL_MS,
  claimPendingIntent,
  listPendingIntents,
  markIntentCommitted,
  markIntentRolledBack,
  openFactoryNotepadDb,
  recordIntent,
  releasePendingIntentClaim,
  withBusyTimeout,
  type FactoryNotepadDb,
  type IntentType,
} from "./intent-log.js";

const dirs: string[] = [];
const openDbs: FactoryNotepadDb[] = [];

async function newFactoryDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mstar-factory-notepad-"));
  dirs.push(dir);
  return dir;
}

function open(dir: string): FactoryNotepadDb {
  const db = openFactoryNotepadDb(dir);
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

const domainIntentTypes: readonly IntentType[] = [
  "create_worktree",
  "spawn_hc_session",
  "mindcore_settle",
  "teardown_cell",
];

afterEach(async () => {
  vi.useRealTimers();
  for (const db of openDbs.splice(0)) if (db.connection.isOpen) db.close();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("openFactoryNotepadDb", () => {
  it("creates only notepad.sqlite and leaves hub-state.sqlite untouched", async () => {
    const dir = await newFactoryDir();
    const hubPath = join(dir, "hub-state.sqlite");
    await writeFile(hubPath, "hub-owned");

    const db = open(dir);
    expect(db.path).toBe(join(dir, "notepad.sqlite"));
    const recorded = recordIntent(db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "tool:read:abc",
      idempotencyKey: "key-tool",
    });
    expect(recorded.ok).toBe(true);
    db.close();

    expect(await readFile(hubPath, "utf8")).toBe("hub-owned");
    expect((await readdir(dir)).sort()).toEqual(["hub-state.sqlite", "notepad.sqlite"]);
  });
});

describe("recordIntent", () => {
  it("records a pending intent and replays an identical one without re-recording it", async () => {
    const db = open(await newFactoryDir());

    const first = recordIntent(db, intent());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.outcome).toBe("recorded");
    expect(first.value.intent).toMatchObject({ state: "pending", idempotencyKey: "key-1" });

    const duplicate = recordIntent(db, intent());

    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) return;
    expect(duplicate.value.outcome).toBe("duplicate");
    expect(duplicate.value.intent).toEqual(first.value.intent);
  });

  it("keeps the original state when a duplicate arrives after a terminal transition", async () => {
    const db = open(await newFactoryDir());
    const first = recordIntent(db, intent());
    expect(first.ok).toBe(true);
    if (!first.ok || first.value.outcome !== "recorded") return;

    const committed = markIntentCommitted(db, first.value.intent.intentId, first.value.claimToken);
    expect(committed.ok).toBe(true);

    const duplicate = recordIntent(db, intent());

    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) return;
    expect(duplicate.value.outcome).toBe("duplicate");
    expect(duplicate.value.intent.state).toBe("committed");
    expect(duplicate.value.intent.intentId).toBe(first.value.intent.intentId);
  });

  it("refuses a changed identity behind the same key", async () => {
    const db = open(await newFactoryDir());
    const first = recordIntent(db, intent());
    expect(first.ok).toBe(true);

    const conflicts = [
      intent({ cellId: cellId("cell-2") }),
      intent({ intentType: "teardown_cell" }),
      intent({ resourceRef: "worktree:/repos/one/cell-2" }),
    ];

    for (const conflicting of conflicts) {
      const result = recordIntent(db, conflicting);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe("INTENT_IDEMPOTENCY_CONFLICT");
    }
  });

  it("accepts a null cell only for a factory-level tool_call", async () => {
    const db = open(await newFactoryDir());

    const toolCall = recordIntent(db, {
      cellId: null,
      intentType: "tool_call",
      resourceRef: "tool:read:abc",
      idempotencyKey: "key-tool",
    });
    expect(toolCall.ok).toBe(true);
    if (!toolCall.ok) return;
    expect(toolCall.value.intent.cellId).toBeNull();

    for (const intentType of domainIntentTypes) {
      const result = recordIntent(db, {
        cellId: null,
        intentType,
        resourceRef: "resource",
        idempotencyKey: `key-${intentType}`,
      });
      expect(result.ok, intentType).toBe(false);
      if (result.ok) continue;
      expect(result.error.code).toBe("INTENT_INVALID");
    }
  });
});

describe("pending lifecycle", () => {
  it("keeps pending rows across reopen in created_at then intent_id order", async () => {
    const dir = await newFactoryDir();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const first = open(dir);
    const sameTimeIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const recorded = recordIntent(
        first,
        intent({ idempotencyKey: `same-time-${index}`, resourceRef: `resource-${index}` }),
      );
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) return;
      sameTimeIds.push(recorded.value.intent.intentId);
    }

    vi.setSystemTime(new Date("2026-01-01T00:00:01.000Z"));
    const later = recordIntent(first, intent({ idempotencyKey: "later", resourceRef: "resource-later" }));
    expect(later.ok).toBe(true);
    if (!later.ok) return;

    const expected = [...sameTimeIds].sort().concat(later.value.intent.intentId);
    const pending = listPendingIntents(first);
    expect(pending.map((row) => row.intentId)).toEqual(expected);
    expect(
      pending.slice(0, 3).every((row) => row.createdAt === "2026-01-01T00:00:00.000Z"),
    ).toBe(true);
    first.close();

    const reopened = open(dir);
    expect(listPendingIntents(reopened).map((row) => row.intentId)).toEqual(expected);
  });

  it("allows only pending to committed or rolled_back and replays a terminal state idempotently", async () => {
    const db = open(await newFactoryDir());
    const toCommit = recordIntent(db, intent({ idempotencyKey: "commit" }));
    const toRollBack = recordIntent(db, intent({ idempotencyKey: "rollback" }));
    expect(toCommit.ok).toBe(true);
    expect(toRollBack.ok).toBe(true);
    if (
      !toCommit.ok ||
      !toRollBack.ok ||
      toCommit.value.outcome !== "recorded" ||
      toRollBack.value.outcome !== "recorded"
    ) {
      return;
    }
    const commitToken = toCommit.value.claimToken;
    const rollbackToken = toRollBack.value.claimToken;

    const committed = markIntentCommitted(db, toCommit.value.intent.intentId, commitToken);
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(committed.value.state).toBe("committed");

    const committedAgain = markIntentCommitted(db, toCommit.value.intent.intentId, commitToken);
    expect(committedAgain.ok).toBe(true);
    if (!committedAgain.ok) return;
    expect(committedAgain.value).toEqual(committed.value);

    const reversed = markIntentRolledBack(db, toCommit.value.intent.intentId, commitToken);
    expect(reversed.ok).toBe(false);
    if (reversed.ok) return;
    expect(reversed.error.code).toBe("INVALID_TRANSITION");

    const rolledBack = markIntentRolledBack(db, toRollBack.value.intent.intentId, rollbackToken);
    expect(rolledBack.ok).toBe(true);
    if (!rolledBack.ok) return;
    expect(rolledBack.value.state).toBe("rolled_back");
    expect(markIntentRolledBack(db, toRollBack.value.intent.intentId, rollbackToken).ok).toBe(true);
    expect(markIntentCommitted(db, toRollBack.value.intent.intentId, rollbackToken).ok).toBe(false);

    const unknown = markIntentCommitted(db, "missing-intent", "missing-claim");
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error.code).toBe("NOT_FOUND");

    expect(listPendingIntents(db)).toEqual([]);
  });
});

describe("claim fencing", () => {
  it("keeps a claim live through a full protected busy-timeout wait", async () => {
    const db = open(await newFactoryDir());
    const recorded = recordIntent(db, intent());
    expect(recorded.ok).toBe(true);
    if (!recorded.ok || recorded.value.outcome !== "recorded") return;

    // The 5 s SQLite busy timeout is the longest wait protected by the claim: a winner may still be
    // inside it there, so the claim must remain its own (the previous 2 s lease stole it here).
    expect(INTENT_CLAIM_TTL_MS).toBeGreaterThan(5_000);
    const boundary = claimPendingIntent(db, recorded.value.intent.intentId, {
      nowMs: Date.now() + 5_000,
    });
    expect(boundary.ok).toBe(true);
    if (!boundary.ok) return;
    expect(boundary.value.outcome).toBe("pending");

    const committed = markIntentCommitted(
      db,
      recorded.value.intent.intentId,
      recorded.value.claimToken,
    );
    expect(committed.ok).toBe(true);
  });

  it("withholds a live claim from a second caller and leaves the owner's commit intact", async () => {
    const db = open(await newFactoryDir());
    const recorded = recordIntent(db, intent());
    expect(recorded.ok).toBe(true);
    if (!recorded.ok || recorded.value.outcome !== "recorded") return;

    const stolen = claimPendingIntent(db, recorded.value.intent.intentId);
    expect(stolen.ok).toBe(true);
    if (!stolen.ok) return;
    expect(stolen.value.outcome).toBe("pending");

    const committed = markIntentCommitted(
      db,
      recorded.value.intent.intentId,
      recorded.value.claimToken,
    );
    expect(committed.ok).toBe(true);
  });

  it("fences an expired claim and refuses the previous owner's commit", async () => {
    const db = open(await newFactoryDir());
    const recorded = recordIntent(db, intent());
    expect(recorded.ok).toBe(true);
    if (!recorded.ok || recorded.value.outcome !== "recorded") return;
    const intentId = recorded.value.intent.intentId;

    const recovered = claimPendingIntent(db, intentId, {
      nowMs: Date.now() + INTENT_CLAIM_TTL_MS + 1,
    });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok || recovered.value.outcome !== "claimed") return;

    const fenced = markIntentCommitted(db, intentId, recorded.value.claimToken);
    expect(fenced.ok).toBe(false);
    if (fenced.ok) return;
    expect(fenced.error.code).toBe("CLAIM_LOST");
    expect(listPendingIntents(db).map((row) => row.intentId)).toEqual([intentId]);

    const claimed = markIntentCommitted(db, intentId, recovered.value.claimToken);
    expect(claimed.ok).toBe(true);

    const settled = claimPendingIntent(db, intentId);
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.value.outcome).toBe("settled");
    expect(settled.value.intent.state).toBe("committed");
  });

  it("hands a pending intent back so the next caller can take it over at once", async () => {
    const db = open(await newFactoryDir());
    const recorded = recordIntent(db, intent());
    expect(recorded.ok).toBe(true);
    if (!recorded.ok || recorded.value.outcome !== "recorded") return;
    const intentId = recorded.value.intent.intentId;

    releasePendingIntentClaim(db, intentId, recorded.value.claimToken);

    const taken = claimPendingIntent(db, intentId);
    expect(taken.ok).toBe(true);
    if (!taken.ok) return;
    expect(taken.value.outcome).toBe("claimed");

    const lost = markIntentCommitted(db, intentId, recorded.value.claimToken);
    expect(lost.ok).toBe(false);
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
    const conflicting = new DatabaseSync(join(dir, "notepad.sqlite"));
    conflicting.exec("CREATE TABLE factory_intent_log (id TEXT)");
    conflicting.close();

    expect(() => openFactoryNotepadDb(dir)).toThrow(/no such column: state/);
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

describe("sleep gate over persisted intents", () => {
  it("blocks sleep on a replayed pending intent and permits it once finalized", async () => {
    const dir = await newFactoryDir();
    const writer = open(dir);
    const recorded = recordIntent(writer, intent({ idempotencyKey: "sleep-key" }));
    expect(recorded.ok).toBe(true);
    if (!recorded.ok) return;
    writer.close();

    const reopened = open(dir);
    const created = createFactory({ name: "alpha" });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const refused = requestSleep(created.value, [], listPendingIntents(reopened));
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("SLEEP_PRECONDITION");
    expect(refused.error.details).toMatchObject({
      activeCells: [],
      pendingIntentIds: [recorded.value.intent.intentId],
    });

    const finalized = markIntentCommitted(
      reopened,
      recorded.value.intent.intentId,
      recorded.value.outcome === "recorded" ? recorded.value.claimToken : "",
    );
    expect(finalized.ok).toBe(true);

    const permitted = requestSleep(created.value, [], listPendingIntents(reopened));
    expect(permitted.ok).toBe(true);
    if (!permitted.ok) return;
    expect(permitted.value.runState).toBe("sleeping");
  });
});
