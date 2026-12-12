import { DatabaseSync } from "node:sqlite";

/**
 * The store's whole SQL surface: schema DDL, migrations and transactions stay in the
 * TypeScript modules that own them, so the engine behind `openStore` can change without
 * any consumer's SQL changing.
 */
export type StoreParameter = null | number | string;

export interface StoreStatement {
  /** The first row, or `undefined` when the statement matches none: consumers test that. */
  get(...params: StoreParameter[]): Record<string, unknown> | undefined;
  all(...params: StoreParameter[]): Record<string, unknown>[];
  run(...params: StoreParameter[]): { changes: number };
}

export interface StoreConnection {
  exec(sql: string): void;
  prepare(sql: string): StoreStatement;
  /** True while a `BEGIN` is open on this connection. */
  readonly isTransaction: boolean;
  /** Closing an already closed connection changes nothing. */
  close(): void;
}

// shortcut: the engine here is Node's, because `mstar-store` is reachable only through a static
// `import` that this module's Node-hosted typecheck and tests cannot resolve; selecting the host
// engine needs the contract in a Node-free module (plan 52, task-1 report §Split).
export function openStore(
  path: string,
  options?: { readonly readOnly?: boolean; readonly timeoutMs?: number },
): StoreConnection {
  // Written explicitly: `DatabaseSync` defaults are the current consumers' behavior — no busy
  // wait unless asked for, and a read-write open that creates the file.
  const connection = new DatabaseSync(path, {
    readOnly: options?.readOnly ?? false,
    timeout: options?.timeoutMs ?? 0,
  });
  let closed = false;
  return {
    exec: (sql) => connection.exec(sql),
    prepare: (sql) => {
      // Prepared per call, so a statement never outlives the call that made it.
      const statement = connection.prepare(sql);
      return {
        get: (...params) => statement.get(...params),
        all: (...params) => statement.all(...params),
        // `node:sqlite` types `changes` as `number | bigint`; this store never reads bigints.
        run: (...params) => ({ changes: Number(statement.run(...params).changes) }),
      };
    },
    get isTransaction() {
      return connection.isTransaction;
    },
    close() {
      if (closed) return;
      closed = true;
      connection.close();
    },
  };
}
