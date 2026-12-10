import { accessSync, constants, lstatSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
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
import { createBus, type Bus } from "./bus.ts";
import { oneLine, violationLine } from "./dsh/cli.ts";
import {
  checkContract,
  contractsFor,
  overlayRows as parseOverlayRows,
  type OverlayRow,
} from "./dsh/contract.ts";
import { assertDsh, redactReport, type DshTarget, type GuardReport, type GuardViolation } from "./dsh/guard.ts";
import { ensureInstalled, type InstallResult } from "./dsh/installer.ts";
import { createResidentLaunch, validateOverlay, type LaunchComposition } from "./dsh/launch-overlay.ts";
import { ManagedHomeError, openManagedHome, resolveManagedHome, type ManagedHome } from "./dsh/managed-home.ts";
import { resolveMcpClientEntry } from "./dsh/mcp-client-entry.ts";
import { DSH_PIN } from "./dsh/pin.ts";
import { redact } from "./dsh/redact.ts";
import { createRunner } from "./dsh/runner.ts";
import { openSdkSession } from "./dsh/sdk-runner.ts";
import { PROFILE_PATCHES, loadGeneration } from "./dsh/snapshot.ts";
import { loadOverlay, type NormalizedValue } from "./dsh/yaml.ts";
import { createFactoryCarrier, type FactoryCarrier } from "./factory-carrier.ts";
import { READINESS_WAIT_MS } from "./factory-mcp/readiness.ts";
import { createChildLease } from "./foreman-child-lease.ts";
import { createForemanEpisodeService, type ForemanEpisodeService } from "./foreman-episode.ts";
import { EPISODE_BOUNDS, createResidentEpisode, type ResidentEpisode } from "./foreman-resident.ts";
import { startServer, type AlarmAccess, type ServerHandle } from "./server.ts";
import { installNodeRuntime, NODE_RUNTIME_PIN, type NodeRuntimeResult } from "./node-runtime.ts";
import { APP_RELEASE_LOCK, releaseLockMismatch, type ReleasePins } from "./release-lock.ts";
import { createSigninService, platformOpenUrl, type SigninRuntime, type SigninService } from "./signin.ts";
import { ensureStateDir, resolveStateDir } from "./state-dir.ts";
import { createStore } from "./store.ts";
import { generateToken, publishToken } from "./token.ts";

/** This module's own directory: the packaged entrypoints resolve beside it. */
const HERE = fileURLToPath(new URL(".", import.meta.url));

/**
 * The exact MCP client root entry the managed runtime itself would load: resolved from the managed
 * executable so the plugin cannot pick up a second Hub copy, then required to be a readable file
 * inside the managed home. Anything unresolvable, unreadable, or outside is a pre-claim refusal.
 * Called again at every admission, so a target that moved or changed after construction refuses.
 */
function managedMcpClientEntry(executable: string, home: string): string | null {
  try {
    const root = realpathSync(home);
    const entry = realpathSync(resolveMcpClientEntry(executable));
    const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
    if (entry !== root && !entry.startsWith(prefix)) return null;
    accessSync(entry, constants.R_OK);
    return statSync(entry).isFile() ? entry : null;
  } catch {
    return null;
  }
}

/** The control files a native coordinator reads beside the token: the serving pid and its port. */
export const HUB_PID_FILE = "hub.pid";
export const HUB_PORT_FILE = "hub.port";

/**
 * The state directory must be the real directory the token lands in. A link or any other
 * non-directory is refused before the lease, the bind or a control-file write, so metadata can never
 * be written through it; an absent path is not unsafe, because nothing can be written through it.
 */
function anchorStateDir(dir: string): void {
  let entry: Stats;
  try {
    entry = lstatSync(dir);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Error(`HUB_STATE_DIR_UNSAFE: ${dir}: ${reason(cause)}`);
  }
  if (!entry.isDirectory()) throw new Error(`HUB_STATE_DIR_UNSAFE: ${dir} is not a real directory`);
}

/**
 * One control file through a staged rename: `0600` is set on the staging file before a byte lands, so
 * a reader sees the previous file or the new one, and a mid-write failure removes the staging path.
 */
function writeControlFile(dir: string, name: string, text: string): void {
  const staging = join(dir, `${name}.new-${process.pid}`);
  // This pid's own residue from an interrupted start; no other writer's file is touched.
  rmSync(staging, { force: true });
  try {
    writeFileSync(staging, text, { mode: 0o600, flag: "wx" });
    renameSync(staging, join(dir, name));
  } catch (cause) {
    try {
      rmSync(staging, { force: true });
    } catch {
      // The write failure is the one the caller reports.
    }
    throw cause;
  }
}

/** Removes both control files; a missing one is already the target state. */
function removeControlFiles(dir: string): void {
  for (const name of [HUB_PID_FILE, HUB_PORT_FILE]) {
    try {
      unlinkSync(join(dir, name));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
  }
}

/** Publishes both control files: the port first, so a pid never names a Hub whose port is unreadable. */
function publishControl(dir: string, pid: number, port: number): void {
  writeControlFile(dir, HUB_PORT_FILE, `${port}\n`);
  try {
    writeControlFile(dir, HUB_PID_FILE, `${pid}\n`);
  } catch (cause) {
    removeControlFiles(dir);
    throw cause;
  }
}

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
 * The episode service each started server owns: `stop()` must stop it before the lease handle it
 * writes through closes, including on the forced and escalated paths.
 */
const episodeOwners = new WeakMap<object, ForemanEpisodeService>();

/** The control files each started server published: `stop()` removes them with the listener. */
const controlOwners = new WeakMap<object, () => void>();

/** A failed stop is residual, never the error the caller reports or a reason to skip the lease close. */
async function stopEpisodes(service: ForemanEpisodeService | undefined): Promise<void> {
  try {
    await service?.stop();
  } catch (cause) {
    console.error(`hub: episode stop failed: ${reason(cause)}`);
  }
}

/** Removes the control files this server published: a failed removal is residual, not a failed stop. */
function removeControl(server: object): void {
  const remove = controlOwners.get(server);
  if (remove === undefined) return;
  try {
    remove();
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
  await stopEpisodes(episodeOwners.get(server));
  db.close();
  // The control files name a serving Hub; the listener is closed, so they go with it.
  removeControl(server);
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
  /** Absent under `pnpm dev`: without a managed runtime every sign-in command is unavailable. */
  readonly signin?: SigninService;
  /** Absent under `pnpm dev`: without a managed runtime a landing wakes no episode. */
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
  readonly openDb?: typeof openLeaseDb;
  readonly generateToken?: typeof generateToken;
  readonly startServer?: typeof startServer;
  readonly publishToken?: typeof publishToken;
  /** The managed runtime the sign-in bridge drives; `serveMain` hands it over after preflight. */
  readonly runtime?: SigninRuntime;
  /** Test seam for the service `runtime` builds; production is `createSigninService`. */
  readonly createSignin?: (runtime: SigninRuntime) => SigninService;
  /** Test seam for the service `runtime` builds; production is `productionEpisodes`. */
  readonly createEpisodes?: (
    runtime: SigninRuntime,
    db: LeaseDb,
    stateDir: string,
  ) => ForemanEpisodeService | undefined;
  /**
   * Raw `MSTAR_OPERATOR_ID`. Every consumer validates it through `validatedOperatorId`, the same
   * helper `serveMain` warns through, so the value the routes audit with is the one that was checked;
   * a missing or invalid value leaves acknowledgement unavailable.
   */
  readonly operatorId?: string;
  /** Test seam for the Hub-owned MCP entrypoint; production is the packaged `factory-mcp/server.ts`. */
  readonly mcpEntry?: string;
  /** Test seam for the Hub-owned DSH plugin entrypoint; production ships beside the profile overlays. */
  readonly pluginEntry?: string;
  /** Test seam for the pinned MCP client root entry; production resolves it from the managed runtime. */
  readonly mcpClientEntry?: string;
  /** Test seam for the launched profile overlays; production is the tracked `dsh/profiles/*.yml`. */
  readonly profiles?: { readonly headless: string | null; readonly sdk: string | null };
}

/** Production service: the platform opener and the summary bus event, built from the runtime. */
function productionSignin(runtime: SigninRuntime, bus: Bus): SigninService {
  return createSigninService({
    ...runtime,
    openUrl: platformOpenUrl,
    emit: (attempt) => bus.emit({ type: "signin.attempt", ...attempt }),
  });
}

/**
 * The fixed production teardown order: admissions and children stop before the factory notepad
 * owners close, and the managed home closes last. A failed child stop still releases both.
 */
export async function stopFactoryEpisodes(
  service: Pick<ForemanEpisodeService, "stop">,
  notepads: readonly Pick<FactoryNotepadOwner, "close">[],
  home: Pick<ManagedHome, "close">,
): Promise<void> {
  try {
    await service.stop();
  } finally {
    try {
      for (const owner of notepads) owner.close();
    } finally {
      home.close();
    }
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
 * Production service: one runner inside the managed home the runtime was handed over with. The
 * runtime carries the approved identity and never a `ManagedHome`, so the home is re-opened from it:
 * `openManagedHome` proves the same device/inode through the held descriptor and requires the Hub's
 * ownership marker, and it releases a descriptor it opened on a path that then fails. A home that no
 * longer matches refuses with its own `DSH_HOME_*` error, which fails the Hub start rather than
 * degrading it to an episode-less Hub. The descriptor behind a built service is released by its
 * `stop()`, so it lives exactly as long as the service.
 */

/**
 * The row declarations of one patch file, keeping each row's `insert:` semantics; `null` when the
 * file is missing, unreadable, or not a valid row list.
 */
function readOverlayRows(path: string | null): OverlayRow[] | null {
  if (path === null) return null;
  let overlay: NormalizedValue;
  try {
    overlay = loadOverlay(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  return parseOverlayRows(overlay);
}

function productionEpisodes(
  runtime: SigninRuntime,
  db: LeaseDb,
  stateDir: string,
  mcpEntryPath?: string,
  profiles?: ListenerSeams["profiles"],
  pluginEntryPath?: string,
  mcpClientEntryPath?: string,
): {
  readonly service: ForemanEpisodeService;
  readonly alarms: AlarmAccess;
  readonly prepare: () => Result<void>;
} | undefined {
  // `undefined` names the tracked default; an explicit `null` names no overlay at all.
  const headlessPatch = profiles === undefined ? PROFILE_PATCHES.headless : profiles.headless;
  // A null patch names no overlay: the start behaves as when no runtime is handed over, and `null`
  // never reaches argv.
  if (headlessPatch === null) return undefined;
  const headlessArgs: readonly string[] = ["--profile", "headless", "--patch", headlessPatch, "--json", "-"];
  const home = openManagedHome({
    ok: true,
    path: runtime.dshHome.path,
    identity: runtime.dshHome,
    ownership: "marked",
  });
  // Headless wakes and resident episodes contend through this one lease, so the factory never holds
  // two turn-capable children.
  const lease = createChildLease();
  const generation = loadGeneration();
  const contracts = contractsFor(generation);
  // Static carrier prerequisites are decided once per start; the entrypoint is re-probed per admission
  // so a missing or unreadable file refuses before any claim instead of after one.
  const headlessContractValid = checkContract(contracts.headless, generation.snapshots.headless).length === 0;
  const sdkContractValid = checkContract(contracts.sdk, generation.snapshots.sdk).length === 0;
  // Same seam rule as the headless patch: `null` disables the channel instead of falling back.
  const sdkPatch = profiles === undefined ? PROFILE_PATCHES.sdk : profiles.sdk;
  // The normative patch rows are what a live launch overlay must keep supplying: the frozen dump
  // already includes them, so a dropped row would otherwise be silently restored for validation.
  const headlessNormative = readOverlayRows(contracts.headless.patch);
  const sdkNormative = readOverlayRows(contracts.sdk.patch);
  // Trusted tenancy: the resolver is the only factory-root authority, and its notepad owner is
  // opened once per factory before any claim. A resolution failure is a pre-admission refusal.
  // One registry carries both halves, so a route and an episode can never disagree about which
  // owner belongs to a factory or open a second handle.
  const registry = new Map<FactoryId, { readonly context: FactoryRuntimeContext; readonly owner: FactoryNotepadOwner }>();
  // A request path reports a live claim at once instead of waiting out its lease; only the startup
  // gate passes `wait`. Only success is cached, so a later request retries after the claim lapses.
  const openFor = (
    factoryId: FactoryId,
    settlement: SettlementMode = "refuse",
  ): Result<{ readonly context: FactoryRuntimeContext; readonly owner: FactoryNotepadOwner }> => {
    const cached = registry.get(factoryId);
    if (cached !== undefined) return { ok: true, value: cached };
    const resolved = resolveFactoryRuntimeContext({ stateDir, factoryId });
    if (!resolved.ok) return resolved;
    let owner: FactoryNotepadOwner;
    try {
      owner = openFactoryNotepad(resolved.value);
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
  // The one Hub-owned MCP entrypoint the profile row launches with this process's Node.
  const mcpEntry = mcpEntryPath ?? fileURLToPath(new URL("./factory-mcp/server.ts", import.meta.url));
  // The row names this file relatively, so it must live beside the tracked profile overlays.
  const pluginEntry = pluginEntryPath ?? join(HERE, "dsh", "profiles", "factory-carrier-plugin.ts");
  // The plugin imports exactly one client copy: the one inside the managed runtime the Hub launches.
  const mcpClientEntry = mcpClientEntryPath ?? managedMcpClientEntry(runtime.executable, runtime.dshHome.path);
  const readableFile = (path: string): boolean => {
    try {
      accessSync(path, constants.R_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  /**
   * Admission-time prerequisites. The client target is re-resolved and containment-checked on every
   * call: a package that moved, became a link out of the home, or disappeared after construction
   * refuses before the claim, never after a launched plugin resolved something else.
   */
  const carrierEntryReady = (): boolean => {
    if (!readableFile(mcpEntry) || !readableFile(pluginEntry)) return false;
    const current = mcpClientEntryPath ?? managedMcpClientEntry(runtime.executable, runtime.dshHome.path);
    return current !== null && current === mcpClientEntry && readableFile(current);
  };
  // The same owner the episodes hold: a Route can read or acknowledge, never open a second handle.
  const alarms = factoryAlarms((factoryId) => {
    const entry = openFor(factoryId);
    if (!entry.ok) return entry;
    try {
      return ok(entry.value.owner.db);
    } catch {
      return err("FACTORY_NOTEPAD_OPEN_FAILED", "The factory notepad is closed");
    }
  });
  // Per-factory composition only: the context and owner already exist, so this opens nothing.
  const carrierFor = (factoryId: FactoryId): FactoryCarrier | undefined => {
    const entry = openFor(factoryId);
    if (!entry.ok) return undefined;
    // The attempt's env carries the exact entry resolved at this composition, and admission
    // re-proves that same target before every launch.
    return mcpClientEntry === null
      ? undefined
      : createFactoryCarrier({
          context: entry.value.context,
          db: entry.value.owner.db,
          mcpEntry,
          pluginEntry,
          mcpClientEntry,
        });
  };
  // One resident target per factory: its restart accounting runs at construction, before its first turn.
  const residents = new Map<FactoryId, ResidentEpisode>();
  /**
   * The headless composition admission validated: the exact bytes the launch must load. Re-read on
   * every admission, so a drifted or unclassified row refuses before any claim.
   */
  const headlessLaunch = (): LaunchComposition | undefined =>
    carrierEntryReady() && headlessContractValid
      ? (validateOverlay(
          headlessPatch,
          generation.snapshots.headless,
          contracts.headless,
          headlessNormative,
          pluginEntry,
        ) ?? undefined)
      : undefined;
  /** The same composition check for the resident's `sdk` channel; `null` refuses the admission. */
  const validatedSdk = (): LaunchComposition | null =>
    carrierEntryReady() && sdkContractValid
      ? validateOverlay(sdkPatch, generation.snapshots.sdk, contracts.sdk, sdkNormative, pluginEntry)
      : null;
  const resident = (factoryId: FactoryId): ResidentEpisode | undefined => {
    const existing = residents.get(factoryId);
    if (existing !== undefined) return existing;
    // A failed static prerequisite or carrier composition is not cached: the next admission retries.
    if (validatedSdk() === null) return undefined;
    const carrier = carrierFor(factoryId);
    if (carrier === undefined) return undefined;
    // The capture runs before the claim and the open launches exactly those bytes, so the live
    // overlay is never read again after admission.
    const handoff = createResidentLaunch({
      validate: validatedSdk,
      open: (launchInput) => {
        const context = contextFor(factoryId);
        if (!context.ok) {
          return Promise.resolve({ ok: false, code: "LAUNCH_FAILED", reclaim: { pgid: null, treeState: null } });
        }
        return openSdkSession(
          {
            home,
            executable: runtime.executable,
            node: runtime.node,
            patch: launchInput.patch,
            context: context.value,
            model: launchInput.model,
            carrier: launchInput.carrier,
          },
          {
            initializeTimeoutMs: EPISODE_BOUNDS.initializeTimeoutMs,
            admissionTimeoutMs: READINESS_WAIT_MS,
            promptTimeoutMs: EPISODE_BOUNDS.turnDeadlineMs,
            processLifetimeMs: EPISODE_BOUNDS.processLifetimeMs,
            signal: launchInput.signal,
            onLaunched: launchInput.onLaunched,
          },
        );
      },
    });
    const target = createResidentEpisode({
      db,
      factoryId,
      lease,
      open: handoff.open,
      carrier,
      // The tenancy and entry checks ride the existing pre-episode assertion: they run before the
      // first claim, so a later loss is a pre-claim refusal, never an ungated launch.
      assert: () => handoff.assert() && contextFor(factoryId).ok,
      onAlarm: residentAlarm,
    });
    residents.set(factoryId, target);
    return target;
  };
  const service = createForemanEpisodeService({
    db,
    runner: createRunner({ home, executable: runtime.executable, node: runtime.node }),
    headlessArgs,
    lease,
    resident,
    onAlarm: residentAlarm,
    contextFor,
    carrierFor,
    headlessLaunch,
  });
  // The startup gate: every hydrated registered factory is opened and reconciled before the
  // listener exists, so a restart never advertises readiness over unmarked pending work. The
  // failure names the factory id and its controlled code, never a path or OS diagnostic.
  const prepare = (): Result<void> => {
    for (const factory of readFactories(db)) {
      const context = contextFor(factory.id, "wait");
      if (!context.ok) {
        return err(context.error.code, `${factory.id}: ${context.error.message}`);
      }
    }
    return ok(undefined);
  };
  return {
    service: {
      wake: (input) => service.wake(input),
      turn: (input) => service.turn!(input),
      conversationState: (factoryId) => service.conversationState!(factoryId),
      stop: async () => {
        // Admissions and children stop first; the owners and the home are released after them. The
        // registry is the only owner list, so a factory can never be released twice.
        const released = [...registry.values()].map((entry) => entry.owner);
        registry.clear();
        await stopFactoryEpisodes(service, released, home);
      },
    },
    alarms,
    prepare,
  };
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
  anchorStateDir(state.dir);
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
  if (aborted(signal)) {
    db.close();
    throw cancel();
  }

  const bus = createBus();
  // The operator audit identity is startup configuration, never a request value or a dsh env key.
  const operatorId = validatedOperatorId(seams?.operatorId);
  // Built before the listener so the routes receive it; construction spawns nothing. A refusal
  // here leaves no listener, no token and no handle behind.
  let signin: SigninService | undefined;
  let episodes: ForemanEpisodeService | undefined;
  let alarms: AlarmAccess | undefined;
  let prepare: (() => Result<void>) | undefined;
  try {
    if (seams?.runtime !== undefined) {
      const runtime = seams.runtime;
      signin = (seams.createSignin ??
        ((target: SigninRuntime): SigninService => productionSignin(target, bus)))(runtime);
      if (seams.createEpisodes !== undefined) {
        episodes = seams.createEpisodes(runtime, db, state.dir);
      } else {
        const composed = productionEpisodes(
          runtime,
          db,
          state.dir,
          seams?.mcpEntry,
          seams?.profiles,
          seams?.pluginEntry,
          seams?.mcpClientEntry,
        );
        episodes = composed?.service;
        alarms = composed?.alarms;
        prepare = composed?.prepare;
      }
    }
  } catch (cause) {
    db.close();
    // A built service pins its home descriptor; the refusal is why the caller never sees it.
    try {
      await signin?.stop(true);
    } catch {
      // The build error is the one the caller reports.
    }
    throw cause;
  }

  // Readiness requires the hydrated registry to be fully prepared: any owner-open or unconfirmed
  // reconciliation result aborts the start before the listener binds or a token is published.
  if (prepare !== undefined) {
    let prepared: Result<void>;
    try {
      prepared = prepare();
    } catch {
      // A hydration or preparation throw takes the same controlled refusal as a returned failure.
      prepared = err("FACTORY_NOTEPAD_OPEN_FAILED", "The registered factories could not be prepared");
    }
    if (!prepared.ok) {
      await stopEpisodes(episodes);
      db.close();
      try {
        await signin?.stop(true);
      } catch {
        // The preparation failure is the one the caller reports.
      }
      throw new Error(
        `HUB_FACTORY_PREPARE_FAILED: ${prepared.error.code}: ${prepared.error.message}`,
      );
    }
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
        ...(signin === undefined ? {} : { signin }),
        ...(episodes === undefined ? {} : { episodes }),
        ...(alarms === undefined ? {} : { alarms }),
        ...(operatorId === undefined ? {} : { operatorId }),
      },
    });
  } catch (cause) {
    // A-25: an occupied port is a named startup error, never a silent move to another port.
    // The episode service writes Archive rows through the lease db: it stops before that closes.
    await stopEpisodes(episodes);
    db.close();
    // The built service pins the home descriptor; a start that never bound must release it. A stop
    // failure is secondary: the bind error stays the cause the caller reports.
    try {
      await signin?.stop(true);
    } catch {
      // The listener start already failed; its error is the one the caller must see.
    }
    throw cause;
  }
  // The abort can land while the bind is in flight: close the listener before publishing a token.
  if (aborted(signal)) {
    await closeQuietly(server);
    await stopEpisodes(episodes);
    db.close();
    throw cancel();
  }

  try {
    (seams?.publishToken ?? publishToken)(state.dir, token);
  } catch (cause) {
    // The forced close also stops the acquired service before the lease closes.
    // A listening Hub whose token nobody can read is unreachable but alive; it stops instead.
    await closeQuietly(server);
    await stopEpisodes(episodes);
    db.close();
    throw new Error(`HUB_TOKEN_UNWRITABLE: ${reason(cause)}`);
  }

  // Both control files land only after the bind and the token: a pid or port that exists names a Hub
  // a client can already reach. A failed publication stops the start instead of serving unannounced.
  try {
    publishControl(state.dir, process.pid, server.port);
  } catch (cause) {
    await closeQuietly(server);
    await stopEpisodes(episodes);
    db.close();
    throw new Error(`HUB_METADATA_UNWRITABLE: ${reason(cause)}`);
  }
  controlOwners.set(server, () => removeControlFiles(state.dir));

  // Registered before the ready line: every later shutdown stops it before the lease handle closes.
  if (episodes !== undefined) episodeOwners.set(server, episodes);
  // The state directory is what an operator needs to find; the token is read from the file.
  console.log(`hub: listening on http://127.0.0.1:${server.port} (state ${state.dir})`);
  return {
    server,
    db,
    token,
    port: server.port,
    ...(signin === undefined ? {} : { signin }),
    ...(episodes === undefined ? {} : { episodes }),
  };
}

/** The startup seams: every real call unless a test replaces it. */
export interface ServeOptions {
  /** `hub serve` runs steps 3–5; `pnpm dev` skips them. */
  readonly assertRuntime: boolean;
  /** Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Defaults to `process.exit`; production never returns from it. */
  readonly exit?: (code: number) => void;
  readonly resolveHome?: typeof resolveManagedHome;
  readonly openHome?: typeof openManagedHome;
  readonly install?: typeof ensureInstalled;
  /** Defaults to the same exact-build installer `hub runtime install` runs. */
  readonly installNode?: typeof installNodeRuntime;
  readonly assert?: typeof assertDsh;
  readonly start?: typeof startListener;
  /** Defaults to the compiled pins; a test supplies a disagreeing pair to prove the refusal. */
  readonly lockPins?: ReleasePins;
}

/** Residue a failed owner cleanup left behind: one redacted `hub: <label>: <path>` line per entry. */
function reportResidue(label: "cleanup" | "recovery", paths: readonly string[] | undefined): void {
  for (const path of paths ?? []) console.error(redact(`hub: ${label}: ${oneLine(path)}`));
}

/** Releases the preflight's descriptor; a failed close is reported residue, not a second refusal. */
function closeHome(home: ManagedHome): void {
  try {
    home.close();
  } catch (cause) {
    reportResidue("cleanup", [`${home.identity.path} (held descriptor): ${reason(cause)}`]);
  }
}

/** A guard that rejects is still a named refusal: one launch violation, never a stack. */
async function assertOrFailure(
  assert: typeof assertDsh,
  target: DshTarget,
  signal: AbortSignal,
): Promise<GuardReport> {
  try {
    return await assert(target, { signal });
  } catch (cause) {
    return {
      ok: false,
      version: null,
      profiles: [],
      violations: [{ kind: "launch", stage: "version", code: "ASSERT_FAILED", message: `ASSERT_FAILED: ${reason(cause)}` }],
    };
  }
}

/** A step-5 failure is the same named refusal the guard uses: one launch violation, never a stack. */
function launchFailure(message: string): GuardViolation {
  return { kind: "launch", stage: "version", code: "ASSERT_FAILED", message: `ASSERT_FAILED: ${message}` };
}

/**
 * Step 5: assert on a throwaway home, then remove it before returning — never after an exit. A
 * retained recovery home is evidence the operator needs, so it stays; a temp create or remove
 * failure belongs to this step, so it keeps the named assertion route and cannot replace the
 * guard's own report.
 */
async function assertOnFreshHome(
  assert: typeof assertDsh,
  executable: string,
  node: string,
  signal: AbortSignal,
): Promise<GuardReport> {
  let dshHome: string;
  try {
    dshHome = mkdtempSync(join(tmpdir(), "mstar-dsh-assert-"));
  } catch (cause) {
    return redactReport({
      ok: false,
      version: null,
      profiles: [],
      violations: [launchFailure(`validation home unavailable: ${reason(cause)}`)],
    });
  }

  const report = await assertOrFailure(assert, { executable, node, dshHome }, signal);
  // Only a guard that retained nothing may dispose of the home this start created. Retained
  // ownership or identity evidence is the operator's; the home joins the recovery paths and the
  // verdict is unchanged.
  if (report.retainHome === true || (report.recovery?.length ?? 0) > 0) {
    const recovery = report.recovery ?? [];
    return redactReport(recovery.includes(dshHome) ? report : { ...report, recovery: [...recovery, dshHome] });
  }
  try {
    rmSync(dshHome, { recursive: true, force: true });
  } catch (cause) {
    // The removal failure is cleanup evidence beside the guard's own report, and the named route stays.
    return redactReport({
      ...report,
      ok: false,
      violations: [...report.violations, launchFailure(`validation home not removed: ${dshHome}: ${reason(cause)}`)],
      cleanup: [...(report.cleanup ?? []), `validation home not removed: ${dshHome}: ${reason(cause)}`],
    });
  }
  return redactReport(report);
}

/**
 * The Hub process sequence: state directory, runtime validation, listener, shutdown. Every named
 * failure prints one `hub: <CODE>: <reason>` line and calls `exit(1)`; the returned code mirrors it
 * for an injected `exit` that returns (tests), while production exits inside it.
 */
export async function serveMain(options: ServeOptions): Promise<number> {
  const env = options.env ?? process.env;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  // Startup owns SIGINT/SIGTERM until the ready listener can: a signal aborts the active
  // install/probe/guard tree through the shared supervisor instead of killing the process
  // mid-mutation. Handlers are transferred to installShutdown only after readiness.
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
  const refuse = (line: string, cleanup?: readonly string[], recovery?: readonly string[]): number => {
    release();
    console.error(line);
    reportResidue("cleanup", cleanup);
    reportResidue("recovery", recovery);
    exit(1);
    return 1;
  };
  const cancel = (cleanup?: readonly string[], recovery?: readonly string[]): number =>
    refuse(`hub: ${STARTUP_CANCELLED}`, cleanup, recovery);

  // 1–2: the one shared state directory; nothing else is created when it is invalid.
  const state = resolveStateDir(env.MSTAR_HUB_STATE_DIR);
  if (!state.ok) return fail(`hub: ${state.code}: ${state.message}`);
  // A lock that disagrees with either detailed pin is a build defect: refuse before the Node or dsh
  // install, the managed home or the listener, so no runtime can run under a version the lock does
  // not name.
  const lockDrift = releaseLockMismatch(
    APP_RELEASE_LOCK,
    options.lockPins ?? { node: NODE_RUNTIME_PIN.version, dsh: DSH_PIN.version },
  );
  if (lockDrift !== undefined) return fail(`hub: VERSION_LOCK_MISMATCH: ${lockDrift}`);
  // Production lets the owned installer create and tighten the state directory under its lease: it
  // refuses a linked or foreign path without following it, where `ensureStateDir` would chmod the
  // referent. `pnpm dev` skips the installer, so it still provisions the directory it needs itself.
  if (!options.assertRuntime) {
    try {
      ensureStateDir(state.dir);
    } catch (cause) {
      return fail(`hub: HUB_STATE_DIR_UNWRITABLE: ${reason(cause)}`);
    }
  }

  let port: number;
  try {
    port = portFromEnv(env.MSTAR_HUB_PORT);
  } catch (cause) {
    return fail(`hub: ${reason(cause)}`);
  }

  // Absent under `pnpm dev`: the listener then builds no sign-in service.
  let runtime: SigninRuntime | undefined;

  // 3–5: production only; `pnpm dev` skips them and needs no MSTAR_DSH_HOME.
  if (options.assertRuntime) {
    const resolved = (options.resolveHome ?? resolveManagedHome)(env.MSTAR_DSH_HOME, state.dir);
    if (!resolved.ok) return fail(`hub: ${resolved.message}`);

    // 4a: the owned Node interpreter is installed or verified before any dsh work; every later
    // launch, guard and install step runs under this exact absolute path.
    let nodeRuntime: NodeRuntimeResult;
    try {
      nodeRuntime = await (options.installNode ?? installNodeRuntime)({ stateDir: state.dir, signal: startup.signal });
    } catch (cause) {
      return fail(`hub: NODE_RUNTIME_FAILED: ${reason(cause)}`);
    }
    if (cancelled() || (!nodeRuntime.ok && nodeRuntime.code === "NODE_RUNTIME_CANCELLED")) {
      return nodeRuntime.ok ? cancel(nodeRuntime.cleanup) : cancel(nodeRuntime.cleanup, nodeRuntime.recovery);
    }
    if (!nodeRuntime.ok) {
      return refuse(`hub: ${nodeRuntime.message}`, nodeRuntime.cleanup, nodeRuntime.recovery);
    }
    reportResidue("cleanup", nodeRuntime.cleanup);
    reportResidue("recovery", nodeRuntime.recovery);
    const node = nodeRuntime.runtime.executable;

    let home: ManagedHome;
    try {
      home = (options.openHome ?? openManagedHome)(resolved);
    } catch (cause) {
      return refuse(`hub: ${reason(cause)}`, cause instanceof ManagedHomeError ? cause.cleanup : undefined);
    }
    // Marker residue from opening the home exists whichever way the rest of preflight goes.
    reportResidue("cleanup", home.cleanup);

    // 4b: a published runtime may already exist; the install is idempotent and runs under the
    // owned interpreter. Nothing after this step needs the descriptor, so it is released before the
    // result is reported or the listener starts.
    let installed: InstallResult;
    try {
      installed = await (options.install ?? ensureInstalled)(home, { node, signal: startup.signal });
    } finally {
      closeHome(home);
    }
    // A signal that landed during preflight ends the start as a cancellation, after the installer
    // joined its tree and the home descriptor was released.
    if (cancelled() || (!installed.ok && installed.code === "DSH_INSTALL_CANCELLED")) {
      return installed.ok ? cancel(installed.cleanup) : cancel(installed.cleanup, installed.recovery);
    }
    if (!installed.ok) {
      return refuse(`hub: ${installed.message}`, installed.cleanup, installed.recovery);
    }
    // A usable runtime keeps its result; what its owners could not remove is still reported.
    reportResidue("cleanup", installed.cleanup);
    // A snapshot, not the released descriptor: the listener builds sign-in from this identity.
    runtime = { executable: installed.runtime.executable, node: installed.runtime.node, dshHome: home.identity };

    // 5: a fresh isolated home per start, never the managed one. Cleanup finishes before any exit,
    // because production's `process.exit` would not come back through a `finally`.
    const report = await assertOnFreshHome(options.assert ?? assertDsh, installed.runtime.executable, node, startup.signal);
    if (cancelled() || report.violations.some((violation) => violation.kind === "launch" && violation.code === "CANCELLED")) {
      // The cancellation is primary; whatever the guard retained or could not remove is rendered
      // beside it, including a validation home this start could not delete.
      return cancel(report.cleanup, report.recovery);
    }
    if (!report.ok) {
      const count = report.violations.length;
      console.error(`hub: DSH_ASSERT_FAILED: ${count} violation${count === 1 ? "" : "s"}`);
      for (const violation of report.violations) console.error(violationLine(violation));
      reportResidue("cleanup", report.cleanup);
      reportResidue("recovery", report.recovery);
      // A returning exit seam must not leave startup handlers behind in the process.
      release();
      exit(1);
      return 1;
    }
    // A usable runtime keeps its verdict; what the guard retained is still reported.
    reportResidue("cleanup", report.cleanup);
    reportResidue("recovery", report.recovery);
  }

  // 6–8: the listener publishes its token only after the bind; `startListener` prints the ready line.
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
      ...(runtime === undefined ? {} : { runtime }),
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
