---
module: workspace-store
date: 2026-12-12
problem_type: architecture_pattern
category: architecture-patterns
severity: high
plan_id: 52-node-to-nsh-store
applies_when:
  - Shared TypeScript modules need persistence from more than one host runtime.
  - Removing a Node built-in from production code without rewriting the consumers' SQL.
  - A host binding exposes a narrower or fixed-arity API than the shared contract.
  - A second process opens a database file that another process owns.
tags:
  - sqlite
  - store-adapter
  - nsh
  - module-graph
  - single-writer
  - native-binding
related_components:
  - packages/node/src/workspace/store-contract.ts
  - packages/node/src/workspace/store-runtime.ts
  - apps/desktop/src/store-nsh.ts
  - packages/node/src/workspace/lease.ts
  - packages/node/src/workspace/intent-log.ts
  - packages/node/src/workspace/factory-registry.ts
  - apps/desktop/ext/mstar-store/src/lib.rs
---

# Select the store engine from the host module graph, not at runtime

## Context

Workspace modules own SQL, schema DDL, migrations and transactions, but they should not own an
engine. When the same modules run under Node and under the Native Shell (NSH), importing
`node:sqlite` in a shared file either breaks the non-Node bundle or forces a runtime check of the
host. Both outcomes move an architectural choice into every consumer.

The supported shape is one Node-free synchronous contract with a separate static adapter per host.
The adapter is chosen by which module the host's graph loads: Node code imports the `node:sqlite`
adapter, the NSH app imports the `mstar-store` adapter, and shared consumers receive only the
contract type or an opener function.

## Guidance

- **Keep the contract Node-free and synchronous.** Types only — `StoreParameter`, `StoreStatement`,
  `StoreConnection`, `StoreOpener` — in a module with no engine import. Consumers keep their
  existing call shape: `exec`, `prepare`, `get`/`all`/`run`, `isTransaction`, `close`. Do not turn the
  surface async to accommodate one host; the surrounding SQL and transaction logic is synchronous.
- **Inject the opener, do not import the engine.** Store-opening functions take an explicit
  `StoreOpener` (`openLeaseDb(stateDir, open)`, `openFactoryNotepadDb(factoryDir, open)`,
  `isRegisteredFactory(stateDir, factoryId, open)`). The shared module chooses the path, pragmas,
  schema and migration order; the host chooses the engine.
- **Let the module graph select the host.** The Node adapter statically imports `node:sqlite`; the
  NSH adapter statically imports `mstar-store`. A module loads only in a graph that can resolve its
  import, so no `process` probe, host global, `DatabaseSync` check or asynchronous dynamic
  `import()` is needed. Probing produces a branch that tests rarely exercise and hides an import
  that the bundler can see statically.
- **Adapt, do not widen.** When the native binding is narrower — a fixed argument list, a different
  error type, `changes` as `bigint` — normalize it inside the adapter: one cast at the boundary,
  `Number(changes)` where the contract says `number`, one statement object per `prepare` call.
  Keeping the contract at the narrowest common surface prevents a host capability from leaking into
  every consumer.
- **Fail loudly at a fixed-arity native boundary.** If the native member accepts exactly eleven
  positional parameters, a wider call must throw before entering it. The binding otherwise drops
  the extra arguments, which turns a programming error into a silently narrowed query. Guard `get`,
  `all` and `run` through one shared check. A `RangeError` naming the requested count and the limit
  is preferable to truncation; calls within the limit pass through unchanged.
- **Keep one writer.** The process that owns a database file owns its writes; another process opens
  a read-only handle. Pass `{ readOnly: true, timeoutMs: 5_000 }` so a read that meets the owner's
  write waits on the lock instead of failing at once, and so the second process can neither create
  the file nor become a second writer.
- **Check state; do not infer it from a failed open.** Before opening, resolve the host data
  directory and test the file's existence separately. Answer "no store yet" only for a missing data
  directory or a missing file; once the file exists, an open failure must reject with its original
  cause. Catching every open error and returning "absent" hides corruption, permission failures and
  I/O errors behind a first-launch path.
- **Own the handle's lifetime at the host entry.** An asynchronous open can resolve after the
  caller's teardown. Hold the handle in a small owner that closes a late-arriving handle
  immediately, is idempotent, closes exactly once, and reports a rejected open instead of leaving
  an unhandled rejection or a false "no store".
- **Treat filesystem paths literally.** An ordinary open must not enable SQLite URI parsing:
  characters such as `?`, `#` and `%` are legal in a path and must not select a URI mode or create a
  different file. SQL-level `ATTACH DATABASE 'file:...'` keeps URI handling because SQLite applies it
  to that filename independently of the connection's open flags; removing the open-time URI flag
  therefore does not break explicit `ATTACH` use.
- **Respect what a test host cannot prove.** If the NSH test engine grants no `process.dataDir` or
  filesystem root, `openHubStore()` correctly returns `null` there. Use `:memory:` to prove the
  contract, idempotent close, option forwarding and native refusals, and record the file-backed open
  as verified by the application lifecycle or as an explicit gap. Do not add an FS root, a new
  native module or a writable test directory to manufacture a passing file-backed test.

