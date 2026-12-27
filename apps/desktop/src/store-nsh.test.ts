import { expect, test } from "nsh/test";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import type { StoreConnection } from "../../../packages/node/src/workspace/store-contract.ts";
import { HUB_STORE_OPTIONS, holdHubStore, openHubStore, openStore } from "./store-nsh";

// `nsh test` gives no engine an app data directory (`process.dataDir` is null headless and on
// `--target macos`), so no test has a granted filesystem root to put a store file in. The
// binding's contract is therefore proven on SQLite's own in-memory database, which needs no path
// at all and leaves nothing behind; the app's own file open is the mount effect in App.tsx.
const MEMORY = ":memory:";

function withStore(
  run: (store: StoreConnection) => void,
  options?: { readonly readOnly?: boolean; readonly timeoutMs?: number },
): void {
  const store = openStore(MEMORY, options);
  try { run(store); } finally { store.close(); }
}

test("the adapter creates, writes and reads one table through the binding", () => {
  withStore((store) => {
    store.exec("CREATE TABLE adapter (id INTEGER PRIMARY KEY, name TEXT)");

    expect(store.prepare("INSERT INTO adapter (name) VALUES (?)").run("first")).toEqual({ changes: 1 });
    store.prepare("INSERT INTO adapter (name) VALUES (?)").run("second");

    expect(store.prepare("SELECT id, name FROM adapter WHERE name = ?").get("first")).toEqual({
      id: 1,
      name: "first",
    });
    expect(store.prepare("SELECT id FROM adapter WHERE name = ?").get("absent")).toBeUndefined();
    expect(store.prepare("SELECT id FROM adapter ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]);
  });
});

test("a transaction is visible through the adapter's isTransaction", () => {
  withStore((store) => {
    expect(store.isTransaction).toBe(false);
    store.exec("BEGIN");
    expect(store.isTransaction).toBe(true);
    store.exec("ROLLBACK");
    expect(store.isTransaction).toBe(false);
  });
});

test("the opening options reach the engine: a read-only store refuses every write", () => {
  withStore(
    (store) => {
      expect(() => store.exec("CREATE TABLE refused (id INTEGER)")).toThrow("readonly");
    },
    { readOnly: true, timeoutMs: 250 },
  );
});

test("the app's handle on the Hub store is read-write with a five-second busy timeout", () => {
  expect(HUB_STORE_OPTIONS).toEqual({ readOnly: false, timeoutMs: 5_000 });
  // The production options are what the engine enforces, not a separate copy of them.
  withStore(
    (store) => {
      store.exec("CREATE TABLE owned (id INTEGER PRIMARY KEY)");
      store.prepare("INSERT INTO owned (id) VALUES (?)").run(1);
      expect(store.prepare("SELECT id FROM owned").get()).toEqual({ id: 1 });
    },
    HUB_STORE_OPTIONS,
  );
});

test("a call above the binding's eleven parameters is refused before the engine runs it", () => {
  withStore((store) => {
    // Eleven placeholders: without the guard the twelfth argument would be dropped and this
    // insert would silently succeed with eleven values.
    store.exec("CREATE TABLE kept (c0,c1,c2,c3,c4,c5,c6,c7,c8,c9,c10)");
    const insert = store.prepare("INSERT INTO kept VALUES (?,?,?,?,?,?,?,?,?,?,?)");
    const twelve = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    expect(() => insert.run(...twelve)).toThrow("above the binding's 11");
    expect(() => insert.get(...twelve)).toThrow("above the binding's 11");
    expect(() => insert.all(...twelve)).toThrow("above the binding's 11");
    expect(store.prepare("SELECT COUNT(*) AS n FROM kept").get()).toEqual({ n: 0 });
  });
});

test("a host without an app data directory opens no store and creates no directory", async () => {
  // nsh/test injects no data directory, so the mkdir/open branch below this one is not reachable
  // here: that gap is recorded in the task report rather than faked with a path.
  if (process.dataDir !== null) return;
  expect(await openHubStore()).toBeNull();
});

test("a failed open is reported with its original error, never treated as no store", async () => {
  const cause = new Error("file is not a database");
  let signalReported = (_cause: unknown): void => {};
  const reported = new Promise<unknown>((resolve) => {
    signalReported = resolve;
  });
  const release = holdHubStore(
    () => Promise.reject(cause),
    (error) => signalReported(error),
  );
  expect(await reported).toBe(cause);
  release();
});

test("a handle that arrives after the teardown is closed at once, exactly once", async () => {
  const closed: string[] = [];
  let signalClosed = (_closed: string): void => {};
  const closedSignal = new Promise<string>((resolve) => {
    signalClosed = resolve;
  });
  const handle: LeaseDb = {
    path: ":memory:",
    connection: {
      exec: () => {},
      prepare: () => ({ get: () => undefined, all: () => [], run: () => ({ changes: 0 }) }),
      get isTransaction() {
        return false;
      },
      close: () => {},
    },
    close: () => {
      closed.push("closed");
      signalClosed("closed");
    },
  };
  const release = holdHubStore(() => Promise.resolve(handle));
  release();
  expect(await closedSignal).toBe("closed");
  expect(closed.length).toBe(1);
});

test("closing twice changes nothing, and a statement taken before the close is refused", () => {
  withStore((store) => {
    const prepared = store.prepare("SELECT 1 AS one");
    expect(prepared.get()).toEqual({ one: 1 });
    store.close();
    store.close();
    expect(() => prepared.all()).toThrow("closed");
  });
});
