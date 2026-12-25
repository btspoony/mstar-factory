/**
 * The in-process Hub runtime owned by the desktop shell: one bus, one store over the
 * single-writer SQLite handle, and the Foreman episode service driven through the
 * injected external brain port. No standalone process, control files or loopback probe.
 */
import { mkdir } from "fs/promises";
import { AgentsHub } from "agents-hub";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import type { Factory } from "../../../packages/node/src/domain/factory.ts";
import type { FactoryId } from "../../../packages/node/src/domain/ids.ts";
import { createBus, type Bus, type WorkerSnapshot } from "../../../packages/hub/src/bus.ts";
import type {
  ExternalBrainFrame,
  ExternalBrainModel,
  ExternalBrainModelCatalog,
  ExternalBrainModelPreference,
  ExternalBrainPort,
  ExternalBrainResult,
  ExternalBrainTarget,
} from "../../../packages/hub/src/external-brain-port.ts";
import {
  acknowledgeForemanAlarm,
  ensureForemanAlarmSchema,
  listForemanAlarms,
  recordForemanAlarm,
  type ForemanAlarm,
} from "../../../packages/hub/src/foreman-alarms.ts";
import {
  enforceBaseHeadDelta,
  ensureIntentSchema as ensureIntentTables,
  listIntents as listIntentRows,
  readBaseHead,
  recordBaseHead,
  runIntentOutbox,
  type ForemanIntent,
  type IntentContext,
  type IntentOutboxResult,
  type IntentReceipt,
  type RecordedIntent,
} from "../../../packages/hub/src/foreman-intent.ts";
import { projectConversation, type ConversationSnapshot } from "../../../packages/hub/src/foreman-conversation.ts";
import {
  createForemanEpisodeService,
  type ForemanEpisodeEvent,
  type ForemanEpisodeService,
} from "../../../packages/hub/src/foreman-episode.ts";
import { redact } from "../../../packages/hub/src/foreman-redact.ts";
import type { TurnAdmission } from "../../../packages/hub/src/foreman-resident.ts";
import { createStore, type Store } from "../../../packages/hub/src/store.ts";
import { createAgentsHubBrainPort } from "./agents-hub-brain";
import { factoryPaths, type FactoryPaths } from "./app-data";
import { createFactory as createFactoryDomain, listArchiveEntries } from "./nsh-node-domain";
import { openHubStore } from "./store-nsh";
import {
  createFactoryExec,
  type AttachedRepo,
  type CreateWorktreeRequest,
  type DiffSummary,
  type FactoryExecCode,
  type FactoryExecPort,
  type FactoryExecResult,
  type HcVersion,
  type KillWorkerRequest,
  type ListWorkersRequest,
  type OpenWorktreeRequest,
  type ReadWorkerRequest,
  type RehydrateReposValue,
  type RemovedWorktree,
  type RemoveWorktreeRequest,
  type RepoRehydrateEntry,
  type SendToWorkerRequest,
  type WorkerKill,
  type WorkerLabels,
  type WorkerList,
  type WorkerProfile,
  type WorktreeHead,
  type WorktreeInfo,
  type WorktreeStatus,
} from "./factory-exec";

interface MindcoreReasoningRequest {
  readonly kind: "pure_reasoning" | "structured_shot";
  readonly input: unknown;
}

interface MindcoreReasoningResult {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly code?: string;
}

export interface MindcoreReasoner {
  reason(request: MindcoreReasoningRequest): Promise<MindcoreReasoningResult>;
}

/** Optional worktree request carried beside the receiver-owned intent context. */
export interface IntentWorktreeRequest {
  readonly repoHandle?: string;
  readonly baseRef?: string;
  readonly charterText?: string;
}

/** The local dispatch context; `worktreeRequest`/`workerProfile` choose the worktree and driver. */
export interface IntentDispatchContext extends IntentContext {
  readonly repoHandle?: string;
  readonly baseRef?: string;
  readonly charterText?: string;
  readonly workerProfile?: WorkerProfile;
  readonly workerName?: string;
  readonly worktreeRequest?: IntentWorktreeRequest;
}

export type IntentDispatchOutcome =
  | { readonly ok: true; readonly intentId: string; readonly workerAddress: string }
  | { readonly ok: false; readonly code: string; readonly intentId?: string };