```ts
// Node-free contract: no engine import, synchronous call shape.
export type StoreParameter = null | number | string;

export interface StoreStatement {
  get(...params: StoreParameter[]): Record<string, unknown> | undefined;
  all(...params: StoreParameter[]): Record<string, unknown>[];
  run(...params: StoreParameter[]): { changes: number };
}

export interface StoreConnection {
  exec(sql: string): void;
  prepare(sql: string): StoreStatement;
  readonly isTransaction: boolean;
  close(): void;
}

export type StoreOpener = (
  path: string,
  options?: { readonly readOnly?: boolean; readonly timeoutMs?: number },
) => StoreConnection;
```

Each host binds exactly one implementation:

```ts
// packages/node/src/workspace/store-runtime.ts — Node host adapter.
import { DatabaseSync } from "node:sqlite";

export function openStore(path: string, options?: OpenOptions): StoreConnection {
  const connection = new DatabaseSync(path, {
    readOnly: options?.readOnly ?? false,
    timeout: options?.timeoutMs ?? 0,
  });
  // ...delegate exec/prepare/get/all/run/isTransaction, and close once.
}
```

```ts
// apps/desktop/src/store-nsh.ts — NSH host adapter (static native import).
import { Bindings, type Statement } from "mstar-store";

const MAX_PARAMETERS = 11;

function withinArity(params: StoreParameter[]): StoreParameter[] {
  if (params.length > MAX_PARAMETERS) {
    throw new RangeError(
      `SQL parameter count ${params.length} is above the binding's ${MAX_PARAMETERS}; nothing was executed`,
    );
  }
  return params;
}

export const openStore: StoreOpener = (path, options) => {
  const store = Bindings.open(path, options);
  return {
    exec: (sql) => store.exec(sql),
    prepare: (sql) => statement(store.prepare(sql)),
    get isTransaction() {
      return store.isTransaction;
    },
    close: () => store.close(),
  };
};
```

Shared code never sees either adapter:

```ts
export async function openLeaseDb(stateDir: string, open: StoreOpener): Promise<LeaseDb> {
  await mkdir(stateDir, { recursive: true });
  const path = join(stateDir, "hub-state.sqlite");
  const connection = open(path);
  connection.exec("PRAGMA journal_mode = WAL");
  // schema, migrations, close-on-failure...
  return { path, connection, close: () => connection.close() };
}
```

## Why This Matters

The store engine is a host capability, while schema, SQL and transaction boundaries belong to the
application. Mixing them makes every consumer aware of the runtime, and either a shared import of a
Node built-in or a runtime probe couples modules that should compile independently.

Runtime probing looks convenient and fails quietly: it hides an import from the bundler, adds a
branch that only one host runs, and cannot select a native module that is simply absent. The module
graph is already the selection mechanism the hosts and bundler understand.

The two worst failure modes are also structural. A fixed-arity native call that truncates arguments
executes a different statement than the caller wrote, with no error. A read-write "convenience"
handle in a second process makes two writers look like one store and can create the file the owner
expected to own. Both are prevented at the adapter boundary, not at each caller.

Finally, the contract documents what is actually portable. Consumers that use only `exec`,
`prepare`, `get`, `all`, `run`, `isTransaction` and `close` can change engine; a consumer that reaches
through for a binding-specific object cannot, and should be treated as a separate scoped adapter
task.

## When to Apply

- Removing a host-specific built-in from shared modules while keeping the SQL and migrations.
- Adding a second runtime (desktop, native shell, CLI) that reaches the same application data.
- Wrapping a native or embedded binding whose signature, parameter limit or error type differs from
  the shared interface.
- Opening a database file owned by another process.
- Reviewing a change that introduces `process` feature detection, a host global, or a dynamic
  `import()` to choose an engine.
- Writing tests for an adapter on a host that cannot mount a real filesystem root.

## Examples

### Before

```ts
// Shared consumer imports the engine and the host is guessed at runtime.
import { DatabaseSync } from "node:sqlite";

function openConnection(path: string) {
  if (typeof process !== "undefined" && "dataDir" in process) {
    // @ts-expect-error host-specific global
    return globalThis.__nshStore.open(path);
  }
  return new DatabaseSync(path);
}

// The native binding silently keeps the first eleven arguments.
statement.run(...twelveParameters); // executes with eleven values

// A second process opens the same file read-write and may create it.
const handle = open(hubStatePath);
```

### After

```ts
// Shared consumer receives the host's opener; no engine import in this module.
export function openRegistry(stateDir: string, open: StoreOpener) {
  return open(join(stateDir, "hub-state.sqlite"), { readOnly: true, timeoutMs: 5_000 });
}

// The NSH adapter refuses a wider call before the fixed-arity member runs.
if (params.length > MAX_PARAMETERS) {
  throw new RangeError(`SQL parameter count ${params.length} is above ${MAX_PARAMETERS}`);
}

// The desktop checks existence, then opens read-only and never creates the file.
if (!(await exists(path))) return null;
return openStore(path, { readOnly: true, timeoutMs: 5_000 });
```

A literal-path regression test opens a database named with `?`, `#` and `%`, reopens it read-only and
reads the row back, proving the URI-parsed prefix was not created. An arity test calls `get`, `all`
and `run` with twelve parameters against an eleven-column table and asserts the refusal, the error
message and an unchanged table.
