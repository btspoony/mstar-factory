import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openStore, type StoreConnection } from "./store-runtime.js";

const dirs: string[] = [];
const stores: StoreConnection[] = [];

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "mstar-store-runtime-"));
  dirs.push(dir);
  return join(dir, "store.sqlite");
}

function open(path: string, options?: { readOnly?: boolean; timeoutMs?: number }): StoreConnection {
  const store = openStore(path, options);
  stores.push(store);
  return store;
}

/** The SQLite error a refusal carries, as consumers' `isBusy` reads it. */
function sqliteError(run: () => unknown): { code?: string; errcode?: number; errstr?: string } {
  try {
    run();
  } catch (cause) {
    return cause as { code?: string; errcode?: number; errstr?: string };
  }
  throw new Error("expected the store to refuse");
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("openStore", () => {
  it("opens read-write by default and forwards readOnly", () => {
    const path = tempPath();
    const writer = open(path);
    writer.exec("CREATE TABLE pairs (a, b)");

    const reader = open(path, { readOnly: true });
    expect(reader.prepare("SELECT count(*) AS n FROM pairs").get()).toEqual({ n: 0 });
    expect(sqliteError(() => reader.exec("CREATE TABLE later (x)")).errcode).toBe(8);

    // A read-only open never creates the file, so a missing one is refused rather than made.
    expect(sqliteError(() => open(`${path}.missing`, { readOnly: true })).errcode).toBe(14);
  });

  it("forwards timeoutMs as the connection's busy timeout", () => {
    const path = tempPath();
    expect(open(path, { timeoutMs: 250 }).prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 250 });
    expect(open(path).prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 0 });
  });

  it("answers the first matching row, and undefined when none matches", () => {
    const store = open(tempPath());
    store.exec("CREATE TABLE pairs (a, b)");
    store.prepare("INSERT INTO pairs VALUES (?, ?)").run(1, "one");
    store.prepare("INSERT INTO pairs VALUES (?, ?)").run(2, "two");

    expect(store.prepare("SELECT a, b FROM pairs ORDER BY a").get()).toEqual({ a: 1, b: "one" });
    expect(store.prepare("SELECT a FROM pairs WHERE a = ?").get(99)).toBeUndefined();
  });

  it("answers every matching row in the statement's order, and none as an empty array", () => {
    const store = open(tempPath());
    store.exec("CREATE TABLE pairs (a, b)");
    for (const a of [2, 0, 1]) store.prepare("INSERT INTO pairs VALUES (?, ?)").run(a, `n`);

    expect(store.prepare("SELECT a FROM pairs ORDER BY a").all()).toEqual([{ a: 0 }, { a: 1 }, { a: 2 }]);
    expect(store.prepare("SELECT a FROM pairs WHERE a > 9").all()).toEqual([]);
  });

  it("binds null, number and string parameters and answers the changed-row count", () => {
    const store = open(tempPath());
    store.exec("CREATE TABLE pairs (a, b)");

    expect(store.prepare("INSERT INTO pairs VALUES (?, ?)").run(null, "text")).toEqual({ changes: 1 });
    expect(store.prepare("SELECT a, b FROM pairs").get()).toEqual({ a: null, b: "text" });

    store.prepare("INSERT INTO pairs VALUES (?, ?)").run(7, null);
    expect(store.prepare("UPDATE pairs SET b = ?").run("both")).toEqual({ changes: 2 });
    expect(store.prepare("UPDATE pairs SET b = ? WHERE a = ?").run("none", 99)).toEqual({ changes: 0 });
    expect(store.prepare("DELETE FROM pairs WHERE a = ?").run(7)).toEqual({ changes: 1 });
  });

  it("reports an open transaction as isTransaction", () => {
    const store = open(tempPath());
    store.exec("CREATE TABLE pairs (a, b)");

    expect(store.isTransaction).toBe(false);
    store.exec("BEGIN IMMEDIATE");
    expect(store.isTransaction).toBe(true);
    store.exec("ROLLBACK");
    expect(store.isTransaction).toBe(false);

    store.exec("BEGIN");
    expect(store.isTransaction).toBe(true);
    store.exec("COMMIT");
    expect(store.isTransaction).toBe(false);
  });

  it("closes idempotently and leaves a closed handle behind", () => {
    const store = openStore(tempPath());
    store.exec("CREATE TABLE pairs (a, b)");
    store.close();

    expect(() => store.close()).not.toThrow();
    expect(sqliteError(() => store.prepare("SELECT 1")).code).toBe("ERR_INVALID_STATE");
  });

  it("surfaces a busy database unchanged so isBusy reads its errcode", () => {
    const path = tempPath();
    const holder = open(path);
    holder.exec("CREATE TABLE pairs (a, b)");
    const contender = open(path, { timeoutMs: 0 });

    holder.exec("BEGIN IMMEDIATE");
    const refusal = sqliteError(() => contender.prepare("INSERT INTO pairs VALUES (1, 'x')").run());
    holder.exec("ROLLBACK");

    expect(refusal.errcode).toBe(5);
    expect(refusal.code).toBe("ERR_SQLITE_ERROR");
    expect(contender.prepare("INSERT INTO pairs VALUES (2, 'y')").run()).toEqual({ changes: 1 });
  });
});