export type WorkerHeadVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "BASE_HEAD_CHANGED" | FactoryExecCode };

export interface SingleProcessHubOptions {
  readonly openDb?: () => Promise<LeaseDb | null>;
  readonly brain?: ExternalBrainPort | null;
  readonly closeBrain?: () => Promise<void>;
  readonly target: ExternalBrainTarget;
  readonly reasoner?: MindcoreReasoner | null;
  readonly now?: () => number;
  readonly sessionRequest?: (factoryId: FactoryId) => {
    readonly cwd?: string;
    readonly model?: ExternalBrainModelPreference;
  };
  readonly pathsFor?: (factoryId: FactoryId) => FactoryPaths | null;
  readonly mkdir?: (path: string, options: { readonly recursive: boolean }) => Promise<void>;
  readonly factoryExec?: FactoryExecPort | null;
}

export interface SingleProcessHub {
  readonly bus: Bus;
  readonly store: Store;
  readonly episodes: ForemanEpisodeService | null;
  readonly reasoner: MindcoreReasoner | null;
  readonly factoryExec?: FactoryExecPort;
  activeWork(): number;
  /** Resolves when the mount attempt settles, whether it succeeded or failed. */
  whenReady(): Promise<void>;
  /** True while any factory's resident has a human turn in flight. */
  turnActive(): boolean;
  drain(): Promise<void>;
  resume(): Promise<void>;
  dispose(): Promise<void>;
  listFactories(): Factory[];
  createFactory(name: string): Promise<Factory | null>;
  prepareFactory(factoryId: FactoryId): Promise<void>;
  readConversation(factoryId: FactoryId): Promise<ConversationSnapshot | null>;
  sendMessage(factoryId: FactoryId, text: string): Promise<TurnAdmission>;
  cancelTurn(factoryId: FactoryId): Promise<void>;
  listAlarms(): readonly ForemanAlarm[];
  acknowledgeAlarm(alarmId: string): boolean;
  listModels(): Promise<ExternalBrainResult<ExternalBrainModelCatalog>>;
  advertisedModels(factoryId: FactoryId): Promise<ExternalBrainResult<readonly ExternalBrainModel[]>>;
  currentModel(factoryId: FactoryId): Promise<ExternalBrainResult<ExternalBrainModel | null>>;
  // Optional on the interface so existing test fixtures keep compiling; live hubs
  // returned by `createSingleProcessHub` carry every member (see LiveSingleProcessHub).
  ensureIntentSchema?(): void;
  attachRepo?(path: string): Promise<FactoryExecResult<AttachedRepo>>;
  rehydrateRepos?(entries: readonly RepoRehydrateEntry[]): Promise<FactoryExecResult<RehydrateReposValue>>;
  verifyRepo?(handle: string): Promise<FactoryExecResult<AttachedRepo>>;
  detachRepo?(handle: string): Promise<FactoryExecResult<{ readonly detached: boolean }>>;
  listMountedRepos?(): readonly AttachedRepo[];
  createWorktree?(request: CreateWorktreeRequest): Promise<FactoryExecResult<WorktreeInfo>>;
  openWorktree?(request: OpenWorktreeRequest): Promise<FactoryExecResult<WorktreeInfo>>;
  worktreeStatus?(handle: string): Promise<FactoryExecResult<WorktreeStatus>>;
  diffSummary?(handle: string, baseRef?: string): Promise<FactoryExecResult<DiffSummary>>;
  worktreeHead?(handle: string): Promise<FactoryExecResult<WorktreeHead>>;
  removeWorktree?(request: RemoveWorktreeRequest): Promise<FactoryExecResult<RemovedWorktree>>;
  probeHcVersion?(): Promise<FactoryExecResult<HcVersion>>;
  listWorkers?(request: ListWorkersRequest): Promise<FactoryExecResult<WorkerList>>;
  readWorker?(request: ReadWorkerRequest): Promise<FactoryExecResult<WorktreeStatus>>;
  sendToWorker?(request: SendToWorkerRequest): Promise<FactoryExecResult<{ readonly sent: boolean }>>;
  killWorker?(request: KillWorkerRequest): Promise<FactoryExecResult<WorkerKill>>;
  dispatchIntent?(
    factoryId: FactoryId,
    context: IntentDispatchContext,
    text: string,
  ): Promise<IntentDispatchOutcome>;
  listIntents?(factoryId?: FactoryId): readonly RecordedIntent[];
  verifyWorkerHead?(worktreeHandle: string, dispatchId: string): Promise<WorkerHeadVerification>;
}

