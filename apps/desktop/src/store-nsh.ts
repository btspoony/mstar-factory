import { exists } from "fs/promises";
import { Bindings, type Statement } from "mstar-store";
import type {
  StoreConnection,
  StoreOpener,
  StoreStatement,
} from "../../../packages/node/src/workspace/store-contract.ts";
import { appDataPaths } from "./app-data";

/** The Hub's store: the Node Hub owns this file's schema and is its only writer. */
const HUB_STORE = "hub-state.sqlite";

/**
 * The NSH engine for the shared store contract. `mstar-store` is bound with a static import
 * because the host's module graph — not a runtime probe — chooses the engine: this module only
 * loads where the app's own nshm is linked.
 */
export const openStore: StoreOpener = (path, options) => {
  const store = Bindings.open(path, options);
  return {
    exec: (sql) => store.exec(sql),
    prepare: (sql) => statement(store.prepare(sql)),
    get isTransaction() {
      return store.isTransaction;
    },
    // Closing an already closed store changes nothing, as the contract requires.
    close: () => store.close(),
  };
};

/** The binding takes a fixed argument list; the contract's rest parameter arrives through one cast. */
function statement(native: Statement): StoreStatement {
  const prepared = native as unknown as StoreStatement;
  return {
    get: (...params) => prepared.get(...params),
    all: (...params) => prepared.all(...params),
    run: (...params) => prepared.run(...params),
  };
}

/**
 * The app's handle on the Hub's store, or `null` when the app data directory or the store file
 * does not exist yet.
 */
export type HubStore = StoreConnection | null;

/**
 * The app's one handle on the existing `<app-data>/hub-state/hub-state.sqlite`, for the
 * application lifecycle. Only two states answer `null` — a host with no data directory (headless)
 * and a first launch before the Hub created its store — and each is checked, not inferred from a
 * failed open: once the file exists, an open failure is the caller's, never a missing store.
 */
export async function openHubStore(): Promise<HubStore> {
  const paths = appDataPaths(process.dataDir);
  if (paths === null) return null;
  const path = `${paths.hubState}/${HUB_STORE}`;
  if (!(await exists(path))) return null;
  return openStore(path);
}

/** The console line is the app's only error surface today; the original error stays with it. */
function reportHubStoreFailure(cause: unknown): void {
  console.error("HUB_STORE_OPEN_FAILED: the app's store could not be opened", cause);
}

/**
 * Takes the app's store handle for as long as its caller lives and answers the teardown. A handle
 * that arrives after the teardown is closed at once, so it closes exactly once, and a failed open
 * is reported with its original error instead of becoming an unhandled rejection.
 */
export function holdHubStore(
  open: () => Promise<HubStore> = openHubStore,
  report: (cause: unknown) => void = reportHubStoreFailure,
): () => void {
  let mounted = true;
  let store: HubStore = null;
  void open().then(
    (handle) => {
      if (mounted) store = handle;
      else handle?.close();
    },
    (cause: unknown) => report(cause),
  );
  return () => {
    mounted = false;
    store?.close();
    store = null;
  };
}
