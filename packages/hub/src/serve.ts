import {
  acknowledgeAlarm,
  err,
  findAlarm,
  listAlarms,
  ok,
  openFactoryNotepad,
  OPERATOR_ID_PATTERN,
  openLeaseDb,
  readFactories,
  reconcilePendingEscalations,
  resolveFactoryRuntimeContext,
  type FactoryId,
  type FactoryNotepadDb,
  type FactoryNotepadOwner,
  type FactoryRuntimeContext,
  type LeaseDb,
  type Result,
  type SettlementMode,
} from "@mstar-factory/node";
import { openStore } from "@mstar-factory/node/src/workspace/store-runtime.ts";
import { createBus, type Bus } from "./bus.ts";
import { acquireControlLease, publishControlFiles, removeOwnedMetadata, type ControlLease } from "./control-lease.ts";
import type { ExternalBrainPort } from "./external-brain-port.ts";
import { createForemanEpisodeService, type ForemanEpisodeService } from "./foreman-episode.ts";
import { redact } from "./foreman-redact.ts";
import { startServer, type AlarmAccess, type ServerHandle } from "./server.ts";
import { assertStateDirPath, ensureStateDir, resolveStateDir } from "./state-dir.ts";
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

/** The resident alarm's one line: its reason carries error text, so it crosses the redaction boundary. */
export function residentAlarm(detail: string): void {
  console.error(redact(`hub: foreman resident alarm: ${detail}`));
}

/** A forced close during startup: its failure is secondary to the startup error. */
async function closeQuietly(server: Pick<ServerHandle, "close">): Promise<void> {
  try {
    await server.close(true);
  } catch (cause) {
    // The startup cause is the one the caller reports; this one is still observable.
    console.error(`hub: startup close failed: ${reason(cause)}`);
  }
}

/** One shutdown per server: a later caller joins it, and `force` upgrades it in place. */
const shutdowns = new WeakMap<object, Promise<boolean>>();

/**
 * The episode service and notepad owners each started server owns: they stop before the lease
 * handle they write through closes, including on the forced and escalated paths.
 */
const resourceOwners = new WeakMap<object, () => Promise<void>>();

/** The control files each started server published: `stop()` removes them with the listener. */
const controlOwners = new WeakMap<object, () => Promise<void>>();

/** A failed stop is residual, never the error the caller reports or a reason to skip the lease close. */
async function stopResources(server: object): Promise<void> {
  const stopOwned = resourceOwners.get(server);
  if (stopOwned === undefined) return;
  try {
    await stopOwned();
  } catch (cause) {
    console.error(`hub: episode stop failed: ${reason(cause)}`);
  }
}

/** Removes the control files this server published: a failed removal is residual, not a failed stop. */
async function removeControl(server: object): Promise<void> {
  const remove = controlOwners.get(server);
  if (remove === undefined) return;
  try {
    await remove();
  } catch (cause) {
    console.error(`hub: control file cleanup failed: ${reason(cause)}`);
  }
}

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
  // The listener is closed, so no landing can queue another wake: the episode service refuses what
  // it still holds and waits for its child before the lease handle closes.
  await stopResources(server);
  db.close();
  // The control files name a serving Hub; the listener is closed, so they go with it.
  await removeControl(server);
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
  /** Absent when no brain port was handed over: a landing wakes no episode. */
  readonly episodes?: ForemanEpisodeService;
}

/** One named startup cancellation: the reason never carries a path or a value from the step. */
const STARTUP_CANCELLED = "HUB_STARTUP_CANCELLED: startup signalled";

