import { openLeaseDb, type LeaseDb } from "../../../packages/node/src/workspace/lease.js";
import { openStore } from "../../../packages/node/src/workspace/store-runtime.js";
import { createBus } from "../../../packages/hub/src/bus.js";
import { startServer, type ServerHandle } from "../../../packages/hub/src/server.js";
import { createStore } from "../../../packages/hub/src/store.js";

/** The plan's `http(base, method, path, body?)`: one implementation, named per driver. */
export { request as http } from "./http.js";

/** The in-process Hub's bearer: this driver never touches a state dir, so its token is fixed. */
const E2E_TOKEN = "e2e-token";

export interface InProcessHub {
  readonly base: string;
  readonly server: ServerHandle;
  readonly db: LeaseDb;
  readonly token: string;
  /** The `afterEach` cleanup: forced close, then the lease handle. */
  close(): Promise<void>;
}

/**
 * The in-process driver: real server, real lease DB, in this process — the lease rows carry
 * `pid === process.pid` and the landing's worktree is inspectable on disk.
 */
export async function startHub(
  stateDir: string,
  deps: { readonly slotCap?: number; readonly ttlMs?: number } = {},
): Promise<InProcessHub> {
  const db = await openLeaseDb(stateDir, openStore);
  try {
    const server = await startServer({
      port: 0,
      deps: {
        store: createStore(),
        bus: createBus(),
        // Fixed in-process bearer, so nothing has to read a state dir here; the spawned-Hub e2e
        // files read the real token from the state directory instead.
        token: E2E_TOKEN,
        db,
        slotCap: deps.slotCap ?? 4,
        ttlMs: deps.ttlMs ?? 60_000,
      },
    });
    return {
      base: `http://127.0.0.1:${server.port}`,
      server,
      db,
      token: E2E_TOKEN,
      close: async () => {
        await server.close(true);
        db.close();
      },
    };
  } catch (cause) {
    db.close();
    throw cause;
  }
}
