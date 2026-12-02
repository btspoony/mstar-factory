import { openLeaseDb, type LeaseDb } from "@mstar-factory/node";
import { createBus } from "./bus.ts";
import { startServer, type ServerHandle } from "./server.ts";
import { createStore } from "./store.ts";
import { generateToken, publishToken } from "./token.ts";

const DEFAULT_PORT = 4270;
const MAX_PORT = 65_535;

/**
 * `MSTAR_HUB_PORT`: an integer `0..65535`, default 4270. `0` asks the OS for a free port, which is
 * what lets e2e files run in parallel; anything else is a named startup error, never a silent move.
 */
export function portFromEnv(value: string | undefined): number {
  if (value === undefined) return DEFAULT_PORT;
  const port = Number(value);
  if (!/^\d+$/.test(value) || port > MAX_PORT) {
    throw new Error(
      `HUB_PORT_INVALID: MSTAR_HUB_PORT must be an integer 0..${MAX_PORT}, got ${JSON.stringify(value)}`,
    );
  }
  return port;
}

/** One line for a failed startup step: no stack, and no value the step was carrying. */
export function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** One shutdown per server: a later caller joins it, and `force` upgrades it in place. */
const shutdowns = new WeakMap<object, Promise<boolean>>();

async function runShutdown(
  server: Pick<ServerHandle, "close">,
  db: Pick<LeaseDb, "close">,
  force: boolean,
): Promise<boolean> {
  try {
    await server.close(force);
  } catch (cause) {
    console.error(
      `hub: shutdown refused, still serving: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return false;
  }
  // Stopping deletes no on-disk cell: the listener and the lease handle close, nothing else.
  db.close();
  return true;
}

/**
 * Stops the Hub. `server.close()` refuses while a pending landing is retained, and the Hub keeps
 * serving so that landing stays retryable; `false` says nothing was closed and another attempt
 * (including a later signal) is meaningful.
 *
 * A graceful call joins whatever attempt is running. `force` instead upgrades that attempt (the
 * server's shared close observes the flag), so a stuck shutdown can always be escalated — and the
 * same promise reports one outcome to every caller, with the lease handle closed once.
 */
export function stop(
  server: Pick<ServerHandle, "close">,
  db: Pick<LeaseDb, "close">,
  force = false,
): Promise<boolean> {
  const running = shutdowns.get(server);
  if (running !== undefined) {
    if (!force) return running;
    // Upgrade in place; its rejection is already reported to the callers that own the promise.
    void server.close(true).catch(() => undefined);
    return running;
  }
  const attempt = runShutdown(server, db, force);
  shutdowns.set(server, attempt);
  void attempt.then(
    () => shutdowns.delete(server),
    () => shutdowns.delete(server),
  );
  return attempt;
}

/** Attempts one shutdown and exits 0 when it closed; `false` leaves the Hub serving. */
export type Attempt = () => Promise<boolean>;

/**
 * `process.on` (not `once`): the first signal starts a graceful stop, and every later signal forces
 * the same attempt immediately — a repeated Ctrl-C must escalate, never queue behind a stuck close.
 * Exit 0 only when the stop reported success; a failed forced stop exits non-zero.
 */
export function installShutdown(
  server: Pick<ServerHandle, "close">,
  db: Pick<LeaseDb, "close">,
  exit: (code: number) => void = (code) => process.exit(code),
): Attempt {
  // The attempt and the escalating signal can both settle; the process exits once.
  let settled = false;
  const finish = (closed: boolean): void => {
    if (settled) return;
    settled = true;
    if (closed) {
      exit(0);
      return;
    }
    console.error("hub: shutdown did not complete");
    exit(1);
  };

  const attempt: Attempt = async () => {
    const closed = await stop(server, db);
    if (closed) finish(true);
    return closed;
  };

  let signals = 0;
  const onSignal = (): void => {
    signals += 1;
    // A repeat signal escalates at once: it must not wait behind the attempt it is upgrading.
    if (signals > 1) {
      void stop(server, db, true).then(finish);
      return;
    }
    void attempt();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  return attempt;
}

export interface RunningHub {
  readonly server: ServerHandle;
  readonly db: LeaseDb;
  readonly token: string;
  readonly port: number;
}

/** Failure-path seams: the real call unless a test replaces it. */
export interface ListenerSeams {
  readonly openDb?: typeof openLeaseDb;
  readonly generateToken?: typeof generateToken;
  readonly startServer?: typeof startServer;
  readonly publishToken?: typeof publishToken;
}

/**
 * Steps 6–7 of the startup sequence plus step 8's listener half: opens the lease DB, binds the
 * listener, publishes the token once it is bound, then prints the ready line. A failed step closes
 * whatever this call opened; the caller prints the rejection and exits.
 */
export async function startListener(
  state: { readonly dir: string },
  port: number,
  seams?: ListenerSeams,
): Promise<RunningHub> {
  const db = (seams?.openDb ?? openLeaseDb)(state.dir);

  // A fresh bearer every start; revocation is a restart (A-21 § Risks). It stays in memory until
  // the listener has bound, so a start that fails leaves a running Hub's hub.token untouched.
  let token: string;
  try {
    token = (seams?.generateToken ?? generateToken)();
  } catch (cause) {
    // Nothing else was opened yet: the start leaves no listener, no token and no handle behind.
    db.close();
    throw cause;
  }

  let server: ServerHandle;
  try {
    server = await (seams?.startServer ?? startServer)({
      port,
      deps: { store: createStore(), bus: createBus(), db, token, slotCap: 4, ttlMs: 60_000 },
    });
  } catch (cause) {
    // A-25: an occupied port is a named startup error, never a silent move to another port.
    db.close();
    throw cause;
  }

  try {
    (seams?.publishToken ?? publishToken)(state.dir, token);
  } catch (cause) {
    // A listening Hub whose token nobody can read is unreachable but alive; it stops instead.
    await server.close(true);
    db.close();
    throw new Error(`HUB_TOKEN_UNWRITABLE: ${reason(cause)}`);
  }

  // The state directory is what an operator needs to find; the token is read from the file.
  console.log(`hub: listening on http://127.0.0.1:${server.port} (state ${state.dir})`);
  return { server, db, token, port: server.port };
}
