import { join } from "node:path";
import { openLeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { createBus } from "./bus.js";
import { startServer, type ServerHandle } from "./server.js";
import { createStore } from "./store.js";

const PORT = 4270;

/** `MSTAR_HUB_STATE_DIR` moves the lease DB; the default is gitignored with `.mstar/`. */
const stateDir = process.env.MSTAR_HUB_STATE_DIR ?? join(process.cwd(), ".mstar", "hub");
const db = openLeaseDb(stateDir);

let server: ServerHandle;
try {
  server = await startServer({
    port: PORT,
    deps: { store: createStore(), bus: createBus(), db, slotCap: 4, ttlMs: 60_000 },
  });
} catch (cause) {
  // A-25: an occupied port is a named startup error, never a silent move to another port.
  db.close();
  console.error(`hub: ${cause instanceof Error ? cause.message : String(cause)}`);
  process.exit(1);
}

console.log(`hub: listening on http://127.0.0.1:${server.port} (state ${db.path})`);

/** Stopping deletes no on-disk cell: it closes the listener and the lease handle, never a cell. */
const stop = async (): Promise<void> => {
  try {
    await server.close();
  } catch (cause) {
    // Something still holds a landing handle; the Hub stays serving so it stays retryable.
    console.error(`hub: ${cause instanceof Error ? cause.message : String(cause)}`);
    process.exitCode = 1;
    return;
  }
  db.close();
  process.exit(0);
};

process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