/** A mounted hub carries every optional member as a required one. */
export type LiveSingleProcessHub = Required<SingleProcessHub>;

interface BuiltHub {
  readonly hub: LiveSingleProcessHub;
  readonly ready: Promise<void>;
}

/** Every live mount holds itself here for the updater's active-work gate and the console lookup. */
const heldRuntime = new Set<LiveSingleProcessHub>();

/** Module-local suffix so two messages sent in the same millisecond get distinct turn ids. */
let turnCounter = 0;

function build(options: Partial<SingleProcessHubOptions>): BuiltHub {
  const target = options.target;
  if (target === undefined) throw new Error("SINGLE_PROCESS_HUB_TARGET_REQUIRED");
  const openDb = options.openDb ?? openHubStore;
  const now = options.now ?? Date.now;
  const reasoner = options.reasoner ?? null;
  const pathsFor = options.pathsFor ?? ((factoryId: FactoryId) => factoryPaths(process.dataDir, factoryId));
  const makeDir =
    options.mkdir ??
    (async (path: string, mkdirOptions: { readonly recursive: boolean }): Promise<void> => {
      await mkdir(path, mkdirOptions);
    });
  const bus = createBus();
  const factoryExec =
    options.factoryExec === undefined
      ? createFactoryExec()
      : options.factoryExec ?? createFactoryExec({ native: null });
  const mountedRepos = new Map<string, AttachedRepo>();
  let store: Store = createStore();
  let episodes: ForemanEpisodeService | null = null;
  let db: LeaseDb | null = null;
  let port: ExternalBrainPort | null = null;
  let closeBrain: (() => Promise<void>) | null = null;
  let disposed = false;
  let drained = false;
  let disposePromise: Promise<void> | null = null;

  const report = (label: string, cause: unknown): void => {
    const detail = cause instanceof Error ? cause.message : String(cause);
    console.error(redact(`hub: ${label}: ${detail}`));
  };

  const emit = (event: ForemanEpisodeEvent): void => {
    try {
      bus.emit({ type: "foreman.episode", event });
    } catch (cause) {
      report("foreman episode emit failed", cause);
    }
  };

  const onAlarm = (reason: string, factoryId?: string): void => {
    const handle = db;
    if (handle !== null) {
      try {
        const alarm = recordForemanAlarm(handle, {
          factoryId: factoryId ?? null,
          reason: redact(reason),
          now: now(),
        });
        bus.emit({ type: "foreman.alarm", alarm });
      } catch (cause) {
        report("foreman alarm record failed", cause);
      }
    }
    report("foreman alarm", reason);
  };

  const episodeService = (handle: LeaseDb, brainPort: ExternalBrainPort): ForemanEpisodeService =>
    createForemanEpisodeService({
      db: handle,
      port: brainPort,
      target,
      now,
      emit,
      onAlarm,
      onFrame: (event) => bus.emit({ type: "foreman.frame", factoryId: event.factoryId, frame: event.frame }),
      onTurnSettled: (event) =>
        bus.emit({ type: "foreman.turn", factoryId: event.factoryId, status: event.status }),
      ...(options.sessionRequest === undefined ? {} : { sessionRequest: options.sessionRequest }),
    });

  const prepareFactory = async (factoryId: FactoryId): Promise<void> => {
    const paths = pathsFor(factoryId);
    if (paths === null) return;
    await makeDir(paths.root, { recursive: true });
    await makeDir(paths.workspace, { recursive: true });
    await makeDir(paths.mind, { recursive: true });
  };

  const stopEpisodes = async (): Promise<void> => {
    const current = episodes;
    if (current === null) return;
    try {
      await current.stop();
    } catch (cause) {
      report("episode stop failed", cause);
    } finally {
      drained = true;
    }
  };

  const ready = (async (): Promise<void> => {
    let opened: LeaseDb | null;
    try {
      opened = await openDb();
    } catch (cause) {
      report("SINGLE_PROCESS_HUB_OPEN_FAILED: the Hub store could not be opened", cause);
      return;
    }
    if (opened === null) return;
    if (disposed) {
      opened.close();
      return;
    }
    let brainPort: ExternalBrainPort;
    let closer: (() => Promise<void>) | null = null;
    if (options.brain != null) {
      brainPort = options.brain;
      closer = options.closeBrain ?? null;
    } else {
      try {
        const native = await AgentsHub.open();
        brainPort = createAgentsHubBrainPort(native);
        closer = () => native.close();
      } catch (cause) {
        report("SINGLE_PROCESS_HUB_BRAIN_FAILED: the brain could not be opened", cause);
        opened.close();
        return;
      }
    }
    if (disposed) {
      if (closer !== null) {
        try {
          await closer();
        } catch (cause) {
          report("brain close failed", cause);
        }
      }
      opened.close();
      return;
    }
    try {
      db = opened;
      port = brainPort;
      store = createStore(opened);
      ensureForemanAlarmSchema(opened);
      ensureIntentTables(opened);
      closeBrain = closer;
      episodes = episodeService(opened, brainPort);
    } catch (cause) {
      report("SINGLE_PROCESS_HUB_MOUNT_FAILED: the Hub runtime could not be mounted", cause);
      db = null;
      port = null;
      store = createStore();
      closeBrain = null;
      if (closer !== null) {
        try {
          await closer();
        } catch (closeCause) {
          report("brain close failed", closeCause);
        }
      }
      opened.close();
    }
  })();

  const drain = async (): Promise<void> => {
    await ready;
    await stopEpisodes();
  };

  const resume = async (): Promise<void> => {
    await ready;
    if (disposed || !drained) return;
    const handle = db;
    const brainPort = port;
    if (episodes === null || handle === null || brainPort === null) return;
    try {
      episodes = episodeService(handle, brainPort);
      drained = false;
    } catch (cause) {
      report("episode resume failed", cause);
    }
  };

  const dispose = (): Promise<void> => {
    if (disposePromise !== null) return disposePromise;
    disposed = true;
    disposePromise = (async () => {
      await ready;
      await stopEpisodes();
      const closer = closeBrain;
      closeBrain = null;
      if (closer !== null) {
        try {
          await closer();
        } catch (cause) {
          report("brain close failed", cause);
        }
      }
      port = null;
      const handle = db;
      db = null;
      if (handle !== null) {
        try {
          handle.close();
        } catch (cause) {
          report("store close failed", cause);
        }
      }
    })();
    return disposePromise;
  };

  const dispatchIntent = async (
    factoryIdValue: FactoryId,
    context: IntentDispatchContext,
    text: string,
  ): Promise<IntentDispatchOutcome> => {
    await ready;
    const handle = db;
    if (handle === null) return { ok: false, code: "IO_FAILED" };
    ensureIntentTables(handle);
    const localContext: IntentContext = { ...context, factoryId: factoryIdValue };
    let dispatchFailure: FactoryExecCode | null = null;
    const fail = (code: FactoryExecCode): IntentReceipt => {
      dispatchFailure = code;
      return { ok: false, code };
    };
    const dispatch = async (intent: ForemanIntent, ctx: IntentContext): Promise<IntentReceipt> => {
      try {
        const requested = context.worktreeRequest;
        const repoHandle =
          context.repoHandle ?? requested?.repoHandle ?? mountedRepos.values().next().value?.repoHandle;
        if (repoHandle === undefined) return fail("REPO_NOT_ATTACHED");
        const baseRef = context.baseRef ?? requested?.baseRef;
        const charterText = context.charterText ?? requested?.charterText;
        const worktree = await factoryExec.createWorktree({
          repoHandle,
          factoryId: ctx.factoryId,
          cellId: ctx.cellId,
          ...(baseRef !== undefined ? { baseRef } : {}),
          ...(charterText !== undefined ? { charterText } : {}),
        });
        if (!worktree.ok) return fail(worktree.code);
        const head = await factoryExec.worktreeHead(worktree.value.worktreeHandle);
        if (!head.ok) return fail(head.code);
        recordBaseHead(handle, {
          factoryId: ctx.factoryId,
          cellId: ctx.cellId,
          dispatchId: ctx.dispatchId,
          baseHead: head.value.head,
          now: now(),
        });
        const labels: WorkerLabels = {
          factory_id: ctx.factoryId,
          order_id: ctx.orderId,
          cell_id: ctx.cellId,
          dispatch_id: ctx.dispatchId,
          session_role: "worker",
          attempt_no: String(ctx.attemptNo),
        };
        const worker = await factoryExec.runWorker({
          worktreeHandle: worktree.value.worktreeHandle,
          workerProfile: context.workerProfile ?? "omp",
          task: intent.task,
          labels,
          ...(context.workerName !== undefined ? { name: context.workerName } : {}),
        });
        if (!worker.ok) return fail(worker.code);
        const snapshot: WorkerSnapshot = {
          address: worker.value.address,
          ...(worker.value.name.length > 0 ? { name: worker.value.name } : {}),
          state: worker.value.state,
          labels: worker.value.labels,
        };
        bus.emit({ type: "foreman.worker", factoryId: ctx.factoryId, worker: snapshot });
        return { ok: true, workerAddress: worker.value.address };
      } catch {
        return fail("IO_FAILED");
      }
    };
    let result: IntentOutboxResult;
    try {
      result = await runIntentOutbox({ db: handle, dispatch, now }, { context: localContext, text });
    } catch {
      return { ok: false, code: "IO_FAILED" };
    }
    if (!result.ok) {
      if (dispatchFailure !== null) onAlarm(dispatchFailure, factoryIdValue);
      return {
        ok: false,
        code: result.code,
        ...(result.intentId !== undefined ? { intentId: result.intentId } : {}),
      };
    }
    return {
      ok: true,
      intentId: result.intentId,
      workerAddress: result.receipt.workerAddress ?? "",
    };
  };

  const verifyWorkerHead = async (
    worktreeHandle: string,
    dispatchId: string,
  ): Promise<WorkerHeadVerification> => {
    await ready;
    const handle = db;
    if (handle === null) return { ok: false, code: "IO_FAILED" };
    const head = await factoryExec.worktreeHead(worktreeHandle);
    if (!head.ok) return { ok: false, code: head.code };
    const record = readBaseHead(handle, dispatchId);
    if (record === null) return { ok: false, code: "IO_FAILED" };
    const delta = enforceBaseHeadDelta(record, head.value.head);
    if (delta.ok) return { ok: true };
    onAlarm("BASE_HEAD_CHANGED", record.factoryId);
    return { ok: false, code: "BASE_HEAD_CHANGED" };
  };

  const hub: LiveSingleProcessHub = {
    get bus() {
      return bus;
    },
    get store() {
      return store;
    },
    get episodes() {
      return episodes;
    },
    get reasoner() {
      return reasoner;
    },
    get factoryExec() {
      return factoryExec;
    },
    activeWork: () => episodes?.inFlight() ?? 0,
    whenReady: () => ready,
    turnActive: () => episodes?.turnActive() ?? false,
    drain,
    resume,
    dispose,
    listFactories: () => store.listFactories(),
    createFactory: async (name) => {
      await ready;
      if (db === null) return null;
      const trimmed = name.trim();
      if (trimmed.length === 0 || trimmed.length > 80) return null;
      const created = createFactoryDomain({ name: trimmed });
      if (!created.ok) return null;
      try {
        await prepareFactory(created.value.id);
        store.putFactory(created.value);
        return created.value;
      } catch (cause) {
        report("factory creation failed", cause);
        return null;
      }
    },
    prepareFactory,
    readConversation: async (factoryId) => {
      const handle = db;
      if (handle === null) return null;
      const factory = store.getFactory(factoryId);
      if (factory === undefined) return null;
      const turn = (await episodes?.conversationState?.(factoryId)) ?? { inFlight: false, humanSequence: null };
      const projection = projectConversation(listArchiveEntries(handle, factoryId));
      if (!projection.ok) return null;
      return { factoryName: redact(factory.name), entries: projection.entries, turn };
    },
    sendMessage: async (factoryId, text) => {
      const trimmed = text.trim();
      if (trimmed.length === 0) return { status: "refused", reason: "unmeasurable" };
      const turn = episodes?.turn;
      if (turn === undefined) return { status: "refused", reason: "unavailable" };
      turnCounter += 1;
      const turnId = `${factoryId}:${Date.now()}:${turnCounter}`;
      return turn({ factoryId, turnId, text: trimmed });
    },
    cancelTurn: async (factoryId) => {
      await episodes?.cancelTurn?.(factoryId);
    },
    listAlarms: () => {
      const handle = db;
      return handle === null ? [] : listForemanAlarms(handle);
    },
    acknowledgeAlarm: (alarmId) => {
      const handle = db;
      return handle === null ? false : acknowledgeForemanAlarm(handle, alarmId, now());
    },
    listModels: async () => {
      await ready;
      const brainPort = port;
      if (brainPort?.listModels === undefined) {
        return { ok: false, code: "UNSUPPORTED", message: "the brain port does not list models" };
      }
      return brainPort.listModels(target);
    },
    advertisedModels: async (factoryId) => {
      await ready;
      const advertise = episodes?.advertisedModels;
      if (advertise === undefined) {
        return { ok: false, code: "UNSUPPORTED", message: "no episode service advertises models" };
      }
      return advertise.call(episodes, factoryId);
    },
    currentModel: async (factoryId) => {
      await ready;
      const current = episodes?.currentModel;
      if (current === undefined) {
        return { ok: false, code: "UNSUPPORTED", message: "no episode service reports a current model" };
      }
      return current.call(episodes, factoryId);
    },
    ensureIntentSchema: () => {
      const handle = db;
      if (handle !== null) ensureIntentTables(handle);
    },
    attachRepo: async (path) => {
      const result = await factoryExec.attachRepo(path);
      if (result.ok) mountedRepos.set(result.value.repoHandle, result.value);
      return result;
    },
    rehydrateRepos: async (entries) => {
      const result = await factoryExec.rehydrateRepos(entries);
      if (result.ok) {
        for (const entry of result.value.results) {
          if (entry.status === "active") mountedRepos.set(entry.repoHandle, entry);
          else mountedRepos.delete(entry.repoHandle);
        }
      }
      return result;
    },
    verifyRepo: async (handle) => {
      const result = await factoryExec.verifyRepo(handle);
      if (result.ok) mountedRepos.set(result.value.repoHandle, result.value);
      return result;
    },
    detachRepo: async (handle) => {
      const result = await factoryExec.detachRepo(handle);
      if (result.ok) mountedRepos.delete(handle);
      return result;
    },
    listMountedRepos: () => [...mountedRepos.values()],
    createWorktree: (request) => factoryExec.createWorktree(request),
    openWorktree: (request) => factoryExec.openWorktree(request),
    worktreeStatus: (handle) => factoryExec.worktreeStatus(handle),
    diffSummary: (handle, baseRef) => factoryExec.diffSummary(handle, baseRef),
    worktreeHead: (handle) => factoryExec.worktreeHead(handle),
    removeWorktree: (request) => factoryExec.removeWorktree(request),
    probeHcVersion: () => factoryExec.probeHcVersion(),
    listWorkers: (request) => factoryExec.listWorkers(request),
    readWorker: (request) => factoryExec.readWorker(request),
    sendToWorker: (request) => factoryExec.sendToWorker(request),
    killWorker: (request) => factoryExec.killWorker(request),
    dispatchIntent,
    listIntents: (factoryIdValue) => {
      const handle = db;
      return handle === null ? [] : listIntentRows(handle, factoryIdValue);
    },
    verifyWorkerHead,
  };

  return { hub, ready };
}

export function createSingleProcessHub(options: Partial<SingleProcessHubOptions> = {}): LiveSingleProcessHub {
  return build(options).hub;
}

export function holdSingleProcessHub(options: Partial<SingleProcessHubOptions> = {}): () => void {
  const { hub, ready } = build(options);
  let released = false;
  void ready.then(() => {
    if (released) {
      void hub.dispose();
      return;
    }
    heldRuntime.add(hub);
  });
  return () => {
    if (released) return;
    released = true;
    heldRuntime.delete(hub);
    void hub.dispose();
  };
}

/** The most recently held live runtime, or null when none is mounted. */
export function currentSingleProcessHub(): LiveSingleProcessHub | null {
  let current: LiveSingleProcessHub | null = null;
  for (const hub of heldRuntime) current = hub;
  return current;
}

export function hubActivity(): { activeWork(): number; drain(): Promise<void>; resume(): Promise<void> } {
  return {
    activeWork: () => {
      let total = 0;
      for (const hub of heldRuntime) total += hub.activeWork();
      return total;
    },
    drain: async () => {
      for (const hub of [...heldRuntime]) await hub.drain();
    },
    resume: async () => {
      for (const hub of [...heldRuntime]) await hub.resume();
    },
  };
}
