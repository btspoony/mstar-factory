/**
 * The shipped factory engine adapter. It owns discovery and probing of externally
 * installed agentic runtimes through the narrow injected client; the generic engine flow
 * only selects it and renders its journey. No provider credential is read or stored here.
 */
import { AgentsHub } from "agents-hub";
import type { RuntimeView } from "agents-hub";
import type { ExternalBrainCatalogTier } from "../../../packages/hub/src/external-brain-port.ts";
import { AGENT_CATALOG, POPULAR_AGENTS, agentName } from "./agents-hub-catalog";
import type {
  EngineChoiceState,
  FactoryAction,
  FactoryCatalogItem,
  FactoryEngine,
  FactoryEngineChoice,
  FactoryEngineDescriptor,
  FactoryGuide,
  FactoryJourney,
  FactoryJourneyViewModel,
  OnboardingStage,
} from "./engine-flow";

/** One opaque runtime view as the engine sees it; handle and entry never carry host paths. */
export interface AgentsHubRuntimeView {
  readonly handle: string;
  readonly entry: string;
}

/** The discovery facts the engine needs; adaptation rows decide which runtimes are agentic. */
export interface AgentsHubDiscoveryView {
  readonly runtimes: readonly AgentsHubRuntimeView[];
  readonly notInstalled: readonly string[];
  readonly untrusted: readonly string[];
  readonly probeFailed: readonly string[];
  readonly probeFailedReasons?: readonly { readonly entry: string; readonly reason: string }[];
  readonly untrustedReasons?: readonly { readonly entry: string; readonly reason: string }[];
  readonly adaptations: readonly {
    readonly entry: string;
    readonly supportedProfiles: readonly string[];
    readonly catalogTier?: ExternalBrainCatalogTier;
  }[];
}

/** The narrow boundary the journey talks to; tests and the probe inject a deterministic fake. */
export interface AgentsHubEngineClient {
  discover(): Promise<AgentsHubDiscoveryView>;
  probeFor(runtime: AgentsHubRuntimeView, profile: "agentic"): Promise<unknown>;
  close?(): Promise<void>;
}

interface AgentsHubEngineOptions {
  /** Injected client; absent opens a fresh agents-hub boundary per bounded check. */
  readonly client?: AgentsHubEngineClient;
  /** Reports the entry the user entered the factory with. */
  readonly onSetupComplete?: (entry: string) => void;
  /** Backoff before the single retry of a transient probe failure; defaults to 250 ms. */
  readonly retryDelayMs?: number;
}

export const AGENTS_HUB_ENGINE_DESCRIPTOR: FactoryEngineDescriptor = {
  id: "agents-hub",
  label: "驱动引擎",
  optionLabel: "驱动引擎",
};

type Phase =
  | "idle"
  | "checking"
  | "ready"
  | "empty"
  | "stopped"
  | "auth-unavailable"
  | "probe-failed";

type EngineState = EngineChoiceState;

interface DiscoveredEngine {
  readonly entry: string;
  readonly runtime: AgentsHubRuntimeView | null;
  readonly catalogTier: ExternalBrainCatalogTier;
  state: EngineState;
}

const TITLE: Readonly<Record<Phase, string>> = {
  idle: "准备选择驱动引擎",
  checking: "正在扫描本机驱动引擎",
  ready: "选择驱动引擎",
  empty: "未找到可用的驱动引擎",
  stopped: "检查已停止",
  "auth-unavailable": "宿主认证不可用",
  "probe-failed": "驱动引擎探测失败",
};

const ENGINE_STATUS: Readonly<Record<EngineState, string>> = {
  ready: "已就绪",
  pending: "待检测",
  checking: "检查中",
  auth_unavailable: "需登录",
  untrusted: "未通过信任",
  probe_failed: "探测失败",
};

const ATTENTION_STATE: Readonly<Record<EngineState, boolean>> = {
  ready: false,
  pending: false,
  checking: false,
  auth_unavailable: true,
  untrusted: true,
  probe_failed: true,
};

