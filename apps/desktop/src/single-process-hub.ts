/**
 * The in-process Hub runtime owned by the desktop shell: one bus, one store over the
 * single-writer SQLite handle, and the Foreman episode service driven through the
 * injected external brain port. No standalone process, control files or loopback probe.
 */
import { AgentsHub } from "agents-hub";
import type { LeaseDb } from "../../../packages/node/src/workspace/lease.ts";
import { createBus, type Bus } from "../../../packages/hub/src/bus.ts";
import type {
  ExternalBrainPort,
  ExternalBrainTarget,
} from "../../../packages/hub/src/external-brain-port.ts";
import {
  createForemanEpisodeService,
  type ForemanEpisodeEvent,
  type ForemanEpisodeService,
} from "../../../packages/hub/src/foreman-episode.ts";
import { redact } from "../../../packages/hub/src/foreman-redact.ts";
import { createStore, type Store } from "../../../packages/hub/src/store.ts";
import { createAgentsHubBrainPort } from "./agents-hub-brain";
import { openHubStore } from "./store-nsh";

export interface MindcoreReasoningRequest {
  readonly kind: "pure_reasoning" | "structured_shot";
  readonly input: unknown;
}

export interface MindcoreReasoningResult {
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
  readonly target?: ExternalBrainTarget;
  readonly reasoner?: MindcoreReasoner | null;
  readonly now?: () => number;
}

export interface SingleProcessHub {
  readonly bus: Bus;
  readonly store: Store;
  readonly episodes: ForemanEpisodeService | null;
  readonly reasoner: MindcoreReasoner | null;
  activeWork(): number;
  drain(): Promise<void>;
  resume(): Promise<void>;
  dispose(): Promise<void>;
}

const DEFAULT_TARGET: ExternalBrainTarget = { id: "agents-hub", executable: "agents-hub" };

interface BuiltHub {
  readonly hub: SingleProcessHub;
  readonly ready: Promise<void>;
}

/** The process-wide runtime a mount holds for the updater's active-work gate. */
let heldRuntime: SingleProcessHub | null = null;

function build(options: SingleProcessHubOptions): BuiltHub {
  const openDb = options.openDb ?? openHubStore;
  const now = options.now ?? Date.now;
  const reasoner = options.reasoner ?? null;
  const target = options.target ?? DEFAULT_TARGET;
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

  // shortcut: escalateToHuman needs a factory notepad owner (sync fs), which this host has no
  // boundary for; alarms stay on the redacted console until a pure-domain notepad owner exists.
  const onAlarm = (reason: string): void => {
    console.error(redact(`hub: foreman alarm: ${reason}`));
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
      console.error("SINGLE_PROCESS_HUB_OPEN_FAILED: the Hub store could not be opened", cause);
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
        console.error("SINGLE_PROCESS_HUB_BRAIN_FAILED: the brain could not be opened", cause);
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
      closeBrain = closer;
      episodes = createForemanEpisodeService({
        db: opened,
        port: brainPort,
        target,
        now,
        emit,
        onAlarm,
      });
    } catch (cause) {
      console.error("SINGLE_PROCESS_HUB_MOUNT_FAILED: the Hub runtime could not be mounted", cause);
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
      episodes = createForemanEpisodeService({
        db: handle,
        port: brainPort,
        target,
        now,
        emit,
        onAlarm,
      });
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
    drain,
    resume,
    dispose,
  };

  return { hub, ready };
}

export function createSingleProcessHub(options: SingleProcessHubOptions = {}): SingleProcessHub {
  return build(options).hub;
}

export function holdSingleProcessHub(options: SingleProcessHubOptions = {}): () => void {
  const { hub, ready } = build(options);
  let released = false;
  void ready.then(() => {
    if (released) {
      void hub.dispose();
      return;
    }
    heldRuntime = hub;
  });
  return () => {
    if (released) return;
    released = true;
    if (heldRuntime === hub) heldRuntime = null;
    void hub.dispose();
  };
}

/** The runtime a mount currently holds, or null when none is mounted. */
export function currentSingleProcessHub(): SingleProcessHub | null {
  return heldRuntime;
}

export function hubActivity(): { activeWork(): number; drain(): Promise<void>; resume(): Promise<void> } {
  return {
    activeWork: () => heldRuntime?.activeWork() ?? 0,
    drain: async () => {
      const runtime = heldRuntime;
      if (runtime !== null) await runtime.drain();
    },
    resume: async () => {
      const runtime = heldRuntime;
      if (runtime !== null) await runtime.resume();
    },
  };
}