/** A live read of the caller's signal: a local `signal.aborted` check would freeze TS narrowing. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Failure-path seams: the real call unless a test replaces it. */
export interface ListenerSeams {
  /** Startup cancellation: a fired signal closes whatever the listener opened and refuses the start. */
  readonly signal?: AbortSignal;
  /** The lease database opener; the seam replaces the Node engine for a test. */
  readonly openDb?: (stateDir: string) => Promise<LeaseDb>;
  readonly generateToken?: typeof generateToken;
  readonly startServer?: typeof startServer;
  readonly publishToken?: typeof publishToken;
  /**
   * The external brain port the Foreman episodes run over; absent keeps `/foreman/*` unavailable.
   */
  readonly port?: ExternalBrainPort;
  /** Test seam for the service `port` builds; production discovers a target over the port. */
  readonly createEpisodes?: (
    port: ExternalBrainPort,
    db: LeaseDb,
    stateDir: string,
  ) => ForemanEpisodeService | undefined;
  /**
   * Raw `MSTAR_OPERATOR_ID`. Every consumer validates it through `validatedOperatorId`, the same
   * helper `serveMain` warns through, so the value the routes audit with is the one that was checked;
   * a missing or invalid value leaves acknowledgement unavailable.
   */
  readonly operatorId?: string;
}

/**
 * The fixed production teardown order: admissions and children stop before the factory notepad
 * owners close. A failed child stop still releases the owners.
 */
export async function stopFactoryEpisodes(
  service: Pick<ForemanEpisodeService, "stop"> | undefined,
  notepads: readonly Pick<FactoryNotepadOwner, "close">[],
): Promise<void> {
  try {
    await service?.stop();
  } finally {
    for (const owner of notepads) owner.close();
  }
}

/**
 * The one validation of a raw `MSTAR_OPERATOR_ID`. The value it returns is exactly the value the
 * acknowledgement route audits with: absent is the intentional no-operator Hub, and a present value
 * that fails the trusted shape also yields `undefined` — `serveMain` names that case in a warning.
 */
export function validatedOperatorId(raw: string | undefined): string | undefined {
  return raw !== undefined && OPERATOR_ID_PATTERN.test(raw) ? raw : undefined;
}

/**
 * One core call over a resolved notepad. Resolution and the query both sit inside the guard: the
 * owner can close between them (Hub shutdown does exactly that), and a carrier is free to throw.
 * A controlled `Result` error passes through untouched; a throw becomes this surface's refusal with
 * the core's own cause — a closed handle and an unreadable log must not share one fixed message.
 */
function withNotepad<T>(
  databaseFor: (factoryId: FactoryId) => Result<FactoryNotepadDb>,
  factoryId: FactoryId,
  run: (db: FactoryNotepadDb) => Result<T>,
): Result<T> {
  try {
    const db = databaseFor(factoryId);
    if (!db.ok) return db;
    return run(db.value);
  } catch (cause) {
    return err("FACTORY_NOTEPAD_UNAVAILABLE", `The factory notepad is unavailable: ${reason(cause)}`);
  }
}

/**
 * The operator alarm surface over one factory's own notepad. A failed resolution or a closed owner
 * is a controlled refusal, so a route can never fall back to another factory's file.
 */
export function factoryAlarms(
  databaseFor: (factoryId: FactoryId) => Result<FactoryNotepadDb>,
): AlarmAccess {
  return {
    list: (factoryId, options) =>
      withNotepad(databaseFor, factoryId, (db) => ok(listAlarms(db, factoryId, options))),
    acknowledge: (factoryId, input) =>
      withNotepad(databaseFor, factoryId, (db) =>
        acknowledgeAlarm(db, { factoryId, alarmId: input.alarmId, operatorId: input.operatorId }),
      ),
    // An unreadable correlation is unknown, never absent: the route refuses instead of a 500.
    findCarrier: (factoryId, attemptId) =>
      withNotepad(databaseFor, factoryId, (db) =>
        ok(findAlarm(db, factoryId, "CARRIER_UNAVAILABLE", attemptId)),
      ),
  };
}

/**
 * Production service: one external brain target discovered over the port. An empty or refused
 * discovery leaves the Foreman surface unavailable instead of failing the Hub start.
 */
async function productionEpisodes(
  port: ExternalBrainPort,
  db: LeaseDb,
  contextFor: (factoryId: FactoryId, settlement?: SettlementMode) => Result<FactoryRuntimeContext>,
  bus: Bus,
): Promise<ForemanEpisodeService | undefined> {
  const discovered = await port.discover();
  const target = discovered.ok ? discovered.value[0] : undefined;
  if (target === undefined) return undefined;
  return createForemanEpisodeService({
    db,
    port,
    target,
    onAlarm: residentAlarm,
    contextFor,
    emit: (event) => bus.emit({ type: "foreman.episode", event }),
  });
}