const CATALOG: readonly FactoryCatalogItem[] = AGENT_CATALOG.map((entry) => ({
  id: entry.entry,
  label: entry.name,
  transportLabel: entry.transportLabel,
  guidance: entry.guidance,
}));

const CURATED: readonly FactoryCatalogItem[] = POPULAR_AGENTS.map((entry) => ({
  id: entry.entry,
  label: entry.name,
  transportLabel: entry.transportLabel,
  guidance: entry.guidance,
}));

function refusalCode(error: unknown): string | null {
  return AgentsHub.parseRefusal(error)?.code ?? null;
}

/** Builds the default client; the hub opens lazily and is closed after each bounded check. */
export function createAgentsHubClient(
  open: () => Promise<AgentsHub> = () => AgentsHub.open(),
): AgentsHubEngineClient {
  let hub: AgentsHub | null = null;
  let opening: {
    promise: Promise<AgentsHub>;
    closed: boolean;
    cleanup: Promise<void> | null;
  } | null = null;

  const closeOpened = async (
    pending: { cleanup: Promise<void> | null },
    current: AgentsHub,
  ): Promise<void> => {
    pending.cleanup ??= Promise.resolve(current.close()).catch(() => {});
    await pending.cleanup;
  };

  const opened = async (): Promise<AgentsHub> => {
    if (hub !== null) return hub;
    if (opening === null) opening = { promise: open(), closed: false, cleanup: null };
    const pending = opening;
    try {
      const current = await pending.promise;
      if (pending.closed) {
        await closeOpened(pending, current);
        throw new Error("AGENTS_HUB_CLOSED");
      }
      hub = current;
      return current;
    } finally {
      if (opening === pending) opening = null;
    }
  };

  return {
    async discover() {
      const current = await opened();
      const view = await current.discover();
      return {
        runtimes: view.runtimes.map((runtime) => ({
          handle: runtime.handle,
          entry: runtime.entry,
        })),
        notInstalled: view.notInstalled,
        untrusted: view.untrusted,
        probeFailed: view.probeFailed,
        probeFailedReasons: (view.probeFailedReasons ?? []).map((item) => ({
          entry: item.entry,
          reason: item.reason,
        })),
        untrustedReasons: (view.untrustedReasons ?? []).map((item) => ({
          entry: item.entry,
          reason: item.reason,
        })),
        adaptations: view.adaptations.map((adaptation) => ({
          entry: adaptation.entry,
          supportedProfiles: adaptation.supportedProfiles,
          catalogTier: adaptation.catalogTier,
        })),
      };
    },
    async probeFor(runtime, profile) {
      const current = await opened();
      return await current.probeFor(runtime as RuntimeView, profile);
    },
    async close() {
      const current = hub;
      hub = null;
      if (current !== null) {
        await current.close();
        return;
      }
      const pending = opening;
      if (pending === null) return;
      pending.closed = true;
      try {
        const openedHub = await pending.promise;
        await closeOpened(pending, openedHub);
      } catch {
        // An open that failed left no hub to close.
      }
    },
  };
}

function discoveredEngines(discovery: AgentsHubDiscoveryView): DiscoveredEngine[] {
  const agentic = new Set(
    discovery.adaptations
      .filter((adaptation) => adaptation.supportedProfiles.includes("agentic"))
      .map((adaptation) => adaptation.entry),
  );
  const tiers = new Map<string, ExternalBrainCatalogTier>();
  for (const adaptation of discovery.adaptations) {
    if (adaptation.supportedProfiles.includes("agentic") && !tiers.has(adaptation.entry)) {
      tiers.set(adaptation.entry, adaptation.catalogTier ?? "unavailable");
    }
  }
  const engines: DiscoveredEngine[] = [];
  const seen = new Set<string>();
  for (const runtime of discovery.runtimes) {
    if (!agentic.has(runtime.entry) || seen.has(runtime.entry)) continue;
    seen.add(runtime.entry);
    engines.push({
      entry: runtime.entry,
      runtime,
      catalogTier: tiers.get(runtime.entry) ?? "unavailable",
      state: "pending",
    });
  }
  for (const entry of discovery.untrusted) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    engines.push({ entry, runtime: null, catalogTier: tiers.get(entry) ?? "unavailable", state: "untrusted" });
  }
  for (const entry of discovery.probeFailed) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    engines.push({ entry, runtime: null, catalogTier: tiers.get(entry) ?? "unavailable", state: "probe_failed" });
  }
  return engines;
}

