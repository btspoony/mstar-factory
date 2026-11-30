import { join } from "node:path";
import { openLeaseDb, type LeaseDb } from "@mstar-factory/node/src/workspace/lease.js";
import { createBus } from "./bus.js";
import { isEntryPoint } from "./cli.js";
import { startServer, type ServerHandle } from "./server.js";
import { createStore } from "./store.js";

const PORT = 4270;

/** One shutdown per server at a time; the guard is per handle, so a retry is always meaningful. */
const inFlight = new WeakSet<object>();

/**
 * Stops the Hub. `server.close()` refuses while a pending landing is retained, and the Hub keeps
 * serving so that landing stays retryable; `false` says nothing was closed and another attempt
 * (including a later signal) is meaningful.
 *
 * `force` ends the Hub regardless: the lease handle is closed here either way, so the plan's
 * "no `db.close()` on a forced exit" applies to the process, not to this function.
 */
export async function stop(
  server: Pick<ServerHandle, "close">,
  db: Pick<LeaseDb, "close">,
  force = false,
): Promise<boolean> {
  if (inFlight.has(server)) return false;
  inFlight.add(server);
  try {
    await server.close(force);
  } catch (cause) {
    console.error(
      `hub: shutdown refused, still serving: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  } finally {
    inFlight.delete(server);
  }
  // Stopping deletes no on-disk cell: the listener and the lease handle close, nothing else.
  db.close();
  return true;
}

/** Attempts one shutdown and exits 0 when it closed; `false` leaves the Hub serving. */
export type Attempt = () => Promise<boolean>;

/**
 * `process.on` (not `once`) and a retryable `stop`: a refusal keeps the Hub serving for its
 * pending landing, so a later signal must still be able to close it. Signals are queued, so a
 * second Ctrl-C during a refused attempt retries once that attempt settles instead of vanishing;
 * a third while the Hub still refuses force-closes it, which is the operator's only way out when
 * a landing will never be recovered.
 */
export function installShutdown(
  server: Pick<ServerHandle, "close">,
  db: Pick<LeaseDb, "close">,
  exit: (code: number) => void = (code) => process.exit(code),
): Attempt {
  const attempt: Attempt = async () => {
    const closed = await stop(server, db);
    if (closed) exit(0);
    return closed;
  };
  let queue: Promise<unknown> = Promise.resolve();
  let refused = 0;
  const onSignal = (): void => {
    queue = queue.then(async () => {
      // Repeated refusals end the Hub forcibly: the retained handle cannot be recovered here.
      // The DB still closes through `stop`, so the exit leaves no handle to the OS.
      if (refused >= 2) {
        // Only a stop that reports success may exit 0; a refused force is a failed shutdown.
        const forcedClosed = await stop(server, db, true);
        if (forcedClosed) {
          exit(0);
        } else {
          console.error("hub: forced shutdown did not complete");
          exit(1);
        }
        return;
      }
      const closed = await stop(server, db);
      if (closed) exit(0);
      else refused += 1;
    });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return attempt;
}

async function main(): Promise<void> {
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
  installShutdown(server, db);
}

if (isEntryPoint(import.meta.url)) await main();