type NotepadEntry = { readonly context: FactoryRuntimeContext; readonly owner: FactoryNotepadOwner };

/**
 * Trusted factory tenancy: the resolver is the only factory-root authority, and its notepad owner
 * is opened once per factory before any claim. A route and an episode share this registry, so they
 * can never disagree about which owner belongs to a factory or open a second handle.
 */
function notepadRegistry(stateDir: string): {
  readonly registry: Map<FactoryId, NotepadEntry>;
  readonly contextFor: (factoryId: FactoryId, settlement?: SettlementMode) => Result<FactoryRuntimeContext>;
  readonly alarms: AlarmAccess;
} {
  const registry = new Map<FactoryId, NotepadEntry>();
  // A request path reports a live claim at once instead of waiting out its lease; only the startup
  // gate passes `wait`. Only success is cached, so a later request retries after the claim lapses.
  const openFor = (
    factoryId: FactoryId,
    settlement: SettlementMode = "refuse",
  ): Result<NotepadEntry> => {
    const cached = registry.get(factoryId);
    if (cached !== undefined) return { ok: true, value: cached };
    const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
    if (!resolved.ok) return resolved;
    let owner: FactoryNotepadOwner;
    try {
      owner = openFactoryNotepad(resolved.value, openStore);
    } catch {
      return err("FACTORY_NOTEPAD_OPEN_FAILED", "The factory notepad could not be opened");
    }
    // A pending intent discovered after a restart is reported with its PENDING_TOOL_CALL alarm
    // before any admission, never replayed. Every discovered escalation must carry its durable
    // marker, and a failed discovery refuses instead of continuing with an empty queue or unmarked
    // results. Reconciliation returns only a bounded count after validating every marker against
    // its own pending intent, so any mismatch or unconfirmed batch is already a failed result here.
    const reconciled = reconcilePendingEscalations(owner, settlement);
    if (!reconciled.ok) {
      owner.close();
      // The core's own reason tells an unreadable log from a blocked marker from a closed owner;
      // this refusal is the only diagnostic an operator gets, so the cause crosses.
      return err(
        "FACTORY_NOTEPAD_OPEN_FAILED",
        `The factory notepad could not be reconciled: ${reconciled.error.message}`,
      );
    }
    const entry = { context: resolved.value, owner };
    registry.set(factoryId, entry);
    return { ok: true, value: entry };
  };
  const contextFor = (
    factoryId: FactoryId,
    settlement: SettlementMode = "refuse",
  ): Result<FactoryRuntimeContext> => {
    const entry = openFor(factoryId, settlement);
    return entry.ok ? { ok: true, value: entry.value.context } : entry;
  };
  // The same owner the episodes hold: a route can read or acknowledge, never open a second handle.
  const alarms = factoryAlarms((factoryId) => {
    const entry = openFor(factoryId);
    if (!entry.ok) return entry;
    try {
      return ok(entry.value.owner.db);
    } catch {
      return err("FACTORY_NOTEPAD_OPEN_FAILED", "The factory notepad is closed");
    }
  });
  return { registry, contextFor, alarms };
}

/**
 * The startup gate: every hydrated registered factory is opened and reconciled before the
 * listener exists, so a restart never advertises readiness over unmarked pending work. The
 * failure names the factory id and its controlled code, never a path or OS diagnostic.
 */