function recoveryGuide(entry: string, state: EngineState, retry: () => void): FactoryGuide | null {
  const name = agentName(entry);
  if (state === "auth_unavailable") {
    return {
      title: `${name} 尚未完成登录授权`,
      steps: [
        {
          detail: `${name} 需要先在本机完成自身登录。请在终端按 ${name} 官方说明完成登录，无需在本应用填写 API Key。`,
        },
        { detail: `登录完成后点击“重新检查 ${name}”，或直接改选上方其他驱动引擎。` },
      ],
      action: { label: `重新检查 ${name}`, run: retry, busy: false, failure: null },
    };
  }
  if (state === "untrusted") {
    return {
      title: `${name} 未通过本机信任检查`,
      steps: [
        {
          detail: `${name} 的可执行入口或配置文件未通过本机信任检查。请确认它来自可信来源，并检查相关文件权限。`,
        },
        { detail: `修正后点击“重新检查 ${name}”，或直接改选上方其他驱动引擎。` },
      ],
      action: { label: `重新检查 ${name}`, run: retry, busy: false, failure: null },
    };
  }
  if (state === "probe_failed") {
    return {
      title: `${name} 探测失败`,
      steps: [
        {
          detail: `无法确认 ${name} 的运行能力。请确认 ${name} 可在终端正常运行。`,
        },
        { detail: `确认后点击“重新检查 ${name}”，或直接改选上方其他驱动引擎。` },
      ],
      action: { label: `重新检查 ${name}`, run: retry, busy: false, failure: null },
    };
  }
  return null;
}

