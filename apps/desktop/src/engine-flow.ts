/**
 * The engine selection boundary: one factory engine at a time supplies the whole setup journey.
 * This module is engine-agnostic — it holds descriptors, the active journey and its lifecycle,
 * and knows nothing about a specific engine or an account stage. The adapter supplies its own ordered
 * rows, guide and actions inside its journey.
 */

type FactoryRowState = "waiting" | "checking" | "verified" | "attention" | "stopped";

/** The guided surface's steps: select an engine, then readiness. Stage 2 marks readiness. */
export type OnboardingStage = 0 | 1 | 2;

export type EngineChoiceState =
  | "ready"
  | "pending"
  | "checking"
  | "auth_unavailable"
  | "untrusted"
  | "probe_failed";

/** One discovered driving engine, selectable while every other row stays clickable. */
export interface FactoryEngineChoice {
  readonly id: string;
  readonly label: string;
  readonly state: EngineChoiceState;
  readonly status: string;
  readonly selected: boolean;
  readonly select: () => void;
}

/** One entry of the full supported-engine list; transport labels live only here. */
export interface FactoryCatalogItem {
  readonly id: string;
  readonly label: string;
  readonly transportLabel: string;
  readonly guidance: string;
}

/** One always-visible setup row; the adapter owns the ids, order and wording. */
export interface FactoryRow {
  readonly id: string;
  readonly label: string;
  readonly purpose: string;
  readonly state: FactoryRowState;
  readonly status: string;
}

export interface FactoryGuideStep {
  readonly detail: string;
  /** The exact line the copy control duplicates; never executed by the application. */
  readonly command?: string;
}

/** A deliberate, adapter-owned recovery offered beside one guide. */
interface FactoryGuideAction {
  readonly label: string;
  readonly run: () => void;
  /** True while the adapter's deliberate action is in flight; presses are ignored meanwhile. */
  readonly busy: boolean;
  /** Actionable failure copy for the last deliberate action; null while none. */
  readonly failure: string | null;
}

export interface FactoryGuide {
  readonly title: string;
  readonly steps: readonly FactoryGuideStep[];
  readonly action?: FactoryGuideAction;
}

export interface FactoryAction {
  readonly label: string;
  readonly run: () => void;
  /** Absent means enabled; false renders the action disabled. */
  readonly enabled?: boolean;
}

export interface FactoryJourneyViewModel {
  readonly scene: string;
  readonly stage: 0 | 1 | 2;
  readonly litFactory: boolean;
  readonly title: string;
  readonly busy: boolean;
  readonly needsAttention: boolean;
  /** Arbitrary ordered rows: the adapter decides how many and in which order. */
  readonly rows: readonly FactoryRow[];
  /** Discovered driving engines, each with its own state and selection action. */
  readonly choices: readonly FactoryEngineChoice[];
  /** Curated engines shown when nothing is installed. */
  readonly curated: readonly FactoryCatalogItem[];
  /** The complete supported list, with accurate transport labels. */
  readonly catalog: readonly FactoryCatalogItem[];
  /** The selected engine's official product name; null before discovery selects one. */
  readonly selectedEngine: string | null;
  /** The selected engine's stable entry id; optional so frozen probe view-models still type-check. */
  readonly selectedEngineId?: string | null;
  /** The selected engine's model catalog tier; null before selection and optional for frozen probes. */
  readonly selectedCatalogTier?:
    | "catalog"
    | "default_only"
    | "session_advertised"
    | "unavailable"
    | null;
  /** True only after a scan found no installed engine. */
  readonly empty: boolean;
  /** The first blocker's actionable steps; null once nothing blocks setup. */
  readonly guide: FactoryGuide | null;
  /** Only after the user enters the Hub from a valid completion. */
  readonly finished: boolean;
  readonly primaryAction: FactoryAction | null;
  readonly secondaryAction: FactoryAction | null;
  readonly conversationReady: false;
  readonly dispatchReady: false;
}

/** One engine's setup journey; the selection flow owns its start, focus and disposal. */
export interface FactoryJourney {
  state(): FactoryJourneyViewModel;
  /** The selection flow's one automatic launch. */
  start(): void;
  /** Application-level activation/deactivation, not a window key change. */
  setFocused(focused: boolean): void;
  reopenSnapshot(): FactoryJourneyViewModel;
  reset(): FactoryJourneyViewModel;
  subscribe(listener: () => void): () => void;
  /** Stops this journey's waits, drops its listeners; later actions are no-ops. */
  dispose(): void;
}

