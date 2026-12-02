import { openLeaseDb, type LeaseDb } from "@mstar-factory/node";
import { createBus } from "./bus.js";
import { isEntryPoint } from "./cli.js";
import { startServer, type ServerHandle } from "./server.js";
import { ensureStateDir, resolveStateDir } from "./state-dir.js";
import { createStore } from "./store.js";
import { generateToken, publishToken } from "./token.js";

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
function reason(cause: unknown): string {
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

async function main(): Promise<void> {
  // A-28: one shared absolute directory, no default — every process must resolve the same one.
  const state = resolveStateDir(process.env.MSTAR_HUB_STATE_DIR);
  if (!state.ok) {
    console.error(`hub: ${state.code}: ${state.message}`);
    process.exit(1);
  }

  // Before the lease DB creates anything inside it: the directory is private first.
  try {
    ensureStateDir(state.dir);
  } catch (cause) {
    console.error(`hub: HUB_STATE_DIR_UNWRITABLE: ${reason(cause)}`);
    process.exit(1);
  }

  const db = openLeaseDb(state.dir);

  // A fresh bearer every start; revocation is a restart (A-21 § Risks). It stays in memory until
  // the listener has bound, so a start that fails leaves a running Hub's hub.token untouched.
  const token = generateToken();

  let server: ServerHandle;
  try {
    server = await startServer({
      port: portFromEnv(process.env.MSTAR_HUB_PORT),
      deps: { store: createStore(), bus: createBus(), db, token, slotCap: 4, ttlMs: 60_000 },
    });
  } catch (cause) {
    // A-25: an occupied port is a named startup error, never a silent move to another port.
    db.close();
    console.error(`hub: ${reason(cause)}`);
    process.exit(1);
  }

  try {
    publishToken(state.dir, token);
  } catch (cause) {
    // A listening Hub whose token nobody can read is unreachable but alive; it stops instead.
    await server.close(true);
    db.close();
    console.error(`hub: HUB_TOKEN_UNWRITABLE: ${reason(cause)}`);
    process.exit(1);
  }

  // The state directory is what an operator needs to find; the token is read from the file.
  console.log(`hub: listening on http://127.0.0.1:${server.port} (state ${state.dir})`);
  installShutdown(server, db);
}

if (isEntryPoint(import.meta.url)) await main();