/** Builds the driving-engine journey; it runs only when the selection flow selects it. */
export function createAgentsHubEngine(options: AgentsHubEngineOptions = {}): FactoryEngine {
  const client = options.client ?? createAgentsHubClient();
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 250);
  const backoff = (): Promise<void> =>
    retryDelayMs <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  return {
    descriptor: AGENTS_HUB_ENGINE_DESCRIPTOR,
    create(): FactoryJourney {
      let phase: Phase = "idle";
      let finished = false;
      let started = false;
      let disposed = false;
      let operation = 0;
      let latestCheck = 0;
      let probeInFlight = false;
      let engines: DiscoveredEngine[] = [];
      let selectedEntry: string | null = null;
      const listeners = new Set<() => void>();

      const notify = () => {
        if (disposed) return;
        for (const listener of listeners) listener();
      };

      const closeClient = async (): Promise<void> => {
        try {
          await client.close?.();
        } catch {
          // A close failure is not a check answer; the next check opens cleanly.
        }
      };

      const maybeProbeSelected = (): boolean => {
        const readyPhase = phase === "ready";
        if (disposed || probeInFlight || !readyPhase || selectedEntry === null) return false;
        const engine = engines.find((item) => item.entry === selectedEntry);
        if (engine === undefined || engine.state !== "pending" || engine.runtime === null) return false;
        probeInFlight = true;
        engine.state = "checking";
        const seq = operation;
        const entry = engine.entry;
        const runtime = engine.runtime;
        notify();
        void (async () => {
          let next: EngineState = "probe_failed";
          for (let attempt = 1; attempt <= 2; attempt += 1) {
            try {
              await client.probeFor(runtime, "agentic");
              next = "ready";
              break;
            } catch (error) {
              const code = refusalCode(error);
              if (code === "HOST_AUTH_UNAVAILABLE") {
                next = "auth_unavailable";
                break;
              }
              if (code === "UNTRUSTED_FILE") {
                next = "untrusted";
                break;
              }
              if (attempt >= 2 || disposed || seq !== operation) {
                next = "probe_failed";
                break;
              }
              await backoff();
              if (disposed || seq !== operation) {
                next = "probe_failed";
                break;
              }
            }
          }
          probeInFlight = false;
          if (disposed) return;
          if (seq !== operation) {
            if (!maybeProbeSelected() && phase !== "checking") await closeClient();
            return;
          }
          const target = engines.find((item) => item.entry === entry);
          if (target !== undefined) target.state = next;
          notify();
          if (!maybeProbeSelected()) await closeClient();
        })();
        return true;
      };

      const runScan = (preserveEntry: string | null): void => {
        if (disposed) return;
        const seq = ++operation;
        latestCheck = seq;
        finished = false;
        phase = "checking";
        engines = [];
        selectedEntry = null;
        notify();
        void (async () => {
          let discovery: AgentsHubDiscoveryView | null = null;
          let error: unknown = null;
          try {
            discovery = await client.discover();
          } catch (caught) {
            error = caught;
          }
          if (disposed) return;
          if (seq !== operation) {
            if (seq === latestCheck && !probeInFlight) await closeClient();
            return;
          }
          if (discovery === null) {
            const auth = refusalCode(error) === "HOST_AUTH_UNAVAILABLE";
            phase = auth ? "auth-unavailable" : "probe-failed";
            engines = [];
            selectedEntry = null;
            notify();
            await closeClient();
            return;
          }
          const next = discoveredEngines(discovery);
          engines = next;
          if (next.length === 0) {
            selectedEntry = null;
            phase = "empty";
            notify();
            await closeClient();
            return;
          }
          const preferred =
            preserveEntry !== null && next.some((item) => item.entry === preserveEntry)
              ? preserveEntry
              : next[0].entry;
          selectedEntry = preferred;
          phase = "ready";
          notify();
          if (probeInFlight) return;
          if (!maybeProbeSelected()) {
            await closeClient();
          }
        })();
      };

      const selectEngine = (entry: string): void => {
        if (disposed || finished || phase !== "ready") return;
        const target = engines.find((item) => item.entry === entry);
        if (target === undefined) return;
        if (selectedEntry === entry) {
          if (target.state === "pending") maybeProbeSelected();
          return;
        }
        selectedEntry = entry;
        notify();
        if (target.state === "pending") maybeProbeSelected();
      };

      const stop = (): void => {
        if (disposed || phase !== "checking") return;
        operation += 1;
        phase = "stopped";
        engines = [];
        selectedEntry = null;
        notify();
      };

      const enterFactory = (): void => {
        if (disposed || finished || phase !== "ready") return;
        const selected = engines.find((item) => item.entry === selectedEntry);
        if (selected === undefined || selected.state !== "ready") return;
        options.onSetupComplete?.(selected.entry);
        finished = true;
        notify();
      };

      const rescan = (): void => {
        if (disposed || finished) return;
        runScan(null);
      };

      const recheckSelected = (): void => {
        if (disposed || finished) return;
        runScan(selectedEntry);
      };

      const action = (label: string, run: () => void): FactoryAction => ({ label, run });

      const derive = (): FactoryJourneyViewModel => {
        const selected = engines.find((item) => item.entry === selectedEntry) ?? null;
        const selectedState = selected?.state ?? null;
        const ready = selectedState === "ready";
        const busy = phase === "checking";
        const choices: readonly FactoryEngineChoice[] = engines.map((item) => ({
          id: item.entry,
          label: agentName(item.entry),
          state: item.state,
          status: ENGINE_STATUS[item.state],
          selected: item.entry === selectedEntry,
          select: () => selectEngine(item.entry),
        }));
        const title = finished
          ? "已完成设置"
          : phase === "ready"
            ? ready
              ? "驱动引擎已就绪"
              : TITLE.ready
            : TITLE[phase];
        const stage: OnboardingStage = ready || finished ? 2 : 0;

        let guide: FactoryGuide | null = null;
        if (!busy && !finished) {
          if (phase === "empty") {
            guide = {
              title: TITLE.empty,
              steps: [
                { detail: "安装并登录下方任一驱动引擎后点击“重新扫描”，无需在本应用填写 API Key。" },
                { detail: "也可以展开“查看全部 26 个支持列表”，查看全部已支持的驱动引擎。" },
              ],
            };
          } else if (phase === "auth-unavailable") {
            guide = {
              title: TITLE["auth-unavailable"],
              steps: [
                { detail: "本机宿主认证暂不可用，无法读取已安装的驱动引擎。" },
                { detail: "请确认本机账号状态后点击“重新扫描”。" },
              ],
            };
          } else if (phase === "probe-failed") {
            guide = {
              title: TITLE["probe-failed"],
              steps: [
                { detail: "无法读取本机已安装的驱动引擎列表。" },
                { detail: "请稍后点击“重新扫描”重试。" },
              ],
            };
          } else if (phase === "ready" && selected !== null && ATTENTION_STATE[selected.state]) {
            guide = recoveryGuide(selected.entry, selected.state, recheckSelected);
          }
        }

        let primaryAction: FactoryAction | null = null;
        let secondaryAction: FactoryAction | null = null;
        if (!finished) {
          primaryAction = { label: "进入工厂", run: enterFactory, enabled: ready };
          secondaryAction =
            phase === "checking" ? action("停止检查", stop) : action("重新扫描", rescan);
        }

        return {
          scene: finished ? "finish" : phase,
          stage,
          litFactory: ready || finished,
          title,
          busy,
          needsAttention:
            phase === "empty" ||
            phase === "auth-unavailable" ||
            phase === "probe-failed" ||
            (selectedState !== null && ATTENTION_STATE[selectedState]),
          rows: [],
          choices,
          curated: CURATED,
          catalog: CATALOG,
          selectedEngine: selected === null ? null : agentName(selected.entry),
          selectedEngineId: selected === null ? null : selected.entry,
          selectedCatalogTier: selected === null ? null : selected.catalogTier,
          empty: phase === "empty",
          guide,
          finished,
          primaryAction,
          secondaryAction,
          conversationReady: false,
          dispatchReady: false,
        };
      };

      return {
        state: derive,
        start() {
          if (disposed || started) return;
          started = true;
          runScan(null);
        },
        setFocused(focused) {
          if (disposed || !focused || finished) return;
          // A lifecycle return rechecks only blocking answers with the same selection.
          if (phase === "checking" || probeInFlight) return;
          if (phase === "empty" || phase === "auth-unavailable" || phase === "probe-failed") {
            runScan(selectedEntry);
            return;
          }
          if (phase !== "ready") return;
          const selected = engines.find((item) => item.entry === selectedEntry);
          if (selected !== undefined && ATTENTION_STATE[selected.state]) runScan(selectedEntry);
        },
        reopenSnapshot() {
          const view = derive();
          notify();
          return view;
        },
        reset() {
          if (disposed) return derive();
          operation += 1;
          finished = false;
          phase = "stopped";
          engines = [];
          selectedEntry = null;
          started = false;
          const view = derive();
          notify();
          return view;
        },
        subscribe(listener) {
          if (disposed) return () => {};
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        dispose() {
          if (disposed) return;
          disposed = true;
          operation += 1;
          listeners.clear();
          try {
            void client.close?.().catch(() => {});
          } catch {
            // Disposal must not throw when the boundary is already gone.
          }
        },
      };
    },
  };
}
