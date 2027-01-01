import { DatabaseSync } from "node:sqlite";
import type { StoreConnection } from "./store-contract.ts";

export type {
  StoreConnection,
  StoreOpener,
  StoreParameter,
  StoreStatement,
} from "./store-contract.ts";

// shortcut: the engine here is Node's, because `mstar-store` is reachable only through a static
// `import` that this module's Node-hosted typecheck and tests cannot resolve; selecting the host
// engine needs the contract in a Node-free module (plan 52, task-1 report §Split).
// upgrade: select the host engine once the contract lives in a Node-free module.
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