function prepareFactories(
  db: LeaseDb,
  contextFor: (factoryId: FactoryId, settlement?: SettlementMode) => Result<FactoryRuntimeContext>,
): Result<void> {
  for (const factory of readFactories(db)) {
    const context = contextFor(factory.id, "wait");
    if (!context.ok) {
      return err(context.error.code, `${factory.id}: ${context.error.message}`);
    }
  }
  return ok(undefined);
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
  const signal = seams?.signal;
  const cancel = (): Error => new Error(STARTUP_CANCELLED);
  // A cancelled start opens nothing; the caller reports the same named cancellation either way.
  if (aborted(signal)) throw cancel();
  // An unsafe state directory is refused before the lease, the bind or any file this start writes.
  await assertStateDirPath(state.dir);
  // The Node host hands its engine to the workspace store modules, which never import one.
  const db = await (seams?.openDb ?? ((dir: string) => openLeaseDb(dir, openStore)))(state.dir);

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
  if (aborted(signal)) {
    db.close();
    throw cancel();
  }

  const bus = createBus();
  // The operator audit identity is startup configuration, never a request value.
  const operatorId = validatedOperatorId(seams?.operatorId);
  const { registry, contextFor, alarms } = notepadRegistry(state.dir);
  const takeOwners = (): FactoryNotepadOwner[] => {
    const owners = [...registry.values()].map((entry) => entry.owner);
    registry.clear();
    return owners;
  };
  const stopOwned = (service: ForemanEpisodeService | undefined): Promise<void> =>
    stopFactoryEpisodes(service, takeOwners()).catch((cause: unknown) => {
      console.error(`hub: episode stop failed: ${reason(cause)}`);
    });
  // Built before the listener so the routes receive it; construction spawns nothing. A refusal
  // here leaves no listener, no token and no handle behind.
  let episodes: ForemanEpisodeService | undefined;
  try {
    if (seams?.port !== undefined) {
      const brainPort = seams.port;
      episodes =
        seams.createEpisodes !== undefined
          ? seams.createEpisodes(brainPort, db, state.dir)
          : await productionEpisodes(brainPort, db, contextFor, bus);
    }
    // Readiness requires the hydrated registry to be fully prepared: any owner-open or unconfirmed
    // reconciliation result aborts the start before the listener binds or a token is published.
    let prepared: Result<void>;
    try {
      prepared = prepareFactories(db, contextFor);
    } catch {
      // A hydration or preparation throw takes the same controlled refusal as a returned failure.
      prepared = err("FACTORY_NOTEPAD_OPEN_FAILED", "The registered factories could not be prepared");
    }
    if (!prepared.ok) {
      throw new Error(`HUB_FACTORY_PREPARE_FAILED: ${prepared.error.code}: ${prepared.error.message}`);
    }
  } catch (cause) {
    await stopOwned(episodes);
    db.close();
    throw cause;
  }

  let server: ServerHandle;
  try {
    server = await (seams?.startServer ?? startServer)({
      port,
      deps: {
        store: createStore(db),
        bus,
        db,
        token,
        slotCap: 4,
        ttlMs: 60_000,
        alarms,
        ...(episodes === undefined ? {} : { episodes }),
        ...(operatorId === undefined ? {} : { operatorId }),
      },
    });
  } catch (cause) {
    // A-25: an occupied port is a named startup error, never a silent move to another port.
    // The episode service writes Archive rows through the lease db: it stops before that closes.
    await stopOwned(episodes);
    db.close();
    throw cause;
  }
  // The abort can land while the bind is in flight: close the listener before publishing a token.
  if (aborted(signal)) {
    await closeQuietly(server);
    await stopOwned(episodes);
    db.close();
    throw cancel();
  }

  // The control lease makes this metadata single-writer before the token lands: a second live Hub on
  // another port of this directory is refused instead of erasing the first one's pid and port.
  let lease: ControlLease;
  try {
    lease = await acquireControlLease(state.dir, process.pid);
  } catch (cause) {
    await closeQuietly(server);
    await stopOwned(episodes);
    db.close();
    throw cause;
  }

  try {
    (seams?.publishToken ?? publishToken)(state.dir, token);
  } catch (cause) {
    await lease.release();
    // The forced close also stops the acquired service before the lease closes.
    // A listening Hub whose token nobody can read is unreachable but alive; it stops instead.
    await closeQuietly(server);
    await stopOwned(episodes);
    db.close();
    throw new Error(`HUB_TOKEN_UNWRITABLE: ${reason(cause)}`);
  }

  // Both control files land only after the bind and the token: a pid or port that exists names a Hub
  // a client can already reach. A failed publication stops the start instead of serving unannounced.
  try {
    await publishControlFiles(state.dir, process.pid, server.port);
  } catch (cause) {
    await lease.release();
    await closeQuietly(server);
    await stopOwned(episodes);
    db.close();
    throw new Error(`HUB_METADATA_UNWRITABLE: ${reason(cause)}`);
  }
  // Shutdown removes only this server's metadata, then only this lease's lock.
  controlOwners.set(server, async () => {
    try {
      await removeOwnedMetadata(state.dir, process.pid, server.port);
    } finally {
      await lease.release();
    }
  });

  // Registered before the ready line: every later shutdown stops it before the lease handle closes.
  resourceOwners.set(server, () => stopOwned(episodes));
  // The state directory is what an operator needs to find; the token is read from the file.
  console.log(`hub: listening on http://127.0.0.1:${server.port} (state ${state.dir})`);
  return {
    server,
    db,
    token,
    port: server.port,
    ...(episodes === undefined ? {} : { episodes }),
  };
}

