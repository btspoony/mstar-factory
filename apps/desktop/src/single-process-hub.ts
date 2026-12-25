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
import { createBus, type Bus } from "../../../packages/hub/src/bus.ts";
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
}

export interface SingleProcessHub {
  readonly bus: Bus;
  readonly store: Store;
  readonly episodes: ForemanEpisodeService | null;
  readonly reasoner: MindcoreReasoner | null;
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
}

interface BuiltHub {
  readonly hub: SingleProcessHub;
  readonly ready: Promise<void>;
}

/** Every live mount holds itself here for the updater's active-work gate and the console lookup. */
const heldRuntime = new Set<SingleProcessHub>();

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

  const onAlarm = (reason: string, factoryId?: FactoryId): void => {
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

  const hub: SingleProcessHub = {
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
  };

  return { hub, ready };
}

export function createSingleProcessHub(options: Partial<SingleProcessHubOptions> = {}): SingleProcessHub {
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
export function currentSingleProcessHub(): SingleProcessHub | null {
  let current: SingleProcessHub | null = null;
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