export interface FactoryEngineDescriptor {
  /** Stable selection key. */
  readonly id: string;
  /** The current selection's short name. */
  readonly label: string;
  /** The option name shown while the selector is expanded. */
  readonly optionLabel: string;
}

/** An adapter: a descriptor and the factory that creates its own journey on selection. */
export interface FactoryEngine {
  readonly descriptor: FactoryEngineDescriptor;
  create(): FactoryJourney;
}

/** The onboarding selection heading and the post-setup change-engine label. */
export const ENGINE_SELECTOR_LABEL = "选择驱动引擎";
export const ENGINE_CHANGE_LABEL = "更换驱动引擎";

export interface EngineViewModel extends FactoryJourneyViewModel {
  /** The active adapter. */
  readonly engine: FactoryEngineDescriptor;
  /** Every real option; an adapter is never listed twice. */
  readonly engines: readonly FactoryEngineDescriptor[];
}

export interface EngineFlow {
  state(): EngineViewModel;
  /** Starts the active engine's journey once; later calls are no-ops. */
  start(): void;
  /** Selects an engine: the same id is a no-op, another id replaces and starts its journey. */
  select(engineId: string): void;
  /** Restarts the active journey from a clean selection, used by 更换驱动引擎. */
  restart(): void;
  setFocused(focused: boolean): void;
  reopenSnapshot(): EngineViewModel;
  reset(): EngineViewModel;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

interface EngineFlowOptions {
  readonly engines: readonly FactoryEngine[];
  /** Defaults to the first engine. */
  readonly defaultEngineId?: string;
}

interface ActiveEngine {
  readonly engine: FactoryEngine;
  readonly journey: FactoryJourney;
  readonly unsubscribe: () => void;
}

export function createEngineFlow(options: EngineFlowOptions): EngineFlow {
  if (options.engines.length === 0) throw new Error("ENGINE_REQUIRED");
  const engines = options.engines;
  const descriptors = engines.map((engine) => engine.descriptor);
  const byId = new Map<string, FactoryEngine>();
  for (const engine of engines) {
    if (byId.has(engine.descriptor.id)) throw new Error(`ENGINE_DUPLICATE: ${engine.descriptor.id}`);
    byId.set(engine.descriptor.id, engine);
  }
  const initial = byId.get(options.defaultEngineId ?? engines[0].descriptor.id) ?? engines[0];

  const listeners = new Set<() => void>();
  let disposed = false;
  let started = false;

  const notify = () => {
    if (disposed) return;
    for (const listener of listeners) listener();
  };

  // The active journey keeps exactly one subscription to this flow: replacing an engine detaches
  // the old one before it can notify again.
  const open = (engine: FactoryEngine): ActiveEngine => {
    const journey = engine.create();
    const unsubscribe = journey.subscribe(notify);
    return { engine, journey, unsubscribe };
  };

  let active = open(initial);

  const state = (): EngineViewModel => ({
    ...active.journey.state(),
    engine: active.engine.descriptor,
    engines: descriptors,
  });

  return {
    state,
    start() {
      if (disposed || started) return;
      started = true;
      active.journey.start();
    },
    select(engineId) {
      if (disposed) return;
      if (engineId === active.engine.descriptor.id) return;
      const next = byId.get(engineId);
      if (next === undefined) return;
      active.unsubscribe();
      active.journey.dispose();
      active = open(next);
      started = true;
      active.journey.start();
      notify();
    },
    restart() {
      if (disposed) return;
      active.journey.reset();
      started = true;
      active.journey.start();
      notify();
    },
    setFocused(focused) {
      if (disposed) return;
      active.journey.setFocused(focused);
    },
    reopenSnapshot() {
      if (disposed) return state();
      active.journey.reopenSnapshot();
      notify();
      return state();
    },
    reset() {
      if (disposed) return state();
      active.journey.reset();
      notify();
      return state();
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      active.unsubscribe();
      active.journey.dispose();
      listeners.clear();
    },
  };
}