/** The startup seams: every real call unless a test replaces it. */
export interface ServeOptions {
  /** The absolute Hub state directory; the application host passes the resolver's `hub-state/`. */
  readonly stateDir?: string;
  /** The external brain port handed to the listener; absent keeps `/foreman/*` unavailable. */
  readonly port?: ExternalBrainPort;
  /** Defaults to `process.env`; only non-path settings (port, operator id) are read from it. */
  readonly env?: NodeJS.ProcessEnv;
  /** Defaults to `process.exit`; production never returns from it. */
  readonly exit?: (code: number) => void;
  readonly start?: typeof startListener;
}

/**
 * The Hub process sequence: state directory, listener, shutdown. Every named failure prints one
 * `hub: <CODE>: <reason>` line and calls `exit(1)`; the returned code mirrors it for an injected
 * `exit` that returns (tests), while production exits inside it.
 */
export async function serveMain(options: ServeOptions): Promise<number> {
  const env = options.env ?? process.env;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  // Startup owns SIGINT/SIGTERM until the ready listener can: handlers are transferred to
  // installShutdown only after readiness.
  const startup = new AbortController();
  const onSignal = (): void => startup.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const release = (): void => {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  };
  const cancelled = (): boolean => startup.signal.aborted;
  const fail = (line: string): number => {
    release();
    console.error(line);
    exit(1);
    return 1;
  };
  const cancel = (): number => fail(`hub: ${STARTUP_CANCELLED}`);

  // 1–2: the one shared state directory; nothing else is created when it is invalid. The host
  // passes it explicitly; the standalone CLI resolves its own flag or environment at its boundary.
  const state = resolveStateDir(options.stateDir);
  if (!state.ok) return fail(`hub: ${state.code}: ${state.message}`);
  try {
    await assertStateDirPath(state.dir);
  } catch (cause) {
    return fail(`hub: ${reason(cause)}`);
  }
  try {
    await ensureStateDir(state.dir);
  } catch (cause) {
    return fail(`hub: HUB_STATE_DIR_UNWRITABLE: ${reason(cause)}`);
  }

  let port: number;
  try {
    port = portFromEnv(env.MSTAR_HUB_PORT);
  } catch (cause) {
    return fail(`hub: ${reason(cause)}`);
  }

  // The listener publishes its token only after the bind; `startListener` prints the ready line.
  // An absent operator id is the intentional no-operator Hub; a present-but-invalid one is a typo
  // that would otherwise only surface as a permanent 503 on the acknowledgement route.
  const operatorId = validatedOperatorId(env.MSTAR_OPERATOR_ID);
  if (env.MSTAR_OPERATOR_ID !== undefined && operatorId === undefined) {
    console.error(
      "hub: MSTAR_OPERATOR_ID is not a valid operator id, so acknowledgement will be unavailable",
    );
  }
  let hub: RunningHub;
  try {
    hub = await (options.start ?? startListener)(state, port, {
      signal: startup.signal,
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(operatorId === undefined ? {} : { operatorId }),
    });
  } catch (cause) {
    // A cancelled bind closed its own lease DB, listener and unpublished token before refusing.
    return cancelled() ? cancel() : fail(`hub: ${reason(cause)}`);
  }
  // The listener is ready: hand ownership over without an await in between, so no signal can slip
  // into the gap between the two handler sets.
  release();
  installShutdown(hub.server, hub.db, exit);
  return 0;
}
