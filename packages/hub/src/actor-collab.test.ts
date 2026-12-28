import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LeaseDb } from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.js";
import {
  aggregateExchangePairs,
  allocateUniqueActorAlias,
  bindingKeyFor,
  classifyExchangeKind,
  deriveActorAlias,
  ensureActorCollabSchema,
  exchangeDedupeHash,
  findActorIdentityByAlias,
  findActorIdentityByBinding,
  findActorIdentityForActor,
  listActorExchangeRows,
  listActorIdentityRows,
  normalizeAlias,
  normalizeExchangeBody,
  parseHcEnvelopes,
  recordActorExchange,
  setActorIdentityHcLabelSynced,
  summarizeExchange,
  upsertActorIdentityRow,
  type ActorExchangeInput,
} from "./actor-collab.js";
import type { SceneExchangeRecordIR } from "./scene-ir.js";
import { createHash } from "node:crypto";

function memoryDb(): LeaseDb {
  const connection = openStore(":memory:");
  const db: LeaseDb = { path: ":memory:", connection, close: () => connection.close() };
  ensureActorCollabSchema(db);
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

const MAX_PARAMETERS = 11;

function guardedArityDb(db: LeaseDb): LeaseDb {
  const connection = db.connection;
  const guardedConnection: typeof connection = {
    exec: (sql) => connection.exec(sql),
    prepare: (sql) => {
      const statement = connection.prepare(sql);
      const withinArity = <T extends readonly unknown[]>(params: T): T => {
        if (params.length > MAX_PARAMETERS) {
          throw new RangeError(
            `SQL parameter count ${params.length} is above the binding's ${MAX_PARAMETERS}; nothing was executed`,
          );
        }
        return params;
      };
      return {
        get: (...params) => statement.get(...withinArity(params)),
        all: (...params) => statement.all(...withinArity(params)),
        run: (...params) => statement.run(...withinArity(params)),
      };
    },
    get isTransaction() {
      return connection.isTransaction;
    },
    close: () => connection.close(),
  };
  return { path: db.path, connection: guardedConnection, close: () => db.close() };
}

function exchange(db: LeaseDb, overrides: Partial<ActorExchangeInput> = {}) {
  return recordActorExchange(db, {
    fromActorId: "t1tr",
    toActorId: "t2fb",
    fromAlias: "mindcore",
    toAlias: "factory",
    protocol: "hc_envelope",
    kind: "sync",
    summary: "sync status",
    body: "sync status",
    occurredAtMs: 1_000,
    source: "hc_read",
    ...overrides,
  });
}

describe("actor identity schema and alias registry", () => {
  it("keeps schema creation idempotent and persists identity rows", () => {
    withDb((db) => {
      ensureActorCollabSchema(db);
      ensureActorCollabSchema(db);
      const result = upsertActorIdentityRow(db, {
        actorId: "t1tr",
        address: "t1tr",
        alias: "@MindCore",
        duty: "PR verification",
        adoptionMode: "managed",
        repoKey: "mindcore",
        cwd: "/repo/mindcore",
        role: "pm",
        now: 100,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.created).toBe(true);
      expect(result.identity).toEqual({
        actorId: "t1tr",
        address: "t1tr",
        alias: "mindcore",
        duty: "PR verification",
        adoptionMode: "managed",
        repoKey: "mindcore",
        cwd: "/repo/mindcore",
        role: "pm",
        hcLabelSynced: false,
        updatedAtMs: 100,
      });
      expect(findActorIdentityByAlias(db, "@mindcore")).toEqual(result.identity);
      expect(findActorIdentityForActor(db, "t1tr")).toEqual(result.identity);
      expect(listActorIdentityRows(db)).toEqual([result.identity]);
    });
  });

  it("keeps every statement within the store's eleven-parameter arity limit", () => {
    withDb((db) => {
      const guarded = guardedArityDb(db);
      expect(() =>
        guarded.connection
          .prepare("SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?")
          .get(...Array(MAX_PARAMETERS + 1).fill(null)),
      ).toThrow(RangeError);

      const created = upsertActorIdentityRow(guarded, {
        actorId: "t1tr",
        address: "t1tr",
        alias: "mindcore",
        duty: "verify PRs",
        adoptionMode: "managed",
        repoKey: "mindcore",
        cwd: "/repo/mindcore",
        role: "pm",
        now: 10,
      });
      expect(created.ok).toBe(true);

      const updated = upsertActorIdentityRow(guarded, {
        actorId: "t1tr",
        address: "t1tr@host2",
        alias: "mindcore",
        adoptionMode: "managed",
        now: 20,
      });
      expect(updated.ok).toBe(true);
      if (updated.ok) {
        expect(updated.created).toBe(false);
        expect(updated.identity.address).toBe("t1tr@host2");
        expect(updated.identity.updatedAtMs).toBe(20);
      }

      const recorded = exchange(guarded, { id: "ex-arity", occurredAtMs: 50, correlationId: "corr-1" });
      expect(recorded.inserted).toBe(true);
      expect(recorded.record.occurredAtMs).toBe(50);
      expect(recorded.record.correlationId).toBe("corr-1");
    });
  });

  it("normalizes aliases deterministically", () => {
    expect(normalizeAlias("  @@MindCore / PM!! ")).toBe("mindcore-pm");
    expect(normalizeAlias("--Already_Clean--")).toBe("already_clean");
    expect(normalizeAlias("a".repeat(40))).toHaveLength(32);
    expect(normalizeAlias("@@@")).toBe("");
  });

  it("rejects duplicate aliases with ALIAS_TAKEN without mutating the owner", () => {
    withDb((db) => {
      const first = upsertActorIdentityRow(db, { actorId: "t1", alias: "mindcore", adoptionMode: "managed" });
      expect(first.ok).toBe(true);
      const conflict = upsertActorIdentityRow(db, { actorId: "t2", alias: "@mindcore", adoptionMode: "managed" });
      expect(conflict).toEqual({ ok: false, code: "ALIAS_TAKEN" });
      expect(findActorIdentityByAlias(db, "mindcore")?.actorId).toBe("t1");
      const empty = upsertActorIdentityRow(db, { actorId: "t3", alias: "@@@", adoptionMode: "managed" });
      expect(empty).toEqual({ ok: false, code: "INVALID_INPUT" });
    });
  });

  it("derives aliases by priority order and falls back to actor", () => {
    const all = {
      storedAlias: "stored",
      hcLabelAlias: "label",
      hcName: "name",
      where: "where-space",
      cwd: "/repo/cwd-repo",
      address: "host/t1tr",
    };
    expect(deriveActorAlias(all)).toBe("stored");
    expect(deriveActorAlias({ ...all, storedAlias: "  " })).toBe("label");
    expect(deriveActorAlias({ ...all, storedAlias: "", hcLabelAlias: "" })).toBe("name");
    expect(deriveActorAlias({ ...all, storedAlias: "", hcLabelAlias: "", hcName: "" })).toBe("where-space");
    expect(
      deriveActorAlias({ cwd: "C:\\repo\\cwd-repo\\", address: "host/t1tr" }),
    ).toBe("cwd-repo");
    expect(deriveActorAlias({ cwd: "", address: "gcp-vps/t1tr" })).toBe("t1tr");
    expect(deriveActorAlias({})).toBe("actor");
  });

  it("keeps the stored alias on a no-alias upsert and renames only on an explicit alias", () => {
    withDb((db) => {
      const created = upsertActorIdentityRow(db, {
        actorId: "t1",
        address: "t1",
        alias: "alpha",
        adoptionMode: "adopted_external",
      });
      expect(created.ok).toBe(true);
      const kept = upsertActorIdentityRow(db, {
        actorId: "t1",
        address: "t1",
        displayName: "beta",
        duty: "watcher",
        adoptionMode: "adopted_external",
      });
      expect(kept.ok).toBe(true);
      if (!kept.ok) return;
      expect(kept.created).toBe(false);
      expect(kept.identity.alias).toBe("alpha");
      expect(kept.identity.displayName).toBe("beta");
      const renamed = upsertActorIdentityRow(db, {
        actorId: "t1",
        address: "t1",
        alias: "gamma",
        adoptionMode: "adopted_external",
      });
      expect(renamed.ok).toBe(true);
      if (!renamed.ok) return;
      expect(renamed.identity.alias).toBe("gamma");
    });
  });

  it("redacts displayName and duty before persisting", () => {
    withDb((db) => {
      const result = upsertActorIdentityRow(db, {
        actorId: "t1",
        alias: "alpha",
        displayName: "name token=secretvalue123",
        duty: "duty token=secretvalue123",
        adoptionMode: "adopted_external",
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.identity.displayName).toContain("[redacted]");
      expect(result.identity.duty).toContain("[redacted]");
      expect(result.identity.displayName).not.toContain("secretvalue123");
      expect(result.identity.duty).not.toContain("secretvalue123");
      expect(JSON.stringify(listActorIdentityRows(db))).not.toContain("secretvalue123");
    });
  });

  it("lists multiple persisted identities ordered by alias", () => {
    withDb((db) => {
      const b = upsertActorIdentityRow(db, { actorId: "t2", alias: "beta", adoptionMode: "managed" });
      const a = upsertActorIdentityRow(db, { actorId: "t1", alias: "alpha", adoptionMode: "adopted_external" });
      expect(b.ok && a.ok).toBe(true);
      expect(listActorIdentityRows(db).map((row) => row.alias)).toEqual(["alpha", "beta"]);
    });
  });

  it("reuses a binding only for the same address or a dead old address", () => {
    withDb((db) => {
      const created = upsertActorIdentityRow(db, {
        actorId: "t1",
        address: "t1",
        alias: "mindcore",
        adoptionMode: "managed",
        repoKey: "mindcore",
        cwd: "/repo/mindcore",
        role: "pm",
        now: 10,
      });
      expect(created.ok).toBe(true);
      const binding = { repoKey: "mindcore", cwd: "/repo/mindcore", role: "pm" };
      expect(findActorIdentityByBinding(db, { ...binding, currentAddress: "t1", liveAddresses: ["t1", "t2"] })?.actorId).toBe(
        "t1",
      );
      expect(findActorIdentityByBinding(db, { ...binding, currentAddress: "t2", liveAddresses: ["t1", "t2"] })).toBeNull();
      expect(findActorIdentityByBinding(db, { ...binding, currentAddress: "t2", liveAddresses: ["t2"] })?.actorId).toBe(
        "t1",
      );
      expect(findActorIdentityByBinding(db, { ...binding, currentAddress: "t2" })).toBeNull();
      expect(findActorIdentityByBinding(db, { ...binding, currentAddress: "t2", liveAddresses: [] })?.actorId).toBe("t1");
      const second = upsertActorIdentityRow(db, {
        actorId: "t2",
        address: "t2",
        alias: "mindcore",
        adoptionMode: "managed",
        repoKey: "mindcore",
        cwd: "/repo/mindcore",
        role: "pm",
        now: 20,
        liveAddresses: ["t1", "t2"],
      });
      expect(second).toEqual({ ok: false, code: "ALIAS_TAKEN" });
      const derived = upsertActorIdentityRow(db, {
        actorId: "t2",
        address: "t2",
        adoptionMode: "managed",
        repoKey: "mindcore",
        cwd: "/repo/mindcore",
        role: "pm",
        now: 20,
        liveAddresses: ["t1", "t2"],
      });
      expect(derived.ok).toBe(true);
      if (!derived.ok) return;
      expect(derived.created).toBe(true);
      expect(derived.identity.actorId).toBe("t2");
      expect(derived.identity.alias).toBe("t2");
    });
  });

  it("allocates unique derived aliases with bounded suffixes and skips the excluded actor", () => {
    withDb((db) => {
      expect(
        upsertActorIdentityRow(db, { actorId: "t1", alias: "a".repeat(32), adoptionMode: "managed" }).ok,
      ).toBe(true);
      const base = "a".repeat(32);
      expect(allocateUniqueActorAlias(db, base)).toBe(`${"a".repeat(30)}-2`);
      expect(allocateUniqueActorAlias(db, base, "t1")).toBe(base);
      expect(upsertActorIdentityRow(db, { actorId: "t2", alias: `${"a".repeat(30)}-2`, adoptionMode: "managed" }).ok).toBe(
        true,
      );
      expect(allocateUniqueActorAlias(db, base)).toBe(`${"a".repeat(30)}-3`);
    });
  });

  it("builds binding keys only when repoKey or cwd is present", () => {
    expect(bindingKeyFor({ repoKey: "mstar-factory", cwd: "/repo/mf", role: "pm" })).toBe(
      "mstar-factory|/repo/mf|pm",
    );
    expect(bindingKeyFor({ repoKey: "mstar-factory" })).toBe("mstar-factory||");
    expect(bindingKeyFor({ cwd: "/repo/mf", role: "orche" })).toBe("|/repo/mf|orche");
    expect(bindingKeyFor({ role: "pm" })).toBeNull();
    expect(bindingKeyFor({})).toBeNull();
  });

  it("re-attaches identity by binding across a simulated restart and updates sync state", () => {
    const dir = mkdtempSync(join(tmpdir(), "actor-collab-"));
    const path = join(dir, "hub-state.sqlite");
    const openDb = (): LeaseDb => {
      const connection = openStore(path);
      const db: LeaseDb = { path, connection, close: () => connection.close() };
      ensureActorCollabSchema(db);
      return db;
    };
    try {
      const first = openDb();
      try {
        const created = upsertActorIdentityRow(first, {
          actorId: "t1tr",
          address: "t1tr",
          alias: "mindcore",
          duty: "verify PRs",
          adoptionMode: "managed",
          repoKey: "mindcore",
          cwd: "/repo/mindcore",
          role: "pm",
          now: 10,
        });
        expect(created.ok).toBe(true);
        expect(
          findActorIdentityByBinding(first, { repoKey: "mindcore", cwd: "/repo/mindcore", role: "pm" })?.alias,
        ).toBe("mindcore");
      } finally {
        first.close();
      }

      const restarted = openDb();
      try {
        const rebound = upsertActorIdentityRow(restarted, {
          actorId: "t9restart",
          address: "t9restart",
          adoptionMode: "managed",
          repoKey: "mindcore",
          cwd: "/repo/mindcore",
          role: "pm",
          liveAddresses: ["t9restart"],
          now: 20,
        });
        expect(rebound.ok).toBe(true);
        if (!rebound.ok) return;
        expect(rebound.created).toBe(false);
        expect(rebound.identity.actorId).toBe("t1tr");
        expect(rebound.identity.alias).toBe("mindcore");
        expect(rebound.identity.address).toBe("t9restart");
        setActorIdentityHcLabelSynced(restarted, "t1tr", true);
        expect(findActorIdentityForActor(restarted, "t9restart")?.hcLabelSynced).toBe(true);
      } finally {
        restarted.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a legacy actor_identities table with factory_id and persists factoryId across restarts", () => {
    const dir = mkdtempSync(join(tmpdir(), "actor-collab-factory-"));
    const path = join(dir, "hub-state.sqlite");
    const openDb = (): LeaseDb => {
      const connection = openStore(path);
      const db: LeaseDb = { path, connection, close: () => connection.close() };
      ensureActorCollabSchema(db);
      return db;
    };
    try {
      const legacy = openStore(path);
      legacy.exec(`
        CREATE TABLE actor_identities (
          actor_id        TEXT PRIMARY KEY,
          address         TEXT,
          alias           TEXT NOT NULL UNIQUE,
          display_name    TEXT,
          duty            TEXT,
          adoption_mode   TEXT NOT NULL,
          machine_id      TEXT,
          repo_key        TEXT,
          cwd             TEXT,
          role            TEXT,
          binding_key     TEXT,
          last_address    TEXT,
          hc_label_synced INTEGER NOT NULL DEFAULT 0,
          updated_at      INTEGER NOT NULL
        )`);
      legacy
        .prepare(
          "INSERT INTO actor_identities (actor_id, alias, adoption_mode, updated_at) VALUES (?, ?, ?, ?)",
        )
        .run("t1", "legacy", "adopted_external", 1);
      legacy.close();

      const first = openDb();
      try {
        ensureActorCollabSchema(first);
        expect(findActorIdentityForActor(first, "t1")?.factoryId).toBeUndefined();
        const created = upsertActorIdentityRow(first, {
          actorId: "t2",
          alias: "ext",
          adoptionMode: "adopted_external",
          factoryId: "factory-a",
          now: 10,
        });
        expect(created.ok).toBe(true);
        if (created.ok) {
          expect(created.identity.factoryId).toBe("factory-a");
        }
        const preserved = upsertActorIdentityRow(first, {
          actorId: "t2",
          duty: "watcher",
          adoptionMode: "adopted_external",
          now: 20,
        });
        expect(preserved.ok).toBe(true);
        if (preserved.ok) {
          expect(preserved.identity.factoryId).toBe("factory-a");
          expect(preserved.identity.duty).toBe("watcher");
        }
      } finally {
        first.close();
      }

      const restarted = openDb();
      try {
        expect(findActorIdentityForActor(restarted, "t2")?.factoryId).toBe("factory-a");
        expect(listActorIdentityRows(restarted).find((row) => row.actorId === "t2")?.factoryId).toBe(
          "factory-a",
        );
        expect(listActorIdentityRows(restarted).find((row) => row.actorId === "t1")?.factoryId).toBeUndefined();
      } finally {
        restarted.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("actor exchanges", () => {
  it("normalizes bodies and computes the documented dedupe hash", () => {
    expect(normalizeExchangeBody("  hello   world \n next  ")).toBe("hello world next");
    const expected = createHash("sha256")
      .update(`to_addr\u0000from_addr\u0000${createHash("sha256").update("hello world").digest("hex")}`, "utf8")
      .digest("hex");
    expect(exchangeDedupeHash("t2", "t1", " hello\n world ")).toBe(expected);
  });

  it("records exchanges idempotently and redacts body and summary", () => {
    withDb((db) => {
      const first = recordActorExchange(db, {
        id: "ex-1",
        fromActorId: "t1",
        toActorId: "t2",
        fromAlias: "one",
        toAlias: "two",
        protocol: "hc_envelope",
        kind: "report",
        summary: "token=supersecret123 done",
        body: "token=supersecret123 done\nline two",
        occurredAtMs: 5_000,
        source: "hc_read",
      });
      expect(first.inserted).toBe(true);
      expect(first.record.id).toBe("ex-1");
      expect(first.record.summary).not.toContain("supersecret123");
      expect(first.record.body).not.toContain("supersecret123");
      expect(first.record.body).toContain("[redacted]");
      expect(first.record.occurredAtMs).toBe(5_000);

      const duplicate = recordActorExchange(db, {
        id: "ex-2",
        fromActorId: "t1",
        toActorId: "t2",
        fromAlias: "renamed",
        toAlias: "renamed-two",
        protocol: "hc_envelope",
        kind: "memo",
        summary: "different summary",
        body: "  token=supersecret123   done\nline   two  ",
        occurredAtMs: 6_000,
        source: "hc_read",
      });
      expect(duplicate.inserted).toBe(false);
      expect(duplicate.record.id).toBe("ex-1");
      expect(listActorExchangeRows(db)).toHaveLength(1);
    });
  });

  it("filters by actorId or alias and clamps limits under descending time order", () => {
    withDb((db) => {
      exchange(db, { id: "e1", occurredAtMs: 100, body: "one" });
      exchange(db, { id: "e2", occurredAtMs: 300, body: "two" });
      exchange(db, {
        id: "e3",
        fromActorId: "t2fb",
        toActorId: "t1tr",
        fromAlias: "factory",
        toAlias: "mindcore",
        occurredAtMs: 200,
        body: "three",
      });
      exchange(db, {
        id: "e4",
        fromActorId: "t9",
        toActorId: "t8",
        fromAlias: "other",
        toAlias: "another",
        occurredAtMs: 400,
        body: "four",
      });

      expect(listActorExchangeRows(db).map((row) => row.id)).toEqual(["e4", "e2", "e3", "e1"]);
      expect(listActorExchangeRows(db, { actorId: "t1tr" }).map((row) => row.id)).toEqual([
        "e2",
        "e3",
        "e1",
      ]);
      expect(listActorExchangeRows(db, { alias: "@mindcore" }).map((row) => row.id)).toEqual([
        "e2",
        "e3",
        "e1",
      ]);
      expect(listActorExchangeRows(db, { limit: 2 }).map((row) => row.id)).toEqual(["e4", "e2"]);
      expect(listActorExchangeRows(db, { limit: 0 }).map((row) => row.id)).toEqual(["e4"]);
      expect(listActorExchangeRows(db, { alias: "???" })).toEqual([]);
    });
  });

  it("aggregates pairs bidirectionally, across spaces, and in latest order", () => {
    const make = (overrides: Partial<SceneExchangeRecordIR>): SceneExchangeRecordIR => ({
      id: "e",
      fromActorId: "a",
      toActorId: "b",
      fromAlias: "a",
      toAlias: "b",
      protocol: "hc_envelope",
      kind: "sync",
      summary: "s",
      body: "s",
      occurredAtMs: 1,
      ...overrides,
    });
    const records: readonly SceneExchangeRecordIR[] = [
      make({ id: "1", fromActorId: "hostb/t2", toActorId: "hosta/t1", occurredAtMs: 10, kind: "sync" }),
      make({ id: "2", fromActorId: "hosta/t1", toActorId: "hostb/t2", occurredAtMs: 30, kind: "verdict", summary: "PASS" }),
      make({ id: "3", fromActorId: "t4", toActorId: "t3", occurredAtMs: 20, kind: "task", summary: "do" }),
      make({ id: "4", fromActorId: "t3", toActorId: "t4", occurredAtMs: 5, kind: "memo", summary: "note" }),
    ];

    const pairs = aggregateExchangePairs(records);
    expect(pairs.map((pair) => pair.pairKey)).toEqual(["hosta/t1|hostb/t2", "t3|t4"]);
    const cross = pairs[0];
    expect(cross).toEqual({
      pairKey: "hosta/t1|hostb/t2",
      actorAId: "hosta/t1",
      actorBId: "hostb/t2",
      count: 2,
      bidirectional: true,
      latestDirection: "a_to_b",
      latestAtMs: 30,
      latestKind: "verdict",
      latestSummary: "PASS",
      crossSpace: true,
    });
    const local = pairs[1]!;
    expect(local.actorAId).toBe("t3");
    expect(local.actorBId).toBe("t4");
    expect(local.count).toBe(2);
    expect(local.bidirectional).toBe(true);
    expect(local.latestDirection).toBe("b_to_a");
    expect(local.latestAtMs).toBe(20);
    expect(local.latestKind).toBe("task");
    expect(local.crossSpace).toBe(false);

    const custom = aggregateExchangePairs([records[0]!], (actorId) => (actorId.startsWith("host") ? "same" : "x"));
    expect(custom[0]?.crossSpace).toBe(false);
    expect(aggregateExchangePairs([])).toEqual([]);
  });
});

describe("strict hc envelope parser", () => {
  const toAddr = "t2fb";
  const parse = (text: string) => parseHcEnvelopes(text, { toAddr });

  it("parses single-line, multi-line, reach, alias hint, redaction and all six kinds", () => {
    const text = [
      `<hc from="t2vr pm-v04-viewer">PASS PR#12</hc>`,
      `<hc from="t2vq" reach="mgr-verify">line one`,
      `line two token=secretvalue123</hc>  `,
      `<hc from="gcp-vps/t9 name">Can you confirm? ?</hc>`,
      `<hc from="t2a">please fix this task</hc>`,
      `<hc from="t2b">report done</hc>`,
      `<hc from="t2c">memo note remember</hc>`,
      `<hc from="t2d">just sync</hc>`,
      `<hc from="t2vr">PASS PR#99</hc>`,
    ].join("\n");

    const parsed = parse(text);
    expect(parsed).toHaveLength(8);
    expect(parsed[0]).toEqual({
      fromAddr: "t2vr",
      fromAliasHint: "pm-v04-viewer",
      toAddr,
      body: "PASS PR#12",
      kind: "verdict",
      summary: "PASS PR#12",
    });
    expect(parsed[1]).toEqual({
      fromAddr: "t2vq",
      toAddr,
      body: "line one\nline two token=[redacted]",
      kind: "sync",
      summary: "line one",
    });
    expect(parsed[2]?.fromAddr).toBe("gcp-vps/t9");
    expect(parsed[2]?.fromAliasHint).toBe("name");
    expect(parsed[2]?.kind).toBe("question");
    expect(parsed[3]?.kind).toBe("task");
    expect(parsed[4]?.kind).toBe("report");
    expect(parsed[5]?.kind).toBe("memo");
    expect(parsed[6]?.kind).toBe("sync");
    expect(parsed[7]?.fromAddr).toBe("t2vr");
    expect(parsed[7]?.fromAliasHint).toBeUndefined();
  });

  it("applies deterministic classification priority verdict > question > task > report > memo > sync", () => {
    expect(classifyExchangeKind("PASS please report ? memo")).toBe("verdict");
    expect(classifyExchangeKind("status ? task report")).toBe("question");
    expect(classifyExchangeKind("please report done memo")).toBe("task");
    expect(classifyExchangeKind("report done memo")).toBe("report");
    expect(classifyExchangeKind("remember note")).toBe("memo");
    expect(classifyExchangeKind("status 已合入")).toBe("report");
    expect(classifyExchangeKind("hello")).toBe("sync");
    expect(summarizeExchange(" \n first   line \n second ")).toBe("first line");
    expect(summarizeExchange(`${"x".repeat(150)}\nsecond`)).toHaveLength(120);
  });

  it("uses the provided redactor and trims bodies, rejecting empty bodies", () => {
    const parsed = parseHcEnvelopes(`<hc from="t2vr">  secret body  </hc>\n<hc from="t2vr">   </hc>`, {
      toAddr,
      redact: (value) => value.replaceAll("secret", "[masked]"),
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.body).toBe("[masked] body");
  });

  it("rejects every t2fb-style false positive and malformed envelope", () => {
    const negativeCases = [
      "Use `<hc from=\"t2fb\">hello</hc>` in docs",
      ['```', '<hc from="t2vr">inside fence</hc>', "```"].join("\n"),
      ["```ts", '<hc from="t2vr">inside fence</hc>', "```"].join("\n"),
      ["   ```", '<hc from="t2vr">inside indented fence</hc>', "   ```"].join("\n"),
      ["~~~", '<hc from="t2vr">inside tilde fence</hc>', "~~~"].join("\n"),
      '<hc from="...">placeholder</hc>',
      '<hc from="">empty</hc>',
      '<hc from="not-an-address">bad</hc>',
      '<hc from="t2vr" foo="bar">unknown</hc>',
      "<hc from='t2vr'>single quote</hc>",
      "<hc from=t2vr>unquoted</hc>",
      '<hc from="t2fb">self loop</hc>',
      '<hc from="t2vr">unclosed body',
      'prefix <hc from="t2vr">inline preceded</hc>',
      ' <hc from="t2vr">leading space</hc>',
      '<hc from="t2vr" reach="">empty reach</hc>',
      '<hc from="t2vr"></hc>',
      '<hc from="t2vr">   </hc>',
    ];
    for (const negative of negativeCases) {
      expect(parse(negative), negative).toEqual([]);
    }
  });

  it("rejects an unclosed block when a new open tag or fence starts and resumes parsing there", () => {
    const nextTag = parse(
      ['<hc from="t1">unclosed body', '<hc from="t2">ok</hc>'].join("\n"),
    );
    expect(nextTag.map((item) => ({ fromAddr: item.fromAddr, body: item.body }))).toEqual([
      { fromAddr: "t2", body: "ok" },
    ]);

    const nextFence = parse(
      ['<hc from="t1">unclosed body', "```", '<hc from="t2">inside</hc>', "```", '<hc from="t3">after</hc>'].join("\n"),
    );
    expect(nextFence.map((item) => item.fromAddr)).toEqual(["t3"]);
  });

  it("closes a fence only on the same character with at least the opening run length", () => {
    const fourBackticks = parse(
      ["````md", '<hc from="t2vr">inside</hc>', "```", '<hc from="t2vr">still inside</hc>', "````", '<hc from="t2vr">outside</hc>'].join(
        "\n",
      ),
    );
    expect(fourBackticks.map((item) => item.body)).toEqual(["outside"]);

    const fourTildes = parse(
      ["~~~~", '<hc from="t2vr">inside</hc>', "~~~", '<hc from="t2vr">still inside</hc>', "~~~~~", '<hc from="t2vr">outside</hc>'].join(
        "\n",
      ),
    );
    expect(fourTildes.map((item) => item.body)).toEqual(["outside"]);

    const wrongChar = parse(
      ["````", '<hc from="t2vr">inside</hc>', "~~~~", '<hc from="t2vr">still inside</hc>', "````", '<hc from="t2vr">outside</hc>'].join(
        "\n",
      ),
    );
    expect(wrongChar.map((item) => item.body)).toEqual(["outside"]);
  });

  it("ignores unclosed envelopes at EOF while still parsing valid ones before them", () => {
    const parsed = parse(['<hc from="t2vr">valid</hc>', '<hc from="t2vq">never closed'].join("\n"));
    expect(parsed.map((item) => item.body)).toEqual(["valid"]);
  });
});
